/**
 * Simulator-backed DataProvider — wraps the in-memory fleet in `fleet.ts`.
 * Supports the full signal set and gated write actions.
 */
import {
  clearDtcs,
  currentSampleIndex,
  getDtcs,
  getLiveSignals,
  getTrips,
  getVehicle,
  listVehicles,
  powertrainOf,
  signalsAt,
  vehicleExists,
} from "./fleet.js";
import type { DataProvider } from "./provider.js";
import type {
  Dtc,
  HistorySnapshot,
  Powertrain,
  Trip,
  VehicleProfile,
  VehicleSignals,
} from "./types.js";

export class SimulatorProvider implements DataProvider {
  readonly name = "simulator";
  readonly supportsClearDtcs = true;
  readonly supportsRemoteCommands = true;

  async listVehicles(): Promise<VehicleProfile[]> {
    return listVehicles();
  }

  async getVehicle(vin: string): Promise<VehicleProfile | undefined> {
    return getVehicle(vin);
  }

  async getLiveSignals(vin: string): Promise<VehicleSignals | undefined> {
    return getLiveSignals(vin);
  }

  async getDtcs(vin: string): Promise<Dtc[] | undefined> {
    return getDtcs(vin);
  }

  async getHistory(vin: string, limit: number): Promise<HistorySnapshot[] | undefined> {
    if (!vehicleExists(vin)) return undefined;
    const intervalMinutes = 5;
    const nowIdx = currentSampleIndex();
    const snapshots: HistorySnapshot[] = [];
    for (let i = limit - 1; i >= 0; i--) {
      const idx = nowIdx - i * intervalMinutes;
      const signals = signalsAt(vin, idx);
      if (signals) snapshots.push({ t: new Date(idx * 60_000).toISOString(), signals });
    }
    return snapshots;
  }

  async getTrips(vin: string): Promise<Trip[] | undefined> {
    return getTrips(vin);
  }

  async vehicleExists(vin: string): Promise<boolean> {
    return vehicleExists(vin);
  }

  async powertrainOf(vin: string): Promise<Powertrain | undefined> {
    return powertrainOf(vin);
  }

  async clearDtcs(vin: string): Promise<{ cleared: string[]; retained: string[] } | undefined> {
    return clearDtcs(vin);
  }
}
