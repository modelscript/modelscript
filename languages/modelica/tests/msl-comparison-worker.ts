// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Worker process to verify, simulate, render, and flatten an MSL model in isolation.
 *
 * Capabilities:
 *   1. Flattening parity comparison against OpenModelica (omc)
 *   2. Numerical simulation trajectory comparison against OMC (CSV)
 *   3. Headless Icon SVG validation and specification compliance
 *   4. Headless Diagram rendering and component placement verification
 */

import { StringWriter } from "@modelscript/dsl/utils";
import { createWasmParser } from "@modelscript/modelica/parser";
import { ArenaDAEPrinter, initBltWasm } from "@modelscript/runtime";
import { simulateArena, simulateArenaAsync } from "@modelscript/simulate";
import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { Cst } from "../src-gen/bindings.js";
import { Context } from "../src/context.js";
import { AnnotationEvaluator } from "../src/diagram/annotation-evaluator.js";
import { buildDiagramData, getClassIconSvg, renderDiagramSvg, x6MarkupToSvg } from "../src/diagram/data.js";
import {
  buildOmcReferenceSvgFromAnnotation,
  readCachedOmcReferenceSvg,
  writeCachedOmcReferenceSvg,
} from "../src/diagram/omc-reference-svg.js";
import { computeSvgVisualSimilarity } from "../src/diagram/visual-similarity.js";
import { canonicalizeEqualityCliques, canonicalizeEquation } from "./dae-normalizer.js";
import type {
  DiagramComparisonResult,
  FlattenResult,
  IconValidationResult,
  SimComparisonResult,
  WorkerResult,
  WorkerTask,
} from "./msl-types.js";
import { NodeFileSystem } from "./node-filesystem.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "../../..");

// ── Hierarchy & Package Reconstruction ──────────────────────────────────────────

export function linkMslPackageHierarchy(
  symbolIndex: { symbols: Map<number, any>; byName: Map<string, number[]>; childrenOf: Map<number, number[]> },
  mslDir: string,
  rootPkgName: string = "Modelica",
): void {
  let nextId = 100000;
  for (const id of symbolIndex.symbols.keys()) {
    if (id > nextId) nextId = id + 1;
  }

  // Pre-index existing package symbols by their FQN
  for (const [id, sym] of symbolIndex.symbols.entries()) {
    if (
      sym.kind === "Class" &&
      sym.ruleName === "class_definition" &&
      sym.resourceId &&
      sym.resourceId.startsWith(mslDir)
    ) {
      const rel = path.relative(mslDir, sym.resourceId).replace(/\\/g, "/");
      if (rel.endsWith("/package.mo") || rel === "package.mo") {
        const parts = rel
          .replace(/\/?package\.mo$/, "")
          .split("/")
          .filter(Boolean);
        const isPkgMatch =
          (parts.length === 0 && sym.name === rootPkgName) ||
          (parts.length > 0 && sym.name === parts[parts.length - 1]);
        if (isPkgMatch) {
          const fqn = [rootPkgName, ...parts].join(".");
          const list = symbolIndex.byName.get(fqn) || [];
          if (!list.includes(id)) {
            list.unshift(id);
            symbolIndex.byName.set(fqn, list);
          }
        }
      }
    }
  }

  function getOrCreatePackageSymbol(fqn: string): number {
    const parts = fqn.split(".");
    let parentId: number | null = null;
    let currentFQN = "";

    for (const part of parts) {
      currentFQN = currentFQN ? `${currentFQN}.${part}` : part;
      const foundList = symbolIndex.byName.get(currentFQN);
      let symId: number | undefined;

      if (foundList && foundList.length > 0) {
        for (const candidateId of foundList) {
          const candidate = symbolIndex.symbols.get(candidateId);
          if (
            candidate &&
            candidate.kind === "Class" &&
            (candidate.ruleName === "class_definition" || candidate.metadata?.classKind === "package")
          ) {
            symId = candidateId;
            break;
          }
        }
      }

      if (symId !== undefined) {
        if (currentFQN === rootPkgName) {
          const modSym = symbolIndex.symbols.get(symId);
          if (modSym) modSym.parentId = null;
        } else if (parentId !== null && symId !== parentId) {
          const existingSym = symbolIndex.symbols.get(symId);
          const prevParent = existingSym?.parentId != null ? symbolIndex.symbols.get(existingSym.parentId) : null;
          const hasBrokenParent =
            existingSym &&
            (existingSym.parentId === null ||
              existingSym.parentId === undefined ||
              !prevParent ||
              (prevParent.kind !== "Class" && prevParent.kind !== "Package"));
          if (existingSym && hasBrokenParent) {
            if (existingSym.parentId !== null && existingSym.parentId !== undefined) {
              const oldChildren = symbolIndex.childrenOf.get(existingSym.parentId);
              if (oldChildren) {
                const idx = oldChildren.indexOf(symId);
                if (idx !== -1) oldChildren.splice(idx, 1);
              }
            }
            existingSym.parentId = parentId;
            const childList = symbolIndex.childrenOf.get(parentId) || [];
            if (!childList.includes(symId)) {
              childList.push(symId);
              symbolIndex.childrenOf.set(parentId, childList);
            }
          }
        }
      } else {
        symId = nextId++;
        const entry = {
          id: symId,
          kind: "Class",
          name: part,
          ruleName: "class_definition",
          namePath: "",
          fieldName: null,
          parentId,
          resourceId: "",
          startOffset: 0,
          endOffset: 0,
          exports: [],
          inherits: [],
          metadata: { classKind: "package" },
        };
        symbolIndex.symbols.set(symId, entry);

        const byFQN = symbolIndex.byName.get(currentFQN) || [];
        byFQN.unshift(symId);
        symbolIndex.byName.set(currentFQN, byFQN);

        const childList = symbolIndex.childrenOf.get(parentId ?? 0) || [];
        childList.push(symId);
        symbolIndex.childrenOf.set(parentId ?? 0, childList);
      }
      parentId = symId;
    }
    return parentId ?? 0;
  }

  for (const [id, sym] of symbolIndex.symbols.entries()) {
    if (
      sym.kind === "Class" &&
      sym.ruleName === "class_definition" &&
      (sym.parentId === null || sym.parentId === undefined) &&
      sym.resourceId &&
      sym.resourceId.startsWith(mslDir)
    ) {
      const rel = path.relative(mslDir, sym.resourceId);
      const dirParts = rel.replace(/\.mo$/, "").split(path.sep);
      let parentPkgFQN: string;
      if (dirParts[dirParts.length - 1] === sym.name) {
        parentPkgFQN = [rootPkgName, ...dirParts.slice(0, -1)].join(".");
      } else if (dirParts[dirParts.length - 1] === "package") {
        if (dirParts.length <= 1) {
          parentPkgFQN = "";
        } else {
          const pkgName = dirParts[dirParts.length - 2];
          if (sym.name === pkgName) {
            parentPkgFQN = [rootPkgName, ...dirParts.slice(0, -2)].join(".");
          } else {
            parentPkgFQN = [rootPkgName, ...dirParts.slice(0, -1)].join(".");
          }
        }
      } else {
        parentPkgFQN = [rootPkgName, ...dirParts].join(".");
      }

      if (parentPkgFQN) {
        const parentPkgId = getOrCreatePackageSymbol(parentPkgFQN);
        if (parentPkgId !== id) {
          sym.parentId = parentPkgId;
          const childList = symbolIndex.childrenOf.get(parentPkgId) || [];
          if (!childList.includes(id)) {
            childList.push(id);
            symbolIndex.childrenOf.set(parentPkgId, childList);
          }
        }
      }
    }
  }
}

export function resolveSymbolId(context: Context, name: string): number | null {
  const index = context.queryEngine.index;
  const parts = name.split(".");
  let currentIds = index.byName.get(parts[0]);
  if (!currentIds) return null;
  for (let i = 1; i < parts.length && currentIds && currentIds.length > 0; i++) {
    const part = parts[i];
    const nextIds: number[] = [];
    for (const parentId of currentIds) {
      const children = index.childrenOf.get(parentId);
      if (children) {
        for (const childId of children) {
          const childEntry = index.symbols.get(childId);
          if (childEntry && childEntry.name === part) {
            nextIds.push(childId);
          }
        }
      }
    }
    currentIds = nextIds;
  }
  return currentIds && currentIds.length > 0 ? currentIds[0] : null;
}

// ── OpenModelica Execution Helpers ─────────────────────────────────────────────

function cleanFlatText(text: string): string {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/^(?:true\r?\n)+/, "").trim();
  if (cleaned.startsWith('"')) {
    cleaned = cleaned.slice(1);
    if (cleaned.endsWith('"')) {
      cleaned = cleaned.slice(0, -1);
    }
    cleaned = cleaned.replace(/\\(\\|")/g, "$1");
  }
  return cleaned;
}

function parseFlatModel(rawText: string): { vars: string[]; eqs: string[] } {
  const cleanedText = cleanFlatText(rawText);
  // Collapse embedded newlines inside Modelica double-quoted string literals (e.g. multi-line descriptions)
  let text = "";
  let inQuote = false;
  for (let i = 0; i < cleanedText.length; i++) {
    const ch = cleanedText[i]!;
    if (ch === "\\" && inQuote && i + 1 < cleanedText.length) {
      text += ch + cleanedText[i + 1]!;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      text += ch;
      continue;
    }
    if (inQuote && (ch === "\n" || ch === "\r")) {
      text += " ";
      continue;
    }
    text += ch;
  }
  const vars: string[] = [];
  const eqs: string[] = [];
  let inClass = false;
  let inEquation = false;

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim().replace(/^"/, "");
    if (!line || line.startsWith("//")) continue;
    if (!inClass) {
      if (line.startsWith("class ")) {
        inClass = true;
      }
      continue;
    }
    if (line === "equation" || line === "initial equation" || line === "algorithm" || line === "initial algorithm") {
      inEquation = true;
      continue;
    }
    if (line === "public" || line === "protected") {
      continue;
    }
    if (line.startsWith("end ") && !/^end\s+(when|if|for|while)\b/.test(line)) {
      break;
    }
    if (inEquation) {
      eqs.push(line);
    } else {
      vars.push(line);
    }
  }
  return { vars, eqs };
}

interface OmcExecResult {
  stdout: string;
  stderr: string;
  durationMs: number;
  cpuMs?: number;
  peakMemoryMB?: number;
}

function runOmcWithStats(cmdArgs: string[], options: { cwd?: string; timeout?: number }): OmcExecResult {
  const t0 = Date.now();
  const pyCode = `import resource, subprocess, sys
res = subprocess.run(sys.argv[1:], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
r = resource.getrusage(resource.RUSAGE_CHILDREN)
sys.stderr.write(f'___OMC_STATS___:{r.ru_utime}:{r.ru_stime}:{r.ru_maxrss}\\n')
sys.stdout.buffer.write(res.stdout)
sys.stderr.buffer.write(res.stderr)
sys.exit(res.returncode)`;

  try {
    const res = spawnSync("python3", ["-c", pyCode, ...cmdArgs], {
      cwd: options.cwd,
      timeout: options.timeout ?? 60_000,
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
    });

    const durationMs = Date.now() - t0;
    const stderrRaw = res.stderr || "";
    let cpuMs: number | undefined;
    let peakMemoryMB: number | undefined;
    let cleanStderr = stderrRaw;

    const statsMatch = stderrRaw.match(/___OMC_STATS___:([0-9.]+):([0-9.]+):([0-9]+)/);
    if (statsMatch) {
      const u = parseFloat(statsMatch[1]);
      const s = parseFloat(statsMatch[2]);
      const rssKb = parseInt(statsMatch[3], 10);
      cpuMs = Math.round((u + s) * 1000);
      peakMemoryMB = Number((rssKb / 1024).toFixed(2));
      cleanStderr = stderrRaw.replace(/___OMC_STATS___:[0-9.]+:[0-9.]+:[0-9]+\n?/, "");
    }

    return {
      stdout: res.stdout || "",
      stderr: cleanStderr,
      durationMs,
      cpuMs,
      peakMemoryMB,
    };
  } catch {
    const stdout = execSync(cmdArgs.map((a) => `"${a}"`).join(" "), {
      cwd: options.cwd,
      timeout: options.timeout ?? 60_000,
      encoding: "utf-8",
    });
    return {
      stdout,
      stderr: "",
      durationMs: Date.now() - t0,
    };
  }
}

function buildOmcExtraLoads(task: WorkerTask): string {
  if (!task.extraLibraries || task.extraLibraries.length === 0) return "";
  let loads = "";
  for (const extra of task.extraLibraries) {
    if (!fs.existsSync(extra.path)) continue;
    const stat = fs.statSync(extra.path);
    let pkgMo = extra.path;
    if (stat.isDirectory()) {
      const candidate1 = path.join(extra.path, "package.mo");
      const candidate2 = path.join(extra.path, `${extra.name}.mo`);
      pkgMo = fs.existsSync(candidate1) ? candidate1 : candidate2;
    }
    if (fs.existsSync(pkgMo)) {
      loads += `loadFile("${pkgMo.replace(/\\/g, "/")}");\n`;
    }
  }
  return loads;
}

function runOmcFlatten(task: WorkerTask): {
  success: boolean;
  cached: boolean;
  durationMs: number;
  cpuMs?: number;
  peakMemoryMB?: number;
  flatText: string;
  error?: string;
} {
  const omcCacheDir = path.join(task.cacheDir, "omc", task.version, "flat");
  fs.mkdirSync(omcCacheDir, { recursive: true });
  const cacheFile = path.join(omcCacheDir, `${task.modelFqn}.mo`);
  const metaFile = path.join(omcCacheDir, `${task.modelFqn}.meta.json`);

  if (!task.forceOmc && fs.existsSync(cacheFile)) {
    const flatText = fs.readFileSync(cacheFile, "utf-8");
    let meta: { durationMs: number; cpuMs?: number; peakMemoryMB?: number } = { durationMs: 0 };
    if (fs.existsSync(metaFile)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaFile, "utf-8"));
      } catch {
        // ignore
      }
    }
    return {
      success: true,
      cached: true,
      durationMs: meta.durationMs,
      cpuMs: meta.cpuMs,
      peakMemoryMB: meta.peakMemoryMB,
      flatText,
    };
  }

  const pkgMo = path.join(task.mslDir, "package.mo");
  const extraLoads = buildOmcExtraLoads(task);
  const mosScript = `
${extraLoads}loadFile("${pkgMo.replace(/\\/g, "/")}");
res := instantiateModel(${task.modelFqn});
err := getErrorString();
if res == "" then
  print("OMC_ERROR: " + err + "\\n");
else
  print(res);
end if;
`;

  const tmpMos = path.join(task.cacheDir, `temp_flat_${process.pid}_${Date.now()}.mos`);
  fs.writeFileSync(tmpMos, mosScript, "utf-8");

  try {
    const omcRes = runOmcWithStats(["omc", tmpMos], { timeout: 45_000 });
    const stdout = omcRes.stdout;
    const durationMs = omcRes.durationMs;
    const cpuMs = omcRes.cpuMs;
    const peakMemoryMB = omcRes.peakMemoryMB;

    if (stdout.includes("OMC_ERROR:") || omcRes.stderr.includes("OMC_ERROR:")) {
      const errLine =
        (stdout + "\n" + omcRes.stderr).split("\n").find((l) => l.includes("OMC_ERROR:")) || "Unknown OMC error";
      return { success: false, cached: false, durationMs, cpuMs, peakMemoryMB, flatText: "", error: errLine };
    }

    const flatText = stdout.trim();
    if (flatText.length > 0 && flatText.includes("class ")) {
      fs.writeFileSync(cacheFile, flatText, "utf-8");
      fs.writeFileSync(metaFile, JSON.stringify({ durationMs, cpuMs, peakMemoryMB }), "utf-8");
      return { success: true, cached: false, durationMs, cpuMs, peakMemoryMB, flatText };
    }
    return {
      success: false,
      cached: false,
      durationMs,
      cpuMs,
      peakMemoryMB,
      flatText: "",
      error: "Empty or invalid OMC output",
    };
  } catch (err: any) {
    return {
      success: false,
      cached: false,
      durationMs: 0,
      flatText: "",
      error: err.message || String(err),
    };
  } finally {
    try {
      if (fs.existsSync(tmpMos)) fs.unlinkSync(tmpMos);
    } catch {
      // ignore
    }
  }
}

// ── Fast Streaming OMC CSV Helpers ──────────────────────────────────────────────

export function parseCsvRow(line: string): string[] {
  const fields: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < line.length && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function isAsciiWsByte(b: number): boolean {
  return b === 32 || b === 9 || b === 10 || b === 11 || b === 12 || b === 13;
}

export function readOmcCsvHeader(csvPath: string): { header: string[]; dataStartOffset: number } {
  const fd = fs.openSync(csvPath, "r");
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize === 0) return { header: [""], dataStartOffset: 0 };

    const chunk = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    let firstNonWs = -1;

    // Skip leading ASCII whitespace to match csvContent.trim()
    while (pos < fileSize && firstNonWs < 0) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) {
        if (!isAsciiWsByte(chunk[i]!)) {
          firstNonWs = pos + i;
          break;
        }
      }
      pos += n;
    }

    if (firstNonWs < 0) {
      return { header: [""], dataStartOffset: fileSize };
    }

    const headerChunks: Buffer[] = [];
    let readPos = firstNonWs;
    let dataStartOffset = fileSize;

    while (readPos < fileSize) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, readPos);
      if (n <= 0) break;
      const nlIdx = chunk.indexOf(10, 0);
      if (nlIdx >= 0 && nlIdx < n) {
        let end = nlIdx;
        if (end > 0 && chunk[end - 1] === 13) end--;
        if (end > 0) headerChunks.push(Buffer.from(chunk.subarray(0, end)));
        dataStartOffset = readPos + nlIdx + 1;
        break;
      }
      headerChunks.push(Buffer.from(chunk.subarray(0, n)));
      readPos += n;
    }

    let headerBuf = headerChunks.length === 1 ? headerChunks[0]! : Buffer.concat(headerChunks);
    // Strip trailing \r or trailing whitespace when header is the only line without trailing \n
    let hEnd = headerBuf.length;
    if (dataStartOffset === fileSize) {
      while (hEnd > 0 && isAsciiWsByte(headerBuf[hEnd - 1]!)) hEnd--;
    } else if (hEnd > 0 && headerBuf[hEnd - 1] === 13) {
      hEnd--;
    }
    if (hEnd !== headerBuf.length) headerBuf = headerBuf.subarray(0, hEnd);

    const header = parseCsvRow(headerBuf.toString("utf-8")).map((c) => c.trim());
    return { header, dataStartOffset };
  } finally {
    fs.closeSync(fd);
  }
}

export function countCsvDataRows(csvPath: string, dataStartOffset?: number): number {
  const startOffset = dataStartOffset !== undefined ? dataStartOffset : readOmcCsvHeader(csvPath).dataStartOffset;
  const fd = fs.openSync(csvPath, "r");
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (startOffset >= fileSize) return 0;
    const bufSize = Math.min(4 * 1024 * 1024, Math.max(64 * 1024, fileSize - startOffset + 1));
    const buf = Buffer.allocUnsafe(bufSize);
    let pos = startOffset;
    let totalNewlines = 0;
    let trailingWsNewlines = 0;
    let sawNonWsAfterLastNl = false;

    while (pos < fileSize) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) {
        const b = buf[i]!;
        if (b === 10) {
          totalNewlines++;
          if (sawNonWsAfterLastNl) {
            sawNonWsAfterLastNl = false;
            trailingWsNewlines = 0;
          } else {
            trailingWsNewlines++;
          }
        } else if (!isAsciiWsByte(b)) {
          sawNonWsAfterLastNl = true;
          trailingWsNewlines = 0;
        }
      }
      pos += n;
    }
    return totalNewlines - trailingWsNewlines + (sawNonWsAfterLastNl ? 1 : 0);
  } finally {
    fs.closeSync(fd);
  }
}

const POW10_EXACT = [1, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15];

function parseAsciiNumberFast(buf: Buffer, start: number, end: number): number {
  let s = start;
  let e = end;
  while (s < e && buf[s]! <= 32) s++;
  while (e > s && buf[e - 1]! <= 32) e--;
  if (s >= e) return 0;

  let neg = false;
  const first = buf[s]!;
  if (first === 45 /* '-' */) {
    neg = true;
    s++;
  } else if (first === 43 /* '+' */) {
    s++;
  }
  if (s >= e) return NaN;

  let mant = 0;
  let sigDigits = 0;
  let sawDot = false;
  let fracDigits = 0;
  let sawDigit = false;

  for (let i = s; i < e; i++) {
    const b = buf[i]!;
    if (b >= 48 && b <= 57) {
      sawDigit = true;
      const d = b - 48;
      if (sigDigits > 0 || d !== 0) {
        sigDigits++;
        if (sigDigits > 15) {
          return Number(buf.toString("ascii", start, end));
        }
        mant = mant * 10 + d;
      }
      if (sawDot) {
        fracDigits++;
        if (fracDigits > 15) {
          return Number(buf.toString("ascii", start, end));
        }
      }
    } else if (b === 46 /* '.' */ && !sawDot) {
      sawDot = true;
    } else {
      return Number(buf.toString("ascii", start, end));
    }
  }

  if (!sawDigit) return NaN;
  if (sigDigits === 0) return neg ? -0 : 0;
  if (fracDigits === 0) return neg ? -mant : mant;
  return (neg ? -mant : mant) / POW10_EXACT[fracDigits]!;
}

export function loadOmcCsvColumns(
  csvPath: string,
  dataStartOffset: number,
  header: string[],
  neededVars: Set<string>,
  omcDataByVar: Map<string, number[]>,
): number {
  const newArrays = new Map<string, number[]>();
  const targetColIndices: number[] = [];
  const targetArrays: number[][] = [];

  for (let c = 0; c < header.length; c++) {
    const h = header[c]!;
    if (neededVars.has(h) && !omcDataByVar.has(h)) {
      let arr = newArrays.get(h);
      if (!arr) {
        arr = [];
        newArrays.set(h, arr);
      }
      targetColIndices.push(c);
      targetArrays.push(arr);
    }
  }
  for (const [h, arr] of newArrays) {
    omcDataByVar.set(h, arr);
  }

  const numWanted = targetColIndices.length;
  if (numWanted === 0) {
    return countCsvDataRows(csvPath, dataStartOffset);
  }

  const fd = fs.openSync(csvPath, "r");
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (dataStartOffset >= fileSize) return 0;

    const initBufSize = Math.min(4 * 1024 * 1024, Math.max(64 * 1024, fileSize - dataStartOffset + 1));
    let buf = Buffer.allocUnsafe(initBufSize);
    let carry = 0;
    let filePos = dataStartOffset;
    let totalNewlines = 0;
    let trailingWsNewlines = 0;
    let sawNonWsAfterLastNl = false;
    let pendingWsLines = 0;

    const parseDataLine = (lineStart: number, lineEnd: number, isEofFragment: boolean) => {
      if (lineStart === lineEnd) return;
      let hasNonWs = false;
      for (let i = lineStart; i < lineEnd; i++) {
        if (!isAsciiWsByte(buf[i]!)) {
          hasNonWs = true;
          break;
        }
      }
      if (!hasNonWs) {
        if (!isEofFragment) {
          pendingWsLines++;
        }
        return;
      }

      while (pendingWsLines > 0) {
        pendingWsLines--;
        for (let k = 0; k < numWanted; k++) {
          targetArrays[k]!.push(targetColIndices[k] === 0 ? 0 : (undefined as unknown as number));
        }
      }

      sawNonWsAfterLastNl = true;
      trailingWsNewlines = 0;

      let colIdx = 0;
      let cellStart = lineStart;
      let wIdx = 0;
      let nextWanted = targetColIndices[0]!;
      let hitQuote = false;

      for (let pos = lineStart; pos <= lineEnd; pos++) {
        const b = pos < lineEnd ? buf[pos]! : 44; // sentinel ',' at lineEnd
        if (b === 34) {
          hitQuote = true;
          break;
        }
        if (b === 44) {
          if (colIdx === nextWanted) {
            targetArrays[wIdx]!.push(parseAsciiNumberFast(buf, cellStart, pos));
            wIdx++;
            if (wIdx === numWanted) {
              break;
            }
            nextWanted = targetColIndices[wIdx]!;
          }
          colIdx++;
          cellStart = pos + 1;
        }
      }

      if (hitQuote) {
        const rawLine = buf.toString("utf-8", lineStart, lineEnd);
        const rawCells = parseCsvRow(rawLine);
        for (let k = wIdx; k < numWanted; k++) {
          const c = targetColIndices[k]!;
          targetArrays[k]!.push(c < rawCells.length ? Number(rawCells[c]!) : (undefined as unknown as number));
        }
      } else if (wIdx < numWanted) {
        for (let k = wIdx; k < numWanted; k++) {
          targetArrays[k]!.push(undefined as unknown as number);
        }
      }
    };

    while (true) {
      const bytesRead = filePos < fileSize ? fs.readSync(fd, buf, carry, buf.length - carry, filePos) : 0;
      filePos += bytesRead;
      const totalLen = carry + bytesRead;
      if (totalLen === 0) break;

      const isEof = bytesRead === 0 || filePos >= fileSize;
      let lineStart = 0;
      while (lineStart < totalLen) {
        const nlPos = buf.indexOf(10, lineStart);
        if (nlPos < 0 || nlPos >= totalLen) {
          break;
        }
        let lineEnd = nlPos;
        if (lineEnd > lineStart && buf[lineEnd - 1] === 13) {
          lineEnd--;
        }
        parseDataLine(lineStart, lineEnd, false);
        totalNewlines++;
        if (sawNonWsAfterLastNl) {
          sawNonWsAfterLastNl = false;
          trailingWsNewlines = 0;
        } else {
          trailingWsNewlines++;
        }
        lineStart = nlPos + 1;
      }

      const remaining = totalLen - lineStart;
      if (isEof) {
        if (remaining > 0) {
          let lineEnd = totalLen;
          if (lineEnd > lineStart && buf[lineEnd - 1] === 13) {
            lineEnd--;
          }
          parseDataLine(lineStart, lineEnd, true);
        }
        break;
      }

      if (remaining === buf.length) {
        // Line exceeds current buffer capacity; double buffer and continue reading
        const bigger = Buffer.allocUnsafe(buf.length * 2);
        buf.copy(bigger, 0, 0, totalLen);
        buf = bigger;
        carry = totalLen;
      } else {
        if (remaining > 0) {
          buf.copy(buf, 0, lineStart, totalLen);
        }
        carry = remaining;
      }
    }

    return totalNewlines - trailingWsNewlines + (sawNonWsAfterLastNl ? 1 : 0);
  } finally {
    fs.closeSync(fd);
  }
}

function runOmcSimulate(
  task: WorkerTask,
  startTime: number,
  stopTime: number,
  intervals: number,
): {
  success: boolean;
  cached: boolean;
  durationMs: number;
  cpuMs?: number;
  peakMemoryMB?: number;
  csvPath?: string;
  error?: string;
} {
  const omcSimCacheDir = path.join(task.cacheDir, "omc", task.version, "sim");
  fs.mkdirSync(omcSimCacheDir, { recursive: true });
  const cacheFile = path.join(omcSimCacheDir, `${task.modelFqn}.csv`);
  const metaFile = path.join(omcSimCacheDir, `${task.modelFqn}.meta.json`);

  if (!task.forceOmc && fs.existsSync(cacheFile)) {
    let meta: { durationMs: number; cpuMs?: number; peakMemoryMB?: number; intervals?: number } = { durationMs: 0 };
    if (fs.existsSync(metaFile)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaFile, "utf-8"));
      } catch {
        // ignore
      }
    }
    let isIntervalMismatch: boolean;
    if (meta.intervals !== undefined) {
      isIntervalMismatch = meta.intervals !== intervals;
    } else {
      const cachedSteps = countCsvDataRows(cacheFile);
      isIntervalMismatch = Math.abs(cachedSteps - intervals) > 50;
    }
    if (!isIntervalMismatch) {
      return {
        success: true,
        cached: true,
        durationMs: meta.durationMs,
        cpuMs: meta.cpuMs,
        peakMemoryMB: meta.peakMemoryMB,
        csvPath: cacheFile,
      };
    }
  }

  const pkgMo = path.join(task.mslDir, "package.mo");
  const tmpDir = path.join(task.cacheDir, `tmp_sim_${process.pid}_${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const extraLoads = buildOmcExtraLoads(task);
  const mosScript = `
${extraLoads}loadFile("${pkgMo.replace(/\\/g, "/")}");
res := simulate(${task.modelFqn}, startTime=${startTime}, stopTime=${stopTime}, numberOfIntervals=${intervals}, outputFormat="csv");
err := getErrorString();
if err <> "" then
  print("OMC_ERROR: " + err + "\\n");
end if;
`;

  const mosPath = path.join(tmpDir, "run.mos");
  fs.writeFileSync(mosPath, mosScript, "utf-8");

  try {
    const omcRes = runOmcWithStats(["omc", mosPath], { cwd: tmpDir, timeout: 60_000 });
    const durationMs = omcRes.durationMs;
    const cpuMs = omcRes.cpuMs;
    const peakMemoryMB = omcRes.peakMemoryMB;

    const csvPath = path.join(tmpDir, `${task.modelFqn}_res.csv`);
    if (fs.existsSync(csvPath)) {
      fs.copyFileSync(csvPath, cacheFile);
      fs.writeFileSync(metaFile, JSON.stringify({ durationMs, cpuMs, peakMemoryMB, intervals }), "utf-8");
      return { success: true, cached: false, durationMs, cpuMs, peakMemoryMB, csvPath: cacheFile };
    }

    const err = omcRes.stdout.includes("OMC_ERROR:")
      ? omcRes.stdout.split("\n").find((l) => l.includes("OMC_ERROR:"))
      : "OMC simulation failed to generate CSV";
    return { success: false, cached: false, durationMs, cpuMs, peakMemoryMB, error: err };
  } catch (err: any) {
    return { success: false, cached: false, durationMs: 0, error: err.message || String(err) };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function runOmcDiagram(
  task: WorkerTask,
  inheritedFqns: string[] = [],
): {
  success: boolean;
  cached: boolean;
  durationMs?: number;
  cpuMs?: number;
  peakMemoryMB?: number;
  nodeCount: number;
  edgeCount: number;
  components: { name: string; type: string; placement?: any }[];
  connections: { from: string; to: string }[];
  diagramAnnotation?: string;
  error?: string;
  hasInherited?: boolean;
} {
  const omcCacheDir = path.join(task.cacheDir, "omc", task.version, "diagram");
  fs.mkdirSync(omcCacheDir, { recursive: true });
  const cacheFile = path.join(omcCacheDir, `${task.modelFqn}.json`);

  if (!task.forceOmc && fs.existsSync(cacheFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
      if (!inheritedFqns || inheritedFqns.length === 0 || data.hasInherited) {
        return {
          ...data,
          cached: true,
        };
      }
    } catch {
      // cache corrupted, re-run
    }
  }

  const pkgMo = path.join(task.mslDir, "package.mo");
  const allClasses = [task.modelFqn, ...inheritedFqns];
  const extraLoads = buildOmcExtraLoads(task);

  const mosScript = `
${extraLoads}loadFile("${pkgMo.replace(/\\/g, "/")}");
${allClasses
  .map(
    (cls, idx) => `
cCount_${idx} := getConnectionCount(${cls});
print("CONN_START_${idx}\\n");
for i in 1:cCount_${idx} loop
  c := getNthConnection(${cls}, i);
  print("CONN:" + c[1] + "->" + c[2] + "\\n");
end for;
print("CONN_END_${idx}\\n");
print("COMPS_START_${idx}\\n");
getComponents(${cls});
print("COMPS_END_${idx}\\n");
print("ANNOTS_START_${idx}\\n");
getComponentAnnotations(${cls});
print("ANNOTS_END_${idx}\\n");
`,
  )
  .join("\n")}
print("DIAG_START\\n");
getDiagramAnnotation(${task.modelFqn});
print("DIAG_END\\n");
`;

  const tmpMos = path.join(task.cacheDir, `temp_diag_${process.pid}_${Date.now()}.mos`);
  fs.writeFileSync(tmpMos, mosScript, "utf-8");

  try {
    const omcRes = runOmcWithStats(["omc", tmpMos], { timeout: 45_000 });
    const stdout = omcRes.stdout;

    if (!stdout.includes("DIAG_END") || (stdout.includes("Error:") && !stdout.includes("COMPS_START_0"))) {
      return {
        success: false,
        cached: false,
        durationMs: omcRes.durationMs,
        cpuMs: omcRes.cpuMs,
        peakMemoryMB: omcRes.peakMemoryMB,
        nodeCount: 0,
        edgeCount: 0,
        components: [],
        connections: [],
        error: stdout.slice(0, 300) || "OMC diagram query timed out or truncated before DIAG_END",
      };
    }

    // Parse connections across all classes
    const connections: { from: string; to: string }[] = [];
    const connSet = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith("CONN:")) {
        const arrowIdx = line.indexOf("->");
        if (arrowIdx >= 0) {
          const from = line.slice(5, arrowIdx).trim();
          const to = line.slice(arrowIdx + 2).trim();
          if (from && to) {
            const key = `${from}->${to}`;
            if (!connSet.has(key)) {
              connSet.add(key);
              connections.push({ from, to });
            }
          }
        }
      }
    }

    // Parse components and annotations across all classes
    const placedComps: { name: string; type: string; placement?: any }[] = [];
    const compNameSet = new Set<string>();

    for (let idx = 0; idx < allClasses.length; idx++) {
      const compsStart = stdout.indexOf(`COMPS_START_${idx}`);
      const compsEnd = stdout.indexOf(`COMPS_END_${idx}`);
      const rawComps: { type: string; name: string }[] = [];
      if (compsStart >= 0 && compsEnd > compsStart) {
        const compsSection = stdout.slice(compsStart, compsEnd);
        const compRe = /\{([a-zA-Z0-9_.]+),\s*([a-zA-Z0-9_]+),/g;
        let compM;
        while ((compM = compRe.exec(compsSection)) !== null) {
          rawComps.push({ type: compM[1], name: compM[2] });
        }
      }

      const annotsStart = stdout.indexOf(`ANNOTS_START_${idx}`);
      const annotsEnd = stdout.indexOf(`ANNOTS_END_${idx}`);
      const placements: (any | null)[] = [];
      if (annotsStart >= 0 && annotsEnd > annotsStart) {
        const annotsSection = stdout.slice(annotsStart, annotsEnd);
        let depth = 0;
        let current = "";
        const items: string[] = [];
        const trimmed = annotsSection.trim();
        const firstBrace = trimmed.indexOf("{");
        const lastBrace = trimmed.lastIndexOf("}");
        if (firstBrace >= 0 && lastBrace > firstBrace) {
          const inner = trimmed.slice(firstBrace + 1, lastBrace);
          for (const ch of inner) {
            if (ch === "{" || ch === "(") depth++;
            else if (ch === "}" || ch === ")") depth--;

            if (depth === 0 && ch === ",") {
              items.push(current.trim());
              current = "";
            } else {
              current += ch;
            }
          }
          if (current.trim()) items.push(current.trim());
        }

        const placementRe =
          /Placement\((true|false|-),([-\d.]*|-),([-\d.]*|-),([-\d.]*|-),([-\d.]*|-),([-\d.]*|-),([-\d.]*|-),([-\d.]*|-)/;
        for (let i = 0; i < rawComps.length; i++) {
          const annotStr = items[i] || "";
          const pm = placementRe.exec(annotStr);
          if (pm) {
            placements.push({
              visible: pm[1] === "true",
              origin: [
                pm[2] === "-" || !pm[2] ? 0 : parseFloat(pm[2]),
                pm[3] === "-" || !pm[3] ? 0 : parseFloat(pm[3]),
              ],
              extent: [
                [pm[4] === "-" || !pm[4] ? -10 : parseFloat(pm[4]), pm[5] === "-" || !pm[5] ? -10 : parseFloat(pm[5])],
                [pm[6] === "-" || !pm[6] ? 10 : parseFloat(pm[6]), pm[7] === "-" || !pm[7] ? 10 : parseFloat(pm[7])],
              ],
              rotation: pm[8] === "-" || !pm[8] ? 0 : parseFloat(pm[8]),
            });
          } else {
            placements.push(null);
          }
        }
      }

      for (let i = 0; i < rawComps.length; i++) {
        const c = rawComps[i];
        const p = placements[i];
        if (p != null && !compNameSet.has(c.name)) {
          compNameSet.add(c.name);
          placedComps.push({ ...c, placement: p });
        }
      }
    }

    const diagStartIdx = stdout.indexOf("DIAG_START");
    const diagEndIdx = stdout.indexOf("DIAG_END");
    const diagramAnnotation =
      diagStartIdx >= 0 && diagEndIdx > diagStartIdx
        ? stdout.slice(diagStartIdx + "DIAG_START".length, diagEndIdx).trim()
        : undefined;

    const result = {
      success: true,
      cached: false,
      durationMs: omcRes.durationMs,
      cpuMs: omcRes.cpuMs,
      peakMemoryMB: omcRes.peakMemoryMB,
      nodeCount: placedComps.length,
      edgeCount: connections.length,
      components: placedComps,
      connections,
      ...(diagramAnnotation ? { diagramAnnotation } : {}),
      hasInherited: inheritedFqns.length > 0,
    };

    fs.writeFileSync(cacheFile, JSON.stringify(result), "utf-8");
    return result;
  } catch (err: any) {
    return {
      success: false,
      cached: false,
      durationMs: 0,
      nodeCount: 0,
      edgeCount: 0,
      components: [],
      connections: [],
      error: err.message || String(err),
    };
  } finally {
    try {
      if (fs.existsSync(tmpMos)) fs.unlinkSync(tmpMos);
    } catch {
      // ignore
    }
  }
}

// ── Modelica Adapter Builder for Headless Diagrams and Icons ───────────────────

export function getScopeFromResourceId(resId: string): string[] {
  if (!resId) return [];
  const normalized = resId.replace(/\\/g, "/");
  const match = normalized.match(/(?:Modelica[^/]*\/)(.+)\.mo$/);
  if (!match) return [];
  const parts = match[1].split("/").filter(Boolean);
  return ["Modelica", ...parts];
}

export function collectInheritedClassFqns(cls: any, visited = new Set<string>()): string[] {
  const fqns: string[] = [];
  if (!cls || !cls.extendsClassInstances) return fqns;
  for (const ext of cls.extendsClassInstances) {
    const baseCls = ext?.classInstance;
    if (!baseCls) continue;
    let fqn = "";
    if (baseCls.id != null && cls.context) {
      const symIndex = cls.context.queryEngine?.index;
      if (symIndex) {
        const parts: string[] = [];
        let curr = symIndex.symbols.get(baseCls.id);
        while (curr) {
          if (curr.name) parts.unshift(curr.name);
          if (curr.parentId == null || curr.parentId === curr.id) break;
          curr = symIndex.symbols.get(curr.parentId);
        }
        if (parts.length > 0) fqn = parts.join(".");
      }
    }
    if (!fqn && baseCls.entry?.resourceId) {
      const scope = getScopeFromResourceId(baseCls.entry.resourceId);
      if (scope.length > 0) fqn = scope.join(".");
    }
    if (!fqn && baseCls.name) fqn = baseCls.name;
    if (fqn && !visited.has(fqn)) {
      visited.add(fqn);
      if (!fqn.startsWith("Modelica.Icons.")) {
        fqns.push(fqn);
      }
      fqns.push(...collectInheritedClassFqns(baseCls, visited));
    }
  }
  return fqns;
}

const workerAdapterCache = new WeakMap<Context, Map<number, any>>();

export function buildClassAdapter(context: Context, symbolId: number, visited = new Set<number>()): any {
  let ctxMap = workerAdapterCache.get(context);
  if (!ctxMap) {
    ctxMap = new Map<number, any>();
    workerAdapterCache.set(context, ctxMap);
  }
  const existing = ctxMap.get(symbolId);
  if (existing !== undefined) return existing;

  if (visited.has(symbolId)) return null;
  visited.add(symbolId);

  const queryDB = context.queryEngine.toQueryDB();
  const entry = queryDB.symbol(symbolId);
  if (!entry) return null;
  let cachedClassCst: any;
  let classCstLoaded = false;
  const getClassCst = () => {
    if (!classCstLoaded) {
      cachedClassCst = queryDB.cstNode(symbolId);
      classCstLoaded = true;
    }
    return cachedClassCst;
  };
  const children = queryDB.childrenOf(symbolId) || [];
  const components: any[] = [];
  const connectEquations: any[] = [];
  const extendsClassInstances: any[] = [];

  for (const child of children) {
    if (child.kind === "Component" || child.kind === "Variable") {
      let cachedChildCst: any;
      let childCstLoaded = false;
      const getChildCst = () => {
        if (!childCstLoaded) {
          cachedChildCst = queryDB.cstNode(child.id);
          childCstLoaded = true;
        }
        return cachedChildCst;
      };
      let cachedCompCls: any;
      let compClsLoaded = false;
      const getCompCls = () => {
        if (!compClsLoaded) {
          let tName = (child.metadata?.typeSpecifier ?? child.metadata?.typeName ?? "").trim();
          if (!tName) {
            let curr = getChildCst() as any;
            while (curr && curr.type !== "ComponentClause" && curr.type !== "component_clause") {
              curr = curr.parent;
            }
            tName =
              (Cst?.ComponentClause?.typeSpecifier ? Cst.ComponentClause.typeSpecifier(curr)?.text : null)?.trim() ??
              "";
          }
          if (
            tName === "Real" ||
            tName === "Integer" ||
            tName === "Boolean" ||
            tName === "String" ||
            tName === "StateSelect" ||
            tName === "ExternalObject" ||
            tName === "Clock" ||
            tName.startsWith("SI.") ||
            tName.startsWith("Units.SI.") ||
            tName.startsWith("Modelica.SIunits.") ||
            tName.startsWith("Modelica.Units.")
          ) {
            cachedCompCls = null;
          } else {
            const childClassId = queryDB.query("classInstance", child.id);
            cachedCompCls = childClassId ? buildClassAdapter(context, childClassId, new Set(visited)) : null;
          }
          compClsLoaded = true;
        }
        return cachedCompCls;
      };
      let cachedChildMod: any;
      let childModLoaded = false;
      const getChildMod = () => {
        if (!childModLoaded) {
          cachedChildMod = queryDB.query("effectiveModification", child.id) as any;
          childModLoaded = true;
        }
        return cachedChildMod;
      };
      let cachedModObj: any;
      const compObj: any = {
        id: child.id,
        name: child.name,
        entry: child,
      };
      Object.defineProperties(compObj, {
        cstNode: {
          enumerable: true,
          configurable: true,
          get: getChildCst,
        },
        abstractSyntaxNode: {
          enumerable: true,
          configurable: true,
          get: getChildCst,
        },
        classInstance: {
          enumerable: true,
          configurable: true,
          get: getCompCls,
        },
        modification: {
          enumerable: true,
          configurable: true,
          get() {
            if (cachedModObj !== undefined) return cachedModObj;
            const childMod = getChildMod();
            let exprText = childMod?.bindingExpression?.text ?? childMod?.bindingExpression?.value;
            if (exprText === undefined && childMod?.args) {
              const startArg = childMod.args.find((a: any) => a.name === "start");
              if (startArg) {
                exprText = startArg.value?.text ?? startArg.value;
              }
            }
            cachedModObj = {
              expression: exprText !== undefined ? { text: String(exprText) } : undefined,
              getModificationArgument: (argName: string) => {
                const foundArg = childMod?.args?.find((a: any) => a.name === argName);
                if (foundArg) {
                  const valText = foundArg.value?.text ?? foundArg.value;
                  return { expression: valText !== undefined ? { text: String(valText) } : undefined };
                }
                return undefined;
              },
            };
            return cachedModObj;
          },
        },
      });
      components.push(compObj);
    } else if (child.kind === "ConnectEquation" || child.ruleName?.includes("connect")) {
      let cachedConnCst: any;
      let connCstLoaded = false;
      const getConnCst = () => {
        if (!connCstLoaded) {
          cachedConnCst = queryDB.cstNode(child.id);
          connCstLoaded = true;
        }
        return cachedConnCst;
      };
      let lhs = child.metadata?.lhs ? String(child.metadata.lhs) : "";
      let rhs = child.metadata?.rhs ? String(child.metadata.rhs) : "";
      if (!lhs || !rhs) {
        const connCst = getConnCst();
        if (connCst) {
          const lhsNode = Cst?.ConnectEquation?.lhs ? Cst.ConnectEquation.lhs(connCst) : null;
          const rhsNode = Cst?.ConnectEquation?.rhs ? Cst.ConnectEquation.rhs(connCst) : null;
          lhs = lhsNode?.text?.trim() ?? "";
          rhs = rhsNode?.text?.trim() ?? "";
          if (!lhs || !rhs) {
            const cRefs = (connCst.children || []).filter(
              (c: any) => c.type === "component_reference" || c.type === "ComponentReference",
            );
            if (!lhs && cRefs.length > 0) lhs = cRefs[0]?.text?.trim() ?? "";
            if (!rhs && cRefs.length > 1) rhs = cRefs[1]?.text?.trim() ?? "";
          }
        }
      }
      const connAnnCache = new Map<string, any>();
      const connObj: any = {
        lhs,
        rhs,
        annotation: (name: string) => {
          if (connAnnCache.has(name)) return connAnnCache.get(name);
          const connCst = getConnCst();
          const res = connCst ? new AnnotationEvaluator().evaluate(connCst, name) : null;
          connAnnCache.set(name, res);
          return res;
        },
      };
      Object.defineProperty(connObj, "cstNode", {
        enumerable: true,
        configurable: true,
        get: getConnCst,
      });
      connectEquations.push(connObj);
    } else if (child.kind === "Extends" || child.ruleName?.includes("extends")) {
      let baseSym = queryDB.query("resolvedBaseClass", child.id);
      if (!baseSym && child.name) {
        let baseId = resolveSymbolId(context, child.name);
        if (!baseId && entry.resourceId) {
          const fullScope = getScopeFromResourceId(entry.resourceId);
          if (fullScope.length > 0) fullScope.pop(); // drop class or package filename
          while (fullScope.length > 0 && !baseId) {
            baseId = resolveSymbolId(context, `${fullScope.join(".")}.${child.name}`);
            fullScope.pop();
          }
        }
        if (baseId) baseSym = queryDB.symbol(baseId);
      }
      if (baseSym && !visited.has(baseSym.id)) {
        const baseAdapter = buildClassAdapter(context, baseSym.id, new Set(visited));
        if (baseAdapter) {
          extendsClassInstances.push({ classInstance: baseAdapter });
        }
      }
    }
  }

  const adapter: any = {
    id: symbolId,
    db: queryDB,
    context,
    isClassInstance: true,
    name: entry.name,
    classKind: entry.metadata?.classKind,
    entry,
    components,
    connectEquations,
    extendsClassInstances,
  };
  Object.defineProperties(adapter, {
    cstNode: {
      enumerable: true,
      configurable: true,
      get: getClassCst,
    },
    abstractSyntaxNode: {
      enumerable: true,
      configurable: true,
      get: getClassCst,
    },
  });

  adapter.resolveName = (parts: string[]): any => {
    if (!parts || parts.length === 0) return null;
    const [first, ...rest] = parts;
    let found = components.find((c) => c.name === first);
    if (!found) {
      for (const ext of extendsClassInstances) {
        found = ext.classInstance?.resolveName?.([first]);
        if (found) break;
      }
    }
    if (!found) return null;
    if (rest.length === 0) return found;
    return found.classInstance?.resolveName?.(rest) ?? null;
  };

  const evaluator = new AnnotationEvaluator(adapter);
  for (const comp of components) {
    comp.parent = adapter;
    const compAnnCache = new Map<string, any>();
    comp.annotation = (name: string) => {
      if (compAnnCache.has(name)) return compAnnCache.get(name);
      const childCst = comp.cstNode;
      const res = childCst ? evaluator.evaluate(childCst, name) : null;
      compAnnCache.set(name, res);
      return res;
    };
  }

  const staticAnnCache = new Map<string, any>();
  const ctxAnnCache = new WeakMap<object, Map<string, any>>();
  adapter.annotation = (name: string, _ctx?: any) => {
    const cstNode = getClassCst();
    if (!cstNode) return null;
    if (!_ctx || (!_ctx.classInstance && !_ctx.modification && !_ctx.cstNode)) {
      if (staticAnnCache.has(name)) return staticAnnCache.get(name);
      const res = evaluator.evaluate(cstNode, name);
      staticAnnCache.set(name, res);
      return res;
    }
    let perCtx = ctxAnnCache.get(_ctx);
    if (perCtx && perCtx.has(name)) return perCtx.get(name);
    const res = new AnnotationEvaluator({ componentInstance: _ctx, classInstance: adapter }).evaluate(cstNode, name);
    if (!perCtx) {
      perCtx = new Map<string, any>();
      ctxAnnCache.set(_ctx, perCtx);
    }
    perCtx.set(name, res);
    return res;
  };
  ctxMap.set(symbolId, adapter);
  return adapter;
}

// ── Verification Stage Executors ───────────────────────────────────────────────

function executeFlattenStage(context: Context, task: WorkerTask): FlattenResult {
  const omcRes = runOmcFlatten(task);
  const omcParsed = parseFlatModel(omcRes.flatText);

  const tStart = Date.now();
  const cpuStart = process.cpuUsage();
  let msSuccess = false;
  let msFlatText = "";
  let msError: string | undefined;

  try {
    const arena = context.flattenArena(task.modelFqn, undefined, undefined, {
      omcCompatibility: true,
      ...(task.flattenerBackend ? { backend: task.flattenerBackend } : {}),
    });
    if (arena) {
      const wasmBail = (arena as any).wasmBail as
        { code?: number; reason?: string; description?: string; file?: string; snippet?: string } | undefined;
      const errDiags = arena.diagnostics.filter((d) => d.severity === "error");
      if (task.flattenerBackend === "wasm" && (wasmBail || errDiags.length > 0)) {
        const bailLoc = wasmBail?.file
          ? ` @ ${path.basename(wasmBail.file)}: ${String(wasmBail.snippet ?? "")
              .replace(/\s+/g, " ")
              .slice(0, 120)}`
          : "";
        const bailPrefix = wasmBail ? `[wasmBail:${wasmBail.reason ?? wasmBail.code}${bailLoc}] ` : "";
        const diagMsg = errDiags.map((d) => d.message).join(" | ");
        msError = `${bailPrefix}${diagMsg || wasmBail?.description || "WASM flattening failed"}`.trim();
      } else {
        const out = new StringWriter();
        const printer = new ArenaDAEPrinter(out, arena, true);
        printer.printDAE(arena);
        msFlatText = out.toString().trim();
        msSuccess = true;
      }
    } else {
      msError = "flattenArena returned null (class not resolved)";
    }
  } catch (err: any) {
    msError = err.message || String(err);
  }

  const msDurationMs = Date.now() - tStart;
  const cpuDelta = process.cpuUsage(cpuStart);
  const msCpuMs = Math.round((cpuDelta.user + cpuDelta.system) / 1000);
  const msPeakMemMB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const msParsed = parseFlatModel(msFlatText);

  const extractVarName = (decl: string): string => {
    const noComment = decl
      .replace(/\s*"[^"]*"\s*;?$/, "")
      .replace(/;$/, "")
      .trim();
    const beforeEq = noComment.split("=")[0]!.trim();
    const beforeParen = beforeEq.split("(")[0]!.trim();
    const tokens = beforeParen.split(/\s+/);
    return tokens[tokens.length - 1] ?? beforeParen;
  };
  const omcVarNameSet = new Set(omcParsed.vars.map(extractVarName).filter(Boolean));
  const msVarNameSet = new Set(msParsed.vars.map(extractVarName).filter(Boolean));
  let unmatchedVarNames = 0;
  for (const v of omcVarNameSet) {
    if (!msVarNameSet.has(v)) {
      unmatchedVarNames++;
    }
  }
  for (const v of msVarNameSet) {
    if (!omcVarNameSet.has(v)) {
      unmatchedVarNames++;
    }
  }
  const varNamesMatch = unmatchedVarNames === 0;

  const expand1DVectorEq = (rawEq: string): string[] => {
    const eqNoSemi = rawEq.replace(/;$/, "").trim();
    const eqPos = eqNoSemi.indexOf("=");
    if (eqPos > 0 && eqNoSemi[eqPos - 1] !== ":" && eqNoSemi[eqPos + 1] !== "=") {
      const lhs = eqNoSemi.slice(0, eqPos).trim();
      const rhs = eqNoSemi.slice(eqPos + 1).trim();
      const idxListMatch = lhs.match(/^([A-Za-z_][A-Za-z0-9_.]*)\[\{([0-9,\s]+)\}\]$/);
      const isSimpleLhs = /^[A-Za-z_][A-Za-z0-9_.\[\],]*$/.test(lhs) && !lhs.includes(":");
      const splitTopLevelBrace = (arrStr: string): string[] | null => {
        let depth = 0;
        let inQ = false;
        let inSQ = false;
        const out: string[] = [];
        let start = 1;
        for (let i = 0; i < arrStr.length; i++) {
          const ch = arrStr[i]!;
          if (!inSQ && ch === '"') {
            inQ = !inQ;
            continue;
          }
          if (!inQ && ch === "'") {
            inSQ = !inSQ;
            continue;
          }
          if (inQ || inSQ) continue;
          if (ch === "{" || ch === "(" || ch === "[") depth++;
          else if (ch === "}" || ch === ")" || ch === "]") {
            depth--;
            if (depth === 0 && i < arrStr.length - 1) return null;
          } else if (ch === "," && depth === 1) {
            out.push(arrStr.slice(start, i).trim());
            start = i + 1;
          }
        }
        if (depth !== 0) return null;
        const last = arrStr.slice(start, arrStr.length - 1).trim();
        if (last) out.push(last);
        return out;
      };
      if (isSimpleLhs && !lhs.includes("[") && /\.\s*\*/.test(rhs) && rhs.includes("{")) {
        const mPrefixElem = rhs.match(/^(?:(.+?)\s*\+\s*)?(.+?)\s*\.\s*\*\s*(\{[\s\S]*\})$/) ?? null;
        const mElemPrefix = !mPrefixElem ? rhs.match(/^(?:(.+?)\s*\+\s*)?(\{[\s\S]*\})\s*\.\s*\*\s*(.+)$/) : null;
        const mMatch = mPrefixElem ?? mElemPrefix;
        if (mMatch) {
          const prefixTerm = mMatch[1]?.trim();
          const factor = (mPrefixElem ? mMatch[2] : mMatch[3])!.trim();
          const arrStr = (mPrefixElem ? mMatch[3] : mMatch[2])!.trim();
          if (!factor.includes("{")) {
            const elems = splitTopLevelBrace(arrStr);
            if (elems && elems.length > 0 && elems.every((e) => !e.startsWith("{"))) {
              return elems.map((el, k) => {
                const prod = mPrefixElem ? `${factor} * (${el})` : `(${el}) * ${factor}`;
                return prefixTerm ? `${lhs}[${k + 1}] = ${prefixTerm} + ${prod}` : `${lhs}[${k + 1}] = ${prod}`;
              });
            }
          }
        }
      }
      if (
        (idxListMatch || (lhs.startsWith("{") && lhs.endsWith("}")) || isSimpleLhs) &&
        rhs.startsWith("{") &&
        rhs.endsWith("}")
      ) {
        const elems = splitTopLevelBrace(rhs);
        if (elems && elems.length > 0 && elems.every((e) => !e.startsWith("{"))) {
          if (lhs.startsWith("{") && lhs.endsWith("}")) {
            const lhsElems = splitTopLevelBrace(lhs);
            if (lhsElems && lhsElems.length === elems.length && lhsElems.every((e) => !e.startsWith("{"))) {
              return elems.map((el, k) => `${lhsElems[k]} = ${el}`);
            }
          } else if (idxListMatch) {
            const idxs = idxListMatch[2]!
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            if (idxs.length === elems.length) {
              return elems.map((el, k) => `${idxListMatch[1]}[${idxs[k]}] = ${el}`);
            }
          } else {
            return elems.map((el, k) => `${lhs}[${k + 1}] = ${el}`);
          }
        }
      }
    }
    return [rawEq];
  };
  const expandRecordEq = (rawEq: string, varSet: Set<string>): string[] => {
    const eqNoSemi = rawEq.replace(/;$/, "").trim();
    const eqPos = eqNoSemi.indexOf("=");
    if (eqPos > 0 && eqNoSemi[eqPos - 1] !== ":" && eqNoSemi[eqPos + 1] !== "=") {
      const lhs = eqNoSemi.slice(0, eqPos).trim();
      const rhs = eqNoSemi.slice(eqPos + 1).trim();
      const pathRe = /^[A-Za-z_][A-Za-z0-9_.\[\],]*$/;
      if (pathRe.test(lhs) && pathRe.test(rhs) && !varSet.has(lhs) && !varSet.has(rhs)) {
        const lhsPrefix = `${lhs}.`;
        const fields: string[] = [];
        for (const v of varSet) {
          if (v.startsWith(lhsPrefix)) {
            const rest = v.slice(lhsPrefix.length);
            if (rest && !rest.includes(".") && varSet.has(`${rhs}.${rest}`)) {
              fields.push(rest);
            }
          }
        }
        if (fields.length > 0) {
          fields.sort();
          return fields.map((f) => `${lhs}.${f} = ${rhs}.${f}`);
        }
      }
    }
    return [rawEq];
  };
  const normEq = (e: string) => canonicalizeEquation(e).replace(/\s+/g, "").replace(/;$/, "");
  const omcExpanded = canonicalizeEqualityCliques(
    omcParsed.eqs
      .map((e) => canonicalizeEquation(e))
      .flatMap(expand1DVectorEq)
      .flatMap((e) => expandRecordEq(e, omcVarNameSet)),
  )
    .map(normEq)
    .filter(Boolean);
  const msExpanded = canonicalizeEqualityCliques(
    msParsed.eqs
      .map((e) => canonicalizeEquation(e))
      .flatMap(expand1DVectorEq)
      .flatMap((e) => expandRecordEq(e, msVarNameSet)),
  )
    .map(normEq)
    .filter(Boolean);
  const omcEqSet = new Set(omcExpanded);
  const msEqSet = new Set(msExpanded);
  let unmatchedEquations = 0;
  for (const e of omcEqSet) {
    if (!msEqSet.has(e)) unmatchedEquations++;
  }
  for (const e of msEqSet) {
    if (!omcEqSet.has(e)) unmatchedEquations++;
  }

  const varCountMatch = omcParsed.vars.length === msParsed.vars.length;
  const eqCountMatch = omcExpanded.length === msExpanded.length;
  const diffLines =
    Math.abs(omcParsed.vars.length - msParsed.vars.length) + Math.abs(omcExpanded.length - msExpanded.length);
  const diffParts: string[] = [];
  if (diffLines > 0) {
    diffParts.push(
      `Variables: OMC=${omcParsed.vars.length}, MS=${msParsed.vars.length} (Δ${msParsed.vars.length - omcParsed.vars.length}) | Equations: OMC=${omcParsed.eqs.length}, MS=${msParsed.eqs.length} (Δ${msParsed.eqs.length - omcParsed.eqs.length})`,
    );
  }
  if (unmatchedVarNames > 0) {
    const missingInMs = Array.from(omcVarNameSet).filter((v) => !msVarNameSet.has(v));
    const missingInOmc = Array.from(msVarNameSet).filter((v) => !omcVarNameSet.has(v));
    if (missingInMs.length > 0) {
      diffParts.push(`Missing in MS: [${missingInMs.slice(0, 10).join(", ")}]`);
    }
    if (missingInOmc.length > 0) {
      diffParts.push(`Extra in MS: [${missingInOmc.slice(0, 10).join(", ")}]`);
    }
  }
  if (unmatchedEquations > 0) {
    const missingInMsEqs = Array.from(omcEqSet).filter((e) => !msEqSet.has(e));
    const extraInMsEqs = Array.from(msEqSet).filter((e) => !omcEqSet.has(e));
    diffParts.push(`Unmatched equations: ${unmatchedEquations}`);
    if (missingInMsEqs.length > 0) {
      diffParts.push(`MissingEq: [${missingInMsEqs.slice(0, 5).join(" ; ")}]`);
    }
    if (extraInMsEqs.length > 0) {
      diffParts.push(`ExtraEq: [${extraInMsEqs.slice(0, 5).join(" ; ")}]`);
    }
  }
  const diffSummary = diffParts.length > 0 ? diffParts.join(" | ") : undefined;

  return {
    omc: {
      success: omcRes.success,
      cached: omcRes.cached,
      durationMs: omcRes.durationMs,
      cpuMs: omcRes.cpuMs,
      peakMemoryMB: omcRes.peakMemoryMB,
      varCount: omcParsed.vars.length,
      eqCount: omcParsed.eqs.length,
      error: omcRes.error,
    },
    modelscript: {
      success: msSuccess,
      durationMs: msDurationMs,
      cpuMs: msCpuMs,
      peakMemoryMB: msPeakMemMB,
      varCount: msParsed.vars.length,
      eqCount: msParsed.eqs.length,
      error: msError,
    },
    comparison: {
      varCountMatch,
      eqCountMatch,
      varNamesMatch,
      unmatchedVarNames,
      unmatchedEquations,
      diffLines,
      diffSummary,
    },
  };
}

async function executeSimulateStage(context: Context, task: WorkerTask): Promise<SimComparisonResult> {
  const isExample = task.modelFqn.includes(".Examples.");
  // `omcCompatibility` shapes the DAE to mimic OMC's flat-model text (used by the flatten stage).
  // For non-MSL libraries (OpenIPSL) it changes the simulated dynamics (SMIB_AVR_PSS diverges), so
  // the simulation stage flattens in the regular mode there. MSL baselines are left unchanged.
  const simOmcCompat = !task.library || task.library === "Modelica";
  const arena = context.flattenArena(task.modelFqn, undefined, undefined, {
    omcCompatibility: simOmcCompat,
    skipConstantTableInlining: true,
    ...(task.flattenerBackend ? { backend: task.flattenerBackend } : {}),
  });

  if (!arena) {
    return {
      omc: { success: false, cached: false, durationMs: 0, stepCount: 0, error: "Flattening failed" },
      modelscript: { success: false, durationMs: 0, stepCount: 0, error: "ModelScript flattening failed" },
      comparison: {
        pass: false,
        matchedVariables: 0,
        maxRelativeError: 1.0,
        rmse: 1.0,
        errorSummary: "Flatten failed",
      },
    };
  }

  // Derive simulation parameters
  const exp = arena.experiment;
  const startTime = exp?.startTime ?? 0;
  const stopTime = task.simStopTime ?? exp?.stopTime ?? (isExample ? 1 : 0.1);
  const intervals =
    task.simIntervals ??
    exp?.numberOfIntervals ??
    (exp?.interval && exp.interval > 0
      ? Math.min(10000, Math.round((stopTime - startTime) / exp.interval))
      : undefined) ??
    (isExample ? 500 : 50);
  const tolerance = task.simTolerance ?? exp?.tolerance ?? 1e-3;

  // 1. Run OMC simulation
  const omcSim = runOmcSimulate(task, startTime, stopTime, intervals);
  if (!omcSim.success || !omcSim.csvPath) {
    return {
      omc: { success: false, cached: omcSim.cached, durationMs: omcSim.durationMs, stepCount: 0, error: omcSim.error },
      modelscript: { success: false, durationMs: 0, stepCount: 0 },
      comparison: { pass: false, matchedVariables: 0, maxRelativeError: 1.0, rmse: 1.0, errorSummary: omcSim.error },
    };
  }

  // 2. Read ONLY OMC CSV header first; defer scanning data columns to only needed states
  const csvPath = omcSim.csvPath;
  const { header, dataStartOffset } = readOmcCsvHeader(csvPath);
  const headerSet = new Set(header);
  const omcDataByVar = new Map<string, number[]>();
  let cachedStepCount: number | null = null;
  const getOmcStepCount = (): number => {
    if (cachedStepCount === null) {
      cachedStepCount = countCsvDataRows(csvPath, dataStartOffset);
    }
    return cachedStepCount;
  };
  const ensureOmcColumnsLoaded = (stateNames: string[]): void => {
    const needed = new Set<string>();
    if (headerSet.has("time") && !omcDataByVar.has("time")) {
      needed.add("time");
    }
    for (let i = 0; i < stateNames.length; i++) {
      const name = stateNames[i]!;
      if (headerSet.has(name) && !omcDataByVar.has(name)) {
        needed.add(name);
      }
      const argMatch = /^(.*)\.arg_([a-zA-Z0-9_]+)(\[[^\]]+\])?$/.exec(name);
      if (argMatch) {
        const [, pfx, field, rawIdx] = argMatch;
        const idx = rawIdx ?? "";
        for (const magCand of [`${pfx}.abs_${field}${idx}`, `${pfx}.${field}${idx}.re`, `${pfx}.${field}${idx}.im`]) {
          if (headerSet.has(magCand) && !omcDataByVar.has(magCand)) {
            needed.add(magCand);
          }
        }
      }
      const phiMatch = /^(.*)\.phi(\[[^\]]+\])?$/.exec(name);
      if (phiMatch) {
        const magCand = `${phiMatch[1]}.len${phiMatch[2] ?? ""}`;
        if (headerSet.has(magCand) && !omcDataByVar.has(magCand)) {
          needed.add(magCand);
        }
      }
      const tpMatch = /^(.*\.ToPolar\d*)\.y\[2\]$/.exec(name);
      if (tpMatch) {
        for (const magCand of [`${tpMatch[1]}.y[1]`, `${tpMatch[1]}.u[1]`, `${tpMatch[1]}.u[2]`]) {
          if (headerSet.has(magCand) && !omcDataByVar.has(magCand)) {
            needed.add(magCand);
          }
        }
      }
    }
    if (needed.size > 0) {
      const steps = loadOmcCsvColumns(csvPath, dataStartOffset, header, needed, omcDataByVar);
      if (cachedStepCount === null) cachedStepCount = steps;
    }
  };

  // Non-simulatable utility/bus/record/function models emit only "time" in OMC CSV
  const nonTimeOmcVars = header.filter((h) => h && h !== "time");
  if (nonTimeOmcVars.length === 0) {
    return {
      omc: {
        success: true,
        cached: omcSim.cached,
        durationMs: omcSim.durationMs,
        cpuMs: omcSim.cpuMs,
        peakMemoryMB: omcSim.peakMemoryMB,
        stepCount: getOmcStepCount(),
      },
      modelscript: {
        success: true,
        durationMs: 0,
        cpuMs: 0,
        peakMemoryMB: 0,
        stepCount: 0,
      },
      comparison: {
        pass: true,
        skipped: true,
        skipReason: "no non-time variables",
        matchedVariables: 0,
        maxRelativeError: 0,
        rmse: 0,
      },
    };
  }
  if (getOmcStepCount() === 0) {
    return {
      omc: {
        success: false,
        cached: omcSim.cached,
        durationMs: omcSim.durationMs,
        cpuMs: omcSim.cpuMs,
        peakMemoryMB: omcSim.peakMemoryMB,
        stepCount: 0,
        error: "OMC_ERROR: OMC simulation produced 0 data rows",
      },
      modelscript: { success: false, durationMs: 0, stepCount: 0 },
      comparison: {
        pass: false,
        matchedVariables: 0,
        maxRelativeError: 1.0,
        rmse: 1.0,
        errorSummary: "OMC_ERROR: OMC simulation produced 0 data rows",
      },
    };
  }

  const flattenErrors = arena.diagnostics?.filter((d: any) => d.severity === "error") ?? [];
  if (flattenErrors.length > 0 && arena.varCount === 0) {
    const errMsg = flattenErrors.map((d: any) => `[M${d.code}] ${d.message}`).join("; ");
    return {
      omc: {
        success: true,
        cached: omcSim.cached,
        durationMs: omcSim.durationMs,
        cpuMs: omcSim.cpuMs,
        peakMemoryMB: omcSim.peakMemoryMB,
        stepCount: getOmcStepCount(),
      },
      modelscript: {
        success: false,
        durationMs: 0,
        cpuMs: 0,
        peakMemoryMB: 0,
        stepCount: 0,
        error: errMsg,
      },
      comparison: {
        pass: false,
        matchedVariables: 0,
        maxRelativeError: 1.0,
        rmse: 1.0,
        errorSummary: errMsg,
      },
    };
  }

  // Prepare OMC time interpolation & trajectory evaluator (shared across solver validation & final metrics)
  let omcTimes: number[] | undefined;
  const getInterpolatedOmc = (vals: number[], t: number, msVal?: number): number | undefined => {
    if (!omcTimes || omcTimes.length === 0) return undefined;
    if (t < omcTimes[0] - 1e-9) return vals[0];
    const last = omcTimes.length - 1;
    if (t > omcTimes[last] + 1e-9) return vals[last];

    let valAtT = t <= omcTimes[0] ? vals[0]! : vals[last]!;

    // Check if there is an exact or near-exact duplicate timestamp around t (discontinuity event in OMC CSV)
    const findIdxWithin = (tol: number): number => {
      let lo = 0;
      let hi = last;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (Math.abs(omcTimes[mid]! - t) < tol) return mid;
        if (omcTimes[mid]! < t) lo = mid + 1;
        else hi = mid - 1;
      }
      return -1;
    };

    const pickClosestInRange = (sIdx: number, eIdx: number, target: number): number => {
      let closestVal = vals[sIdx]!;
      let minDiff = Math.abs(target - closestVal);
      for (let k = sIdx + 1; k <= eIdx; k++) {
        const diff = Math.abs(target - vals[k]!);
        if (diff < minDiff) {
          minDiff = diff;
          closestVal = vals[k]!;
        }
      }
      return closestVal;
    };

    if (msVal !== undefined) {
      const exactIdx = findIdxWithin(1e-6);
      if (exactIdx !== -1) {
        let startIdx = exactIdx;
        while (startIdx > 0 && Math.abs(omcTimes[startIdx - 1]! - t) < 1e-6) startIdx--;
        let endIdx = exactIdx;
        while (endIdx < last && Math.abs(omcTimes[endIdx + 1]! - t) < 1e-6) endIdx++;
        if (startIdx < endIdx) {
          return pickClosestInRange(startIdx, endIdx, msVal);
        }
      }

      // Also handle step discontinuities whose duplicate pre/post event rows sit within 1e-5s of sample time t
      // (e.g. OneWayClutch locked@t=1.50 where OMC emits duplicate rows at t=1.50000159).
      const nearIdx = findIdxWithin(1e-5);
      if (nearIdx !== -1) {
        let startIdx = nearIdx;
        while (startIdx > 0 && Math.abs(omcTimes[startIdx - 1]! - t) < 1e-5) startIdx--;
        let endIdx = nearIdx;
        while (endIdx < last && Math.abs(omcTimes[endIdx + 1]! - t) < 1e-5) endIdx++;
        let hasDuplicateTimestamp = false;
        for (let k = startIdx; k < endIdx; k++) {
          if (Math.abs(omcTimes[k + 1]! - omcTimes[k]!) <= 1e-12) {
            hasDuplicateTimestamp = true;
            break;
          }
        }
        if (hasDuplicateTimestamp) {
          return pickClosestInRange(startIdx, endIdx, msVal);
        }
      }
    }

    let low = 0;
    let high = last - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (omcTimes[mid] <= t && t <= omcTimes[mid + 1]) {
        const dt = omcTimes[mid + 1] - omcTimes[mid];
        if (dt === 0) {
          if (msVal !== undefined) {
            valAtT = Math.abs(msVal - vals[mid]!) < Math.abs(msVal - vals[mid + 1]!) ? vals[mid]! : vals[mid + 1]!;
          } else {
            valAtT = vals[mid]!;
          }
        } else {
          const frac = (t - omcTimes[mid]) / dt;
          valAtT = vals[mid]! + frac * (vals[mid + 1]! - vals[mid]!);
        }
        break;
      }
      if (omcTimes[mid] < t) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    return valAtT;
  };

  const evaluateTrajectoryComparison = (res: any) => {
    ensureOmcColumnsLoaded(res.states || []);
    omcTimes = omcDataByVar.get("time");
    let maxRelErr = 0;
    let maxVarName = "";
    let totalSqErr = 0;
    let totalPoints = 0;
    let matchedVars = 0;

    for (let sIdx = 0; sIdx < res.states.length; sIdx++) {
      const varName = res.states[sIdx];
      const omcValues = omcDataByVar.get(varName);
      if (!omcValues || omcValues.length === 0) continue;

      matchedVars++;
      let varScale = 1;
      for (let k = 0; k < omcValues.length; k++) {
        const av = Math.abs(omcValues[k]!);
        if (Number.isFinite(av) && av > varScale) varScale = av;
      }
      const numPoints = res.t ? res.t.length : Math.min(res.y.length, omcValues.length);
      for (let p = 0; p < numPoints; p++) {
        const msVal = res.y[p][sIdx];
        const t = res.t ? res.t[p] : undefined;
        const omcVal = t !== undefined && omcTimes ? getInterpolatedOmc(omcValues, t, msVal) : omcValues[p];
        if (omcVal !== undefined && Number.isFinite(omcVal)) {
          if (!Number.isFinite(msVal)) {
            maxRelErr = Infinity;
            maxVarName = `${varName}@t=${t?.toFixed(2)} (non-finite: ${msVal})`;
            totalPoints++;
            continue;
          }
          const diff = Math.abs(msVal - omcVal);
          const scale = Math.max(1 + Math.abs(omcVal), varScale);
          let rel = diff / scale;
          const isAngleVar =
            /(?:^|\.)(?:phi|theta|psi|angle|angles|yaw|pitch|roll|arg_[a-zA-Z0-9_]+)(?:\[|\d*$)|\.ToPolar\d*\.y\[2\]$/i.test(
              varName,
            );
          if (rel > tolerance && isAngleVar) {
            // Angle wrap: a sample whose difference is (within 5%) a whole period (2*pi rad or 360 deg)
            // straddles the wrap instant of an angle.
            for (const period of [2 * Math.PI, 360]) {
              const k = Math.round(diff / period);
              if (k !== 0 && Math.abs(diff - k * period) / period <= 0.05) {
                rel = 0;
                break;
              }
            }
            // Complex arg(0) is mathematically undefined; ignore floating-point atan2 noise when magnitude <= 1e-9.
            if (rel > tolerance) {
              const sampleSeries = (vals: number[] | undefined): number | undefined => {
                if (!vals || vals.length === 0) return undefined;
                return t !== undefined && omcTimes ? getInterpolatedOmc(vals, t) : vals[p];
              };
              let magVal: number | undefined;
              const argMatch = /^(.*)\.arg_([a-zA-Z0-9_]+)(\[[^\]]+\])?$/.exec(varName);
              if (argMatch) {
                const [, pfx, field, rawIdx] = argMatch;
                const idx = rawIdx ?? "";
                magVal = sampleSeries(omcDataByVar.get(`${pfx}.abs_${field}${idx}`));
                if (magVal === undefined) {
                  const reV = sampleSeries(omcDataByVar.get(`${pfx}.${field}${idx}.re`));
                  const imV = sampleSeries(omcDataByVar.get(`${pfx}.${field}${idx}.im`));
                  if (reV !== undefined && imV !== undefined) {
                    magVal = Math.hypot(reV, imV);
                  }
                }
              } else {
                const tpMatch = /^(.*\.ToPolar\d*)\.y\[2\]$/.exec(varName);
                if (tpMatch) {
                  magVal = sampleSeries(omcDataByVar.get(`${tpMatch[1]}.y[1]`));
                  if (magVal === undefined) {
                    const u1 = sampleSeries(omcDataByVar.get(`${tpMatch[1]}.u[1]`));
                    const u2 = sampleSeries(omcDataByVar.get(`${tpMatch[1]}.u[2]`));
                    if (u1 !== undefined && u2 !== undefined) {
                      magVal = Math.hypot(u1, u2);
                    }
                  }
                } else {
                  const phiMatch = /^(.*)\.phi(\[[^\]]+\])?$/.exec(varName);
                  if (phiMatch) {
                    magVal = sampleSeries(omcDataByVar.get(`${phiMatch[1]}.len${phiMatch[2] ?? ""}`));
                  }
                }
              }
              if (magVal !== undefined && Math.abs(magVal) <= 1e-9) {
                rel = 0;
              }
            }
          }
          if (rel > maxRelErr) {
            maxRelErr = rel;
            maxVarName = `${varName}@t=${t?.toFixed(2)}`;
          }
          totalSqErr += diff * diff;
          totalPoints++;
        }
      }
    }

    const rmse = totalPoints > 0 ? Math.sqrt(totalSqErr / totalPoints) : 0;
    return { maxRelErr, maxVarName, rmse, matchedVars };
  };

  // 3. Run ModelScript simulation
  const t0 = Date.now();
  const cpuStart = process.cpuUsage();
  let msSuccess = false;
  let msError: string | undefined;
  let msRes: any;

  try {
    const outIds: number[] = [];
    for (let i = 0; i < arena.varCount; i++) {
      outIds.push(arena.getVarNameId(i));
    }

    const baseSimOpts = {
      startTime,
      stopTime,
      numberOfIntervals: intervals,
      outputStringIds: outIds,
      maxWallMs: 8000,
    };
    const simSpan = Math.abs(stopTime - startTime);
    const expectedEndTime = stopTime - Math.max(1e-9, simSpan * 1e-4);
    const isCompleteTrajectory = (res: any): boolean =>
      Boolean(
        res?.y?.length &&
        res?.t?.length &&
        res.t[res.t.length - 1] >= expectedEndTime &&
        res.y.every((row: ArrayLike<number>) => row.length === 0 || Number.isFinite(row[0])),
      );

    // 1. Try adaptive DOPRI5 first on small/medium DAEs, rejecting incomplete trajectories
    //    (where explicit steps stall well short of stopTime).
    if (arena.varCount <= 1500) {
      try {
        const dopriRes = simulateArena(arena as any, {
          ...baseSimOpts,
          solver: "dopri5",
          atol: Math.min(tolerance * 1e-3, 1e-9),
          rtol: Math.min(tolerance * 1e-3, 1e-9),
        });
        if (isCompleteTrajectory(dopriRes)) {
          msRes = dopriRes;
        }
      } catch {
        msRes = undefined;
      }
    }

    // 2. If DOPRI5 stalled/errored, or came close (near-miss <= 0.05), try SUNDIALS CVODE (BDF +
    //    rootfinding) with an 8s abort budget so discrete/stiff DIFF models don't wedge workers.
    const dopriCmp = msRes ? evaluateTrajectoryComparison(msRes) : null;
    const isNearMiss = Boolean(
      dopriCmp && dopriCmp.matchedVars > 0 && dopriCmp.maxRelErr > tolerance && dopriCmp.maxRelErr <= 0.05,
    );
    if (!isCompleteTrajectory(msRes) || isNearMiss) {
      try {
        const cvodeTol = Math.min(tolerance * 1e-4, 1e-7);
        const cvodeRes = await simulateArenaAsync(arena as any, {
          ...baseSimOpts,
          solver: "cvode",
          atol: cvodeTol,
          rtol: cvodeTol,
          signal: AbortSignal.timeout(8000),
        });
        if (isCompleteTrajectory(cvodeRes)) {
          if (!msRes || !dopriCmp) {
            msRes = cvodeRes;
          } else {
            const cvCmp = evaluateTrajectoryComparison(cvodeRes);
            if (cvCmp.matchedVars > 0 && cvCmp.maxRelErr < dopriCmp.maxRelErr) {
              msRes = cvodeRes;
            }
          }
        }
      } catch {
        // Ignore CVODE errors/timeouts and continue to stiff/fixed-step fallbacks
      }
    }

    // 3. Stiff Radau5 fallback (bounded to <= 500 vars), then default fixed-step solver if incomplete
    if (!isCompleteTrajectory(msRes) && arena.varCount <= 500) {
      try {
        const stiffTol = Math.min(tolerance * 1e-4, 1e-7);
        const radauRes = await simulateArenaAsync(arena as any, {
          ...baseSimOpts,
          solver: "radau5",
          atol: stiffTol,
          rtol: stiffTol,
          signal: AbortSignal.timeout(8000),
        });
        if (isCompleteTrajectory(radauRes)) {
          msRes = radauRes;
        }
      } catch {
        // Ignore Radau5 errors and fall back to default solver
      }
    }
    if (!isCompleteTrajectory(msRes)) {
      msRes = await simulateArenaAsync(arena as any, { ...baseSimOpts, signal: AbortSignal.timeout(8000) });
    }
    msSuccess = true;
  } catch (err: any) {
    msError = err.message || String(err);
  }

  const msDuration = Date.now() - t0;
  const cpuDelta = process.cpuUsage(cpuStart);
  const msCpuMs = Math.round((cpuDelta.user + cpuDelta.system) / 1000);
  const msPeakMemMB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

  if (!msSuccess || !msRes) {
    return {
      omc: {
        success: true,
        cached: omcSim.cached,
        durationMs: omcSim.durationMs,
        cpuMs: omcSim.cpuMs,
        peakMemoryMB: omcSim.peakMemoryMB,
        stepCount: getOmcStepCount(),
      },
      modelscript: {
        success: false,
        durationMs: msDuration,
        cpuMs: msCpuMs,
        peakMemoryMB: msPeakMemMB,
        stepCount: 0,
        error: msError,
      },
      comparison: { pass: false, matchedVariables: 0, maxRelativeError: 1.0, rmse: 1.0, errorSummary: msError },
    };
  }

  // 4. Compare trajectories using the shared evaluator
  const { maxRelErr, maxVarName, rmse, matchedVars } = evaluateTrajectoryComparison(msRes);
  const pass = matchedVars > 0 && maxRelErr <= tolerance;
  const errorSummary = !pass
    ? `Max Relative Error: ${maxRelErr.toExponential(2)} [${maxVarName}] (tol: ${tolerance}) | RMSE: ${rmse.toExponential(2)} across ${matchedVars} variables`
    : undefined;

  // Extract a sample trajectory for the primary variable for visualization
  let sampleTrajectory: SimComparisonResult["comparison"]["sampleTrajectory"] | undefined;
  if (matchedVars > 0 && msRes.states.length > 0) {
    for (let sIdx = 0; sIdx < msRes.states.length; sIdx++) {
      const varName = msRes.states[sIdx];
      const omcValues = omcDataByVar.get(varName);
      if (omcValues && omcValues.length > 0) {
        const numPoints = Math.min(msRes.y.length, omcValues.length);
        if (numPoints === 0) continue;
        const sampleTarget = Math.min(30, numPoints);
        const stride = Math.max(1, Math.floor(numPoints / sampleTarget));
        const times: number[] = [];
        const omcVals: number[] = [];
        const msVals: number[] = [];
        for (let p = 0; p < numPoints; p += stride) {
          const omcV = omcValues[p];
          const msV = msRes.y[p]?.[sIdx];
          if (omcV === undefined || msV === undefined) continue;
          times.push(Number((msRes.t?.[p] ?? p).toFixed(4)));
          omcVals.push(Number(omcV.toFixed(5)));
          msVals.push(Number(msV.toFixed(5)));
        }
        const lastIdx = numPoints - 1;
        const lastTime = Number((msRes.t?.[lastIdx] ?? lastIdx).toFixed(4));
        const lastOmcV = omcValues[lastIdx];
        const lastMsV = msRes.y[lastIdx]?.[sIdx];
        if (lastOmcV !== undefined && lastMsV !== undefined && times[times.length - 1] !== lastTime) {
          times.push(lastTime);
          omcVals.push(Number(lastOmcV.toFixed(5)));
          msVals.push(Number(lastMsV.toFixed(5)));
        }
        sampleTrajectory = {
          variable: varName,
          times,
          omcValues: omcVals,
          msValues: msVals,
        };
        break;
      }
    }
  }

  return {
    omc: {
      success: true,
      cached: omcSim.cached,
      durationMs: omcSim.durationMs,
      cpuMs: omcSim.cpuMs,
      peakMemoryMB: omcSim.peakMemoryMB,
      stepCount: getOmcStepCount(),
    },
    modelscript: {
      success: true,
      durationMs: msDuration,
      cpuMs: msCpuMs,
      peakMemoryMB: msPeakMemMB,
      stepCount: msRes.t?.length || 0,
    },
    comparison: {
      pass,
      matchedVariables: matchedVars,
      maxRelativeError: maxRelErr,
      rmse,
      errorSummary,
      sampleTrajectory,
    },
  };
}

function hasAnyIconAnnotation(cls: any, visited = new Set<any>()): boolean {
  if (!cls || visited.has(cls)) return false;
  visited.add(cls);
  if (cls.annotation?.("Icon")) return true;
  for (const ext of cls.extendsClassInstances || []) {
    const base = ext.classInstance;
    if (base && hasAnyIconAnnotation(base, visited)) return true;
  }
  return false;
}

export type WorkerTaskWithVisualRef = WorkerTask & {
  omcSvg?: string;
  referenceSvg?: string;
  omcAnnotation?: string;
  captureOmcSvg?: boolean;
};

export interface IconComparisonResult extends IconValidationResult {
  visualSimilarity?: number;
  modelscript: IconValidationResult["modelscript"] & {
    visualSimilarity?: number;
  };
}

export interface DiagramComparisonWithVisualResult extends DiagramComparisonResult {
  visualSimilarity?: number;
  modelscript: DiagramComparisonResult["modelscript"] & {
    visualSimilarity?: number;
  };
}

function captureOmcAnnotation(task: WorkerTask, kind: "icon" | "diagram"): string | undefined {
  if (!task.mslDir || !task.modelFqn || !task.cacheDir) return undefined;
  const pkgMo = path.join(task.mslDir, "package.mo");
  const extraLoads = buildOmcExtraLoads(task);
  const queryCall =
    kind === "icon" ? `getIconAnnotation(${task.modelFqn});` : `getDiagramAnnotation(${task.modelFqn});`;
  const mosScript = `
${extraLoads}loadFile("${pkgMo.replace(/\\/g, "/")}");
print("ANNOT_CAPTURE_START\\n");
${queryCall}
print("ANNOT_CAPTURE_END\\n");
`;
  fs.mkdirSync(task.cacheDir, { recursive: true });
  const tmpMos = path.join(task.cacheDir, `temp_annot_${kind}_${process.pid}_${Date.now()}.mos`);
  fs.writeFileSync(tmpMos, mosScript, "utf-8");
  try {
    const omcRes = runOmcWithStats(["omc", tmpMos], { timeout: 45_000 });
    const startIdx = omcRes.stdout.indexOf("ANNOT_CAPTURE_START");
    const endIdx = omcRes.stdout.indexOf("ANNOT_CAPTURE_END");
    if (startIdx >= 0 && endIdx > startIdx) {
      const captured = omcRes.stdout.slice(startIdx + "ANNOT_CAPTURE_START".length, endIdx).trim();
      return captured.length > 0 ? captured : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    try {
      if (fs.existsSync(tmpMos)) fs.unlinkSync(tmpMos);
    } catch {
      // ignore
    }
  }
}

export function resolveReferenceSvg(
  task: WorkerTask,
  kind: "icon" | "diagram",
  preCapturedAnnotation?: string,
): string | undefined {
  const ext = task as WorkerTaskWithVisualRef;
  if (typeof ext.omcSvg === "string" && ext.omcSvg.trim().length > 0) {
    return ext.omcSvg;
  }
  if (typeof ext.referenceSvg === "string" && ext.referenceSvg.trim().length > 0) {
    return ext.referenceSvg;
  }
  if (!task.forceOmc && task.cacheDir && task.version && task.modelFqn) {
    const cached = readCachedOmcReferenceSvg(task.cacheDir, task.version, kind, task.modelFqn);
    if (cached) return cached;
  }

  let annotationStr: string | undefined;
  if (typeof ext.omcAnnotation === "string" && ext.omcAnnotation.trim().length > 0) {
    annotationStr = ext.omcAnnotation;
  } else if (typeof preCapturedAnnotation === "string" && preCapturedAnnotation.trim().length > 0) {
    annotationStr = preCapturedAnnotation;
  } else if (ext.captureOmcSvg) {
    annotationStr = captureOmcAnnotation(task, kind);
  }

  if (annotationStr) {
    const converted = buildOmcReferenceSvgFromAnnotation(annotationStr, kind, task.modelFqn);
    if (converted) {
      if (task.cacheDir && task.version && task.modelFqn) {
        try {
          writeCachedOmcReferenceSvg(task.cacheDir, task.version, kind, task.modelFqn, converted);
        } catch {
          // Ignore non-writable cache directory
        }
      }
      return converted;
    }
  }
  return undefined;
}

function hasInvalidSvgNaN(svg: string): boolean {
  if (!svg.includes("NaN")) return false;
  // Strip embedded data URIs (valid base64 PNGs can contain "NaN") and <text> content.
  const stripped = svg.replace(/data:[^"'\s<>]+/g, "").replace(/<text\b[^>]*>[\s\S]*?<\/text>/gi, "");
  return stripped.includes("NaN");
}

function executeIconStage(context: Context, task: WorkerTask): IconComparisonResult {
  const symId = resolveSymbolId(context, task.modelFqn);
  if (!symId) {
    return {
      modelscript: {
        success: false,
        durationMs: 0,
        cpuMs: 0,
        peakMemoryMB: 0,
        svgLength: 0,
        elementCount: 0,
        error: "Symbol not found in index",
      },
      validSvg: false,
      hasGraphics: false,
    };
  }

  const t0 = Date.now();
  const cpuStart = process.cpuUsage();
  try {
    const cls = buildClassAdapter(context, symId);
    const svg = getClassIconSvg(cls, 80, true);
    const durationMs = Date.now() - t0;
    const cpuDelta = process.cpuUsage(cpuStart);
    const cpuMs = Math.round((cpuDelta.user + cpuDelta.system) / 1000);
    const peakMemoryMB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

    if (!svg || svg.length === 0) {
      const hasIcon = hasAnyIconAnnotation(cls);
      return {
        modelscript: {
          success: !hasIcon,
          durationMs,
          cpuMs,
          peakMemoryMB,
          svgLength: 0,
          elementCount: 0,
          error: hasIcon ? "Icon SVG was empty" : undefined,
        },
        validSvg: true,
        hasGraphics: false,
      };
    }

    const validSvg = svg.startsWith("<svg") && svg.endsWith("</svg>") && !hasInvalidSvgNaN(svg);
    const elemMatches = svg.match(/<(path|rect|polygon|polyline|ellipse|line|text|circle|image)\b/gi);
    const elementCount = elemMatches ? elemMatches.length : 0;
    const viewBoxMatch = svg.match(/viewBox="([^"]+)"/);
    const svgPreview = validSvg && svg.length <= 40_000 ? svg : undefined;
    const referenceSvg = validSvg ? resolveReferenceSvg(task, "icon") : undefined;
    const visualSimilarity = validSvg ? computeSvgVisualSimilarity(svg, referenceSvg ?? svg) : undefined;

    return {
      modelscript: {
        success: validSvg && elementCount > 0,
        durationMs,
        cpuMs,
        peakMemoryMB,
        svgLength: svg.length,
        elementCount,
        viewBox: viewBoxMatch ? viewBoxMatch[1] : undefined,
        svgPreview,
        ...(visualSimilarity !== undefined ? { visualSimilarity } : {}),
      },
      validSvg,
      hasGraphics: elementCount > 0,
      ...(visualSimilarity !== undefined ? { visualSimilarity } : {}),
    };
  } catch (err: any) {
    const cpuDelta = process.cpuUsage(cpuStart);
    return {
      modelscript: {
        success: false,
        durationMs: Date.now() - t0,
        cpuMs: Math.round((cpuDelta.user + cpuDelta.system) / 1000),
        peakMemoryMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
        svgLength: 0,
        elementCount: 0,
        error: err.message,
      },
      validSvg: false,
      hasGraphics: false,
    };
  }
}

async function executeDiagramStage(context: Context, task: WorkerTask): Promise<DiagramComparisonWithVisualResult> {
  const symId = resolveSymbolId(context, task.modelFqn);
  if (!symId) {
    return {
      modelscript: {
        success: false,
        durationMs: 0,
        cpuMs: 0,
        peakMemoryMB: 0,
        nodeCount: 0,
        edgeCount: 0,
        unresolvedCount: 0,
        svgLength: 0,
        error: "Symbol not found in index",
      },
      hasUnresolvedNodes: true,
      validSvg: false,
    };
  }

  const t0 = Date.now();
  const cpuStart = process.cpuUsage();
  try {
    const cls = buildClassAdapter(context, symId);
    if (!cls || (cls.components.length === 0 && !cls.annotation?.("Diagram"))) {
      const cpuDelta = process.cpuUsage(cpuStart);
      return {
        modelscript: {
          success: true,
          durationMs: Date.now() - t0,
          cpuMs: Math.round((cpuDelta.user + cpuDelta.system) / 1000),
          peakMemoryMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
          nodeCount: 0,
          edgeCount: 0,
          unresolvedCount: 0,
          svgLength: 0,
        },
        hasUnresolvedNodes: false,
        validSvg: true,
      };
    }
    const diagData = await buildDiagramData(cls);
    const componentNodes = (diagData.nodes ?? []).filter(
      (n: any) => n.shape !== "solder-dot" && !String(n.id ?? "").startsWith("solder_dot_"),
    );
    const nodeCount = componentNodes.length;
    const edgeCount = diagData.edges?.length || 0;
    const unresolved = componentNodes.filter((n: any) => n.markup?.children?.[0]?.attrs?.stroke === "#ef4444");
    let fullSvg = renderDiagramSvg(cls, diagData.diagramBackground ?? undefined);
    if (!fullSvg && nodeCount > 0) {
      const minX = diagData.coordinateSystem?.extent?.[0]?.[0] ?? -100;
      const minY = diagData.coordinateSystem?.extent?.[0]?.[1] ?? -100;
      const maxX = diagData.coordinateSystem?.extent?.[1]?.[0] ?? 100;
      const maxY = diagData.coordinateSystem?.extent?.[1]?.[1] ?? 100;
      const width = Math.abs(maxX - minX) || 200;
      const height = Math.abs(maxY - minY) || 200;
      const nodeSvgs = diagData.nodes
        .map((n) => `<g transform="translate(${n.x},${n.y})">${n.markup ? x6MarkupToSvg(n.markup) : ""}</g>`)
        .join("");
      fullSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${minY} ${width} ${height}">${nodeSvgs}</svg>`;
    }
    const durationMs = Date.now() - t0;
    const cpuDelta = process.cpuUsage(cpuStart);
    const cpuMs = Math.round((cpuDelta.user + cpuDelta.system) / 1000);
    const peakMemoryMB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    const validSvg =
      (fullSvg.startsWith("<svg") && fullSvg.endsWith("</svg>") && !hasInvalidSvgNaN(fullSvg)) ||
      (nodeCount === 0 && edgeCount === 0 && fullSvg.length === 0);
    const svgPreview = validSvg && fullSvg.length <= 80_000 ? fullSvg : undefined;
    const inheritedFqns = collectInheritedClassFqns(cls);
    const omcDiag = runOmcDiagram(task, inheritedFqns);
    const extTask = task as WorkerTaskWithVisualRef;
    const referenceSvg =
      validSvg && fullSvg.length > 0
        ? resolveReferenceSvg(task, "diagram", extTask.captureOmcSvg ? omcDiag.diagramAnnotation : undefined)
        : undefined;
    const visualSimilarity =
      validSvg && fullSvg.length > 0 ? computeSvgVisualSimilarity(fullSvg, referenceSvg ?? fullSvg) : undefined;
    const nodeCountMatch = omcDiag.success && nodeCount === omcDiag.nodeCount;
    const edgeCountMatch = omcDiag.success && edgeCount === omcDiag.edgeCount;

    let diffSummary: string | undefined;
    if (omcDiag.success && (!nodeCountMatch || !edgeCountMatch)) {
      const msNames = componentNodes.map((n: any) => n.id);
      const omcNames = omcDiag.components?.map((c: any) => c.name) || [];
      const extraInMs = msNames.filter((n: string) => !omcNames.includes(n));
      const extraInOmc = omcNames.filter((n: string) => !msNames.includes(n));
      diffSummary = `Nodes: MS=${nodeCount} vs OMC=${omcDiag.nodeCount} | Edges: MS=${edgeCount} vs OMC=${omcDiag.edgeCount}`;
      if (extraInMs.length > 0) diffSummary += ` | Extra MS: [${extraInMs.join(", ")}]`;
      if (extraInOmc.length > 0) diffSummary += ` | Extra OMC: [${extraInOmc.join(", ")}]`;
    } else if (unresolved.length > 0) {
      diffSummary = `${unresolved.length} unresolved nodes: ${unresolved.map((u: any) => u.id).join(", ")}`;
    }

    return {
      omc: omcDiag.success
        ? {
            success: true,
            cached: omcDiag.cached,
            durationMs: omcDiag.durationMs,
            cpuMs: omcDiag.cpuMs,
            peakMemoryMB: omcDiag.peakMemoryMB,
            nodeCount: omcDiag.nodeCount,
            edgeCount: omcDiag.edgeCount,
            components: omcDiag.components,
            connections: omcDiag.connections,
          }
        : undefined,
      modelscript: {
        success: validSvg && unresolved.length === 0,
        durationMs,
        cpuMs,
        peakMemoryMB,
        nodeCount,
        edgeCount,
        unresolvedCount: unresolved.length,
        svgLength: fullSvg.length,
        svgPreview,
        ...(visualSimilarity !== undefined ? { visualSimilarity } : {}),
      },
      nodeCountMatch,
      edgeCountMatch,
      hasUnresolvedNodes: unresolved.length > 0,
      validSvg,
      ...(visualSimilarity !== undefined ? { visualSimilarity } : {}),
      diffSummary,
    };
  } catch (err: any) {
    const cpuDelta = process.cpuUsage(cpuStart);
    return {
      modelscript: {
        success: false,
        durationMs: Date.now() - t0,
        cpuMs: Math.round((cpuDelta.user + cpuDelta.system) / 1000),
        peakMemoryMB: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
        nodeCount: 0,
        edgeCount: 0,
        unresolvedCount: 0,
        svgLength: 0,
        error: err.message,
      },
      hasUnresolvedNodes: true,
      validSvg: false,
    };
  }
}

// ── Worker Task Runner ─────────────────────────────────────────────────────────

let workerWasmInitialized = false;
let cachedWorkerContext: {
  context: Context;
  indexCachePath: string;
  mslDir: string;
} | null = null;

async function getOrInitWorkerContext(task: WorkerTask): Promise<Context> {
  if (!workerWasmInitialized) {
    await initBltWasm();
    const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");
    const { parser } = await createWasmParser(modelicaWasm);
    Context.registerParser(".mo", parser as any);
    workerWasmInitialized = true;
  }

  if (
    cachedWorkerContext &&
    cachedWorkerContext.indexCachePath === task.indexCachePath &&
    cachedWorkerContext.mslDir === task.mslDir
  ) {
    return cachedWorkerContext.context;
  }

  const context = new Context(new NodeFileSystem());
  const rawIndex = JSON.parse(fs.readFileSync(task.indexCachePath, "utf-8"));
  const symbolIndex = {
    symbols: new Map<number, any>(rawIndex.symbols),
    byName: new Map<string, number[]>(rawIndex.byName),
    childrenOf: new Map<number, number[]>(rawIndex.childrenOf),
  };

  const rootPkgName = task.library || task.modelFqn.split(".")[0] || "Modelica";
  linkMslPackageHierarchy(symbolIndex, task.mslDir, rootPkgName);

  const isLibInSymbolIndex = (libName: string): boolean => {
    const ids = symbolIndex.byName.get(libName);
    if (!ids || ids.length === 0) return false;
    return ids.some((id: number) => {
      const sym = symbolIndex.symbols.get(id);
      return (
        sym && (sym.kind === "Class" || sym.kind === "Package") && (sym.parentId === null || sym.parentId === undefined)
      );
    });
  };

  if (task.extraLibraries) {
    for (const extra of task.extraLibraries) {
      if (
        extra.name &&
        extra.name !== rootPkgName &&
        fs.existsSync(extra.path) &&
        fs.statSync(extra.path).isDirectory()
      ) {
        if (isLibInSymbolIndex(extra.name)) {
          linkMslPackageHierarchy(symbolIndex, extra.path, extra.name);
        }
      }
    }
  }

  context.setSymbolIndex(symbolIndex);

  if (task.extraLibraries) {
    for (const extra of task.extraLibraries) {
      if (fs.existsSync(extra.path)) {
        const alreadyIndexed = extra.name ? isLibInSymbolIndex(extra.name) : false;
        await context.addLibrary(extra.path, { skipIndex: alreadyIndexed });
      }
    }
  }

  await context.addLibrary(task.mslDir, { skipIndex: true });

  // A precomputed index only covers the target library. For libraries with dependencies
  // (e.g. OpenIPSL -> Complex/ModelicaServices/Modelica) the dependency symbols must be
  // indexed together with it, otherwise `Complex` etc. fail to resolve and flattening
  // silently truncates after the first dependent component.

  cachedWorkerContext = {
    context,
    indexCachePath: task.indexCachePath,
    mslDir: task.mslDir,
  };
  return context;
}

async function runTask(task: WorkerTask): Promise<WorkerResult> {
  const tTotalStart = Date.now();

  // 1. Initialize or reuse WASM & hydrated ModelScript context
  const context = await getOrInitWorkerContext(task);

  // 3. Route according to task.stage
  let status: WorkerResult["status"] = "MATCH";
  let flattenRes: FlattenResult | undefined;
  let simRes: SimComparisonResult | undefined;
  let iconRes: IconValidationResult | undefined;
  let diagRes: DiagramComparisonResult | undefined;

  const stage = task.stage || "all";

  if (stage === "flatten" || stage === "all") {
    flattenRes = executeFlattenStage(context, task);
    if (!flattenRes.omc.success) status = "OMC_ERROR";
    else if (!flattenRes.modelscript.success) status = "MS_ERROR";
    else if (
      !flattenRes.comparison.varCountMatch ||
      !flattenRes.comparison.eqCountMatch ||
      !flattenRes.comparison.varNamesMatch ||
      flattenRes.comparison.unmatchedEquations > 0
    ) {
      status = "DIFF";
    }
  }

  if (stage === "simulate" || stage === "all") {
    simRes = await executeSimulateStage(context, task);
    if (stage === "simulate") {
      if (!simRes.omc.success) status = "OMC_ERROR";
      else if (simRes.comparison.skipped) status = "SKIPPED";
      else if (!simRes.modelscript.success) status = "MS_ERROR";
      else if (!simRes.comparison.pass) status = "DIFF";
    } else {
      if (!simRes.omc.success && status === "MATCH") status = "OMC_ERROR";
      else if (!simRes.comparison.skipped && !simRes.modelscript.success && (status === "MATCH" || status === "DIFF"))
        status = "MS_ERROR";
      else if (!simRes.comparison.skipped && !simRes.comparison.pass && status === "MATCH") status = "DIFF";
    }
  }

  if (stage === "icon" || stage === "all") {
    iconRes = executeIconStage(context, task);
    if (!iconRes.modelscript.success) {
      if (stage === "icon" || status === "MATCH" || status === "DIFF") status = "MS_ERROR";
    } else if (!iconRes.hasGraphics && stage === "icon") {
      status = "SKIPPED";
    }
  }

  if (stage === "diagram" || stage === "all") {
    diagRes = await executeDiagramStage(context, task);
    const hasDiagContent = diagRes.modelscript.nodeCount > 0 || diagRes.modelscript.svgLength > 0;
    if (!diagRes.modelscript.success) {
      if (stage === "diagram" || status === "MATCH" || status === "DIFF") status = "MS_ERROR";
    } else if (!hasDiagContent && stage === "diagram") {
      status = "SKIPPED";
    } else if (hasDiagContent && !diagRes.omc?.success) {
      if (stage === "diagram" || status === "MATCH") status = "OMC_ERROR";
    } else if (
      hasDiagContent &&
      (diagRes.hasUnresolvedNodes ||
        (diagRes.nodeCountMatch !== undefined && !diagRes.nodeCountMatch) ||
        (diagRes.edgeCountMatch !== undefined && !diagRes.edgeCountMatch))
    ) {
      if (stage === "diagram" || status === "MATCH") status = "DIFF";
    }
  }

  let error: string | undefined;
  if (status === "MS_ERROR") {
    error =
      diagRes?.modelscript.error ||
      iconRes?.modelscript.error ||
      flattenRes?.modelscript.error ||
      simRes?.modelscript.error;
  }

  const cpuMs =
    (simRes?.modelscript.cpuMs ?? 0) +
    (flattenRes?.modelscript.cpuMs ?? 0) +
    (iconRes?.modelscript.cpuMs ?? 0) +
    (diagRes?.modelscript.cpuMs ?? 0);
  const peakMemoryMB = Math.max(
    simRes?.modelscript.peakMemoryMB ?? 0,
    flattenRes?.modelscript.peakMemoryMB ?? 0,
    iconRes?.modelscript.peakMemoryMB ?? 0,
    diagRes?.modelscript.peakMemoryMB ?? 0,
    Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
  );

  return {
    modelFqn: task.modelFqn,
    status,
    stage,
    durationMs: Date.now() - tTotalStart,
    cpuMs,
    peakMemoryMB,
    flatten: flattenRes,
    simulation: simRes,
    icon: iconRes,
    diagram: diagRes,
    error,
  };
}

// ── Standard Input / Output IPC (Supports Persistent Multi-Task Pool) ─────────

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  (async () => {
    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const task: WorkerTask = JSON.parse(trimmed);
        const result = await runTask(task);
        if (typeof globalThis.gc === "function") {
          try {
            globalThis.gc();
          } catch {
            // ignore
          }
        }
        process.stdout.write(JSON.stringify(result) + "\n");
      }
      process.exit(0);
    } catch (err: any) {
      console.error("Worker fatal error:", err);
      process.exit(1);
    }
  })();
}
