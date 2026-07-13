/**
 * Data provider abstraction.
 *
 * The MCP tool layer (`index.ts`) depends only on this interface, so the
 * backing data source is swappable. Two implementations are provided:
 *
 *   - `simulator`  — the in-memory fleet in `fleet.ts` (default fallback).
 *   - `salesforce` — live data from the org's `Asset` + `Vehicle_Telemetry__c`.
 *
 * Selection is controlled by the `VEHICLE_DATA_SOURCE` env var
 * (`salesforce` | `simulator`), defaulting to `salesforce`.
 */
import type {
  Dtc,
  HistorySnapshot,
  Powertrain,
  Trip,
  VehicleProfile,
  VehicleSignals,
} from "./types.js";

export interface DataProvider {
  /** Short backend name, surfaced in logs / responses. */
  readonly name: string;
  /** Whether `clear_dtcs` can write cleared codes back to the source. */
  readonly supportsClearDtcs: boolean;
  /** Whether `send_command` can dispatch remote commands to the vehicle. */
  readonly supportsRemoteCommands: boolean;

  listVehicles(): Promise<VehicleProfile[]>;
  getVehicle(vin: string): Promise<VehicleProfile | undefined>;
  getLiveSignals(vin: string): Promise<VehicleSignals | undefined>;
  getDtcs(vin: string): Promise<Dtc[] | undefined>;
  /** Most-recent `limit` snapshots, oldest → newest. */
  getHistory(vin: string, limit: number): Promise<HistorySnapshot[] | undefined>;
  getTrips(vin: string): Promise<Trip[] | undefined>;
  vehicleExists(vin: string): Promise<boolean>;
  powertrainOf(vin: string): Promise<Powertrain | undefined>;

  /** Clear stored/pending DTCs. Only called when `supportsActions` is true. */
  clearDtcs(vin: string): Promise<{ cleared: string[]; retained: string[] } | undefined>;
}

let cached: DataProvider | undefined;

/** Resolve the configured data provider (memoized). */
export async function getProvider(): Promise<DataProvider> {
  if (cached) return cached;
  const source = (process.env.VEHICLE_DATA_SOURCE ?? "salesforce").toLowerCase();
  if (source === "simulator") {
    const { SimulatorProvider } = await import("./simulatorProvider.js");
    cached = new SimulatorProvider();
  } else {
    const { SalesforceProvider } = await import("./salesforceProvider.js");
    cached = new SalesforceProvider();
  }
  return cached;
}
