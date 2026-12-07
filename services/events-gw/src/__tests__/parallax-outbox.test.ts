import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventEnvelope } from "@tandem/events";
import { OutboxConsumer } from "../outbox-consumer.ts";

test("Parallax wake outbox rows stay out of general event fan-out", async () => {
  const outbox = new OutboxConsumer();
  const seen: EventEnvelope[] = [];
  outbox.on("event", (event: EventEnvelope) => seen.push(event));
  const event: Parameters<OutboxConsumer["dispatchEnvelope"]>[0] = {
    workspace_id: "fixture", stream: "parallax:wake", type: "parallax.wake", seq: 1, stream_version: 1,
    actor_id: "service", payload: {}, occurred_at: new Date(0).toISOString(), prev_hash: null, hash: "fixture",
  };
  await outbox.dispatchEnvelope(event);
  assert.deepEqual(seen, []);
  const general: EventEnvelope = { ...event, type: "system.genesis" };
  await outbox.dispatchEnvelope(general);
  assert.deepEqual(seen, [general]);
});
