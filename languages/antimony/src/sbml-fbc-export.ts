// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/antimony — SBML Level 3 + Flux Balance Constraints (FBC v2) XML Exporter.
 *
 * Converts Antimony compartments, reactions, species chemical formulas/charges,
 * flux bounds, and objective definitions into valid SBML Level 3 Version 1 Core +
 * FBC Version 2 XML (`xmlns:fbc="http://www.sbml.org/sbml/level3/version1/fbc/version2"`).
 */

import { parseAntimony } from "./parser/antimony-parser.js";
import { flattenAntimonyModule } from "./solvers/antimony-solver.js";
import type { AntimonyDocument, AntimonyModule } from "./types.js";

export interface AntimonySbmlFbcReactionBounds {
  lower?: number | undefined;
  upper?: number | undefined;
}

export interface AntimonySbmlFbcOptions {
  /** Optional map of species ID -> chemical formula (e.g., { glc: "C6H12O6" }). */
  speciesFormulas?: Record<string, string> | undefined;
  /** Optional map of species ID -> integer electrical charge (e.g., { atp: -4 }). */
  speciesCharges?: Record<string, number> | undefined;
  /** Optional map of reaction ID -> { lower, upper } flux bounds. */
  fluxBounds?: Record<string, AntimonySbmlFbcReactionBounds> | undefined;
  /** Objective reaction ID or map of reaction ID -> objective coefficient. */
  objective?: Record<string, number> | string | undefined;
  /** Optimization sense for the active FBC objective (default: "maximize"). */
  objectiveSense?: "maximize" | "minimize" | undefined;
  /** Default lower bound for reversible reactions (default: -1000). */
  defaultLowerBound?: number | undefined;
  /** Default upper bound for reactions (default: 1000). */
  defaultUpperBound?: number | undefined;
  /** Value for `fbc:strict` attribute on `<model>` (default: true). */
  strict?: boolean | undefined;
}

interface ExtractedFbcMetadata {
  speciesFormulas: Map<string, string>;
  speciesCharges: Map<string, number>;
  lowerBounds: Map<string, number | string>;
  upperBounds: Map<string, number | string>;
  objective: Map<string, number>;
  objectiveSense: "maximize" | "minimize";
}

function escapeXmlAttr(str: string): string {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i] ?? "";
    if (ch === "&") out += "&amp;";
    else if (ch === "<") out += "&lt;";
    else if (ch === ">") out += "&gt;";
    else if (ch === '"') out += "&quot;";
    else out += ch;
  }
  return out;
}

function formatXmlNumber(val: number): string {
  if (val === Infinity) return "INF";
  if (val === -Infinity) return "-INF";
  return String(val);
}

function parseFiniteOrInfNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "inf" || lower === "+inf" || lower === "infinity" || lower === "+infinity") {
    return Infinity;
  }
  if (lower === "-inf" || lower === "-infinity") {
    return -Infinity;
  }
  const num = Number(trimmed);
  return Number.isNaN(num) ? undefined : num;
}

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1);
  }
  return s;
}

function splitCommentsAndClauses(source: string): string[] {
  const clauses: string[] = [];
  const lines = source.split("\n");
  for (const rawLine of lines) {
    let line = "";
    let inQuotes = false;
    let quoteChar = "";
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i]!;
      const next = rawLine[i + 1] ?? "";
      if (inQuotes) {
        line += ch;
        if (ch === quoteChar && rawLine[i - 1] !== "\\") {
          inQuotes = false;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuotes = true;
        quoteChar = ch;
        line += ch;
        continue;
      }
      if (ch === "#" || (ch === "/" && next === "/")) {
        break;
      }
      if (ch === ";") {
        const trimmed = line.trim();
        if (trimmed.length > 0) clauses.push(trimmed);
        line = "";
        continue;
      }
      line += ch;
    }
    const tail = line.trim();
    if (tail.length > 0) clauses.push(tail);
  }
  return clauses;
}

function isIdentChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_";
}

function parseDotAssignmentClause(clause: string): { subject: string; prop: string; value: string } | undefined {
  const eqIdx = clause.indexOf("=");
  if (eqIdx <= 0) return undefined;
  const lhs = clause.slice(0, eqIdx).trim();
  const rhs = clause.slice(eqIdx + 1).trim();
  if (!rhs) return undefined;
  if (lhs.endsWith(":")) return undefined;

  const dotIdx = lhs.indexOf(".");
  if (dotIdx <= 0) return undefined;
  const subject = lhs.slice(0, dotIdx).trim();
  const prop = lhs.slice(dotIdx + 1).trim();
  if (!subject || !prop) return undefined;
  for (let i = 0; i < subject.length; i++) {
    if (!isIdentChar(subject[i]!)) return undefined;
  }
  return { subject, prop, value: stripQuotes(rhs) };
}

function parseInequalityBoundExpr(
  expr: string,
  rxnIds: Set<string>,
): { rxnId: string; lower?: number | undefined; upper?: number | undefined } | undefined {
  const firstLe = expr.indexOf("<=");
  if (firstLe === -1) return undefined;
  const secondLe = expr.indexOf("<=", firstLe + 2);
  if (secondLe !== -1) {
    const lbStr = expr.slice(0, firstLe).trim();
    const mid = expr.slice(firstLe + 2, secondLe).trim();
    const ubStr = expr.slice(secondLe + 2).trim();
    if (!rxnIds.has(mid)) return undefined;
    const lb = parseFiniteOrInfNumber(lbStr);
    const ub = parseFiniteOrInfNumber(ubStr);
    if (lb === undefined && ub === undefined) return undefined;
    return { rxnId: mid, lower: lb, upper: ub };
  }
  const lhs = expr.slice(0, firstLe).trim();
  const rhs = expr.slice(firstLe + 2).trim();
  if (rxnIds.has(lhs)) {
    const ub = parseFiniteOrInfNumber(rhs);
    return ub !== undefined ? { rxnId: lhs, upper: ub } : undefined;
  }
  if (rxnIds.has(rhs)) {
    const lb = parseFiniteOrInfNumber(lhs);
    return lb !== undefined ? { rxnId: rhs, lower: lb } : undefined;
  }
  return undefined;
}

function applyFbcProperty(
  meta: ExtractedFbcMetadata,
  mod: AntimonyModule,
  subject: string,
  predicate: string,
  value: string,
): void {
  const pred = predicate.toLowerCase();
  const val = value.trim();
  if (!val) return;

  if (subject === "model") {
    if (pred === "objective" || pred === "fbc.objective" || pred === "maximize" || pred === "minimize") {
      if (pred === "maximize" || pred === "minimize") {
        meta.objectiveSense = pred;
      }
      for (const part of val.split(",")) {
        const item = part.trim();
        if (!item) continue;
        const starIdx = item.indexOf("*");
        if (starIdx > 0) {
          const left = item.slice(0, starIdx).trim();
          const right = item.slice(starIdx + 1).trim();
          const leftNum = parseFiniteOrInfNumber(left);
          const rightNum = parseFiniteOrInfNumber(right);
          if (leftNum !== undefined && mod.reactions.has(right)) {
            meta.objective.set(right, leftNum);
          } else if (rightNum !== undefined && mod.reactions.has(left)) {
            meta.objective.set(left, rightNum);
          }
        } else if (mod.reactions.has(item)) {
          meta.objective.set(item, 1);
        }
      }
    } else if (pred === "objectivesense" || pred === "fbc.objectivesense") {
      const s = val.toLowerCase();
      if (s === "maximize" || s === "minimize") meta.objectiveSense = s;
    }
    return;
  }

  if (mod.species.has(subject)) {
    if (
      pred === "formula" ||
      pred === "chemicalformula" ||
      pred === "fbc.chemicalformula" ||
      pred === "chemical_formula" ||
      pred === "fbc.formula"
    ) {
      meta.speciesFormulas.set(subject, val);
    } else if (pred === "charge" || pred === "fbc.charge") {
      const chg = parseFiniteOrInfNumber(val);
      if (chg !== undefined && Number.isFinite(chg)) {
        meta.speciesCharges.set(subject, Math.trunc(chg));
      }
    }
  }

  if (mod.reactions.has(subject)) {
    if (
      pred === "lowerfluxbound" ||
      pred === "fbc.lowerfluxbound" ||
      pred === "lb" ||
      pred === "lowerbound" ||
      pred === "lower_bound"
    ) {
      const num = parseFiniteOrInfNumber(val);
      meta.lowerBounds.set(subject, num !== undefined ? num : val);
    } else if (
      pred === "upperfluxbound" ||
      pred === "fbc.upperfluxbound" ||
      pred === "ub" ||
      pred === "upperbound" ||
      pred === "upper_bound"
    ) {
      const num = parseFiniteOrInfNumber(val);
      meta.upperBounds.set(subject, num !== undefined ? num : val);
    } else if (pred === "objective" || pred === "fbc.objective" || pred === "objectivecoefficient") {
      const num = val.toLowerCase() === "true" ? 1 : parseFiniteOrInfNumber(val);
      if (num !== undefined && Number.isFinite(num)) {
        meta.objective.set(subject, num);
      }
    }
  }
}

function extractFbcMetadata(
  rawSource: string | undefined,
  mod: AntimonyModule,
  options?: AntimonySbmlFbcOptions,
): ExtractedFbcMetadata {
  const meta: ExtractedFbcMetadata = {
    speciesFormulas: new Map<string, string>(),
    speciesCharges: new Map<string, number>(),
    lowerBounds: new Map<string, number | string>(),
    upperBounds: new Map<string, number | string>(),
    objective: new Map<string, number>(),
    objectiveSense: options?.objectiveSense ?? "maximize",
  };

  // 1. Parameter naming conventions (lb_R, R_lb, R_lowerFluxBound, ub_R, R_ub, R_upperFluxBound, obj_R)
  for (const rId of mod.reactions.keys()) {
    const lbCandidates = [`lb_${rId}`, `${rId}_lb`, `${rId}_lowerFluxBound`, `lowerFluxBound_${rId}`];
    for (const c of lbCandidates) {
      if (mod.parameters.has(c)) {
        meta.lowerBounds.set(rId, c);
        break;
      }
    }
    const ubCandidates = [`ub_${rId}`, `${rId}_ub`, `${rId}_upperFluxBound`, `upperFluxBound_${rId}`];
    for (const c of ubCandidates) {
      if (mod.parameters.has(c)) {
        meta.upperBounds.set(rId, c);
        break;
      }
    }
    const objCandidates = [`obj_${rId}`, `${rId}_objective`];
    for (const c of objCandidates) {
      const param = mod.parameters.get(c);
      if (param && Number.isFinite(param.value)) {
        meta.objective.set(rId, param.value);
        break;
      }
    }
  }

  // 2. Reaction rateLaw inequality syntax (e.g., `J1: A => B; 0 <= J1 <= 100`)
  const rxnIds = new Set<string>(mod.reactions.keys());
  for (const r of mod.reactions.values()) {
    if (r.rateLaw && r.rateLaw.includes("<=")) {
      const parsed = parseInequalityBoundExpr(r.rateLaw, rxnIds);
      if (parsed) {
        if (parsed.lower !== undefined) meta.lowerBounds.set(parsed.rxnId, parsed.lower);
        if (parsed.upper !== undefined) meta.upperBounds.set(parsed.rxnId, parsed.upper);
      }
    }
  }

  // 3. Antimony AST annotations (`<id> formula "C6H12O6"`, `<rxn> fbc.lowerFluxBound "-10"`, etc.)
  if (mod.annotations) {
    for (const ann of mod.annotations) {
      for (const val of ann.values) {
        applyFbcProperty(meta, mod, ann.subject, ann.predicate, val);
      }
    }
  }

  // 4. Optional dot-assignment statements in raw Antimony text (e.g. `glc.chemicalFormula = "C6H12O6"`, `J1.lb = -10`)
  if (rawSource !== undefined) {
    for (const clause of splitCommentsAndClauses(rawSource)) {
      const dot = parseDotAssignmentClause(clause);
      if (dot) {
        applyFbcProperty(meta, mod, dot.subject, dot.prop, dot.value);
        continue;
      }
      if (clause.includes("<=")) {
        const parsed = parseInequalityBoundExpr(clause, rxnIds);
        if (parsed) {
          if (parsed.lower !== undefined) meta.lowerBounds.set(parsed.rxnId, parsed.lower);
          if (parsed.upper !== undefined) meta.upperBounds.set(parsed.rxnId, parsed.upper);
        }
      }
    }
  }

  // 5. Explicit options overrides
  if (options?.speciesFormulas) {
    for (const [spId, formula] of Object.entries(options.speciesFormulas)) {
      meta.speciesFormulas.set(spId, formula);
    }
  }
  if (options?.speciesCharges) {
    for (const [spId, chg] of Object.entries(options.speciesCharges)) {
      if (Number.isFinite(chg)) meta.speciesCharges.set(spId, Math.trunc(chg));
    }
  }
  if (options?.fluxBounds) {
    for (const [rId, b] of Object.entries(options.fluxBounds)) {
      if (b.lower !== undefined) meta.lowerBounds.set(rId, b.lower);
      if (b.upper !== undefined) meta.upperBounds.set(rId, b.upper);
    }
  }
  if (options?.objective !== undefined) {
    meta.objective.clear();
    if (typeof options.objective === "string") {
      meta.objective.set(options.objective, 1);
    } else {
      for (const [rId, coeff] of Object.entries(options.objective)) {
        if (Number.isFinite(coeff)) meta.objective.set(rId, coeff);
      }
    }
  }

  return meta;
}

function sanitizeIdFragment(id: string): string {
  let out = "";
  for (let i = 0; i < id.length; i++) {
    const ch = id[i]!;
    out += isIdentChar(ch) ? ch : "_";
  }
  return out || "rxn";
}

/**
 * Converts Antimony source text (or a parsed `AntimonyDocument`) into valid
 * SBML Level 3 Version 1 + Flux Balance Constraints (FBC v2) XML.
 */
export function antimonyToSbmlFbcXml(source: string | AntimonyDocument, options?: AntimonySbmlFbcOptions): string {
  const rawSource = typeof source === "string" ? source : undefined;
  const doc = typeof source === "string" ? parseAntimony(source) : source;
  const mod = flattenAntimonyModule(doc, doc.mainModule);
  const meta = extractFbcMetadata(rawSource, mod, options);

  const defaultLb = options?.defaultLowerBound ?? -1000;
  const defaultUb = options?.defaultUpperBound ?? 1000;
  const strictFlag = options?.strict ?? true;

  // Build parameters table (preserving model parameters + resolving FBC bound parameter IDs)
  const fbcParams = new Map<string, { value: number; name?: string | undefined; constant: boolean }>();
  for (const p of mod.parameters.values()) {
    fbcParams.set(p.id, { value: p.value, name: p.name, constant: p.constant });
  }

  const reactionBoundRefs = new Map<string, { lbId: string; ubId: string }>();

  const ensureNumericBoundParam = (preferredId: string, value: number): string => {
    const existing = fbcParams.get(preferredId);
    if (existing) {
      if (existing.value === value) {
        existing.constant = true;
        return preferredId;
      }
      let idx = 1;
      while (fbcParams.has(`${preferredId}_${idx}`)) idx++;
      const uniqueId = `${preferredId}_${idx}`;
      fbcParams.set(uniqueId, { value, constant: true });
      return uniqueId;
    }
    fbcParams.set(preferredId, { value, constant: true });
    return preferredId;
  };

  const resolveBoundParamId = (rxnId: string, side: "lb" | "ub", rawBound: number | string): string => {
    if (typeof rawBound === "string") {
      const existing = fbcParams.get(rawBound);
      if (existing) {
        existing.constant = true;
        return rawBound;
      }
      const parsed = parseFiniteOrInfNumber(rawBound);
      if (parsed !== undefined) {
        return resolveBoundParamId(rxnId, side, parsed);
      }
      fbcParams.set(rawBound, { value: side === "lb" ? defaultLb : defaultUb, constant: true });
      return rawBound;
    }
    if (rawBound === 0) {
      return ensureNumericBoundParam("fb_zero", 0);
    }
    if (side === "lb" && rawBound === defaultLb) {
      return ensureNumericBoundParam("fb_default_lb", defaultLb);
    }
    if (side === "ub" && rawBound === defaultUb) {
      return ensureNumericBoundParam("fb_default_ub", defaultUb);
    }
    return ensureNumericBoundParam(`fb_${side}_${sanitizeIdFragment(rxnId)}`, rawBound);
  };

  for (const r of mod.reactions.values()) {
    const rawLb = meta.lowerBounds.get(r.id) ?? (r.reversible ? defaultLb : 0);
    const rawUb = meta.upperBounds.get(r.id) ?? defaultUb;
    reactionBoundRefs.set(r.id, {
      lbId: resolveBoundParamId(r.id, "lb", rawLb),
      ubId: resolveBoundParamId(r.id, "ub", rawUb),
    });
  }

  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(
    `<sbml xmlns="http://www.sbml.org/sbml/level3/version1/core" xmlns:fbc="http://www.sbml.org/sbml/level3/version1/fbc/version2" level="3" version="1" fbc:required="false">`,
  );
  lines.push(
    `  <model id="${escapeXmlAttr(mod.id || "AntimonyFbcModel")}"${mod.name ? ` name="${escapeXmlAttr(mod.name)}"` : ""} fbc:strict="${strictFlag}">`,
  );

  // 1. Compartments
  lines.push(`    <listOfCompartments>`);
  if (mod.compartments.size === 0) {
    lines.push(`      <compartment id="default_compartment" size="1" spatialDimensions="3" constant="true"/>`);
  } else {
    for (const c of mod.compartments.values()) {
      lines.push(
        `      <compartment id="${escapeXmlAttr(c.id)}"${c.name ? ` name="${escapeXmlAttr(c.name)}"` : ""} size="${c.size}" spatialDimensions="3" constant="${c.constant}"/>`,
      );
    }
  }
  lines.push(`    </listOfCompartments>`);

  // 2. Species (with fbc:chemicalFormula and fbc:charge)
  if (mod.species.size > 0) {
    lines.push(`    <listOfSpecies>`);
    for (const s of mod.species.values()) {
      const compId =
        mod.compartments.has(s.compartment) || mod.compartments.size === 0
          ? s.compartment || "default_compartment"
          : s.compartment;
      const initAttr =
        s.initialConcentration !== undefined
          ? ` initialConcentration="${s.initialConcentration}"`
          : s.initialAmount !== undefined
            ? ` initialAmount="${s.initialAmount}"`
            : ` initialConcentration="0"`;
      const formula = meta.speciesFormulas.get(s.id);
      const charge = meta.speciesCharges.get(s.id);
      const formulaAttr = formula !== undefined ? ` fbc:chemicalFormula="${escapeXmlAttr(formula)}"` : "";
      const chargeAttr = charge !== undefined ? ` fbc:charge="${charge}"` : "";

      lines.push(
        `      <species id="${escapeXmlAttr(s.id)}"${s.name ? ` name="${escapeXmlAttr(s.name)}"` : ""} compartment="${escapeXmlAttr(compId)}"${initAttr}${formulaAttr}${chargeAttr} hasOnlySubstanceUnits="${s.hasOnlySubstanceUnits}" boundaryCondition="${s.boundaryCondition}" constant="${s.constant}"/>`,
      );
    }
    lines.push(`    </listOfSpecies>`);
  }

  // 3. Parameters (including FBC flux bound parameters)
  if (fbcParams.size > 0) {
    lines.push(`    <listOfParameters>`);
    for (const [pId, p] of fbcParams) {
      lines.push(
        `      <parameter id="${escapeXmlAttr(pId)}"${p.name ? ` name="${escapeXmlAttr(p.name)}"` : ""} value="${formatXmlNumber(p.value)}" constant="${p.constant}"/>`,
      );
    }
    lines.push(`    </listOfParameters>`);
  }

  // 4. Objectives (FBC v2)
  const objectiveEntries = Array.from(meta.objective.entries()).filter(([, coeff]) => coeff !== 0);
  if (objectiveEntries.length > 0) {
    lines.push(`    <fbc:listOfObjectives fbc:activeObjective="obj_default">`);
    lines.push(`      <fbc:objective fbc:id="obj_default" fbc:type="${meta.objectiveSense}">`);
    lines.push(`        <fbc:listOfFluxObjectives>`);
    for (const [rId, coeff] of objectiveEntries) {
      lines.push(`          <fbc:fluxObjective fbc:reaction="${escapeXmlAttr(rId)}" fbc:coefficient="${coeff}"/>`);
    }
    lines.push(`        </fbc:listOfFluxObjectives>`);
    lines.push(`      </fbc:objective>`);
    lines.push(`    </fbc:listOfObjectives>`);
  }

  // 5. Reactions (with fbc:lowerFluxBound and fbc:upperFluxBound)
  if (mod.reactions.size > 0) {
    lines.push(`    <listOfReactions>`);
    for (const r of mod.reactions.values()) {
      const bounds = reactionBoundRefs.get(r.id)!;
      const compAttr = r.compartment ? ` compartment="${escapeXmlAttr(r.compartment)}"` : "";
      lines.push(
        `      <reaction id="${escapeXmlAttr(r.id)}"${r.name ? ` name="${escapeXmlAttr(r.name)}"` : ""}${compAttr} reversible="${r.reversible}" fast="false" fbc:lowerFluxBound="${escapeXmlAttr(bounds.lbId)}" fbc:upperFluxBound="${escapeXmlAttr(bounds.ubId)}">`,
      );
      if (r.reactants.length > 0) {
        lines.push(`        <listOfReactants>`);
        for (const ref of r.reactants) {
          lines.push(
            `          <speciesReference species="${escapeXmlAttr(ref.species)}" stoichiometry="${ref.stoichiometry}" constant="true"/>`,
          );
        }
        lines.push(`        </listOfReactants>`);
      }
      if (r.products.length > 0) {
        lines.push(`        <listOfProducts>`);
        for (const ref of r.products) {
          lines.push(
            `          <speciesReference species="${escapeXmlAttr(ref.species)}" stoichiometry="${ref.stoichiometry}" constant="true"/>`,
          );
        }
        lines.push(`        </listOfProducts>`);
      }
      if (r.modifiers.length > 0) {
        lines.push(`        <listOfModifiers>`);
        for (const ref of r.modifiers) {
          lines.push(`          <modifierSpeciesReference species="${escapeXmlAttr(ref.species)}"/>`);
        }
        lines.push(`        </listOfModifiers>`);
      }
      lines.push(`      </reaction>`);
    }
    lines.push(`    </listOfReactions>`);
  }

  lines.push(`  </model>`);
  lines.push(`</sbml>`);
  return lines.join("\n");
}
