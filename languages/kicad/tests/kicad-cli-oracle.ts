// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — KiCad CLI (`kicad-cli`) Oracle & Comparison Helpers.
 *
 * Compares ModelScript's BOM, Pick-and-Place (POS), DRC, and ERC outputs
 * against official `kicad-cli` outputs when `kicad-cli` is installed, or
 * runs standalone structural comparison tests against captured `kicad-cli` payloads.
 */

import { DEFAULT_DESIGN_RULES, runDRC } from "@modelscript/cad/ecad";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { lintKiCadSchematic } from "../src/lints/index.js";
import { extractKiCadBom, extractKiCadPos } from "../src/manufacturing.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";

export interface KiCadCliDetection {
  available: boolean;
  path?: string;
  version?: string;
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

/**
 * Detects whether `kicad-cli` is installed and executable on `PATH`.
 */
export function detectKiCadCli(): KiCadCliDetection {
  const whichCmd = process.platform === "win32" ? "where" : "which";
  let detectedPath: string | undefined;
  try {
    const res = spawnSync(whichCmd, ["kicad-cli"], { encoding: "utf8", timeout: 5000 });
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
    const exe = detectedPath ?? "kicad-cli";
    const verRes = spawnSync(exe, ["--version"], { encoding: "utf8", timeout: 5000 });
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
        result.pos = comparePosOutputs(msPos, fs.readFileSync(posOut, "utf8"));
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

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const requireKiCadCli = args.includes("--require-kicad-cli");
  const target = args.find((a) => !a.startsWith("-"));

  if (!target) {
    console.log(
      "Usage: npx tsx languages/kicad/tests/kicad-cli-oracle.ts <file.kicad_pcb|file.kicad_sch> [--require-kicad-cli]",
    );
    const detection = detectKiCadCli();
    console.log(`kicad-cli available: ${detection.available}${detection.version ? ` (${detection.version})` : ""}`);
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
