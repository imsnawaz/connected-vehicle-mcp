#!/usr/bin/env node
/**
 * Connected Vehicle Health — MCP server.
 *
 * Exposes an OBD-II / telematics platform to MCP clients as tools (queries +
 * gated actions) and resources (read-only context). The backing data source
 * is pluggable via `provider.ts` (`VEHICLE_DATA_SOURCE=salesforce|simulator`);
 * the Salesforce backend reads `Asset` + `Vehicle_Telemetry__c` from the org.
 *
 * Transport: stdio. Launch with `node dist/index.js` (see README).
 */
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { logCommand } from "./audit.js";
import { computeHealth, predictMaintenance } from "./health.js";
import { DTC_CATALOG, getDtcEntry } from "./dtcCatalog.js";
import { availablePidKeys, getPidByKey, PID_CATALOG } from "./pids.js";
import { getProvider } from "./provider.js";

const server = new McpServer({
  name: "connected-vehicle-health",
  version: "0.2.0",
});

// --- Helpers ------------------------------------------------------------

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function json(data: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function errorText(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function unknownVehicle(vin: string): ToolResult {
  return errorText(`No vehicle found for VIN "${vin}". Use list_vehicles to see available VINs.`);
}

function describeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return `Data source error: ${msg}`;
}

function vinFrom(variables: Record<string, string | string[]>): string {
  const v = variables.vin;
  return Array.isArray(v) ? String(v[0]) : String(v);
}

const HEALTH_DOMAINS = [
  "powertrain",
  "emissions",
  "fuel",
  "battery",
  "thermal",
  "driveline",
  "dtc",
] as const;

// --- Read tools ---------------------------------------------------------

server.registerTool(
  "list_vehicles",
  {
    title: "List vehicles",
    description: "Enumerate all vehicles reporting telemetry, with profile and last-seen time.",
    inputSchema: {},
  },
  async (): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      return json({ source: provider.name, vehicles: await provider.listVehicles() });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

server.registerTool(
  "get_vehicle_health",
  {
    title: "Get vehicle health",
    description:
      "Return the overall health score (0–100) and per-domain breakdown for a vehicle. Only domains with supporting data are scored. Optionally filter to specific domains.",
    inputSchema: {
      vin: z.string().describe("VIN (stored as Asset.SerialNumber in Salesforce)"),
      domains: z.array(z.enum(HEALTH_DOMAINS)).optional().describe("Optional subset of domains to include"),
    },
  },
  async ({ vin, domains }): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      const [pt, signals, dtcs] = await Promise.all([
        provider.powertrainOf(vin),
        provider.getLiveSignals(vin),
        provider.getDtcs(vin),
      ]);
      if (!pt || !signals || !dtcs) return unknownVehicle(vin);

      const report = computeHealth(vin, pt, signals, dtcs);
      if (domains && domains.length > 0) {
        report.domains = report.domains.filter((d) => domains.includes(d.domain));
      }
      return json({ source: provider.name, ...report });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

server.registerTool(
  "read_live_pids",
  {
    title: "Read live PIDs",
    description:
      "Snapshot of the latest OBD-II PID / CAN signal values for a vehicle. Provide PID keys, or omit for a default set. `availableKeys` lists what this vehicle actually reports.",
    inputSchema: {
      vin: z.string().describe("Vehicle VIN"),
      pids: z.array(z.string()).optional().describe("PID keys, e.g. ['coolant_temp','battery_12v_soh']"),
    },
  },
  async ({ vin, pids }): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      const signals = await provider.getLiveSignals(vin);
      if (!signals) return unknownVehicle(vin);

      const defaultKeys = [
        "coolant_temp",
        "battery_12v_soh",
        "hv_soc",
        "odometer",
        "tire_pressure_fl",
        "engine_rpm",
        "short_fuel_trim_b1",
        "commanded_lambda",
      ];
      const requested = pids && pids.length > 0 ? pids : defaultKeys;
      const readings = requested.map((key) => {
        const d = getPidByKey(key);
        if (!d) return { key, error: "unknown PID key" };
        const value = d.read(signals);
        if (value === undefined) return { key, name: d.name, note: "not reported by this data source" };
        return { key, pid: d.pid, name: d.name, value, unit: d.unit, domain: d.domain };
      });

      return json({
        source: provider.name,
        vin,
        sampledAt: new Date().toISOString(),
        readings,
        availableKeys: availablePidKeys(signals),
      });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

server.registerTool(
  "get_dtcs",
  {
    title: "Get diagnostic trouble codes",
    description: "Return active DTCs for a vehicle, with severity and affected domain.",
    inputSchema: { vin: z.string().describe("Vehicle VIN") },
  },
  async ({ vin }): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      const dtcs = await provider.getDtcs(vin);
      if (!dtcs) return unknownVehicle(vin);
      return json({ source: provider.name, vin, count: dtcs.length, dtcs });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

server.registerTool(
  "get_parameter_history",
  {
    title: "Get parameter history",
    description:
      "Return the recent time-series for one PID (most recent `limit` readings, oldest → newest). Useful for trend charts and degradation analysis.",
    inputSchema: {
      vin: z.string().describe("Vehicle VIN"),
      pid: z.string().describe("PID key, e.g. 'coolant_temp' or 'battery_12v_soh'"),
      limit: z.number().int().min(1).max(200).default(20).describe("Max number of readings"),
    },
  },
  async ({ vin, pid, limit }): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      const descriptor = getPidByKey(pid);
      if (!descriptor) return errorText(`Unknown PID key "${pid}".`);

      const snapshots = await provider.getHistory(vin, limit);
      if (!snapshots) return unknownVehicle(vin);

      const series = snapshots
        .map((sn) => ({ t: sn.t, value: descriptor.read(sn.signals) }))
        .filter((p) => p.value !== undefined);

      if (series.length === 0) {
        return errorText(`No '${pid}' history for ${vin} — that signal isn't reported by the ${provider.name} data source.`);
      }

      return json({
        source: provider.name,
        vin,
        pid: descriptor.pid,
        key: descriptor.key,
        name: descriptor.name,
        unit: descriptor.unit,
        points: series.length,
        series,
      });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

server.registerTool(
  "decode_dtc",
  {
    title: "Decode DTC",
    description: "Explain a diagnostic trouble code: system, likely causes, symptoms, and recommended actions.",
    inputSchema: { code: z.string().describe("DTC code, e.g. 'P0420'") },
  },
  async ({ code }): Promise<ToolResult> => {
    const entry = getDtcEntry(code);
    if (!entry) {
      return errorText(
        `Code "${code}" is not in the knowledge base. Known codes: ${DTC_CATALOG.map((d) => d.code).join(", ")}.`
      );
    }
    return json(entry);
  }
);

server.registerTool(
  "predict_maintenance",
  {
    title: "Predict maintenance",
    description:
      "Forecast component-level maintenance risks from current signals, DTCs, and domain scores. Returns ranked risks with recommendations.",
    inputSchema: { vin: z.string().describe("Vehicle VIN") },
  },
  async ({ vin }): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      const [pt, signals, dtcs] = await Promise.all([
        provider.powertrainOf(vin),
        provider.getLiveSignals(vin),
        provider.getDtcs(vin),
      ]);
      if (!pt || !signals || !dtcs) return unknownVehicle(vin);

      const report = computeHealth(vin, pt, signals, dtcs);
      const risks = predictMaintenance(pt, signals, dtcs, report);
      return json({ source: provider.name, vin, overallScore: report.overallScore, riskCount: risks.length, risks });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

// --- Action tools (human-in-the-loop; gated by `confirm`) ---------------

server.registerTool(
  "clear_dtcs",
  {
    title: "Clear DTCs (action)",
    description:
      "Clear stored and pending DTCs and reset the MIL. Requires confirm=true. Disabled for read-only backends (e.g. Salesforce).",
    inputSchema: {
      vin: z.string().describe("Vehicle VIN"),
      confirm: z.boolean().default(false).describe("Must be true to execute this write action."),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  },
  async ({ vin, confirm }): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      if (!provider.supportsClearDtcs) {
        return errorText(`clear_dtcs is not supported by the '${provider.name}' backend.`);
      }
      if (!(await provider.vehicleExists(vin))) return unknownVehicle(vin);
      if (!confirm) {
        return errorText(
          `clear_dtcs is a write action. Re-invoke with confirm=true to clear codes on ${vin}. This resets the MIL and emissions monitors.`
        );
      }
      const result = await provider.clearDtcs(vin);
      if (!result) return unknownVehicle(vin);
      logCommand({
        vin,
        command: "clear_dtcs",
        at: new Date().toISOString(),
        status: "accepted",
        detail: `cleared ${result.cleared.length}, retained ${result.retained.length}`,
      });
      return json({
        vin,
        cleared: result.cleared,
        retained: result.retained,
        note: "Emissions readiness monitors are now reset and must re-run before an emissions test.",
      });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

const REMOTE_COMMANDS = [
  "lock",
  "unlock",
  "start_climate",
  "stop_climate",
  "locate",
  "honk",
  "immobilize",
  "mobilize",
] as const;

const DRIVE_AFFECTING = new Set(["immobilize", "mobilize"]);

server.registerTool(
  "send_command",
  {
    title: "Send remote command (action)",
    description:
      "Send a remote command to the vehicle (lock, climate, locate, etc.). Requires confirm=true. Disabled for read-only backends (e.g. Salesforce).",
    inputSchema: {
      vin: z.string().describe("Vehicle VIN"),
      command: z.enum(REMOTE_COMMANDS),
      confirm: z.boolean().default(false).describe("Must be true to execute."),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  },
  async ({ vin, command, confirm }): Promise<ToolResult> => {
    try {
      const provider = await getProvider();
      if (!provider.supportsRemoteCommands) {
        return errorText(
          `send_command is disabled for the '${provider.name}' backend — remote commands require a telematics command channel. See README.`
        );
      }
      if (!(await provider.vehicleExists(vin))) return unknownVehicle(vin);
      if (!confirm) {
        const risk = DRIVE_AFFECTING.has(command) ? " This is a DRIVE-AFFECTING command — use with extreme caution." : "";
        return errorText(`send_command('${command}') requires confirm=true.${risk}`);
      }
      logCommand({
        vin,
        command,
        at: new Date().toISOString(),
        status: "accepted",
        detail: DRIVE_AFFECTING.has(command) ? "drive-affecting command executed" : "command executed",
      });
      return json({
        vin,
        command,
        status: "accepted",
        driveAffecting: DRIVE_AFFECTING.has(command),
        dispatchedAt: new Date().toISOString(),
      });
    } catch (err) {
      return errorText(describeError(err));
    }
  }
);

// --- Resources ----------------------------------------------------------

server.registerResource(
  "vehicle-profile",
  new ResourceTemplate("vehicle://{vin}/profile", { list: undefined }),
  {
    title: "Vehicle profile",
    description: "Static profile (make, model, year, powertrain, odometer) for a vehicle.",
    mimeType: "application/json",
  },
  async (uri, variables) => {
    const vin = vinFrom(variables);
    try {
      const provider = await getProvider();
      const profile = await provider.getVehicle(vin);
      if (!profile) return { contents: [{ uri: uri.href, text: `Unknown VIN ${vin}` }] };
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(profile, null, 2) }] };
    } catch (err) {
      return { contents: [{ uri: uri.href, text: describeError(err) }] };
    }
  }
);

server.registerResource(
  "vehicle-health",
  new ResourceTemplate("vehicle://{vin}/health", { list: undefined }),
  {
    title: "Vehicle health snapshot",
    description: "Latest computed health report for a vehicle.",
    mimeType: "application/json",
  },
  async (uri, variables) => {
    const vin = vinFrom(variables);
    try {
      const provider = await getProvider();
      const [pt, signals, dtcs] = await Promise.all([
        provider.powertrainOf(vin),
        provider.getLiveSignals(vin),
        provider.getDtcs(vin),
      ]);
      if (!pt || !signals || !dtcs) return { contents: [{ uri: uri.href, text: `Unknown VIN ${vin}` }] };
      const report = computeHealth(vin, pt, signals, dtcs);
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(report, null, 2) }] };
    } catch (err) {
      return { contents: [{ uri: uri.href, text: describeError(err) }] };
    }
  }
);

server.registerResource(
  "vehicle-trips",
  new ResourceTemplate("vehicle://{vin}/trips", { list: undefined }),
  {
    title: "Vehicle trips",
    description: "Recent trip summaries (empty when the data source has no trip data).",
    mimeType: "application/json",
  },
  async (uri, variables) => {
    const vin = vinFrom(variables);
    try {
      const provider = await getProvider();
      const trips = await provider.getTrips(vin);
      if (!trips) return { contents: [{ uri: uri.href, text: `Unknown VIN ${vin}` }] };
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ vin, trips }, null, 2) }] };
    } catch (err) {
      return { contents: [{ uri: uri.href, text: describeError(err) }] };
    }
  }
);

server.registerResource(
  "fleet-summary",
  "fleet://summary",
  {
    title: "Fleet summary",
    description: "Fleet-wide roll-up: each vehicle's overall health score and status.",
    mimeType: "application/json",
  },
  async (uri) => {
    try {
      const provider = await getProvider();
      const vehicles = await provider.listVehicles();
      const summary = await Promise.all(
        vehicles.map(async (v) => {
          const [pt, signals, dtcs] = await Promise.all([
            provider.powertrainOf(v.vin),
            provider.getLiveSignals(v.vin),
            provider.getDtcs(v.vin),
          ]);
          if (!pt || !signals || !dtcs) {
            return { vin: v.vin, nickname: v.nickname, model: `${v.make} ${v.model}`, overallScore: null, status: "unknown" };
          }
          const report = computeHealth(v.vin, pt, signals, dtcs);
          return {
            vin: v.vin,
            nickname: v.nickname,
            model: `${v.make} ${v.model}`,
            overallScore: report.overallScore,
            status: report.status,
            activeDtcCount: report.activeDtcCount,
          };
        })
      );
      return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ source: provider.name, vehicles: summary }, null, 2) }] };
    } catch (err) {
      return { contents: [{ uri: uri.href, text: describeError(err) }] };
    }
  }
);

server.registerResource(
  "dtc-catalog",
  "dtc://catalog",
  {
    title: "DTC catalog",
    description: "Knowledge base of diagnostic trouble codes the platform can decode.",
    mimeType: "application/json",
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ codes: DTC_CATALOG }, null, 2) }],
  })
);

// --- Boot ---------------------------------------------------------------

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const source = (process.env.VEHICLE_DATA_SOURCE ?? "salesforce").toLowerCase();
  // Log to stderr only — stdout is reserved for the MCP protocol stream.
  console.error(
    `connected-vehicle-health MCP server ready · source=${source} · ${PID_CATALOG.length} PIDs · ${DTC_CATALOG.length} DTCs`
  );
}

main().catch((err) => {
  console.error("Fatal error starting connected-vehicle-health MCP server:", err);
  process.exit(1);
});
