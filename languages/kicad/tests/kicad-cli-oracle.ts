// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — KiCad CLI (`kicad-cli`) Oracle & Comparison Helpers.
 *
 * Compares ModelScript's BOM, Pick-and-Place (POS), DRC, and ERC outputs
 * against official `kicad-cli` outputs when `kicad-cli` is installed, or
 * runs standalone structural comparison tests against captured `kicad-cli` payloads.
 */

import { DEFAULT_DESIGN_RULES, generateManufacturingFiles, runDRC } from "@modelscript/eda/ecad";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { lintKiCadSchematic } from "../src/lints/index.js";
import { extractKiCadBom, extractKiCadPos } from "../src/manufacturing.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

export interface KiCadCliDetection {
  available: boolean;
  path?: string;
  version?: string;
}

export interface GerbvDetection {
  available: boolean;
  version?: string;
}

export interface GerbvValidationResult {
  skipped: boolean;
  valid: boolean;
  checkedFiles: number;
  errors: string[];
}

export interface KiCadOracleBatchEntry {
  path: string;
  skipped: boolean;
  passed: boolean;
  summary: string;
}

export interface KiCadOracleBatchResult {
  total: number;
  skippedCount: number;
  passedCount: number;
  results: KiCadOracleBatchEntry[];
}

export interface BomComparisonResult {
  matched: boolean;
  missingRefs: string[];
  extraRefs: string[];
  mismatches: string[];
}

export interface PosComparisonResult {
  matched: boolean;
  missingRefs: string[];
  extraRefs: string[];
  positionDiffs: string[];
}

export interface DrcSummaryComparison {
  modelscriptCount: number;
  kicadCount: number;
  kicadTypes: string[];
  modelscriptRules: string[];
}

export interface ErcSummaryComparison {
  modelscriptCount: number;
  kicadCount: number;
  kicadTypes: string[];
  modelscriptCodes: string[];
}

export interface KiCadCliOracleResult {
  skipped: boolean;
  reason?: string;
  bom?: BomComparisonResult;
  pos?: PosComparisonResult;
  drc?: DrcSummaryComparison;
  erc?: ErcSummaryComparison;
}

function detectCliExecutable(
  binName: string,
  versionArg: string,
): { available: boolean; path?: string; version?: string } {
  const whichCmd = process.platform === "win32" ? "where" : "which";
  let detectedPath: string | undefined;
  try {
    const res = spawnSync(whichCmd, [binName], { encoding: "utf8", timeout: 5000 });
    if (res.status === 0 && typeof res.stdout === "string") {
      const firstLine = res.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0);
      if (firstLine) detectedPath = firstLine;
    }
  } catch {
    detectedPath = undefined;
  }

  let version: string | undefined;
  let available = false;
  try {
    const exe = detectedPath ?? binName;
    const verRes = spawnSync(exe, [versionArg], { encoding: "utf8", timeout: 5000 });
    if (verRes.status === 0) {
      available = true;
      const verOut = (verRes.stdout || verRes.stderr || "").trim().split(/\r?\n/)[0]?.trim();
      if (verOut) version = verOut;
    }
  } catch {
    available = false;
  }

  if (!available) {
    return { available: false };
  }
  return {
    available: true,
    ...(detectedPath !== undefined ? { path: detectedPath } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}

/**
 * Detects whether `kicad-cli` is installed and executable on `PATH`.
 */
export function detectKiCadCli(): KiCadCliDetection {
  return detectCliExecutable("kicad-cli", "--version");
}

/**
 * Detects whether `gerbv` is installed and executable on `PATH`.
 */
export function detectGerbv(): GerbvDetection {
  const det = detectCliExecutable("gerbv", "--version");
  if (!det.available) return { available: false };
  return {
    available: true,
    ...(det.version !== undefined ? { version: det.version } : {}),
  };
}

function detectCsvDelimiter(headerLine: string): string {
  let commaCount = 0;
  let semiCount = 0;
  let inQuotes = false;
  for (let i = 0; i < headerLine.length; i++) {
    const ch = headerLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ",") commaCount++;
      else if (ch === ";") semiCount++;
    }
  }
  return semiCount > commaCount ? ";" : ",";
}

function parseCsvRows(csvText: string): string[][] {
  const trimmed = csvText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return [];
  const firstNewline = trimmed.search(/\r?\n/);
  const firstLine = firstNewline >= 0 ? trimmed.slice(0, firstNewline) : trimmed;
  const delim = detectCsvDelimiter(firstLine);

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (trimmed[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && trimmed[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((c) => c.length > 0)) rows.push(row);
  return rows;
}

function findColumnIndex(headers: readonly string[], candidates: readonly string[]): number {
  const norm = headers.map((h) =>
    h
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, ""),
  );
  for (const c of candidates) {
    const target = c.toLowerCase().replace(/[\s_-]+/g, "");
    const idx = norm.indexOf(target);
    if (idx >= 0) return idx;
  }
  return -1;
}

function splitRefs(raw: string): string[] {
  return raw
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Compares ModelScript BOM rows against a `kicad-cli` exported BOM CSV payload.
 */
export function compareBomOutputs(
  msRows: ReadonlyArray<{ refs: string[]; value: string; footprint: string; quantity: number }>,
  kicadCsv: string,
): BomComparisonResult {
  const mismatches: string[] = [];
  const msByRef = new Map<string, { value: string; footprint: string }>();

  for (const row of msRows) {
    if (row.quantity !== row.refs.length) {
      mismatches.push(
        `ModelScript BOM row (${row.refs.join(",")}) quantity ${row.quantity} differs from refs length ${row.refs.length}.`,
      );
    }
    for (const ref of row.refs) {
      const cleanRef = ref.trim();
      if (!cleanRef) continue;
      msByRef.set(cleanRef, {
        value: row.value.trim(),
        footprint: row.footprint.trim(),
      });
    }
  }

  const parsed = parseCsvRows(kicadCsv);
  const kcByRef = new Map<string, { value: string; footprint: string }>();

  if (parsed.length > 0) {
    const header = parsed[0]!;
    const refIdx = findColumnIndex(header, ["refs", "reference", "references", "designator", "designators", "ref"]);
    const valIdx = findColumnIndex(header, ["value", "val"]);
    const fpIdx = findColumnIndex(header, ["footprint", "package"]);
    const qtyIdx = findColumnIndex(header, ["qty", "quantity", "count"]);

    if (refIdx < 0) {
      mismatches.push(`KiCad BOM CSV is missing a Reference/Refs column (headers: ${header.join(", ")}).`);
    } else {
      for (let i = 1; i < parsed.length; i++) {
        const cols = parsed[i]!;
        const refs = splitRefs(cols[refIdx] ?? "");
        if (refs.length === 0) continue;
        const val = valIdx >= 0 ? (cols[valIdx] ?? "").trim() : "";
        const fp = fpIdx >= 0 ? (cols[fpIdx] ?? "").trim() : "";
        if (qtyIdx >= 0 && cols[qtyIdx]) {
          const parsedQty = Number.parseInt(cols[qtyIdx]!, 10);
          if (Number.isFinite(parsedQty) && parsedQty !== refs.length) {
            mismatches.push(
              `KiCad BOM row (${refs.join(",")}) qty ${parsedQty} differs from refs count ${refs.length}.`,
            );
          }
        }
        for (const r of refs) {
          kcByRef.set(r, { value: val, footprint: fp });
        }
      }
    }
  }

  const missingRefs = [...kcByRef.keys()].filter((r) => !msByRef.has(r)).sort();
  const extraRefs = [...msByRef.keys()].filter((r) => !kcByRef.has(r)).sort();

  for (const [ref, kc] of kcByRef) {
    const ms = msByRef.get(ref);
    if (!ms) continue;
    if (ms.value !== kc.value) {
      mismatches.push(`Ref ${ref}: value '${ms.value}' != KiCad '${kc.value}'.`);
    }
    if (ms.footprint !== kc.footprint) {
      mismatches.push(`Ref ${ref}: footprint '${ms.footprint}' != KiCad '${kc.footprint}'.`);
    }
  }

  return {
    matched: missingRefs.length === 0 && extraRefs.length === 0 && mismatches.length === 0,
    missingRefs,
    extraRefs,
    mismatches,
  };
}

function normalizePosSide(raw: string): "top" | "bottom" | string {
  const lower = raw.trim().toLowerCase();
  if (lower === "top" || lower === "f.cu" || lower === "front") return "top";
  if (lower === "bottom" || lower === "b.cu" || lower === "back") return "bottom";
  return lower;
}

function angularDiffDeg(a: number, b: number): number {
  const diff = ((((a - b) % 360) + 540) % 360) - 180;
  return Math.abs(diff);
}

/**
 * Compares ModelScript Pick-and-Place (POS) rows against a `kicad-cli` exported POS CSV payload.
 */
export function comparePosOutputs(
  msRows: ReadonlyArray<{ ref: string; posXMm: number; posYMm: number; rotDeg: number; side: "top" | "bottom" }>,
  kicadCsv: string,
  toleranceMm = 0.05,
): PosComparisonResult {
  const positionDiffs: string[] = [];
  const msByRef = new Map<string, { posXMm: number; posYMm: number; rotDeg: number; side: "top" | "bottom" }>();

  for (const row of msRows) {
    const ref = row.ref.trim();
    if (!ref) continue;
    msByRef.set(ref, {
      posXMm: row.posXMm,
      posYMm: row.posYMm,
      rotDeg: row.rotDeg,
      side: row.side,
    });
  }

  const parsed = parseCsvRows(kicadCsv);
  const kcByRef = new Map<string, { posXMm: number; posYMm: number; rotDeg: number; side: string }>();

  if (parsed.length > 0) {
    const header = parsed[0]!;
    const refIdx = findColumnIndex(header, ["ref", "reference", "designator"]);
    const xIdx = findColumnIndex(header, ["posx", "x", "midx"]);
    const yIdx = findColumnIndex(header, ["posy", "y", "midy"]);
    const rotIdx = findColumnIndex(header, ["rot", "rotation", "angle"]);
    const sideIdx = findColumnIndex(header, ["side", "layer"]);

    if (refIdx < 0 || xIdx < 0 || yIdx < 0) {
      positionDiffs.push(`KiCad POS CSV is missing required columns (headers: ${header.join(", ")}).`);
    } else {
      for (let i = 1; i < parsed.length; i++) {
        const cols = parsed[i]!;
        const ref = (cols[refIdx] ?? "").trim();
        if (!ref) continue;
        const posXMm = Number.parseFloat(cols[xIdx] ?? "");
        const posYMm = Number.parseFloat(cols[yIdx] ?? "");
        const rotDeg = rotIdx >= 0 ? Number.parseFloat(cols[rotIdx] ?? "0") : 0;
        const side = sideIdx >= 0 ? normalizePosSide(cols[sideIdx] ?? "top") : "top";
        if (!Number.isFinite(posXMm) || !Number.isFinite(posYMm)) {
          positionDiffs.push(`Ref ${ref}: invalid KiCad POS coordinates.`);
          continue;
        }
        kcByRef.set(ref, {
          posXMm,
          posYMm,
          rotDeg: Number.isFinite(rotDeg) ? rotDeg : 0,
          side,
        });
      }
    }
  }

  const missingRefs = [...kcByRef.keys()].filter((r) => !msByRef.has(r)).sort();
  const extraRefs = [...msByRef.keys()].filter((r) => !kcByRef.has(r)).sort();

  for (const [ref, kc] of kcByRef) {
    const ms = msByRef.get(ref);
    if (!ms) continue;
    const dx = Math.abs(ms.posXMm - kc.posXMm);
    const dy = Math.abs(ms.posYMm - kc.posYMm);
    if (dx > toleranceMm || dy > toleranceMm) {
      positionDiffs.push(
        `Ref ${ref}: position (${ms.posXMm.toFixed(4)}, ${ms.posYMm.toFixed(4)}) != KiCad (${kc.posXMm.toFixed(4)}, ${kc.posYMm.toFixed(4)}) (tol=${toleranceMm} mm).`,
      );
    }
    if (angularDiffDeg(ms.rotDeg, kc.rotDeg) > 0.5) {
      positionDiffs.push(`Ref ${ref}: rotation ${ms.rotDeg} deg != KiCad ${kc.rotDeg} deg.`);
    }
    if (ms.side !== kc.side) {
      positionDiffs.push(`Ref ${ref}: side '${ms.side}' != KiCad '${kc.side}'.`);
    }
  }

  return {
    matched: missingRefs.length === 0 && extraRefs.length === 0 && positionDiffs.length === 0,
    missingRefs,
    extraRefs,
    positionDiffs,
  };
}

/**
 * Summarizes ModelScript DRC violations vs `kicad-cli pcb drc --format json` output.
 */
export function compareDrcSummaries(
  msViolations: ReadonlyArray<{ rule: string; message: string }>,
  kicadDrcJson: { violations?: Array<{ type?: string; description?: string }> },
): DrcSummaryComparison {
  const kicadViolations = kicadDrcJson.violations ?? [];
  return {
    modelscriptCount: msViolations.length,
    kicadCount: kicadViolations.length,
    kicadTypes: [...new Set(kicadViolations.map((v) => v.type ?? "unknown"))],
    modelscriptRules: [...new Set(msViolations.map((v) => v.rule))],
  };
}

/**
 * Summarizes ModelScript ERC diagnostics vs `kicad-cli sch erc --format json` output.
 */
export function compareErcSummaries(
  msDiags: ReadonlyArray<{ code: string; message: string }>,
  kicadErcJson: { sheets?: Array<{ violations?: Array<{ type?: string; description?: string }> }> },
): ErcSummaryComparison {
  const allKiCadViolations: Array<{ type?: string; description?: string }> = [];
  for (const sheet of kicadErcJson.sheets ?? []) {
    for (const v of sheet.violations ?? []) {
      allKiCadViolations.push(v);
    }
  }
  return {
    modelscriptCount: msDiags.length,
    kicadCount: allKiCadViolations.length,
    kicadTypes: [...new Set(allKiCadViolations.map((v) => v.type ?? "unknown"))],
    modelscriptCodes: [...new Set(msDiags.map((d) => d.code))],
  };
}

function runKiCadCliCommand(exe: string, args: string[]): { ok: boolean; stderr: string } {
  const res = spawnSync(exe, args, { encoding: "utf8", timeout: 30_000 });
  return {
    ok: res.status === 0,
    stderr: (res.stderr || "").trim(),
  };
}

/**
 * Runs `kicad-cli` as a live comparison oracle against a `.kicad_pcb` or `.kicad_sch` file.
 * Gracefully returns `{ skipped: true }` when `kicad-cli` is not installed unless `requireKiCadCli` is true.
 */
export async function runKiCadCliOracle(
  targetPath: string,
  options?: { requireKiCadCli?: boolean },
): Promise<KiCadCliOracleResult> {
  const detection = detectKiCadCli();
  if (!detection.available) {
    if (options?.requireKiCadCli) {
      throw new Error("kicad-cli is required (--require-kicad-cli) but was not found on PATH.");
    }
    return {
      skipped: true,
      reason: "kicad-cli is not installed on PATH",
    };
  }

  const resolvedTarget = path.resolve(targetPath);
  if (!fs.existsSync(resolvedTarget)) {
    throw new Error(`Target KiCad file not found: ${resolvedTarget}`);
  }

  const exe = detection.path ?? "kicad-cli";
  const ext = path.extname(resolvedTarget).toLowerCase();
  const cacheRoot = path.resolve(process.cwd(), ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(cacheRoot, "kicad-cli-oracle-"));

  try {
    const result: KiCadCliOracleResult = { skipped: false };

    if (ext === ".kicad_pcb") {
      const src = fs.readFileSync(resolvedTarget, "utf8");
      const board = parseKiCadBoard(src);
      const layout = kicadBoardToPcbLayout(board);
      const msPos = extractKiCadPos(board);
      const msDrc = runDRC({
        traces: layout.traces.map((t) => ({
          points: [
            { x: t.start[0], y: t.start[1] },
            { x: t.end[0], y: t.end[1] },
          ],
          width: t.width,
          layer: t.layer,
          netId: t.net,
          selected: false,
        })),
        pads: layout.pads.map((p, idx) => ({
          center: { x: p.center[0], y: p.center[1] },
          width: p.width,
          height: p.height,
          shape: p.shape,
          layer: p.layer,
          netId: p.net,
          component: p.component,
          pinName: `${p.component}.${idx + 1}`,
          selected: false,
        })),
        vias: layout.vias.map((v) => ({
          center: { x: v.center[0], y: v.center[1] },
          outerRadius: v.drill / 2 + v.annularRing,
          drillRadius: v.drill / 2,
          netId: v.net,
          selected: false,
        })),
        boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
        rules: DEFAULT_DESIGN_RULES,
        expectedNets: new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)])),
      });

      const posOut = path.join(workDir, "pos.csv");
      const posRun = runKiCadCliCommand(exe, [
        "pcb",
        "export",
        "pos",
        "--format",
        "csv",
        "--units",
        "mm",
        "--output",
        posOut,
        resolvedTarget,
      ]);
      if (posRun.ok && fs.existsSync(posOut)) {
        result.pos = comparePosOutputs(
          msPos.map((r) => ({ ...r, posYMm: -r.posYMm })),
          fs.readFileSync(posOut, "utf8"),
        );
      }

      const drcOut = path.join(workDir, "drc.json");
      const drcRun = runKiCadCliCommand(exe, ["pcb", "drc", "--format", "json", "--output", drcOut, resolvedTarget]);
      if (drcRun.ok && fs.existsSync(drcOut)) {
        const drcJson = JSON.parse(fs.readFileSync(drcOut, "utf8")) as {
          violations?: Array<{ type?: string; description?: string }>;
        };
        result.drc = compareDrcSummaries(msDrc.violations, drcJson);
      }
    } else if (ext === ".kicad_sch") {
      const src = fs.readFileSync(resolvedTarget, "utf8");
      const sch = parseKiCadSchematic(src);
      const msBom = extractKiCadBom(sch);
      const msErc = lintKiCadSchematic(sch);

      const bomOut = path.join(workDir, "bom.csv");
      const bomRun = runKiCadCliCommand(exe, ["sch", "export", "bom", "--output", bomOut, resolvedTarget]);
      if (bomRun.ok && fs.existsSync(bomOut)) {
        result.bom = compareBomOutputs(msBom, fs.readFileSync(bomOut, "utf8"));
      }

      const ercOut = path.join(workDir, "erc.json");
      const ercRun = runKiCadCliCommand(exe, ["sch", "erc", "--format", "json", "--output", ercOut, resolvedTarget]);
      if (ercRun.ok && fs.existsSync(ercOut)) {
        const ercJson = JSON.parse(fs.readFileSync(ercOut, "utf8")) as {
          sheets?: Array<{ violations?: Array<{ type?: string; description?: string }> }>;
        };
        result.erc = compareErcSummaries(msErc, ercJson);
      }
    } else {
      return {
        skipped: true,
        reason: `Unsupported KiCad file extension '${ext}' (expected .kicad_pcb or .kicad_sch).`,
      };
    }

    return result;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

const GERBER_FILE_EXT_RE = /\.(gbr|gtl|gbl|gto|gbo|gts|gbs|gm1|gko|drl|xln)$/i;

/**
 * Validates all Gerber / Excellon manufacturing files in `gerberDir` using `gerbv --export=png`.
 * Gracefully returns `{ skipped: true, valid: true, checkedFiles: 0, errors: [] }` when `gerbv` is absent.
 */
export function validateGerbersWithGerbv(gerberDir: string): GerbvValidationResult {
  const detection = detectGerbv();
  if (!detection.available) {
    return { skipped: true, valid: true, checkedFiles: 0, errors: [] };
  }

  const resolvedDir = path.resolve(gerberDir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    return {
      skipped: false,
      valid: false,
      checkedFiles: 0,
      errors: [`Gerber directory not found: ${resolvedDir}`],
    };
  }

  const candidateFiles = fs
    .readdirSync(resolvedDir)
    .filter((f) => GERBER_FILE_EXT_RE.test(f))
    .sort()
    .map((f) => path.join(resolvedDir, f));

  if (candidateFiles.length === 0) {
    return {
      skipped: false,
      valid: false,
      checkedFiles: 0,
      errors: [`No Gerber/Excellon files found in ${resolvedDir}`],
    };
  }

  const cacheRoot = path.resolve(process.cwd(), ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const renderDir = fs.mkdtempSync(path.join(cacheRoot, "gerbv-check-"));
  const errors: string[] = [];
  let checkedFiles = 0;

  try {
    for (let i = 0; i < candidateFiles.length; i++) {
      const filePath = candidateFiles[i]!;
      const outPng = path.join(renderDir, `layer-${i}.png`);
      const res = spawnSync("gerbv", ["--export=png", "--window=640x480", `--output=${outPng}`, filePath], {
        encoding: "utf8",
        timeout: 15_000,
      });
      checkedFiles++;
      if (res.status !== 0) {
        const stderr = (res.stderr || res.stdout || "").trim();
        errors.push(`gerbv failed on ${path.basename(filePath)} (exit ${String(res.status)}): ${stderr}`);
      } else if (!fs.existsSync(outPng) || fs.statSync(outPng).size === 0) {
        errors.push(`gerbv produced empty PNG for ${path.basename(filePath)}.`);
      }
    }
  } finally {
    fs.rmSync(renderDir, { recursive: true, force: true });
  }

  return {
    skipped: false,
    valid: errors.length === 0,
    checkedFiles,
    errors,
  };
}

function validateBoardManufacturingWithGerbv(boardPath: string): GerbvValidationResult {
  const detection = detectGerbv();
  if (!detection.available) {
    return { skipped: true, valid: true, checkedFiles: 0, errors: [] };
  }

  const resolvedBoard = path.resolve(boardPath);
  const src = fs.readFileSync(resolvedBoard, "utf8");
  const board = parseKiCadBoard(src);
  const layout = kicadBoardToPcbLayout(board);
  const files = generateManufacturingFiles(layout);

  const cacheRoot = path.resolve(process.cwd(), ".cache");
  fs.mkdirSync(cacheRoot, { recursive: true });
  const gerberDir = fs.mkdtempSync(path.join(cacheRoot, "gerbv-export-"));
  try {
    for (const file of files) {
      fs.writeFileSync(path.join(gerberDir, file.filename), file.content, "utf8");
    }
    return validateGerbersWithGerbv(gerberDir);
  } finally {
    fs.rmSync(gerberDir, { recursive: true, force: true });
  }
}

/**
 * Runs the KiCad CLI differential oracle (and optional `gerbv` Gerber validation)
 * across a batch of `.kicad_pcb` or `.kicad_sch` files.
 */
export async function runKiCadOracleBatch(
  boardPaths: readonly string[],
  options?: { requireKiCadCli?: boolean; validateGerbers?: boolean },
): Promise<KiCadOracleBatchResult> {
  const results: KiCadOracleBatchEntry[] = [];
  const shouldValidateGerbers = options?.validateGerbers === true;

  for (const boardPath of boardPaths) {
    const oracleRes = await runKiCadCliOracle(
      boardPath,
      options?.requireKiCadCli !== undefined ? { requireKiCadCli: options.requireKiCadCli } : undefined,
    );

    const ext = path.extname(boardPath).toLowerCase();
    const gerbvRes =
      shouldValidateGerbers && ext === ".kicad_pcb" ? validateBoardManufacturingWithGerbv(boardPath) : undefined;

    if (oracleRes.skipped && (!gerbvRes || gerbvRes.skipped)) {
      results.push({
        path: boardPath,
        skipped: true,
        passed: true,
        summary: oracleRes.reason ?? "skipped",
      });
      continue;
    }

    const posOk = oracleRes.skipped ? true : oracleRes.pos ? oracleRes.pos.matched : ext !== ".kicad_pcb";
    const bomOk = oracleRes.skipped ? true : oracleRes.bom ? oracleRes.bom.matched : ext !== ".kicad_sch";
    const gerbvOk = gerbvRes ? gerbvRes.valid : true;
    const passed = posOk && bomOk && gerbvOk;

    const parts: string[] = [];
    if (oracleRes.skipped) {
      parts.push(`kicad-cli=skipped (${oracleRes.reason ?? "unavailable"})`);
    } else {
      if (oracleRes.pos) {
        parts.push(`pos=${oracleRes.pos.matched ? "ok" : `mismatch(${oracleRes.pos.positionDiffs.length})`}`);
      }
      if (oracleRes.drc) {
        parts.push(`drc=ms:${oracleRes.drc.modelscriptCount}/kc:${oracleRes.drc.kicadCount}`);
      }
      if (oracleRes.bom) {
        parts.push(`bom=${oracleRes.bom.matched ? "ok" : `mismatch(${oracleRes.bom.mismatches.length})`}`);
      }
      if (oracleRes.erc) {
        parts.push(`erc=ms:${oracleRes.erc.modelscriptCount}/kc:${oracleRes.erc.kicadCount}`);
      }
    }
    if (gerbvRes) {
      parts.push(
        gerbvRes.skipped
          ? "gerbv=skipped"
          : `gerbv=${gerbvRes.valid ? `ok(${gerbvRes.checkedFiles})` : `errors(${gerbvRes.errors.length})`}`,
      );
    }

    results.push({
      path: boardPath,
      skipped: false,
      passed,
      summary: parts.join(", ") || "ok",
    });
  }

  return {
    total: boardPaths.length,
    skippedCount: results.filter((r) => r.skipped).length,
    passedCount: results.filter((r) => !r.skipped && r.passed).length,
    results,
  };
}

function getAllExampleBoardPaths(): string[] {
  const testsDir = path.dirname(fileURLToPath(import.meta.url));
  const kicadRoot = path.resolve(testsDir, "..");
  return [
    path.join(kicadRoot, "examples/01-resistor-breakout-pcb/breakout.kicad_pcb"),
    path.join(kicadRoot, "examples/02-led-indicator-board/led_board.kicad_pcb"),
    path.join(kicadRoot, "examples/03-555-blinker-pcb/blinker.kicad_pcb"),
    path.join(kicadRoot, "examples/04-buck-converter-power-board/buck.kicad_pcb"),
    path.join(kicadRoot, "examples/05-can-bus-motor-sensor-node/can_node.kicad_pcb"),
    path.join(testsDir, "fixtures/torture-test.kicad_pcb"),
  ];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const requireKiCadCli = args.includes("--require-kicad-cli");
  const allExamples = args.includes("--all-examples");
  const validateGerbers = !args.includes("--no-gerbv");
  const target = args.find((a) => !a.startsWith("-"));

  if (allExamples) {
    try {
      const boardPaths = getAllExampleBoardPaths();
      const batch = await runKiCadOracleBatch(boardPaths, { requireKiCadCli, validateGerbers });
      console.log(JSON.stringify(batch, null, 2));
      const anyFailed = batch.results.some((r) => !r.skipped && !r.passed);
      if (anyFailed || (requireKiCadCli && (batch.skippedCount > 0 || batch.passedCount !== batch.total))) {
        process.exit(1);
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    return;
  }

  if (!target) {
    console.log(
      "Usage: npx tsx languages/kicad/tests/kicad-cli-oracle.ts [<file.kicad_pcb|file.kicad_sch> | --all-examples] [--require-kicad-cli] [--no-gerbv]",
    );
    const detection = detectKiCadCli();
    const gerbvDet = detectGerbv();
    console.log(`kicad-cli available: ${detection.available}${detection.version ? ` (${detection.version})` : ""}`);
    console.log(`gerbv available: ${gerbvDet.available}${gerbvDet.version ? ` (${gerbvDet.version})` : ""}`);
    if (requireKiCadCli && !detection.available) process.exit(1);
    return;
  }

  try {
    const res = await runKiCadCliOracle(target, { requireKiCadCli });
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  void main();
}
