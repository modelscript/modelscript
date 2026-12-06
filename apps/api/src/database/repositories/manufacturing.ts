// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingManifestSection } from "@modelscript/runtime";
import { BaseRepository } from "./base.js";

export interface ManufacturingCapabilityRow {
  package_name: string;
  version: string;
  kind: string;
  taxonomy_json: string | null;
  provides_json: string | null;
  requires_json: string | null;
  envelope_json: string | null;
  fidelities_json: string | null;
  targets_json: string | null;
  qualification_json: string | null;
  tolerance_min_mm: number | null;
  roughness_min_um: number | null;
  max_power_kw: number | null;
  max_temp_k: number | null;
  max_spindle_rpm: number | null;
  certified: number;
  updated_at: string;
}

export interface ManufacturingCapabilityFilter {
  kind?: string | undefined;
  taxonomy?: string | undefined;
  trait?: string | undefined;
  material?: string | undefined;
  maxToleranceMm?: number | undefined;
  maxRoughnessUm?: number | undefined;
  target?: string | undefined;
  certified?: boolean | undefined;
}

export interface ManufacturingSummaryDto {
  kind: string;
  taxonomy?: string[] | undefined;
  provides?: string[] | undefined;
  targets?: string[] | undefined;
  certified?: boolean | undefined;
  toleranceMinMm?: number | undefined;
  roughnessMinUm?: number | undefined;
  maxPowerKw?: number | undefined;
  maxTempK?: number | undefined;
  maxSpindleRpm?: number | undefined;
  qualifiedMaterials?: string[] | undefined;
}

function parseJsonStringArray(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonRecord(raw: string | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function rowToManufacturingSummary(row: ManufacturingCapabilityRow): ManufacturingSummaryDto {
  const taxonomy = parseJsonStringArray(row.taxonomy_json);
  const provides = parseJsonStringArray(row.provides_json);
  const targets = parseJsonStringArray(row.targets_json);
  const envelope = parseJsonRecord(row.envelope_json);
  const qualifiedMaterials = Array.isArray(envelope?.["qualifiedMaterials"])
    ? envelope["qualifiedMaterials"].filter((x): x is string => typeof x === "string")
    : undefined;

  return {
    kind: row.kind,
    ...(taxonomy && taxonomy.length > 0 ? { taxonomy } : {}),
    ...(provides && provides.length > 0 ? { provides } : {}),
    ...(targets && targets.length > 0 ? { targets } : {}),
    certified: row.certified === 1,
    ...(row.tolerance_min_mm !== null ? { toleranceMinMm: row.tolerance_min_mm } : {}),
    ...(row.roughness_min_um !== null ? { roughnessMinUm: row.roughness_min_um } : {}),
    ...(row.max_power_kw !== null ? { maxPowerKw: row.max_power_kw } : {}),
    ...(row.max_temp_k !== null ? { maxTempK: row.max_temp_k } : {}),
    ...(row.max_spindle_rpm !== null ? { maxSpindleRpm: row.max_spindle_rpm } : {}),
    ...(qualifiedMaterials && qualifiedMaterials.length > 0 ? { qualifiedMaterials } : {}),
  };
}

export function matchesManufacturingFilter(
  summary: ManufacturingSummaryDto,
  filter: ManufacturingCapabilityFilter,
): boolean {
  if (filter.kind && summary.kind.toLowerCase() !== filter.kind.toLowerCase()) {
    return false;
  }
  if (filter.certified === true && summary.certified !== true) {
    return false;
  }
  if (filter.taxonomy) {
    const needle = filter.taxonomy.toLowerCase();
    if (!(summary.taxonomy ?? []).some((t) => t.toLowerCase().includes(needle))) {
      return false;
    }
  }
  if (filter.trait) {
    const needle = filter.trait.toLowerCase();
    if (!(summary.provides ?? []).some((t) => t.toLowerCase().includes(needle))) {
      return false;
    }
  }
  if (filter.target) {
    const needle = filter.target.toLowerCase();
    if (!(summary.targets ?? []).some((t) => t.toLowerCase() === needle)) {
      return false;
    }
  }
  if (filter.material) {
    const needle = filter.material.toLowerCase();
    const quals = summary.qualifiedMaterials ?? [];
    if (!quals.some((m) => m.toLowerCase().includes(needle))) {
      return false;
    }
  }
  if (filter.maxToleranceMm !== undefined) {
    if (summary.toleranceMinMm === undefined || summary.toleranceMinMm > filter.maxToleranceMm) {
      return false;
    }
  }
  if (filter.maxRoughnessUm !== undefined) {
    if (summary.roughnessMinUm === undefined || summary.roughnessMinUm > filter.maxRoughnessUm) {
      return false;
    }
  }
  return true;
}

export class ManufacturingCapabilityRepository extends BaseRepository {
  upsertManufacturingCapability(packageName: string, version: string, section: ManufacturingManifestSection): void {
    const env = section.envelope;
    const certified = section.qualification?.certified === true ? 1 : 0;

    this.run(
      `INSERT INTO manufacturing_capabilities (
        package_name, version, kind, taxonomy_json, provides_json, requires_json,
        envelope_json, fidelities_json, targets_json, qualification_json,
        tolerance_min_mm, roughness_min_um, max_power_kw, max_temp_k, max_spindle_rpm,
        certified, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(package_name, version) DO UPDATE SET
        kind = excluded.kind,
        taxonomy_json = excluded.taxonomy_json,
        provides_json = excluded.provides_json,
        requires_json = excluded.requires_json,
        envelope_json = excluded.envelope_json,
        fidelities_json = excluded.fidelities_json,
        targets_json = excluded.targets_json,
        qualification_json = excluded.qualification_json,
        tolerance_min_mm = excluded.tolerance_min_mm,
        roughness_min_um = excluded.roughness_min_um,
        max_power_kw = excluded.max_power_kw,
        max_temp_k = excluded.max_temp_k,
        max_spindle_rpm = excluded.max_spindle_rpm,
        certified = excluded.certified,
        updated_at = datetime('now')`,
      packageName,
      version,
      section.kind,
      section.taxonomy ? JSON.stringify(section.taxonomy) : null,
      section.provides ? JSON.stringify(section.provides) : null,
      section.requires ? JSON.stringify(section.requires) : null,
      env ? JSON.stringify(env) : null,
      section.fidelities ? JSON.stringify(section.fidelities) : null,
      section.targets ? JSON.stringify(section.targets) : null,
      section.qualification ? JSON.stringify(section.qualification) : null,
      typeof env?.toleranceMinMm === "number" ? env.toleranceMinMm : null,
      typeof env?.roughnessMinUm === "number" ? env.roughnessMinUm : null,
      typeof env?.maxPowerKw === "number" ? env.maxPowerKw : null,
      typeof env?.maxTempK === "number" ? env.maxTempK : null,
      typeof env?.maxSpindleRpm === "number" ? env.maxSpindleRpm : null,
      certified,
    );
  }

  getManufacturingCapability(packageName: string, version: string): ManufacturingCapabilityRow | null {
    return (
      this.get<ManufacturingCapabilityRow>(
        `SELECT * FROM manufacturing_capabilities WHERE package_name = ? AND version = ?`,
        packageName,
        version,
      ) ?? null
    );
  }

  listManufacturingCapabilitiesByLatest(): Map<string, ManufacturingCapabilityRow> {
    const rows = this.all<ManufacturingCapabilityRow>(
      `SELECT * FROM manufacturing_capabilities ORDER BY updated_at DESC`,
    );
    const map = new Map<string, ManufacturingCapabilityRow>();
    for (const row of rows) {
      if (!map.has(row.package_name)) {
        map.set(row.package_name, row);
      }
    }
    return map;
  }

  queryManufacturingCapabilities(filter: ManufacturingCapabilityFilter): ManufacturingCapabilityRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.kind) {
      clauses.push("LOWER(kind) = LOWER(?)");
      params.push(filter.kind);
    }
    if (filter.certified === true) {
      clauses.push("certified = 1");
    }
    if (filter.maxToleranceMm !== undefined) {
      clauses.push("tolerance_min_mm IS NOT NULL AND tolerance_min_mm <= ?");
      params.push(filter.maxToleranceMm);
    }
    if (filter.maxRoughnessUm !== undefined) {
      clauses.push("roughness_min_um IS NOT NULL AND roughness_min_um <= ?");
      params.push(filter.maxRoughnessUm);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const candidates = this.all<ManufacturingCapabilityRow>(
      `SELECT * FROM manufacturing_capabilities ${whereSql} ORDER BY package_name ASC, updated_at DESC`,
      ...params,
    );

    return candidates.filter((row) => matchesManufacturingFilter(rowToManufacturingSummary(row), filter));
  }
}
