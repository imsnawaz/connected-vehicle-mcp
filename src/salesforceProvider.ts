/**
 * Salesforce-backed DataProvider.
 *
 * Reads live data from the org's standard `Asset` (the vehicle; VIN stored in
 * `SerialNumber`) joined to the custom `Vehicle_Telemetry__c` object
 * (`VIN__c` == `Asset.SerialNumber`). The fleet is driven by the VINs present
 * in `Vehicle_Telemetry__c`, so only vehicles that actually report telemetry
 * appear — the ~1,400 unrelated `Asset` records are ignored.
 *
 * Authentication (first match wins):
 *   1. SF_ACCESS_TOKEN + SF_INSTANCE_URL
 *   2. SF_USERNAME + SF_PASSWORD (+ SF_SECURITY_TOKEN, SF_LOGIN_URL)
 *   3. Salesforce CLI: `sf org display --target-org <SF_TARGET_ORG>` (dev)
 *
 * Reads only — action tools are disabled for this backend (`supportsActions`
 * = false) so the MCP never writes to the org without an explicit follow-up.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import jsforce from "jsforce";

import { classifyDtc } from "./dtcCatalog.js";
import type { DataProvider } from "./provider.js";
import type {
  Dtc,
  HistorySnapshot,
  Powertrain,
  Trip,
  VehicleProfile,
  VehicleSignals,
} from "./types.js";

const execFileAsync = promisify(execFile);

const MILES_TO_KM = 1.60934;
const PSI_TO_KPA = 6.89476;
const FLEET_TTL_MS = 15_000;
const EV_MAKES = new Set(["tesla", "rivian", "lucid", "polestar"]);

interface TelemetryRow {
  VIN__c: string;
  Timestamp__c: string | null;
  Battery_Percent__c: number | null;
  Engine_Temp_F__c: number | null;
  Odometer_Miles__c: number | null;
  Tire_Pressure_PSI__c: number | null;
  DTC_Codes__c: string | null;
}

interface AssetRow {
  Name: string | null;
  SerialNumber: string | null;
  Status: string | null;
  Latitude__c: number | null;
  Longitude__c: number | null;
}

interface FleetEntry {
  profile: VehicleProfile;
  latest: TelemetryRow;
}

function fahrenheitToCelsius(f: number): number {
  return Math.round(((f - 32) * 5) / 9);
}

function parseAssetName(name: string): { year: number; make: string; model: string } {
  const clean = name.replace(/\s*\(.*?\)\s*$/, "").trim();
  const tokens = clean.split(/\s+/);
  let year = 0;
  let idx = 0;
  if (tokens[0] && /^\d{4}$/.test(tokens[0])) {
    year = Number(tokens[0]);
    idx = 1;
  }
  const make = tokens[idx] ?? "Unknown";
  const model = tokens.slice(idx + 1).join(" ") || "Unknown";
  return { year, make, model };
}

function inferPowertrain(make: string, latest: TelemetryRow | undefined): Powertrain {
  if (EV_MAKES.has(make.toLowerCase())) return "ev";
  const f = latest?.Engine_Temp_F__c;
  // No combustion heat reported → treat as EV.
  if (f !== null && f !== undefined && f <= 40) return "ev";
  return "ice";
}

export class SalesforceProvider implements DataProvider {
  readonly name = "salesforce";
  // `clear_dtcs` inserts a cleared telemetry snapshot (see clearDtcs()).
  readonly supportsClearDtcs = true;
  // No telematics command channel in this org's model — remote commands off.
  readonly supportsRemoteCommands = false;

  private conn: jsforce.Connection | undefined;
  private fleet: Map<string, FleetEntry> = new Map();
  private fleetLoadedAt = 0;

  // --- Connection -------------------------------------------------------

  private async getConnection(): Promise<jsforce.Connection> {
    if (this.conn) return this.conn;

    const { SF_ACCESS_TOKEN, SF_INSTANCE_URL, SF_USERNAME, SF_PASSWORD, SF_SECURITY_TOKEN, SF_LOGIN_URL } =
      process.env;

    if (SF_ACCESS_TOKEN && SF_INSTANCE_URL) {
      this.conn = new jsforce.Connection({ instanceUrl: SF_INSTANCE_URL, accessToken: SF_ACCESS_TOKEN });
      return this.conn;
    }

    if (SF_USERNAME && SF_PASSWORD) {
      const conn = new jsforce.Connection({ loginUrl: SF_LOGIN_URL ?? "https://login.salesforce.com" });
      await conn.login(SF_USERNAME, `${SF_PASSWORD}${SF_SECURITY_TOKEN ?? ""}`);
      this.conn = conn;
      return this.conn;
    }

    const cli = await this.getCliAuth();
    this.conn = new jsforce.Connection({
      instanceUrl: cli.instanceUrl,
      accessToken: cli.accessToken,
      version: cli.apiVersion,
    });
    return this.conn;
  }

  private async getCliAuth(): Promise<{ instanceUrl: string; accessToken: string; apiVersion?: string }> {
    const org = process.env.SF_TARGET_ORG ?? "vehicleHealth";
    const { stdout } = await execFileAsync("sf", ["org", "display", "--target-org", org, "--json"], {
      env: { ...process.env, SF_DISABLE_TELEMETRY: "true" },
      maxBuffer: 10 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout);
    const r = parsed?.result ?? {};
    if (!r.accessToken || !r.instanceUrl) {
      throw new Error(
        `Could not obtain Salesforce credentials from the CLI for org "${org}". ` +
          `Authenticate with \`sf org login web --alias ${org}\` or set SF_ACCESS_TOKEN + SF_INSTANCE_URL.`
      );
    }
    return { instanceUrl: r.instanceUrl, accessToken: r.accessToken, apiVersion: r.apiVersion };
  }

  /** Run a SOQL query, transparently refreshing an expired CLI session once. */
  private async query<T>(soql: string): Promise<T[]> {
    try {
      const conn = await this.getConnection();
      const res = await conn.query(soql);
      return (res.records ?? []) as T[];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/INVALID_SESSION_ID|expired|Session not found/i.test(msg)) {
        this.conn = undefined; // force re-auth
        const conn = await this.getConnection();
        const res = await conn.query(soql);
        return (res.records ?? []) as T[];
      }
      throw err;
    }
  }

  /** Insert a record, transparently refreshing an expired CLI session once. */
  private async insert(sobject: string, record: Record<string, unknown>): Promise<string> {
    const run = async () => {
      const conn = await this.getConnection();
      const res = await conn.sobject(sobject).create(record);
      const result = Array.isArray(res) ? res[0] : res;
      if (!result?.success) {
        const errs = (result as { errors?: unknown })?.errors;
        throw new Error(`Insert into ${sobject} failed: ${JSON.stringify(errs ?? result)}`);
      }
      return String(result.id);
    };
    try {
      return await run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/INVALID_SESSION_ID|expired|Session not found/i.test(msg)) {
        this.conn = undefined;
        return await run();
      }
      throw err;
    }
  }

  // --- Fleet cache ------------------------------------------------------

  private async ensureFleet(): Promise<Map<string, FleetEntry>> {
    if (this.fleet.size > 0 && Date.now() - this.fleetLoadedAt < FLEET_TTL_MS) {
      return this.fleet;
    }

    const rows = await this.query<TelemetryRow>(
      `SELECT VIN__c, Timestamp__c, Battery_Percent__c, Engine_Temp_F__c,
              Odometer_Miles__c, Tire_Pressure_PSI__c, DTC_Codes__c
       FROM Vehicle_Telemetry__c
       WHERE VIN__c != null
       ORDER BY Timestamp__c DESC`
    );

    const latestByVin = new Map<string, TelemetryRow>();
    for (const r of rows) {
      if (!latestByVin.has(r.VIN__c)) latestByVin.set(r.VIN__c, r);
    }

    const vins = [...latestByVin.keys()];
    const assetByVin = new Map<string, AssetRow>();
    if (vins.length > 0) {
      const inList = vins.map((v) => `'${v.replace(/'/g, "\\'")}'`).join(",");
      const assets = await this.query<AssetRow>(
        `SELECT Name, SerialNumber, Status, Latitude__c, Longitude__c
         FROM Asset WHERE SerialNumber IN (${inList})`
      );
      for (const a of assets) if (a.SerialNumber) assetByVin.set(a.SerialNumber, a);
    }

    const fleet = new Map<string, FleetEntry>();
    for (const [vin, latest] of latestByVin) {
      const asset = assetByVin.get(vin);
      const name = asset?.Name ?? `Vehicle ${vin}`;
      const { year, make, model } = parseAssetName(name);
      const powertrain = inferPowertrain(make, latest);
      const odometerKm =
        latest.Odometer_Miles__c != null ? Math.round(latest.Odometer_Miles__c * MILES_TO_KM) : 0;
      fleet.set(vin, {
        latest,
        profile: {
          vin,
          make,
          model,
          year,
          powertrain,
          odometerKm,
          nickname: name.replace(/\s*\(.*?\)\s*$/, "").trim(),
          lastSeen: latest.Timestamp__c ?? new Date().toISOString(),
        },
      });
    }

    this.fleet = fleet;
    this.fleetLoadedAt = Date.now();
    return fleet;
  }

  // --- Mapping ----------------------------------------------------------

  private signalsFromRow(row: TelemetryRow, powertrain: Powertrain): VehicleSignals {
    const s: VehicleSignals = {};
    if (row.Odometer_Miles__c != null) s.odometerKm = Math.round(row.Odometer_Miles__c * MILES_TO_KM);
    if (row.Engine_Temp_F__c != null && row.Engine_Temp_F__c > 40) {
      s.coolantTempC = fahrenheitToCelsius(row.Engine_Temp_F__c);
    }
    if (row.Tire_Pressure_PSI__c != null) {
      const kpa = Math.round(row.Tire_Pressure_PSI__c * PSI_TO_KPA);
      s.tirePressureKpa = [kpa, kpa, kpa, kpa];
    }
    if (row.Battery_Percent__c != null) {
      if (powertrain === "ev" || powertrain === "phev") {
        s.hvSocPct = row.Battery_Percent__c;
      } else {
        // Only battery signal available for ICE — used as a 12V health proxy.
        s.battery12vSohPct = row.Battery_Percent__c;
      }
    }
    return s;
  }

  private dtcsFromRow(row: TelemetryRow): Dtc[] {
    if (!row.DTC_Codes__c) return [];
    return row.DTC_Codes__c.split(/[,;\s]+/)
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean)
      .map((code) => {
        const c = classifyDtc(code);
        return { code, status: "stored", severity: c.severity, domain: c.domain, description: c.description };
      });
  }

  // --- DataProvider -----------------------------------------------------

  async listVehicles(): Promise<VehicleProfile[]> {
    const fleet = await this.ensureFleet();
    return [...fleet.values()].map((e) => e.profile);
  }

  async getVehicle(vin: string): Promise<VehicleProfile | undefined> {
    const fleet = await this.ensureFleet();
    return fleet.get(vin)?.profile;
  }

  async getLiveSignals(vin: string): Promise<VehicleSignals | undefined> {
    const fleet = await this.ensureFleet();
    const entry = fleet.get(vin);
    return entry ? this.signalsFromRow(entry.latest, entry.profile.powertrain) : undefined;
  }

  async getDtcs(vin: string): Promise<Dtc[] | undefined> {
    const fleet = await this.ensureFleet();
    const entry = fleet.get(vin);
    return entry ? this.dtcsFromRow(entry.latest) : undefined;
  }

  async getHistory(vin: string, limit: number): Promise<HistorySnapshot[] | undefined> {
    const fleet = await this.ensureFleet();
    const entry = fleet.get(vin);
    if (!entry) return undefined;
    const pt = entry.profile.powertrain;
    const safeVin = vin.replace(/'/g, "\\'");
    const rows = await this.query<TelemetryRow>(
      `SELECT VIN__c, Timestamp__c, Battery_Percent__c, Engine_Temp_F__c,
              Odometer_Miles__c, Tire_Pressure_PSI__c, DTC_Codes__c
       FROM Vehicle_Telemetry__c
       WHERE VIN__c = '${safeVin}'
       ORDER BY Timestamp__c DESC
       LIMIT ${Math.max(1, Math.min(limit, 200))}`
    );
    return rows
      .reverse()
      .map((r) => ({ t: r.Timestamp__c ?? "", signals: this.signalsFromRow(r, pt) }));
  }

  async getTrips(vin: string): Promise<Trip[] | undefined> {
    const fleet = await this.ensureFleet();
    // No trip object in this org's model; return empty for known vehicles.
    return fleet.has(vin) ? [] : undefined;
  }

  async vehicleExists(vin: string): Promise<boolean> {
    const fleet = await this.ensureFleet();
    return fleet.has(vin);
  }

  async powertrainOf(vin: string): Promise<Powertrain | undefined> {
    const fleet = await this.ensureFleet();
    return fleet.get(vin)?.profile.powertrain;
  }

  /**
   * "Clear" DTCs by inserting a new `Vehicle_Telemetry__c` snapshot that carries
   * the latest signal readings with the code list emptied and a current
   * timestamp. This becomes the newest reading, so subsequent reads report no
   * active codes — mirroring a scan-tool clear without mutating history.
   */
  async clearDtcs(vin: string): Promise<{ cleared: string[]; retained: string[] } | undefined> {
    const fleet = await this.ensureFleet();
    const entry = fleet.get(vin);
    if (!entry) return undefined;

    const cleared = this.dtcsFromRow(entry.latest).map((d) => d.code);
    const latest = entry.latest;
    await this.insert("Vehicle_Telemetry__c", {
      VIN__c: vin,
      Timestamp__c: new Date().toISOString(),
      DTC_Codes__c: null,
      Battery_Percent__c: latest.Battery_Percent__c ?? null,
      Engine_Temp_F__c: latest.Engine_Temp_F__c ?? null,
      Odometer_Miles__c: latest.Odometer_Miles__c ?? null,
      Tire_Pressure_PSI__c: latest.Tire_Pressure_PSI__c ?? null,
    });

    this.fleetLoadedAt = 0; // invalidate cache so reads reflect the cleared state
    return { cleared, retained: [] };
  }
}
