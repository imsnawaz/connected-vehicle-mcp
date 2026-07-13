/**
 * Minimal DTC knowledge base used by the `decode_dtc` tool and the
 * `dtc://catalog` resource. In production this would be backed by a full
 * SAE J2012 code database; here we cover the codes the simulator can emit.
 */
import type { DtcCatalogEntry, HealthDomain, Severity } from "./types.js";

export const DTC_CATALOG: DtcCatalogEntry[] = [
  {
    code: "P0420",
    description: "Catalyst system efficiency below threshold (Bank 1)",
    system: "Emissions",
    severity: "high",
    domain: "emissions",
    likelyCauses: [
      "Aged or failed catalytic converter",
      "Faulty downstream O2 sensor",
      "Exhaust leak before the rear O2 sensor",
    ],
    symptoms: ["Check-engine light", "Reduced fuel economy", "Failed emissions test"],
    recommendedActions: [
      "Compare upstream vs downstream O2 switching",
      "Inspect for exhaust leaks",
      "Replace catalytic converter if converter efficiency is confirmed low",
    ],
  },
  {
    code: "P0300",
    description: "Random / multiple cylinder misfire detected",
    system: "Ignition / Powertrain",
    severity: "medium",
    domain: "powertrain",
    likelyCauses: [
      "Worn spark plugs or coils",
      "Vacuum leak",
      "Low fuel pressure",
      "Faulty injector",
    ],
    symptoms: ["Rough idle", "Hesitation on acceleration", "Flashing MIL under load"],
    recommendedActions: [
      "Read Mode 06 per-cylinder misfire counts",
      "Inspect/replace plugs and coils",
      "Check fuel pressure and injector balance",
    ],
  },
  {
    code: "P0128",
    description: "Coolant thermostat below regulating temperature",
    system: "Thermal",
    severity: "low",
    domain: "thermal",
    likelyCauses: ["Stuck-open thermostat", "Faulty coolant temp sensor", "Low coolant"],
    symptoms: ["Slow warm-up", "Poor cold fuel economy", "Weak cabin heat"],
    recommendedActions: ["Verify coolant level", "Replace thermostat if stuck open"],
  },
  {
    code: "P0171",
    description: "System too lean (Bank 1)",
    system: "Fuel",
    severity: "medium",
    domain: "fuel",
    likelyCauses: ["Vacuum/intake leak", "Dirty MAF sensor", "Weak fuel pump", "Clogged injectors"],
    symptoms: ["Rough idle", "Loss of power", "Positive long-term fuel trims"],
    recommendedActions: [
      "Inspect intake for leaks",
      "Clean or replace MAF sensor",
      "Check fuel pressure and trims",
    ],
  },
  {
    code: "P0401",
    description: "Exhaust gas recirculation (EGR) flow insufficient",
    system: "Emissions",
    severity: "medium",
    domain: "emissions",
    likelyCauses: ["Clogged EGR passages", "Stuck EGR valve", "Faulty DPFE sensor"],
    symptoms: ["Pinging/knock", "Failed emissions", "Rough idle"],
    recommendedActions: ["Clean EGR passages", "Test EGR valve operation"],
  },
  {
    code: "P0562",
    description: "System voltage low",
    system: "Electrical",
    severity: "medium",
    domain: "battery",
    likelyCauses: ["Failing alternator", "Weak/aged 12V battery", "Corroded grounds"],
    symptoms: ["Slow crank", "Dim lights", "Multiple unrelated warnings"],
    recommendedActions: ["Load-test 12V battery", "Test alternator output", "Clean grounds"],
  },
  {
    code: "P0AFA",
    description: "Hybrid/EV battery voltage low / pack degradation",
    system: "High-voltage battery",
    severity: "high",
    domain: "battery",
    likelyCauses: ["Cell imbalance", "Aged modules", "BMS fault"],
    symptoms: ["Reduced range", "Reduced power", "Warning lamp"],
    recommendedActions: ["Read per-module cell voltages", "Run BMS diagnostics", "Balance/replace modules"],
  },
  {
    code: "P0301",
    description: "Cylinder 1 misfire detected",
    system: "Ignition / Powertrain",
    severity: "medium",
    domain: "powertrain",
    likelyCauses: ["Worn plug/coil on cylinder 1", "Injector fault", "Low compression"],
    symptoms: ["Rough idle", "Hesitation", "Flashing MIL"],
    recommendedActions: ["Swap coil/plug to confirm", "Check compression", "Inspect injector 1"],
  },
  {
    code: "P0455",
    description: "Evaporative emission system leak detected (large leak)",
    system: "Emissions (EVAP)",
    severity: "low",
    domain: "emissions",
    likelyCauses: ["Loose/failed fuel cap", "Cracked EVAP hose", "Faulty purge/vent valve"],
    symptoms: ["Check-engine light", "Fuel smell"],
    recommendedActions: ["Reseat/replace fuel cap", "Smoke-test EVAP system"],
  },
  {
    code: "P0217",
    description: "Engine overheat condition",
    system: "Thermal",
    severity: "high",
    domain: "thermal",
    likelyCauses: ["Low coolant", "Failed water pump/thermostat", "Radiator/fan fault"],
    symptoms: ["High coolant temp", "Steam", "Power derate"],
    recommendedActions: ["Stop driving if overheating", "Check coolant + pump + fan"],
  },
  {
    code: "P0A80",
    description: "Replace hybrid/EV battery pack",
    system: "High-voltage battery",
    severity: "high",
    domain: "battery",
    likelyCauses: ["Severe capacity loss", "Failed module(s)", "Persistent cell imbalance"],
    symptoms: ["Reduced range/power", "Warning lamp", "Fault persists after balancing"],
    recommendedActions: ["Run BMS module report", "Replace degraded modules/pack"],
  },
  {
    code: "P0AC0",
    description: "Hybrid battery temperature sensor circuit",
    system: "High-voltage battery",
    severity: "medium",
    domain: "battery",
    likelyCauses: ["Faulty pack temp sensor", "Wiring/connector fault"],
    symptoms: ["Warning lamp", "Charging restrictions"],
    recommendedActions: ["Check sensor + harness", "Replace faulty sensor"],
  },
  {
    code: "B0100",
    description: "Restraint system / front crash sensor fault",
    system: "Body (SRS)",
    severity: "medium",
    domain: "driveline",
    likelyCauses: ["Faulty crash sensor", "Wiring/connector fault"],
    symptoms: ["Airbag warning lamp"],
    recommendedActions: ["Scan SRS module", "Inspect sensor + harness"],
  },
];

const DTC_BY_CODE = new Map(DTC_CATALOG.map((d) => [d.code, d]));

/** Look up a catalog entry by code (case-insensitive). */
export function getDtcEntry(code: string): DtcCatalogEntry | undefined {
  return DTC_BY_CODE.get(code.toUpperCase());
}

/**
 * Classify any DTC code into a severity, affected domain, and short
 * description. Uses the catalog when available, otherwise infers from the
 * standard SAE J2012 code structure (letter + subsystem digits) so codes not
 * in the knowledge base still score and route sensibly.
 */
export function classifyDtc(code: string): {
  severity: Severity;
  domain: HealthDomain;
  description: string;
} {
  const upper = code.toUpperCase();
  const known = DTC_BY_CODE.get(upper);
  if (known) return { severity: known.severity, domain: known.domain, description: known.description };

  const letter = upper[0];
  if (letter === "B") return { severity: "low", domain: "driveline", description: `Body code ${upper}` };
  if (letter === "C") return { severity: "medium", domain: "driveline", description: `Chassis code ${upper}` };
  if (letter === "U") return { severity: "low", domain: "dtc", description: `Network/communication code ${upper}` };

  // Powertrain "P" codes — route by subsystem.
  const sub = upper.slice(1, 3); // e.g. "0A", "03", "04"
  if (/^0?A/i.test(upper.slice(1, 3)) || upper.startsWith("P0A") || upper.startsWith("P0B")) {
    return { severity: "high", domain: "battery", description: `Hybrid/EV battery code ${upper}` };
  }
  if (sub === "03") return { severity: "medium", domain: "powertrain", description: `Misfire/ignition code ${upper}` };
  if (sub === "04") return { severity: "medium", domain: "emissions", description: `Emissions/EGR code ${upper}` };
  if (sub === "01" || sub === "02") return { severity: "medium", domain: "fuel", description: `Fuel/air metering code ${upper}` };
  return { severity: "medium", domain: "powertrain", description: `Powertrain code ${upper}` };
}
