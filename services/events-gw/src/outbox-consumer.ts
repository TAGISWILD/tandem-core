/**
 * Neon PostgreSQL 16 Outbox Consumer (PLAN.md §5, §9)
 * Reads append-only events from Neon's `event` table using `event_cursor`,
 * and projects them onto Redis Streams, Redis Pub/Sub, and local Gateway subscribers.
 */

import { EventEmitter } from "node:events";
import { type Pool, type PoolClient } from "pg";
import pkg from "pg";
const { Pool: PgPool } = pkg;
import { Redis } from "ioredis";
import type { EventEnvelope } from "@tandem/events";

export interface OutboxConsumerConfig {
  databaseUrl?: string;
  redisUrl?: string;
  consumerId?: string;
  batchSize?: number;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
}

export class OutboxConsumer extends EventEmitter {
  private pgPool: Pool | null = null;
  private redis: Redis | null = null;
  private readonly consumerId: string;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollIntervalMs: number;
  private isRunning = false;
  private currentDelayMs: number;
  private lastSeq: bigint = 0n;
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(config: OutboxConsumerConfig = {}) {
    super();
    this.consumerId = config.consumerId ?? "events-gw";
    this.batchSize = config.batchSize ?? 100;
    this.pollIntervalMs = config.pollIntervalMs ?? 25; // 25ms micro-poll under active streaming
    this.maxPollIntervalMs = config.maxPollIntervalMs ?? 500; // Idle backoff
    this.currentDelayMs = this.pollIntervalMs;

    const dbUrl = config.databaseUrl ?? process.env.DATABASE_URL;
    if (dbUrl) {
      try {
        this.pgPool = new PgPool({
          connectionString: dbUrl,
          max: 5,
          idleTimeoutMillis: 30000,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[OutboxConsumer] PostgreSQL connection error:", msg);
      }
    }

    const redisUrl = config.redisUrl ?? process.env.REDIS_URL;
    if (redisUrl) {
      try {
        this.redis = new Redis(redisUrl, {
          lazyConnect: true,
          maxRetriesPerRequest: 1,
        });
        this.redis.connect().catch((err) => {
          console.warn("[OutboxConsumer] Redis connection error:", err.message);
          this.redis = null;
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[OutboxConsumer] Redis init error:", msg);
      }
    }
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;

    if (this.pgPool) {
      try {
        await this.initCursor();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[OutboxConsumer] Failed to init cursor from Postgres:", msg);
      }
    }

    this.scheduleNextPoll();
    console.log(`[OutboxConsumer] Started consumer '${this.consumerId}' at seq ${this.lastSeq}`);
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.redis) {
      await this.redis.quit().catch(() => {});
      this.redis = null;
    }
    if (this.pgPool) {
      await this.pgPool.end().catch(() => {});
      this.pgPool = null;
    }
    console.log(`[OutboxConsumer] Stopped consumer '${this.consumerId}'`);
  }

  private async initCursor(): Promise<void> {
    if (!this.pgPool) return;
    const client = await this.pgPool.connect();
    try {
      // Ensure cursor row exists
      const res = await client.query(
        "SELECT last_seq FROM event_cursor WHERE consumer = $1",
        [this.consumerId]
      );
      if (res.rows.length > 0) {
        this.lastSeq = BigInt(res.rows[0].last_seq);
      } else {
        await client.query(
          "INSERT INTO event_cursor (consumer, last_seq) VALUES ($1, 0) ON CONFLICT (consumer) DO NOTHING",
          [this.consumerId]
        );
        this.lastSeq = 0n;
      }
    } finally {
      client.release();
    }
  }

  private scheduleNextPoll(): void {
    if (!this.isRunning) return;
    this.pollTimer = setTimeout(async () => {
      await this.pollOnce();
      this.scheduleNextPoll();
    }, this.currentDelayMs);
  }

  /**
   * Performs a single outbox read cycle
   */
  async pollOnce(): Promise<number> {
    if (!this.pgPool) {
      // Standalone mode / no DB configured
      return 0;
    }

    let client: PoolClient | null = null;
    try {
      client = await this.pgPool.connect();
      const res = await client.query(
        `SELECT workspace_id, seq, stream, stream_version, type, actor_id,
                payload, causation_id, correlation_id, occurred_at,
                encode(prev_hash, 'hex') as prev_hash,
                encode(hash, 'hex') as hash
         FROM event
         WHERE seq > $1
         ORDER BY seq ASC
         LIMIT $2`,
        [this.lastSeq.toString(), this.batchSize]
      );

      if (res.rows.length === 0) {
        // No new events: back off smoothly up to maxPollIntervalMs
        this.currentDelayMs = Math.min(this.currentDelayMs * 1.5, this.maxPollIntervalMs);
        return 0;
      }

      // Reset to fast polling under active event flow
      this.currentDelayMs = this.pollIntervalMs;

      for (const row of res.rows) {
        const envelope: EventEnvelope = {
          workspace_id: row.workspace_id,
          seq: Number(row.seq),
          stream: row.stream,
          stream_version: Number(row.stream_version),
          type: row.type,
          actor_id: row.actor_id,
          payload: row.payload,
          causation_id: row.causation_id,
          correlation_id: row.correlation_id,
          occurred_at: new Date(row.occurred_at).toISOString(),
          prev_hash: row.prev_hash,
          hash: row.hash,
        };

        await this.dispatchEnvelope(envelope);
        this.lastSeq = BigInt(row.seq);
      }

      // Update cursor in Neon
      await client.query(
        "UPDATE event_cursor SET last_seq = $1 WHERE consumer = $2",
        [this.lastSeq.toString(), this.consumerId]
      );

      return res.rows.length;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn("[OutboxConsumer] Poll error:", msg);
      this.currentDelayMs = this.maxPollIntervalMs;
      return 0;
    } finally {
      if (client) client.release();
    }
  }

  /**
   * Broadcasts an event to Redis Stream, Redis Pub/Sub, and local in-memory listeners
   */
  async dispatchEnvelope(envelope: EventEnvelope): Promise<void> {
    const serialized = JSON.stringify(envelope);

    // 1. Emit locally for immediate WebSocket delivery in this process
    this.emit("event", envelope);

    // 2. Publish to Redis if connected
    if (this.redis) {
      try {
        const streamKey = `tandem:stream:events:${envelope.workspace_id}`;
        const pipeline = this.redis.pipeline();

        // Append-only stream
        pipeline.xadd(streamKey, "*", "envelope", serialized);

        // Fan-out pub/sub channels
        pipeline.publish(`tandem:pubsub:${envelope.stream}`, serialized);
        pipeline.publish(`tandem:pubsub:type:${envelope.type}`, serialized);
        pipeline.publish("tandem:pubsub:all", serialized);

        await pipeline.exec();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[OutboxConsumer] Redis dispatch error:", msg);
      }
    }
  }

  /**
   * Manual event injection for tests or internal generation
   */
  async injectEvent(envelope: EventEnvelope): Promise<void> {
    await this.dispatchEnvelope(envelope);
  }

  getLastSeq(): bigint {
    return this.lastSeq;
  }
}
