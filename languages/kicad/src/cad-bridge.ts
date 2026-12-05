// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Bridge to `@modelscript/cad` Canonical `PCBLayout`.
 *
 * Converts a parsed `KiCadBoard` into ModelScript's canonical `PCBLayout` +
 * `NetlistGraph`, unlocking `runDRC`, `PCBRenderer`, `PCBRouter`,
 * `compileToIPC2581`, `compileToODB`, `generateGerbers`, and 3D PCBA clearance.
 */

import type {
  BomEntry,
  CopperZone,
  LayerStackup,
  Net,
  NetlistComponent,
  NetlistPin,
  PCBLayout,
  PadDefinition,
  TraceArc,
  TraceSegment,
  ViaDefinition,
} from "@modelscript/eda/ecad";
import type { KiCadBoard, KiCadPad } from "./types.js";

/** Map KiCad layer names to ModelScript canonical ECAD layer names. */
export function kicadLayerToCanonical(layer: string): string {
  switch (layer) {
    case "F.Cu":
      return "TopCopper";
    case "B.Cu":
      return "BottomCopper";
    case "F.SilkS":
    case "F.Silkscreen":
      return "TopSilkscreen";
    case "B.SilkS":
    case "B.Silkscreen":
      return "BottomSilkscreen";
    case "F.Mask":
      return "TopSolderMask";
    case "B.Mask":
      return "BottomSolderMask";
    case "F.Paste":
      return "TopPaste";
    case "B.Paste":
      return "BottomPaste";
    case "Edge.Cuts":
      return "BoardOutline";
    default:
      return layer;
  }
}

/** Map ModelScript canonical ECAD layer names back to KiCad layer names. */
export function canonicalLayerToKiCad(layer: string): string {
  switch (layer) {
    case "TopCopper":
      return "F.Cu";
    case "BottomCopper":
      return "B.Cu";
    case "TopSilkscreen":
      return "F.SilkS";
    case "BottomSilkscreen":
      return "B.SilkS";
    case "TopSolderMask":
      return "F.Mask";
    case "BottomSolderMask":
      return "B.Mask";
    case "TopPaste":
      return "F.Paste";
    case "BottomPaste":
      return "B.Paste";
    case "BoardOutline":
      return "Edge.Cuts";
    default:
      return layer;
  }
}

function mapPadShape(shape: KiCadPad["shape"]): PadDefinition["shape"] {
  if (shape === "circle" || shape === "oval" || shape === "roundrect") return shape;
  return "rect";
}

function resolvePadCopperLayer(pad: KiCadPad, fpLayer: string): string {
  if (pad.layers.includes("F.Cu") || pad.layers.includes("*.Cu")) return "TopCopper";
  if (pad.layers.includes("B.Cu")) return "BottomCopper";
  return kicadLayerToCanonical(fpLayer);
}

function mapStackupType(raw: string): LayerStackup["type"] {
  const t = raw.toLowerCase();
  if (t.includes("copper")) return "CONDUCTOR";
  if (t.includes("core") || t.includes("prepreg") || t.includes("dielectric")) return "DIELECTRIC";
  if (t.includes("mask")) return "SOLDERMASK";
  if (t.includes("silk")) return "SILKSCREEN";
  if (t.includes("paste")) return "PASTEMASK";
  return "OTHER";
}

export interface KiCad3DModelResolution {
  rawPath: string;
  resolvedPath?: string;
  exists: boolean;
  format: "step" | "wrl" | "unknown";
  bboxMm?: [number, number, number, number, number, number];
}

interface NodeFsLike {
  existsSync(path: string): boolean;
  statSync(path: string): { isFile(): boolean };
  readFileSync(path: string, encoding: "utf8"): string;
}

function getNodeFs(): NodeFsLike | undefined {
  const proc = (
    globalThis as {
      process?: { getBuiltinModule?: (name: string) => unknown };
    }
  ).process;
  if (typeof proc?.getBuiltinModule !== "function") return undefined;
  return proc.getBuiltinModule("node:fs") as NodeFsLike | undefined;
}

/**
 * Expands KiCad 3D model path variables (`${KICAD8_3DMODEL_DIR}`, `${KICAD7_3DMODEL_DIR}`,
 * `${KICAD6_3DMODEL_DIR}`, `${KIPRJMOD}`, and any `${VAR}`) using `vars` then `process.env`.
 */
export function resolveKiCad3DModelPath(rawPath: string, vars?: Record<string, string>): string {
  const procEnv = (
    globalThis as {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process?.env;

  return rawPath.replace(/\$\{([^}]+)\}(\/?)/g, (match, name: string, slash: string) => {
    let val: string | undefined;
    if (vars && Object.prototype.hasOwnProperty.call(vars, name)) {
      val = vars[name];
    }
    if (val === undefined && procEnv && Object.prototype.hasOwnProperty.call(procEnv, name)) {
      val = procEnv[name];
    }
    if (val === undefined) return match;
    if (val.endsWith("/") && slash === "/") {
      return val.slice(0, -1) + slash;
    }
    return val + slash;
  });
}

function detect3DModelFormat(filePath: string): "step" | "wrl" | "unknown" {
  const lower = filePath.trim().toLowerCase();
  if (lower.endsWith(".step") || lower.endsWith(".stp")) return "step";
  if (lower.endsWith(".wrl")) return "wrl";
  return "unknown";
}

function extractStepBboxMm(text: string): [number, number, number, number, number, number] | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let count = 0;

  const re = /CARTESIAN_POINT\s*\([^()]*,\s*\(\s*([^(),\s]+)\s*,\s*([^(),\s]+)\s*,\s*([^(),\s]+)\s*\)\s*\)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const x = Number(m[1]!.replace(/[dD]/, "e"));
    const y = Number(m[2]!.replace(/[dD]/, "e"));
    const z = Number(m[3]!.replace(/[dD]/, "e"));
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
    count++;
  }

  return count > 0 ? [minX, minY, minZ, maxX, maxY, maxZ] : undefined;
}

function extractWrlBboxMm(text: string): [number, number, number, number, number, number] | undefined {
  const cleaned = text.replace(/#[^\r\n]*/g, " ");
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let count = 0;

  const pointRe = /\bpoint\s*\[/g;
  let m: RegExpExecArray | null;
  while ((m = pointRe.exec(cleaned)) !== null) {
    const openIdx = cleaned.indexOf("[", m.index);
    const closeIdx = cleaned.indexOf("]", openIdx + 1);
    if (openIdx < 0 || closeIdx < 0) continue;
    const body = cleaned.slice(openIdx + 1, closeIdx);
    const tokens = body
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    for (let i = 0; i + 2 < tokens.length; i += 3) {
      const x = Number(tokens[i]);
      const y = Number(tokens[i + 1]);
      const z = Number(tokens[i + 2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
      count++;
    }
    pointRe.lastIndex = closeIdx + 1;
  }

  return count > 0 ? [minX, minY, minZ, maxX, maxY, maxZ] : undefined;
}

/**
 * Resolves a KiCad 3D model path, checks its existence on disk, detects its format
 * (`.step`/`.stp` vs `.wrl`), and extracts a lightweight bounding box when present.
 */
export function inspectKiCad3DModel(rawPath: string, vars?: Record<string, string>): KiCad3DModelResolution {
  const resolvedPath = resolveKiCad3DModelPath(rawPath, vars);
  const format = detect3DModelFormat(resolvedPath || rawPath);
  let exists = false;
  let bboxMm: [number, number, number, number, number, number] | undefined;

  if (resolvedPath.length > 0 && !/\$\{[^}]+\}/.test(resolvedPath)) {
    const fs = getNodeFs();
    if (fs) {
      try {
        exists = fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile();
        if (exists && (format === "step" || format === "wrl")) {
          const text = fs.readFileSync(resolvedPath, "utf8");
          bboxMm = format === "step" ? extractStepBboxMm(text) : extractWrlBboxMm(text);
        }
      } catch {
        exists = false;
      }
    }
  }

  return {
    rawPath,
    ...(resolvedPath.length > 0 ? { resolvedPath } : {}),
    exists,
    format,
    ...(bboxMm !== undefined ? { bboxMm } : {}),
  };
}

function isSupported3DModelAssetPath(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  return lower.endsWith(".step") || lower.endsWith(".stp") || lower.endsWith(".wrl") || lower.endsWith(".obj");
}

/**
 * Loads `.step`/`.stp`/`.wrl`/`.obj` 3D model files referenced by footprints in a `KiCadBoard`
 * into a path-keyed `Record<string, string>` suitable for `buildPcb3dScene(layout, { modelAssets })`.
 * Keys both the raw KiCad `m.path` and the expanded `resolvedPath` for seamless lookup.
 */
export function loadKiCadBoardModelAssets(board: KiCadBoard, vars?: Record<string, string>): Record<string, string> {
  const assets: Record<string, string> = {};
  const fs = getNodeFs();
  if (!fs) return assets;

  const readCache = new Map<string, string | null>();
  for (const fp of board.footprints) {
    if (!fp.models3d || fp.models3d.length === 0) continue;
    for (const m of fp.models3d) {
      if (!m.path) continue;
      const resolvedPath = resolveKiCad3DModelPath(m.path, vars);
      if (resolvedPath.length === 0 || /\$\{[^}]+\}/.test(resolvedPath) || !isSupported3DModelAssetPath(resolvedPath)) {
        continue;
      }

      let text = readCache.get(resolvedPath);
      if (text === undefined) {
        try {
          if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
            text = fs.readFileSync(resolvedPath, "utf8");
          } else {
            text = null;
          }
        } catch {
          text = null;
        }
        readCache.set(resolvedPath, text);
      }

      if (text !== null) {
        assets[m.path] = text;
        assets[resolvedPath] = text;
      }
    }
  }

  return assets;
}

/**
 * Converts a parsed `KiCadBoard` into ModelScript's canonical `PCBLayout`.
 */
export function kicadBoardToPcbLayout(board: KiCadBoard, options?: { modelVars?: Record<string, string> }): PCBLayout {
  const pads: PadDefinition[] = [];
  const components: NetlistComponent[] = [];
  const netPins = new Map<string, NetlistPin[]>();
  const bom: Record<string, BomEntry> = {};

  for (const net of board.nets) {
    if (net.name) {
      netPins.set(net.name, []);
    }
  }

  const seenRefs = new Set<string>();
  let anonCounter = 1;
  for (const fp of board.footprints) {
    let ref = fp.refDes || fp.libId || `FP_${anonCounter}`;
    if (ref === "REF**" || seenRefs.has(ref)) {
      while (seenRefs.has(`${ref === "REF**" ? "MH" : ref}_${anonCounter}`)) anonCounter++;
      ref = `${ref === "REF**" ? "MH" : ref}_${anonCounter++}`;
    }
    seenRefs.add(ref);
    const pinNames: string[] = [];

    for (const pad of fp.pads) {
      pinNames.push(pad.number);
      const layer = resolvePadCopperLayer(pad, fp.layer);
      const padDef: PadDefinition = {
        center: pad.boardPos,
        shape: mapPadShape(pad.shape),
        width: pad.size[0],
        height: pad.size[1],
        drill: pad.drill,
        ...(pad.drillSize ? { drillWidth: pad.drillSize[0], drillHeight: pad.drillSize[1] } : {}),
        ...(pad.padType === "np_thru_hole" ? { plated: false } : {}),
        layer,
        net: pad.netName,
        component: ref,
      };
      if (pad.layers.length > 0) {
        padDef.layers = pad.layers.map(kicadLayerToCanonical);
      }
      if (pad.hasExplicitRotation) {
        padDef.rotation = pad.rotation;
      } else if (pad.rotation || fp.rotation) {
        padDef.rotation = pad.rotation || fp.rotation;
      }
      pads.push(padDef);

      if (pad.netName) {
        let pins = netPins.get(pad.netName);
        if (!pins) {
          pins = [];
          netPins.set(pad.netName, pins);
        }
        pins.push({
          name: `${ref}.${pad.number}`,
          component: ref,
          localName: pad.number,
        });
      }
    }

    components.push({
      name: ref,
      pins: pinNames,
      placement: {
        footprint: fp.libId || null,
        layer: kicadLayerToCanonical(fp.layer),
        x: fp.at[0],
        y: fp.at[1],
        angle: fp.rotation,
      },
    });

    const bomEntry: BomEntry = { refDes: ref };
    if (fp.value) bomEntry.value = fp.value;
    if (fp.libId) bomEntry.footprint = fp.libId;
    if (fp.mpn !== undefined) bomEntry.mpn = fp.mpn;
    if (fp.bodySizeMm !== undefined) bomEntry.bodySizeMm = fp.bodySizeMm;
    if (fp.fabPolygon !== undefined) bomEntry.fabPolygon = fp.fabPolygon;
    if (fp.models3d !== undefined) {
      bomEntry.models3d = fp.models3d.map((m) => ({
        ...m,
        path: resolveKiCad3DModelPath(m.path, options?.modelVars),
      }));
    }
    if (fp.dnp !== undefined) bomEntry.dnp = fp.dnp;
    bom[ref] = bomEntry;
  }

  const nets: Net[] = [];
  let totalPins = 0;
  for (const [id, pins] of netPins) {
    nets.push({ id, pins });
    totalPins += pins.length;
  }

  const traces: TraceSegment[] = board.segments.map((s) => ({
    start: s.start,
    end: s.end,
    width: s.width,
    layer: kicadLayerToCanonical(s.layer),
    net: s.netName,
  }));

  const arcs: TraceArc[] = board.arcs.map((a) => ({
    start: a.start,
    mid: a.mid,
    end: a.end,
    width: a.width,
    layer: kicadLayerToCanonical(a.layer),
    net: a.netName,
  }));

  const vias: ViaDefinition[] = board.vias.map((v) => ({
    center: v.at,
    drill: v.drill,
    annularRing: Math.max(0.05, (v.size - v.drill) / 2),
    ...(v.layers.length >= 2
      ? { layers: [kicadLayerToCanonical(v.layers[0]!), kicadLayerToCanonical(v.layers[1]!)] as [string, string] }
      : {}),
    net: v.netName,
  }));

  const zones: CopperZone[] = [];
  for (const z of board.zones) {
    if (z.filledPolygons && z.filledPolygons.length > 0) {
      const byLayer = new Map<string, [number, number][][]>();
      for (const fp of z.filledPolygons) {
        const canonLayer = kicadLayerToCanonical(fp.layer);
        let arr = byLayer.get(canonLayer);
        if (!arr) {
          arr = [];
          byLayer.set(canonLayer, arr);
        }
        arr.push(fp.vertices);
      }
      for (const [canonLayer, polys] of byLayer) {
        const out: CopperZone = {
          net: z.netName,
          layer: canonLayer,
          vertices: z.vertices,
          filledPolygons: polys,
        };
        if (z.clearance !== undefined) out.clearance = z.clearance;
        zones.push(out);
      }
    } else {
      const out: CopperZone = {
        net: z.netName,
        layer: kicadLayerToCanonical(z.layer),
        vertices: z.vertices,
      };
      if (z.clearance !== undefined) out.clearance = z.clearance;
      zones.push(out);
    }
  }

  const stackup: LayerStackup[] = board.stackup.map((sl, idx) => {
    const canonicalName = kicadLayerToCanonical(sl.name);
    const entry: LayerStackup = {
      name: canonicalName,
      type: mapStackupType(sl.type),
      sequence: idx + 1,
    };
    if (canonicalName.startsWith("Top")) entry.side = "TOP";
    else if (canonicalName.startsWith("Bottom")) entry.side = "BOTTOM";
    else entry.side = "INTERNAL";
    if (sl.thicknessMm !== undefined) entry.thicknessMm = sl.thicknessMm;
    if (sl.material !== undefined) entry.material = sl.material;
    if (sl.dielectricConstant !== undefined) entry.dielectricConstant = sl.dielectricConstant;
    if (sl.lossTangent !== undefined) entry.lossTangent = sl.lossTangent;
    return entry;
  });

  const layout: PCBLayout = {
    traces,
    pads,
    vias,
    outline:
      board.outline.length >= 3
        ? {
            vertices: board.outline,
            ...(board.outlineHoles && board.outlineHoles.length > 0 ? { holes: board.outlineHoles } : {}),
          }
        : null,
    netlist: {
      nets,
      components,
      totalPins,
      totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
    },
  };

  if (stackup.length > 0) layout.stackup = stackup;
  if (arcs.length > 0) layout.arcs = arcs;
  if (zones.length > 0) layout.zones = zones;
  if (Object.keys(bom).length > 0) layout.bom = bom;
  if (board.graphicLines && board.graphicLines.length > 0) layout.graphicLines = board.graphicLines;
  if (board.graphicPolys && board.graphicPolys.length > 0) layout.graphicPolys = board.graphicPolys;
  if (board.graphicTexts && board.graphicTexts.length > 0) layout.graphicTexts = board.graphicTexts;

  return layout;
}

export interface KiCadCameraTourStop {
  id: string;
  label: string;
  subtitle?: string | undefined;
  position: [number, number, number];
  target: [number, number, number];
  durationSec: number;
  holdSec?: number | undefined;
  easing?: "auto" | "linear" | "ease-in" | "ease-out" | "smooth" | undefined;
  highlightComponent?: string | undefined;
}

export interface KiCadCameraTour {
  id: string;
  title: string;
  sourceFormat?: string | undefined;
  stops: KiCadCameraTourStop[];
  loop?: boolean | undefined;
}

/**
 * Generates a PCB-structure-driven 3D camera flythrough tour from a `KiCadBoard`:
 * board overview -> top IC/connector footprints -> copper & via stack grazing pass -> reverse orbit.
 */
export function kicadBoardToCameraTour(board: KiCadBoard): KiCadCameraTour | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const includePt = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const pt of board.outline) includePt(pt[0], pt[1]);
  for (const fp of board.footprints) {
    includePt(fp.at[0], fp.at[1]);
    for (const pad of fp.pads) includePt(pad.boardPos[0], pad.boardPos[1]);
  }
  for (const seg of board.segments) {
    includePt(seg.start[0], seg.start[1]);
    includePt(seg.end[0], seg.end[1]);
  }

  if (!Number.isFinite(minX)) return null;

  const cx = (minX + maxX) * 0.5;
  const cz = -(minY + maxY) * 0.5;
  const spanX = Math.max(10, maxX - minX);
  const spanY = Math.max(10, maxY - minY);
  const boardSpan = Math.hypot(spanX, spanY);
  const boardThicknessMm = Math.max(
    1.6,
    board.stackup.reduce((acc, s) => acc + (s.thicknessMm ?? 0.2), 0),
  );

  const stops: KiCadCameraTourStop[] = [
    {
      id: "kicad-board-overview",
      label: "PCB Board Overview",
      subtitle: `${spanX.toFixed(1)} × ${spanY.toFixed(1)} mm · ${board.footprints.length} footprints`,
      position: [cx + boardSpan * 0.65, boardSpan * 0.52 + boardThicknessMm, cz + boardSpan * 0.68],
      target: [cx, 0, cz],
      durationSec: 2.4,
      holdSec: 1.2,
    },
  ];

  // Pick up to 3 largest/highest-pad-count footprints (ICs, connectors, packages)
  const rankedFootprints = [...board.footprints]
    .map((fp) => {
      let fMinX = fp.at[0];
      let fMaxX = fp.at[0];
      let fMinY = fp.at[1];
      let fMaxY = fp.at[1];
      for (const p of fp.pads) {
        if (p.boardPos[0] < fMinX) fMinX = p.boardPos[0];
        if (p.boardPos[0] > fMaxX) fMaxX = p.boardPos[0];
        if (p.boardPos[1] < fMinY) fMinY = p.boardPos[1];
        if (p.boardPos[1] > fMaxY) fMaxY = p.boardPos[1];
      }
      const fpSpan = Math.max(4, Math.hypot(fMaxX - fMinX, fMaxY - fMinY));
      return {
        fp,
        score: fp.pads.length * 10 + fpSpan,
        fx: (fMinX + fMaxX) * 0.5,
        fz: -(fMinY + fMaxY) * 0.5,
        fpSpan,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  const fpAngles = [32, -48, 134];
  rankedFootprints.forEach((item, idx) => {
    const theta = ((fpAngles[idx % fpAngles.length] ?? 32) * Math.PI) / 180;
    const dist = Math.max(boardSpan * 0.16, item.fpSpan * 1.35);
    const elev = Math.max(boardThicknessMm * 2.2, item.fpSpan * 0.72);
    stops.push({
      id: `kicad-fp-${idx}-${item.fp.refDes}`,
      label: `${item.fp.refDes}: ${item.fp.value || item.fp.libId}`,
      subtitle: `${item.fp.pads.length} pads · ${item.fp.layer}`,
      position: [item.fx + Math.cos(theta) * dist, elev, item.fz + Math.sin(theta) * dist],
      target: [item.fx, 0, item.fz],
      durationSec: 2.0,
      holdSec: 0,
      ...(idx > 0 ? { easing: "linear" as const } : {}),
      highlightComponent: item.fp.refDes,
    });
  });

  // Continuous end-to-end low-altitude copper trace & via corridor sweep
  const viaSample = board.vias[Math.floor(board.vias.length / 2)];
  const vx = viaSample ? viaSample.at[0] : cx;
  const vz = viaSample ? -viaSample.at[1] : cz;
  let segXLen = 0;
  let segZLen = 0;
  for (const s of board.segments) {
    segXLen += Math.abs(s.end[0] - s.start[0]);
    segZLen += Math.abs(s.end[1] - s.start[1]);
  }
  const sweepX = segXLen >= segZLen;
  const halfTravel = (sweepX ? spanX : spanY) * 0.52;
  const corridorAlt = Math.max(boardThicknessMm * 2.4, boardSpan * 0.085);
  const edgeAlt = corridorAlt * 1.65;
  const lookAhead = Math.max(6, boardSpan * 0.28);
  const makeBoardVec = (t: number, yVal: number): [number, number, number] =>
    sweepX ? [cx + t, yVal, vz] : [vx, yVal, cz + t];

  stops.push({
    id: "kicad-copper-entry",
    label: "Copper & Via Stack",
    subtitle: `${board.segments.length} traces · ${board.vias.length} vias (entry)`,
    position: makeBoardVec(-halfTravel, edgeAlt),
    target: makeBoardVec(-halfTravel + lookAhead, 0),
    durationSec: 1.8,
    holdSec: 0,
    easing: "linear",
  });
  stops.push({
    id: "kicad-copper-stack",
    label: "Copper & Via Stack",
    subtitle: `${board.segments.length} traces · ${board.vias.length} vias`,
    position: makeBoardVec(0, corridorAlt),
    target: makeBoardVec(lookAhead * 0.85, 0),
    durationSec: 1.9,
    holdSec: 0,
    easing: "linear",
  });
  stops.push({
    id: "kicad-copper-exit",
    label: "Copper & Via Stack",
    subtitle: `${board.segments.length} traces · ${board.vias.length} vias (exit)`,
    position: makeBoardVec(halfTravel, edgeAlt),
    target: makeBoardVec(halfTravel + lookAhead * 0.5, 0),
    durationSec: 1.9,
    holdSec: 0,
    easing: "linear",
  });

  stops.push({
    id: "kicad-reverse-orbit",
    label: "PCB Reverse Orbit",
    subtitle: `${board.nets.length} nets`,
    position: [cx - boardSpan * 0.62, boardSpan * 0.46 + boardThicknessMm, cz - boardSpan * 0.66],
    target: [cx, 0, cz],
    durationSec: 2.5,
    holdSec: 1.2,
  });

  return {
    id: `kicad:${board.footprints.length}:${board.segments.length}:${board.vias.length}:${boardSpan.toFixed(1)}`,
    title: "KiCad PCB Flythrough",
    sourceFormat: "kicad",
    stops,
    loop: true,
  };
}
