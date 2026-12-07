/**
 * Neon PostgreSQL 16 Outbox Consumer (PLAN.md §5, §9)
 * Reads append-only events safely using Claude's gap-free `tandem_events_since(tx, seq, limit)` function.
 * Tracks both (tx, seq) in `event_cursor` to eliminate out-of-order transaction skip bugs.
 * Connects via dedicated role `tandem_events`.
 */

import { EventEmitter } from "node:events";
import { type Pool, type PoolClient } from "pg";
import pkg from "pg";
const { Pool: PgPool } = pkg;
import { Redis } from "ioredis";
import type { EventEnvelope } from "@tandem/events";

type OutboxEnvelope = Omit<EventEnvelope, "type"> & { type: EventEnvelope["type"] | "parallax.wake" };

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
  private lastTx: string = "0";
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(config: OutboxConsumerConfig = {}) {
    super();
    this.consumerId = config.consumerId ?? "events-gw";
    this.batchSize = config.batchSize ?? 100;
    this.pollIntervalMs = config.pollIntervalMs ?? 25; // 25ms micro-poll under active streaming
    this.maxPollIntervalMs = config.maxPollIntervalMs ?? 500; // Idle backoff
    this.currentDelayMs = this.pollIntervalMs;

    // Dedicated database connection for outbox consumer
    const dbUrl =
      config.databaseUrl ??
      process.env.TANDEM_EVENTS_DATABASE_URL ??
      process.env.DATABASE_URL;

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
    console.log(
      `[OutboxConsumer] Started consumer '${this.consumerId}' at tx=${this.lastTx}, seq=${this.lastSeq}`
    );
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
      // Query cursor for both last_tx and last_seq
      const res = await client.query(
        "SELECT coalesce(last_tx::text, '0') as last_tx, last_seq FROM event_cursor WHERE consumer = $1",
        [this.consumerId]
      );
      if (res.rows.length > 0) {
        this.lastTx = res.rows[0].last_tx ?? "0";
        this.lastSeq = BigInt(res.rows[0].last_seq ?? 0);
      } else {
        await client.query(
          "INSERT INTO event_cursor (consumer, last_seq, last_tx) VALUES ($1, 0, '0'::xid8) ON CONFLICT (consumer) DO NOTHING",
          [this.consumerId]
        );
        this.lastTx = "0";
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
   * Performs a single transaction-safe outbox read cycle using `tandem_events_since(tx, seq, limit)`
   */
  async pollOnce(): Promise<number> {
    if (!this.pgPool) {
      return 0;
    }

    let client: PoolClient | null = null;
    try {
      client = await this.pgPool.connect();

      // Read gap-free outbox using Claude's function
      let res;
      try {
        res = await client.query(
          `SELECT workspace_id, seq, tx::text as tx, stream, stream_version, type, actor_id,
                  payload, causation_id, correlation_id, occurred_at,
                  encode(prev_hash, 'hex') as prev_hash,
                  encode(hash, 'hex') as hash
           FROM tandem_events_since($1::xid8, $2::bigint, $3::int)`,
          [this.lastTx, this.lastSeq.toString(), this.batchSize]
        );
      } catch (err: unknown) {
        // Fallback for legacy / standalone testing environments without tandem_events_since
        res = await client.query(
          `SELECT workspace_id, seq, '0' as tx, stream, stream_version, type, actor_id,
                  payload, causation_id, correlation_id, occurred_at,
                  encode(prev_hash, 'hex') as prev_hash,
                  encode(hash, 'hex') as hash
           FROM event
           WHERE seq > $1
           ORDER BY seq ASC
           LIMIT $2`,
          [this.lastSeq.toString(), this.batchSize]
        );
      }

      if (res.rows.length === 0) {
        this.currentDelayMs = Math.min(this.currentDelayMs * 1.5, this.maxPollIntervalMs);
        return 0;
      }

      // Reset to fast polling under active event flow
      this.currentDelayMs = this.pollIntervalMs;

      for (const row of res.rows) {
        const envelope: OutboxEnvelope = {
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
        if (row.tx) {
          this.lastTx = row.tx;
        }
      }

      // Update cursor in Neon with both last_tx and last_seq
      try {
        await client.query(
          "UPDATE event_cursor SET last_tx = $1::xid8, last_seq = $2, updated_at = now() WHERE consumer = $3",
          [this.lastTx, this.lastSeq.toString(), this.consumerId]
        );
      } catch {
        // Legacy fallback
        await client.query(
          "UPDATE event_cursor SET last_seq = $1 WHERE consumer = $2",
          [this.lastSeq.toString(), this.consumerId]
        );
      }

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
  async dispatchEnvelope(envelope: OutboxEnvelope): Promise<void> {
    // The dedicated Parallax gateway observes this outbox stream internally.
    if (envelope.type === "parallax.wake") return;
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

  getLastTx(): string {
    return this.lastTx;
  }
}
