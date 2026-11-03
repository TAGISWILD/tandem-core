/**
 * Tandem WebSocket Wire Protocol & Framing Types (PLAN.md §9)
 * Used by `/api/events` gateway and client edge nodes.
 */

import type { EventEnvelope } from "./events.ts";
import type { NodeTelemetryPayload } from "./telemetry.ts";

export const WS_SUBPROTOCOL = "tandem-v1";

export type ClientOpcode = "SUBSCRIBE" | "UNSUBSCRIBE" | "PING" | "RESYNC" | "ACK";
export type ServerOpcode = "EVENT" | "ACK" | "PONG" | "ERROR" | "RECONNECT_REQUIRED" | "TELEMETRY";

export interface ClientFrameBase {
  op: ClientOpcode;
  trace_id: string;
  client_seq?: number;
}

export interface ClientSubscribeFrame extends ClientFrameBase {
  op: "SUBSCRIBE";
  payload: {
    /** Stream globs: e.g. ["repo:r_123:*", "task:t_456:ObservationEmitted", "entity:ts:src/*"] */
    topics: string[];
    /** Sequence ID to replay from if reconnecting (optional) */
    since_seq?: number | string;
  };
}

export interface ClientUnsubscribeFrame extends ClientFrameBase {
  op: "UNSUBSCRIBE";
  payload: {
    topics: string[];
  };
}

export interface ClientPingFrame extends ClientFrameBase {
  op: "PING";
  payload: {
    timestamp: number;
  };
}

export interface ClientResyncFrame extends ClientFrameBase {
  op: "RESYNC";
  payload: {
    workspace_id: string;
    since_seq: number | string;
    topics?: string[];
    batch_size?: number;
  };
}

export interface ClientAckFrame extends ClientFrameBase {
  op: "ACK";
  payload: {
    last_received_seq: number | string;
  };
}

export type ClientFrame =
  | ClientSubscribeFrame
  | ClientUnsubscribeFrame
  | ClientPingFrame
  | ClientResyncFrame
  | ClientAckFrame;

// ── Server Frames ──────────────────────────────────────────────────────

export interface ServerFrameBase {
  op: ServerOpcode;
  trace_id?: string;
  timestamp: number;
}

export interface ServerEventFrame extends ServerFrameBase {
  op: "EVENT";
  global_seq: number | string;
  topic: string;
  payload: EventEnvelope;
}

export interface ServerAckFrame extends ServerFrameBase {
  op: "ACK";
  reply_to_op: ClientOpcode;
  status: "ok" | "accepted";
  details?: Record<string, unknown>;
}

export interface ServerPongFrame extends ServerFrameBase {
  op: "PONG";
  client_timestamp: number;
  server_timestamp: number;
}

export interface ServerErrorFrame extends ServerFrameBase {
  op: "ERROR";
  code:
    | "AUTH_FAILED"
    | "INVALID_TOPIC_GLOB"
    | "SLOW_CONSUMER_RESYNC_REQUIRED"
    | "BUFFER_OVERFLOW"
    | "INTERNAL_ERROR";
  message: string;
  last_delivered_seq?: number | string;
  server_head_seq?: number | string;
}

export interface ServerReconnectRequiredFrame extends ServerFrameBase {
  op: "RECONNECT_REQUIRED";
  reason: string;
  reconnect_after_ms: number;
}

/** A node heartbeat, fanned out to `telemetry` / `telemetry:<node_id>` subscribers. */
export interface ServerTelemetryFrame extends ServerFrameBase {
  op: "TELEMETRY";
  payload: NodeTelemetryPayload;
}

export type ServerFrame =
  | ServerEventFrame
  | ServerAckFrame
  | ServerPongFrame
  | ServerErrorFrame
  | ServerReconnectRequiredFrame
  | ServerTelemetryFrame;
