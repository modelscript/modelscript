// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Universal BFO/IOF Claim Store for Unstructured Data.
 *
 * Represents engineering claims extracted from unstructured sources (PDFs,
 * Markdown specs, emails, notes) as provenance-annotated BFO 2020 / IOF Core
 * JSON-LD records that project directly into OWL 2 axioms and drive
 * cross-format linter diagnostics.
 */

import { BFO, IOF, RELATIONS } from "./bfo_vocabulary.js";
import type { OWL2Axiom } from "./wasm_ontology.js";

export type ClaimSourceMimeType = "text/markdown" | "text/plain" | "application/pdf" | "message/rfc822" | "text/csv";

export type ClaimKind = "bound" | "temporal" | "spatial" | "ontological" | "regulatory";

export type ClaimOperator = "<=" | ">=" | "==" | "!=" | "<" | ">" | "in" | "contains" | "satisfies";

export type ClaimVerificationStatus = "pass" | "conflict" | "stale" | "ungrounded" | "waived";

export interface ClaimAlmRemoteRef {
  provider: string;
  externalId: string;
  url?: string;
}

export interface ClaimSourceArtifact {
  uri: string;
  sha256: string;
  mimeType: ClaimSourceMimeType;
  title?: string;
  /** Optional file byte size for fast stat-cached staleness checks on large PDFs. */
  size?: number;
  /** Optional file modification timestamp (ms) for fast stat-cached staleness checks. */
  mtimeMs?: number;
  /** Optional external PLM/ALM provenance (Jira, Jama, DOORS NG, Windchill, Teamcenter). */
  almRemote?: ClaimAlmRemoteRef;
}

export interface ClaimSourceAnchor {
  page?: number;
  bbox?: [number, number, number, number];
  lineRange?: [number, number];
  quote: string;
}

export interface ClaimCondition {
  nameHint: string;
  value: number;
  unit?: string;
}

export interface ClaimSpecification {
  kind: ClaimKind;
  statement: string;
  subjectHint: string;
  operator?: ClaimOperator;
  value?: number | string;
  valueMax?: number;
  unit?: string;
  conditions?: ClaimCondition[];
  /** Optional product-variant or BOM configuration tags (e.g. ["Rev3-EU", "LongRange"]). */
  variants?: string[];
  temporalSpec?: string;
  confidence: number;
}

export interface ClaimTargetBinding {
  symbolUri: string;
  symbolName: string;
  domain: string;
  targetUnit?: string;
  alignmentConfidence?: number;
}

export interface ClaimVerificationRecord {
  status: ClaimVerificationStatus;
  lastCheckedHash?: string;
  lastCheckedAt?: string;
  observedValue?: number | string;
  observedUnit?: string;
  conflictSummary?: string;
  waiverReason?: string;
}

export interface ClaimHumanOverride {
  target?: ClaimTargetBinding;
  statement?: string;
  value?: number | string;
  unit?: string;
  waived?: boolean;
  waiverReason?: string;
  editedBy?: string;
  commitSha?: string;
  updatedAt: string;
}

export interface ClaimRecord {
  id: string;
  source: ClaimSourceArtifact;
  anchor: ClaimSourceAnchor;
  claim: ClaimSpecification;
  target?: ClaimTargetBinding;
  verification: ClaimVerificationRecord;
  /** Human triage adjustments preserved across automated re-ingestion. */
  humanOverride?: ClaimHumanOverride;
}

export interface ClaimStoreDocument {
  "@context": Record<string, string>;
  "@type": "ms:ClaimGraph";
  version: "1.0.0";
  updatedAt: string;
  claims: ClaimRecord[];
}

export const DEFAULT_CLAIM_JSONLD_CONTEXT: Record<string, string> = {
  bfo: "http://purl.obolibrary.org/obo/BFO_",
  iof: "https://spec.industrialontologies.org/ontology/core/Core/",
  cco: "http://www.ontologyrepository.com/CommonCoreOntologies/",
  ro: "http://purl.obolibrary.org/obo/RO_",
  qudt: "http://qudt.org/schema/qudt/",
  ms: "https://modelscript.org/ontology/claims#",
};

/** Create an empty JSON-LD claim store document. */
export function createEmptyClaimStore(now: string = new Date().toISOString()): ClaimStoreDocument {
  return {
    "@context": { ...DEFAULT_CLAIM_JSONLD_CONTEXT },
    "@type": "ms:ClaimGraph",
    version: "1.0.0",
    updatedAt: now,
    claims: [],
  };
}

/** Parse and validate a `.modelscript/claims.jsonld` document. */
export function parseClaimStoreJsonLd(raw: string): ClaimStoreDocument {
  const parsed = JSON.parse(raw) as Partial<ClaimStoreDocument>;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.claims)) {
    throw new Error("Invalid claim store JSON-LD: expected an object with a 'claims' array.");
  }
  return {
    "@context":
      parsed["@context"] && typeof parsed["@context"] === "object"
        ? parsed["@context"]
        : { ...DEFAULT_CLAIM_JSONLD_CONTEXT },
    "@type": "ms:ClaimGraph",
    version: "1.0.0",
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    claims: parsed.claims,
  };
}

/** Serialize a claim store document to formatted JSON-LD. */
export function serializeClaimStoreJsonLd(store: ClaimStoreDocument): string {
  return `${JSON.stringify(store, null, 2)}\n`;
}

/**
 * Compute a deterministic, quote-anchored claim ID (`claim_<hash>`) so editing
 * unrelated pages of a PDF does not invalidate human overrides or waivers.
 */
export function computeStableClaimId(sourceUri: string, quote: string): string {
  const norm = `${sourceUri.trim().toLowerCase()}::${quote.trim().replace(/\s+/g, " ").toLowerCase()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < norm.length; i++) {
    const ch = norm.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b);
  }
  return `claim_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export interface ClaimObservedStats {
  min: number;
  max: number;
  final: number;
}

export interface UpsertClaimOptions {
  pruneMissingForSource?: string;
}

export interface VerifiedClaimRepairResult {
  symbolName: string;
  proposedValue: number;
  unit?: string;
  verifiedAcrossClaims: number;
}

const CLAIM_UNIT_SCALE_TABLE: Record<string, { scale: number; si: string }> = {
  // Time
  ns: { scale: 1e-9, si: "s" },
  us: { scale: 1e-6, si: "s" },
  µs: { scale: 1e-6, si: "s" },
  μs: { scale: 1e-6, si: "s" },
  ms: { scale: 1e-3, si: "s" },
  s: { scale: 1, si: "s" },
  min: { scale: 60, si: "s" },
  h: { scale: 3600, si: "s" },
  // Voltage
  uV: { scale: 1e-6, si: "V" },
  µV: { scale: 1e-6, si: "V" },
  μV: { scale: 1e-6, si: "V" },
  mV: { scale: 1e-3, si: "V" },
  V: { scale: 1, si: "V" },
  kV: { scale: 1e3, si: "V" },
  MV: { scale: 1e6, si: "V" },
  // Current
  uA: { scale: 1e-6, si: "A" },
  µA: { scale: 1e-6, si: "A" },
  μA: { scale: 1e-6, si: "A" },
  mA: { scale: 1e-3, si: "A" },
  A: { scale: 1, si: "A" },
  kA: { scale: 1e3, si: "A" },
  // Power
  mW: { scale: 1e-3, si: "W" },
  W: { scale: 1, si: "W" },
  kW: { scale: 1e3, si: "W" },
  MW: { scale: 1e6, si: "W" },
  // Resistance
  mOhm: { scale: 1e-3, si: "Ohm" },
  mΩ: { scale: 1e-3, si: "Ohm" },
  mΩ: { scale: 1e-3, si: "Ohm" },
  Ohm: { scale: 1, si: "Ohm" },
  Ω: { scale: 1, si: "Ohm" },
  Ω: { scale: 1, si: "Ohm" },
  kOhm: { scale: 1e3, si: "Ohm" },
  kΩ: { scale: 1e3, si: "Ohm" },
  kΩ: { scale: 1e3, si: "Ohm" },
  MOhm: { scale: 1e6, si: "Ohm" },
  MΩ: { scale: 1e6, si: "Ohm" },
  MΩ: { scale: 1e6, si: "Ohm" },
  // Capacitance
  pF: { scale: 1e-12, si: "F" },
  nF: { scale: 1e-9, si: "F" },
  uF: { scale: 1e-6, si: "F" },
  µF: { scale: 1e-6, si: "F" },
  μF: { scale: 1e-6, si: "F" },
  mF: { scale: 1e-3, si: "F" },
  F: { scale: 1, si: "F" },
  // Inductance
  nH: { scale: 1e-9, si: "H" },
  uH: { scale: 1e-6, si: "H" },
  µH: { scale: 1e-6, si: "H" },
  μH: { scale: 1e-6, si: "H" },
  mH: { scale: 1e-3, si: "H" },
  H: { scale: 1, si: "H" },
  // Frequency
  Hz: { scale: 1, si: "Hz" },
  kHz: { scale: 1e3, si: "Hz" },
  MHz: { scale: 1e6, si: "Hz" },
  GHz: { scale: 1e9, si: "Hz" },
  // Length
  um: { scale: 1e-6, si: "m" },
  µm: { scale: 1e-6, si: "m" },
  μm: { scale: 1e-6, si: "m" },
  mm: { scale: 1e-3, si: "m" },
  cm: { scale: 1e-2, si: "m" },
  m: { scale: 1, si: "m" },
  km: { scale: 1e3, si: "m" },
  in: { scale: 0.0254, si: "m" },
  ft: { scale: 0.3048, si: "m" },
  // Mass
  mg: { scale: 1e-6, si: "kg" },
  g: { scale: 1e-3, si: "kg" },
  kg: { scale: 1, si: "kg" },
  lb: { scale: 0.45359237, si: "kg" },
  // Force
  N: { scale: 1, si: "N" },
  kN: { scale: 1e3, si: "N" },
  // Pressure
  Pa: { scale: 1, si: "Pa" },
  kPa: { scale: 1e3, si: "Pa" },
  MPa: { scale: 1e6, si: "Pa" },
  bar: { scale: 1e5, si: "Pa" },
  psi: { scale: 6894.757293168, si: "Pa" },
  // Energy
  J: { scale: 1, si: "J" },
  kJ: { scale: 1e3, si: "J" },
  MJ: { scale: 1e6, si: "J" },
  Wh: { scale: 3600, si: "J" },
  kWh: { scale: 3.6e6, si: "J" },
  // Dimensionless ratio
  "%": { scale: 0.01, si: "ratio" },
};

/** Normalize a scalar value + engineering unit to canonical SI units. */
export function normalizeClaimUnitValue(value: number, unit?: string): { value: number; unit: string } {
  if (!unit) return { value, unit: "" };
  const u = unit.trim();
  if (!u) return { value, unit: "" };
  if (u === "K") return { value, unit: "K" };
  if (u === "°C" || u === "degC" || u === "C") return { value: value + 273.15, unit: "K" };
  if (u === "°F" || u === "degF") return { value: ((value - 32) * 5) / 9 + 273.15, unit: "K" };
  const entry = CLAIM_UNIT_SCALE_TABLE[u];
  if (entry) {
    return { value: value * entry.scale, unit: entry.si };
  }
  return { value, unit: u };
}

/**
 * Convert a numeric value from `fromUnit` into `toUnit` via canonical SI normalization.
 * Returns `null` when the units represent incompatible physical dimensions.
 */
export function convertClaimUnitValue(value: number, fromUnit?: string, toUnit?: string): number | null {
  if (!fromUnit || !toUnit) return value;
  const fTrim = fromUnit.trim();
  const tTrim = toUnit.trim();
  if (!fTrim || !tTrim || fTrim === tTrim) return value;
  const normVal = normalizeClaimUnitValue(value, fTrim);
  const normZero = normalizeClaimUnitValue(0, tTrim);
  const normOne = normalizeClaimUnitValue(1, tTrim);
  if (normVal.unit !== normZero.unit) return null;
  const scale = normOne.value - normZero.value;
  if (scale === 0) return null;
  return (normVal.value - normZero.value) / scale;
}

/**
 * Evaluate a claim operator against either a scalar observation or a full
 * simulation trajectory envelope (`{ min, max, final }`).
 */
export function evaluateClaimBound(
  observed: number | ClaimObservedStats,
  op: ClaimOperator,
  target: number,
  targetMax?: number,
): { pass: boolean; summary?: string } {
  if (typeof observed === "number") {
    switch (op) {
      case "<=":
        return observed <= target
          ? { pass: true }
          : { pass: false, summary: `Observed ${observed} exceeds upper bound ${target}` };
      case "<":
        return observed < target
          ? { pass: true }
          : { pass: false, summary: `Observed ${observed} is not strictly less than ${target}` };
      case ">=":
        return observed >= target
          ? { pass: true }
          : { pass: false, summary: `Observed ${observed} is below lower bound ${target}` };
      case ">":
        return observed > target
          ? { pass: true }
          : { pass: false, summary: `Observed ${observed} is not strictly greater than ${target}` };
      case "==":
        return Math.abs(observed - target) <= 1e-6 * Math.max(1, Math.abs(target))
          ? { pass: true }
          : { pass: false, summary: `Observed ${observed} != expected ${target}` };
      case "!=":
        return observed !== target
          ? { pass: true }
          : { pass: false, summary: `Observed ${observed} == forbidden ${target}` };
      case "in":
        if (targetMax !== undefined) {
          return observed >= target && observed <= targetMax
            ? { pass: true }
            : { pass: false, summary: `Observed ${observed} outside [${target}, ${targetMax}]` };
        }
        return observed >= target
          ? { pass: true }
          : { pass: false, summary: `Observed ${observed} is below lower bound ${target}` };
      default:
        return { pass: true };
    }
  }

  switch (op) {
    case "<=":
      return observed.max <= target
        ? { pass: true }
        : { pass: false, summary: `Observed peak ${observed.max} exceeds upper bound ${target}` };
    case "<":
      return observed.max < target
        ? { pass: true }
        : { pass: false, summary: `Observed peak ${observed.max} is not strictly less than ${target}` };
    case ">=":
      return observed.min >= target
        ? { pass: true }
        : { pass: false, summary: `Observed minimum ${observed.min} is below lower bound ${target}` };
    case ">":
      return observed.min > target
        ? { pass: true }
        : { pass: false, summary: `Observed minimum ${observed.min} is not strictly greater than ${target}` };
    case "==":
      return Math.abs(observed.final - target) <= 1e-6 * Math.max(1, Math.abs(target))
        ? { pass: true }
        : { pass: false, summary: `Observed final ${observed.final} != expected ${target}` };
    case "!=":
      return observed.max < target || observed.min > target
        ? { pass: true }
        : {
            pass: false,
            summary: `Observed trajectory [${observed.min}, ${observed.max}] intersects forbidden value ${target}`,
          };
    case "in":
      if (targetMax !== undefined) {
        return observed.min >= target && observed.max <= targetMax
          ? { pass: true }
          : {
              pass: false,
              summary: `Observed trajectory [${observed.min}, ${observed.max}] outside [${target}, ${targetMax}]`,
            };
      }
      return observed.min >= target
        ? { pass: true }
        : { pass: false, summary: `Observed minimum ${observed.min} is below lower bound ${target}` };
    default:
      return { pass: true };
  }
}

/**
 * Compute a unit-normalized repair value that satisfies ALL non-waived numeric
 * claims bound to the same target symbol in `store`.
 */
export function suggestVerifiedClaimRepair(
  claim: ClaimRecord,
  store: ClaimStoreDocument,
): VerifiedClaimRepairResult | null {
  if (!claim.target || typeof claim.claim.value !== "number") return null;
  const siblingClaims = store.claims.filter(
    (c) =>
      c.target?.symbolUri === claim.target?.symbolUri &&
      c.verification.status !== "waived" &&
      typeof c.claim.value === "number",
  );
  if (siblingClaims.length === 0) return null;

  const displayUnit = claim.target.targetUnit ?? claim.claim.unit;
  let canonicalSiUnit = displayUnit ? normalizeClaimUnitValue(0, displayUnit).unit : "";
  if (!canonicalSiUnit) {
    for (const sc of siblingClaims) {
      const u = normalizeClaimUnitValue(0, sc.claim.unit).unit;
      if (u) {
        canonicalSiUnit = u;
        break;
      }
    }
  }

  let lower = -Infinity;
  let upper = Infinity;
  let lowerStrict = false;
  let upperStrict = false;

  for (const sc of siblingClaims) {
    const unitToUse = sc.claim.unit ?? displayUnit;
    const normVal = normalizeClaimUnitValue(sc.claim.value as number, unitToUse);
    if (canonicalSiUnit && normVal.unit && normVal.unit !== canonicalSiUnit) {
      return null;
    }
    const v = normVal.value;
    switch (sc.claim.operator) {
      case "<=":
        if (v < upper) {
          upper = v;
          upperStrict = false;
        }
        break;
      case "<":
        if (v < upper) {
          upper = v;
          upperStrict = true;
        } else if (v === upper) {
          upperStrict = true;
        }
        break;
      case ">=":
        if (v > lower) {
          lower = v;
          lowerStrict = false;
        }
        break;
      case ">":
        if (v > lower) {
          lower = v;
          lowerStrict = true;
        } else if (v === lower) {
          lowerStrict = true;
        }
        break;
      case "==":
        if (v > lower) {
          lower = v;
          lowerStrict = false;
        }
        if (v < upper) {
          upper = v;
          upperStrict = false;
        }
        break;
      case "in": {
        if (v > lower) {
          lower = v;
          lowerStrict = false;
        }
        if (sc.claim.valueMax !== undefined) {
          const normMax = normalizeClaimUnitValue(sc.claim.valueMax, unitToUse);
          if (canonicalSiUnit && normMax.unit && normMax.unit !== canonicalSiUnit) {
            return null;
          }
          if (normMax.value < upper) {
            upper = normMax.value;
            upperStrict = false;
          }
        }
        break;
      }
    }
  }

  if (lower > upper || (lower === upper && (lowerStrict || upperStrict))) {
    return null;
  }

  let proposedSi: number;
  if (Number.isFinite(lower) && Number.isFinite(upper)) {
    proposedSi = (lower + upper) / 2;
  } else if (Number.isFinite(upper)) {
    proposedSi = upper > 0 ? upper * 0.9 : upper - Math.max(1, Math.abs(upper) * 0.1);
  } else if (Number.isFinite(lower)) {
    proposedSi = lower >= 0 ? lower * 1.1 + (lower === 0 ? 1 : 0) : lower * 0.9;
  } else {
    return null;
  }

  let finalVal = proposedSi;
  if (displayUnit && canonicalSiUnit) {
    const converted = convertClaimUnitValue(proposedSi, canonicalSiUnit, displayUnit);
    if (converted === null || !Number.isFinite(converted)) return null;
    finalVal = converted;
  }

  return {
    symbolName: claim.target.symbolName,
    proposedValue: Number(finalVal.toPrecision(4)),
    ...(displayUnit ? { unit: displayUnit } : {}),
    verifiedAcrossClaims: siblingClaims.length,
  };
}

/**
 * Upsert claim records by `id`, automatically preserving any `humanOverride`
 * adjustments (manual symbol re-binds or waivers) across automated re-ingestion.
 */
export function upsertClaimRecords(
  store: ClaimStoreDocument,
  records: readonly ClaimRecord[],
  now: string = new Date().toISOString(),
  options?: UpsertClaimOptions,
): ClaimStoreDocument {
  const incomingIds = new Set(records.map((r) => r.id));
  const pruneSource = options?.pruneMissingForSource;
  const byId = new Map<string, ClaimRecord>();
  for (const existing of store.claims) {
    if (pruneSource && existing.source.uri === pruneSource && !incomingIds.has(existing.id)) {
      if (existing.humanOverride) {
        byId.set(existing.id, {
          ...existing,
          verification: {
            ...existing.verification,
            status: "stale",
            conflictSummary: "Source quote removed or modified; human override retained for audit.",
          },
        });
      }
      continue;
    }
    byId.set(existing.id, existing);
  }
  for (const incoming of records) {
    const prev = byId.get(incoming.id);
    const override = incoming.humanOverride ?? prev?.humanOverride;
    if (override) {
      const overrideMutatedVerificationTarget =
        !incoming.humanOverride &&
        !override.waived &&
        (override.target !== undefined || override.value !== undefined || override.unit !== undefined);
      byId.set(incoming.id, {
        ...incoming,
        ...(override.target ? { target: override.target } : {}),
        claim: {
          ...incoming.claim,
          ...(override.statement ? { statement: override.statement } : {}),
          ...(override.value !== undefined ? { value: override.value } : {}),
          ...(override.unit ? { unit: override.unit } : {}),
        },
        verification: {
          ...incoming.verification,
          ...(override.waived
            ? { status: "waived" as const, ...(override.waiverReason ? { waiverReason: override.waiverReason } : {}) }
            : overrideMutatedVerificationTarget
              ? {
                  status: "stale" as const,
                  conflictSummary: "Claim overridden by human; verification requires re-check against override.",
                }
              : {}),
        },
        humanOverride: override,
      });
    } else {
      byId.set(incoming.id, incoming);
    }
  }
  return {
    ...store,
    updatedAt: now,
    claims: Array.from(byId.values()),
  };
}

/** Compute a deterministic, Git-friendly shard filename for a source document URI. */
export function shardFilenameForSource(sourceUri: string): string {
  const safe = sourceUri.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return `${safe || "source"}.claims.jsonld`;
}

/** Merge multiple sharded or monolithic claim store documents into one deduplicated store. */
export function mergeClaimStores(
  stores: readonly ClaimStoreDocument[],
  now: string = new Date().toISOString(),
): ClaimStoreDocument {
  let merged = createEmptyClaimStore(now);
  for (const s of stores) {
    merged = upsertClaimRecords(merged, s.claims, now);
  }
  return merged;
}

/** Find all claims bound to a formal symbol URI or symbol name. */
export function findClaimsForSymbol(store: ClaimStoreDocument, symbolNameOrUri: string): ClaimRecord[] {
  const needle = symbolNameOrUri.trim().toLowerCase();
  if (!needle) return [];
  return store.claims.filter((rec) => {
    if (!rec.target) return false;
    return (
      rec.target.symbolUri.toLowerCase() === needle ||
      rec.target.symbolName.toLowerCase() === needle ||
      rec.target.symbolUri.toLowerCase().endsWith(`#${needle}`)
    );
  });
}

/** Find all claims originating from a given source artifact URI. */
export function findClaimsForSource(store: ClaimStoreDocument, sourceUri: string): ClaimRecord[] {
  return store.claims.filter((rec) => rec.source.uri === sourceUri);
}

/** Mark claims from `sourceUri` as `stale` if the source artifact SHA-256 changed. */
export function markStaleClaimsForSource(
  store: ClaimStoreDocument,
  sourceUri: string,
  currentSha256: string,
  now: string = new Date().toISOString(),
): ClaimStoreDocument {
  let changed = false;
  const nextClaims = store.claims.map((rec) => {
    if (rec.source.uri !== sourceUri) return rec;
    if (rec.source.sha256 === currentSha256) return rec;
    if (rec.verification.status === "stale") return rec;
    changed = true;
    return {
      ...rec,
      verification: {
        ...rec.verification,
        status: "stale" as const,
        conflictSummary: `Source document changed (expected ${rec.source.sha256.slice(0, 8)}, got ${currentSha256.slice(0, 8)}).`,
      },
    };
  });
  return changed ? { ...store, updatedAt: now, claims: nextClaims } : store;
}

/**
 * Project a BFO/IOF claim store into OWL 2 axioms for `WasmOntologyStore`
 * and `TableauReasoner`.
 */
export function projectClaimStoreToOwl2Axioms(store: ClaimStoreDocument): OWL2Axiom[] {
  const axioms: OWL2Axiom[] = [];
  const seenSources = new Set<string>();

  for (const rec of store.claims) {
    const claimIri = `ms:claim_${rec.id}`;
    const sourceIri = `ms:source_${encodeURIComponent(rec.source.uri)}`;

    if (!seenSources.has(sourceIri)) {
      seenSources.add(sourceIri);
      axioms.push(
        { type: "ClassAssertion", classIri: BFO.GenericallyDependentContinuant, individualIri: sourceIri },
        { type: "DataPropertyAssertion", propertyIri: "ms:hasSourceUri", subjectIri: sourceIri, value: rec.source.uri },
        {
          type: "DataPropertyAssertion",
          propertyIri: "ms:hasSourceSha256",
          subjectIri: sourceIri,
          value: rec.source.sha256,
        },
      );
    }

    axioms.push(
      { type: "ClassAssertion", classIri: IOF.RequirementSpecification, individualIri: claimIri },
      {
        type: "ObjectPropertyAssertion",
        propertyIri: RELATIONS.generically_depends_on,
        subjectIri: claimIri,
        objectIri: sourceIri,
      },
      { type: "DataPropertyAssertion", propertyIri: "ms:hasQuote", subjectIri: claimIri, value: rec.anchor.quote },
      {
        type: "DataPropertyAssertion",
        propertyIri: "ms:hasStatement",
        subjectIri: claimIri,
        value: rec.claim.statement,
      },
      {
        type: "DataPropertyAssertion",
        propertyIri: "ms:hasStatus",
        subjectIri: claimIri,
        value: rec.verification.status,
      },
    );

    if (rec.claim.unit) {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: "ms:hasUnit",
        subjectIri: claimIri,
        value: rec.claim.unit,
      });
    }

    if (rec.claim.variants) {
      for (const variant of rec.claim.variants) {
        axioms.push({
          type: "DataPropertyAssertion",
          propertyIri: "ms:appliesToVariant",
          subjectIri: claimIri,
          value: variant,
        });
      }
    }

    if (rec.source.almRemote) {
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: "ms:almExternalId",
        subjectIri: claimIri,
        value: `${rec.source.almRemote.provider}:${rec.source.almRemote.externalId}`,
      });
    }

    if (typeof rec.claim.value === "number") {
      const opMap: Record<string, "<" | "<=" | ">" | ">=" | "=" | "!=" | undefined> = {
        "<": "<",
        "<=": "<=",
        ">": ">",
        ">=": ">=",
        "==": "=",
        "!=": "!=",
      };
      const mappedOp = rec.claim.operator ? opMap[rec.claim.operator] : undefined;
      axioms.push({
        type: "DataPropertyAssertion",
        propertyIri: "ms:hasTargetValue",
        subjectIri: claimIri,
        value: String(rec.claim.value),
        ...(mappedOp ? { op: mappedOp } : {}),
        ...(mappedOp === "<=" || mappedOp === "<" ? { maxVal: rec.claim.value } : {}),
        ...(mappedOp === ">=" || mappedOp === ">" ? { minVal: rec.claim.value } : {}),
      });
    }

    if (rec.target) {
      const targetIri = rec.target.symbolUri;
      axioms.push(
        { type: "ClassAssertion", classIri: BFO.Entity, individualIri: targetIri },
        { type: "ObjectPropertyAssertion", propertyIri: "iof:isAbout", subjectIri: claimIri, objectIri: targetIri },
      );
      if (rec.verification.status === "pass") {
        axioms.push({
          type: "ObjectPropertyAssertion",
          propertyIri: RELATIONS.satisfies,
          subjectIri: targetIri,
          objectIri: claimIri,
        });
      }
    }
  }

  return axioms;
}
