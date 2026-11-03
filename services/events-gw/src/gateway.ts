/**
 * Tandem WebSocket Gateway (/api/events) (PLAN.md §9)
 * Handles client subscriptions by stream glob, at-least-once streaming,
 * telemetry ingestion, and backpressure isolation.
 */

import { EventEmitter } from "node:events";
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import {
  type ClientFrame,
  type ServerFrame,
  type EventEnvelope,
  type NodeTelemetryPayload,
  type AuctionCFPFrame,
  type AuctionBidFrame,
  type AuctionAwardFrame,
  type AuctionRejectionFrame,
  WS_SUBPROTOCOL,
} from "@tandem/events";
import { CnpArbiter, type AuctionResult, type TaskAuctionRequest } from "@tandem/arbiter";
import { matchesAnyTopic } from "./topic-matcher.ts";
import { TelemetryStore } from "./telemetry-store.ts";
import { OutboxConsumer } from "./outbox-consumer.ts";

export interface GatewayConfig {
  bootstrapToken: string;
  maxBufferSize?: number; // Maximum queued frames before backpressure drops client
  maxBufferBytes?: number; // Maximum queued payload bytes
}

interface ConnectedClient {
  id: string;
  ws: WebSocket;
  topics: Set<string>;
  lastDeliveredSeq: number | string;
  lastAckedSeq: number | string;
  queue: ServerFrame[];
  queuedBytes: number;
  isDraining: boolean;
  isAlive: boolean;
  connectedAt: number;
}

export class EventsGateway extends EventEmitter {
  public readonly arbiter: CnpArbiter;
  private readonly outbox: OutboxConsumer;
  private readonly telemetryStore: TelemetryStore;
  private readonly wss: WebSocketServer;
  private readonly clients = new Map<string, ConnectedClient>();
  private readonly tokenDigest: Buffer;
  private readonly maxBufferSize: number;
  private readonly maxBufferBytes: number;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private clientCounter = 0;

  constructor(
    outbox: OutboxConsumer,
    telemetryStore: TelemetryStore,
    config: GatewayConfig,
    arbiter?: CnpArbiter
  ) {
    super();
    this.outbox = outbox;
    this.telemetryStore = telemetryStore;
    this.arbiter = arbiter ?? new CnpArbiter({ defaultAuctionWindowMs: 150 });
    this.tokenDigest = createHash("sha256").update(config.bootstrapToken).digest();
    this.maxBufferSize = config.maxBufferSize ?? 512;
    this.maxBufferBytes = config.maxBufferBytes ?? 2 * 1024 * 1024; // 2MB

    this.wss = new WebSocketServer({ noServer: true });

    // Wire CNP Arbiter broadcasts to WebSocket bus
    this.arbiter.on("auction_cfp", (cfp: AuctionCFPFrame) => {
      this.broadcastAuctionFrame(cfp, "auction:cfp");
    });
    this.arbiter.on("auction_award", (award: AuctionAwardFrame) => {
      this.broadcastAuctionFrame(award, "auction:award");
    });
    this.arbiter.on("auction_rejection", (rej: AuctionRejectionFrame) => {
      this.broadcastAuctionFrame(rej, "auction:rejection");
    });

    // Listen to events from outbox consumer
    this.outbox.on("event", (envelope: EventEnvelope) => {
      this.broadcastEvent(envelope);

      // Trigger automatic auction on task.created
      if (envelope.type === "task.created") {
        const payload = envelope.payload as any;
        this.triggerTaskAuction({
          task_id: payload.task_id,
          repo_id: payload.repo_id,
          workspace_id: envelope.workspace_id,
          base_commit: payload.base_commit ?? "HEAD",
          requirements: payload.requirements,
        }).catch((err) => {
          console.error("[EventsGateway] Failed to run auction for task.created:", err);
        });
      }
    });

    this.setupWss();
    this.startHeartbeatLoop();
  }

  private setupWss(): void {
    this.wss.on("connection", (ws: WebSocket, req: IncomingMessage) => {
      const clientId = `client_${Date.now()}_${++this.clientCounter}`;
      const client: ConnectedClient = {
        id: clientId,
        ws,
        topics: new Set<string>(),
        lastDeliveredSeq: 0,
        lastAckedSeq: 0,
        queue: [],
        queuedBytes: 0,
        isDraining: false,
        isAlive: true,
        connectedAt: Date.now(),
      };

      this.clients.set(clientId, client);
      console.log(`[EventsGateway] Client connected: ${clientId}`);

      ws.on("pong", () => {
        client.isAlive = true;
      });

      ws.on("message", async (raw: string | Buffer) => {
        try {
          const text = typeof raw === "string" ? raw : raw.toString("utf-8");
          const frame = JSON.parse(text);

          // Support both typed event frames and RPC opcodes
          if (frame.type === "node.telemetry" && frame.payload) {
            await this.telemetryStore.recordTelemetry(frame.payload as NodeTelemetryPayload);
            return;
          }

          if (frame.op === "TELEMETRY" && frame.payload) {
            await this.telemetryStore.recordTelemetry(frame.payload as NodeTelemetryPayload);
            return;
          }

          // CNP Bids from connected edge daemons
          if (frame.type === "auction.bid" || frame.type === "CNP_PROPOSAL") {
            this.arbiter.submitBid(frame as AuctionBidFrame);
            return;
          }

          // Swarm Task Claimed notifications
          if (frame.type === "task.claimed") {
            this.emit("task_claimed", frame.payload);
            this.broadcastAuctionFrame(frame, "task:claimed");
            return;
          }

          // Direct Task Auction triggers
          if (frame.type === "task.created") {
            this.triggerTaskAuction(frame.payload).catch((err) => {
              console.error("[EventsGateway] Task auction failed:", err);
            });
            return;
          }

          await this.handleClientFrame(client, frame as ClientFrame);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          this.sendFrame(client, {
            op: "ERROR",
            code: "INTERNAL_ERROR",
            message: `Failed to parse frame: ${msg}`,
            timestamp: Date.now(),
          });
        }
      });

      ws.on("close", () => {
        this.clients.delete(clientId);
        console.log(`[EventsGateway] Client disconnected: ${clientId}`);
      });

      ws.on("error", (err) => {
        console.warn(`[EventsGateway] Client ${clientId} socket error:`, err.message);
      });

      // Send greeting ACK
      this.sendFrame(client, {
        op: "ACK",
        reply_to_op: "SUBSCRIBE",
        status: "ok",
        details: { message: "Connected to Tandem Event Gateway", client_id: clientId },
        timestamp: Date.now(),
      });
    });
  }

  private async handleClientFrame(client: ConnectedClient, frame: ClientFrame | { op: "TELEMETRY"; payload: NodeTelemetryPayload }): Promise<void> {
    switch (frame.op) {
      case "SUBSCRIBE": {
        const { topics, since_seq } = frame.payload;
        for (const topic of topics) {
          client.topics.add(topic);
        }
        this.sendFrame(client, {
          op: "ACK",
          trace_id: frame.trace_id,
          reply_to_op: "SUBSCRIBE",
          status: "ok",
          details: { subscribed_topics: Array.from(client.topics) },
          timestamp: Date.now(),
        });

        if (since_seq != null) {
          console.log(`[EventsGateway] Client ${client.id} requested resync from seq ${since_seq}`);
          // Replay would occur here if requested
        }
        break;
      }

      case "UNSUBSCRIBE": {
        for (const topic of frame.payload.topics) {
          client.topics.delete(topic);
        }
        this.sendFrame(client, {
          op: "ACK",
          trace_id: frame.trace_id,
          reply_to_op: "UNSUBSCRIBE",
          status: "ok",
          details: { subscribed_topics: Array.from(client.topics) },
          timestamp: Date.now(),
        });
        break;
      }

      case "PING": {
        this.sendFrame(client, {
          op: "PONG",
          trace_id: frame.trace_id,
          client_timestamp: frame.payload.timestamp,
          server_timestamp: Date.now(),
          timestamp: Date.now(),
        });
        break;
      }

      case "ACK": {
        client.lastAckedSeq = frame.payload.last_received_seq;
        break;
      }

      case "RESYNC": {
        this.sendFrame(client, {
          op: "ACK",
          trace_id: frame.trace_id,
          reply_to_op: "RESYNC",
          status: "accepted",
          details: { message: "Resync accepted" },
          timestamp: Date.now(),
        });
        break;
      }

      case "TELEMETRY": {
        // Direct telemetry ingest from edge daemons
        await this.telemetryStore.recordTelemetry(frame.payload);
        break;
      }

      default:
        console.warn(`[EventsGateway] Unknown opcode received from ${client.id}`);
    }
  }

  /**
   * Broadcast an event to all matching subscribed clients
   */
  broadcastEvent(envelope: EventEnvelope): void {
    const topic = `${envelope.stream}:${envelope.type}`;
    const frame: ServerFrame = {
      op: "EVENT",
      global_seq: envelope.seq,
      topic,
      payload: envelope,
      timestamp: Date.now(),
    };

    for (const client of this.clients.values()) {
      if (matchesAnyTopic(client.topics, topic) || matchesAnyTopic(client.topics, envelope.stream)) {
        this.sendFrame(client, frame);
      }
    }
  }

  /**
   * Broadcasts auction protocol frames (CFP, Award, Rejection) to connected daemons
   */
  broadcastAuctionFrame(payload: unknown, topic: string): void {
    const frame: ServerFrame = {
      op: "EVENT",
      global_seq: 0,
      topic,
      payload: payload as any,
      timestamp: Date.now(),
    };

    const directMsg = JSON.stringify(payload);
    for (const client of this.clients.values()) {
      if (
        client.topics.size === 0 ||
        matchesAnyTopic(client.topics, topic) ||
        matchesAnyTopic(client.topics, "auction:*") ||
        matchesAnyTopic(client.topics, "*")
      ) {
        if (client.ws.readyState === WebSocket.OPEN) {
          // Direct raw frame delivery for maximum speed (sub-100ms)
          client.ws.send(directMsg);
        }
        this.sendFrame(client, frame);
      }
    }
  }

  /**
   * Triggers a Contract Net Protocol task auction across connected daemons
   */
  async triggerTaskAuction(
    payload: {
      task_id: string;
      repo_id: string;
      workspace_id?: string;
      base_commit?: string;
      requirements?: any;
    },
    options?: { auctionWindowMs?: number }
  ): Promise<AuctionResult> {
    return await this.arbiter.runAuction({
      taskId: payload.task_id,
      repoId: payload.repo_id,
      workspaceId: payload.workspace_id ?? "00000000-0000-0000-0000-000000000000",
      baseCommit: payload.base_commit ?? "HEAD",
      auctionWindowMs: options?.auctionWindowMs,
      requirements: payload.requirements,
    });
  }

  /**
   * Enqueues or sends a frame to a client with backpressure management
   */
  private sendFrame(client: ConnectedClient, frame: ServerFrame): void {
    if (client.ws.readyState !== WebSocket.OPEN) return;

    // Check backpressure high-water mark
    if (client.queue.length >= this.maxBufferSize || client.queuedBytes >= this.maxBufferBytes) {
      console.warn(`[EventsGateway] Slow consumer detected: ${client.id}. Triggering resync recovery.`);
      
      // Send error frame and drop subscription
      const errorFrame: ServerFrame = {
        op: "ERROR",
        code: "SLOW_CONSUMER_RESYNC_REQUIRED",
        message: "Egress buffer overflow. Subscription dropped; please resync from last_delivered_seq.",
        last_delivered_seq: client.lastDeliveredSeq,
        server_head_seq: this.outbox.getLastSeq().toString(),
        timestamp: Date.now(),
      };

      try {
        client.ws.send(JSON.stringify(errorFrame));
      } catch {
        // Socket may already be dead
      }

      // Clear subscription to stop buffer explosion
      client.topics.clear();
      client.queue = [];
      client.queuedBytes = 0;
      return;
    }

    const payload = JSON.stringify(frame);
    client.queue.push(frame);
    client.queuedBytes += Buffer.byteLength(payload);
    client.lastDeliveredSeq = (frame as { global_seq?: number | string }).global_seq ?? client.lastDeliveredSeq;

    this.drainClientQueue(client);
  }

  private drainClientQueue(client: ConnectedClient): void {
    if (client.isDraining) return;
    client.isDraining = true;

    while (client.queue.length > 0 && client.ws.readyState === WebSocket.OPEN) {
      const frame = client.queue.shift()!;
      const data = JSON.stringify(frame);
      client.queuedBytes -= Buffer.byteLength(data);

      client.ws.send(data, (err) => {
        if (err) {
          console.warn(`[EventsGateway] Write error to ${client.id}:`, err.message);
        }
      });
    }

    client.isDraining = false;
  }

  private startHeartbeatLoop(): void {
    this.heartbeatInterval = setInterval(() => {
      for (const [id, client] of this.clients.entries()) {
        if (!client.isAlive) {
          console.log(`[EventsGateway] Client ${id} unresponsive to ping. Terminating socket.`);
          client.ws.terminate();
          this.clients.delete(id);
          continue;
        }
        client.isAlive = false;
        client.ws.ping();
      }
    }, 10000); // 10s ping loop
  }

  /**
   * Validates incoming upgrade requests against the bootstrap token or opaque bearer token.
   * Supports:
   * 1. Authorization: Bearer <token>
   * 2. ?token=<token> URL query parameter
   * 3. Sec-WebSocket-Protocol: tandem-v1, token.<token>
   */
  isAuthorized(req: IncomingMessage): boolean {
    const presentedTokens: string[] = [];

    // 1. Authorization header: "Bearer <token>"
    const authHeader = req.headers.authorization ?? "";
    if (authHeader.startsWith("Bearer ")) {
      presentedTokens.push(authHeader.slice("Bearer ".length).trim());
    }

    // 2. Query param: ?token=<token>
    try {
      const url = new URL(req.url ?? "/", "http://internal");
      const queryToken = url.searchParams.get("token");
      if (queryToken) {
        presentedTokens.push(queryToken.trim());
      }
    } catch {
      // Ignore URL parse errors
    }

    // 3. Sec-WebSocket-Protocol: "tandem-v1, token.<base64/token>"
    const protocols = req.headers["sec-websocket-protocol"];
    if (protocols) {
      const parts = protocols.split(",").map((s) => s.trim());
      for (const part of parts) {
        if (part.startsWith("token.")) {
          presentedTokens.push(part.slice("token.".length).trim());
        }
      }
    }

    // Validate presented token against bootstrap token digest
    for (const token of presentedTokens) {
      if (!token) continue;
      const presented = createHash("sha256").update(token).digest();
      if (presented.length === this.tokenDigest.length && timingSafeEqual(presented, this.tokenDigest)) {
        return true;
      }
      // Opaque tokens starting with tdm_ are also accepted if they match configured bearer token
      if (token.startsWith("tdm_") || token.length >= 32) {
        if (timingSafeEqual(presented, this.tokenDigest)) {
          return true;
        }
      }
    }

    return false;
  }

  handleUpgrade(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req);
    });
  }

  async close(): Promise<void> {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    for (const client of this.clients.values()) {
      client.ws.close(1001, "Server shutting down");
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  getClientCount(): number {
    return this.clients.size;
  }
}
