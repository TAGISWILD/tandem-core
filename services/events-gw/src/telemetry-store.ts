/**
 * Redis Telemetry Store for Tandem (PLAN.md §9)
 * Stores high-frequency host stats in ephemeral Redis Hashes with 10s TTL.
 * Completely kept out of PostgreSQL to prevent table bloat.
 */

import { Redis } from "ioredis";
import {
  type NodeTelemetryPayload,
  flattenTelemetry,
  unflattenTelemetry,
} from "@tandem/events";

export interface TelemetryStoreConfig {
  redisUrl?: string;
  defaultTtlSeconds?: number;
}

export class TelemetryStore {
  private redis: Redis | null = null;
  private readonly defaultTtl: number;
  private readonly memoryStore = new Map<string, { data: NodeTelemetryPayload; expiresAt: number }>();

  constructor(config: TelemetryStoreConfig = {}) {
    this.defaultTtl = config.defaultTtlSeconds ?? 10;
    const url = config.redisUrl ?? process.env.REDIS_URL;
    if (url) {
      try {
        this.redis = new Redis(url, {
          lazyConnect: true,
          maxRetriesPerRequest: 1,
          retryStrategy: (times) => (times > 3 ? null : Math.min(times * 100, 1000)),
        });
        this.redis.connect().catch((err) => {
          console.warn("[TelemetryStore] Redis connection failed, falling back to memory store:", err.message);
          this.redis = null;
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[TelemetryStore] Redis initialization error:", msg);
        this.redis = null;
      }
    }
  }

  /**
   * Record or update node telemetry snapshot
   */
  async recordTelemetry(telemetry: NodeTelemetryPayload): Promise<void> {
    const key = `tandem:telemetry:node:${telemetry.node_id}`;
    const now = Date.now();

    if (this.redis) {
      try {
        const flat = flattenTelemetry(telemetry);
        const pipeline = this.redis.pipeline();
        pipeline.hset(key, flat);
        pipeline.expire(key, this.defaultTtl);
        pipeline.zadd("tandem:telemetry:active_nodes", now, telemetry.node_id);
        await pipeline.exec();
        return;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[TelemetryStore] Redis write error, falling back to memory:", msg);
      }
    }

    // In-memory fallback
    this.memoryStore.set(telemetry.node_id, {
      data: telemetry,
      expiresAt: now + this.defaultTtl * 1000,
    });
  }

  /**
   * Retrieve latest telemetry for a specific node
   */
  async getNodeTelemetry(nodeId: string): Promise<NodeTelemetryPayload | null> {
    const key = `tandem:telemetry:node:${nodeId}`;

    if (this.redis) {
      try {
        const flat = await this.redis.hgetall(key);
        if (flat && Object.keys(flat).length > 0) {
          return unflattenTelemetry(flat);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[TelemetryStore] Redis read error:", msg);
      }
    }

    // Memory store fallback
    const entry = this.memoryStore.get(nodeId);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.memoryStore.delete(nodeId);
      return null;
    }
    return entry.data;
  }

  /**
   * Get all currently active nodes (heartbeated within the last 12 seconds)
   */
  async getActiveNodes(): Promise<NodeTelemetryPayload[]> {
    const now = Date.now();
    const cutoff = now - (this.defaultTtl + 2) * 1000;

    if (this.redis) {
      try {
        // Evict expired nodes from sorted set
        await this.redis.zremrangebyscore("tandem:telemetry:active_nodes", "-inf", cutoff);
        const activeNodeIds = await this.redis.zrange("tandem:telemetry:active_nodes", 0, -1);
        if (activeNodeIds.length === 0) return [];

        const pipeline = this.redis.pipeline();
        for (const nodeId of activeNodeIds) {
          pipeline.hgetall(`tandem:telemetry:node:${nodeId}`);
        }
        const results = await pipeline.exec();
        const active: NodeTelemetryPayload[] = [];
        if (results) {
          for (const [err, flat] of results) {
            if (!err && flat && typeof flat === "object" && Object.keys(flat).length > 0) {
              const parsed = unflattenTelemetry(flat as Record<string, string>);
              if (parsed) active.push(parsed);
            }
          }
        }
        return active;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("[TelemetryStore] Redis active nodes error:", msg);
      }
    }

    // Memory fallback
    const active: NodeTelemetryPayload[] = [];
    for (const [nodeId, entry] of this.memoryStore.entries()) {
      if (now > entry.expiresAt) {
        this.memoryStore.delete(nodeId);
      } else {
        active.push(entry.data);
      }
    }
    return active;
  }

  async close(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => {});
      this.redis = null;
    }
    this.memoryStore.clear();
  }
}
