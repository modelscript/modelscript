// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sbml — SBML Level 3 Flux Balance Constraints (FBC v1/v2) Parser & Balance Linter.
 *
 * Parses `fbc:listOfObjectives`, `fbc:fluxObjective`, `fbc:lowerFluxBound`, `fbc:upperFluxBound`,
 * `fbc:geneProductAssociation`, `fbc:chemicalFormula`, `fbc:charge`, plus core SBML
 * `listOfSpecies`, `listOfParameters`, and `listOfReactions` into `SbmlFbcModel`,
 * and verifies elemental atom and electrical charge conservation across reactions.
 */

import type { XmlElement } from "@modelscript/dsl/xml";
import { type DiagnosticItem, SbmlErrorCode } from "./errors.js";
import { parseSbmlXmlDocument } from "./parser/wasm-loader.js";
import type { SbmlRange } from "./types.js";

export type FbcObjectiveSense = "maximize" | "minimize";

export interface SbmlFbcGeneProduct {
  id: string;
  label?: string | undefined;
  name?: string | undefined;
}

export interface SbmlFbcParticipant {
  species: string;
  stoichiometry: number;
}

export interface SbmlFbcModel {
  modelId: string;
  modelName?: string | undefined;
  species: string[];
  reactions: string[];
  /** Stoichiometric matrix S[speciesIndex][reactionIndex] (reactants < 0, products > 0). */
  stoichiometry: number[][];
  lowerBounds: number[];
  upperBounds: number[];
  /** Mapping from reaction ID to objective coefficient in the active objective. */
  objective: Record<string, number>;
  objectiveSense: FbcObjectiveSense;
  activeObjective?: string | undefined;
  /** Objective vector aligned with `reactions`. */
  objectiveVector: number[];
  speciesFormulas: Record<string, string>;
  speciesCharges: Record<string, number>;
  geneRules: Record<string, string>;
  geneProducts?: Record<string, SbmlFbcGeneProduct> | undefined;
  parameters?: Record<string, number> | undefined;
  speciesRanges?: Record<string, SbmlRange> | undefined;
  reactionRanges?: Record<string, SbmlRange> | undefined;
  reactionParticipants?:
    | Record<
        string,
        {
          reactants: SbmlFbcParticipant[];
          products: SbmlFbcParticipant[];
        }
      >
    | undefined;
}

function localName(name: string): string {
  const colonIdx = name.indexOf(":");
  return (colonIdx >= 0 ? name.slice(colonIdx + 1) : name).toLowerCase();
}

function getAttr(elem: XmlElement, name: string): string | undefined {
  const target = localName(name);
  const direct = elem.attributes.find((a) => a.name.toLowerCase() === name.toLowerCase());
  if (direct) return direct.value;
  const byLocal = elem.attributes.find((a) => localName(a.name) === target);
  return byLocal?.value;
}

function parseFbcNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "inf" || lower === "+inf" || lower === "infinity" || lower === "+infinity") {
    return Infinity;
  }
  if (lower === "-inf" || lower === "-infinity") {
    return -Infinity;
  }
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

function getBoolAttr(elem: XmlElement, name: string, defaultValue: boolean): boolean {
  const val = getAttr(elem, name)?.trim().toLowerCase();
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  return defaultValue;
}

function findChild(elem: XmlElement, localTag: string): XmlElement | undefined {
  const target = localName(localTag);
  return elem.children.find((c) => localName(c.name) === target);
}

function findChildren(elem: XmlElement, localTag: string): XmlElement[] {
  const target = localName(localTag);
  return elem.children.filter((c) => localName(c.name) === target);
}

function buildLineStarts(source: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(lineStarts: number[], offset: number): { line: number; col: number } {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if ((lineStarts[mid] ?? 0) <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  const row = Math.max(0, low - 1);
  return {
    line: row + 1,
    col: offset - (lineStarts[row] ?? 0) + 1,
  };
}

function computeRange(lineStarts: number[], elem: XmlElement): SbmlRange {
  const startPos = offsetToLineCol(lineStarts, elem.start);
  const endPos = offsetToLineCol(lineStarts, elem.end);
  return {
    startLine: startPos.line,
    startColumn: startPos.col,
    endLine: Math.max(startPos.line, endPos.line),
    endColumn: endPos.col,
    startOffset: elem.start,
    endOffset: elem.end,
  };
}

function parseGeneAssociationNode(elem: XmlElement, isRoot: boolean): string {
  const tag = localName(elem.name);
  if (tag === "geneproductref") {
    const gp = getAttr(elem, "fbc:geneProduct") ?? getAttr(elem, "geneProduct") ?? "";
    return gp.trim();
  }
  if (tag === "and" || tag === "or") {
    const op = tag === "and" ? " and " : " or ";
    const parts = elem.children
      .map((child) => parseGeneAssociationNode(child, false))
      .filter((part) => part.length > 0);
    if (parts.length === 0) return "";
    if (parts.length === 1) return parts[0] ?? "";
    const joined = parts.join(op);
    return isRoot ? joined : `(${joined})`;
  }
  if (tag === "geneproductassociation") {
    for (const child of elem.children) {
      const expr = parseGeneAssociationNode(child, true);
      if (expr) return expr;
    }
    return elem.text?.trim() ?? "";
  }
  return "";
}

function resolveBoundValue(refOrVal: string | undefined, parameters: Record<string, number>): number | undefined {
  if (refOrVal === undefined) return undefined;
  const key = refOrVal.trim();
  if (!key) return undefined;
  if (Object.prototype.hasOwnProperty.call(parameters, key)) {
    return parameters[key];
  }
  return parseFbcNumber(key);
}

/**
 * Parses an SBML Level 2/3 XML document with Flux Balance Constraints (`fbc`) annotations
 * into a structured `SbmlFbcModel`.
 */
export function parseSbmlFbc(xml: string): SbmlFbcModel {
  const doc = parseSbmlXmlDocument(xml);
  const root = doc.root;
  if (!root || (localName(root.name) !== "sbml" && localName(root.name) !== "model")) {
    throw new Error("Invalid SBML: root element must be <sbml> or <model>");
  }

  const modelElem = localName(root.name) === "model" ? root : findChild(root, "model");
  if (!modelElem) {
    throw new Error("Invalid SBML: missing <model> element");
  }

  const lineStarts = buildLineStarts(xml);
  const modelId = getAttr(modelElem, "id") ?? "";
  const modelName = getAttr(modelElem, "name");

  // 1. Parameters (used for fbc:lowerFluxBound / fbc:upperFluxBound references)
  const parameters: Record<string, number> = {};
  const listOfParameters = findChild(modelElem, "listOfParameters");
  if (listOfParameters) {
    for (const pElem of findChildren(listOfParameters, "parameter")) {
      const pId = getAttr(pElem, "id")?.trim();
      if (!pId) continue;
      const val = parseFbcNumber(getAttr(pElem, "value"));
      if (val !== undefined) {
        parameters[pId] = val;
      }
    }
  }

  // 2. Species + fbc:chemicalFormula + fbc:charge
  const species: string[] = [];
  const speciesIndex = new Map<string, number>();
  const speciesFormulas: Record<string, string> = {};
  const speciesCharges: Record<string, number> = {};
  const speciesRanges: Record<string, SbmlRange> = {};

  const listOfSpecies = findChild(modelElem, "listOfSpecies");
  if (listOfSpecies) {
    for (const sElem of findChildren(listOfSpecies, "species")) {
      const sId = getAttr(sElem, "id")?.trim();
      if (!sId) continue;
      if (!speciesIndex.has(sId)) {
        speciesIndex.set(sId, species.length);
        species.push(sId);
      }
      speciesRanges[sId] = computeRange(lineStarts, sElem);

      const formula = getAttr(sElem, "fbc:chemicalFormula") ?? getAttr(sElem, "chemicalFormula");
      if (formula !== undefined && formula.trim().length > 0) {
        speciesFormulas[sId] = formula.trim();
      }

      const chargeRaw = getAttr(sElem, "fbc:charge") ?? getAttr(sElem, "charge");
      const chargeVal = parseFbcNumber(chargeRaw);
      if (chargeVal !== undefined && Number.isFinite(chargeVal)) {
        speciesCharges[sId] = chargeVal;
      }
    }
  }

  // 3. Gene Products (FBC v2)
  const geneProducts: Record<string, SbmlFbcGeneProduct> = {};
  const listOfGeneProducts = findChild(modelElem, "listOfGeneProducts");
  if (listOfGeneProducts) {
    for (const gpElem of findChildren(listOfGeneProducts, "geneProduct")) {
      const gpId = (getAttr(gpElem, "fbc:id") ?? getAttr(gpElem, "id"))?.trim();
      if (!gpId) continue;
      geneProducts[gpId] = {
        id: gpId,
        label: getAttr(gpElem, "fbc:label") ?? getAttr(gpElem, "label"),
        name: getAttr(gpElem, "fbc:name") ?? getAttr(gpElem, "name"),
      };
    }
  }

  // 4. Optional FBC v1 listOfFluxBounds fallback
  const v1LowerBounds = new Map<string, number>();
  const v1UpperBounds = new Map<string, number>();
  const listOfFluxBounds = findChild(modelElem, "listOfFluxBounds");
  if (listOfFluxBounds) {
    for (const fbElem of findChildren(listOfFluxBounds, "fluxBound")) {
      const rxnId = (getAttr(fbElem, "fbc:reaction") ?? getAttr(fbElem, "reaction"))?.trim();
      const op = (getAttr(fbElem, "fbc:operation") ?? getAttr(fbElem, "operation"))?.trim().toLowerCase();
      const val = parseFbcNumber(getAttr(fbElem, "fbc:value") ?? getAttr(fbElem, "value"));
      if (!rxnId || val === undefined) continue;
      if (op === "greaterequal") {
        v1LowerBounds.set(rxnId, val);
      } else if (op === "lessequal") {
        v1UpperBounds.set(rxnId, val);
      } else if (op === "equal") {
        v1LowerBounds.set(rxnId, val);
        v1UpperBounds.set(rxnId, val);
      }
    }
  }

  // 5. Reactions, Stoichiometry, Flux Bounds, Gene Rules
  const reactions: string[] = [];
  const reactionIndex = new Map<string, number>();
  const lowerBounds: number[] = [];
  const upperBounds: number[] = [];
  const geneRules: Record<string, string> = {};
  const reactionRanges: Record<string, SbmlRange> = {};
  const reactionParticipants: Record<string, { reactants: SbmlFbcParticipant[]; products: SbmlFbcParticipant[] }> = {};

  interface RxnColEntry {
    speciesIdx: number;
    stoich: number;
  }
  const rxnColumns: RxnColEntry[][] = [];

  const listOfReactions = findChild(modelElem, "listOfReactions");
  if (listOfReactions) {
    for (const rElem of findChildren(listOfReactions, "reaction")) {
      const rId = getAttr(rElem, "id")?.trim();
      if (!rId) continue;

      const rIdx = reactions.length;
      reactions.push(rId);
      reactionIndex.set(rId, rIdx);
      reactionRanges[rId] = computeRange(lineStarts, rElem);

      const reversible = getBoolAttr(rElem, "reversible", true);
      const lbAttr = getAttr(rElem, "fbc:lowerFluxBound") ?? getAttr(rElem, "lowerFluxBound");
      const ubAttr = getAttr(rElem, "fbc:upperFluxBound") ?? getAttr(rElem, "upperFluxBound");

      const lbResolved =
        resolveBoundValue(lbAttr, parameters) ?? v1LowerBounds.get(rId) ?? (reversible ? -Infinity : 0);
      const ubResolved = resolveBoundValue(ubAttr, parameters) ?? v1UpperBounds.get(rId) ?? Infinity;

      lowerBounds.push(lbResolved);
      upperBounds.push(ubResolved);

      const reactants: SbmlFbcParticipant[] = [];
      const products: SbmlFbcParticipant[] = [];
      const colEntries: RxnColEntry[] = [];

      const listOfReactants = findChild(rElem, "listOfReactants");
      if (listOfReactants) {
        for (const refElem of findChildren(listOfReactants, "speciesReference")) {
          const spId = getAttr(refElem, "species")?.trim();
          if (!spId) continue;
          const stoich = parseFbcNumber(getAttr(refElem, "stoichiometry")) ?? 1.0;
          reactants.push({ species: spId, stoichiometry: stoich });
          const sIdx = speciesIndex.get(spId);
          if (sIdx !== undefined) {
            colEntries.push({ speciesIdx: sIdx, stoich: -stoich });
          }
        }
      }

      const listOfProducts = findChild(rElem, "listOfProducts");
      if (listOfProducts) {
        for (const refElem of findChildren(listOfProducts, "speciesReference")) {
          const spId = getAttr(refElem, "species")?.trim();
          if (!spId) continue;
          const stoich = parseFbcNumber(getAttr(refElem, "stoichiometry")) ?? 1.0;
          products.push({ species: spId, stoichiometry: stoich });
          const sIdx = speciesIndex.get(spId);
          if (sIdx !== undefined) {
            colEntries.push({ speciesIdx: sIdx, stoich: stoich });
          }
        }
      }

      reactionParticipants[rId] = { reactants, products };
      rxnColumns.push(colEntries);

      const gpaElem = findChild(rElem, "geneProductAssociation");
      if (gpaElem) {
        const gpr = parseGeneAssociationNode(gpaElem, true).trim();
        if (gpr) {
          geneRules[rId] = gpr;
        }
      }
    }
  }

  // Assemble dense stoichiometric matrix S[speciesIdx][reactionIdx]
  const numSpecies = species.length;
  const numReactions = reactions.length;
  const stoichiometry: number[][] = Array.from({ length: numSpecies }, () => new Array<number>(numReactions).fill(0));
  for (let rIdx = 0; rIdx < numReactions; rIdx++) {
    for (const entry of rxnColumns[rIdx] ?? []) {
      const row = stoichiometry[entry.speciesIdx];
      if (row) {
        row[rIdx] = (row[rIdx] ?? 0) + entry.stoich;
      }
    }
  }

  // 6. Objectives (fbc:listOfObjectives / fbc:objective / fbc:fluxObjective)
  const objective: Record<string, number> = {};
  let objectiveSense: FbcObjectiveSense = "maximize";
  let activeObjective: string | undefined;

  const listOfObjectives = findChild(modelElem, "listOfObjectives");
  if (listOfObjectives) {
    const activeAttr = (
      getAttr(listOfObjectives, "fbc:activeObjective") ?? getAttr(listOfObjectives, "activeObjective")
    )?.trim();
    const objectiveElems = findChildren(listOfObjectives, "objective");
    const chosenObj =
      (activeAttr
        ? objectiveElems.find((o) => (getAttr(o, "fbc:id") ?? getAttr(o, "id"))?.trim() === activeAttr)
        : undefined) ?? objectiveElems[0];

    if (chosenObj) {
      activeObjective = (getAttr(chosenObj, "fbc:id") ?? getAttr(chosenObj, "id"))?.trim() || activeAttr;
      const senseRaw = (getAttr(chosenObj, "fbc:type") ?? getAttr(chosenObj, "type"))?.trim().toLowerCase();
      if (senseRaw === "minimize" || senseRaw === "maximize") {
        objectiveSense = senseRaw;
      }

      const listOfFluxObj = findChild(chosenObj, "listOfFluxObjectives");
      const fluxObjectives = listOfFluxObj
        ? findChildren(listOfFluxObj, "fluxObjective")
        : findChildren(chosenObj, "fluxObjective");

      for (const foElem of fluxObjectives) {
        const rxnId = (getAttr(foElem, "fbc:reaction") ?? getAttr(foElem, "reaction"))?.trim();
        const coeff = parseFbcNumber(getAttr(foElem, "fbc:coefficient") ?? getAttr(foElem, "coefficient"));
        if (rxnId && coeff !== undefined) {
          objective[rxnId] = (objective[rxnId] ?? 0) + coeff;
        }
      }
    }
  }

  const objectiveVector = reactions.map((rId) => objective[rId] ?? 0);

  return {
    modelId,
    modelName,
    species,
    reactions,
    stoichiometry,
    lowerBounds,
    upperBounds,
    objective,
    objectiveSense,
    activeObjective,
    objectiveVector,
    speciesFormulas,
    speciesCharges,
    geneRules,
    geneProducts,
    parameters,
    speciesRanges,
    reactionRanges,
    reactionParticipants,
  };
}

/**
 * Parses a standard chemical formula string (e.g., `C6H12O6`, `C10H12N5O10P2`, `Ca(OH)2`)
 * into an elemental stoichiometry map. Returns `null` if the formula is syntactically invalid.
 */
export function parseChemicalFormula(formula: string): Record<string, number> | null {
  const s = formula.trim();
  if (!s) return null;

  let pos = 0;
  const len = s.length;

  function readNumber(): number | null {
    const start = pos;
    let hasDot = false;
    while (pos < len) {
      const ch = s.charCodeAt(pos);
      if (ch >= 48 && ch <= 57) {
        pos++;
      } else if (ch === 46 && !hasDot) {
        hasDot = true;
        pos++;
      } else {
        break;
      }
    }
    if (pos === start) return 1;
    const raw = s.slice(start, pos);
    const val = Number(raw);
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  function parseGroup(closingCharCode?: number): Record<string, number> | null {
    const counts: Record<string, number> = {};
    while (pos < len) {
      const ch = s.charCodeAt(pos);
      if (closingCharCode !== undefined && ch === closingCharCode) {
        pos++;
        return counts;
      }
      if (ch === 40 || ch === 91) {
        // '(' or '['
        const expectedClose = ch === 40 ? 41 : 93;
        pos++;
        const sub = parseGroup(expectedClose);
        if (!sub) return null;
        const mult = readNumber();
        if (mult === null) return null;
        for (const [el, cnt] of Object.entries(sub)) {
          counts[el] = (counts[el] ?? 0) + cnt * mult;
        }
        continue;
      }
      if (ch >= 65 && ch <= 90) {
        // Uppercase A-Z
        const symStart = pos;
        pos++;
        while (pos < len) {
          const next = s.charCodeAt(pos);
          if (next >= 97 && next <= 122) {
            pos++;
          } else {
            break;
          }
        }
        const sym = s.slice(symStart, pos);
        const cnt = readNumber();
        if (cnt === null) return null;
        counts[sym] = (counts[sym] ?? 0) + cnt;
        continue;
      }
      return null;
    }

    if (closingCharCode !== undefined) {
      return null; // Unclosed '(' or '['
    }
    return counts;
  }

  const result = parseGroup();
  if (!result || Object.keys(result).length === 0) return null;
  return result;
}

/**
 * Verifies elemental atom and electrical charge conservation for internal reactions
 * in an `SbmlFbcModel` whose participants carry `fbc:chemicalFormula` / `fbc:charge`.
 */
export function lintSbmlFbcBalance(model: SbmlFbcModel): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const parsedFormulas = new Map<string, Record<string, number>>();
  const invalidFormulaSpecies = new Set<string>();

  for (const [speciesId, rawFormula] of Object.entries(model.speciesFormulas)) {
    const parsed = parseChemicalFormula(rawFormula);
    if (!parsed) {
      invalidFormulaSpecies.add(speciesId);
      diagnostics.push({
        code: SbmlErrorCode.FBC_INVALID_CHEMICAL_FORMULA.code,
        rule: SbmlErrorCode.FBC_INVALID_CHEMICAL_FORMULA.rule,
        severity: SbmlErrorCode.FBC_INVALID_CHEMICAL_FORMULA.severity,
        message: SbmlErrorCode.FBC_INVALID_CHEMICAL_FORMULA.message(speciesId, rawFormula),
        range: model.speciesRanges?.[speciesId],
      });
    } else {
      parsedFormulas.set(speciesId, parsed);
    }
  }

  for (let rIdx = 0; rIdx < model.reactions.length; rIdx++) {
    const rxnId = model.reactions[rIdx] ?? "";
    if (!rxnId) continue;
    const explicitParts = model.reactionParticipants?.[rxnId];

    // Collect reactants and products (with signed net stoichiometry per participant)
    const participants: Array<{ species: string; netStoich: number }> = [];
    let hasReactant = false;
    let hasProduct = false;

    if (explicitParts) {
      hasReactant = explicitParts.reactants.length > 0;
      hasProduct = explicitParts.products.length > 0;
      const netBySpecies = new Map<string, number>();
      for (const r of explicitParts.reactants) {
        netBySpecies.set(r.species, (netBySpecies.get(r.species) ?? 0) - r.stoichiometry);
      }
      for (const p of explicitParts.products) {
        netBySpecies.set(p.species, (netBySpecies.get(p.species) ?? 0) + p.stoichiometry);
      }
      for (const [sp, netStoich] of netBySpecies) {
        if (Math.abs(netStoich) > 1e-12) {
          participants.push({ species: sp, netStoich });
        }
      }
    } else {
      for (let sIdx = 0; sIdx < model.species.length; sIdx++) {
        const coeff = model.stoichiometry[sIdx]?.[rIdx] ?? 0;
        if (Math.abs(coeff) > 1e-12) {
          if (coeff < 0) hasReactant = true;
          if (coeff > 0) hasProduct = true;
          const speciesId = model.species[sIdx];
          if (speciesId) {
            participants.push({ species: speciesId, netStoich: coeff });
          }
        }
      }
    }

    // Exchange / demand / sink boundary reactions are single-sided and do not conserve mass/charge
    if (!hasReactant || !hasProduct || participants.length === 0) {
      continue;
    }

    const rxnRange = model.reactionRanges?.[rxnId];

    // 1. Atom conservation check (when all participants have valid chemical formulas)
    const allHaveValidFormula = participants.every(
      (p) => !invalidFormulaSpecies.has(p.species) && parsedFormulas.has(p.species),
    );
    if (allHaveValidFormula) {
      const atomDeltas = new Map<string, number>();
      for (const p of participants) {
        const atoms = parsedFormulas.get(p.species);
        if (!atoms) continue;
        for (const [el, count] of Object.entries(atoms)) {
          atomDeltas.set(el, (atomDeltas.get(el) ?? 0) + p.netStoich * count);
        }
      }

      const imbalanced: string[] = [];
      const sortedElements = Array.from(atomDeltas.keys()).sort();
      for (const el of sortedElements) {
        const delta = atomDeltas.get(el) ?? 0;
        if (Math.abs(delta) > 1e-6) {
          const rounded = Math.round(delta * 1e6) / 1e6;
          imbalanced.push(`${el}: ${rounded > 0 ? `+${rounded}` : rounded}`);
        }
      }

      if (imbalanced.length > 0) {
        diagnostics.push({
          code: SbmlErrorCode.FBC_ATOM_IMBALANCE.code,
          rule: SbmlErrorCode.FBC_ATOM_IMBALANCE.rule,
          severity: SbmlErrorCode.FBC_ATOM_IMBALANCE.severity,
          message: SbmlErrorCode.FBC_ATOM_IMBALANCE.message(rxnId, imbalanced.join(", ")),
          range: rxnRange,
        });
      }
    }

    // 2. Charge conservation check (when all participants carry fbc:charge)
    const allHaveCharge = participants.every((p) =>
      Object.prototype.hasOwnProperty.call(model.speciesCharges, p.species),
    );
    if (allHaveCharge) {
      let netCharge = 0;
      for (const p of participants) {
        netCharge += p.netStoich * (model.speciesCharges[p.species] ?? 0);
      }
      if (Math.abs(netCharge) > 1e-6) {
        const roundedCharge = Math.round(netCharge * 1e6) / 1e6;
        diagnostics.push({
          code: SbmlErrorCode.FBC_CHARGE_IMBALANCE.code,
          rule: SbmlErrorCode.FBC_CHARGE_IMBALANCE.rule,
          severity: SbmlErrorCode.FBC_CHARGE_IMBALANCE.severity,
          message: SbmlErrorCode.FBC_CHARGE_IMBALANCE.message(rxnId, roundedCharge),
          range: rxnRange,
        });
      }
    }
  }

  return diagnostics;
}
