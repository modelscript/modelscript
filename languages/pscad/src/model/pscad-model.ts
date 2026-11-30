// SPDX-License-Identifier: AGPL-3.0-or-later

import { type XmlElement } from "@modelscript/dsl/xml";
import { globalLibraryRegistry } from "@modelscript/runtime";
import { parsePscadXmlDocument } from "../parser/wasm-loader.js";

/**
 * Semantic model of a PSCAD project (`.pscx`/`.pslx`) built on the lossless XML CST.
 *
 * Every entity keeps its source `element` (exact offsets), so diagrams, LSP features and the
 * edit engine can all address the original text without re-serializing anything.
 */

export interface Pt {
  x: number;
  y: number;
}

export interface ModelPort {
  name: string;
  /** Local position relative to the owning definition's origin. */
  x: number;
  y: number;
  mode: number;
  dim: number;
  datatype: number;
  electype: number;
  element: XmlElement;
}

export interface ModelInstance {
  id: string;
  /** Raw `defn` value, e.g. `master:resistor` or `DC_EMT_lib:AC_Grid_Eq`. */
  defn: string;
  /** Library part (`master`, a project name) and definition name. */
  lib: string;
  defnName: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  orient: number;
  disabled: boolean;
  params: Map<string, string>;
  element: XmlElement;
  /** Ports resolved at the instance (user definitions or catalog); empty for unknown masters. */
  ports: ResolvedPort[];
}

export interface ResolvedPort {
  name: string;
  /** Absolute canvas position. */
  x: number;
  y: number;
  /** How the position was determined. */
  source: "definition" | "catalog" | "inferred";
  dim?: number;
  electype?: number;
  /** PSCAD port mode: 1 = signal input, 2 = signal output, 3 = electrical. */
  mode?: number;
}

export interface ModelWire {
  id: string;
  /** Absolute vertices (wire origin + relative vertex offsets). */
  vertices: Pt[];
  element: XmlElement;
}

import { parseChecksSegment, parseFlyBySegment, parseScriptElement } from "../script/script-parser.js";
import type { PscadCheckRule, PscadFlyByDoc, PscadScriptSegment } from "../types.js";

export interface ModelDefinition {
  name: string;
  id: string;
  params: Map<string, string>;
  ports: ModelPort[];
  instances: ModelInstance[];
  wires: ModelWire[];
  element: XmlElement;
  scripts?: Map<string, PscadScriptSegment> | undefined;
  flyBy?: PscadFlyByDoc | undefined;
  checks?: PscadCheckRule[] | undefined;
}

export interface PscadProjectModel {
  name: string;
  version: string;
  target: string;
  definitions: Map<string, ModelDefinition>;
  root: XmlElement;
  errors: { start: number; end: number }[];
}

const num = (s: string | undefined, d = 0): number => {
  const v = s === undefined ? NaN : Number(s);
  return Number.isFinite(v) ? v : d;
};

export function attr(el: XmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  return el.attributes.find((a) => a.name.toLowerCase() === lower)?.value;
}

export function childrenNamed(el: XmlElement, name: string): XmlElement[] {
  const lower = name.toLowerCase();
  return el.children.filter((c) => c.name.toLowerCase() === lower);
}

export function readParamList(el: XmlElement): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of childrenNamed(el, "param")) {
    const name = attr(p, "name");
    if (name !== undefined) out.set(name, attr(p, "value") ?? p.text.trim());
  }
  for (const pl of childrenNamed(el, "paramlist")) {
    for (const p of childrenNamed(pl, "param")) {
      const name = attr(p, "name");
      if (name !== undefined) out.set(name, attr(p, "value") ?? p.text.trim());
    }
  }
  return out;
}

/** Applies PSCAD orientation (0-3 rotation steps, 4-7 mirrored) to a local offset. */
export function orientOffset(p: Pt, orient: number): Pt {
  let { x, y } = p;
  if (orient >= 4) x = -x;
  switch (orient % 4) {
    case 1:
      return { x: -y, y: x };
    case 2:
      return { x: -x, y: -y };
    case 3:
      return { x: y, y: -x };
    default:
      return { x, y };
  }
}

function collectSchematic(
  el: XmlElement,
  instances: ModelInstance[],
  wires: ModelWire[],
  catalogPorts?: (defn: string) => ModelPort[] | undefined,
  wireCounter: { next: number } = { next: 1 },
): void {
  for (const c of el.children) {
    const tag = c.name.toLowerCase();
    const clsAttr = (attr(c, "classid") ?? "").toLowerCase();
    if ((tag === "user" || tag === "component") && (!clsAttr || clsAttr === "usercmp")) {
      const defn = attr(c, "defn") ?? attr(c, "name") ?? "";
      const colon = defn.indexOf(":");
      instances.push({
        id: attr(c, "id") ?? "",
        defn,
        lib: colon >= 0 ? defn.slice(0, colon) : "",
        defnName: colon >= 0 ? defn.slice(colon + 1) : defn,
        x: num(attr(c, "x")),
        y: num(attr(c, "y")),
        w: num(attr(c, "w")),
        h: num(attr(c, "h")),
        z: num(attr(c, "z")),
        orient: num(attr(c, "orient")),
        disabled: attr(c, "disable") === "true" || attr(c, "disabled") === "true",
        params: readParamList(c),
        element: c,
        ports: [],
      });
      void catalogPorts;
    } else if (tag === "wire") {
      if (clsAttr === "branch") {
        // `Branch` wires wrap nested components; descend.
        collectSchematic(c, instances, wires, catalogPorts, wireCounter);
      } else if (clsAttr !== "bus") {
        const ox = num(attr(c, "x"));
        const oy = num(attr(c, "y"));
        const verts = c.children
          .filter((v) => v.name.toLowerCase() === "vertex")
          .map((v) => ({ x: ox + num(attr(v, "x")), y: oy + num(attr(v, "y")) }));
        if (verts.length === 0) {
          const x1Raw = attr(c, "x1") ?? attr(c, "x");
          const y1Raw = attr(c, "y1") ?? attr(c, "y");
          const x2Raw = attr(c, "x2");
          const y2Raw = attr(c, "y2");
          const wRaw = attr(c, "w");
          const hRaw = attr(c, "h");
          if (x2Raw !== undefined || y2Raw !== undefined) {
            const x1 = num(x1Raw);
            const y1 = num(y1Raw);
            verts.push({ x: x1, y: y1 }, { x: num(x2Raw, x1), y: num(y2Raw, y1) });
          } else if (wRaw !== undefined || hRaw !== undefined) {
            verts.push({ x: ox, y: oy }, { x: ox + num(wRaw), y: oy + num(hRaw) });
          }
        }
        if (verts.length >= 2) {
          wires.push({
            id: attr(c, "id") || `wire_${wireCounter.next++}`,
            vertices: verts,
            element: c,
          });
        } else {
          collectSchematic(c, instances, wires, catalogPorts, wireCounter);
        }
      }
    }
  }
}

export function buildProjectModel(
  source: string,
  external?: ExternalDefinitions,
  preParsedDoc?: ReturnType<typeof parsePscadXmlDocument>,
): PscadProjectModel {
  const doc = preParsedDoc ?? parsePscadXmlDocument(source);
  const root = doc.root;
  if (!root) {
    throw new Error("PSCAD project has no root element");
  }
  const model: PscadProjectModel = {
    name: attr(root, "name") ?? "",
    version: attr(root, "version") ?? "",
    target: attr(root, "Target") ?? "",
    definitions: new Map(),
    root,
    errors: doc.errors,
  };
  const defsEl = childrenNamed(root, "definitions")[0];
  const defElements = defsEl ? childrenNamed(defsEl, "Definition") : [];
  for (const d of defElements) {
    const name = attr(d, "name") ?? "";
    const ports: ModelPort[] = [];
    const graphics = childrenNamed(d, "graphics")[0];
    const portEls = graphics ? childrenNamed(graphics, "Port") : [];
    for (const p of portEls) {
      const pr = readParamList(p);
      const pName = attr(p, "name") ?? pr.get("name") ?? "";
      ports.push({
        name: pName,
        x: num(attr(p, "x")),
        y: num(attr(p, "y")),
        mode: num(attr(p, "mode") ?? pr.get("mode")),
        dim: num(attr(p, "dim") ?? pr.get("dim"), 1),
        datatype: num(attr(p, "datatype") ?? pr.get("datatype")),
        electype: num(attr(p, "electype") ?? pr.get("electype")),
        element: p,
      });
    }
    const instances: ModelInstance[] = [];
    const wires: ModelWire[] = [];
    const sch = childrenNamed(d, "schematic")[0];
    if (sch) collectSchematic(sch, instances, wires);

    const scriptEl = childrenNamed(d, "script")[0];
    let scripts: Map<string, PscadScriptSegment> | undefined;
    let flyBy: PscadFlyByDoc | undefined;
    let checks: PscadCheckRule[] | undefined;
    if (scriptEl) {
      scripts = parseScriptElement(scriptEl, source);
      const flyByText = scripts.get("flyby")?.content;
      if (flyByText) flyBy = parseFlyBySegment(flyByText);
      const checksText = scripts.get("checks")?.content;
      if (checksText) checks = parseChecksSegment(checksText);
    }

    model.definitions.set(name, {
      name,
      id: attr(d, "id") ?? "",
      params: readParamList(d),
      ports,
      instances,
      wires,
      element: d,
      scripts,
      flyBy,
      checks,
    });
  }
  finalizeModel(model, external);
  return model;
}

/**
 * Builds every project of a workspace and resolves cross-file user definitions
 * (e.g. a case instantiating `DC_EMT_lib:AC_Grid_Eq` from a `.pslx`). Keyed by project name.
 */
export function buildWorkspaceModels(sources: string[]): Map<string, PscadProjectModel> {
  const models = sources.map((s) => buildProjectModel(s));
  const byName = new Map(models.map((m) => [m.name, m]));
  const lookup: ExternalDefinitions = (lib, name) => byName.get(lib)?.definitions.get(name);
  for (const m of models) finalizeModel(m, lookup);
  return byName;
}

/** Looks up a definition in another project, e.g. `DC_EMT_lib:AC_Grid_Eq`. */
export type ExternalDefinitions = (lib: string, name: string) => ModelDefinition | undefined;

/**
 * (Re)computes instance ports: user-definition ports first (local or external), then geometry-based
 * inference for the rest. Safe to call again once more projects of a workspace are known.
 */
export function finalizeModel(model: PscadProjectModel, external?: ExternalDefinitions): void {
  for (const def of model.definitions.values()) for (const i of def.instances) i.ports = [];
  resolvePorts(model, external);
  for (const def of model.definitions.values()) inferPorts(def);
}

function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  return (
    p.x >= Math.min(a.x, b.x) &&
    p.x <= Math.max(a.x, b.x) &&
    p.y >= Math.min(a.y, b.y) &&
    p.y <= Math.max(a.y, b.y) &&
    (a.x === b.x ? p.x === a.x : a.y === b.y ? p.y === a.y : true)
  );
}

/** Distance from a point to an origin-centered component box (PSCAD x/y is the component center). */
function distToBox(p: Pt, i: ModelInstance): number {
  const swap = i.orient % 2 === 1;
  const hw = (swap ? i.h : i.w) / 2;
  const hh = (swap ? i.w : i.h) / 2;
  const dx = Math.max(Math.abs(p.x - i.x) - hw, 0);
  const dy = Math.max(Math.abs(p.y - i.y) - hh, 0);
  return Math.hypot(dx, dy);
}

const SPATIAL_GRID_CELL = 36;

function gridCellKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

function insertSegmentIntoGrid<T>(grid: Map<string, T[]>, a: Pt, b: Pt, item: T, cellSize = SPATIAL_GRID_CELL): void {
  const minCx = Math.floor(Math.min(a.x, b.x) / cellSize);
  const maxCx = Math.floor(Math.max(a.x, b.x) / cellSize);
  const minCy = Math.floor(Math.min(a.y, b.y) / cellSize);
  const maxCy = Math.floor(Math.max(a.y, b.y) / cellSize);
  const spanX = maxCx - minCx;
  const spanY = maxCy - minCy;
  // Walk axis-aligned strips cleanly; for long diagonal segments use step sampling to stay O(L/cell)
  if ((spanX + 1) * (spanY + 1) <= 64) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      for (let cy = minCy; cy <= maxCy; cy++) {
        const key = gridCellKey(cx, cy);
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(item);
      }
    }
    return;
  }
  const steps = Math.max(spanX, spanY, 1) * 2;
  const visited = new Set<string>();
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const cx = Math.floor((a.x + (b.x - a.x) * t) / cellSize);
    const cy = Math.floor((a.y + (b.y - a.y) * t) / cellSize);
    const key = gridCellKey(cx, cy);
    if (visited.has(key)) continue;
    visited.add(key);
    let bucket = grid.get(key);
    if (!bucket) {
      bucket = [];
      grid.set(key, bucket);
    }
    bucket.push(item);
  }
}

/**
 * Master-library port layouts are not stored in project files, so for components without a known
 * layout we infer ports from wire ends that dangle next to the component body. Ends that land on
 * another wire are junctions, not ports.
 */
export function inferPorts(def: ModelDefinition, tolerance = 4): void {
  const knownPortCoords = new Set<string>();
  const instGrid = new Map<string, ModelInstance[]>();
  const candInstances: ModelInstance[] = [];

  for (const inst of def.instances) {
    for (const p of inst.ports) {
      knownPortCoords.add(`${p.x},${p.y}`);
    }
    if (!inst.ports.some((p) => p.source === "definition")) {
      candInstances.push(inst);
      const swap = inst.orient % 2 === 1;
      const hw = (swap ? inst.h : inst.w) / 2 + tolerance;
      const hh = (swap ? inst.w : inst.h) / 2 + tolerance;
      const minCx = Math.floor((inst.x - hw) / SPATIAL_GRID_CELL);
      const maxCx = Math.floor((inst.x + hw) / SPATIAL_GRID_CELL);
      const minCy = Math.floor((inst.y - hh) / SPATIAL_GRID_CELL);
      const maxCy = Math.floor((inst.y + hh) / SPATIAL_GRID_CELL);
      // Bounded bbox: cap extreme malformed widths cleanly
      if ((maxCx - minCx + 1) * (maxCy - minCy + 1) <= 256) {
        for (let cx = minCx; cx <= maxCx; cx++) {
          for (let cy = minCy; cy <= maxCy; cy++) {
            const key = gridCellKey(cx, cy);
            let bucket = instGrid.get(key);
            if (!bucket) {
              bucket = [];
              instGrid.set(key, bucket);
            }
            bucket.push(inst);
          }
        }
      } else {
        const key = "__oversized__";
        let bucket = instGrid.get(key);
        if (!bucket) {
          bucket = [];
          instGrid.set(key, bucket);
        }
        bucket.push(inst);
      }
    }
  }

  interface SegEntry {
    wireIdx: number;
    a: Pt;
    b: Pt;
  }
  const segGrid = new Map<string, SegEntry[]>();
  for (let wi = 0; wi < def.wires.length; wi++) {
    const w = def.wires[wi]!;
    for (let k = 1; k < w.vertices.length; k++) {
      const a = w.vertices[k - 1]!;
      const b = w.vertices[k]!;
      insertSegmentIntoGrid(segGrid, a, b, { wireIdx: wi, a, b });
    }
  }

  const oversized = instGrid.get("__oversized__");
  for (let wi = 0; wi < def.wires.length; wi++) {
    const w = def.wires[wi]!;
    for (const e of wireEnds(w)) {
      if (knownPortCoords.has(`${e.x},${e.y}`)) continue;
      const cx = Math.floor(e.x / SPATIAL_GRID_CELL);
      const cy = Math.floor(e.y / SPATIAL_GRID_CELL);
      let hitsOtherWire = false;
      for (let dx = -1; dx <= 1 && !hitsOtherWire; dx++) {
        for (let dy = -1; dy <= 1 && !hitsOtherWire; dy++) {
          const bucket = segGrid.get(gridCellKey(cx + dx, cy + dy));
          if (!bucket) continue;
          for (const seg of bucket) {
            if (seg.wireIdx !== wi && onSegment(e, seg.a, seg.b)) {
              hitsOtherWire = true;
              break;
            }
          }
        }
      }
      if (hitsOtherWire) continue;

      let best: ModelInstance | undefined;
      let bd = Infinity;
      const seenInst = new Set<ModelInstance>();
      const checkInst = (i: ModelInstance) => {
        if (seenInst.has(i)) return;
        seenInst.add(i);
        const d = distToBox(e, i);
        if (d < bd) {
          bd = d;
          best = i;
        }
      };
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const bucket = instGrid.get(gridCellKey(cx + dx, cy + dy));
          if (bucket) for (const inst of bucket) checkInst(inst);
        }
      }
      if (oversized) for (const inst of oversized) checkInst(inst);
      if (best && bd <= tolerance) {
        best.ports.push({ name: "", x: e.x, y: e.y, source: "inferred" });
        knownPortCoords.add(`${e.x},${e.y}`);
      }
    }
  }
}

/** Resolves instance ports from user definitions in the same project (cross-file in workspace phase). */
function resolvePorts(model: PscadProjectModel, external?: ExternalDefinitions): void {
  for (const def of model.definitions.values()) {
    for (const inst of def.instances) {
      const target =
        inst.lib === model.name || inst.lib === ""
          ? model.definitions.get(inst.defnName)
          : external?.(inst.lib, inst.defnName);
      if (target) {
        inst.ports = target.ports.map((p) => {
          const o = orientOffset({ x: p.x, y: p.y }, inst.orient);
          return {
            name: p.name,
            x: inst.x + o.x,
            y: inst.y + o.y,
            source: "definition" as const,
            dim: p.dim,
            electype: p.electype,
            mode: p.mode,
          };
        });
        continue;
      }
      const diagSpec = globalLibraryRegistry.getDiagramSpec("pscad", inst.defn);
      if (diagSpec && diagSpec.ports.length > 0) {
        inst.ports = diagSpec.ports.map((p) => {
          const o = orientOffset({ x: p.dx, y: p.dy }, inst.orient);
          return {
            name: p.name,
            x: inst.x + o.x,
            y: inst.y + o.y,
            source: "catalog" as const,
            dim: p.kind === "electrical" ? 3 : 1,
            electype: p.kind === "electrical" ? 2 : 0,
            mode: 0,
          };
        });
      }
    }
  }
}

export function wireEnds(w: ModelWire): Pt[] {
  if (w.vertices.length === 0) return [];
  return [w.vertices[0]!, w.vertices[w.vertices.length - 1]!];
}
