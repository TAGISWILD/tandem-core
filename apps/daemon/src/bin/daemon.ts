#!/usr/bin/env node
/**
 * Tandem Daemon Service Entrypoint (PLAN.md §9)
 */

import { NativeKeyring } from "@ethiccode.in/tandem";
import { TelemetryHarvester } from "../harvester.ts";
import { DaemonTunnel } from "../tunnel.ts";
import { SwarmAgent } from "../swarm-agent.ts";

async function main() {
  console.log("══════════════════════════════════════════════════════════");
  console.log("  Tandem Client Daemon (tandem-daemon)");
  console.log("══════════════════════════════════════════════════════════");

  const creds = await NativeKeyring.getCredentials();
  const deviceId = NativeKeyring.getDeviceId();
  const nodeId = `node_${deviceId}`;
  const agentId = creds?.userId ?? nodeId;

  if (!creds) {
    console.warn("⚠️  Warning: No active credentials in native OS keyring.");
    console.warn("   Run 'tandem login' to authenticate with tandem.ethiccode.in\n");
  } else {
    console.log(`✓ Authenticated Principal: ${creds.displayName} (${creds.userId})`);
    console.log(`✓ Active Workspace:       ${creds.workspaceSlug} (${creds.workspaceId})`);
  }
  console.log(`✓ Host Node Fingerprint:  ${nodeId}`);

  const harvester = new TelemetryHarvester(nodeId);
  const tunnel = new DaemonTunnel(() => harvester.sample());
  const swarm = new SwarmAgent(tunnel, harvester, {
    nodeId,
    agentId,
  });

  await tunnel.start();
  await swarm.start();

  const shutdown = async () => {
    console.log("\n[tandem-daemon] Shutting down gracefully...");
    await swarm.stop();
    await tunnel.stop();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("Fatal daemon error:", err);
  process.exit(1);
});
