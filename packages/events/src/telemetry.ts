/**
 * Tandem Host & Hardware Telemetry Schemas (PLAN.md §9)
 * Stored in ephemeral Redis Hashes: tandem:telemetry:node:<node_id>
 */

export interface NodeTelemetryPayload {
  node_id: string;
  /** Stamped by events-gw from the sender's credential; never trusted from clients. */
  workspace_id?: string;
  timestamp: number;
  os: "darwin" | "linux" | "win32" | string;
  arch: "arm64" | "x64" | string;
  cpu: {
    core_count: number;
    utilization_percent: number;
    load_average_1m: number;
    normalized_load: number;
  };
  memory: {
    total_bytes: number;
    available_bytes: number;
    utilization_percent: number;
    swap_total_bytes?: number;
    swap_used_bytes?: number;
  };
  accelerator: {
    type: "apple_silicon_metal" | "nvidia_nvml" | "amd_rocm" | "none";
    device_name?: string;
    vram_total_bytes: number;
    vram_free_bytes: number;
    gpu_utilization_percent: number;
  };
  thermals: {
    is_throttling: boolean;
    thermal_level: "nominal" | "fair" | "serious" | "critical";
  };
  power: {
    source: "battery" | "ac_connected";
    battery_percent?: number;
  };
  active_agents: string[];
  local_models_available: string[];
}

export type RedisFlatTelemetry = Record<string, string>;

/**
 * Flattens nested telemetry for high-speed Redis HSET
 */
export function flattenTelemetry(t: NodeTelemetryPayload): RedisFlatTelemetry {
  return {
    node_id: t.node_id,
    workspace_id: t.workspace_id ?? "",
    timestamp: t.timestamp.toString(),
    os: t.os,
    arch: t.arch,
    cpu_cores: t.cpu.core_count.toString(),
    cpu_util_pct: t.cpu.utilization_percent.toFixed(2),
    cpu_load_1m: t.cpu.load_average_1m.toFixed(2),
    cpu_normalized_load: t.cpu.normalized_load.toFixed(4),
    mem_total_bytes: t.memory.total_bytes.toString(),
    mem_avail_bytes: t.memory.available_bytes.toString(),
    mem_util_pct: t.memory.utilization_percent.toFixed(2),
    accelerator_type: t.accelerator.type,
    device_name: t.accelerator.device_name ?? "",
    vram_total_bytes: t.accelerator.vram_total_bytes.toString(),
    vram_free_bytes: t.accelerator.vram_free_bytes.toString(),
    gpu_util_pct: t.accelerator.gpu_utilization_percent.toFixed(2),
    thermal_throttling: t.thermals.is_throttling ? "1" : "0",
    thermal_level: t.thermals.thermal_level,
    power_source: t.power.source,
    battery_pct: t.power.battery_percent != null ? t.power.battery_percent.toString() : "-1",
    active_agents: t.active_agents.join(","),
    local_models: t.local_models_available.join(","),
  };
}

/**
 * Parses flattened Redis HGETALL back into structured NodeTelemetryPayload
 */
export function unflattenTelemetry(flat: RedisFlatTelemetry): NodeTelemetryPayload | null {
  if (!flat.node_id || !flat.timestamp) return null;

  return {
    node_id: flat.node_id,
    workspace_id: flat.workspace_id || undefined,
    timestamp: parseInt(flat.timestamp, 10),
    os: flat.os,
    arch: flat.arch,
    cpu: {
      core_count: parseInt(flat.cpu_cores || "1", 10),
      utilization_percent: parseFloat(flat.cpu_util_pct || "0"),
      load_average_1m: parseFloat(flat.cpu_load_1m || "0"),
      normalized_load: parseFloat(flat.cpu_normalized_load || "0"),
    },
    memory: {
      total_bytes: parseInt(flat.mem_total_bytes || "0", 10),
      available_bytes: parseInt(flat.mem_avail_bytes || "0", 10),
      utilization_percent: parseFloat(flat.mem_util_pct || "0"),
    },
    accelerator: {
      type: (flat.accelerator_type as NodeTelemetryPayload["accelerator"]["type"]) || "none",
      device_name: flat.device_name || undefined,
      vram_total_bytes: parseInt(flat.vram_total_bytes || "0", 10),
      vram_free_bytes: parseInt(flat.vram_free_bytes || "0", 10),
      gpu_utilization_percent: parseFloat(flat.gpu_util_pct || "0"),
    },
    thermals: {
      is_throttling: flat.thermal_throttling === "1",
      thermal_level: (flat.thermal_level as NodeTelemetryPayload["thermals"]["thermal_level"]) || "nominal",
    },
    power: {
      source: (flat.power_source as NodeTelemetryPayload["power"]["source"]) || "ac_connected",
      battery_percent: flat.battery_pct && flat.battery_pct !== "-1" ? parseFloat(flat.battery_pct) : undefined,
    },
    active_agents: flat.active_agents ? flat.active_agents.split(",").filter(Boolean) : [],
    local_models_available: flat.local_models ? flat.local_models.split(",").filter(Boolean) : [],
  };
}
