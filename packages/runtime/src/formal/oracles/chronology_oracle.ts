// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Chronology Theory Oracle (ISO 8601-2 EDTF & Allen-style Interval Propagation).
 *
 * Verifies temporal consistency across historical, archaeological, and prosopographical datasets:
 *   1. ISO 8601-2 Extended Date/Time Format (EDTF) parsing (`1452~`, `1480/1492`, `15XX`, `-0499`, `..1500`).
 *   2. Monotonic fixpoint bound propagation over `before` and `during` temporal constraints.
 *   3. Prosopographical `withinLifespan` anachronism detection.
 */

import type { ConflictClause, SharedEquality, TheoryLiteral, TheoryOracle } from "../theory_coordinator.js";
import { hasSharedEqualityWithLiteral, retainSharedEqualitiesWithoutLiteral } from "./retraction_utils.js";
import { UndoTrail } from "./undo_trail.js";

export interface EdtfInterval {
  minYear: number;
  maxYear: number;
  uncertain: boolean;
  approximate: boolean;
}

interface ParsedEdtfEndpoint {
  minYear: number;
  maxYear: number;
  uncertain: boolean;
  approximate: boolean;
}

function parseQualifiers(raw: string): { uncertain: boolean; approximate: boolean } {
  let uncertain = false;
  let approximate = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "?") uncertain = true;
    else if (ch === "~") approximate = true;
    else if (ch === "%") {
      uncertain = true;
      approximate = true;
    }
  }
  return { uncertain, approximate };
}

function parseYearToken(rawYear: string): { minYear: number; maxYear: number } | null {
  let s = rawYear.trim();
  if (s.startsWith("Y") || s.startsWith("y")) {
    s = s.slice(1);
  }
  const match = /^(-?)([0-9Xx]{4,})$/.exec(s);
  if (!match) return null;

  const isNeg = match[1] === "-";
  const digits = match[2]!;

  let loStr = "";
  let hiStr = "";
  for (let i = 0; i < digits.length; i++) {
    const ch = digits[i]!;
    if (ch === "X" || ch === "x") {
      loStr += "0";
      hiStr += "9";
    } else {
      loStr += ch;
      hiStr += ch;
    }
  }

  const loMag = Number.parseInt(loStr, 10);
  const hiMag = Number.parseInt(hiStr, 10);
  if (!Number.isFinite(loMag) || !Number.isFinite(hiMag)) return null;

  if (isNeg) {
    return {
      minYear: -hiMag,
      maxYear: -loMag,
    };
  }
  return {
    minYear: loMag,
    maxYear: hiMag,
  };
}

function parseSingleEdtfDate(raw: string): ParsedEdtfEndpoint | null {
  let s = raw.trim();
  if (!s) return null;

  // Extract trailing qualifiers (?, ~, %)
  let qualStr = "";
  while (s.length > 0) {
    const last = s[s.length - 1]!;
    if (last === "?" || last === "~" || last === "%") {
      qualStr += last;
      s = s.slice(0, -1);
    } else {
      break;
    }
  }

  // Optional leading qualifiers (EDTF level 2)
  while (s.length > 0) {
    const first = s[0]!;
    if (first === "?" || first === "~" || first === "%") {
      qualStr += first;
      s = s.slice(1);
    } else {
      break;
    }
  }

  // Separate optional Y prefix and leading sign before splitting on '-'
  let prefix = "";
  if (s.startsWith("Y") || s.startsWith("y")) {
    prefix = "Y";
    s = s.slice(1);
  }
  let sign = "";
  if (s.startsWith("-")) {
    sign = "-";
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }

  // Remaining parts separated by '-': YYYY[-MM[-DD]]
  const parts = s.split("-");
  if (parts.length < 1 || parts.length > 3) return null;

  const yearStr = `${prefix}${sign}${parts[0]!}`;
  const yearRange = parseYearToken(yearStr);
  if (!yearRange) return null;

  // Validate month if present
  if (parts.length >= 2) {
    let mPart = parts[1]!;
    while (
      mPart.length > 0 &&
      (mPart[mPart.length - 1] === "?" || mPart[mPart.length - 1] === "~" || mPart[mPart.length - 1] === "%")
    ) {
      qualStr += mPart[mPart.length - 1]!;
      mPart = mPart.slice(0, -1);
    }
    if (!/^[0-9Xx]{2}$/.test(mPart)) return null;
    if (!mPart.includes("X") && !mPart.includes("x")) {
      const m = Number.parseInt(mPart, 10);
      if (m < 1 || m > 12) return null;
    }
  }

  // Validate day if present
  if (parts.length === 3) {
    let dPart = parts[2]!;
    while (
      dPart.length > 0 &&
      (dPart[dPart.length - 1] === "?" || dPart[dPart.length - 1] === "~" || dPart[dPart.length - 1] === "%")
    ) {
      qualStr += dPart[dPart.length - 1]!;
      dPart = dPart.slice(0, -1);
    }
    if (!/^[0-9Xx]{2}$/.test(dPart)) return null;
    if (!dPart.includes("X") && !dPart.includes("x")) {
      const d = Number.parseInt(dPart, 10);
      if (d < 1 || d > 31) return null;
    }
  }

  const quals = parseQualifiers(qualStr);
  return {
    minYear: yearRange.minYear,
    maxYear: yearRange.maxYear,
    uncertain: quals.uncertain,
    approximate: quals.approximate,
  };
}

/**
 * Parses an ISO 8601-2 EDTF date or interval expression into a numeric year range.
 * Returns `null` if the expression is malformed or represents an inverted interval.
 */
export function parseEdtfInterval(expr: string): EdtfInterval | null {
  if (typeof expr !== "string") return null;
  const trimmed = expr.trim();
  if (!trimmed) return null;

  // Shorthand open-start `..1500` or open-end `1400..`
  if (trimmed.startsWith("..") && !trimmed.includes("/")) {
    const rightRaw = trimmed.slice(2);
    if (!rightRaw) return null;
    const right = parseSingleEdtfDate(rightRaw);
    if (!right) return null;
    return {
      minYear: -Infinity,
      maxYear: right.maxYear,
      uncertain: right.uncertain,
      approximate: right.approximate,
    };
  }

  if (trimmed.endsWith("..") && !trimmed.includes("/")) {
    const leftRaw = trimmed.slice(0, -2);
    if (!leftRaw) return null;
    const left = parseSingleEdtfDate(leftRaw);
    if (!left) return null;
    return {
      minYear: left.minYear,
      maxYear: Infinity,
      uncertain: left.uncertain,
      approximate: left.approximate,
    };
  }

  // Slash interval `start/end`
  if (trimmed.includes("/")) {
    const slashParts = trimmed.split("/");
    if (slashParts.length !== 2) return null;
    const [leftRaw, rightRaw] = [slashParts[0]!.trim(), slashParts[1]!.trim()];

    const leftOpen = leftRaw === ".." || leftRaw === "";
    const rightOpen = rightRaw === ".." || rightRaw === "";

    const left = leftOpen ? null : parseSingleEdtfDate(leftRaw);
    const right = rightOpen ? null : parseSingleEdtfDate(rightRaw);

    if ((!leftOpen && !left) || (!rightOpen && !right)) return null;

    const minYear = left ? left.minYear : -Infinity;
    const maxYear = right ? right.maxYear : Infinity;
    if (minYear > maxYear) return null;

    return {
      minYear,
      maxYear,
      uncertain: (left?.uncertain ?? false) || (right?.uncertain ?? false),
      approximate: (left?.approximate ?? false) || (right?.approximate ?? false),
    };
  }

  const single = parseSingleEdtfDate(trimmed);
  if (!single) return null;
  return {
    minYear: single.minYear,
    maxYear: single.maxYear,
    uncertain: single.uncertain,
    approximate: single.approximate,
  };
}

interface EntitySpanAssertion {
  entityId: string;
  minYear: number;
  maxYear: number;
  literalId: number;
  rawExpr?: string | undefined;
  parseFailed?: boolean | undefined;
}

interface BinaryTemporalConstraint {
  a: string;
  b: string;
  literalId: number;
}

interface WorkingBound {
  min: number;
  max: number;
  reasons: Set<number>;
}

export class ChronologyTheoryOracle implements TheoryOracle {
  public readonly name = "ChronologyTheoryOracle";
  public readonly domain = "constraint" as const;

  private spans: EntitySpanAssertion[] = [];
  private beforeConstraints: BinaryTemporalConstraint[] = [];
  private duringConstraints: BinaryTemporalConstraint[] = [];
  private lifespanConstraints: BinaryTemporalConstraint[] = [];

  private aliases = new Map<string, string>();
  private sharedEqualities: SharedEquality[] = [];
  private propagatedEqualities = new Set<string>();
  private assertedLiterals = new Map<number, TheoryLiteral>();
  private trail = new UndoTrail();

  constructor() {
    this.reset();
  }

  public reset(): void {
    this.spans = [];
    this.beforeConstraints = [];
    this.duringConstraints = [];
    this.lifespanConstraints = [];
    this.aliases.clear();
    this.sharedEqualities = [];
    this.propagatedEqualities.clear();
    this.assertedLiterals.clear();
    this.trail.reset();
  }

  public hasActiveState(): boolean {
    return (
      this.spans.length > 0 ||
      this.beforeConstraints.length > 0 ||
      this.duringConstraints.length > 0 ||
      this.lifespanConstraints.length > 0 ||
      this.aliases.size > 0
    );
  }

  public hasAssertions(): boolean {
    return this.assertedLiterals.size > 0;
  }

  public pushLevel(): void {
    this.trail.pushLevel();
  }

  public popLevel(): void {
    this.trail.popLevel();
  }

  private getCanonicalEntity(entityId: string): string {
    let curr = entityId;
    const visited = new Set<string>();
    while (true) {
      if (visited.has(curr)) break;
      visited.add(curr);
      const next = this.aliases.get(curr);
      if (!next || next === curr) break;
      curr = next;
    }
    return curr;
  }

  public assertLiteral(lit: TheoryLiteral): boolean {
    this.trail.mapSet(this.assertedLiterals, lit.id, lit);
    const { predicate, args } = lit;

    switch (predicate) {
      case "entitySpan": {
        const [entityId, minYear, maxYear] = args as [string, number, number];
        this.trail.arrayPush(this.spans, {
          entityId,
          minYear,
          maxYear,
          literalId: lit.id,
        });
        break;
      }
      case "edtfSpan": {
        const [entityId, edtfExpr] = args as [string, string];
        const parsed = parseEdtfInterval(edtfExpr);
        if (!parsed) {
          this.trail.arrayPush(this.spans, {
            entityId,
            minYear: NaN,
            maxYear: NaN,
            literalId: lit.id,
            rawExpr: edtfExpr,
            parseFailed: true,
          });
        } else {
          this.trail.arrayPush(this.spans, {
            entityId,
            minYear: parsed.minYear,
            maxYear: parsed.maxYear,
            literalId: lit.id,
            rawExpr: edtfExpr,
          });
        }
        break;
      }
      case "before": {
        const [a, b] = args as [string, string];
        this.trail.arrayPush(this.beforeConstraints, { a, b, literalId: lit.id });
        break;
      }
      case "during": {
        const [inner, outer] = args as [string, string];
        this.trail.arrayPush(this.duringConstraints, { a: inner, b: outer, literalId: lit.id });
        break;
      }
      case "withinLifespan": {
        const [personId, eventId] = args as [string, string];
        this.trail.arrayPush(this.lifespanConstraints, { a: personId, b: eventId, literalId: lit.id });
        break;
      }
    }

    return true;
  }

  public retractLiteral(litId: number): void {
    const hasShared = hasSharedEqualityWithLiteral(this.sharedEqualities, litId);
    if (!this.assertedLiterals.has(litId) && !hasShared) return;

    this.assertedLiterals.delete(litId);
    const savedDepth = this.trail.depth;
    const remaining = Array.from(this.assertedLiterals.values());
    const remainingSharedEqs = retainSharedEqualitiesWithoutLiteral(this.sharedEqualities, litId);

    this.reset();
    for (const lit of remaining) {
      this.assertLiteral(lit);
    }
    for (const eq of remainingSharedEqs) {
      this.onSharedEquality(eq);
    }
    for (let i = 0; i < savedDepth; i++) {
      this.trail.pushLevel();
    }
  }

  private collectLiterals(ids: Iterable<number>): TheoryLiteral[] {
    const seen = new Set<number>();
    const out: TheoryLiteral[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const lit = this.assertedLiterals.get(id);
      if (lit) out.push(lit);
    }
    return out;
  }

  private getOrInitBound(map: Map<string, WorkingBound>, entityId: string): WorkingBound {
    const canon = this.getCanonicalEntity(entityId);
    let entry = map.get(canon);
    if (!entry) {
      entry = { min: -Infinity, max: Infinity, reasons: new Set<number>() };
      map.set(canon, entry);
    }
    return entry;
  }

  private propagateBounds(): {
    bounds: Map<string, WorkingBound>;
    conflict?: ConflictClause | undefined;
  } {
    const bounds = new Map<string, WorkingBound>();

    // 1. Seed initial entity intervals
    for (const span of this.spans) {
      if (span.parseFailed || Number.isNaN(span.minYear) || Number.isNaN(span.maxYear)) {
        return {
          bounds,
          conflict: {
            literals: this.collectLiterals([span.literalId]),
            explanation: `Invalid EDTF temporal expression '${span.rawExpr ?? ""}' for entity '${span.entityId}'.`,
            culpritEntities: [span.entityId],
            theoryName: this.name,
          },
        };
      }
      if (span.minYear > span.maxYear) {
        return {
          bounds,
          conflict: {
            literals: this.collectLiterals([span.literalId]),
            explanation: `Inverted temporal span [${span.minYear}, ${span.maxYear}] for entity '${span.entityId}'.`,
            culpritEntities: [span.entityId],
            theoryName: this.name,
          },
        };
      }

      const b = this.getOrInitBound(bounds, span.entityId);
      b.min = Math.max(b.min, span.minYear);
      b.max = Math.min(b.max, span.maxYear);
      b.reasons.add(span.literalId);

      if (b.min > b.max) {
        return {
          bounds,
          conflict: {
            literals: this.collectLiterals(b.reasons),
            explanation: `Incompatible temporal spans for entity '${span.entityId}': resulting interval [${b.min}, ${b.max}] is empty.`,
            culpritEntities: [span.entityId],
            theoryName: this.name,
          },
        };
      }
    }

    // Seed any interval bounds arriving from shared equalities
    for (const eq of this.sharedEqualities) {
      if (eq.bounds) {
        const [lo, hi] = eq.bounds;
        const b = this.getOrInitBound(bounds, eq.varA);
        b.min = Math.max(b.min, lo);
        b.max = Math.min(b.max, hi);
        for (const id of eq.justifications ?? eq.justification ?? []) {
          b.reasons.add(id);
        }
        if (b.min > b.max) {
          return {
            bounds,
            conflict: {
              literals: this.collectLiterals(b.reasons),
              explanation: `Shared equality bound [${lo}, ${hi}] makes temporal span for '${eq.varA}' empty ([${b.min}, ${b.max}]).`,
              culpritEntities: [eq.varA],
              theoryName: this.name,
            },
          };
        }
      }
    }

    // Ensure all constrained entities have working bounds
    for (const c of this.beforeConstraints) {
      this.getOrInitBound(bounds, c.a);
      this.getOrInitBound(bounds, c.b);
    }
    for (const c of this.duringConstraints) {
      this.getOrInitBound(bounds, c.a);
      this.getOrInitBound(bounds, c.b);
    }
    for (const c of this.lifespanConstraints) {
      this.getOrInitBound(bounds, c.a);
      this.getOrInitBound(bounds, c.b);
    }

    // 2. Fixpoint bound propagation over before and during constraints
    let changed = true;
    const maxIterations = Math.max(
      16,
      (bounds.size + 1) * (this.beforeConstraints.length + this.duringConstraints.length + 1),
    );
    let iter = 0;

    while (changed && iter < maxIterations) {
      changed = false;
      iter++;

      for (const c of this.beforeConstraints) {
        const boundA = this.getOrInitBound(bounds, c.a);
        const boundB = this.getOrInitBound(bounds, c.b);

        if (boundA.min > boundB.max) {
          const reasonIds = new Set<number>([c.literalId, ...boundA.reasons, ...boundB.reasons]);
          return {
            bounds,
            conflict: {
              literals: this.collectLiterals(reasonIds),
              explanation: `Chronological Conflict: '${c.a}' (earliest ${boundA.min}) cannot precede '${c.b}' (latest ${boundB.max}).`,
              culpritEntities: [c.a, c.b],
              theoryName: this.name,
            },
          };
        }

        if (boundB.max < boundA.max) {
          boundA.max = boundB.max;
          boundA.reasons.add(c.literalId);
          for (const r of boundB.reasons) boundA.reasons.add(r);
          changed = true;
        }
        if (boundA.min > boundB.min) {
          boundB.min = boundA.min;
          boundB.reasons.add(c.literalId);
          for (const r of boundA.reasons) boundB.reasons.add(r);
          changed = true;
        }

        if (boundA.min > boundA.max || boundB.min > boundB.max) {
          const reasonIds = new Set<number>([c.literalId, ...boundA.reasons, ...boundB.reasons]);
          return {
            bounds,
            conflict: {
              literals: this.collectLiterals(reasonIds),
              explanation: `Chronological Conflict: ordering '${c.a}' before '${c.b}' yields an empty temporal interval.`,
              culpritEntities: [c.a, c.b],
              theoryName: this.name,
            },
          };
        }
      }

      for (const c of this.duringConstraints) {
        const inner = this.getOrInitBound(bounds, c.a);
        const outer = this.getOrInitBound(bounds, c.b);

        if (inner.max < outer.min || inner.min > outer.max) {
          const reasonIds = new Set<number>([c.literalId, ...inner.reasons, ...outer.reasons]);
          return {
            bounds,
            conflict: {
              literals: this.collectLiterals(reasonIds),
              explanation: `Temporal Containment Conflict: '${c.a}' ([${inner.min}, ${inner.max}]) cannot occur during '${c.b}' ([${outer.min}, ${outer.max}]).`,
              culpritEntities: [c.a, c.b],
              theoryName: this.name,
            },
          };
        }

        if (outer.min > inner.min) {
          inner.min = outer.min;
          inner.reasons.add(c.literalId);
          for (const r of outer.reasons) inner.reasons.add(r);
          changed = true;
        }
        if (outer.max < inner.max) {
          inner.max = outer.max;
          inner.reasons.add(c.literalId);
          for (const r of outer.reasons) inner.reasons.add(r);
          changed = true;
        }

        if (inner.min > inner.max) {
          const reasonIds = new Set<number>([c.literalId, ...inner.reasons, ...outer.reasons]);
          return {
            bounds,
            conflict: {
              literals: this.collectLiterals(reasonIds),
              explanation: `Temporal Containment Conflict: narrowing '${c.a}' within '${c.b}' yields an empty interval [${inner.min}, ${inner.max}].`,
              culpritEntities: [c.a, c.b],
              theoryName: this.name,
            },
          };
        }
      }
    }

    return { bounds };
  }

  public checkSat(): { isSat: boolean; conflict?: ConflictClause | undefined } {
    const prop = this.propagateBounds();
    if (prop.conflict) {
      return { isSat: false, conflict: prop.conflict };
    }

    // 3. Check withinLifespan anachronism constraints
    for (const c of this.lifespanConstraints) {
      const person = this.getOrInitBound(prop.bounds, c.a);
      const event = this.getOrInitBound(prop.bounds, c.b);

      if (event.max < person.min || event.min > person.max) {
        const reasonIds = new Set<number>([c.literalId, ...person.reasons, ...event.reasons]);
        return {
          isSat: false,
          conflict: {
            literals: this.collectLiterals(reasonIds),
            explanation: `Anachronism Detected: event '${c.b}' ([${event.min}, ${event.max}]) falls outside lifespan of '${c.a}' ([${person.min}, ${person.max}]).`,
            culpritEntities: [c.a, c.b],
            theoryName: this.name,
          },
        };
      }
    }

    return { isSat: true };
  }

  public propagateEqualities(): SharedEquality[] {
    const prop = this.propagateBounds();
    if (prop.conflict) return [];

    const equalities: SharedEquality[] = [];
    const pointEntities = new Map<number, { entityId: string; reasons: Set<number> }[]>();

    for (const [entityId, b] of prop.bounds.entries()) {
      if (Number.isFinite(b.min) && Number.isFinite(b.max) && b.min === b.max) {
        let list = pointEntities.get(b.min);
        if (!list) {
          list = [];
          pointEntities.set(b.min, list);
        }
        list.push({ entityId, reasons: b.reasons });
      }
    }

    for (const [year, entries] of pointEntities.entries()) {
      if (entries.length < 2) continue;
      for (let i = 0; i < entries.length - 1; i++) {
        const a = entries[i]!;
        const b = entries[i + 1]!;
        const key = a.entityId < b.entityId ? `${a.entityId}==${b.entityId}` : `${b.entityId}==${a.entityId}`;
        if (this.propagatedEqualities.has(key)) continue;
        this.trail.setAdd(this.propagatedEqualities, key);

        const justs = Array.from(new Set<number>([...a.reasons, ...b.reasons]));
        equalities.push({
          varA: a.entityId,
          varB: b.entityId,
          domain: "interval",
          bounds: [year, year],
          explanation: `Entities '${a.entityId}' and '${b.entityId}' share exact year ${year}`,
          sourceOracle: this.name,
          justifications: justs,
          justification: justs,
        });
      }
    }

    return equalities;
  }

  public onSharedEquality(eq: SharedEquality): void {
    if (!eq.varA || !eq.varB) return;
    this.trail.arrayPush(this.sharedEqualities, eq);

    const canonA = this.getCanonicalEntity(eq.varA);
    const canonB = this.getCanonicalEntity(eq.varB);
    if (canonA !== canonB) {
      this.trail.mapSet(this.aliases, canonA, canonB);
    }
  }

  public getModel(): Record<string, [number, number]> {
    const prop = this.propagateBounds();
    const model: Record<string, [number, number]> = {};
    for (const [entityId, b] of prop.bounds.entries()) {
      model[entityId] = [b.min, b.max];
    }
    return model;
  }
}
