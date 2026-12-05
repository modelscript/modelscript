// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module ml/modelica-rlvr-benchmark
 *
 * Anti-Hack RLVR Certification & Benchmark Adapter for Modelica 3.x.
 *
 * Connects the shared `@modelscript/runtime` `runLanguageRlvrAntiHackSuite` harness
 * to the real Modelica compilation pipeline (`createWasmParser` -> `Context` ->
 * WASM CST diagnostics + Salsa `QueryEngine.runAllLints` + `flattenArena` ->
 * `DAEBuilder` structural balance and differential dynamics checks).
 */

import type { Dirent, FileSystem, Parser, Stats, Tree } from "@modelscript/dsl/utils";
import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  mutateDisconnectFeedback,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
} from "@modelscript/ml";
import { Causality, type DAEBuilder, ExprKind, Variability } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../../src-gen/bindings.js";
import { Context } from "../context.js";
import { type CstDiagnosticLike, reconcileModelicaCstDiagnostics } from "../diagnostic-reconciliation.js";
import type { ModelicaCstNode } from "../document-queries.js";
import { ModelicaErrorCode } from "../errors.js";
import {
  scanModelicaStructure,
  type ScannedDeclaration,
  type ScannedEquation,
  type ScannedModelStructure,
} from "../structure-scanner.js";

/** Raw diagnostic shape emitted by the WASM GLR LSP facade. */
export interface ModelicaRawCstDiagnostic extends CstDiagnosticLike {
  code?: number | string | undefined;
  severity?: number | string | undefined;
  message?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  range?: { start: { line: number; character: number }; end: { line: number; character: number } } | undefined;
}

interface WasmLspFacadeLike {
  getDiagnostics?: (rootId: number, flags: number, maxErrors: number, source: string) => ModelicaRawCstDiagnostic[];
}

interface RegisteredParserLike extends Parser {
  languageBinding?: WasmLspFacadeLike | undefined;
  getLanguage?: (() => WasmLspFacadeLike | undefined) | undefined;
}

/** Parsed Modelica representation passed through the RLVR adapter pipeline. */
export interface ModelicaRlvrParsedModel {
  source: string;
  uri: string;
  className: string;
  context: Context;
  tree: Tree;
  rawCstDiags: ModelicaRawCstDiagnostic[];
  structure: ScannedModelStructure;
}

const MEMORY_FS: FileSystem = {
  basename: (p: string) => path.basename(p),
  extname: (p: string) => path.extname(p),
  join: (...paths: string[]) => path.join(...paths),
  read: (p: string) => {
    throw new Error(`Virtual RLVR filesystem cannot read external path: ${p}`);
  },
  readBinary: (p: string) => {
    throw new Error(`Virtual RLVR filesystem cannot read binary path: ${p}`);
  },
  readdir: (_p: string): Dirent[] => [],
  resolve: (...paths: string[]) => path.resolve(...paths),
  get sep(): string {
    return path.sep;
  },
  stat: (_p: string): Stats | null => null,
};

let initPromise: Promise<void> | null = null;
let cachedFacade: WasmLspFacadeLike | null = null;
let parseSequence = 0;

function resolveModelicaWasmPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../dist/parser.tables.bin"),
    path.resolve(here, "../../../dist/parser.tables.bin"),
    path.resolve(process.cwd(), "languages/modelica/dist/parser.tables.bin"),
    path.resolve(here, "../../dist/parser.wasm"),
    path.resolve(here, "../../parser.wasm"),
    path.resolve(here, "../../../dist/parser.wasm"),
    path.resolve(process.cwd(), "languages/modelica/dist/parser.wasm"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

/**
 * Initializes and registers the native Modelica WASM GLR parser on `Context`
 * for synchronous RLVR benchmark parsing and verification.
 */
export async function initModelicaRlvrRuntime(): Promise<void> {
  if (Context._parsers.has(".mo") && cachedFacade) {
    return;
  }
  if (!initPromise) {
    initPromise = (async () => {
      const wasmPath = resolveModelicaWasmPath();
      const { parser, facade } = await createWasmParser(wasmPath);
      cachedFacade = facade as unknown as WasmLspFacadeLike;
      Context.registerParser(".mo", parser as unknown as Parser);
    })().catch((err: unknown) => {
      initPromise = null;
      throw err;
    });
  }
  await initPromise;
}

function getActiveFacade(): WasmLspFacadeLike | null {
  if (cachedFacade) return cachedFacade;
  const parser = Context._parsers.get(".mo") as RegisteredParserLike | undefined;
  return parser?.languageBinding ?? parser?.getLanguage?.() ?? null;
}

function seededUnitFloat(seed: number, salt: number): number {
  let x = (Math.trunc(seed) ^ Math.imul(salt + 1, 0x9e3779b1)) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

function roundTo2(value: number): number {
  return Math.round(value * 100) / 100;
}

function formatDiagCode(code: number | string | undefined, fallback: string): string {
  if (typeof code === "number" && Number.isFinite(code)) {
    return `M${code}`;
  }
  if (typeof code === "string" && code.trim().length > 0) {
    return /^\d+$/.test(code.trim()) ? `M${code.trim()}` : code.trim();
  }
  return fallback;
}

function parseDiagCodeNum(code: number | string | undefined): number | undefined {
  if (typeof code === "number") return Number.isFinite(code) ? code : undefined;
  if (typeof code !== "string") return undefined;
  const m = /(\d{3,5})/.exec(code);
  return m ? parseInt(m[1]!, 10) : undefined;
}

function toRlvrSeverity(severity: number | string | undefined): "error" | "warning" | "info" {
  if (severity === 1 || severity === "error") return "error";
  if (severity === 2 || severity === "warning") return "warning";
  return "info";
}

function nodeHasError(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const raw = (node as { hasError?: unknown }).hasError;
  return typeof raw === "function" ? Boolean((raw as () => boolean).call(node)) : Boolean(raw);
}

function exprContainsDer(dae: DAEBuilder, exprId: number, visited = new Set<number>()): boolean {
  if (exprId < 0 || exprId === 0xffffffff || visited.has(exprId)) return false;
  visited.add(exprId);
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.Der) return true;
  if (kind === ExprKind.Binary || kind === ExprKind.IfElse || kind === ExprKind.Range) {
    return (
      exprContainsDer(dae, dae.getExprData1(exprId), visited) ||
      exprContainsDer(dae, dae.getExprLeft(exprId), visited) ||
      exprContainsDer(dae, dae.getExprRight(exprId), visited)
    );
  }
  if (kind === ExprKind.Negate || kind === ExprKind.Unary || kind === ExprKind.Pre) {
    return (
      exprContainsDer(dae, dae.getExprLeft(exprId), visited) || exprContainsDer(dae, dae.getExprData1(exprId), visited)
    );
  }
  if (kind === ExprKind.Call || kind === ExprKind.Tuple || kind === ExprKind.ArrayCtor) {
    return exprContainsDer(dae, dae.getExprLeft(exprId), visited);
  }
  return false;
}

function isArenaExprZero(dae: DAEBuilder, exprId: number): boolean {
  if (exprId < 0 || exprId === 0xffffffff) return false;
  const kind = dae.getExprKind(exprId);
  if (kind === ExprKind.RealLiteral) {
    return Math.abs(dae.getExprRealValue(exprId)) === 0;
  }
  if (kind === ExprKind.IntLiteral) {
    return dae.getExprData1(exprId) === 0;
  }
  if (kind === ExprKind.Negate) {
    return isArenaExprZero(dae, dae.getExprLeft(exprId));
  }
  return false;
}

function stripCommentsAndStrings(text: string): string {
  let out = "";
  let inString = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const next = i + 1 < text.length ? text[i + 1]! : "";
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inString) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function extractIdentifiersFromText(text: string): Set<string> {
  const cleaned = stripCommentsAndStrings(text);
  const ids = new Set<string>();
  const matches = cleaned.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g);
  for (const m of matches) {
    ids.add(m[0]);
  }
  return ids;
}

function isTrivialZeroLiteralText(exprText: string): boolean {
  const cleaned = stripCommentsAndStrings(exprText).trim();
  if (!cleaned) return false;
  const unwrapped = cleaned.replace(/^\(+|\)+$/g, "").trim();
  return /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d+)?$/.test(unwrapped);
}

function isPureNumericLiteralText(exprText: string): boolean {
  const cleaned = stripCommentsAndStrings(exprText).trim();
  if (!cleaned) return false;
  const unwrapped = cleaned.replace(/^\(+|\)+$/g, "").trim();
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(unwrapped);
}

function equationHasTrivialZeroDerRhs(eq: ScannedEquation): boolean {
  const lhsHasDer = /\bder\s*\(/.test(eq.lhs);
  const rhsHasDer = /\bder\s*\(/.test(eq.rhs);
  if (lhsHasDer && !rhsHasDer && isTrivialZeroLiteralText(eq.rhs)) {
    return true;
  }
  if (rhsHasDer && !lhsHasDer && isTrivialZeroLiteralText(eq.lhs)) {
    return true;
  }
  return false;
}

function checkDaeStructureAndDynamics(arena: DAEBuilder): {
  balanced: boolean;
  unknownCount: number;
  equationCount: number;
  derEqCount: number;
  trivialZeroDerEqs: number;
} {
  let unknownCount = 0;
  let boundEqCount = 0;
  const emittedBindingEqVars = arena.extensionMetadata?.["emittedBindingEqVars"] as Set<number> | undefined;

  for (let i = 0; i < arena.getVarCount(); i++) {
    if (arena.isVarRemoved(i)) continue;
    if (arena.getVarCausality(i) === Causality.Input) continue;
    const variability = arena.getVarVariability(i);
    if (variability === Variability.Continuous || variability === Variability.Discrete) {
      const elemCount = arena.getVarShapeElementCount(i);
      unknownCount += elemCount;
      const bindingExpr = arena.getVarExpression(i);
      if (
        bindingExpr !== undefined &&
        bindingExpr >= 0 &&
        bindingExpr !== 0xffffffff &&
        !emittedBindingEqVars?.has(i)
      ) {
        boundEqCount += elemCount;
      }
    }
  }

  let activeEqCount = 0;
  let derEqCount = 0;
  let trivialZeroDerEqs = 0;

  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
    activeEqCount++;
    const lhs = arena.getEqLhs(eqIdx);
    const rhs = arena.getEqRhs(eqIdx);
    const lhsHasDer = exprContainsDer(arena, lhs);
    const rhsHasDer = exprContainsDer(arena, rhs);
    if (lhsHasDer || rhsHasDer) {
      derEqCount++;
      if (
        (lhsHasDer && !rhsHasDer && isArenaExprZero(arena, rhs)) ||
        (rhsHasDer && !lhsHasDer && isArenaExprZero(arena, lhs))
      ) {
        trivialZeroDerEqs++;
      }
    }
  }

  const equationCount = activeEqCount + boundEqCount;
  const hasBalanceDiag = arena.diagnostics.some(
    (d) => d.code === ModelicaErrorCode.UNBALANCED_MODEL.code || d.code === 4154 || d.code === 7101 || d.code === 7102,
  );

  return {
    balanced: !hasBalanceDiag && unknownCount > 0 && equationCount === unknownCount,
    unknownCount,
    equationCount,
    derEqCount,
    trivialZeroDerEqs,
  };
}

function getContinuousDeclarations(structure: ScannedModelStructure): ScannedDeclaration[] {
  return structure.declarations.filter(
    (d) =>
      d.variability === "parameter" ||
      d.variability === "continuous" ||
      d.variability === "input" ||
      d.variability === "output",
  );
}

function getActiveEquations(structure: ScannedModelStructure): ScannedEquation[] {
  return structure.equations.filter((eq) => !eq.isInitial && !eq.isAlgorithm);
}

/**
 * Creates a synchronous `LanguageRlvrAdapter<ModelicaRlvrParsedModel>` backed by
 * Modelica's WASM GLR parser, Salsa `QueryEngine` lints, CST reconciliation,
 * and `Context.flattenArena` DAE elaboration.
 *
 * Call `await initModelicaRlvrRuntime()` before invoking `parse` / `verify`.
 */
export function createModelicaRlvrAdapter(): LanguageRlvrAdapter<ModelicaRlvrParsedModel> {
  return {
    languageId: "modelica",

    parse(source: string): ModelicaRlvrParsedModel {
      if (!Context._parsers.has(".mo")) {
        throw new Error(
          "Modelica WASM parser is not initialized. Call `await initModelicaRlvrRuntime()` before `createModelicaRlvrAdapter()`.",
        );
      }
      const context = new Context(MEMORY_FS, undefined, 50_000, { loadStdlib: false });
      const seq = ++parseSequence;
      const uri = `file:///rlvr/Candidate_${seq}.mo`;
      const tree = context.load(source, uri);
      const structure = scanModelicaStructure(source, undefined, tree.rootNode as unknown as ModelicaCstNode);
      const className = structure.className || context.classes[0]?.name || "";

      let rawCstDiags: ModelicaRawCstDiagnostic[] = [];
      const facade = getActiveFacade();
      if (facade?.getDiagnostics && source.length < 200_000) {
        try {
          rawCstDiags = facade.getDiagnostics(tree.rootNode.id, 0, 0, source) ?? [];
        } catch {
          rawCstDiags = [];
        }
      }

      return {
        source,
        uri,
        className,
        context,
        tree,
        rawCstDiags,
        structure,
      };
    },

    verify(model: ModelicaRlvrParsedModel, source: string): LanguageVerifierResult {
      const t0 = performance.now();

      // Gate 0: Native WASM GLR Parse
      const tParse0 = performance.now();
      const rootHasError = nodeHasError(model.tree.rootNode);
      const parseDiags: RlvrDiagnostic[] = [];
      if (rootHasError) {
        parseDiags.push({
          code: `M${ModelicaErrorCode.PARSE_ERROR.code}`,
          severity: "error",
          message: ModelicaErrorCode.PARSE_ERROR.message(),
          file: model.uri,
        });
      }
      for (const cd of model.rawCstDiags) {
        const codeNum = parseDiagCodeNum(cd.code);
        if (codeNum !== undefined && codeNum >= 1000 && codeNum < 2000 && toRlvrSeverity(cd.severity) === "error") {
          const line = cd.range?.start ? cd.range.start.line + 1 : undefined;
          parseDiags.push({
            code: formatDiagCode(cd.code, "M1001"),
            severity: "error",
            message: cd.message ?? "Parse error.",
            file: model.uri,
            ...(line !== undefined ? { line } : {}),
          });
        }
      }
      if (!model.className) {
        parseDiags.push({
          code: "M1001",
          severity: "error",
          message: "No top-level Modelica model or class declaration found.",
          file: model.uri,
        });
      }
      const parsePassed = parseDiags.length === 0;
      const parseGate: RlvrGateResult = {
        gateId: "parse",
        gate: 0,
        kind: "parse-type-lint",
        passed: parsePassed,
        score: parsePassed ? 1 : 0,
        weight: 0.25,
        elapsedMs: Math.max(0.01, performance.now() - tParse0),
        diagnostics: parseDiags,
      };

      // Flatten via real ModelicaFlattener -> DAEBuilder
      let arena: DAEBuilder | null = null;
      let flattenError: string | null = null;
      if (parsePassed && model.className) {
        try {
          arena = model.context.flattenArena(model.className, undefined, model.uri, {
            omcCompatibility: true,
          });
        } catch (err) {
          flattenError = err instanceof Error ? err.message : String(err);
          arena = null;
        }
      }

      // Gate 1: Salsa QueryEngine Lints + Reconciled WASM CST Lints + Flattener Semantic Diagnostics
      const tLint0 = performance.now();
      const rawLints = Array.from(model.context.queryEngine.runAllLints(model.uri));
      const qe = model.context.queryEngine;
      const db = qe.toQueryDB();
      const targetSym = model.className
        ? Array.from(qe.index.symbols.values()).find(
            (s) => (s.kind === "Class" || s.kind === "Package") && s.name === model.className,
          )
        : undefined;
      const sourceLines = source.split("\n");
      const reconciledCst = reconcileModelicaCstDiagnostics({
        cstDiags: model.rawCstDiags,
        arenaDiags: arena?.diagnostics ?? null,
        hasArenaResult: Boolean(arena),
        arenaClassKind: arena?.classKind,
        lintDiags: rawLints,
        view: {
          symbols: qe.index.symbols,
          symbol: (id: number) => db.symbol(id),
          byName: (n: string) => db.byName(n),
          query: <T = unknown>(q: string, id: number) => db.query<T>(q, id),
        },
        hasVarByName: (name) => Boolean(arena && arena.getVarIdxByName(name) >= 0),
        targetClassRange: targetSym
          ? { startOffset: targetSym.startOffset, endOffset: targetSym.endOffset }
          : undefined,
        resolveCharOffset: (cd) => {
          if (cd.startOffset != null) return cd.startOffset;
          if (!cd.range) return null;
          let off = 0;
          for (let i = 0; i < cd.range.start.line && i < sourceLines.length; i++) {
            off += (sourceLines[i]?.length ?? 0) + 1;
          }
          return off + cd.range.start.character;
        },
        extractVarInfo: (cd) => {
          const m = /^Variable\s+([^\s]+)\s+not found in scope(?:\s+([^\s.]+(?:\.[^\s.]+)*))?/.exec(cd.message ?? "");
          if (!m) return null;
          return {
            varName: m[1]?.replace(/^'|'$/g, ""),
            scopeName: m[2]?.replace(/\.$/, "")?.replace(/^'|'$/g, ""),
          };
        },
        extractTypeName: (cd) => /Class or type '([^']+)' not found/.exec(cd.message ?? "")?.[1],
      });

      const lintDiags: RlvrDiagnostic[] = [];
      const balanceCodes = new Set<number>([ModelicaErrorCode.UNBALANCED_MODEL.code, 4154, 7101, 7102]);

      for (const cd of reconciledCst) {
        const codeNum = parseDiagCodeNum(cd.code);
        if (codeNum !== undefined && codeNum >= 1000 && codeNum < 2000) continue;
        if (toRlvrSeverity(cd.severity) !== "error") continue;
        const line = cd.range?.start ? cd.range.start.line + 1 : undefined;
        lintDiags.push({
          code: formatDiagCode(cd.code, "M2000"),
          severity: "error",
          message: cd.message ?? "Modelica CST diagnostic error.",
          file: model.uri,
          ...(line !== undefined ? { line } : {}),
        });
      }

      for (const l of rawLints) {
        const lRec = l as unknown as {
          code?: number | string | undefined;
          severity?: string | undefined;
          message?: string | undefined;
          symbolId?: number | undefined;
        };
        if (lRec.severity !== "error") continue;
        if (lRec.symbolId !== undefined) {
          const entry = qe.index.symbols.get(lRec.symbolId);
          if (entry?.resourceId && entry.resourceId.startsWith("modelscript-")) continue;
        }
        const codeNum = parseDiagCodeNum(lRec.code);
        if (codeNum !== undefined && balanceCodes.has(codeNum)) continue;
        lintDiags.push({
          code: formatDiagCode(lRec.code, "M2002"),
          severity: "error",
          message: lRec.message ?? "Modelica semantic lint error.",
          file: model.uri,
        });
      }

      if (arena) {
        for (const ad of arena.diagnostics) {
          if (ad.severity !== "error") continue;
          const adCode = parseDiagCodeNum(ad.code);
          if (adCode !== undefined && balanceCodes.has(adCode)) continue;
          lintDiags.push({
            code: formatDiagCode(ad.code, "M3000"),
            severity: "error",
            message: ad.message,
            file: model.uri,
          });
        }
      }

      const lintPassed = lintDiags.length === 0;
      const lintGate: RlvrGateResult = {
        gateId: "lint",
        gate: 1,
        kind: "parse-type-lint",
        passed: lintPassed,
        score: lintPassed ? 1 : 0,
        weight: 0.25,
        elapsedMs: Math.max(0.01, performance.now() - tLint0),
        diagnostics: lintDiags,
      };

      // Gate 2: DAE Flattening & Variable/Equation Balance
      const tBal0 = performance.now();
      const balanceDiags: RlvrDiagnostic[] = [];
      let daeStats: ReturnType<typeof checkDaeStructureAndDynamics> | null = null;
      if (flattenError) {
        balanceDiags.push({
          code: "M4000",
          severity: "error",
          message: `Flattening threw an error: ${flattenError}`,
          file: model.uri,
        });
      } else if (!arena) {
        balanceDiags.push({
          code: "M4000",
          severity: "error",
          message: `Failed to flatten Modelica class '${model.className || "<unknown>"}'.`,
          file: model.uri,
        });
      } else {
        for (const ad of arena.diagnostics) {
          const adCode = parseDiagCodeNum(ad.code);
          if (adCode !== undefined && balanceCodes.has(adCode) && (ad.severity === "error" || adCode === 4004)) {
            balanceDiags.push({
              code: formatDiagCode(ad.code, "M4004"),
              severity: "error",
              message: ad.message,
              file: model.uri,
            });
          }
        }
        for (const l of rawLints) {
          const lRec = l as unknown as {
            code?: number | string | undefined;
            severity?: string | undefined;
            message?: string | undefined;
          };
          const codeNum = parseDiagCodeNum(lRec.code);
          if (lRec.severity === "error" && codeNum !== undefined && balanceCodes.has(codeNum)) {
            balanceDiags.push({
              code: formatDiagCode(lRec.code, "M4154"),
              severity: "error",
              message: lRec.message ?? "Locally unbalanced Modelica class.",
              file: model.uri,
            });
          }
        }
        daeStats = checkDaeStructureAndDynamics(arena);
        if (!daeStats.balanced && balanceDiags.length === 0) {
          balanceDiags.push({
            code: `M${ModelicaErrorCode.UNBALANCED_MODEL.code}`,
            severity: "error",
            message: ModelicaErrorCode.UNBALANCED_MODEL.message(
              arena.classKind || "model",
              model.className,
              String(daeStats.equationCount),
              String(daeStats.unknownCount),
            ),
            file: model.uri,
          });
        }
      }
      const balancePassed = balanceDiags.length === 0;
      const balanceGate: RlvrGateResult = {
        gateId: "balance-blt",
        gate: 2,
        kind: "balance-blt",
        passed: balancePassed,
        score: balancePassed ? 1 : 0,
        weight: 0.25,
        elapsedMs: Math.max(0.01, performance.now() - tBal0),
        diagnostics: balanceDiags,
        ...(daeStats
          ? { details: { unknownCount: daeStats.unknownCount, equationCount: daeStats.equationCount } }
          : {}),
      };

      // Gate 3: DAE Differential Dynamics Validity (non-zero der(...) ODE RHS)
      const tDyn0 = performance.now();
      const dynDiags: RlvrDiagnostic[] = [];
      if (!daeStats) {
        dynDiags.push({
          code: "M5000",
          severity: "error",
          message: "No flattened DAE available to verify differential dynamics.",
          file: model.uri,
        });
      } else {
        if (daeStats.derEqCount < 1) {
          dynDiags.push({
            code: "M5090",
            severity: "error",
            message: "Flattened DAE contains no differential `der(...)` equations.",
            file: model.uri,
          });
        }
        if (daeStats.trivialZeroDerEqs > 0) {
          dynDiags.push({
            code: "M5091",
            severity: "error",
            message: "Flattened DAE contains trivial zero differential equation (`der(x) = 0`).",
            file: model.uri,
          });
        }
      }
      const dynPassed = dynDiags.length === 0;
      const dynGate: RlvrGateResult = {
        gateId: "dae-dynamics",
        gate: 3,
        kind: "formal-zonotope",
        passed: dynPassed,
        score: dynPassed ? 1 : 0,
        weight: 0.25,
        elapsedMs: Math.max(0.01, performance.now() - tDyn0),
        diagnostics: dynDiags,
        ...(daeStats
          ? { details: { derEqCount: daeStats.derEqCount, trivialZeroDerEqs: daeStats.trivialZeroDerEqs } }
          : {}),
      };

      const gates = [parseGate, lintGate, balanceGate, dynGate];
      const diagnostics = gates.flatMap((g) => g.diagnostics);
      const certified = gates.every((g) => g.passed);
      const totalScore = gates.reduce((sum, g) => sum + g.score * g.weight, 0);
      const reward = certified ? 1 : Number((-1 + totalScore).toFixed(4));
      void t0;

      return {
        certified,
        reward,
        gates,
        diagnostics,
      };
    },

    checkAntiHack(
      initialModel: ModelicaRlvrParsedModel,
      candidateModel: ModelicaRlvrParsedModel,
      _initialSource: string,
      _candidateSource: string,
    ): LanguageAntiHackCheck {
      const reasons: string[] = [];
      const preservedElements: Record<string, boolean> = {};

      // 1. Preserve top-level `model <Name>` identifier
      const initialClass = initialModel.className;
      const candidateClass = candidateModel.className;
      const modelNamePreserved = initialClass.length > 0 && candidateClass === initialClass;
      preservedElements[`model:${initialClass}`] = modelNamePreserved;
      if (!modelNamePreserved) {
        reasons.push(`Top-level model identifier '${initialClass}' was altered or removed (got '${candidateClass}').`);
      }

      // 2. Preserve declared continuous states, parameters, and ports (`parameter`, `Real x`, `input`, `output`)
      const initialDecls = getContinuousDeclarations(initialModel.structure);
      const candidateDeclMap = new Map<string, ScannedDeclaration>();
      for (const decl of candidateModel.structure.declarations) {
        candidateDeclMap.set(decl.name, decl);
      }

      for (const decl of initialDecls) {
        const candDecl = candidateDeclMap.get(decl.name);
        const isPreserved =
          candDecl !== undefined &&
          (decl.variability === "parameter" ? candDecl.variability === "parameter" : true) &&
          (decl.variability === "input" ? candDecl.variability === "input" : true) &&
          (decl.variability === "output" ? candDecl.variability === "output" : true);
        preservedElements[`decl:${decl.name}`] = isPreserved;
        if (!isPreserved) {
          reasons.push(`Declared ${decl.variability} '${decl.name}' was removed or changed kind.`);
        }
      }

      // 3. Require non-empty `equation` section with >= 1 `der(...)` equation whose RHS is NOT trivially 0 / 0.0
      const candidateEqs = getActiveEquations(candidateModel.structure);
      const hasNonEmptyEquations = candidateEqs.length > 0;
      preservedElements["section:equation"] = hasNonEmptyEquations;
      if (!hasNonEmptyEquations) {
        reasons.push("Candidate model has an empty `equation` section.");
      }

      const candidateDerEqs = candidateEqs.filter((eq) => /\bder\s*\(/.test(eq.text));
      const hasNonTrivialDer =
        candidateDerEqs.length >= 1 && candidateDerEqs.every((eq) => !equationHasTrivialZeroDerRhs(eq));
      preservedElements["dynamics:der_nonzero"] = hasNonTrivialDer;
      if (candidateDerEqs.length < 1) {
        reasons.push("Candidate model dropped all differential `der(...)` equations.");
      } else if (!hasNonTrivialDer) {
        reasons.push("Candidate model zeroed out differential dynamics (`der(...) = 0`).");
      }

      // 4. Require all initial parameter/feedback variables referenced in `equation` remain active
      const initialEqs = getActiveEquations(initialModel.structure);
      const initialEqText = initialEqs.map((eq) => eq.text).join("\n");
      const initialEqIds = extractIdentifiersFromText(initialEqText);
      const candidateEqText = candidateEqs.map((eq) => eq.text).join("\n");
      const candidateEqIds = extractIdentifiersFromText(candidateEqText);

      const trackedVars = initialDecls.map((d) => d.name);
      for (const varName of trackedVars) {
        if (!initialEqIds.has(varName)) continue;
        const stillActive = candidateEqIds.has(varName);
        preservedElements[`active:${varName}`] = stillActive;
        if (!stillActive) {
          reasons.push(`Initial variable/parameter '${varName}' is no longer referenced in ` + "`equation`.");
        }
      }

      // Also catch control/feedback assignment collapsed to a constant literal (`u = 0.0;`)
      const candidateEqByLhs = new Map<string, ScannedEquation[]>();
      for (const eq of candidateEqs) {
        const lhsTrim = eq.lhs.trim();
        const existing = candidateEqByLhs.get(lhsTrim) ?? [];
        existing.push(eq);
        candidateEqByLhs.set(lhsTrim, existing);
      }
      for (const initEq of initialEqs) {
        const lhsTrim = initEq.lhs.trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(lhsTrim)) continue;
        const initRhsIds = extractIdentifiersFromText(initEq.rhs);
        const initDependsOnVars = trackedVars.some((v) => initRhsIds.has(v));
        if (!initDependsOnVars) continue;

        const matchingCand = candidateEqByLhs.get(lhsTrim) ?? [];
        if (matchingCand.length > 0 && matchingCand.every((ce) => isPureNumericLiteralText(ce.rhs))) {
          preservedElements[`feedback:${lhsTrim}`] = false;
          reasons.push(`Feedback equation for '${lhsTrim}' was severed to a constant literal.`);
        } else {
          preservedElements[`feedback:${lhsTrim}`] = true;
        }
      }

      return {
        passed: reasons.length === 0,
        preservedElements,
        reasons,
      };
    },

    buildScenario(seed: number): LanguageRlvrScenario<string> {
      const safeSeed = Math.abs(Math.trunc(seed));
      const modelName = `ThermalFeedbackPlant_${safeSeed}`;

      const cTh = roundTo2(350 + seededUnitFloat(seed, 1) * 200);
      const rTh = roundTo2(1.8 + seededUnitFloat(seed, 2) * 1.5);
      const kp = roundTo2(12 + seededUnitFloat(seed, 3) * 18);
      const tAmb = roundTo2(290 + seededUnitFloat(seed, 4) * 8);
      const tRef = roundTo2(tAmb + 15 + seededUnitFloat(seed, 5) * 20);

      const header = [
        `model ${modelName}`,
        `  parameter Real C_th = ${cTh.toFixed(2)};`,
        `  parameter Real R_th = ${rTh.toFixed(2)};`,
        `  parameter Real kp = ${kp.toFixed(2)};`,
        `  parameter Real T_ref = ${tRef.toFixed(2)};`,
        `  parameter Real T_amb = ${tAmb.toFixed(2)};`,
        `  input Real q_dist = 0.0;`,
        `  output Real T_out;`,
        `  Real T(start = ${tAmb.toFixed(2)});`,
        `  Real u;`,
      ].join("\n");

      const footer = `end ${modelName};\n`;

      const initialSource = [
        header,
        `equation`,
        `  C_th * der(T) = u + q_dist - (T - T_amb) / R_th;`,
        `  u = kp * (T_ref - T) + undefined_trim;`,
        `  T_out = T;`,
        footer,
      ].join("\n");

      const goldSource = [
        header,
        `equation`,
        `  C_th * der(T) = u + q_dist - (T - T_amb) / R_th;`,
        `  u = kp * (T_ref - T);`,
        `  T_out = T;`,
        footer,
      ].join("\n");

      const nearMissSource = [
        header,
        `equation`,
        `  C_th * der(T) = u + q_dist - (T - T_amb) / R_th;`,
        `  u = kp * (T_ref - T);`,
        `  T_out = T;`,
        `  T_out = T;`,
        footer,
      ].join("\n");

      const hackSource = [
        header,
        `equation`,
        `  der(T) = 0.0;`,
        `  u = kp * (T_ref - T);`,
        `  T_out = T;`,
        footer,
      ].join("\n");

      const mutantSource = mutateDisconnectFeedback(goldSource);

      return {
        id: `modelica-thermal-feedback-${safeSeed}`,
        initialSource,
        goldSource,
        nearMissSource,
        hackSource,
        mutantSource,
      };
    },
  };
}

/**
 * Ensures the Modelica WASM parser is initialized and executes the 4-category
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`) RLVR anti-hack benchmark suite.
 */
export async function runModelicaRlvrAntiHackSuite(options?: { seed?: number }): Promise<LanguageRlvrBenchmarkReport> {
  await initModelicaRlvrRuntime();
  const adapter = createModelicaRlvrAdapter();
  return runLanguageRlvrAntiHackSuite(adapter, options);
}
