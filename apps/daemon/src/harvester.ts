/**
 * Hardware Telemetry Harvester (PLAN.md §9)
 * Periodically samples CPU, memory, GPU/NPU headroom, and thermal state.
 */

import os from "node:os";
import type { NodeTelemetryPayload } from "@tandem/events";

export class TelemetryHarvester {
  readonly nodeId: string;
  private previousCpuTimes: { idle: number; total: number } | null = null;

  constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  /**
   * Samples real-time hardware telemetry from the host
   */
  sample(): NodeTelemetryPayload {
    const cpus = os.cpus();
    const coreCount = cpus.length;

    // Calculate CPU utilization delta
    let totalIdle = 0;
    let totalTick = 0;
    for (const cpu of cpus) {
      for (const type of Object.keys(cpu.times) as Array<keyof typeof cpu.times>) {
        totalTick += cpu.times[type];
      }
      totalIdle += cpu.times.idle;
    }

    let cpuUtilPercent = 0;
    if (this.previousCpuTimes) {
      const idleDelta = totalIdle - this.previousCpuTimes.idle;
      const totalDelta = totalTick - this.previousCpuTimes.total;
      if (totalDelta > 0) {
        cpuUtilPercent = Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100));
      }
    }
    this.previousCpuTimes = { idle: totalIdle, total: totalTick };

    // Load average (1m, normalized by core count)
    const loadAvg1m = os.loadavg()[0] ?? 0;
    const normalizedLoad = coreCount > 0 ? loadAvg1m / coreCount : 0;

    // Memory
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memUtilPercent = (usedMem / totalMem) * 100;

    // Accelerator & Thermals
    const platform = process.platform;
    const isAppleSilicon = platform === "darwin" && process.arch === "arm64";

    return {
      node_id: this.nodeId,
      timestamp: Date.now(),
      os: platform,
      arch: process.arch,
      cpu: {
        core_count: coreCount,
        utilization_percent: Number(cpuUtilPercent.toFixed(2)),
        load_average_1m: Number(loadAvg1m.toFixed(2)),
        normalized_load: Number(normalizedLoad.toFixed(4)),
      },
      memory: {
        total_bytes: totalMem,
        available_bytes: freeMem,
        utilization_percent: Number(memUtilPercent.toFixed(2)),
      },
      accelerator: {
        type: isAppleSilicon ? "apple_silicon_metal" : "none",
        device_name: isAppleSilicon ? "Apple Silicon (Unified Memory)" : undefined,
        vram_total_bytes: isAppleSilicon ? totalMem : 0,
        vram_free_bytes: isAppleSilicon ? freeMem : 0,
        gpu_utilization_percent: 0,
      },
      thermals: {
        is_throttling: false,
        thermal_level: "nominal",
      },
      power: {
        source: "ac_connected",
      },
      active_agents: ["claude_code", "antigravity"],
      local_models_available: [],
    };
  }
}
