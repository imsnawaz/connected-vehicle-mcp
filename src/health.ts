/**
 * Health scoring + predictive maintenance.
 *
 * Each domain is scored 0–100 from whatever signals are present, plus active
 * DTCs. Domains with no supporting data are omitted (not scored as 100), and
 * the overall score is a weighted average over the domains that *were* scored,
 * with weights renormalized to those domains. This keeps the score honest for
 * sparse sources (e.g. Salesforce telemetry) as well as the full simulator.
 */
import { getDtcEntry } from "./dtcCatalog.js";
import type {
  Dtc,
  DomainScore,
  HealthDomain,
  HealthReport,
  MaintenanceRisk,
  Powertrain,
  Severity,
  VehicleSignals,
} from "./types.js";

const BASE_WEIGHTS: Record<HealthDomain, number> = {
  powertrain: 25,
  emissions: 15,
  fuel: 12,
  battery: 18,
  thermal: 12,
  driveline: 10,
  dtc: 8,
};

const SEVERITY_PENALTY: Record<Severity, number> = { high: 40, medium: 20, low: 8 };
const SEVERITY_BASE_RISK: Record<Severity, number> = { high: 70, medium: 45, low: 22 };

function clamp01to100(n: number): number {
  return Math.round(Math.min(100, Math.max(0, n)));
}

function has(n: number | undefined): n is number {
  return n !== undefined && Number.isFinite(n);
}

function applicableDomains(pt: Powertrain): HealthDomain[] {
  if (pt === "ev") return ["powertrain", "battery", "thermal", "driveline", "dtc"];
  return ["powertrain", "emissions", "fuel", "battery", "thermal", "driveline", "dtc"];
}

// --- Per-domain scorers (return null when no supporting data) -----------

function scorePowertrain(s: VehicleSignals, pt: Powertrain): DomainScore | null {
  const notes: string[] = [];
  let score = 100;
  let hasData = false;
  if (pt === "ev") {
    if (has(s.hvPackTempC)) {
      hasData = true;
      if (s.hvPackTempC > 40) {
        score -= 20;
        notes.push(`Drive unit / pack temp elevated (${s.hvPackTempC}°C)`);
      }
    }
    if (has(s.engineLoadPct)) {
      hasData = true;
      if (s.engineLoadPct > 85) score -= 10;
    }
  } else {
    if (has(s.misfireCount)) {
      hasData = true;
      if (s.misfireCount > 0) {
        score -= Math.min(s.misfireCount * 3.5, 55);
        notes.push(`Misfires detected (${s.misfireCount} counts)`);
      }
    }
    if (has(s.timingAdvanceDeg)) {
      hasData = true;
      if (Math.abs(s.timingAdvanceDeg - 12) > 6) {
        score -= 8;
        notes.push(`Timing advance off nominal (${s.timingAdvanceDeg}° BTDC)`);
      }
    }
    if (has(s.engineLoadPct)) {
      hasData = true;
      if (s.engineLoadPct > 90) {
        score -= 6;
        notes.push("Sustained high engine load");
      }
    }
  }
  if (!hasData) return null;
  if (notes.length === 0) notes.push("Powertrain signals nominal");
  return { domain: "powertrain", score: clamp01to100(score), weightPct: 0, notes };
}

function scoreEmissions(s: VehicleSignals): DomainScore | null {
  const notes: string[] = [];
  let score = 100;
  let hasData = false;
  if (has(s.o2Lambda)) {
    hasData = true;
    const dev = Math.abs(s.o2Lambda - 1);
    if (dev > 0.03) {
      score -= Math.min(dev * 350, 45);
      notes.push(`O2 lambda off stoichiometric (${s.o2Lambda})`);
    }
  }
  if (has(s.catalystTempC)) {
    hasData = true;
    if (s.catalystTempC > 640) {
      score -= 20;
      notes.push(`Catalyst temp high (${s.catalystTempC}°C) — possible converter inefficiency`);
    }
  }
  if (has(s.egrErrorPct)) {
    hasData = true;
    if (Math.abs(s.egrErrorPct) > 8) {
      score -= 12;
      notes.push(`EGR error ${s.egrErrorPct}%`);
    }
  }
  if (!hasData) return null;
  if (notes.length === 0) notes.push("Emissions within expected range");
  return { domain: "emissions", score: clamp01to100(score), weightPct: 0, notes };
}

function scoreFuel(s: VehicleSignals): DomainScore | null {
  if (!has(s.shortFuelTrimPct) && !has(s.longFuelTrimPct)) return null;
  const notes: string[] = [];
  let score = 100;
  const short = s.shortFuelTrimPct ?? 0;
  const long = s.longFuelTrimPct ?? 0;
  const trim = Math.abs(short) + Math.abs(long);
  if (trim > 10) {
    score -= Math.min((trim - 10) * 2.5, 55);
    notes.push(`Fuel trims elevated (${trim.toFixed(1)}% total, running ${long > 0 ? "lean" : "rich"})`);
  } else {
    notes.push("Fuel trims tight, delivery healthy");
  }
  return { domain: "fuel", score: clamp01to100(score), weightPct: 0, notes };
}

function scoreBattery(s: VehicleSignals, pt: Powertrain): DomainScore | null {
  const notes: string[] = [];
  let score = 100;
  let hasData = false;
  if (has(s.controlModuleVoltage) && has(s.engineRpm) && s.engineRpm > 0) {
    hasData = true;
    if (s.controlModuleVoltage < 13.2) {
      score -= 20;
      notes.push(`Charging voltage low (${s.controlModuleVoltage}V) — check alternator/DC-DC`);
    }
  }
  if (has(s.battery12vSohPct)) {
    hasData = true;
    if (s.battery12vSohPct < 70) {
      score -= (70 - s.battery12vSohPct) * 0.8;
      notes.push(`12V battery level/SoH ${s.battery12vSohPct}%`);
    }
  }
  if ((pt === "ev" || pt === "phev")) {
    if (has(s.hvSohPct)) {
      hasData = true;
      if (s.hvSohPct < 85) {
        score -= (85 - s.hvSohPct) * 1.2;
        notes.push(`HV pack SoH ${s.hvSohPct}%`);
      }
    }
    if (has(s.hvCellDeltaMv)) {
      hasData = true;
      if (s.hvCellDeltaMv > 50) {
        score -= 12;
        notes.push(`HV cell imbalance (${s.hvCellDeltaMv} mV delta)`);
      }
    }
    if (has(s.hvSocPct) && !has(s.hvSohPct)) {
      hasData = true;
      notes.push(`HV charge ${s.hvSocPct}% (pack SoH not reported)`);
      if (s.hvSocPct < 10) score -= 8;
    }
  }
  if (!hasData) return null;
  if (notes.length === 0) notes.push("Battery/charging system healthy");
  return { domain: "battery", score: clamp01to100(score), weightPct: 0, notes };
}

function scoreThermal(s: VehicleSignals, pt: Powertrain): DomainScore | null {
  const notes: string[] = [];
  let score = 100;
  let hasData = false;
  if (pt !== "ev" && has(s.coolantTempC)) {
    hasData = true;
    if (s.coolantTempC > 110) {
      score -= (s.coolantTempC - 110) * 4;
      notes.push(`Coolant temp high (${s.coolantTempC}°C) — overheating risk`);
    } else if (s.coolantTempC < 78) {
      score -= 10;
      notes.push(`Coolant below regulating temp (${s.coolantTempC}°C) — thermostat suspect`);
    }
  }
  if (pt !== "ev" && has(s.oilTempC)) {
    hasData = true;
    if (s.oilTempC > 125) {
      score -= 12;
      notes.push(`Oil temp high (${s.oilTempC}°C)`);
    }
  }
  if (has(s.hvPackTempC)) {
    hasData = true;
    if (s.hvPackTempC > 42) {
      score -= 15;
      notes.push(`HV pack temp high (${s.hvPackTempC}°C)`);
    }
  }
  if (!hasData) return null;
  if (notes.length === 0) notes.push("Thermal management nominal");
  return { domain: "thermal", score: clamp01to100(score), weightPct: 0, notes };
}

function scoreDriveline(s: VehicleSignals): DomainScore | null {
  const notes: string[] = [];
  let score = 100;
  let hasData = false;
  if (has(s.transFluidTempC)) {
    hasData = true;
    if (s.transFluidTempC > 120) {
      score -= (s.transFluidTempC - 120) * 2;
      notes.push(`Transmission fluid hot (${s.transFluidTempC}°C)`);
    }
  }
  if (s.tirePressureKpa && s.tirePressureKpa.length > 0) {
    hasData = true;
    const labels = ["front-left", "front-right", "rear-left", "rear-right"];
    s.tirePressureKpa.forEach((p, i) => {
      if (p < 200) {
        score -= 18;
        notes.push(`Low tire pressure ${labels[i] ?? `#${i + 1}`} (${p} kPa)`);
      }
    });
  }
  if (!hasData) return null;
  if (notes.length === 0) notes.push("Driveline and tires within spec");
  return { domain: "driveline", score: clamp01to100(score), weightPct: 0, notes };
}

function scoreDtc(dtcs: Dtc[]): DomainScore {
  const notes: string[] = [];
  let score = 100;
  for (const d of dtcs) {
    score -= SEVERITY_PENALTY[d.severity];
    notes.push(`${d.code} (${d.severity}, ${d.status})`);
  }
  if (dtcs.length === 0) notes.push("No active diagnostic trouble codes");
  return { domain: "dtc", score: clamp01to100(score), weightPct: 0, notes };
}

// --- Aggregation --------------------------------------------------------

/** Compute the full health report from a signal snapshot + active DTCs. */
export function computeHealth(
  vin: string,
  pt: Powertrain,
  s: VehicleSignals,
  dtcs: Dtc[]
): HealthReport {
  const scorers: Record<HealthDomain, () => DomainScore | null> = {
    powertrain: () => scorePowertrain(s, pt),
    emissions: () => scoreEmissions(s),
    fuel: () => scoreFuel(s),
    battery: () => scoreBattery(s, pt),
    thermal: () => scoreThermal(s, pt),
    driveline: () => scoreDriveline(s),
    dtc: () => scoreDtc(dtcs),
  };

  const scored: DomainScore[] = [];
  for (const d of applicableDomains(pt)) {
    const ds = scorers[d]();
    if (ds) scored.push(ds);
  }

  const totalWeight = scored.reduce((sum, ds) => sum + BASE_WEIGHTS[ds.domain], 0) || 1;
  for (const ds of scored) ds.weightPct = Math.round((BASE_WEIGHTS[ds.domain] / totalWeight) * 100);

  const overall = Math.round(
    scored.reduce((sum, ds) => sum + ds.score * (BASE_WEIGHTS[ds.domain] / totalWeight), 0)
  );

  const status: HealthReport["status"] =
    overall >= 80 ? "good" : overall >= 60 ? "attention" : "critical";

  return {
    vin,
    overallScore: overall,
    status,
    generatedAt: new Date().toISOString(),
    domains: scored,
    activeDtcCount: dtcs.length,
  };
}

// --- Predictive maintenance --------------------------------------------

function riskFromScore(score: number): number {
  return Math.round(Math.min(95, Math.max(3, (100 - score) * 1.25 + 3)));
}

function severityFromRisk(risk: number): Severity {
  return risk >= 60 ? "high" : risk >= 30 ? "medium" : "low";
}

/** Derive component-level maintenance risks from signals, DTCs, and scores. */
export function predictMaintenance(
  pt: Powertrain,
  s: VehicleSignals,
  dtcs: Dtc[],
  report: HealthReport
): MaintenanceRisk[] {
  const risks: MaintenanceRisk[] = [];
  const seen = new Set<string>();
  const domainScore = (d: HealthDomain) => report.domains.find((x) => x.domain === d)?.score ?? 100;
  const add = (r: MaintenanceRisk) => {
    if (seen.has(r.component)) return;
    seen.add(r.component);
    risks.push(r);
  };
  const hasDtc = (pred: (code: string) => boolean) => dtcs.some((d) => pred(d.code));

  // --- Signal-driven risks (only when the signal exists) ---
  if ((has(s.battery12vSohPct) && s.battery12vSohPct < 70) || hasDtc((c) => c === "P0562")) {
    const base = has(s.battery12vSohPct) ? Math.min(domainScore("battery"), s.battery12vSohPct) : domainScore("battery");
    const risk = riskFromScore(base);
    add({
      component: "12V battery / charging",
      domain: "battery",
      riskPct: risk,
      severity: severityFromRisk(risk),
      recommendation: "Load-test the 12V battery and verify alternator/DC-DC output; replace if level/SoH stays low.",
      evidence: [has(s.battery12vSohPct) ? `battery ${s.battery12vSohPct}%` : "code P0562"],
    });
  }

  if (pt !== "ev" && has(s.coolantTempC) && (s.coolantTempC > 108 || domainScore("thermal") < 80)) {
    const risk = riskFromScore(domainScore("thermal"));
    add({
      component: "Cooling system",
      domain: "thermal",
      riskPct: risk,
      severity: severityFromRisk(risk),
      recommendation: "Inspect coolant level, thermostat, and radiator/fan operation before overheating occurs.",
      evidence: [`coolant ${s.coolantTempC}°C`],
    });
  }

  if (pt !== "ev" && has(s.longFuelTrimPct) && Math.abs(s.longFuelTrimPct) > 10) {
    const risk = riskFromScore(domainScore("fuel"));
    add({
      component: "Intake / fuel metering",
      domain: "fuel",
      riskPct: risk,
      severity: severityFromRisk(risk),
      recommendation: "Check for vacuum leaks and clean/replace MAF; verify fuel pressure. Lean trims stress the catalyst.",
      evidence: [`LTFT ${s.longFuelTrimPct}%`],
    });
  }

  if (s.tirePressureKpa) {
    s.tirePressureKpa.forEach((p, i) => {
      if (p < 200) {
        const risk = 55;
        add({
          component: `Tire (${["FL", "FR", "RL", "RR"][i] ?? i + 1})`,
          domain: "driveline",
          riskPct: risk,
          severity: severityFromRisk(risk),
          recommendation: "Inspect for a slow leak and re-inflate; low pressure raises wear, fuel use, and blowout risk.",
          evidence: [`pressure ${p} kPa`],
        });
      }
    });
  }

  // --- DTC-driven risks (works even when signals are sparse) ---
  for (const d of dtcs) {
    const entry = getDtcEntry(d.code);
    const component = entry ? `${entry.system} (${d.code})` : `Fault ${d.code}`;
    const risk = SEVERITY_BASE_RISK[d.severity];
    add({
      component,
      domain: d.domain,
      riskPct: risk,
      severity: d.severity,
      recommendation: entry
        ? entry.recommendedActions.join("; ")
        : `Diagnose ${d.code}: ${d.description}.`,
      evidence: [`active DTC ${d.code} (${d.status})`],
    });
  }

  return risks.sort((a, b) => b.riskPct - a.riskPct);
}
