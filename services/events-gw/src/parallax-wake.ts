import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";

const POLL_MS = 500;
const BATCH_SIZE = 128;
const WAKE = '{"type":"wake"}';

type Status = { slot: number; pulse: string };
type Observe = (hashes: Buffer[]) => Promise<Status[]>;
type Subscription = { hash: Buffer; key: string; lastPulse?: string };

export class ParallaxWakeGateway {
  private readonly server = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
  private readonly subscriptions = new Map<WebSocket, Subscription>();
  private timer?: NodeJS.Timeout;
  private polling = false;
  private closed = false;

  private readonly observe: Observe;

  constructor(observe: Observe) {
    this.observe = observe;
  }

  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on("error", () => socket.destroy());
    const match = /^Bearer ([^\s,]+)$/i.exec(req.headers.authorization ?? "");
    if (!match || this.closed) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      return;
    }

    const hash = createHash("sha256").update(match[1]).digest();
    try {
      const allowed = await this.observe([hash]);
      if (socket.destroyed) return;
      if (this.closed || !allowed.some((entry) => entry.slot === 1)) {
        socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        return;
      }
      this.server.handleUpgrade(req, socket, head, (ws) => {
        this.subscriptions.set(ws, { hash, key: hash.toString("hex") });
        ws.on("close", () => this.subscriptions.delete(ws));
        ws.on("error", () => ws.terminate());
        ws.on("message", () => ws.close(1008, "wake-up subscription only"));
        // A fresh observation at delivery also sends an initial wake so a
        // reconnect catches up even if a prior wake was missed.
        this.schedule();
      });
    } catch {
      socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
    }
  }

  private schedule(): void {
    if (this.closed || this.timer || this.polling || this.subscriptions.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.polling = true;
      void this.poll().catch(() => {
        for (const ws of this.subscriptions.keys()) ws.close(1011, "subscription unavailable");
      }).finally(() => {
        this.polling = false;
        this.schedule();
      });
    }, POLL_MS);
    this.timer.unref();
  }

  private async poll(): Promise<void> {
    const groups = new Map<string, { hash: Buffer; sockets: WebSocket[] }>();
    for (const [ws, subscription] of this.subscriptions) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const group = groups.get(subscription.key);
      if (group) group.sockets.push(ws);
      else groups.set(subscription.key, { hash: subscription.hash, sockets: [ws] });
    }
    const pending = [...groups.values()];
    for (let offset = 0; offset < pending.length && !this.closed; offset += BATCH_SIZE) {
      const batch = pending.slice(offset, offset + BATCH_SIZE);
      const authorised = new Map((await this.observe(batch.map(({ hash }) => hash)))
        .map(({ slot, pulse }) => [slot, pulse]));
      for (const [index, group] of batch.entries()) {
        const pulse = authorised.get(index + 1);
        for (const ws of group.sockets) {
          const subscription = this.subscriptions.get(ws);
          if (this.closed || ws.readyState !== WebSocket.OPEN || !subscription) continue;
          if (pulse === undefined) {
            ws.close(1008, "subscription unavailable");
          } else if (pulse !== subscription.lastPulse && ws.bufferedAmount === 0) {
            subscription.lastPulse = pulse;
            ws.send(WAKE, (error) => { if (error) ws.terminate(); });
          }
        }
      }
    }
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    for (const ws of this.subscriptions.keys()) ws.terminate();
    this.subscriptions.clear();
    this.server.close();
  }
}
