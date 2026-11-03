/**
 * Outbound-Only Persistent WebSocket Tunnel (PLAN.md §9)
 * Traverses corporate NATs and firewalls without inbound port opening.
 * Transmits telemetry heartbeats and ingests agent events.
 */

import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import { NativeKeyring } from "@ethiccode.in/tandem";
import type { NodeTelemetryPayload, ServerFrame } from "@tandem/events";

export interface TunnelConfig {
  gatewayUrl?: string;
  heartbeatIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
}

export class DaemonTunnel extends EventEmitter {
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private reconnectAttempts = 0;
  private readonly gatewayUrl: string;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly getTelemetry: () => NodeTelemetryPayload;

  constructor(
    getTelemetry: () => NodeTelemetryPayload,
    config: TunnelConfig = {}
  ) {
    super();
    this.getTelemetry = getTelemetry;
    this.gatewayUrl =
      config.gatewayUrl ??
      process.env.TANDEM_GATEWAY_URL ??
      "wss://tandem.ethiccode.in/api/events";
    this.heartbeatIntervalMs = config.heartbeatIntervalMs ?? 5000;
    this.reconnectBaseMs = config.reconnectBaseMs ?? 1000;
    this.reconnectMaxMs = config.reconnectMaxMs ?? 30000;
  }

  async start(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.isRunning = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.ws) {
      this.ws.close(1000, "Daemon shutting down");
      this.ws = null;
    }
  }

  private async connect(): Promise<void> {
    if (!this.isRunning) return;

    // Retrieve active token from native OS keyring
    const creds = await NativeKeyring.getCredentials();
    const token = creds?.token ?? process.env.TANDEM_BOOTSTRAP_TOKEN ?? "";

    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    try {
      const protocols = token ? ["tandem-v1", `token.${token}`] : ["tandem-v1"];
      this.ws = new WebSocket(this.gatewayUrl, protocols, {
        headers,
      });

      this.ws.on("open", () => {
        console.log(`[DaemonTunnel] Connected to gateway: ${this.gatewayUrl}`);
        this.reconnectAttempts = 0;
        this.startHeartbeat();
        this.subscribe(["auction:*", "task:*"]);
        this.emit("connected");
      });

      this.ws.on("message", (raw: string | Buffer) => {
        try {
          const frame = JSON.parse(raw.toString());

          // Route typed auction frames
          if (frame.type === "auction.cfp" || frame.type === "CNP_CFP") {
            this.emit("auction_cfp", frame);
          } else if (frame.type === "auction.award" || frame.type === "CNP_AWARD") {
            this.emit("auction_award", frame);
          } else if (frame.type === "auction.rejection" || frame.type === "CNP_REJECTION") {
            this.emit("auction_rejection", frame);
          }

          // Also inspect wrapped ServerFrame events
          if (frame.op === "EVENT" && frame.payload) {
            const inner = frame.payload;
            if (inner.type === "auction.cfp" || inner.type === "CNP_CFP") {
              this.emit("auction_cfp", inner);
            } else if (inner.type === "auction.award" || inner.type === "CNP_AWARD") {
              this.emit("auction_award", inner);
            } else if (inner.type === "auction.rejection" || inner.type === "CNP_REJECTION") {
              this.emit("auction_rejection", inner);
            }
          }

          this.emit("frame", frame);
        } catch {
          // Ignore unparseable frames
        }
      });

      this.ws.on("close", (code, reason) => {
        console.warn(`[DaemonTunnel] Disconnected (${code}): ${reason.toString() || "Socket closed"}`);
        this.stopHeartbeat();
        this.scheduleReconnect();
      });

      this.ws.on("error", (err) => {
        console.warn(`[DaemonTunnel] Connection error:`, err.message);
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[DaemonTunnel] Failed to initialize socket:`, msg);
      this.scheduleReconnect();
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.sendTelemetry();
    }, this.heartbeatIntervalMs);

    // Send initial telemetry immediately
    this.sendTelemetry();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private sendTelemetry(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const telemetry = this.getTelemetry();

    // Transmit typed telemetry frame directly over authenticated WebSocket
    const frame = {
      type: "node.telemetry",
      payload: telemetry,
    };

    this.ws.send(JSON.stringify(frame), (err) => {
      if (err) console.warn("[DaemonTunnel] Telemetry send error:", err.message);
    });
  }

  private scheduleReconnect(): void {
    if (!this.isRunning) return;
    const delay = Math.min(
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts++),
      this.reconnectMaxMs
    );
    console.log(`[DaemonTunnel] Reconnecting in ${delay}ms...`);
    this.reconnectTimer = setTimeout(() => {
      this.connect();
    }, delay);
  }

  subscribe(topics: string[]): void {
    this.send({
      op: "SUBSCRIBE",
      trace_id: `sub_${Date.now()}`,
      payload: { topics },
    });
  }

  send(data: unknown): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(data));
    }
  }
}
