// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Headless Interactive Schematic Editor Controller.
 *
 * Provides grid-snapped symbol placement, rubber-band symbol move/rotate,
 * orthogonal L-wire routing with collinear merging and automatic T-junction
 * insertion, undo/redo history, live netlist & ERC evaluation, `.kicad_sch`
 * S-expression export, and forward ECO synchronization to `.kicad_pcb` boards.
 */

import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { verifySchematicPcbConsistency } from "../consistency.js";
import { deterministicUuid, exportToKiCadPcb, exportToKiCadSchematic } from "../export.js";
import { applyKiCadEcoToBoard, computeKiCadSchematicToBoardEco, type KiCadEcoPlan } from "../interop/kicad-tgg.js";
import { lintKiCadSchematic } from "../lints/index.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../parser/kicad-parser.js";
import { extractSchematicNetlist, type SchematicNetlistResult } from "../schematic-netlist.js";
import type {
  KiCadBoard,
  KiCadDiagnostic,
  KiCadLabel,
  KiCadLibPin,
  KiCadLibSymbol,
  KiCadNoConnect,
  KiCadPinElectricalType,
  KiCadSchematic,
  KiCadSymbolInstance,
  KiCadSymbolPinInstance,
  KiCadWire,
} from "../types.js";

/** Default KiCad schematic grid pitch in millimeters (50 mil). */
export const DEFAULT_SCHEMATIC_GRID_MM = 1.27;

const GEOM_EPS = 0.02;

/** Alias for KiCad board AST matching schematic-to-PCB ECO workflows. */
export type KiCadPCB = KiCadBoard;

export interface SchematicPoint {
  x: number;
  y: number;
}

export interface SchematicEditorOptions {
  /** Schematic grid spacing in mm (defaults to `1.27` mm / 50 mil). */
  gridMm?: number;
  /** Stretch wire endpoints terminating on moved/rotated symbol pins (defaults to `true`). */
  rubberBandWires?: boolean;
  /** Enable K3007 grid-alignment checks inside `runLiveErc()` (defaults to `false`). */
  checkGridInErc?: boolean;
  /** Version string for newly created schematics (defaults to `"20231120"`). */
  version?: string;
  /** Generator string for newly created schematics (defaults to `"modelscript"`). */
  generator?: string;
}

export type SchematicWireMode = "hv" | "vh" | "straight";

export type SchematicLabelKind = "local" | "global" | "hierarchical";

export interface SchematicPinSpec {
  number: string;
  name?: string;
  /** Pin tip offset relative to symbol origin in sheet coordinates (mm, Y-down). */
  x: number;
  /** Pin tip offset relative to symbol origin in sheet coordinates (mm, Y-down). */
  y: number;
  electricalType?: KiCadPinElectricalType;
  rotation?: number;
}

export interface PlaceSymbolSpec {
  libId: string;
  refdes: string;
  value?: string;
  footprint?: string;
  x: number;
  y: number;
  rotation?: number;
  mirror?: "x" | "y";
  unit?: number;
  convert?: number;
  pins?: SchematicPinSpec[];
}

export type SchematicSelectionItem =
  | { kind: "symbol"; refDes: string; uuid?: string }
  | { kind: "wire"; index: number; uuid?: string }
  | { kind: "label"; index: number; uuid?: string }
  | { kind: "junction"; index: number }
  | { kind: "no_connect"; index: number };

export type SchematicEditCommand =
  | { type: "place_symbol"; spec: PlaceSymbolSpec }
  | { type: "move_symbol"; target: string; x: number; y: number; rubberBand?: boolean }
  | { type: "rotate_symbol"; target: string; angleDeg: number; absolute?: boolean; rubberBand?: boolean }
  | { type: "delete_symbol"; target: string }
  | { type: "add_wire"; from: SchematicPoint; to: SchematicPoint; mode?: SchematicWireMode }
  | { type: "delete_wire"; target: string | number }
  | { type: "add_label"; name: string; x: number; y: number; kind?: SchematicLabelKind; angle?: number }
  | { type: "add_power_symbol"; netName: string; x: number; y: number }
  | { type: "add_no_connect"; x: number; y: number };

export interface SchematicEditorStateSnapshot {
  schematic: KiCadSchematic;
  netlist: SchematicNetlistResult;
  erc: KiCadDiagnostic[];
  canUndo: boolean;
  canRedo: boolean;
  selection: SchematicSelectionItem[];
  gridMm: number;
}

export type SchematicEditorListener = (state: SchematicEditorStateSnapshot) => void;

export interface SchematicBoardSyncResult {
  eco: KiCadEcoPlan;
  board: KiCadBoard;
  pcbSource: string;
  diagnostics: KiCadDiagnostic[];
}

interface HistorySnapshot {
  schematic: KiCadSchematic;
  selection: SchematicSelectionItem[];
}

function roundCoord(v: number): number {
  const rounded = Math.round(v * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function samePt(a: readonly [number, number], b: readonly [number, number], eps = GEOM_EPS): boolean {
  return Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps;
}

function normalizeAngleDeg(deg: number): number {
  const norm = ((deg % 360) + 360) % 360;
  return Object.is(norm, -0) ? 0 : roundCoord(norm);
}

function transformLibPinToSheet(
  symAt: readonly [number, number],
  symRotDeg: number,
  mirror: "x" | "y" | undefined,
  pinAt: readonly [number, number],
): [number, number] {
  // KiCad lib_symbols use Y-up; schematic sheets use Y-down.
  let lx = pinAt[0];
  let ly = -pinAt[1];
  if (mirror === "x") ly = -ly;
  else if (mirror === "y") lx = -lx;
  const rad = (-symRotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = lx * cos - ly * sin;
  const ry = lx * sin + ly * cos;
  return [roundCoord(symAt[0] + rx), roundCoord(symAt[1] + ry)];
}

function rotateSheetOffset(offset: readonly [number, number], deltaDeg: number): [number, number] {
  const rad = (-deltaDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [roundCoord(offset[0] * cos - offset[1] * sin), roundCoord(offset[0] * sin + offset[1] * cos)];
}

function pointStrictlyOnSegment(
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
  eps = GEOM_EPS,
): boolean {
  if (samePt(p, a, eps) || samePt(p, b, eps)) return false;
  const minX = Math.min(a[0], b[0]) - eps;
  const maxX = Math.max(a[0], b[0]) + eps;
  const minY = Math.min(a[1], b[1]) - eps;
  const maxY = Math.max(a[1], b[1]) + eps;
  if (p[0] < minX || p[0] > maxX || p[1] < minY || p[1] > maxY) return false;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len <= eps) return false;
  const cross = Math.abs((p[0] - a[0]) * dy - (p[1] - a[1]) * dx);
  return cross / len <= eps;
}

function cloneLibPin(pin: KiCadLibPin): KiCadLibPin {
  const copy: KiCadLibPin = {
    number: pin.number,
    name: pin.name,
    electricalType: pin.electricalType,
    at: [pin.at[0], pin.at[1]],
    rotation: pin.rotation,
  };
  if (pin.unit !== undefined) copy.unit = pin.unit;
  if (pin.convert !== undefined) copy.convert = pin.convert;
  return copy;
}

function cloneLibSymbol(sym: KiCadLibSymbol): KiCadLibSymbol {
  const copy: KiCadLibSymbol = {
    libId: sym.libId,
    isPower: sym.isPower,
    pins: sym.pins.map(cloneLibPin),
  };
  if (sym.extends !== undefined) copy.extends = sym.extends;
  return copy;
}

function cloneSymbolInstance(sym: KiCadSymbolInstance): KiCadSymbolInstance {
  const copy: KiCadSymbolInstance = {
    libId: sym.libId,
    refDes: sym.refDes,
    value: sym.value,
    at: [sym.at[0], sym.at[1]],
    rotation: sym.rotation,
    pins: sym.pins.map((p) => ({
      number: p.number,
      name: p.name,
      electricalType: p.electricalType,
      sheetPos: [p.sheetPos[0], p.sheetPos[1]],
    })),
  };
  if (sym.footprint !== undefined) copy.footprint = sym.footprint;
  if (sym.simDevice !== undefined) copy.simDevice = sym.simDevice;
  if (sym.simParams !== undefined) copy.simParams = sym.simParams;
  if (sym.simPins !== undefined) copy.simPins = sym.simPins;
  if (sym.simLibrary !== undefined) copy.simLibrary = sym.simLibrary;
  if (sym.simName !== undefined) copy.simName = sym.simName;
  if (sym.simType !== undefined) copy.simType = sym.simType;
  if (sym.unit !== undefined) copy.unit = sym.unit;
  if (sym.convert !== undefined) copy.convert = sym.convert;
  if (sym.dnp !== undefined) copy.dnp = sym.dnp;
  if (sym.inBom !== undefined) copy.inBom = sym.inBom;
  if (sym.onBoard !== undefined) copy.onBoard = sym.onBoard;
  if (sym.mirror !== undefined) copy.mirror = sym.mirror;
  if (sym.span !== undefined) copy.span = { ...sym.span };
  if (sym.instances !== undefined) {
    copy.instances = sym.instances.map((inst) => {
      const entry = { project: inst.project, path: inst.path, reference: inst.reference };
      return inst.unit !== undefined ? { ...entry, unit: inst.unit } : entry;
    });
  }
  return copy;
}

function cloneSchematic(sch: KiCadSchematic): KiCadSchematic {
  const libSymbols: Record<string, KiCadLibSymbol> = {};
  for (const [k, v] of Object.entries(sch.libSymbols)) {
    libSymbols[k] = cloneLibSymbol(v);
  }
  const copy: KiCadSchematic = {
    kind: "kicad_sch",
    version: sch.version,
    generator: sch.generator,
    libSymbols,
    symbols: sch.symbols.map(cloneSymbolInstance),
    wires: sch.wires.map((w) => ({ start: [w.start[0], w.start[1]], end: [w.end[0], w.end[1]] })),
    junctions: sch.junctions.map((j) => ({ at: [j.at[0], j.at[1]] })),
    noConnects: sch.noConnects.map((nc) => ({ at: [nc.at[0], nc.at[1]] })),
    labels: sch.labels.map((l) => ({ kind: l.kind, name: l.name, at: [l.at[0], l.at[1]] })),
    diagnostics: sch.diagnostics.map((d) => ({ ...d })),
  };
  if (sch.buses !== undefined) {
    copy.buses = sch.buses.map((b) => ({ start: [b.start[0], b.start[1]], end: [b.end[0], b.end[1]] }));
  }
  if (sch.busEntries !== undefined) {
    copy.busEntries = sch.busEntries.map((be) => ({ at: [be.at[0], be.at[1]], size: [be.size[0], be.size[1]] }));
  }
  if (sch.busAliases !== undefined) {
    copy.busAliases = sch.busAliases.map((ba) => ({ name: ba.name, members: [...ba.members] }));
  }
  if (sch.ercExclusions !== undefined) {
    copy.ercExclusions = [...sch.ercExclusions];
  }
  return copy;
}

function tryMergeCollinearWires(a: KiCadWire, b: KiCadWire, eps = GEOM_EPS): KiCadWire | null {
  const dxA = a.end[0] - a.start[0];
  const dyA = a.end[1] - a.start[1];
  const lenA = Math.hypot(dxA, dyA);
  const dxB = b.end[0] - b.start[0];
  const dyB = b.end[1] - b.start[1];
  const lenB = Math.hypot(dxB, dyB);
  if (lenA <= eps || lenB <= eps) return null;

  const ux = dxA / lenA;
  const uy = dyA / lenA;

  const distB1 = Math.abs((b.start[0] - a.start[0]) * uy - (b.start[1] - a.start[1]) * ux);
  const distB2 = Math.abs((b.end[0] - a.start[0]) * uy - (b.end[1] - a.start[1]) * ux);
  if (distB1 > eps || distB2 > eps) return null;

  const tb1 = (b.start[0] - a.start[0]) * ux + (b.start[1] - a.start[1]) * uy;
  const tb2 = (b.end[0] - a.start[0]) * ux + (b.end[1] - a.start[1]) * uy;
  const minB = Math.min(tb1, tb2);
  const maxB = Math.max(tb1, tb2);

  if (lenA < minB - eps || maxB < -eps) return null;

  const minT = Math.min(0, minB);
  const maxT = Math.max(lenA, maxB);
  return {
    start: [roundCoord(a.start[0] + minT * ux), roundCoord(a.start[1] + minT * uy)],
    end: [roundCoord(a.start[0] + maxT * ux), roundCoord(a.start[1] + maxT * uy)],
  };
}

function mapLabelKind(kind?: SchematicLabelKind | KiCadLabel["kind"]): KiCadLabel["kind"] {
  switch (kind) {
    case "global":
    case "global_label":
      return "global_label";
    case "hierarchical":
    case "hierarchical_label":
      return "hierarchical_label";
    case "local":
    case "label":
    default:
      return "label";
  }
}

/**
 * Stateful headless controller for interactive KiCad schematic editing.
 */
export class SchematicEditorController {
  private sch: KiCadSchematic;
  private readonly gridMm: number;
  private readonly rubberBandWires: boolean;
  private readonly checkGridInErc: boolean;
  private readonly undoStack: HistorySnapshot[] = [];
  private readonly redoStack: HistorySnapshot[] = [];
  private selection: SchematicSelectionItem[] = [];
  private readonly listeners = new Set<SchematicEditorListener>();

  constructor(sourceOrSch?: string | KiCadSchematic, options?: SchematicEditorOptions) {
    this.gridMm = options?.gridMm && options.gridMm > 0 ? options.gridMm : DEFAULT_SCHEMATIC_GRID_MM;
    this.rubberBandWires = options?.rubberBandWires ?? true;
    this.checkGridInErc = options?.checkGridInErc ?? false;

    if (typeof sourceOrSch === "string") {
      this.sch = parseKiCadSchematic(sourceOrSch);
    } else if (sourceOrSch) {
      this.sch = cloneSchematic(sourceOrSch);
    } else {
      this.sch = {
        kind: "kicad_sch",
        version: options?.version ?? "20231120",
        generator: options?.generator ?? "modelscript",
        libSymbols: {},
        symbols: [],
        wires: [],
        junctions: [],
        noConnects: [],
        labels: [],
        diagnostics: [],
      };
    }
  }

  /** Returns the configured schematic grid spacing in millimeters. */
  getGridMm(): number {
    return this.gridMm;
  }

  /** Snaps a point to the active schematic grid (`gridMm`, default `1.27 mm`). */
  snapPoint(p: SchematicPoint): SchematicPoint {
    return {
      x: roundCoord(Math.round(p.x / this.gridMm) * this.gridMm),
      y: roundCoord(Math.round(p.y / this.gridMm) * this.gridMm),
    };
  }

  /** Subscribes a listener invoked whenever schematic state or selection changes. */
  subscribe(listener: SchematicEditorListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  private pushUndo(): void {
    this.undoStack.push({
      schematic: cloneSchematic(this.sch),
      selection: this.selection.map((s) => ({ ...s })),
    });
    this.redoStack.length = 0;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (!prev) return false;
    this.redoStack.push({
      schematic: cloneSchematic(this.sch),
      selection: this.selection.map((s) => ({ ...s })),
    });
    this.sch = prev.schematic;
    this.selection = prev.selection;
    this.notify();
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (!next) return false;
    this.undoStack.push({
      schematic: cloneSchematic(this.sch),
      selection: this.selection.map((s) => ({ ...s })),
    });
    this.sch = next.schematic;
    this.selection = next.selection;
    this.notify();
    return true;
  }

  getSelection(): SchematicSelectionItem[] {
    return this.selection.map((s) => ({ ...s }));
  }

  setSelection(items: SchematicSelectionItem[]): void {
    this.selection = items.map((s) => ({ ...s }));
    this.notify();
  }

  clearSelection(): void {
    this.selection = [];
    this.notify();
  }

  getSchematic(): KiCadSchematic {
    return cloneSchematic(this.sch);
  }

  /** Executes a structured editing command through the undoable controller API. */
  execute(command: SchematicEditCommand): unknown {
    switch (command.type) {
      case "place_symbol":
        return this.placeSymbol(command.spec);
      case "move_symbol":
        return this.moveSymbol(
          command.target,
          command.x,
          command.y,
          command.rubberBand !== undefined ? { rubberBand: command.rubberBand } : undefined,
        );
      case "rotate_symbol": {
        const opts: { absolute?: boolean; rubberBand?: boolean } = {};
        if (command.absolute !== undefined) opts.absolute = command.absolute;
        if (command.rubberBand !== undefined) opts.rubberBand = command.rubberBand;
        return this.rotateSymbol(command.target, command.angleDeg, opts);
      }
      case "delete_symbol":
        return this.deleteSymbol(command.target);
      case "add_wire":
        return this.addWire(command.from, command.to, command.mode);
      case "delete_wire":
        return this.deleteWire(command.target);
      case "add_label":
        return this.addLabel(command.name, command.x, command.y, command.kind, command.angle);
      case "add_power_symbol":
        return this.addPowerSymbol(command.netName, command.x, command.y);
      case "add_no_connect":
        return this.addNoConnect(command.x, command.y);
    }
  }

  /** Places a symbol snapped to `gridMm`, registering inline pin definitions into `libSymbols` when needed. */
  placeSymbol(spec: PlaceSymbolSpec): KiCadSymbolInstance {
    this.pushUndo();

    const snapped = this.snapPoint({ x: spec.x, y: spec.y });
    const rotation = normalizeAngleDeg(spec.rotation ?? 0);
    const symAt: [number, number] = [snapped.x, snapped.y];

    let libDef = this.sch.libSymbols[spec.libId];
    if (!libDef && spec.pins !== undefined) {
      libDef = {
        libId: spec.libId,
        isPower: spec.libId.startsWith("power:") || spec.refdes.startsWith("#PWR") || spec.refdes.startsWith("#FLG"),
        pins: spec.pins.map((p) => ({
          number: p.number,
          name: p.name ?? "~",
          electricalType: p.electricalType ?? "passive",
          // Store Y-up coordinates in lib_symbols so transformLibPinToSheet matches sheet Y-down offsets.
          at: [roundCoord(p.x), roundCoord(-p.y)],
          rotation: p.rotation ?? 0,
        })),
      };
      this.sch.libSymbols[spec.libId] = libDef;
    }

    let resolvedPins: KiCadSymbolPinInstance[];
    if (spec.pins !== undefined) {
      resolvedPins = spec.pins.map((p) => ({
        number: p.number,
        name: p.name ?? "~",
        electricalType: p.electricalType ?? "passive",
        sheetPos: transformLibPinToSheet(symAt, rotation, spec.mirror, [roundCoord(p.x), roundCoord(-p.y)]),
      }));
    } else if (libDef) {
      const symUnit = spec.unit ?? 1;
      const symConvert = spec.convert ?? 1;
      resolvedPins = libDef.pins
        .filter(
          (p) =>
            (p.unit === undefined || p.unit === 0 || p.unit === symUnit) &&
            (p.convert === undefined || p.convert === 0 || p.convert === symConvert),
        )
        .map((p) => ({
          number: p.number,
          name: p.name,
          electricalType: p.electricalType,
          sheetPos: transformLibPinToSheet(symAt, rotation, spec.mirror, p.at),
        }));
    } else {
      resolvedPins = [];
    }

    const inst: KiCadSymbolInstance = {
      libId: spec.libId,
      refDes: spec.refdes,
      value: spec.value ?? "",
      at: symAt,
      rotation,
      pins: resolvedPins,
    };
    if (spec.footprint !== undefined) inst.footprint = spec.footprint;
    if (spec.mirror !== undefined) inst.mirror = spec.mirror;
    if (spec.unit !== undefined) inst.unit = spec.unit;
    if (spec.convert !== undefined) inst.convert = spec.convert;

    const idx = this.sch.symbols.length;
    this.sch.symbols.push(inst);
    const uuid = deterministicUuid(`sym:${idx}:${inst.libId}:${inst.refDes}:${inst.at[0]},${inst.at[1]}`);
    this.selection = [{ kind: "symbol", refDes: inst.refDes, uuid }];
    this.notify();
    return cloneSymbolInstance(inst);
  }

  private findSymbolIndex(refdesOrUuid: string): number {
    for (let i = 0; i < this.sch.symbols.length; i++) {
      const sym = this.sch.symbols[i]!;
      if (sym.refDes === refdesOrUuid) return i;
    }
    for (let i = 0; i < this.sch.symbols.length; i++) {
      const sym = this.sch.symbols[i]!;
      const uuid = deterministicUuid(`sym:${i}:${sym.libId}:${sym.refDes}:${sym.at[0]},${sym.at[1]}`);
      if (uuid === refdesOrUuid) return i;
    }
    return -1;
  }

  private stretchWiresForMovedPins(
    oldPositions: ReadonlyArray<readonly [number, number]>,
    newPositions: ReadonlyArray<readonly [number, number]>,
  ): void {
    for (let pi = 0; pi < oldPositions.length; pi++) {
      const oldPos = oldPositions[pi]!;
      const newPos = newPositions[pi]!;
      if (samePt(oldPos, newPos, 1e-6)) continue;
      for (const wire of this.sch.wires) {
        if (samePt(wire.start, oldPos)) {
          wire.start = [newPos[0], newPos[1]];
        }
        if (samePt(wire.end, oldPos)) {
          wire.end = [newPos[0], newPos[1]];
        }
      }
    }
    this.sch.wires = this.sch.wires.filter((w) => !samePt(w.start, w.end, 1e-6));
    this.mergeCollinearWires();
    this.insertAutoJunctions();
  }

  /** Moves a symbol to snapped `(x, y)` and optionally stretches attached wire endpoints. */
  moveSymbol(refdesOrUuid: string, x: number, y: number, options?: { rubberBand?: boolean }): KiCadSymbolInstance {
    const idx = this.findSymbolIndex(refdesOrUuid);
    if (idx < 0) {
      throw new Error(`Symbol '${refdesOrUuid}' not found in schematic.`);
    }

    this.pushUndo();

    const sym = this.sch.symbols[idx]!;
    const snapped = this.snapPoint({ x, y });
    const dx = roundCoord(snapped.x - sym.at[0]);
    const dy = roundCoord(snapped.y - sym.at[1]);
    const oldPinPositions = sym.pins.map((p): [number, number] => [p.sheetPos[0], p.sheetPos[1]]);

    sym.at = [snapped.x, snapped.y];
    for (const pin of sym.pins) {
      pin.sheetPos = [roundCoord(pin.sheetPos[0] + dx), roundCoord(pin.sheetPos[1] + dy)];
    }

    if (options?.rubberBand ?? this.rubberBandWires) {
      const newPinPositions = sym.pins.map((p): [number, number] => [p.sheetPos[0], p.sheetPos[1]]);
      this.stretchWiresForMovedPins(oldPinPositions, newPinPositions);
    }

    this.notify();
    return cloneSymbolInstance(sym);
  }

  /** Rotates a symbol by `angleDeg` (relative by default, or absolute if `options.absolute` is true). */
  rotateSymbol(
    refdesOrUuid: string,
    angleDeg: number,
    options?: { absolute?: boolean; rubberBand?: boolean },
  ): KiCadSymbolInstance {
    const idx = this.findSymbolIndex(refdesOrUuid);
    if (idx < 0) {
      throw new Error(`Symbol '${refdesOrUuid}' not found in schematic.`);
    }

    this.pushUndo();

    const sym = this.sch.symbols[idx]!;
    const prevRot = sym.rotation;
    const nextRot = options?.absolute ? normalizeAngleDeg(angleDeg) : normalizeAngleDeg(prevRot + angleDeg);
    const deltaDeg = nextRot - prevRot;
    const oldPinPositions = sym.pins.map((p): [number, number] => [p.sheetPos[0], p.sheetPos[1]]);

    sym.rotation = nextRot;
    const libDef = this.sch.libSymbols[sym.libId];
    const symUnit = sym.unit ?? 1;
    const symConvert = sym.convert ?? 1;

    if (libDef && libDef.pins.length > 0) {
      const matchingLibPins = libDef.pins.filter(
        (p) =>
          (p.unit === undefined || p.unit === 0 || p.unit === symUnit) &&
          (p.convert === undefined || p.convert === 0 || p.convert === symConvert),
      );
      const libPinByNumber = new Map<string, KiCadLibPin>();
      for (const lp of matchingLibPins) {
        if (!libPinByNumber.has(lp.number)) libPinByNumber.set(lp.number, lp);
      }
      for (const pin of sym.pins) {
        const lp = libPinByNumber.get(pin.number);
        if (lp) {
          pin.sheetPos = transformLibPinToSheet(sym.at, nextRot, sym.mirror, lp.at);
        } else {
          const rotatedOffset = rotateSheetOffset([pin.sheetPos[0] - sym.at[0], pin.sheetPos[1] - sym.at[1]], deltaDeg);
          pin.sheetPos = [roundCoord(sym.at[0] + rotatedOffset[0]), roundCoord(sym.at[1] + rotatedOffset[1])];
        }
      }
    } else {
      for (const pin of sym.pins) {
        const rotatedOffset = rotateSheetOffset([pin.sheetPos[0] - sym.at[0], pin.sheetPos[1] - sym.at[1]], deltaDeg);
        pin.sheetPos = [roundCoord(sym.at[0] + rotatedOffset[0]), roundCoord(sym.at[1] + rotatedOffset[1])];
      }
    }

    if (options?.rubberBand ?? this.rubberBandWires) {
      const newPinPositions = sym.pins.map((p): [number, number] => [p.sheetPos[0], p.sheetPos[1]]);
      this.stretchWiresForMovedPins(oldPinPositions, newPinPositions);
    }

    this.notify();
    return cloneSymbolInstance(sym);
  }

  /** Deletes a symbol by reference designator or deterministic UUID. */
  deleteSymbol(refdesOrUuid: string): KiCadSymbolInstance {
    const idx = this.findSymbolIndex(refdesOrUuid);
    if (idx < 0) {
      throw new Error(`Symbol '${refdesOrUuid}' not found in schematic.`);
    }

    this.pushUndo();
    const [removed] = this.sch.symbols.splice(idx, 1);
    this.selection = this.selection.filter((item) => item.kind !== "symbol" || item.refDes !== removed!.refDes);
    this.notify();
    return cloneSymbolInstance(removed!);
  }

  private mergeCollinearWires(): void {
    let wires = this.sch.wires
      .filter((w) => !samePt(w.start, w.end, 1e-6))
      .map((w): KiCadWire => ({
        start: [roundCoord(w.start[0]), roundCoord(w.start[1])],
        end: [roundCoord(w.end[0]), roundCoord(w.end[1])],
      }));

    let mergedAny = true;
    while (mergedAny) {
      mergedAny = false;
      outer: for (let i = 0; i < wires.length; i++) {
        for (let j = i + 1; j < wires.length; j++) {
          const merged = tryMergeCollinearWires(wires[i]!, wires[j]!);
          if (merged) {
            wires[i] = merged;
            wires.splice(j, 1);
            mergedAny = true;
            break outer;
          }
        }
      }
    }

    this.sch.wires = wires;
  }

  private hasJunctionAt(pt: readonly [number, number]): boolean {
    return this.sch.junctions.some((j) => samePt(j.at, pt));
  }

  private insertAutoJunctions(): void {
    const candidateNodes: Array<[number, number]> = [];
    const endpointCounts = new Map<string, { pt: [number, number]; count: number }>();

    const registerEndpoint = (pt: readonly [number, number]): void => {
      const key = `${Math.round(pt[0] * 100)},${Math.round(pt[1] * 100)}`;
      const existing = endpointCounts.get(key);
      if (existing) {
        existing.count++;
      } else {
        endpointCounts.set(key, { pt: [roundCoord(pt[0]), roundCoord(pt[1])], count: 1 });
      }
    };

    for (let i = 0; i < this.sch.wires.length; i++) {
      const wi = this.sch.wires[i]!;
      registerEndpoint(wi.start);
      registerEndpoint(wi.end);

      for (let j = 0; j < this.sch.wires.length; j++) {
        if (i === j) continue;
        const wj = this.sch.wires[j]!;
        if (pointStrictlyOnSegment(wi.start, wj.start, wj.end)) {
          candidateNodes.push([roundCoord(wi.start[0]), roundCoord(wi.start[1])]);
        }
        if (pointStrictlyOnSegment(wi.end, wj.start, wj.end)) {
          candidateNodes.push([roundCoord(wi.end[0]), roundCoord(wi.end[1])]);
        }
      }
    }

    for (const entry of endpointCounts.values()) {
      if (entry.count >= 3) {
        candidateNodes.push(entry.pt);
      }
    }

    for (const node of candidateNodes) {
      if (!this.hasJunctionAt(node)) {
        this.sch.junctions.push({ at: [node[0], node[1]] });
      }
    }
  }

  private pruneOrphanJunctions(): void {
    this.sch.junctions = this.sch.junctions.filter((j) => {
      let degree = 0;
      for (const w of this.sch.wires) {
        if (samePt(j.at, w.start) || samePt(j.at, w.end)) {
          degree += 1;
        } else if (pointStrictlyOnSegment(j.at, w.start, w.end)) {
          degree += 2;
        }
      }
      return degree >= 3;
    });
  }

  /**
   * Routes a snapped orthogonal L-wire (`"hv"` or `"vh"`) or straight wire,
   * merges collinear overlaps, and auto-inserts `KiCadJunction` markers at T-junctions
   * and 3+ wire nodes.
   */
  addWire(from: SchematicPoint, to: SchematicPoint, mode: SchematicWireMode = "hv"): KiCadWire[] {
    const p1 = this.snapPoint(from);
    const p2 = this.snapPoint(to);

    if (Math.abs(p1.x - p2.x) <= 1e-6 && Math.abs(p1.y - p2.y) <= 1e-6) {
      return [];
    }

    const added: KiCadWire[] = [];
    if (Math.abs(p1.x - p2.x) <= 1e-6 || Math.abs(p1.y - p2.y) <= 1e-6 || mode === "straight") {
      added.push({ start: [p1.x, p1.y], end: [p2.x, p2.y] });
    } else if (mode === "vh") {
      added.push({ start: [p1.x, p1.y], end: [p1.x, p2.y] });
      added.push({ start: [p1.x, p2.y], end: [p2.x, p2.y] });
    } else {
      added.push({ start: [p1.x, p1.y], end: [p2.x, p1.y] });
      added.push({ start: [p2.x, p1.y], end: [p2.x, p2.y] });
    }

    this.pushUndo();
    for (const seg of added) {
      this.sch.wires.push({ start: [seg.start[0], seg.start[1]], end: [seg.end[0], seg.end[1]] });
    }
    this.mergeCollinearWires();
    this.insertAutoJunctions();

    this.notify();
    return added.map((w) => ({ start: [w.start[0], w.start[1]], end: [w.end[0], w.end[1]] }));
  }

  /** Deletes a wire segment by array index or deterministic UUID. */
  deleteWire(wireIndexOrUuid: string | number): KiCadWire {
    let idx = -1;
    if (typeof wireIndexOrUuid === "number") {
      if (Number.isInteger(wireIndexOrUuid) && wireIndexOrUuid >= 0 && wireIndexOrUuid < this.sch.wires.length) {
        idx = wireIndexOrUuid;
      }
    } else {
      for (let i = 0; i < this.sch.wires.length; i++) {
        const w = this.sch.wires[i]!;
        const uuid = deterministicUuid(`wire:${i}:${w.start[0]},${w.start[1]}->${w.end[0]},${w.end[1]}`);
        if (uuid === wireIndexOrUuid) {
          idx = i;
          break;
        }
      }
    }

    if (idx < 0) {
      throw new Error(`Wire '${String(wireIndexOrUuid)}' not found in schematic.`);
    }

    this.pushUndo();
    const [removed] = this.sch.wires.splice(idx, 1);
    this.pruneOrphanJunctions();
    this.selection = this.selection.filter((item) => item.kind !== "wire" || item.index !== idx);
    this.notify();
    return { start: [removed!.start[0], removed!.start[1]], end: [removed!.end[0], removed!.end[1]] };
  }

  /** Adds a local, global, or hierarchical net label snapped to `gridMm`. */
  addLabel(name: string, x: number, y: number, kind: SchematicLabelKind = "local", _angle?: number): KiCadLabel {
    const snapped = this.snapPoint({ x, y });
    const mappedKind = mapLabelKind(kind);

    this.pushUndo();
    const label: KiCadLabel = {
      kind: mappedKind,
      name,
      at: [snapped.x, snapped.y],
    };
    const idx = this.sch.labels.length;
    this.sch.labels.push(label);
    const uuid = deterministicUuid(`lbl:${idx}:${label.kind}:${label.name}:${label.at[0]},${label.at[1]}`);
    this.selection = [{ kind: "label", index: idx, uuid }];
    this.notify();
    return { kind: label.kind, name: label.name, at: [label.at[0], label.at[1]] };
  }

  private allocatePowerRefDes(isFlag: boolean): string {
    const prefix = isFlag ? "#FLG" : "#PWR";
    const used = new Set(this.sch.symbols.map((s) => s.refDes));
    let n = 1;
    while (true) {
      const candidate = `${prefix}${String(n).padStart(2, "0")}`;
      if (!used.has(candidate)) return candidate;
      n++;
    }
  }

  /** Places a KiCad power symbol (e.g., `"GND"`, `"VCC"`, `"PWR_FLAG"`) snapped to `gridMm`. */
  addPowerSymbol(netName: string, x: number, y: number): KiCadSymbolInstance {
    const snapped = this.snapPoint({ x, y });
    const libId = netName.startsWith("power:") ? netName : `power:${netName}`;
    const value = netName.replace(/^power:/, "");
    const isFlag = value.toUpperCase() === "PWR_FLAG";

    this.pushUndo();

    if (!this.sch.libSymbols[libId]) {
      this.sch.libSymbols[libId] = {
        libId,
        isPower: true,
        pins: [
          {
            number: "1",
            name: value,
            electricalType: "power_in",
            at: [0, 0],
            rotation: 90,
          },
        ],
      };
    }

    const refDes = this.allocatePowerRefDes(isFlag);
    const inst: KiCadSymbolInstance = {
      libId,
      refDes,
      value,
      inBom: false,
      onBoard: false,
      at: [snapped.x, snapped.y],
      rotation: 0,
      pins: [
        {
          number: "1",
          name: value,
          electricalType: "power_in",
          sheetPos: [snapped.x, snapped.y],
        },
      ],
    };

    const idx = this.sch.symbols.length;
    this.sch.symbols.push(inst);
    const uuid = deterministicUuid(`sym:${idx}:${inst.libId}:${inst.refDes}:${inst.at[0]},${inst.at[1]}`);
    this.selection = [{ kind: "symbol", refDes: inst.refDes, uuid }];
    this.notify();
    return cloneSymbolInstance(inst);
  }

  /** Places a `no_connect` marker snapped to `gridMm`. */
  addNoConnect(x: number, y: number): KiCadNoConnect {
    const snapped = this.snapPoint({ x, y });
    const existing = this.sch.noConnects.find((nc) => samePt(nc.at, [snapped.x, snapped.y]));
    if (existing) {
      return { at: [existing.at[0], existing.at[1]] };
    }

    this.pushUndo();
    const nc: KiCadNoConnect = { at: [snapped.x, snapped.y] };
    const idx = this.sch.noConnects.length;
    this.sch.noConnects.push(nc);
    this.selection = [{ kind: "no_connect", index: idx }];
    this.notify();
    return { at: [nc.at[0], nc.at[1]] };
  }

  /** Extracts the live geometric netlist from the current schematic state. */
  getNetlist(): SchematicNetlistResult {
    return extractSchematicNetlist(this.sch);
  }

  /** Runs live Electrical Rules Check (ERC) lints on the current schematic state. */
  runLiveErc(): KiCadDiagnostic[] {
    return this.checkGridInErc
      ? lintKiCadSchematic(this.sch, { checkGrid: true, gridMm: this.gridMm })
      : lintKiCadSchematic(this.sch);
  }

  /** Returns an immutable snapshot of schematic AST, live netlist, ERC diagnostics, and undo/redo flags. */
  getState(): SchematicEditorStateSnapshot {
    return {
      schematic: cloneSchematic(this.sch),
      netlist: this.getNetlist(),
      erc: this.runLiveErc(),
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
      selection: this.getSelection(),
      gridMm: this.gridMm,
    };
  }

  /** Exports the current schematic state as a `.kicad_sch` S-expression string. */
  exportToKiCadSchematic(options?: { version?: string; generator?: string }): string {
    return exportToKiCadSchematic(this.sch, options);
  }

  /**
   * Computes and applies a forward Engineering Change Order (ECO) from the current
   * schematic onto a target `.kicad_pcb` source or `KiCadBoard` AST.
   */
  syncToBoard(boardSourceOrPcb?: string | KiCadBoard): SchematicBoardSyncResult {
    const board: KiCadBoard =
      typeof boardSourceOrPcb === "string"
        ? parseKiCadBoard(boardSourceOrPcb)
        : boardSourceOrPcb
          ? boardSourceOrPcb
          : {
              kind: "kicad_pcb",
              version: "20240108",
              generator: "modelscript",
              layers: [
                { id: 0, name: "F.Cu", type: "signal" },
                { id: 31, name: "B.Cu", type: "signal" },
              ],
              stackup: [],
              nets: [{ id: 0, name: "" }],
              footprints: [],
              segments: [],
              arcs: [],
              vias: [],
              zones: [],
              outline: [],
              diagnostics: [],
            };

    const eco = computeKiCadSchematicToBoardEco(this.sch, board);
    const updatedBoard = applyKiCadEcoToBoard(board, eco);
    const pcbLayout = kicadBoardToPcbLayout(updatedBoard);
    const pcbSource = exportToKiCadPcb(pcbLayout);
    const diagnostics = verifySchematicPcbConsistency(this.sch, updatedBoard);

    return {
      eco,
      board: updatedBoard,
      pcbSource,
      diagnostics,
    };
  }
}
