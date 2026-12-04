// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Interactive KiCad Schematic Editor Canvas (`packages/editor`).
 *
 * Wraps `@modelscript/kicad/schematic-editor`'s `SchematicEditorController` in an
 * interactive SVG schematic capture UI with a 1.27 mm (50 mil) snap grid, symbol
 * placement/drag/rotate/delete, orthogonal L-wire routing with live rubber-band
 * preview, power & net label tools, no-connect markers, live ERC & netlist inspector,
 * `.kicad_sch` source sync, and forward ECO push to companion `.kicad_pcb` files.
 */

import { extractSheetRefs } from "@modelscript/kicad/hierarchy";
import {
  DEFAULT_SCHEMATIC_GRID_MM,
  SchematicEditorController,
  type PlaceSymbolSpec,
  type SchematicBoardSyncResult,
  type SchematicEditorStateSnapshot,
  type SchematicPinSpec,
  type SchematicWireMode,
} from "@modelscript/kicad/schematic-editor";
import type {
  KiCadDiagnostic,
  KiCadJunction,
  KiCadLabel,
  KiCadNoConnect,
  KiCadSchematic,
  KiCadSymbolInstance,
  KiCadWire,
} from "@modelscript/kicad/types";
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { resolveSchematicCrossProbeCenter, type CrossProbeChannel } from "./ecad-cross-probe.js";
import {
  buildSymbolCatalog,
  BUILTIN_KICAD_SYMBOL_CATALOG,
  KiCadLibraryBrowser,
  type SymbolCatalogEntry,
} from "./KiCadLibraryBrowser.js";
import { SymbolEditorModal } from "./KiCadLibraryEditorModal.js";

export interface SchematicPaletteEntry {
  libId: string;
  label: string;
  prefix: string;
  defaultValue: string;
  pins: SchematicPinSpec[];
}

export const SCHEMATIC_SYMBOL_PALETTE: ReadonlyArray<SchematicPaletteEntry> = [
  {
    libId: "Device:R",
    label: "Resistor (R)",
    prefix: "R",
    defaultValue: "10k",
    pins: [
      { number: "1", name: "~", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "~", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:C",
    label: "Capacitor (C)",
    prefix: "C",
    defaultValue: "100nF",
    pins: [
      { number: "1", name: "~", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "~", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:L",
    label: "Inductor (L)",
    prefix: "L",
    defaultValue: "10uH",
    pins: [
      { number: "1", name: "~", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "~", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:D",
    label: "Diode (D)",
    prefix: "D",
    defaultValue: "1N4148",
    pins: [
      { number: "1", name: "K", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "A", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
  {
    libId: "Device:LED",
    label: "LED (D)",
    prefix: "D",
    defaultValue: "RED",
    pins: [
      { number: "1", name: "K", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "A", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ],
  },
];

function snapToSchematicGrid(value: number, gridMm = DEFAULT_SCHEMATIC_GRID_MM): number {
  const snapped = Math.round(Math.round(value / gridMm) * gridMm * 1e6) / 1e6;
  return Object.is(snapped, -0) ? 0 : snapped;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function allocateNextRefdes(prefix: string, existingRefdes: readonly string[]): string {
  const pattern = new RegExp(`^${escapeRegExp(prefix)}(\\d+)$`);
  const used = new Set(existingRefdes);
  let maxIdx = 0;
  for (const ref of existingRefdes) {
    const match = pattern.exec(ref.trim());
    if (match) {
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(parsed) && parsed > maxIdx) {
        maxIdx = parsed;
      }
    }
  }
  let nextIdx = maxIdx + 1;
  while (used.has(`${prefix}${nextIdx}`)) {
    nextIdx += 1;
  }
  return `${prefix}${nextIdx}`;
}

/**
 * Creates a grid-snapped `PlaceSymbolSpec` with an auto-incremented reference
 * designator derived from `existingRefdes`.
 */
export function createDefaultSymbolSpec(
  libId: string,
  existingRefdes: readonly string[],
  x: number,
  y: number,
  customCatalog?: readonly SymbolCatalogEntry[],
): PlaceSymbolSpec {
  const customEntry = customCatalog?.find((entry) => entry.libId === libId);
  const paletteEntry = SCHEMATIC_SYMBOL_PALETTE.find((entry) => entry.libId === libId);
  const builtinEntry = BUILTIN_KICAD_SYMBOL_CATALOG.find((entry) => entry.libId === libId);
  const matchedEntry = customEntry ?? paletteEntry ?? builtinEntry;

  const fallbackValue = libId.includes(":") ? libId.split(":").slice(1).join(":") || "PART" : libId || "PART";
  const prefix = matchedEntry?.prefix ?? (libId.startsWith("power:") ? "#PWR" : "U");
  const defaultValue = matchedEntry?.defaultValue ?? fallbackValue;
  const pins: SchematicPinSpec[] = (
    matchedEntry?.pins ?? [
      { number: "1", name: "1", x: -3.81, y: 0, electricalType: "passive", rotation: 0 },
      { number: "2", name: "2", x: 3.81, y: 0, electricalType: "passive", rotation: 180 },
    ]
  ).map((pin) => ({ ...pin }));

  return {
    libId,
    refdes: allocateNextRefdes(prefix, existingRefdes),
    value: defaultValue,
    x: snapToSchematicGrid(x, DEFAULT_SCHEMATIC_GRID_MM),
    y: snapToSchematicGrid(y, DEFAULT_SCHEMATIC_GRID_MM),
    rotation: 0,
    pins,
  };
}

/**
 * Returns the reference designator of the closest symbol within `radiusMm`
 * (default `4 mm`) of sheet coordinate `(x, y)`, or `null` if none matches.
 */
export function findHitSymbol(
  snapshot: SchematicEditorStateSnapshot,
  x: number,
  y: number,
  radiusMm = 4,
): string | null {
  let bestRefDes: string | null = null;
  let bestDist = Infinity;
  for (const sym of snapshot.schematic.symbols) {
    const dist = Math.hypot(sym.at[0] - x, sym.at[1] - y);
    if (dist <= radiusMm && dist <= bestDist) {
      bestDist = dist;
      bestRefDes = sym.refDes;
    }
  }
  return bestRefDes;
}

/**
 * Returns the reference designators of all symbols in `snapshot` whose origin
 * `(sym.at[0], sym.at[1])` or pin bounding box overlaps the normalized `rect`.
 */
export function findSymbolsInRect(
  snapshot: SchematicEditorStateSnapshot,
  rect: { minX: number; minY: number; maxX: number; maxY: number },
): string[] {
  const minX = Math.min(rect.minX, rect.maxX);
  const maxX = Math.max(rect.minX, rect.maxX);
  const minY = Math.min(rect.minY, rect.maxY);
  const maxY = Math.max(rect.minY, rect.maxY);

  const matched: string[] = [];
  for (const sym of snapshot.schematic.symbols) {
    let sMinX = sym.at[0];
    let sMaxX = sym.at[0];
    let sMinY = sym.at[1];
    let sMaxY = sym.at[1];
    for (const pin of sym.pins) {
      const px = pin.sheetPos[0];
      const py = pin.sheetPos[1];
      if (px < sMinX) sMinX = px;
      if (px > sMaxX) sMaxX = px;
      if (py < sMinY) sMinY = py;
      if (py > sMaxY) sMaxY = py;
    }
    if (sMaxX >= minX && sMinX <= maxX && sMaxY >= minY && sMinY <= maxY) {
      matched.push(sym.refDes);
    }
  }
  return matched;
}

export interface ResolvedHierarchySheet {
  sheetName: string;
  sheetFile: string;
  projectKey: string | null;
  pinCount: number;
}

function matchProjectSheetKey(sheetFile: string, projectFiles: Record<string, string> | undefined): string | null {
  if (!projectFiles) return null;
  if (Object.prototype.hasOwnProperty.call(projectFiles, sheetFile)) {
    return sheetFile;
  }
  const keys = Object.keys(projectFiles);
  const normalize = (p: string): string => p.replace(/\\/g, "/").replace(/^\.\//, "");
  const targetNorm = normalize(sheetFile);
  const targetBase = targetNorm.split("/").pop() ?? targetNorm;

  const exactNorm = keys.find((k) => normalize(k) === targetNorm);
  if (exactNorm) return exactNorm;

  const suffixMatch = keys.find((k) => {
    const kn = normalize(k);
    return kn.endsWith(`/${targetNorm}`) || targetNorm.endsWith(`/${kn}`);
  });
  if (suffixMatch) return suffixMatch;

  const baseMatch = keys.find((k) => {
    const kb = normalize(k).split("/").pop() ?? k;
    return kb === targetBase;
  });
  if (baseMatch) return baseMatch;

  const targetLower = targetBase.toLowerCase();
  const caseInsensitiveBase = keys.find((k) => {
    const kb = (normalize(k).split("/").pop() ?? k).toLowerCase();
    return kb === targetLower;
  });
  return caseInsensitiveBase ?? null;
}

/**
 * Parses `(sheet ...)` references from `.kicad_sch` `source` and matches each
 * `sheetFile` against `projectFiles` by exact path, suffix, or basename.
 */
export function resolveHierarchySheets(
  source: string,
  projectFiles?: Record<string, string>,
): ResolvedHierarchySheet[] {
  const refs = extractSheetRefs(source);
  return refs.map((ref) => ({
    sheetName: ref.sheetName,
    sheetFile: ref.sheetFile,
    projectKey: matchProjectSheetKey(ref.sheetFile, projectFiles),
    pinCount: ref.pins.length,
  }));
}

export interface InteractiveSchematicCanvasProps {
  source: string;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  colorMode: "dark" | "light";
  crossProbe?: CrossProbeChannel | undefined;
  onApplySource?: ((nextSource: string) => void) | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string) => void) | undefined;
}

type SchematicTool = "select" | "wire" | "symbol" | "label" | "power" | "no_connect";

interface PointMm {
  x: number;
  y: number;
}

interface ViewBoxRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface SymbolDragState {
  refDes: string;
  startCursorMm: PointMm;
  originAt: [number, number];
  deltaMm: PointMm;
}

interface PanDragState {
  startClientX: number;
  startClientY: number;
  originView: ViewBoxRect;
}

interface MarqueeRectState {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

interface StatusBanner {
  tone: "info" | "success" | "warn" | "error";
  text: string;
}

const POWER_NET_OPTIONS = ["VCC", "GND", "+3V3", "+5V"] as const;

const WIRE_MODE_LABELS: ReadonlyArray<{ id: SchematicWireMode; label: string }> = [
  { id: "hv", label: "H→V" },
  { id: "vh", label: "V→H" },
  { id: "straight", label: "Straight" },
];

function pointToSegmentDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function findHitWireIndex(wires: readonly KiCadWire[], x: number, y: number, toleranceMm = 1.4): number | null {
  let bestIdx: number | null = null;
  let bestDist = Infinity;
  for (let i = 0; i < wires.length; i++) {
    const w = wires[i]!;
    const dist = pointToSegmentDist(x, y, w.start[0], w.start[1], w.end[0], w.end[1]);
    if (dist <= toleranceMm && dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function computeWirePreviewPoints(from: PointMm, to: PointMm, mode: SchematicWireMode): PointMm[] {
  if (Math.abs(from.x - to.x) <= 1e-6 && Math.abs(from.y - to.y) <= 1e-6) {
    return [from];
  }
  if (Math.abs(from.x - to.x) <= 1e-6 || Math.abs(from.y - to.y) <= 1e-6 || mode === "straight") {
    return [from, to];
  }
  if (mode === "vh") {
    return [from, { x: from.x, y: to.y }, to];
  }
  return [from, { x: to.x, y: from.y }, to];
}

function computeSchematicViewBox(sch: KiCadSchematic): ViewBoxRect {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const include = (x: number, y: number, pad = 6): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - pad < minX) minX = x - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y - pad < minY) minY = y - pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  for (const sym of sch.symbols) {
    include(sym.at[0], sym.at[1], 10);
    for (const pin of sym.pins) {
      include(pin.sheetPos[0], pin.sheetPos[1], 6);
    }
  }
  for (const w of sch.wires) {
    include(w.start[0], w.start[1], 6);
    include(w.end[0], w.end[1], 6);
  }
  for (const j of sch.junctions) include(j.at[0], j.at[1], 4);
  for (const nc of sch.noConnects) include(nc.at[0], nc.at[1], 4);
  for (const lbl of sch.labels) include(lbl.at[0], lbl.at[1], 8);

  if (!Number.isFinite(minX)) {
    return { x: -12.7, y: -12.7, w: 127, h: 88.9 };
  }

  const rawW = maxX - minX;
  const rawH = maxY - minY;
  const minW = 76.2;
  const minH = 50.8;
  const w = Math.max(minW, rawW + 12);
  const h = Math.max(minH, rawH + 12);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  return {
    x: cx - w / 2,
    y: cy - h / 2,
    w,
    h,
  };
}

function findCompanionPcbFile(
  projectFiles: Record<string, string> | undefined,
  activeFileName: string | undefined,
): string | null {
  if (!projectFiles) return null;
  const pcbEntries = Object.keys(projectFiles).filter((name) => name.toLowerCase().endsWith(".kicad_pcb"));
  if (pcbEntries.length === 0) return null;
  if (activeFileName) {
    const stem = activeFileName.replace(/\.[^./\\]+$/, "").toLowerCase();
    const baseName = stem.split(/[/\\]/).pop() ?? stem;
    const exactStem = pcbEntries.find((name) => name.replace(/\.[^./\\]+$/, "").toLowerCase() === stem);
    if (exactStem) return exactStem;
    const exactBase = pcbEntries.find((name) => {
      const nStem = name.replace(/\.[^./\\]+$/, "").toLowerCase();
      return (nStem.split(/[/\\]/).pop() ?? nStem) === baseName;
    });
    if (exactBase) return exactBase;
  }
  return pcbEntries[0] ?? null;
}

function isPowerSymbolInstance(sch: KiCadSchematic, sym: KiCadSymbolInstance): boolean {
  if (sch.libSymbols[sym.libId]?.isPower) return true;
  if (sym.libId.startsWith("power:")) return true;
  return sym.refDes.startsWith("#PWR") || sym.refDes.startsWith("#FLG");
}

function findNearestPinSnap(
  sch: KiCadSchematic,
  x: number,
  y: number,
  thresholdMm = 1.6,
): { pos: PointMm; pinKey: string } | null {
  let bestDist = thresholdMm;
  let best: { pos: PointMm; pinKey: string } | null = null;
  for (const sym of sch.symbols) {
    for (const pin of sym.pins) {
      const dist = Math.hypot(pin.sheetPos[0] - x, pin.sheetPos[1] - y);
      if (dist <= bestDist) {
        bestDist = dist;
        best = {
          pos: { x: pin.sheetPos[0], y: pin.sheetPos[1] },
          pinKey: `${sym.refDes}.${pin.number}`,
        };
      }
    }
  }
  return best;
}

function isTextInputElement(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || target.isContentEditable;
}

export const InteractiveSchematicCanvas: React.FC<InteractiveSchematicCanvasProps> = ({
  source,
  projectFiles,
  activeFileName,
  colorMode,
  crossProbe,
  onApplySource,
  onUpdateProjectFile,
}) => {
  const isDark = colorMode === "dark";
  const gridPatternId = useId().replace(/:/g, "_");
  const svgRef = useRef<SVGSVGElement | null>(null);

  const [sheetStack, setSheetStack] = useState<Array<{ label: string; projectKey: string | null }>>(() => [
    { label: "Root", projectKey: null },
  ]);
  const currentSheetEntry = sheetStack[sheetStack.length - 1] ?? { label: "Root", projectKey: null };
  const activeSheetSource =
    currentSheetEntry.projectKey !== null ? (projectFiles?.[currentSheetEntry.projectKey] ?? source) : source;

  const controllerRef = useRef<SchematicEditorController | null>(null);
  const lastSyncedSourceRef = useRef<string | null>(null);
  const lastSyncedProjectKeyRef = useRef<string | null>(null);
  const lastAppliedSourceRef = useRef<string | null>(null);
  const lastAppliedProjectKeyRef = useRef<string | null>(null);
  const lastRootSourceRef = useRef<string>(source);
  const lastActiveFileNameRef = useRef<string | undefined>(activeFileName);

  if (controllerRef.current === null) {
    controllerRef.current = new SchematicEditorController(activeSheetSource, {
      gridMm: DEFAULT_SCHEMATIC_GRID_MM,
    });
    lastSyncedSourceRef.current = activeSheetSource;
    lastSyncedProjectKeyRef.current = currentSheetEntry.projectKey;
  }

  const [snapshot, setSnapshot] = useState<SchematicEditorStateSnapshot>(() => controllerRef.current!.getState());
  const [view, setView] = useState<ViewBoxRect>(() => computeSchematicViewBox(controllerRef.current!.getSchematic()));
  const [tool, setTool] = useState<SchematicTool>("select");
  const [wireMode, setWireMode] = useState<SchematicWireMode>("hv");
  const [selectedPaletteLibId, setSelectedPaletteLibId] = useState<string>(SCHEMATIC_SYMBOL_PALETTE[0]!.libId);
  const [labelName, setLabelName] = useState<string>("NET1");
  const [powerNet, setPowerNet] = useState<string>("VCC");
  const [wireAnchor, setWireAnchor] = useState<PointMm | null>(null);
  const [cursorMm, setCursorMm] = useState<PointMm | null>(null);
  const [snappedPinKey, setSnappedPinKey] = useState<string | null>(null);
  const [hoveredWireIdx, setHoveredWireIdx] = useState<number | null>(null);
  const [symbolDrag, setSymbolDrag] = useState<SymbolDragState | null>(null);
  const [panDrag, setPanDrag] = useState<PanDragState | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRectState | null>(null);
  const [selectedSymbols, setSelectedSymbols] = useState<string[]>([]);
  const [highlightedNet, setHighlightedNet] = useState<string | null>(null);
  const [valueDraft, setValueDraft] = useState<string>("");
  const [footprintDraft, setFootprintDraft] = useState<string>("");
  const [propertiesOpen, setPropertiesOpen] = useState<boolean>(true);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(true);
  const [inspectorTab, setInspectorTab] = useState<"erc" | "netlist">("erc");
  const [libraryOpen, setLibraryOpen] = useState<boolean>(false);
  const [symbolEditorOpen, setSymbolEditorOpen] = useState<boolean>(false);
  const [status, setStatus] = useState<StatusBanner | null>(null);

  const symbolCatalog = useMemo(() => buildSymbolCatalog(projectFiles), [projectFiles]);
  const childSheets = useMemo(
    () => resolveHierarchySheets(activeSheetSource, projectFiles),
    [activeSheetSource, projectFiles],
  );

  // Reset hierarchy stack cleanly when active root source / activeFileName changes externally.
  useEffect(() => {
    const fileChanged = activeFileName !== lastActiveFileNameRef.current;
    const rootSourceChangedExternally =
      source !== lastRootSourceRef.current &&
      !(lastAppliedProjectKeyRef.current === null && source === lastAppliedSourceRef.current);

    lastActiveFileNameRef.current = activeFileName;
    lastRootSourceRef.current = source;

    if (fileChanged || rootSourceChangedExternally) {
      setSheetStack([{ label: "Root", projectKey: null }]);
    }
  }, [activeFileName, source]);

  // Sync external source or sub-sheet changes while preserving controller state on self-exported edits.
  useEffect(() => {
    if (
      activeSheetSource !== lastSyncedSourceRef.current ||
      currentSheetEntry.projectKey !== lastSyncedProjectKeyRef.current
    ) {
      if (
        activeSheetSource === lastAppliedSourceRef.current &&
        currentSheetEntry.projectKey === lastAppliedProjectKeyRef.current &&
        controllerRef.current
      ) {
        lastSyncedSourceRef.current = activeSheetSource;
        lastSyncedProjectKeyRef.current = currentSheetEntry.projectKey;
      } else {
        const nextCtrl = new SchematicEditorController(activeSheetSource, {
          gridMm: DEFAULT_SCHEMATIC_GRID_MM,
        });
        controllerRef.current = nextCtrl;
        lastSyncedSourceRef.current = activeSheetSource;
        lastSyncedProjectKeyRef.current = currentSheetEntry.projectKey;
        setSnapshot(nextCtrl.getState());
        setView(computeSchematicViewBox(nextCtrl.getSchematic()));
        setWireAnchor(null);
        setSymbolDrag(null);
        setMarqueeRect(null);
        setSelectedSymbols([]);
        setHoveredWireIdx(null);
        setHighlightedNet(null);
      }
    }
    const activeCtrl = controllerRef.current;
    if (!activeCtrl) return undefined;
    return activeCtrl.subscribe((nextState) => {
      setSnapshot(nextState);
    });
  }, [activeSheetSource, currentSheetEntry.projectKey]);

  // Subscribe to cross-probe events originating from the PCB canvas.
  useEffect(() => {
    if (!crossProbe) return undefined;
    return crossProbe.subscribe((event) => {
      if (event.source !== "pcb") return;
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      if (event.kind === "clear") {
        setSelectedSymbols([]);
        setHighlightedNet(null);
        ctrl.clearSelection();
        return;
      }
      const resolved = resolveSchematicCrossProbeCenter(event, ctrl.getState());
      setHighlightedNet(event.netName ?? null);
      if (!resolved) return;
      if (resolved.refDes) {
        setSelectedSymbols([resolved.refDes]);
        ctrl.setSelection([{ kind: "symbol", refDes: resolved.refDes }]);
      }
      setView((prev) => ({
        ...prev,
        x: resolved.x - prev.w / 2,
        y: resolved.y - prev.h / 2,
      }));
    });
  }, [crossProbe]);

  // Keep selectedSymbols synchronized with controller selection changes (e.g. place, undo, redo).
  useEffect(() => {
    const nextRefs = snapshot.selection
      .filter((item): item is Extract<typeof item, { kind: "symbol" }> => item.kind === "symbol")
      .map((item) => item.refDes);
    setSelectedSymbols(nextRefs);
  }, [snapshot.selection]);

  const palette = useMemo(
    () => ({
      bg: isDark ? "#0d1117" : "#ffffff",
      canvasBg: isDark ? "#080c12" : "#fafbfc",
      surface: isDark ? "#161b22" : "#f6f8fa",
      surfaceAlt: isDark ? "#1c2128" : "#eaeef2",
      border: isDark ? "#30363d" : "#d0d7de",
      text: isDark ? "#e6edf3" : "#1f2328",
      muted: isDark ? "#8b949e" : "#656d76",
      accent: isDark ? "#3fb950" : "#1a7f37",
      accentSoft: isDark ? "rgba(63, 185, 80, 0.16)" : "rgba(26, 127, 55, 0.10)",
      blue: isDark ? "#58a6ff" : "#0969da",
      blueSoft: isDark ? "rgba(88, 166, 255, 0.16)" : "rgba(9, 105, 218, 0.10)",
      warn: isDark ? "#d29922" : "#9a6700",
      warnSoft: isDark ? "rgba(210, 153, 34, 0.16)" : "rgba(154, 103, 0, 0.10)",
      err: isDark ? "#f85149" : "#cf222e",
      errSoft: isDark ? "rgba(248, 81, 73, 0.16)" : "rgba(207, 34, 46, 0.10)",
      gridDot: isDark ? "rgba(148, 163, 184, 0.30)" : "rgba(100, 116, 139, 0.34)",
      wire: isDark ? "#22c55e" : "#15803d",
      wirePreview: isDark ? "#4ade80" : "#16a34a",
      wireHighlight: isDark ? "#38bdf8" : "#0284c7",
      symbolStroke: isDark ? "#f87171" : "#b91c1c",
      symbolFill: isDark ? "rgba(248, 113, 113, 0.09)" : "rgba(185, 28, 28, 0.05)",
      pinStroke: isDark ? "#fb923c" : "#c2410c",
      refDes: isDark ? "#38bdf8" : "#0369a1",
      valueText: isDark ? "#cbd5e1" : "#334155",
      powerColor: isDark ? "#f59e0b" : "#b45309",
      labelColor: isDark ? "#e2e8f0" : "#0f172a",
      noConnect: isDark ? "#60a5fa" : "#2563eb",
    }),
    [isDark],
  );

  const selectedSymbolRefDes = useMemo(() => {
    const found = snapshot.selection.find((item) => item.kind === "symbol");
    return found && found.kind === "symbol" ? found.refDes : null;
  }, [snapshot.selection]);

  const primarySelectedRefDes = selectedSymbols[0] ?? selectedSymbolRefDes;

  const primarySymbol = useMemo(
    () =>
      primarySelectedRefDes
        ? (snapshot.schematic.symbols.find((s) => s.refDes === primarySelectedRefDes) ?? null)
        : null,
    [primarySelectedRefDes, snapshot.schematic.symbols],
  );

  useEffect(() => {
    if (primarySymbol) {
      setValueDraft(primarySymbol.value);
      setFootprintDraft(primarySymbol.footprint ?? "");
    } else {
      setValueDraft("");
      setFootprintDraft("");
    }
  }, [primarySymbol?.refDes, primarySymbol?.value, primarySymbol?.footprint]);

  const selectedWireIdx = useMemo(() => {
    const found = snapshot.selection.find((item) => item.kind === "wire");
    return found && found.kind === "wire" ? found.index : null;
  }, [snapshot.selection]);

  const clientToSheetMm = useCallback(
    (clientX: number, clientY: number): PointMm => {
      const svg = svgRef.current;
      if (!svg) return { x: 0, y: 0 };
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
      const scale = Math.min(rect.width / view.w, rect.height / view.h);
      const renderedW = view.w * scale;
      const renderedH = view.h * scale;
      const offsetX = (rect.width - renderedW) / 2;
      const offsetY = (rect.height - renderedH) / 2;
      const x = view.x + (clientX - rect.left - offsetX) / scale;
      const y = view.y + (clientY - rect.top - offsetY) / scale;
      return { x, y };
    },
    [view],
  );

  const resolveSnappedPoint = useCallback(
    (raw: PointMm, allowPinSnap: boolean): { point: PointMm; pinKey: string | null } => {
      if (allowPinSnap) {
        const pinHit = findNearestPinSnap(snapshot.schematic, raw.x, raw.y);
        if (pinHit) {
          return { point: pinHit.pos, pinKey: pinHit.pinKey };
        }
      }
      const grid = snapshot.gridMm || DEFAULT_SCHEMATIC_GRID_MM;
      return {
        point: {
          x: snapToSchematicGrid(raw.x, grid),
          y: snapToSchematicGrid(raw.y, grid),
        },
        pinKey: null,
      };
    },
    [snapshot.gridMm, snapshot.schematic],
  );

  const handleUndo = useCallback(() => {
    controllerRef.current?.undo();
    setWireAnchor(null);
  }, []);

  const handleRedo = useCallback(() => {
    controllerRef.current?.redo();
    setWireAnchor(null);
  }, []);

  const handleRotateSelected = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const targets = selectedSymbols.length > 0 ? selectedSymbols : selectedSymbolRefDes ? [selectedSymbolRefDes] : [];
    for (const refDes of targets) {
      if (ctrl.getSchematic().symbols.some((s) => s.refDes === refDes)) {
        ctrl.rotateSymbol(refDes, 90);
      }
    }
  }, [selectedSymbolRefDes, selectedSymbols]);

  const handleDeleteSelected = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const targets = selectedSymbols.length > 0 ? selectedSymbols : selectedSymbolRefDes ? [selectedSymbolRefDes] : [];
    if (targets.length > 0) {
      for (const refDes of targets) {
        if (ctrl.getSchematic().symbols.some((s) => s.refDes === refDes)) {
          ctrl.deleteSymbol(refDes);
        }
      }
      setSelectedSymbols([]);
      ctrl.clearSelection();
      return;
    }
    const targetWire = selectedWireIdx ?? hoveredWireIdx;
    if (targetWire !== null && targetWire >= 0 && targetWire < snapshot.schematic.wires.length) {
      ctrl.deleteWire(targetWire);
      setHoveredWireIdx(null);
    }
  }, [hoveredWireIdx, selectedSymbolRefDes, selectedSymbols, selectedWireIdx, snapshot.schematic.wires.length]);

  const handleApplySymbolProperties = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl || !primarySymbol) return;

    const nextValue = valueDraft.trim();
    const nextFootprint = footprintDraft.trim();
    const prevSelection = selectedSymbols.length > 0 ? [...selectedSymbols] : [primarySymbol.refDes];
    const hasLibDef = Boolean(snapshot.schematic.libSymbols[primarySymbol.libId]);

    const spec: PlaceSymbolSpec = {
      libId: primarySymbol.libId,
      refdes: primarySymbol.refDes,
      value: nextValue,
      x: primarySymbol.at[0],
      y: primarySymbol.at[1],
      rotation: primarySymbol.rotation,
    };
    if (nextFootprint.length > 0) {
      spec.footprint = nextFootprint;
    }
    if (primarySymbol.mirror !== undefined) {
      spec.mirror = primarySymbol.mirror;
    }
    if (primarySymbol.unit !== undefined) {
      spec.unit = primarySymbol.unit;
    }
    if (primarySymbol.convert !== undefined) {
      spec.convert = primarySymbol.convert;
    }
    if (!hasLibDef && primarySymbol.pins.length > 0) {
      const rad = (primarySymbol.rotation * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      spec.pins = primarySymbol.pins.map((pin) => {
        const rx = pin.sheetPos[0] - primarySymbol.at[0];
        const ry = pin.sheetPos[1] - primarySymbol.at[1];
        let lx = rx * cos - ry * sin;
        let ly = rx * sin + ry * cos;
        if (primarySymbol.mirror === "x") ly = -ly;
        else if (primarySymbol.mirror === "y") lx = -lx;
        return {
          number: pin.number,
          name: pin.name,
          electricalType: pin.electricalType,
          x: Math.round(lx * 1e6) / 1e6,
          y: Math.round(ly * 1e6) / 1e6,
        };
      });
    }

    ctrl.deleteSymbol(primarySymbol.refDes);
    ctrl.placeSymbol(spec);
    if (prevSelection.length > 1) {
      ctrl.setSelection(prevSelection.map((refDes) => ({ kind: "symbol", refDes })));
    }
    setStatus({
      tone: "success",
      text: `Updated ${primarySymbol.refDes} (Value: "${nextValue}"${nextFootprint ? `, Footprint: "${nextFootprint}"` : ""}).`,
    });
  }, [footprintDraft, primarySymbol, selectedSymbols, snapshot.schematic.libSymbols, valueDraft]);

  const handleZoomBy = useCallback((factor: number, anchor?: PointMm) => {
    setView((prev) => {
      const nextW = Math.max(12.7, Math.min(800, prev.w * factor));
      const actualFactor = nextW / prev.w;
      const nextH = prev.h * actualFactor;
      const cx = anchor ? anchor.x : prev.x + prev.w / 2;
      const cy = anchor ? anchor.y : prev.y + prev.h / 2;
      return {
        x: cx - (cx - prev.x) * actualFactor,
        y: cy - (cy - prev.y) * actualFactor,
        w: nextW,
        h: nextH,
      };
    });
  }, []);

  const handleFitView = useCallback(() => {
    setView(computeSchematicViewBox(snapshot.schematic));
  }, [snapshot.schematic]);

  const handleEnterSubSheet = useCallback((sheet: ResolvedHierarchySheet) => {
    if (!sheet.projectKey) return;
    setSheetStack((prev) => {
      const top = prev[prev.length - 1];
      if (top?.projectKey === sheet.projectKey) return prev;
      return [...prev, { label: sheet.sheetName, projectKey: sheet.projectKey }];
    });
    setStatus({
      tone: "info",
      text: `Opened sub-sheet '${sheet.sheetName}' (${sheet.projectKey}).`,
    });
  }, []);

  const handleJumpToSheet = useCallback((index: number) => {
    setSheetStack((prev) => {
      if (index < 0 || index >= prev.length - 1) return prev;
      return prev.slice(0, index + 1);
    });
  }, []);

  const handleApplyToSource = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const exported = ctrl.exportToKiCadSchematic();
    lastAppliedSourceRef.current = exported;
    lastAppliedProjectKeyRef.current = currentSheetEntry.projectKey;
    if (currentSheetEntry.projectKey !== null) {
      onUpdateProjectFile?.(currentSheetEntry.projectKey, exported);
      setStatus({
        tone: "success",
        text: onUpdateProjectFile
          ? `Applied sub-sheet '${currentSheetEntry.projectKey}' (${snapshot.schematic.symbols.length} symbols, ${snapshot.schematic.wires.length} wires).`
          : `Exported sub-sheet '${currentSheetEntry.projectKey}' (no onUpdateProjectFile handler bound).`,
      });
    } else {
      onApplySource?.(exported);
      setStatus({
        tone: "success",
        text: onApplySource
          ? `Applied schematic (${snapshot.schematic.symbols.length} symbols, ${snapshot.schematic.wires.length} wires) to source.`
          : "Exported .kicad_sch source (no onApplySource handler bound).",
      });
    }
  }, [
    currentSheetEntry.projectKey,
    onApplySource,
    onUpdateProjectFile,
    snapshot.schematic.symbols.length,
    snapshot.schematic.wires.length,
  ]);

  const handlePushEcoToPcb = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const pcbFileName = findCompanionPcbFile(projectFiles, activeFileName);
    if (!pcbFileName || !projectFiles) {
      setStatus({
        tone: "warn",
        text: "No companion .kicad_pcb file found in projectFiles.",
      });
      return;
    }
    try {
      const pcbText = projectFiles[pcbFileName] ?? "";
      const res: SchematicBoardSyncResult = ctrl.syncToBoard(pcbText);
      onUpdateProjectFile?.(pcbFileName, res.pcbSource);
      const addedCount = res.eco.addFootprints.length;
      const removedCount = res.eco.removeFootprints.length;
      const netCount = res.eco.netChanges.length;
      const valueUpdates = res.eco.updateValues.length + res.eco.updateFootprints.length;
      const diagNote = res.diagnostics.length > 0 ? ` (${res.diagnostics.length} sync note(s))` : "";
      setStatus({
        tone: "success",
        text: `ECO pushed to ${pcbFileName}: +${addedCount} / -${removedCount} components, ${netCount} net changes${valueUpdates > 0 ? `, ${valueUpdates} property updates` : ""}${diagNote}.`,
      });
    } catch (err) {
      setStatus({
        tone: "error",
        text: `ECO sync failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, [activeFileName, onUpdateProjectFile, projectFiles]);

  const handleSelectTool = useCallback((nextTool: SchematicTool) => {
    setTool(nextTool);
    if (nextTool !== "wire") {
      setWireAnchor(null);
    }
    if (nextTool !== "select") {
      setMarqueeRect(null);
    }
  }, []);

  const handleSelectSymbolFromLibrary = useCallback(
    (entry: SymbolCatalogEntry) => {
      setSelectedPaletteLibId(entry.libId);
      handleSelectTool("symbol");
      setStatus({
        tone: "info",
        text: `Selected ${entry.libId} (${entry.pins.length} ${entry.pins.length === 1 ? "pin" : "pins"}) — click schematic to place.`,
      });
    },
    [handleSelectTool],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (isTextInputElement(e.target)) return;
      if (e.key === "Escape") {
        if (wireAnchor) {
          setWireAnchor(null);
          e.preventDefault();
        } else if (marqueeRect) {
          setMarqueeRect(null);
          e.preventDefault();
        } else if (symbolDrag) {
          setSymbolDrag(null);
          e.preventDefault();
        } else if (selectedSymbols.length > 0 || snapshot.selection.length > 0) {
          setSelectedSymbols([]);
          controllerRef.current?.clearSelection();
          e.preventDefault();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key.toLowerCase() === "r" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        handleRotateSelected();
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        handleDeleteSelected();
      }
    },
    [
      handleDeleteSelected,
      handleRedo,
      handleRotateSelected,
      handleUndo,
      marqueeRect,
      selectedSymbols.length,
      snapshot.selection.length,
      symbolDrag,
      wireAnchor,
    ],
  );

  const handleSvgPointerDown = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;

      // Middle mouse button (any tool) or Shift+Left click (non-select tools) starts viewport pan.
      if (e.button === 1 || (e.button === 0 && e.shiftKey && tool !== "select")) {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setPanDrag({
          startClientX: e.clientX,
          startClientY: e.clientY,
          originView: { ...view },
        });
        return;
      }

      if (e.button !== 0) return;

      const raw = clientToSheetMm(e.clientX, e.clientY);
      const { point: snapped } = resolveSnappedPoint(raw, tool === "wire" || tool === "no_connect");

      if (tool === "select") {
        const hitRef = findHitSymbol(snapshot, raw.x, raw.y, 4);
        if (e.shiftKey) {
          if (hitRef) {
            const exists = selectedSymbols.includes(hitRef);
            const nextSelected = exists ? selectedSymbols.filter((r) => r !== hitRef) : [...selectedSymbols, hitRef];
            setSelectedSymbols(nextSelected);
            if (nextSelected.length > 0) {
              ctrl.setSelection(nextSelected.map((refDes) => ({ kind: "symbol", refDes })));
            } else {
              ctrl.clearSelection();
            }
            if (!exists) {
              crossProbe?.emit({ kind: "component", refDes: hitRef, source: "schematic" });
            }
            return;
          }
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          setMarqueeRect({
            startX: raw.x,
            startY: raw.y,
            currentX: raw.x,
            currentY: raw.y,
          });
          return;
        }

        if (hitRef) {
          const sym = snapshot.schematic.symbols.find((s) => s.refDes === hitRef);
          if (!selectedSymbols.includes(hitRef) || selectedSymbols.length !== 1) {
            setSelectedSymbols([hitRef]);
            ctrl.setSelection([{ kind: "symbol", refDes: hitRef }]);
          }
          setHighlightedNet(null);
          crossProbe?.emit({ kind: "component", refDes: hitRef, source: "schematic" });
          if (sym) {
            e.currentTarget.setPointerCapture(e.pointerId);
            setSymbolDrag({
              refDes: hitRef,
              startCursorMm: raw,
              originAt: [sym.at[0], sym.at[1]],
              deltaMm: { x: 0, y: 0 },
            });
          }
          return;
        }
        const hitWire = findHitWireIndex(snapshot.schematic.wires, raw.x, raw.y);
        if (hitWire !== null) {
          setSelectedSymbols([]);
          setHighlightedNet(null);
          ctrl.setSelection([{ kind: "wire", index: hitWire }]);
          return;
        }
        setSelectedSymbols([]);
        setHighlightedNet(null);
        ctrl.clearSelection();
        return;
      }

      if (tool === "wire") {
        if (!wireAnchor) {
          setWireAnchor(snapped);
        } else {
          if (Math.abs(wireAnchor.x - snapped.x) > 1e-6 || Math.abs(wireAnchor.y - snapped.y) > 1e-6) {
            ctrl.addWire(wireAnchor, snapped, wireMode);
          }
          setWireAnchor(null);
        }
        return;
      }

      if (tool === "symbol") {
        const existingRefdes = snapshot.schematic.symbols.map((s) => s.refDes);
        const spec = createDefaultSymbolSpec(selectedPaletteLibId, existingRefdes, snapped.x, snapped.y, symbolCatalog);
        ctrl.placeSymbol(spec);
        return;
      }

      if (tool === "label") {
        const cleanName = labelName.trim() || "NET1";
        ctrl.addLabel(cleanName, snapped.x, snapped.y, "local");
        return;
      }

      if (tool === "power") {
        ctrl.addPowerSymbol(powerNet, snapped.x, snapped.y);
        return;
      }

      if (tool === "no_connect") {
        ctrl.addNoConnect(snapped.x, snapped.y);
      }
    },
    [
      clientToSheetMm,
      crossProbe,
      labelName,
      powerNet,
      resolveSnappedPoint,
      selectedPaletteLibId,
      selectedSymbols,
      snapshot,
      symbolCatalog,
      tool,
      view,
      wireAnchor,
      wireMode,
    ],
  );

  const handleSvgPointerMove = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (panDrag) {
        const svg = svgRef.current;
        if (!svg) return;
        const rect = svg.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const scale = Math.min(rect.width / panDrag.originView.w, rect.height / panDrag.originView.h);
        const dxMm = (e.clientX - panDrag.startClientX) / scale;
        const dyMm = (e.clientY - panDrag.startClientY) / scale;
        setView({
          ...panDrag.originView,
          x: panDrag.originView.x - dxMm,
          y: panDrag.originView.y - dyMm,
        });
        return;
      }

      const raw = clientToSheetMm(e.clientX, e.clientY);
      const { point: snapped, pinKey } = resolveSnappedPoint(raw, tool === "wire" || tool === "no_connect");
      setCursorMm(snapped);
      setSnappedPinKey(pinKey);

      if (marqueeRect) {
        setMarqueeRect((prev) =>
          prev
            ? {
                ...prev,
                currentX: raw.x,
                currentY: raw.y,
              }
            : null,
        );
        return;
      }

      if (symbolDrag) {
        const grid = snapshot.gridMm || DEFAULT_SCHEMATIC_GRID_MM;
        const targetX = snapToSchematicGrid(symbolDrag.originAt[0] + (raw.x - symbolDrag.startCursorMm.x), grid);
        const targetY = snapToSchematicGrid(symbolDrag.originAt[1] + (raw.y - symbolDrag.startCursorMm.y), grid);
        setSymbolDrag((prev) =>
          prev
            ? {
                ...prev,
                deltaMm: {
                  x: targetX - prev.originAt[0],
                  y: targetY - prev.originAt[1],
                },
              }
            : null,
        );
        return;
      }

      if (tool === "select") {
        const hitSym = findHitSymbol(snapshot, raw.x, raw.y, 4);
        if (hitSym) {
          setHoveredWireIdx(null);
        } else {
          setHoveredWireIdx(findHitWireIndex(snapshot.schematic.wires, raw.x, raw.y));
        }
      } else if (hoveredWireIdx !== null) {
        setHoveredWireIdx(null);
      }
    },
    [clientToSheetMm, hoveredWireIdx, marqueeRect, panDrag, resolveSnappedPoint, snapshot, symbolDrag, tool],
  );

  const handleSvgPointerUp = useCallback(
    (e: React.PointerEvent<SVGSVGElement>) => {
      if (panDrag) {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        setPanDrag(null);
      }
      if (marqueeRect) {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        const ctrl = controllerRef.current;
        if (ctrl) {
          const matched = findSymbolsInRect(snapshot, {
            minX: marqueeRect.startX,
            minY: marqueeRect.startY,
            maxX: marqueeRect.currentX,
            maxY: marqueeRect.currentY,
          });
          setSelectedSymbols(matched);
          if (matched.length > 0) {
            ctrl.setSelection(matched.map((refDes) => ({ kind: "symbol", refDes })));
          } else {
            ctrl.clearSelection();
          }
        }
        setMarqueeRect(null);
      }
      if (symbolDrag) {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
        const ctrl = controllerRef.current;
        if (ctrl && (Math.abs(symbolDrag.deltaMm.x) > 1e-4 || Math.abs(symbolDrag.deltaMm.y) > 1e-4)) {
          ctrl.moveSymbol(
            symbolDrag.refDes,
            symbolDrag.originAt[0] + symbolDrag.deltaMm.x,
            symbolDrag.originAt[1] + symbolDrag.deltaMm.y,
          );
        }
        setSymbolDrag(null);
      }
    },
    [marqueeRect, panDrag, snapshot, symbolDrag],
  );

  const handleSvgWheel = useCallback(
    (e: React.WheelEvent<SVGSVGElement>) => {
      e.preventDefault();
      const anchor = clientToSheetMm(e.clientX, e.clientY);
      const factor = e.deltaY < 0 ? 0.88 : 1.136;
      handleZoomBy(factor, anchor);
    },
    [clientToSheetMm, handleZoomBy],
  );

  const wirePreviewPoints = useMemo(() => {
    if (tool !== "wire" || !wireAnchor || !cursorMm) return null;
    return computeWirePreviewPoints(wireAnchor, cursorMm, wireMode);
  }, [cursorMm, tool, wireAnchor, wireMode]);

  const ghostSpec = useMemo(() => {
    if (tool !== "symbol" || !cursorMm) return null;
    return createDefaultSymbolSpec(
      selectedPaletteLibId,
      snapshot.schematic.symbols.map((s) => s.refDes),
      cursorMm.x,
      cursorMm.y,
      symbolCatalog,
    );
  }, [cursorMm, selectedPaletteLibId, snapshot.schematic.symbols, symbolCatalog, tool]);

  const gridMm = snapshot.gridMm || DEFAULT_SCHEMATIC_GRID_MM;
  const dotRadius = Math.max(0.08, Math.min(0.24, view.w * 0.0014));
  const strokeUnit = Math.max(0.18, Math.min(0.45, view.w * 0.0028));
  const companionPcb = useMemo(
    () => findCompanionPcbFile(projectFiles, activeFileName),
    [activeFileName, projectFiles],
  );

  const buttonStyle = (active = false, disabled = false): React.CSSProperties => ({
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    padding: "4px 8px",
    borderRadius: 5,
    border: `1px solid ${active ? palette.accent : palette.border}`,
    background: active ? palette.accentSoft : palette.surface,
    color: disabled ? palette.muted : active ? palette.accent : palette.text,
    fontSize: 11,
    fontWeight: active ? 600 : 500,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
    whiteSpace: "nowrap",
  });

  const inputStyle: React.CSSProperties = {
    padding: "3px 7px",
    borderRadius: 5,
    border: `1px solid ${palette.border}`,
    background: palette.bg,
    color: palette.text,
    colorScheme: isDark ? "dark" : "light",
    fontSize: 11,
    height: 25,
  };

  const renderSymbol = (sym: KiCadSymbolInstance, index: number) => {
    const isDragging = symbolDrag?.refDes === sym.refDes;
    const dx = isDragging ? symbolDrag.deltaMm.x : 0;
    const dy = isDragging ? symbolDrag.deltaMm.y : 0;
    const cx = sym.at[0] + dx;
    const cy = sym.at[1] + dy;
    const isSelected = selectedSymbols.includes(sym.refDes) || selectedSymbolRefDes === sym.refDes;
    const isPower = isPowerSymbolInstance(snapshot.schematic, sym);

    if (isPower) {
      const isGnd = sym.value.toUpperCase().includes("GND") || sym.libId.toUpperCase().includes("GND");
      return (
        <g key={`sym-${sym.refDes}-${index}`} transform={`translate(${cx}, ${cy})`}>
          {isSelected && (
            <rect
              x={-3.2}
              y={-4.6}
              width={6.4}
              height={7.4}
              rx={0.5}
              fill="none"
              stroke={palette.blue}
              strokeWidth={0.28}
              strokeDasharray="0.9 0.6"
            />
          )}
          <circle cx={0} cy={0} r={0.38} fill={palette.powerColor} />
          {isGnd ? (
            <g stroke={palette.powerColor} strokeWidth={0.34} strokeLinecap="round">
              <line x1={0} y1={0} x2={0} y2={1.6} />
              <line x1={-1.8} y1={1.6} x2={1.8} y2={1.6} />
              <line x1={-1.15} y1={2.35} x2={1.15} y2={2.35} />
              <line x1={-0.5} y1={3.1} x2={0.5} y2={3.1} />
            </g>
          ) : (
            <g stroke={palette.powerColor} strokeWidth={0.34} strokeLinecap="round" fill="none">
              <line x1={0} y1={0} x2={0} y2={-1.9} />
              <polyline points="-1.1,-1.1 0,-2.2 1.1,-1.1" />
            </g>
          )}
          <text
            x={0}
            y={isGnd ? 4.8 : -2.9}
            textAnchor="middle"
            fontSize={1.85}
            fontWeight={600}
            fill={palette.powerColor}
            style={{ userSelect: "none" }}
          >
            {sym.value || sym.libId.replace(/^power:/, "")}
          </text>
        </g>
      );
    }

    const scaleX = sym.mirror === "y" ? -1 : 1;
    const scaleY = sym.mirror === "x" ? -1 : 1;
    const bodyHalfW = 2.1;
    const bodyHalfH = sym.pins.length > 2 ? Math.max(2.4, sym.pins.length * 0.9) : 1.45;

    return (
      <g key={`sym-${sym.refDes}-${index}`}>
        {/* Pin leads & endpoints in sheet coordinates */}
        {sym.pins.map((pin) => {
          const px = pin.sheetPos[0] + dx;
          const py = pin.sheetPos[1] + dy;
          const isSnapped = snappedPinKey === `${sym.refDes}.${pin.number}`;
          const midX = (cx + px) / 2;
          const midY = (cy + py) / 2;
          return (
            <g key={`pin-${sym.refDes}-${pin.number}`}>
              <line
                x1={cx}
                y1={cy}
                x2={px}
                y2={py}
                stroke={palette.pinStroke}
                strokeWidth={0.28}
                strokeLinecap="round"
              />
              <circle
                cx={px}
                cy={py}
                r={isSnapped ? 0.65 : 0.34}
                fill={isSnapped ? palette.wirePreview : palette.canvasBg}
                stroke={isSnapped ? palette.wirePreview : palette.pinStroke}
                strokeWidth={0.26}
              />
              <text
                x={midX}
                y={midY - 0.55}
                textAnchor="middle"
                fontSize={1.35}
                fill={palette.muted}
                style={{ userSelect: "none" }}
              >
                {pin.number}
              </text>
            </g>
          );
        })}

        {/* IEEE rectangular body rotated/mirrored around symbol origin */}
        <g transform={`translate(${cx}, ${cy}) rotate(${-sym.rotation}) scale(${scaleX}, ${scaleY})`}>
          <rect
            x={-bodyHalfW}
            y={-bodyHalfH}
            width={bodyHalfW * 2}
            height={bodyHalfH * 2}
            rx={0.25}
            fill={palette.symbolFill}
            stroke={isSelected ? palette.blue : palette.symbolStroke}
            strokeWidth={isSelected ? 0.42 : 0.32}
          />
          {sym.libId === "Device:C" && (
            <g stroke={palette.symbolStroke} strokeWidth={0.32}>
              <line x1={-0.55} y1={-1.0} x2={-0.55} y2={1.0} />
              <line x1={0.55} y1={-1.0} x2={0.55} y2={1.0} />
            </g>
          )}
          {(sym.libId === "Device:D" || sym.libId === "Device:LED") && (
            <g stroke={palette.symbolStroke} strokeWidth={0.28} fill="none">
              <polygon points="0.8,-0.85 -0.8,0 0.8,0.85" />
              <line x1={-0.8} y1={-0.85} x2={-0.8} y2={0.85} />
            </g>
          )}
          {sym.libId === "Device:L" && (
            <path
              d="M -1.5 0 Q -1.0 -0.9 -0.5 0 Q 0 -0.9 0.5 0 Q 1.0 -0.9 1.5 0"
              fill="none"
              stroke={palette.symbolStroke}
              strokeWidth={0.28}
            />
          )}
          {isSelected && (
            <rect
              x={-bodyHalfW - 0.85}
              y={-bodyHalfH - 0.85}
              width={(bodyHalfW + 0.85) * 2}
              height={(bodyHalfH + 0.85) * 2}
              rx={0.4}
              fill="none"
              stroke={palette.blue}
              strokeWidth={0.24}
              strokeDasharray="0.9 0.6"
            />
          )}
        </g>

        {/* Upright reference designator and value */}
        <text
          x={cx}
          y={cy - bodyHalfH - 1.15}
          textAnchor="middle"
          fontSize={1.85}
          fontWeight={700}
          fill={palette.refDes}
          style={{ userSelect: "none" }}
        >
          {sym.refDes}
        </text>
        {sym.value && (
          <text
            x={cx}
            y={cy + bodyHalfH + 2.25}
            textAnchor="middle"
            fontSize={1.65}
            fill={palette.valueText}
            style={{ userSelect: "none" }}
          >
            {sym.value}
          </text>
        )}
      </g>
    );
  };

  const renderLabel = (lbl: KiCadLabel, idx: number) => {
    const [lx, ly] = lbl.at;
    const isGlobal = lbl.kind === "global_label" || lbl.kind === "hierarchical_label";
    const isNetHighlighted = highlightedNet !== null && lbl.name === highlightedNet;
    const boxW = Math.max(5.2, lbl.name.length * 1.15 + 2.0);
    return (
      <g key={`lbl-${idx}-${lbl.name}`} transform={`translate(${lx}, ${ly})`}>
        {isNetHighlighted && (
          <rect
            x={-0.9}
            y={isGlobal ? -1.8 : -2.6}
            width={boxW + 2.6}
            height={isGlobal ? 3.6 : 3.2}
            rx={0.5}
            fill="none"
            stroke={palette.blue}
            strokeWidth={0.32}
            strokeDasharray="0.8 0.5"
          />
        )}
        <rect
          x={-0.32}
          y={-0.32}
          width={0.64}
          height={0.64}
          fill={isNetHighlighted ? palette.blue : palette.labelColor}
        />
        {isGlobal ? (
          <>
            <polygon
              points={`0,0 1.2,-1.35 ${boxW + 1.2},-1.35 ${boxW + 1.2},1.35 1.2,1.35`}
              fill={palette.surface}
              stroke={isNetHighlighted ? palette.blue : palette.powerColor}
              strokeWidth={isNetHighlighted ? 0.36 : 0.26}
            />
            <text
              x={1.7}
              y={0.55}
              fontSize={1.7}
              fontWeight={600}
              fill={isNetHighlighted ? palette.blue : palette.powerColor}
              style={{ userSelect: "none" }}
            >
              {lbl.name}
            </text>
          </>
        ) : (
          <text
            x={0.9}
            y={-0.55}
            fontSize={1.75}
            fontWeight={600}
            fill={isNetHighlighted ? palette.blue : palette.labelColor}
            style={{ userSelect: "none" }}
          >
            {lbl.name}
          </text>
        )}
      </g>
    );
  };

  const renderJunction = (j: KiCadJunction, idx: number) => (
    <circle key={`junc-${idx}`} cx={j.at[0]} cy={j.at[1]} r={0.58} fill={palette.wire} />
  );

  const renderNoConnect = (nc: KiCadNoConnect, idx: number) => (
    <g
      key={`nc-${idx}`}
      transform={`translate(${nc.at[0]}, ${nc.at[1]})`}
      stroke={palette.noConnect}
      strokeWidth={0.34}
      strokeLinecap="round"
    >
      <line x1={-0.75} y1={-0.75} x2={0.75} y2={0.75} />
      <line x1={-0.75} y1={0.75} x2={0.75} y2={-0.75} />
    </g>
  );

  const errorCount = snapshot.erc.filter((d) => d.severity === "error").length;
  const warningCount = snapshot.erc.filter((d) => d.severity === "warning").length;

  return (
    <div
      tabIndex={0}
      onKeyDown={handleKeyDown}
      style={{
        display: "flex",
        flexDirection: "column",
        width: "100%",
        height: "100%",
        background: palette.bg,
        color: palette.text,
        fontFamily: "var(--ms-font-sans, -apple-system, BlinkMacSystemFont, sans-serif)",
        fontSize: 12,
        outline: "none",
        overflow: "hidden",
      }}
    >
      {/* Primary Interactive Toolbar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "6px 10px",
          borderBottom: `1px solid ${palette.border}`,
          background: palette.surface,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          {(
            [
              { id: "select", label: "Select/Move" },
              { id: "wire", label: "Wire" },
              { id: "symbol", label: "Place Symbol" },
              { id: "label", label: "Net Label" },
              { id: "power", label: "Power" },
              { id: "no_connect", label: "No-Connect" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => handleSelectTool(item.id)}
              style={buttonStyle(tool === item.id)}
            >
              {item.label}
            </button>
          ))}

          <span style={{ width: 1, height: 18, background: palette.border, margin: "0 3px" }} />

          {/* Wire corner mode toggle */}
          <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
            {WIRE_MODE_LABELS.map((mode) => (
              <button
                key={mode.id}
                type="button"
                title={`Wire routing mode: ${mode.label}`}
                onClick={() => setWireMode(mode.id)}
                style={{
                  ...buttonStyle(wireMode === mode.id),
                  padding: "3px 6px",
                  fontSize: 10,
                }}
              >
                {mode.label}
              </button>
            ))}
          </div>

          {/* Contextual tool options */}
          {tool === "symbol" && (
            <select
              aria-label="Symbol palette"
              value={selectedPaletteLibId}
              onChange={(e) => setSelectedPaletteLibId(e.target.value)}
              style={{ ...inputStyle, maxWidth: 190 }}
            >
              {symbolCatalog.map((entry) => (
                <option
                  key={entry.libId}
                  value={entry.libId}
                  style={{ backgroundColor: palette.bg, color: palette.text }}
                >
                  {entry.name} ({entry.libId})
                </option>
              ))}
            </select>
          )}

          {tool === "label" && (
            <input
              aria-label="Net label name"
              type="text"
              value={labelName}
              onChange={(e) => setLabelName(e.target.value)}
              placeholder="Net name"
              style={{ ...inputStyle, width: 92 }}
            />
          )}

          {tool === "power" && (
            <select
              aria-label="Power net"
              value={powerNet}
              onChange={(e) => setPowerNet(e.target.value)}
              style={inputStyle}
            >
              {POWER_NET_OPTIONS.map((net) => (
                <option key={net} value={net} style={{ backgroundColor: palette.bg, color: palette.text }}>
                  {net}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Action buttons */}
        <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
          <button
            type="button"
            disabled={!snapshot.canUndo}
            onClick={handleUndo}
            style={buttonStyle(false, !snapshot.canUndo)}
            title="Undo (Ctrl+Z)"
          >
            Undo
          </button>
          <button
            type="button"
            disabled={!snapshot.canRedo}
            onClick={handleRedo}
            style={buttonStyle(false, !snapshot.canRedo)}
            title="Redo (Ctrl+Y)"
          >
            Redo
          </button>
          <button
            type="button"
            disabled={selectedSymbols.length === 0 && !selectedSymbolRefDes}
            onClick={handleRotateSelected}
            style={buttonStyle(false, selectedSymbols.length === 0 && !selectedSymbolRefDes)}
            title="Rotate selected symbol 90° (R)"
          >
            Rotate 90°
          </button>
          <button
            type="button"
            disabled={
              selectedSymbols.length === 0 &&
              !selectedSymbolRefDes &&
              selectedWireIdx === null &&
              hoveredWireIdx === null
            }
            onClick={handleDeleteSelected}
            style={buttonStyle(
              false,
              selectedSymbols.length === 0 &&
                !selectedSymbolRefDes &&
                selectedWireIdx === null &&
                hoveredWireIdx === null,
            )}
            title="Delete selected symbol(s) or wire (Delete)"
          >
            Delete
          </button>

          <span style={{ width: 1, height: 18, background: palette.border, margin: "0 3px" }} />

          <button type="button" onClick={() => handleZoomBy(1.2)} style={buttonStyle()} title="Zoom out">
            -
          </button>
          <button type="button" onClick={handleFitView} style={buttonStyle()} title="Fit schematic">
            Fit
          </button>
          <button type="button" onClick={() => handleZoomBy(0.82)} style={buttonStyle()} title="Zoom in">
            +
          </button>

          <span style={{ width: 1, height: 18, background: palette.border, margin: "0 3px" }} />

          <button
            type="button"
            onClick={handleApplyToSource}
            style={{
              ...buttonStyle(true),
              borderColor: palette.accent,
            }}
          >
            Apply to Source
          </button>
          <button
            type="button"
            onClick={handlePushEcoToPcb}
            title={companionPcb ? `Push forward ECO to ${companionPcb}` : "Push forward ECO to companion .kicad_pcb"}
            style={{
              ...buttonStyle(false),
              borderColor: palette.blue,
              color: palette.blue,
              background: palette.blueSoft,
            }}
          >
            Push ECO → PCB
          </button>
          <button
            type="button"
            onClick={() => setLibraryOpen((v) => !v)}
            style={buttonStyle(libraryOpen)}
            title="Toggle KiCad Symbol Library Browser"
          >
            Library
          </button>
          <button
            type="button"
            onClick={() => setSymbolEditorOpen(true)}
            style={buttonStyle(symbolEditorOpen)}
            title="Create a new KiCad schematic symbol (.kicad_sym)"
          >
            New Symbol
          </button>
          <button type="button" onClick={() => setInspectorOpen((v) => !v)} style={buttonStyle(inspectorOpen)}>
            Inspector ({snapshot.erc.length})
          </button>
        </div>
      </div>

      {/* Multi-Sheet Hierarchy Navigation Bar */}
      {(sheetStack.length > 1 || childSheets.length > 0) && (
        <div
          aria-label="Schematic sheet hierarchy"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: "4px 10px",
            borderBottom: `1px solid ${palette.border}`,
            background: palette.surfaceAlt,
            fontSize: 11,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
            <span style={{ color: palette.muted, fontWeight: 600, marginRight: 2 }}>Sheets:</span>
            {sheetStack.map((entry, idx) => {
              const isCurrent = idx === sheetStack.length - 1;
              return (
                <React.Fragment key={`crumb-${idx}-${entry.projectKey ?? "root"}`}>
                  {idx > 0 && <span style={{ color: palette.muted }}>&gt;</span>}
                  <button
                    type="button"
                    disabled={isCurrent}
                    onClick={() => handleJumpToSheet(idx)}
                    title={entry.projectKey ?? activeFileName ?? "Root schematic"}
                    style={{
                      ...buttonStyle(isCurrent, false),
                      padding: "2px 7px",
                      fontSize: 10,
                      cursor: isCurrent ? "default" : "pointer",
                      opacity: 1,
                    }}
                  >
                    {entry.label}
                  </button>
                </React.Fragment>
              );
            })}
          </div>

          {childSheets.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
              <span style={{ color: palette.muted, fontSize: 10 }}>Sub-sheets:</span>
              {childSheets.map((sheet, idx) => {
                const available = sheet.projectKey !== null;
                return (
                  <button
                    key={`subsheet-${idx}-${sheet.sheetFile}`}
                    type="button"
                    disabled={!available}
                    onClick={() => handleEnterSubSheet(sheet)}
                    title={
                      available
                        ? `Open ${sheet.sheetName} (${sheet.projectKey}, ${sheet.pinCount} pins)`
                        : `${sheet.sheetFile} not found in projectFiles`
                    }
                    style={{
                      ...buttonStyle(false, !available),
                      padding: "2px 7px",
                      fontSize: 10,
                      borderColor: available ? palette.blue : palette.border,
                      color: available ? palette.blue : palette.muted,
                      background: available ? palette.blueSoft : palette.surface,
                    }}
                  >
                    -&gt; {sheet.sheetName} ({sheet.sheetFile})
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Status Banner (ECO / Source sync feedback) */}
      {status && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "4px 10px",
            fontSize: 11,
            borderBottom: `1px solid ${palette.border}`,
            background:
              status.tone === "error"
                ? palette.errSoft
                : status.tone === "warn"
                  ? palette.warnSoft
                  : status.tone === "success"
                    ? palette.accentSoft
                    : palette.surfaceAlt,
            color:
              status.tone === "error"
                ? palette.err
                : status.tone === "warn"
                  ? palette.warn
                  : status.tone === "success"
                    ? palette.accent
                    : palette.text,
          }}
        >
          <span>{status.text}</span>
          <button
            type="button"
            onClick={() => setStatus(null)}
            style={{
              background: "transparent",
              border: "none",
              color: "inherit",
              cursor: "pointer",
              fontSize: 12,
              padding: "0 4px",
            }}
          >
            ×
          </button>
        </div>
      )}

      {/* Main Split: Symbol Library Drawer + Interactive SVG Canvas + Live ERC & Netlist Inspector */}
      <div style={{ display: "flex", flex: 1, minHeight: 0, overflow: "hidden" }}>
        {libraryOpen && (
          <KiCadLibraryBrowser
            catalog={symbolCatalog}
            projectFiles={projectFiles}
            selectedLibId={selectedPaletteLibId}
            colorMode={colorMode}
            onSelectSymbol={handleSelectSymbolFromLibrary}
            onClose={() => setLibraryOpen(false)}
          />
        )}
        <div
          style={{
            position: "relative",
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            background: palette.canvasBg,
          }}
        >
          <svg
            ref={svgRef}
            viewBox={`${view.x} ${view.y} ${view.w} ${view.h}`}
            preserveAspectRatio="xMidYMid meet"
            onPointerDown={handleSvgPointerDown}
            onPointerMove={handleSvgPointerMove}
            onPointerUp={handleSvgPointerUp}
            onPointerCancel={handleSvgPointerUp}
            onPointerLeave={() => {
              setCursorMm(null);
              setSnappedPinKey(null);
            }}
            onWheel={handleSvgWheel}
            style={{
              width: "100%",
              height: "100%",
              display: "block",
              cursor: panDrag
                ? "grabbing"
                : marqueeRect
                  ? "crosshair"
                  : tool === "select"
                    ? symbolDrag
                      ? "grabbing"
                      : "default"
                    : "crosshair",
              touchAction: "none",
            }}
          >
            <defs>
              <pattern id={gridPatternId} width={gridMm} height={gridMm} patternUnits="userSpaceOnUse">
                <circle cx={0} cy={0} r={dotRadius} fill={palette.gridDot} />
                <circle cx={gridMm} cy={0} r={dotRadius} fill={palette.gridDot} />
                <circle cx={0} cy={gridMm} r={dotRadius} fill={palette.gridDot} />
                <circle cx={gridMm} cy={gridMm} r={dotRadius} fill={palette.gridDot} />
              </pattern>
            </defs>

            {/* 1.27 mm schematic dot grid background */}
            <rect
              x={view.x - view.w * 0.5}
              y={view.y - view.h * 0.5}
              width={view.w * 2}
              height={view.h * 2}
              fill={`url(#${gridPatternId})`}
            />

            {/* Schematic Wires */}
            {snapshot.schematic.wires.map((w, idx) => {
              const isHighlighted = selectedWireIdx === idx || hoveredWireIdx === idx;
              return (
                <g key={`wire-${idx}`}>
                  <line
                    x1={w.start[0]}
                    y1={w.start[1]}
                    x2={w.end[0]}
                    y2={w.end[1]}
                    stroke={isHighlighted ? palette.wireHighlight : palette.wire}
                    strokeWidth={isHighlighted ? strokeUnit * 1.8 : strokeUnit}
                    strokeLinecap="round"
                  />
                  <line
                    x1={w.start[0]}
                    y1={w.start[1]}
                    x2={w.end[0]}
                    y2={w.end[1]}
                    stroke="transparent"
                    strokeWidth={1.8}
                    strokeLinecap="round"
                  />
                </g>
              );
            })}

            {/* Live Rubber-Band Wire Preview */}
            {wirePreviewPoints && wirePreviewPoints.length >= 2 && (
              <polyline
                points={wirePreviewPoints.map((p) => `${p.x},${p.y}`).join(" ")}
                fill="none"
                stroke={palette.wirePreview}
                strokeWidth={strokeUnit * 1.15}
                strokeDasharray="1.1 0.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            {wireAnchor && <circle cx={wireAnchor.x} cy={wireAnchor.y} r={0.55} fill={palette.wirePreview} />}

            {/* Junctions */}
            {snapshot.schematic.junctions.map(renderJunction)}

            {/* Symbols */}
            {snapshot.schematic.symbols.map(renderSymbol)}

            {/* Placement Ghost Preview */}
            {ghostSpec &&
              (() => {
                const ghostPins = ghostSpec.pins ?? [];
                const ghostHalfW = 2.1;
                const ghostHalfH = ghostPins.length > 2 ? Math.max(2.4, ghostPins.length * 0.9) : 1.45;
                const isGhostPower = ghostSpec.libId.startsWith("power:");
                return (
                  <g opacity={0.48} transform={`translate(${ghostSpec.x}, ${ghostSpec.y})`}>
                    {isGhostPower ? (
                      <>
                        <circle cx={0} cy={0} r={0.38} fill={palette.powerColor} />
                        <text
                          x={0}
                          y={-2.5}
                          textAnchor="middle"
                          fontSize={1.7}
                          fill={palette.powerColor}
                          style={{ userSelect: "none" }}
                        >
                          {ghostSpec.value || ghostSpec.libId.replace(/^power:/, "")}
                        </text>
                      </>
                    ) : (
                      <>
                        {ghostPins.map((p, idx) => (
                          <g key={`ghost-pin-${p.number}-${idx}`}>
                            <line x1={0} y1={0} x2={p.x} y2={p.y} stroke={palette.pinStroke} strokeWidth={0.22} />
                            <circle cx={p.x} cy={p.y} r={0.3} fill={palette.pinStroke} />
                          </g>
                        ))}
                        <rect
                          x={-ghostHalfW}
                          y={-ghostHalfH}
                          width={ghostHalfW * 2}
                          height={ghostHalfH * 2}
                          rx={0.25}
                          fill={palette.symbolFill}
                          stroke={palette.symbolStroke}
                          strokeWidth={0.28}
                          strokeDasharray="0.8 0.5"
                        />
                        <text
                          x={0}
                          y={-ghostHalfH - 0.85}
                          textAnchor="middle"
                          fontSize={1.7}
                          fill={palette.refDes}
                          style={{ userSelect: "none" }}
                        >
                          {ghostSpec.refdes}
                        </text>
                      </>
                    )}
                  </g>
                );
              })()}

            {/* Labels */}
            {snapshot.schematic.labels.map(renderLabel)}

            {/* No-Connects */}
            {snapshot.schematic.noConnects.map(renderNoConnect)}

            {/* Marquee Selection Rectangle (Shift+Drag in Select mode) */}
            {marqueeRect && (
              <rect
                x={Math.min(marqueeRect.startX, marqueeRect.currentX)}
                y={Math.min(marqueeRect.startY, marqueeRect.currentY)}
                width={Math.abs(marqueeRect.currentX - marqueeRect.startX)}
                height={Math.abs(marqueeRect.currentY - marqueeRect.startY)}
                fill={palette.blueSoft}
                stroke={palette.blue}
                strokeWidth={strokeUnit * 0.9}
                strokeDasharray="1.2 0.7"
                pointerEvents="none"
              />
            )}

            {/* Active cursor snap indicator */}
            {cursorMm && tool !== "select" && (
              <circle
                cx={cursorMm.x}
                cy={cursorMm.y}
                r={0.45}
                fill="none"
                stroke={snappedPinKey ? palette.wirePreview : palette.blue}
                strokeWidth={0.24}
              />
            )}
          </svg>

          {/* Bottom-left coordinate & grid HUD */}
          <div
            style={{
              position: "absolute",
              left: 8,
              bottom: 8,
              padding: "3px 8px",
              borderRadius: 5,
              background: isDark ? "rgba(13, 17, 23, 0.85)" : "rgba(255, 255, 255, 0.88)",
              border: `1px solid ${palette.border}`,
              color: palette.muted,
              fontSize: 10,
              fontFamily: "var(--ms-font-mono, monospace)",
              pointerEvents: "none",
            }}
          >
            {cursorMm ? `X: ${cursorMm.x.toFixed(2)} mm  Y: ${cursorMm.y.toFixed(2)} mm` : "Ready"}
            {"  |  "}Grid: {gridMm.toFixed(2)} mm
            {selectedSymbols.length > 0 ? `  |  Selected: ${selectedSymbols.length}` : ""}
            {wireAnchor ? "  |  Esc: cancel wire" : ""}
            {snappedPinKey ? `  |  Pin: ${snappedPinKey}` : ""}
          </div>
        </div>

        {/* Collapsible Property Inspector + Live ERC & Netlist Inspector */}
        {inspectorOpen && (
          <div
            style={{
              width: 280,
              minWidth: 230,
              borderLeft: `1px solid ${palette.border}`,
              background: palette.surface,
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            {/* Symbol Property Inspector */}
            <div
              style={{
                borderBottom: `1px solid ${palette.border}`,
                background: palette.surface,
              }}
            >
              <button
                type="button"
                onClick={() => setPropertiesOpen((prev) => !prev)}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "7px 10px",
                  border: "none",
                  borderBottom: propertiesOpen ? `1px solid ${palette.border}` : "none",
                  background: palette.surfaceAlt,
                  color: palette.text,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                  textAlign: "left",
                }}
              >
                <span>Properties{primarySymbol ? ` (${primarySymbol.refDes})` : ""}</span>
                <span style={{ color: palette.muted, fontSize: 10 }}>
                  {selectedSymbols.length > 1 ? `${selectedSymbols.length} selected · ` : ""}
                  {propertiesOpen ? "▾" : "▸"}
                </span>
              </button>

              {propertiesOpen && (
                <div style={{ padding: 10, display: "flex", flexDirection: "column", gap: 7 }}>
                  {primarySymbol ? (
                    <>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "68px 1fr",
                          rowGap: 4,
                          columnGap: 6,
                          fontSize: 11,
                          alignItems: "center",
                        }}
                      >
                        <span style={{ color: palette.muted }}>Reference</span>
                        <span
                          style={{
                            fontWeight: 700,
                            color: palette.refDes,
                            fontFamily: "var(--ms-font-mono, monospace)",
                          }}
                        >
                          {primarySymbol.refDes}
                        </span>
                        <span style={{ color: palette.muted }}>Lib ID</span>
                        <span
                          title={primarySymbol.libId}
                          style={{
                            color: palette.text,
                            fontFamily: "var(--ms-font-mono, monospace)",
                            fontSize: 10,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {primarySymbol.libId}
                        </span>
                        <span style={{ color: palette.muted }}>Position</span>
                        <span
                          style={{ color: palette.text, fontFamily: "var(--ms-font-mono, monospace)", fontSize: 10 }}
                        >
                          ({primarySymbol.at[0].toFixed(2)}, {primarySymbol.at[1].toFixed(2)}) mm
                        </span>
                        <span style={{ color: palette.muted }}>Rotation</span>
                        <span
                          style={{ color: palette.text, fontFamily: "var(--ms-font-mono, monospace)", fontSize: 10 }}
                        >
                          {primarySymbol.rotation}°
                        </span>
                        <span style={{ color: palette.muted }}>Pins</span>
                        <span
                          style={{ color: palette.text, fontFamily: "var(--ms-font-mono, monospace)", fontSize: 10 }}
                        >
                          {primarySymbol.pins.length}
                        </span>
                      </div>

                      <div style={{ display: "flex", flexDirection: "column", gap: 5, marginTop: 2 }}>
                        <label
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: 2,
                            fontSize: 10,
                            color: palette.muted,
                          }}
                        >
                          Value
                          <input
                            aria-label="Symbol Value"
                            type="text"
                            value={valueDraft}
                            onChange={(e) => setValueDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleApplySymbolProperties();
                              }
                            }}
                            style={{ ...inputStyle, width: "100%", boxSizing: "border-box" }}
                          />
                        </label>
                        <label
                          style={{
                            display: "flex",
                            flexDirection: "column",
                            gap: 2,
                            fontSize: 10,
                            color: palette.muted,
                          }}
                        >
                          Footprint
                          <input
                            aria-label="Symbol Footprint"
                            type="text"
                            value={footprintDraft}
                            placeholder="e.g. Resistor_SMD:R_0603"
                            onChange={(e) => setFootprintDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                handleApplySymbolProperties();
                              }
                            }}
                            style={{ ...inputStyle, width: "100%", boxSizing: "border-box" }}
                          />
                        </label>
                        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 2 }}>
                          <button
                            type="button"
                            onClick={handleApplySymbolProperties}
                            style={{
                              ...buttonStyle(true),
                              borderColor: palette.accent,
                            }}
                          >
                            Apply
                          </button>
                        </div>
                      </div>
                    </>
                  ) : (
                    <div style={{ fontSize: 11, color: palette.muted }}>
                      Select a symbol to inspect and edit Value or Footprint. Shift+Drag in Select mode to
                      marquee-select.
                    </div>
                  )}
                </div>
              )}
            </div>
            <div
              style={{
                display: "flex",
                borderBottom: `1px solid ${palette.border}`,
                background: palette.surfaceAlt,
              }}
            >
              <button
                type="button"
                onClick={() => setInspectorTab("erc")}
                style={{
                  flex: 1,
                  padding: "7px 8px",
                  border: "none",
                  borderBottom: `2px solid ${inspectorTab === "erc" ? palette.accent : "transparent"}`,
                  background: "transparent",
                  color: inspectorTab === "erc" ? palette.text : palette.muted,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Live ERC ({snapshot.erc.length})
              </button>
              <button
                type="button"
                onClick={() => setInspectorTab("netlist")}
                style={{
                  flex: 1,
                  padding: "7px 8px",
                  border: "none",
                  borderBottom: `2px solid ${inspectorTab === "netlist" ? palette.accent : "transparent"}`,
                  background: "transparent",
                  color: inspectorTab === "netlist" ? palette.text : palette.muted,
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Netlist ({snapshot.netlist.netlist.nets.length})
              </button>
            </div>

            <div style={{ flex: 1, overflowY: "auto", padding: 10, display: "flex", flexDirection: "column", gap: 8 }}>
              {inspectorTab === "erc" ? (
                <>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", fontSize: 10 }}>
                    <span
                      style={{
                        padding: "2px 7px",
                        borderRadius: 999,
                        background: errorCount > 0 ? palette.errSoft : palette.accentSoft,
                        color: errorCount > 0 ? palette.err : palette.accent,
                        fontWeight: 600,
                      }}
                    >
                      {errorCount} Errors
                    </span>
                    <span
                      style={{
                        padding: "2px 7px",
                        borderRadius: 999,
                        background: warningCount > 0 ? palette.warnSoft : palette.surfaceAlt,
                        color: warningCount > 0 ? palette.warn : palette.muted,
                        fontWeight: 600,
                      }}
                    >
                      {warningCount} Warnings
                    </span>
                  </div>

                  {snapshot.erc.length === 0 ? (
                    <div
                      style={{
                        padding: 10,
                        borderRadius: 6,
                        border: `1px solid ${palette.border}`,
                        background: palette.accentSoft,
                        color: palette.accent,
                        fontSize: 11,
                      }}
                    >
                      All live ERC checks passed.
                    </div>
                  ) : (
                    snapshot.erc.map((diag: KiCadDiagnostic, i: number) => (
                      <div
                        key={`erc-${diag.code}-${i}`}
                        style={{
                          padding: "7px 8px",
                          borderRadius: 6,
                          border: `1px solid ${palette.border}`,
                          background:
                            diag.severity === "error"
                              ? palette.errSoft
                              : diag.severity === "warning"
                                ? palette.warnSoft
                                : palette.bg,
                          fontSize: 11,
                          lineHeight: 1.4,
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                          <span
                            style={{
                              color:
                                diag.severity === "error"
                                  ? palette.err
                                  : diag.severity === "warning"
                                    ? palette.warn
                                    : palette.blue,
                            }}
                          >
                            {diag.code}
                          </span>
                          <span style={{ color: palette.muted, textTransform: "uppercase", fontSize: 9 }}>
                            {diag.severity}
                          </span>
                        </div>
                        <div style={{ marginTop: 3, color: palette.text }}>{diag.message}</div>
                      </div>
                    ))
                  )}
                </>
              ) : (
                <>
                  <div style={{ fontSize: 10, color: palette.muted }}>
                    {snapshot.netlist.netlist.components.length} components • {snapshot.netlist.netlist.nets.length}{" "}
                    nets • {snapshot.netlist.netlist.totalPins} pins
                  </div>

                  {snapshot.netlist.netlist.nets.length === 0 ? (
                    <div
                      style={{
                        padding: 10,
                        borderRadius: 6,
                        border: `1px solid ${palette.border}`,
                        background: palette.bg,
                        color: palette.muted,
                        fontSize: 11,
                      }}
                    >
                      No connected nets extracted yet.
                    </div>
                  ) : (
                    snapshot.netlist.netlist.nets.map((net) => (
                      <div
                        key={net.id}
                        style={{
                          padding: "6px 8px",
                          borderRadius: 6,
                          border: `1px solid ${palette.border}`,
                          background: palette.bg,
                          fontSize: 11,
                        }}
                      >
                        <div style={{ fontWeight: 700, color: palette.wire }}>{net.id}</div>
                        <div
                          style={{
                            marginTop: 3,
                            color: palette.muted,
                            fontFamily: "var(--ms-font-mono, monospace)",
                            fontSize: 10,
                            wordBreak: "break-word",
                          }}
                        >
                          {net.pins.map((p) => p.name).join(", ")}
                        </div>
                      </div>
                    ))
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </div>

      <SymbolEditorModal
        open={symbolEditorOpen}
        colorMode={colorMode}
        onClose={() => setSymbolEditorOpen(false)}
        onSaveToProject={(filename, content) => {
          onUpdateProjectFile?.(filename, content);
          setSymbolEditorOpen(false);
          setStatus({
            tone: onUpdateProjectFile ? "success" : "info",
            text: onUpdateProjectFile
              ? `Saved ${filename} to project.`
              : `Generated ${filename} (no onUpdateProjectFile handler bound).`,
          });
        }}
      />
    </div>
  );
};

export default InteractiveSchematicCanvas;
