// SPDX-License-Identifier: AGPL-3.0-or-later

import { type RecipeExampleInput } from "@modelscript/ml";
import { ConstrainedZonotope, type HypergraphTokenOverride } from "@modelscript/runtime";
import type { Request } from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryDatabase } from "../../database.js";
import type { OverlayPatchAction, OverlayPatchRow } from "../../database/repositories/recipe-debug.js";

export const VALID_PATCH_ACTIONS = new Set<OverlayPatchAction>(["quarantine", "patch_source", "hypergraph_override"]);

export interface ShardJsonlRow {
  example_id?: string | undefined;
  uri?: string | undefined;
  dialect?: string | undefined;
  m_init?: number | undefined;
  token_ids?: unknown[] | undefined;
  group_ids?: unknown[] | undefined;
  rel_type_ids?: unknown[] | undefined;
  rel_signs?: unknown[] | undefined;
  source?: string | undefined;
  formal_cert?:
    | {
        gate1_glr?: boolean | undefined;
        gate2_units?: boolean | undefined;
        gate3_smt?: boolean | undefined;
        gate4_dae?: boolean | undefined;
        cad_clearance?: boolean | null | undefined;
      }
    | null
    | undefined;
}

export interface BrowsableShardRow {
  exampleId: string;
  uri: string;
  dialect: string;
  mInit: number;
  tokenCount: number;
  groupCount: number;
  formalCert: {
    gate1GlrSyntax: boolean;
    gate2QudvUnits: boolean;
    gate3SmtFeasibility: boolean;
    gate4DaeBalance: boolean;
    cadClearance?: boolean | undefined;
    diagnostics?: string[] | undefined;
  } | null;
  gatePassed: boolean;
  quarantined: boolean;
  hasSourcePatch: boolean;
  hasHypergraphOverride: boolean;
  activePatches: ReturnType<typeof mapPatchRow>[];
  source?: string | undefined;
}

export type LinearConstraintSense = "<=" | ">=" | "==";

export interface NormalizedParamSpec {
  name: string;
  nominal: number;
  halfWidth: number;
}

export interface NormalizedLinearConstraint {
  id: string;
  expression?: string | undefined;
  coeffs: Record<string, number>;
  sense: LinearConstraintSense;
  rhs: number;
}

export const VALID_CONSTRAINT_SENSES = new Set<LinearConstraintSense>(["<=", ">=", "=="]);

export function resolveMlStorageDir(database: LibraryDatabase, storageDir?: string): string {
  if (storageDir && storageDir.trim()) {
    const clean = storageDir.trim();
    return path.basename(clean) === "ml-memory" ? clean : path.join(clean, "ml-memory");
  }
  const dbName = database.db.name;
  if (dbName && dbName !== ":memory:") {
    const dbDir = path.dirname(dbName);
    const siblingStorage = path.join(dbDir, "storage", "ml-memory");
    if (fs.existsSync(siblingStorage)) return siblingStorage;
    return path.join(dbDir, "ml-memory");
  }
  return path.join(os.tmpdir(), "modelscript-ml-memory");
}

export function resolveExistingShardFilePath(
  database: LibraryDatabase,
  relOrAbsStoragePath: string,
  storageDir?: string,
): string | null {
  if (path.isAbsolute(relOrAbsStoragePath) && fs.existsSync(relOrAbsStoragePath)) {
    return relOrAbsStoragePath;
  }
  const candidates: string[] = [];
  if (storageDir && storageDir.trim()) {
    const clean = storageDir.trim();
    candidates.push(path.join(clean, "ml-memory", relOrAbsStoragePath));
    candidates.push(path.join(clean, relOrAbsStoragePath));
  }
  const dbName = database.db.name;
  if (dbName && dbName !== ":memory:") {
    const dbDir = path.dirname(dbName);
    candidates.push(path.join(dbDir, "storage", "ml-memory", relOrAbsStoragePath));
    candidates.push(path.join(dbDir, "ml-memory", relOrAbsStoragePath));
    candidates.push(path.join(dbDir, relOrAbsStoragePath));
  }
  candidates.push(path.join(resolveMlStorageDir(database, storageDir), relOrAbsStoragePath));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function resolveCallerOrgId(req: Request): number | null {
  const rawHeader = req.headers["x-modelscript-org-id"];
  if (typeof rawHeader === "string" && /^\d+$/.test(rawHeader)) {
    return Number(rawHeader);
  }
  return null;
}

export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function normalizeExampleInputs(raw: unknown): RecipeExampleInput[] | null {
  if (!Array.isArray(raw)) return null;
  const out: RecipeExampleInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj["source"] !== "string") return null;
    const uri = typeof obj["uri"] === "string" && obj["uri"].trim() ? obj["uri"].trim() : `example_${i}`;
    const dialect =
      typeof obj["dialect"] === "string" && obj["dialect"].trim() ? obj["dialect"].trim().toLowerCase() : "text";
    const entry: RecipeExampleInput = {
      uri,
      dialect,
      source: obj["source"],
    };
    if (typeof obj["exampleId"] === "string" && obj["exampleId"].trim()) {
      entry.exampleId = obj["exampleId"].trim();
    }
    out.push(entry);
  }
  return out;
}

export function normalizeConstraintParams(raw: unknown): NormalizedParamSpec[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: NormalizedParamSpec[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    const name = typeof obj["name"] === "string" ? obj["name"].trim() : "";
    const nominal = obj["nominal"];
    const halfWidth = obj["halfWidth"];
    if (
      !name ||
      seen.has(name) ||
      typeof nominal !== "number" ||
      !Number.isFinite(nominal) ||
      typeof halfWidth !== "number" ||
      !Number.isFinite(halfWidth) ||
      halfWidth < 0
    ) {
      return null;
    }
    seen.add(name);
    out.push({ name, nominal, halfWidth });
  }
  return out;
}

export function normalizeLinearConstraints(raw: unknown): NormalizedLinearConstraint[] | null {
  if (!Array.isArray(raw)) return null;
  const out: NormalizedLinearConstraint[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    const id = typeof obj["id"] === "string" && obj["id"].trim() ? obj["id"].trim() : `c_${i}`;
    const sense = obj["sense"];
    const rhs = obj["rhs"];
    const rawCoeffs = obj["coeffs"];
    if (
      typeof sense !== "string" ||
      !VALID_CONSTRAINT_SENSES.has(sense as LinearConstraintSense) ||
      typeof rhs !== "number" ||
      !Number.isFinite(rhs) ||
      !rawCoeffs ||
      typeof rawCoeffs !== "object" ||
      Array.isArray(rawCoeffs)
    ) {
      return null;
    }
    const coeffs: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawCoeffs as Record<string, unknown>)) {
      if (typeof v !== "number" || !Number.isFinite(v)) return null;
      coeffs[k] = v;
    }
    const expression = typeof obj["expression"] === "string" ? obj["expression"] : undefined;
    out.push({
      id,
      ...(expression !== undefined ? { expression } : {}),
      coeffs,
      sense: sense as LinearConstraintSense,
      rhs,
    });
  }
  return out;
}

export function applyLinearConstraintToZonotope(
  cz: ConstrainedZonotope,
  constraint: NormalizedLinearConstraint,
  paramIndex: Map<string, number>,
  dim: number,
): ConstrainedZonotope {
  const h = new Array<number>(dim).fill(0);
  for (const [paramName, coeff] of Object.entries(constraint.coeffs)) {
    const idx = paramIndex.get(paramName);
    if (idx !== undefined) {
      h[idx] = (h[idx] ?? 0) + coeff;
    }
  }
  if (constraint.sense === "<=") {
    return cz.intersectHalfspace(h, constraint.rhs);
  }
  if (constraint.sense === ">=") {
    return cz.intersectHalfspace(
      h.map((v) => -v),
      -constraint.rhs,
    );
  }
  return cz.intersectHyperplane(h, constraint.rhs);
}

export function isConstraintSubsetFeasible(
  baseCz: ConstrainedZonotope,
  constraints: NormalizedLinearConstraint[],
  paramIndex: Map<string, number>,
  dim: number,
): boolean {
  let cz = baseCz;
  for (const c of constraints) {
    cz = applyLinearConstraintToZonotope(cz, c, paramIndex, dim);
  }
  return cz.isFeasible();
}

export function findConflictingConstraintIds(
  baseCz: ConstrainedZonotope,
  constraints: NormalizedLinearConstraint[],
  paramIndex: Map<string, number>,
  dim: number,
): string[] {
  if (constraints.length === 0) return [];

  const conflictingSet = new Set<string>();
  const remaining: NormalizedLinearConstraint[] = [];

  // 1. Identify constraints individually inconsistent with the parameter box
  for (const c of constraints) {
    const singleCz = applyLinearConstraintToZonotope(baseCz, c, paramIndex, dim);
    if (!singleCz.isFeasible()) {
      conflictingSet.add(c.id);
    } else {
      remaining.push(c);
    }
  }

  // 2. If remaining constraints are mutually inconsistent, extract a minimal conflicting subset (IIS)
  if (remaining.length > 0 && !isConstraintSubsetFeasible(baseCz, remaining, paramIndex, dim)) {
    if (remaining.length <= 64) {
      let active = [...remaining];
      for (let i = 0; i < remaining.length; i++) {
        const candidate = remaining[i]!;
        const withoutCandidate = active.filter((c) => c !== candidate);
        if (withoutCandidate.length > 0 && !isConstraintSubsetFeasible(baseCz, withoutCandidate, paramIndex, dim)) {
          active = withoutCandidate;
        }
      }
      for (const c of active) {
        conflictingSet.add(c.id);
      }
    } else {
      let accCz = baseCz;
      for (const c of remaining) {
        const nextCz = applyLinearConstraintToZonotope(accCz, c, paramIndex, dim);
        if (!nextCz.isFeasible()) {
          conflictingSet.add(c.id);
        } else {
          accCz = nextCz;
        }
      }
    }
  }

  // Fallback safeguard: ensure at least one conflicting ID is surfaced when infeasible
  if (conflictingSet.size === 0) {
    for (const c of constraints) {
      conflictingSet.add(c.id);
    }
  }

  const ordered: string[] = [];
  const emitted = new Set<string>();
  for (const c of constraints) {
    if (conflictingSet.has(c.id) && !emitted.has(c.id)) {
      emitted.add(c.id);
      ordered.push(c.id);
    }
  }
  return ordered;
}

export function mapPatchRow(row: OverlayPatchRow) {
  const parsedOverrides = row.overrides_json ? parseJsonSafe<unknown>(row.overrides_json, undefined) : undefined;
  let hypergraphOverrides: HypergraphTokenOverride[] | undefined;
  let constraints: unknown[] | undefined;
  if (Array.isArray(parsedOverrides)) {
    hypergraphOverrides = parsedOverrides as HypergraphTokenOverride[];
  } else if (parsedOverrides && typeof parsedOverrides === "object") {
    const obj = parsedOverrides as Record<string, unknown>;
    if (Array.isArray(obj["overrides"])) {
      hypergraphOverrides = obj["overrides"] as HypergraphTokenOverride[];
    }
    if (Array.isArray(obj["constraints"])) {
      constraints = obj["constraints"];
    }
  }
  return {
    id: row.id,
    recipeName: row.recipe_name,
    exampleId: row.example_id,
    action: row.action,
    reason: row.reason,
    ...(row.patched_source !== null ? { patchedSource: row.patched_source } : {}),
    ...(hypergraphOverrides !== undefined ? { hypergraphOverrides } : {}),
    ...(constraints !== undefined ? { constraints } : {}),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

export function loadDiskAnnIndexedSymbols(database: LibraryDatabase, callerOrgId: number | null): Set<string> {
  const symbols = new Set<string>();
  const rows = database.recipeDebug.listMemoryChunkSymbolTags(callerOrgId);

  for (const row of rows) {
    const tags = parseJsonSafe<unknown[]>(row.symbol_tags_json, []);
    if (!Array.isArray(tags)) continue;
    for (const tag of tags) {
      if (typeof tag === "string") {
        const clean = tag.trim();
        if (clean) symbols.add(clean);
      }
    }
  }
  return symbols;
}

export function readShardJsonlRows(
  shardId: string,
  defaultDialect: string,
  shardFilePath: string,
): BrowsableShardRow[] {
  const rawRows: BrowsableShardRow[] = [];
  const content = fs.readFileSync(shardFilePath, "utf8");
  const lines = content.split("\n").filter((l) => l.trim().length > 0);
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseJsonSafe<ShardJsonlRow | null>(lines[i], null);
    if (!parsed) continue;
    const exampleId =
      typeof parsed.example_id === "string" && parsed.example_id.trim() ? parsed.example_id.trim() : `${shardId}:${i}`;
    const uri = typeof parsed.uri === "string" && parsed.uri.trim() ? parsed.uri.trim() : exampleId;
    const dialect =
      typeof parsed.dialect === "string" && parsed.dialect.trim()
        ? parsed.dialect.trim().toLowerCase()
        : defaultDialect;
    const mInit = typeof parsed.m_init === "number" && Number.isFinite(parsed.m_init) ? parsed.m_init : 0;
    const tokenCount = Array.isArray(parsed.token_ids) ? parsed.token_ids.length : 0;
    const groupSet = new Set<number>();
    if (Array.isArray(parsed.group_ids)) {
      for (const g of parsed.group_ids) {
        if (typeof g === "number" && g > 0) groupSet.add(g);
      }
    }
    const fc = parsed.formal_cert;
    const formalCert = fc
      ? {
          gate1GlrSyntax: Boolean(fc.gate1_glr),
          gate2QudvUnits: Boolean(fc.gate2_units),
          gate3SmtFeasibility: Boolean(fc.gate3_smt),
          gate4DaeBalance: Boolean(fc.gate4_dae),
          ...(typeof fc.cad_clearance === "boolean" ? { cadClearance: fc.cad_clearance } : {}),
        }
      : null;
    const gatePassed = formalCert
      ? formalCert.gate1GlrSyntax &&
        formalCert.gate2QudvUnits &&
        formalCert.gate3SmtFeasibility &&
        formalCert.gate4DaeBalance
      : false;

    rawRows.push({
      exampleId,
      uri,
      dialect,
      mInit,
      tokenCount,
      groupCount: groupSet.size,
      formalCert,
      gatePassed,
      quarantined: false,
      hasSourcePatch: false,
      hasHypergraphOverride: false,
      activePatches: [],
      ...(typeof parsed.source === "string" ? { source: parsed.source } : {}),
    });
  }
  return rawRows;
}
