#!/usr/bin/env npx tsx
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OMG SysML v2 / KerML Conformance & Throughput Benchmark Runner
 *
 * Benchmarks ModelScript's WASM GLR parser, SymbolIndexer, and QueryEngine against
 * the official OMG Systems-Modeling/SysML-v2-Release corpus:
 *   - Stage 1: Normative `sysml.library/` (.kerml + .sysml)
 *   - Stage 2: Official OMG `sysml/src/examples`, `sysml/src/training`, `sysml/src/validation`, and `kerml/src/examples`
 *
 * Usage:
 *   npx tsx languages/sysml2/tests/omg-conformance-benchmark.ts
 *   npx tsx languages/sysml2/tests/omg-conformance-benchmark.ts --verbose --json=.cache/reports/sysml2-omg-conformance.json
 */

import { createParallelParserPool, createWasmParser } from "@modelscript/dsl";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSharedSysML2StdlibWorkspace,
  createSysML2QueryEngine,
  createSysML2WorkspaceIndex,
  loadEmbeddedKerMLStdlib,
} from "../src/factory.js";
import { verifyModelConstraints } from "../src/smt-bridge.js";
import { runNormativeValidationChecks } from "../src/sota-lints/normative-validation.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const sysml2Dir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(sysml2Dir, "../..");

const DEFAULT_CORPUS_DIR = path.join(repoRoot, ".cache", "benchmarks", "omg-sysml-v2-release");
const FALLBACK_STDLIB_DIR = path.join(sysml2Dir, "stdlib", "omg");
const TABLES_BIN_PATH = path.join(sysml2Dir, "dist", "parser.tables.bin");
const LEGACY_WASM_PATH = path.join(sysml2Dir, "dist", "parser.wasm");
const WASM_PATH = fs.existsSync(TABLES_BIN_PATH) ? TABLES_BIN_PATH : LEGACY_WASM_PATH;

interface CliOptions {
  corpusDir: string;
  jsonOut?: string;
  baselinePath?: string;
  summaryMdOut?: string;
  failOnRegression: boolean;
  minStdlibRate: number;
  minExamplesRate: number;
  maxViolated: number;
  maxNormativeErrors: number;
  verbose: boolean;
  verifyCorpus: boolean;
  lintCorpus: boolean;
  showUndecided: boolean;
  semantic: boolean;
  profileParser: boolean;
  parallel: boolean;
  jobs?: number;
}

interface ErrorSample {
  file: string;
  line: number;
  col: number;
  snippet: string;
  nodeType: string;
}

interface StageReport {
  name: string;
  totalFiles: number;
  cleanFiles: number;
  failedFiles: number;
  parseCleanRate: number;
  totalLines: number;
  totalBytes: number;
  totalSymbols: number;
  uniquePackages: number;
  parseDurationMs: number;
  indexDurationMs: number;
  linesPerSec: number;
  failures: Array<{
    file: string;
    lines: number;
    errorCount: number;
    firstError?: ErrorSample;
  }>;
  topErrorPatterns: Array<{ pattern: string; count: number; sampleFile: string }>;
}

interface SemanticStageReport {
  name: string;
  filesChecked: number;
  semanticCleanFiles: number;
  filesWithErrors: number;
  semanticCleanRate: number;
  totalErrors: number;
  totalWarnings: number;
  durationMs: number;
  topErrorCodes: Array<{ code: string; count: number; sampleMessage: string; sampleFile: string }>;
  failures: Array<{
    file: string;
    errorCount: number;
    warningCount: number;
    firstError?: { code: string; message: string; line: number };
  }>;
}

interface BaselineParseStage {
  populated?: boolean;
  totalFiles?: number;
  cleanFiles?: number;
  parseCleanRate: number | null;
  knownParseFailures?: string[];
}

interface BaselineSemanticStage {
  populated?: boolean;
  filesChecked?: number;
  semanticCleanFiles?: number;
  semanticCleanRate: number | null;
  totalErrors?: number;
  knownSemanticFailures?: string[];
}

interface BaselineNormativeStage {
  populated?: boolean;
  filesChecked?: number;
  totalErrors?: number;
  totalWarnings?: number;
}

interface ConformanceBaseline {
  schemaVersion?: number;
  omgReleaseTag?: string;
  omgRepository?: string;
  measuredAt?: string;
  stage1Stdlib?: BaselineParseStage;
  stage2Examples?: BaselineParseStage;
  stage3Semantic?: BaselineSemanticStage;
  stage4NormativeLint?: BaselineNormativeStage;
}

interface StageDelta {
  name: string;
  actualRate: number | null;
  baselineRate: number | null;
  deltaRate: number | null;
  cleanFiles: number;
  totalFiles: number;
  newFailures: string[];
  resolvedFailures: string[];
  regressed: boolean;
  reasons: string[];
}

interface BaselineComparison {
  baselinePath: string;
  omgReleaseTag?: string;
  regressed: boolean;
  reasons: string[];
  stage1: StageDelta;
  stage2: StageDelta | null;
  stage3Semantic: StageDelta | null;
}

function resolveBaselinePath(rawPath: string): string {
  const fromCwd = path.resolve(rawPath);
  if (fs.existsSync(fromCwd)) return fromCwd;
  const fromPkg = path.resolve(sysml2Dir, rawPath);
  if (fs.existsSync(fromPkg)) return fromPkg;
  return fromCwd;
}

function parseCliArgs(argv: string[]): CliOptions {
  let corpusDir = DEFAULT_CORPUS_DIR;
  let jsonOut: string | undefined;
  let baselinePath: string | undefined;
  let summaryMdOut: string | undefined;
  let failOnRegression = false;
  let minStdlibRate = 0;
  let minExamplesRate = 0;
  let maxViolated = -1;
  let maxNormativeErrors = -1;
  let verbose = false;
  let verifyCorpus = false;
  let lintCorpus = false;
  let showUndecided = false;
  let semantic = false;
  let profileParser = false;
  let parallel = false;
  let jobs: number | undefined;

  for (const arg of argv) {
    if (arg.startsWith("--corpus=")) {
      corpusDir = path.resolve(arg.slice("--corpus=".length));
    } else if (arg.startsWith("--json=")) {
      jsonOut = path.resolve(arg.slice("--json=".length));
    } else if (arg.startsWith("--baseline=")) {
      const raw = arg.slice("--baseline=".length).trim();
      if (raw) baselinePath = resolveBaselinePath(raw);
    } else if (arg.startsWith("--summary-md=")) {
      const raw = arg.slice("--summary-md=".length).trim();
      if (raw) summaryMdOut = path.resolve(raw);
    } else if (arg === "--fail-on-regression") {
      failOnRegression = true;
    } else if (arg.startsWith("--min-stdlib-rate=")) {
      minStdlibRate = Number(arg.slice("--min-stdlib-rate=".length)) || 0;
    } else if (arg.startsWith("--min-examples-rate=")) {
      minExamplesRate = Number(arg.slice("--min-examples-rate=".length)) || 0;
    } else if (arg.startsWith("--max-violated=")) {
      const n = Number(arg.slice("--max-violated=".length));
      if (!Number.isNaN(n)) maxViolated = n;
    } else if (arg.startsWith("--max-normative-errors=")) {
      const n = Number(arg.slice("--max-normative-errors=".length));
      if (!Number.isNaN(n)) maxNormativeErrors = n;
    } else if (arg === "--verbose" || arg === "-v") {
      verbose = true;
    } else if (arg === "--verify-corpus") {
      verifyCorpus = true;
    } else if (arg === "--lint-corpus") {
      lintCorpus = true;
    } else if (arg === "--show-undecided") {
      showUndecided = true;
    } else if (arg === "--semantic") {
      semantic = true;
    } else if (arg === "--profile-parser") {
      profileParser = true;
    } else if (arg === "--parallel") {
      parallel = true;
    } else if (arg.startsWith("--jobs=")) {
      jobs = Number(arg.slice("--jobs=".length)) || undefined;
      parallel = true;
    }
  }

  return {
    corpusDir,
    jsonOut,
    baselinePath,
    summaryMdOut,
    failOnRegression,
    minStdlibRate,
    minExamplesRate,
    maxViolated,
    maxNormativeErrors,
    verbose,
    verifyCorpus,
    lintCorpus,
    showUndecided,
    semantic,
    profileParser,
    parallel,
    jobs,
  };
}

function collectModelFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const files: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectModelFiles(full));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === ".sysml" || ext === ".kerml") {
        files.push(full);
      }
    }
  }
  return files;
}

interface CstNodeLike {
  type?: string;
  hasError?: boolean | (() => boolean);
  isError?: boolean | (() => boolean);
  isMissing?: boolean | (() => boolean);
  startIndex?: number;
  endIndex?: number;
  startPosition?: { row: number; column: number };
  childCount?: number;
  child?: (i: number) => CstNodeLike | null;
  children?: CstNodeLike[];
  descendantForIndex?: (start: number, end: number) => CstNodeLike | null;
}

interface ParsedFileRecord {
  uri: string;
  rel: string;
  dir: string;
  text: string;
  root: CstNodeLike;
}

interface StageRunResult {
  report: StageReport;
  ws: ReturnType<typeof createSysML2WorkspaceIndex>;
  cleanFileRecords: ParsedFileRecord[];
}

function readBool(val: boolean | (() => boolean) | undefined): boolean {
  if (typeof val === "function") return Boolean(val());
  return Boolean(val);
}

function collectErrorNodes(
  root: CstNodeLike | null | undefined,
  text: string,
  relFile: string,
): { count: number; first?: ErrorSample; patterns: string[] } {
  if (!root) {
    return {
      count: 1,
      first: { file: relFile, line: 1, col: 1, snippet: "<null parse tree>", nodeType: "NULL_TREE" },
      patterns: ["NULL_TREE"],
    };
  }

  const samples: ErrorSample[] = [];
  const patterns: string[] = [];
  const stack: CstNodeLike[] = [root];
  let visited = 0;

  while (stack.length > 0 && visited < 50000) {
    const node = stack.pop()!;
    visited++;
    const isErr = readBool(node.isError) || node.type === "ERROR";
    const isMiss = readBool(node.isMissing) || node.type === "MISSING";

    if (isErr || isMiss) {
      const startIdx = typeof node.startIndex === "number" ? node.startIndex : 0;
      const before = text.slice(0, startIdx);
      const lineIdx = before.split("\n").length;
      const lastNl = before.lastIndexOf("\n");
      const colIdx = lastNl >= 0 ? startIdx - lastNl : startIdx + 1;
      const lineText = (text.split("\n")[lineIdx - 1] ?? "").trim().slice(0, 100);
      const rawSnippet = text
        .slice(startIdx, Math.min(text.length, (node.endIndex ?? startIdx) + 32))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);

      samples.push({
        file: relFile,
        line: lineIdx,
        col: colIdx,
        snippet: lineText || rawSnippet,
        nodeType: isMiss ? "MISSING" : "ERROR",
      });
      patterns.push(lineText || rawSnippet || "<empty>");
      continue;
    }

    const hasErr = readBool(node.hasError);
    if (!hasErr) continue;

    if (Array.isArray(node.children) && node.children.length > 0) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        if (node.children[i]) stack.push(node.children[i]!);
      }
    } else if (typeof node.childCount === "number" && typeof node.child === "function") {
      for (let i = node.childCount - 1; i >= 0; i--) {
        const ch = node.child(i);
        if (ch) stack.push(ch);
      }
    }
  }

  if (samples.length === 0 && readBool(root.hasError)) {
    return {
      count: 1,
      first: { file: relFile, line: 1, col: 1, snippet: "<root.hasError without ERROR leaf>", nodeType: "ERROR" },
      patterns: ["<root.hasError>"],
    };
  }

  return { count: samples.length, first: samples[0], patterns };
}

function summarizePatterns(
  entries: Array<{ pattern: string; file: string }>,
): Array<{ pattern: string; count: number; sampleFile: string }> {
  const counts = new Map<string, { count: number; sampleFile: string }>();
  for (const item of entries) {
    // Normalize identifiers/numbers slightly for grouping while preserving keywords
    const key = item.pattern.slice(0, 72);
    const prev = counts.get(key);
    if (prev) {
      prev.count++;
    } else {
      counts.set(key, { count: 1, sampleFile: item.file });
    }
  }
  return [...counts.entries()]
    .map(([pattern, info]) => ({ pattern, count: info.count, sampleFile: info.sampleFile }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);
}

interface ParserProfileStats {
  files: number;
  zeroForkFiles: number;
  pureLrFiles: number;
  lexCalls: number;
  lrShifts: number;
  lrReduces: number;
  glrShifts: number;
  glrReduces: number;
  lrToGlr: number;
  glrToLr: number;
  glrForks: number;
  glrMerges: number;
  topConflicts: Array<{ state: number; tokenId: number; tokenName: string; hits: number; actions: number }>;
  incrementalAvgMs?: number;
}

function getFacadeExports(parser: Awaited<ReturnType<typeof createWasmParser>>["parser"]): {
  exports?: Record<string, (...args: number[]) => number>;
  syntaxNames?: string[];
} {
  const p = parser as unknown as {
    facade?: { exports?: Record<string, (...args: number[]) => number>; syntaxNames?: string[] };
    language?: { exports?: Record<string, (...args: number[]) => number>; syntaxNames?: string[] };
    getLanguage?: () => { exports?: Record<string, (...args: number[]) => number>; syntaxNames?: string[] };
    __facade?: { exports?: Record<string, (...args: number[]) => number>; syntaxNames?: string[] };
  };
  return p.__facade ?? p.getLanguage?.() ?? p.language ?? p.facade ?? {};
}

async function runStage(
  name: string,
  files: string[],
  baseDir: string,
  parser: Awaited<ReturnType<typeof createWasmParser>>["parser"],
  preloadStdlib: boolean,
  collectRecords: boolean,
  profileOut?: ParserProfileStats,
): Promise<StageRunResult> {
  const ws = createSysML2WorkspaceIndex();
  if (preloadStdlib) {
    loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
  }
  const baseSymbolCount = preloadStdlib ? ws.getIndex({ eager: true }).symbols.size : 0;

  let cleanFiles = 0;
  let failedFiles = 0;
  let totalLines = 0;
  let totalBytes = 0;
  let parseDurationMs = 0;

  const failures: StageReport["failures"] = [];
  const rawPatterns: Array<{ pattern: string; file: string }> = [];
  const cleanFileRecords: ParsedFileRecord[] = [];

  const indexStart = performance.now();
  for (const file of files) {
    const rel = path.relative(baseDir, file).split(path.sep).join("/");
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n").length;
    totalLines += lines;
    totalBytes += Buffer.byteLength(text, "utf8");

    const t0 = performance.now();
    const tree = parser.parse(text);
    parseDurationMs += performance.now() - t0;

    if (profileOut) {
      const { exports: wasmExports } = getFacadeExports(parser);
      const getCnt = wasmExports?.getDebugCounter;
      if (typeof getCnt === "function") {
        profileOut.files++;
        profileOut.lexCalls += getCnt(0);
        const lrS = getCnt(5);
        const lrR = getCnt(6);
        const glrS = getCnt(7);
        const glrR = getCnt(8);
        const lrToGlr = getCnt(9);
        const glrToLr = getCnt(10);
        const forks = getCnt(11);
        const merges = getCnt(12);
        const forksUsed = getCnt(14);
        profileOut.lrShifts += lrS;
        profileOut.lrReduces += lrR;
        profileOut.glrShifts += glrS;
        profileOut.glrReduces += glrR;
        profileOut.lrToGlr += lrToGlr;
        profileOut.glrToLr += glrToLr;
        profileOut.glrForks += forks;
        profileOut.glrMerges += merges;
        if (lrToGlr === 0) profileOut.pureLrFiles++;
        if (forksUsed === 0) profileOut.zeroForkFiles++;
      }
    }

    const root = tree?.rootNode as unknown as CstNodeLike | null | undefined;
    const hasErr = !root || readBool(root.hasError);
    const uri = `file:///${rel}`;

    if (!hasErr && root) {
      cleanFiles++;
      if (collectRecords) {
        cleanFileRecords.push({ uri, rel, dir: path.dirname(file), text, root });
      }
    } else {
      failedFiles++;
      const errInfo = collectErrorNodes(root, text, rel);
      failures.push({
        file: rel,
        lines,
        errorCount: errInfo.count,
        firstError: errInfo.first,
      });
      for (const p of errInfo.patterns.slice(0, 3)) {
        rawPatterns.push({ pattern: p, file: rel });
      }
    }

    ws.register(uri, () =>
      root ? (root as unknown as NonNullable<ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>>) : null,
    );
    ws.ensureIndexed(uri);
  }

  const unified = ws.getIndex({ eager: true });
  const qe = createSysML2QueryEngine(unified);
  const db = qe.toQueryDB();
  const pkgSet = new Set<string>();
  for (const sym of unified.symbols.values()) {
    if (sym.kind === "Package" && sym.name && sym.name !== "<anonymous>") {
      pkgSet.add(sym.name);
    }
  }
  // Touch query engine to confirm readiness
  void db.byName("Part");

  const indexDurationMs = performance.now() - indexStart;
  const totalFiles = files.length;
  const parseCleanRate = totalFiles > 0 ? (cleanFiles / totalFiles) * 100 : 100;
  const linesPerSec = parseDurationMs > 0 ? Math.round((totalLines / parseDurationMs) * 1000) : 0;

  return {
    report: {
      name,
      totalFiles,
      cleanFiles,
      failedFiles,
      parseCleanRate: Number(parseCleanRate.toFixed(2)),
      totalLines,
      totalBytes,
      totalSymbols: Math.max(0, unified.symbols.size - baseSymbolCount),
      uniquePackages: pkgSet.size,
      parseDurationMs: Number(parseDurationMs.toFixed(2)),
      indexDurationMs: Number(indexDurationMs.toFixed(2)),
      linesPerSec,
      failures,
      topErrorPatterns: summarizePatterns(rawPatterns),
    },
    ws,
    cleanFileRecords,
  };
}

function unquoteIdent(raw: string): string {
  const t = raw.trim();
  return t.length >= 2 && t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1) : t;
}

function extractTopLevelPackageNames(text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(
    /^\s*(?:(?:standard\s+)?library\s+)?package\s+('(?:[^'\\]|\\.)+'|[A-Za-z_][A-Za-z0-9_]*)/gm,
  )) {
    names.push(unquoteIdent(m[1]!));
  }
  return names;
}

function extractImportedRootPackages(text: string): string[] {
  const roots: string[] = [];
  for (const m of text.matchAll(/\bimport\s+(?:all\s+)?('(?:[^'\\]|\\.)+'|[A-Za-z_][A-Za-z0-9_]*)/g)) {
    roots.push(unquoteIdent(m[1]!));
  }
  return roots;
}

function corpusAreaPrefix(rel: string): string {
  const parts = rel.split("/");
  return parts.length >= 3 ? parts.slice(0, 3).join("/") : rel;
}

/**
 * Runs semantic and linter checks across parse-clean OMG example files,
 * scoped per directory with preloaded stdlib and transitive cross-chapter import dependencies.
 */
async function runSemanticStage(
  stageResult: StageRunResult,
  parser: Awaited<ReturnType<typeof createWasmParser>>["parser"],
): Promise<SemanticStageReport> {
  const start = performance.now();
  const groups = new Map<string, ParsedFileRecord[]>();
  const pkgToRecords = new Map<string, ParsedFileRecord[]>();
  const recordTopPkgs = new Map<string, string[]>();

  for (const rec of stageResult.cleanFileRecords) {
    const arr = groups.get(rec.dir);
    if (arr) {
      arr.push(rec);
    } else {
      groups.set(rec.dir, [rec]);
    }
    const topPkgs = extractTopLevelPackageNames(rec.text);
    recordTopPkgs.set(rec.uri, topPkgs);
    for (const pkg of topPkgs) {
      const list = pkgToRecords.get(pkg);
      if (list) list.push(rec);
      else pkgToRecords.set(pkg, [rec]);
    }
  }

  let semanticCleanFiles = 0;
  let filesWithErrors = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  const codeCounts = new Map<string, { count: number; sampleMessage: string; sampleFile: string }>();
  const failures: SemanticStageReport["failures"] = [];

  type TreeCfg = NonNullable<Parameters<typeof createSysML2QueryEngine>[1]>;

  for (const groupRecords of groups.values()) {
    const ws = createSysML2WorkspaceIndex();
    loadEmbeddedKerMLStdlib(ws, parser as unknown as Parameters<typeof loadEmbeddedKerMLStdlib>[1]);
    const recordByUri = new Map<string, ParsedFileRecord>();

    const groupUris = new Set(groupRecords.map((r) => r.uri));
    const definedInWorkspacePkgs = new Set<string>();
    for (const rec of groupRecords) {
      for (const p of recordTopPkgs.get(rec.uri) ?? []) definedInWorkspacePkgs.add(p);
    }

    const areaPrefix = corpusAreaPrefix(groupRecords[0]!.rel);
    const workspaceRecords: ParsedFileRecord[] = [...groupRecords];
    const queue: ParsedFileRecord[] = [...groupRecords];
    const visitedUris = new Set<string>(groupUris);

    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const impPkg of extractImportedRootPackages(cur.text)) {
        if (definedInWorkspacePkgs.has(impPkg)) continue;
        const cands = pkgToRecords.get(impPkg);
        if (!cands || cands.length === 0) continue;
        const preferred = cands.find((c) => corpusAreaPrefix(c.rel) === areaPrefix) ?? cands[0]!;
        if (visitedUris.has(preferred.uri)) continue;
        visitedUris.add(preferred.uri);
        for (const p of recordTopPkgs.get(preferred.uri) ?? []) definedInWorkspacePkgs.add(p);
        workspaceRecords.push(preferred);
        queue.push(preferred);
      }
    }

    for (const rec of workspaceRecords) {
      recordByUri.set(rec.uri, rec);
      ws.register(
        rec.uri,
        () => rec.root as unknown as NonNullable<ReturnType<NonNullable<Parameters<typeof ws.register>[1]>>>,
        rec.text,
      );
      ws.ensureIndexed(rec.uri);
    }

    const unified = ws.getIndex({ eager: true });
    const qe = createSysML2QueryEngine(unified, {
      getText: (s, e, entry) => {
        const rec = entry?.resourceId ? recordByUri.get(entry.resourceId) : undefined;
        return rec ? rec.text.slice(s, e) : null;
      },
      getNode: ((s, e, entry) => {
        const rec = entry?.resourceId ? recordByUri.get(entry.resourceId) : undefined;
        return rec?.root.descendantForIndex ? rec.root.descendantForIndex(s, Math.max(s, e)) : null;
      }) as TreeCfg["getNode"],
    });

    for (const rec of groupRecords) {
      const diags = await qe.runAllLintsAsync(rec.uri);
      const errors = diags.filter((d) => d.severity === "error");
      const warnings = diags.filter((d) => d.severity === "warning");
      totalErrors += errors.length;
      totalWarnings += warnings.length;

      if (errors.length === 0) {
        semanticCleanFiles++;
        continue;
      }

      filesWithErrors++;
      for (const err of errors) {
        const codeKey = err.code !== undefined ? `S${err.code}` : "SEMANTIC";
        const prev = codeCounts.get(codeKey);
        if (prev) {
          prev.count++;
        } else {
          codeCounts.set(codeKey, {
            count: 1,
            sampleMessage: err.message.slice(0, 100),
            sampleFile: rec.rel,
          });
        }
      }

      const first = errors[0]!;
      const offset = typeof first.range?.start === "number" ? first.range.start : 0;
      const line = rec.text.slice(0, offset).split("\n").length;
      failures.push({
        file: rec.rel,
        errorCount: errors.length,
        warningCount: warnings.length,
        firstError: {
          code: first.code !== undefined ? `S${first.code}` : "SEMANTIC",
          message: first.message.slice(0, 120),
          line,
        },
      });
    }
  }

  const filesChecked = stageResult.cleanFileRecords.length;
  const semanticCleanRate = filesChecked > 0 ? Number(((semanticCleanFiles / filesChecked) * 100).toFixed(2)) : 100;
  const durationMs = Number((performance.now() - start).toFixed(2));
  const topErrorCodes = [...codeCounts.entries()]
    .map(([code, info]) => ({ code, ...info }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);

  return {
    name: "Stage 3: Semantic & Linter Conformance",
    filesChecked,
    semanticCleanFiles,
    filesWithErrors,
    semanticCleanRate,
    totalErrors,
    totalWarnings,
    durationMs,
    topErrorCodes,
    failures,
  };
}

function printSemanticStage(report: SemanticStageReport, verbose: boolean): void {
  console.log(`\n=== ${report.name} ===`);
  console.log(
    `Files: ${report.semanticCleanFiles}/${report.filesChecked} semantic-clean (${report.semanticCleanRate.toFixed(2)}%) | ` +
      `Errors: ${report.totalErrors} | Warnings: ${report.totalWarnings} | Duration: ${report.durationMs.toFixed(1)}ms`,
  );

  if (verbose && report.failures.length > 0) {
    console.log(`\nTop Semantic Error Codes (${report.topErrorCodes.length}):`);
    for (const c of report.topErrorCodes.slice(0, 15)) {
      console.log(`  [${c.count}x] ${c.code}: ${c.sampleMessage} (${c.sampleFile})`);
    }
    console.log(`\nFiles With Semantic Errors (${report.failures.length}):`);
    for (const f of report.failures.slice(0, 30)) {
      const loc = f.firstError ? `${f.firstError.line}: [${f.firstError.code}] ${f.firstError.message}` : "";
      console.log(`  - ${f.file} (${f.errorCount} errs) ${loc}`);
    }
    if (report.failures.length > 30) {
      console.log(`  ... and ${report.failures.length - 30} more`);
    }
  }
}

function printStage(report: StageReport, verbose: boolean): void {
  console.log(`\n=== ${report.name} ===`);
  console.log(
    `Files: ${report.cleanFiles}/${report.totalFiles} parse-clean (${report.parseCleanRate.toFixed(2)}%) | ` +
      `Lines: ${report.totalLines.toLocaleString()} | Symbols: ${report.totalSymbols.toLocaleString()} | ` +
      `Packages: ${report.uniquePackages}`,
  );
  console.log(
    `Timing: parse=${report.parseDurationMs.toFixed(1)}ms (${report.linesPerSec.toLocaleString()} lines/s) | ` +
      `total(parse+index)=${report.indexDurationMs.toFixed(1)}ms`,
  );

  if (verbose && report.failures.length > 0) {
    console.log(`\nTop Error Patterns (${report.topErrorPatterns.length}):`);
    for (const p of report.topErrorPatterns.slice(0, 15)) {
      console.log(`  [${p.count}x] ${p.pattern}  (${p.sampleFile})`);
    }
    console.log(`\nFailing Files (${report.failures.length}):`);
    for (const f of report.failures.slice(0, 30)) {
      const loc = f.firstError ? `${f.firstError.line}:${f.firstError.col} -> ${f.firstError.snippet}` : "";
      console.log(`  - ${f.file} (${f.errorCount} errs) ${loc}`);
    }
    if (report.failures.length > 30) {
      console.log(`  ... and ${report.failures.length - 30} more`);
    }
  }
}

function loadConformanceBaseline(baselinePath: string): ConformanceBaseline {
  if (!fs.existsSync(baselinePath)) {
    throw new Error(`Baseline file not found at ${baselinePath}`);
  }
  const raw = fs.readFileSync(baselinePath, "utf8");
  return JSON.parse(raw) as ConformanceBaseline;
}

function compareParseStage(
  name: string,
  actual: StageReport,
  baselineStage: BaselineParseStage | undefined,
): StageDelta {
  const populated =
    baselineStage !== undefined &&
    baselineStage.populated !== false &&
    baselineStage.parseCleanRate !== null &&
    baselineStage.parseCleanRate !== undefined;
  const baselineRate = populated ? Number(baselineStage!.parseCleanRate) : null;
  const deltaRate = baselineRate !== null ? Number((actual.parseCleanRate - baselineRate).toFixed(2)) : null;
  const actualFailures = actual.failures.map((f) => f.file);
  const actualSet = new Set(actualFailures);
  const knownSet = new Set(baselineStage?.knownParseFailures ?? []);
  const newFailures = populated ? actualFailures.filter((f) => !knownSet.has(f)) : [];
  const resolvedFailures = populated ? [...knownSet].filter((f) => !actualSet.has(f)) : [];
  const reasons: string[] = [];

  if (baselineRate !== null && actual.parseCleanRate < baselineRate) {
    reasons.push(
      `${name}: parseCleanRate dropped from ${baselineRate.toFixed(2)}% to ${actual.parseCleanRate.toFixed(2)}%`,
    );
  }
  if (newFailures.length > 0) {
    reasons.push(
      `${name}: ${newFailures.length} new unlisted parse failure(s): ${newFailures.slice(0, 10).join(", ")}${newFailures.length > 10 ? ` (+${newFailures.length - 10} more)` : ""}`,
    );
  }

  return {
    name,
    actualRate: actual.parseCleanRate,
    baselineRate,
    deltaRate,
    cleanFiles: actual.cleanFiles,
    totalFiles: actual.totalFiles,
    newFailures,
    resolvedFailures,
    regressed: reasons.length > 0,
    reasons,
  };
}

function evaluateBaselineComparison(
  baselinePath: string,
  baseline: ConformanceBaseline,
  stdlibReport: StageReport,
  examplesReport: StageReport | null,
  semanticReport: SemanticStageReport | null,
): BaselineComparison {
  const stage1 = compareParseStage("Stage 1: OMG Stdlib (sysml.library)", stdlibReport, baseline.stage1Stdlib);

  let stage2: StageDelta | null = null;
  if (examplesReport) {
    stage2 = compareParseStage("Stage 2: OMG Examples, Training & Validation", examplesReport, baseline.stage2Examples);
  } else if (baseline.stage2Examples?.populated && (baseline.stage2Examples.totalFiles ?? 0) > 0) {
    const expectedFiles = baseline.stage2Examples.totalFiles ?? 0;
    const reason = `Stage 2: OMG examples corpus missing (baseline expects ${expectedFiles} files)`;
    stage2 = {
      name: "Stage 2: OMG Examples, Training & Validation",
      actualRate: null,
      baselineRate: baseline.stage2Examples.parseCleanRate ?? null,
      deltaRate: null,
      cleanFiles: 0,
      totalFiles: 0,
      newFailures: [],
      resolvedFailures: [],
      regressed: true,
      reasons: [reason],
    };
  }

  let stage3Semantic: StageDelta | null = null;
  if (semanticReport) {
    const bSem = baseline.stage3Semantic;
    const populated =
      bSem !== undefined &&
      bSem.populated !== false &&
      bSem.semanticCleanRate !== null &&
      bSem.semanticCleanRate !== undefined;
    const baselineRate = populated ? Number(bSem!.semanticCleanRate) : null;
    const deltaRate =
      baselineRate !== null ? Number((semanticReport.semanticCleanRate - baselineRate).toFixed(2)) : null;
    const actualFailures = semanticReport.failures.map((f) => f.file);
    const actualSet = new Set(actualFailures);
    const knownSet = new Set(bSem?.knownSemanticFailures ?? []);
    const newFailures = populated ? actualFailures.filter((f) => !knownSet.has(f)) : [];
    const resolvedFailures = populated ? [...knownSet].filter((f) => !actualSet.has(f)) : [];
    const reasons: string[] = [];

    if (baselineRate !== null && semanticReport.semanticCleanRate < baselineRate) {
      reasons.push(
        `Stage 3: semanticCleanRate dropped from ${baselineRate.toFixed(2)}% to ${semanticReport.semanticCleanRate.toFixed(2)}%`,
      );
    }
    if (newFailures.length > 0) {
      reasons.push(
        `Stage 3: ${newFailures.length} new unlisted semantic failure(s): ${newFailures.slice(0, 10).join(", ")}${newFailures.length > 10 ? ` (+${newFailures.length - 10} more)` : ""}`,
      );
    }

    stage3Semantic = {
      name: "Stage 3: Semantic & Linter",
      actualRate: semanticReport.semanticCleanRate,
      baselineRate,
      deltaRate,
      cleanFiles: semanticReport.semanticCleanFiles,
      totalFiles: semanticReport.filesChecked,
      newFailures,
      resolvedFailures,
      regressed: reasons.length > 0,
      reasons,
    };
  }

  const reasons = [...stage1.reasons, ...(stage2?.reasons ?? []), ...(stage3Semantic?.reasons ?? [])];
  return {
    baselinePath,
    omgReleaseTag: baseline.omgReleaseTag,
    regressed: reasons.length > 0,
    reasons,
    stage1,
    stage2,
    stage3Semantic,
  };
}

function formatDeltaCell(deltaRate: number | null): string {
  if (deltaRate === null) return "—";
  const sign = deltaRate > 0 ? "+" : "";
  return `${sign}${deltaRate.toFixed(2)}%`;
}

function formatSummaryMarkdown(params: {
  stdlibReport: StageReport;
  examplesReport: StageReport | null;
  semanticReport: SemanticStageReport | null;
  normativeLint: { filesChecked: number; totalErrors: number; totalWarnings: number } | null;
  parallelSummary: {
    workerCount: number;
    totalClean: number;
    totalFiles: number;
    totalWallMs: number;
    totMBs: string;
  } | null;
  comparison: BaselineComparison | null;
}): string {
  const { stdlibReport, examplesReport, semanticReport, normativeLint, parallelSummary, comparison } = params;
  const lines: string[] = [];
  lines.push("## OMG SysML v2 Conformance Summary");
  lines.push("");
  if (comparison?.omgReleaseTag) {
    lines.push(`- **Pinned OMG Release:** \`${comparison.omgReleaseTag}\``);
  }
  if (parallelSummary) {
    lines.push(
      `- **Parallel Parse (${parallelSummary.workerCount} workers):** ${parallelSummary.totalClean}/${parallelSummary.totalFiles} parse-clean in ${parallelSummary.totalWallMs.toFixed(1)}ms (${parallelSummary.totMBs} MB/s)`,
    );
  }
  if (normativeLint) {
    lines.push(
      `- **Normative Static Validation:** ${normativeLint.filesChecked} files checked, ${normativeLint.totalErrors} error(s), ${normativeLint.totalWarnings} warning(s)`,
    );
  }
  lines.push(`- **Gate Status:** ${comparison?.regressed ? "FAIL (Regression detected)" : "PASS"}`);
  lines.push("");
  lines.push("| Stage | Clean / Total | Rate | Baseline | Delta | Status |");
  lines.push("| --- | ---: | ---: | ---: | ---: | --- |");

  const addRow = (label: string, clean: number, total: number, rate: number | null, delta: StageDelta | null) => {
    const rateStr = rate !== null ? `${rate.toFixed(2)}%` : "N/A";
    const baseStr =
      delta?.baselineRate !== null && delta?.baselineRate !== undefined ? `${delta.baselineRate.toFixed(2)}%` : "—";
    const deltaStr = delta ? formatDeltaCell(delta.deltaRate) : "—";
    const statusStr = delta?.regressed ? "REGRESSION" : "PASS";
    lines.push(`| ${label} | ${clean} / ${total} | ${rateStr} | ${baseStr} | ${deltaStr} | ${statusStr} |`);
  };

  addRow(
    "Stage 1: Stdlib (`sysml.library`)",
    stdlibReport.cleanFiles,
    stdlibReport.totalFiles,
    stdlibReport.parseCleanRate,
    comparison?.stage1 ?? null,
  );

  if (examplesReport) {
    addRow(
      "Stage 2: Examples, Training & Validation",
      examplesReport.cleanFiles,
      examplesReport.totalFiles,
      examplesReport.parseCleanRate,
      comparison?.stage2 ?? null,
    );
  } else {
    addRow("Stage 2: Examples, Training & Validation", 0, 0, null, comparison?.stage2 ?? null);
  }

  if (semanticReport) {
    addRow(
      "Stage 3: Semantic & Linter",
      semanticReport.semanticCleanFiles,
      semanticReport.filesChecked,
      semanticReport.semanticCleanRate,
      comparison?.stage3Semantic ?? null,
    );
  }

  if (comparison && comparison.reasons.length > 0) {
    lines.push("");
    lines.push("### Regressions Detected");
    for (const r of comparison.reasons) {
      lines.push(`- ${r}`);
    }
  }

  const resolvedAll = [
    ...(comparison?.stage1.resolvedFailures.map((f) => `Stage 1: \`${f}\``) ?? []),
    ...(comparison?.stage2?.resolvedFailures.map((f) => `Stage 2: \`${f}\``) ?? []),
    ...(comparison?.stage3Semantic?.resolvedFailures.map((f) => `Stage 3: \`${f}\``) ?? []),
  ];
  if (resolvedAll.length > 0) {
    lines.push("");
    lines.push("### Resolved Baseline Failures");
    for (const f of resolvedAll) {
      lines.push(`- ${f}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.failOnRegression && !opts.baselinePath) {
    throw new Error("--fail-on-regression requires --baseline=<path>.");
  }
  const baseline = opts.baselinePath ? loadConformanceBaseline(opts.baselinePath) : null;
  if (!fs.existsSync(WASM_PATH)) {
    throw new Error(`Parser tables/WASM not found at ${WASM_PATH}. Run build:parser first.`);
  }

  const stdlibDir = fs.existsSync(path.join(opts.corpusDir, "sysml.library"))
    ? path.join(opts.corpusDir, "sysml.library")
    : FALLBACK_STDLIB_DIR;

  const stdlibFiles = collectModelFiles(stdlibDir);
  if (stdlibFiles.length === 0) {
    throw new Error(`No OMG stdlib files found in ${stdlibDir}. Run scripts/fetch-omg-sysml-release.ts first.`);
  }

  const exampleDirs = [
    path.join(opts.corpusDir, "sysml", "src", "examples"),
    path.join(opts.corpusDir, "sysml", "src", "training"),
    path.join(opts.corpusDir, "sysml", "src", "validation"),
    path.join(opts.corpusDir, "kerml", "src", "examples"),
  ].filter((d) => fs.existsSync(d));

  const exampleFiles = exampleDirs.flatMap((d) => collectModelFiles(d));

  // Measure precompiled snapshot hydration separately
  const snapWs = createSysML2WorkspaceIndex();
  const snapStart = performance.now();
  loadEmbeddedKerMLStdlib(snapWs);
  const snapshotHydrationMs = Number((performance.now() - snapStart).toFixed(2));
  const snapshotSymbols = snapWs.getIndex({ eager: true }).symbols.size;

  const { parser, facade } = await createWasmParser(WASM_PATH);
  (parser as unknown as { __facade?: unknown }).__facade = facade;

  const profileStats: ParserProfileStats | undefined = opts.profileParser
    ? {
        files: 0,
        zeroForkFiles: 0,
        pureLrFiles: 0,
        lexCalls: 0,
        lrShifts: 0,
        lrReduces: 0,
        glrShifts: 0,
        glrReduces: 0,
        lrToGlr: 0,
        glrToLr: 0,
        glrForks: 0,
        glrMerges: 0,
        topConflicts: [],
      }
    : undefined;

  if (opts.profileParser) {
    const { exports: wasmExports } = getFacadeExports(parser);
    wasmExports?.setProfileConflictsEnabled?.(1);
    wasmExports?.resetConflictProfile?.();
  }

  const stdlibStage = await runStage(
    "Stage 1: OMG Standard Library (sysml.library)",
    stdlibFiles,
    stdlibDir,
    parser,
    false,
    false,
    profileStats,
  );
  const examplesStage =
    exampleFiles.length > 0
      ? await runStage(
          "Stage 2: OMG Examples, Training & Validation",
          exampleFiles,
          opts.corpusDir,
          parser,
          true,
          opts.semantic,
          profileStats,
        )
      : null;

  const stdlibReport = stdlibStage.report;
  const examplesReport = examplesStage?.report ?? null;

  if (profileStats) {
    const { exports: wasmExports, syntaxNames } = getFacadeExports(parser);
    const cCount = wasmExports?.getConflictProfileCount?.() ?? 0;
    for (let i = 0; i < cCount; i++) {
      const state = wasmExports?.getConflictProfileState?.(i) ?? -1;
      const tokenId = wasmExports?.getConflictProfileToken?.(i) ?? -1;
      const hits = wasmExports?.getConflictProfileHits?.(i) ?? 0;
      const actions = wasmExports?.getConflictProfileActions?.(i) ?? 0;
      const tokenName =
        syntaxNames && tokenId >= 0 && tokenId < syntaxNames.length ? syntaxNames[tokenId]! : `tok_${tokenId}`;
      profileStats.topConflicts.push({ state, tokenId, tokenName, hits, actions });
    }
    profileStats.topConflicts.sort((a, b) => b.hits - a.hits);
    wasmExports?.setProfileConflictsEnabled?.(0);

    // Incremental single-edit latency measurement on largest stdlib file (SysML.sysml or first stdlib file)
    const incrTarget = stdlibFiles.find((f) => f.endsWith("SysML.sysml")) ?? stdlibFiles[0]!;
    const baseText = fs.readFileSync(incrTarget, "utf8");
    let prevTree = parser.parse(baseText);
    const editIdx = Math.max(0, Math.floor(baseText.length * 0.5));
    const iters = 20;
    const tIncr0 = performance.now();
    for (let i = 0; i < iters; i++) {
      const nextText = `${baseText.slice(0, editIdx)}/*e${i}*/${baseText.slice(editIdx)}`;
      prevTree = parser.parse(nextText, prevTree, {
        startIndex: editIdx,
        oldEndIndex: editIdx,
        newEndIndex: editIdx + `/*e${i}*/`.length,
      } as never);
    }
    profileStats.incrementalAvgMs = Number(((performance.now() - tIncr0) / iters).toFixed(3));
  }

  console.log(`Snapshot Hydration: ${snapshotSymbols} symbols in ${snapshotHydrationMs}ms`);
  printStage(stdlibReport, opts.verbose);
  if (examplesReport) {
    printStage(examplesReport, opts.verbose);
  } else {
    console.log(
      `\n[warn] No OMG examples corpus found under ${opts.corpusDir} (run fetch-omg-sysml-release.ts to populate).`,
    );
  }

  if (profileStats) {
    const totalShifts = profileStats.lrShifts + profileStats.glrShifts;
    const lrShiftPct = totalShifts > 0 ? ((profileStats.lrShifts / totalShifts) * 100).toFixed(1) : "100.0";
    const s1MBs =
      stdlibReport.parseDurationMs > 0
        ? (stdlibReport.totalBytes / 1048576 / (stdlibReport.parseDurationMs / 1000)).toFixed(2)
        : "0.00";
    const s2MBs =
      examplesReport && examplesReport.parseDurationMs > 0
        ? (examplesReport.totalBytes / 1048576 / (examplesReport.parseDurationMs / 1000)).toFixed(2)
        : "0.00";
    console.log("\n=== Parser Profile (Phase 0 Baseline) ===");
    console.log(
      `Throughput: Stage1=${s1MBs} MB/s (${(stdlibReport.totalBytes / 1024).toFixed(1)} KB) | ` +
        `Stage2=${s2MBs} MB/s (${((examplesReport?.totalBytes ?? 0) / 1024).toFixed(1)} KB)`,
    );
    console.log(
      `Files: pureLR=${profileStats.pureLrFiles}/${profileStats.files} | zeroForks=${profileStats.zeroForkFiles}/${profileStats.files} | ` +
        `LR shift share=${lrShiftPct}% (${profileStats.lrShifts} LR / ${profileStats.glrShifts} GLR)`,
    );
    console.log(
      `Counters: lexCalls=${profileStats.lexCalls} | lrReduces=${profileStats.lrReduces} | glrReduces=${profileStats.glrReduces} | ` +
        `LR->GLR=${profileStats.lrToGlr} | GLR->LR=${profileStats.glrToLr} | forks=${profileStats.glrForks} | merges=${profileStats.glrMerges} | ` +
        `incrementalAvg=${profileStats.incrementalAvgMs}ms`,
    );
    console.log("Top LR->GLR Conflict Triggers:");
    for (const c of profileStats.topConflicts.slice(0, 15)) {
      console.log(`  [${c.hits}x] state=${c.state} token=${c.tokenName} (${c.tokenId}) actions=${c.actions}`);
    }
  }

  let parallelSummary: {
    workerCount: number;
    totalClean: number;
    totalFiles: number;
    totalWallMs: number;
    totMBs: string;
  } | null = null;

  if (opts.parallel) {
    const pool = await createParallelParserPool({ wasmPath: WASM_PATH, workers: opts.jobs });
    try {
      const toItems = (fileList: string[]) =>
        fileList.map((f, idx) => {
          const text = fs.readFileSync(f, "utf8");
          return {
            id: idx,
            text,
            lines: text.split("\n").length,
            bytes: Buffer.byteLength(text, "utf8"),
          };
        });
      const s1Items = toItems(stdlibFiles);
      const s2Items = toItems(exampleFiles);
      const p1 = await pool.parseBatch(s1Items);
      const p2 = s2Items.length > 0 ? await pool.parseBatch(s2Items) : null;
      const totalFiles = s1Items.length + s2Items.length;
      const totalClean = p1.cleanFiles + (p2?.cleanFiles ?? 0);
      const totalWallMs = p1.wallMs + (p2?.wallMs ?? 0);
      const totalBytes = p1.totalBytes + (p2?.totalBytes ?? 0);
      const totalLines = p1.totalLines + (p2?.totalLines ?? 0);
      const s1MBs = p1.wallMs > 0 ? (p1.totalBytes / 1048576 / (p1.wallMs / 1000)).toFixed(2) : "0.00";
      const s2MBs = p2 && p2.wallMs > 0 ? (p2.totalBytes / 1048576 / (p2.wallMs / 1000)).toFixed(2) : "0.00";
      const totMBs = totalWallMs > 0 ? (totalBytes / 1048576 / (totalWallMs / 1000)).toFixed(2) : "0.00";
      parallelSummary = {
        workerCount: pool.workerCount,
        totalClean,
        totalFiles,
        totalWallMs: Number(totalWallMs.toFixed(2)),
        totMBs,
      };
      console.log(`\n=== Parallel Multi-File Parse (${pool.workerCount} workers) ===`);
      console.log(
        `Files: ${totalClean}/${totalFiles} parse-clean | Lines: ${totalLines.toLocaleString()} | ` +
          `Stage1=${p1.wallMs.toFixed(1)}ms (${s1MBs} MB/s) | Stage2=${(p2?.wallMs ?? 0).toFixed(1)}ms (${s2MBs} MB/s) | ` +
          `Total=${totalWallMs.toFixed(1)}ms (${totMBs} MB/s aggregate)`,
      );
    } finally {
      await pool.dispose();
    }
  }

  const payload: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    corpusDir: opts.corpusDir,
    stdlibDir,
    snapshotHydrationMs,
    snapshotSymbols,
    stdlib: stdlibReport,
    examples: examplesReport,
  };

  let semanticReport: SemanticStageReport | null = null;
  if (opts.semantic && examplesStage) {
    semanticReport = await runSemanticStage(examplesStage, parser);
    payload["semantic"] = semanticReport;
    printSemanticStage(semanticReport, opts.verbose);
  }

  let normativeLintSummary: {
    filesChecked: number;
    totalErrors: number;
    totalWarnings: number;
    byRule: Record<string, number>;
    durationMs: number;
  } | null = null;

  if ((opts.verifyCorpus || opts.lintCorpus) && exampleFiles.length > 0) {
    let totalSatisfied = 0;
    let totalViolated = 0;
    let totalUndecided = 0;
    let totalSolvedWitness = 0;
    let totalSolvedValid = 0;
    const normativeCounts = new Map<string, number>();
    let totalNormativeErrors = 0;
    let totalNormativeWarnings = 0;
    const verifyStart = performance.now();
    const sharedWs = createSharedSysML2StdlibWorkspace(
      parser as unknown as Parameters<typeof createSharedSysML2StdlibWorkspace>[0],
    );
    const activeFile = { uri: "", text: "" };
    const baseUnified = await sharedWs.getIndexAsync();
    sharedWs.takeGlobalChangedIds();
    sharedWs.takeGlobalChangedNames();
    const qe = createSysML2QueryEngine(baseUnified, {
      getText: (s, e, entry) => (entry?.resourceId === activeFile.uri ? activeFile.text.slice(s, e) : null),
      getNode: () => null,
    });

    for (const file of exampleFiles) {
      const text = fs.readFileSync(file, "utf8");
      const relFile = path.relative(opts.corpusDir, file);
      const uri = `file://${file}`;
      activeFile.uri = uri;
      activeFile.text = text;
      sharedWs.register(uri, () => {
        const tree = parser.parse(text);
        return tree ? (tree.rootNode as any) : null;
      });
      try {
        const unified = await sharedWs.getIndexAsync();
        const changed = sharedWs.takeGlobalChangedIds();
        const changedNames = sharedWs.takeGlobalChangedNames() ?? undefined;
        if (changed && changed.changedIds.size > 0) {
          qe.updateIndex(unified, uri, changed.changedIds, changed.structuralChangedIds, changedNames);
        } else {
          qe.updateIndex(unified, uri);
        }
        const qdb = qe.toQueryDB();

        if (opts.verifyCorpus) {
          const vReport = await verifyModelConstraints(qdb, { ranges: true, solve: true });
          totalSatisfied += vReport.satisfiedCount;
          totalViolated += vReport.violatedCount;
          totalUndecided += vReport.undecidedCount;
          for (const c of vReport.constraints) {
            if (c.verdict === "violated" && opts.verbose) {
              console.log(`  [VIOLATED] ${relFile}: ${c.name} (${c.expression}) -> ${c.reason ?? ""}`);
            } else if (c.verdict === "undecided" && opts.showUndecided) {
              console.log(
                `  [UNDECIDED] ${relFile}: ${c.name} (${c.expression}) -> ${c.reason ?? ""}${c.solve ? ` [solve=${c.solve.status}]` : ""}`,
              );
            }
            if (c.solve?.status === "satisfiable") totalSolvedWitness++;
            if (c.solve?.status === "valid") totalSolvedValid++;
          }
          for (const cl of vReport.claims) {
            if (cl.verdict === "violated" && opts.verbose) {
              console.log(`  [CLAIM VIOLATED] ${relFile}: ${cl.requirementName} by ${cl.subjectName}`);
            } else if (cl.verdict === "undecided" && opts.showUndecided) {
              console.log(
                `  [CLAIM UNDECIDED] ${relFile}: ${cl.requirementName} by ${cl.subjectName} -> ${cl.reason ?? ""}`,
              );
            }
          }
        }

        if (opts.lintCorpus) {
          const normDiags = runNormativeValidationChecks(qdb);
          for (const d of normDiags) {
            const rule = d.rule ?? `code-${d.code ?? "unknown"}`;
            normativeCounts.set(rule, (normativeCounts.get(rule) ?? 0) + 1);
            if (d.severity === "error") totalNormativeErrors++;
            else if (d.severity === "warning") totalNormativeWarnings++;
            if (opts.verbose) {
              const prefix = text.slice(0, Math.max(0, d.startOffset ?? 0));
              const line = prefix.split("\n").length;
              console.log(`  [NORMATIVE:${d.severity}] ${relFile}:${line} [${rule}] ${d.message}`);
            }
          }
        }
      } finally {
        qe.disposeDocument(uri);
        sharedWs.clear(uri);
        sharedWs.documents.delete(uri);
        activeFile.uri = "";
        activeFile.text = "";
      }
    }

    const verifyDurationMs = Number((performance.now() - verifyStart).toFixed(2));
    if (opts.verifyCorpus) {
      const verifySummary = {
        filesChecked: exampleFiles.length,
        satisfiedCount: totalSatisfied,
        violatedCount: totalViolated,
        undecidedCount: totalUndecided,
        solvedWithWitness: totalSolvedWitness,
        solvedValid: totalSolvedValid,
        durationMs: verifyDurationMs,
      };
      payload["verification"] = verifySummary;
      console.log("\n=== Stage 3: OMG Corpus Formal Verification Gate ===");
      console.log(
        `Files: ${verifySummary.filesChecked} | Satisfied: ${totalSatisfied} | Violated: ${totalViolated} | Undecided: ${totalUndecided} | Solved(sat=${totalSolvedWitness}, valid=${totalSolvedValid}) in ${verifyDurationMs}ms`,
      );
      if (opts.maxViolated >= 0 && totalViolated > opts.maxViolated) {
        console.error(`FAIL: Corpus violations ${totalViolated} > --max-violated=${opts.maxViolated}`);
        process.exit(1);
      }
    }

    if (opts.lintCorpus) {
      const byRule = Object.fromEntries(Array.from(normativeCounts.entries()).sort((a, b) => b[1] - a[1]));
      const lintSummary = {
        filesChecked: exampleFiles.length,
        totalErrors: totalNormativeErrors,
        totalWarnings: totalNormativeWarnings,
        byRule,
        durationMs: verifyDurationMs,
      };
      normativeLintSummary = lintSummary;
      payload["normativeLint"] = lintSummary;
      console.log("\n=== Stage 4: OMG Corpus Normative Static Validation Gate ===");
      console.log(
        `Files: ${lintSummary.filesChecked} | Errors: ${totalNormativeErrors} | Warnings: ${totalNormativeWarnings} | Rules: ${JSON.stringify(byRule)}`,
      );
      if (opts.maxNormativeErrors >= 0 && totalNormativeErrors > opts.maxNormativeErrors) {
        console.error(
          `FAIL: Normative lint errors ${totalNormativeErrors} > --max-normative-errors=${opts.maxNormativeErrors}`,
        );
        process.exit(1);
      }
    }
  }

  const comparison =
    baseline && opts.baselinePath
      ? evaluateBaselineComparison(opts.baselinePath, baseline, stdlibReport, examplesReport, semanticReport)
      : null;

  if (comparison) {
    payload["baselineComparison"] = comparison;
    console.log("\n=== Baseline Comparison ===");
    console.log(
      `Stage 1: ${comparison.stage1.actualRate?.toFixed(2)}% (baseline=${comparison.stage1.baselineRate !== null ? `${comparison.stage1.baselineRate.toFixed(2)}%` : "N/A"}, delta=${formatDeltaCell(comparison.stage1.deltaRate)}, newFailures=${comparison.stage1.newFailures.length})`,
    );
    if (comparison.stage2) {
      console.log(
        `Stage 2: ${comparison.stage2.actualRate !== null ? `${comparison.stage2.actualRate.toFixed(2)}%` : "N/A"} (baseline=${comparison.stage2.baselineRate !== null ? `${comparison.stage2.baselineRate.toFixed(2)}%` : "N/A"}, delta=${formatDeltaCell(comparison.stage2.deltaRate)}, newFailures=${comparison.stage2.newFailures.length})`,
      );
    }
    if (comparison.stage3Semantic) {
      console.log(
        `Stage 3: ${comparison.stage3Semantic.actualRate?.toFixed(2)}% (baseline=${comparison.stage3Semantic.baselineRate !== null ? `${comparison.stage3Semantic.baselineRate.toFixed(2)}%` : "N/A"}, delta=${formatDeltaCell(comparison.stage3Semantic.deltaRate)}, newFailures=${comparison.stage3Semantic.newFailures.length})`,
      );
    }
  }

  if (opts.jsonOut) {
    fs.mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
    fs.writeFileSync(opts.jsonOut, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(`\nWrote JSON report -> ${opts.jsonOut}`);
  }

  if (opts.summaryMdOut) {
    const md = formatSummaryMarkdown({
      stdlibReport,
      examplesReport,
      semanticReport,
      normativeLint: normativeLintSummary,
      parallelSummary,
      comparison,
    });
    fs.mkdirSync(path.dirname(opts.summaryMdOut), { recursive: true });
    fs.writeFileSync(opts.summaryMdOut, md, "utf8");
    console.log(`Wrote Markdown summary -> ${opts.summaryMdOut}`);
  }

  if (opts.failOnRegression && comparison?.regressed) {
    for (const reason of comparison.reasons) {
      console.error(`FAIL (Regression): ${reason}`);
    }
    process.exit(1);
  }

  if (opts.minStdlibRate > 0 && stdlibReport.parseCleanRate < opts.minStdlibRate) {
    console.error(`FAIL: Stdlib parse-clean rate ${stdlibReport.parseCleanRate}% < ${opts.minStdlibRate}%`);
    process.exit(1);
  }
  if (opts.minExamplesRate > 0 && examplesReport && examplesReport.parseCleanRate < opts.minExamplesRate) {
    console.error(`FAIL: Examples parse-clean rate ${examplesReport.parseCleanRate}% < ${opts.minExamplesRate}%`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[omg-conformance-benchmark] Error:", err);
  process.exit(1);
});
