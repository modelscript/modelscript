// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Cross-Domain Modelica <-> SysML v2 Bridge Verification Linter
 *
 * Statically verifies architectural and physical contract consistency between a SysML v2
 * architecture model and a coupled Modelica behavioral model using CST/class-scoped parsing
 * and 7D ISQ dimensional vector equivalence:
 *   - SM1001: Port causality / direction mismatch (SysML in/out vs Modelica input/output)
 *   - SM1002: 7D SI dimensional unit mismatch (SysML SI unit vs Modelica `unit="..."`)
 *   - SM1003: Parameter contract refinement violation (Modelica default outside SysML constraint)
 *   - SM1004: Deterministic digital-thread proof digest summarizing verified obligations
 */

import { createWasmParserSync } from "@modelscript/dsl";
import { SYNTAX_NAMES as moSyntax } from "@modelscript/modelica/parser";
import { createRequire } from "node:module";
import {
  collectCstLeaves,
  isSysmlIdentLeaf,
  parseSysmlSource,
  stripSurroundingQuotes,
  type SysmlCstNode,
} from "./cst-utils.js";
import {
  addDimensions,
  areDimensionsEqual,
  DIMENSIONLESS,
  ELECTRIC_CHARGE,
  ELECTRIC_RESISTANCE,
  ENERGY,
  formatDimension,
  KNOWN_DIMENSIONS,
  multiplyDimension,
  POWER,
  PRESSURE,
  subtractDimensions,
  TEMPERATURE,
  TIME,
  VOLUME,
  type DimensionVector,
} from "./dimensions.js";
import { findCstDescendants, findFirstDescendant } from "./flattener/cst-lowerer.js";
import { verifySysML2Requirements, type RequirementBlockSpec } from "./verification.js";

export interface SysmlModelicaBridgeDiagnostic {
  code: "SM1001" | "SM1002" | "SM1003" | "SM1004";
  rule: string;
  severity: "error" | "warning" | "info";
  symbol?: string | undefined;
  message: string;
}

export interface SysmlModelicaBridgeReport {
  valid: boolean;
  diagnostics: SysmlModelicaBridgeDiagnostic[];
  checkedPorts: number;
  checkedUnits: number;
  checkedParameters: number;
  proofDigest: string;
}

let cachedMoParser: { parse(src: string): { rootNode?: SysmlCstNode | null } | null } | null | undefined;

function getModelicaParser() {
  if (cachedMoParser !== undefined) return cachedMoParser;
  try {
    const req = typeof createRequire === "function" ? createRequire(import.meta.url) : null;
    let modelicaWasm: string | null = null;
    if (req?.resolve) {
      try {
        modelicaWasm = req.resolve("@modelscript/modelica/parser.tables.bin");
      } catch {
        modelicaWasm = req.resolve("@modelscript/modelica/parser.wasm");
      }
    }
    if (modelicaWasm) {
      cachedMoParser =
        (createWasmParserSync(modelicaWasm, { syntaxNames: moSyntax })?.parser as {
          parse(src: string): { rootNode?: SysmlCstNode | null } | null;
        }) ?? null;
      return cachedMoParser;
    }
  } catch {
    // Parser unavailable fallback
  }
  cachedMoParser = null;
  return null;
}

function findNodes(node: SysmlCstNode | null | undefined, type: string, out: SysmlCstNode[] = []): SysmlCstNode[] {
  if (!node) return out;
  if (node.type === type) out.push(node);
  const count = node.childCount ?? node.children?.length ?? 0;
  for (let i = 0; i < count; i++) {
    const c = node.child ? node.child(i) : node.children?.[i];
    if (c) findNodes(c, type, out);
  }
  return out;
}

function hasAncestor(node: SysmlCstNode, stopAt: SysmlCstNode, types: ReadonlySet<string>): boolean {
  let p = node.parent;
  while (p && p !== stopAt) {
    if (types.has(p.type)) return true;
    p = p.parent;
  }
  return false;
}

const EXTRA_UNIT_DIMENSIONS: Record<string, DimensionVector> = {
  "1": DIMENSIONLESS,
  "%": DIMENSIONLESS,
  ppm: DIMENSIONLESS,
  rad: DIMENSIONLESS,
  sr: DIMENSIONLESS,
  deg: DIMENSIONLESS,
  rev: DIMENSIONLESS,
  degC: TEMPERATURE,
  Ohm: ELECTRIC_RESISTANCE,
  l: VOLUME,
  L: VOLUME,
  d: TIME,
  Wh: ENERGY,
  VA: POWER,
  var: POWER,
  Ah: ELECTRIC_CHARGE,
  atm: PRESSURE,
  rpm: [0, 0, -1, 0, 0, 0, 0],
};

const SI_PREFIXES = ["da", "Y", "Z", "E", "P", "T", "G", "M", "k", "h", "d", "c", "m", "u", "µ", "n", "p", "f"];

function lookupUnitAtomDimension(rawAtom: string): DimensionVector | null {
  const atom = rawAtom.replace(/^(?:SI|SIBaseUnits|SIDerivedUnits|ISQ)::/i, "").trim();
  if (!atom) return null;
  if (EXTRA_UNIT_DIMENSIONS[atom]) return EXTRA_UNIT_DIMENSIONS[atom]!;
  if (KNOWN_DIMENSIONS[atom]) return KNOWN_DIMENSIONS[atom]!;

  // Strip SI prefix (e.g. kW -> W, MPa -> Pa, mV -> V, ms -> s, cm -> m)
  for (const pfx of SI_PREFIXES) {
    if (atom.length > pfx.length && atom.startsWith(pfx)) {
      const stem = atom.slice(pfx.length);
      if (EXTRA_UNIT_DIMENSIONS[stem]) return EXTRA_UNIT_DIMENSIONS[stem]!;
      if (KNOWN_DIMENSIONS[stem]) return KNOWN_DIMENSIONS[stem]!;
    }
  }
  return null;
}

function parseUnitFactorWithExp(rawFactor: string): DimensionVector | null {
  let s = rawFactor.trim();
  if (!s) return null;

  // Handle superscripts ² and ³
  if (s.endsWith("²") || s.endsWith("\u00B2")) {
    const base = lookupUnitAtomDimension(s.slice(0, -1));
    return base ? multiplyDimension(base, 2) : null;
  }
  if (s.endsWith("³") || s.endsWith("\u00B3")) {
    const base = lookupUnitAtomDimension(s.slice(0, -1));
    return base ? multiplyDimension(base, 3) : null;
  }

  // Handle explicit ^exp or **exp
  const expMatch = s.match(/^(.+?)(?:\*\*|\^)\s*([-+]?\d+)$/);
  if (expMatch) {
    const base = lookupUnitAtomDimension(expMatch[1]!);
    const exp = parseInt(expMatch[2]!, 10);
    return base && Number.isFinite(exp) ? multiplyDimension(base, exp) : null;
  }

  // Direct lookup first (handles m2, m3, etc.)
  const direct = lookupUnitAtomDimension(s);
  if (direct) return direct;

  // Handle trailing integer exponent like s2, m2, kg2, N2
  const trailMatch = s.match(/^([A-Za-zµΩ]+?)(\d+)$/);
  if (trailMatch) {
    const base = lookupUnitAtomDimension(trailMatch[1]!);
    const exp = parseInt(trailMatch[2]!, 10);
    return base && Number.isFinite(exp) ? multiplyDimension(base, exp) : null;
  }

  return null;
}

/**
 * Parses a Modelica or SysML v2 compound unit string (e.g. `"W"`, `"J/s"`, `"Pa"`, `"N/m2"`, `"kW"`, `"N.m"`)
 * into a 7D ISQ `DimensionVector` (`[L, M, T, I, Theta, N, J]`), or `null` if unknown.
 */
export function parseUnitTo7DVector(unitStr: string): DimensionVector | null {
  const trimmed = unitStr.trim();
  if (!trimmed) return null;

  // Recursive descent over tokens: identifiers/numbers, *, ., /, ^, **, (, )
  const tokens: string[] = [];
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "*" && trimmed[i + 1] === "*") {
      tokens.push("**");
      i += 2;
      continue;
    }
    if (ch === "*" || ch === "." || ch === "/" || ch === "^" || ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    const start = i;
    while (i < trimmed.length) {
      const c = trimmed[i]!;
      if (c === " " || c === "\t" || c === "*" || c === "." || c === "/" || c === "^" || c === "(" || c === ")") {
        // Keep `::` inside qualified unit names (e.g. SI::W)
        break;
      }
      i++;
    }
    tokens.push(trimmed.slice(start, i));
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseProduct(): DimensionVector | null {
    let acc = parsePower();
    if (!acc) return null;
    while (peek() === "*" || peek() === "." || peek() === "/") {
      const op = next()!;
      const rhs = parsePower();
      if (!rhs) return null;
      acc = op === "/" ? subtractDimensions(acc, rhs) : addDimensions(acc, rhs);
    }
    return acc;
  }

  function parsePower(): DimensionVector | null {
    const base = parsePrimary();
    if (!base) return null;
    if (peek() === "^" || peek() === "**") {
      next();
      const expTok = next();
      if (!expTok) return null;
      const exp = parseInt(expTok, 10);
      if (!Number.isFinite(exp)) return null;
      return multiplyDimension(base, exp);
    }
    return base;
  }

  function parsePrimary(): DimensionVector | null {
    const tok = peek();
    if (!tok) return null;
    if (tok === "(") {
      next();
      const inner = parseProduct();
      if (peek() === ")") next();
      return inner;
    }
    next();
    return parseUnitFactorWithExp(tok);
  }

  const res = parseProduct();
  return pos === tokens.length ? res : null;
}

function normalizeUnitFallback(u: string): string {
  return u
    .trim()
    .replace(/^(?:SI|ISQ)::/i, "")
    .replace(/\s+/g, "")
    .replace(/\*/g, ".")
    .toLowerCase();
}

function isMultiplicityContent(inner: string): boolean {
  const t = inner.trim();
  if (!t || t === "*") return true;
  if (/^\d+$/.test(t)) return true;
  if (/^\d+\s*\.\.\s*(?:\d+|\*)$/.test(t)) return true;
  return false;
}

function fnv1aDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

function getSysmlLeadingModifiers(node: SysmlCstNode, targetName: string): Set<string> {
  const mods = new Set<string>();
  const leaves = collectCstLeaves(node);
  for (const lf of leaves) {
    if (lf.text === targetName || lf.text === ":" || lf.text === "=" || lf.text === "{") break;
    mods.add(lf.text);
  }
  return mods;
}

/**
 * Verifies port causality, SI dimensional units, and parameter contract refinement
 * across a SysML v2 specification and its bound Modelica `.mo` implementation.
 */
export function lintSysmlModelicaBridge(sysmlSource: string, modelicaSource: string): SysmlModelicaBridgeReport {
  const diagnostics: SysmlModelicaBridgeDiagnostic[] = [];

  const moParser = getModelicaParser();
  const moRoot = moParser?.parse(modelicaSource)?.rootNode ?? null;
  const sysmlRoot = parseSysmlSource(sysmlSource);

  // Scope Modelica extraction to primary/matching class_definition
  const moClassDefs = findNodes(moRoot, "class_definition");
  const moTargetName = moClassDefs[0] ? findNodes(moClassDefs[0], "identifier")[0]?.text?.trim() : undefined;

  // Scope SysML extraction to matching PartDefinition (or first PartDefinition, or root)
  const sysmlPartDefs = findCstDescendants(sysmlRoot, "PartDefinition");
  let sysmlScope: SysmlCstNode | null = sysmlRoot;
  if (sysmlPartDefs.length > 0) {
    const matched = moTargetName
      ? sysmlPartDefs.find((pd) => {
          const n = findFirstDescendant(pd, "Name") || findFirstDescendant(pd, "ID");
          return n?.text?.trim() === moTargetName;
        })
      : undefined;
    sysmlScope = matched ?? sysmlPartDefs[0]!;
  }

  const moScope: SysmlCstNode | null = (() => {
    if (moClassDefs.length === 0) return moRoot;
    const sysmlNameNode = sysmlScope
      ? findFirstDescendant(sysmlScope, "Name") || findFirstDescendant(sysmlScope, "ID")
      : null;
    const sysmlName = sysmlNameNode?.text?.trim();
    if (sysmlName) {
      const m = moClassDefs.find((cd) => findNodes(cd, "identifier")[0]?.text?.trim() === sysmlName);
      if (m) return m;
    }
    return moClassDefs[0]!;
  })();

  const sysmlNestedTypes = new Set(["PartUsage", "PartDefinition", "ActionDefinition", "CalculationDefinition"]);
  const moNestedClassTypes = new Set(["class_definition"]);

  // 1. Extract SysML v2 directional ports/items/attributes
  const sysmlDirs = new Map<string, "in" | "out">();
  const sysmlUnits = new Map<string, string>();
  const reqSpecs: RequirementBlockSpec[] = [];

  if (sysmlScope) {
    const usageTypes = ["PortUsage", "ItemUsage", "AttributeUsage", "ReferenceUsage", "DefaultReferenceUsage"] as const;
    for (const uType of usageTypes) {
      for (const uNode of findCstDescendants(sysmlScope, uType)) {
        if (hasAncestor(uNode, sysmlScope, sysmlNestedTypes)) continue;
        const nameNode = findFirstDescendant(uNode, "Name") || findFirstDescendant(uNode, "ID");
        const name = nameNode?.text?.trim();
        if (!name) continue;

        const mods = getSysmlLeadingModifiers(uNode, name);
        if (mods.has("in") && !mods.has("out")) {
          sysmlDirs.set(name, "in");
        } else if (mods.has("out") && !mods.has("in")) {
          sysmlDirs.set(name, "out");
        }

        if (uType === "AttributeUsage") {
          // Case A: `attribute unit_x = "N.m";`
          if (name.startsWith("unit_") && name.length > 5) {
            const litStr = findFirstDescendant(uNode, "LiteralString");
            if (litStr?.text) {
              sysmlUnits.set(name.slice(5), stripSurroundingQuotes(litStr.text.trim()));
            }
          }

          // Case B: `attribute x : Real = 500 [g];` (MeasurementExpression)
          const meas = findFirstDescendant(uNode, "MeasurementExpression");
          if (meas) {
            const unitNode = meas.childForFieldName?.("unit");
            const unitText = unitNode?.text?.trim();
            if (unitText) {
              sysmlUnits.set(name, unitText);
            }
          }

          // Case C: `attribute x : Real [N.m];` (bracketed unit vs multiplicity `[4]`)
          if (!sysmlUnits.has(name)) {
            const multNode =
              findFirstDescendant(uNode, "OwnedMultiplicity") || findFirstDescendant(uNode, "MultiplicityRange");
            if (multNode) {
              const rawMult = multNode.text.trim();
              const inner = rawMult.startsWith("[") && rawMult.endsWith("]") ? rawMult.slice(1, -1).trim() : rawMult;
              if (!isMultiplicityContent(inner) && parseUnitTo7DVector(inner) !== null) {
                sysmlUnits.set(name, inner);
              }
            }
          }

          // Case D: fallback scan of `[ ... ]` inside attribute declaration (excluding FeatureValue unless unit)
          if (!sysmlUnits.has(name)) {
            const leaves = collectCstLeaves(uNode);
            const openIdx = leaves.findIndex((lf) => lf.text === "[");
            const closeIdx = openIdx !== -1 ? leaves.findIndex((lf, idx) => idx > openIdx && lf.text === "]") : -1;
            if (openIdx !== -1 && closeIdx > openIdx + 1) {
              const inner = uNode.text
                ? leaves
                    .slice(openIdx + 1, closeIdx)
                    .map((lf) => lf.text)
                    .join("")
                : "";
              if (inner && !isMultiplicityContent(inner) && parseUnitTo7DVector(inner) !== null) {
                sysmlUnits.set(name, inner);
              }
            }
          }
        }
      }
    }

    // Extract SysML `assume`/`require` constraints (scoped to sysmlScope)
    const constraintKinds = ["AssertConstraintUsage", "ConstraintUsage", "RequirementConstraintUsage"] as const;
    let rIdx = 0;
    const seenExprs = new Set<string>();
    for (const cType of constraintKinds) {
      for (const cNode of findCstDescendants(sysmlScope, cType)) {
        if (hasAncestor(cNode, sysmlScope, sysmlNestedTypes)) continue;
        const leaves = collectCstLeaves(cNode);
        const firstTok = leaves[0]?.text;
        const kind: "assume" | "require" | null =
          firstTok === "assume" ? "assume" : firstTok === "require" ? "require" : null;
        if (!kind) continue;

        const exprNode =
          findFirstDescendant(cNode, "ResultExpressionMember") ||
          findFirstDescendant(cNode, "OwnedExpression") ||
          findFirstDescendant(cNode, "AndExpression") ||
          findFirstDescendant(cNode, "RelationalExpression");
        const expr = exprNode?.text?.trim();
        if (expr && !seenExprs.has(expr)) {
          seenExprs.add(expr);
          reqSpecs.push({ name: `Contract#${++rIdx}`, constraint: expr, kind });
        }
      }
    }
    // Fallback for `assume constraint { ... }` / `require constraint { ... }` if parsed as Error/other node
    if (reqSpecs.length === 0) {
      const scopeLeaves = collectCstLeaves(sysmlScope);
      const scopeText = sysmlScope.text || sysmlSource;
      for (let i = 0; i + 2 < scopeLeaves.length; i++) {
        const kw = scopeLeaves[i]!.text;
        if (
          (kw === "assume" || kw === "require") &&
          scopeLeaves[i + 1]!.text === "constraint" &&
          scopeLeaves[i + 2]!.text === "{"
        ) {
          let depth = 1;
          let k = i + 3;
          while (k < scopeLeaves.length && depth > 0) {
            if (scopeLeaves[k]!.text === "{") depth++;
            else if (scopeLeaves[k]!.text === "}") depth--;
            if (depth === 0) break;
            k++;
          }
          if (depth === 0 && k > i + 3) {
            const expr = scopeText.slice(scopeLeaves[i + 2]!.end, scopeLeaves[k]!.start).trim();
            if (expr) {
              reqSpecs.push({ name: `Contract#${++rIdx}`, constraint: expr, kind: kw });
            }
            i = k;
          }
        }
      }
    }
  }

  // 2. Extract Modelica directional signals, `unit="..."`, and parameters from scoped CST
  const moDirs = new Map<string, "in" | "out">();
  const moUnits = new Map<string, string>();
  const moParams: Record<string, number> = {};

  if (moScope) {
    const compClauses = findNodes(moScope, "component_clause");
    for (const cc of compClauses) {
      if (hasAncestor(cc, moScope, moNestedClassTypes)) continue;
      const typePrefix = cc.childForFieldName?.("type_prefix")?.text || "";
      const typeSpec = cc.childForFieldName?.("type_specifier")?.text?.trim() || "";
      const isInput = /\binput\b/.test(typePrefix);
      const isOutput = /\boutput\b/.test(typePrefix);
      const isParam = /\bparameter\b/.test(typePrefix);

      const compList = cc.childForFieldName?.("component_list");
      const compDecls = compList
        ? findNodes(compList, "component_declaration")
        : findNodes(cc, "component_declaration");
      for (const cd of compDecls) {
        const decl = cd.childForFieldName?.("declaration") || cd;
        const compName =
          decl.childForFieldName?.("name")?.text?.trim() ||
          findNodes(decl, "identifier")[0]?.text?.trim() ||
          cd.childForFieldName?.("name")?.text?.trim() ||
          findNodes(cd, "identifier")[0]?.text?.trim() ||
          "";
        if (!compName) continue;

        if (isInput && !isOutput) moDirs.set(compName, "in");
        else if (isOutput && !isInput) moDirs.set(compName, "out");

        // Extract `unit="..."` modification
        const elemMods = findNodes(decl, "element_modification");
        for (const em of elemMods) {
          const modName =
            em.childForFieldName?.("name")?.text?.trim() ||
            findNodes(em, "name")[0]?.text?.trim() ||
            findNodes(em, "identifier")[0]?.text?.trim();
          if (modName === "unit") {
            const rawUnit =
              em.childForFieldName?.("modification_expression")?.text?.trim() ||
              findNodes(em, "modification_expression")[0]?.text?.trim() ||
              findNodes(em, "expression")[0]?.text?.trim();
            if (rawUnit) {
              moUnits.set(compName, stripSurroundingQuotes(rawUnit));
            }
          }
        }

        // Extract numeric parameter defaults
        if (isParam && (typeSpec === "Real" || typeSpec === "Integer")) {
          const mod = decl.childForFieldName?.("modification");
          if (mod) {
            const modExpr = (
              mod.childForFieldName?.("modification_expression")?.text ||
              findNodes(mod, "modification_expression")[0]?.text ||
              ""
            ).trim();
            const num = Number(modExpr);
            if (modExpr !== "" && Number.isFinite(num)) {
              moParams[compName] = num;
            }
          }
        }
      }
    }
  }

  // SM1001: Causality check
  let checkedPorts = 0;
  for (const [name, sDir] of sysmlDirs) {
    const mDir = moDirs.get(name);
    if (!mDir) continue;
    checkedPorts++;
    if (sDir !== mDir) {
      diagnostics.push({
        code: "SM1001",
        rule: "bridge-port-causality-mismatch",
        severity: "error",
        symbol: name,
        message: `Port causality mismatch on '${name}': SysML v2 declares '${sDir}' while Modelica declares '${mDir === "in" ? "input" : "output"}'.`,
      });
    }
  }

  // SM1002: 7D ISQ dimensional vector equivalence check
  let checkedUnits = 0;
  for (const [name, sUnit] of sysmlUnits) {
    const mUnit = moUnits.get(name);
    if (!mUnit) continue;
    checkedUnits++;
    const dimS = parseUnitTo7DVector(sUnit);
    const dimM = parseUnitTo7DVector(mUnit);
    const mismatch =
      dimS !== null && dimM !== null
        ? !areDimensionsEqual(dimS, dimM)
        : normalizeUnitFallback(sUnit) !== normalizeUnitFallback(mUnit);

    if (mismatch) {
      const dimDetail = dimS && dimM ? ` (${formatDimension(dimS)} vs ${formatDimension(dimM)})` : "";
      diagnostics.push({
        code: "SM1002",
        rule: "bridge-si-unit-mismatch",
        severity: "error",
        symbol: name,
        message: `SI unit mismatch on '${name}': SysML v2 specifies '${sUnit}' while Modelica specifies '${mUnit}'${dimDetail}.`,
      });
    }
  }

  // SM1003: Parameter contract refinement check
  const checkedParameters = Object.keys(moParams).length;
  const activeReqSpecs = reqSpecs.filter((req) => {
    const leaves = collectCstLeaves(parseSysmlSource(req.constraint));
    const keywords = new Set(["and", "or", "not", "xor", "implies", "true", "false"]);
    const varRefs = leaves.map((lf) => lf.text).filter((t) => isSysmlIdentLeaf(t) && !keywords.has(t));
    return varRefs.length > 0 && varRefs.every((r) => r in moParams);
  });

  if (activeReqSpecs.length > 0) {
    const ver = verifySysML2Requirements(activeReqSpecs, moParams);
    for (const item of ver.results) {
      if (!item.satisfied) {
        diagnostics.push({
          code: "SM1003",
          rule: "bridge-parameter-contract-violation",
          severity: "error",
          symbol: item.name,
          message: `Modelica parameter defaults violate SysML v2 contract '${item.expression}' (margin=${item.margin.toFixed(4)}).`,
        });
      }
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  const proofDigest = fnv1aDigest(
    `sm-bridge:${checkedPorts}:${checkedUnits}:${checkedParameters}:${diagnostics.map((d) => d.code).join(",")}`,
  );
  diagnostics.push({
    code: "SM1004",
    rule: "bridge-proof-manifest",
    severity: "info",
    message: `SysML v2 <-> Modelica bridge verification complete (ports=${checkedPorts}, units=${checkedUnits}, params=${checkedParameters}, digest=${proofDigest.slice(0, 12)}).`,
  });

  return {
    valid: !hasErrors,
    diagnostics,
    checkedPorts,
    checkedUnits,
    checkedParameters,
    proofDigest,
  };
}
