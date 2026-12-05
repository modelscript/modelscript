// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiDieStyle, GdsiiStructure } from "@modelscript/gdsii";
import type { GdsiiCadComponent, GdsiiCadScene, GdsiiCameraTour } from "@modelscript/gdsii/cad";
import {
  Durability,
  QueryCancelledError,
  WasmQueryEngine,
  type QueryDB,
  type QueryHooks,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "@modelscript/runtime";
import { vhdlToVerilog } from "@modelscript/vhdl";
import { verifySynthesisEquivalence, type LecResult } from "../formal/lec.js";
import type { LibertyCell, LibertyLibrary } from "../formats/liberty.js";
import { extractRoutedSpefDesign } from "../formats/spef.js";
import type { PdkTrackFootprints } from "../pdk/binary-codecs.js";
import type { PdkTrackManifest } from "../pdk/manifest.js";
import {
  Incremental3dSceneCache,
  extractFastTapeoutBaseScene,
  extractIncrementalTapeoutBaseScene,
  extractTapeout3dSceneWithOverlays,
} from "../pnr/cad-overlays.js";
import { routePlacedDesign, type RoutingResult } from "../pnr/cts-route.js";
import { placeGateNetlist, type PlacedCellInstance, type PlacementResult } from "../pnr/floorplan-place.js";
import { CLEANROOM_STDCELLS, ROW_HEIGHT_DB, SITE_WIDTH_DB, type StdCellMacro } from "../pnr/stdcells.js";
import { SKY130A_ROUTING_GDS_LAYER_MAP, assembleTapeoutFromPlacement, type TapeoutResult } from "../pnr/tapeout.js";
import { runElectroThermalDieAnalysis, type ElectroThermalResult } from "../signoff/electro-thermal.js";
import type { AffineStaResult } from "../sta/affine-sta.js";
import { IncrementalStaSession } from "../sta/incremental-sta.js";
import type { AigGraph } from "../synth/aig.js";
import {
  detectRtlLanguage,
  synthesizeVerilogToGateNetlist,
  type MappedGateCell,
  type MappedGateNetlist,
  type StdCellKind,
  type SynthesisDiagnostic,
  type SynthesisOptions,
} from "../synth/synthesize.js";
import { preprocessVerilog } from "../synth/verilog-preprocess.js";
import { Hasher64, hashNetlist64, hashPlacement64, hashRouting64, hashString64 } from "./hash.js";
import { TileIncrementalDrcEngine } from "./incremental-drc-3d.js";
import { VerilogIncrementalSlicer } from "./verilog-cst-slice.js";

export { QueryCancelledError };

export const TARGET_SYM_ID: SymbolId = 1;
export const ACTIVE_RTL_SYM_ID: SymbolId = 2;
export const COMPANION_RTL_SYM_ID: SymbolId = 3;
export const PNR_CFG_SYM_ID: SymbolId = 4;
export const SIGNOFF_CFG_SYM_ID: SymbolId = 5;
export const PDK_FOOTPRINTS_SYM_ID: SymbolId = 6;
export const PDK_TIMING_MACROS_SYM_ID: SymbolId = 7;
export const LEC_CFG_SYM_ID: SymbolId = 8;
export const VIEW_CFG_SYM_ID: SymbolId = 9;

export type TapeoutExecutionMode = "cache-hit" | "backdated" | "sta-only" | "eco-pnr" | "cold-pnr";

export interface TapeoutIncrementalStats {
  salsaRecomputes: number;
  salsaBackdateHits: number;
  lastMode: TapeoutExecutionMode;
  elapsedMs: number;
  changedCellRatio?: number | undefined;
}

export interface TapeoutSessionPdkData {
  pdkId: string;
  trackId: string;
  cornerId: string;
  footprints?: PdkTrackFootprints | undefined;
  track?: PdkTrackManifest | undefined;
  streamedLib?: LibertyLibrary | undefined;
  streamedMacros?: Record<string, GdsiiStructure> | undefined;
}

export interface TapeoutSessionRunOptions {
  rtlSource: string;
  language?: "verilog" | "vhdl" | undefined;
  extraSources?: readonly string[] | undefined;
  topModule?: string | undefined;
  placerMode?: "force" | "electrostatic" | "auto" | undefined;
  utilization?: number | undefined;
  aspectRatio?: number | undefined;
  /** Layer-stack / routing profile: `"modern"`, `"classic"`, or `"vintage-nmos"`. */
  techProfile?: "modern" | "classic" | "vintage-nmos" | undefined;
  /** Enable behavioral `PLA_ROM` macro inference (defaults to `true` for cleanroom-180, `false` for foundry PDKs like sky130A). */
  inferPla?: boolean | undefined;
  /** Emit a padless hard macro without outer seal ring or `IO_PAD` SREFs. */
  padlessMacro?: boolean | undefined;
  clockPeriodNs?: number | undefined;
  verifyLec?: boolean | undefined;
  dieStyle?: GdsiiDieStyle | undefined;
  includeThermal?: boolean | undefined;
  includeCriticalPath?: boolean | undefined;
  maxPolygons?: number | undefined;
  forceColdRebuild?: boolean | undefined;
  pdkData?: TapeoutSessionPdkData | undefined;
  defines?: Record<string, string> | undefined;
  includeFiles?: Record<string, string> | undefined;
}

export interface TapeoutSessionResult {
  tapeout: TapeoutResult;
  sta: AffineStaResult;
  thermal: ElectroThermalResult;
  components: GdsiiCadComponent[];
  tour: GdsiiCameraTour | null;
  stats: TapeoutIncrementalStats;
}

interface HashValue {
  readonly hash64: string;
}

interface ActiveRtlInput {
  hash64: string;
  rtlSource: string;
  language: "verilog" | "vhdl";
  defines?: Record<string, string> | undefined;
  includeFiles?: Record<string, string> | undefined;
}

interface CompanionRtlInput {
  hash64: string;
  extraSources: readonly string[];
}

interface PnrConfigInput {
  hash64: string;
  topModule: string | undefined;
  placerMode: "force" | "electrostatic" | "auto";
  utilization: number;
  aspectRatio: number;
  techProfile: "modern" | "classic" | "vintage-nmos";
  inferPla: boolean;
  padlessMacro: boolean;
  forceColdRebuild: boolean;
}

interface SignoffConfigInput {
  hash64: string;
  clockPeriodNs: number;
  verifyLec: boolean;
  dieStyle: GdsiiDieStyle;
  includeThermal: boolean;
  includeCriticalPath: boolean;
  maxPolygons: number | undefined;
}

interface PdkFootprintsInput {
  hash64: string;
  pdkId: string | undefined;
  trackId: string | undefined;
  footprints: PdkTrackFootprints | undefined;
  track: PdkTrackManifest | undefined;
}

interface PdkTimingMacrosInput {
  hash64: string;
  pdkId: string | undefined;
  trackId: string | undefined;
  cornerId: string | undefined;
  streamedLib: LibertyLibrary | undefined;
  streamedMacros: Record<string, GdsiiStructure> | undefined;
}

interface SynthBlob {
  aig: AigGraph;
  netlist: MappedGateNetlist;
  diagnostics: SynthesisDiagnostic[];
}

interface LecBlob {
  lec: LecResult | null;
}

interface PnrBlob {
  placement: PlacementResult;
  routing: RoutingResult;
  changedCellRatio?: number | undefined;
}

interface TapeoutBlob {
  tapeout: TapeoutResult;
}

interface StaThermalBlob {
  sta: AffineStaResult;
  thermal: ElectroThermalResult;
}

interface Scene3dBlob {
  components: GdsiiCadComponent[];
  tour: GdsiiCameraTour | null;
}

interface CommittedPnrState {
  netlist: MappedGateNetlist;
  placement: PlacementResult;
  routing: RoutingResult;
  utilization: number;
  aspectRatio: number;
  placerMode: "force" | "electrostatic" | "auto";
  techProfile: "modern" | "classic" | "vintage-nmos";
  pdkFootprintsHash: string;
}

interface RunTrace {
  ranSynth: boolean;
  ranLec: boolean;
  ranPnr: boolean;
  pnrMode: "eco" | "cold" | null;
  changedCellRatio: number | undefined;
  ranAssemble: boolean;
  ranStaThermal: boolean;
  ranScene3d: boolean;
}

const DEFAULT_MAX_BLOBS = 64;
const MAX_VERIFIED_CONE_CACHE = 50_000;

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
}

function makeSymbolEntry(
  id: SymbolId,
  name: string,
  ruleName: string,
  kind: string,
  parentId: SymbolId | null,
): SymbolEntry {
  return {
    id,
    kind,
    name,
    ruleName,
    namePath: "name",
    startOffset: 0,
    endOffset: 0,
    parentId,
    exports: [],
    inherits: [],
    metadata: { hash64: "" },
    fieldName: null,
    resourceId: "eda://tapeout-session",
  };
}

function normalizeEphemeralNet(net: string): string {
  if (net.startsWith("__hfns_")) {
    const sep = net.indexOf("__", 7);
    if (sep > 7) return `__hfns__${normalizeEphemeralNet(net.slice(sep + 2))}`;
  }
  if (net.startsWith("__n")) {
    let i = 3;
    while (i < net.length && net.charCodeAt(i) >= 48 && net.charCodeAt(i) <= 57) i++;
    if (i > 3 && i === net.length) return "__n";
    if (i > 3 && i + 2 === net.length && net.endsWith("_b")) return "__n_b";
  }
  return net;
}

function coneScopePrefix(cellId: string): string {
  if (cellId.startsWith("c__")) {
    const lastSep = cellId.lastIndexOf("__");
    return lastSep > 3 ? cellId.slice(0, lastSep) : cellId;
  }
  if (cellId.startsWith("hfns__")) {
    const lastSep = cellId.lastIndexOf("__");
    return lastSep > 6 ? cellId.slice(0, lastSep) : cellId;
  }
  return cellId;
}

const cellLogicSigCache = new WeakMap<MappedGateCell, string>();

function cellLogicSignature(cell: MappedGateCell): string {
  const cached = cellLogicSigCache.get(cell);
  if (cached !== undefined) return cached;
  let sig: string | undefined;
  const ins = cell.inputs;
  const outs = cell.outputs;
  const outY = outs["Y"];
  if (outY !== undefined) {
    const outNorm = normalizeEphemeralNet(outY);
    const inA = ins["A"];
    if (inA !== undefined) {
      const aNorm = normalizeEphemeralNet(inA);
      const inB = ins["B"];
      if (inB === undefined) {
        sig = `${cell.cellType}|A=${aNorm}|Y=${outNorm}`;
      } else {
        const bNorm = normalizeEphemeralNet(inB);
        const inC = ins["C"];
        const inS = ins["S"];
        if (inC === undefined && inS === undefined) {
          sig = `${cell.cellType}|A=${aNorm},B=${bNorm}|Y=${outNorm}`;
        } else if (inC !== undefined && inS === undefined) {
          sig = `${cell.cellType}|A=${aNorm},B=${bNorm},C=${normalizeEphemeralNet(inC)}|Y=${outNorm}`;
        } else if (inS !== undefined && inC === undefined) {
          sig = `${cell.cellType}|A=${aNorm},B=${bNorm},S=${normalizeEphemeralNet(inS)}|Y=${outNorm}`;
        }
      }
    } else {
      const inA1 = ins["A1"];
      const inA2 = ins["A2"];
      const inB = ins["B"];
      if (inA1 !== undefined && inA2 !== undefined && inB !== undefined) {
        sig = `${cell.cellType}|A1=${normalizeEphemeralNet(inA1)},A2=${normalizeEphemeralNet(inA2)},B=${normalizeEphemeralNet(inB)}|Y=${outNorm}`;
      }
    }
  }
  if (sig === undefined) {
    const inKeys = Object.keys(ins).sort();
    const outKeys = Object.keys(outs).sort();
    const inPart = inKeys.map((k) => `${k}=${normalizeEphemeralNet(ins[k]!)}`).join(",");
    const outPart = outKeys.map((k) => `${k}=${normalizeEphemeralNet(outs[k]!)}`).join(",");
    sig = `${cell.cellType}|${inPart}|${outPart}`;
  }
  cellLogicSigCache.set(cell, sig);
  return sig;
}

function buildMacroRecordFromFootprints(
  footprints: PdkTrackFootprints,
  track: PdkTrackManifest,
): Record<string, StdCellMacro> {
  const out: Record<string, StdCellMacro> = {};

  const makeProxyStructure = (name: string, widthDb: number, heightDb: number): GdsiiStructure => ({
    name,
    elements: [
      {
        kind: "boundary",
        layer: 5,
        datatype: 0,
        xy: [
          { x: 0, y: 0 },
          { x: widthDb, y: 0 },
          { x: widthDb, y: heightDb },
          { x: 0, y: heightDb },
          { x: 0, y: 0 },
        ],
      },
    ],
  });

  for (const [canonKey, cleanMacro] of Object.entries(CLEANROOM_STDCELLS)) {
    const mapped = track.stdCellMap[canonKey as StdCellKind | "FILL_X1" | "IO_PAD"];
    const foundryName = mapped?.foundryCell ?? canonKey;
    const fp = footprints.cells[foundryName] ?? footprints.cells[canonKey];
    if (!fp) {
      out[canonKey] = cleanMacro;
      continue;
    }

    const pins: StdCellMacro["pins"] = { ...fp.pins };
    if (mapped?.pinMap) {
      for (const [canonPin, foundryPin] of Object.entries(mapped.pinMap)) {
        const hit = fp.pins[foundryPin] ?? fp.pins[canonPin];
        if (hit) pins[canonPin] = hit;
      }
    }

    out[canonKey] = {
      name: foundryName,
      widthDb: fp.widthDb,
      heightDb: fp.heightDb,
      areaUm2: fp.areaUm2,
      pins,
      structure: makeProxyStructure(foundryName, fp.widthDb, fp.heightDb),
    };
  }

  for (const [fName, fp] of Object.entries(footprints.cells)) {
    if (out[fName]) continue;
    out[fName] = {
      name: fName,
      widthDb: fp.widthDb,
      heightDb: fp.heightDb,
      areaUm2: fp.areaUm2,
      pins: { ...fp.pins },
      structure: makeProxyStructure(fName, fp.widthDb, fp.heightDb),
    };
  }

  return out;
}

function remapLibertyToCanonical(streamedLib: LibertyLibrary, track: PdkTrackManifest): LibertyLibrary {
  const cells: Record<string, LibertyCell> = { ...streamedLib.cells };
  for (const [canonKey, mapping] of Object.entries(track.stdCellMap)) {
    if (!mapping) continue;
    const found = streamedLib.cells[mapping.foundryCell] ?? streamedLib.cells[canonKey];
    if (!found) continue;
    const remappedPins = { ...found.pins };
    if (mapping.pinMap) {
      for (const [canonPin, foundryPin] of Object.entries(mapping.pinMap)) {
        const fPin = found.pins[foundryPin] ?? found.pins[canonPin];
        if (fPin) {
          remappedPins[canonPin] = { ...fPin, name: canonPin };
        }
      }
    }
    cells[canonKey] = { ...found, pins: remappedPins };
  }
  return { ...streamedLib, cells };
}

function hashObjectCanonical(value: unknown): string {
  if (value === undefined) return "undefined";
  return hashString64(JSON.stringify(value));
}

/**
 * Salsa-backed incremental RTL-to-GDSII tapeout session orchestrating incremental
 * Verilog CST/AST slicing, AIG synthesis with Salsa early cut-off (backdating),
 * COI-cached SAT LEC, ECO warm-start placement & routing, GDSII assembly,
 * affine STA, electro-thermal signoff, and 3D CAD scene extraction.
 */
export class TapeoutIncrementalSession {
  private readonly index: SymbolIndex;
  private readonly engine: WasmQueryEngine;
  private readonly slicer = new VerilogIncrementalSlicer();
  private readonly tileDrc = new TileIncrementalDrcEngine();
  private readonly incrementalSta = new IncrementalStaSession();
  private readonly incremental3dCache = new Incremental3dSceneCache();
  private readonly moduleSymIds = new Map<string, SymbolId>();
  private nextModSymId = 100;
  private readonly blobStore = new Map<string, unknown>();
  private readonly maxBlobs: number;
  private readonly verifiedConeCache = new Map<string, boolean>();
  private readonly synthFastCache = new Map<string, string>();

  private activeRtlInput: ActiveRtlInput = { hash64: "", rtlSource: "", language: "verilog" };
  private companionRtlInput: CompanionRtlInput = { hash64: "", extraSources: [] };
  private pnrConfigInput: PnrConfigInput = {
    hash64: "",
    topModule: undefined,
    placerMode: "auto",
    utilization: 0.65,
    aspectRatio: 1.0,
    techProfile: "modern",
    inferPla: true,
    padlessMacro: false,
    forceColdRebuild: false,
  };
  private signoffConfigInput: SignoffConfigInput = {
    hash64: "",
    clockPeriodNs: 2.5,
    verifyLec: true,
    dieStyle: "optical-microscope",
    includeThermal: true,
    includeCriticalPath: true,
    maxPolygons: undefined,
  };
  private pdkFootprintsInput: PdkFootprintsInput = {
    hash64: "",
    pdkId: undefined,
    trackId: undefined,
    footprints: undefined,
    track: undefined,
  };
  private pdkTimingMacrosInput: PdkTimingMacrosInput = {
    hash64: "",
    pdkId: undefined,
    trackId: undefined,
    cornerId: undefined,
    streamedLib: undefined,
    streamedMacros: undefined,
  };

  private lastCommittedPnr: CommittedPnrState | null = null;
  private lastBaseScene3d: { key: string; scene: GdsiiCadScene } | null = null;
  private lastExtractedSpef: { key: string; spef: ReturnType<typeof extractRoutedSpefDesign> } | null = null;
  private cancelCheck: (() => boolean) | null = null;
  private coldRebuildNonce = 0;
  private disposed = false;

  private currentTrace: RunTrace = {
    ranSynth: false,
    ranLec: false,
    ranPnr: false,
    pnrMode: null,
    changedCellRatio: undefined,
    ranAssemble: false,
    ranStaThermal: false,
    ranScene3d: false,
  };

  private readonly checkCancelledOrThrow = (): void => {
    if (this.cancelCheck?.()) {
      throw new QueryCancelledError();
    }
  };

  constructor(options?: { maxBlobs?: number | undefined }) {
    this.maxBlobs = Math.max(16, options?.maxBlobs ?? DEFAULT_MAX_BLOBS);

    const symbols = new Map<SymbolId, SymbolEntry>([
      [TARGET_SYM_ID, makeSymbolEntry(TARGET_SYM_ID, "TapeoutTarget", "tapeout_target", "TapeoutTarget", null)],
      [
        ACTIVE_RTL_SYM_ID,
        makeSymbolEntry(ACTIVE_RTL_SYM_ID, "ActiveRtl", "tapeout_input", "TapeoutInput", TARGET_SYM_ID),
      ],
      [
        COMPANION_RTL_SYM_ID,
        makeSymbolEntry(COMPANION_RTL_SYM_ID, "CompanionRtl", "tapeout_input", "TapeoutInput", TARGET_SYM_ID),
      ],
      [PNR_CFG_SYM_ID, makeSymbolEntry(PNR_CFG_SYM_ID, "PnrConfig", "tapeout_input", "TapeoutInput", TARGET_SYM_ID)],
      [
        SIGNOFF_CFG_SYM_ID,
        makeSymbolEntry(SIGNOFF_CFG_SYM_ID, "SignoffConfig", "tapeout_input", "TapeoutInput", TARGET_SYM_ID),
      ],
      [
        PDK_FOOTPRINTS_SYM_ID,
        makeSymbolEntry(PDK_FOOTPRINTS_SYM_ID, "PdkFootprints", "tapeout_input", "TapeoutInput", TARGET_SYM_ID),
      ],
      [
        PDK_TIMING_MACROS_SYM_ID,
        makeSymbolEntry(PDK_TIMING_MACROS_SYM_ID, "PdkTimingMacros", "tapeout_input", "TapeoutInput", TARGET_SYM_ID),
      ],
      [LEC_CFG_SYM_ID, makeSymbolEntry(LEC_CFG_SYM_ID, "LecConfig", "tapeout_input", "TapeoutInput", TARGET_SYM_ID)],
      [VIEW_CFG_SYM_ID, makeSymbolEntry(VIEW_CFG_SYM_ID, "ViewConfig", "tapeout_input", "TapeoutInput", TARGET_SYM_ID)],
    ]);

    const byName = new Map<string, SymbolId[]>();
    const childIds: SymbolId[] = [];
    for (const [id, entry] of symbols) {
      byName.set(entry.name, [id]);
      if (id !== TARGET_SYM_ID) childIds.push(id);
    }
    const childrenOf = new Map<SymbolId | null, SymbolId[]>([
      [null, [TARGET_SYM_ID]],
      [TARGET_SYM_ID, childIds],
    ]);

    this.index = { symbols, byName, childrenOf };

    const targetHooks: QueryHooks = {
      synthesizedNetlist: (db: QueryDB): HashValue => this.evalSynthesizedNetlist(db),
      coiLec: (db: QueryDB): HashValue => this.evalCoiLec(db),
      placedAndRouted: (db: QueryDB): HashValue => this.evalPlacedAndRouted(db),
      assembledTapeout: (db: QueryDB): HashValue => this.evalAssembledTapeout(db),
      staAndThermal: (db: QueryDB): HashValue => this.evalStaAndThermal(db),
      scene3d: (db: QueryDB): HashValue => this.evalScene3d(db),
    };

    const hooksByRule = new Map<string, QueryHooks>([["tapeout_target", targetHooks]]);
    this.engine = new WasmQueryEngine(this.index, hooksByRule, { maxMemos: 4096 });

    this.engine.setInputDurability(TARGET_SYM_ID, Durability.Low);
    this.engine.setInputDurability(ACTIVE_RTL_SYM_ID, Durability.Low);
    this.engine.setInputDurability(COMPANION_RTL_SYM_ID, Durability.Medium);
    this.engine.setInputDurability(PNR_CFG_SYM_ID, Durability.Low);
    this.engine.setInputDurability(SIGNOFF_CFG_SYM_ID, Durability.Low);
    this.engine.setInputDurability(PDK_FOOTPRINTS_SYM_ID, Durability.High);
    this.engine.setInputDurability(PDK_TIMING_MACROS_SYM_ID, Durability.High);
    this.engine.setInputDurability(LEC_CFG_SYM_ID, Durability.Low);
    this.engine.setInputDurability(VIEW_CFG_SYM_ID, Durability.Low);
  }

  /**
   * Registers a cooperative cancellation predicate wired to `QueryEngine.setCancellationChecker(fn, 16)`
   * and propagated into PnR placement/routing and formal LEC loops.
   */
  public setCancellationChecker(fn: (() => boolean) | null): void {
    this.cancelCheck = fn;
    this.engine.setCancellationChecker(fn, 16);
  }

  /** Returns the underlying `VerilogIncrementalSlicer` instance for diagnostics/inspection. */
  public getSlicer(): VerilogIncrementalSlicer {
    return this.slicer;
  }

  /** Returns the underlying Salsa `WasmQueryEngine` telemetry counters. */
  public getEngineStats(): ReturnType<WasmQueryEngine["getStats"]> {
    return this.engine.getStats();
  }

  private putBlob<T>(key: string, value: T): void {
    if (this.blobStore.has(key)) {
      this.blobStore.delete(key);
    }
    this.blobStore.set(key, value);
    if (this.blobStore.size > this.maxBlobs) {
      this.evictOldBlobs();
    }
  }

  private getBlob<T>(key: string): T | undefined {
    const val = this.blobStore.get(key) as T | undefined;
    if (val !== undefined) {
      this.blobStore.delete(key);
      this.blobStore.set(key, val);
    }
    return val;
  }

  private evictOldBlobs(): void {
    for (const [k, v] of this.blobStore) {
      if (this.blobStore.size <= this.maxBlobs) break;
      this.blobStore.delete(k);
      const maybeSynth = v as Partial<SynthBlob> | undefined;
      if (maybeSynth?.aig && typeof (maybeSynth.aig as { dispose?: () => void }).dispose === "function") {
        try {
          (maybeSynth.aig as { dispose: () => void }).dispose();
        } catch {
          // Ignore disposal failures during eviction
        }
      }
    }
  }

  private syncModuleSymbols(moduleHashes: ReadonlyMap<string, string>): SymbolId[] {
    const ids: SymbolId[] = [];
    for (const [modName, modHash] of moduleHashes) {
      let symId = this.moduleSymIds.get(modName);
      if (symId === undefined) {
        symId = this.nextModSymId++;
        this.moduleSymIds.set(modName, symId);
        const entry = makeSymbolEntry(symId, modName, "rtl_module", "RtlModule", TARGET_SYM_ID);
        entry.metadata = { hash64: modHash };
        this.index.symbols.set(symId, entry);
        this.index.byName.set(modName, [symId]);
        this.index.childrenOf.get(TARGET_SYM_ID)?.push(symId);
      } else {
        const entry = this.index.symbols.get(symId);
        if (entry && entry.metadata["hash64"] !== modHash) {
          entry.metadata = { hash64: modHash };
        }
      }
      ids.push(symId);
    }
    return ids;
  }

  private evalSynthesizedNetlist(db: QueryDB): HashValue {
    // Record exact Salsa input dependencies
    const activeSym = db.symbol(ACTIVE_RTL_SYM_ID);
    const companionSym = db.symbol(COMPANION_RTL_SYM_ID);
    const pnrSym = db.symbol(PNR_CFG_SYM_ID);

    const activeHash = String(activeSym?.metadata["hash64"] ?? this.activeRtlInput.hash64);
    const companionHash = String(companionSym?.metadata["hash64"] ?? this.companionRtlInput.hash64);
    const topModule = pnrSym?.metadata["topModule"] as string | undefined;

    const { rtlSource, language, defines, includeFiles } = this.activeRtlInput;
    const { extraSources } = this.companionRtlInput;

    const synthInputKey = new Hasher64()
      .mixString(activeHash)
      .mixString(companionHash)
      .mixString(language)
      .mixString(topModule)
      .digestHex();

    const cachedNetlistHash = this.synthFastCache.get(synthInputKey);
    if (cachedNetlistHash && this.getBlob<SynthBlob>(cachedNetlistHash)) {
      return { hash64: cachedNetlistHash };
    }

    this.currentTrace.ranSynth = true;
    this.checkCancelledOrThrow();

    const ppDiagnostics: SynthesisDiagnostic[] = [];
    const preprocessSource = (src: string): string => {
      const hasDirectives = src.includes("`");
      const hasDefines = defines !== undefined && Object.keys(defines).length > 0;
      const hasIncludes = includeFiles !== undefined && Object.keys(includeFiles).length > 0;
      if (!hasDirectives && !hasDefines && !hasIncludes) return src;
      const pp = preprocessVerilog(src, { defines, includeFiles, moduleName: topModule });
      for (const d of pp.diagnostics) {
        ppDiagnostics.push({
          code: d.code,
          severity: d.severity,
          message: d.message,
          moduleName: d.moduleName || topModule || "TOP",
          line: d.line,
        });
      }
      return pp.source;
    };

    const sourcesToParse: string[] = [];
    if (language === "vhdl") {
      for (const src of extraSources) {
        if (!src.trim()) continue;
        const asV = detectRtlLanguage(src) === "vhdl" ? vhdlToVerilog(src) : src;
        sourcesToParse.push(preprocessSource(asV));
      }
      sourcesToParse.push(preprocessSource(vhdlToVerilog(rtlSource, topModule)));
    } else {
      for (const src of extraSources) {
        if (!src.trim()) continue;
        const asV = detectRtlLanguage(src) === "vhdl" ? vhdlToVerilog(src) : src;
        sourcesToParse.push(preprocessSource(asV));
      }
      sourcesToParse.push(preprocessSource(rtlSource));
    }

    const parsed = this.slicer.parseDesignIncremental(sourcesToParse);
    const parsedModHashes = parsed.moduleHashes;

    // Track per-module Salsa dependencies
    const modSymIds = this.syncModuleSymbols(parsedModHashes);
    for (const symId of modSymIds) {
      db.symbol(symId);
    }

    const modKeyHasher = new Hasher64()
      .mixString("synth-mods")
      .mixString(language)
      .mixString(topModule)
      .mixBoolean(this.pnrConfigInput.inferPla)
      .mixUint32(ppDiagnostics.length);
    for (const d of ppDiagnostics) {
      modKeyHasher.mixString(d.code).mixString(d.severity).mixString(d.message);
    }
    const sortedModNames = [...parsedModHashes.keys()].sort();
    modKeyHasher.mixUint32(sortedModNames.length);
    for (const mName of sortedModNames) {
      modKeyHasher.mixString(mName).mixString(parsedModHashes.get(mName));
    }
    const semanticModsKey = modKeyHasher.digestHex();
    const cachedByMods = this.synthFastCache.get(semanticModsKey);
    if (cachedByMods && this.getBlob<SynthBlob>(cachedByMods)) {
      this.synthFastCache.set(synthInputKey, cachedByMods);
      return { hash64: cachedByMods };
    }

    const synthOpts: SynthesisOptions = {
      topModule,
      moduleAstCache: parsed.astCache,
      optimizeAig: true,
      inferPla: this.pnrConfigInput.inferPla,
    };
    const synthResult = synthesizeVerilogToGateNetlist(parsed.design, synthOpts);

    const aig = synthResult.aig;
    const netlist = synthResult.netlist;
    const diagnostics: SynthesisDiagnostic[] = [...ppDiagnostics, ...(synthResult.diagnostics ?? [])];
    const netlistHash64 = hashNetlist64(netlist);

    this.putBlob<SynthBlob>(netlistHash64, { aig, netlist, diagnostics });
    this.synthFastCache.set(synthInputKey, netlistHash64);
    this.synthFastCache.set(semanticModsKey, netlistHash64);
    while (this.synthFastCache.size > this.maxBlobs * 2) {
      const oldest = this.synthFastCache.keys().next().value;
      if (oldest === undefined) break;
      this.synthFastCache.delete(oldest);
    }

    return { hash64: netlistHash64 };
  }

  private evalCoiLec(db: QueryDB): HashValue {
    const synthHash = db.query<HashValue>("synthesizedNetlist", TARGET_SYM_ID).hash64;
    const lecSym = db.symbol(LEC_CFG_SYM_ID);
    const verifyLec = (lecSym?.metadata["verifyLec"] as boolean | undefined) ?? this.signoffConfigInput.verifyLec;

    const synthBlob = this.getBlob<SynthBlob>(synthHash);
    if (!synthBlob) {
      throw new Error(`Missing synthesized netlist blob '${synthHash}' during COI LEC.`);
    }

    this.currentTrace.ranLec = true;
    this.checkCancelledOrThrow();

    let lec: LecResult | null = null;
    if (verifyLec) {
      if (this.verifiedConeCache.size > MAX_VERIFIED_CONE_CACHE) {
        this.verifiedConeCache.clear();
      }
      lec = verifySynthesisEquivalence(synthBlob.aig, synthBlob.netlist, {
        verifiedConeCache: this.verifiedConeCache,
        checkCancelled: this.checkCancelledOrThrow,
      });
    }

    const h = new Hasher64()
      .mixString("lec")
      .mixString(synthHash)
      .mixBoolean(verifyLec)
      .mixBoolean(lec?.equivalent)
      .mixUint32(lec?.checkedOutputs ?? 0);

    const lecHash64 = h.digestHex();
    this.putBlob<LecBlob>(lecHash64, { lec });
    return { hash64: lecHash64 };
  }

  private evalPlacedAndRouted(db: QueryDB): HashValue {
    const synthHash = db.query<HashValue>("synthesizedNetlist", TARGET_SYM_ID).hash64;
    db.symbol(PNR_CFG_SYM_ID);
    const pdkFpSym = db.symbol(PDK_FOOTPRINTS_SYM_ID);

    const synthBlob = this.getBlob<SynthBlob>(synthHash);
    if (!synthBlob) {
      throw new Error(`Missing synthesized netlist blob '${synthHash}' during PnR.`);
    }
    const { netlist } = synthBlob;
    const { placerMode, utilization, aspectRatio, techProfile, forceColdRebuild } = this.pnrConfigInput;
    const { footprints, track } = this.pdkFootprintsInput;
    const pdkFootprintsHash = String(pdkFpSym?.metadata["hash64"] ?? this.pdkFootprintsInput.hash64);

    this.currentTrace.ranPnr = true;
    this.checkCancelledOrThrow();

    const cellMacros = footprints && track ? buildMacroRecordFromFootprints(footprints, track) : undefined;
    const siteWidthDb = footprints?.siteWidthDb ?? SITE_WIDTH_DB;
    const rowHeightDb = footprints?.rowHeightDb ?? ROW_HEIGHT_DB;
    const tapCellName =
      this.pdkFootprintsInput.pdkId === "sky130A" && cellMacros?.["sky130_fd_sc_hd__tapvpwrvgnd_1"]
        ? "sky130_fd_sc_hd__tapvpwrvgnd_1"
        : undefined;
    const resolveMacroWidthDb = (cell: MappedGateCell): number => {
      const key = cell.macroName ?? cell.cellType;
      return (
        cellMacros?.[key]?.widthDb ??
        netlist.customMacros?.[key]?.widthDb ??
        cellMacros?.[cell.cellType]?.widthDb ??
        CLEANROOM_STDCELLS[cell.cellType as keyof typeof CLEANROOM_STDCELLS]?.widthDb ??
        CLEANROOM_STDCELLS.BUF_X1.widthDb
      );
    };

    const prev = this.lastCommittedPnr;
    let changedCellRatio: number | undefined;
    let canRunEco = false;
    let warmStartCoords: Map<string, { xDb: number; yDb: number; rowIndex: number }> | undefined;

    if (prev) {
      const prevById = new Map<string, { cell: MappedGateCell; placed: PlacedCellInstance; sig: string }>();
      const prevPlacedById = new Map<string, PlacedCellInstance>();
      for (const pc of prev.placement.cells) {
        prevPlacedById.set(pc.id, pc);
      }

      const prevPoolByConeSig = new Map<string, PlacedCellInstance[]>();
      const prevDffByQ = new Map<string, PlacedCellInstance>();
      for (const c of prev.netlist.cells) {
        const placed = prevPlacedById.get(c.id);
        if (!placed) continue;
        const sig = cellLogicSignature(c);
        prevById.set(c.id, { cell: c, placed, sig });
        const coneSigKey = `${coneScopePrefix(c.id)}|${sig}`;
        const arr = prevPoolByConeSig.get(coneSigKey);
        if (arr) arr.push(placed);
        else prevPoolByConeSig.set(coneSigKey, [placed]);

        if ((c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") && c.outputs["Q"]) {
          prevDffByQ.set(c.outputs["Q"], placed);
        }
      }

      const usedPrevPlaced = new Set<PlacedCellInstance>();
      const matchedCoords = new Map<string, { xDb: number; yDb: number; rowIndex: number }>();
      const unmatchedNew: Array<{ cell: MappedGateCell; sig: string }> = [];
      let matchedCount = 0;

      for (const c of netlist.cells) {
        const sig = cellLogicSignature(c);
        const exact = prevById.get(c.id);
        if (exact && exact.sig === sig && !usedPrevPlaced.has(exact.placed)) {
          usedPrevPlaced.add(exact.placed);
          matchedCoords.set(c.id, { xDb: exact.placed.xDb, yDb: exact.placed.yDb, rowIndex: exact.placed.rowIndex });
          matchedCount += 1;
        } else {
          unmatchedNew.push({ cell: c, sig });
        }
      }

      const stillUnmatched: MappedGateCell[] = [];
      for (const { cell: c, sig } of unmatchedNew) {
        const coneSigKey = `${coneScopePrefix(c.id)}|${sig}`;
        const pool = prevPoolByConeSig.get(coneSigKey);
        let reused: PlacedCellInstance | undefined;
        if (pool) {
          while (pool.length > 0) {
            const cand = pool.pop()!;
            if (!usedPrevPlaced.has(cand)) {
              reused = cand;
              break;
            }
          }
        }
        if (reused) {
          usedPrevPlaced.add(reused);
          matchedCoords.set(c.id, { xDb: reused.xDb, yDb: reused.yDb, rowIndex: reused.rowIndex });
          matchedCount += 1;
        } else if ((c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") && c.outputs["Q"]) {
          const dffPrev = prevDffByQ.get(c.outputs["Q"]);
          if (dffPrev && !usedPrevPlaced.has(dffPrev)) {
            usedPrevPlaced.add(dffPrev);
            matchedCoords.set(c.id, { xDb: dffPrev.xDb, yDb: dffPrev.yDb, rowIndex: dffPrev.rowIndex });
            matchedCount += 1;
          } else {
            stillUnmatched.push(c);
          }
        } else {
          stillUnmatched.push(c);
        }
      }

      for (const c of stillUnmatched) {
        const exactById = prevById.get(c.id);
        if (exactById && !usedPrevPlaced.has(exactById.placed) && exactById.cell.cellType === c.cellType) {
          usedPrevPlaced.add(exactById.placed);
          matchedCoords.set(c.id, {
            xDb: exactById.placed.xDb,
            yDb: exactById.placed.yDb,
            rowIndex: exactById.placed.rowIndex,
          });
          matchedCount += 1;
        }
      }

      const totalCells = Math.max(1, prev.netlist.cells.length, netlist.cells.length);
      changedCellRatio = Number(((totalCells - matchedCount) / totalCells).toFixed(4));

      let totalNewWidthDb = 0;
      let maxNewWidthDb = 0;
      for (const c of netlist.cells) {
        const w = resolveMacroWidthDb(c);
        totalNewWidthDb += w;
        if (w > maxNewWidthDb) maxNewWidthDb = w;
      }

      const maxEcoCapacityDb = prev.placement.coreWidthDb * prev.placement.numRows * 0.88;
      const sameFloorplanCfg =
        prev.utilization === utilization &&
        prev.aspectRatio === aspectRatio &&
        prev.placerMode === placerMode &&
        prev.techProfile === techProfile &&
        prev.pdkFootprintsHash === pdkFootprintsHash;

      if (
        !forceColdRebuild &&
        sameFloorplanCfg &&
        changedCellRatio <= 0.3 &&
        totalNewWidthDb <= maxEcoCapacityDb &&
        maxNewWidthDb <= prev.placement.coreWidthDb
      ) {
        canRunEco = true;
        warmStartCoords = matchedCoords;
      }
    }

    let placement: PlacementResult;
    let routing: RoutingResult;

    const isSky130Foundry =
      this.pdkFootprintsInput.pdkId === "sky130A" &&
      Boolean(this.pdkFootprintsInput.footprints?.cells["sky130_fd_sc_hd__tapvpwrvgnd_1"]);
    const sky130RouteOpts = isSky130Foundry
      ? {
          layerWireWidthsDb: [160, 160, 300, 300] as const,
          layerTrackStrides: [1, 1, 2, 2] as const,
          blockM1PowerRails: true,
        }
      : {};
    if (canRunEco && prev) {
      this.currentTrace.pnrMode = "eco";
      this.currentTrace.changedCellRatio = changedCellRatio;
      placement = placeGateNetlist(netlist, {
        utilization,
        aspectRatio,
        placerMode,
        cellMacros,
        siteWidthDb,
        rowHeightDb,
        tapCellName,
        tapCellPitchDb: 14000,
        warmStartCoords,
        fixedCoreBounds: {
          coreWidthDb: prev.placement.coreWidthDb,
          coreHeightDb: prev.placement.coreHeightDb,
          numRows: prev.placement.numRows,
        },
        checkCancelled: this.checkCancelledOrThrow,
      });
      routing = routePlacedDesign(placement, {
        ecoSeed: { prevPlacement: prev.placement, prevRouting: prev.routing },
        maxRipupIterations: 1,
        ripupTimeBudgetMs: 35,
        techProfile,
        trackPitchDb: siteWidthDb,
        padlessMacro: this.pnrConfigInput.padlessMacro,
        ...sky130RouteOpts,
        checkCancelled: this.checkCancelledOrThrow,
      });
    } else {
      this.currentTrace.pnrMode = "cold";
      this.currentTrace.changedCellRatio = changedCellRatio;
      placement = placeGateNetlist(netlist, {
        utilization,
        aspectRatio,
        placerMode,
        cellMacros,
        siteWidthDb,
        rowHeightDb,
        tapCellName,
        tapCellPitchDb: 14000,
        checkCancelled: this.checkCancelledOrThrow,
      });
      routing = routePlacedDesign(placement, {
        techProfile,
        trackPitchDb: siteWidthDb,
        padlessMacro: this.pnrConfigInput.padlessMacro,
        ...sky130RouteOpts,
        checkCancelled: this.checkCancelledOrThrow,
      });
    }

    this.lastCommittedPnr = {
      netlist,
      placement,
      routing,
      utilization,
      aspectRatio,
      placerMode,
      techProfile,
      pdkFootprintsHash,
    };

    const pnrHash64 = new Hasher64()
      .mixString("pnr")
      .mixString(hashPlacement64(placement))
      .mixString(hashRouting64(routing))
      .digestHex();

    this.putBlob<PnrBlob>(pnrHash64, { placement, routing, changedCellRatio });
    return { hash64: pnrHash64 };
  }

  private evalAssembledTapeout(db: QueryDB): HashValue {
    const pnrHash = db.query<HashValue>("placedAndRouted", TARGET_SYM_ID).hash64;
    const lecHash = db.query<HashValue>("coiLec", TARGET_SYM_ID).hash64;
    const synthHash = db.query<HashValue>("synthesizedNetlist", TARGET_SYM_ID).hash64;
    const fpSym = db.symbol(PDK_FOOTPRINTS_SYM_ID);
    const tmSym = db.symbol(PDK_TIMING_MACROS_SYM_ID);

    const pnrBlob = this.getBlob<PnrBlob>(pnrHash);
    const lecBlob = this.getBlob<LecBlob>(lecHash);
    const synthBlob = this.getBlob<SynthBlob>(synthHash);
    if (!pnrBlob || !lecBlob || !synthBlob) {
      throw new Error("Missing upstream blobs during GDSII tapeout assembly.");
    }

    this.currentTrace.ranAssemble = true;
    this.checkCancelledOrThrow();

    const { footprints, track } = this.pdkFootprintsInput;
    const { streamedMacros } = this.pdkTimingMacrosInput;

    let cellMacrosByFoundryName: Record<string, StdCellMacro> | undefined;
    let fillerName: string | undefined;
    let ioPadName: string | undefined;
    let dbUnitInMeters: number | undefined;

    if (footprints && track) {
      const proxyMacros = buildMacroRecordFromFootprints(footprints, track);
      const macrosByName: Record<string, StdCellMacro> = {};
      for (const m of Object.values(proxyMacros)) {
        macrosByName[m.name] = m;
      }
      if (streamedMacros) {
        for (const [fName, gdsStruct] of Object.entries(streamedMacros)) {
          const base = macrosByName[fName];
          if (base) {
            macrosByName[fName] = { ...base, structure: gdsStruct };
          } else {
            macrosByName[fName] = {
              name: fName,
              widthDb: footprints.cells[fName]?.widthDb ?? footprints.siteWidthDb,
              heightDb: footprints.cells[fName]?.heightDb ?? footprints.rowHeightDb,
              areaUm2: footprints.cells[fName]?.areaUm2 ?? 1.0,
              pins: footprints.cells[fName]?.pins ?? {},
              structure: gdsStruct,
            };
          }
        }
      }
      cellMacrosByFoundryName = macrosByName;
      fillerName = track.stdCellMap.FILL_X1?.foundryCell ?? "FILL_X1";
      ioPadName = track.stdCellMap.IO_PAD?.foundryCell ?? "IO_PAD";
      dbUnitInMeters = footprints.dbUnitToUm * 1e-6;
    }

    const drcRes = this.tileDrc.checkIncremental(pnrBlob.placement, pnrBlob.routing, {
      cellMacros: cellMacrosByFoundryName,
      fillerName,
      ioPadName,
      forceCold: this.pnrConfigInput.forceColdRebuild,
      techProfile: this.pnrConfigInput.techProfile,
      padlessMacro: this.pnrConfigInput.padlessMacro,
    });

    const gdsLayerMap = this.pdkFootprintsInput.pdkId === "sky130A" ? SKY130A_ROUTING_GDS_LAYER_MAP : undefined;
    const tapeout = assembleTapeoutFromPlacement(synthBlob.netlist, lecBlob.lec, pnrBlob.placement, pnrBlob.routing, {
      cellMacros: cellMacrosByFoundryName,
      fillerName,
      ioPadName,
      dbUnitInMeters,
      gdsLayerMap,
      techProfile: this.pnrConfigInput.techProfile,
      padlessMacro: this.pnrConfigInput.padlessMacro,
      synthesisDiagnostics: synthBlob.diagnostics,
      precomputedDrcDiagnostics: drcRes.diagnostics,
      renderPng: false,
    });

    const tapeoutHash64 = new Hasher64()
      .mixString("tapeout")
      .mixString(pnrHash)
      .mixString(lecHash)
      .mixString(String(fpSym?.metadata["hash64"] ?? ""))
      .mixString(String(tmSym?.metadata["hash64"] ?? ""))
      .mixUint32(tapeout.gdsBytes.byteLength)
      .mixUint32(tapeout.drcDiagnostics.length)
      .mixUint32(tapeout.synthesisDiagnostics?.length ?? 0)
      .digestHex();

    this.putBlob<TapeoutBlob>(tapeoutHash64, { tapeout });
    return { hash64: tapeoutHash64 };
  }

  private evalStaAndThermal(db: QueryDB): HashValue {
    const synthHash = db.query<HashValue>("synthesizedNetlist", TARGET_SYM_ID).hash64;
    const pnrHash = db.query<HashValue>("placedAndRouted", TARGET_SYM_ID).hash64;
    const tmSym = db.symbol(PDK_TIMING_MACROS_SYM_ID);
    const signoffSym = db.symbol(SIGNOFF_CFG_SYM_ID);

    const synthBlob = this.getBlob<SynthBlob>(synthHash);
    const pnrBlob = this.getBlob<PnrBlob>(pnrHash);
    if (!synthBlob || !pnrBlob) {
      throw new Error("Missing upstream blobs during STA & electro-thermal signoff.");
    }

    this.currentTrace.ranStaThermal = true;
    this.checkCancelledOrThrow();

    const clockPeriodNs =
      (signoffSym?.metadata["clockPeriodNs"] as number | undefined) ?? this.signoffConfigInput.clockPeriodNs;
    const { streamedLib } = this.pdkTimingMacrosInput;
    const { track } = this.pdkFootprintsInput;

    let liberty: LibertyLibrary | undefined;
    if (streamedLib && Object.keys(streamedLib.cells).length > 0) {
      const remapped = track ? remapLibertyToCanonical(streamedLib, track) : streamedLib;
      if (Object.keys(remapped.cells).length > 0) {
        liberty = remapped;
      }
    }

    let spef = this.lastExtractedSpef?.key === pnrHash ? this.lastExtractedSpef.spef : undefined;
    if (!spef) {
      spef = extractRoutedSpefDesign(pnrBlob.routing, pnrBlob.placement);
      this.lastExtractedSpef = { key: pnrHash, spef };
    }
    const { result: sta } = this.incrementalSta.run(synthBlob.netlist, {
      liberty,
      clockPeriodNs,
      spef,
    });
    const thermal = runElectroThermalDieAnalysis(pnrBlob.placement);

    let maxGridTemp = -Infinity;
    for (let i = 0; i < thermal.tempGridC.length; i++) {
      const t = thermal.tempGridC[i]!;
      if (t > maxGridTemp) maxGridTemp = t;
    }

    const staThermalHash64 = new Hasher64()
      .mixString("sta-thermal")
      .mixString(synthHash)
      .mixString(pnrHash)
      .mixString(String(tmSym?.metadata["hash64"] ?? ""))
      .mixNumber(clockPeriodNs)
      .mixNumber(sta.maxFreqMHz)
      .mixUint32(sta.criticalPathCells.length)
      .mixUint32(thermal.gridNx)
      .mixUint32(thermal.gridNy)
      .mixNumber(Number.isFinite(maxGridTemp) ? maxGridTemp : 0)
      .digestHex();

    this.putBlob<StaThermalBlob>(staThermalHash64, { sta, thermal });
    return { hash64: staThermalHash64 };
  }

  private evalScene3d(db: QueryDB): HashValue {
    const tapeoutHash = db.query<HashValue>("assembledTapeout", TARGET_SYM_ID).hash64;
    const staThermalHash = db.query<HashValue>("staAndThermal", TARGET_SYM_ID).hash64;
    const viewSym = db.symbol(VIEW_CFG_SYM_ID);

    const tapeoutBlob = this.getBlob<TapeoutBlob>(tapeoutHash);
    const staThermalBlob = this.getBlob<StaThermalBlob>(staThermalHash);
    if (!tapeoutBlob || !staThermalBlob) {
      throw new Error("Missing upstream blobs during 3D scene extraction.");
    }

    this.currentTrace.ranScene3d = true;
    this.checkCancelledOrThrow();

    const includeThermal =
      (viewSym?.metadata["includeThermal"] as boolean | undefined) ?? this.signoffConfigInput.includeThermal;
    const includeCriticalPath =
      (viewSym?.metadata["includeCriticalPath"] as boolean | undefined) ?? this.signoffConfigInput.includeCriticalPath;
    const dieStyle = (viewSym?.metadata["dieStyle"] as GdsiiDieStyle | undefined) ?? this.signoffConfigInput.dieStyle;
    const maxPolygons = (viewSym?.metadata["maxPolygons"] as number | undefined) ?? this.signoffConfigInput.maxPolygons;

    const baseSceneKey = `${tapeoutHash}:${maxPolygons ?? 30000}`;
    let baseScene = this.lastBaseScene3d?.key === baseSceneKey ? this.lastBaseScene3d.scene : undefined;
    if (!baseScene) {
      if (tapeoutBlob.tapeout.netlist.cells.length > 1500 || this.pnrConfigInput.forceColdRebuild) {
        this.incremental3dCache.reset();
        baseScene = extractFastTapeoutBaseScene(
          tapeoutBlob.tapeout,
          maxPolygons !== undefined ? { maxPolygons } : undefined,
        );
      } else {
        baseScene = extractIncrementalTapeoutBaseScene(
          tapeoutBlob.tapeout,
          this.incremental3dCache,
          maxPolygons !== undefined ? { maxPolygons } : undefined,
        ).scene;
      }
      this.lastBaseScene3d = { key: baseSceneKey, scene: baseScene };
    }

    const { components, tour } = extractTapeout3dSceneWithOverlays(
      tapeoutBlob.tapeout,
      staThermalBlob.sta,
      staThermalBlob.thermal,
      {
        includeThermal,
        includeCriticalPath,
        precomputedBaseScene: baseScene,
        ...(maxPolygons !== undefined ? { maxPolygons } : {}),
      },
    );

    const sceneHash64 = new Hasher64()
      .mixString("scene3d")
      .mixString(tapeoutHash)
      .mixString(staThermalHash)
      .mixBoolean(includeThermal)
      .mixBoolean(includeCriticalPath)
      .mixString(dieStyle)
      .mixNumber(maxPolygons ?? 30000)
      .mixUint32(components.length)
      .mixString(tour?.id)
      .digestHex();

    this.putBlob<Scene3dBlob>(sceneHash64, { components, tour });
    return { hash64: sceneHash64 };
  }

  /**
   * Executes the incremental RTL-to-GDSII Salsa query pipeline for the given run options,
   * automatically selecting `"cache-hit"`, `"backdated"`, `"sta-only"`, `"eco-pnr"`, or `"cold-pnr"`.
   */
  public run(options: TapeoutSessionRunOptions): TapeoutSessionResult {
    if (this.disposed) {
      throw new Error("TapeoutIncrementalSession has been disposed.");
    }
    const t0 = nowMs();

    const language = options.language ?? detectRtlLanguage(options.rtlSource);
    const extraSources = options.extraSources ?? [];
    const topModule = options.topModule;
    const placerMode = options.placerMode ?? "auto";
    const utilization = Math.min(0.9, Math.max(0.2, options.utilization ?? 0.65));
    const aspectRatio = Math.max(0.4, Math.min(2.5, options.aspectRatio ?? 1.0));
    const techProfile = options.techProfile ?? "modern";
    const isCleanroomPdk = !options.pdkData?.pdkId || options.pdkData.pdkId === "cleanroom-180";
    const inferPla = options.inferPla ?? isCleanroomPdk;
    const padlessMacro = options.padlessMacro === true;
    const clockPeriodNs = options.clockPeriodNs ?? 2.5;
    const verifyLec = options.verifyLec !== false;
    const dieStyle: GdsiiDieStyle = options.dieStyle ?? "optical-microscope";
    const includeThermal = options.includeThermal !== false;
    const includeCriticalPath = options.includeCriticalPath !== false;
    const maxPolygons = options.maxPolygons;
    const forceColdRebuild = options.forceColdRebuild === true;

    const activeHash = new Hasher64()
      .mixString(options.rtlSource)
      .mixString(language)
      .mixString(hashObjectCanonical(options.defines))
      .mixString(hashObjectCanonical(options.includeFiles))
      .digestHex();

    const companionHasher = new Hasher64().mixUint32(extraSources.length);
    for (let i = 0; i < extraSources.length; i++) {
      companionHasher.mixString(extraSources[i]);
    }
    const companionHash = companionHasher.digestHex();

    const pnrNonce = forceColdRebuild ? ++this.coldRebuildNonce : 0;
    const pnrHash = new Hasher64()
      .mixString(topModule)
      .mixString(placerMode)
      .mixNumber(utilization)
      .mixNumber(aspectRatio)
      .mixString(techProfile)
      .mixBoolean(inferPla)
      .mixBoolean(padlessMacro)
      .mixBoolean(forceColdRebuild)
      .mixUint32(pnrNonce)
      .digestHex();

    const signoffHash = new Hasher64()
      .mixNumber(clockPeriodNs)
      .mixBoolean(verifyLec)
      .mixString(dieStyle)
      .mixBoolean(includeThermal)
      .mixBoolean(includeCriticalPath)
      .mixNumber(maxPolygons ?? 30000)
      .digestHex();

    const fpHash = new Hasher64()
      .mixString(options.pdkData?.pdkId)
      .mixString(options.pdkData?.trackId)
      .mixString(hashObjectCanonical(options.pdkData?.footprints))
      .mixString(hashObjectCanonical(options.pdkData?.track))
      .digestHex();

    const tmHash = new Hasher64()
      .mixString(options.pdkData?.pdkId)
      .mixString(options.pdkData?.trackId)
      .mixString(options.pdkData?.cornerId)
      .mixString(hashObjectCanonical(options.pdkData?.streamedLib))
      .mixString(hashObjectCanonical(options.pdkData?.streamedMacros))
      .digestHex();

    const changedIds = new Set<SymbolId>();

    if (activeHash !== this.activeRtlInput.hash64) {
      this.activeRtlInput = {
        hash64: activeHash,
        rtlSource: options.rtlSource,
        language,
        defines: options.defines,
        includeFiles: options.includeFiles,
      };
      this.index.symbols.get(ACTIVE_RTL_SYM_ID)!.metadata = { hash64: activeHash };
      changedIds.add(ACTIVE_RTL_SYM_ID);
    }

    if (forceColdRebuild) {
      this.tileDrc.reset();
      this.incrementalSta.reset();
      this.incremental3dCache.reset();
      this.lastBaseScene3d = null;
      this.lastExtractedSpef = null;
    }

    if (companionHash !== this.companionRtlInput.hash64) {
      this.companionRtlInput = { hash64: companionHash, extraSources: [...extraSources] };
      this.index.symbols.get(COMPANION_RTL_SYM_ID)!.metadata = { hash64: companionHash };
      changedIds.add(COMPANION_RTL_SYM_ID);
    }

    if (pnrHash !== this.pnrConfigInput.hash64) {
      this.pnrConfigInput = {
        hash64: pnrHash,
        topModule,
        placerMode,
        utilization,
        aspectRatio,
        techProfile,
        inferPla,
        padlessMacro,
        forceColdRebuild,
      };
      this.index.symbols.get(PNR_CFG_SYM_ID)!.metadata = {
        hash64: pnrHash,
        topModule,
        placerMode,
        utilization,
        aspectRatio,
        techProfile,
        inferPla,
        padlessMacro,
        forceColdRebuild,
      };
      changedIds.add(PNR_CFG_SYM_ID);
    }

    if (clockPeriodNs !== this.signoffConfigInput.clockPeriodNs) {
      this.index.symbols.get(SIGNOFF_CFG_SYM_ID)!.metadata = { clockPeriodNs };
      changedIds.add(SIGNOFF_CFG_SYM_ID);
    }
    if (verifyLec !== this.signoffConfigInput.verifyLec || this.signoffConfigInput.hash64 === "") {
      this.index.symbols.get(LEC_CFG_SYM_ID)!.metadata = { verifyLec };
      changedIds.add(LEC_CFG_SYM_ID);
    }
    if (
      dieStyle !== this.signoffConfigInput.dieStyle ||
      includeThermal !== this.signoffConfigInput.includeThermal ||
      includeCriticalPath !== this.signoffConfigInput.includeCriticalPath ||
      maxPolygons !== this.signoffConfigInput.maxPolygons ||
      this.signoffConfigInput.hash64 === ""
    ) {
      this.index.symbols.get(VIEW_CFG_SYM_ID)!.metadata = {
        dieStyle,
        includeThermal,
        includeCriticalPath,
        maxPolygons,
      };
      changedIds.add(VIEW_CFG_SYM_ID);
    }
    if (signoffHash !== this.signoffConfigInput.hash64) {
      this.signoffConfigInput = {
        hash64: signoffHash,
        clockPeriodNs,
        verifyLec,
        dieStyle,
        includeThermal,
        includeCriticalPath,
        maxPolygons,
      };
    }

    if (fpHash !== this.pdkFootprintsInput.hash64) {
      this.pdkFootprintsInput = {
        hash64: fpHash,
        pdkId: options.pdkData?.pdkId,
        trackId: options.pdkData?.trackId,
        footprints: options.pdkData?.footprints,
        track: options.pdkData?.track,
      };
      this.index.symbols.get(PDK_FOOTPRINTS_SYM_ID)!.metadata = { hash64: fpHash };
      changedIds.add(PDK_FOOTPRINTS_SYM_ID);
    }

    if (tmHash !== this.pdkTimingMacrosInput.hash64) {
      this.pdkTimingMacrosInput = {
        hash64: tmHash,
        pdkId: options.pdkData?.pdkId,
        trackId: options.pdkData?.trackId,
        cornerId: options.pdkData?.cornerId,
        streamedLib: options.pdkData?.streamedLib,
        streamedMacros: options.pdkData?.streamedMacros,
      };
      this.index.symbols.get(PDK_TIMING_MACROS_SYM_ID)!.metadata = { hash64: tmHash };
      changedIds.add(PDK_TIMING_MACROS_SYM_ID);
    }

    if (changedIds.size > 0) {
      this.engine.invalidate(changedIds);
    }

    this.currentTrace = {
      ranSynth: false,
      ranLec: false,
      ranPnr: false,
      pnrMode: null,
      changedCellRatio: undefined,
      ranAssemble: false,
      ranStaThermal: false,
      ranScene3d: false,
    };

    const statsBefore = this.engine.getStats();

    const sceneHash = this.engine.query<HashValue>("scene3d", TARGET_SYM_ID).hash64;
    const assembledHash = this.engine.query<HashValue>("assembledTapeout", TARGET_SYM_ID).hash64;
    const staThermalHash = this.engine.query<HashValue>("staAndThermal", TARGET_SYM_ID).hash64;

    const statsAfter = this.engine.getStats();
    const recomputesDelta = statsAfter.recomputes - statsBefore.recomputes;
    const backdateDelta = statsAfter.backdateHits - statsBefore.backdateHits;

    let lastMode: TapeoutExecutionMode;
    if (this.currentTrace.ranPnr) {
      lastMode = this.currentTrace.pnrMode === "eco" ? "eco-pnr" : "cold-pnr";
    } else if (!this.currentTrace.ranAssemble && this.currentTrace.ranStaThermal) {
      lastMode = "sta-only";
    } else if (backdateDelta > 0 && !this.currentTrace.ranAssemble && !this.currentTrace.ranStaThermal) {
      lastMode = "backdated";
    } else if (recomputesDelta === 0 && backdateDelta === 0) {
      lastMode = "cache-hit";
    } else if (backdateDelta > 0) {
      lastMode = "backdated";
    } else {
      lastMode = "cache-hit";
    }

    const tapeoutBlob = this.getBlob<TapeoutBlob>(assembledHash);
    const staThermalBlob = this.getBlob<StaThermalBlob>(staThermalHash);
    const sceneBlob = this.getBlob<Scene3dBlob>(sceneHash);

    if (!tapeoutBlob || !staThermalBlob || !sceneBlob) {
      throw new Error("Incremental tapeout pipeline completed without producing required output blobs.");
    }

    return {
      tapeout: tapeoutBlob.tapeout,
      sta: staThermalBlob.sta,
      thermal: staThermalBlob.thermal,
      components: sceneBlob.components,
      tour: sceneBlob.tour,
      stats: {
        salsaRecomputes: recomputesDelta,
        salsaBackdateHits: backdateDelta,
        lastMode,
        elapsedMs: Number((nowMs() - t0).toFixed(3)),
        changedCellRatio: this.currentTrace.changedCellRatio,
      },
    };
  }

  /**
   * Releases all cached `AigGraph` WASM/memory handles, clears Salsa memos,
   * COI caches, and CST slices.
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const v of this.blobStore.values()) {
      const maybeSynth = v as Partial<SynthBlob> | undefined;
      if (maybeSynth?.aig && typeof (maybeSynth.aig as { dispose?: () => void }).dispose === "function") {
        try {
          (maybeSynth.aig as { dispose: () => void }).dispose();
        } catch {
          // Ignore cleanup errors
        }
      }
    }
    this.blobStore.clear();
    this.synthFastCache.clear();
    this.verifiedConeCache.clear();
    this.slicer.dispose();
    this.tileDrc.reset();
    this.incrementalSta.reset();
    this.incremental3dCache.reset();
    this.moduleSymIds.clear();
    this.engine.clearMemos();
    this.lastCommittedPnr = null;
    this.lastBaseScene3d = null;
    this.lastExtractedSpef = null;
  }
}
