// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CAM Manufacturing Round-Trip Verifier.
 *
 * Verifies lossless manufacturing export and re-import across:
 *   1. RS-274X Gerber & Excellon NC drill (`generateManufacturingFiles` → `parseGerber` / `parseExcellon`)
 *   2. ODB++ v8.1 archive (`compileToODB` → `importOdbFromFiles`) + LVS equivalence
 *   3. IPC-2581C DPMX XML (`compileToIPC2581` → `parseIPC2581`) + LVS equivalence
 *   4. Cross-format ODB++ vs. IPC-2581 parity (`compareOdbAndIpc2581`) & bounding-box parity
 */

import { checkLvsNetlistEquivalence, type NetlistComponent as LvsNetlistComponent } from "./engine/lvs-and-routing.js";
import { parseExcellon, parseGerber } from "./gerber-import.js";
import {
  generateManufacturingFiles,
  type BoardOutline,
  type ManufacturingFile,
  type PCBLayout,
  type PadDefinition,
  type TraceSegment,
  type ViaDefinition,
} from "./gerber.js";
import { parseIPC2581 } from "./ipc2581-import.js";
import { compileToIPC2581, type IPC2581CompileOptions } from "./ipc2581.js";
import type { NetlistGraph } from "./netlist.js";
import { compareOdbAndIpc2581, importOdbFromFiles } from "./odb-import.js";
import { compileToODB, type ODBCompileOptions } from "./odb.js";

// ── Public Types ──

export interface CamRoundTripOptions {
  verifyGerber?: boolean | undefined;
  verifyOdb?: boolean | undefined;
  verifyIpc2581?: boolean | undefined;
  verifyCrossFormatParity?: boolean | undefined;
  bboxToleranceMm?: number | undefined;
  boardName?: string | undefined;
}

export interface CamDiscrepancy {
  stage: "gerber" | "excellon" | "odb" | "ipc2581" | "cross_format";
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface CamFormatCheckSummary {
  enabled: boolean;
  passed: boolean;
  lvsPassed?: boolean | undefined;
  padCount?: number | undefined;
  traceCount?: number | undefined;
  viaCount?: number | undefined;
  netCount?: number | undefined;
  discrepancies: CamDiscrepancy[];
}

export interface CamRoundTripReport {
  passed: boolean;
  gerber: {
    enabled: boolean;
    fileCount: number;
    passed: boolean;
    traceCount: number;
    padCount: number;
    drillCount: number;
    discrepancies: CamDiscrepancy[];
  };
  odb: CamFormatCheckSummary;
  ipc2581: CamFormatCheckSummary;
  crossFormatParity: {
    enabled: boolean;
    passed: boolean;
    discrepancies: CamDiscrepancy[];
  };
  discrepancies: CamDiscrepancy[];
}

// ── Internal Helpers ──

interface BBox2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface NormalizedLayoutView {
  traces: TraceSegment[];
  pads: PadDefinition[];
  vias: ViaDefinition[];
  outline: BoardOutline | null;
  netlist: NetlistGraph;
  negativePlaneLayers: string[];
}

const DEFAULT_BBOX_TOLERANCE_MM = 0.5;
const BASE_COPPER_LAYERS = new Set(["TopCopper", "BottomCopper", "InnerCopper1", "InnerCopper2"]);

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPassed(discrepancies: readonly CamDiscrepancy[]): boolean {
  return !discrepancies.some((d) => d.severity === "error");
}

function normalizeLayout(raw: PCBLayout | null | undefined): NormalizedLayoutView {
  const traces = Array.isArray(raw?.traces) ? raw.traces : [];
  const pads = Array.isArray(raw?.pads) ? raw.pads : [];
  const vias = Array.isArray(raw?.vias) ? raw.vias : [];
  const outline = raw?.outline ?? null;
  const rawNetlist = raw?.netlist;
  const netlist: NetlistGraph = {
    nets: Array.isArray(rawNetlist?.nets) ? rawNetlist.nets : [],
    components: Array.isArray(rawNetlist?.components) ? rawNetlist.components : [],
    totalPins: typeof rawNetlist?.totalPins === "number" ? rawNetlist.totalPins : 0,
    totalConnections: typeof rawNetlist?.totalConnections === "number" ? rawNetlist.totalConnections : 0,
  };
  const negativePlaneLayers = Array.isArray(raw?.negativePlaneLayers) ? raw.negativePlaneLayers : [];
  return { traces, pads, vias, outline, netlist, negativePlaneLayers };
}

function bboxFromPoints(points: readonly [number, number][]): BBox2D | null {
  if (points.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const pt of points) {
    if (!Array.isArray(pt) || pt.length < 2) return null;
    const x = pt[0];
    const y = pt[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }

  return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

function outlineBbox(outline: BoardOutline | null | undefined): BBox2D | null {
  if (!outline || !Array.isArray(outline.vertices) || outline.vertices.length < 3) {
    return null;
  }
  return bboxFromPoints(outline.vertices);
}

function featuresBbox(
  traces: readonly TraceSegment[],
  pads: readonly PadDefinition[],
  vias: readonly ViaDefinition[],
): BBox2D | null {
  const pts: [number, number][] = [];
  for (const t of traces) {
    if (Array.isArray(t?.start)) pts.push(t.start);
    if (Array.isArray(t?.end)) pts.push(t.end);
  }
  for (const p of pads) {
    if (Array.isArray(p?.center)) pts.push(p.center);
  }
  for (const v of vias) {
    if (Array.isArray(v?.center)) pts.push(v.center);
  }
  return bboxFromPoints(pts);
}

function maxBboxDelta(a: BBox2D, b: BBox2D): number {
  return Math.max(
    Math.abs(a.minX - b.minX),
    Math.abs(a.minY - b.minY),
    Math.abs(a.maxX - b.maxX),
    Math.abs(a.maxY - b.maxY),
  );
}

function formatBbox(b: BBox2D): string {
  return `[${b.minX.toFixed(3)}, ${b.minY.toFixed(3)}, ${b.maxX.toFixed(3)}, ${b.maxY.toFixed(3)}]`;
}

function checkBboxParity(
  stage: CamDiscrepancy["stage"],
  code: string,
  labelA: string,
  bboxA: BBox2D | null,
  labelB: string,
  bboxB: BBox2D | null,
  toleranceMm: number,
  discrepancies: CamDiscrepancy[],
): void {
  if (!bboxA && !bboxB) return;
  if (!bboxA || !bboxB) {
    discrepancies.push({
      stage,
      severity: "error",
      code,
      message: `Bounding box missing in ${!bboxA ? labelA : labelB} while present in ${bboxA ? labelA : labelB}.`,
    });
    return;
  }
  const delta = maxBboxDelta(bboxA, bboxB);
  if (delta > toleranceMm) {
    discrepancies.push({
      stage,
      severity: "error",
      code,
      message: `Bounding box mismatch between ${labelA} ${formatBbox(bboxA)} and ${labelB} ${formatBbox(bboxB)} (max delta ${delta.toFixed(4)} mm > ${toleranceMm} mm).`,
    });
  }
}

function toLvsComponents(graph: NetlistGraph): LvsNetlistComponent[] {
  const compNets = new Map<string, string[]>();
  for (const net of graph.nets) {
    for (const pin of net.pins) {
      let arr = compNets.get(pin.component);
      if (!arr) {
        arr = [];
        compNets.set(pin.component, arr);
      }
      arr.push(net.id);
    }
  }
  return graph.components.map((c) => {
    const fp = c.placement?.footprint;
    const kind = !fp || fp === "SMD" || fp === "SMD_DEFAULT" ? "SMD" : fp;
    return {
      id: c.name,
      kind,
      pins: [...(compNets.get(c.name) ?? [])].sort(),
    };
  });
}

// ── Stage 1: Gerber & Excellon Verification ──

function verifyGerberStage(
  layout: PCBLayout,
  norm: NormalizedLayoutView,
  bboxToleranceMm: number,
): CamRoundTripReport["gerber"] {
  const discrepancies: CamDiscrepancy[] = [];
  let files: ManufacturingFile[] = [];

  try {
    files = generateManufacturingFiles(layout);
  } catch (err) {
    discrepancies.push({
      stage: "gerber",
      severity: "error",
      code: "GERBER_EXPORT_FAILED",
      message: `Failed to generate Gerber/Excellon manufacturing files: ${formatError(err)}`,
    });
    return {
      enabled: true,
      fileCount: 0,
      passed: false,
      traceCount: 0,
      padCount: 0,
      drillCount: 0,
      discrepancies,
    };
  }

  const fileCount = files.length;
  if (fileCount === 0) {
    discrepancies.push({
      stage: "gerber",
      severity: "error",
      code: "GERBER_EMPTY_OUTPUT",
      message: "generateManufacturingFiles produced no manufacturing files.",
    });
  }

  const negSet = new Set(norm.negativePlaneLayers);
  const copperFiles = files.filter(
    (f) => f.filename.endsWith(".gbr") && (BASE_COPPER_LAYERS.has(f.layer) || negSet.has(f.layer)),
  );
  const hasCopperFeatures = norm.traces.length > 0 || norm.pads.length > 0 || norm.vias.length > 0;

  if (hasCopperFeatures && copperFiles.length === 0) {
    discrepancies.push({
      stage: "gerber",
      severity: "error",
      code: "GERBER_MISSING_COPPER",
      message: "Layout contains copper features (traces/pads/vias) but no copper Gerber files were generated.",
    });
  }

  const parsedTraces: TraceSegment[] = [];
  const parsedPads: PadDefinition[] = [];

  for (const file of copperFiles) {
    try {
      const parsed = parseGerber(file.content, file.layer);
      parsedTraces.push(...parsed.traces);
      parsedPads.push(...parsed.pads);
    } catch (err) {
      discrepancies.push({
        stage: "gerber",
        severity: "error",
        code: "GERBER_PARSE_FAILED",
        message: `Failed to parse copper Gerber '${file.filename}': ${formatError(err)}`,
      });
    }
  }

  const traceCount = parsedTraces.length;
  const padCount = parsedPads.length;

  if (traceCount !== norm.traces.length) {
    discrepancies.push({
      stage: "gerber",
      severity: "error",
      code: "GERBER_TRACE_COUNT_MISMATCH",
      message: `Gerber trace count mismatch: expected ${norm.traces.length}, parsed ${traceCount}.`,
    });
  }

  // `gerber.ts` flashes `layout.vias` on both TopCopper and BottomCopper when vias exist.
  const expectedViaFlashes = norm.vias.length > 0 ? norm.vias.length * 2 : 0;
  const expectedPadFlashes = norm.pads.length + expectedViaFlashes;
  if (padCount < norm.pads.length || padCount !== expectedPadFlashes) {
    discrepancies.push({
      stage: "gerber",
      severity: "error",
      code: "GERBER_PAD_COUNT_MISMATCH",
      message: `Gerber pad/via flash count mismatch: expected ${expectedPadFlashes} (${norm.pads.length} pads + ${expectedViaFlashes} via flashes), parsed ${padCount}.`,
    });
  }

  // Excellon drill parity
  const thruHolePads = norm.pads.filter((p) => p.drill > 0);
  const expectedDrillCount = norm.vias.length + thruHolePads.length;
  const drillFile = files.find((f) => f.layer === "Drill" || f.filename.endsWith(".xln"));
  let drillCount = 0;

  if (expectedDrillCount > 0 && !drillFile) {
    discrepancies.push({
      stage: "excellon",
      severity: "error",
      code: "EXCELLON_MISSING_DRILL_FILE",
      message: `Expected ${expectedDrillCount} drill hits (${norm.vias.length} vias + ${thruHolePads.length} thru-hole pads) but no Excellon drill file was generated.`,
    });
  } else if (drillFile) {
    try {
      const excellon = parseExcellon(drillFile.content);
      drillCount = excellon.holes.length;
      if (drillCount !== expectedDrillCount) {
        discrepancies.push({
          stage: "excellon",
          severity: "error",
          code: "EXCELLON_DRILL_COUNT_MISMATCH",
          message: `Excellon drill count mismatch: expected ${expectedDrillCount} (${norm.vias.length} vias + ${thruHolePads.length} thru-hole pads), parsed ${drillCount}.`,
        });
      }
    } catch (err) {
      discrepancies.push({
        stage: "excellon",
        severity: "error",
        code: "EXCELLON_PARSE_FAILED",
        message: `Failed to parse Excellon drill file '${drillFile.filename}': ${formatError(err)}`,
      });
    }
  }

  // Outline & bounding-box parity
  const expectedOutlineBbox = outlineBbox(norm.outline);
  const outlineFile = files.find((f) => f.layer === "BoardOutline" || f.filename === "BoardOutline.gbr");

  if (!expectedOutlineBbox) {
    discrepancies.push({
      stage: "gerber",
      severity: "error",
      code: "GERBER_MISSING_OUTLINE",
      message: "Layout is missing a valid board outline (at least 3 finite vertices required).",
    });
  } else if (!outlineFile) {
    discrepancies.push({
      stage: "gerber",
      severity: "error",
      code: "GERBER_MISSING_OUTLINE",
      message: "Layout has a board outline but BoardOutline.gbr was not generated.",
    });
  } else {
    try {
      const parsedOutline = parseGerber(outlineFile.content, "BoardOutline");
      const actualOutlineBbox = featuresBbox(parsedOutline.traces, parsedOutline.pads, []);
      checkBboxParity(
        "gerber",
        "GERBER_OUTLINE_BBOX_MISMATCH",
        "input outline",
        expectedOutlineBbox,
        "BoardOutline.gbr",
        actualOutlineBbox,
        bboxToleranceMm,
        discrepancies,
      );
    } catch (err) {
      discrepancies.push({
        stage: "gerber",
        severity: "error",
        code: "GERBER_OUTLINE_PARSE_FAILED",
        message: `Failed to parse BoardOutline.gbr: ${formatError(err)}`,
      });
    }
  }

  if (hasCopperFeatures) {
    const inputFeatBbox = featuresBbox(norm.traces, norm.pads, norm.vias);
    const parsedFeatBbox = featuresBbox(parsedTraces, parsedPads, []);
    checkBboxParity(
      "gerber",
      "GERBER_FEATURE_BBOX_MISMATCH",
      "input copper features",
      inputFeatBbox,
      "parsed copper Gerbers",
      parsedFeatBbox,
      bboxToleranceMm,
      discrepancies,
    );
  }

  return {
    enabled: true,
    fileCount,
    passed: isPassed(discrepancies),
    traceCount,
    padCount,
    drillCount,
    discrepancies,
  };
}

// ── Stage 2: ODB++ Verification ──

function verifyOdbStage(
  layout: PCBLayout,
  norm: NormalizedLayoutView,
  bboxToleranceMm: number,
  boardName?: string,
): { summary: CamFormatCheckSummary; importedLayout: PCBLayout | null } {
  const discrepancies: CamDiscrepancy[] = [];
  let importedLayout: PCBLayout | null = null;

  try {
    const odbOpts: ODBCompileOptions | undefined = boardName
      ? { jobName: boardName.toLowerCase().replace(/[^a-z0-9_-]/g, "_") || "cam_roundtrip" }
      : undefined;
    const archive = compileToODB(layout, odbOpts);
    const fileRecord: Record<string, string> =
      archive.files instanceof Map ? Object.fromEntries(archive.files) : archive.files;
    const odbResult = importOdbFromFiles(fileRecord);
    importedLayout = odbResult.layout;

    for (const w of odbResult.warnings) {
      discrepancies.push({
        stage: "odb",
        severity: "warning",
        code: "ODB_IMPORT_WARNING",
        message: w,
      });
    }
  } catch (err) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_ROUNDTRIP_FAILED",
      message: `ODB++ compile/re-import failed: ${formatError(err)}`,
    });
    return {
      summary: { enabled: true, passed: false, discrepancies },
      importedLayout: null,
    };
  }

  if (norm.netlist.components.length === 0) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_EMPTY_NETLIST",
      message: "Layout netlist has no components for ODB++ verification.",
    });
  }

  if (importedLayout.netlist.components.length !== norm.netlist.components.length) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_COMPONENT_COUNT_MISMATCH",
      message: `ODB++ component count mismatch: expected ${norm.netlist.components.length}, imported ${importedLayout.netlist.components.length}.`,
    });
  }

  if (importedLayout.netlist.nets.length !== norm.netlist.nets.length) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_NET_COUNT_MISMATCH",
      message: `ODB++ net count mismatch: expected ${norm.netlist.nets.length}, imported ${importedLayout.netlist.nets.length}.`,
    });
  }

  if (importedLayout.traces.length !== norm.traces.length) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_TRACE_COUNT_MISMATCH",
      message: `ODB++ trace count mismatch: expected ${norm.traces.length}, imported ${importedLayout.traces.length}.`,
    });
  }

  // `odb.ts` flashes vias onto `top_copper/features`, which `importOdbFromFiles` parses as `pads`.
  const expectedPadAndViaFlashes = norm.pads.length + norm.vias.length;
  const importedPadAndViaCount = importedLayout.pads.length + importedLayout.vias.length;
  if (importedPadAndViaCount !== expectedPadAndViaFlashes) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_PAD_COUNT_MISMATCH",
      message: `ODB++ pad/via flash count mismatch: expected ${expectedPadAndViaFlashes} (${norm.pads.length} pads + ${norm.vias.length} vias), imported ${importedPadAndViaCount}.`,
    });
  }

  // LVS Netlist Equivalence
  let lvsPassed = false;
  try {
    const lvs = checkLvsNetlistEquivalence(toLvsComponents(norm.netlist), toLvsComponents(importedLayout.netlist));
    lvsPassed = lvs.equivalent;
    if (!lvs.equivalent) {
      discrepancies.push({
        stage: "odb",
        severity: "error",
        code: "ODB_LVS_MISMATCH",
        message: `ODB++ LVS netlist equivalence check failed (expected ${lvs.schematicNodes} bipartite nodes, imported ${lvs.layoutNodes}).`,
      });
    }
  } catch (err) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_LVS_ERROR",
      message: `ODB++ LVS verification threw an error: ${formatError(err)}`,
    });
  }

  // Outline bbox parity
  const expectedOutlineBbox = outlineBbox(norm.outline);
  if (!expectedOutlineBbox) {
    discrepancies.push({
      stage: "odb",
      severity: "error",
      code: "ODB_MISSING_OUTLINE",
      message: "Layout is missing a valid board outline for ODB++ verification.",
    });
  } else {
    checkBboxParity(
      "odb",
      "ODB_OUTLINE_BBOX_MISMATCH",
      "input outline",
      expectedOutlineBbox,
      "ODB++ imported outline",
      outlineBbox(importedLayout.outline),
      bboxToleranceMm,
      discrepancies,
    );
  }

  return {
    summary: {
      enabled: true,
      passed: isPassed(discrepancies),
      lvsPassed,
      padCount: importedLayout.pads.length,
      traceCount: importedLayout.traces.length,
      viaCount: importedLayout.vias.length,
      netCount: importedLayout.netlist.nets.length,
      discrepancies,
    },
    importedLayout,
  };
}

// ── Stage 3: IPC-2581 Verification ──

function verifyIpc2581Stage(
  layout: PCBLayout,
  norm: NormalizedLayoutView,
  bboxToleranceMm: number,
  boardName?: string,
): { summary: CamFormatCheckSummary; importedLayout: PCBLayout | null } {
  const discrepancies: CamDiscrepancy[] = [];
  let importedLayout: PCBLayout | null = null;

  try {
    const ipcOpts: IPC2581CompileOptions | undefined = boardName ? { assemblyName: boardName } : undefined;
    const xml = compileToIPC2581(layout, ipcOpts);
    const ipcResult = parseIPC2581(xml);
    importedLayout = ipcResult.layout;

    for (const diag of ipcResult.diagnostics) {
      if (diag.severity === "error" || diag.severity === "warning") {
        discrepancies.push({
          stage: "ipc2581",
          severity: diag.severity,
          code: diag.code,
          message: diag.message,
        });
      }
    }
  } catch (err) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_ROUNDTRIP_FAILED",
      message: `IPC-2581 compile/re-import failed: ${formatError(err)}`,
    });
    return {
      summary: { enabled: true, passed: false, discrepancies },
      importedLayout: null,
    };
  }

  if (norm.netlist.components.length === 0) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_EMPTY_NETLIST",
      message: "Layout netlist has no components for IPC-2581 verification.",
    });
  }

  if (importedLayout.netlist.components.length !== norm.netlist.components.length) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_COMPONENT_COUNT_MISMATCH",
      message: `IPC-2581 component count mismatch: expected ${norm.netlist.components.length}, imported ${importedLayout.netlist.components.length}.`,
    });
  }

  if (importedLayout.netlist.nets.length !== norm.netlist.nets.length) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_NET_COUNT_MISMATCH",
      message: `IPC-2581 net count mismatch: expected ${norm.netlist.nets.length}, imported ${importedLayout.netlist.nets.length}.`,
    });
  }

  if (importedLayout.traces.length !== norm.traces.length) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_TRACE_COUNT_MISMATCH",
      message: `IPC-2581 trace count mismatch: expected ${norm.traces.length}, imported ${importedLayout.traces.length}.`,
    });
  }

  if (importedLayout.pads.length !== norm.pads.length) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_PAD_COUNT_MISMATCH",
      message: `IPC-2581 pad count mismatch: expected ${norm.pads.length}, imported ${importedLayout.pads.length}.`,
    });
  }

  if (importedLayout.vias.length !== norm.vias.length) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_VIA_COUNT_MISMATCH",
      message: `IPC-2581 via count mismatch: expected ${norm.vias.length}, imported ${importedLayout.vias.length}.`,
    });
  }

  // LVS Netlist Equivalence
  let lvsPassed = false;
  try {
    const lvs = checkLvsNetlistEquivalence(toLvsComponents(norm.netlist), toLvsComponents(importedLayout.netlist));
    lvsPassed = lvs.equivalent;
    if (!lvs.equivalent) {
      discrepancies.push({
        stage: "ipc2581",
        severity: "error",
        code: "IPC2581_LVS_MISMATCH",
        message: `IPC-2581 LVS netlist equivalence check failed (expected ${lvs.schematicNodes} bipartite nodes, imported ${lvs.layoutNodes}).`,
      });
    }
  } catch (err) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_LVS_ERROR",
      message: `IPC-2581 LVS verification threw an error: ${formatError(err)}`,
    });
  }

  // Outline bbox parity
  const expectedOutlineBbox = outlineBbox(norm.outline);
  if (!expectedOutlineBbox) {
    discrepancies.push({
      stage: "ipc2581",
      severity: "error",
      code: "IPC2581_MISSING_OUTLINE",
      message: "Layout is missing a valid board outline for IPC-2581 verification.",
    });
  } else {
    checkBboxParity(
      "ipc2581",
      "IPC2581_OUTLINE_BBOX_MISMATCH",
      "input outline",
      expectedOutlineBbox,
      "IPC-2581 imported outline",
      outlineBbox(importedLayout.outline),
      bboxToleranceMm,
      discrepancies,
    );
  }

  return {
    summary: {
      enabled: true,
      passed: isPassed(discrepancies),
      lvsPassed,
      padCount: importedLayout.pads.length,
      traceCount: importedLayout.traces.length,
      viaCount: importedLayout.vias.length,
      netCount: importedLayout.netlist.nets.length,
      discrepancies,
    },
    importedLayout,
  };
}

// ── Stage 4: Cross-Format Parity ──

function verifyCrossFormatStage(
  odbLayout: PCBLayout | null,
  ipcLayout: PCBLayout | null,
  bboxToleranceMm: number,
  odbEnabled: boolean,
  ipcEnabled: boolean,
): CamRoundTripReport["crossFormatParity"] {
  const discrepancies: CamDiscrepancy[] = [];

  if (!odbLayout || !ipcLayout) {
    if (!odbEnabled || !ipcEnabled) {
      discrepancies.push({
        stage: "cross_format",
        severity: "warning",
        code: "CROSS_FORMAT_REQUIRES_BOTH_FORMATS",
        message: "Cross-format parity skipped because both ODB++ and IPC-2581 must be enabled.",
      });
      return { enabled: true, passed: true, discrepancies };
    }
    discrepancies.push({
      stage: "cross_format",
      severity: "error",
      code: "CROSS_FORMAT_UPSTREAM_FAILED",
      message: "Cross-format parity could not run because ODB++ or IPC-2581 round-trip failed.",
    });
    return { enabled: true, passed: false, discrepancies };
  }

  try {
    const parity = compareOdbAndIpc2581(odbLayout, ipcLayout);
    for (const diff of parity.differences) {
      discrepancies.push({
        stage: "cross_format",
        severity: "error",
        code: "CROSS_FORMAT_PARITY_DIFF",
        message: diff,
      });
    }
  } catch (err) {
    discrepancies.push({
      stage: "cross_format",
      severity: "error",
      code: "CROSS_FORMAT_COMPARE_FAILED",
      message: `Cross-format ODB++/IPC-2581 comparison failed: ${formatError(err)}`,
    });
  }

  const odbTotalPadsAndVias = odbLayout.pads.length + odbLayout.vias.length;
  const ipcTotalPadsAndVias = ipcLayout.pads.length + ipcLayout.vias.length;
  if (odbTotalPadsAndVias !== ipcTotalPadsAndVias) {
    discrepancies.push({
      stage: "cross_format",
      severity: "error",
      code: "CROSS_FORMAT_PAD_VIA_MISMATCH",
      message: `Pad+via flash count mismatch between ODB++ (${odbTotalPadsAndVias}) and IPC-2581 (${ipcTotalPadsAndVias}).`,
    });
  }

  checkBboxParity(
    "cross_format",
    "CROSS_FORMAT_OUTLINE_BBOX_MISMATCH",
    "ODB++ outline",
    outlineBbox(odbLayout.outline),
    "IPC-2581 outline",
    outlineBbox(ipcLayout.outline),
    bboxToleranceMm,
    discrepancies,
  );

  checkBboxParity(
    "cross_format",
    "CROSS_FORMAT_FEATURE_BBOX_MISMATCH",
    "ODB++ features",
    featuresBbox(odbLayout.traces, odbLayout.pads, odbLayout.vias),
    "IPC-2581 features",
    featuresBbox(ipcLayout.traces, ipcLayout.pads, ipcLayout.vias),
    bboxToleranceMm,
    discrepancies,
  );

  return {
    enabled: true,
    passed: isPassed(discrepancies),
    discrepancies,
  };
}

// ── Public Entry Point ──

/**
 * Verifies round-trip manufacturing fidelity of a `PCBLayout` across Gerber/Excellon,
 * ODB++, and IPC-2581, plus cross-format parity and LVS netlist equivalence.
 */
export function verifyCamRoundTrip(layout: PCBLayout, options?: CamRoundTripOptions): CamRoundTripReport {
  const verifyGerber = options?.verifyGerber ?? true;
  const verifyOdb = options?.verifyOdb ?? true;
  const verifyIpc2581 = options?.verifyIpc2581 ?? true;
  const verifyCrossFormatParity = options?.verifyCrossFormatParity ?? true;
  const bboxToleranceMm =
    options?.bboxToleranceMm !== undefined && Number.isFinite(options.bboxToleranceMm) && options.bboxToleranceMm >= 0
      ? options.bboxToleranceMm
      : DEFAULT_BBOX_TOLERANCE_MM;
  const boardName = options?.boardName;

  const norm = normalizeLayout(layout);

  const gerber: CamRoundTripReport["gerber"] = verifyGerber
    ? verifyGerberStage(layout, norm, bboxToleranceMm)
    : {
        enabled: false,
        fileCount: 0,
        passed: true,
        traceCount: 0,
        padCount: 0,
        drillCount: 0,
        discrepancies: [],
      };

  const odbStage = verifyOdb
    ? verifyOdbStage(layout, norm, bboxToleranceMm, boardName)
    : {
        summary: { enabled: false, passed: true, discrepancies: [] },
        importedLayout: null,
      };

  const ipcStage = verifyIpc2581
    ? verifyIpc2581Stage(layout, norm, bboxToleranceMm, boardName)
    : {
        summary: { enabled: false, passed: true, discrepancies: [] },
        importedLayout: null,
      };

  const crossFormatParity: CamRoundTripReport["crossFormatParity"] = verifyCrossFormatParity
    ? verifyCrossFormatStage(
        odbStage.importedLayout,
        ipcStage.importedLayout,
        bboxToleranceMm,
        verifyOdb,
        verifyIpc2581,
      )
    : {
        enabled: false,
        passed: true,
        discrepancies: [],
      };

  const discrepancies: CamDiscrepancy[] = [
    ...gerber.discrepancies,
    ...odbStage.summary.discrepancies,
    ...ipcStage.summary.discrepancies,
    ...crossFormatParity.discrepancies,
  ];

  return {
    passed: isPassed(discrepancies),
    gerber,
    odb: odbStage.summary,
    ipc2581: ipcStage.summary,
    crossFormatParity,
    discrepancies,
  };
}
