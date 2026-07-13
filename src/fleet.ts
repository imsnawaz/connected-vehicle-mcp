/**
 * In-memory connected-vehicle fleet + signal simulator.
 *
 * This is the swappable data layer. In production, replace the functions here
 * with calls to your telematics platform (MQTT ingest, time-series DB, etc.);
 * the MCP tool layer in `index.ts` depends only on this module's interface.
 *
 * Signals are generated deterministically from a per-minute seed so that
 * repeated reads within the same minute are stable and history is
 * reproducible, while values still drift realistically over time.
 */
import type {
  Dtc,
  Powertrain,
  Trip,
  VehicleProfile,
  VehicleSignals,
} from "./types.js";

/** Fault flags that bias a vehicle's signals and inject DTCs. */
interface FaultConfig {
  catalyst?: boolean;
  misfire?: boolean;
  thermostat?: boolean;
  lean?: boolean;
  weak12v?: boolean;
  packDegradation?: boolean;
  lowTire?: boolean;
}

interface VehicleRecord {
  profile: VehicleProfile;
  faults: FaultConfig;
  dtcs: Dtc[];
}

/**
 * Fully-populated internal signal shape for the simulator. The public
 * `VehicleSignals` has every field optional (for sparse sources); the
 * simulator always sets all base fields, so it uses this stricter type
 * internally and widens to `VehicleSignals` at the boundary.
 */
interface SimSignals {
  engineRpm: number;
  engineLoadPct: number;
  vehicleSpeedKph: number;
  throttlePct: number;
  timingAdvanceDeg: number;
  mafGramsPerSec: number;
  intakePressureKpa: number;
  coolantTempC: number;
  intakeAirTempC: number;
  oilTempC: number;
  ambientTempC: number;
  shortFuelTrimPct: number;
  longFuelTrimPct: number;
  fuelRailKpa: number;
  fuelLevelPct: number;
  fuelRateLph: number;
  o2Lambda: number;
  catalystTempC: number;
  egrErrorPct: number;
  controlModuleVoltage: number;
  battery12vSohPct: number;
  transFluidTempC: number;
  tirePressureKpa: [number, number, number, number];
  misfireCount: number;
  odometerKm: number;
  hvSocPct?: number;
  hvSohPct?: number;
  hvCellDeltaMv?: number;
  hvPackTempC?: number;
  chargePowerKw?: number;
}

// --- Deterministic PRNG -------------------------------------------------

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32 PRNG — small, fast, deterministic. */
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round(n: number, dp = 1): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

// --- Fleet data ---------------------------------------------------------

const nowIso = () => new Date().toISOString();

const FLEET: VehicleRecord[] = [
  {
    profile: {
      vin: "1HGCM82633A004352",
      make: "Honda",
      model: "Accord",
      year: 2019,
      powertrain: "ice",
      odometerKm: 128_540,
      nickname: "Accord-01",
      lastSeen: nowIso(),
    },
    faults: { catalyst: true, misfire: true, thermostat: true },
    dtcs: [],
  },
  {
    profile: {
      vin: "3FA6P0LU4KR100201",
      make: "Ford",
      model: "Fusion",
      year: 2021,
      powertrain: "ice",
      odometerKm: 54_210,
      nickname: "Fusion-02",
      lastSeen: nowIso(),
    },
    faults: {},
    dtcs: [],
  },
  {
    profile: {
      vin: "1FTFW1ET5DFC10312",
      make: "Ford",
      model: "F-250 Diesel",
      year: 2020,
      powertrain: "diesel",
      odometerKm: 187_900,
      nickname: "F250-03",
      lastSeen: nowIso(),
    },
    faults: { lean: true, weak12v: true, lowTire: true },
    dtcs: [],
  },
  {
    profile: {
      vin: "5YJ3E1EA7KF317654",
      make: "Tesla",
      model: "Model 3",
      year: 2022,
      powertrain: "ev",
      odometerKm: 61_030,
      nickname: "Model3-04",
      lastSeen: nowIso(),
    },
    faults: { packDegradation: true },
    dtcs: [],
  },
];

// Build initial DTC lists from the fault configuration.
function initialDtcs(faults: FaultConfig): Dtc[] {
  const dtcs: Dtc[] = [];
  if (faults.catalyst)
    dtcs.push({ code: "P0420", status: "stored", severity: "high", domain: "emissions", description: "Catalyst system efficiency below threshold (Bank 1)" });
  if (faults.misfire)
    dtcs.push({ code: "P0300", status: "pending", severity: "medium", domain: "powertrain", description: "Random / multiple cylinder misfire detected" });
  if (faults.thermostat)
    dtcs.push({ code: "P0128", status: "stored", severity: "low", domain: "thermal", description: "Coolant thermostat below regulating temperature" });
  if (faults.lean)
    dtcs.push({ code: "P0171", status: "stored", severity: "medium", domain: "fuel", description: "System too lean (Bank 1)" });
  if (faults.weak12v)
    dtcs.push({ code: "P0562", status: "pending", severity: "medium", domain: "battery", description: "System voltage low" });
  if (faults.packDegradation)
    dtcs.push({ code: "P0AFA", status: "permanent", severity: "high", domain: "battery", description: "Hybrid/EV battery voltage low / pack degradation" });
  return dtcs;
}

for (const rec of FLEET) rec.dtcs = initialDtcs(rec.faults);

const BY_VIN = new Map(FLEET.map((r) => [r.profile.vin, r]));

// --- Signal simulation --------------------------------------------------

/** Current per-minute sample index — the simulation "tick". */
export function currentSampleIndex(): number {
  return Math.floor(Date.now() / 60_000);
}

function baseSignals(powertrain: Powertrain, odometerKm: number): SimSignals {
  const ev = powertrain === "ev";
  const base: SimSignals = {
    engineRpm: ev ? 0 : 820,
    engineLoadPct: ev ? 22 : 34,
    vehicleSpeedKph: 48,
    throttlePct: ev ? 18 : 22,
    timingAdvanceDeg: ev ? 0 : 12,
    mafGramsPerSec: ev ? 0 : 6.4,
    intakePressureKpa: ev ? 0 : 42,
    coolantTempC: 90,
    intakeAirTempC: 32,
    oilTempC: ev ? 0 : 98,
    ambientTempC: 24,
    shortFuelTrimPct: ev ? 0 : 1.5,
    longFuelTrimPct: ev ? 0 : 2.5,
    fuelRailKpa: ev ? 0 : 3800,
    fuelLevelPct: ev ? 0 : 62,
    fuelRateLph: ev ? 0 : 3.1,
    o2Lambda: ev ? 1 : 1.0,
    catalystTempC: ev ? 0 : 560,
    egrErrorPct: ev ? 0 : 2,
    controlModuleVoltage: 14.2,
    battery12vSohPct: 94,
    transFluidTempC: ev ? 40 : 82,
    tirePressureKpa: [230, 230, 228, 228],
    misfireCount: 0,
    odometerKm,
  };
  if (ev || powertrain === "phev") {
    base.hvSocPct = 68;
    base.hvSohPct = 97;
    base.hvCellDeltaMv = 18;
    base.hvPackTempC = 28;
    base.chargePowerKw = 0;
  }
  return base;
}

function applyFaults(s: SimSignals, faults: FaultConfig): void {
  if (faults.catalyst) {
    s.catalystTempC += 120;
    s.o2Lambda += 0.06;
  }
  if (faults.misfire) {
    s.misfireCount += 14;
    s.engineRpm -= 40;
    s.timingAdvanceDeg -= 3;
  }
  if (faults.thermostat) {
    s.coolantTempC -= 14;
  }
  if (faults.lean) {
    s.shortFuelTrimPct += 12;
    s.longFuelTrimPct += 14;
    s.mafGramsPerSec -= 1.2;
  }
  if (faults.weak12v) {
    s.controlModuleVoltage -= 1.1;
    s.battery12vSohPct -= 34;
  }
  if (faults.packDegradation && s.hvSohPct !== undefined) {
    s.hvSohPct -= 22;
    s.hvCellDeltaMv = (s.hvCellDeltaMv ?? 18) + 62;
  }
  if (faults.lowTire) {
    s.tirePressureKpa = [230, 188, 228, 228];
  }
}

function addNoise(s: SimSignals, rng: () => number): void {
  const jitter = (amp: number) => (rng() * 2 - 1) * amp;
  s.engineRpm = round(s.engineRpm + jitter(s.engineRpm > 0 ? 60 : 0), 0);
  s.engineLoadPct = round(clamp(s.engineLoadPct + jitter(4), 0, 100));
  s.vehicleSpeedKph = round(clamp(s.vehicleSpeedKph + jitter(8), 0, 200), 0);
  s.throttlePct = round(clamp(s.throttlePct + jitter(4), 0, 100));
  s.coolantTempC = round(s.coolantTempC + jitter(2.5));
  s.oilTempC = round(s.oilTempC + (s.oilTempC > 0 ? jitter(3) : 0));
  s.shortFuelTrimPct = round(s.shortFuelTrimPct + jitter(1.5));
  s.controlModuleVoltage = round(s.controlModuleVoltage + jitter(0.15), 2);
  s.catalystTempC = round(s.catalystTempC + (s.catalystTempC > 0 ? jitter(25) : 0));
  s.o2Lambda = round(s.o2Lambda + jitter(0.02), 3);
  if (s.hvPackTempC !== undefined) s.hvPackTempC = round(s.hvPackTempC + jitter(1.5));
  if (s.hvSocPct !== undefined) s.hvSocPct = round(clamp(s.hvSocPct + jitter(2), 0, 100));
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** Produce the signal snapshot for a vehicle at a given sample index. */
export function signalsAt(vin: string, sampleIndex: number): VehicleSignals | undefined {
  const rec = BY_VIN.get(vin);
  if (!rec) return undefined;
  const s = baseSignals(rec.profile.powertrain, rec.profile.odometerKm);
  applyFaults(s, rec.faults);
  addNoise(s, makeRng(hashString(`${vin}:${sampleIndex}`)));
  return s;
}

// --- Public fleet accessors --------------------------------------------

export function listVehicles(): VehicleProfile[] {
  return FLEET.map((r) => ({ ...r.profile, lastSeen: nowIso() }));
}

export function getVehicle(vin: string): VehicleProfile | undefined {
  const rec = BY_VIN.get(vin);
  return rec ? { ...rec.profile, lastSeen: nowIso() } : undefined;
}

export function getLiveSignals(vin: string): VehicleSignals | undefined {
  return signalsAt(vin, currentSampleIndex());
}

export function getDtcs(vin: string): Dtc[] | undefined {
  const rec = BY_VIN.get(vin);
  return rec ? rec.dtcs.map((d) => ({ ...d })) : undefined;
}

/**
 * Clear stored + pending DTCs (permanent codes cannot be cleared until the
 * underlying fault is repaired, per OBD-II). Returns the codes actually
 * cleared and those retained.
 */
export function clearDtcs(vin: string): { cleared: string[]; retained: string[] } | undefined {
  const rec = BY_VIN.get(vin);
  if (!rec) return undefined;
  const cleared: string[] = [];
  const retained: string[] = [];
  rec.dtcs = rec.dtcs.filter((d) => {
    if (d.status === "permanent") {
      retained.push(d.code);
      return true;
    }
    cleared.push(d.code);
    return false;
  });
  return { cleared, retained };
}

/** Recent trips for a vehicle, newest first. */
export function getTrips(vin: string, count = 5): Trip[] | undefined {
  const rec = BY_VIN.get(vin);
  if (!rec) return undefined;
  const rng = makeRng(hashString(`${vin}:trips`));
  const ev = rec.profile.powertrain === "ev";
  const trips: Trip[] = [];
  for (let i = 0; i < count; i++) {
    const distanceKm = round(6 + rng() * 60, 1);
    const avgSpeedKph = round(28 + rng() * 45, 0);
    const durationMin = round((distanceKm / Math.max(avgSpeedKph, 1)) * 60, 0);
    trips.push({
      id: `${vin.slice(-4)}-T${count - i}`,
      startedAt: new Date(Date.now() - (i + 1) * 8 * 3_600_000).toISOString(),
      distanceKm,
      durationMin,
      avgSpeedKph,
      harshBraking: Math.floor(rng() * 4),
      harshAccel: Math.floor(rng() * 3),
      maxSpeedKph: round(avgSpeedKph + 25 + rng() * 30, 0),
      energyUsed: ev ? round(distanceKm * 0.16, 2) : round(distanceKm * 0.08, 2),
      energyUnit: ev ? "kWh" : "L",
    });
  }
  return trips;
}

export function vehicleExists(vin: string): boolean {
  return BY_VIN.has(vin);
}

export function powertrainOf(vin: string): Powertrain | undefined {
  return BY_VIN.get(vin)?.profile.powertrain;
}
