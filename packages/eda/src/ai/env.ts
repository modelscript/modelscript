// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiDiagnostic, GdsiiStructure } from "@modelscript/gdsii";
import { DEFAULT_CLEANROOM_LIBERTY, type LibertyCell, type LibertyLibrary } from "../formats/liberty.js";
import { extractRoutedSpefDesign, type SpefDesign } from "../formats/spef.js";
import { TileIncrementalDrcEngine } from "../incremental/incremental-drc-3d.js";
import {
  TapeoutIncrementalSession,
  type TapeoutExecutionMode,
  type TapeoutSessionPdkData,
  type TapeoutSessionResult,
  type TapeoutSessionRunOptions,
} from "../incremental/tapeout-session.js";
import type { PdkFootprintCell, PdkTrackFootprints } from "../pdk/binary-codecs.js";
import { BUILTIN_PDK_MANIFESTS, type PdkManifest, type PdkTrackManifest } from "../pdk/manifest.js";
import { routePlacedDesign, type RoutingResult } from "../pnr/cts-route.js";
import {
  getPlacedPinPosition,
  placeGateNetlist,
  type PlacedCellInstance,
  type PlacementResult,
} from "../pnr/floorplan-place.js";
import { CLEANROOM_STDCELLS, ROW_HEIGHT_DB, SITE_WIDTH_DB, type StdCellMacro } from "../pnr/stdcells.js";
import { SKY130A_ROUTING_GDS_LAYER_MAP, assembleTapeoutFromPlacement, type TapeoutResult } from "../pnr/tapeout.js";
import { runElectroThermalDieAnalysis, type ElectroThermalResult } from "../signoff/electro-thermal.js";
import type { AffineStaResult } from "../sta/affine-sta.js";
import { IncrementalStaSession } from "../sta/incremental-sta.js";
import type { MappedGateNetlist, StdCellKind } from "../synth/synthesize.js";
import { getRtlBenchmark } from "./benchmarks.js";

export type ChipPlacerMode = "force" | "electrostatic" | "auto";
export type ChipTechProfile = "modern" | "classic" | "vintage-nmos";

export type ChipAction =
  | { type: "set_utilization"; value: number }
  | { type: "set_aspect_ratio"; value: number }
  | { type: "set_placer_mode"; mode: ChipPlacerMode }
  | { type: "set_clock_period"; ns: number }
  | { type: "set_tech_profile"; profile: ChipTechProfile }
  | { type: "move_cell"; cellIndex: number; dxSites: number; dyRows: number }
  | { type: "swap_cells"; cellA: number; cellB: number }
  | { type: "noop" };

export interface ChipHypergraphObservation {
  numNodes: number;
  numEdges: number;
  nodeFeatures: Float32Array;
  nodeFeatureShape: [number, number];
  nodeFeatureNames: readonly string[];
  edgeIndex: Int32Array;
  edgeIndexShape: [2, number];
  cellNames: string[];
  cellTypes: string[];
}

export interface ChipTimingSummary {
  wnsNs: number;
  tnsNs: number;
  failingEndpoints: number;
  criticalPathDelayNs: number;
  estimatedPowerMw: number;
  maxFreqMHz: number;
  clockPeriodNs: number;
  cpprCreditNs: number;
}

export interface ChipPpaMetrics {
  wirelengthDb: number;
  wirelengthUm: number;
  hpwlUm: number;
  dieAreaUm2: number;
  coreAreaUm2: number;
  cellAreaUm2: number;
  utilization: number;
  viaCount: number;
  drcErrors: number;
  lvsEquivalent: boolean;
  fallbackNets: number;
  shortCount: number;
  gateCount: number;
  logicDepth: number;
  maxTempC: number;
}

export interface ChipDesignConfigSnapshot {
  moduleName: string;
  pdkId: string;
  trackId: string;
  cornerId: string;
  utilization: number;
  aspectRatio: number;
  placerMode: ChipPlacerMode;
  techProfile: ChipTechProfile;
  clockPeriodNs: number;
}

export interface ChipObservation {
  step: number;
  hypergraph: ChipHypergraphObservation;
  placementMatrix: Float32Array;
  placementMatrixDb: Float32Array;
  placementShape: [number, 4];
  gridResolution: number;
  congestionHeatmap: Float32Array;
  drcHeatmap: Float32Array;
  thermalHeatmap: Float32Array;
  heatmapShape: [number, number];
  timing: ChipTimingSummary;
  ppa: ChipPpaMetrics;
  config: ChipDesignConfigSnapshot;
}

export interface ChipOracleContext {
  step: number;
  moduleName: string;
  gdsBytes: Uint8Array;
  netlist: MappedGateNetlist;
  placement: PlacementResult;
  routing: RoutingResult;
  sta: AffineStaResult;
  ppa: ChipPpaMetrics;
  timing: ChipTimingSummary;
}

export interface ChipOracleResult {
  tier: "magic-drc" | "klayout-drc" | "netgen-lvs" | "opensta" | "full-signoff" | string;
  magicDrcErrors?: number | undefined;
  klayoutDrcErrors?: number | undefined;
  netgenLvsEquivalent?: boolean | undefined;
  openStaWnsNs?: number | undefined;
  openStaTnsNs?: number | undefined;
  notes?: string | undefined;
}

export type ChipOracleHook = (ctx: ChipOracleContext) => Promise<ChipOracleResult> | ChipOracleResult;

export interface ChipRewardWeights {
  wirelength: number;
  area: number;
  timing: number;
  power: number;
  drcPenalty: number;
  lvsPenalty: number;
  fallbackPenalty: number;
  shortPenalty: number;
  timingViolationPenalty: number;
  clockRelaxPenalty: number;
}

export interface ChipRewardBreakdown {
  total: number;
  rawPpa: number;
  maskedPpa: number;
  wirelengthTerm: number;
  areaTerm: number;
  timingTerm: number;
  powerTerm: number;
  drcPenalty: number;
  lvsPenalty: number;
  fallbackPenalty: number;
  shortPenalty: number;
  oraclePenalty: number;
  antiHackingMasked: boolean;
  signoffClean: boolean;
}

export interface ChipStepInfo {
  step: number;
  actionType: ChipAction["type"];
  executionMode: TapeoutExecutionMode | "manual-eco";
  elapsedMs: number;
  invalidAction?: boolean | undefined;
  invalidActionReason?: string | undefined;
  overlapCount: number;
  lecEquivalent: boolean | null;
  oracle?: ChipOracleResult | null | undefined;
  episodeReturn: number;
}

export interface ChipStepResult {
  observation: ChipObservation;
  reward: number;
  rewardBreakdown: ChipRewardBreakdown;
  done: boolean;
  info: ChipStepInfo;
}

export interface ChipDesignEnvOptions {
  gridResolution?: number | undefined;
  maxSteps?: number | undefined;
  rewardWeights?: Partial<ChipRewardWeights> | undefined;
  oracleHook?: ChipOracleHook | undefined;
  /** Eliminate wall-clock routing time-budget nondeterminism & skip 3D scene mesh build (default: true). */
  deterministic?: boolean | undefined;
}

export interface ChipDesignResetSpec {
  rtlSource?: string | undefined;
  benchmarkId?: string | undefined;
  language?: "verilog" | "vhdl" | undefined;
  extraSources?: readonly string[] | undefined;
  topModule?: string | undefined;
  placerMode?: ChipPlacerMode | undefined;
  utilization?: number | undefined;
  aspectRatio?: number | undefined;
  techProfile?: ChipTechProfile | undefined;
  inferPla?: boolean | undefined;
  padlessMacro?: boolean | undefined;
  clockPeriodNs?: number | undefined;
  verifyLec?: boolean | undefined;
  pdkId?: string | undefined;
  pdkData?: TapeoutSessionPdkData | undefined;
  defines?: Record<string, string> | undefined;
  includeFiles?: Record<string, string> | undefined;
  gridResolution?: number | undefined;
  maxSteps?: number | undefined;
  oracleHook?: ChipOracleHook | undefined;
  forceColdRebuild?: boolean | undefined;
  deterministic?: boolean | undefined;
}

const DEFAULT_REWARD_WEIGHTS: ChipRewardWeights = {
  wirelength: 1.5,
  area: 1.0,
  timing: 1.5,
  power: 0.5,
  drcPenalty: 2.0,
  lvsPenalty: 10.0,
  fallbackPenalty: 1.5,
  shortPenalty: 0,
  timingViolationPenalty: 1.0,
  clockRelaxPenalty: 0.5,
};

const NODE_FEATURE_NAMES = [
  "cellKindNorm",
  "widthNorm",
  "heightNorm",
  "areaNorm",
  "faninNorm",
  "fanoutNorm",
  "isSequential",
  "isCritical",
  "xNorm",
  "yNorm",
] as const;

const CELL_KIND_INDEX: Record<string, number> = {
  TIELO: 1,
  TIEHI: 2,
  INV_X1: 3,
  INV_X2: 4,
  BUF_X1: 5,
  BUF_X2: 6,
  BUF_X4: 7,
  AND2_X1: 8,
  NAND2_X1: 9,
  OR2_X1: 10,
  NOR2_X1: 11,
  AND3_X1: 12,
  NAND3_X1: 13,
  OR3_X1: 14,
  NOR3_X1: 15,
  XOR2_X1: 16,
  XNOR2_X1: 17,
  MUX2_X1: 18,
  AOI21_X1: 19,
  OAI21_X1: 20,
  DFF_X1: 21,
  DFFR_X1: 22,
  SRAM_1RW: 23,
  PLA_ROM: 24,
};

const cachedPdkDataMap = new Map<string, TapeoutSessionPdkData>();

function scaleNldmTable(table: { index1: number[]; index2: number[]; values: number[][] } | undefined, scale: number) {
  if (!table) return undefined;
  return {
    index1: [...table.index1],
    index2: [...table.index2],
    values: table.values.map((row) => row.map((v) => Number((v * scale).toFixed(5)))),
  };
}

/**
 * Builds deterministic in-memory `TapeoutSessionPdkData` for any built-in PDK manifest
 * (`"cleanroom-180"`, `"sky130A"`, `"gf180mcuD"`, `"ihp-sg13g2"`).
 */
export function buildPdkSessionData(pdkId: string, trackId?: string, cornerId?: string): TapeoutSessionPdkData {
  const manifest: PdkManifest | undefined = BUILTIN_PDK_MANIFESTS[pdkId];
  if (!manifest) {
    throw new Error(`Unknown PDK '${pdkId}'. Available PDKs: ${Object.keys(BUILTIN_PDK_MANIFESTS).join(", ")}.`);
  }
  const track = (trackId ? manifest.tracks.find((t) => t.id === trackId) : undefined) ?? manifest.tracks[0];
  if (!track) {
    throw new Error(`PDK '${pdkId}' does not declare any tracks.`);
  }
  const corner = (cornerId ? track.corners.find((c) => c.id === cornerId) : undefined) ?? track.corners[0];
  if (!corner) {
    throw new Error(`Track '${track.id}' in PDK '${pdkId}' does not declare any corners.`);
  }

  const cacheKey = `${manifest.id}::${track.id}::${corner.id}`;
  const cached = cachedPdkDataMap.get(cacheKey);
  if (cached) return cached;

  const fpCells: Record<string, PdkFootprintCell> = {};
  const streamedMacros: Record<string, GdsiiStructure> = {};
  const heightScale = track.rowHeightDb / ROW_HEIGHT_DB;
  const widthScale = track.siteWidthDb / SITE_WIDTH_DB;

  for (const [canonKey, macro] of Object.entries(CLEANROOM_STDCELLS)) {
    const mapped = track.stdCellMap[canonKey as StdCellKind | "FILL_X1" | "IO_PAD"];
    const foundryName = mapped?.foundryCell ?? canonKey;
    const isStdRow = macro.heightDb === ROW_HEIGHT_DB;
    const wDb = isStdRow
      ? Math.max(track.siteWidthDb, Math.round(macro.widthDb / SITE_WIDTH_DB) * track.siteWidthDb)
      : Math.round(macro.widthDb * widthScale);
    const hDb = isStdRow ? track.rowHeightDb : Math.round(macro.heightDb * heightScale);

    const pins: PdkFootprintCell["pins"] = {};
    for (const [canonPin, pinInfo] of Object.entries(macro.pins)) {
      const foundryPin = mapped?.pinMap?.[canonPin] ?? canonPin;
      const sx = Math.max(
        track.siteWidthDb,
        Math.min(wDb - track.siteWidthDb, Math.round(pinInfo.xDb / SITE_WIDTH_DB) * track.siteWidthDb),
      );
      const sy = isStdRow
        ? Math.max(
            track.siteWidthDb,
            Math.min(
              hDb - track.siteWidthDb,
              Math.round((pinInfo.yDb * heightScale) / track.siteWidthDb) * track.siteWidthDb,
            ),
          )
        : Math.round(pinInfo.yDb * heightScale);
      const pinObj = { xDb: sx, yDb: sy, layer: pinInfo.layer };
      pins[canonPin] = pinObj;
      pins[foundryPin] = pinObj;
    }

    fpCells[foundryName] = {
      name: foundryName,
      widthDb: wDb,
      heightDb: hDb,
      areaUm2: Number((wDb * track.dbUnitToUm * (hDb * track.dbUnitToUm)).toFixed(4)),
      pins,
    };

    if (isStdRow) {
      const rect = (layer: number, x0: number, y0: number, x1: number, y1: number) => ({
        kind: "boundary" as const,
        layer,
        datatype: 0,
        xy: [
          { x: x0, y: y0 },
          { x: x1, y: y0 },
          { x: x1, y: y1 },
          { x: x0, y: y1 },
          { x: x0, y: y0 },
        ],
      });
      const halfH = Math.round(hDb * 0.5);
      const elems = [rect(1, 0, halfH, wDb, hDb), rect(5, 0, hDb - 160, wDb, hDb), rect(5, 0, 0, wDb, 160)];
      if (wDb >= track.siteWidthDb * 2) {
        elems.push(rect(2, 160, halfH + 220, wDb - 160, hDb - 460));
        elems.push(rect(2, 160, 460, wDb - 160, halfH - 220));
      }
      const seenPinCoords = new Set<string>();
      for (const canonPin of Object.keys(macro.pins)) {
        const p = pins[canonPin]!;
        const coordKey = `${p.xDb},${p.yDb},${p.layer}`;
        if (seenPinCoords.has(coordKey)) continue;
        seenPinCoords.add(coordKey);
        elems.push(rect(4, p.xDb - 90, p.yDb - 90, p.xDb + 90, p.yDb + 90));
        elems.push(rect(5, p.xDb - 120, p.yDb - 120, p.xDb + 120, p.yDb + 120));
        if (p.layer === 7) {
          elems.push(rect(6, p.xDb - 100, p.yDb - 100, p.xDb + 100, p.yDb + 100));
          elems.push(rect(7, p.xDb - 120, p.yDb - 120, p.xDb + 120, p.yDb + 120));
        }
      }
      streamedMacros[foundryName] = { name: foundryName, elements: elems };
    } else {
      streamedMacros[foundryName] = {
        ...macro.structure,
        name: foundryName,
      };
    }
  }

  const footprints: PdkTrackFootprints = {
    siteWidthDb: track.siteWidthDb,
    rowHeightDb: track.rowHeightDb,
    dbUnitToUm: track.dbUnitToUm,
    cells: fpCells,
  };

  // Scale delay heuristically by process node & corner voltage
  const nodeFactor = manifest.nodeNm / 180;
  const voltFactor = 1.8 / Math.max(0.8, corner.voltageV);
  const processFactor = corner.process === "ff" ? 0.82 : corner.process === "ss" ? 1.28 : 1.0;
  const delayScale = Number((nodeFactor * Math.sqrt(voltFactor) * processFactor).toFixed(4));

  const libCells: Record<string, LibertyCell> = {};
  for (const [canonKey, libCell] of Object.entries(DEFAULT_CLEANROOM_LIBERTY.cells)) {
    const mapped = track.stdCellMap[canonKey as StdCellKind | "FILL_X1" | "IO_PAD"];
    const foundryName = mapped?.foundryCell ?? canonKey;
    const pins: LibertyCell["pins"] = {};
    for (const [pName, pInfo] of Object.entries(libCell.pins)) {
      const fPin = mapped?.pinMap?.[pName] ?? pName;
      const scaledPin = {
        ...pInfo,
        name: fPin,
        timings: pInfo.timings.map((t) => ({
          ...t,
          relatedPin: mapped?.pinMap?.[t.relatedPin] ?? t.relatedPin,
          cellRise: scaleNldmTable(t.cellRise, delayScale),
          cellFall: scaleNldmTable(t.cellFall, delayScale),
          riseTransition: scaleNldmTable(t.riseTransition, delayScale),
          fallTransition: scaleNldmTable(t.fallTransition, delayScale),
          setupRising: scaleNldmTable(t.setupRising, delayScale),
          holdRising: scaleNldmTable(t.holdRising, delayScale),
        })),
      };
      pins[fPin] = scaledPin;
    }
    libCells[foundryName] = {
      ...libCell,
      name: foundryName,
      areaUm2: Number((libCell.areaUm2 * widthScale * heightScale).toFixed(4)),
      pins,
    };
  }

  const streamedLib: LibertyLibrary = {
    ...DEFAULT_CLEANROOM_LIBERTY,
    name: `${manifest.id}_${track.id}_${corner.id}`,
    nominalVoltageV: corner.voltageV,
    nominalTempC: corner.tempC,
    cells: libCells,
  };

  const pdkData: TapeoutSessionPdkData = {
    pdkId: manifest.id,
    trackId: track.id,
    cornerId: corner.id,
    footprints,
    track,
    streamedLib,
    streamedMacros,
  };
  cachedPdkDataMap.set(cacheKey, pdkData);
  return pdkData;
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function isPromiseLike(val: unknown): val is PromiseLike<unknown> {
  return (
    val !== null &&
    (typeof val === "object" || typeof val === "function") &&
    typeof (val as { then?: unknown }).then === "function"
  );
}

function computePlacementHpwlUm(placement: PlacementResult): number {
  const netBounds = new Map<string, { minX: number; maxX: number; minY: number; maxY: number }>();
  const addPt = (net: string, x: number, y: number) => {
    const b = netBounds.get(net);
    if (!b) {
      netBounds.set(net, { minX: x, maxX: x, minY: y, maxY: y });
    } else {
      if (x < b.minX) b.minX = x;
      if (x > b.maxX) b.maxX = x;
      if (y < b.minY) b.minY = y;
      if (y > b.maxY) b.maxY = y;
    }
  };
  for (const io of placement.ioPins) addPt(io.name, io.xDb, io.yDb);
  for (const pc of placement.cells) {
    for (const [pin, net] of Object.entries(pc.inputs)) {
      const pos = getPlacedPinPosition(pc, pin);
      addPt(net, pos.xDb, pos.yDb);
    }
    for (const [pin, net] of Object.entries(pc.outputs)) {
      const pos = getPlacedPinPosition(pc, pin);
      addPt(net, pos.xDb, pos.yDb);
    }
  }
  let hpwlDb = 0;
  for (const b of netBounds.values()) {
    hpwlDb += b.maxX - b.minX + (b.maxY - b.minY);
  }
  return Number((hpwlDb * 1e-3).toFixed(2));
}

function countPlacementOverlaps(placement: PlacementResult): number {
  const rowHeightDb = placement.rowHeightDb ?? ROW_HEIGHT_DB;
  const rows: Array<Array<{ x0: number; x1: number }>> = Array.from({ length: placement.numRows }, () => []);
  for (const c of placement.cells) {
    const x0 = c.xDb;
    const x1 = c.xDb + c.macro.widthDb;
    const macroRows = Math.max(1, Math.ceil(c.macro.heightDb / rowHeightDb));
    for (let dr = 0; dr < macroRows; dr++) {
      const r = c.rowIndex + dr;
      if (r >= 0 && r < placement.numRows) {
        rows[r]!.push({ x0, x1 });
      }
    }
  }
  let overlaps = 0;
  for (const bucket of rows) {
    if (bucket.length <= 1) continue;
    bucket.sort((a, b) => a.x0 - b.x0);
    let maxEnd = bucket[0]!.x1;
    for (let i = 1; i < bucket.length; i++) {
      if (bucket[i]!.x0 < maxEnd) {
        overlaps += 1;
      }
      if (bucket[i]!.x1 > maxEnd) {
        maxEnd = bucket[i]!.x1;
      }
    }
  }
  return overlaps;
}

function buildRowOccupancyAndLegalize(
  cells: PlacedCellInstance[],
  placement: PlacementResult,
  targetRows: ReadonlySet<number>,
  preferredIdx?: number,
): boolean {
  const siteWidthDb = placement.siteWidthDb ?? SITE_WIDTH_DB;
  const rowHeightDb = placement.rowHeightDb ?? ROW_HEIGHT_DB;
  const coreX0Db = placement.coreX0Db;
  const coreY0Db = placement.coreY0Db;
  const coreWidthDb = placement.coreWidthDb;
  const numRows = placement.numRows;

  for (const r of targetRows) {
    if (r < 0 || r >= numRows) return false;
    // Collect fixed intervals on row r (multi-row macros, tapCells, routing channels)
    const fixed: Array<{ x0: number; x1: number }> = [];
    for (const c of cells) {
      if (c.macro.heightDb > rowHeightDb) {
        const span = Math.max(1, Math.ceil(c.macro.heightDb / rowHeightDb));
        if (r >= c.rowIndex && r < c.rowIndex + span) {
          fixed.push({
            x0: Math.max(coreX0Db, c.xDb - siteWidthDb),
            x1: Math.min(coreX0Db + coreWidthDb, c.xDb + c.macro.widthDb + siteWidthDb),
          });
        }
      }
    }
    if (placement.tapCells) {
      const rowReflect = r % 2 === 1;
      const expectedY = rowReflect ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
      for (const tap of placement.tapCells) {
        if (tap.yDb === expectedY) {
          fixed.push({ x0: tap.xDb, x1: tap.xDb + siteWidthDb });
        }
      }
    }
    if (placement.routingChannels) {
      const ry0 = coreY0Db + r * rowHeightDb;
      const ry1 = ry0 + rowHeightDb;
      for (const ch of placement.routingChannels) {
        if (ch.y0Db < ry1 && ch.y1Db > ry0) {
          fixed.push({ x0: ch.x0Db, x1: ch.x1Db });
        }
      }
    }
    fixed.sort((a, b) => a.x0 - b.x0);

    // Build free segments in row r
    const freeSegs: Array<{ x0: number; x1: number }> = [];
    let cur = coreX0Db;
    const coreEnd = coreX0Db + coreWidthDb;
    for (const f of fixed) {
      if (f.x0 > cur) freeSegs.push({ x0: cur, x1: Math.min(coreEnd, f.x0) });
      if (f.x1 > cur) cur = f.x1;
    }
    if (cur < coreEnd) freeSegs.push({ x0: cur, x1: coreEnd });

    const rowIndices: number[] = [];
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      if (c.macro.heightDb <= rowHeightDb && c.rowIndex === r) {
        rowIndices.push(i);
      }
    }
    rowIndices.sort((a, b) => {
      const dx = cells[a]!.xDb - cells[b]!.xDb;
      if (dx !== 0) return dx;
      if (a === preferredIdx) return -1;
      if (b === preferredIdx) return 1;
      return a - b;
    });

    const reflectX = r % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;

    // Total remaining width to ensure packable
    let remW = 0;
    for (const idx of rowIndices) remW += cells[idx]!.macro.widthDb;
    let totalFreeW = 0;
    for (const seg of freeSegs) totalFreeW += Math.max(0, seg.x1 - seg.x0);
    if (remW > totalFreeW) return false;

    let segIdx = 0;
    let xCursor = freeSegs.length > 0 ? freeSegs[0]!.x0 : coreX0Db;

    for (let k = 0; k < rowIndices.length; k++) {
      const idx = rowIndices[k]!;
      const cell = cells[idx]!;
      const w = cell.macro.widthDb;
      remW -= w;

      while (segIdx < freeSegs.length) {
        const seg = freeSegs[segIdx]!;
        if (xCursor < seg.x0) xCursor = seg.x0;
        const snappedTarget = coreX0Db + Math.max(0, Math.round((cell.xDb - coreX0Db) / siteWidthDb)) * siteWidthDb;
        if (xCursor + w <= seg.x1) {
          let remSegFree = seg.x1 - w;
          // Leave room if we are in the final segment or compact right
          let remTailInSeg = 0;
          for (let m = k + 1; m < rowIndices.length; m++) {
            const nw = cells[rowIndices[m]!]!.macro.widthDb;
            if (remTailInSeg + nw <= seg.x1 - seg.x0) remTailInSeg += nw;
          }
          // Check remaining free space in subsequent segments
          let laterFree = 0;
          for (let s = segIdx + 1; s < freeSegs.length; s++) {
            laterFree += Math.max(0, freeSegs[s]!.x1 - freeSegs[s]!.x0);
          }
          const mustFitHere = Math.max(0, remW - laterFree);
          remSegFree = Math.max(xCursor, seg.x1 - w - mustFitHere);
          const placedX = Math.max(xCursor, Math.min(remSegFree, snappedTarget));
          cells[idx] = {
            ...cell,
            xDb: placedX,
            yDb: rowYDb,
            rowIndex: r,
            reflectX,
          };
          xCursor = placedX + w;
          break;
        }
        segIdx += 1;
        if (segIdx < freeSegs.length) {
          xCursor = freeSegs[segIdx]!.x0;
        }
      }
      if (segIdx >= freeSegs.length) return false;
    }
  }
  return true;
}

function recomputeFillers(
  cells: readonly PlacedCellInstance[],
  placement: PlacementResult,
): Array<{ xDb: number; yDb: number; reflectX: boolean }> {
  const siteWidthDb = placement.siteWidthDb ?? SITE_WIDTH_DB;
  const rowHeightDb = placement.rowHeightDb ?? ROW_HEIGHT_DB;
  const coreX0Db = placement.coreX0Db;
  const coreY0Db = placement.coreY0Db;
  const coreWidthDb = placement.coreWidthDb;
  const numRows = placement.numRows;
  const sitesPerRow = Math.max(1, Math.floor(coreWidthDb / siteWidthDb));
  const fillerW = siteWidthDb;

  const occ = new Uint8Array(numRows * sitesPerRow);
  for (const c of cells) {
    const macroRows = Math.max(1, Math.ceil(c.macro.heightDb / rowHeightDb));
    const s0 = Math.max(0, Math.floor((c.xDb - coreX0Db) / siteWidthDb));
    const s1 = Math.min(sitesPerRow, Math.ceil((c.xDb + c.macro.widthDb - coreX0Db) / siteWidthDb));
    const haloLo = macroRows > 1 ? Math.max(0, s0 - 1) : s0;
    const haloHi = macroRows > 1 ? Math.min(sitesPerRow, s1 + 1) : s1;
    for (let dr = 0; dr < macroRows; dr++) {
      const r = c.rowIndex + dr;
      if (r < 0 || r >= numRows) continue;
      const base = r * sitesPerRow;
      for (let s = haloLo; s < haloHi; s++) occ[base + s] = 1;
    }
  }
  if (placement.tapCells) {
    for (const tap of placement.tapCells) {
      const r = Math.max(
        0,
        Math.min(numRows - 1, Math.floor((tap.yDb - coreY0Db - (tap.reflectX ? rowHeightDb : 0)) / rowHeightDb)),
      );
      const s = Math.max(0, Math.min(sitesPerRow - 1, Math.round((tap.xDb - coreX0Db) / siteWidthDb)));
      occ[r * sitesPerRow + s] = 1;
    }
  }
  if (placement.routingChannels) {
    for (const ch of placement.routingChannels) {
      const r0 = Math.max(0, Math.floor((ch.y0Db - coreY0Db) / rowHeightDb));
      const r1 = Math.min(numRows - 1, Math.ceil((ch.y1Db - coreY0Db) / rowHeightDb) - 1);
      const s0 = Math.max(0, Math.floor((ch.x0Db - coreX0Db) / siteWidthDb));
      const s1 = Math.min(sitesPerRow, Math.ceil((ch.x1Db - coreX0Db) / siteWidthDb));
      for (let r = r0; r <= r1; r++) {
        const base = r * sitesPerRow;
        for (let s = s0; s < s1; s++) occ[base + s] = 1;
      }
    }
  }

  const fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }> = [];
  for (let r = 0; r < numRows; r++) {
    const reflectX = r % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
    const base = r * sitesPerRow;
    for (let s = 0; s < sitesPerRow; s++) {
      if (occ[base + s] === 0) {
        fillers.push({ xDb: coreX0Db + s * fillerW, yDb: rowYDb, reflectX });
      }
    }
  }
  return fillers;
}

function applyMoveCell(
  placement: PlacementResult,
  cellIndex: number,
  dxSites: number,
  dyRows: number,
): { placement: PlacementResult; valid: boolean; reason?: string } {
  const n = placement.cells.length;
  if (!Number.isInteger(cellIndex) || cellIndex < 0 || cellIndex >= n) {
    return { placement, valid: false, reason: `cellIndex ${cellIndex} out of range [0, ${n - 1}]` };
  }
  const orig = placement.cells[cellIndex]!;
  const rowHeightDb = placement.rowHeightDb ?? ROW_HEIGHT_DB;
  const siteWidthDb = placement.siteWidthDb ?? SITE_WIDTH_DB;
  if (orig.macro.heightDb > rowHeightDb) {
    return { placement, valid: false, reason: "cannot-move-multirow-macro" };
  }
  const targetRow = Math.max(0, Math.min(placement.numRows - 1, orig.rowIndex + Math.trunc(dyRows)));
  const minX = placement.coreX0Db;
  const maxX = Math.max(minX, placement.coreX0Db + placement.coreWidthDb - orig.macro.widthDb);
  const rawX = orig.xDb + Math.trunc(dxSites) * siteWidthDb;
  const targetX = Math.max(
    minX,
    Math.min(maxX, placement.coreX0Db + Math.round((rawX - placement.coreX0Db) / siteWidthDb) * siteWidthDb),
  );
  if (targetRow === orig.rowIndex && targetX === orig.xDb) {
    return { placement, valid: true };
  }

  const nextCells = placement.cells.slice();
  const reflectX = targetRow % 2 === 1;
  const rowYDb = reflectX
    ? placement.coreY0Db + (targetRow + 1) * rowHeightDb
    : placement.coreY0Db + targetRow * rowHeightDb;
  nextCells[cellIndex] = {
    ...orig,
    xDb: targetX,
    yDb: rowYDb,
    rowIndex: targetRow,
    reflectX,
  };

  const affectedRows = new Set<number>([orig.rowIndex, targetRow]);
  const ok = buildRowOccupancyAndLegalize(nextCells, placement, affectedRows, cellIndex);
  if (!ok) {
    return { placement, valid: false, reason: "target-row-capacity-exceeded" };
  }
  const fillers = recomputeFillers(nextCells, placement);
  const nextPlacement: PlacementResult = {
    ...placement,
    cells: nextCells,
    fillers,
    hpwlUm: 0,
  };
  nextPlacement.hpwlUm = computePlacementHpwlUm(nextPlacement);
  return { placement: nextPlacement, valid: true };
}

function applySwapCells(
  placement: PlacementResult,
  cellA: number,
  cellB: number,
): { placement: PlacementResult; valid: boolean; reason?: string } {
  const n = placement.cells.length;
  if (!Number.isInteger(cellA) || cellA < 0 || cellA >= n || !Number.isInteger(cellB) || cellB < 0 || cellB >= n) {
    return { placement, valid: false, reason: `cell indices (${cellA}, ${cellB}) out of range [0, ${n - 1}]` };
  }
  if (cellA === cellB) {
    return { placement, valid: true };
  }
  const a = placement.cells[cellA]!;
  const b = placement.cells[cellB]!;
  const rowHeightDb = placement.rowHeightDb ?? ROW_HEIGHT_DB;
  if (a.macro.heightDb > rowHeightDb || b.macro.heightDb > rowHeightDb) {
    return { placement, valid: false, reason: "cannot-swap-multirow-macro" };
  }

  const nextCells = placement.cells.slice();
  const maxXA = Math.max(placement.coreX0Db, placement.coreX0Db + placement.coreWidthDb - a.macro.widthDb);
  const maxXB = Math.max(placement.coreX0Db, placement.coreX0Db + placement.coreWidthDb - b.macro.widthDb);

  nextCells[cellA] = {
    ...a,
    xDb: Math.min(maxXA, b.xDb),
    yDb: b.yDb,
    rowIndex: b.rowIndex,
    reflectX: b.reflectX,
  };
  nextCells[cellB] = {
    ...b,
    xDb: Math.min(maxXB, a.xDb),
    yDb: a.yDb,
    rowIndex: a.rowIndex,
    reflectX: a.reflectX,
  };

  const affectedRows = new Set<number>([a.rowIndex, b.rowIndex]);
  const ok = buildRowOccupancyAndLegalize(nextCells, placement, affectedRows);
  if (!ok) {
    return { placement, valid: false, reason: "swap-row-capacity-exceeded" };
  }
  const fillers = recomputeFillers(nextCells, placement);
  const nextPlacement: PlacementResult = {
    ...placement,
    cells: nextCells,
    fillers,
    hpwlUm: 0,
  };
  nextPlacement.hpwlUm = computePlacementHpwlUm(nextPlacement);
  return { placement: nextPlacement, valid: true };
}

function buildObservation(
  step: number,
  tapeout: TapeoutResult,
  sta: AffineStaResult,
  thermal: ElectroThermalResult,
  gridResolution: number,
  config: ChipDesignConfigSnapshot,
): ChipObservation {
  const { netlist, placement, routing } = tapeout;
  const cells = placement.cells;
  const numNodes = cells.length;

  const cellIndexById = new Map<string, number>();
  const cellNames = new Array<string>(numNodes);
  const cellTypes = new Array<string>(numNodes);
  for (let i = 0; i < numNodes; i++) {
    const c = cells[i]!;
    cellIndexById.set(c.id, i);
    cellNames[i] = c.id;
    cellTypes[i] = c.cellType;
  }

  const criticalSet = new Set<string>(sta.criticalPathCells);
  const faninCounts = new Int32Array(numNodes);
  const fanoutCounts = new Int32Array(numNodes);

  // Build driver -> sinks hypergraph and flatten to PyG-style directed COO edgeIndex [2, E]
  const driverByNet = new Map<string, number>();
  const sinksByNet = new Map<string, number[]>();
  for (let i = 0; i < numNodes; i++) {
    const c = cells[i]!;
    for (const outNet of Object.values(c.outputs)) {
      driverByNet.set(outNet, i);
    }
    for (const inNet of Object.values(c.inputs)) {
      faninCounts[i] = faninCounts[i]! + 1;
      let list = sinksByNet.get(inNet);
      if (!list) {
        list = [];
        sinksByNet.set(inNet, list);
      }
      list.push(i);
    }
  }

  const srcList: number[] = [];
  const dstList: number[] = [];
  for (const [netName, driverIdx] of driverByNet) {
    const sinks = sinksByNet.get(netName);
    if (!sinks) continue;
    for (let k = 0; k < sinks.length; k++) {
      const sinkIdx = sinks[k]!;
      if (sinkIdx === driverIdx) continue;
      srcList.push(driverIdx);
      dstList.push(sinkIdx);
      fanoutCounts[driverIdx] = fanoutCounts[driverIdx]! + 1;
    }
  }

  const numEdges = srcList.length;
  const edgeIndex = new Int32Array(numEdges * 2);
  for (let e = 0; e < numEdges; e++) {
    edgeIndex[e] = srcList[e]!;
    edgeIndex[numEdges + e] = dstList[e]!;
  }

  const featDim = NODE_FEATURE_NAMES.length;
  const nodeFeatures = new Float32Array(numNodes * featDim);
  const placementMatrix = new Float32Array(numNodes * 4);
  const placementMatrixDb = new Float32Array(numNodes * 4);

  const coreW = Math.max(1, placement.coreWidthDb);
  const coreH = Math.max(1, placement.coreHeightDb);
  const dieAreaUm2 = Number((placement.dieWidthDb * 1e-3 * (placement.dieHeightDb * 1e-3)).toFixed(4));
  const coreAreaUm2 = Number((coreW * 1e-3 * (coreH * 1e-3)).toFixed(4));
  const maxKindIdx = 24;

  for (let i = 0; i < numNodes; i++) {
    const c = cells[i]!;
    const yBottomDb = c.reflectX ? c.yDb - c.macro.heightDb : c.yDb;
    const xNorm = (c.xDb - placement.coreX0Db) / coreW;
    const yNorm = (yBottomDb - placement.coreY0Db) / coreH;
    const wNorm = c.macro.widthDb / coreW;
    const hNorm = c.macro.heightDb / coreH;

    const pBase = i * 4;
    placementMatrix[pBase] = xNorm;
    placementMatrix[pBase + 1] = yNorm;
    placementMatrix[pBase + 2] = wNorm;
    placementMatrix[pBase + 3] = hNorm;

    placementMatrixDb[pBase] = c.xDb;
    placementMatrixDb[pBase + 1] = yBottomDb;
    placementMatrixDb[pBase + 2] = c.macro.widthDb;
    placementMatrixDb[pBase + 3] = c.macro.heightDb;

    const isSeq = c.cellType === "DFF_X1" || c.cellType === "DFFR_X1" ? 1 : 0;
    const isCrit = criticalSet.has(c.id) ? 1 : 0;
    const kindNorm = (CELL_KIND_INDEX[c.cellType] ?? 0) / maxKindIdx;
    const areaNorm = c.macro.areaUm2 / Math.max(1e-3, dieAreaUm2);

    const fBase = i * featDim;
    nodeFeatures[fBase] = kindNorm;
    nodeFeatures[fBase + 1] = wNorm;
    nodeFeatures[fBase + 2] = hNorm;
    nodeFeatures[fBase + 3] = areaNorm;
    nodeFeatures[fBase + 4] = Math.min(1, faninCounts[i]! / 8);
    nodeFeatures[fBase + 5] = Math.min(1, fanoutCounts[i]! / 16);
    nodeFeatures[fBase + 6] = isSeq;
    nodeFeatures[fBase + 7] = isCrit;
    nodeFeatures[fBase + 8] = xNorm;
    nodeFeatures[fBase + 9] = yNorm;
  }

  // Routing congestion heatmap
  const R = gridResolution;
  const congestionHeatmap = new Float32Array(R * R);
  const drcHeatmap = new Float32Array(R * R);
  const thermalHeatmap = new Float32Array(R * R);

  const dieW = Math.max(1, placement.dieWidthDb);
  const dieH = Math.max(1, placement.dieHeightDb);
  const tileW = dieW / R;
  const tileH = dieH / R;
  const trackPitchDb = placement.siteWidthDb ?? SITE_WIDTH_DB;
  const tileCap = Math.max(1, (((tileW + tileH) * 0.5) / trackPitchDb) * 4);

  const clampGrid = (v: number) => Math.max(0, Math.min(R - 1, v));

  for (const wire of routing.wires) {
    const pts = wire.points;
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1]!;
      const p1 = pts[i]!;
      const gx0 = clampGrid(Math.floor((p0.x / dieW) * R));
      const gy0 = clampGrid(Math.floor((p0.y / dieH) * R));
      const gx1 = clampGrid(Math.floor((p1.x / dieW) * R));
      const gy1 = clampGrid(Math.floor((p1.y / dieH) * R));
      const minGx = Math.min(gx0, gx1);
      const maxGx = Math.max(gx0, gx1);
      const minGy = Math.min(gy0, gy1);
      const maxGy = Math.max(gy0, gy1);
      const span = Math.max(1, (maxGx - minGx + 1) * (maxGy - minGy + 1));
      const segLenTracks = (Math.abs(p1.x - p0.x) + Math.abs(p1.y - p0.y)) / trackPitchDb;
      const contrib = Math.max(0.15, segLenTracks / span) / tileCap;
      for (let gy = minGy; gy <= maxGy; gy++) {
        for (let gx = minGx; gx <= maxGx; gx++) {
          congestionHeatmap[gy * R + gx] = congestionHeatmap[gy * R + gx]! + contrib;
        }
      }
    }
  }
  for (const via of routing.vias) {
    const gx = clampGrid(Math.floor((via.xDb / dieW) * R));
    const gy = clampGrid(Math.floor((via.yDb / dieH) * R));
    congestionHeatmap[gy * R + gx] = congestionHeatmap[gy * R + gx]! + 0.2 / tileCap;
  }

  // DRC & short heatmap
  const errorDiags = tapeout.drcDiagnostics.filter((d) => d.severity === "error");
  if (errorDiags.length > 0) {
    const cellsByMacro = new Map<string, PlacedCellInstance[]>();
    for (const c of cells) {
      let arr = cellsByMacro.get(c.macro.name);
      if (!arr) {
        arr = [];
        cellsByMacro.set(c.macro.name, arr);
      }
      arr.push(c);
    }
    for (const diag of errorDiags) {
      const matched = diag.structureName ? cellsByMacro.get(diag.structureName) : undefined;
      if (matched && matched.length > 0) {
        for (const c of matched) {
          const gx = clampGrid(Math.floor((c.xDb / dieW) * R));
          const gy = clampGrid(Math.floor((c.yDb / dieH) * R));
          drcHeatmap[gy * R + gx] = drcHeatmap[gy * R + gx]! + 1;
        }
      } else {
        const perTile = 1 / (R * R);
        for (let k = 0; k < drcHeatmap.length; k++) {
          drcHeatmap[k] = drcHeatmap[k]! + perTile;
        }
      }
    }
  }
  // Resample thermal grid to R x R
  const tNx = thermal.gridNx;
  const tNy = thermal.gridNy;
  if (tNx === R && tNy === R) {
    for (let i = 0; i < R * R; i++) {
      thermalHeatmap[i] = thermal.tempGridC[i]!;
    }
  } else {
    for (let y = 0; y < R; y++) {
      const sy = Math.min(tNy - 1, Math.floor((y / R) * tNy));
      for (let x = 0; x < R; x++) {
        const sx = Math.min(tNx - 1, Math.floor((x / R) * tNx));
        thermalHeatmap[y * R + x] = thermal.tempGridC[sy * tNx + sx]!;
      }
    }
  }

  // Timing summary
  let failingEndpoints = 0;
  for (const ep of sta.endpointSlacks) {
    if (ep.setupSlackMinNs < 0) failingEndpoints += 1;
  }
  const criticalPathDelayNs =
    sta.endpointSlacks.length > 0 ? Number(Math.max(0, sta.clockPeriodNs - sta.wnsNs).toFixed(4)) : 0;

  let wirelengthDb = 0;
  for (let wi = 0; wi < routing.wires.length; wi++) {
    const pts = routing.wires[wi]!.points;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      wirelengthDb += Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    }
  }

  const overlaps = countPlacementOverlaps(placement);
  const lecOk = tapeout.lec !== null ? tapeout.lec.equivalent : false;
  const lvsEquivalent = lecOk && overlaps === 0;
  const drcErrors = errorDiags.length + overlaps;

  return {
    step,
    hypergraph: {
      numNodes,
      numEdges,
      nodeFeatures,
      nodeFeatureShape: [numNodes, featDim],
      nodeFeatureNames: NODE_FEATURE_NAMES,
      edgeIndex,
      edgeIndexShape: [2, numEdges],
      cellNames,
      cellTypes,
    },
    placementMatrix,
    placementMatrixDb,
    placementShape: [numNodes, 4],
    gridResolution: R,
    congestionHeatmap,
    drcHeatmap,
    thermalHeatmap,
    heatmapShape: [R, R],
    timing: {
      wnsNs: sta.wnsNs,
      tnsNs: sta.tnsNs,
      failingEndpoints,
      criticalPathDelayNs,
      estimatedPowerMw: thermal.totalPowerMw,
      maxFreqMHz: sta.maxFreqMHz,
      clockPeriodNs: sta.clockPeriodNs,
      cpprCreditNs: sta.cpprCreditNs,
    },
    ppa: {
      wirelengthDb,
      wirelengthUm: routing.totalWirelengthUm,
      hpwlUm: placement.hpwlUm,
      dieAreaUm2,
      coreAreaUm2,
      cellAreaUm2: netlist.cellAreaUm2,
      utilization: placement.utilization,
      viaCount: routing.viaCount,
      drcErrors,
      lvsEquivalent,
      fallbackNets: routing.fallbackNetCount,
      shortCount: routing.shortCount,
      gateCount: netlist.gateCount,
      logicDepth: netlist.logicDepth,
      maxTempC: thermal.maxTempC,
    },
    config,
  };
}

function cloneObservation(obs: ChipObservation): ChipObservation {
  return {
    step: obs.step,
    hypergraph: {
      numNodes: obs.hypergraph.numNodes,
      numEdges: obs.hypergraph.numEdges,
      nodeFeatures: new Float32Array(obs.hypergraph.nodeFeatures),
      nodeFeatureShape: [obs.hypergraph.nodeFeatureShape[0], obs.hypergraph.nodeFeatureShape[1]],
      nodeFeatureNames: obs.hypergraph.nodeFeatureNames,
      edgeIndex: new Int32Array(obs.hypergraph.edgeIndex),
      edgeIndexShape: [2, obs.hypergraph.edgeIndexShape[1]],
      cellNames: [...obs.hypergraph.cellNames],
      cellTypes: [...obs.hypergraph.cellTypes],
    },
    placementMatrix: new Float32Array(obs.placementMatrix),
    placementMatrixDb: new Float32Array(obs.placementMatrixDb),
    placementShape: [obs.placementShape[0], 4],
    gridResolution: obs.gridResolution,
    congestionHeatmap: new Float32Array(obs.congestionHeatmap),
    drcHeatmap: new Float32Array(obs.drcHeatmap),
    thermalHeatmap: new Float32Array(obs.thermalHeatmap),
    heatmapShape: [obs.heatmapShape[0], obs.heatmapShape[1]],
    timing: { ...obs.timing },
    ppa: { ...obs.ppa },
    config: { ...obs.config },
  };
}

interface EnvCheckpointSnapshot {
  runOptions: TapeoutSessionRunOptions;
  tapeout: TapeoutResult;
  sta: AffineStaResult;
  thermal: ElectroThermalResult;
  spef: SpefDesign | null;
  observation: ChipObservation;
  baselineObs: ChipObservation;
  prevObs: ChipObservation;
  stepCount: number;
  episodeReturn: number;
  hasManualPlacementEdits: boolean;
  lastExecutionMode: TapeoutExecutionMode | "manual-eco";
  lastElapsedMs: number;
  lastOracle: ChipOracleResult | null;
}

/**
 * Gym-style Reinforcement Learning environment over `TapeoutIncrementalSession`
 * exposing netlist hypergraphs, placement matrices, routing/DRC/thermal heatmaps,
 * timing slack summaries, checkpoint/restore for tree search (MCTS), and an
 * anti-reward-hacking PPA reward with optional external Magic/KLayout/Netgen/OpenSTA oracle verification.
 */
export class ChipDesignEnv {
  private readonly session = new TapeoutIncrementalSession();
  private readonly manualTileDrc = new TileIncrementalDrcEngine();
  private readonly manualSta = new IncrementalStaSession();
  private readonly checkpoints = new Map<string, EnvCheckpointSnapshot>();
  private nextCheckpointNum = 1;
  private disposed = false;

  private gridResolution: number;
  private maxSteps: number;
  private deterministic: boolean;
  private readonly rewardWeights: ChipRewardWeights;
  private oracleHook: ChipOracleHook | undefined;

  private runOptions: TapeoutSessionRunOptions | null = null;
  private currentTapeout: TapeoutResult | null = null;
  private currentSta: AffineStaResult | null = null;
  private currentThermal: ElectroThermalResult | null = null;
  private currentSpef: SpefDesign | null = null;
  private currentObs: ChipObservation | null = null;
  private baselineObs: ChipObservation | null = null;
  private prevObs: ChipObservation | null = null;

  private stepCount = 0;
  private episodeReturn = 0;
  private hasManualPlacementEdits = false;
  private lastExecutionMode: TapeoutExecutionMode | "manual-eco" = "cold-pnr";
  private lastElapsedMs = 0;
  private lastOracle: ChipOracleResult | null = null;

  constructor(options?: ChipDesignEnvOptions) {
    this.gridResolution = Math.max(4, Math.min(64, Math.floor(options?.gridResolution ?? 16)));
    this.maxSteps = Math.max(1, Math.floor(options?.maxSteps ?? 32));
    this.deterministic = options?.deterministic !== false;
    this.rewardWeights = { ...DEFAULT_REWARD_WEIGHTS, ...(options?.rewardWeights ?? {}) };
    this.oracleHook = options?.oracleHook;
  }

  private ensureActive(): void {
    if (this.disposed) {
      throw new Error("ChipDesignEnv has been disposed.");
    }
    if (!this.currentObs || !this.currentTapeout || !this.currentSta || !this.currentThermal || !this.runOptions) {
      throw new Error(
        "ChipDesignEnv has not been reset. Call reset(spec) before step(), checkpoint(), or getObservation().",
      );
    }
  }

  private makeConfigSnapshot(opts: TapeoutSessionRunOptions): ChipDesignConfigSnapshot {
    return {
      moduleName: this.currentTapeout?.moduleName ?? opts.topModule ?? "TOP",
      pdkId: opts.pdkData?.pdkId ?? "cleanroom-180",
      trackId: opts.pdkData?.trackId ?? "cleanroom_sc_180",
      cornerId: opts.pdkData?.cornerId ?? "tt_1p80v_25c",
      utilization: opts.utilization ?? 0.65,
      aspectRatio: opts.aspectRatio ?? 1.0,
      placerMode: opts.placerMode ?? "auto",
      techProfile: opts.techProfile ?? "modern",
      clockPeriodNs: opts.clockPeriodNs ?? 2.5,
    };
  }

  private prepareReset(spec: ChipDesignResetSpec): TapeoutSessionRunOptions {
    if (this.disposed) {
      throw new Error("ChipDesignEnv has been disposed.");
    }
    if (spec.gridResolution !== undefined) {
      this.gridResolution = Math.max(4, Math.min(64, Math.floor(spec.gridResolution)));
    }
    if (spec.maxSteps !== undefined) {
      this.maxSteps = Math.max(1, Math.floor(spec.maxSteps));
    }
    if (spec.deterministic !== undefined) {
      this.deterministic = spec.deterministic;
    }
    if (spec.oracleHook !== undefined) {
      this.oracleHook = spec.oracleHook;
    }

    const benchmark = spec.benchmarkId ? getRtlBenchmark(spec.benchmarkId) : undefined;
    const rtlSource = spec.rtlSource ?? benchmark?.rtlSource;
    if (!rtlSource) {
      throw new Error("ChipDesignEnv.reset(spec) requires either 'rtlSource' or 'benchmarkId'.");
    }

    let pdkData = spec.pdkData;
    if (!pdkData && spec.pdkId && spec.pdkId !== "cleanroom-180") {
      pdkData = buildPdkSessionData(spec.pdkId);
    }

    const runOpts: TapeoutSessionRunOptions = {
      rtlSource,
      language: spec.language ?? "verilog",
      extraSources: spec.extraSources ?? benchmark?.extraSources,
      topModule: spec.topModule ?? benchmark?.topModule,
      placerMode: spec.placerMode ?? "auto",
      utilization: Math.min(0.9, Math.max(0.2, spec.utilization ?? 0.65)),
      aspectRatio: Math.max(0.4, Math.min(2.5, spec.aspectRatio ?? 1.0)),
      techProfile: spec.techProfile ?? "modern",
      inferPla: spec.inferPla,
      padlessMacro: spec.padlessMacro ?? false,
      clockPeriodNs: spec.clockPeriodNs ?? benchmark?.defaultClockPeriodNs ?? 2.5,
      verifyLec: spec.verifyLec ?? true,
      includeThermal: true,
      includeCriticalPath: false,
      maxPolygons: 2048,
      pdkData,
      defines: spec.defines,
      includeFiles: spec.includeFiles,
      forceColdRebuild: spec.forceColdRebuild,
    };

    const res: TapeoutSessionResult = this.session.run(runOpts);
    this.runOptions = { ...runOpts, forceColdRebuild: false };
    this.currentTapeout = res.tapeout;
    this.currentSta = res.sta;
    this.currentThermal = res.thermal;
    this.currentSpef = null;
    this.stepCount = 0;
    this.episodeReturn = 0;
    this.hasManualPlacementEdits = false;
    this.lastExecutionMode = res.stats.lastMode;
    this.lastElapsedMs = res.stats.elapsedMs;
    this.lastOracle = null;

    this.manualTileDrc.reset();
    this.manualSta.reset();

    if (this.deterministic && res.tapeout.routing.shortCount > 0) {
      // Re-run routing without wall-clock ripup budget cutoff so initial state is 100% deterministic
      this.evaluatePlacementDirect(res.tapeout.placement, false, "cold-pnr");
      this.hasManualPlacementEdits = false;
    }

    const obs = buildObservation(
      0,
      this.currentTapeout,
      this.currentSta,
      this.currentThermal,
      this.gridResolution,
      this.makeConfigSnapshot(this.runOptions),
    );
    this.currentObs = obs;
    this.baselineObs = cloneObservation(obs);
    this.prevObs = cloneObservation(obs);
    return this.runOptions;
  }

  /**
   * Resets the environment on an RTL design / benchmark and returns the initial `ChipObservation`.
   */
  public reset(spec: ChipDesignResetSpec): ChipObservation {
    this.prepareReset(spec);
    if (this.oracleHook) {
      const maybe = this.oracleHook(this.buildOracleContext());
      if (!isPromiseLike(maybe)) {
        this.lastOracle = maybe;
      }
    }
    return cloneObservation(this.currentObs!);
  }

  /**
   * Async variant of `reset(spec)` that also awaits an async `oracleHook` on step 0 if provided.
   */
  public async resetAsync(spec: ChipDesignResetSpec): Promise<ChipObservation> {
    this.prepareReset(spec);
    if (this.oracleHook) {
      this.lastOracle = await this.oracleHook(this.buildOracleContext());
    }
    return cloneObservation(this.currentObs!);
  }

  private buildOracleContext(): ChipOracleContext {
    this.ensureActive();
    return {
      step: this.stepCount,
      moduleName: this.currentTapeout!.moduleName,
      gdsBytes: this.currentTapeout!.gdsBytes,
      netlist: this.currentTapeout!.netlist,
      placement: this.currentTapeout!.placement,
      routing: this.currentTapeout!.routing,
      sta: this.currentSta!,
      ppa: this.currentObs!.ppa,
      timing: this.currentObs!.timing,
    };
  }

  private resolvePdkExecutionContext(opts: TapeoutSessionRunOptions): {
    cellMacrosByCanon?: Record<string, StdCellMacro> | undefined;
    cellMacrosByFoundry?: Record<string, StdCellMacro> | undefined;
    fillerName?: string | undefined;
    ioPadName?: string | undefined;
    dbUnitInMeters?: number | undefined;
    siteWidthDb: number;
    rowHeightDb: number;
    tapCellName?: string | undefined;
    liberty?: LibertyLibrary | undefined;
    isSky130: boolean;
    useSky130DrcHalos: boolean;
  } {
    const pdkData = opts.pdkData;
    const isSky130 = pdkData?.pdkId === "sky130A";
    const footprints = pdkData?.footprints;
    const track: PdkTrackManifest | undefined = pdkData?.track;
    const streamedMacros = pdkData?.streamedMacros;
    const streamedLib = pdkData?.streamedLib;

    let cellMacrosByCanon: Record<string, StdCellMacro> | undefined;
    let cellMacrosByFoundry: Record<string, StdCellMacro> | undefined;
    let fillerName: string | undefined;
    let ioPadName: string | undefined;
    let dbUnitInMeters: number | undefined;

    if (footprints && track) {
      cellMacrosByCanon = {};
      cellMacrosByFoundry = {};
      for (const [canonKey, cleanMacro] of Object.entries(CLEANROOM_STDCELLS)) {
        const mapped = track.stdCellMap[canonKey as StdCellKind | "FILL_X1" | "IO_PAD"];
        const foundryName = mapped?.foundryCell ?? canonKey;
        const fp = footprints.cells[foundryName] ?? footprints.cells[canonKey];
        if (!fp) {
          cellMacrosByCanon[canonKey] = cleanMacro;
          cellMacrosByFoundry[cleanMacro.name] = cleanMacro;
          continue;
        }
        const pins: StdCellMacro["pins"] = { ...fp.pins };
        if (mapped?.pinMap) {
          for (const [canonPin, foundryPin] of Object.entries(mapped.pinMap)) {
            const hit = fp.pins[foundryPin] ?? fp.pins[canonPin];
            if (hit) pins[canonPin] = hit;
          }
        }
        const struct = streamedMacros?.[foundryName] ?? cleanMacro.structure;
        const macro: StdCellMacro = {
          name: foundryName,
          widthDb: fp.widthDb,
          heightDb: fp.heightDb,
          areaUm2: fp.areaUm2,
          pins,
          structure: struct.name === foundryName ? struct : { ...struct, name: foundryName },
        };
        cellMacrosByCanon[canonKey] = macro;
        cellMacrosByFoundry[foundryName] = macro;
      }
      fillerName = track.stdCellMap.FILL_X1?.foundryCell ?? "FILL_X1";
      ioPadName = track.stdCellMap.IO_PAD?.foundryCell ?? "IO_PAD";
      dbUnitInMeters = footprints.dbUnitToUm * 1e-6;
    }

    let liberty: LibertyLibrary | undefined;
    if (streamedLib && Object.keys(streamedLib.cells).length > 0) {
      if (track) {
        const remappedCells: Record<string, LibertyCell> = { ...streamedLib.cells };
        for (const [canonKey, mapping] of Object.entries(track.stdCellMap)) {
          if (!mapping) continue;
          const found = streamedLib.cells[mapping.foundryCell] ?? streamedLib.cells[canonKey];
          if (!found) continue;
          const remappedPins = { ...found.pins };
          if (mapping.pinMap) {
            for (const [canonPin, foundryPin] of Object.entries(mapping.pinMap)) {
              const fPin = found.pins[foundryPin] ?? found.pins[canonPin];
              if (fPin) remappedPins[canonPin] = { ...fPin, name: canonPin };
            }
          }
          remappedCells[canonKey] = { ...found, pins: remappedPins };
        }
        liberty = { ...streamedLib, cells: remappedCells };
      } else {
        liberty = streamedLib;
      }
    }

    const siteWidthDb = footprints?.siteWidthDb ?? SITE_WIDTH_DB;
    const rowHeightDb = footprints?.rowHeightDb ?? ROW_HEIGHT_DB;
    const tapCellName =
      isSky130 && cellMacrosByFoundry?.["sky130_fd_sc_hd__tapvpwrvgnd_1"]
        ? "sky130_fd_sc_hd__tapvpwrvgnd_1"
        : undefined;

    const useSky130DrcHalos = Boolean(tapCellName);

    return {
      cellMacrosByCanon,
      cellMacrosByFoundry,
      fillerName,
      ioPadName,
      dbUnitInMeters,
      siteWidthDb,
      rowHeightDb,
      tapCellName,
      liberty,
      isSky130,
      useSky130DrcHalos,
    };
  }

  private evaluatePlacementDirect(
    placement: PlacementResult,
    useEcoSeed: boolean,
    mode: TapeoutExecutionMode | "manual-eco",
  ): void {
    const prevTapeout = this.currentTapeout!;
    const opts = this.runOptions!;
    const pdkCtx = this.resolvePdkExecutionContext(opts);
    const sky130RouteOpts = pdkCtx.useSky130DrcHalos
      ? {
          layerWireWidthsDb: [160, 160, 300, 300] as const,
          layerTrackStrides: [1, 1, 2, 2] as const,
          blockM1PowerRails: true,
        }
      : {};

    const routing = routePlacedDesign(placement, {
      ...(useEcoSeed ? { ecoSeed: { prevPlacement: prevTapeout.placement, prevRouting: prevTapeout.routing } } : {}),
      maxRipupIterations: useEcoSeed ? 1 : 3,
      ripupTimeBudgetMs: this.deterministic ? (pdkCtx.useSky130DrcHalos ? 4500 : 1000) : useEcoSeed ? 35 : 220,
      techProfile: opts.techProfile ?? "modern",
      trackPitchDb: placement.siteWidthDb ?? pdkCtx.siteWidthDb,
      padlessMacro: opts.padlessMacro === true,
      ...sky130RouteOpts,
    });

    const drcRes = this.manualTileDrc.checkIncremental(placement, routing, {
      cellMacros: pdkCtx.cellMacrosByFoundry,
      fillerName: pdkCtx.fillerName,
      ioPadName: pdkCtx.ioPadName,
      techProfile: opts.techProfile ?? "modern",
      padlessMacro: opts.padlessMacro === true,
    });

    const gdsLayerMap = pdkCtx.isSky130 ? SKY130A_ROUTING_GDS_LAYER_MAP : undefined;
    const tapeout = assembleTapeoutFromPlacement(prevTapeout.netlist, prevTapeout.lec, placement, routing, {
      cellMacros: pdkCtx.cellMacrosByFoundry,
      fillerName: pdkCtx.fillerName,
      ioPadName: pdkCtx.ioPadName,
      dbUnitInMeters: pdkCtx.dbUnitInMeters,
      gdsLayerMap,
      techProfile: opts.techProfile ?? "modern",
      padlessMacro: opts.padlessMacro === true,
      synthesisDiagnostics: prevTapeout.synthesisDiagnostics,
      precomputedDrcDiagnostics: drcRes.diagnostics,
      renderPng: false,
    });

    const spef = extractRoutedSpefDesign(routing, placement);
    const { result: sta } = this.manualSta.run(prevTapeout.netlist, {
      liberty: pdkCtx.liberty,
      clockPeriodNs: opts.clockPeriodNs ?? 2.5,
      spef,
    });
    const thermal = runElectroThermalDieAnalysis(placement);

    this.currentTapeout = tapeout;
    this.currentSta = sta;
    this.currentThermal = thermal;
    this.currentSpef = spef;
    this.lastExecutionMode = mode;
  }

  private runDeterministicFloorplanStep(nextOpts: TapeoutSessionRunOptions): void {
    const netlist = this.currentTapeout!.netlist;
    const pdkCtx = this.resolvePdkExecutionContext(nextOpts);
    const placement = placeGateNetlist(netlist, {
      utilization: nextOpts.utilization ?? 0.65,
      aspectRatio: nextOpts.aspectRatio ?? 1.0,
      placerMode: nextOpts.placerMode ?? "auto",
      cellMacros: pdkCtx.cellMacrosByCanon,
      siteWidthDb: pdkCtx.siteWidthDb,
      rowHeightDb: pdkCtx.rowHeightDb,
      tapCellName: pdkCtx.tapCellName,
      tapCellPitchDb: 14000,
    });
    this.evaluatePlacementDirect(placement, false, "cold-pnr");
  }

  private runManualEcoEvaluation(nextPlacement: PlacementResult): void {
    this.evaluatePlacementDirect(nextPlacement, true, "manual-eco");
    this.hasManualPlacementEdits = true;
  }

  private applyActionCore(action: ChipAction): {
    invalidAction?: boolean | undefined;
    invalidActionReason?: string | undefined;
  } {
    this.ensureActive();
    const t0 = nowMs();
    const opts = this.runOptions!;
    let invalidAction = false;
    let invalidActionReason: string | undefined;

    switch (action.type) {
      case "noop": {
        if (!this.hasManualPlacementEdits && !this.deterministic) {
          const res = this.session.run(opts);
          this.currentTapeout = res.tapeout;
          this.currentSta = res.sta;
          this.currentThermal = res.thermal;
          this.lastExecutionMode = res.stats.lastMode;
        } else {
          this.lastExecutionMode = "cache-hit";
        }
        break;
      }
      case "set_utilization": {
        const nextUtil = Math.min(0.9, Math.max(0.2, action.value));
        const nextOpts: TapeoutSessionRunOptions = { ...opts, utilization: nextUtil };
        this.runOptions = nextOpts;
        this.hasManualPlacementEdits = false;
        this.currentSpef = null;
        if (this.deterministic) {
          this.runDeterministicFloorplanStep(nextOpts);
        } else {
          const res = this.session.run(nextOpts);
          this.currentTapeout = res.tapeout;
          this.currentSta = res.sta;
          this.currentThermal = res.thermal;
          this.lastExecutionMode = res.stats.lastMode;
        }
        break;
      }
      case "set_aspect_ratio": {
        const nextAspect = Math.max(0.4, Math.min(2.5, action.value));
        const nextOpts: TapeoutSessionRunOptions = { ...opts, aspectRatio: nextAspect };
        this.runOptions = nextOpts;
        this.hasManualPlacementEdits = false;
        this.currentSpef = null;
        if (this.deterministic) {
          this.runDeterministicFloorplanStep(nextOpts);
        } else {
          const res = this.session.run(nextOpts);
          this.currentTapeout = res.tapeout;
          this.currentSta = res.sta;
          this.currentThermal = res.thermal;
          this.lastExecutionMode = res.stats.lastMode;
        }
        break;
      }
      case "set_placer_mode": {
        const nextOpts: TapeoutSessionRunOptions = { ...opts, placerMode: action.mode };
        this.runOptions = nextOpts;
        this.hasManualPlacementEdits = false;
        this.currentSpef = null;
        if (this.deterministic) {
          this.runDeterministicFloorplanStep(nextOpts);
        } else {
          const res = this.session.run(nextOpts);
          this.currentTapeout = res.tapeout;
          this.currentSta = res.sta;
          this.currentThermal = res.thermal;
          this.lastExecutionMode = res.stats.lastMode;
        }
        break;
      }
      case "set_tech_profile": {
        const nextOpts: TapeoutSessionRunOptions = { ...opts, techProfile: action.profile };
        this.runOptions = nextOpts;
        this.hasManualPlacementEdits = false;
        this.currentSpef = null;
        if (this.deterministic) {
          this.runDeterministicFloorplanStep(nextOpts);
        } else {
          const res = this.session.run(nextOpts);
          this.currentTapeout = res.tapeout;
          this.currentSta = res.sta;
          this.currentThermal = res.thermal;
          this.lastExecutionMode = res.stats.lastMode;
        }
        break;
      }
      case "set_clock_period": {
        const nextClk = Math.max(0.2, Math.min(100.0, action.ns));
        const nextOpts: TapeoutSessionRunOptions = { ...opts, clockPeriodNs: nextClk };
        this.runOptions = nextOpts;
        if (this.hasManualPlacementEdits || this.deterministic) {
          const pdkCtx = this.resolvePdkExecutionContext(nextOpts);
          const spef =
            this.currentSpef ?? extractRoutedSpefDesign(this.currentTapeout!.routing, this.currentTapeout!.placement);
          this.currentSpef = spef;
          const { result: sta } = this.manualSta.run(this.currentTapeout!.netlist, {
            liberty: pdkCtx.liberty,
            clockPeriodNs: nextClk,
            spef,
          });
          this.currentSta = sta;
          this.lastExecutionMode = "sta-only";
        } else {
          const res = this.session.run(nextOpts);
          this.currentTapeout = res.tapeout;
          this.currentSta = res.sta;
          this.currentThermal = res.thermal;
          this.lastExecutionMode = res.stats.lastMode;
        }
        break;
      }
      case "move_cell": {
        const moved = applyMoveCell(this.currentTapeout!.placement, action.cellIndex, action.dxSites, action.dyRows);
        if (!moved.valid) {
          invalidAction = true;
          invalidActionReason = moved.reason;
          this.lastExecutionMode = "cache-hit";
        } else if (moved.placement !== this.currentTapeout!.placement) {
          this.runManualEcoEvaluation(moved.placement);
        } else {
          this.lastExecutionMode = "cache-hit";
        }
        break;
      }
      case "swap_cells": {
        const swapped = applySwapCells(this.currentTapeout!.placement, action.cellA, action.cellB);
        if (!swapped.valid) {
          invalidAction = true;
          invalidActionReason = swapped.reason;
          this.lastExecutionMode = "cache-hit";
        } else if (swapped.placement !== this.currentTapeout!.placement) {
          this.runManualEcoEvaluation(swapped.placement);
        } else {
          this.lastExecutionMode = "cache-hit";
        }
        break;
      }
    }

    this.stepCount += 1;
    this.lastElapsedMs = Number((nowMs() - t0).toFixed(3));

    const nextObs = buildObservation(
      this.stepCount,
      this.currentTapeout!,
      this.currentSta!,
      this.currentThermal!,
      this.gridResolution,
      this.makeConfigSnapshot(this.runOptions!),
    );
    this.prevObs = this.currentObs;
    this.currentObs = nextObs;

    return { invalidAction, invalidActionReason };
  }

  /**
   * Computes anti-reward-hacking composite PPA reward from `prevObs` -> `currObs`
   * and optional external `oracle` verification (Magic/KLayout DRC, Netgen LVS, OpenSTA).
   */
  public computeReward(
    prevObs: ChipObservation,
    currObs: ChipObservation,
    oracle?: ChipOracleResult | null,
  ): ChipRewardBreakdown {
    const base = this.baselineObs ?? prevObs;
    const w = this.rewardWeights;

    const baseWire = Math.max(1, base.ppa.wirelengthUm);
    const baseArea = Math.max(1, base.ppa.dieAreaUm2);
    const basePower = Math.max(1e-3, base.timing.estimatedPowerMw);
    const baseDelay = Math.max(0.1, base.timing.criticalPathDelayNs || base.timing.clockPeriodNs);

    const wirelengthTerm = w.wirelength * ((prevObs.ppa.wirelengthUm - currObs.ppa.wirelengthUm) / baseWire);
    const areaTerm = w.area * ((prevObs.ppa.dieAreaUm2 - currObs.ppa.dieAreaUm2) / baseArea);
    const powerTerm = w.power * ((prevObs.timing.estimatedPowerMw - currObs.timing.estimatedPowerMw) / basePower);

    // Timing term uses critical path delay (cannot be gamed by inflating clockPeriodNs!)
    const delayDelta = (prevObs.timing.criticalPathDelayNs - currObs.timing.criticalPathDelayNs) / baseDelay;
    const effectiveWns =
      oracle?.openStaWnsNs !== undefined ? Math.min(currObs.timing.wnsNs, oracle.openStaWnsNs) : currObs.timing.wnsNs;
    const timingSlackPenalty =
      effectiveWns < 0 ? -w.timingViolationPenalty * (-effectiveWns / Math.max(0.1, currObs.timing.clockPeriodNs)) : 0;
    const clockRelaxPenalty =
      currObs.timing.clockPeriodNs > base.timing.clockPeriodNs
        ? -w.clockRelaxPenalty *
          ((currObs.timing.clockPeriodNs - base.timing.clockPeriodNs) / Math.max(0.1, base.timing.clockPeriodNs))
        : 0;
    const timingTerm = w.timing * delayDelta + timingSlackPenalty + clockRelaxPenalty;

    const rawPpa = Number((wirelengthTerm + areaTerm + timingTerm + powerTerm).toFixed(6));

    // Anti-reward-hacking signoff gate: internal DRC, LVS, fallback nets + external oracle
    const internalDrc = currObs.ppa.drcErrors;
    const oracleDrc = (oracle?.magicDrcErrors ?? 0) + (oracle?.klayoutDrcErrors ?? 0);
    const totalDrc = internalDrc + oracleDrc;
    const effectiveLvsOk = currObs.ppa.lvsEquivalent && (oracle?.netgenLvsEquivalent ?? true);
    const totalFallback = currObs.ppa.fallbackNets;
    const totalShorts = currObs.ppa.shortCount;

    const signoffClean = totalDrc === 0 && effectiveLvsOk && totalFallback === 0;
    const antiHackingMasked = !signoffClean;

    // Mask ALL positive PPA gains whenever any signoff invariant is violated
    const maskedPpa = antiHackingMasked ? Math.min(0, rawPpa) : rawPpa;

    const drcPenalty = internalDrc > 0 ? -w.drcPenalty * internalDrc : 0;
    const lvsPenalty = !currObs.ppa.lvsEquivalent ? -w.lvsPenalty : 0;
    const fallbackPenalty = totalFallback > 0 ? -w.fallbackPenalty * totalFallback : 0;
    const shortPenalty = totalShorts > 0 ? -w.shortPenalty * totalShorts : 0;

    let oraclePenalty = 0;
    if (oracle) {
      if (oracleDrc > 0) oraclePenalty -= w.drcPenalty * oracleDrc;
      if (oracle.netgenLvsEquivalent === false) oraclePenalty -= w.lvsPenalty;
      if (oracle.openStaWnsNs !== undefined && oracle.openStaWnsNs < 0) {
        oraclePenalty -=
          w.timingViolationPenalty * (-oracle.openStaWnsNs / Math.max(0.1, currObs.timing.clockPeriodNs));
      }
    }

    const total = Number(
      (maskedPpa + drcPenalty + lvsPenalty + fallbackPenalty + shortPenalty + oraclePenalty).toFixed(6),
    );

    return {
      total,
      rawPpa,
      maskedPpa,
      wirelengthTerm: Number(wirelengthTerm.toFixed(6)),
      areaTerm: Number(areaTerm.toFixed(6)),
      timingTerm: Number(timingTerm.toFixed(6)),
      powerTerm: Number(powerTerm.toFixed(6)),
      drcPenalty,
      lvsPenalty,
      fallbackPenalty,
      shortPenalty,
      oraclePenalty: Number(oraclePenalty.toFixed(6)),
      antiHackingMasked,
      signoffClean,
    };
  }

  private finalizeStep(
    action: ChipAction,
    coreInfo: { invalidAction?: boolean | undefined; invalidActionReason?: string | undefined },
    oracle: ChipOracleResult | null,
  ): ChipStepResult {
    const prev = this.prevObs!;
    const curr = this.currentObs!;
    const rewardBreakdown = this.computeReward(prev, curr, oracle);
    const reward = rewardBreakdown.total;
    this.episodeReturn = Number((this.episodeReturn + reward).toFixed(6));
    const done = this.stepCount >= this.maxSteps;
    const overlapCount = countPlacementOverlaps(this.currentTapeout!.placement);

    return {
      observation: cloneObservation(curr),
      reward,
      rewardBreakdown,
      done,
      info: {
        step: this.stepCount,
        actionType: action.type,
        executionMode: this.lastExecutionMode,
        elapsedMs: this.lastElapsedMs,
        invalidAction: coreInfo.invalidAction || undefined,
        invalidActionReason: coreInfo.invalidActionReason,
        overlapCount,
        lecEquivalent: this.currentTapeout!.lec ? this.currentTapeout!.lec.equivalent : null,
        oracle,
        episodeReturn: this.episodeReturn,
      },
    };
  }

  /**
   * Executes one synchronous RL step. If a synchronous `oracleHook` is configured, it is invoked;
   * for async `oracleHook` callbacks (Magic/KLayout/Netgen/OpenSTA subprocesses), use `stepAsync(action)`.
   */
  public step(action: ChipAction): ChipStepResult {
    const coreInfo = this.applyActionCore(action);
    let oracle: ChipOracleResult | null = null;
    if (this.oracleHook) {
      const res = this.oracleHook(this.buildOracleContext());
      if (isPromiseLike(res)) {
        throw new Error(
          "ChipDesignEnv.step(action) received an async Promise from oracleHook; call await env.stepAsync(action) instead.",
        );
      }
      oracle = res;
    }
    this.lastOracle = oracle;
    return this.finalizeStep(action, coreInfo, oracle);
  }

  /**
   * Executes one RL step and awaits any async `oracleHook` for external signoff verification.
   */
  public async stepAsync(action: ChipAction): Promise<ChipStepResult> {
    const coreInfo = this.applyActionCore(action);
    const oracle = this.oracleHook ? await this.oracleHook(this.buildOracleContext()) : null;
    this.lastOracle = oracle;
    return this.finalizeStep(action, coreInfo, oracle);
  }

  /**
   * Runs the configured `oracleHook` on the current environment state without advancing the step counter.
   */
  public async evaluateOracle(): Promise<ChipOracleResult | null> {
    this.ensureActive();
    if (!this.oracleHook) return null;
    const oracle = await this.oracleHook(this.buildOracleContext());
    this.lastOracle = oracle;
    return oracle;
  }

  /**
   * Captures an immutable checkpoint of the current episode state for tree search / MCTS.
   */
  public checkpoint(): string {
    this.ensureActive();
    const id = `ckpt_${this.nextCheckpointNum++}`;
    this.checkpoints.set(id, {
      runOptions: { ...this.runOptions! },
      tapeout: this.currentTapeout!,
      sta: this.currentSta!,
      thermal: this.currentThermal!,
      spef: this.currentSpef,
      observation: cloneObservation(this.currentObs!),
      baselineObs: cloneObservation(this.baselineObs!),
      prevObs: cloneObservation(this.prevObs!),
      stepCount: this.stepCount,
      episodeReturn: this.episodeReturn,
      hasManualPlacementEdits: this.hasManualPlacementEdits,
      lastExecutionMode: this.lastExecutionMode,
      lastElapsedMs: this.lastElapsedMs,
      lastOracle: this.lastOracle ? { ...this.lastOracle } : null,
    });
    return id;
  }

  /**
   * Restores the environment to a previously captured checkpoint and returns its `ChipObservation`.
   */
  public restore(checkpointId: string): ChipObservation {
    if (this.disposed) {
      throw new Error("ChipDesignEnv has been disposed.");
    }
    const snap = this.checkpoints.get(checkpointId);
    if (!snap) {
      throw new Error(`Unknown checkpoint '${checkpointId}'.`);
    }
    this.runOptions = { ...snap.runOptions };
    this.currentTapeout = snap.tapeout;
    this.currentSta = snap.sta;
    this.currentThermal = snap.thermal;
    this.currentSpef = snap.spef;
    this.currentObs = cloneObservation(snap.observation);
    this.baselineObs = cloneObservation(snap.baselineObs);
    this.prevObs = cloneObservation(snap.prevObs);
    this.stepCount = snap.stepCount;
    this.episodeReturn = snap.episodeReturn;
    this.hasManualPlacementEdits = snap.hasManualPlacementEdits;
    this.lastExecutionMode = snap.lastExecutionMode;
    this.lastElapsedMs = snap.lastElapsedMs;
    this.lastOracle = snap.lastOracle ? { ...snap.lastOracle } : null;
    return cloneObservation(this.currentObs);
  }

  public deleteCheckpoint(checkpointId: string): boolean {
    return this.checkpoints.delete(checkpointId);
  }

  public listCheckpoints(): string[] {
    return [...this.checkpoints.keys()];
  }

  public getObservation(): ChipObservation {
    this.ensureActive();
    return cloneObservation(this.currentObs!);
  }

  public getLastTapeout(): TapeoutResult | null {
    return this.currentTapeout;
  }

  public getSessionStats(): ReturnType<TapeoutIncrementalSession["getEngineStats"]> {
    return this.session.getEngineStats();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.checkpoints.clear();
    this.session.dispose();
    this.manualTileDrc.reset();
    this.manualSta.reset();
    this.currentTapeout = null;
    this.currentSta = null;
    this.currentThermal = null;
    this.currentSpef = null;
    this.currentObs = null;
    this.baselineObs = null;
    this.prevObs = null;
  }
}

export type { GdsiiDiagnostic };
