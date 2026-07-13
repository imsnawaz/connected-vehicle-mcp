/**
 * Shared domain types for the connected-vehicle MCP server.
 *
 * These model a telematics platform's canonical view of a vehicle: static
 * profile, the live signal set derived from OBD-II PIDs + CAN bus, diagnostic
 * trouble codes, and the rolled-up health score.
 */

/** Powertrain type — drives which signals and health domains apply. */
export type Powertrain = "ice" | "diesel" | "ev" | "phev";

/** The seven health domains scored on the dashboard. */
export type HealthDomain =
  | "powertrain"
  | "emissions"
  | "fuel"
  | "battery"
  | "thermal"
  | "driveline"
  | "dtc";

/** Diagnostic Trouble Code status per OBD-II mode semantics. */
export type DtcStatus = "stored" | "pending" | "permanent";

/** Severity used for triage and DTC-domain scoring. */
export type Severity = "high" | "medium" | "low";

/** Static description of a vehicle in the fleet. */
export interface VehicleProfile {
  vin: string;
  make: string;
  model: string;
  year: number;
  powertrain: Powertrain;
  odometerKm: number;
  /** Human label used in fleet listings. */
  nickname: string;
  /** Last time the telematics unit reported in (ISO string). */
  lastSeen: string;
}

/**
 * Canonical, decoded signal snapshot for a vehicle at one instant.
 * Fields map to OBD-II PIDs and CAN signals.
 *
 * Every field is optional: a rich source (the simulator) populates all of
 * them, while a sparser source (e.g. the Salesforce `Vehicle_Telemetry__c`
 * object) fills only what it measures. Scoring and readers treat a missing
 * field as "no data" rather than assuming a value.
 */
export interface VehicleSignals {
  engineRpm?: number;
  engineLoadPct?: number;
  vehicleSpeedKph?: number;
  throttlePct?: number;
  timingAdvanceDeg?: number;
  mafGramsPerSec?: number;
  intakePressureKpa?: number;
  coolantTempC?: number;
  intakeAirTempC?: number;
  oilTempC?: number;
  ambientTempC?: number;
  shortFuelTrimPct?: number;
  longFuelTrimPct?: number;
  fuelRailKpa?: number;
  fuelLevelPct?: number;
  fuelRateLph?: number;
  o2Lambda?: number;
  catalystTempC?: number;
  egrErrorPct?: number;
  controlModuleVoltage?: number;
  battery12vSohPct?: number;
  transFluidTempC?: number;
  tirePressureKpa?: number[];
  misfireCount?: number;
  odometerKm?: number;
  /** EV / PHEV. */
  hvSocPct?: number;
  hvSohPct?: number;
  hvCellDeltaMv?: number;
  hvPackTempC?: number;
  chargePowerKw?: number;
}

/** A completed trip summary. */
export interface Trip {
  id: string;
  startedAt: string;
  distanceKm: number;
  durationMin: number;
  avgSpeedKph: number;
  harshBraking: number;
  harshAccel: number;
  maxSpeedKph: number;
  energyUsed: number;
  energyUnit: "L" | "kWh";
}

/** One historical snapshot returned by a provider's `getHistory`. */
export interface HistorySnapshot {
  t: string;
  signals: VehicleSignals;
}

/** Metadata for a single trackable OBD-II PID / signal. */
export interface PidDescriptor {
  /** OBD-II PID (e.g. "0x05") or source label for non-PID CAN signals. */
  pid: string;
  /** Machine key used in requests / responses. */
  key: string;
  name: string;
  unit: string;
  domain: HealthDomain;
  /** Extract the value for this PID from a signal snapshot. */
  read: (s: VehicleSignals) => number | undefined;
}

/** A decoded diagnostic trouble code on a vehicle. */
export interface Dtc {
  code: string;
  status: DtcStatus;
  description: string;
  severity: Severity;
  /** Domain the fault primarily affects. */
  domain: HealthDomain;
}

/** An entry in the DTC knowledge base used by `decode_dtc`. */
export interface DtcCatalogEntry {
  code: string;
  description: string;
  system: string;
  severity: Severity;
  domain: HealthDomain;
  likelyCauses: string[];
  symptoms: string[];
  recommendedActions: string[];
}

/** Per-domain score plus the reasons behind it. */
export interface DomainScore {
  domain: HealthDomain;
  score: number;
  weightPct: number;
  notes: string[];
}

/** Full health assessment for a vehicle. */
export interface HealthReport {
  vin: string;
  overallScore: number;
  status: "good" | "attention" | "critical";
  generatedAt: string;
  domains: DomainScore[];
  activeDtcCount: number;
}

/** A predicted maintenance risk for a component. */
export interface MaintenanceRisk {
  component: string;
  domain: HealthDomain;
  riskPct: number;
  severity: Severity;
  recommendation: string;
  evidence: string[];
}
