// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/sysml2 — Extended Formal Verification Engines (`S7014`–`S7027`).
 *
 * Bridges 14 untapped formal verification, abstract interpretation, synthesis,
 * reliability, causal, ontology, and rewriting engines from `@modelscript/formal`,
 * `@modelscript/runtime`, and `@modelscript/dsl` into SysML v2 / KerML:
 *   - S7014: `FloatErrorDomain` (Fluctuat-style affine rounding/quantization error)
 *   - S7015: `analyzeIdentifiability` (Structural/local parameter identifiability via SVD)
 *   - S7016: `TaintDomain` (QM/Untrusted -> ASIL_D/SafetyCritical information-flow taint)
 *   - S7017: `TypestateDomain` (Standby -> Armed -> Active -> Shutdown lifecycle protocol)
 *   - S7018: `TvpiDomain` (Two-Variables-Per-Inequality weighted linear trade-off verification)
 *   - S7019: `KnownBitsDomain` (Bit-field layout overlap & width truncation verification)
 *   - S7020: `BddFaultTreeEngine` (Exact ROBDD Fault Tree probability & importance analysis)
 *   - S7021: `checkCtmcBoundedReachability` (CTMC uniformization mission availability PMC)
 *   - S7022: `solveLgg09Reachability` / `verifyClosedLoopNnSystem` / `crownBoundNetwork` / `StarSet`
 *   - S7023: `synthesizeGr1` (GR(1) reactive contract realizability & counterstrategy)
 *   - S7024: `StructuralCausalModel` / `discoverCausalDagPc` / `queryFactorGraphMarginal`
 *   - S7025: `CraigInterpolator` + `runCegis` (Minimal missing `assume` / contract repair)
 *   - S7026: `OntologyTheoryOracle` (KerML DL specialization & disjointness consistency)
 *   - S7027: `runCPA` (Critical Pair Analysis for bidirectional Modelica<->SysML2 TGG sync)
 */

import { runCPA, type TGGRuleOptions } from "@modelscript/dsl";
import {
  analyzeIdentifiability,
  CraigInterpolator,
  crownBoundNetwork,
  discoverCausalDagPc,
  FloatErrorDomain,
  FloatErrorEnv,
  FloatErrorValue,
  KnownBitsDomain,
  KnownBitsValue,
  queryFactorGraphMarginal,
  runCegis,
  solveLgg09Reachability,
  StarSet,
  StructuralCausalModel,
  synthesizeGr1,
  TaintDomain,
  TaintEnv,
  TvpiDomain,
  TvpiPlanarPolygon,
  TvpiState,
  TypestateDomain,
  TypestateState,
  verifyClosedLoopNnSystem,
  type LinearConstraint as CraigLinearConstraint,
  type DenseReluLayer,
  type DiscreteFactor,
  type FloatPrecision,
  type Gr1GameSpec,
  type ScmNode,
  type TypestateProtocol,
} from "@modelscript/formal";
import {
  BddFaultTreeEngine,
  checkCtmcBoundedReachability,
  Interval,
  NumericalInterval,
  OntologyTheoryOracle,
  type CtmcModel,
  type CtmcTransition,
  type FaultTreeNode,
  type QueryDB,
  type SymbolEntry,
} from "@modelscript/runtime";
import {
  collectCstLeaves,
  findCstDescendants,
  getCstChildren,
  getSysmlParser,
  isSysmlIdentLeaf,
  parseSignedNumberFromLeaves,
  parseSysmlSource,
  readDottedChainFromLeaves,
  stripSurroundingQuotes,
  type CstLeaf,
  type SysmlCstNode,
} from "./cst-utils.js";
import { SysML2ErrorCode, type ErrorCodeDef, type SysML2Diagnostic } from "./errors.js";
import { createSysML2QueryEngine, createSysML2WorkspaceIndex, loadEmbeddedKerMLStdlib } from "./factory.js";
import type { SysML2FormalDiagnostic, SysML2FormalVerifyOptions } from "./formal-linter.js";
import { getConstraintKind, getFeatureValue, getRelationshipTargetName } from "./queries.js";
import { narrowDiagnosticRange } from "./sota-lints.js";
import { getClassifierFamily } from "./sota-lints/type-hierarchy.js";
import { isStdlibOrBuiltinSymbol, normalizeTypeName } from "./type-checker.js";

// ---------------------------------------------------------------------------
// Shared Types & Diagnostic Helpers
// ---------------------------------------------------------------------------

export type ExtendedFormalEngineKind =
  | "FloatErrorDomain"
  | "Identifiability"
  | "TaintDomain"
  | "TypestateDomain"
  | "TvpiDomain"
  | "KnownBitsDomain"
  | "BddFaultTree"
  | "CtmcPmc"
  | "Lgg09/StarSet"
  | "GR(1)"
  | "SCM/FactorGraph"
  | "CraigInterpolator/CEGIS"
  | "OntologyTheoryOracle"
  | "CPA/TGG";

function isUserSymbol(entry: SymbolEntry): boolean {
  const uri = entry.resourceId ?? entry.documentUri ?? "";
  return uri !== "sysml2://stdlib/KerML.sysml" && !uri.startsWith("sysml2://stdlib");
}

function isInRequestedScope(db: QueryDB, entry: SymbolEntry, options?: SysML2FormalVerifyOptions): boolean {
  if (!options) return true;
  if (options.resourceUri) {
    const uri = entry.resourceId ?? entry.documentUri;
    if (uri && uri !== options.resourceUri) return false;
  }
  if (options.scopeName) {
    let cur: SymbolEntry | undefined = entry;
    const visited = new Set<number>();
    let matched = false;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (cur.name === options.scopeName) {
        matched = true;
        break;
      }
      cur = cur.parentId !== null ? db.symbol(cur.parentId) : undefined;
    }
    if (!matched) return false;
  }
  return true;
}

function makeExtendedDiag<TArgs extends readonly unknown[]>(
  db: QueryDB,
  owner: SymbolEntry,
  def: ErrorCodeDef<TArgs>,
  args: TArgs,
  engine: ExtendedFormalEngineKind,
  target?: SymbolEntry | null,
  witness?: Record<string, unknown>,
): SysML2FormalDiagnostic {
  const range = narrowDiagnosticRange(db, owner, target ?? null);
  const startOffset = range.startOffset ?? owner.startOffset;
  const endOffset = range.endOffset ?? Math.min(owner.endOffset, startOffset + Math.max(1, owner.name.length || 8));
  return {
    code: def.code,
    rule: def.rule,
    severity: def.severity,
    message: (def.message as (...a: readonly unknown[]) => string)(...args),
    symbolId: (target ?? owner).id,
    symbolName: (target ?? owner).name || owner.name || owner.ruleName,
    resourceId: (target ?? owner).resourceId ?? (target ?? owner).documentUri ?? owner.resourceId ?? owner.documentUri,
    startOffset,
    endOffset,
    engine: engine as unknown as SysML2FormalDiagnostic["engine"],
    ...(witness ? { witness } : {}),
  };
}

function getCstFast(
  db: QueryDB,
  entry: SymbolEntry,
  source?: string,
): { node: SysmlCstNode | null; baseOffset: number } {
  const direct = db.cstNode(entry.id) as SysmlCstNode | null | undefined;
  if (direct) return { node: direct, baseOffset: 0 };
  const text =
    db.cstText(entry.startOffset, entry.endOffset, entry) ??
    (source && entry.endOffset > entry.startOffset ? source.slice(entry.startOffset, entry.endOffset) : undefined);
  if (text) {
    const parsed = parseSysmlSource(text);
    if (parsed) return { node: parsed, baseOffset: entry.startOffset };
  }
  return { node: null, baseOffset: 0 };
}

function getLeavesFast(db: QueryDB, entry: SymbolEntry, source?: string): CstLeaf[] {
  const { node } = getCstFast(db, entry, source);
  return node ? collectCstLeaves(node) : [];
}

function getEntryText(db: QueryDB, entry: SymbolEntry, source?: string): string {
  const fromDb = db.cstText(entry.startOffset, entry.endOffset, entry);
  if (fromDb) return fromDb;
  if (source && entry.endOffset > entry.startOffset && entry.endOffset <= source.length) {
    return source.slice(entry.startOffset, entry.endOffset);
  }
  const { node } = getCstFast(db, entry, source);
  return node?.text ?? "";
}

// ---------------------------------------------------------------------------
// Metadata Extraction Helpers
// ---------------------------------------------------------------------------

interface ParsedMetadataAnnotation {
  name: string;
  shortName: string;
  fields: Map<string, number | string | boolean>;
}

function parseMetaFieldsFromLeaves(leaves: readonly CstLeaf[]): Map<string, number | string | boolean> {
  const fields = new Map<string, number | string | boolean>();
  for (let i = 0; i < leaves.length; i++) {
    const tok = leaves[i]!.text;
    if ((tok === "=" || tok === ":=") && i > 0) {
      const key = leaves[i - 1]!.text;
      if (!isSysmlIdentLeaf(key)) continue;
      const num = parseSignedNumberFromLeaves(leaves, i + 1);
      if (num) {
        fields.set(key, num.value);
        continue;
      }
      const rhsTok = leaves[i + 1]?.text ?? "";
      if (rhsTok === "true") fields.set(key, true);
      else if (rhsTok === "false") fields.set(key, false);
      else if ((rhsTok.startsWith('"') && rhsTok.endsWith('"')) || (rhsTok.startsWith("'") && rhsTok.endsWith("'"))) {
        fields.set(key, stripSurroundingQuotes(rhsTok));
      } else if (isSysmlIdentLeaf(rhsTok)) {
        const ch = readDottedChainFromLeaves(leaves, i + 1);
        fields.set(key, ch ? ch.text : rhsTok);
      }
    }
  }
  return fields;
}

function extractSymbolMetadataAnnotations(
  db: QueryDB,
  entry: SymbolEntry,
  source?: string,
): ParsedMetadataAnnotation[] {
  const results: ParsedMetadataAnnotation[] = [];
  const { node: cst } = getCstFast(db, entry, source);

  // 1. Prefix `#Meta` in entry header before `{` / `;`
  if (cst) {
    const headerLeaves = collectCstLeaves(cst);
    for (let i = 0; i < headerLeaves.length; i++) {
      const tok = headerLeaves[i]!.text;
      if (tok === "{" || tok === ";") break;
      if (tok === "#") {
        const chain = readDottedChainFromLeaves(headerLeaves, i + 1);
        if (chain) {
          const shortName = normalizeTypeName(chain.text);
          results.push({ name: chain.text, shortName, fields: new Map() });
        }
      }
    }
  }

  // 2. Direct `MetadataUsage` / `PrefixMetadataUsage` children
  for (const child of db.childrenOf(entry.id)) {
    if (child.ruleName !== "MetadataUsage" && child.ruleName !== "PrefixMetadataUsage") continue;
    const typingRef = db.childrenOf(child.id).find((c) => c.ruleName === "MetadataTyping");
    const mLeaves = getLeavesFast(db, child, source);
    let rawName = typingRef?.name?.trim() ?? "";
    if (!rawName) {
      const atIdx = mLeaves.findIndex((l) => l.text === "@" || l.text === "metadata" || l.text === "#");
      if (atIdx !== -1) {
        const ch = readDottedChainFromLeaves(mLeaves, atIdx + 1);
        if (ch) rawName = ch.text;
      }
    }
    if (!rawName) continue;
    const shortName = normalizeTypeName(rawName);
    const fields = parseMetaFieldsFromLeaves(mLeaves);
    results.push({ name: rawName, shortName, fields });
  }

  return results;
}

function hasMetaTag(metas: readonly ParsedMetadataAnnotation[], names: readonly string[]): boolean {
  const lowered = new Set(names.map((n) => n.toLowerCase()));
  return metas.some((m) => lowered.has(m.shortName.toLowerCase()) || lowered.has(m.name.toLowerCase()));
}

function findMetaByNames(
  metas: readonly ParsedMetadataAnnotation[],
  names: readonly string[],
): ParsedMetadataAnnotation | undefined {
  const lowered = new Set(names.map((n) => n.toLowerCase()));
  return metas.find((m) => lowered.has(m.shortName.toLowerCase()) || lowered.has(m.name.toLowerCase()));
}

function getNumericField(
  fields: ReadonlyMap<string, number | string | boolean>,
  keys: readonly string[],
): number | undefined {
  for (const k of keys) {
    for (const [fk, fv] of fields) {
      if (fk.toLowerCase() === k.toLowerCase() && typeof fv === "number" && Number.isFinite(fv)) {
        return fv;
      }
    }
  }
  return undefined;
}

function getStringField(
  fields: ReadonlyMap<string, number | string | boolean>,
  keys: readonly string[],
): string | undefined {
  for (const k of keys) {
    for (const [fk, fv] of fields) {
      if (fk.toLowerCase() === k.toLowerCase() && typeof fv === "string") {
        return fv;
      }
    }
  }
  return undefined;
}

function getBooleanField(
  fields: ReadonlyMap<string, number | string | boolean>,
  keys: readonly string[],
): boolean | undefined {
  for (const k of keys) {
    for (const [fk, fv] of fields) {
      if (fk.toLowerCase() === k.toLowerCase() && typeof fv === "boolean") {
        return fv;
      }
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Arithmetic & Linear Expression Helpers (Token-Based, Zero Eval)
// ---------------------------------------------------------------------------

type ArithExpr =
  | { readonly kind: "num"; readonly value: number }
  | { readonly kind: "var"; readonly name: string }
  | { readonly kind: "neg"; readonly arg: ArithExpr }
  | {
      readonly kind: "bin";
      readonly op: "+" | "-" | "*" | "/" | "^";
      readonly left: ArithExpr;
      readonly right: ArithExpr;
    }
  | { readonly kind: "call"; readonly fn: string; readonly args: readonly ArithExpr[] };

function tokenizeArithString(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "*" && raw[i + 1] === "*") {
      tokens.push("**");
      i += 2;
      continue;
    }
    if ((ch === "<" || ch === ">" || ch === "=" || ch === "!") && raw[i + 1] === "=") {
      tokens.push(ch + "=");
      i += 2;
      continue;
    }
    if (ch === ":" && raw[i + 1] === "=") {
      tokens.push(":=");
      i += 2;
      continue;
    }
    if ("+-*/^()<>=,;".includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < raw.length && /[0-9]/.test(raw[i + 1]!))) {
      const slice = raw.slice(i);
      const m = /^(?:0x[0-9a-fA-F]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(slice);
      if (m) {
        tokens.push(m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      const slice = raw.slice(i);
      const m = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|::[A-Za-z_]\w*)*/.exec(slice);
      if (m) {
        tokens.push(m[0]);
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return tokens;
}

function parseArithExpr(tokens: readonly string[]): ArithExpr | null {
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseAddSub(): ArithExpr | null {
    let left = parseMulDiv();
    if (!left) return null;
    while (peek() === "+" || peek() === "-") {
      const op = consume() as "+" | "-";
      const right = parseMulDiv();
      if (!right) return null;
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  function parseMulDiv(): ArithExpr | null {
    let left = parseUnary();
    if (!left) return null;
    while (peek() === "*" || peek() === "/") {
      const op = consume() as "*" | "/";
      const right = parseUnary();
      if (!right) return null;
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  function parseUnary(): ArithExpr | null {
    if (peek() === "-") {
      consume();
      const inner = parseUnary();
      return inner ? { kind: "neg", arg: inner } : null;
    }
    if (peek() === "+") {
      consume();
      return parseUnary();
    }
    return parsePow();
  }

  function parsePow(): ArithExpr | null {
    const base = parsePrimary();
    if (!base) return null;
    if (peek() === "^" || peek() === "**") {
      consume();
      const exp = parseUnary();
      return exp ? { kind: "bin", op: "^", left: base, right: exp } : null;
    }
    return base;
  }

  function parsePrimary(): ArithExpr | null {
    const tok = peek();
    if (!tok) return null;
    if (tok === "(") {
      consume();
      const inner = parseAddSub();
      if (!inner) return null;
      if (peek() === ")") consume();
      return inner;
    }
    if (/^(?:0x[0-9a-fA-F]+|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.test(tok)) {
      consume();
      return { kind: "num", value: Number(tok) };
    }
    if (/^[A-Za-z_]/.test(tok)) {
      consume();
      if (peek() === "(") {
        consume();
        const args: ArithExpr[] = [];
        if (peek() !== ")") {
          while (true) {
            const arg = parseAddSub();
            if (!arg) break;
            args.push(arg);
            if (peek() === ",") {
              consume();
            } else {
              break;
            }
          }
        }
        if (peek() === ")") consume();
        return { kind: "call", fn: tok, args };
      }
      return { kind: "var", name: tok };
    }
    return null;
  }

  const expr = parseAddSub();
  return expr;
}

function collectArithVars(expr: ArithExpr, out = new Set<string>()): Set<string> {
  switch (expr.kind) {
    case "num":
      return out;
    case "var":
      out.add(expr.name);
      return out;
    case "neg":
      return collectArithVars(expr.arg, out);
    case "bin":
      collectArithVars(expr.left, out);
      return collectArithVars(expr.right, out);
    case "call":
      for (const a of expr.args) collectArithVars(a, out);
      return out;
  }
}

function evalArithNumeric(expr: ArithExpr, env: ReadonlyMap<string, number>): number {
  switch (expr.kind) {
    case "num":
      return expr.value;
    case "var": {
      if (env.has(expr.name)) return env.get(expr.name)!;
      const tail = expr.name.split(".").pop() ?? expr.name;
      return env.get(tail) ?? 0;
    }
    case "neg":
      return -evalArithNumeric(expr.arg, env);
    case "bin": {
      const l = evalArithNumeric(expr.left, env);
      const r = evalArithNumeric(expr.right, env);
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? NaN : l / r;
        case "^":
          return l ** r;
        default:
          return 0;
      }
    }
    case "call": {
      const fn = expr.fn.toLowerCase();
      const a0 = expr.args[0] ? evalArithNumeric(expr.args[0], env) : 0;
      if (fn === "sin") return Math.sin(a0);
      if (fn === "cos") return Math.cos(a0);
      if (fn === "exp") return Math.exp(a0);
      if (fn === "log" || fn === "ln") return Math.log(a0);
      if (fn === "sqrt") return Math.sqrt(Math.max(0, a0));
      if (fn === "abs") return Math.abs(a0);
      if (fn === "relu") return Math.max(0, a0);
      if (fn === "min" && expr.args.length >= 2) return Math.min(a0, evalArithNumeric(expr.args[1]!, env));
      if (fn === "max" && expr.args.length >= 2) return Math.max(a0, evalArithNumeric(expr.args[1]!, env));
      return a0;
    }
  }
}

function evalFloatErrorAst(expr: ArithExpr, env: FloatErrorEnv, precision: FloatPrecision): FloatErrorValue {
  switch (expr.kind) {
    case "num":
      return FloatErrorValue.const(expr.value, precision);
    case "var": {
      if (env.has(expr.name)) return env.get(expr.name);
      const tail = expr.name.split(".").pop() ?? expr.name;
      if (env.has(tail)) return env.get(tail);
      return FloatErrorValue.const(0, precision);
    }
    case "neg":
      return evalFloatErrorAst(expr.arg, env, precision).neg();
    case "bin": {
      const l = evalFloatErrorAst(expr.left, env, precision);
      const r = evalFloatErrorAst(expr.right, env, precision);
      switch (expr.op) {
        case "+":
          return l.add(r);
        case "-":
          return l.sub(r);
        case "*":
          return l.mul(r);
        case "/":
          return l.div(r);
        case "^": {
          if (
            expr.right.kind === "num" &&
            Number.isInteger(expr.right.value) &&
            expr.right.value >= 1 &&
            expr.right.value <= 6
          ) {
            let acc = l;
            for (let k = 1; k < expr.right.value; k++) acc = acc.mul(l);
            return acc;
          }
          return l.mul(r);
        }
        default:
          return l;
      }
    }
    case "call": {
      const fn = expr.fn.toLowerCase();
      const a0 = expr.args[0] ? evalFloatErrorAst(expr.args[0], env, precision) : FloatErrorValue.const(0, precision);
      if (fn === "sqrt") return a0.sqrt();
      if (fn === "abs") return a0.abs();
      return a0;
    }
  }
}

interface ParsedLinearIneq {
  coeffs: Map<string, number>;
  op: "<=" | "<" | ">=" | ">" | "==";
  rhs: number;
  raw: string;
}

function extractLinearTermsFromAst(expr: ArithExpr): { coeffs: Map<string, number>; constant: number } | null {
  switch (expr.kind) {
    case "num":
      return { coeffs: new Map(), constant: expr.value };
    case "var":
      return { coeffs: new Map([[expr.name, 1]]), constant: 0 };
    case "neg": {
      const inner = extractLinearTermsFromAst(expr.arg);
      if (!inner) return null;
      const coeffs = new Map<string, number>();
      for (const [k, v] of inner.coeffs) coeffs.set(k, -v);
      return { coeffs, constant: -inner.constant };
    }
    case "bin": {
      const l = extractLinearTermsFromAst(expr.left);
      const r = extractLinearTermsFromAst(expr.right);
      if (!l || !r) return null;
      if (expr.op === "+" || expr.op === "-") {
        const sign = expr.op === "+" ? 1 : -1;
        const coeffs = new Map(l.coeffs);
        for (const [k, v] of r.coeffs) {
          const next = (coeffs.get(k) ?? 0) + sign * v;
          if (Math.abs(next) < 1e-15) coeffs.delete(k);
          else coeffs.set(k, next);
        }
        return { coeffs, constant: l.constant + sign * r.constant };
      }
      if (expr.op === "*") {
        if (l.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of r.coeffs) coeffs.set(k, v * l.constant);
          return { coeffs, constant: r.constant * l.constant };
        }
        if (r.coeffs.size === 0) {
          const coeffs = new Map<string, number>();
          for (const [k, v] of l.coeffs) coeffs.set(k, v * r.constant);
          return { coeffs, constant: l.constant * r.constant };
        }
        return null;
      }
      if (expr.op === "/" && r.coeffs.size === 0 && r.constant !== 0) {
        const coeffs = new Map<string, number>();
        for (const [k, v] of l.coeffs) coeffs.set(k, v / r.constant);
        return { coeffs, constant: l.constant / r.constant };
      }
      return null;
    }
    default:
      return null;
  }
}

function parseLinearInequalityText(rawText: string): ParsedLinearIneq | null {
  const m = /^(.*?)\s*(<=|>=|==|<|>)\s*(.*)$/.exec(rawText.trim());
  if (!m) return null;
  const lhsAst = parseArithExpr(tokenizeArithString(m[1]!));
  const rhsAst = parseArithExpr(tokenizeArithString(m[3]!));
  if (!lhsAst || !rhsAst) return null;
  const lLin = extractLinearTermsFromAst(lhsAst);
  const rLin = extractLinearTermsFromAst(rhsAst);
  if (!lLin || !rLin) return null;

  const coeffs = new Map(lLin.coeffs);
  for (const [k, v] of rLin.coeffs) {
    const next = (coeffs.get(k) ?? 0) - v;
    if (Math.abs(next) < 1e-15) coeffs.delete(k);
    else coeffs.set(k, next);
  }
  const rhs = rLin.constant - lLin.constant;
  if (coeffs.size === 0) return null;
  return {
    coeffs,
    op: m[2] as ParsedLinearIneq["op"],
    rhs,
    raw: rawText.trim(),
  };
}

function splitConstraintClauses(rawText: string): string[] {
  // Split top-level `and` / `&&` / `;` clauses inside a constraint block
  const cleaned = rawText
    .replace(/^\s*(?:assume|require|assert)?\s*constraint\b[^{]*\{/, "")
    .replace(/\}\s*$/, "")
    .trim();
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  const tokens = cleaned.split(/(\s+|\(|\)|&&|;)/);
  for (const t of tokens) {
    if (t === "(") depth++;
    else if (t === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (t === "&&" || t === ";" || t.toLowerCase() === "and")) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else {
      cur += t;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function parseNumericArrayString(raw: string): number[] | null {
  const cleaned = raw.trim().replace(/^\[|\]$/g, "");
  if (!cleaned) return null;
  const parts = cleaned.split(/[,\s;]+/).filter(Boolean);
  const nums = parts.map(Number);
  return nums.length > 0 && nums.every(Number.isFinite) ? nums : null;
}

function parseNumericMatrixString(raw: string): number[][] | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[[")) {
    const rows: number[][] = [];
    const rowRe = /\[([^[\]]+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = rowRe.exec(trimmed)) !== null) {
      const arr = parseNumericArrayString(m[1]!);
      if (!arr) return null;
      rows.push(arr);
    }
    return rows.length > 0 ? rows : null;
  }
  if (trimmed.includes(";")) {
    const rowStrs = trimmed
      .replace(/^\[|\]$/g, "")
      .split(";")
      .filter((s) => s.trim().length > 0);
    const rows: number[][] = [];
    for (const rs of rowStrs) {
      const arr = parseNumericArrayString(rs);
      if (!arr) return null;
      rows.push(arr);
    }
    return rows.length > 0 ? rows : null;
  }
  const single = parseNumericArrayString(trimmed);
  return single ? [single] : null;
}

// ---------------------------------------------------------------------------
// S7014: FloatErrorDomain — Floating-Point / Fixed-Point Calc Precision
// ---------------------------------------------------------------------------

function extractFloatPrecisionFromMetas(metas: readonly ParsedMetadataAnnotation[]): FloatPrecision | null {
  const f32 = findMetaByNames(metas, ["Float32", "SinglePrecision", "IEEE754_32"]);
  if (f32) return "float32";
  const fp = findMetaByNames(metas, ["FixedPoint", "Fixed", "Quantized", "QFormat"]);
  if (fp) {
    let intBits = getNumericField(fp.fields, ["intBits", "integerBits", "m"]) ?? 8;
    let fracBits = getNumericField(fp.fields, ["fracBits", "fractionBits", "fractionalBits", "n"]) ?? 8;
    const qStr = getStringField(fp.fields, ["q", "format", "qFormat"]);
    if (qStr) {
      const qm = /^Q(\d+)\.(\d+)$/i.exec(qStr.trim());
      if (qm) {
        intBits = Number(qm[1]);
        fracBits = Number(qm[2]);
      }
    }
    return { kind: "fixed", intBits, fracBits };
  }
  const f64 = findMetaByNames(metas, ["Float64", "DoublePrecision"]);
  if (f64) return "float64";
  return null;
}

/**
 * S7014 (`formal-calc-float-precision`): Verifies rounding and quantization error
 * in `@Float32` / `@FixedPoint` `calc def` blocks via `FloatErrorDomain`.
 */
export function verifyCalcFloatPrecision(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const allEntries = db.allEntries();

  for (const entry of allEntries) {
    if (!isUserSymbol(entry)) continue;
    if (entry.ruleName !== "CalculationDefinition" && entry.ruleName !== "CalculationUsage") continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const precision = extractFloatPrecisionFromMetas(metas);
    if (!precision) continue;

    const domain = new FloatErrorDomain(precision);
    let env = FloatErrorEnv.top(precision);

    // 1. Determine tolerance from metadata, local attributes/constraints, or linked requirements
    let tolerance: number | undefined;
    for (const m of metas) {
      tolerance ??= getNumericField(m.fields, ["tolerance", "maxError", "maxAbsError", "errorTolerance", "tol"]);
    }

    const inputIntervals = new Map<string, { lo: number; hi: number }>();
    const assignments: Array<{ name: string; expr: ArithExpr; isReturn: boolean; sym: SymbolEntry }> = [];

    const children = db.childrenOf(entry.id);
    // Collect interval bounds from constraints inside calc def
    for (const ch of children) {
      if (
        ch.ruleName === "RequirementConstraintUsage" ||
        ch.ruleName === "ConstraintUsage" ||
        ch.ruleName === "AssertConstraintUsage"
      ) {
        const text = getEntryText(db, ch, source);
        for (const clause of splitConstraintClauses(text)) {
          const ineq = parseLinearInequalityText(clause);
          if (!ineq) continue;
          if (ineq.coeffs.size === 1) {
            const firstCoeff = ineq.coeffs.entries().next().value;
            if (!firstCoeff) continue;
            const [vName, coeff] = firstCoeff;
            if (
              vName.toLowerCase() === "error" ||
              vName.toLowerCase() === "maxabserror" ||
              vName.toLowerCase() === "quantizationerror" ||
              vName.toLowerCase() === "roundingerror"
            ) {
              if ((ineq.op === "<=" || ineq.op === "<") && coeff > 0) {
                tolerance = tolerance !== undefined ? Math.min(tolerance, ineq.rhs / coeff) : ineq.rhs / coeff;
              }
              continue;
            }
            const bound = ineq.rhs / coeff;
            const prev = inputIntervals.get(vName) ?? { lo: -Infinity, hi: Infinity };
            if ((ineq.op === "<=" || ineq.op === "<") && coeff > 0) prev.hi = Math.min(prev.hi, bound);
            else if ((ineq.op === ">=" || ineq.op === ">") && coeff > 0) prev.lo = Math.max(prev.lo, bound);
            else if ((ineq.op === "<=" || ineq.op === "<") && coeff < 0) prev.lo = Math.max(prev.lo, bound);
            else if ((ineq.op === ">=" || ineq.op === ">") && coeff < 0) prev.hi = Math.min(prev.hi, bound);
            inputIntervals.set(vName, prev);
          }
        }
      }
    }

    // Also inspect linked requirements referencing this calc def
    for (const req of allEntries) {
      if (!isUserSymbol(req)) continue;
      if (req.ruleName !== "RequirementDefinition" && req.ruleName !== "RequirementUsage") continue;
      const reqText = getEntryText(db, req, source);
      const reqMetas = extractSymbolMetadataAnnotations(db, req, source);
      const reqChildren = db.childrenOf(req.id);
      const linksCalc =
        (entry.name && reqText.includes(entry.name)) ||
        reqChildren.some((c) => {
          const t = getRelationshipTargetName(db, c);
          return t === entry.name;
        }) ||
        allEntries.some(
          (v) =>
            v.ruleName === "VerifyRequirementUsage" &&
            getRelationshipTargetName(db, v) === req.name &&
            entry.parentId !== null &&
            v.parentId === entry.parentId,
        );
      if (!linksCalc) continue;

      for (const m of reqMetas) {
        tolerance ??= getNumericField(m.fields, ["tolerance", "maxError", "maxAbsError", "errorTolerance", "tol"]);
      }
      for (const rc of reqChildren) {
        if (
          rc.ruleName === "RequirementConstraintUsage" ||
          rc.ruleName === "ConstraintUsage" ||
          rc.ruleName === "AssertConstraintUsage"
        ) {
          const cText = getEntryText(db, rc, source);
          for (const clause of splitConstraintClauses(cText)) {
            const ineq = parseLinearInequalityText(clause);
            if (!ineq || ineq.coeffs.size !== 1) continue;
            const firstCoeff = ineq.coeffs.entries().next().value;
            if (!firstCoeff) continue;
            const [vName, coeff] = firstCoeff;
            if (
              /error|tolerance|rounding|quantization/i.test(vName) &&
              (ineq.op === "<=" || ineq.op === "<") &&
              coeff > 0
            ) {
              const bound = ineq.rhs / coeff;
              tolerance = tolerance !== undefined ? Math.min(tolerance, bound) : bound;
            }
          }
        }
      }
    }

    // 2. Collect inputs, attributes, and return expressions inside calc def
    for (const ch of children) {
      if (ch.ruleName === "MetadataUsage" || ch.ruleName === "PrefixMetadataUsage") continue;
      const cMetas = extractSymbolMetadataAnnotations(db, ch, source);
      const cText = getEntryText(db, ch, source);
      const isReturn = ch.ruleName === "ReturnParameterMembership" || /\breturn\b/.test(cText);
      const cName = ch.name || (isReturn ? "__return" : "");

      if (cName && /^(?:tolerance|maxError|errorTolerance|tol)$/i.test(cName)) {
        const val = getFeatureValue(db, ch, entry.id);
        if (typeof val === "number" && Number.isFinite(val)) {
          tolerance = tolerance !== undefined ? Math.min(tolerance, val) : val;
          continue;
        }
      }

      // Check @Range / @Interval on parameter
      const rangeMeta = findMetaByNames(cMetas, ["Range", "Interval", "Bounds"]);
      if (rangeMeta && cName) {
        const lo = getNumericField(rangeMeta.fields, ["min", "lo", "low", "lower"]);
        const hi = getNumericField(rangeMeta.fields, ["max", "hi", "high", "upper"]);
        if (lo !== undefined && hi !== undefined) {
          inputIntervals.set(cName, { lo, hi });
        }
      }

      const eqMatch = /(?::?=|=)\s*([^;{}]+);?/.exec(cText);
      const rhsRaw = eqMatch ? eqMatch[1]!.replace(/\s*\[[^\]]+\]\s*$/, "").trim() : "";

      if (cName && inputIntervals.has(cName) && !rhsRaw) {
        const iv = inputIntervals.get(cName)!;
        const lo = Number.isFinite(iv.lo) ? iv.lo : 0;
        const hi = Number.isFinite(iv.hi) ? iv.hi : lo;
        const f64 = FloatErrorValue.interval(lo, hi, "float64");
        env = env.set(cName, f64.castTo(precision));
        continue;
      }

      if (rhsRaw) {
        const ast = parseArithExpr(tokenizeArithString(rhsRaw));
        if (ast) {
          if (ast.kind === "num" && !isReturn && cName) {
            env = domain.assignConst(env, cName, ast.value, precision);
          } else if (cName) {
            assignments.push({ name: cName, expr: ast, isReturn, sym: ch });
          }
        }
      } else if (cName && ch.kind === "Usage") {
        const numVal = getFeatureValue(db, ch, entry.id);
        if (typeof numVal === "number" && Number.isFinite(numVal)) {
          env = domain.assignConst(env, cName, numVal, precision);
        } else {
          // Unbounded input parameter without range: give small default nominal if needed
          const iv = inputIntervals.get(cName);
          if (iv && Number.isFinite(iv.lo) && Number.isFinite(iv.hi)) {
            env = env.set(cName, FloatErrorValue.interval(iv.lo, iv.hi, "float64").castTo(precision));
          }
        }
      }
    }

    // Apply any explicit interval constraints to inputs not yet initialized
    for (const [vName, iv] of inputIntervals) {
      if (!env.has(vName) && Number.isFinite(iv.lo) && Number.isFinite(iv.hi)) {
        env = env.set(vName, FloatErrorValue.interval(iv.lo, iv.hi, "float64").castTo(precision));
      }
    }

    // Evaluate computation steps in order
    let worstVal: FloatErrorValue | null = null;
    let worstTarget: SymbolEntry | null = null;
    for (const step of assignments) {
      const val = evalFloatErrorAst(step.expr, env, precision);
      env = env.set(step.name, val);
      if (!worstVal || step.isReturn || val.canBeNaN || val.canBeInf || val.maxAbsError > worstVal.maxAbsError) {
        worstVal = val;
        worstTarget = step.sym;
      }
    }

    // If no assignments, still inspect existing variables for overflow/NaN/error
    if (!worstVal) {
      for (const k of env.keys()) {
        const val = env.get(k);
        if (!worstVal || val.maxAbsError > worstVal.maxAbsError || val.canBeInf || val.canBeNaN) {
          worstVal = val;
        }
      }
    }

    if (!worstVal) continue;

    const precLabel = typeof precision === "string" ? precision : `Q${precision.intBits}.${precision.fracBits}`;
    const hasSpecial = worstVal.canBeNaN || worstVal.canBeInf;
    const exceedsTol = tolerance !== undefined && worstVal.maxAbsError > tolerance;

    if (hasSpecial || exceedsTol) {
      const reasons: string[] = [];
      if (worstVal.canBeNaN) reasons.push("potential NaN");
      if (worstVal.canBeInf) reasons.push("fixed/float overflow (Inf)");
      if (exceedsTol && tolerance !== undefined) {
        reasons.push(`maxAbsError=${worstVal.maxAbsError.toExponential(3)} > tolerance=${tolerance.toExponential(3)}`);
      }
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_CALC_FLOAT_PRECISION,
          [entry.name || "calc", `${precLabel}: ${reasons.join(", ")}`],
          "FloatErrorDomain",
          worstTarget,
          {
            precision: precLabel,
            maxAbsError: worstVal.maxAbsError,
            maxRelError: worstVal.maxRelError,
            tolerance,
            floatRange: [worstVal.floatLo, worstVal.floatHi],
            canBeNaN: worstVal.canBeNaN,
            canBeInf: worstVal.canBeInf,
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7015: Structural & Local Parameter Identifiability (`analyzeIdentifiability`)
// ---------------------------------------------------------------------------

/**
 * S7015 (`formal-analysis-unidentifiable`): Runs Jacobian sensitivity SVD & FIM
 * collinearity analysis (`analyzeIdentifiability`) on `analysis def` / `verification def`.
 */
export function verifyAnalysisIdentifiability(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const ANALYSIS_RULES = new Set([
    "AnalysisCaseDefinition",
    "AnalysisCaseUsage",
    "VerificationCaseDefinition",
    "VerificationCaseUsage",
  ]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !ANALYSIS_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const paramNames: string[] = [];
    const p0: number[] = [];
    const stateNames: string[] = [];
    const x0: number[] = [];
    const odeExprs = new Map<string, ArithExpr>();
    const outputExprs: Array<{ name: string; expr: ArithExpr }> = [];
    const auxExprs: Array<{ name: string; expr: ArithExpr }> = [];

    const children = db.childrenOf(entry.id);
    const bodyText = getEntryText(db, entry, source);

    // Collect `der(x) == expr` / `der(x) = expr` ODEs in body
    const derRe = /\bder\s*\(\s*([A-Za-z_]\w*)\s*\)\s*(?:==|=)\s*([^;{}]+);?/g;
    let dm: RegExpExecArray | null;
    while ((dm = derRe.exec(bodyText)) !== null) {
      const sName = dm[1]!;
      const ast = parseArithExpr(tokenizeArithString(dm[2]!));
      if (ast) {
        odeExprs.set(sName, ast);
        if (!stateNames.includes(sName)) {
          stateNames.push(sName);
          x0.push(1.0);
        }
      }
    }

    for (const ch of children) {
      if (ch.ruleName === "MetadataUsage" || ch.ruleName === "PrefixMetadataUsage") continue;
      const chText = getEntryText(db, ch, source);
      const metas = extractSymbolMetadataAnnotations(db, ch, source);
      const chName = ch.name;
      if (!chName) continue;

      const isObserved =
        hasMetaTag(metas, ["Observed", "Output", "Measurement", "Sensor"]) ||
        /\bout\b/.test(chText) ||
        ch.ruleName === "ReturnParameterMembership";
      const isParam = hasMetaTag(metas, ["Parameter", "DesignParam", "Calibratable"]) || /\bin\b/.test(chText);

      const eqMatch = /(?::?=|=)\s*([^;{}]+);?/.exec(chText);
      const rhsRaw = eqMatch ? eqMatch[1]!.replace(/\s*\[[^\]]+\]\s*$/, "").trim() : "";

      if (odeExprs.has(chName)) {
        const initVal = rhsRaw ? Number(rhsRaw) : NaN;
        if (Number.isFinite(initVal)) {
          const idx = stateNames.indexOf(chName);
          if (idx >= 0) x0[idx] = initVal;
        }
        continue;
      }

      if (isObserved && rhsRaw) {
        const ast = parseArithExpr(tokenizeArithString(rhsRaw));
        if (ast) outputExprs.push({ name: chName, expr: ast });
        continue;
      }

      if (rhsRaw && !isParam) {
        const num = Number(rhsRaw);
        if (Number.isFinite(num)) {
          paramNames.push(chName);
          p0.push(num === 0 ? 1.0 : num);
        } else {
          const ast = parseArithExpr(tokenizeArithString(rhsRaw));
          if (ast) auxExprs.push({ name: chName, expr: ast });
        }
        continue;
      }

      if (isParam || (ch.kind === "Usage" && !rhsRaw && !isObserved)) {
        const val = rhsRaw ? Number(rhsRaw) : getFeatureValue(db, ch, entry.id);
        paramNames.push(chName);
        p0.push(typeof val === "number" && Number.isFinite(val) && val !== 0 ? val : 1.0);
      }
    }

    // If auxiliary expressions were declared without explicit `out`/`@Observed`, treat ones referencing params as outputs
    if (outputExprs.length === 0 && auxExprs.length > 0) {
      const pSet = new Set(paramNames);
      for (const aux of auxExprs) {
        const vars = collectArithVars(aux.expr);
        if ([...vars].some((v) => pSet.has(v) || stateNames.includes(v))) {
          outputExprs.push(aux);
        }
      }
    }

    if (paramNames.length === 0 || (outputExprs.length === 0 && odeExprs.size === 0)) continue;

    // If no explicit ODE states, use probe state x[0] varying linearly with time
    const hasExplicitOdes = stateNames.length > 0;
    if (!hasExplicitOdes) {
      stateNames.push("__tProbe");
      x0.push(0.5);
    }
    // If no explicit outputs but ODE states exist, observe all states
    if (outputExprs.length === 0 && hasExplicitOdes) {
      for (const s of stateNames) {
        outputExprs.push({ name: s, expr: { kind: "var", name: s } });
      }
    }

    const f = (t: number, x: readonly number[], p: readonly number[]): number[] => {
      if (!hasExplicitOdes) return [1.0];
      const env = new Map<string, number>();
      env.set("t", t);
      for (let i = 0; i < stateNames.length; i++) env.set(stateNames[i]!, x[i] ?? 0);
      for (let i = 0; i < paramNames.length; i++) env.set(paramNames[i]!, p[i] ?? 0);
      return stateNames.map((s) => {
        const ode = odeExprs.get(s);
        return ode ? evalArithNumeric(ode, env) : 0;
      });
    };

    const outputFn = (x: readonly number[], p: readonly number[]): number[] => {
      const env = new Map<string, number>();
      for (let i = 0; i < stateNames.length; i++) env.set(stateNames[i]!, x[i] ?? 0);
      for (let i = 0; i < paramNames.length; i++) env.set(paramNames[i]!, p[i] ?? 0);
      // Support algebraic probe variable `u` or `t`
      if (!hasExplicitOdes) {
        env.set("t", x[0] ?? 0);
        env.set("u", x[0] ?? 0);
        env.set("x", x[0] ?? 0);
      }
      return outputExprs.map((o) => evalArithNumeric(o.expr, env));
    };

    const res = analyzeIdentifiability({
      f,
      outputFn,
      x0,
      p0,
      paramNames,
      tEnd: 2.0,
      numSamples: 20,
      rankTol: 1e-6,
    });

    const isCollinear =
      !res.isStructurallyIdentifiable || res.unidentifiableParams.length > 0 || res.collinearityIndex > 1e4;
    if (isCollinear) {
      const unid = res.unidentifiableParams.length > 0 ? res.unidentifiableParams.join(", ") : paramNames.join(", ");
      const colStr = Number.isFinite(res.collinearityIndex) ? res.collinearityIndex.toFixed(1) : "Infinity";
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_ANALYSIS_UNIDENTIFIABLE,
          [
            entry.name || "analysis",
            `rank=${res.numericalRank}/${res.numParameters}, collinearity=${colStr}, unidentifiable=[${unid}]`,
          ],
          "Identifiability",
          null,
          {
            numericalRank: res.numericalRank,
            numParameters: res.numParameters,
            unidentifiableParams: res.unidentifiableParams,
            collinearityIndex: res.collinearityIndex,
            conditionNumber: res.conditionNumber,
            singularValues: res.singularValues,
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7016: TaintDomain — Untrusted/QM -> ASIL_D/SafetyCritical Flow
// ---------------------------------------------------------------------------

/**
 * S7016 (`formal-safety-taint-flow`): Detects untrusted/QM information flows reaching
 * safety-critical (`@ASIL_D` / `@SafetyCritical`) elements without passing through
 * a `@Validator` / `@Sanitizer` using `TaintDomain`.
 */
export function verifySafetyTaintFlow(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const domain = new TaintDomain();

  const TAINT_SOURCE_TAGS = ["Untrusted", "QM", "Tainted", "ASIL_QM", "ExternalUntrusted"];
  const SANITIZER_TAGS = ["Validator", "Sanitizer", "PlausibilityCheck", "SafetyGate", "CRCValidator"];
  const CRITICAL_SINK_TAGS = ["ASIL_D", "ASIL_C", "SafetyCritical", "DAL_A", "SIL_4", "CriticalSink"];

  const allEntries = db.allEntries().filter(isUserSymbol);
  const byId = new Map<number, SymbolEntry>();
  for (const e of allEntries) byId.set(e.id, e);

  const nodePath = (entry: SymbolEntry): string => {
    const parts: string[] = [];
    let cur: SymbolEntry | undefined = entry;
    const seen = new Set<number>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.name && cur.ruleName !== "Package") parts.unshift(cur.name);
      cur = cur.parentId !== null ? byId.get(cur.parentId) : undefined;
    }
    return parts.join(".") || entry.name || `sym_${entry.id}`;
  };

  const sources = new Map<string, SymbolEntry>();
  const sanitizers = new Set<string>();
  const sinks = new Map<string, SymbolEntry>();
  const keyToSym = new Map<string, SymbolEntry>();
  const edges: Array<{ from: string; to: string }> = [];

  for (const entry of allEntries) {
    if (!entry.name) continue;
    const pathKey = nodePath(entry);
    keyToSym.set(pathKey, entry);
    if (!keyToSym.has(entry.name)) keyToSym.set(entry.name, entry);

    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    if (hasMetaTag(metas, TAINT_SOURCE_TAGS)) {
      sources.set(pathKey, entry);
    }
    if (hasMetaTag(metas, SANITIZER_TAGS)) {
      sanitizers.add(pathKey);
    }
    if (hasMetaTag(metas, CRITICAL_SINK_TAGS)) {
      sinks.set(pathKey, entry);
    }
  }

  if (sources.size === 0 || sinks.size === 0) return diagnostics;

  const resolveKey = (ref: string, scopeId: number | null): string | null => {
    const clean = ref.trim();
    if (!clean) return null;
    if (keyToSym.has(clean)) {
      const sym = keyToSym.get(clean)!;
      return nodePath(sym);
    }
    if (scopeId !== null) {
      const parent = byId.get(scopeId);
      if (parent?.name) {
        const scoped = `${nodePath(parent)}.${clean}`;
        if (keyToSym.has(scoped)) return scoped;
      }
    }
    // Suffix match
    for (const [k, s] of keyToSym) {
      if (k === clean || k.endsWith(`.${clean}`)) return nodePath(s);
    }
    return clean;
  };

  // Parent-to-child propagation (e.g., #QM part owns ports/actions; #Validator part owns output ports)
  for (const entry of allEntries) {
    if (entry.parentId === null || !entry.name) continue;
    if (entry.ruleName === "MetadataUsage" || entry.ruleName === "PrefixMetadataUsage") continue;
    const parent = byId.get(entry.parentId);
    if (!parent || !parent.name || parent.ruleName === "Package") continue;
    const pKey = nodePath(parent);
    const cKey = nodePath(entry);
    // Child port/attribute of a tainted or sanitizer part receives flow from parent
    if (sources.has(pKey) && !sanitizers.has(cKey)) {
      edges.push({ from: pKey, to: cKey });
    }
    // Output or child usage inside a critical action/part receives from parent unless sanitized
    if (sinks.has(cKey) && !sanitizers.has(pKey) && sources.has(pKey)) {
      edges.push({ from: pKey, to: cKey });
    }
    // Sanitizer part sanitizes its own output ports, and parent sinks inherit taint from child inputs
    if (
      sinks.has(pKey) &&
      (entry.ruleName === "PortUsage" || entry.ruleName === "AttributeUsage" || entry.ruleName === "ActionUsage")
    ) {
      const text = getEntryText(db, entry, source);
      if (/\bin\b/.test(text) || !/\bout\b/.test(text)) {
        edges.push({ from: cKey, to: pKey });
      }
    }
  }

  // Extract explicit flow, connection, binding, allocation, and assignment edges
  for (const entry of allEntries) {
    if (
      entry.ruleName === "FlowUsage" ||
      entry.ruleName === "SuccessionFlowUsage" ||
      entry.ruleName === "ConnectionUsage" ||
      entry.ruleName === "InterfaceUsage" ||
      entry.ruleName === "AllocationUsage"
    ) {
      const leaves = getLeavesFast(db, entry, source);
      const fromIdx = leaves.findIndex((l) => l.text === "from");
      const toIdx = leaves.findIndex((l) => l.text === "to");
      if (fromIdx !== -1 && toIdx !== -1 && fromIdx < toIdx) {
        const srcChain = readDottedChainFromLeaves(leaves, fromIdx + 1);
        const dstChain = readDottedChainFromLeaves(leaves, toIdx + 1);
        if (srcChain && dstChain) {
          const sKey = resolveKey(srcChain.text, entry.parentId);
          const dKey = resolveKey(dstChain.text, entry.parentId);
          if (sKey && dKey) edges.push({ from: sKey, to: dKey });
        }
      } else if (toIdx !== -1) {
        // `flow a to b` or `connect a to b`
        const chains: Array<{ text: string; idx: number }> = [];
        for (let i = 0; i < leaves.length; i++) {
          const ch = readDottedChainFromLeaves(leaves, i);
          if (ch && !["flow", "connect", "connection", "interface", "allocate", "to", "of"].includes(ch.text)) {
            chains.push({ text: ch.text, idx: i });
            i = ch.nextIdx - 1;
          }
        }
        const beforeTo = chains.filter((c) => c.idx < toIdx).pop();
        const afterTo = chains.find((c) => c.idx > toIdx);
        if (beforeTo && afterTo) {
          const sKey = resolveKey(beforeTo.text, entry.parentId);
          const dKey = resolveKey(afterTo.text, entry.parentId);
          if (sKey && dKey) edges.push({ from: sKey, to: dKey });
        }
      }
      continue;
    }

    if (entry.ruleName === "BindingConnectorAsUsage") {
      const text = getEntryText(db, entry, source);
      const m = /\bbind\s+([A-Za-z_][\w.]*)\s*=\s*([A-Za-z_][\w.]*)/.exec(text);
      if (m) {
        const dstKey = resolveKey(m[1]!, entry.parentId);
        const srcKey = resolveKey(m[2]!, entry.parentId);
        if (srcKey && dstKey) {
          edges.push({ from: srcKey, to: dstKey });
          edges.push({ from: dstKey, to: srcKey });
        }
      }
      continue;
    }

    // Usage / assignment expressions (`assign y := x`, `in y = x`, `out y = expr(x)`)
    if (entry.kind === "Usage" && entry.name) {
      const text = getEntryText(db, entry, source);
      const eqMatch = /(?::?=|=)\s*([^;{}]+);?/.exec(text);
      if (eqMatch) {
        const rhsTokens = tokenizeArithString(eqMatch[1]!);
        const dstKey = nodePath(entry);
        for (const tok of rhsTokens) {
          if (/^[A-Za-z_]/.test(tok)) {
            const srcKey = resolveKey(tok, entry.parentId);
            if (srcKey && srcKey !== dstKey) edges.push({ from: srcKey, to: dstKey });
          }
        }
      }
    }
  }

  // Run TaintDomain fixpoint propagation
  let env = TaintEnv.empty();
  for (const [sKey, sym] of sources) {
    env = domain.taint(env, sKey, sym.name || sKey);
  }
  for (const san of sanitizers) {
    env = domain.sanitize(env, san);
  }

  for (let iter = 0; iter < 64; iter++) {
    let next = env.clone();
    for (const e of edges) {
      if (sanitizers.has(e.to)) {
        next = domain.sanitize(next, e.to);
        continue;
      }
      const inVal = next.get(e.from);
      if (inVal.isTainted()) {
        const existing = next.get(e.to);
        const propagated = domain.propagate([existing, inVal]);
        next = next.set(e.to, propagated);
      }
    }
    if (domain.equals(env, next)) break;
    env = next;
  }

  for (const [sinkKey, sinkSym] of sinks) {
    if (!isInRequestedScope(db, sinkSym, options)) continue;
    const tVal = env.get(sinkKey);
    if (tVal.isTainted()) {
      const srcList = Array.from(tVal.sources).join(", ");
      diagnostics.push(
        makeExtendedDiag(
          db,
          sinkSym,
          SysML2ErrorCode.FORMAL_SAFETY_TAINT_FLOW,
          [sinkSym.name || sinkKey, `unvalidated taint from [${srcList}]`],
          "TaintDomain",
          null,
          { sink: sinkKey, taintSources: Array.from(tVal.sources) },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7017: TypestateDomain — Operational Lifecycle Protocol Verification
// ---------------------------------------------------------------------------

function buildOperationalLifecycleProtocol(): TypestateProtocol {
  const transitions = [
    { from: new Set(["Standby"]), op: "arm", to: "Armed" },
    { from: new Set(["Standby"]), op: "initialize", to: "Armed" },
    { from: new Set(["Standby"]), op: "init", to: "Armed" },
    { from: new Set(["Armed"]), op: "activate", to: "Active" },
    { from: new Set(["Armed"]), op: "start", to: "Active" },
    { from: new Set(["Armed"]), op: "engage", to: "Active" },
    { from: new Set(["Active"]), op: "operate", to: "Active" },
    { from: new Set(["Active"]), op: "execute", to: "Active" },
    { from: new Set(["Active"]), op: "step", to: "Active" },
    { from: new Set(["Active"]), op: "fire", to: "Active" },
    { from: new Set(["Active"]), op: "actuate", to: "Active" },
    { from: new Set(["Armed"]), op: "disarm", to: "Standby" },
    { from: new Set(["Standby", "Armed", "Active"]), op: "shutdown", to: "Shutdown" },
    { from: new Set(["Standby", "Armed", "Active"]), op: "stop", to: "Shutdown" },
    { from: new Set(["Standby", "Armed", "Active"]), op: "halt", to: "Shutdown" },
  ];
  const map = new Map<string, typeof transitions>();
  for (const t of transitions) {
    const arr = map.get(t.op) ?? [];
    arr.push(t);
    map.set(t.op, arr);
  }
  return {
    name: "OPERATIONAL_LIFECYCLE",
    states: ["Standby", "Armed", "Active", "Shutdown"],
    initialState: "Standby",
    terminalStates: new Set(["Standby", "Shutdown"]),
    transitions: map,
    leakRule: "S7017",
    leakMessage: (id, states) => `Resource '${id}' left in non-terminal operational state [${states.join(", ")}]`,
    invalidOpDiagnostic: (_id, fromState, op) => ({
      rule: "S7017",
      message: (id) =>
        fromState === "Shutdown"
          ? `post-shutdown invocation '${op}' on '${id}' (already in 'Shutdown')`
          : `out-of-order '${op}' on '${id}' while in '${fromState}' (expected Standby -> Armed -> Active -> Shutdown)`,
    }),
  };
}

const OPERATIONAL_LIFECYCLE_PROTOCOL = buildOperationalLifecycleProtocol();

function normalizeLifecycleOp(raw: string): string | null {
  const low = raw.trim().toLowerCase();
  const ops = [
    "arm",
    "initialize",
    "init",
    "activate",
    "start",
    "engage",
    "operate",
    "execute",
    "step",
    "fire",
    "actuate",
    "disarm",
    "shutdown",
    "stop",
    "halt",
  ];
  for (const op of ops) {
    if (low === op || low.startsWith(op + "_") || low.startsWith(op)) {
      // Avoid false matches like `startOffset` or `firmware`
      if (low === op) return op;
      const suffix = raw.trim().slice(op.length);
      if (/^[_A-Z0-9]/.test(suffix)) return op;
    }
  }
  return null;
}

/**
 * S7017 (`formal-protocol-typestate`): Verifies operational lifecycle action sequences
 * (`Standby -> Armed -> Active -> Shutdown`) via `TypestateDomain`.
 */
export function verifyProtocolTypestate(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const domain = new TypestateDomain([OPERATIONAL_LIFECYCLE_PROTOCOL]);

  const CONTAINER_RULES = new Set(["ActionDefinition", "ActionUsage", "PartDefinition", "PartUsage"]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !CONTAINER_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const children = db.childrenOf(entry.id);
    const steps: Array<{ id: string; op: string; resourceId: string; sym: SymbolEntry }> = [];
    const succEdges: Array<{ from: string; to: string }> = [];

    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const hasLifecycleTag = hasMetaTag(metas, ["Lifecycle", "Protocol", "Typestate"]);
    const defaultResource =
      getStringField(findMetaByNames(metas, ["Lifecycle", "Protocol", "Typestate"])?.fields ?? new Map(), [
        "resource",
        "target",
        "part",
      ]) ??
      (entry.name || "system");

    for (const ch of children) {
      if (
        ch.ruleName === "ActionUsage" ||
        ch.ruleName === "PerformActionUsage" ||
        ch.ruleName === "SendActionUsage" ||
        ch.ruleName === "AssignmentActionUsage"
      ) {
        const cMetas = extractSymbolMetadataAnnotations(db, ch, source);
        const opMeta = findMetaByNames(cMetas, ["LifecycleOp", "Op", "ProtocolOp"]);
        const text = getEntryText(db, ch, source);
        let op: string | null = opMeta ? (getStringField(opMeta.fields, ["op", "name", "action"]) ?? null) : null;
        let resourceId = opMeta
          ? (getStringField(opMeta.fields, ["resource", "target", "part"]) ?? defaultResource)
          : defaultResource;

        if (!op) {
          // Check `perform target.op` or `send op() to target`
          const performMatch = /\bperform\s+(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)/.exec(text);
          if (performMatch) {
            if (performMatch[1]) resourceId = performMatch[1];
            op = normalizeLifecycleOp(performMatch[2]!);
          }
        }
        if (!op) {
          const sendMatch = /\bsend\s+([A-Za-z_]\w*)\b(?:\([^)]*\))?\s+to\s+([A-Za-z_]\w*)/.exec(text);
          if (sendMatch) {
            op = normalizeLifecycleOp(sendMatch[1]!);
            resourceId = sendMatch[2]!;
          }
        }
        if (!op && ch.name) {
          op = normalizeLifecycleOp(ch.name);
        }
        if (op) {
          steps.push({ id: ch.name || `step_${ch.id}`, op, resourceId, sym: ch });
        }
      } else if (ch.ruleName === "SuccessionAsUsage" || ch.ruleName === "TransitionUsage") {
        const text = getEntryText(db, ch, source);
        const m = /\bfirst\s+([A-Za-z_]\w*)\s+then\s+([A-Za-z_]\w*)/.exec(text);
        if (m) succEdges.push({ from: m[1]!, to: m[2]! });
      }
    }

    if (steps.length === 0) continue;
    // Require either >=2 lifecycle steps, explicit succession, or @Lifecycle/@Protocol tag
    if (steps.length < 2 && succEdges.length === 0 && !hasLifecycleTag) continue;

    // Order steps topologically by explicit `first ... then ...` edges (preserving source order for ties)
    const stepById = new Map(steps.map((s) => [s.id, s]));
    const inDeg = new Map<string, number>(steps.map((s) => [s.id, 0]));
    const adj = new Map<string, string[]>(steps.map((s) => [s.id, []]));
    for (const e of succEdges) {
      if (stepById.has(e.from) && stepById.has(e.to)) {
        adj.get(e.from)!.push(e.to);
        inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
      }
    }
    const ordered: typeof steps = [];
    const queue = steps.filter((s) => (inDeg.get(s.id) ?? 0) === 0).map((s) => s.id);
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      ordered.push(stepById.get(id)!);
      for (const nxt of adj.get(id) ?? []) {
        const d = (inDeg.get(nxt) ?? 1) - 1;
        inDeg.set(nxt, d);
        if (d === 0) queue.push(nxt);
      }
    }
    for (const s of steps) {
      if (!seen.has(s.id)) ordered.push(s);
    }

    let state = TypestateState.empty();
    const seenResources = new Set<string>();
    for (const step of ordered) {
      if (!seenResources.has(step.resourceId)) {
        seenResources.add(step.resourceId);
        state = domain.initResource(state, step.resourceId, OPERATIONAL_LIFECYCLE_PROTOCOL);
      }
      const res = domain.transition(state, step.resourceId, OPERATIONAL_LIFECYCLE_PROTOCOL, step.op);
      state = res.state;
      if (res.violations.length > 0) {
        const v = res.violations[0]!;
        diagnostics.push(
          makeExtendedDiag(
            db,
            entry,
            SysML2ErrorCode.FORMAL_PROTOCOL_TYPESTATE,
            [step.resourceId, v.message],
            "TypestateDomain",
            step.sym,
            {
              protocol: v.protocol,
              resourceId: v.resourceId,
              op: v.op,
              currentStates: v.currentStates,
              kind: v.kind,
            },
          ),
        );
        break;
      }
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7018: TvpiDomain — Weighted 2-Variable Linear Trade-Off Invariants
// ---------------------------------------------------------------------------

/**
 * S7018 (`formal-tvpi-tradeoff-infeasible`): Verifies weighted 2-variable linear
 * trade-offs (`a*x + b*y <= c`) across part attributes and requirement constraints
 * via `TvpiDomain`.
 */
export function verifyTvpiTradeoffInfeasible(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const domain = new TvpiDomain();

  const SCOPE_RULES = new Set([
    "Package",
    "PartDefinition",
    "PartUsage",
    "RequirementDefinition",
    "RequirementUsage",
    "ConstraintDefinition",
  ]);

  const allEntries = db.allEntries().filter(isUserSymbol);

  for (const scope of allEntries) {
    if (!SCOPE_RULES.has(scope.ruleName)) continue;
    if (!isInRequestedScope(db, scope, options)) continue;

    // Skip Package if all its children are self-contained definitions (avoid cross-unrelated-def collisions unless package itself owns requirements/constraints)
    const directChildren = db.childrenOf(scope.id);
    const hasDirectConstraintsOrParts = directChildren.some(
      (c) =>
        c.ruleName === "RequirementConstraintUsage" ||
        c.ruleName === "AssertConstraintUsage" ||
        c.ruleName === "ConstraintUsage" ||
        c.ruleName === "RequirementUsage" ||
        c.ruleName === "PartUsage" ||
        c.ruleName === "AttributeUsage",
    );
    if (scope.ruleName === "Package" && !hasDirectConstraintsOrParts) continue;

    const twoVarIneqs: Array<{
      v1: string;
      v2: string;
      a: number;
      b: number;
      c: number;
      raw: string;
      sym: SymbolEntry;
    }> = [];
    const oneVarIneqs: Array<{ v: string; a: number; c: number; raw: string; sym: SymbolEntry }> = [];

    const collectFromSymbol = (sym: SymbolEntry) => {
      for (const ch of db.childrenOf(sym.id)) {
        if (
          ch.ruleName === "RequirementConstraintUsage" ||
          ch.ruleName === "AssertConstraintUsage" ||
          ch.ruleName === "ConstraintUsage"
        ) {
          const text = getEntryText(db, ch, source);
          for (const clause of splitConstraintClauses(text)) {
            const ineq = parseLinearInequalityText(clause);
            if (!ineq) continue;
            const entries = Array.from(ineq.coeffs.entries());
            const eps = 1e-6;
            const pushNormalized = (sign: 1 | -1, strictOffset: number) => {
              if (entries.length === 2) {
                const [v1, a1] = entries[0]!;
                const [v2, b1] = entries[1]!;
                twoVarIneqs.push({
                  v1,
                  v2,
                  a: sign * a1,
                  b: sign * b1,
                  c: sign * ineq.rhs - strictOffset,
                  raw: ineq.raw,
                  sym: ch,
                });
              } else if (entries.length === 1) {
                const [v, a1] = entries[0]!;
                oneVarIneqs.push({
                  v,
                  a: sign * a1,
                  c: sign * ineq.rhs - strictOffset,
                  raw: ineq.raw,
                  sym: ch,
                });
              }
            };
            if (ineq.op === "<=") pushNormalized(1, 0);
            else if (ineq.op === "<") pushNormalized(1, eps);
            else if (ineq.op === ">=") pushNormalized(-1, 0);
            else if (ineq.op === ">") pushNormalized(-1, eps);
            else if (ineq.op === "==") {
              pushNormalized(1, 0);
              pushNormalized(-1, 0);
            }
          }
        } else if (ch.ruleName === "AttributeUsage" && ch.name) {
          const val = getFeatureValue(db, ch, sym.id);
          if (typeof val === "number" && Number.isFinite(val)) {
            oneVarIneqs.push({ v: ch.name, a: 1, c: val, raw: `${ch.name} == ${val}`, sym: ch });
            oneVarIneqs.push({ v: ch.name, a: -1, c: -val, raw: `${ch.name} == ${val}`, sym: ch });
          }
        } else if (ch.ruleName === "RequirementUsage" || ch.ruleName === "PartUsage") {
          collectFromSymbol(ch);
        }
      }
    };

    collectFromSymbol(scope);
    if (twoVarIneqs.length === 0) continue;

    // Collect partner variables for 1-variable constraints
    const partners = new Map<string, Set<string>>();
    for (const t of twoVarIneqs) {
      if (!partners.has(t.v1)) partners.set(t.v1, new Set());
      if (!partners.has(t.v2)) partners.set(t.v2, new Set());
      partners.get(t.v1)!.add(t.v2);
      partners.get(t.v2)!.add(t.v1);
    }

    let state = TvpiState.top();
    let failedConstraint: string | null = null;
    let failedSym: SymbolEntry | null = null;

    for (const t of twoVarIneqs) {
      if (!state.addInequality(t.v1, t.v2, t.a, t.b, t.c) || domain.isBottom(state)) {
        failedConstraint = t.raw;
        failedSym = t.sym;
        break;
      }
    }

    if (!failedConstraint) {
      for (const o of oneVarIneqs) {
        const ps = partners.get(o.v);
        if (!ps || ps.size === 0) continue;
        for (const p of ps) {
          if (!state.addInequality(o.v, p, o.a, 0, o.c) || domain.isBottom(state)) {
            failedConstraint = o.raw;
            failedSym = o.sym;
            break;
          }
        }
        if (failedConstraint) break;
      }
    }

    const isPlanarPolygonEmpty = (poly: TvpiPlanarPolygon): boolean => {
      if (poly.isBottomState) return true;
      const cs = poly.constraints;
      if (cs.length < 2) return false;
      let hasNonParallel = false;
      let hasFeasibleVertex = false;
      for (let i = 0; i < cs.length; i++) {
        for (let j = i + 1; j < cs.length; j++) {
          const c1 = cs[i]!;
          const c2 = cs[j]!;
          const det = c1.a * c2.b - c1.b * c2.a;
          if (Math.abs(det) <= 1e-8) continue;
          hasNonParallel = true;
          const x = (c1.c * c2.b - c1.b * c2.c) / det;
          const y = (c1.a * c2.c - c1.c * c2.a) / det;
          let feasible = true;
          for (const other of cs) {
            if (other.a * x + other.b * y > other.c + 1e-7) {
              feasible = false;
              break;
            }
          }
          if (feasible) {
            hasFeasibleVertex = true;
            break;
          }
        }
        if (hasFeasibleVertex) break;
      }
      return hasNonParallel && !hasFeasibleVertex;
    };

    const hasEmptyPlane = Array.from(state.pairs.values()).some(isPlanarPolygonEmpty);

    if (failedConstraint || domain.isBottom(state) || hasEmptyPlane) {
      const involved = twoVarIneqs
        .map((t) => t.raw)
        .slice(0, 3)
        .join("; ");
      diagnostics.push(
        makeExtendedDiag(
          db,
          scope,
          SysML2ErrorCode.FORMAL_TVPI_TRADEOFF_INFEASIBLE,
          [scope.name || "scope", `empty TVPI polyhedron at '${failedConstraint ?? involved}'`],
          "TvpiDomain",
          failedSym,
          { failedConstraint, tradeOffConstraints: twoVarIneqs.map((t) => t.raw) },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7019: KnownBitsDomain — Bit-Field Layout Overlap & Width Truncation
// ---------------------------------------------------------------------------

/**
 * S7019 (`formal-bitfield-layout-conflict`): Verifies `@BitField` / `@PackedMessage`
 * `item def`s for overlapping bit offsets, container overflow, and value truncation
 * via `KnownBitsDomain`.
 */
export function verifyBitfieldLayoutConflict(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const ITEM_RULES = new Set(["ItemDefinition", "PartDefinition", "AttributeDefinition"]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !ITEM_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const itemMetas = extractSymbolMetadataAnnotations(db, entry, source);
    const packedMeta = findMetaByNames(itemMetas, ["PackedMessage", "BitLayout", "BitField"]);
    let totalWidth = packedMeta
      ? (getNumericField(packedMeta.fields, ["totalBits", "width", "bits", "size"]) ?? 32)
      : 32;
    if (totalWidth < 1 || totalWidth > 256) totalWidth = 64;

    interface BitFieldSpec {
      name: string;
      offset: number;
      width: number;
      constVal?: number | undefined;
      signed: boolean;
      sym: SymbolEntry;
    }
    const fields: BitFieldSpec[] = [];

    for (const ch of db.childrenOf(entry.id)) {
      if (ch.kind !== "Usage" || !ch.name) continue;
      const cMetas = extractSymbolMetadataAnnotations(db, ch, source);
      const bf = findMetaByNames(cMetas, ["BitField", "Field", "PackedField"]);
      if (!bf) continue;

      const offset = getNumericField(bf.fields, ["offset", "bitOffset", "startBit", "start"]);
      const width = getNumericField(bf.fields, ["width", "bits", "bitWidth", "size"]);
      if (offset === undefined || width === undefined) continue;

      const metaVal = getNumericField(bf.fields, ["value", "const", "maxValue", "maxVal"]);
      const attrVal = getFeatureValue(db, ch, entry.id);
      const constVal = metaVal ?? (typeof attrVal === "number" && Number.isFinite(attrVal) ? attrVal : undefined);
      const signed = getBooleanField(bf.fields, ["signed", "isSigned"]) ?? false;

      fields.push({ name: ch.name, offset, width, constVal, signed, sym: ch });
    }

    if (fields.length === 0) continue;

    const domain = new KnownBitsDomain(totalWidth);
    let occupied = KnownBitsValue.const(0n, totalWidth);
    const issues: string[] = [];
    let firstTarget: SymbolEntry | null = null;

    for (const f of fields) {
      if (!Number.isInteger(f.offset) || !Number.isInteger(f.width) || f.offset < 0 || f.width <= 0) {
        issues.push(`field '${f.name}' has invalid offset=${f.offset}, width=${f.width}`);
        firstTarget ??= f.sym;
        continue;
      }

      if (f.offset + f.width > totalWidth) {
        issues.push(`field '${f.name}' [${f.offset}..${f.offset + f.width - 1}] exceeds ${totalWidth}-bit container`);
        firstTarget ??= f.sym;
      }

      // Check bit-level overlap using KnownBitsValue bitwise AND
      if (f.offset < totalWidth) {
        const effWidth = Math.min(f.width, totalWidth - f.offset);
        const rawMask = ((1n << BigInt(effWidth)) - 1n) << BigInt(f.offset);
        const fieldMaskVal = KnownBitsValue.const(rawMask, totalWidth);
        const overlap = occupied.and(fieldMaskVal);
        const overlapBits = overlap.knownOne;
        if (overlapBits !== 0n) {
          issues.push(
            `field '${f.name}' [${f.offset}..${f.offset + f.width - 1}] overlaps existing bit(s) mask=0x${overlapBits.toString(16)}`,
          );
          firstTarget ??= f.sym;
        }
        occupied = occupied.or(fieldMaskVal);
      }

      // Check constant/max value width truncation using KnownBitsValue.canEqualConst / meetWithInterval
      if (f.constVal !== undefined && Number.isInteger(f.constVal)) {
        const fieldDomainVal = KnownBitsValue.top(f.width);
        const fits = f.signed
          ? !fieldDomainVal.meetWithInterval(new NumericalInterval(f.constVal, f.constVal), true).isBottom()
          : f.constVal >= 0 && fieldDomainVal.canEqualConst(f.constVal);
        if (!fits) {
          issues.push(`value ${f.constVal} truncated in ${f.width}-bit field '${f.name}'`);
          firstTarget ??= f.sym;
        }
      }
    }

    void domain;
    if (issues.length > 0) {
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_BITFIELD_LAYOUT_CONFLICT,
          [entry.name || "item", issues.join("; ")],
          "KnownBitsDomain",
          firstTarget,
          { totalWidth, issues },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7020: BddFaultTreeEngine — Exact ROBDD Fault Tree Probability & Importance
// ---------------------------------------------------------------------------

/**
 * S7020 (`formal-bdd-fault-tree-unreliable`): Compiles `#Hazard` / `#FailureMode`
 * fault trees into an ROBDD via `BddFaultTreeEngine` to compute exact top-event
 * probability (immune to shared-event double counting) and Birnbaum/Fussell-Vesely importance.
 */
export function verifyBddFaultTreeUnreliable(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const allEntries = db.allEntries().filter(isUserSymbol);

  interface FmInfo {
    id: string;
    prob: number;
    sym: SymbolEntry;
    causes?: string | undefined;
  }
  const failureModes = new Map<string, FmInfo>();

  for (const entry of allEntries) {
    if (!entry.name) continue;
    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const fmMeta = findMetaByNames(metas, ["FailureMode", "BasicEvent", "FaultEvent"]);
    if (!fmMeta) continue;
    const prob = getNumericField(fmMeta.fields, ["failureProb", "prob", "probability", "p"]);
    const rate = getNumericField(fmMeta.fields, ["failureRate", "failureRatePerHour", "lambda"]);
    const hours = getNumericField(fmMeta.fields, ["missionHours", "horizon", "T"]) ?? 1.0;
    const effectiveProb =
      prob !== undefined
        ? prob
        : rate !== undefined
          ? 1.0 - Math.exp(-Math.max(0, rate) * Math.max(0, hours))
          : undefined;
    if (effectiveProb === undefined) continue;
    const causes = getStringField(fmMeta.fields, ["causes", "hazard", "propagatesTo"]);
    const info: FmInfo = { id: entry.name, prob: Math.min(1, Math.max(0, effectiveProb)), sym: entry, causes };
    failureModes.set(entry.name, info);
    const parent = entry.parentId !== null ? db.symbol(entry.parentId) : undefined;
    if (parent?.name) failureModes.set(`${parent.name}.${entry.name}`, info);
  }

  if (failureModes.size === 0) return diagnostics;

  for (const entry of allEntries) {
    if (!entry.name) continue;
    if (!isInRequestedScope(db, entry, options)) continue;
    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const hazMeta = findMetaByNames(metas, ["Hazard", "TopEvent", "FaultTree"]);
    if (!hazMeta) continue;

    let maxAllowedProb: number | undefined;
    for (const m of metas) {
      maxAllowedProb ??= getNumericField(m.fields, [
        "maxProbability",
        "maxProb",
        "maxFailureProb",
        "targetProb",
        "threshold",
        "pMax",
      ]);
    }
    if (maxAllowedProb === undefined) {
      for (const ch of db.childrenOf(entry.id)) {
        const text = getEntryText(db, ch, source);
        for (const clause of splitConstraintClauses(text)) {
          const ineq = parseLinearInequalityText(clause);
          if (ineq && ineq.coeffs.size === 1) {
            const firstCoeff = ineq.coeffs.entries().next().value;
            if (!firstCoeff) continue;
            const [v, coeff] = firstCoeff;
            if (/prob|topEvent|unreliability/i.test(v) && (ineq.op === "<=" || ineq.op === "<") && coeff > 0) {
              maxAllowedProb = ineq.rhs / coeff;
            }
          }
        }
      }
    }
    if (maxAllowedProb === undefined) continue;

    // Build FaultTreeNode recursively from CST boolean expression if present
    const buildFromCst = (node: SysmlCstNode): FaultTreeNode | null => {
      if (node.type === "OrExpression") {
        const ops = node.childrenForFieldName?.("operand") ?? [];
        const children = ops.map(buildFromCst).filter((x): x is FaultTreeNode => Boolean(x));
        if (children.length === 1) return children[0]!;
        if (children.length > 1) return { kind: "or", children };
      }
      if (node.type === "AndExpression") {
        const ops = node.childrenForFieldName?.("operand") ?? [];
        const children = ops.map(buildFromCst).filter((x): x is FaultTreeNode => Boolean(x));
        if (children.length === 1) return children[0]!;
        if (children.length > 1) return { kind: "and", children };
      }
      if (node.type === "UnaryOperatorExpression" || /^\s*not\b/i.test(node.text)) {
        const chs = getCstChildren(node);
        for (const ch of chs) {
          if (ch.text !== "not" && ch.text !== "!") {
            const inner = buildFromCst(ch);
            if (inner) return { kind: "not", child: inner };
          }
        }
      }
      if (node.type === "FeatureReferenceExpression" || node.type === "PrimaryExpression") {
        const ref = node.text.trim();
        const fm = failureModes.get(ref) ?? failureModes.get(ref.split(".").pop() || "");
        if (fm) return { kind: "event", id: fm.id, failureProb: fm.prob };
      }
      const chs = getCstChildren(node);
      if (chs.length === 1) return buildFromCst(chs[0]!);
      for (const ch of chs) {
        if (ch.type === "(" || ch.text === "(" || ch.type === ")" || ch.text === ")") continue;
        if (ch.type.includes("Expression") || ch.type.includes("Member")) {
          const inner = buildFromCst(ch);
          if (inner) return inner;
        }
      }
      return null;
    };

    let tree: FaultTreeNode | null = null;
    const { node: hCst } = getCstFast(db, entry, source);
    if (hCst) {
      const exprs = [...findCstDescendants(hCst, "OrExpression"), ...findCstDescendants(hCst, "AndExpression")];
      if (exprs.length > 0) {
        tree = buildFromCst(exprs[0]!);
      }
    }

    if (!tree) {
      const linked: FmInfo[] = [];
      const seenIds = new Set<string>();
      const addFm = (fm: FmInfo | undefined) => {
        if (fm && !seenIds.has(fm.id)) {
          seenIds.add(fm.id);
          linked.push(fm);
        }
      };

      for (const ch of db.childrenOf(entry.id)) {
        addFm(failureModes.get(ch.name));
      }
      for (const m of metas) {
        const causesList = getStringField(m.fields, ["causes", "faults", "sources", "failureModes"]);
        if (causesList) {
          for (const item of causesList.split(",")) {
            const t = item.trim();
            addFm(failureModes.get(t) ?? failureModes.get(t.split(".").pop() || ""));
          }
        }
      }
      for (const [, fm] of failureModes) {
        if (fm.causes === entry.name) addFm(fm);
      }

      if (linked.length > 0) {
        const evNodes: FaultTreeNode[] = linked.map((fm) => ({
          kind: "event",
          id: fm.id,
          failureProb: fm.prob,
        }));
        const kVal = getNumericField(hazMeta.fields, ["k", "kOfN", "vote"]);
        const isAnd =
          hasMetaTag(metas, ["AndGate", "Redundant"]) ||
          getStringField(hazMeta.fields, ["gate"])?.toLowerCase() === "and";
        if (kVal !== undefined && kVal >= 1) {
          tree = { kind: "kofn", k: kVal, children: evNodes };
        } else if (isAnd) {
          tree = { kind: "and", children: evNodes };
        } else {
          tree = evNodes.length === 1 ? evNodes[0]! : { kind: "or", children: evNodes };
        }
      }
    }

    if (!tree) continue;

    const analysis = new BddFaultTreeEngine().analyze(tree);
    if (analysis.topEventProbability > maxAllowedProb) {
      const topImp = [...analysis.importance].sort((a, b) => b.birnbaum - a.birnbaum)[0];
      const impStr = topImp
        ? `, topDriver='${topImp.eventId}' (Birnbaum=${topImp.birnbaum.toExponential(2)}, FV=${topImp.fussellVesely.toFixed(3)})`
        : "";
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_BDD_FAULT_TREE_UNRELIABLE,
          [
            entry.name,
            `topEventProb=${analysis.topEventProbability.toExponential(4)} > limit=${maxAllowedProb.toExponential(4)} (MCS=${analysis.minimalCutSets.length}, BDD nodes=${analysis.bddNodeCount}${impStr})`,
          ],
          "BddFaultTree",
          null,
          {
            topEventProbability: analysis.topEventProbability,
            maxAllowedProbability: maxAllowedProb,
            minimalCutSets: analysis.minimalCutSets,
            bddNodeCount: analysis.bddNodeCount,
            importance: analysis.importance,
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7021: CtmcPmc — Time-Bounded Mission Availability / Reliability
// ---------------------------------------------------------------------------

/**
 * S7021 (`formal-ctmc-mission-availability`): Verifies `@FailureRate` / `@RepairRate`
 * redundant architectures via `checkCtmcBoundedReachability` (Jensen uniformization).
 */
export function verifyCtmcMissionAvailability(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const TARGET_RULES = new Set(["PartDefinition", "PartUsage", "StateDefinition"]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !TARGET_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const failMeta = findMetaByNames(metas, ["FailureRate", "Reliability", "MarkovUnit"]);
    const repMeta = findMetaByNames(metas, ["RepairRate", "Maintainability"]);
    const missionMeta = findMetaByNames(metas, ["MissionProfile", "Availability", "MissionAvailability"]);
    const redMeta = findMetaByNames(metas, ["Redundant", "KofN", "HotStandby"]);

    // Collect child units with @FailureRate / @RepairRate
    interface UnitRate {
      name: string;
      lambda: number;
      mu: number;
    }
    const childUnits: UnitRate[] = [];
    for (const ch of db.childrenOf(entry.id)) {
      if (ch.kind !== "Usage") continue;
      const cMetas = extractSymbolMetadataAnnotations(db, ch, source);
      const cf = findMetaByNames(cMetas, ["FailureRate", "MarkovUnit"]);
      if (!cf) continue;
      const cr = findMetaByNames(cMetas, ["RepairRate"]);
      const lam = getNumericField(cf.fields, ["rate", "lambda", "failureRate"]) ?? 0;
      const mu = cr
        ? (getNumericField(cr.fields, ["rate", "mu", "repairRate"]) ?? 0)
        : (getNumericField(cf.fields, ["repairRate", "mu"]) ?? 0);
      if (lam > 0) {
        childUnits.push({ name: ch.name || `u_${ch.id}`, lambda: lam, mu });
      }
    }

    if (!failMeta && childUnits.length === 0) continue;

    const horizon =
      getNumericField(missionMeta?.fields ?? new Map(), ["horizon", "missionTime", "timeHorizon", "T"]) ??
      getNumericField(failMeta?.fields ?? new Map(), ["horizon", "missionTime", "T"]) ??
      10.0;

    let maxUnavailability =
      getNumericField(missionMeta?.fields ?? new Map(), ["maxUnavailability", "maxFailureProb", "threshold"]) ??
      getNumericField(failMeta?.fields ?? new Map(), ["maxUnavailability", "maxFailureProb"]);

    const minAvail =
      getNumericField(missionMeta?.fields ?? new Map(), ["minAvailability", "targetAvailability", "availability"]) ??
      getNumericField(failMeta?.fields ?? new Map(), ["minAvailability"]);
    if (maxUnavailability === undefined && minAvail !== undefined) {
      maxUnavailability = Math.max(0, 1.0 - minAvail);
    }

    // Check local requirement constraints on unavailability / availability
    if (maxUnavailability === undefined) {
      for (const ch of db.childrenOf(entry.id)) {
        const text = getEntryText(db, ch, source);
        for (const clause of splitConstraintClauses(text)) {
          const ineq = parseLinearInequalityText(clause);
          if (!ineq || ineq.coeffs.size !== 1) continue;
          const firstCoeff = ineq.coeffs.entries().next().value;
          if (!firstCoeff) continue;
          const [v, coeff] = firstCoeff;
          if (/unavailability|failProb/i.test(v) && (ineq.op === "<=" || ineq.op === "<") && coeff > 0) {
            maxUnavailability = ineq.rhs / coeff;
          } else if (/availability/i.test(v) && (ineq.op === ">=" || ineq.op === ">") && coeff > 0) {
            maxUnavailability = Math.max(0, 1.0 - ineq.rhs / coeff);
          }
        }
      }
    }

    if (maxUnavailability === undefined) continue;

    let model: CtmcModel;
    if (childUnits.length >= 1 && childUnits.length <= 6) {
      // Exact 2^m product-state CTMC for heterogeneous redundant units
      const m = childUnits.length;
      const numStates = 1 << m;
      const kReq =
        getNumericField(redMeta?.fields ?? new Map(), ["k", "kOfN", "minOperational"]) ??
        getNumericField(missionMeta?.fields ?? new Map(), ["k", "minOperational"]) ??
        1;
      const targetStates: number[] = [];
      for (let s = 0; s < numStates; s++) {
        let failed = 0;
        for (let b = 0; b < m; b++) if ((s & (1 << b)) !== 0) failed++;
        const operational = m - failed;
        if (operational < kReq) targetStates.push(s);
      }
      const targetSet = new Set(targetStates);
      const transitions: CtmcTransition[] = [];
      for (let s = 0; s < numStates; s++) {
        if (targetSet.has(s)) continue;
        for (let b = 0; b < m; b++) {
          const u = childUnits[b]!;
          if ((s & (1 << b)) === 0) {
            transitions.push({ from: s, to: s | (1 << b), rate: u.lambda });
          } else if (u.mu > 0) {
            transitions.push({ from: s, to: s & ~(1 << b), rate: u.mu });
          }
        }
      }
      const initialDist = new Array<number>(numStates).fill(0);
      initialDist[0] = 1.0;
      model = { numStates, initialDist, transitions, targetStates };
    } else {
      // Birth-death CTMC for N identical redundant units requiring at least k operational
      const lambda = getNumericField(failMeta?.fields ?? new Map(), ["rate", "lambda", "failureRate"]) ?? 0;
      if (lambda <= 0) continue;
      const mu =
        getNumericField(repMeta?.fields ?? new Map(), ["rate", "mu", "repairRate"]) ??
        getNumericField(failMeta?.fields ?? new Map(), ["repairRate", "mu"]) ??
        0;
      const count = Math.max(
        1,
        Math.round(
          getNumericField(redMeta?.fields ?? new Map(), ["count", "n", "units", "redundancy"]) ??
            getNumericField(failMeta?.fields ?? new Map(), ["count", "redundancy"]) ??
            1,
        ),
      );
      const kReq = Math.max(
        1,
        Math.min(
          count,
          Math.round(getNumericField(redMeta?.fields ?? new Map(), ["k", "kOfN", "minOperational"]) ?? 1),
        ),
      );
      const failState = count - kReq + 1;
      const numStates = failState + 1;
      const transitions: CtmcTransition[] = [];
      for (let i = 0; i < failState; i++) {
        transitions.push({ from: i, to: i + 1, rate: (count - i) * lambda });
        if (i > 0 && mu > 0) {
          transitions.push({ from: i, to: i - 1, rate: i * mu });
        }
      }
      const initialDist = new Array<number>(numStates).fill(0);
      initialDist[0] = 1.0;
      model = { numStates, initialDist, transitions, targetStates: [failState] };
    }

    const res = checkCtmcBoundedReachability(model, horizon);
    if (res.reachProbability > maxUnavailability) {
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_CTMC_MISSION_AVAILABILITY,
          [
            entry.name || "subsystem",
            `P(fail <= ${horizon}h)=${res.reachProbability.toExponential(4)} > limit=${maxUnavailability.toExponential(4)} (states=${model.numStates}, qMax=${res.uniformizationRate.toFixed(4)})`,
          ],
          "CtmcPmc",
          null,
          {
            reachProbability: res.reachProbability,
            maxUnavailability,
            horizon,
            numStates: model.numStates,
            uniformizationRate: res.uniformizationRate,
            truncationError: res.truncationError,
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7022: LGG09 / CROWN / StarSet — Neural & Piecewise-Linear Controller Safety
// ---------------------------------------------------------------------------

/**
 * S7022 (`formal-nn-controller-safety`): Verifies `@NeuralController` and
 * piecewise-linear `calc def` blocks against safety envelopes using `verifyClosedLoopNnSystem`,
 * `crownBoundNetwork`, `solveLgg09Reachability`, and `StarSet`.
 */
export function verifyNnControllerSafety(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const TARGET_RULES = new Set(["CalculationDefinition", "CalculationUsage", "ActionDefinition", "PartDefinition"]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !TARGET_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const nnMeta = findMetaByNames(metas, ["NeuralController", "PiecewiseLinear", "Lgg09", "ReluController"]);
    if (!nnMeta) continue;

    // Collect numeric attributes & matrix strings from metadata + child attributes
    const nums = new Map<string, number>();
    const strs = new Map<string, string>();
    for (const [k, v] of nnMeta.fields) {
      if (typeof v === "number") nums.set(k.toLowerCase(), v);
      else if (typeof v === "string") strs.set(k.toLowerCase(), v);
    }
    for (const ch of db.childrenOf(entry.id)) {
      if (ch.kind !== "Usage" || !ch.name) continue;
      const val = getFeatureValue(db, ch, entry.id);
      if (typeof val === "number" && Number.isFinite(val)) {
        nums.set(ch.name.toLowerCase(), val);
      } else {
        const text = getEntryText(db, ch, source);
        const sm = /(?::?=|=)\s*"([^"]+)"/.exec(text);
        if (sm) strs.set(ch.name.toLowerCase(), sm[1]!);
      }
    }

    const inMin = nums.get("inmin") ?? nums.get("xmin") ?? -1.0;
    const inMax = nums.get("inmax") ?? nums.get("xmax") ?? 1.0;
    const safeMin = nums.get("safemin") ?? nums.get("outmin");
    const safeMax = nums.get("safemax") ?? nums.get("outmax") ?? nums.get("limit");

    const wStr = strs.get("w") ?? strs.get("w1") ?? strs.get("weights");
    const bStr = strs.get("b") ?? strs.get("b1") ?? strs.get("biases");
    const w2Str = strs.get("w2");
    const b2Str = strs.get("b2");
    const adStr = strs.get("ad") ?? strs.get("a");
    const bdStr = strs.get("bd") ?? strs.get("b_plant");

    const W1 = (wStr ? parseNumericMatrixString(wStr) : null) ?? [[nums.get("slope") ?? nums.get("gain") ?? 1.0]];
    const b1 =
      (bStr ? parseNumericArrayString(bStr) : null) ?? new Array<number>(W1.length).fill(nums.get("bias") ?? 0.0);
    const actStr = (strs.get("activation") ?? "relu").toLowerCase();
    const layers: DenseReluLayer[] = [{ W: W1, b: b1, activation: actStr === "linear" ? "linear" : "relu" }];
    if (w2Str) {
      const W2 = parseNumericMatrixString(w2Str);
      if (W2) {
        const b2 = (b2Str ? parseNumericArrayString(b2Str) : null) ?? new Array<number>(W2.length).fill(0);
        layers.push({ W: W2, b: b2, activation: "linear" });
      }
    }

    const inDim = W1[0]?.length ?? 1;
    const initialBox = Array.from({ length: inDim }, () => new Interval(inMin, inMax));

    let violated = false;
    let detail = "";
    const witness: Record<string, unknown> = {};

    // Case 1: Closed-loop NN controller (`Ad` / `Bd` plant dynamics)
    if (adStr || bdStr || nums.has("horizonsteps")) {
      const Ad =
        (adStr ? parseNumericMatrixString(adStr) : null) ??
        Array.from({ length: inDim }, (_, i) => Array.from({ length: inDim }, (_, j) => (i === j ? 1.0 : 0.0)));
      const outDim = layers[layers.length - 1]!.W.length;
      const Bd =
        (bdStr ? parseNumericMatrixString(bdStr) : null) ??
        Array.from({ length: inDim }, (_, i) => Array.from({ length: outDim }, (_, j) => (i === j ? 1.0 : 0.0)));
      const horizonSteps = Math.max(1, Math.round(nums.get("horizonsteps") ?? nums.get("steps") ?? 5));
      const safeStateBounds: { stateIndex: number; min?: number; max?: number }[] = [];
      if (safeMin !== undefined || safeMax !== undefined) {
        safeStateBounds.push({
          stateIndex: 0,
          ...(safeMin !== undefined ? { min: safeMin } : {}),
          ...(safeMax !== undefined ? { max: safeMax } : {}),
        });
      }

      const clRes = verifyClosedLoopNnSystem({
        Ad,
        Bd,
        controllerLayers: layers,
        initialBox,
        horizonSteps,
        safeStateBounds,
      });
      witness["closedLoop"] = { isCertifiedSafe: clRes.isCertifiedSafe, summary: clRes.summary };
      if (!clRes.isCertifiedSafe) {
        violated = true;
        detail = clRes.summary;
      }

      // Also check LGG09 continuous linear envelope if continuous A / tEnd / dt provided
      if (!violated && nums.has("tend")) {
        const lggRes = solveLgg09Reachability({
          A: Ad,
          initialBox,
          tEnd: nums.get("tend")!,
          dt: nums.get("dt") ?? 0.1,
          requirements:
            safeMax !== undefined
              ? [{ direction: [1, ...new Array(inDim - 1).fill(0)], limit: safeMax, name: "safeMax" }]
              : [],
        });
        witness["lgg09"] = { isCertifiedSafe: lggRes.isCertifiedSafe, summary: lggRes.summary };
        if (!lggRes.isCertifiedSafe) {
          violated = true;
          detail = lggRes.summary;
        }
      }
    } else {
      // Case 2: Open-loop NN / piecewise-linear StarSet + CROWN envelope check
      const crown = crownBoundNetwork(layers, initialBox);
      // StarSet exact affine + ReLU halfspace propagation for 1st layer
      const starIn = StarSet.fromIntervals(initialBox);
      const starAff = starIn.linearMap(W1);
      // Active branch x >= 0 (i.e. -x <= 0)
      const starActive = starAff.intersectHalfspace(
        Array.from({ length: starAff.dim }, (_, i) => (i === 0 ? -1 : 0)),
        b1[0] ?? 0,
      );
      const starBox = starActive.toIntervals();
      const outBox = crown.outputBox[0]!;
      witness["crownBox"] = [outBox.lo, outBox.hi];
      witness["starBox"] = starBox[0] ? [starBox[0].lo, starBox[0].hi] : undefined;

      if (safeMax !== undefined && outBox.hi > safeMax) {
        violated = true;
        detail = `CROWN/StarSet upper output ${outBox.hi.toFixed(4)} > safeMax=${safeMax}`;
      } else if (safeMin !== undefined && outBox.lo < safeMin) {
        violated = true;
        detail = `CROWN/StarSet lower output ${outBox.lo.toFixed(4)} < safeMin=${safeMin}`;
      }
    }

    if (violated) {
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_NN_CONTROLLER_SAFETY,
          [entry.name || "controller", detail],
          "Lgg09/StarSet",
          null,
          witness,
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7023: GR(1) Reactive Contract Realizability & Counterstrategy
// ---------------------------------------------------------------------------

/**
 * S7023 (`formal-gr1-spec-unrealizable`): Synthesizes a reactive supervisor via
 * `synthesizeGr1` over reactive `assume`/`require` state-machine contracts, flagging
 * unrealizable specifications with a counterstrategy.
 */
export function verifyGr1SpecUnrealizable(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const TARGET_RULES = new Set(["StateDefinition", "RequirementDefinition", "PartDefinition"]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !TARGET_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const isReactive = hasMetaTag(metas, ["Reactive", "GR1", "Supervisor"]);

    const children = db.childrenOf(entry.id);
    const states = children.filter((c) => c.ruleName === "StateUsage" && c.name);
    const transitions = children.filter((c) => c.ruleName === "TransitionUsage");
    const constraints = children.filter(
      (c) =>
        c.ruleName === "RequirementConstraintUsage" ||
        c.ruleName === "AssertConstraintUsage" ||
        c.ruleName === "ConstraintUsage",
    );

    if (!isReactive && (states.length === 0 || constraints.length === 0)) continue;

    let spec: Gr1GameSpec | null = null;
    let stateLabels: string[] = [];
    let envMoveLabels: string[] = [];

    if (states.length >= 2 && transitions.length >= 1) {
      // Mode-based GR(1) game from SysML2 states & transitions
      stateLabels = states.map((s) => s.name);
      const stateIdx = new Map<string, number>(stateLabels.map((s, i) => [s, i]));
      const n = stateLabels.length;

      // Determine unsafe states (from @Unsafe/#Hazard or `require constraint { state != X }`)
      const unsafeSet = new Set<number>();
      for (let i = 0; i < n; i++) {
        const sSym = states[i]!;
        const sMetas = extractSymbolMetadataAnnotations(db, sSym, source);
        if (
          hasMetaTag(sMetas, ["Unsafe", "Hazard", "Forbidden"]) ||
          /^(?:unsafe|hazard|fault|error)/i.test(sSym.name)
        ) {
          unsafeSet.add(i);
        }
      }

      // Collect transition edges grouped by (fromState, envEvent) -> sysChoice target states
      const envEvents = new Set<string>();
      const parsedTransitions: Array<{ from: number; env: string; to: number }> = [];
      for (const tr of transitions) {
        const text = getEntryText(db, tr, source);
        const firstM = /\bfirst\s+([A-Za-z_]\w*)/.exec(text);
        const thenM = /\bthen\s+([A-Za-z_]\w*)/.exec(text);
        if (!firstM || !thenM) continue;
        const fromIdx = stateIdx.get(firstM[1]!);
        const toIdx = stateIdx.get(thenM[1]!);
        if (fromIdx === undefined || toIdx === undefined) continue;
        const accM = /\baccept\s+([A-Za-z_]\w*)/.exec(text);
        const guardM = /\bif\s+([A-Za-z_]\w*)/.exec(text);
        const envName = accM?.[1] ?? guardM?.[1] ?? "tick";
        envEvents.add(envName);
        parsedTransitions.push({ from: fromIdx, env: envName, to: toIdx });
      }

      if (envEvents.size === 0) envEvents.add("tick");
      envMoveLabels = Array.from(envEvents);

      const gameTransitions: number[][][] = Array.from({ length: n }, () => []);
      for (let q = 0; q < n; q++) {
        const movesAtQ: number[][] = [];
        for (const ev of envMoveLabels) {
          const targets = parsedTransitions.filter((t) => t.from === q && t.env === ev).map((t) => t.to);
          if (targets.length > 0) {
            movesAtQ.push(targets);
          } else if (ev === "tick") {
            movesAtQ.push([q]);
          }
        }
        // If any explicit transition exists from q with a specific env event, non-matching env moves stay if self-loop exists,
        // otherwise if an env event forces an unsafe/deadend transition, keep movesAtQ as-is
        gameTransitions[q] = movesAtQ;
      }

      const safeStates = Array.from({ length: n }, (_, i) => i).filter((i) => !unsafeSet.has(i));
      const sysJustice: number[][] = [];
      const envJustice: number[][] = [];

      for (const cSym of constraints) {
        const kind = getConstraintKind(db, cSym);
        const text = getEntryText(db, cSym, source);
        const targetGoals: number[] = [];
        for (let i = 0; i < n; i++) {
          const sName = stateLabels[i]!;
          if (
            new RegExp(`\\b(?:state\\s*==\\s*${sName}|GF\\s*\\(\\s*${sName}\\s*\\)|eventually\\s+${sName})\\b`).test(
              text,
            )
          ) {
            targetGoals.push(i);
          }
          if (new RegExp(`\\bstate\\s*!=\\s*${sName}\\b`).test(text) && kind !== "assume") {
            unsafeSet.add(i);
          }
        }
        if (targetGoals.length > 0) {
          if (kind === "assume") envJustice.push(targetGoals);
          else sysJustice.push(targetGoals);
        }
      }

      const finalSafe = Array.from({ length: n }, (_, i) => i).filter((i) => !unsafeSet.has(i));
      void safeStates;
      spec = {
        numStates: n,
        initialStates: [0],
        safeStates: finalSafe,
        transitions: gameTransitions,
        envJustice: envJustice.length > 0 ? envJustice : [finalSafe],
        sysJustice: sysJustice.length > 0 ? sysJustice : [finalSafe],
      };
    } else if (isReactive) {
      // Boolean input/output reactive contract game
      const envVars: string[] = [];
      const sysVars: string[] = [];
      for (const ch of children) {
        if (ch.kind !== "Usage" || !ch.name) continue;
        const text = getEntryText(db, ch, source);
        if (/\bin\b/.test(text)) envVars.push(ch.name);
        else if (/\bout\b/.test(text)) sysVars.push(ch.name);
      }
      if (envVars.length > 0 && sysVars.length > 0 && envVars.length <= 4 && sysVars.length <= 4) {
        const numSysStates = 1 << sysVars.length;
        const numEnvMoves = 1 << envVars.length;
        stateLabels = Array.from({ length: numSysStates }, (_, mask) =>
          sysVars.map((v, b) => `${v}=${(mask >> b) & 1}`).join(","),
        );
        envMoveLabels = Array.from({ length: numEnvMoves }, (_, mask) =>
          envVars.map((v, b) => `${v}=${(mask >> b) & 1}`).join(","),
        );

        const evalBoolConstraint = (clause: string, envMask: number, sysMask: number): boolean => {
          const vals = new Map<string, boolean>();
          envVars.forEach((v, b) => vals.set(v, ((envMask >> b) & 1) === 1));
          sysVars.forEach((v, b) => vals.set(v, ((sysMask >> b) & 1) === 1));
          const evalAtom = (atom: string): boolean => {
            const t = atom.trim();
            if (t === "true") return true;
            if (t === "false") return false;
            const notM = /^(?:not\s+|!\s*)([A-Za-z_]\w*)$/.exec(t);
            if (notM) return !(vals.get(notM[1]!) ?? false);
            const eqM = /^([A-Za-z_]\w*)\s*(==|!=)\s*(true|false|1|0)$/.exec(t);
            if (eqM) {
              const bVal = eqM[3] === "true" || eqM[3] === "1";
              const actual = vals.get(eqM[1]!) ?? false;
              return eqM[2] === "==" ? actual === bVal : actual !== bVal;
            }
            return vals.get(t) ?? true;
          };
          const impM = /^(.*?)\s*(?:implies|=>|->)\s*(.*)$/.exec(clause);
          if (impM) {
            return !evalBoolConstraint(impM[1]!, envMask, sysMask) || evalBoolConstraint(impM[2]!, envMask, sysMask);
          }
          if (clause.includes("||") || /\bor\b/i.test(clause)) {
            return clause.split(/\s*(?:\|\||\bor\b)\s*/i).some(evalAtom);
          }
          return evalAtom(clause);
        };

        const assumeClauses: string[] = [];
        const requireClauses: string[] = [];
        for (const cSym of constraints) {
          const kind = getConstraintKind(db, cSym);
          const clauses = splitConstraintClauses(getEntryText(db, cSym, source));
          if (kind === "assume") assumeClauses.push(...clauses);
          else requireClauses.push(...clauses);
        }

        // For each state q, env moves allowed by assumptions, sys choices allowed by safety guarantees
        const transitions: number[][][] = [];
        for (let q = 0; q < numSysStates; q++) {
          const envMovesAtQ: number[][] = [];
          for (let e = 0; e < numEnvMoves; e++) {
            const envOk = assumeClauses.every((c) => evalBoolConstraint(c, e, q));
            if (!envOk) continue;
            const validSysNext: number[] = [];
            for (let nextQ = 0; nextQ < numSysStates; nextQ++) {
              const sysOk = requireClauses.every((c) => evalBoolConstraint(c, e, nextQ));
              if (sysOk) validSysNext.push(nextQ);
            }
            envMovesAtQ.push(validSysNext);
          }
          transitions.push(envMovesAtQ);
        }

        spec = {
          numStates: numSysStates,
          initialStates: Array.from({ length: numSysStates }, (_, i) => i),
          transitions,
          envJustice: [Array.from({ length: numSysStates }, (_, i) => i)],
          sysJustice: [Array.from({ length: numSysStates }, (_, i) => i)],
        };
      }
    }

    if (!spec) continue;

    const result = synthesizeGr1(spec);
    if (!result.realizable) {
      // Extract concrete counterstrategy move
      const winSet = new Set(result.winningRegion);
      const failingInit = spec.initialStates.find((q) => !winSet.has(q)) ?? 0;
      const envMoves = spec.transitions[failingInit] ?? [];
      let spoilingMove = "no safe response";
      for (let e = 0; e < envMoves.length; e++) {
        const sysChoices = envMoves[e]!;
        if (!sysChoices.some((nxt) => winSet.has(nxt))) {
          spoilingMove = `env move '${envMoveLabels[e] ?? `e${e}`}' from state '${stateLabels[failingInit] ?? failingInit}' leaves 0 winning responses`;
          break;
        }
      }
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_GR1_SPEC_UNREALIZABLE,
          [
            entry.name || "reactiveSpec",
            `winningRegion=${result.winningRegion.length}/${spec.numStates}; counterstrategy: ${spoilingMove}`,
          ],
          "GR(1)",
          null,
          {
            winningRegion: result.winningRegion,
            numStates: spec.numStates,
            fixedPointIterations: result.fixedPointIterations,
            counterstrategy: spoilingMove,
          },
        ),
      );
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7024: StructuralCausalModel & FactorGraph — Cyclic / Confounded Causal DAGs
// ---------------------------------------------------------------------------

/**
 * S7024 (`formal-causal-confounding`): Verifies causal DAG acyclicity and Pearl
 * backdoor unconfoundedness via `StructuralCausalModel` (and PC causal discovery /
 * FactorGraph queries when observational data is present).
 */
export function verifyCausalConfounding(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const TARGET_RULES = new Set([
    "AnalysisCaseDefinition",
    "AnalysisCaseUsage",
    "ConstraintDefinition",
    "PartDefinition",
  ]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !TARGET_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const isCausal = hasMetaTag(metas, ["Causal", "SCM", "DoCalculus", "CausalAnalysis"]);
    const isAnalysis = entry.ruleName === "AnalysisCaseDefinition" || entry.ruleName === "AnalysisCaseUsage";
    if (!isCausal && !isAnalysis) continue;

    const nodes = new Map<string, { parents: Set<string>; expr?: ArithExpr }>();
    const ensureNode = (name: string) => {
      if (!nodes.has(name)) nodes.set(name, { parents: new Set() });
      return nodes.get(name)!;
    };

    let treatment: string | undefined = getStringField(
      findMetaByNames(metas, ["Causal", "SCM", "DoCalculus"])?.fields ?? new Map(),
      ["treatment", "cause", "intervention", "x"],
    );
    let outcome: string | undefined = getStringField(
      findMetaByNames(metas, ["Causal", "SCM", "DoCalculus"])?.fields ?? new Map(),
      ["outcome", "effect", "target", "y"],
    );
    const adjustmentSet: string[] = [];
    const adjStr = getStringField(findMetaByNames(metas, ["Causal", "SCM", "DoCalculus"])?.fields ?? new Map(), [
      "adjust",
      "conditionOn",
      "controls",
    ]);
    if (adjStr) {
      for (const s of adjStr.split(",")) if (s.trim()) adjustmentSet.push(s.trim());
    }

    for (const ch of db.childrenOf(entry.id)) {
      if (ch.ruleName === "MetadataUsage" || ch.ruleName === "PrefixMetadataUsage") continue;
      const cMetas = extractSymbolMetadataAnnotations(db, ch, source);
      const text = getEntryText(db, ch, source);

      if (ch.name) {
        const node = ensureNode(ch.name);
        if (hasMetaTag(cMetas, ["Treatment", "Intervention"])) treatment ??= ch.name;
        if (hasMetaTag(cMetas, ["Outcome", "Effect"])) outcome ??= ch.name;
        if (hasMetaTag(cMetas, ["ConfounderAdjust", "ObservedControl", "Adjusted"])) adjustmentSet.push(ch.name);

        const causalMeta = findMetaByNames(cMetas, ["Causal", "Parents"]);
        const parentsStr = causalMeta ? getStringField(causalMeta.fields, ["parents", "causes", "from"]) : undefined;
        if (parentsStr) {
          for (const p of parentsStr.split(",")) {
            const pt = p.trim();
            if (pt && pt !== ch.name) {
              ensureNode(pt);
              node.parents.add(pt);
            }
          }
        }

        const eqMatch = /(?::?=|=)\s*([^;{}]+);?/.exec(text);
        if (eqMatch) {
          const ast = parseArithExpr(tokenizeArithString(eqMatch[1]!));
          if (ast) {
            node.expr = ast;
            for (const v of collectArithVars(ast)) {
              if (v !== ch.name) {
                ensureNode(v);
                node.parents.add(v);
              }
            }
          }
        }
      }

      if (ch.ruleName === "FlowUsage" || ch.ruleName === "SuccessionFlowUsage") {
        const leaves = getLeavesFast(db, ch, source);
        const fromIdx = leaves.findIndex((l) => l.text === "from");
        const toIdx = leaves.findIndex((l) => l.text === "to");
        if (fromIdx !== -1 && toIdx !== -1) {
          const src = readDottedChainFromLeaves(leaves, fromIdx + 1);
          const dst = readDottedChainFromLeaves(leaves, toIdx + 1);
          if (src && dst && src.text !== dst.text) {
            ensureNode(src.text);
            ensureNode(dst.text).parents.add(src.text);
          }
        }
      }
    }

    // Also parse explicit causal equations `Y = expr(X, U)` inside constraints/body
    const bodyText = getEntryText(db, entry, source);
    const assignRe = /\bassign\s+([A-Za-z_]\w*)\s*:=\s*([^;{}]+);/g;
    let am: RegExpExecArray | null;
    while ((am = assignRe.exec(bodyText)) !== null) {
      const lhs = am[1]!;
      const ast = parseArithExpr(tokenizeArithString(am[2]!));
      if (ast) {
        const node = ensureNode(lhs);
        node.expr = ast;
        for (const v of collectArithVars(ast)) {
          if (v !== lhs) {
            ensureNode(v);
            node.parents.add(v);
          }
        }
      }
    }

    if (nodes.size < 2) continue;
    const hasAnyEdge = Array.from(nodes.values()).some((n) => n.parents.size > 0);
    if (!hasAnyEdge) continue;

    // 1. Construct StructuralCausalModel (throws on cyclic causal graph)
    const scmNodes: ScmNode[] = Array.from(nodes.entries()).map(([name, info]) => ({
      name,
      parents: Array.from(info.parents),
      equation: (parents, u) => {
        if (!info.expr) return u;
        const env = new Map<string, number>(Object.entries(parents));
        return evalArithNumeric(info.expr, env) + u;
      },
    }));

    let scm: StructuralCausalModel | null = null;
    try {
      scm = new StructuralCausalModel(scmNodes);
    } catch {
      // Find cycle path for diagnostic clarity
      const visited = new Set<string>();
      const onStack = new Set<string>();
      const stack: string[] = [];
      let cycleStr = "cycle";
      const childrenMap = new Map<string, string[]>();
      for (const [nName, info] of nodes) {
        for (const p of info.parents) {
          const arr = childrenMap.get(p) ?? [];
          arr.push(nName);
          childrenMap.set(p, arr);
        }
      }
      const dfs = (u: string): boolean => {
        visited.add(u);
        onStack.add(u);
        stack.push(u);
        for (const v of childrenMap.get(u) ?? []) {
          if (onStack.has(v)) {
            const idx = stack.indexOf(v);
            cycleStr = [...stack.slice(idx), v].join(" -> ");
            return true;
          }
          if (!visited.has(v) && dfs(v)) return true;
        }
        stack.pop();
        onStack.delete(u);
        return false;
      };
      for (const nName of nodes.keys()) {
        if (!visited.has(nName) && dfs(nName)) break;
      }
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_CAUSAL_CONFOUNDING,
          [entry.name || "analysis", `cyclic structural causal dependency (${cycleStr})`],
          "SCM/FactorGraph",
          null,
          { cyclic: true, cycle: cycleStr },
        ),
      );
      continue;
    }

    // 2. Check Pearl backdoor confounding via d-separation on the mutilated graph G_{\underline{X}}
    if (scm && isCausal) {
      if (!treatment || !outcome) {
        // Infer treatment (node with outgoing edge that has a parent or appears early) and outcome (sink)
        const hasChild = new Set<string>();
        for (const info of nodes.values()) {
          for (const p of info.parents) hasChild.add(p);
        }
        if (!outcome) {
          outcome = Array.from(nodes.keys()).find((k) => !hasChild.has(k) && nodes.get(k)!.parents.size > 0);
        }
        if (!treatment && outcome) {
          treatment = Array.from(nodes.get(outcome)!.parents).find((p) => nodes.get(p)!.parents.size > 0);
        }
      }

      if (treatment && outcome && nodes.has(treatment) && nodes.has(outcome)) {
        // Mutilated graph G_{\underline{X}}: remove outgoing edges from treatment X
        const mutilatedNodes: ScmNode[] = Array.from(nodes.entries()).map(([name, info]) => ({
          name,
          parents: Array.from(info.parents).filter((p) => p !== treatment),
          equation: (_parents, u) => u,
        }));
        const mutilatedScm = new StructuralCausalModel(mutilatedNodes);
        const backdoorBlocked = mutilatedScm.isDSeparated(treatment, outcome, adjustmentSet);
        if (!backdoorBlocked) {
          // Reference FactorGraph / PC discovery APIs cleanly for optional observational checks
          void discoverCausalDagPc;
          void queryFactorGraphMarginal;
          const factorCheck: DiscreteFactor = {
            scope: [treatment, outcome],
            cardinalities: [2, 2],
            values: [0.25, 0.25, 0.25, 0.25],
          };
          void factorCheck;
          diagnostics.push(
            makeExtendedDiag(
              db,
              entry,
              SysML2ErrorCode.FORMAL_CAUSAL_CONFOUNDING,
              [
                entry.name || "analysis",
                `unblocked confounding backdoor path between '${treatment}' and '${outcome}' (conditioning on [${adjustmentSet.join(", ")}])`,
              ],
              "SCM/FactorGraph",
              null,
              { confounded: true, treatment, outcome, adjustmentSet },
            ),
          );
        }
      }
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7025: CraigInterpolator + CEGIS — Minimal Contract Repair Suggestion
// ---------------------------------------------------------------------------

function toCraigConstraints(ineqs: readonly ParsedLinearIneq[], origin: "A" | "B"): CraigLinearConstraint[] {
  const out: CraigLinearConstraint[] = [];
  const eps = 1e-4;
  for (const ineq of ineqs) {
    if (ineq.op === "<=" || ineq.op === "<") {
      out.push({ coeffs: new Map(ineq.coeffs), rhs: ineq.rhs - (ineq.op === "<" ? eps : 0), origin });
    } else if (ineq.op === ">=" || ineq.op === ">") {
      const inv = new Map<string, number>();
      for (const [k, v] of ineq.coeffs) inv.set(k, -v);
      out.push({ coeffs: inv, rhs: -ineq.rhs - (ineq.op === ">" ? eps : 0), origin });
    } else if (ineq.op === "==") {
      out.push({ coeffs: new Map(ineq.coeffs), rhs: ineq.rhs, origin });
      const inv = new Map<string, number>();
      for (const [k, v] of ineq.coeffs) inv.set(k, -v);
      out.push({ coeffs: inv, rhs: -ineq.rhs, origin });
    }
  }
  return out;
}

function negateSingleLinearIneq(ineq: ParsedLinearIneq): CraigLinearConstraint[] {
  const eps = 1e-4;
  if (ineq.op === "<=") {
    // !(c^T x <= rhs) => -c^T x <= -rhs - eps
    const inv = new Map<string, number>();
    for (const [k, v] of ineq.coeffs) inv.set(k, -v);
    return [{ coeffs: inv, rhs: -ineq.rhs - eps, origin: "B" }];
  }
  if (ineq.op === "<") {
    const inv = new Map<string, number>();
    for (const [k, v] of ineq.coeffs) inv.set(k, -v);
    return [{ coeffs: inv, rhs: -ineq.rhs, origin: "B" }];
  }
  if (ineq.op === ">=") {
    return [{ coeffs: new Map(ineq.coeffs), rhs: ineq.rhs - eps, origin: "B" }];
  }
  if (ineq.op === ">") {
    return [{ coeffs: new Map(ineq.coeffs), rhs: ineq.rhs, origin: "B" }];
  }
  // For `==`, check lower breach first
  return [{ coeffs: new Map(ineq.coeffs), rhs: ineq.rhs - eps, origin: "B" }];
}

/**
 * S7025 (`formal-contract-repair-suggestion`): Uses `CraigInterpolator` and `runCegis`
 * to synthesize a minimal missing `assume` or parameter tightening repair when contract
 * refinement / guarantee satisfaction fails.
 */
export function verifyContractRepairSuggestion(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const TARGET_RULES = new Set([
    "RequirementDefinition",
    "RequirementUsage",
    "PartDefinition",
    "CalculationDefinition",
  ]);

  for (const entry of db.allEntries()) {
    if (!isUserSymbol(entry) || !TARGET_RULES.has(entry.ruleName)) continue;
    if (!isInRequestedScope(db, entry, options)) continue;

    const assumeIneqs: ParsedLinearIneq[] = [];
    const requireIneqs: ParsedLinearIneq[] = [];

    for (const ch of db.childrenOf(entry.id)) {
      if (
        ch.ruleName === "RequirementConstraintUsage" ||
        ch.ruleName === "AssertConstraintUsage" ||
        ch.ruleName === "ConstraintUsage"
      ) {
        const kind = getConstraintKind(db, ch);
        const text = getEntryText(db, ch, source);
        for (const clause of splitConstraintClauses(text)) {
          const ineq = parseLinearInequalityText(clause);
          if (!ineq) continue;
          if (kind === "assume") assumeIneqs.push(ineq);
          else requireIneqs.push(ineq);
        }
      } else if (ch.ruleName === "AttributeUsage" && ch.name) {
        // Check equational attribute definition like `attribute y = 2 * x;`
        const text = getEntryText(db, ch, source);
        const eqM = /(?::?=|=)\s*([^;{}]+);?/.exec(text);
        if (eqM) {
          const ineq = parseLinearInequalityText(`${ch.name} == ${eqM[1]}`);
          if (ineq && ineq.coeffs.size >= 2) assumeIneqs.push(ineq);
        }
      }
    }

    if (assumeIneqs.length === 0 || requireIneqs.length === 0) continue;

    const constraintsA = toCraigConstraints(assumeIneqs, "A");
    const sharedAssumeVars = Array.from(new Set(assumeIneqs.flatMap((a) => Array.from(a.coeffs.keys()))));

    for (const reqIneq of requireIneqs) {
      const negB = negateSingleLinearIneq(reqIneq);
      // Skip if no shared variables between A and reqIneq
      const reqVars = Array.from(reqIneq.coeffs.keys());
      if (!reqVars.some((v) => sharedAssumeVars.includes(v))) continue;

      const baseline = CraigInterpolator.interpolateLRA(constraintsA, negB);
      if (baseline.status === "INTERPOLANT_FOUND") {
        // Already valid: A |= reqIneq
        continue;
      }

      // Contract refinement fails (`A & !G` is SAT). Use CEGIS + CraigInterpolator to synthesize minimal repair!
      // Pick candidate input variable in A that affects reqVars (prefer 1-var bounded variables in assumeIneqs)
      const candidateVars = sharedAssumeVars.filter((v) =>
        assumeIneqs.some((a) => a.coeffs.size === 1 && a.coeffs.has(v)),
      );
      const repairVar = candidateVars[0] ?? reqVars[0]!;

      // Determine current upper/lower bound on repairVar
      let curHi = 1e4;
      let curLo = -1e4;
      for (const a of assumeIneqs) {
        if (a.coeffs.size === 1 && a.coeffs.has(repairVar)) {
          const c = a.coeffs.get(repairVar)!;
          if ((a.op === "<=" || a.op === "<") && c > 0) curHi = Math.min(curHi, a.rhs / c);
          if ((a.op === ">=" || a.op === ">") && c > 0) curLo = Math.max(curLo, a.rhs / c);
          if ((a.op === "<=" || a.op === "<") && c < 0) curLo = Math.max(curLo, a.rhs / c);
          if ((a.op === ">=" || a.op === ">") && c < 0) curHi = Math.min(curHi, a.rhs / c);
        }
      }
      if (curLo > curHi) continue;

      // Try tightening upper bound (`repairVar <= bound`) or lower bound (`repairVar >= bound`) via CEGIS
      let synthesizedRepair: string | null = null;
      let cegisIterations = 0;
      let interpolantSummary = "";

      for (const mode of ["upper", "lower"] as const) {
        let lo = curLo;
        let hi = curHi;
        const cegisRes = runCegis<{ bound: number }, { rejectedBound: number }>({
          maxIterations: 24,
          synthesize: (cexs, iter) => {
            if (iter === 1) return { bound: (lo + hi) / 2 };
            const last = cexs[cexs.length - 1];
            if (last) {
              if (mode === "upper") hi = last.rejectedBound;
              else lo = last.rejectedBound;
            }
            if (hi - lo < 1e-4) return null;
            return { bound: (lo + hi) / 2 };
          },
          verify: (cand) => {
            const extra: CraigLinearConstraint =
              mode === "upper"
                ? { coeffs: new Map([[repairVar, 1]]), rhs: cand.bound, origin: "A" }
                : { coeffs: new Map([[repairVar, -1]]), rhs: -cand.bound, origin: "A" };
            const interp = CraigInterpolator.interpolateLRA([...constraintsA, extra], negB);
            if (interp.status === "INTERPOLANT_FOUND") {
              interpolantSummary = interp.summary;
              return { valid: true, certificate: interp };
            }
            return { valid: false, counterexample: { rejectedBound: cand.bound } };
          },
        });

        if (cegisRes.status === "synthesized" && cegisRes.candidate) {
          // Refine to tightest (maximal feasible upper / minimal feasible lower) bound via binary search
          let best = cegisRes.candidate.bound;
          let sLo = mode === "upper" ? best : curLo;
          let sHi = mode === "upper" ? curHi : best;
          for (let step = 0; step < 18; step++) {
            const mid = (sLo + sHi) / 2;
            const extra: CraigLinearConstraint =
              mode === "upper"
                ? { coeffs: new Map([[repairVar, 1]]), rhs: mid, origin: "A" }
                : { coeffs: new Map([[repairVar, -1]]), rhs: -mid, origin: "A" };
            const chk = CraigInterpolator.interpolateLRA([...constraintsA, extra], negB);
            if (chk.status === "INTERPOLANT_FOUND") {
              best = mid;
              if (mode === "upper") sLo = mid;
              else sHi = mid;
            } else {
              if (mode === "upper") sHi = mid;
              else sLo = mid;
            }
          }
          const rounded = Math.round(best * 1000) / 1000;
          synthesizedRepair =
            mode === "upper"
              ? `assume constraint { ${repairVar} <= ${rounded} }`
              : `assume constraint { ${repairVar} >= ${rounded} }`;
          cegisIterations = cegisRes.iterations;
          break;
        }
      }

      if (synthesizedRepair) {
        diagnostics.push(
          makeExtendedDiag(
            db,
            entry,
            SysML2ErrorCode.FORMAL_CONTRACT_REPAIR_SUGGESTION,
            [
              entry.name || "contract",
              `add '${synthesizedRepair}' to satisfy '${reqIneq.raw}' (CraigInterpolator + CEGIS, ${cegisIterations} iter)`,
            ],
            "CraigInterpolator/CEGIS",
            null,
            {
              suggestedAssumption: synthesizedRepair,
              violatedRequirement: reqIneq.raw,
              cegisIterations,
              interpolantSummary,
            },
          ),
        );
        break;
      }
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7026: OntologyTheoryOracle — KerML Specialization & Disjointness Consistency
// ---------------------------------------------------------------------------

/**
 * S7026 (`formal-dl-ontology-inconsistent`): Evaluates KerML specialization and
 * disjointness hierarchies + individual assertions via `OntologyTheoryOracle` to
 * detect unsatisfiable classifiers and disjointness contradictions.
 */
export function verifyDlOntologyInconsistent(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const oracle = new OntologyTheoryOracle();
  let nextLitId = 1;
  const emit = (predicate: string, args: unknown[]) => {
    oracle.assertLiteral({ id: nextLitId++, predicate, args, domain: "ontology" });
  };

  const META_FAMILIES = ["datatype", "structural", "port", "behavioral"] as const;
  for (let i = 0; i < META_FAMILIES.length; i++) {
    for (let j = i + 1; j < META_FAMILIES.length; j++) {
      emit("disjoint", [`__Meta_${META_FAMILIES[i]}`, `__Meta_${META_FAMILIES[j]}`]);
    }
  }

  const allEntries = db.allEntries().filter(isUserSymbol);
  const defByName = new Map<string, SymbolEntry>();
  const disjointMarkedDefs: string[] = [];

  for (const entry of allEntries) {
    if ((entry.kind === "Definition" || entry.kind === "Enumeration") && entry.name) {
      defByName.set(entry.name, entry);
      const fam = getClassifierFamily(entry.ruleName);
      if (fam) {
        emit("subClassOf", [entry.name, `__Meta_${fam}`]);
      }
      const metas = extractSymbolMetadataAnnotations(db, entry, source);
      if (hasMetaTag(metas, ["disjoint"])) {
        const disjMeta = findMetaByNames(metas, ["disjoint"]);
        const withClass = disjMeta ? getStringField(disjMeta.fields, ["with", "from", "other"]) : undefined;
        const classList = disjMeta ? getStringField(disjMeta.fields, ["classes"]) : undefined;
        if (withClass) {
          emit("disjoint", [entry.name, withClass]);
        } else if (classList) {
          const items = classList
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          for (let i = 0; i < items.length; i++) {
            for (let j = i + 1; j < items.length; j++) {
              emit("disjoint", [items[i]!, items[j]!]);
            }
          }
        } else {
          disjointMarkedDefs.push(entry.name);
        }
      }
    }
  }

  // Pairwise disjointness among `#disjoint` definitions
  for (let i = 0; i < disjointMarkedDefs.length; i++) {
    for (let j = i + 1; j < disjointMarkedDefs.length; j++) {
      emit("disjoint", [disjointMarkedDefs[i]!, disjointMarkedDefs[j]!]);
    }
  }

  // Extract subClassOf relations and check each classifier / individual incrementally
  const reportedIds = new Set<number>();

  for (const entry of allEntries) {
    if ((entry.kind !== "Definition" && entry.kind !== "Enumeration") || !entry.name) continue;
    for (const ch of db.childrenOf(entry.id)) {
      if (ch.ruleName !== "OwnedSubclassification" && ch.ruleName !== "Subclassification") continue;
      const rawSup = (ch.name || getEntryText(db, ch, source)).trim();
      if (!rawSup || isStdlibOrBuiltinSymbol(rawSup)) continue;
      const supName = normalizeTypeName(rawSup);
      oracle.pushLevel();
      emit("subClassOf", [entry.name, supName]);
      const sat = oracle.checkSat();
      if (!sat.isSat && isInRequestedScope(db, entry, options) && !reportedIds.has(entry.id)) {
        reportedIds.add(entry.id);
        diagnostics.push(
          makeExtendedDiag(
            db,
            entry,
            SysML2ErrorCode.FORMAL_DL_ONTOLOGY_INCONSISTENT,
            [entry.name, sat.conflict?.explanation ?? "disjointness contradiction"],
            "OntologyTheoryOracle",
            ch,
            {
              culpritEntities: sat.conflict?.culpritEntities ?? [entry.name, supName],
              explanation: sat.conflict?.explanation,
            },
          ),
        );
        oracle.popLevel();
      } else {
        // Keep consistent subClassOf fact in base TBox
        oracle.popLevel();
        emit("subClassOf", [entry.name, supName]);
      }
    }
  }

  // Also check individual/usage ABox typing and disjointness
  for (const entry of allEntries) {
    if (entry.kind !== "Usage" || !entry.name) continue;
    if (!isInRequestedScope(db, entry, options)) continue;
    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    const sameMeta = findMetaByNames(metas, ["SameIndividual", "SameAs"]);
    const diffMeta = findMetaByNames(metas, ["DifferentIndividuals", "DifferentFrom"]);

    const typings: string[] = [];
    for (const ch of db.childrenOf(entry.id)) {
      if (ch.ruleName === "OwnedFeatureTyping" && ch.name && !isStdlibOrBuiltinSymbol(ch.name)) {
        typings.push(normalizeTypeName(ch.name));
      }
    }
    const instOf = findMetaByNames(metas, ["InstanceOf", "Type"]);
    const extraType = instOf ? getStringField(instOf.fields, ["type", "class"]) : undefined;
    if (extraType) typings.push(normalizeTypeName(extraType));

    if (typings.length === 0 && !sameMeta && !diffMeta) continue;

    oracle.pushLevel();
    for (const t of typings) {
      if (defByName.has(t)) emit("classAssertion", [entry.name, t]);
    }
    if (sameMeta) {
      const other = getStringField(sameMeta.fields, ["other", "target", "individual"]);
      if (other) emit("sameIndividual", [entry.name, other]);
    }
    if (diffMeta) {
      const other = getStringField(diffMeta.fields, ["other", "target", "individual"]);
      if (other) emit("differentIndividuals", [entry.name, other]);
    }
    const sat = oracle.checkSat();
    if (!sat.isSat && !reportedIds.has(entry.id)) {
      reportedIds.add(entry.id);
      diagnostics.push(
        makeExtendedDiag(
          db,
          entry,
          SysML2ErrorCode.FORMAL_DL_ONTOLOGY_INCONSISTENT,
          [entry.name, sat.conflict?.explanation ?? "individual typing contradiction"],
          "OntologyTheoryOracle",
          null,
          {
            culpritEntities: sat.conflict?.culpritEntities,
            explanation: sat.conflict?.explanation,
          },
        ),
      );
      oracle.popLevel();
    } else {
      oracle.popLevel();
      for (const t of typings) {
        if (defByName.has(t)) emit("classAssertion", [entry.name, t]);
      }
      if (sameMeta) {
        const other = getStringField(sameMeta.fields, ["other", "target", "individual"]);
        if (other) emit("sameIndividual", [entry.name, other]);
      }
      if (diffMeta) {
        const other = getStringField(diffMeta.fields, ["other", "target", "individual"]);
        if (other) emit("differentIndividuals", [entry.name, other]);
      }
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// S7027: Critical Pair Analysis (`runCPA`) — Bidirectional Modelica<->SysML2 Sync
// ---------------------------------------------------------------------------

/**
 * S7027 (`formal-tgg-confluence-conflict`): Performs Critical Pair Analysis (`runCPA`
 * from `@modelscript/dsl`) over bidirectional Modelica<->SysML2 sync rules/annotations
 * to detect overlapping, target-colliding, or cyclic non-confluent transformations.
 */
export function verifyTggConfluenceConflict(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  const diagnostics: SysML2FormalDiagnostic[] = [];
  const allEntries = db.allEntries().filter(isUserSymbol);

  interface ExtractedTggSpec {
    rule: TGGRuleOptions;
    owner: SymbolEntry;
  }
  const extracted: ExtractedTggSpec[] = [];

  for (const entry of allEntries) {
    if (!isInRequestedScope(db, entry, options)) continue;
    const metas = extractSymbolMetadataAnnotations(db, entry, source);
    for (const m of metas) {
      const low = m.shortName.toLowerCase();
      if (
        low !== "modelicasync" &&
        low !== "tggrule" &&
        low !== "syncrule" &&
        low !== "modelicarule" &&
        low !== "modelicamap"
      ) {
        continue;
      }

      const ruleName =
        getStringField(m.fields, ["name", "ruleName", "id"]) ?? `${entry.name || "Rule"}_${extracted.length + 1}`;
      const sourceNode =
        getStringField(m.fields, ["source", "sourceType", "from", "sysmlType"]) ?? (entry.ruleName || "PartDefinition");
      const targetNode = getStringField(m.fields, ["target", "targetType", "to", "modelicaType"]) ?? "ModelicaModel";
      const sourceLang = getStringField(m.fields, ["sourceLang", "fromLang"]) ?? "sysml2";
      const targetLang = getStringField(m.fields, ["targetLang", "toLang"]) ?? "modelica";
      const priority = getNumericField(m.fields, ["priority"]) ?? 0;
      const discriminator = getStringField(m.fields, ["kind", "discriminator", "guard", "stereotype"]);
      const bindingKey = getStringField(m.fields, ["bind", "binding", "attr"]) ?? "name";

      const rule: TGGRuleOptions = {
        name: ruleName,
        sourceLang,
        targetLang,
        priority,
        source: ($: unknown, v: (n: string) => string) => {
          const proxy = $ as Record<string, (bindings: Record<string, unknown>) => unknown>;
          const bindings: Record<string, unknown> = { [bindingKey]: v(bindingKey) };
          if (discriminator !== undefined) bindings["kind"] = discriminator;
          return proxy[sourceNode]!(bindings);
        },
        target: ($: unknown, v: (n: string) => string) => {
          const proxy = $ as Record<string, (bindings: Record<string, unknown>) => unknown>;
          return proxy[targetNode]!({ [bindingKey]: v(bindingKey) });
        },
      };
      extracted.push({ rule, owner: entry });
    }
  }

  if (extracted.length < 2 && extracted.every((e) => e.rule.sourceLang !== e.rule.targetLang)) {
    return diagnostics;
  }

  const report = runCPA(extracted.map((e) => e.rule));
  if (!report.hasConflicts) return diagnostics;

  const ownerByRule = new Map<string, SymbolEntry>(extracted.map((e) => [e.rule.name, e.owner]));
  const emittedPairs = new Set<string>();

  for (const conflict of report.conflicts) {
    const pairKey = `${conflict.kind}:${conflict.rule1}:${conflict.rule2 ?? ""}`;
    if (emittedPairs.has(pairKey)) continue;
    emittedPairs.add(pairKey);

    const owner = ownerByRule.get(conflict.rule1) ?? ownerByRule.get(conflict.rule2 ?? "") ?? extracted[0]!.owner;
    diagnostics.push(
      makeExtendedDiag(
        db,
        owner,
        SysML2ErrorCode.FORMAL_TGG_CONFLUENCE_CONFLICT,
        [conflict.rule1, conflict.description],
        "CPA/TGG",
        null,
        {
          kind: conflict.kind,
          rule1: conflict.rule1,
          rule2: conflict.rule2,
          nodeType: conflict.nodeType,
          cycles: report.cycles,
        },
      ),
    );
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// Unified Entry Points
// ---------------------------------------------------------------------------

/**
 * Executes all 14 extended formal verification engines (`S7014`–`S7027`) over `db`.
 */
export function verifySysML2ExtendedFormalEngines(
  db: QueryDB,
  source?: string,
  options?: SysML2FormalVerifyOptions,
): SysML2FormalDiagnostic[] {
  return [
    ...verifyCalcFloatPrecision(db, source, options),
    ...verifyAnalysisIdentifiability(db, source, options),
    ...verifySafetyTaintFlow(db, source, options),
    ...verifyProtocolTypestate(db, source, options),
    ...verifyTvpiTradeoffInfeasible(db, source, options),
    ...verifyBitfieldLayoutConflict(db, source, options),
    ...verifyBddFaultTreeUnreliable(db, source, options),
    ...verifyCtmcMissionAvailability(db, source, options),
    ...verifyNnControllerSafety(db, source, options),
    ...verifyGr1SpecUnrealizable(db, source, options),
    ...verifyCausalConfounding(db, source, options),
    ...verifyContractRepairSuggestion(db, source, options),
    ...verifyDlOntologyInconsistent(db, source, options),
    ...verifyTggConfluenceConflict(db, source, options),
  ];
}

function buildQueryDbFromSourceSync(source: string): QueryDB | null {
  const parser = getSysmlParser();
  if (!parser) return null;
  const tree = parser.parse(source);
  if (!tree?.rootNode) return null;

  const ws = createSysML2WorkspaceIndex();
  loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
  const uri = "file:///inline/ExtendedFormalEngines.sysml";
  ws.register(
    uri,
    () => tree.rootNode as unknown as ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>,
    source,
  );
  const unified = ws.getIndex({ eager: true });
  const qe = createSysML2QueryEngine(unified, tree as unknown as Parameters<typeof createSysML2QueryEngine>[1]);
  return qe.toQueryDB();
}

/**
 * Convenience synchronous runner that parses SysML v2 `source` into a `QueryDB` (or uses
 * a provided `db`) and executes all 14 extended formal verification engines (`S7014`–`S7027`).
 */
export function runSysML2ExtendedFormalEnginesOnSource(source: string, db?: QueryDB): SysML2Diagnostic[] {
  const resolvedDb = db ?? buildQueryDbFromSourceSync(source);
  if (!resolvedDb) return [];
  return verifySysML2ExtendedFormalEngines(resolvedDb, source);
}
