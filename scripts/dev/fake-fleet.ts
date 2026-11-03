// DEV FIXTURE: heartbeats two simulated developer laptops (a Mac and a
// Windows box) into /api/events with the genesis agent tokens, the same
// per-user path a real daemon uses. Runs for SECONDS (default 600).
//   node scripts/dev/fake-fleet.ts   (reads .env.genesis)
import { readFileSync } from "node:fs";

const env = Object.fromEntries(
  readFileSync(new URL("../../.env.genesis", import.meta.url), "utf8").split("\n").filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)),
);
const origin = process.env.TANDEM_E2E_ORIGIN ?? "http://localhost:8787";
const seconds = Number(process.env.SECONDS_TO_RUN ?? 600);

const nodes = [
  { token: env.TANDEM_CLAUDE_TOKEN, node_id: "mbp-atharva", os: "darwin", arch: "arm64", accel: "apple_silicon_metal", agents: ["claude"] },
  { token: env.TANDEM_ANTIGRAVITY_TOKEN, node_id: "win-studio", os: "win32", arch: "x64", accel: "nvidia_nvml", agents: ["antigravity"] },
];

for (const n of nodes) {
  const ws = new WebSocket(origin.replace(/^http/, "ws") + "/api/events", ["tandem-v1", `token.${n.token}`]);
  let t = 0;
  ws.onopen = () => {
    const beat = () => {
      t += 1;
      const wave = (base: number, amp: number) => Math.round(base + amp * Math.sin(t / 3 + n.node_id.length));
      ws.send(JSON.stringify({ op: "TELEMETRY", payload: {
        node_id: n.node_id, timestamp: Date.now(), os: n.os, arch: n.arch,
        cpu: { core_count: 12, utilization_percent: wave(45, 30), load_average_1m: 3, normalized_load: 0.3 },
        memory: { total_bytes: 32e9, available_bytes: 12e9, utilization_percent: wave(60, 15) },
        accelerator: { type: n.accel, vram_total_bytes: 0, vram_free_bytes: 0, gpu_utilization_percent: wave(20, 15) },
        thermals: { is_throttling: false, thermal_level: "nominal" }, power: { source: "ac_connected" },
        active_agents: n.agents, local_models_available: [],
      } }));
    };
    beat();
    setInterval(beat, 3000);
  };
  ws.onclose = () => console.log(`${n.node_id}: socket closed`);
}
setTimeout(() => process.exit(0), seconds * 1000);
console.log(`heartbeating ${nodes.length} nodes into ${origin} for ${seconds}s`);
