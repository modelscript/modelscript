// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Native KiCad Local Sync & Desktop Plugin Bridge.
 *
 * Provides deterministic before/after `KiCadDiffCard` diffing, local project
 * management with atomic writes and timestamped rollback backups, `kicad-cli`
 * DRC/ERC invocation with clean fallback to ModelScript's built-in checks,
 * manufacturing artifact export (Gerbers, Excellon, BOM, CPL, STEP), and a
 * KiCad 8/9/10 `pcbnew.ActionPlugin` Python bridge generator.
 */

import {
  DEFAULT_DESIGN_RULES,
  exportPcbLayoutToStep,
  generateManufacturingFiles,
  runDRC,
  type DesignRules,
  type DRCPad,
  type PCBLayout,
  type Point2D,
  type RenderTrace,
  type RenderVia,
} from "@modelscript/eda/ecad";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import { lintKiCadBoard, lintKiCadSchematic } from "./lints/index.js";
import { extractKiCadBom, extractKiCadPos, formatKiCadBomCsv, formatKiCadPosCsv } from "./manufacturing.js";
import { parseKiCadBoard, parseKiCadSchematic } from "./parser/kicad-parser.js";
import { kicadProjectToDesignRules, parseKiCadProject } from "./project.js";
import type { KiCadBoard, KiCadFootprint } from "./types.js";

// ── Diff Card Types & Computation ──

export interface KiCadFootprintPose {
  x: number;
  y: number;
  rotation: number;
}

export interface KiCadFootprintDiff {
  refDes: string;
  kind: "added" | "removed" | "moved";
  from?: KiCadFootprintPose;
  to?: KiCadFootprintPose;
}

export interface KiCadNetDiff {
  net: string;
  kind: "added" | "removed";
}

export interface KiCadDiffCardSummary {
  addedFootprints: number;
  removedFootprints: number;
  movedFootprints: number;
  addedTraces: number;
  removedTraces: number;
  addedVias: number;
  removedVias: number;
  addedNets: number;
  removedNets: number;
}

export interface KiCadDrcDelta {
  beforeErrors: number;
  afterErrors: number;
  netDelta: number;
}

export interface KiCadDiffCard {
  beforeHash: string;
  afterHash: string;
  summary: KiCadDiffCardSummary;
  footprintChanges: KiCadFootprintDiff[];
  netChanges: KiCadNetDiff[];
  drcDelta?: KiCadDrcDelta;
}

function hashSexpr(sexpr: string): string {
  return createHash("sha256").update(sexpr, "utf8").digest("hex");
}

function footprintMap(board: KiCadBoard): Map<string, KiCadFootprint> {
  const map = new Map<string, KiCadFootprint>();
  let anonIdx = 0;
  for (const fp of board.footprints) {
    const baseKey = fp.refDes.trim() || fp.libId.trim() || `__anon_${anonIdx++}`;
    let key = baseKey;
    let dupIdx = 1;
    while (map.has(key)) {
      key = `${baseKey}#${dupIdx++}`;
    }
    map.set(key, fp);
  }
  return map;
}

function multisetCounts(keys: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const key of keys) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function diffMultisets(beforeKeys: string[], afterKeys: string[]): { added: number; removed: number } {
  const beforeCounts = multisetCounts(beforeKeys);
  const afterCounts = multisetCounts(afterKeys);
  let added = 0;
  let removed = 0;

  for (const [key, count] of afterCounts) {
    const prev = beforeCounts.get(key) ?? 0;
    if (count > prev) added += count - prev;
  }
  for (const [key, count] of beforeCounts) {
    const next = afterCounts.get(key) ?? 0;
    if (count > next) removed += count - next;
  }

  return { added, removed };
}

function traceKeysForBoard(board: KiCadBoard): string[] {
  const keys: string[] = [];
  for (const seg of board.segments) {
    keys.push(
      `seg|${seg.layer}|${seg.netName}|${seg.width.toFixed(4)}|${seg.start[0].toFixed(4)},${seg.start[1].toFixed(4)}|${seg.end[0].toFixed(4)},${seg.end[1].toFixed(4)}`,
    );
  }
  for (const arc of board.arcs) {
    keys.push(
      `arc|${arc.layer}|${arc.netName}|${arc.width.toFixed(4)}|${arc.start[0].toFixed(4)},${arc.start[1].toFixed(4)}|${arc.mid[0].toFixed(4)},${arc.mid[1].toFixed(4)}|${arc.end[0].toFixed(4)},${arc.end[1].toFixed(4)}`,
    );
  }
  return keys;
}

function viaKeysForBoard(board: KiCadBoard): string[] {
  return board.vias.map(
    (v) =>
      `${v.netName}|${v.at[0].toFixed(4)},${v.at[1].toFixed(4)}|${v.size.toFixed(4)}|${v.drill.toFixed(4)}|${v.layers.join(",")}`,
  );
}

function netNamesForBoard(board: KiCadBoard): Set<string> {
  const names = new Set<string>();
  for (const n of board.nets) {
    const trimmed = n.name.trim();
    if (trimmed.length > 0) names.add(trimmed);
  }
  return names;
}

function runBuiltInBoardDrc(board: KiCadBoard, rules: DesignRules = DEFAULT_DESIGN_RULES) {
  const layout: PCBLayout = kicadBoardToPcbLayout(board);
  const traces: RenderTrace[] = layout.traces.map((t) => ({
    points: [
      { x: t.start[0], y: t.start[1] },
      { x: t.end[0], y: t.end[1] },
    ],
    width: t.width,
    layer: t.layer,
    netId: t.net,
    selected: false,
  }));

  const pads: DRCPad[] = layout.pads.map((p, idx) => ({
    center: { x: p.center[0], y: p.center[1] },
    width: p.width,
    height: p.height,
    shape: p.shape,
    layer: p.layer,
    netId: p.net,
    component: p.component,
    pinName: `${p.component}.${idx + 1}`,
    selected: false,
    ...(p.layers !== undefined ? { layers: p.layers } : {}),
    ...(p.plated !== undefined ? { plated: p.plated } : {}),
  }));

  const vias: RenderVia[] = layout.vias.map((v) => ({
    center: { x: v.center[0], y: v.center[1] },
    outerRadius: v.drill / 2 + v.annularRing,
    drillRadius: v.drill / 2,
    netId: v.net,
    selected: false,
  }));

  const boardOutline: Point2D[] = (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y }));
  const outlineHoles: Point2D[][] | undefined = layout.outline?.holes?.map((h) => h.map(([x, y]) => ({ x, y })));
  const expectedNets = new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)]));

  return runDRC({
    traces,
    pads,
    vias,
    boardOutline,
    rules,
    expectedNets,
    ...(outlineHoles !== undefined ? { outlineHoles } : {}),
  });
}

function countBoardErrors(board: KiCadBoard, rules: DesignRules = DEFAULT_DESIGN_RULES): number {
  const drc = runBuiltInBoardDrc(board, rules);
  const lints = lintKiCadBoard(board);
  const drcErrs = drc.violations.filter((v) => v.severity === "error").length;
  const lintErrs = lints.filter((d) => d.severity === "error").length;
  return drcErrs + lintErrs;
}

/**
 * Computes a deterministic structural & DRC diff card between two `.kicad_pcb`
 * S-expression documents.
 */
export function computeKiCadDiffCard(
  beforeSexpr: string,
  afterSexpr: string,
  options?: { includeDrc?: boolean },
): KiCadDiffCard {
  const beforeBoard = parseKiCadBoard(beforeSexpr);
  const afterBoard = parseKiCadBoard(afterSexpr);

  const beforeFps = footprintMap(beforeBoard);
  const afterFps = footprintMap(afterBoard);

  const footprintChanges: KiCadFootprintDiff[] = [];
  let addedFootprints = 0;
  let removedFootprints = 0;
  let movedFootprints = 0;

  const eps = 1e-4;
  for (const [refDes, afterFp] of afterFps) {
    const beforeFp = beforeFps.get(refDes);
    if (!beforeFp) {
      addedFootprints++;
      footprintChanges.push({
        refDes,
        kind: "added",
        to: { x: afterFp.at[0], y: afterFp.at[1], rotation: afterFp.rotation },
      });
    } else {
      const moved =
        Math.abs(beforeFp.at[0] - afterFp.at[0]) > eps ||
        Math.abs(beforeFp.at[1] - afterFp.at[1]) > eps ||
        Math.abs(beforeFp.rotation - afterFp.rotation) > eps;
      if (moved) {
        movedFootprints++;
        footprintChanges.push({
          refDes,
          kind: "moved",
          from: { x: beforeFp.at[0], y: beforeFp.at[1], rotation: beforeFp.rotation },
          to: { x: afterFp.at[0], y: afterFp.at[1], rotation: afterFp.rotation },
        });
      }
    }
  }

  for (const [refDes, beforeFp] of beforeFps) {
    if (!afterFps.has(refDes)) {
      removedFootprints++;
      footprintChanges.push({
        refDes,
        kind: "removed",
        from: { x: beforeFp.at[0], y: beforeFp.at[1], rotation: beforeFp.rotation },
      });
    }
  }

  footprintChanges.sort((a, b) => a.refDes.localeCompare(b.refDes));

  const traceDiff = diffMultisets(traceKeysForBoard(beforeBoard), traceKeysForBoard(afterBoard));
  const viaDiff = diffMultisets(viaKeysForBoard(beforeBoard), viaKeysForBoard(afterBoard));

  const beforeNets = netNamesForBoard(beforeBoard);
  const afterNets = netNamesForBoard(afterBoard);
  const netChanges: KiCadNetDiff[] = [];
  let addedNets = 0;
  let removedNets = 0;

  for (const net of afterNets) {
    if (!beforeNets.has(net)) {
      addedNets++;
      netChanges.push({ net, kind: "added" });
    }
  }
  for (const net of beforeNets) {
    if (!afterNets.has(net)) {
      removedNets++;
      netChanges.push({ net, kind: "removed" });
    }
  }
  netChanges.sort((a, b) => a.net.localeCompare(b.net));

  const card: KiCadDiffCard = {
    beforeHash: hashSexpr(beforeSexpr),
    afterHash: hashSexpr(afterSexpr),
    summary: {
      addedFootprints,
      removedFootprints,
      movedFootprints,
      addedTraces: traceDiff.added,
      removedTraces: traceDiff.removed,
      addedVias: viaDiff.added,
      removedVias: viaDiff.removed,
      addedNets,
      removedNets,
    },
    footprintChanges,
    netChanges,
  };

  if (options?.includeDrc) {
    const beforeErrors = countBoardErrors(beforeBoard);
    const afterErrors = countBoardErrors(afterBoard);
    card.drcDelta = {
      beforeErrors,
      afterErrors,
      netDelta: afterErrors - beforeErrors,
    };
  }

  return card;
}

// ── Local Project Manager ──

export type KiCadExecRunner = (
  cmd: string,
  args: string[],
  cwd: string,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

export interface KiCadLocalProjectManagerOptions {
  projectDir: string;
  execRunner?: KiCadExecRunner;
}

export interface KiCadOpenedProject {
  projectDir: string;
  pcbFile: string | null;
  schFile: string | null;
  files: string[];
  pcbSexpr: string;
  schSexpr: string | null;
}

export interface StagedKiCadDiff {
  card: KiCadDiffCard;
  proposedSexpr: string;
}

export interface AppliedKiCadDiff {
  applied: true;
  backupPath: string;
  card: KiCadDiffCard;
}

export interface RollbackKiCadResult {
  restoredFrom: string;
  pcbSexpr: string;
}

export interface KiCadLocalCheckDiagnostic {
  source: "drc" | "lint" | "erc";
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  position?: Point2D;
  affectedObjects?: string[];
}

export interface KiCadLocalChecksResult {
  engine: "kicad-cli" | "modelscript-builtin";
  drcErrors: number;
  warnings: number;
  diagnostics: KiCadLocalCheckDiagnostic[];
}

export interface KiCadExportedArtifacts {
  outDir: string;
  files: string[];
}

interface UndoEntry {
  backupPath: string;
  targetPath: string;
}

function defaultExecRunner(
  cmd: string,
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) {
        const errnoErr = err as NodeJS.ErrnoException;
        if (errnoErr.code === "ENOENT") {
          reject(err);
          return;
        }
        const exitCode = typeof errnoErr.code === "number" ? errnoErr.code : 1;
        resolve({
          exitCode,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : err.message,
        });
        return;
      }
      resolve({
        exitCode: 0,
        stdout: typeof stdout === "string" ? stdout : "",
        stderr: typeof stderr === "string" ? stderr : "",
      });
    });
  });
}

function writeFileAtomic(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, targetPath);
}

interface KiCadCliViolationEntry {
  type?: string;
  severity?: string;
  description?: string;
  items?: Array<{ description?: string; pos?: { x?: number; y?: number } }>;
}

interface KiCadCliDrcPayload {
  violations?: KiCadCliViolationEntry[];
  unconnected_items?: KiCadCliViolationEntry[];
}

interface KiCadCliErcPayload {
  sheets?: Array<{ violations?: KiCadCliViolationEntry[] }>;
}

function normalizeCliSeverity(raw: string | undefined): "error" | "warning" | "info" {
  const lower = (raw ?? "").trim().toLowerCase();
  if (lower === "warning") return "warning";
  if (lower === "info" || lower === "exclusion" || lower === "ignore") return "info";
  return "error";
}

function tryParseJsonFileOrStdout<T>(filePath: string, stdout: string): T | null {
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (raw.length > 0) return JSON.parse(raw) as T;
    }
  } catch {
    // Fall through to stdout check
  }
  try {
    const trimmed = stdout.trim();
    if (trimmed.startsWith("{")) {
      return JSON.parse(trimmed) as T;
    }
  } catch {
    // Not valid JSON
  }
  return null;
}

export class KiCadLocalProjectManager {
  public readonly projectDir: string;
  private readonly execRunner: KiCadExecRunner;
  private pcbFile: string | null = null;
  private schFile: string | null = null;
  private proFile: string | null = null;
  private files: string[] = [];
  private pcbSexpr = "";
  private schSexpr: string | null = null;
  private undoStack: UndoEntry[] = [];
  private backupCounter = 0;

  constructor(options: KiCadLocalProjectManagerOptions) {
    this.projectDir = path.resolve(options.projectDir);
    this.execRunner = options.execRunner ?? defaultExecRunner;
  }

  /**
   * Scans `projectDir` for `.kicad_pcb`, `.kicad_sch`, and `.kicad_pro` files
   * and loads the primary PCB and schematic S-expressions.
   */
  public openProject(): KiCadOpenedProject {
    if (!fs.existsSync(this.projectDir)) {
      throw new Error(`KiCad project directory does not exist: ${this.projectDir}`);
    }

    const entries = fs.readdirSync(this.projectDir, { withFileTypes: true });
    const kicadExts = new Set([".kicad_pcb", ".kicad_sch", ".kicad_pro"]);
    const foundNames = entries
      .filter((e) => e.isFile() && kicadExts.has(path.extname(e.name).toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));

    this.files = foundNames.map((name) => path.join(this.projectDir, name));

    const proNames = foundNames.filter((n) => n.toLowerCase().endsWith(".kicad_pro"));
    const pcbNames = foundNames.filter((n) => n.toLowerCase().endsWith(".kicad_pcb"));
    const schNames = foundNames.filter((n) => n.toLowerCase().endsWith(".kicad_sch"));

    const primaryProName = proNames[0] ?? null;
    const projectBase = primaryProName ? primaryProName.slice(0, -".kicad_pro".length) : null;

    const primaryPcbName =
      (projectBase ? pcbNames.find((n) => n === `${projectBase}.kicad_pcb`) : undefined) ?? pcbNames[0] ?? null;
    const primarySchName =
      (projectBase ? schNames.find((n) => n === `${projectBase}.kicad_sch`) : undefined) ?? schNames[0] ?? null;

    this.proFile = primaryProName ? path.join(this.projectDir, primaryProName) : null;
    this.pcbFile = primaryPcbName ? path.join(this.projectDir, primaryPcbName) : null;
    this.schFile = primarySchName ? path.join(this.projectDir, primarySchName) : null;

    this.pcbSexpr = this.pcbFile ? fs.readFileSync(this.pcbFile, "utf8") : "";
    this.schSexpr = this.schFile ? fs.readFileSync(this.schFile, "utf8") : null;

    return {
      projectDir: this.projectDir,
      pcbFile: this.pcbFile,
      schFile: this.schFile,
      files: [...this.files],
      pcbSexpr: this.pcbSexpr,
      schSexpr: this.schSexpr,
    };
  }

  /**
   * Computes a `KiCadDiffCard` comparing the proposed `.kicad_pcb` content against
   * the currently loaded board without modifying any files on disk.
   */
  public stageDiff(proposedPcbSexpr: string): StagedKiCadDiff {
    if (!this.pcbFile) {
      throw new Error("No .kicad_pcb file is loaded. Call openProject() first.");
    }
    const card = computeKiCadDiffCard(this.pcbSexpr, proposedPcbSexpr);
    return { card, proposedSexpr: proposedPcbSexpr };
  }

  /**
   * Creates a timestamped backup under `.modelscript-backups/`, atomically
   * writes `proposedPcbSexpr` to the active `.kicad_pcb` file, and records an
   * undo entry.
   */
  public applyDiffCard(proposedPcbSexpr: string): AppliedKiCadDiff {
    if (!this.pcbFile) {
      throw new Error("No .kicad_pcb file is loaded. Call openProject() first.");
    }

    const beforeSexpr = fs.existsSync(this.pcbFile) ? fs.readFileSync(this.pcbFile, "utf8") : this.pcbSexpr;
    const card = computeKiCadDiffCard(beforeSexpr, proposedPcbSexpr);

    const backupDir = path.join(this.projectDir, ".modelscript-backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const seq = ++this.backupCounter;
    const backupName = `${path.basename(this.pcbFile)}.${stamp}.${seq}.bak`;
    const backupPath = path.join(backupDir, backupName);

    fs.writeFileSync(backupPath, beforeSexpr, "utf8");
    writeFileAtomic(this.pcbFile, proposedPcbSexpr);

    this.pcbSexpr = proposedPcbSexpr;
    this.undoStack.push({ backupPath, targetPath: this.pcbFile });

    return {
      applied: true,
      backupPath,
      card,
    };
  }

  /**
   * Restores the most recent backup to the active `.kicad_pcb` file.
   */
  public rollbackLastChange(): RollbackKiCadResult {
    if (!this.pcbFile) {
      throw new Error("No .kicad_pcb file is loaded. Call openProject() first.");
    }

    let entry = this.undoStack.pop();
    if (!entry) {
      const backupDir = path.join(this.projectDir, ".modelscript-backups");
      if (fs.existsSync(backupDir)) {
        const prefix = `${path.basename(this.pcbFile)}.`;
        const candidates = fs
          .readdirSync(backupDir)
          .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
          .sort((a, b) => a.localeCompare(b));
        const latest = candidates[candidates.length - 1];
        if (latest) {
          entry = {
            backupPath: path.join(backupDir, latest),
            targetPath: this.pcbFile,
          };
        }
      }
    }

    if (!entry || !fs.existsSync(entry.backupPath)) {
      throw new Error("No backup is available to roll back.");
    }

    const restoredSexpr = fs.readFileSync(entry.backupPath, "utf8");
    writeFileAtomic(entry.targetPath, restoredSexpr);
    this.pcbSexpr = restoredSexpr;

    return {
      restoredFrom: entry.backupPath,
      pcbSexpr: restoredSexpr,
    };
  }

  /**
   * Runs PCB DRC and Schematic ERC checks using `kicad-cli` when available,
   * falling back cleanly to ModelScript's built-in `runDRC` + `lintKiCadBoard`
   * (and `lintKiCadSchematic`) if `kicad-cli` is unavailable or fails.
   */
  public async runLocalChecks(): Promise<KiCadLocalChecksResult> {
    if (!this.pcbFile) {
      throw new Error("No .kicad_pcb file is loaded. Call openProject() first.");
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "modelscript-kicad-cli-"));
    try {
      const drcOutPath = path.join(tmpDir, "drc.json");
      let drcPayload: KiCadCliDrcPayload | null = null;
      let cliAvailable = false;

      try {
        const res = await this.execRunner(
          "kicad-cli",
          ["pcb", "drc", "--format", "json", "--output", drcOutPath, this.pcbFile],
          this.projectDir,
        );
        drcPayload = tryParseJsonFileOrStdout<KiCadCliDrcPayload>(drcOutPath, res.stdout);
        if (drcPayload && (res.exitCode === 0 || Array.isArray(drcPayload.violations))) {
          cliAvailable = true;
        }
      } catch {
        cliAvailable = false;
      }

      if (cliAvailable && drcPayload) {
        const diagnostics: KiCadLocalCheckDiagnostic[] = [];
        const addCliViolation = (source: "drc" | "erc", v: KiCadCliViolationEntry): void => {
          const severity = normalizeCliSeverity(v.severity);
          const firstPos = v.items?.find((it) => it.pos)?.pos;
          const affected = (v.items ?? [])
            .map((it) => it.description)
            .filter((d): d is string => typeof d === "string" && d.length > 0);
          const diag: KiCadLocalCheckDiagnostic = {
            source,
            code: v.type ?? (source === "drc" ? "kicad-drc" : "kicad-erc"),
            severity,
            message: v.description ?? v.type ?? "KiCad check violation",
          };
          if (firstPos && typeof firstPos.x === "number" && typeof firstPos.y === "number") {
            diag.position = { x: firstPos.x, y: firstPos.y };
          }
          if (affected.length > 0) {
            diag.affectedObjects = affected;
          }
          diagnostics.push(diag);
        };

        for (const v of drcPayload.violations ?? []) {
          addCliViolation("drc", v);
        }
        for (const v of drcPayload.unconnected_items ?? []) {
          addCliViolation("drc", { ...v, type: v.type ?? "unconnected_items" });
        }

        if (this.schFile) {
          const ercOutPath = path.join(tmpDir, "erc.json");
          try {
            const ercRes = await this.execRunner(
              "kicad-cli",
              ["sch", "erc", "--format", "json", "--output", ercOutPath, this.schFile],
              this.projectDir,
            );
            const ercPayload = tryParseJsonFileOrStdout<KiCadCliErcPayload>(ercOutPath, ercRes.stdout);
            if (ercPayload) {
              for (const sheet of ercPayload.sheets ?? []) {
                for (const v of sheet.violations ?? []) {
                  addCliViolation("erc", v);
                }
              }
            }
          } catch {
            // Optional schematic ERC failure should not discard valid PCB DRC results
          }
        }

        return {
          engine: "kicad-cli",
          drcErrors: diagnostics.filter((d) => d.severity === "error").length,
          warnings: diagnostics.filter((d) => d.severity === "warning").length,
          diagnostics,
        };
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Fallback: ModelScript built-in DRC + KiCad lints
    const currentPcb = fs.existsSync(this.pcbFile) ? fs.readFileSync(this.pcbFile, "utf8") : this.pcbSexpr;
    const board = parseKiCadBoard(currentPcb);

    let rules = DEFAULT_DESIGN_RULES;
    if (this.proFile && fs.existsSync(this.proFile)) {
      const pro = parseKiCadProject(fs.readFileSync(this.proFile, "utf8"));
      rules = kicadProjectToDesignRules(pro, DEFAULT_DESIGN_RULES);
    }

    const drc = runBuiltInBoardDrc(board, rules);
    const boardLints = lintKiCadBoard(board);

    const diagnostics: KiCadLocalCheckDiagnostic[] = [];
    for (const v of drc.violations) {
      diagnostics.push({
        source: "drc",
        code: v.rule,
        severity: v.severity,
        message: v.message,
        position: v.position,
        affectedObjects: v.affectedObjects,
      });
    }
    for (const d of boardLints) {
      diagnostics.push({
        source: "lint",
        code: d.code,
        severity: d.severity,
        message: d.message,
      });
    }

    if (this.schFile && fs.existsSync(this.schFile)) {
      const sch = parseKiCadSchematic(fs.readFileSync(this.schFile, "utf8"));
      for (const d of lintKiCadSchematic(sch)) {
        diagnostics.push({
          source: "erc",
          code: d.code,
          severity: d.severity,
          message: d.message,
        });
      }
    }

    return {
      engine: "modelscript-builtin",
      drcErrors: diagnostics.filter((d) => d.severity === "error").length,
      warnings: diagnostics.filter((d) => d.severity === "warning").length,
      diagnostics,
    };
  }

  /**
   * Exports Gerbers/Excellon, BOM CSV, Pick-and-Place CPL CSV, and ISO STEP AP214
   * 3D assembly files into `outDir ?? path.join(projectDir, "fab-output")`.
   */
  public exportLocalArtifacts(outDir?: string): KiCadExportedArtifacts {
    if (!this.pcbFile) {
      throw new Error("No .kicad_pcb file is loaded. Call openProject() first.");
    }

    const targetDir = outDir ? path.resolve(outDir) : path.join(this.projectDir, "fab-output");
    fs.mkdirSync(targetDir, { recursive: true });

    const currentPcb = fs.existsSync(this.pcbFile) ? fs.readFileSync(this.pcbFile, "utf8") : this.pcbSexpr;
    const board = parseKiCadBoard(currentPcb);
    const layout = kicadBoardToPcbLayout(board);
    const boardBaseName = path.basename(this.pcbFile, path.extname(this.pcbFile)) || "board";

    const writtenFiles: string[] = [];

    const manufacturingFiles = generateManufacturingFiles(layout);
    for (const mf of manufacturingFiles) {
      const outPath = path.join(targetDir, mf.filename);
      fs.writeFileSync(outPath, mf.content, "utf8");
      writtenFiles.push(outPath);
    }

    const bomCsv = formatKiCadBomCsv(extractKiCadBom(board));
    const bomPath = path.join(targetDir, `${boardBaseName}-bom.csv`);
    fs.writeFileSync(bomPath, bomCsv, "utf8");
    writtenFiles.push(bomPath);

    const posCsv = formatKiCadPosCsv(extractKiCadPos(board));
    const posPath = path.join(targetDir, `${boardBaseName}-cpl.csv`);
    fs.writeFileSync(posPath, posCsv, "utf8");
    writtenFiles.push(posPath);

    const stepText = exportPcbLayoutToStep(layout, { boardName: boardBaseName });
    const stepPath = path.join(targetDir, `${boardBaseName}.step`);
    fs.writeFileSync(stepPath, stepText, "utf8");
    writtenFiles.push(stepPath);

    return {
      outDir: targetDir,
      files: writtenFiles,
    };
  }
}

// ── KiCad 8/9/10 Desktop ActionPlugin Python Generator ──

function pyStringLiteral(value: string): string {
  return JSON.stringify(value);
}

/**
 * Generates a self-contained KiCad 8/9/10 `pcbnew.ActionPlugin` Python script
 * that posts the active board path to the ModelScript HTTP/MCP bridge, renders a
 * wxPython confirmation dialog summarizing the `KiCadDiffCard`, and applies
 * proposed PCB changes only on explicit user confirmation.
 */
export function generateKiCadActionPluginPy(options?: { serverUrl?: string; pluginName?: string }): string {
  const serverUrl = (options?.serverUrl ?? "http://127.0.0.1:8787").replace(/\/+$/, "");
  const pluginName = options?.pluginName ?? "ModelScript Sync";

  return `"""
ModelScript Native KiCad 8/9/10 ActionPlugin Bridge.

Drop this file into KiCad's scripting/plugins directory to enable one-click
diff staging, DRC review, and confirmed synchronization with ModelScript.
"""

import json
import os
import urllib.error
import urllib.request

import pcbnew
import wx


MODELSCRIPT_SERVER_URL = ${pyStringLiteral(serverUrl)}
MODELSCRIPT_PLUGIN_NAME = ${pyStringLiteral(pluginName)}


def _http_post_json(url, payload, timeout=15):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}


def _format_diff_card_summary(card):
    summary = card.get("summary") or {}
    lines = [
        f"Before Hash: {str(card.get('beforeHash', ''))[:12]}",
        f"After Hash:  {str(card.get('afterHash', ''))[:12]}",
        "",
        "Proposed Board Changes:",
        f"  Footprints: +{summary.get('addedFootprints', 0)} / -{summary.get('removedFootprints', 0)} / ~{summary.get('movedFootprints', 0)} moved",
        f"  Traces:     +{summary.get('addedTraces', 0)} / -{summary.get('removedTraces', 0)}",
        f"  Vias:       +{summary.get('addedVias', 0)} / -{summary.get('removedVias', 0)}",
        f"  Nets:       +{summary.get('addedNets', 0)} / -{summary.get('removedNets', 0)}",
    ]

    fp_changes = card.get("footprintChanges") or []
    if fp_changes:
        lines.append("")
        lines.append("Footprint Details:")
        for ch in fp_changes[:12]:
            lines.append(f"  - {ch.get('refDes', '?')}: {ch.get('kind', 'changed')}")
        if len(fp_changes) > 12:
            lines.append(f"  ... and {len(fp_changes) - 12} more")

    drc_delta = card.get("drcDelta")
    if isinstance(drc_delta, dict):
        lines.append("")
        lines.append(
            f"DRC Errors: {drc_delta.get('beforeErrors', 0)} -> {drc_delta.get('afterErrors', 0)} "
            f"(delta: {drc_delta.get('netDelta', 0):+d})"
        )

    return "\\n".join(lines)


class ModelScriptSyncPlugin(pcbnew.ActionPlugin):
    def defaults(self):
        self.name = MODELSCRIPT_PLUGIN_NAME
        self.category = "ModelScript ECAD"
        self.description = "Stage, review, and apply ModelScript KiCadDiffCard updates"
        self.show_toolbar_button = True

    def Run(self):
        board = pcbnew.GetBoard()
        if board is None:
            wx.MessageBox("No active PCB board is open in KiCad.", MODELSCRIPT_PLUGIN_NAME, wx.OK | wx.ICON_WARNING)
            return

        board_path = board.GetFileName()
        if not board_path or not os.path.isfile(board_path):
            wx.MessageBox(
                "Please save the .kicad_pcb file to disk before syncing with ModelScript.",
                MODELSCRIPT_PLUGIN_NAME,
                wx.OK | wx.ICON_WARNING,
            )
            return

        try:
            with open(board_path, "r", encoding="utf-8") as fh:
                before_sexpr = fh.read()
        except OSError as exc:
            wx.MessageBox(f"Failed to read board file:\\n{exc}", MODELSCRIPT_PLUGIN_NAME, wx.OK | wx.ICON_ERROR)
            return

        stage_url = f"{MODELSCRIPT_SERVER_URL}/api/kicad/stage-diff"
        try:
            response = _http_post_json(
                stage_url,
                {"boardPath": board_path, "pcbSexpr": before_sexpr},
            )
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            wx.MessageBox(
                f"Failed to reach ModelScript bridge at {stage_url}:\\n{exc}",
                MODELSCRIPT_PLUGIN_NAME,
                wx.OK | wx.ICON_ERROR,
            )
            return

        card = response.get("card") or {}
        proposed_sexpr = response.get("proposedSexpr")
        if not proposed_sexpr:
            wx.MessageBox("No changes proposed by ModelScript.", MODELSCRIPT_PLUGIN_NAME, wx.OK | wx.ICON_INFORMATION)
            return

        summary_text = _format_diff_card_summary(card)
        dlg = wx.MessageDialog(
            None,
            f"{summary_text}\\n\\nApply these changes to {os.path.basename(board_path)}?",
            f"{MODELSCRIPT_PLUGIN_NAME} — Review Diff Card",
            wx.YES_NO | wx.NO_DEFAULT | wx.ICON_QUESTION,
        )
        try:
            choice = dlg.ShowModal()
        finally:
            dlg.Destroy()

        if choice != wx.ID_YES:
            return

        apply_url = f"{MODELSCRIPT_SERVER_URL}/api/kicad/apply-diff"
        try:
            apply_resp = _http_post_json(
                apply_url,
                {
                    "boardPath": board_path,
                    "beforeHash": card.get("beforeHash"),
                    "afterHash": card.get("afterHash"),
                    "proposedSexpr": proposed_sexpr,
                },
            )
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            wx.MessageBox(
                f"Failed to apply changes via ModelScript bridge:\\n{exc}",
                MODELSCRIPT_PLUGIN_NAME,
                wx.OK | wx.ICON_ERROR,
            )
            return

        if apply_resp.get("applied"):
            pcbnew.LoadBoard(board_path)
            pcbnew.Refresh()
            backup_path = apply_resp.get("backupPath", "")
            msg = "Applied ModelScript changes and reloaded board."
            if backup_path:
                msg += f"\\nBackup saved at: {backup_path}"
            wx.MessageBox(msg, MODELSCRIPT_PLUGIN_NAME, wx.OK | wx.ICON_INFORMATION)
        else:
            wx.MessageBox(
                "ModelScript bridge did not confirm applying changes.",
                MODELSCRIPT_PLUGIN_NAME,
                wx.OK | wx.ICON_WARNING,
            )


ModelScriptSyncPlugin().register()
`;
}
