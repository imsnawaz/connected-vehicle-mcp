# Connected Vehicle Health MCP — Implementation, Schema & Usage

Reference documentation for the `connected-vehicle-health` MCP server. For a
quick start, see [`README.md`](./README.md); this document covers the internal
design, the full tool/resource/type schema, and detailed usage.

- [1. Overview](#1-overview)
- [2. Architecture](#2-architecture)
- [3. Configuration & authentication](#3-configuration--authentication)
- [4. Salesforce data model & mapping](#4-salesforce-data-model--mapping)
- [5. Health scoring model](#5-health-scoring-model)
- [6. Tool reference](#6-tool-reference)
- [7. Resource reference](#7-resource-reference)
- [8. Type schema](#8-type-schema)
- [9. PID catalog](#9-pid-catalog)
- [10. DTC catalog](#10-dtc-catalog)
- [11. Usage](#11-usage)
- [12. Extending](#12-extending)

---

## 1. Overview

An [MCP](https://modelcontextprotocol.io) server (stdio transport) that exposes
connected-vehicle OBD-II / telematics data to AI agents. It maps raw signals and
diagnostic trouble codes (DTCs) into a rolled-up **health score** and provides
tools to query live data, decode DTCs, forecast maintenance, and (for writable
backends) run gated actions.

- **Language / runtime:** TypeScript (ES2022, ESM), Node.js ≥ 18.
- **SDK:** `@modelcontextprotocol/sdk`; input validation via `zod`.
- **Backends (pluggable):** `salesforce` (default, live org data via `jsforce`)
  and `simulator` (in-memory fleet, zero dependencies).

---

## 2. Architecture

```
MCP client (Cursor / Claude Desktop)
        │  stdio (JSON-RPC)
        ▼
  src/index.ts          Tool + resource registration, error handling
        │  DataProvider interface
        ▼
  src/provider.ts       getProvider() factory — selects backend by env
        ├── src/salesforceProvider.ts   Asset + Vehicle_Telemetry__c (jsforce)
        └── src/simulatorProvider.ts    wraps src/fleet.ts (in-memory)
        │
        ▼
  src/health.ts         Domain scoring + predictive maintenance (backend-agnostic)
  src/pids.ts           PID catalog (PID → unit → reader over VehicleSignals)
  src/dtcCatalog.ts     DTC knowledge base + classifier
  src/audit.ts          In-memory action/command log
  src/types.ts          Shared domain types
```

### Data flow

1. A tool handler in `index.ts` calls `getProvider()` (memoized) to get the
   configured backend.
2. The provider returns **canonical types** (`VehicleProfile`, `VehicleSignals`,
   `Dtc[]`) — the same shapes regardless of backend.
3. `health.ts` computes scores/risks from those canonical values.
4. The handler serializes the result as JSON text content.

### The `DataProvider` contract

All backends implement this interface (`src/provider.ts`):

```ts
interface DataProvider {
  readonly name: string;                    // "salesforce" | "simulator"
  readonly supportsClearDtcs: boolean;      // gates clear_dtcs
  readonly supportsRemoteCommands: boolean; // gates send_command

  listVehicles(): Promise<VehicleProfile[]>;
  getVehicle(vin): Promise<VehicleProfile | undefined>;
  getLiveSignals(vin): Promise<VehicleSignals | undefined>;
  getDtcs(vin): Promise<Dtc[] | undefined>;
  getHistory(vin, limit): Promise<HistorySnapshot[] | undefined>; // oldest→newest
  getTrips(vin): Promise<Trip[] | undefined>;
  vehicleExists(vin): Promise<boolean>;
  powertrainOf(vin): Promise<Powertrain | undefined>;
  clearDtcs(vin): Promise<{ cleared: string[]; retained: string[] } | undefined>;
}
```

| Capability | `salesforce` | `simulator` |
| --- | --- | --- |
| Reads (health, PIDs, DTCs, history) | ✅ | ✅ |
| `clear_dtcs` (`supportsClearDtcs`) | ✅ inserts a cleared telemetry snapshot | ✅ in-memory |
| `send_command` (`supportsRemoteCommands`) | ❌ no command channel | ✅ in-memory |

---

## 3. Configuration & authentication

Configuration is via environment variables (see [`.env.example`](./.env.example)).

| Variable | Default | Purpose |
| --- | --- | --- |
| `VEHICLE_DATA_SOURCE` | `salesforce` | Backend: `salesforce` or `simulator` |
| `SF_TARGET_ORG` | `vehicleHealth` | CLI org alias (auth option 3) |
| `SF_ACCESS_TOKEN` / `SF_INSTANCE_URL` | — | Explicit session (auth option 1) |
| `SF_USERNAME` / `SF_PASSWORD` | — | Username-password login (auth option 2) |
| `SF_SECURITY_TOKEN` / `SF_LOGIN_URL` | — | Extras for option 2 |

**Auth resolution (first match wins), in `SalesforceProvider.getConnection()`:**

1. `SF_ACCESS_TOKEN` + `SF_INSTANCE_URL` → direct `jsforce.Connection`.
2. `SF_USERNAME` + `SF_PASSWORD` (+ optional `SF_SECURITY_TOKEN`, `SF_LOGIN_URL`)
   → `conn.login()`.
3. **Salesforce CLI** — shells out to `sf org display --target-org $SF_TARGET_ORG --json`
   and reads `accessToken` + `instanceUrl`. Easiest for local dev.

An expired session (`INVALID_SESSION_ID`) is detected on query/insert and the
connection is rebuilt once, then the operation is retried.

---

## 4. Salesforce data model & mapping

The backend joins the standard **`Asset`** object (the vehicle) to the custom
**`Vehicle_Telemetry__c`** object (the readings). The fleet is driven by the
distinct VINs present in `Vehicle_Telemetry__c`, so only vehicles that report
telemetry appear; unrelated `Asset` records are ignored.

**Join key:** `Vehicle_Telemetry__c.VIN__c == Asset.SerialNumber`.

### Field mapping (Salesforce → canonical)

| Canonical | Source | Transform |
| --- | --- | --- |
| `VehicleProfile.vin` | `Asset.SerialNumber` | — |
| `VehicleProfile.make/model/year` | parsed from `Asset.Name` | e.g. `"2019 Honda Accord"` → year 2019, make Honda, model Accord |
| `VehicleProfile.powertrain` | inferred | `ev` if make ∈ {tesla, rivian, lucid, polestar} or `Engine_Temp_F__c` ≤ 40; else `ice` |
| `VehicleProfile.odometerKm` | `Odometer_Miles__c` | miles × 1.60934 |
| `VehicleSignals.odometerKm` | `Odometer_Miles__c` | miles × 1.60934 |
| `VehicleSignals.coolantTempC` | `Engine_Temp_F__c` | (°F − 32) × 5/9; omitted when ≤ 40 (EV) |
| `VehicleSignals.tirePressureKpa` | `Tire_Pressure_PSI__c` | psi × 6.89476, applied to all 4 wheels |
| `VehicleSignals.hvSocPct` (EV) | `Battery_Percent__c` | direct, for EV/PHEV |
| `VehicleSignals.battery12vSohPct` (ICE) | `Battery_Percent__c` | direct; used as a 12V-health proxy |
| `Dtc[]` | `DTC_Codes__c` | split on comma/space/semicolon; each code classified via the DTC catalog |
| `lastSeen` / history timestamps | `Timestamp__c` | ISO string |

- **Latest reading** = the `Vehicle_Telemetry__c` row with the newest `Timestamp__c` per VIN.
- **History** = the newest `limit` rows for a VIN, returned oldest → newest.
- A **15-second cache** holds the fleet map to avoid re-querying on every tool call.

---

## 5. Health scoring model

Seven domains, each scored 0–100. **Only domains with supporting data are scored**;
unscored domains are omitted and the remaining weights are renormalized so the
overall score is an honest weighted average of what's measured.

| Domain | Base weight | Driven by |
| --- | --- | --- |
| Powertrain | 25 | Misfires, timing advance, engine load (ICE); pack/drive temp (EV) |
| Emissions | 15 | O2 lambda, catalyst temp, EGR error |
| Fuel | 12 | Short/long fuel trims |
| Battery | 18 | Module voltage, 12V SoH, HV SoH, cell delta, HV SoC |
| Thermal | 12 | Coolant, oil, HV pack temp |
| Driveline | 10 | Transmission temp, tire pressures |
| DTC | 8 | Active code count × severity penalty (high 40 / med 20 / low 8) |

- EVs never score `emissions`/`fuel`.
- **Status:** `good` ≥ 80, `attention` ≥ 60, `critical` < 60.
- `weightPct` in each `DomainScore` is the renormalized weight actually used.

### Predictive maintenance

`predict_maintenance` combines **signal-threshold** risks (e.g. coolant > 108 °C,
tire < 200 kPa, 12V SoH < 70%) with **DTC-derived** risks (each active code →
component + recommendation from the catalog). Risks are de-duplicated by component
and sorted by `riskPct` (high→low). DTC base risk: high 70 / medium 45 / low 22.

---

## 6. Tool reference

All tools return MCP text content containing a JSON string. Read tools include a
`source` field (`"salesforce"` | `"simulator"`). Errors return `isError: true`
with a human-readable message.

### `list_vehicles` (read)
- **Input:** none.
- **Returns:** `{ source, vehicles: VehicleProfile[] }`.

### `get_vehicle_health` (read)
- **Input:** `vin: string`, `domains?: HealthDomain[]` (filter subset).
- **Returns:** `{ source, ...HealthReport }`.

### `read_live_pids` (read)
- **Input:** `vin: string`, `pids?: string[]` (PID keys; omit for a default set).
- **Returns:** `{ source, vin, sampledAt, readings[], availableKeys[] }`, where each
  reading is `{ key, pid, name, value, unit, domain }` or `{ key, name, note }`
  when the signal isn't reported.

### `get_dtcs` (read)
- **Input:** `vin: string`.
- **Returns:** `{ source, vin, count, dtcs: Dtc[] }`.

### `get_parameter_history` (read)
- **Input:** `vin: string`, `pid: string` (PID key), `limit?: number` (1–200, default 20).
- **Returns:** `{ source, vin, pid, key, name, unit, points, series: [{ t, value }] }`
  (oldest → newest). Points where the signal is undefined are dropped.

### `decode_dtc` (read)
- **Input:** `code: string` (e.g. `"P0420"`).
- **Returns:** a `DtcCatalogEntry`, or an error listing known codes.

### `predict_maintenance` (compute)
- **Input:** `vin: string`.
- **Returns:** `{ source, vin, overallScore, riskCount, risks: MaintenanceRisk[] }`.

### `clear_dtcs` (action — gated)
- **Input:** `vin: string`, `confirm: boolean` (default `false`).
- **Behavior:** requires `confirm=true`. On `salesforce`, inserts a new
  `Vehicle_Telemetry__c` snapshot with the latest readings and an empty
  `DTC_Codes__c` (becomes the newest reading). Disabled backends return an error.
- **Returns:** `{ vin, cleared: string[], retained: string[], note }`.

### `send_command` (action — gated)
- **Input:** `vin: string`, `command: enum`, `confirm: boolean` (default `false`).
- **Commands:** `lock`, `unlock`, `start_climate`, `stop_climate`, `locate`,
  `honk`, `immobilize`, `mobilize` (last two are drive-affecting).
- **Behavior:** disabled on `salesforce` (no command channel). On `simulator`,
  requires `confirm=true` and logs to the audit trail.
- **Returns:** `{ vin, command, status, driveAffecting, dispatchedAt }`.

---

## 7. Resource reference

| URI | MIME | Content |
| --- | --- | --- |
| `vehicle://{vin}/profile` | `application/json` | `VehicleProfile` |
| `vehicle://{vin}/health` | `application/json` | `HealthReport` |
| `vehicle://{vin}/trips` | `application/json` | `{ vin, trips: Trip[] }` (empty on Salesforce) |
| `fleet://summary` | `application/json` | `{ source, vehicles: [{ vin, nickname, model, overallScore, status, activeDtcCount }] }` |
| `dtc://catalog` | `application/json` | `{ codes: DtcCatalogEntry[] }` |

---

## 8. Type schema

Defined in [`src/types.ts`](./src/types.ts).

```ts
type Powertrain = "ice" | "diesel" | "ev" | "phev";
type HealthDomain = "powertrain" | "emissions" | "fuel" | "battery" | "thermal" | "driveline" | "dtc";
type DtcStatus = "stored" | "pending" | "permanent";
type Severity = "high" | "medium" | "low";

interface VehicleProfile { vin; make; model; year; powertrain; odometerKm; nickname; lastSeen; }

interface VehicleSignals {   // all fields optional — absent = "no data"
  engineRpm?; engineLoadPct?; vehicleSpeedKph?; throttlePct?; timingAdvanceDeg?;
  mafGramsPerSec?; intakePressureKpa?; coolantTempC?; intakeAirTempC?; oilTempC?;
  ambientTempC?; shortFuelTrimPct?; longFuelTrimPct?; fuelRailKpa?; fuelLevelPct?;
  fuelRateLph?; o2Lambda?; catalystTempC?; egrErrorPct?; controlModuleVoltage?;
  battery12vSohPct?; transFluidTempC?; tirePressureKpa?: number[]; misfireCount?;
  odometerKm?; hvSocPct?; hvSohPct?; hvCellDeltaMv?; hvPackTempC?; chargePowerKw?;
}

interface Dtc { code; status: DtcStatus; description; severity: Severity; domain: HealthDomain; }
interface DomainScore { domain: HealthDomain; score; weightPct; notes: string[]; }
interface HealthReport { vin; overallScore; status: "good"|"attention"|"critical"; generatedAt; domains: DomainScore[]; activeDtcCount; }
interface MaintenanceRisk { component; domain: HealthDomain; riskPct; severity: Severity; recommendation; evidence: string[]; }
interface Trip { id; startedAt; distanceKm; durationMin; avgSpeedKph; harshBraking; harshAccel; maxSpeedKph; energyUsed; energyUnit: "L"|"kWh"; }
interface DtcCatalogEntry { code; description; system; severity: Severity; domain: HealthDomain; likelyCauses[]; symptoms[]; recommendedActions[]; }
```

---

## 9. PID catalog

PID keys accepted by `read_live_pids` and `get_parameter_history` (from
[`src/pids.ts`](./src/pids.ts)). Salesforce reports a subset — use each vehicle's
`availableKeys` (from `read_live_pids`) to see what's live.

| Key | Name | Unit | Domain |
| --- | --- | --- | --- |
| `engine_rpm` | Engine RPM | rpm | powertrain |
| `engine_load` | Calculated engine load | % | powertrain |
| `vehicle_speed` | Vehicle speed | km/h | powertrain |
| `throttle_position` | Throttle position | % | powertrain |
| `timing_advance` | Timing advance | ° BTDC | powertrain |
| `maf` | MAF air flow | g/s | powertrain |
| `intake_pressure` | Intake manifold pressure | kPa | powertrain |
| `misfire_count` | Misfire count | count | powertrain |
| `short_fuel_trim_b1` | Short-term fuel trim B1 | % | fuel |
| `long_fuel_trim_b1` | Long-term fuel trim B1 | % | fuel |
| `fuel_rail_pressure` | Fuel rail pressure | kPa | fuel |
| `fuel_level` | Fuel level | % | fuel |
| `fuel_rate` | Engine fuel rate | L/h | fuel |
| `commanded_lambda` | Commanded λ | ratio | emissions |
| `catalyst_temp_b1s1` | Catalyst temp B1S1 | °C | emissions |
| `egr_error` | EGR error | % | emissions |
| `coolant_temp` | Engine coolant temp | °C | thermal |
| `intake_air_temp` | Intake air temp | °C | thermal |
| `oil_temp` | Engine oil temp | °C | thermal |
| `ambient_temp` | Ambient air temp | °C | thermal |
| `module_voltage` | Control module voltage | V | battery |
| `battery_12v_soh` | 12V battery SoH | % | battery |
| `hv_soc` | HV pack State of Charge | % | battery |
| `hv_soh` | HV pack State of Health | % | battery |
| `hv_cell_delta` | HV cell voltage delta | mV | battery |
| `hv_pack_temp` | HV pack temperature | °C | thermal |
| `charge_power` | Charge power | kW | battery |
| `trans_fluid_temp` | Transmission fluid temp | °C | driveline |
| `tire_pressure_fl/fr/rl/rr` | Tire pressure (per wheel) | kPa | driveline |
| `odometer` | Distance / odometer | km | powertrain |

---

## 10. DTC catalog

Codes decodable via `decode_dtc` and used to classify `DTC_Codes__c`
(from [`src/dtcCatalog.ts`](./src/dtcCatalog.ts)):

`P0420`, `P0300`, `P0301`, `P0171`, `P0128`, `P0401`, `P0455`, `P0217`, `P0562`,
`P0A80`, `P0AC0`, `P0AFA`, `B0100`.

Unknown codes are still classified by their SAE J2012 structure:
`P0A*/P0B*` → battery (high), `P03xx` → powertrain misfire, `P04xx` → emissions,
`P01xx/P02xx` → fuel, `B*` → body/driveline, `C*` → chassis, `U*` → network.

---

## 11. Usage

### Build & run

```bash
cd connected-vehicle-mcp
npm install
npm run build        # tsc → dist/
node dist/index.js   # stdio server (or: npm run dev)
```

### Register with an MCP client

Already added to the workspace `.mcp.json`:

```json
{
  "mcpServers": {
    "connected-vehicle-health": {
      "type": "stdio",
      "command": "node",
      "args": ["/Users/sarfaraz.nawaz/Dev/PruJap/connected-vehicle-mcp/dist/index.js"],
      "env": { "VEHICLE_DATA_SOURCE": "salesforce", "SF_TARGET_ORG": "vehicleHealth" }
    }
  }
}
```

### Example agent prompts

- "List my vehicles."
- "What's the health of VIN `2T1BURHE0JC123789`?"
- "Show the coolant temperature history for the Accord."
- "Decode P0420." / "Predict maintenance for the Camry."
- "Clear the codes on the BMW." (confirmation required)

### Example raw JSON-RPC (stdio)

```bash
{ printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"c","version":"0"}}}';
  printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}';
  printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_vehicle_health","arguments":{"vin":"2T1BURHE0JC123789"}}}';
  sleep 2;
} | node dist/index.js
```

### Interactive inspector

```bash
npm run inspect   # @modelcontextprotocol/inspector
```

---

## 12. Extending

- **New backend:** implement `DataProvider` in a new `src/<name>Provider.ts`, then
  add a branch in `getProvider()` (`src/provider.ts`). Nothing else changes.
- **New PID:** add a `PidDescriptor` to `PID_CATALOG` (`src/pids.ts`) with a
  `read` accessor over `VehicleSignals`.
- **New DTC:** add a `DtcCatalogEntry` to `DTC_CATALOG` (`src/dtcCatalog.ts`);
  `classifyDtc` covers anything not listed.
- **Scoring tweak:** adjust weights/thresholds in `src/health.ts`
  (`BASE_WEIGHTS`, per-domain scorers, `predictMaintenance`).
- **Enable Salesforce remote commands:** set `supportsRemoteCommands = true` and
  implement dispatch in `SalesforceProvider` (requires a real command channel).
```
