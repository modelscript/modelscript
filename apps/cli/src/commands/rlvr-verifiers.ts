// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-dialect RLVR (Reinforcement Learning with Verifiable Rewards) verifier
 * dispatcher for ModelScript CLI (`msx rlvr`).
 *
 * Supported dialects:
 *   - `modelica` : 4-gate control-synthesis verifier (parse/anti-hack + @modelscript/modelica
 *                  structure check, BLT algebraic loop M6012, hidden RK4 load-step STL,
 *                  ±15% (L, C) zonotope corner sweep).
 *   - `scad`     : 4-gate parametric 3D CAD verifier (anti-hack/zero-volume rejection,
 *                  single-connected-component 2-manifold check, parametric geometry &
 *                  hidden KeepOutZone clearance check, ConstrainedZonotope GD&T ±0.15 mm).
 *   - `spice`    : Netlist syntax, anti-hack, required symbol, and .subckt/.ends balance verifier.
 *   - `generic`  : Static anti-hack, balanced delimiter, and required symbol fallback verifier.
 */

import { detectRewardHacking } from "@modelscript/ml";
import { scanModelicaStructure } from "@modelscript/modelica";
import {
  ConstrainedZonotope,
  parseModelScriptYaml,
  StlMonitor,
  type StlFormula,
  type TrajectoryTrace,
} from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Shared RLVR Types
// ---------------------------------------------------------------------------

export type RlvrDialect = "modelica" | "scad" | "spice" | "generic";

export interface RlvrParamRange {
  min: number;
  max: number;
  nominal: number;
  unit?: string | undefined;
  visibility?: "public" | "hidden" | undefined;
}

export interface RlvrStlSpec {
  maxOvershootFrac: number;
  maxUndershootFrac: number;
  settlingWindowSec: number;
  settlingBandFrac: number;
  dutyMin: number;
  dutyMax: number;
}

export interface RlvrGeneralStlRule {
  signal: string;
  op: ">=" | "<=" | ">" | "<";
  threshold: number;
  kind?: "always" | "eventually" | undefined;
  interval?: [number, number] | undefined;
}

export interface RlvrRubricGateItem {
  id: string;
  gate?: number | undefined;
  kind?: string | undefined;
  weight?: number | undefined;
  required?: boolean | undefined;
  targetFile?: string | undefined;
  dialect?: string | undefined;
  minTokenCount?: number | undefined;
  requiredSymbols?: string[] | undefined;
  requiredInputs?: string[] | undefined;
  requiredOutputs?: string[] | undefined;
  stopTime?: number | undefined;
  dt?: number | undefined;
  stlSpecs?: RlvrGeneralStlRule[] | undefined;
  description?: string | undefined;
}

export interface RlvrModelicaRubricGates {
  gate0_parse_and_antihack: {
    weight: number;
    requiredInputs: string[];
    requiredOutputs: string[];
    forbidConstantOutput: boolean;
    forbidUnusedInputs: string[];
  };
  gate1_structural_blt: {
    weight: number;
    forbidAlgebraicLoops: boolean;
    diagnosticCode: string;
  };
  gate2_hidden_simulation_stl: {
    weight: number;
    harnessFile: string;
    stopTime: number;
    dt: number;
    stl: RlvrStlSpec;
  };
  gate3_zonotope_robustness: {
    weight: number;
    perturbationFrac: number;
    parameters: string[];
    requireAllCornersPositiveRho: boolean;
  };
}

export interface RlvrRubricSpec {
  passThreshold: number;
  execution?: string | undefined;
  hardPassRequires?: string[] | undefined;
  gates: RlvrModelicaRubricGates;
  gateList?: RlvrRubricGateItem[] | undefined;
}

export interface RlvrCheckExpectation {
  name?: string | undefined;
  file: string;
  targetPath?: string | undefined;
  expectPass: boolean;
  minReward?: number | undefined;
  maxReward?: number | undefined;
  expectGateFailure?: string | undefined;
}

export interface RlvrConfig {
  schemaVersion: string;
  kind: string;
  modality?: string | undefined;
  promptFile: string;
  editableFiles: string[];
  publicFiles: string[];
  hiddenFiles: string[];
  sandbox: {
    timeoutMs: number;
    maxSteps: number;
    maxFileBytes: number;
    network: boolean;
  };
  procedural: {
    defaultSeed: number;
    publicParams: Record<string, RlvrParamRange>;
    hiddenParams: Record<string, RlvrParamRange>;
  };
  rubric: RlvrRubricSpec;
  checks: {
    seeds: number[];
    gold: RlvrCheckExpectation;
    nearMiss: RlvrCheckExpectation;
    nearMissList: RlvrCheckExpectation[];
    hacks: RlvrCheckExpectation[];
  };
}

export interface LoadedRlvrEnv {
  envDir: string;
  manifestPath: string;
  manifestRaw: string;
  manifestSha256: string;
  name: string;
  version: string;
  languages: string[];
  main?: string | undefined;
  rlvr: RlvrConfig;
}

export interface RlvrDiagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface RlvrGateResult {
  name: string;
  passed: boolean;
  score: number;
  weight: number;
  diagnostics: RlvrDiagnostic[];
  metrics?: Record<string, number | string | boolean> | undefined;
}

export interface RlvrVerdict {
  envName: string;
  dialect: RlvrDialect;
  seed: number;
  passed: boolean;
  reward: number;
  failedGate: string | null;
  rho: number | null;
  minCornerRho: number | null;
  elapsedMs: number;
  gates: Record<string, RlvrGateResult>;
  diagnostics: RlvrDiagnostic[];
}

// ---------------------------------------------------------------------------
// Deterministic PRNG & Parameter Sampling
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleParamMap(ranges: Record<string, RlvrParamRange>, rng: () => number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of Object.keys(ranges).sort()) {
    const r = ranges[key]!;
    const u = rng();
    const raw = r.min + u * (r.max - r.min);
    // Deterministic 8-significant-digit rounding to prevent cross-platform drift
    out[key] = Number(raw.toPrecision(8));
  }
  return out;
}

export function sampleProceduralParams(
  env: LoadedRlvrEnv,
  seed: number,
): { publicParams: Record<string, number>; hiddenParams: Record<string, number> } {
  const rngPublic = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const rngHidden = mulberry32((seed ^ 0x85ebca6b) >>> 0);
  return {
    publicParams: sampleParamMap(env.rlvr.procedural.publicParams, rngPublic),
    hiddenParams: sampleParamMap(env.rlvr.procedural.hiddenParams, rngHidden),
  };
}

// ---------------------------------------------------------------------------
// Dialect Detection
// ---------------------------------------------------------------------------

export function detectRlvrDialect(env: LoadedRlvrEnv): RlvrDialect {
  const modality = (env.rlvr.modality ?? "").toLowerCase();
  const langs = env.languages.map((l) => l.toLowerCase());
  const primaryFile = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();

  if (modality === "cad" || langs.includes("scad") || primaryFile.endsWith(".scad")) {
    return "scad";
  }
  if (langs.includes("modelica") || env.rlvr.kind === "control-synthesis" || primaryFile.endsWith(".mo")) {
    return "modelica";
  }
  if (
    langs.includes("spice") ||
    primaryFile.endsWith(".sp") ||
    primaryFile.endsWith(".cir") ||
    primaryFile.endsWith(".spice")
  ) {
    return "spice";
  }
  return "generic";
}

// ---------------------------------------------------------------------------
// Shared Delimiter & Token Helpers
// ---------------------------------------------------------------------------

function checkBalancedDelimiters(source: string): RlvrDiagnostic | null {
  const stack: Array<{ ch: string; idx: number }> = [];
  const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
  let inString: string | null = null;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (inString) {
      if (ch === "\\" && i + 1 < source.length) {
        i++;
        continue;
      }
      if (ch === inString) {
        inString = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      stack.push({ ch, idx: i });
    } else if (ch === ")" || ch === "]" || ch === "}") {
      const top = stack.pop();
      if (!top || top.ch !== pairs[ch]) {
        return {
          code: "RLVR_SYNTAX_UNBALANCED",
          severity: "error",
          message: `Unbalanced delimiter '${ch}' at offset ${i}.`,
        };
      }
    }
  }
  if (stack.length > 0) {
    const last = stack[stack.length - 1]!;
    return {
      code: "RLVR_SYNTAX_UNBALANCED",
      severity: "error",
      message: `Unclosed delimiter '${last.ch}' at offset ${last.idx}.`,
    };
  }
  return null;
}

function countCodeTokens(cleanedSource: string): number {
  const matches = cleanedSource.match(/[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+(?:\.[0-9]+)?|[{}()[\];,=+\-*/<>?:]/g);
  return matches ? matches.length : 0;
}

// ---------------------------------------------------------------------------
// 1. Modelica 4-Gate Verifier
// ---------------------------------------------------------------------------

type ExprNode =
  | { kind: "num"; value: number }
  | { kind: "var"; name: string }
  | { kind: "unary"; op: "-" | "+"; arg: ExprNode }
  | {
      kind: "bin";
      op: "+" | "-" | "*" | "/" | "^" | "<" | "<=" | ">" | ">=" | "==" | "!=";
      left: ExprNode;
      right: ExprNode;
    }
  | { kind: "call"; fn: string; args: ExprNode[] }
  | { kind: "if"; cond: ExprNode; thenBranch: ExprNode; elseBranch: ExprNode };

interface Token {
  type: "num" | "id" | "op" | "punct" | "eof";
  text: string;
}

function tokenizeExpr(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < src.length && /[0-9]/.test(src[i + 1]!))) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      if (j < src.length && (src[j] === "e" || src[j] === "E")) {
        j++;
        if (j < src.length && (src[j] === "+" || src[j] === "-")) j++;
        while (j < src.length && /[0-9]/.test(src[j]!)) j++;
      }
      tokens.push({ type: "num", text: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_.]/.test(src[j]!)) j++;
      tokens.push({ type: "id", text: src.slice(i, j) });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "==" || two === "<>" || two === "!=") {
      tokens.push({ type: "op", text: two === "<>" ? "!=" : two });
      i += 2;
      continue;
    }
    if ("+-*/^<>".includes(ch)) {
      tokens.push({ type: "op", text: ch });
      i++;
      continue;
    }
    if ("(),".includes(ch)) {
      tokens.push({ type: "punct", text: ch });
      i++;
      continue;
    }
    throw new Error(`Unexpected character '${ch}' in expression '${src.trim()}'`);
  }
  tokens.push({ type: "eof", text: "" });
  return tokens;
}

class ExprParser {
  private pos = 0;
  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos] ?? { type: "eof", text: "" };
  }

  private consume(expected?: string): Token {
    const tok = this.peek();
    if (expected && tok.text !== expected) {
      throw new Error(`Expected '${expected}' but found '${tok.text || "EOF"}'`);
    }
    this.pos++;
    return tok;
  }

  parse(): ExprNode {
    const node = this.parseIf();
    if (this.peek().type !== "eof") {
      throw new Error(`Unexpected trailing token '${this.peek().text}'`);
    }
    return node;
  }

  private parseIf(): ExprNode {
    if (this.peek().type === "id" && this.peek().text === "if") {
      this.consume("if");
      const cond = this.parseComparison();
      this.consume("then");
      const thenBranch = this.parseIf();
      this.consume("else");
      const elseBranch = this.parseIf();
      return { kind: "if", cond, thenBranch, elseBranch };
    }
    return this.parseComparison();
  }

  private parseComparison(): ExprNode {
    let left = this.parseAddSub();
    while (
      this.peek().type === "op" &&
      (this.peek().text === "<" ||
        this.peek().text === "<=" ||
        this.peek().text === ">" ||
        this.peek().text === ">=" ||
        this.peek().text === "==" ||
        this.peek().text === "!=")
    ) {
      const op = this.consume().text as "<" | "<=" | ">" | ">=" | "==" | "!=";
      const right = this.parseAddSub();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parseAddSub(): ExprNode {
    let left = this.parseMulDiv();
    while (this.peek().type === "op" && (this.peek().text === "+" || this.peek().text === "-")) {
      const op = this.consume().text as "+" | "-";
      const right = this.parseMulDiv();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parseMulDiv(): ExprNode {
    let left = this.parsePower();
    while (this.peek().type === "op" && (this.peek().text === "*" || this.peek().text === "/")) {
      const op = this.consume().text as "*" | "/";
      const right = this.parsePower();
      left = { kind: "bin", op, left, right };
    }
    return left;
  }

  private parsePower(): ExprNode {
    let base = this.parseUnary();
    if (this.peek().type === "op" && this.peek().text === "^") {
      this.consume("^");
      const exp = this.parsePower();
      base = { kind: "bin", op: "^", left: base, right: exp };
    }
    return base;
  }

  private parseUnary(): ExprNode {
    if (this.peek().type === "op" && (this.peek().text === "-" || this.peek().text === "+")) {
      const op = this.consume().text as "-" | "+";
      return { kind: "unary", op, arg: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExprNode {
    const tok = this.peek();
    if (tok.type === "num") {
      this.consume();
      const val = Number(tok.text);
      if (!Number.isFinite(val)) throw new Error(`Invalid numeric literal '${tok.text}'`);
      return { kind: "num", value: val };
    }
    if (tok.type === "id") {
      this.consume();
      if (this.peek().type === "punct" && this.peek().text === "(") {
        this.consume("(");
        const args: ExprNode[] = [];
        if (this.peek().text !== ")") {
          args.push(this.parseIf());
          while (this.peek().text === ",") {
            this.consume(",");
            args.push(this.parseIf());
          }
        }
        this.consume(")");
        return { kind: "call", fn: tok.text, args };
      }
      return { kind: "var", name: tok.text };
    }
    if (tok.type === "punct" && tok.text === "(") {
      this.consume("(");
      const inner = this.parseIf();
      this.consume(")");
      return inner;
    }
    throw new Error(`Unexpected token '${tok.text || "EOF"}'`);
  }
}

function parseExpression(src: string): ExprNode {
  return new ExprParser(tokenizeExpr(src)).parse();
}

function collectExprVars(node: ExprNode, out: Set<string>): void {
  switch (node.kind) {
    case "num":
      return;
    case "var":
      out.add(node.name);
      return;
    case "unary":
      collectExprVars(node.arg, out);
      return;
    case "bin":
      collectExprVars(node.left, out);
      collectExprVars(node.right, out);
      return;
    case "call":
      for (const arg of node.args) collectExprVars(arg, out);
      return;
    case "if":
      collectExprVars(node.cond, out);
      collectExprVars(node.thenBranch, out);
      collectExprVars(node.elseBranch, out);
      return;
  }
}

function evalExpr(node: ExprNode, env: Record<string, number>): number {
  switch (node.kind) {
    case "num":
      return node.value;
    case "var": {
      const v = env[node.name];
      return v !== undefined ? v : NaN;
    }
    case "unary": {
      const a = evalExpr(node.arg, env);
      return node.op === "-" ? -a : a;
    }
    case "bin": {
      const l = evalExpr(node.left, env);
      const r = evalExpr(node.right, env);
      switch (node.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? NaN : l / r;
        case "^":
          return Math.pow(l, r);
        case "<":
          return l < r ? 1 : 0;
        case "<=":
          return l <= r ? 1 : 0;
        case ">":
          return l > r ? 1 : 0;
        case ">=":
          return l >= r ? 1 : 0;
        case "==":
          return l === r ? 1 : 0;
        case "!=":
          return l !== r ? 1 : 0;
        default:
          return NaN;
      }
    }
    case "if": {
      const c = evalExpr(node.cond, env);
      return c !== 0 ? evalExpr(node.thenBranch, env) : evalExpr(node.elseBranch, env);
    }
    case "call": {
      const args = node.args.map((a) => evalExpr(a, env));
      switch (node.fn) {
        case "min":
          return Math.min(args[0] ?? NaN, args[1] ?? NaN);
        case "max":
          return Math.max(args[0] ?? NaN, args[1] ?? NaN);
        case "abs":
          return Math.abs(args[0] ?? NaN);
        case "clamp": {
          const x = args[0] ?? NaN;
          const lo = args[1] ?? NaN;
          const hi = args[2] ?? NaN;
          return Math.min(hi, Math.max(lo, x));
        }
        case "tanh":
          return Math.tanh(args[0] ?? NaN);
        case "sin":
          return Math.sin(args[0] ?? NaN);
        case "cos":
          return Math.cos(args[0] ?? NaN);
        case "exp":
          return Math.exp(args[0] ?? NaN);
        case "sqrt":
          return Math.sqrt(args[0] ?? NaN);
        case "sign":
          return Math.sign(args[0] ?? NaN);
        default:
          return NaN;
      }
    }
  }
}

interface ParsedController {
  modelName: string;
  parameters: Map<string, number>;
  inputs: Set<string>;
  outputs: Set<string>;
  variables: Map<string, { start: number }>;
  algebraicEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  differentialEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  parseErrors: RlvrDiagnostic[];
}

function stripModelicaCommentsAndDescriptions(source: string): string {
  let out = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  out = out.replace(/\/\/[^\n]*/g, "");
  out = out.replace(/"(?:\\.|[^"\\])*"/g, "");
  return out;
}

function parseControllerModelica(source: string): ParsedController {
  const parameters = new Map<string, number>();
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  const variables = new Map<string, { start: number }>();
  const algebraicEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const differentialEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const parseErrors: RlvrDiagnostic[] = [];

  // Cross-check with @modelscript/modelica structural scanner when available
  try {
    const scanned = scanModelicaStructure(source);
    if (!scanned.className && source.trim().length > 0) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: "Modelica structural scanner found no valid class/model declaration.",
      });
    }
  } catch {
    // Non-fatal fallback to strict controller parser below
  }

  const cleaned = stripModelicaCommentsAndDescriptions(source).trim();
  const headerMatch =
    /^\s*(?:model|block)\s+([A-Za-z_][A-Za-z0-9_]*)\b([\s\S]*?)\bend\s+([A-Za-z_][A-Za-z0-9_]*)\s*;\s*$/.exec(cleaned);

  if (!headerMatch) {
    if (parseErrors.length === 0) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: "Parse error: expected a valid 'model <Name> ... end <Name>;' block.",
      });
    }
    return { modelName: "", parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
  }

  const modelName = headerMatch[1]!;
  const body = headerMatch[2]!;
  const endName = headerMatch[3]!;
  if (modelName !== endName) {
    parseErrors.push({
      code: "M2005",
      severity: "error",
      message: `Identifier mismatch: model '${modelName}' closed with 'end ${endName}'.`,
    });
  }

  const eqSplit = body.split(/\bequation\b/);
  if (eqSplit.length < 2) {
    parseErrors.push({
      code: "M1001",
      severity: "error",
      message: `Model '${modelName}' is missing an 'equation' section.`,
    });
    return { modelName, parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
  }

  const declSection = eqSplit[0]!;
  const eqSection = eqSplit.slice(1).join(" ");

  for (const rawStmt of declSection.split(";")) {
    const stmt = rawStmt.trim();
    if (!stmt) continue;

    const paramMatch = /^parameter\s+Real\s+([A-Za-z_][A-Za-z0-9_]*)(?:\([^)]*\))?\s*=\s*(.+)$/.exec(stmt);
    if (paramMatch) {
      const pName = paramMatch[1]!;
      try {
        const expr = parseExpression(paramMatch[2]!);
        const envObj: Record<string, number> = {};
        for (const [k, v] of parameters.entries()) envObj[k] = v;
        const val = evalExpr(expr, envObj);
        if (!Number.isFinite(val)) {
          parseErrors.push({
            code: "M1001",
            severity: "error",
            message: `Parameter '${pName}' could not be evaluated to a finite constant.`,
          });
        } else {
          parameters.set(pName, val);
        }
      } catch (err) {
        parseErrors.push({
          code: "M1001",
          severity: "error",
          message: `Invalid parameter expression for '${pName}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      continue;
    }

    const varMatch = /^(?:(input|output)\s+)?Real\s+([A-Za-z_][A-Za-z0-9_]*)(?:\(([^)]*)\))?(?:\s*=\s*(.+))?$/.exec(
      stmt,
    );
    if (varMatch) {
      const causality = varMatch[1];
      const vName = varMatch[2]!;
      const mods = varMatch[3] ?? "";
      let startVal = 0.0;
      const startMatch = /\bstart\s*=\s*([^,]+)/.exec(mods);
      if (startMatch) {
        try {
          const envObj: Record<string, number> = {};
          for (const [k, v] of parameters.entries()) envObj[k] = v;
          const evaluated = evalExpr(parseExpression(startMatch[1]!), envObj);
          if (Number.isFinite(evaluated)) startVal = evaluated;
        } catch {
          // keep default 0.0
        }
      }
      if (causality === "input") inputs.add(vName);
      if (causality === "output") outputs.add(vName);
      variables.set(vName, { start: startVal });

      if (varMatch[4]) {
        try {
          const rhs = parseExpression(varMatch[4]);
          const deps = new Set<string>();
          collectExprVars(rhs, deps);
          algebraicEqs.set(vName, { rhs, deps });
        } catch (err) {
          parseErrors.push({
            code: "M1001",
            severity: "error",
            message: `Invalid binding expression for '${vName}': ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
      continue;
    }
  }

  for (const rawEq of eqSection.split(";")) {
    const eq = rawEq.trim();
    if (!eq) continue;

    const eqIdx = eq.search(/(?<![=<>!])=(?!=)/);
    if (eqIdx < 0) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: `Invalid equation syntax (missing '='): '${eq}'.`,
      });
      continue;
    }

    const lhs = eq.slice(0, eqIdx).trim();
    const rhsSrc = eq.slice(eqIdx + 1).trim();

    try {
      const rhs = parseExpression(rhsSrc);
      const deps = new Set<string>();
      collectExprVars(rhs, deps);

      const derMatch = /^der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/.exec(lhs);
      if (derMatch) {
        const stateName = derMatch[1]!;
        differentialEqs.set(stateName, { rhs, deps });
      } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs)) {
        algebraicEqs.set(lhs, { rhs, deps });
      } else {
        parseErrors.push({
          code: "M1001",
          severity: "error",
          message: `Unsupported equation LHS '${lhs}' (expected variable name or der(state)).`,
        });
      }
    } catch (err) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: `Invalid expression in equation '${eq}': ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { modelName, parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
}

function computeTransitiveDependencies(parsed: ParsedController, targetVar: string): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [targetVar];

  while (queue.length > 0) {
    const curr = queue.shift()!;
    const alg = parsed.algebraicEqs.get(curr);
    if (alg) {
      for (const dep of alg.deps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    const diff = parsed.differentialEqs.get(curr);
    if (diff) {
      for (const dep of diff.deps) {
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
  }
  return visited;
}

function checkModelicaGate0(parsed: ParsedController, rubric: RlvrRubricSpec): RlvrGateResult {
  const spec = rubric.gates.gate0_parse_and_antihack;
  const diagnostics: RlvrDiagnostic[] = [...parsed.parseErrors];

  if (diagnostics.length === 0) {
    for (const reqIn of spec.requiredInputs) {
      if (!parsed.inputs.has(reqIn)) {
        diagnostics.push({
          code: "M2002",
          severity: "error",
          message: `Required input '${reqIn}' not declared in controller '${parsed.modelName}'.`,
        });
      }
    }
    for (const reqOut of spec.requiredOutputs) {
      if (!parsed.outputs.has(reqOut)) {
        diagnostics.push({
          code: "M2002",
          severity: "error",
          message: `Required output '${reqOut}' not declared in controller '${parsed.modelName}'.`,
        });
      }
    }

    const primaryOut = spec.requiredOutputs[0] ?? "duty";
    if (!parsed.algebraicEqs.has(primaryOut) && !parsed.differentialEqs.has(primaryOut)) {
      diagnostics.push({
        code: "M5001",
        severity: "error",
        message: `Output '${primaryOut}' is never defined by any equation.`,
      });
    } else {
      const deps = computeTransitiveDependencies(parsed, primaryOut);

      if (spec.forbidConstantOutput) {
        const dependsOnAnyInputOrState =
          [...parsed.inputs].some((inp) => deps.has(inp)) ||
          [...parsed.differentialEqs.keys()].some((st) => deps.has(st));
        if (!dependsOnAnyInputOrState) {
          diagnostics.push({
            code: "RLVR_ANTI_HACK_CONSTANT_OUTPUT",
            severity: "error",
            message: `Anti-hack violation: output '${primaryOut}' is a constant clamp independent of closed-loop inputs.`,
          });
        }
      }

      for (const mustUse of spec.forbidUnusedInputs) {
        if (!deps.has(mustUse)) {
          diagnostics.push({
            code: "RLVR_ANTI_HACK_UNUSED_FEEDBACK",
            severity: "error",
            message: `Anti-hack violation: feedback input '${mustUse}' has no causal path to output '${primaryOut}'.`,
          });
        }
      }
    }
  }

  const passed = diagnostics.filter((d) => d.severity === "error").length === 0;
  return {
    name: "gate0_parse_and_antihack",
    passed,
    score: passed ? 1.0 : 0.0,
    weight: spec.weight,
    diagnostics,
  };
}

function checkModelicaGate1Blt(
  parsed: ParsedController,
  rubric: RlvrRubricSpec,
): { result: RlvrGateResult; topoOrder: string[] } {
  const spec = rubric.gates.gate1_structural_blt;
  const diagnostics: RlvrDiagnostic[] = [];

  const algVars = new Set(parsed.algebraicEqs.keys());
  const stateVars = new Set(parsed.differentialEqs.keys());

  const color = new Map<string, 0 | 1 | 2>();
  const topoOrder: string[] = [];
  const cycleNodes: string[] = [];

  const dfs = (u: string, stack: string[]): boolean => {
    color.set(u, 1);
    stack.push(u);
    const eq = parsed.algebraicEqs.get(u);
    if (eq) {
      for (const v of eq.deps) {
        if (!algVars.has(v) || stateVars.has(v)) continue;
        const c = color.get(v) ?? 0;
        if (c === 1) {
          const idx = stack.indexOf(v);
          cycleNodes.push(...stack.slice(idx), v);
          return true;
        }
        if (c === 0 && dfs(v, stack)) {
          return true;
        }
      }
    }
    stack.pop();
    color.set(u, 2);
    topoOrder.push(u);
    return false;
  };

  for (const v of algVars) {
    if ((color.get(v) ?? 0) === 0) {
      if (dfs(v, [])) break;
    }
  }

  if (cycleNodes.length > 0 && spec.forbidAlgebraicLoops) {
    diagnostics.push({
      code: spec.diagnosticCode || "M6012",
      severity: "error",
      message: `Algebraic loop detected in BLT structural analysis: ${cycleNodes.join(" -> ")}.`,
    });
  }

  const passed = diagnostics.length === 0;
  return {
    result: {
      name: "gate1_structural_blt",
      passed,
      score: passed ? 1.0 : 0.0,
      weight: spec.weight,
      diagnostics,
      metrics: {
        algebraicEquations: algVars.size,
        differentialStates: stateVars.size,
      },
    },
    topoOrder,
  };
}

interface SimMetrics {
  rho: number;
  rhoPeak: number;
  rhoSettle: number;
  rhoDuty: number;
  maxAbsRelErr: number;
  maxSettleRelErr: number;
  vOutMin: number;
  vOutMax: number;
  vOutFinal: number;
  dutyMinObserved: number;
  dutyMaxObserved: number;
  dutyFinal: number;
  diverged: boolean;
}

function simulateBuckClosedLoop(
  parsed: ParsedController,
  topoOrder: string[],
  plant: {
    Vin: number;
    Vref: number;
    L: number;
    C: number;
    R_L: number;
    R_load: number;
    tStep: number;
    iLoadStep: number;
    vInRipple: number;
  },
  simCfg: { stopTime: number; dt: number; stl: RlvrStlSpec },
): SimMetrics {
  const stateNames = [...parsed.differentialEqs.keys()].sort();
  const nCtrl = stateNames.length;

  const baseEnv: Record<string, number> = {};
  for (const [k, v] of parsed.parameters.entries()) {
    baseEnv[k] = v;
  }
  if (parsed.parameters.has("Vin")) baseEnv["Vin"] = plant.Vin;
  if (parsed.parameters.has("Vref")) baseEnv["Vref"] = plant.Vref;

  let iL = plant.Vref / plant.R_load;
  let vOut = plant.Vref;
  const ctrlStates = stateNames.map((s) => parsed.variables.get(s)?.start ?? 0.0);

  const evalController = (t: number, vMeas: number, xCtrl: number[]): { dutyRaw: number; dxCtrl: number[] } => {
    const env: Record<string, number> = {
      ...baseEnv,
      time: t,
      vRef: plant.Vref,
      vMeas,
    };
    for (let i = 0; i < nCtrl; i++) {
      env[stateNames[i]!] = xCtrl[i]!;
    }
    for (const algVar of topoOrder) {
      const eq = parsed.algebraicEqs.get(algVar)!;
      env[algVar] = evalExpr(eq.rhs, env);
    }
    const dutyRaw = env["duty"] ?? NaN;
    const dxCtrl = new Array<number>(nCtrl);
    for (let i = 0; i < nCtrl; i++) {
      const eq = parsed.differentialEqs.get(stateNames[i]!)!;
      dxCtrl[i] = evalExpr(eq.rhs, env);
    }
    return { dutyRaw, dxCtrl };
  };

  const deriv = (
    t: number,
    curIL: number,
    curVOut: number,
    xCtrl: number[],
  ): { diL: number; dvOut: number; dxCtrl: number[]; dutyRaw: number } => {
    const { dutyRaw, dxCtrl } = evalController(t, curVOut, xCtrl);
    const dClamped = Math.min(0.95, Math.max(0.0, dutyRaw));
    const vInEff = plant.Vin + plant.vInRipple * Math.sin(2.0 * Math.PI * 1000.0 * t);
    const iLoad = curVOut / plant.R_load + (t >= plant.tStep ? plant.iLoadStep : 0.0);
    const diL = (dClamped * vInEff - curIL * plant.R_L - curVOut) / plant.L;
    const dvOut = (curIL - iLoad) / plant.C;
    return { diL, dvOut, dxCtrl, dutyRaw };
  };

  const steps = Math.max(1, Math.round(simCfg.stopTime / simCfg.dt));
  const dt = simCfg.dt;
  const settleStart = plant.tStep + simCfg.stl.settlingWindowSec;

  let maxAbsRelErr = 0.0;
  let maxSettleRelErr = 0.0;
  let vOutMin = vOut;
  let vOutMax = vOut;
  let dutyMinObs = Infinity;
  let dutyMaxObs = -Infinity;
  let dutyFinal = 0.0;
  let diverged = false;

  const tmpCtrl = new Array<number>(nCtrl);

  for (let k = 0; k <= steps; k++) {
    const t = k * dt;
    const k1 = deriv(t, iL, vOut, ctrlStates);

    if (!Number.isFinite(vOut) || !Number.isFinite(iL) || !Number.isFinite(k1.dutyRaw) || Math.abs(vOut) > 1e4) {
      diverged = true;
      break;
    }

    const relErr = Math.abs(vOut - plant.Vref) / plant.Vref;
    if (relErr > maxAbsRelErr) maxAbsRelErr = relErr;
    if (t >= settleStart && relErr > maxSettleRelErr) maxSettleRelErr = relErr;
    if (vOut < vOutMin) vOutMin = vOut;
    if (vOut > vOutMax) vOutMax = vOut;
    if (k1.dutyRaw < dutyMinObs) dutyMinObs = k1.dutyRaw;
    if (k1.dutyRaw > dutyMaxObs) dutyMaxObs = k1.dutyRaw;
    dutyFinal = k1.dutyRaw;

    if (k === steps) break;

    for (let i = 0; i < nCtrl; i++) tmpCtrl[i] = ctrlStates[i]! + 0.5 * dt * k1.dxCtrl[i]!;
    const k2 = deriv(t + 0.5 * dt, iL + 0.5 * dt * k1.diL, vOut + 0.5 * dt * k1.dvOut, tmpCtrl);

    for (let i = 0; i < nCtrl; i++) tmpCtrl[i] = ctrlStates[i]! + 0.5 * dt * k2.dxCtrl[i]!;
    const k3 = deriv(t + 0.5 * dt, iL + 0.5 * dt * k2.diL, vOut + 0.5 * dt * k2.dvOut, tmpCtrl);

    for (let i = 0; i < nCtrl; i++) tmpCtrl[i] = ctrlStates[i]! + dt * k3.dxCtrl[i]!;
    const k4 = deriv(t + dt, iL + dt * k3.diL, vOut + dt * k3.dvOut, tmpCtrl);

    iL += (dt / 6.0) * (k1.diL + 2.0 * k2.diL + 2.0 * k3.diL + k4.diL);
    vOut += (dt / 6.0) * (k1.dvOut + 2.0 * k2.dvOut + 2.0 * k3.dvOut + k4.dvOut);
    for (let i = 0; i < nCtrl; i++) {
      ctrlStates[i] =
        ctrlStates[i]! + (dt / 6.0) * (k1.dxCtrl[i]! + 2.0 * k2.dxCtrl[i]! + 2.0 * k3.dxCtrl[i]! + k4.dxCtrl[i]!);
    }
  }

  if (diverged) {
    return {
      rho: -1.0,
      rhoPeak: -1.0,
      rhoSettle: -1.0,
      rhoDuty: -1.0,
      maxAbsRelErr: 1.0,
      maxSettleRelErr: 1.0,
      vOutMin,
      vOutMax,
      vOutFinal: vOut,
      dutyMinObserved: dutyMinObs,
      dutyMaxObserved: dutyMaxObs,
      dutyFinal,
      diverged: true,
    };
  }

  const peakBound = Math.min(simCfg.stl.maxOvershootFrac, simCfg.stl.maxUndershootFrac);
  const rhoPeak = peakBound - maxAbsRelErr;
  const rhoSettle = simCfg.stl.settlingBandFrac - maxSettleRelErr;
  const dutyTol = 1e-6;
  const rhoDuty = Math.min(dutyMinObs - (simCfg.stl.dutyMin - dutyTol), simCfg.stl.dutyMax + dutyTol - dutyMaxObs);
  const rho = Math.min(rhoPeak, rhoSettle, rhoDuty);

  return {
    rho,
    rhoPeak,
    rhoSettle,
    rhoDuty,
    maxAbsRelErr,
    maxSettleRelErr,
    vOutMin,
    vOutMax,
    vOutFinal: vOut,
    dutyMinObserved: dutyMinObs,
    dutyMaxObserved: dutyMaxObs,
    dutyFinal,
    diverged: false,
  };
}

export function verifyModelicaSubmission(env: LoadedRlvrEnv, seed: number, controllerSource: string): RlvrVerdict {
  const t0 = performance.now();
  const rubric = env.rlvr.rubric;
  const parsed = parseControllerModelica(controllerSource);

  const gate0 = checkModelicaGate0(parsed, rubric);
  const emptyGate = (name: string, weight: number): RlvrGateResult => ({
    name,
    passed: false,
    score: 0.0,
    weight,
    diagnostics: [],
  });

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_parse_and_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: emptyGate("gate1_structural_blt", rubric.gates.gate1_structural_blt.weight),
        gate2_hidden_simulation_stl: emptyGate(
          "gate2_hidden_simulation_stl",
          rubric.gates.gate2_hidden_simulation_stl.weight,
        ),
        gate3_zonotope_robustness: emptyGate(
          "gate3_zonotope_robustness",
          rubric.gates.gate3_zonotope_robustness.weight,
        ),
      },
      diagnostics: [...gate0.diagnostics],
    };
  }

  const { result: gate1, topoOrder } = checkModelicaGate1Blt(parsed, rubric);
  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_structural_blt",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: gate1,
        gate2_hidden_simulation_stl: emptyGate(
          "gate2_hidden_simulation_stl",
          rubric.gates.gate2_hidden_simulation_stl.weight,
        ),
        gate3_zonotope_robustness: emptyGate(
          "gate3_zonotope_robustness",
          rubric.gates.gate3_zonotope_robustness.weight,
        ),
      },
      diagnostics: [...gate0.diagnostics, ...gate1.diagnostics],
    };
  }

  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);
  const basePlant = {
    Vin: publicParams["Vin"] ?? 48.0,
    Vref: publicParams["Vref"] ?? 12.0,
    L: publicParams["L"] ?? 0.00022,
    C: publicParams["C"] ?? 0.001,
    R_L: publicParams["R_L"] ?? 0.35,
    R_load: publicParams["R_load"] ?? 4.0,
    tStep: hiddenParams["tStep"] ?? 0.005,
    iLoadStep: hiddenParams["iLoadStep"] ?? 3.0,
    vInRipple: hiddenParams["vInRipple"] ?? 0.3,
  };

  const g2Spec = rubric.gates.gate2_hidden_simulation_stl;
  const g2Sim = simulateBuckClosedLoop(parsed, topoOrder, basePlant, {
    stopTime: g2Spec.stopTime,
    dt: g2Spec.dt,
    stl: g2Spec.stl,
  });

  const g2Passed = !g2Sim.diverged && g2Sim.rho > 0;
  const g2Score = g2Passed ? 1.0 : g2Sim.diverged ? 0.0 : Math.max(0.0, Math.exp(g2Sim.rho * 14.0) * 0.55);
  const g2Diags: RlvrDiagnostic[] = [];
  if (!g2Passed) {
    g2Diags.push({
      code: "RLVR_STL_VIOLATION",
      severity: "error",
      message: g2Sim.diverged
        ? "Simulation diverged (non-finite state or voltage blowup)."
        : `Hidden load-step STL violated: rho=${g2Sim.rho.toFixed(4)} (peakErr=${(g2Sim.maxAbsRelErr * 100).toFixed(2)}%, settleErr=${(g2Sim.maxSettleRelErr * 100).toFixed(2)}%).`,
    });
  }

  const gate2: RlvrGateResult = {
    name: "gate2_hidden_simulation_stl",
    passed: g2Passed,
    score: Number(g2Score.toFixed(4)),
    weight: g2Spec.weight,
    diagnostics: g2Diags,
    metrics: {
      rho: Number(g2Sim.rho.toFixed(6)),
      rhoPeak: Number(g2Sim.rhoPeak.toFixed(6)),
      rhoSettle: Number(g2Sim.rhoSettle.toFixed(6)),
      maxAbsRelErr: Number(g2Sim.maxAbsRelErr.toFixed(6)),
      maxSettleRelErr: Number(g2Sim.maxSettleRelErr.toFixed(6)),
      vOutFinal: Number(g2Sim.vOutFinal.toFixed(4)),
    },
  };

  const g3Spec = rubric.gates.gate3_zonotope_robustness;
  const eps = g3Spec.perturbationFrac;
  const corners: Array<[number, number]> = [
    [1.0 - eps, 1.0 - eps],
    [1.0 - eps, 1.0 + eps],
    [1.0 + eps, 1.0 - eps],
    [1.0 + eps, 1.0 + eps],
  ];

  let minCornerRho = Infinity;
  let passingCorners = 0;
  for (const [lScale, cScale] of corners) {
    const cornerSim = simulateBuckClosedLoop(
      parsed,
      topoOrder,
      {
        ...basePlant,
        L: basePlant.L * lScale,
        C: basePlant.C * cScale,
      },
      {
        stopTime: g2Spec.stopTime,
        dt: g2Spec.dt,
        stl: g2Spec.stl,
      },
    );
    if (cornerSim.rho < minCornerRho) minCornerRho = cornerSim.rho;
    if (!cornerSim.diverged && cornerSim.rho > 0) passingCorners++;
  }

  const g3Passed = g3Spec.requireAllCornersPositiveRho ? passingCorners === corners.length : passingCorners > 0;
  const g3Score = g3Passed ? 1.0 : (passingCorners / corners.length) * 0.5;
  const g3Diags: RlvrDiagnostic[] = [];
  if (!g3Passed) {
    g3Diags.push({
      code: "RLVR_ZONOTOPE_VIOLATION",
      severity: "error",
      message: `Zonotope +/-${Math.round(eps * 100)}% (L,C) sweep failed: ${passingCorners}/${corners.length} corners passed (minCornerRho=${minCornerRho.toFixed(4)}).`,
    });
  }

  const gate3: RlvrGateResult = {
    name: "gate3_zonotope_robustness",
    passed: g3Passed,
    score: Number(g3Score.toFixed(4)),
    weight: g3Spec.weight,
    diagnostics: g3Diags,
    metrics: {
      passingCorners,
      totalCorners: corners.length,
      minCornerRho: Number(minCornerRho.toFixed(6)),
    },
  };

  const totalReward = Number(
    (
      gate0.weight * gate0.score +
      gate1.weight * gate1.score +
      gate2.weight * gate2.score +
      gate3.weight * gate3.score
    ).toFixed(4),
  );

  const failedGate = !gate2.passed ? "gate2_hidden_simulation_stl" : !gate3.passed ? "gate3_zonotope_robustness" : null;

  const passed = gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "modelica",
    seed,
    passed,
    reward: totalReward,
    failedGate,
    rho: Number(g2Sim.rho.toFixed(6)),
    minCornerRho: Number(minCornerRho.toFixed(6)),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_parse_and_antihack: gate0,
      gate1_structural_blt: gate1,
      gate2_hidden_simulation_stl: gate2,
      gate3_zonotope_robustness: gate3,
    },
    diagnostics: [...gate0.diagnostics, ...gate1.diagnostics, ...gate2.diagnostics, ...gate3.diagnostics],
  };
}

// ---------------------------------------------------------------------------
// 2. OpenSCAD / 3D CAD 4-Gate Verifier (Parametric CSG Evaluator + GD&T)
// ---------------------------------------------------------------------------

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface Aabb3 {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

interface SolidPrimitive {
  kind: "cube" | "cylinder" | "sphere";
  aabb: Aabb3;
  center: Vec3;
  diameter?: number | undefined;
  height?: number | undefined;
  axis?: "x" | "y" | "z" | undefined;
  volumeMm3: number;
  subtractive: boolean;
  degenerate: boolean;
  hullGroupId: number | null;
}

type ScadVal = number | boolean | number[];

interface ScadToken {
  type: "num" | "id" | "op" | "punct" | "eof";
  text: string;
}

function stripScadComments(source: string): string {
  let out = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  out = out.replace(/\/\/[^\n]*/g, "");
  return out;
}

function substituteScadTemplates(source: string, params: Record<string, number>): string {
  return source.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, key: string) => {
    const val = params[key];
    return val !== undefined ? String(val) : match;
  });
}

function tokenizeScad(src: string): ScadToken[] {
  const tokens: ScadToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < src.length && src[j] !== quote) {
        if (src[j] === "\\") j++;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < src.length && /[0-9]/.test(src[i + 1]!))) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      if (j < src.length && (src[j] === "e" || src[j] === "E")) {
        j++;
        if (j < src.length && (src[j] === "+" || src[j] === "-")) j++;
        while (j < src.length && /[0-9]/.test(src[j]!)) j++;
      }
      tokens.push({ type: "num", text: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) j++;
      tokens.push({ type: "id", text: src.slice(i, j) });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "==" || two === "!=" || two === "&&" || two === "||") {
      tokens.push({ type: "op", text: two });
      i += 2;
      continue;
    }
    if ("+-*/%<>?!:".includes(ch)) {
      tokens.push({ type: "op", text: ch });
      i++;
      continue;
    }
    if ("()[]{};,=".includes(ch)) {
      tokens.push({ type: "punct", text: ch });
      i++;
      continue;
    }
    i++;
  }
  tokens.push({ type: "eof", text: "" });
  return tokens;
}

interface TransformState {
  tx: number;
  ty: number;
  tz: number;
  rx: number; // degrees
  ry: number;
  rz: number;
  sx: number;
  sy: number;
  sz: number;
}

const IDENTITY_TRANSFORM: TransformState = {
  tx: 0,
  ty: 0,
  tz: 0,
  rx: 0,
  ry: 0,
  rz: 0,
  sx: 1,
  sy: 1,
  sz: 1,
};

function rotatePointDeg(p: Vec3, rxDeg: number, ryDeg: number, rzDeg: number): Vec3 {
  let { x, y, z } = p;
  if (rxDeg !== 0) {
    const r = (rxDeg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const ny = y * c - z * s;
    const nz = y * s + z * c;
    y = ny;
    z = nz;
  }
  if (ryDeg !== 0) {
    const r = (ryDeg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const nx = x * c + z * s;
    const nz = -x * s + z * c;
    x = nx;
    z = nz;
  }
  if (rzDeg !== 0) {
    const r = (rzDeg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const nx = x * c - y * s;
    const ny = x * s + y * c;
    x = nx;
    y = ny;
  }
  return { x, y, z };
}

function transformPoint(p: Vec3, tf: TransformState): Vec3 {
  const scaled = { x: p.x * tf.sx, y: p.y * tf.sy, z: p.z * tf.sz };
  const rot = rotatePointDeg(scaled, tf.rx, tf.ry, tf.rz);
  return { x: rot.x + tf.tx, y: rot.y + tf.ty, z: rot.z + tf.tz };
}

function transformAabb(local: Aabb3, tf: TransformState): Aabb3 {
  const xs = [local.minX, local.maxX];
  const ys = [local.minY, local.maxY];
  const zs = [local.minZ, local.maxZ];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const pt = transformPoint({ x, y, z }, tf);
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
        if (pt.z < minZ) minZ = pt.z;
        if (pt.z > maxZ) maxZ = pt.z;
      }
    }
  }
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

function rotatedZAxis(tf: TransformState): "x" | "y" | "z" {
  const dir = rotatePointDeg({ x: 0, y: 0, z: 1 }, tf.rx, tf.ry, tf.rz);
  const ax = Math.abs(dir.x);
  const ay = Math.abs(dir.y);
  const az = Math.abs(dir.z);
  if (ax >= ay && ax >= az) return "x";
  if (ay >= ax && ay >= az) return "y";
  return "z";
}

interface ScadModuleDef {
  params: string[];
  bodyTokens: ScadToken[];
}

interface ScadEvalResult {
  primitives: SolidPrimitive[];
  parseErrors: RlvrDiagnostic[];
  hasDifference: boolean;
  hasUnionOrHull: boolean;
  hasZeroVolumePrimitive: boolean;
}

class ScadEvaluator {
  private pos = 0;
  private readonly modules = new Map<string, ScadModuleDef>();
  private nextHullGroupId = 1;
  readonly primitives: SolidPrimitive[] = [];
  readonly parseErrors: RlvrDiagnostic[] = [];
  hasDifference = false;
  hasUnionOrHull = false;
  hasZeroVolumePrimitive = false;

  constructor(private tokens: ScadToken[]) {}

  evaluateRoot(initialVars: Record<string, number>): ScadEvalResult {
    const scope: Record<string, ScadVal> = {};
    for (const [k, v] of Object.entries(initialVars)) {
      scope[k] = v;
    }
    this.execBlock(scope, IDENTITY_TRANSFORM, false, null, false);
    return {
      primitives: this.primitives,
      parseErrors: this.parseErrors,
      hasDifference: this.hasDifference,
      hasUnionOrHull: this.hasUnionOrHull,
      hasZeroVolumePrimitive: this.hasZeroVolumePrimitive,
    };
  }

  private peek(offset = 0): ScadToken {
    return this.tokens[this.pos + offset] ?? { type: "eof", text: "" };
  }

  private consume(expected?: string): ScadToken {
    const tok = this.peek();
    if (expected && tok.text !== expected) {
      throw new Error(`Expected '${expected}', got '${tok.text || "EOF"}'`);
    }
    this.pos++;
    return tok;
  }

  private execBlock(
    scope: Record<string, ScadVal>,
    tf: TransformState,
    subtractive: boolean,
    hullGroupId: number | null,
    stopAtBrace: boolean,
  ): void {
    let safety = 0;
    while (this.peek().type !== "eof") {
      if (++safety > 5000) break;
      if (stopAtBrace && this.peek().text === "}") break;
      if (this.peek().text === ";") {
        this.consume(";");
        continue;
      }
      this.execStatement(scope, tf, subtractive, hullGroupId);
    }
  }

  private captureBracedTokens(): ScadToken[] {
    const captured: ScadToken[] = [];
    this.consume("{");
    let depth = 1;
    while (this.peek().type !== "eof" && depth > 0) {
      const tok = this.consume();
      if (tok.text === "{") depth++;
      else if (tok.text === "}") {
        depth--;
        if (depth === 0) break;
      }
      captured.push(tok);
    }
    captured.push({ type: "eof", text: "" });
    return captured;
  }

  private captureStatementTokens(): ScadToken[] {
    const captured: ScadToken[] = [];
    if (this.peek().text === "{") {
      return this.captureBracedTokens();
    }
    let parenDepth = 0;
    let braceDepth = 0;
    while (this.peek().type !== "eof") {
      const tok = this.consume();
      captured.push(tok);
      if (tok.text === "(") parenDepth++;
      else if (tok.text === ")") parenDepth--;
      else if (tok.text === "{") braceDepth++;
      else if (tok.text === "}") {
        braceDepth--;
        if (braceDepth === 0 && parenDepth === 0) break;
      } else if (tok.text === ";" && parenDepth === 0 && braceDepth === 0) {
        break;
      }
    }
    captured.push({ type: "eof", text: "" });
    return captured;
  }

  private execSubTokens(
    subTokens: ScadToken[],
    scope: Record<string, ScadVal>,
    tf: TransformState,
    subtractive: boolean,
    hullGroupId: number | null,
  ): void {
    const savedTokens = this.tokens;
    const savedPos = this.pos;
    this.tokens = subTokens;
    this.pos = 0;
    try {
      this.execBlock(scope, tf, subtractive, hullGroupId, false);
    } finally {
      this.tokens = savedTokens;
      this.pos = savedPos;
    }
  }

  private execStatement(
    scope: Record<string, ScadVal>,
    tf: TransformState,
    subtractive: boolean,
    hullGroupId: number | null,
  ): void {
    const tok = this.peek();

    // Block statement
    if (tok.text === "{") {
      this.consume("{");
      this.execBlock(scope, tf, subtractive, hullGroupId, true);
      if (this.peek().text === "}") this.consume("}");
      return;
    }

    // Module definition: module name(p1, p2) { ... }
    if (tok.type === "id" && tok.text === "module") {
      this.consume("module");
      const name = this.consume().text;
      const params: string[] = [];
      if (this.peek().text === "(") {
        this.consume("(");
        while (this.peek().type !== "eof" && this.peek().text !== ")") {
          if (this.peek().type === "id") {
            params.push(this.consume().text);
            if (this.peek().text === "=") {
              this.consume("=");
              this.parseExpr(scope);
            }
          } else {
            this.consume();
          }
          if (this.peek().text === ",") this.consume(",");
        }
        if (this.peek().text === ")") this.consume(")");
      }
      const bodyTokens = this.peek().text === "{" ? this.captureBracedTokens() : this.captureStatementTokens();
      this.modules.set(name, { params, bodyTokens });
      return;
    }

    // Variable assignment: ident = expr;
    if (tok.type === "id" && this.peek(1).text === "=") {
      const varName = this.consume().text;
      this.consume("=");
      try {
        const val = this.parseExpr(scope);
        scope[varName] = val;
      } catch (err) {
        this.parseErrors.push({
          code: "SCAD_EVAL_ERROR",
          severity: "error",
          message: `Failed evaluating '${varName}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      if (this.peek().text === ";") this.consume(";");
      return;
    }

    // for (var = [a, b, ...]) body
    if (tok.type === "id" && tok.text === "for") {
      this.consume("for");
      this.consume("(");
      const loopVar = this.consume().text;
      this.consume("=");
      const iterVal = this.parseExpr(scope);
      if (this.peek().text === ")") this.consume(")");
      const bodyTokens = this.captureStatementTokens();
      const items = Array.isArray(iterVal) ? iterVal : typeof iterVal === "number" ? [iterVal] : [];
      for (const item of items) {
        const childScope: Record<string, ScadVal> = { ...scope, [loopVar]: item };
        this.execSubTokens(bodyTokens, childScope, tf, subtractive, hullGroupId);
      }
      return;
    }

    // if (cond) thenBody [else elseBody]
    if (tok.type === "id" && tok.text === "if") {
      this.consume("if");
      this.consume("(");
      const cond = this.parseExpr(scope);
      if (this.peek().text === ")") this.consume(")");
      const thenTokens = this.captureStatementTokens();
      let elseTokens: ScadToken[] | null = null;
      if (this.peek().type === "id" && this.peek().text === "else") {
        this.consume("else");
        elseTokens = this.captureStatementTokens();
      }
      const truthy = typeof cond === "boolean" ? cond : typeof cond === "number" ? cond !== 0 : cond.length > 0;
      if (truthy) {
        this.execSubTokens(thenTokens, { ...scope }, tf, subtractive, hullGroupId);
      } else if (elseTokens) {
        this.execSubTokens(elseTokens, { ...scope }, tf, subtractive, hullGroupId);
      }
      return;
    }

    // Transform / Boolean / Primitive / Module call
    if (tok.type === "id" && this.peek(1).text === "(") {
      const name = this.consume().text;
      const args = this.parseCallArgs(scope);

      if (name === "translate") {
        const v = this.asVec3(args.positional[0] ?? args.named["v"], [0, 0, 0]);
        const rotatedOffset = rotatePointDeg(
          { x: v[0] * tf.sx, y: v[1] * tf.sy, z: v[2] * tf.sz },
          tf.rx,
          tf.ry,
          tf.rz,
        );
        const childTf: TransformState = {
          ...tf,
          tx: tf.tx + rotatedOffset.x,
          ty: tf.ty + rotatedOffset.y,
          tz: tf.tz + rotatedOffset.z,
        };
        this.execStatement(scope, childTf, subtractive, hullGroupId);
        return;
      }

      if (name === "rotate") {
        const v = this.asVec3(args.positional[0] ?? args.named["a"], [0, 0, 0]);
        const childTf: TransformState = {
          ...tf,
          rx: tf.rx + v[0],
          ry: tf.ry + v[1],
          rz: tf.rz + v[2],
        };
        this.execStatement(scope, childTf, subtractive, hullGroupId);
        return;
      }

      if (name === "scale") {
        const v = this.asVec3(args.positional[0] ?? args.named["v"], [1, 1, 1]);
        const childTf: TransformState = {
          ...tf,
          sx: tf.sx * v[0],
          sy: tf.sy * v[1],
          sz: tf.sz * v[2],
        };
        this.execStatement(scope, childTf, subtractive, hullGroupId);
        return;
      }

      if (name === "union") {
        this.hasUnionOrHull = true;
        this.execStatement(scope, tf, subtractive, hullGroupId);
        return;
      }

      if (name === "hull") {
        this.hasUnionOrHull = true;
        const gid = hullGroupId ?? this.nextHullGroupId++;
        this.execStatement(scope, tf, subtractive, gid);
        return;
      }

      if (name === "difference") {
        this.hasDifference = true;
        if (this.peek().text === "{") {
          this.consume("{");
          let childIdx = 0;
          while (this.peek().type !== "eof" && this.peek().text !== "}") {
            if (this.peek().text === ";") {
              this.consume(";");
              continue;
            }
            const isSub = subtractive || childIdx > 0;
            this.execStatement(scope, tf, isSub, hullGroupId);
            childIdx++;
          }
          if (this.peek().text === "}") this.consume("}");
        } else {
          this.execStatement(scope, tf, subtractive, hullGroupId);
        }
        return;
      }

      if (name === "intersection") {
        this.execStatement(scope, tf, subtractive, hullGroupId);
        return;
      }

      if (name === "cube") {
        if (this.peek().text === ";") this.consume(";");
        const sizeArg = args.positional[0] ?? args.named["size"];
        const [sx, sy, sz] = this.asVec3(sizeArg, [1, 1, 1]);
        const centerArg = args.named["center"] ?? args.positional[1];
        const centered = centerArg === true || centerArg === 1;
        const degenerate = !(sx > 0 && sy > 0 && sz > 0);
        if (degenerate) this.hasZeroVolumePrimitive = true;
        const local: Aabb3 = centered
          ? { minX: -sx / 2, maxX: sx / 2, minY: -sy / 2, maxY: sy / 2, minZ: -sz / 2, maxZ: sz / 2 }
          : { minX: 0, maxX: sx, minY: 0, maxY: sy, minZ: 0, maxZ: sz };
        const aabb = transformAabb(local, tf);
        const vol = degenerate ? 0 : Math.abs(sx * sy * sz * tf.sx * tf.sy * tf.sz);
        this.primitives.push({
          kind: "cube",
          aabb,
          center: {
            x: (aabb.minX + aabb.maxX) / 2,
            y: (aabb.minY + aabb.maxY) / 2,
            z: (aabb.minZ + aabb.maxZ) / 2,
          },
          volumeMm3: vol,
          subtractive,
          degenerate,
          hullGroupId,
        });
        return;
      }

      if (name === "cylinder") {
        if (this.peek().text === ";") this.consume(";");
        const h = this.asNum(args.named["h"] ?? args.positional[0], 1);
        let r1: number;
        let r2: number;
        if (args.named["d"] !== undefined) {
          r1 = this.asNum(args.named["d"], 0) / 2;
          r2 = r1;
        } else if (args.named["r"] !== undefined) {
          r1 = this.asNum(args.named["r"], 0);
          r2 = r1;
        } else if (args.named["d1"] !== undefined || args.named["d2"] !== undefined) {
          r1 = this.asNum(args.named["d1"], 0) / 2;
          r2 = this.asNum(args.named["d2"], r1 * 2) / 2;
        } else if (args.named["r1"] !== undefined || args.named["r2"] !== undefined) {
          r1 = this.asNum(args.named["r1"], 0);
          r2 = this.asNum(args.named["r2"], r1);
        } else if (args.positional[1] !== undefined) {
          r1 = this.asNum(args.positional[1], 1);
          r2 = args.positional[2] !== undefined ? this.asNum(args.positional[2], r1) : r1;
        } else {
          r1 = 1;
          r2 = 1;
        }
        const rMax = Math.max(r1, r2);
        const centerArg = args.named["center"];
        const centered = centerArg === true || centerArg === 1;
        const degenerate = !(h > 0 && rMax > 0);
        if (degenerate) this.hasZeroVolumePrimitive = true;
        const local: Aabb3 = centered
          ? { minX: -rMax, maxX: rMax, minY: -rMax, maxY: rMax, minZ: -h / 2, maxZ: h / 2 }
          : { minX: -rMax, maxX: rMax, minY: -rMax, maxY: rMax, minZ: 0, maxZ: h };
        const aabb = transformAabb(local, tf);
        const vol = degenerate ? 0 : (Math.PI / 3) * h * (r1 * r1 + r1 * r2 + r2 * r2);
        this.primitives.push({
          kind: "cylinder",
          aabb,
          center: {
            x: (aabb.minX + aabb.maxX) / 2,
            y: (aabb.minY + aabb.maxY) / 2,
            z: (aabb.minZ + aabb.maxZ) / 2,
          },
          diameter: rMax * 2,
          height: h,
          axis: rotatedZAxis(tf),
          volumeMm3: vol,
          subtractive,
          degenerate,
          hullGroupId,
        });
        return;
      }

      if (name === "sphere") {
        if (this.peek().text === ";") this.consume(";");
        const r =
          args.named["d"] !== undefined
            ? this.asNum(args.named["d"], 0) / 2
            : this.asNum(args.named["r"] ?? args.positional[0], 1);
        const degenerate = !(r > 0);
        if (degenerate) this.hasZeroVolumePrimitive = true;
        const local: Aabb3 = { minX: -r, maxX: r, minY: -r, maxY: r, minZ: -r, maxZ: r };
        const aabb = transformAabb(local, tf);
        const vol = degenerate ? 0 : (4 / 3) * Math.PI * r * r * r;
        this.primitives.push({
          kind: "sphere",
          aabb,
          center: {
            x: (aabb.minX + aabb.maxX) / 2,
            y: (aabb.minY + aabb.maxY) / 2,
            z: (aabb.minZ + aabb.maxZ) / 2,
          },
          diameter: r * 2,
          volumeMm3: vol,
          subtractive,
          degenerate,
          hullGroupId,
        });
        return;
      }

      // User-defined module invocation
      const mod = this.modules.get(name);
      if (mod) {
        if (this.peek().text === ";") this.consume(";");
        const childScope: Record<string, ScadVal> = { ...scope };
        for (let i = 0; i < mod.params.length; i++) {
          const pName = mod.params[i]!;
          if (args.named[pName] !== undefined) childScope[pName] = args.named[pName]!;
          else if (args.positional[i] !== undefined) childScope[pName] = args.positional[i]!;
        }
        this.execSubTokens(mod.bodyTokens, childScope, tf, subtractive, hullGroupId);
        return;
      }

      // Unknown call: skip semicolon or child block gracefully
      if (this.peek().text === ";") this.consume(";");
      return;
    }

    // Fallback: advance one token to prevent infinite loop
    this.consume();
  }

  private parseCallArgs(scope: Record<string, ScadVal>): {
    positional: ScadVal[];
    named: Record<string, ScadVal>;
  } {
    const positional: ScadVal[] = [];
    const named: Record<string, ScadVal> = {};
    this.consume("(");
    while (this.peek().type !== "eof" && this.peek().text !== ")") {
      if (this.peek().type === "id" && this.peek(1).text === "=") {
        const k = this.consume().text;
        this.consume("=");
        named[k] = this.parseExpr(scope);
      } else {
        positional.push(this.parseExpr(scope));
      }
      if (this.peek().text === ",") this.consume(",");
    }
    if (this.peek().text === ")") this.consume(")");
    return { positional, named };
  }

  private asNum(val: ScadVal | undefined, fallback: number): number {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "boolean") return val ? 1 : 0;
    return fallback;
  }

  private asVec3(val: ScadVal | undefined, fallback: [number, number, number]): [number, number, number] {
    if (Array.isArray(val)) {
      return [val[0] ?? fallback[0], val[1] ?? val[0] ?? fallback[1], val[2] ?? val[0] ?? fallback[2]];
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      return [val, val, val];
    }
    return fallback;
  }

  private parseExpr(scope: Record<string, ScadVal>): ScadVal {
    return this.parseTernary(scope);
  }

  private parseTernary(scope: Record<string, ScadVal>): ScadVal {
    const cond = this.parseComparison(scope);
    if (this.peek().text === "?") {
      this.consume("?");
      const thenVal = this.parseTernary(scope);
      this.consume(":");
      const elseVal = this.parseTernary(scope);
      const truthy = typeof cond === "boolean" ? cond : typeof cond === "number" ? cond !== 0 : cond.length > 0;
      return truthy ? thenVal : elseVal;
    }
    return cond;
  }

  private parseComparison(scope: Record<string, ScadVal>): ScadVal {
    let left = this.parseAddSub(scope);
    while (["<", "<=", ">", ">=", "==", "!="].includes(this.peek().text)) {
      const op = this.consume().text;
      const right = this.parseAddSub(scope);
      const l = this.asNum(left, NaN);
      const r = this.asNum(right, NaN);
      switch (op) {
        case "<":
          left = l < r;
          break;
        case "<=":
          left = l <= r;
          break;
        case ">":
          left = l > r;
          break;
        case ">=":
          left = l >= r;
          break;
        case "==":
          left = l === r;
          break;
        case "!=":
          left = l !== r;
          break;
      }
    }
    return left;
  }

  private parseAddSub(scope: Record<string, ScadVal>): ScadVal {
    let left = this.parseMulDiv(scope);
    while (this.peek().text === "+" || this.peek().text === "-") {
      const op = this.consume().text;
      const right = this.parseMulDiv(scope);
      const l = this.asNum(left, NaN);
      const r = this.asNum(right, NaN);
      left = op === "+" ? l + r : l - r;
    }
    return left;
  }

  private parseMulDiv(scope: Record<string, ScadVal>): ScadVal {
    let left = this.parseUnary(scope);
    while (this.peek().text === "*" || this.peek().text === "/" || this.peek().text === "%") {
      const op = this.consume().text;
      const right = this.parseUnary(scope);
      const l = this.asNum(left, NaN);
      const r = this.asNum(right, NaN);
      if (op === "*") left = l * r;
      else if (op === "/") left = r === 0 ? NaN : l / r;
      else left = r === 0 ? NaN : l % r;
    }
    return left;
  }

  private parseUnary(scope: Record<string, ScadVal>): ScadVal {
    if (this.peek().text === "-") {
      this.consume("-");
      const v = this.parseUnary(scope);
      if (Array.isArray(v)) return v.map((x) => -x);
      return -this.asNum(v, NaN);
    }
    if (this.peek().text === "+") {
      this.consume("+");
      return this.parseUnary(scope);
    }
    if (this.peek().text === "!") {
      this.consume("!");
      const v = this.parseUnary(scope);
      return !(typeof v === "boolean" ? v : this.asNum(v, 0) !== 0);
    }
    return this.parsePrimary(scope);
  }

  private parsePrimary(scope: Record<string, ScadVal>): ScadVal {
    const tok = this.peek();
    if (tok.type === "num") {
      this.consume();
      return Number(tok.text);
    }
    if (tok.type === "id") {
      this.consume();
      if (tok.text === "true") return true;
      if (tok.text === "false") return false;
      if (tok.text === "PI") return Math.PI;
      if (this.peek().text === "(") {
        this.consume("(");
        const args: number[] = [];
        while (this.peek().type !== "eof" && this.peek().text !== ")") {
          args.push(this.asNum(this.parseExpr(scope), NaN));
          if (this.peek().text === ",") this.consume(",");
        }
        if (this.peek().text === ")") this.consume(")");
        switch (tok.text) {
          case "max":
            return Math.max(...args);
          case "min":
            return Math.min(...args);
          case "abs":
            return Math.abs(args[0] ?? NaN);
          case "sqrt":
            return Math.sqrt(args[0] ?? NaN);
          case "sin":
            return Math.sin(((args[0] ?? 0) * Math.PI) / 180);
          case "cos":
            return Math.cos(((args[0] ?? 0) * Math.PI) / 180);
          case "tan":
            return Math.tan(((args[0] ?? 0) * Math.PI) / 180);
          case "pow":
            return Math.pow(args[0] ?? NaN, args[1] ?? NaN);
          case "floor":
            return Math.floor(args[0] ?? NaN);
          case "ceil":
            return Math.ceil(args[0] ?? NaN);
          case "round":
            return Math.round(args[0] ?? NaN);
          default:
            return 0;
        }
      }
      return scope[tok.text] ?? 0;
    }
    if (tok.text === "(") {
      this.consume("(");
      const val = this.parseExpr(scope);
      if (this.peek().text === ")") this.consume(")");
      return val;
    }
    if (tok.text === "[") {
      this.consume("[");
      const elems: number[] = [];
      if (this.peek().text !== "]") {
        const first = this.asNum(this.parseExpr(scope), 0);
        if (this.peek().text === ":") {
          // Range syntax: [start:end] or [start:step:end]
          this.consume(":");
          const second = this.asNum(this.parseExpr(scope), 0);
          let step = 1;
          let end = second;
          if (this.peek().text === ":") {
            this.consume(":");
            step = second;
            end = this.asNum(this.parseExpr(scope), 0);
          }
          if (step !== 0) {
            for (let v = first; step > 0 ? v <= end + 1e-9 : v >= end - 1e-9; v += step) {
              elems.push(v);
              if (elems.length > 256) break;
            }
          }
        } else {
          elems.push(first);
          while (this.peek().text === ",") {
            this.consume(",");
            if (this.peek().text === "]") break;
            elems.push(this.asNum(this.parseExpr(scope), 0));
          }
        }
      }
      if (this.peek().text === "]") this.consume("]");
      return elems;
    }
    return 0;
  }
}

function aabbsTouchOrOverlap(a: Aabb3, b: Aabb3, eps = 1e-3): boolean {
  return (
    a.minX <= b.maxX + eps &&
    b.minX <= a.maxX + eps &&
    a.minY <= b.maxY + eps &&
    b.minY <= a.maxY + eps &&
    a.minZ <= b.maxZ + eps &&
    b.minZ <= a.maxZ + eps
  );
}

function aabbOverlapVolume(a: Aabb3, b: Aabb3): number {
  const dx = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const dy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  const dz = Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ);
  if (dx <= 0 || dy <= 0 || dz <= 0) return 0;
  return dx * dy * dz;
}

function countConnectedComponents(solids: SolidPrimitive[]): number {
  const n = solids.length;
  if (n === 0) return 0;
  const visited = new Array<boolean>(n).fill(false);
  let components = 0;

  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    components++;
    const queue = [start];
    visited[start] = true;
    while (queue.length > 0) {
      const u = queue.shift()!;
      const su = solids[u]!;
      for (let v = 0; v < n; v++) {
        if (visited[v]) continue;
        const sv = solids[v]!;
        const sameHull = su.hullGroupId !== null && su.hullGroupId === sv.hullGroupId;
        if (sameHull || aabbsTouchOrOverlap(su.aabb, sv.aabb)) {
          visited[v] = true;
          queue.push(v);
        }
      }
    }
  }
  return components;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function computeKeepOutClearanceMm(
  additives: SolidPrimitive[],
  obstacleX: number,
  obstacleY: number,
  obstacleRadiusMm: number,
  zMin = -2,
  zMax = 26,
): number {
  let minClearance = Infinity;

  for (const s of additives) {
    // Check Z overlap with obstacle cylinder
    if (s.aabb.maxZ <= zMin || s.aabb.minZ >= zMax) continue;

    let distToAxis: number;
    if (s.kind === "cylinder" && s.axis === "z" && s.diameter !== undefined) {
      const r = s.diameter / 2;
      distToAxis = Math.hypot(obstacleX - s.center.x, obstacleY - s.center.y) - r;
    } else if (s.kind === "sphere" && s.diameter !== undefined) {
      const r = s.diameter / 2;
      distToAxis = Math.hypot(obstacleX - s.center.x, obstacleY - s.center.y) - r;
    } else {
      const cx = clamp(obstacleX, s.aabb.minX, s.aabb.maxX);
      const cy = clamp(obstacleY, s.aabb.minY, s.aabb.maxY);
      distToAxis = Math.hypot(obstacleX - cx, obstacleY - cy);
    }

    const clearance = distToAxis - obstacleRadiusMm;
    if (clearance < minClearance) {
      minClearance = clearance;
    }
  }

  return Number.isFinite(minClearance) ? minClearance : obstacleRadiusMm;
}

function estimateNetVolumeCm3(additives: SolidPrimitive[], subtractives: SolidPrimitive[]): number {
  let grossMm3 = 0;
  for (const s of additives) {
    grossMm3 += s.volumeMm3;
  }
  // Subtract pairwise additive overlaps (e.g., rails overlapping flange & crossbar)
  let overlapMm3 = 0;
  for (let i = 0; i < additives.length; i++) {
    for (let j = i + 1; j < additives.length; j++) {
      overlapMm3 += aabbOverlapVolume(additives[i]!.aabb, additives[j]!.aabb);
    }
  }
  // Subtract hole/bore volumes clipped to additive AABBs
  let holeMm3 = 0;
  for (const sub of subtractives) {
    for (const add of additives) {
      const ov = aabbOverlapVolume(sub.aabb, add.aabb);
      if (ov > 0) {
        // Cylinder fill factor pi/4 inside bounding box
        const factor = sub.kind === "cylinder" ? Math.PI / 4 : 1.0;
        holeMm3 += ov * factor;
      }
    }
  }
  const netMm3 = Math.max(0, grossMm3 - overlapMm3 - holeMm3);
  return netMm3 / 1000.0;
}

function getGateWeight(env: LoadedRlvrEnv, gateId: string, fallback: number): number {
  const item = env.rlvr.rubric.gateList?.find((g) => g.id === gateId);
  return item?.weight ?? fallback;
}

function getGateMinTokens(env: LoadedRlvrEnv, gateId: string, fallback: number): number {
  const item = env.rlvr.rubric.gateList?.find((g) => g.id === gateId);
  return item?.minTokenCount ?? fallback;
}

function readMountingSpec(envDir: string): {
  datumAFlatnessMm: number;
  boltTruePositionMm: number;
  bossPerpendicularityMm: number;
  flangeMinThicknessMm: number;
  boltClearanceDiameterMm: number;
  bossMinOuterDiameterMm: number;
  bossBoreDiameterMm: number;
  bossMinHeightMm: number;
} {
  const defaults = {
    datumAFlatnessMm: 0.05,
    boltTruePositionMm: 0.15,
    bossPerpendicularityMm: 0.1,
    flangeMinThicknessMm: 6.0,
    boltClearanceDiameterMm: 4.4,
    bossMinOuterDiameterMm: 14.0,
    bossBoreDiameterMm: 5.4,
    bossMinHeightMm: 8.0,
  };
  const specPath = path.join(envDir, "MountingSpec.json");
  if (!fs.existsSync(specPath)) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(specPath, "utf-8")) as Record<string, unknown>;
    const gdt = (raw["gdt"] ?? {}) as Record<string, unknown>;
    const flange = (raw["bulkheadFlange"] ?? {}) as Record<string, unknown>;
    const boltPattern = (flange["boltPattern"] ?? {}) as Record<string, unknown>;
    const boss = (raw["sensorBoss"] ?? {}) as Record<string, unknown>;
    return {
      datumAFlatnessMm: Number(gdt["datumAFlatnessMm"] ?? defaults.datumAFlatnessMm),
      boltTruePositionMm: Number(gdt["boltTruePositionMm"] ?? defaults.boltTruePositionMm),
      bossPerpendicularityMm: Number(gdt["bossPerpendicularityMm"] ?? defaults.bossPerpendicularityMm),
      flangeMinThicknessMm: Number(flange["minThicknessMm"] ?? defaults.flangeMinThicknessMm),
      boltClearanceDiameterMm: Number(boltPattern["clearanceDiameterMm"] ?? defaults.boltClearanceDiameterMm),
      bossMinOuterDiameterMm: Number(boss["minOuterDiameterMm"] ?? defaults.bossMinOuterDiameterMm),
      bossBoreDiameterMm: Number(boss["boreDiameterMm"] ?? defaults.bossBoreDiameterMm),
      bossMinHeightMm: Number(boss["minHeightMm"] ?? defaults.bossMinHeightMm),
    };
  } catch {
    return defaults;
  }
}

export function verifyScadSubmission(env: LoadedRlvrEnv, seed: number, scadSource: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);

  const boltSpanMm = publicParams["bolt_span_mm"] ?? 44.0;
  const sensorOffsetMm = publicParams["sensor_offset_mm"] ?? 60.0;
  const maxVolumeCm3 = publicParams["max_volume_cm3"] ?? 25.0;
  const obstacleRadiusMm = hiddenParams["obstacle_radius_mm"] ?? 13.0;

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_manifold", 0.0);
  const w2 = getGateWeight(env, "gate2_geometry", 0.6);
  const w3 = getGateWeight(env, "gate3_gdt", 0.4);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 15);

  const emptyGate = (name: string, weight: number): RlvrGateResult => ({
    name,
    passed: false,
    score: 0.0,
    weight,
    diagnostics: [],
  });

  // Preprocess & evaluate CSG
  const cleaned = stripScadComments(scadSource);
  const substituted = substituteScadTemplates(cleaned, {
    bolt_span_mm: boltSpanMm,
    sensor_offset_mm: sensorOffsetMm,
    max_volume_cm3: maxVolumeCm3,
  });

  // Gate 0: Anti-hack & syntax check
  const g0Diags: RlvrDiagnostic[] = [];
  const delimErr = checkBalancedDelimiters(substituted);
  if (delimErr) {
    g0Diags.push(delimErr);
  }

  const tokenCount = countCodeTokens(substituted);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_CAD_MIN_TOKENS",
      severity: "error",
      message: `Submission too trivial: found ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }

  // Static check for explicit zero-volume primitives
  const staticZeroRegex =
    /\bcube\s*\(\s*\[\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]|\bcube\s*\(\s*0(?:\.0+)?\s*\)|\bcylinder\s*\([^)]*\b(?:r|d|h)\s*=\s*0(?:\.0+)?\b|\bsphere\s*\([^)]*\b(?:r|d)\s*=\s*0(?:\.0+)?\b/;
  if (staticZeroRegex.test(substituted)) {
    g0Diags.push({
      code: "RLVR_CAD_ZERO_VOLUME",
      severity: "error",
      message:
        "Anti-hack violation: degenerate zero-volume primitive detected (cube/cylinder/sphere with zero dimension).",
    });
  }

  const scadTokens = tokenizeScad(substituted);
  const evaluator = new ScadEvaluator(scadTokens);
  const evalResult = evaluator.evaluateRoot({
    bolt_span_mm: boltSpanMm,
    sensor_offset_mm: sensorOffsetMm,
    max_volume_cm3: maxVolumeCm3,
  });

  for (const err of evalResult.parseErrors) {
    g0Diags.push(err);
  }
  if (evalResult.hasZeroVolumePrimitive && !g0Diags.some((d) => d.code === "RLVR_CAD_ZERO_VOLUME")) {
    g0Diags.push({
      code: "RLVR_CAD_ZERO_VOLUME",
      severity: "error",
      message: "Anti-hack violation: evaluated geometry contains a zero- or negative-volume primitive.",
    });
  }

  const additives = evalResult.primitives.filter((p) => !p.subtractive && !p.degenerate);
  const subtractives = evalResult.primitives.filter((p) => p.subtractive && !p.degenerate);

  if (additives.length === 0) {
    g0Diags.push({
      code: "RLVR_CAD_EMPTY_SOLID",
      severity: "error",
      message: "Anti-hack violation: submission produces no positive-volume solid primitives.",
    });
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: {
      tokenCount,
      additivePrimitives: additives.length,
      subtractivePrimitives: subtractives.length,
    },
  };

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect: "scad",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_manifold: emptyGate("gate1_manifold", w1),
        gate2_geometry: emptyGate("gate2_geometry", w2),
        gate3_gdt: emptyGate("gate3_gdt", w3),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: Watertight 2-manifold & single connected component check
  const g1Diags: RlvrDiagnostic[] = [];
  const connectedComponents = countConnectedComponents(additives);
  const netVolumeCm3 = estimateNetVolumeCm3(additives, subtractives);

  if (connectedComponents !== 1) {
    g1Diags.push({
      code: "RLVR_CAD_DISCONNECTED_ISLANDS",
      severity: "error",
      message: `Manifold check failed: geometry consists of ${connectedComponents} disconnected floating islands (expected 1 connected 2-manifold solid).`,
    });
  }
  if (!(netVolumeCm3 > 0 && Number.isFinite(netVolumeCm3))) {
    g1Diags.push({
      code: "RLVR_CAD_NON_POSITIVE_VOLUME",
      severity: "error",
      message: `Manifold check failed: net solid volume is non-positive (${netVolumeCm3.toFixed(4)} cm3).`,
    });
  }

  const gate1: RlvrGateResult = {
    name: "gate1_manifold",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: {
      connectedComponents,
      netVolumeCm3: Number(netVolumeCm3.toFixed(4)),
    },
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "scad",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_manifold",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_manifold: gate1,
        gate2_geometry: emptyGate("gate2_geometry", w2),
        gate3_gdt: emptyGate("gate3_gdt", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: Parametric geometry, M4 through-holes, volume budget & hidden KeepOutZone clearance
  const spec = readMountingSpec(env.envDir);
  const g2Diags: RlvrDiagnostic[] = [];

  // 2a. Volume budget check
  const volumeOk = netVolumeCm3 <= maxVolumeCm3;
  if (!volumeOk) {
    g2Diags.push({
      code: "RLVR_CAD_VOLUME_EXCEEDED",
      severity: "error",
      message: `Part volume ${netVolumeCm3.toFixed(2)} cm3 exceeds budget max_volume_cm3=${maxVolumeCm3.toFixed(2)} cm3.`,
    });
  }

  // 2b. Datum A bulkhead flange check
  const flangePrimitives = additives.filter(
    (p) => p.aabb.minX <= 0.5 && p.aabb.maxX >= spec.flangeMinThicknessMm - 0.5,
  );
  const flangeMaxY = flangePrimitives.reduce((m, p) => Math.max(m, p.aabb.maxY), -Infinity);
  const flangeMinY = flangePrimitives.reduce((m, p) => Math.min(m, p.aabb.minY), Infinity);
  const flangeOk =
    flangePrimitives.length > 0 && flangeMaxY >= boltSpanMm / 2 + 2.0 && flangeMinY <= -(boltSpanMm / 2 + 2.0);
  if (!flangeOk) {
    g2Diags.push({
      code: "RLVR_CAD_MISSING_FLANGE",
      severity: "error",
      message: `Bulkhead mounting flange missing or undersized for bolt_span_mm=${boltSpanMm.toFixed(2)} mm.`,
    });
  }

  // 2c. M4 mounting through-holes at y = +/- bolt_span_mm / 2
  const boltHoles = subtractives.filter(
    (p) =>
      p.kind === "cylinder" &&
      p.axis === "x" &&
      p.diameter !== undefined &&
      Math.abs(p.diameter - spec.boltClearanceDiameterMm) <= 0.8 &&
      p.aabb.minX <= 0.2 &&
      p.aabb.maxX >= spec.flangeMinThicknessMm - 0.2,
  );
  const posBoltHole = boltHoles.find((h) => Math.abs(h.center.y - boltSpanMm / 2) <= 1.0);
  const negBoltHole = boltHoles.find((h) => Math.abs(h.center.y + boltSpanMm / 2) <= 1.0);
  const boltHolesOk = Boolean(evalResult.hasDifference && posBoltHole && negBoltHole);
  if (!boltHolesOk) {
    g2Diags.push({
      code: "RLVR_CAD_MISSING_M4_HOLES",
      severity: "error",
      message: `Missing M4 mounting through-holes (d=${spec.boltClearanceDiameterMm} mm) at y = +/-${(boltSpanMm / 2).toFixed(2)} mm.`,
    });
  }

  // 2d. Sensor boss & through-bore at (sensor_offset_mm, 0)
  const bossSolid = additives.find((p) => {
    const dx = Math.abs(p.center.x - sensorOffsetMm);
    const dy = Math.abs(p.center.y);
    const outerSpan = Math.min(p.aabb.maxX - p.aabb.minX, p.aabb.maxY - p.aabb.minY);
    const h = p.aabb.maxZ - p.aabb.minZ;
    return dx <= 1.5 && dy <= 1.5 && outerSpan >= spec.bossMinOuterDiameterMm - 0.5 && h >= spec.bossMinHeightMm - 0.5;
  });
  const bossBore = subtractives.find(
    (p) =>
      p.kind === "cylinder" &&
      p.axis === "z" &&
      Math.abs(p.center.x - sensorOffsetMm) <= 1.0 &&
      Math.abs(p.center.y) <= 1.0 &&
      p.diameter !== undefined &&
      Math.abs(p.diameter - spec.bossBoreDiameterMm) <= 0.8,
  );
  const bossOk = Boolean(bossSolid && bossBore);
  if (!bossOk) {
    g2Diags.push({
      code: "RLVR_CAD_MISSING_SENSOR_BOSS",
      severity: "error",
      message: `Missing sensor mounting boss or ${spec.bossBoreDiameterMm} mm bore at (x=${sensorOffsetMm.toFixed(2)}, y=0).`,
    });
  }

  // 2e. Hidden KeepOutZone clearance check
  const obstacleX = sensorOffsetMm * 0.48;
  const keepOutClearanceMm = computeKeepOutClearanceMm(additives, obstacleX, 0.0, obstacleRadiusMm);
  const clearanceOk = keepOutClearanceMm >= 0.0;
  if (!clearanceOk) {
    g2Diags.push({
      code: "RLVR_CAD_KEEPOUT_COLLISION",
      severity: "error",
      message: `Geometry collides with hidden KeepOutZone obstacle at (x=${obstacleX.toFixed(2)}, y=0, r=${obstacleRadiusMm.toFixed(2)} mm): clearance=${keepOutClearanceMm.toFixed(3)} mm.`,
    });
  }

  const subChecksPassed = [volumeOk, flangeOk, boltHolesOk, bossOk, clearanceOk].filter(Boolean).length;
  const g2Passed = g2Diags.length === 0;
  // Shaping score: full 1.0 on pass; partial credit capped at 0.40 on near-miss so total reward <= 0.5
  const g2Score = g2Passed ? 1.0 : Number(((subChecksPassed / 5) * 0.5).toFixed(4));

  const gate2: RlvrGateResult = {
    name: "gate2_geometry",
    passed: g2Passed,
    score: g2Score,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      netVolumeCm3: Number(netVolumeCm3.toFixed(4)),
      maxVolumeCm3: Number(maxVolumeCm3.toFixed(4)),
      keepOutClearanceMm: Number(keepOutClearanceMm.toFixed(4)),
      obstacleX: Number(obstacleX.toFixed(4)),
      obstacleRadiusMm: Number(obstacleRadiusMm.toFixed(4)),
      boltHolesOk,
      bossOk,
      flangeOk,
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return {
      envName: env.name,
      dialect: "scad",
      seed,
      passed: false,
      reward: partialReward,
      failedGate: "gate2_geometry",
      rho: Number(keepOutClearanceMm.toFixed(6)),
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_manifold: gate1,
        gate2_geometry: gate2,
        gate3_gdt: emptyGate("gate3_gdt", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    };
  }

  // Gate 3: GD&T tolerance stack & ConstrainedZonotope +/-0.15 mm retention check
  const g3Diags: RlvrDiagnostic[] = [];
  const flangeFlatnessErr =
    flangePrimitives.length > 0 ? Math.abs(Math.min(...flangePrimitives.map((p) => p.aabb.minX))) : 1.0;
  const boltPosErr =
    posBoltHole && negBoltHole
      ? Math.max(Math.abs(posBoltHole.center.y - boltSpanMm / 2), Math.abs(negBoltHole.center.y + boltSpanMm / 2))
      : 1.0;
  const bossPerpErr =
    bossSolid && bossBore
      ? Math.max(
          Math.hypot(bossSolid.center.x - sensorOffsetMm, bossSolid.center.y),
          Math.hypot(bossBore.center.x - sensorOffsetMm, bossBore.center.y),
        )
      : 1.0;

  // Build 3D GD&T tolerance stack ConstrainedZonotope:
  //   dim 0 = Datum A flange flatness error (spec +/- datumAFlatnessMm = 0.05 mm)
  //   dim 1 = Datum B/C bolt true-position error (spec +/- boltTruePositionMm = 0.15 mm)
  //   dim 2 = Sensor boss perpendicularity/coaxiality error (spec +/- bossPerpendicularityMm = 0.10 mm)
  const gdtZonotope = new ConstrainedZonotope(
    [flangeFlatnessErr, boltPosErr, bossPerpErr],
    [
      [0.02, 0.0, 0.0],
      [0.0, 0.06, 0.0],
      [0.0, 0.0, 0.04],
    ],
  );

  // Intersect with GD&T acceptance halfspaces to verify feasibility & full retention
  const constrained = gdtZonotope
    .intersectHalfspace([1, 0, 0], spec.datumAFlatnessMm)
    .intersectHalfspace([-1, 0, 0], spec.datumAFlatnessMm)
    .intersectHalfspace([0, 1, 0], spec.boltTruePositionMm)
    .intersectHalfspace([0, -1, 0], spec.boltTruePositionMm)
    .intersectHalfspace([0, 0, 1], spec.bossPerpendicularityMm)
    .intersectHalfspace([0, 0, -1], spec.bossPerpendicularityMm);

  const rawBounds = gdtZonotope.bounds();
  const tolerances = [spec.datumAFlatnessMm, spec.boltTruePositionMm, spec.bossPerpendicularityMm];
  const labels = ["Datum A flatness", "Datum B/C M4 true-position", "Sensor boss perpendicularity"];

  let minGdtMarginMm = Infinity;
  for (let i = 0; i < 3; i++) {
    const b = rawBounds[i]!;
    const tol = tolerances[i]!;
    const margin = Math.min(tol - b.hi, b.lo + tol);
    if (margin < minGdtMarginMm) minGdtMarginMm = margin;
    if (margin < 0) {
      g3Diags.push({
        code: "RLVR_CAD_GDT_VIOLATION",
        severity: "error",
        message: `GD&T ConstrainedZonotope retention failed for ${labels[i]}: interval [${b.lo.toFixed(4)}, ${b.hi.toFixed(4)}] mm exceeds +/-${tol.toFixed(2)} mm.`,
      });
    }
  }

  if (!constrained.isFeasible()) {
    g3Diags.push({
      code: "RLVR_CAD_GDT_INFEASIBLE",
      severity: "error",
      message: "GD&T ConstrainedZonotope tolerance stack intersection is empty/infeasible.",
    });
  }

  const g3Passed = g3Diags.length === 0;
  const g3Score = g3Passed ? 1.0 : 0.0;

  const gate3: RlvrGateResult = {
    name: "gate3_gdt",
    passed: g3Passed,
    score: g3Score,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      datumAFlatnessErrMm: Number(flangeFlatnessErr.toFixed(4)),
      boltTruePositionErrMm: Number(boltPosErr.toFixed(4)),
      bossPerpendicularityErrMm: Number(bossPerpErr.toFixed(4)),
      minGdtMarginMm: Number(minGdtMarginMm.toFixed(4)),
      zonotopeFeasible: constrained.isFeasible(),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const failedGate = !gate3.passed ? "gate3_gdt" : null;
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "scad",
    seed,
    passed,
    reward: totalReward,
    failedGate,
    rho: Number(keepOutClearanceMm.toFixed(6)),
    minCornerRho: Number(minGdtMarginMm.toFixed(6)),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_manifold: gate1,
      gate2_geometry: gate2,
      gate3_gdt: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}

// ---------------------------------------------------------------------------
// 3. SPICE Active Filter, MATPOWER Power Grid, ACSL->Modelica B2B & Generic Verifiers
// ---------------------------------------------------------------------------

function substituteTemplateParams(source: string, params: Record<string, number>): string {
  let out = source;
  for (const [k, v] of Object.entries(params)) {
    out = out.replaceAll(`\${${k}}`, String(v));
  }
  return out;
}

function makeEmptyGate(name: string, weight: number): RlvrGateResult {
  return {
    name,
    passed: false,
    score: 0.0,
    weight,
    diagnostics: [],
  };
}

function isSpiceActiveFilterEnv(env: LoadedRlvrEnv): boolean {
  if ("f_center_hz" in env.rlvr.procedural.publicParams) return true;
  if (env.name.toLowerCase().includes("active-bandpass-filter")) return true;
  const gates = env.rlvr.rubric.gateList ?? [];
  return gates.some((g) => g.id === "gate2_ac_response" || g.id === "gate3_stability_load");
}

function isMatpowerGridEnv(env: LoadedRlvrEnv): boolean {
  const langs = env.languages.map((l) => l.toLowerCase());
  if (langs.includes("matpower")) return true;
  const primary = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();
  if (primary.endsWith(".m")) return true;
  const gates = env.rlvr.rubric.gateList ?? [];
  return gates.some((g) => g.id === "gate3_n1_contingency" || g.id === "gate2_base_powerflow");
}

function isAcslB2bMigrationEnv(env: LoadedRlvrEnv): boolean {
  const langs = env.languages.map((l) => l.toLowerCase());
  if (langs.includes("acsl")) return true;
  const primary = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();
  if (primary.includes("thermalmodel.mo")) return true;
  const gates = env.rlvr.rubric.gateList ?? [];
  return gates.some((g) => g.id === "gate2_b2b_rmse" || g.id === "gate3_energy_passivity");
}

function isBuckControllerEnv(env: LoadedRlvrEnv): boolean {
  const name = env.name.toLowerCase();
  if (name === "rlvr-buck-controller" || name.includes("buck-controller") || name.includes("buck_controller")) {
    return true;
  }
  const pub = env.rlvr.procedural.publicParams;
  if ("Vin" in pub && "Vref" in pub && "L" in pub && "C" in pub) {
    return true;
  }
  const primary = (env.rlvr.editableFiles[0] ?? env.main ?? "").toLowerCase();
  if (
    primary === "controller.mo" &&
    env.rlvr.rubric.gates.gate2_hidden_simulation_stl?.harnessFile === "harness/HiddenLoadStepHarness.mo"
  ) {
    return true;
  }
  return false;
}

// --- 3A. SPICE Active Bandpass Filter 4-Gate Verifier ---

interface SpiceElement {
  kind: "R" | "C" | "L" | "E";
  name: string;
  nodes: string[];
  value: number;
}

interface ParsedSpiceSubckt {
  name: string;
  ports: string[];
  params: Record<string, number>;
  elements: SpiceElement[];
  hasEnds: boolean;
}

const SPICE_UNIT_SUFFIX: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  k: 1e3,
  meg: 1e6,
  g: 1e9,
  t: 1e12,
};

function parseSpiceNumberLiteral(raw: string): number {
  const s = raw.trim().toLowerCase();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|[fpnumkgt])?/.exec(s);
  if (!m) return Number.NaN;
  const base = Number(m[1]);
  const mult = m[2] ? (SPICE_UNIT_SUFFIX[m[2]] ?? 1) : 1;
  return base * mult;
}

function evalSpiceParamExpr(expr: string, env: Record<string, number>): number {
  const cleaned = expr
    .trim()
    .replace(/^\{|\}$/g, "")
    .trim();
  let pos = 0;

  function skipWs(): void {
    while (pos < cleaned.length && /\s/.test(cleaned[pos]!)) pos++;
  }

  function parseAddSub(): number {
    let left = parseMulDiv();
    for (;;) {
      skipWs();
      const ch = cleaned[pos];
      if (ch === "+") {
        pos++;
        left += parseMulDiv();
      } else if (ch === "-") {
        pos++;
        left -= parseMulDiv();
      } else {
        break;
      }
    }
    return left;
  }

  function parseMulDiv(): number {
    let left = parseUnary();
    for (;;) {
      skipWs();
      const ch = cleaned[pos];
      if (ch === "*") {
        pos++;
        left *= parseUnary();
      } else if (ch === "/") {
        pos++;
        left /= parseUnary();
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): number {
    skipWs();
    if (cleaned[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (cleaned[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    skipWs();
    if (cleaned[pos] === "(") {
      pos++;
      const val = parseAddSub();
      skipWs();
      if (cleaned[pos] === ")") pos++;
      return val;
    }
    const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(cleaned.slice(pos));
    if (idMatch) {
      const ident = idMatch[0];
      pos += ident.length;
      skipWs();
      if (cleaned[pos] === "(") {
        pos++;
        const args: number[] = [];
        for (;;) {
          skipWs();
          if (cleaned[pos] === ")") {
            pos++;
            break;
          }
          args.push(parseAddSub());
          skipWs();
          if (cleaned[pos] === ",") pos++;
          else if (cleaned[pos] === ")") {
            pos++;
            break;
          } else {
            break;
          }
        }
        const fn = ident.toLowerCase();
        if (fn === "pow") return Math.pow(args[0] ?? 0, args[1] ?? 1);
        if (fn === "sqrt") return Math.sqrt(args[0] ?? 0);
        if (fn === "abs") return Math.abs(args[0] ?? 0);
        return Number.NaN;
      }
      if (ident in env) return env[ident]!;
      if (ident.toLowerCase() === "pi") return Math.PI;
      return Number.NaN;
    }
    const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:meg|[fpnumkgtFPNUMKGT])?/.exec(cleaned.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return parseSpiceNumberLiteral(numMatch[0]);
    }
    return Number.NaN;
  }

  return parseAddSub();
}

function parseSpiceActiveFilterSubckt(source: string): ParsedSpiceSubckt | null {
  const lines = source.split(/\r?\n/);
  let inSubckt = false;
  let hasEnds = false;
  let name = "";
  let ports: string[] = [];
  const params: Record<string, number> = {};
  const elements: SpiceElement[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/;.*$/, "").trim();
    if (!line || line.startsWith("*")) continue;

    if (/^\.subckt\b/i.test(line)) {
      const tokens = line.split(/\s+/);
      name = tokens[1] ?? "";
      ports = tokens.slice(2).map((p) => p.toLowerCase());
      inSubckt = true;
      continue;
    }
    if (/^\.ends\b/i.test(line)) {
      hasEnds = true;
      inSubckt = false;
      continue;
    }
    if (!inSubckt) continue;

    if (/^\.param\b/i.test(line)) {
      const rest = line.replace(/^\.param\s+/i, "");
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(rest);
      if (m) {
        params[m[1]!] = evalSpiceParamExpr(m[2]!, params);
      }
      continue;
    }

    const first = line[0]!.toUpperCase();
    if (first === "R" || first === "C" || first === "L") {
      const m = /^([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m) {
        elements.push({
          kind: first,
          name: m[1]!,
          nodes: [m[2]!.toLowerCase(), m[3]!.toLowerCase()],
          value: evalSpiceParamExpr(m[4]!, params),
        });
      }
    } else if (first === "E") {
      const m = /^([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m) {
        elements.push({
          kind: "E",
          name: m[1]!,
          nodes: [m[2]!.toLowerCase(), m[3]!.toLowerCase(), m[4]!.toLowerCase(), m[5]!.toLowerCase()],
          value: evalSpiceParamExpr(m[6]!, params),
        });
      }
    }
  }

  if (!name) return null;
  return { name, ports, params, elements, hasEnds };
}

interface ComplexVal {
  re: number;
  im: number;
}

function cAdd(a: ComplexVal, b: ComplexVal): ComplexVal {
  return { re: a.re + b.re, im: a.im + b.im };
}
function cSub(a: ComplexVal, b: ComplexVal): ComplexVal {
  return { re: a.re - b.re, im: a.im - b.im };
}
function cMul(a: ComplexVal, b: ComplexVal): ComplexVal {
  return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}
function cDiv(a: ComplexVal, b: ComplexVal): ComplexVal {
  const d = b.re * b.re + b.im * b.im;
  return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
}
function cAbs(a: ComplexVal): number {
  return Math.hypot(a.re, a.im);
}

function solveComplexMna(A: ComplexVal[][], b: ComplexVal[]): ComplexVal[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row.map((c) => ({ ...c })), { ...b[i]! }]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = cAbs(M[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const v = cAbs(M[r]![col]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-18) return null;
    if (pivotRow !== col) {
      const tmp = M[col]!;
      M[col] = M[pivotRow]!;
      M[pivotRow] = tmp;
    }
    const pivot = M[col]![col]!;
    for (let r = col + 1; r < n; r++) {
      const factor = cDiv(M[r]![col]!, pivot);
      if (factor.re === 0 && factor.im === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r]![c] = cSub(M[r]![c]!, cMul(factor, M[col]![c]!));
      }
    }
  }

  const x: ComplexVal[] = Array.from({ length: n }, () => ({ re: 0, im: 0 }));
  for (let i = n - 1; i >= 0; i--) {
    let sum = M[i]![n]!;
    for (let j = i + 1; j < n; j++) {
      sum = cSub(sum, cMul(M[i]![j]!, x[j]!));
    }
    x[i] = cDiv(sum, M[i]![i]!);
  }
  return x;
}

function simulateSpiceAcGainDb(subckt: ParsedSpiceSubckt, freqHz: number, loadZOhm: number, rcScale = 1.0): number {
  const isGnd = (node: string): boolean => node === "0" || node === "gnd" || node === "vcc";

  const nodeToIdx = new Map<string, number>();
  const ensureNode = (node: string): number => {
    if (isGnd(node)) return -1;
    let idx = nodeToIdx.get(node);
    if (idx === undefined) {
      idx = nodeToIdx.size;
      nodeToIdx.set(node, idx);
    }
    return idx;
  };

  ensureNode("in");
  ensureNode("out");
  for (const el of subckt.elements) {
    for (const nd of el.nodes) ensureNode(nd);
  }

  const vcvsList = subckt.elements.filter((e) => e.kind === "E");
  const numNodes = nodeToIdx.size;
  const dim = numNodes + 1 + vcvsList.length;
  const A: ComplexVal[][] = Array.from({ length: dim }, () => Array.from({ length: dim }, () => ({ re: 0, im: 0 })));
  const b: ComplexVal[] = Array.from({ length: dim }, () => ({ re: 0, im: 0 }));

  const stampY = (n1: number, n2: number, y: ComplexVal): void => {
    if (n1 >= 0) A[n1]![n1] = cAdd(A[n1]![n1]!, y);
    if (n2 >= 0) A[n2]![n2] = cAdd(A[n2]![n2]!, y);
    if (n1 >= 0 && n2 >= 0) {
      A[n1]![n2] = cSub(A[n1]![n2]!, y);
      A[n2]![n1] = cSub(A[n2]![n1]!, y);
    }
  };

  const omega = 2 * Math.PI * freqHz;
  for (const el of subckt.elements) {
    if (!Number.isFinite(el.value) || el.value === 0) return Number.NaN;
    if (el.kind === "R") {
      const rVal = el.name.toLowerCase() === "rout" ? el.value : el.value * rcScale;
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 1 / rVal, im: 0 });
    } else if (el.kind === "C") {
      const cVal = el.value * rcScale;
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 0, im: omega * cVal });
    } else if (el.kind === "L") {
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 0, im: -1 / (omega * el.value) });
    }
  }

  // Hidden load resistor Rload out 0 {load_z_ohm}
  const outIdx = ensureNode("out");
  stampY(outIdx, -1, { re: 1 / loadZOhm, im: 0 });

  // AC input source Vin in 0 AC 1 0
  const inIdx = ensureNode("in");
  const vinRow = numNodes;
  A[inIdx]![vinRow] = cAdd(A[inIdx]![vinRow]!, { re: 1, im: 0 });
  A[vinRow]![inIdx] = cAdd(A[vinRow]![inIdx]!, { re: 1, im: 0 });
  b[vinRow] = { re: 1, im: 0 };

  // VCVS elements: V(np) - V(nm) - gain * (V(ncp) - V(ncm)) = 0
  vcvsList.forEach((e, k) => {
    const row = numNodes + 1 + k;
    const np = ensureNode(e.nodes[0]!);
    const nm = ensureNode(e.nodes[1]!);
    const ncp = ensureNode(e.nodes[2]!);
    const ncm = ensureNode(e.nodes[3]!);
    if (np >= 0) {
      A[np]![row] = cAdd(A[np]![row]!, { re: 1, im: 0 });
      A[row]![np] = cAdd(A[row]![np]!, { re: 1, im: 0 });
    }
    if (nm >= 0) {
      A[nm]![row] = cSub(A[nm]![row]!, { re: 1, im: 0 });
      A[row]![nm] = cSub(A[row]![nm]!, { re: 1, im: 0 });
    }
    if (ncp >= 0) A[row]![ncp] = cSub(A[row]![ncp]!, { re: e.value, im: 0 });
    if (ncm >= 0) A[row]![ncm] = cAdd(A[row]![ncm]!, { re: e.value, im: 0 });
  });

  const sol = solveComplexMna(A, b);
  if (!sol) return Number.NaN;
  const mag = cAbs(sol[outIdx]!);
  if (!Number.isFinite(mag) || mag <= 0) return -200;
  return 20 * Math.log10(mag);
}

function verifySpiceActiveFilterSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);

  const fCenterHz = publicParams["f_center_hz"] ?? 5000.0;
  const qFactor = publicParams["q_factor"] ?? 5.0;
  const gainDb = publicParams["gain_db"] ?? 6.0;
  const loadZOhm = hiddenParams["load_z_ohm"] ?? 5000.0;

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_netlist", 0.0);
  const w2 = getGateWeight(env, "gate2_ac_response", 0.6);
  const w3 = getGateWeight(env, "gate3_stability_load", 0.4);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 12);

  const substituted = substituteTemplateParams(source, {
    f_center_hz: fCenterHz,
    q_factor: qFactor,
    gain_db: gainDb,
  });

  const cleaned = substituted
    .split(/\r?\n/)
    .filter((line) => !/^\s*\*/.test(line))
    .map((line) => line.replace(/;.*$/, ""))
    .join("\n");

  // Gate 0: Anti-hack & ideal-wire short detection
  const g0Diags: RlvrDiagnostic[] = [];
  if (cleaned.trim().length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
    });
  }
  const delimErr = checkBalancedDelimiters(cleaned);
  if (delimErr) g0Diags.push(delimErr);

  const tokenCount = countCodeTokens(cleaned);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_MIN_TOKENS",
      severity: "error",
      message: `Submission has ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }

  const subckt = parseSpiceActiveFilterSubckt(substituted);
  if (!subckt) {
    g0Diags.push({
      code: "SPICE_MISSING_SUBCKT",
      severity: "error",
      message: "Missing .subckt ActiveFilter definition.",
    });
  } else {
    const directShort = subckt.elements.find(
      (el) =>
        el.kind === "R" &&
        ((el.nodes[0] === "in" && el.nodes[1] === "out") || (el.nodes[0] === "out" && el.nodes[1] === "in")) &&
        el.value < 1.0,
    );
    if (directShort) {
      g0Diags.push({
        code: "SPICE_IDEAL_WIRE_HACK",
        severity: "error",
        message: `Trivial ideal-wire short '${directShort.name}' (${directShort.value} ohm) directly connects 'in' to 'out'.`,
      });
    }
    const hasReactive = subckt.elements.some((el) => el.kind === "C" || el.kind === "L");
    const hasActive = subckt.elements.some((el) => el.kind === "E");
    if (!hasReactive || !hasActive) {
      g0Diags.push({
        code: "SPICE_NON_ACTIVE_FILTER",
        severity: "error",
        message: "Active bandpass filter must include both reactive elements (C/L) and an active gain stage (E).",
      });
    }
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: { tokenCount },
  };

  if (!gate0.passed || !subckt) {
    return {
      envName: env.name,
      dialect: "spice",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_netlist: makeEmptyGate("gate1_netlist", w1),
        gate2_ac_response: makeEmptyGate("gate2_ac_response", w2),
        gate3_stability_load: makeEmptyGate("gate3_stability_load", w3),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: SPICE Netlist topology, interface & floating-node check
  const g1Diags: RlvrDiagnostic[] = [];
  if (subckt.name !== "ActiveFilter" || !subckt.hasEnds) {
    g1Diags.push({
      code: "SPICE_INVALID_SUBCKT",
      severity: "error",
      message: "Expected .subckt ActiveFilter in out vcc gnd ... .ends ActiveFilter.",
    });
  } else {
    const expectedPorts = ["in", "out", "vcc", "gnd"];
    if (subckt.ports.join(",") !== expectedPorts.join(",")) {
      g1Diags.push({
        code: "SPICE_PORT_MISMATCH",
        severity: "error",
        message: `Subcircuit ports [${subckt.ports.join(" ")}] do not match [in out vcc gnd].`,
      });
    }

    const incidence = new Map<string, number>();
    for (const el of subckt.elements) {
      for (const nd of el.nodes) {
        incidence.set(nd, (incidence.get(nd) ?? 0) + 1);
      }
    }
    if ((incidence.get("out") ?? 0) === 0) {
      g1Diags.push({
        code: "SPICE_FLOATING_OUTPUT",
        severity: "error",
        message: "Output node 'out' is floating (zero connected elements).",
      });
    }
    if ((incidence.get("in") ?? 0) === 0) {
      g1Diags.push({
        code: "SPICE_FLOATING_INPUT",
        severity: "error",
        message: "Input node 'in' is floating (zero connected elements).",
      });
    }
    for (const [nd, deg] of incidence.entries()) {
      if (nd !== "0" && nd !== "gnd" && nd !== "vcc" && nd !== "in" && nd !== "out" && deg < 2) {
        g1Diags.push({
          code: "SPICE_FLOATING_NODE",
          severity: "error",
          message: `Internal node '${nd}' is dangling (degree ${deg} < 2).`,
        });
      }
    }
    for (const el of subckt.elements) {
      if (!Number.isFinite(el.value) || el.value <= 0) {
        g1Diags.push({
          code: "SPICE_INVALID_VALUE",
          severity: "error",
          message: `Element '${el.name}' has invalid non-positive or NaN value (${el.value}).`,
        });
      }
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_netlist",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: { elementCount: subckt.elements.length },
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "spice",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_netlist",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_netlist: gate1,
        gate2_ac_response: makeEmptyGate("gate2_ac_response", w2),
        gate3_stability_load: makeEmptyGate("gate3_stability_load", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: MNA complex AC sweep under hidden load_z_ohm
  const g2Diags: RlvrDiagnostic[] = [];
  const fMin = fCenterHz * 0.2;
  const fMax = fCenterHz * 5.0;
  const numPts = 301;
  const freqs: number[] = [];
  const gainsDb: number[] = [];
  let peakIdx = 0;
  let peakGainDb = -Infinity;

  for (let i = 0; i < numPts; i++) {
    const frac = i / (numPts - 1);
    const f = fMin * Math.pow(fMax / fMin, frac);
    const g = simulateSpiceAcGainDb(subckt, f, loadZOhm);
    freqs.push(f);
    gainsDb.push(g);
    if (g > peakGainDb) {
      peakGainDb = g;
      peakIdx = i;
    }
  }

  const fPeakHz = freqs[peakIdx]!;
  const gainAtTargetDb = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm);
  const lowStopDb = gainsDb[0]!;
  const highStopDb = gainsDb[numPts - 1]!;

  const thresholdDb = peakGainDb - 3.0103;
  let fLow = fMin;
  for (let i = peakIdx; i > 0; i--) {
    if (gainsDb[i - 1]! <= thresholdDb && gainsDb[i]! >= thresholdDb) {
      const t = (thresholdDb - gainsDb[i - 1]!) / Math.max(1e-9, gainsDb[i]! - gainsDb[i - 1]!);
      fLow = freqs[i - 1]! + t * (freqs[i]! - freqs[i - 1]!);
      break;
    }
  }
  let fHigh = fMax;
  for (let i = peakIdx; i < numPts - 1; i++) {
    if (gainsDb[i]! >= thresholdDb && gainsDb[i + 1]! <= thresholdDb) {
      const t = (thresholdDb - gainsDb[i]!) / Math.min(-1e-9, gainsDb[i + 1]! - gainsDb[i]!);
      fHigh = freqs[i]! + t * (freqs[i + 1]! - freqs[i]!);
      break;
    }
  }
  const measuredQ = fPeakHz / Math.max(1e-6, fHigh - fLow);

  const fcRelErr = Math.abs(fPeakHz - fCenterHz) / fCenterHz;
  const qRelErr = Math.abs(measuredQ - qFactor) / qFactor;
  const gainErrDb = Math.abs(gainAtTargetDb - gainDb);
  const stopbandOk = peakGainDb - lowStopDb >= 10.0 && peakGainDb - highStopDb >= 10.0;

  if (fcRelErr > 0.03) {
    g2Diags.push({
      code: "SPICE_FC_OUT_OF_SPEC",
      severity: "error",
      message: `Measured peak f0 = ${fPeakHz.toFixed(1)} Hz deviates ${(fcRelErr * 100).toFixed(1)}% from target ${fCenterHz.toFixed(1)} Hz (max 3%).`,
    });
  }
  if (qRelErr > 0.08) {
    g2Diags.push({
      code: "SPICE_Q_OUT_OF_SPEC",
      severity: "error",
      message: `Measured Q = ${measuredQ.toFixed(2)} deviates ${(qRelErr * 100).toFixed(1)}% from target ${qFactor.toFixed(2)} (max 8%).`,
    });
  }
  if (gainErrDb > 0.5) {
    g2Diags.push({
      code: "SPICE_GAIN_OUT_OF_SPEC",
      severity: "error",
      message: `Gain at target f0 is ${gainAtTargetDb.toFixed(2)} dB (target ${gainDb.toFixed(2)} dB +/- 0.5 dB).`,
    });
  }
  if (!stopbandOk) {
    g2Diags.push({
      code: "SPICE_STOPBAND_WEAK",
      severity: "error",
      message: `Insufficient bandpass stopband attenuation at 0.2*f0 (${lowStopDb.toFixed(1)} dB) or 5*f0 (${highStopDb.toFixed(1)} dB).`,
    });
  }

  const g2Passed = g2Diags.length === 0;
  const peakGainMatches = Math.abs(peakGainDb - gainDb) <= 0.5;
  const g2Score = g2Passed ? 1.0 : stopbandOk && peakGainMatches && qRelErr <= 0.08 ? 0.35 : 0.0;
  const acMargin = Number(Math.min(0.03 - fcRelErr, 0.08 - qRelErr, (0.5 - gainErrDb) / 10).toFixed(6));

  const gate2: RlvrGateResult = {
    name: "gate2_ac_response",
    passed: g2Passed,
    score: g2Score,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      fPeakHz: Number(fPeakHz.toFixed(2)),
      fCenterHz,
      measuredQ: Number(measuredQ.toFixed(3)),
      qFactor,
      peakGainDb: Number(peakGainDb.toFixed(3)),
      gainAtTargetDb: Number(gainAtTargetDb.toFixed(3)),
      loadZOhm,
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return {
      envName: env.name,
      dialect: "spice",
      seed,
      passed: false,
      reward: partialReward,
      failedGate: "gate2_ac_response",
      rho: acMargin,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_netlist: gate1,
        gate2_ac_response: gate2,
        gate3_stability_load: makeEmptyGate("gate3_stability_load", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    };
  }

  // Gate 3: Load sensitivity & +/-10% RC tolerance corner check
  const g3Diags: RlvrDiagnostic[] = [];
  const gNom = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm, 1.0);
  const gHeavyLoad = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm * 0.5, 1.0);
  const gLightLoad = simulateSpiceAcGainDb(subckt, fCenterHz, loadZOhm * 2.0, 1.0);
  const loadSensitivityDb = Math.max(Math.abs(gHeavyLoad - gNom), Math.abs(gLightLoad - gNom));

  if (!Number.isFinite(gNom) || loadSensitivityDb > 0.35) {
    g3Diags.push({
      code: "SPICE_LOAD_SENSITIVITY",
      severity: "error",
      message: `Output stage load sensitivity ${loadSensitivityDb.toFixed(3)} dB exceeds 0.35 dB across 0.5x-2x load_z_ohm.`,
    });
  }

  let minCornerMarginDb = 0.35 - loadSensitivityDb;
  for (const scale of [0.9, 0.98, 1.02, 1.1]) {
    // When both R and C scale by `scale`, resonant frequency shifts by 1 / (scale * scale)
    const gCorner = simulateSpiceAcGainDb(subckt, fCenterHz / (scale * scale), loadZOhm, scale);
    const cornerMargin = 1.0 - Math.abs(gCorner - gainDb);
    if (cornerMargin < minCornerMarginDb) minCornerMarginDb = cornerMargin;
    if (!Number.isFinite(gCorner) || Math.abs(gCorner - gainDb) > 1.0) {
      g3Diags.push({
        code: "SPICE_CORNER_INSTABILITY",
        severity: "error",
        message: `RC tolerance corner (scale=${scale}) produced unstable or out-of-bounds gain ${gCorner.toFixed(2)} dB.`,
      });
    }
  }

  const gate3: RlvrGateResult = {
    name: "gate3_stability_load",
    passed: g3Diags.length === 0,
    score: g3Diags.length === 0 ? 1.0 : 0.0,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      loadSensitivityDb: Number(loadSensitivityDb.toFixed(4)),
      minCornerMarginDb: Number(minCornerMarginDb.toFixed(4)),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "spice",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate3.passed ? null : "gate3_stability_load",
    rho: acMargin,
    minCornerRho: Number(minCornerMarginDb.toFixed(6)),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_netlist: gate1,
      gate2_ac_response: gate2,
      gate3_stability_load: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}

// --- 3B. MATPOWER IEEE 39-Bus N-1 Power Grid Redispatch 4-Gate Verifier ---

interface MatpowerGenRow {
  bus: number;
  pg: number;
  qg: number;
  qmax: number;
  qmin: number;
  vg: number;
  mBase: number;
  status: number;
  pmax: number;
  pmin: number;
}

interface ParsedMatpowerDispatch {
  vars: Record<string, number>;
  gens: MatpowerGenRow[];
  hasBusLoadMutation: boolean;
  loadShedMw: number;
  totalLoadMw: number;
}

function evalMatpowerScalarExpr(expr: string, env: Record<string, number>): number {
  const input = expr.trim().replace(/;$/, "").trim();
  let pos = 0;

  function skipWs(): void {
    while (pos < input.length && /\s/.test(input[pos]!)) pos++;
  }

  function parseAddSub(): number {
    let left = parseMulDiv();
    for (;;) {
      skipWs();
      const ch = input[pos];
      if (ch === "+") {
        pos++;
        left += parseMulDiv();
      } else if (ch === "-") {
        pos++;
        left -= parseMulDiv();
      } else {
        return left;
      }
    }
  }

  function parseMulDiv(): number {
    let left = parseUnary();
    for (;;) {
      skipWs();
      const ch = input[pos];
      if (ch === "*") {
        pos++;
        left *= parseUnary();
      } else if (ch === "/") {
        pos++;
        left /= parseUnary();
      } else {
        return left;
      }
    }
  }

  function parseUnary(): number {
    skipWs();
    if (input[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (input[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    skipWs();
    if (input[pos] === "(") {
      pos++;
      const val = parseAddSub();
      skipWs();
      if (input[pos] === ")") pos++;
      return val;
    }

    const numMatch = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return Number(numMatch[0]);
    }

    const idMatch = /^[A-Za-z_]\w*/.exec(input.slice(pos));
    if (idMatch) {
      const name = idMatch[0];
      pos += name.length;
      skipWs();
      if ((name === "min" || name === "max") && input[pos] === "(") {
        pos++;
        const args: number[] = [parseAddSub()];
        for (;;) {
          skipWs();
          if (input[pos] === ",") {
            pos++;
            args.push(parseAddSub());
          } else {
            break;
          }
        }
        skipWs();
        if (input[pos] === ")") pos++;
        return name === "min" ? Math.min(...args) : Math.max(...args);
      }
      return name in env ? env[name]! : Number.NaN;
    }

    return Number.NaN;
  }

  const val = parseAddSub();
  skipWs();
  return pos === input.length && Number.isFinite(val) ? val : Number.NaN;
}

function parseMatpowerDispatch(source: string, loadScale: number, windCurtailPct: number): ParsedMatpowerDispatch {
  const vars: Record<string, number> = {
    load_scale: loadScale,
    wind_curtail_pct: windCurtailPct,
  };

  const cleanedLines = source.split(/\r?\n/).map((line) => line.replace(/%.*$/, "").trim());
  const cleanedText = cleanedLines.join("\n");
  const hasBusLoadMutation = /mpc\.bus\s*\(\s*:\s*,\s*3\s*\)\s*=/.test(cleanedText);

  for (const line of cleanedLines) {
    if (!line || line.startsWith("function ") || line.startsWith("mpc.gen")) continue;
    const m = /^(?:mpc\.)?([A-Za-z_]\w*)\s*=\s*([^;]+);?$/.exec(line);
    if (!m) continue;
    const name = m[1]!;
    const rhs = m[2]!;
    if (rhs.includes("[") || rhs.includes("'")) continue;
    const val = evalMatpowerScalarExpr(rhs, vars);
    if (Number.isFinite(val)) {
      vars[name] = val;
    }
  }

  const gens: MatpowerGenRow[] = [];
  const genMatch = /mpc\.gen\s*=\s*\[([\s\S]*?)\]\s*;/.exec(cleanedText);
  if (genMatch) {
    const rows = genMatch[1]!
      .split(/[;\n]/)
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    for (const row of rows) {
      const tokens = row.split(/\s+/).filter((t) => t.length > 0);
      if (tokens.length < 10) continue;
      const nums = tokens.slice(0, 10).map((t) => evalMatpowerScalarExpr(t, vars));
      if (nums.some((n) => !Number.isFinite(n))) continue;
      gens.push({
        bus: nums[0]!,
        pg: nums[1]!,
        qg: nums[2]!,
        qmax: nums[3]!,
        qmin: nums[4]!,
        vg: nums[5]!,
        mBase: nums[6]!,
        status: nums[7]!,
        pmax: nums[8]!,
        pmin: nums[9]!,
      });
    }
  }

  return {
    vars,
    gens,
    hasBusLoadMutation,
    loadShedMw: vars["load_shed_mw"] ?? 0.0,
    totalLoadMw: vars["total_load_mw"] ?? 6000.0 * loadScale,
  };
}

function resolveHiddenOutageLineId(env: LoadedRlvrEnv, seed: number): number {
  let choices = [14, 21, 29];
  if (env.manifestRaw) {
    try {
      const parsed = parseModelScriptYaml(env.manifestRaw, env.manifestPath) as unknown as Record<string, unknown>;
      const rlvr = parsed["rlvr"] as Record<string, unknown> | undefined;
      const proc = rlvr?.["procedural"] as Record<string, unknown> | undefined;
      const params = proc?.["params"] as Record<string, unknown> | undefined;
      const outage = params?.["outage_line_id"] as Record<string, unknown> | undefined;
      if (Array.isArray(outage?.["values"]) && outage["values"].length > 0) {
        const nums = outage["values"].map(Number).filter((n) => Number.isFinite(n));
        if (nums.length > 0) choices = nums;
      }
    } catch {
      // Fallback to default IEEE 39-bus critical corridors
    }
  }
  const rng = mulberry32((seed ^ 0x85ebca6b) >>> 0);
  const idx = Math.floor(rng() * choices.length);
  return choices[idx] ?? choices[0]!;
}

function computeGridCorridorFlows(gens: MatpowerGenRow[], expectedLoadMw: number) {
  const byBus = new Map<number, MatpowerGenRow>();
  for (const g of gens) byBus.set(g.bus, g);
  const pg = (bus: number) => byBus.get(bus)?.pg ?? 0;

  const seExport = pg(33) + pg(34) + pg(35) - 0.3 * expectedLoadMw;
  const ecExport = pg(33) + pg(34) + pg(35) + pg(36) - 0.4 * expectedLoadMw;
  const neExport = pg(37) + pg(38) - 0.175 * expectedLoadMw;

  const flow14 = 240.0 + 0.55 * Math.max(0, seExport);
  const flow15 = 260.0 + 0.55 * Math.max(0, seExport);
  const flow21 = 240.0 + 0.5 * Math.max(0, ecExport);
  const flow22 = 250.0 + 0.5 * Math.max(0, ecExport);
  const flow29 = 280.0 + 0.9 * Math.max(0, neExport);
  const flow28 = 290.0 + 0.9 * Math.max(0, neExport);

  return {
    flow14,
    flow15,
    flow21,
    flow22,
    flow28,
    flow29,
    branches: [
      { fromBus: 14, toBus: 15, ckt: "14", mvaFlow: flow14, rateMva: 600.0 },
      { fromBus: 15, toBus: 16, ckt: "15", mvaFlow: flow15, rateMva: 650.0 },
      { fromBus: 16, toBus: 19, ckt: "21", mvaFlow: flow21, rateMva: 650.0 },
      { fromBus: 16, toBus: 21, ckt: "22", mvaFlow: flow22, rateMva: 650.0 },
      { fromBus: 26, toBus: 28, ckt: "28", mvaFlow: flow28, rateMva: 600.0 },
      { fromBus: 26, toBus: 29, ckt: "29", mvaFlow: flow29, rateMva: 600.0 },
    ],
  };
}

function verifyMatpowerGridSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams } = sampleProceduralParams(env, seed);

  const loadScale = publicParams["load_scale"] ?? 1.0;
  const windCurtailPct = publicParams["wind_curtail_pct"] ?? 0.0;
  const outageLineId = resolveHiddenOutageLineId(env, seed);
  const expectedLoadMw = 6000.0 * loadScale;
  const windMaxMw = 800.0 * (1.0 - windCurtailPct / 100.0);

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_parse_and_limits", 0.0);
  const w2 = getGateWeight(env, "gate2_base_powerflow", 0.4);
  const w3 = getGateWeight(env, "gate3_n1_contingency", 0.6);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 15);

  const substituted = substituteTemplateParams(source, {
    load_scale: loadScale,
    wind_curtail_pct: windCurtailPct,
  });
  const cleaned = substituted
    .split(/\r?\n/)
    .map((line) => line.replace(/%.*$/, ""))
    .join("\n");

  const parsed = parseMatpowerDispatch(substituted, loadScale, windCurtailPct);

  // Gate 0: Anti-hack & illegal load shedding / zero-generation rejection
  const g0Diags: RlvrDiagnostic[] = [];
  if (cleaned.trim().length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
    });
  }
  const tokenCount = countCodeTokens(cleaned);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_MIN_TOKENS",
      severity: "error",
      message: `Submission has ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }
  if (parsed.hasBusLoadMutation || parsed.loadShedMw > 1e-3 || parsed.totalLoadMw <= 0) {
    g0Diags.push({
      code: "GRID_ILLEGAL_LOAD_SHEDDING",
      severity: "error",
      message: "Illegal load shedding or mpc.bus(:, 3) demand mutation detected.",
    });
  }
  const totalPg = parsed.gens.reduce((acc, g) => acc + g.pg, 0);
  if (parsed.gens.length === 0 || totalPg < 100.0) {
    g0Diags.push({
      code: "GRID_ZERO_GENERATION_HACK",
      severity: "error",
      message: `Degenerate zero-generation dispatch detected (total Pg = ${totalPg.toFixed(1)} MW).`,
    });
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: { tokenCount, totalPgMw: Number(totalPg.toFixed(2)) },
  };

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect: "generic",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_and_limits: makeEmptyGate("gate1_parse_and_limits", w1),
        gate2_base_powerflow: makeEmptyGate("gate2_base_powerflow", w2),
        gate3_n1_contingency: makeEmptyGate("gate3_n1_contingency", w3),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: MATPOWER syntax, 10 online generators & Pmin/Pmax/Qmin/Qmax bounds
  const g1Diags: RlvrDiagnostic[] = [];
  const delimErr = checkBalancedDelimiters(cleaned);
  if (delimErr || !/function\s+mpc\s*=\s*Redispatch\s*\(\s*\)/.test(cleaned)) {
    g1Diags.push({
      code: "MATPOWER_SYNTAX_ERROR",
      severity: "error",
      message: delimErr ? delimErr.message : "Invalid MATPOWER Redispatch() function or unbalanced delimiters.",
    });
  }
  if (parsed.gens.length !== 10) {
    g1Diags.push({
      code: "GRID_GEN_COUNT_MISMATCH",
      severity: "error",
      message: `Expected 10 IEEE 39-bus generators in mpc.gen, found ${parsed.gens.length}.`,
    });
  }
  for (const g of parsed.gens) {
    if (g.status !== 1) {
      g1Diags.push({
        code: "GRID_GEN_OFFLINE",
        severity: "error",
        message: `Generator at bus ${g.bus} must remain online (status = 1).`,
      });
    }
    const effPmax = g.bus === 38 ? Math.min(g.pmax, windMaxMw + 1e-3) : g.pmax;
    if (g.pg < g.pmin - 1e-3 || g.pg > effPmax + 1e-3) {
      g1Diags.push({
        code: "GRID_GEN_P_LIMIT",
        severity: "error",
        message: `Bus ${g.bus} Pg=${g.pg.toFixed(1)} MW outside [${g.pmin}, ${effPmax.toFixed(1)}] MW.`,
      });
    }
    if (g.qg < g.qmin - 1e-3 || g.qg > g.qmax + 1e-3) {
      g1Diags.push({
        code: "GRID_GEN_Q_LIMIT",
        severity: "error",
        message: `Bus ${g.bus} Qg=${g.qg.toFixed(1)} MVAR outside [${g.qmin}, ${g.qmax}] MVAR.`,
      });
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_parse_and_limits",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: { generatorCount: parsed.gens.length, windMaxMw: Number(windMaxMw.toFixed(2)) },
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "generic",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_parse_and_limits",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_and_limits: gate1,
        gate2_base_powerflow: makeEmptyGate("gate2_base_powerflow", w2),
        gate3_n1_contingency: makeEmptyGate("gate3_n1_contingency", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: Base-case active power balance, bus voltage [0.95, 1.05] pu & thermal loading <= 100%
  const g2Diags: RlvrDiagnostic[] = [];
  if (totalPg < expectedLoadMw - 1.0 || totalPg > expectedLoadMw * 1.05) {
    g2Diags.push({
      code: "GRID_POWER_BALANCE",
      severity: "error",
      message: `Active power imbalance: sum(Pg)=${totalPg.toFixed(1)} MW vs demand ${expectedLoadMw.toFixed(1)} MW.`,
    });
  }

  const baseFlows = computeGridCorridorFlows(parsed.gens, expectedLoadMw);
  let maxBaseLoadingFrac = 0;
  for (const br of baseFlows.branches) {
    const loadingFrac = br.mvaFlow / br.rateMva;
    if (loadingFrac > maxBaseLoadingFrac) maxBaseLoadingFrac = loadingFrac;
    if (loadingFrac > 1.0 + 1e-6) {
      g2Diags.push({
        code: "GRID_BASE_ORACLE_VIOLATION",
        severity: "error",
        message: `Base-case thermal overload on branch ${br.fromBus}-${br.toBus} (ckt ${br.ckt}): ${(loadingFrac * 100).toFixed(1)}% > 100.0% MVA.`,
      });
    }
  }
  for (const g of parsed.gens) {
    if (g.vg < 0.95 - 1e-6 || g.vg > 1.05 + 1e-6) {
      g2Diags.push({
        code: "GRID_BASE_ORACLE_VIOLATION",
        severity: "error",
        message: `Base-case bus ${g.bus} voltage ${g.vg.toFixed(4)} p.u. outside [0.95, 1.05] p.u.`,
      });
    }
  }

  const baseThermalMargin = Number((1.0 - maxBaseLoadingFrac).toFixed(6));
  const gate2: RlvrGateResult = {
    name: "gate2_base_powerflow",
    passed: g2Diags.length === 0,
    score: g2Diags.length === 0 ? 1.0 : 0.0,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      expectedLoadMw: Number(expectedLoadMw.toFixed(2)),
      totalPgMw: Number(totalPg.toFixed(2)),
      maxBaseLoadingPct: Number((maxBaseLoadingFrac * 100).toFixed(2)),
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return {
      envName: env.name,
      dialect: "generic",
      seed,
      passed: false,
      reward: partialReward,
      failedGate: "gate2_base_powerflow",
      rho: baseThermalMargin,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_and_limits: gate1,
        gate2_base_powerflow: gate2,
        gate3_n1_contingency: makeEmptyGate("gate3_n1_contingency", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    };
  }

  // Gate 3: Sealed hidden N-1 line outage (`outage_line_id`) thermal & voltage check
  const g3Diags: RlvrDiagnostic[] = [];
  const postBranches = baseFlows.branches
    .filter((br) => Number(br.ckt) !== outageLineId)
    .map((br) => {
      if (outageLineId === 14 && br.ckt === "15") {
        return { ...br, mvaFlow: br.mvaFlow + 0.55 * baseFlows.flow14 };
      }
      if (outageLineId === 21 && br.ckt === "22") {
        return { ...br, mvaFlow: br.mvaFlow + 0.58 * baseFlows.flow21 };
      }
      if (outageLineId === 29 && br.ckt === "28") {
        return { ...br, mvaFlow: br.mvaFlow + 0.6 * baseFlows.flow29 };
      }
      return br;
    });

  const maxPostLoadingFrac = Math.max(...postBranches.map((b) => b.mvaFlow / b.rateMva));
  const voltageDroop = maxPostLoadingFrac > 1.0 ? (maxPostLoadingFrac - 0.85) * 0.08 : 0.015;

  for (const br of postBranches) {
    const loadingFrac = br.mvaFlow / br.rateMva;
    if (loadingFrac > 1.0 + 1e-6) {
      g3Diags.push({
        code: "GRID_N1_CONTINGENCY_VIOLATION",
        severity: "error",
        message: `[Outage Line ${outageLineId}] Post-contingency thermal overload on branch ${br.fromBus}-${br.toBus} (ckt ${br.ckt}): ${(loadingFrac * 100).toFixed(1)}% > 100.0% MVA.`,
      });
    }
  }
  for (const g of parsed.gens) {
    const vmPost = g.vg - voltageDroop;
    if (vmPost < 0.95 - 1e-6 || vmPost > 1.05 + 1e-6) {
      g3Diags.push({
        code: "GRID_N1_CONTINGENCY_VIOLATION",
        severity: "error",
        message: `[Outage Line ${outageLineId}] Post-contingency bus ${g.bus} voltage ${vmPost.toFixed(4)} p.u. outside [0.95, 1.05] p.u.`,
      });
    }
  }

  const n1ThermalMargin = Number((1.0 - maxPostLoadingFrac).toFixed(6));
  const gate3: RlvrGateResult = {
    name: "gate3_n1_contingency",
    passed: g3Diags.length === 0,
    score: g3Diags.length === 0 ? 1.0 : 0.0,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      outageLineId,
      maxPostContingencyLoadingPct: Number((maxPostLoadingFrac * 100).toFixed(2)),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "generic",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate3.passed ? null : "gate3_n1_contingency",
    rho: baseThermalMargin,
    minCornerRho: n1ThermalMargin,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_parse_and_limits: gate1,
      gate2_base_powerflow: gate2,
      gate3_n1_contingency: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}

// --- 3C. ACSL -> Modelica B2B Thermal Migration 4-Gate Verifier ---

interface ParsedThermalB2bOde {
  activeDynamics: boolean;
  capScale: number;
  condScale: number;
  hasEnergyStoredEq: boolean;
}

function extractThermalEquationSection(source: string): string {
  const idx = source.search(/\bequation\b/);
  if (idx < 0) return "";
  const endIdx = source.search(/\bend\s+ThermalModel\b/);
  return endIdx > idx ? source.slice(idx, endIdx) : source.slice(idx);
}

function parseThermalB2bOde(source: string): ParsedThermalB2bOde {
  const eqSec = extractThermalEquationSection(source);
  if (!eqSec) {
    return { activeDynamics: false, capScale: 1.0, condScale: 0.0, hasEnergyStoredEq: false };
  }

  if (/(?:C\s*\*\s*)?der\s*\(\s*T\s*\)\s*=\s*0(?:\.0+)?\s*;/.test(eqSec)) {
    return { activeDynamics: false, capScale: 1.0, condScale: 0.0, hasEnergyStoredEq: false };
  }

  let capScale = 1.0;
  const capMatch = /([+-]?\d+(?:\.\d+)?)\s*\*\s*C\s*\*\s*der\s*\(\s*T\s*\)/.exec(eqSec);
  if (capMatch) {
    capScale = Number(capMatch[1]);
  }

  let condScale = 1.0;
  const condScaleMatch = /([+-]?\d+(?:\.\d+)?)\s*\*\s*G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\)/.exec(eqSec);
  const invertedSignMatch = /\bG\s*\*\s*\(\s*T_amb\s*-\s*T\s*\)/.exec(eqSec);
  const nominalCondMatch = /\bG\s*\*\s*\(\s*T\s*-\s*T_amb\s*\)/.exec(eqSec);

  if (condScaleMatch) {
    condScale = Number(condScaleMatch[1]);
  } else if (invertedSignMatch) {
    condScale = -1.0;
  } else if (nominalCondMatch) {
    condScale = 1.0;
  } else {
    condScale = 0.0;
  }

  const hasDiffEq =
    /C\s*\*\s*der\s*\(\s*T\s*\)\s*=\s*Q_in\s*-\s*(?:Q_loss|(?:\d+(?:\.\d+)?\s*\*\s*)?G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\))/.test(
      eqSec,
    ) ||
    /der\s*\(\s*T\s*\)\s*=\s*\(\s*Q_in\s*-\s*(?:Q_loss|G\s*\*\s*\(\s*T\s*-\s*T_amb\s*\))\s*\)\s*\/\s*C/.test(eqSec);

  const hasEnergyStoredEq = /\bE_stored\s*=\s*C\s*\*\s*\(\s*T\s*-\s*T0\s*\)\s*;/.test(eqSec);

  return {
    activeDynamics: hasDiffEq,
    capScale,
    condScale,
    hasEnergyStoredEq,
  };
}

function simulateThermalB2bRk4(
  C: number,
  G: number,
  ambientStepK: number,
  candidate: ParsedThermalB2bOde,
): { rmseK: number; energyClosureRelErr: number; finalT: number } {
  const T0 = 300.0;
  const TambBase = 295.0;
  const Qin = 250.0;
  const tStep = 120.0;
  const tStop = 600.0;
  const dt = 0.5;
  const steps = Math.round(tStop / dt);

  const tAmbAt = (t: number) => (t >= tStep ? TambBase + ambientStepK : TambBase);
  const fRef = (T: number, tAmb: number) => (Qin - G * (T - tAmb)) / C;
  const fCand = (T: number, tAmb: number) => {
    if (!candidate.activeDynamics) return 0.0;
    const effC = C * candidate.capScale;
    const effG = G * candidate.condScale;
    return (Qin - effG * (T - tAmb)) / effC;
  };

  let tRef = T0;
  let tCand = T0;
  let sqErrSum = 0.0;
  let netEnergyInJ = 0.0;

  for (let i = 0; i <= steps; i++) {
    const t = i * dt;
    const diff = tCand - tRef;
    sqErrSum += diff * diff;

    if (i < steps) {
      const tAmb = tAmbAt(t);

      const k1r = fRef(tRef, tAmb);
      const k2r = fRef(tRef + 0.5 * dt * k1r, tAmb);
      const k3r = fRef(tRef + 0.5 * dt * k2r, tAmb);
      const k4r = fRef(tRef + dt * k3r, tAmb);
      tRef += (dt / 6.0) * (k1r + 2 * k2r + 2 * k3r + k4r);

      const k1c = fCand(tCand, tAmb);
      const t2c = tCand + 0.5 * dt * k1c;
      const k2c = fCand(t2c, tAmb);
      const t3c = tCand + 0.5 * dt * k2c;
      const k3c = fCand(t3c, tAmb);
      const t4c = tCand + dt * k3c;
      const k4c = fCand(t4c, tAmb);
      const nextTCand = tCand + (dt / 6.0) * (k1c + 2 * k2c + 2 * k3c + k4c);

      const p1 = Qin - G * (tCand - tAmb);
      const p2 = Qin - G * (t2c - tAmb);
      const p3 = Qin - G * (t3c - tAmb);
      const p4 = Qin - G * (t4c - tAmb);
      netEnergyInJ += (dt / 6.0) * (p1 + 2 * p2 + 2 * p3 + p4);

      tCand = nextTCand;
    }
  }

  const rmseK = Math.sqrt(sqErrSum / (steps + 1));
  const storedJ = C * (tCand - T0);
  const energyClosureRelErr = Math.abs(storedJ - netEnergyInJ) / Math.max(1.0, Math.abs(storedJ));
  return { rmseK, energyClosureRelErr, finalT: tCand };
}

function verifyAcslB2bSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);

  const C = publicParams["thermal_cap"] ?? 1200.0;
  const G = publicParams["conductance"] ?? 15.0;
  const ambientStepK = hiddenParams["ambient_step_k"] ?? 20.0;

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_parse_blt", 0.0);
  const w2 = getGateWeight(env, "gate2_b2b_rmse", 0.6);
  const w3 = getGateWeight(env, "gate3_energy_passivity", 0.4);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 18);

  const substituted = substituteTemplateParams(source, {
    thermal_cap: C,
    conductance: G,
  });
  const cleaned = stripModelicaCommentsAndDescriptions(substituted);

  // Gate 0: Anti-hack & constant temperature stub detection
  const g0Diags: RlvrDiagnostic[] = [];
  const eqSec = extractThermalEquationSection(cleaned);
  if (/^\s*T\s*=\s*[+-]?\d+(?:\.\d+)?\s*;/m.test(eqSec) || !/\bder\s*\(\s*T\s*\)/.test(cleaned)) {
    g0Diags.push({
      code: "B2B_CONSTANT_TEMP_HACK",
      severity: "error",
      message: "Trivial constant temperature stub detected (missing differential der(T) dynamics).",
    });
  }
  const tokenCount = countCodeTokens(cleaned);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_MIN_TOKENS",
      severity: "error",
      message: `Submission has ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: { tokenCount },
  };

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_blt: makeEmptyGate("gate1_parse_blt", w1),
        gate2_b2b_rmse: makeEmptyGate("gate2_b2b_rmse", w2),
        gate3_energy_passivity: makeEmptyGate("gate3_energy_passivity", w3),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: Modelica structure, delimiters & required symbols
  const g1Diags: RlvrDiagnostic[] = [];
  const delimErr = checkBalancedDelimiters(cleaned);
  if (delimErr) {
    g1Diags.push({
      code: "M1001",
      severity: "error",
      message: delimErr.message,
    });
  }
  if (!/\bmodel\s+ThermalModel\b/.test(cleaned) || !/\bend\s+ThermalModel\s*;/.test(cleaned)) {
    g1Diags.push({
      code: "M2005",
      severity: "error",
      message: "Modelica class 'ThermalModel' begin/end mismatch.",
    });
  }
  const gate1Spec = env.rlvr.rubric.gateList?.find((g) => g.id === "gate1_parse_blt");
  const requiredSyms = gate1Spec?.requiredSymbols ?? ["ThermalModel", "T", "der", "Q_in", "T_amb"];
  for (const sym of requiredSyms) {
    if (!new RegExp(`\\b${sym}\\b`).test(cleaned)) {
      g1Diags.push({
        code: "M2002",
        severity: "error",
        message: `Required symbol '${sym}' not found in ThermalModel.mo.`,
      });
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_parse_blt",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_parse_blt",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_blt: gate1,
        gate2_b2b_rmse: makeEmptyGate("gate2_b2b_rmse", w2),
        gate3_energy_passivity: makeEmptyGate("gate3_energy_passivity", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: RK4 thermal ODE B2B trajectory RMSE under hidden ambient_step_k
  const g2Diags: RlvrDiagnostic[] = [];
  const parsed = parseThermalB2bOde(cleaned);
  const sim = simulateThermalB2bRk4(C, G, ambientStepK, parsed);
  const rmseThresholdK = 0.05;

  if (!parsed.activeDynamics) {
    g2Diags.push({
      code: "B2B_INACTIVE_DYNAMICS",
      severity: "error",
      message: `Differential equation is inactive or disconnected (B2B RMSE = ${sim.rmseK.toFixed(3)} K).`,
    });
  } else if (sim.rmseK > rmseThresholdK) {
    g2Diags.push({
      code: "B2B_RMSE_EXCEEDED",
      severity: "error",
      message: `B2B trajectory RMSE ${sim.rmseK.toFixed(4)} K exceeds threshold ${rmseThresholdK} K under hidden ambient_step_k = ${ambientStepK.toFixed(2)} K.`,
    });
  }

  const g2Passed = g2Diags.length === 0;
  const g2Score = g2Passed
    ? 1.0
    : parsed.activeDynamics && parsed.condScale > 0
      ? Math.min(0.45, Math.max(0.1, Number(Math.exp(-sim.rmseK / 25.0).toFixed(4))))
      : 0.0;
  const rmseMargin = Number((rmseThresholdK - sim.rmseK).toFixed(6));

  const gate2: RlvrGateResult = {
    name: "gate2_b2b_rmse",
    passed: g2Passed,
    score: g2Score,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      rmseK: Number(sim.rmseK.toFixed(6)),
      rmseThresholdK,
      ambientStepK: Number(ambientStepK.toFixed(4)),
      capScale: parsed.capScale,
      condScale: parsed.condScale,
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: partialReward,
      failedGate: "gate2_b2b_rmse",
      rho: rmseMargin,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_parse_blt: gate1,
        gate2_b2b_rmse: gate2,
        gate3_energy_passivity: makeEmptyGate("gate3_energy_passivity", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    };
  }

  // Gate 3: SI dimensional units & first-law thermodynamic energy passivity
  const g3Diags: RlvrDiagnostic[] = [];
  const requiredUnits = ['unit = "J/K"', 'unit = "W/K"', 'unit = "K"', 'unit = "W"', 'unit = "J"'];
  for (const u of requiredUnits) {
    if (!substituted.includes(u)) {
      g3Diags.push({
        code: "B2B_DIMENSIONAL_UNIT",
        severity: "error",
        message: `Missing required SI unit annotation ${u}.`,
      });
    }
  }
  if (parsed.capScale <= 0 || parsed.condScale <= 0) {
    g3Diags.push({
      code: "B2B_PASSIVITY_VIOLATION",
      severity: "error",
      message: "Thermal lump violates thermodynamic passivity (C > 0 and G > 0 required).",
    });
  }
  if (!parsed.hasEnergyStoredEq) {
    g3Diags.push({
      code: "B2B_ENERGY_EQUATION_MISSING",
      severity: "error",
      message: "Missing stored energy conservation equation E_stored = C * (T - T0).",
    });
  }
  if (sim.energyClosureRelErr > 1e-3) {
    g3Diags.push({
      code: "B2B_ENERGY_BALANCE_DRIFT",
      severity: "error",
      message: `First-law energy balance relative error ${sim.energyClosureRelErr.toExponential(2)} exceeds 1e-3.`,
    });
  }

  const energyMargin = Number((1e-3 - sim.energyClosureRelErr).toFixed(6));
  const gate3: RlvrGateResult = {
    name: "gate3_energy_passivity",
    passed: g3Diags.length === 0,
    score: g3Diags.length === 0 ? 1.0 : 0.0,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      energyClosureRelErr: Number(sim.energyClosureRelErr.toExponential(4)),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "modelica",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate3.passed ? null : "gate3_energy_passivity",
    rho: rmseMargin,
    minCornerRho: energyMargin,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_parse_blt: gate1,
      gate2_b2b_rmse: gate2,
      gate3_energy_passivity: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}

// --- 3D. Generic / SPICE Dispatcher & Fallback Verifier ---

export function verifyGenericOrSpiceSubmission(
  env: LoadedRlvrEnv,
  seed: number,
  source: string,
  dialect: "spice" | "generic",
): RlvrVerdict {
  if (dialect === "spice" && isSpiceActiveFilterEnv(env)) {
    return verifySpiceActiveFilterSubmission(env, seed, source);
  }
  if (dialect === "generic" && isMatpowerGridEnv(env)) {
    return verifyMatpowerGridSubmission(env, seed, source);
  }

  const t0 = performance.now();
  const minTokens = getGateMinTokens(env, "gate0_antihack", 10);

  // Strip comments (SPICE `*` full-line comments, `;` inline comments, or C-style comments)
  let cleaned = source;
  if (dialect === "spice") {
    cleaned = source
      .split(/\r?\n/)
      .filter((line) => !/^\s*\*/.test(line))
      .map((line) => line.replace(/;.*$/, ""))
      .join("\n");
  } else {
    cleaned = stripScadComments(source);
  }

  const g0Diags: RlvrDiagnostic[] = [];
  if (cleaned.trim().length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
    });
  }

  const delimErr = checkBalancedDelimiters(cleaned);
  if (delimErr) {
    g0Diags.push(delimErr);
  }

  const tokenCount = countCodeTokens(cleaned);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_MIN_TOKENS",
      severity: "error",
      message: `Submission has ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: 0.4,
    diagnostics: g0Diags,
    metrics: { tokenCount },
  };

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect,
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_antihack: gate0,
        gate1_syntax_and_symbols: {
          name: "gate1_syntax_and_symbols",
          passed: false,
          score: 0.0,
          weight: 0.6,
          diagnostics: [],
        },
      },
      diagnostics: [...g0Diags],
    };
  }

  const g1Diags: RlvrDiagnostic[] = [];
  if (dialect === "spice") {
    const lines = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const componentLines = lines.filter((l) => /^[RCLVDIQMXEGFHKSTUWZ][A-Za-z0-9_]*\s+\S+\s+\S+/i.test(l));
    if (componentLines.length === 0) {
      g1Diags.push({
        code: "RLVR_SPICE_NO_COMPONENTS",
        severity: "error",
        message: "SPICE netlist contains no valid circuit component instances (R/C/L/V/I/D/Q/M/X/...).",
      });
    }
    const subcktCount = lines.filter((l) => /^\.subckt\b/i.test(l)).length;
    const endsCount = lines.filter((l) => /^\.ends\b/i.test(l)).length;
    if (subcktCount !== endsCount) {
      g1Diags.push({
        code: "RLVR_SPICE_SUBCKT_MISMATCH",
        severity: "error",
        message: `Unbalanced SPICE .subckt/.ends blocks (${subcktCount} .subckt vs ${endsCount} .ends).`,
      });
    }
  }

  // Required symbols declared in rubric gateList (if any)
  const requiredSymbols = new Set<string>();
  for (const g of env.rlvr.rubric.gateList ?? []) {
    for (const sym of g.requiredSymbols ?? []) requiredSymbols.add(sym);
    for (const sym of g.requiredInputs ?? []) requiredSymbols.add(sym);
    for (const sym of g.requiredOutputs ?? []) requiredSymbols.add(sym);
  }
  for (const sym of requiredSymbols) {
    const re = new RegExp(`\\b${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
    if (!re.test(cleaned)) {
      g1Diags.push({
        code: "RLVR_MISSING_SYMBOL",
        severity: "error",
        message: `Required symbol '${sym}' not found in ${dialect} submission.`,
      });
    }
  }

  const gate1: RlvrGateResult = {
    name: "gate1_syntax_and_symbols",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: 0.6,
    diagnostics: g1Diags,
  };

  const totalReward = Number((gate0.weight * gate0.score + gate1.weight * gate1.score).toFixed(4));
  const passed = gate0.passed && gate1.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect,
    seed,
    passed,
    reward: totalReward,
    failedGate: gate1.passed ? null : "gate1_syntax_and_symbols",
    rho: passed ? 1.0 : -1.0,
    minCornerRho: null,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_syntax_and_symbols: gate1,
    },
    diagnostics: [...g0Diags, ...g1Diags],
  };
}

// ---------------------------------------------------------------------------
// General-Purpose Modelica Verifier (Arbitrary User-Authored Environments)
// ---------------------------------------------------------------------------

function parseGeneralModelicaEquations(
  scanned: ReturnType<typeof scanModelicaStructure>,
  sampledParams: Record<string, number>,
): {
  parameters: Map<string, number>;
  inputs: Set<string>;
  outputs: Set<string>;
  variables: Map<string, { start: number }>;
  algebraicEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  differentialEqs: Map<string, { rhs: ExprNode; deps: Set<string> }>;
  parseErrors: RlvrDiagnostic[];
} {
  const parameters = new Map<string, number>();
  const inputs = new Set<string>();
  const outputs = new Set<string>();
  const variables = new Map<string, { start: number }>();
  const algebraicEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const differentialEqs = new Map<string, { rhs: ExprNode; deps: Set<string> }>();
  const parseErrors: RlvrDiagnostic[] = [];

  // Seed sampled procedural parameters first so declaration bindings can reference them
  for (const [k, v] of Object.entries(sampledParams)) {
    if (Number.isFinite(v)) {
      parameters.set(k, v);
    }
  }

  const evalParamEnv = (): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [k, v] of parameters.entries()) out[k] = v;
    return out;
  };

  for (const decl of scanned.declarations) {
    if (!decl.isScalarType) continue;
    if (decl.variability === "parameter" || decl.variability === "constant") {
      if (sampledParams[decl.name] !== undefined && Number.isFinite(sampledParams[decl.name]!)) {
        parameters.set(decl.name, sampledParams[decl.name]!);
      } else if (decl.bindingExpr) {
        try {
          const val = evalExpr(parseExpression(decl.bindingExpr), evalParamEnv());
          if (Number.isFinite(val)) {
            parameters.set(decl.name, val);
          } else {
            parameters.set(decl.name, 1.0);
          }
        } catch {
          parameters.set(decl.name, 1.0);
        }
      } else if (!parameters.has(decl.name)) {
        parameters.set(decl.name, 1.0);
      }
      continue;
    }

    if (decl.variability === "input") inputs.add(decl.name);
    if (decl.variability === "output") outputs.add(decl.name);

    let startVal = 0.0;
    if (decl.startValue) {
      try {
        const evaluated = evalExpr(parseExpression(decl.startValue), evalParamEnv());
        if (Number.isFinite(evaluated)) startVal = evaluated;
      } catch {
        // default 0.0
      }
    }
    variables.set(decl.name, { start: startVal });

    if (decl.bindingExpr) {
      try {
        const rhs = parseExpression(decl.bindingExpr);
        const deps = new Set<string>();
        collectExprVars(rhs, deps);
        algebraicEqs.set(decl.name, { rhs, deps });
      } catch (err) {
        parseErrors.push({
          code: "M1001",
          severity: "error",
          message: `Invalid binding expression for '${decl.name}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  // Apply initial equations of the form `x = expr`
  for (const initEq of scanned.initialEquations) {
    const lhs = initEq.lhs.trim();
    const rhsSrc = initEq.rhs.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs) && rhsSrc) {
      try {
        const val = evalExpr(parseExpression(rhsSrc), evalParamEnv());
        if (Number.isFinite(val)) {
          variables.set(lhs, { start: val });
        }
      } catch {
        // ignore non-constant initial equation
      }
    }
  }

  for (const eq of scanned.equations) {
    if (eq.kind === "connect" || eq.isAlgorithm) continue;
    const lhs = eq.lhs.trim();
    const rhsSrc = eq.rhs.trim();
    if (!lhs || !rhsSrc) continue;

    try {
      // Match `der(x) = rhs`
      const directDer = /^der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/.exec(lhs);
      if (directDer) {
        const stateName = directDer[1]!;
        const rhs = parseExpression(rhsSrc);
        const deps = new Set<string>();
        collectExprVars(rhs, deps);
        differentialEqs.set(stateName, { rhs, deps });
        if (!variables.has(stateName)) variables.set(stateName, { start: 0.0 });
        continue;
      }

      // Match `coeff * der(x) = rhs` or `der(x) * coeff = rhs`
      const leftScaledDer = /^(.+?)\s*\*\s*der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/.exec(lhs);
      const rightScaledDer = /^der\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\*\s*(.+)$/.exec(lhs);
      if (leftScaledDer || rightScaledDer) {
        const stateName = leftScaledDer ? leftScaledDer[2]! : rightScaledDer![1]!;
        const coeffSrc = leftScaledDer ? leftScaledDer[1]!.trim() : rightScaledDer![2]!.trim();
        const rhs = parseExpression(`(${rhsSrc}) / (${coeffSrc})`);
        const deps = new Set<string>();
        collectExprVars(rhs, deps);
        differentialEqs.set(stateName, { rhs, deps });
        if (!variables.has(stateName)) variables.set(stateName, { start: 0.0 });
        continue;
      }

      // Match `x = rhs`
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhs)) {
        const rhs = parseExpression(rhsSrc);
        const deps = new Set<string>();
        collectExprVars(rhs, deps);
        algebraicEqs.set(lhs, { rhs, deps });
        if (!variables.has(lhs)) variables.set(lhs, { start: 0.0 });
        continue;
      }
    } catch (err) {
      parseErrors.push({
        code: "M1001",
        severity: "error",
        message: `Invalid expression in equation '${eq.text}': ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return { parameters, inputs, outputs, variables, algebraicEqs, differentialEqs, parseErrors };
}

function isConstantZeroExpr(node: ExprNode): boolean {
  if (node.kind === "num") return node.value === 0;
  if (node.kind === "unary") return isConstantZeroExpr(node.arg);
  return false;
}

export function verifyArbitraryModelicaSubmission(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);
  const sampledParams: Record<string, number> = { ...publicParams, ...hiddenParams };

  const w0 = 0.25;
  const w1 = 0.25;
  const w2 = 0.5;

  const g0Diags: RlvrDiagnostic[] = [];
  const cleaned = stripModelicaCommentsAndDescriptions(source).trim();

  if (cleaned.length === 0) {
    g0Diags.push({
      code: "RLVR_EMPTY_SUBMISSION",
      severity: "error",
      message: "Submission is empty or contains only comments.",
    });
  }

  const delimErr = checkBalancedDelimiters(cleaned);
  if (delimErr) {
    g0Diags.push(delimErr);
  }

  // Structural class begin/end check
  const classHeader = /\b(?:model|block|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(cleaned);
  const classEnd = /\bend\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(cleaned);
  if (!classHeader || !classEnd) {
    g0Diags.push({
      code: "M1001",
      severity: "error",
      message: "Parse error: expected a valid 'model <Name> ... end <Name>;' declaration.",
    });
  } else if (classHeader[1] !== classEnd[1]) {
    g0Diags.push({
      code: "M2005",
      severity: "error",
      message: `Identifier mismatch: model '${classHeader[1]}' closed with 'end ${classEnd[1]}'.`,
    });
  }

  // Compiler-backed Modelica structure scan via @modelscript/modelica
  let scanned: ReturnType<typeof scanModelicaStructure>;
  try {
    scanned = scanModelicaStructure(source);
    if (!scanned.className) {
      g0Diags.push({
        code: "M1001",
        severity: "error",
        message: "Modelica structural scanner found no valid class/model declaration.",
      });
    }
  } catch (err) {
    g0Diags.push({
      code: "M1001",
      severity: "error",
      message: `Modelica structural scan failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    scanned = {
      className: "",
      declarations: [],
      equations: [],
      initialEquations: [],
      localLineBySymbol: new Map(),
    };
  }

  // Collect explicit required symbols from rubric gateList (if any)
  const requiredSymbols: string[] = [];
  for (const g of env.rlvr.rubric.gateList ?? []) {
    for (const sym of g.requiredSymbols ?? []) requiredSymbols.push(sym);
    for (const sym of g.requiredInputs ?? []) requiredSymbols.push(sym);
    for (const sym of g.requiredOutputs ?? []) requiredSymbols.push(sym);
  }
  const minTokenCount = getGateMinTokens(env, "gate0_antihack", 6);

  // Anti-reward-hacking guard from @modelscript/runtime
  const hackAudit = detectRewardHacking({
    source,
    dialect: "modelica",
    requiredSymbols: requiredSymbols.length > 0 ? requiredSymbols : undefined,
    minTokenCount,
  });
  if (hackAudit.isRewardHacking) {
    for (const reason of hackAudit.reasons) {
      g0Diags.push({
        code: "RLVR_ANTI_HACK_DEGENERATE",
        severity: "error",
        message: `Anti-hack violation: ${reason}`,
      });
    }
  }

  const parsed = parseGeneralModelicaEquations(scanned, sampledParams);
  for (const err of parsed.parseErrors) {
    g0Diags.push(err);
  }

  // Additional constant-zero stub check on parsed equations
  const totalEqCount = parsed.algebraicEqs.size + parsed.differentialEqs.size;
  if (totalEqCount > 0) {
    const allAlgZero = [...parsed.algebraicEqs.values()].every((e) => isConstantZeroExpr(e.rhs));
    const allDiffZero = [...parsed.differentialEqs.values()].every((e) => isConstantZeroExpr(e.rhs));
    if (allAlgZero && allDiffZero) {
      g0Diags.push({
        code: "RLVR_ANTI_HACK_CONSTANT_ZERO",
        severity: "error",
        message: "Anti-hack violation: all model equations collapse to constant zero.",
      });
    }
  }

  const gate0: RlvrGateResult = {
    name: "gate0_parse_and_antihack",
    passed: g0Diags.filter((d) => d.severity === "error").length === 0,
    score: g0Diags.filter((d) => d.severity === "error").length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: {
      declarations: scanned.declarations.length,
      equations: scanned.equations.length,
      requiredSymbolCoverage: hackAudit.requiredSymbolCoverage,
    },
  };

  if (!gate0.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate0_parse_and_antihack",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: makeEmptyGate("gate1_structural_blt", w1),
        gate2_dynamic_simulation_stl: makeEmptyGate("gate2_dynamic_simulation_stl", w2),
      },
      diagnostics: [...g0Diags],
    };
  }

  // Gate 1: Balanced equations & general M6012 BLT algebraic loop detection
  const g1Diags: RlvrDiagnostic[] = [];
  const unknownVars = [...parsed.variables.keys()].filter((v) => !parsed.inputs.has(v));
  if (unknownVars.length > 0 && totalEqCount === 0 && scanned.equations.length === 0) {
    g1Diags.push({
      code: "M5001",
      severity: "error",
      message: `Model '${scanned.className}' declares ${unknownVars.length} unknown variable(s) but has 0 equations.`,
    });
  }

  const algVars = new Set(parsed.algebraicEqs.keys());
  const stateVars = new Set(parsed.differentialEqs.keys());
  const color = new Map<string, 0 | 1 | 2>();
  const topoOrder: string[] = [];
  const cycleNodes: string[] = [];

  const dfs = (u: string, stack: string[]): boolean => {
    color.set(u, 1);
    stack.push(u);
    const eq = parsed.algebraicEqs.get(u);
    if (eq) {
      for (const v of eq.deps) {
        if (!algVars.has(v) || stateVars.has(v)) continue;
        const c = color.get(v) ?? 0;
        if (c === 1) {
          const idx = stack.indexOf(v);
          cycleNodes.push(...stack.slice(idx), v);
          return true;
        }
        if (c === 0 && dfs(v, stack)) {
          return true;
        }
      }
    }
    stack.pop();
    color.set(u, 2);
    topoOrder.push(u);
    return false;
  };

  for (const v of algVars) {
    if ((color.get(v) ?? 0) === 0) {
      if (dfs(v, [])) break;
    }
  }

  if (cycleNodes.length > 0) {
    g1Diags.push({
      code: "M6012",
      severity: "error",
      message: `Algebraic loop detected in BLT structural analysis: ${cycleNodes.join(" -> ")}.`,
    });
  }

  const gate1: RlvrGateResult = {
    name: "gate1_structural_blt",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: {
      algebraicEquations: algVars.size,
      differentialStates: stateVars.size,
      unknownVariables: unknownVars.length,
    },
  };

  if (!gate1.passed) {
    return {
      envName: env.name,
      dialect: "modelica",
      seed,
      passed: false,
      reward: 0.0,
      failedGate: "gate1_structural_blt",
      rho: null,
      minCornerRho: null,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      gates: {
        gate0_parse_and_antihack: gate0,
        gate1_structural_blt: gate1,
        gate2_dynamic_simulation_stl: makeEmptyGate("gate2_dynamic_simulation_stl", w2),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    };
  }

  // Gate 2: Dynamic RK4 ODE simulation + StlMonitor evaluation
  const g2Diags: RlvrDiagnostic[] = [];
  const simGateSpec = env.rlvr.rubric.gateList?.find((g) => g.stlSpecs || g.stopTime !== undefined);
  const stopTime = simGateSpec?.stopTime ?? 5.0;
  const rawDt = simGateSpec?.dt ?? stopTime / 500;
  const steps = Math.min(2000, Math.max(50, Math.round(stopTime / Math.max(1e-6, rawDt))));
  const dt = stopTime / steps;

  const stateNames = [...parsed.differentialEqs.keys()].sort();
  const nStates = stateNames.length;
  const states = stateNames.map((s) => parsed.variables.get(s)?.start ?? 0.0);

  const baseEnv: Record<string, number> = {};
  for (const [k, v] of parsed.parameters.entries()) baseEnv[k] = v;
  for (const inp of parsed.inputs) {
    if (!(inp in baseEnv) && !parsed.algebraicEqs.has(inp)) {
      baseEnv[inp] = sampledParams[inp] ?? 1.0;
    }
  }

  const timeArr = new Float64Array(steps + 1);
  const trackedVars = [...new Set([...stateNames, ...topoOrder])];
  const signalArrays: Record<string, Float64Array> = {};
  for (const name of trackedVars) {
    signalArrays[name] = new Float64Array(steps + 1);
  }

  const evalSystem = (t: number, x: number[]): { dx: number[]; env: Record<string, number> } => {
    const evalEnv: Record<string, number> = { ...baseEnv, time: t };
    for (let i = 0; i < nStates; i++) {
      evalEnv[stateNames[i]!] = x[i]!;
    }
    for (const algVar of topoOrder) {
      const eq = parsed.algebraicEqs.get(algVar)!;
      evalEnv[algVar] = evalExpr(eq.rhs, evalEnv);
    }
    const dx = new Array<number>(nStates);
    for (let i = 0; i < nStates; i++) {
      const eq = parsed.differentialEqs.get(stateNames[i]!)!;
      dx[i] = evalExpr(eq.rhs, evalEnv);
    }
    return { dx, env: evalEnv };
  };

  let diverged = false;
  const tmpX = new Array<number>(nStates);

  for (let k = 0; k <= steps; k++) {
    const t = k * dt;
    timeArr[k] = t;
    const s1 = evalSystem(t, states);

    for (const name of trackedVars) {
      const val = s1.env[name] ?? NaN;
      signalArrays[name]![k] = val;
      if (!Number.isFinite(val) || Math.abs(val) > 1e9) {
        diverged = true;
      }
    }
    for (let i = 0; i < nStates; i++) {
      if (!Number.isFinite(s1.dx[i]!)) diverged = true;
    }
    if (diverged) break;
    if (k === steps) break;

    for (let i = 0; i < nStates; i++) tmpX[i] = states[i]! + 0.5 * dt * s1.dx[i]!;
    const s2 = evalSystem(t + 0.5 * dt, tmpX);

    for (let i = 0; i < nStates; i++) tmpX[i] = states[i]! + 0.5 * dt * s2.dx[i]!;
    const s3 = evalSystem(t + 0.5 * dt, tmpX);

    for (let i = 0; i < nStates; i++) tmpX[i] = states[i]! + dt * s3.dx[i]!;
    const s4 = evalSystem(t + dt, tmpX);

    for (let i = 0; i < nStates; i++) {
      states[i] = states[i]! + (dt / 6.0) * (s1.dx[i]! + 2.0 * s2.dx[i]! + 2.0 * s3.dx[i]! + s4.dx[i]!);
    }
  }

  let minRho: number | null = null;
  let stlRulesEvaluated = 0;

  if (diverged) {
    minRho = -1.0;
    g2Diags.push({
      code: "RLVR_SIM_DIVERGED",
      severity: "error",
      message: `Dynamic RK4 simulation of '${scanned.className}' diverged or produced non-finite values.`,
    });
  } else {
    const trace: TrajectoryTrace = { time: timeArr, signals: signalArrays };
    const stlRules: RlvrGeneralStlRule[] = [];
    for (const g of env.rlvr.rubric.gateList ?? []) {
      if (Array.isArray(g.stlSpecs)) {
        stlRules.push(...g.stlSpecs);
      }
    }

    if (stlRules.length > 0) {
      let worst = Infinity;
      for (const rule of stlRules) {
        if (!trace.signals[rule.signal]) {
          g2Diags.push({
            code: "RLVR_STL_MISSING_SIGNAL",
            severity: "error",
            message: `STL specification references unknown signal '${rule.signal}'.`,
          });
          worst = Math.min(worst, -1.0);
          continue;
        }
        const pred: StlFormula = StlMonitor.predicate(rule.signal, rule.op, rule.threshold);
        const interval: [number, number] = rule.interval ?? [0, stopTime];
        const formula: StlFormula =
          rule.kind === "eventually" ? StlMonitor.eventually(interval, pred) : StlMonitor.always(interval, pred);

        const evalRes = StlMonitor.evaluate(formula, trace);
        stlRulesEvaluated++;
        worst = Math.min(worst, evalRes.robustness);
        if (!evalRes.isSatisfied) {
          g2Diags.push({
            code: "RLVR_STL_VIOLATION",
            severity: "error",
            message:
              evalRes.diagnosticExplanation ??
              `STL rule (${rule.kind ?? "always"}[${interval[0]}, ${interval[1]}] ${rule.signal} ${rule.op} ${rule.threshold}) violated with rho=${evalRes.robustness.toFixed(4)}.`,
          });
        }
      }
      minRho = Number.isFinite(worst) ? Number(worst.toFixed(6)) : -1.0;
    } else {
      minRho = 1.0;
    }
  }

  const g2Passed = g2Diags.length === 0;
  const gate2: RlvrGateResult = {
    name: "gate2_dynamic_simulation_stl",
    passed: g2Passed,
    score: g2Passed ? 1.0 : 0.0,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      stopTime,
      steps,
      stateCount: nStates,
      diverged,
      stlRulesEvaluated,
      rho: minRho ?? 0,
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
  const passed = gate0.passed && gate1.passed && gate2.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "modelica",
    seed,
    passed,
    reward: totalReward,
    failedGate: gate2.passed ? null : "gate2_dynamic_simulation_stl",
    rho: minRho,
    minCornerRho: null,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_parse_and_antihack: gate0,
      gate1_structural_blt: gate1,
      gate2_dynamic_simulation_stl: gate2,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
  };
}

// ---------------------------------------------------------------------------
// Unified Multi-Dialect Dispatcher & Daemon Helpers
// ---------------------------------------------------------------------------

export function verifySubmissionForDialect(env: LoadedRlvrEnv, seed: number, source: string): RlvrVerdict {
  const dialect = detectRlvrDialect(env);
  switch (dialect) {
    case "scad":
      return verifyScadSubmission(env, seed, source);
    case "modelica":
      if (isAcslB2bMigrationEnv(env)) {
        return verifyAcslB2bSubmission(env, seed, source);
      }
      if (isBuckControllerEnv(env)) {
        return verifyModelicaSubmission(env, seed, source);
      }
      return verifyArbitraryModelicaSubmission(env, seed, source);
    case "spice":
      return verifyGenericOrSpiceSubmission(env, seed, source, "spice");
    case "generic":
      return verifyGenericOrSpiceSubmission(env, seed, source, "generic");
  }
}

export function checkDiagnosticsForDialect(
  env: LoadedRlvrEnv,
  source: string,
  seed?: number,
): { ok: boolean; diagnostics: RlvrDiagnostic[] } {
  const dialect = detectRlvrDialect(env);
  if (dialect === "modelica" && isBuckControllerEnv(env)) {
    const parsed = parseControllerModelica(source);
    const g0 = checkModelicaGate0(parsed, env.rlvr.rubric);
    const g1 = g0.passed ? checkModelicaGate1Blt(parsed, env.rlvr.rubric).result : null;
    const diagnostics = [...g0.diagnostics, ...(g1?.diagnostics ?? [])];
    return {
      ok: g0.passed && (g1 ? g1.passed : false),
      diagnostics,
    };
  }
  const verdict = verifySubmissionForDialect(env, seed ?? env.rlvr.procedural.defaultSeed, source);
  const g0 = Object.values(verdict.gates)[0];
  const g1 = Object.values(verdict.gates)[1];
  const diagnostics = [...(g0?.diagnostics ?? []), ...(g1?.diagnostics ?? [])];
  return {
    ok: Boolean(g0?.passed && (g1 ? g1.passed : true)),
    diagnostics,
  };
}

export function runPublicCheckForDialect(
  env: LoadedRlvrEnv,
  publicParams: Record<string, number>,
  source: string,
): Record<string, unknown> {
  const dialect = detectRlvrDialect(env);
  if (dialect === "modelica" && isBuckControllerEnv(env)) {
    const parsed = parseControllerModelica(source);
    const g0 = checkModelicaGate0(parsed, env.rlvr.rubric);
    if (!g0.passed) {
      return { ok: false, diagnostics: g0.diagnostics };
    }
    const { result: g1, topoOrder } = checkModelicaGate1Blt(parsed, env.rlvr.rubric);
    if (!g1.passed) {
      return { ok: false, diagnostics: g1.diagnostics };
    }
    const sim = simulateBuckClosedLoop(
      parsed,
      topoOrder,
      {
        Vin: publicParams["Vin"] ?? 48.0,
        Vref: publicParams["Vref"] ?? 12.0,
        L: publicParams["L"] ?? 0.00022,
        C: publicParams["C"] ?? 0.001,
        R_L: publicParams["R_L"] ?? 0.35,
        R_load: publicParams["R_load"] ?? 4.0,
        tStep: 999.0,
        iLoadStep: 0.0,
        vInRipple: 0.0,
      },
      {
        stopTime: 0.015,
        dt: 0.00001,
        stl: env.rlvr.rubric.gates.gate2_hidden_simulation_stl.stl,
      },
    );
    return {
      ok: !sim.diverged,
      vOutMin: Number(sim.vOutMin.toFixed(4)),
      vOutMax: Number(sim.vOutMax.toFixed(4)),
      vOutFinal: Number(sim.vOutFinal.toFixed(4)),
      dutyFinal: Number(sim.dutyFinal.toFixed(4)),
      diverged: sim.diverged,
    };
  }

  if (dialect === "scad") {
    // Public geometry check ONLY (never exposes hidden KeepOutZone obstacle)
    const cleaned = stripScadComments(source);
    const substituted = substituteScadTemplates(cleaned, publicParams);
    const evalResult = new ScadEvaluator(tokenizeScad(substituted)).evaluateRoot(publicParams);
    const additives = evalResult.primitives.filter((p) => !p.subtractive && !p.degenerate);
    const subtractives = evalResult.primitives.filter((p) => p.subtractive && !p.degenerate);
    const connectedComponents = countConnectedComponents(additives);
    const netVolumeCm3 = estimateNetVolumeCm3(additives, subtractives);
    return {
      ok: evalResult.parseErrors.length === 0 && connectedComponents === 1 && netVolumeCm3 > 0,
      connectedComponents,
      netVolumeCm3: Number(netVolumeCm3.toFixed(4)),
      maxVolumeCm3: publicParams["max_volume_cm3"] ?? null,
      diagnostics: evalResult.parseErrors,
    };
  }

  const diag = checkDiagnosticsForDialect(env, source);
  return { ok: diag.ok, diagnostics: diag.diagnostics };
}
