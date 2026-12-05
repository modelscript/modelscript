// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Canonical PCBLayout to ISO-10303-21 STEP B-Rep Exporter.
 *
 * Emits a valid ISO-10303-21 ASCII STEP AP214 file containing exact
 * `MANIFOLD_SOLID_BREP` / `CLOSED_SHELL` / `ADVANCED_FACE` B-Rep solids for
 * the PCB substrate outline prism (including routed cutout holes) and all
 * placed component bounding bodies.
 */

import type { Vec3 } from "@modelscript/cad";
import type { LayerStackup, PCBLayout } from "./gerber.js";
import { DEFAULT_PACKAGE_DIMENSIONS } from "./pcba-3d.js";
import { ensureCcw, polygonArea2D, type Poly2D } from "./polygon-bool.js";

export interface PcbStepExportOptions {
  boardName?: string | undefined;
  thicknessMm?: number | undefined;
}

interface StepCtx {
  nextId: number;
  entities: string[];
}

function allocId(ctx: StepCtx): number {
  return ctx.nextId++;
}

function emit(ctx: StepCtx, id: number, body: string): string {
  ctx.entities.push(`#${id}=${body};`);
  return `#${id}`;
}

function escStepStr(value: string): string {
  return value.replace(/'/g, "''");
}

function fmt(n: number): string {
  if (!Number.isFinite(n) || Math.abs(n) < 1e-12) return "0.0";
  if (Number.isInteger(n) && Math.abs(n) < 1e9) return n.toFixed(1);
  const raw = Number(n.toPrecision(12));
  if (Math.abs(raw) < 1e-12) return "0.0";
  let s = raw.toString().replace("e", "E");
  if (s.includes("E")) {
    const [mant, exp] = s.split("E");
    const fixedMant = (mant!.includes(".") ? mant! : `${mant}.`).replace(/(\.\d*?[1-9])0+$/, "$1");
    return `${fixedMant}E${exp}`;
  }
  if (!s.includes(".")) s += ".0";
  return s;
}

function cartesianPoint(ctx: StepCtx, p: Vec3): string {
  return emit(ctx, allocId(ctx), `CARTESIAN_POINT('',(${fmt(p[0])},${fmt(p[1])},${fmt(p[2])}))`);
}

function direction(ctx: StepCtx, d: Vec3): string {
  return emit(ctx, allocId(ctx), `DIRECTION('',(${fmt(d[0])},${fmt(d[1])},${fmt(d[2])}))`);
}

function axis2Placement3d(ctx: StepCtx, origin: Vec3, zDir: Vec3, xDir: Vec3): string {
  const o = cartesianPoint(ctx, origin);
  const z = direction(ctx, zDir);
  const x = direction(ctx, xDir);
  return emit(ctx, allocId(ctx), `AXIS2_PLACEMENT_3D('',${o},${z},${x})`);
}

function resolveRefDir(normal: Vec3): Vec3 {
  const ref: Vec3 = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const dot = ref[0] * normal[0] + ref[1] * normal[1] + ref[2] * normal[2];
  const rx = ref[0] - dot * normal[0];
  const ry = ref[1] - dot * normal[1];
  const rz = ref[2] - dot * normal[2];
  const len = Math.hypot(rx, ry, rz) || 1;
  return [rx / len, ry / len, rz / len];
}

function emitLineEdgeCurve(ctx: StepCtx, vp0: string, vp1: string, p0: Vec3, p1: Vec3): string {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const dz = p1[2] - p0[2];
  const len = Math.hypot(dx, dy, dz) || 1e-6;
  const dir = direction(ctx, [dx / len, dy / len, dz / len]);
  const vec = emit(ctx, allocId(ctx), `VECTOR('',${dir},${fmt(len)})`);
  const orig = cartesianPoint(ctx, p0);
  const line = emit(ctx, allocId(ctx), `LINE('',${orig},${vec})`);
  return emit(ctx, allocId(ctx), `EDGE_CURVE('',${vp0},${vp1},${line},.T.)`);
}

function emitPresentationStyle(ctx: StepCtx, color: Vec3): string {
  const col = emit(ctx, allocId(ctx), `COLOUR_RGB('',${fmt(color[0])},${fmt(color[1])},${fmt(color[2])})`);
  const fasc = emit(ctx, allocId(ctx), `FILL_AREA_STYLE_COLOUR('',${col})`);
  const fas = emit(ctx, allocId(ctx), `FILL_AREA_STYLE('',(${fasc}))`);
  const ssfa = emit(ctx, allocId(ctx), `SURFACE_STYLE_FILL_AREA(${fas})`);
  const sss = emit(ctx, allocId(ctx), `SURFACE_SIDE_STYLE('',(${ssfa}))`);
  const ssu = emit(ctx, allocId(ctx), `SURFACE_STYLE_USAGE(.BOTH.,${sss})`);
  return emit(ctx, allocId(ctx), `PRESENTATION_STYLE_ASSIGNMENT((${ssu}))`);
}

/**
 * Emits a closed extruded prism `MANIFOLD_SOLID_BREP` for a CCW 2D polygon `outerCcw`
 * (and optional CCW interior `holesCcw`) extruded from `zMin` to `zMax` in STEP space.
 */
function emitExtrudedPrismBrep(
  ctx: StepCtx,
  name: string,
  outerCcw: Poly2D,
  holesCcw: readonly Poly2D[],
  zMin: number,
  zMax: number,
  styleAssignmentRef: string,
): string {
  const n = outerCcw.length;
  const botVerts: string[] = [];
  const topVerts: string[] = [];
  const botPts: Vec3[] = [];
  const topPts: Vec3[] = [];

  for (let i = 0; i < n; i++) {
    const pt = outerCcw[i]!;
    const pb: Vec3 = [pt[0], pt[1], zMin];
    const pt3: Vec3 = [pt[0], pt[1], zMax];
    botPts.push(pb);
    topPts.push(pt3);
    botVerts.push(emit(ctx, allocId(ctx), `VERTEX_POINT('',${cartesianPoint(ctx, pb)})`));
    topVerts.push(emit(ctx, allocId(ctx), `VERTEX_POINT('',${cartesianPoint(ctx, pt3)})`));
  }

  // Edges: bottom perimeter, top perimeter, vertical pillars
  const botEdges: string[] = [];
  const topEdges: string[] = [];
  const vertEdges: string[] = [];
  for (let i = 0; i < n; i++) {
    const nxt = (i + 1) % n;
    botEdges.push(emitLineEdgeCurve(ctx, botVerts[i]!, botVerts[nxt]!, botPts[i]!, botPts[nxt]!));
    topEdges.push(emitLineEdgeCurve(ctx, topVerts[i]!, topVerts[nxt]!, topPts[i]!, topPts[nxt]!));
    vertEdges.push(emitLineEdgeCurve(ctx, botVerts[i]!, topVerts[i]!, botPts[i]!, topPts[i]!));
  }

  const orient = (ec: string, fwd: boolean): string =>
    emit(ctx, allocId(ctx), `ORIENTED_EDGE('',*,*,${ec},${fwd ? ".T." : ".F."})`);

  const faces: string[] = [];

  // Bottom face bounds (outer CW)
  const botOuterOes: string[] = [];
  for (let i = n - 1; i >= 0; i--) {
    botOuterOes.push(orient(botEdges[i]!, false));
  }
  const botOuterLoop = emit(ctx, allocId(ctx), `EDGE_LOOP('',(${botOuterOes.join(",")}))`);
  const botBounds: string[] = [emit(ctx, allocId(ctx), `FACE_OUTER_BOUND('',${botOuterLoop},.T.)`)];

  // Top face bounds (outer CCW)
  const topOuterOes: string[] = [];
  for (let i = 0; i < n; i++) {
    topOuterOes.push(orient(topEdges[i]!, true));
  }
  const topOuterLoop = emit(ctx, allocId(ctx), `EDGE_LOOP('',(${topOuterOes.join(",")}))`);
  const topBounds: string[] = [emit(ctx, allocId(ctx), `FACE_OUTER_BOUND('',${topOuterLoop},.T.)`)];

  // Interior hole cutouts (if any)
  for (const holeCcw of holesCcw) {
    const hn = holeCcw.length;
    if (hn < 3) continue;
    const hBotPts: Vec3[] = [];
    const hTopPts: Vec3[] = [];
    const hBotVerts: string[] = [];
    const hTopVerts: string[] = [];
    for (let i = 0; i < hn; i++) {
      const pt = holeCcw[i]!;
      const pb: Vec3 = [pt[0], pt[1], zMin];
      const pt3: Vec3 = [pt[0], pt[1], zMax];
      hBotPts.push(pb);
      hTopPts.push(pt3);
      hBotVerts.push(emit(ctx, allocId(ctx), `VERTEX_POINT('',${cartesianPoint(ctx, pb)})`));
      hTopVerts.push(emit(ctx, allocId(ctx), `VERTEX_POINT('',${cartesianPoint(ctx, pt3)})`));
    }
    const hBotEdges: string[] = [];
    const hTopEdges: string[] = [];
    const hVertEdges: string[] = [];
    for (let i = 0; i < hn; i++) {
      const nxt = (i + 1) % hn;
      hBotEdges.push(emitLineEdgeCurve(ctx, hBotVerts[i]!, hBotVerts[nxt]!, hBotPts[i]!, hBotPts[nxt]!));
      hTopEdges.push(emitLineEdgeCurve(ctx, hTopVerts[i]!, hTopVerts[nxt]!, hTopPts[i]!, hTopPts[nxt]!));
      hVertEdges.push(emitLineEdgeCurve(ctx, hBotVerts[i]!, hTopVerts[i]!, hBotPts[i]!, hTopPts[i]!));
    }

    // Bottom inner bound: CCW around hole (opposite to outer CW)
    const hBotLoop = emit(ctx, allocId(ctx), `EDGE_LOOP('',(${hBotEdges.map((e) => orient(e, true)).join(",")}))`);
    botBounds.push(emit(ctx, allocId(ctx), `FACE_BOUND('',${hBotLoop},.T.)`));

    // Top inner bound: CW around hole (opposite to outer CCW)
    const hTopOes: string[] = [];
    for (let i = hn - 1; i >= 0; i--) hTopOes.push(orient(hTopEdges[i]!, false));
    const hTopLoop = emit(ctx, allocId(ctx), `EDGE_LOOP('',(${hTopOes.join(",")}))`);
    topBounds.push(emit(ctx, allocId(ctx), `FACE_BOUND('',${hTopLoop},.T.)`));

    // Inner bore wall faces pointing inward toward hole center
    for (let i = 0; i < hn; i++) {
      const nxt = (i + 1) % hn;
      const p0 = hBotPts[i]!;
      const p1 = hBotPts[nxt]!;
      const dx = p1[0] - p0[0];
      const dy = p1[1] - p0[1];
      const len = Math.hypot(dx, dy) || 1;
      const inwardNormal: Vec3 = [-dy / len, dx / len, 0];
      const plane = emit(
        ctx,
        allocId(ctx),
        `PLANE('',${axis2Placement3d(ctx, p0, inwardNormal, resolveRefDir(inwardNormal))})`,
      );
      const loop = emit(
        ctx,
        allocId(ctx),
        `EDGE_LOOP('',(${[
          orient(hBotEdges[i]!, false),
          orient(hVertEdges[i]!, true),
          orient(hTopEdges[i]!, true),
          orient(hVertEdges[nxt]!, false),
        ].join(",")}))`,
      );
      const bnd = emit(ctx, allocId(ctx), `FACE_OUTER_BOUND('',${loop},.T.)`);
      const face = emit(ctx, allocId(ctx), `ADVANCED_FACE('',(${bnd}),${plane},.T.)`);
      emit(ctx, allocId(ctx), `STYLED_ITEM('',(${styleAssignmentRef}),${face})`);
      faces.push(face);
    }
  }

  const botPlane = emit(ctx, allocId(ctx), `PLANE('',${axis2Placement3d(ctx, botPts[0]!, [0, 0, -1], [1, 0, 0])})`);
  const botFace = emit(ctx, allocId(ctx), `ADVANCED_FACE('',(${botBounds.join(",")}),${botPlane},.T.)`);
  emit(ctx, allocId(ctx), `STYLED_ITEM('',(${styleAssignmentRef}),${botFace})`);
  faces.push(botFace);

  const topPlane = emit(ctx, allocId(ctx), `PLANE('',${axis2Placement3d(ctx, topPts[0]!, [0, 0, 1], [1, 0, 0])})`);
  const topFace = emit(ctx, allocId(ctx), `ADVANCED_FACE('',(${topBounds.join(",")}),${topPlane},.T.)`);
  emit(ctx, allocId(ctx), `STYLED_ITEM('',(${styleAssignmentRef}),${topFace})`);
  faces.push(topFace);

  // Outer perimeter side walls
  for (let i = 0; i < n; i++) {
    const nxt = (i + 1) % n;
    const p0 = botPts[i]!;
    const p1 = botPts[nxt]!;
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy) || 1;
    const outwardNormal: Vec3 = [dy / len, -dx / len, 0];
    const plane = emit(
      ctx,
      allocId(ctx),
      `PLANE('',${axis2Placement3d(ctx, p0, outwardNormal, resolveRefDir(outwardNormal))})`,
    );
    const loop = emit(
      ctx,
      allocId(ctx),
      `EDGE_LOOP('',(${[
        orient(botEdges[i]!, true),
        orient(vertEdges[nxt]!, true),
        orient(topEdges[i]!, false),
        orient(vertEdges[i]!, false),
      ].join(",")}))`,
    );
    const bnd = emit(ctx, allocId(ctx), `FACE_OUTER_BOUND('',${loop},.T.)`);
    const face = emit(ctx, allocId(ctx), `ADVANCED_FACE('',(${bnd}),${plane},.T.)`);
    emit(ctx, allocId(ctx), `STYLED_ITEM('',(${styleAssignmentRef}),${face})`);
    faces.push(face);
  }

  const shell = emit(ctx, allocId(ctx), `CLOSED_SHELL('',(${faces.join(",")}))`);
  return emit(ctx, allocId(ctx), `MANIFOLD_SOLID_BREP('${escStepStr(name)}',${shell})`);
}

function resolveBoardThicknessMm(stackup?: readonly LayerStackup[], override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override > 0) {
    return override;
  }
  if (stackup && stackup.length > 0) {
    let total = 0;
    for (const layer of stackup) {
      if (layer.thicknessMm !== undefined && Number.isFinite(layer.thicknessMm) && layer.thicknessMm > 0) {
        total += layer.thicknessMm;
      }
    }
    if (total > 0.05) return total;
  }
  return 1.6;
}

function resolveLayoutOutlineCcw(layout: PCBLayout): { outer: Poly2D; holes: Poly2D[] } {
  if (layout.outline && layout.outline.vertices.length >= 3) {
    // Map PCB [x, y] -> STEP [x, -y] so parseStepAsWrlShapes maps [x, -(-y), z] back to [x, y, z]
    const outer = ensureCcw(layout.outline.vertices.map(([x, y]): [number, number] => [x, -y]));
    const holes: Poly2D[] = [];
    for (const h of layout.outline.holes ?? []) {
      if (h.length >= 3) {
        const holeCcw = ensureCcw(h.map(([x, y]): [number, number] => [x, -y]));
        if (holeCcw.length >= 3 && polygonArea2D(holeCcw) > 1e-6) {
          holes.push(holeCcw);
        }
      }
    }
    if (outer.length >= 3 && polygonArea2D(outer) > 1e-6) {
      return { outer, holes };
    }
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number, pad = 0) => {
    if (x - pad < minX) minX = x - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y - pad < minY) minY = y - pad;
    if (y + pad > maxY) maxY = y + pad;
  };
  for (const p of layout.pads) include(p.center[0], p.center[1], Math.max(p.width, p.height) + 2);
  for (const t of layout.traces) {
    include(t.start[0], t.start[1], t.width + 2);
    include(t.end[0], t.end[1], t.width + 2);
  }
  for (const c of layout.netlist.components) {
    if (c.placement) include(c.placement.x, c.placement.y, 4);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 50;
    minY = 0;
    maxY = 40;
  }

  return {
    outer: ensureCcw([
      [minX, -minY],
      [maxX, -minY],
      [maxX, -maxY],
      [minX, -maxY],
    ]),
    holes: [],
  };
}

function resolveComponentBodyDims(
  layout: PCBLayout,
  compName: string,
  footprint: string | null,
): [number, number, number] {
  const bomEntry = layout.bom?.[compName];
  const fpUpper = (bomEntry?.footprint ?? footprint ?? "").toUpperCase();

  let heightMm = 1.2;
  let widthMm: number | undefined;
  let depthMm: number | undefined;

  for (const [key, dim] of Object.entries(DEFAULT_PACKAGE_DIMENSIONS)) {
    if (fpUpper === key.toUpperCase() || fpUpper.includes(key.toUpperCase())) {
      widthMm = dim.width;
      depthMm = dim.length;
      heightMm = dim.height;
      break;
    }
  }

  if (bomEntry?.bodySizeMm && bomEntry.bodySizeMm[0] > 0 && bomEntry.bodySizeMm[1] > 0) {
    widthMm = bomEntry.bodySizeMm[0];
    depthMm = bomEntry.bodySizeMm[1];
  }

  if (widthMm === undefined || depthMm === undefined) {
    const pads = layout.pads.filter((p) => p.component === compName);
    if (pads.length > 0) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of pads) {
        const hw = p.width * 0.5;
        const hh = p.height * 0.5;
        if (p.center[0] - hw < minX) minX = p.center[0] - hw;
        if (p.center[0] + hw > maxX) maxX = p.center[0] + hw;
        if (p.center[1] - hh < minY) minY = p.center[1] - hh;
        if (p.center[1] + hh > maxY) maxY = p.center[1] + hh;
      }
      widthMm = Math.max(0.8, maxX - minX);
      depthMm = Math.max(0.8, maxY - minY);
    } else {
      widthMm = 2.0;
      depthMm = 2.0;
    }
  }

  return [widthMm, depthMm, heightMm];
}

/**
 * Exports a canonical `PCBLayout` (board substrate outline prism + placed
 * component bounding bodies) to an ISO-10303-21 ASCII STEP AP214 string.
 */
export function exportPcbLayoutToStep(layout: PCBLayout, options?: PcbStepExportOptions): string {
  const boardName = options?.boardName ?? "PCB_Layout";
  const thicknessMm = resolveBoardThicknessMm(layout.stackup, options?.thicknessMm);
  const safeName = escStepStr(boardName);

  const ctx: StepCtx = { nextId: 10, entities: [] };

  const appCtx = emit(ctx, allocId(ctx), `APPLICATION_CONTEXT('automotive design')`);
  emit(
    ctx,
    allocId(ctx),
    `APPLICATION_PROTOCOL_DEFINITION('international standard','automotive_design',2000,${appCtx})`,
  );
  const prodCtx = emit(ctx, allocId(ctx), `PRODUCT_CONTEXT('',${appCtx},'mechanical')`);

  const lenUnit = emit(ctx, allocId(ctx), `(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.))`);
  const angUnit = emit(ctx, allocId(ctx), `(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.))`);
  const solAngUnit = emit(ctx, allocId(ctx), `(NAMED_UNIT(*)SOLID_ANGLE_UNIT()SI_UNIT($,.STERADIAN.))`);
  const uncert = emit(
    ctx,
    allocId(ctx),
    `UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.0E-6),${lenUnit},'distance_accuracy_value','confusion accuracy')`,
  );
  const geomCtx = emit(
    ctx,
    allocId(ctx),
    `(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${uncert}))GLOBAL_UNIT_ASSIGNED_CONTEXT((${lenUnit},${angUnit},${solAngUnit}))REPRESENTATION_CONTEXT('Context #1','3D Context with UNIT and UNCERTAINTY'))`,
  );

  const boardStyle = emitPresentationStyle(ctx, [0.08, 0.35, 0.14]);
  const compStyle = emitPresentationStyle(ctx, [0.18, 0.19, 0.22]);

  const { outer, holes } = resolveLayoutOutlineCcw(layout);
  const brepRefs: string[] = [];

  brepRefs.push(emitExtrudedPrismBrep(ctx, `${boardName}_Substrate`, outer, holes, 0, thicknessMm, boardStyle));

  for (const comp of layout.netlist.components) {
    const pl = comp.placement;
    if (!pl) continue;
    if (layout.bom?.[comp.name]?.dnp) continue;

    const [w, d, h] = resolveComponentBodyDims(layout, comp.name, pl.footprint);
    const hw = w * 0.5;
    const hd = d * 0.5;
    const rad = (pl.angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);

    const localCorners: [number, number][] = [
      [-hw, -hd],
      [hw, -hd],
      [hw, hd],
      [-hw, hd],
    ];
    // Rotate in KiCad 2D space then map [x, y] -> STEP [x, -y]
    const stepCorners = ensureCcw(
      localCorners.map(([lx, ly]): [number, number] => {
        const wx = pl.x + lx * cos - ly * sin;
        const wy = pl.y + lx * sin + ly * cos;
        return [wx, -wy];
      }),
    );

    const isBottom = /bottom|b\.cu/i.test(pl.layer);
    const z0 = isBottom ? -h : thicknessMm;
    const z1 = isBottom ? 0 : thicknessMm + h;

    brepRefs.push(emitExtrudedPrismBrep(ctx, `Comp_${comp.name}`, stepCorners, [], z0, z1, compStyle));
  }

  const worldOrigin = axis2Placement3d(ctx, [0, 0, 0], [0, 0, 1], [1, 0, 0]);
  const rep = emit(
    ctx,
    allocId(ctx),
    `ADVANCED_BREP_SHAPE_REPRESENTATION('${safeName}',(${[...brepRefs, worldOrigin].join(",")}),${geomCtx})`,
  );
  const prod = emit(ctx, allocId(ctx), `PRODUCT('${safeName}','${safeName}','',(${prodCtx}))`);
  const pdf = emit(ctx, allocId(ctx), `PRODUCT_DEFINITION_FORMATION('','',${prod})`);
  const pdCtx = emit(ctx, allocId(ctx), `PRODUCT_DEFINITION_CONTEXT('part definition',${appCtx},'design')`);
  const pd = emit(ctx, allocId(ctx), `PRODUCT_DEFINITION('design','',${pdf},${pdCtx})`);
  const pds = emit(ctx, allocId(ctx), `PRODUCT_DEFINITION_SHAPE('','',${pd})`);
  emit(ctx, allocId(ctx), `SHAPE_DEFINITION_REPRESENTATION(${pds},${rep})`);

  const header = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('${safeName} PCB Assembly'),'2;1');
FILE_NAME('${safeName}.step','2026-01-01T00:00:00',('ModelScript'),('ModelScript'),'ModelScript ECAD STEP Exporter','ModelScript','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;`;

  return [header, ...ctx.entities, "ENDSEC;", "END-ISO-10303-21;", ""].join("\n");
}
