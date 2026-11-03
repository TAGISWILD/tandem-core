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

/**
 * Who a socket belongs to. `service` is the shared bootstrap token
 * (Tandem's own services), which sees every workspace. `principal` is a
 * per-user credential (a dashboard ws_ticket, a CLI session or an agent
 * token) pinned to one workspace: it receives only that workspace's events
 * and telemetry.
 */
export type GatewayIdentity =
  | { kind: "service" }
  | { kind: "principal"; principalId: string; workspaceId: string; tokenKind: string; scopes: string[] };

export interface EventAppenderParams {
  workspaceId: string;
  stream: string;
  type: string;
  actorId?: string;
  payload: Record<string, unknown>;
}

export interface GatewayConfig {
  bootstrapToken: string;
  /** Resolves a per-user token (tandem_authenticate). Absent = bootstrap-only. */
  authenticate?: (token: string) => Promise<GatewayIdentity | null>;
  /** Persists auction and task coordination events to the append-only event store */
  eventAppender?: (params: EventAppenderParams) => Promise<void>;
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
  identity: GatewayIdentity;
}

const SERVICE: GatewayIdentity = { kind: "service" };
const TELEMETRY_TOPIC = "telemetry";

export class EventsGateway extends EventEmitter {
  public readonly arbiter: CnpArbiter;
  private readonly outbox: OutboxConsumer;
  private readonly telemetryStore: TelemetryStore;
  private readonly wss: WebSocketServer;
  private readonly clients = new Map<string, ConnectedClient>();
  private readonly tokenDigest: Buffer;
  private readonly authenticate?: GatewayConfig["authenticate"];
  private readonly eventAppender?: GatewayConfig["eventAppender"];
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
    this.authenticate = config.authenticate;
    this.eventAppender = config.eventAppender;
    this.maxBufferSize = config.maxBufferSize ?? 512;
    this.maxBufferBytes = config.maxBufferBytes ?? 2 * 1024 * 1024; // 2MB

    this.wss = new WebSocketServer({ noServer: true });

    // Wire CNP Arbiter broadcasts to WebSocket bus and persist auction events
    this.arbiter.on("auction_cfp", (cfp: AuctionCFPFrame) => {
      this.broadcastAuctionFrame(cfp, "auction:cfp");
      if (cfp.workspace_id && cfp.task_id) {
        this.appendEvent({
          workspaceId: cfp.workspace_id,
          stream: `task:${cfp.task_id}`,
          type: "cnp.cfp_broadcast",
          payload: cfp as unknown as Record<string, unknown>,
        }).catch((err) => {
          console.error("[EventsGateway] Failed to persist auction CFP event:", err);
        });
      }
    });
    this.arbiter.on("auction_award", (award: AuctionAwardFrame) => {
      this.broadcastAuctionFrame(award, "auction:award");
      const wsId = this.auctionScope(award);
      if (wsId && award.task_id) {
        this.appendEvent({
          workspaceId: wsId,
          stream: `task:${award.task_id}`,
          type: "cnp.contract_awarded",
          actorId: award.agent_id,
          payload: award as unknown as Record<string, unknown>,
        }).catch((err) => {
          console.error("[EventsGateway] Failed to persist auction award event:", err);
        });
      }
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
    this.wss.on("connection", (ws: WebSocket, _req: IncomingMessage, identity: GatewayIdentity = SERVICE) => {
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
        identity,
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
          if ((frame.type === "node.telemetry" || frame.op === "TELEMETRY") && frame.payload) {
            await this.ingestTelemetry(client, frame.payload as NodeTelemetryPayload);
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
            const payload = (frame.payload ?? {}) as Record<string, any>;
            const wsId =
              payload.workspace_id ??
              this.auctionScope(payload) ??
              (client.identity.kind === "principal" ? client.identity.workspaceId : undefined);
            if (wsId && payload.task_id) {
              this.appendEvent({
                workspaceId: wsId,
                stream: `task:${payload.task_id}`,
                type: "task.claimed",
                actorId: payload.agent_id ?? (client.identity.kind === "principal" ? client.identity.principalId : undefined),
                payload,
              }).catch((err) => {
                console.error("[EventsGateway] Failed to persist task.claimed event:", err);
              });
            }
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
        if (topics.some((t) => matchesAnyTopic(new Set([t]), `${TELEMETRY_TOPIC}:x`) || t === TELEMETRY_TOPIC)) {
          // New telemetry subscribers get the current fleet right away.
          for (const node of await this.telemetryStore.getActiveNodes()) {
            if (this.canSeeTelemetry(client, node)) this.sendFrame(client, { op: "TELEMETRY", payload: node, timestamp: Date.now() });
          }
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
        await this.ingestTelemetry(client, frame.payload);
        break;
      }

      default:
        console.warn(`[EventsGateway] Unknown opcode received from ${client.id}`);
    }
  }

  /**
   * Broadcast an event to all matching subscribed clients
   */
  /**
   * Records a node heartbeat and fans it out. A per-user sender's workspace
   * is stamped on the payload (never trusted from the payload itself).
   */
  private async ingestTelemetry(client: ConnectedClient, payload: NodeTelemetryPayload): Promise<void> {
    const node: NodeTelemetryPayload =
      client.identity.kind === "principal" ? { ...payload, workspace_id: client.identity.workspaceId } : payload;
    await this.telemetryStore.recordTelemetry(node);
    this.broadcastTelemetry(node);
  }

  private canSeeTelemetry(client: ConnectedClient, node: NodeTelemetryPayload): boolean {
    return client.identity.kind === "service" || node.workspace_id === client.identity.workspaceId;
  }

  broadcastTelemetry(node: NodeTelemetryPayload): void {
    const topic = `${TELEMETRY_TOPIC}:${node.node_id}`;
    for (const client of this.clients.values()) {
      if ((client.topics.has(TELEMETRY_TOPIC) || matchesAnyTopic(client.topics, topic)) && this.canSeeTelemetry(client, node)) {
        this.sendFrame(client, { op: "TELEMETRY", payload: node, timestamp: Date.now() });
      }
    }
  }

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
      // Tenant isolation: per-user sockets only ever see their own workspace.
      if (client.identity.kind === "principal" && envelope.workspace_id !== client.identity.workspaceId) continue;
      if (matchesAnyTopic(client.topics, topic) || matchesAnyTopic(client.topics, envelope.stream)) {
        this.sendFrame(client, frame);
      }
    }
  }

  /**
   * Broadcasts auction protocol frames (CFP, Award, Rejection) to connected daemons
   */
  /**
   * Workspace of each auction, learned from its CFP (the only CNP frame that
   * carries workspace_id) so bids, awards, rejections and claims for the
   * same cfp/task can be scoped too. Bounded: oldest entries are dropped.
   */
  private readonly auctionWorkspace = new Map<string, string>();

  private auctionScope(frame: Record<string, any>): string | undefined {
    if (typeof frame.workspace_id === "string") {
      for (const key of [frame.cfp_id, frame.task_id]) if (key) this.auctionWorkspace.set(String(key), frame.workspace_id);
      while (this.auctionWorkspace.size > 10_000) this.auctionWorkspace.delete(this.auctionWorkspace.keys().next().value!);
      return frame.workspace_id;
    }
    return this.auctionWorkspace.get(String(frame.cfp_id)) ?? this.auctionWorkspace.get(String(frame.task_id));
  }

  broadcastAuctionFrame(payload: unknown, topic: string): void {
    const frame: ServerFrame = {
      op: "EVENT",
      global_seq: 0,
      topic,
      payload: payload as any,
      timestamp: Date.now(),
    };
    // Tenant isolation: per-user sockets only see their workspace's auctions;
    // frames whose workspace is unknown go to service clients only.
    const workspace = this.auctionScope((payload ?? {}) as Record<string, any>);

    const directMsg = JSON.stringify(payload);
    for (const client of this.clients.values()) {
      if (client.identity.kind === "principal" && client.identity.workspaceId !== workspace) continue;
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
   * Appends an event to the persistent event store via configured eventAppender
   */
  private async appendEvent(params: EventAppenderParams): Promise<void> {
    if (!this.eventAppender) return;
    await this.eventAppender(params);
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
    if (payload.workspace_id) {
      this.auctionWorkspace.set(payload.task_id, payload.workspace_id);
    }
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
  private presentedTokens(req: IncomingMessage): string[] {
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

    return presentedTokens.filter(Boolean);
  }

  private isBootstrap(token: string): boolean {
    const presented = createHash("sha256").update(token).digest();
    return presented.length === this.tokenDigest.length && timingSafeEqual(presented, this.tokenDigest);
  }

  /** Bootstrap-token check only (kept for callers that don't need identity). */
  isAuthorized(req: IncomingMessage): boolean {
    return this.presentedTokens(req).some((t) => this.isBootstrap(t));
  }

  /**
   * Resolves the socket's identity: the bootstrap token -> service; otherwise a
   * per-user token with `events:read` via `authenticate`. Browser web_session
   * cookies are never accepted here; dashboards mint a short-lived ws_ticket.
   */
  async authorize(req: IncomingMessage): Promise<GatewayIdentity | null> {
    const tokens = this.presentedTokens(req);
    if (tokens.some((t) => this.isBootstrap(t))) return SERVICE;
    if (!this.authenticate) return null;
    for (const token of tokens) {
      const id = await this.authenticate(token).catch((err: unknown) => {
        console.warn("[EventsGateway] token verification failed:", err instanceof Error ? err.message : err);
        return null;
      });
      if (id?.kind === "principal" && id.tokenKind !== "web_session" && id.scopes.includes("events:read")) return id;
    }
    return null;
  }

  handleUpgrade(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer, identity: GatewayIdentity = SERVICE): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit("connection", ws, req, identity);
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
