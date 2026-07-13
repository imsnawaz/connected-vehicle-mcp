/**
 * OBD-II PID catalog. Each descriptor maps a standard PID (SAE J1979 Mode 01)
 * or a CAN-derived signal to a reader over the canonical `VehicleSignals`
 * snapshot, so tools can expose live values with correct units and domains.
 */
import type { PidDescriptor, VehicleSignals } from "./types.js";

export const PID_CATALOG: PidDescriptor[] = [
  // Powertrain / engine
  { pid: "0x0C", key: "engine_rpm", name: "Engine RPM", unit: "rpm", domain: "powertrain", read: (s) => s.engineRpm },
  { pid: "0x04", key: "engine_load", name: "Calculated engine load", unit: "%", domain: "powertrain", read: (s) => s.engineLoadPct },
  { pid: "0x0D", key: "vehicle_speed", name: "Vehicle speed", unit: "km/h", domain: "powertrain", read: (s) => s.vehicleSpeedKph },
  { pid: "0x11", key: "throttle_position", name: "Throttle position", unit: "%", domain: "powertrain", read: (s) => s.throttlePct },
  { pid: "0x0E", key: "timing_advance", name: "Timing advance", unit: "° BTDC", domain: "powertrain", read: (s) => s.timingAdvanceDeg },
  { pid: "0x10", key: "maf", name: "MAF air flow rate", unit: "g/s", domain: "powertrain", read: (s) => s.mafGramsPerSec },
  { pid: "0x0B", key: "intake_pressure", name: "Intake manifold pressure", unit: "kPa", domain: "powertrain", read: (s) => s.intakePressureKpa },
  { pid: "Mode06", key: "misfire_count", name: "Misfire count", unit: "count", domain: "powertrain", read: (s) => s.misfireCount },

  // Fuel system
  { pid: "0x06", key: "short_fuel_trim_b1", name: "Short-term fuel trim B1", unit: "%", domain: "fuel", read: (s) => s.shortFuelTrimPct },
  { pid: "0x07", key: "long_fuel_trim_b1", name: "Long-term fuel trim B1", unit: "%", domain: "fuel", read: (s) => s.longFuelTrimPct },
  { pid: "0x23", key: "fuel_rail_pressure", name: "Fuel rail pressure", unit: "kPa", domain: "fuel", read: (s) => s.fuelRailKpa },
  { pid: "0x2F", key: "fuel_level", name: "Fuel level input", unit: "%", domain: "fuel", read: (s) => s.fuelLevelPct },
  { pid: "0x5E", key: "fuel_rate", name: "Engine fuel rate", unit: "L/h", domain: "fuel", read: (s) => s.fuelRateLph },

  // Emissions & aftertreatment
  { pid: "0x44", key: "commanded_lambda", name: "Commanded equivalence ratio (λ)", unit: "ratio", domain: "emissions", read: (s) => s.o2Lambda },
  { pid: "0x3C", key: "catalyst_temp_b1s1", name: "Catalyst temp B1S1", unit: "°C", domain: "emissions", read: (s) => s.catalystTempC },
  { pid: "0x2D", key: "egr_error", name: "EGR error", unit: "%", domain: "emissions", read: (s) => s.egrErrorPct },

  // Thermal
  { pid: "0x05", key: "coolant_temp", name: "Engine coolant temp", unit: "°C", domain: "thermal", read: (s) => s.coolantTempC },
  { pid: "0x0F", key: "intake_air_temp", name: "Intake air temp", unit: "°C", domain: "thermal", read: (s) => s.intakeAirTempC },
  { pid: "0x5C", key: "oil_temp", name: "Engine oil temp", unit: "°C", domain: "thermal", read: (s) => s.oilTempC },
  { pid: "0x46", key: "ambient_temp", name: "Ambient air temp", unit: "°C", domain: "thermal", read: (s) => s.ambientTempC },

  // Electrical
  { pid: "0x42", key: "module_voltage", name: "Control module voltage", unit: "V", domain: "battery", read: (s) => s.controlModuleVoltage },
  { pid: "derived", key: "battery_12v_soh", name: "12V battery State of Health", unit: "%", domain: "battery", read: (s) => s.battery12vSohPct },
  { pid: "CAN", key: "hv_soc", name: "HV pack State of Charge", unit: "%", domain: "battery", read: (s) => s.hvSocPct },
  { pid: "CAN", key: "hv_soh", name: "HV pack State of Health", unit: "%", domain: "battery", read: (s) => s.hvSohPct },
  { pid: "CAN", key: "hv_cell_delta", name: "HV cell voltage delta", unit: "mV", domain: "battery", read: (s) => s.hvCellDeltaMv },
  { pid: "CAN", key: "hv_pack_temp", name: "HV pack temperature", unit: "°C", domain: "thermal", read: (s) => s.hvPackTempC },
  { pid: "CAN", key: "charge_power", name: "Charge power", unit: "kW", domain: "battery", read: (s) => s.chargePowerKw },

  // Driveline / chassis
  { pid: "CAN", key: "trans_fluid_temp", name: "Transmission fluid temp", unit: "°C", domain: "driveline", read: (s) => s.transFluidTempC },
  { pid: "CAN", key: "tire_pressure_fl", name: "Tire pressure (front-left)", unit: "kPa", domain: "driveline", read: (s) => s.tirePressureKpa?.[0] },
  { pid: "CAN", key: "tire_pressure_fr", name: "Tire pressure (front-right)", unit: "kPa", domain: "driveline", read: (s) => s.tirePressureKpa?.[1] },
  { pid: "CAN", key: "tire_pressure_rl", name: "Tire pressure (rear-left)", unit: "kPa", domain: "driveline", read: (s) => s.tirePressureKpa?.[2] },
  { pid: "CAN", key: "tire_pressure_rr", name: "Tire pressure (rear-right)", unit: "kPa", domain: "driveline", read: (s) => s.tirePressureKpa?.[3] },

  // Distance
  { pid: "0x31", key: "odometer", name: "Distance / odometer", unit: "km", domain: "powertrain", read: (s) => s.odometerKm },
];

const PID_BY_KEY = new Map(PID_CATALOG.map((p) => [p.key, p]));

/** Look up a PID descriptor by its machine key. */
export function getPidByKey(key: string): PidDescriptor | undefined {
  return PID_BY_KEY.get(key);
}

/** All PID keys that resolve to a defined value for the given signals. */
export function availablePidKeys(signals: VehicleSignals): string[] {
  return PID_CATALOG.filter((p) => p.read(signals) !== undefined).map((p) => p.key);
}
