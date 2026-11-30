// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — S-Expression Parser & KiCad 6/7/8/9 Document Extractor.
 *
 * Parses `.kicad_pcb` and `.kicad_sch` S-expressions into typed board and
 * schematic models, handling KiCad 6/7 (`fp_text`) and KiCad 8/9 (`property`)
 * conventions and footprint-to-board pad coordinate transformations.
 */

import type {
  KiCadArc,
  KiCadBoard,
  KiCadDiagnostic,
  KiCadDocument,
  KiCadFootprint,
  KiCadGraphicLine,
  KiCadGraphicPoly,
  KiCadGraphicText,
  KiCadJunction,
  KiCadLabel,
  KiCadLayerDef,
  KiCadLibPin,
  KiCadLibSymbol,
  KiCadModel3d,
  KiCadNet,
  KiCadNoConnect,
  KiCadPad,
  KiCadPinElectricalType,
  KiCadSchematic,
  KiCadSegment,
  KiCadStackupLayer,
  KiCadSymbolInstance,
  KiCadSymbolPinInstance,
  KiCadVia,
  KiCadWire,
  KiCadZone,
  SExprAtom,
  SExprList,
  SExprNode,
} from "../types.js";

// ── S-Expression Tokenizer & Parser ──

export function parseKiCadSExpr(source: string): { roots: SExprList[]; diagnostics: KiCadDiagnostic[] } {
  const diagnostics: KiCadDiagnostic[] = [];
  const roots: SExprList[] = [];
  const stack: { list: SExprList; hasHead: boolean }[] = [];
  const len = source.length;
  let i = 0;

  const pushNode = (node: SExprNode) => {
    if (stack.length === 0) {
      if (node.kind === "list") {
        roots.push(node);
      } else {
        diagnostics.push({
          code: "K1001",
          severity: "error",
          message: `Unexpected top-level atom '${node.value}' outside S-expression.`,
          span: node.span,
        });
      }
      return;
    }
    const top = stack[stack.length - 1]!;
    if (!top.hasHead && node.kind === "atom") {
      top.list.head = node.value;
      top.hasHead = true;
    } else {
      top.list.items.push(node);
    }
  };

  while (i < len) {
    const ch = source.charCodeAt(i);
    // Skip whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }
    // Line comments (# or ; ...)
    if (ch === 35 || ch === 59) {
      while (i < len && source.charCodeAt(i) !== 10) i++;
      continue;
    }
    // Open paren '('
    if (ch === 40) {
      const list: SExprList = { kind: "list", head: "", items: [], span: { startOffset: i, endOffset: i + 1 } };
      stack.push({ list, hasHead: false });
      i++;
      continue;
    }
    // Close paren ')'
    if (ch === 41) {
      if (stack.length === 0) {
        diagnostics.push({
          code: "K1001",
          severity: "error",
          message: "Unexpected closing parenthesis ')'.",
          span: { startOffset: i, endOffset: i + 1 },
        });
        i++;
        continue;
      }
      const finished = stack.pop()!;
      finished.list.span.endOffset = i + 1;
      pushNode(finished.list);
      i++;
      continue;
    }
    // Quoted string "..."
    if (ch === 34) {
      const start = i;
      i++;
      let out = "";
      let closed = false;
      while (i < len) {
        const c = source.charCodeAt(i);
        if (c === 92 && i + 1 < len) {
          const next = source[i + 1]!;
          if (next === "n") out += "\n";
          else if (next === "r") out += "\r";
          else if (next === "t") out += "\t";
          else out += next;
          i += 2;
          continue;
        }
        if (c === 34) {
          closed = true;
          i++;
          break;
        }
        out += source[i]!;
        i++;
      }
      if (!closed) {
        diagnostics.push({
          code: "K1001",
          severity: "error",
          message: "Unterminated string literal.",
          span: { startOffset: start, endOffset: i },
        });
      }
      const atom: SExprAtom = { kind: "atom", value: out, quoted: true, span: { startOffset: start, endOffset: i } };
      pushNode(atom);
      continue;
    }
    // Unquoted atom
    const start = i;
    while (i < len) {
      const c = source.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 40 || c === 41 || c === 34) break;
      i++;
    }
    const atom: SExprAtom = {
      kind: "atom",
      value: source.slice(start, i),
      quoted: false,
      span: { startOffset: start, endOffset: i },
    };
    pushNode(atom);
  }

  while (stack.length > 0) {
    const unclosed = stack.pop()!;
    unclosed.list.span.endOffset = len;
    diagnostics.push({
      code: "K1001",
      severity: "error",
      message: `Unclosed S-expression '(${unclosed.list.head}'.`,
      span: unclosed.list.span,
    });
    if (stack.length === 0) roots.push(unclosed.list);
  }

  return { roots, diagnostics };
}

// ── S-Expr Navigation Helpers ──

function childLists(list: SExprList | undefined, head?: string): SExprList[] {
  if (!list) return [];
  const out: SExprList[] = [];
  for (const item of list.items) {
    if (item.kind === "list" && (head === undefined || item.head === head)) {
      out.push(item);
    }
  }
  return out;
}

function findList(list: SExprList | undefined, head: string): SExprList | undefined {
  if (!list) return undefined;
  for (const item of list.items) {
    if (item.kind === "list" && item.head === head) return item;
  }
  return undefined;
}

function atomAt(list: SExprList | undefined, index: number): string | undefined {
  const item = list?.items[index];
  return item && item.kind === "atom" ? item.value : undefined;
}

function numAt(list: SExprList | undefined, index: number, fallback = 0): number {
  const raw = atomAt(list, index);
  if (raw === undefined) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function atomValues(list: SExprList | undefined): string[] {
  if (!list) return [];
  const out: string[] = [];
  for (const item of list.items) {
    if (item.kind === "atom") out.push(item.value);
  }
  return out;
}

function transformPadToBoard(fpAt: [number, number], fpRotDeg: number, padAt: [number, number]): [number, number] {
  // KiCad PCB uses clockwise-positive screen Y-down coordinates; footprint rotation is CCW in KiCad 7+.
  const rad = (-fpRotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = padAt[0] * cos - padAt[1] * sin;
  const ry = padAt[0] * sin + padAt[1] * cos;
  return [fpAt[0] + rx, fpAt[1] + ry];
}

function normalizePadType(raw: string | undefined): KiCadPad["padType"] {
  if (raw === "thru_hole" || raw === "np_thru_hole" || raw === "connect") return raw;
  return "smd";
}

function normalizePadShape(raw: string | undefined): KiCadPad["shape"] {
  if (raw === "circle" || raw === "oval" || raw === "roundrect" || raw === "trapezoid" || raw === "custom") {
    return raw;
  }
  return "rect";
}

function polygonAbsArea(pts: readonly [number, number][]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[(i + 1) % pts.length]!;
    area += x0 * y1 - x1 * y0;
  }
  return Math.abs(area) * 0.5;
}

function orderEdgeCutsLoops(segments: [[number, number], [number, number]][]): [number, number][][] {
  if (segments.length === 0) return [];
  const eps = 0.08;
  const samePt = (a: [number, number], b: [number, number]) =>
    Math.abs(a[0] - b[0]) < eps && Math.abs(a[1] - b[1]) < eps;

  const usedGlobal = new Array<boolean>(segments.length).fill(false);
  const closedLoops: [number, number][][] = [];
  let bestOpenChain: [number, number][] = [];

  for (let startIdx = 0; startIdx < segments.length; startIdx++) {
    if (usedGlobal[startIdx]) continue;
    usedGlobal[startIdx] = true;
    const chain: [number, number][] = [segments[startIdx]![0], segments[startIdx]![1]];
    let isClosed = false;
    for (let step = 0; step < segments.length; step++) {
      const tail = chain[chain.length - 1]!;
      let found = false;
      for (let j = 0; j < segments.length; j++) {
        if (usedGlobal[j]) continue;
        const seg = segments[j]!;
        if (samePt(seg[0], tail)) {
          usedGlobal[j] = true;
          if (samePt(seg[1], chain[0]!)) {
            isClosed = true;
          } else {
            chain.push(seg[1]);
          }
          found = true;
          break;
        }
        if (samePt(seg[1], tail)) {
          usedGlobal[j] = true;
          if (samePt(seg[0], chain[0]!)) {
            isClosed = true;
          } else {
            chain.push(seg[0]);
          }
          found = true;
          break;
        }
      }
      if (!found || isClosed) break;
    }
    if (chain.length >= 3 && (isClosed || samePt(chain[chain.length - 1]!, chain[0]!))) {
      closedLoops.push(chain);
    } else if (chain.length > bestOpenChain.length) {
      bestOpenChain = chain;
    }
  }
  if (closedLoops.length > 0) return closedLoops;
  return bestOpenChain.length >= 3 ? [bestOpenChain] : [];
}

function kicadSilkOrMaskLayer(lyr: string): string {
  if (lyr === "F.Silkscreen") return "F.SilkS";
  if (lyr === "B.Silkscreen") return "B.SilkS";
  return lyr;
}

function tessellateArcPoints(
  p0: [number, number],
  pMid: [number, number],
  p1: [number, number],
  segments = 10,
): [number, number][] {
  const ax = p0[0],
    ay = p0[1];
  const bx = pMid[0],
    by = pMid[1];
  const cx = p1[0],
    cy = p1[1];
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-8) {
    return [p0, pMid, p1];
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const ang0 = Math.atan2(ay - uy, ax - ux);
  const angM = Math.atan2(by - uy, bx - ux);
  const ang1 = Math.atan2(cy - uy, cx - ux);
  // Determine sweep sign so the arc passes through angM
  const normPos = (a: number) => ((a % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const sweepCcw = normPos(ang1 - ang0);
  const midCcw = normPos(angM - ang0);
  const totalSweep = midCcw <= sweepCcw ? sweepCcw : sweepCcw - Math.PI * 2;
  const out: [number, number][] = [];
  for (let i = 0; i <= segments; i++) {
    const a = ang0 + (totalSweep * i) / segments;
    out.push([ux + Math.cos(a) * r, uy + Math.sin(a) * r]);
  }
  return out;
}

// ── Board (.kicad_pcb) Extractor ──

export function parseKiCadBoard(source: string): KiCadBoard {
  const { roots, diagnostics } = parseKiCadSExpr(source);
  const root = roots.find((r) => r.head === "kicad_pcb");

  if (!root) {
    diagnostics.push({
      code: "K1002",
      severity: "error",
      message: "Missing top-level '(kicad_pcb ...)' S-expression.",
    });
    return {
      kind: "kicad_pcb",
      version: "",
      generator: "",
      layers: [],
      stackup: [],
      nets: [],
      footprints: [],
      segments: [],
      arcs: [],
      vias: [],
      zones: [],
      outline: [],
      diagnostics,
    };
  }

  const version = atomAt(findList(root, "version"), 0) ?? "";
  const generator = atomAt(findList(root, "generator"), 0) ?? "";
  const tbNode = findList(root, "title_block");
  const tbVars: Record<string, string> = {
    TITLE: atomAt(findList(tbNode, "title"), 0) ?? "",
    DATE: atomAt(findList(tbNode, "date"), 0) ?? "",
    REVISION: atomAt(findList(tbNode, "rev"), 0) ?? "",
    COMPANY: atomAt(findList(tbNode, "company"), 0) ?? "",
  };
  const expandVars = (raw: string, extra?: Record<string, string>): string =>
    raw.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, k: string) => extra?.[k] ?? tbVars[k] ?? "").trim();

  const isTextHidden = (node: SExprList, effectsNode: SExprList | undefined): boolean => {
    for (const item of node.items) {
      if (item.kind === "atom" && item.value === "hide") return true;
    }
    const hideList = findList(node, "hide") ?? findList(effectsNode, "hide");
    if (hideList) {
      const arg = atomAt(hideList, 0);
      return arg !== "no" && arg !== "false";
    }
    if (effectsNode) {
      for (const item of effectsNode.items) {
        if (item.kind === "atom" && item.value === "hide") return true;
      }
    }
    return false;
  };

  const parseTextEffects = (node: SExprList) => {
    const effectsNode = findList(node, "effects");
    const fontNode = findList(effectsNode, "font");
    const sizeNode = findList(fontNode, "size");
    const charHeightMm = numAt(sizeNode, 0, 1.27);
    const strokeWidthMm = numAt(findList(fontNode, "thickness"), 0, Math.max(0.12, charHeightMm * 0.15));
    const justifyAtoms = atomValues(findList(effectsNode, "justify"));
    const justify: "left" | "center" | "right" = justifyAtoms.includes("left")
      ? "left"
      : justifyAtoms.includes("right")
        ? "right"
        : "center";
    const mirrored = justifyAtoms.includes("mirror");
    const hidden = isTextHidden(node, effectsNode);
    return { charHeightMm, strokeWidthMm, justify, mirrored, hidden };
  };

  // Layers
  const layers: KiCadLayerDef[] = [];
  const layersNode = findList(root, "layers");
  for (const layerList of childLists(layersNode)) {
    const id = Number.parseInt(layerList.head, 10);
    const name = atomAt(layerList, 0) ?? "";
    const type = atomAt(layerList, 1) ?? "signal";
    const userName = atomAt(layerList, 2);
    if (Number.isFinite(id) && name) {
      const entry: KiCadLayerDef = { id, name, type };
      if (userName !== undefined) entry.userName = userName;
      layers.push(entry);
    }
  }

  // Stackup
  const stackup: KiCadStackupLayer[] = [];
  const setupNode = findList(root, "setup");
  const stackupNode = findList(setupNode, "stackup");
  for (const sl of childLists(stackupNode, "layer")) {
    const name = atomAt(sl, 0) ?? `Layer_${stackup.length + 1}`;
    const type = atomAt(findList(sl, "type"), 0) ?? "copper";
    const entry: KiCadStackupLayer = { name, type };
    const thick = findList(sl, "thickness");
    if (thick) entry.thicknessMm = numAt(thick, 0);
    const mat = atomAt(findList(sl, "material"), 0);
    if (mat !== undefined) entry.material = mat;
    const epsR = findList(sl, "epsilon_r");
    if (epsR) entry.dielectricConstant = numAt(epsR, 0);
    const lt = findList(sl, "loss_tangent");
    if (lt) entry.lossTangent = numAt(lt, 0);
    stackup.push(entry);
  }

  // Nets
  const nets: KiCadNet[] = [];
  const netById = new Map<number, string>();
  for (const netNode of childLists(root, "net")) {
    const id = Math.round(numAt(netNode, 0, -1));
    const name = atomAt(netNode, 1) ?? "";
    if (id >= 0) {
      nets.push({ id, name, span: netNode.span });
      netById.set(id, name);
    }
  }

  // Footprints
  const footprints: KiCadFootprint[] = [];
  const graphicLines: KiCadGraphicLine[] = [];
  const graphicPolys: KiCadGraphicPoly[] = [];
  const graphicTexts: KiCadGraphicText[] = [];
  const readStrokeWidth = (node: SExprList, fallback = 0.15): number => {
    const strokeW = findList(findList(node, "stroke"), "width");
    if (strokeW) return numAt(strokeW, 0, fallback);
    return numAt(findList(node, "width"), 0, fallback);
  };

  for (const fpNode of childLists(root, "footprint")) {
    const libId = atomAt(fpNode, 0) ?? "";
    const layer = atomAt(findList(fpNode, "layer"), 0) ?? "F.Cu";
    const atNode = findList(fpNode, "at");
    const at: [number, number] = [numAt(atNode, 0), numAt(atNode, 1)];
    const rotation = numAt(atNode, 2, 0);

    let refDes = "";
    let value = "";
    let mpn: string | undefined;
    let dnp: boolean | undefined;

    // KiCad 8/9: (property "Reference" "U1")
    for (const prop of childLists(fpNode, "property")) {
      const key = (atomAt(prop, 0) ?? "").toLowerCase();
      const val = atomAt(prop, 1) ?? "";
      if (key === "reference") refDes = val;
      else if (key === "value") value = val;
      else if (key === "mpn" || key === "manufacturer_part_number") mpn = val;
    }
    // KiCad 6/7: (fp_text reference "U1")
    for (const ft of childLists(fpNode, "fp_text")) {
      const kind = (atomAt(ft, 0) ?? "").toLowerCase();
      const val = atomAt(ft, 1) ?? "";
      if (kind === "reference" && !refDes) refDes = val;
      else if (kind === "value" && !value) value = val;
    }
    const attrNode = findList(fpNode, "attr");
    if (attrNode && atomValues(attrNode).includes("dnp")) {
      dnp = true;
    }

    const pads: KiCadPad[] = [];
    for (const padNode of childLists(fpNode, "pad")) {
      const number = atomAt(padNode, 0) ?? "";
      const padType = normalizePadType(atomAt(padNode, 1));
      const shape = normalizePadShape(atomAt(padNode, 2));
      const pAtNode = findList(padNode, "at");
      const pAt: [number, number] = [numAt(pAtNode, 0), numAt(pAtNode, 1)];
      const pRot = numAt(pAtNode, 2, 0);
      const sizeNode = findList(padNode, "size");
      const size: [number, number] = [numAt(sizeNode, 0, 1), numAt(sizeNode, 1, 1)];
      const drillNode = findList(padNode, "drill");
      const drill = drillNode ? numAt(drillNode, 0, 0) : 0;
      const pLayers = atomValues(findList(padNode, "layers"));
      const pNetNode = findList(padNode, "net");
      const netId = pNetNode ? Math.round(numAt(pNetNode, 0, 0)) : 0;
      const netName = atomAt(pNetNode, 1) ?? netById.get(netId) ?? "";

      pads.push({
        number,
        padType,
        shape,
        at: pAt,
        boardPos: transformPadToBoard(at, rotation, pAt),
        rotation: pRot,
        size,
        drill,
        layers: pLayers,
        netId,
        netName,
      });
    }

    // Footprint-local silkscreen, mask, fab & courtyard geometry + exact local body bounding box
    let fabMinX = Infinity,
      fabMaxX = -Infinity,
      fabMinY = Infinity,
      fabMaxY = -Infinity;
    let crtydMinX = Infinity,
      crtydMaxX = -Infinity,
      crtydMinY = Infinity,
      crtydMaxY = -Infinity;
    let silkMinX = Infinity,
      silkMaxX = -Infinity,
      silkMinY = Infinity,
      silkMaxY = -Infinity;
    const trackLocalPt = (lyr: string, lx: number, ly: number) => {
      if (lyr === "F.Fab" || lyr === "B.Fab") {
        if (lx < fabMinX) fabMinX = lx;
        if (lx > fabMaxX) fabMaxX = lx;
        if (ly < fabMinY) fabMinY = ly;
        if (ly > fabMaxY) fabMaxY = ly;
      } else if (lyr === "F.CrtYd" || lyr === "B.CrtYd") {
        if (lx < crtydMinX) crtydMinX = lx;
        if (lx > crtydMaxX) crtydMaxX = lx;
        if (ly < crtydMinY) crtydMinY = ly;
        if (ly > crtydMaxY) crtydMaxY = ly;
      } else if (lyr === "F.SilkS" || lyr === "F.Silkscreen" || lyr === "B.SilkS" || lyr === "B.Silkscreen") {
        if (lx < silkMinX) silkMinX = lx;
        if (lx > silkMaxX) silkMaxX = lx;
        if (ly < silkMinY) silkMinY = ly;
        if (ly > silkMaxY) silkMaxY = ly;
      }
    };
    const isGraphicLayer = (lyr: string) =>
      lyr === "F.SilkS" || lyr === "B.SilkS" || lyr === "F.Mask" || lyr === "B.Mask";
    const isFabLayer = (lyr: string) => lyr === "F.Fab" || lyr === "B.Fab";
    const fabLoops: [number, number][][] = [];
    const fabSegs: [[number, number], [number, number]][] = [];

    for (const fl of childLists(fpNode, "fp_line")) {
      const rawLyr = atomAt(findList(fl, "layer"), 0) ?? "";
      const sNode = findList(fl, "start");
      const eNode = findList(fl, "end");
      if (!sNode || !eNode) continue;
      const sx = numAt(sNode, 0),
        sy = numAt(sNode, 1);
      const ex = numAt(eNode, 0),
        ey = numAt(eNode, 1);
      trackLocalPt(rawLyr, sx, sy);
      trackLocalPt(rawLyr, ex, ey);
      const p0 = transformPadToBoard(at, rotation, [sx, sy]);
      const p1 = transformPadToBoard(at, rotation, [ex, ey]);
      if (isFabLayer(rawLyr)) fabSegs.push([p0, p1]);
      const lyr = kicadSilkOrMaskLayer(rawLyr);
      if (!isGraphicLayer(lyr)) continue;
      graphicLines.push({
        start: p0,
        end: p1,
        width: readStrokeWidth(fl, 0.15),
        layer: lyr,
      });
    }
    for (const fr of childLists(fpNode, "fp_rect")) {
      const rawLyr = atomAt(findList(fr, "layer"), 0) ?? "";
      const sNode = findList(fr, "start");
      const eNode = findList(fr, "end");
      if (!sNode || !eNode) continue;
      const x1 = numAt(sNode, 0),
        y1 = numAt(sNode, 1);
      const x2 = numAt(eNode, 0),
        y2 = numAt(eNode, 1);
      trackLocalPt(rawLyr, x1, y1);
      trackLocalPt(rawLyr, x2, y2);
      const pts: [number, number][] = [
        transformPadToBoard(at, rotation, [x1, y1]),
        transformPadToBoard(at, rotation, [x2, y1]),
        transformPadToBoard(at, rotation, [x2, y2]),
        transformPadToBoard(at, rotation, [x1, y2]),
      ];
      if (isFabLayer(rawLyr)) fabLoops.push(pts);
      const lyr = kicadSilkOrMaskLayer(rawLyr);
      if (!isGraphicLayer(lyr)) continue;
      const fillAtom = atomAt(findList(fr, "fill"), 0);
      const filled = fillAtom === "yes" || fillAtom === "solid";
      if (filled) {
        graphicPolys.push({ vertices: pts, layer: lyr, filled: true });
      } else {
        const w = readStrokeWidth(fr, 0.15);
        for (let k = 0; k < 4; k++) {
          graphicLines.push({ start: pts[k]!, end: pts[(k + 1) % 4]!, width: w, layer: lyr });
        }
      }
    }
    for (const fa of childLists(fpNode, "fp_arc")) {
      const rawLyr = atomAt(findList(fa, "layer"), 0) ?? "";
      const sNode = findList(fa, "start");
      const mNode = findList(fa, "mid");
      const eNode = findList(fa, "end");
      if (!sNode || !mNode || !eNode) continue;
      const arcPts = tessellateArcPoints(
        [numAt(sNode, 0), numAt(sNode, 1)],
        [numAt(mNode, 0), numAt(mNode, 1)],
        [numAt(eNode, 0), numAt(eNode, 1)],
        8,
      );
      for (const [lx, ly] of arcPts) trackLocalPt(rawLyr, lx, ly);
      const lyr = kicadSilkOrMaskLayer(rawLyr);
      const w = readStrokeWidth(fa, 0.15);
      for (let k = 0; k + 1 < arcPts.length; k++) {
        const p0 = transformPadToBoard(at, rotation, arcPts[k]!);
        const p1 = transformPadToBoard(at, rotation, arcPts[k + 1]!);
        if (isFabLayer(rawLyr)) fabSegs.push([p0, p1]);
        if (isGraphicLayer(lyr)) graphicLines.push({ start: p0, end: p1, width: w, layer: lyr });
      }
    }
    for (const fc of childLists(fpNode, "fp_circle")) {
      const rawLyr = atomAt(findList(fc, "layer"), 0) ?? "";
      const cNode = findList(fc, "center");
      const eNode = findList(fc, "end");
      if (!cNode || !eNode) continue;
      const cx = numAt(cNode, 0),
        cy = numAt(cNode, 1);
      const r = Math.hypot(numAt(eNode, 0) - cx, numAt(eNode, 1) - cy);
      if (r <= 1e-4) continue;
      trackLocalPt(rawLyr, cx - r, cy - r);
      trackLocalPt(rawLyr, cx + r, cy + r);
      const segs = 16;
      const pts: [number, number][] = [];
      for (let k = 0; k < segs; k++) {
        const a = (k / segs) * Math.PI * 2;
        pts.push(transformPadToBoard(at, rotation, [cx + Math.cos(a) * r, cy + Math.sin(a) * r]));
      }
      if (isFabLayer(rawLyr)) fabLoops.push(pts);
      const lyr = kicadSilkOrMaskLayer(rawLyr);
      if (!isGraphicLayer(lyr)) continue;
      const fillAtom = atomAt(findList(fc, "fill"), 0);
      const filled = fillAtom === "yes" || fillAtom === "solid";
      if (filled) {
        graphicPolys.push({ vertices: pts, layer: lyr, filled: true });
      } else {
        const w = readStrokeWidth(fc, 0.15);
        for (let k = 0; k < segs; k++) {
          graphicLines.push({ start: pts[k]!, end: pts[(k + 1) % segs]!, width: w, layer: lyr });
        }
      }
    }
    for (const fpPoly of childLists(fpNode, "fp_poly")) {
      const rawLyr = atomAt(findList(fpPoly, "layer"), 0) ?? "";
      const rawPts = childLists(findList(fpPoly, "pts"), "xy").map((xy): [number, number] => [
        numAt(xy, 0),
        numAt(xy, 1),
      ]);
      for (const [lx, ly] of rawPts) trackLocalPt(rawLyr, lx, ly);
      const pts = rawPts.map((p) => transformPadToBoard(at, rotation, p));
      if (pts.length >= 3 && isFabLayer(rawLyr)) {
        fabLoops.push(pts);
      }
      const lyr = kicadSilkOrMaskLayer(rawLyr);
      if (!isGraphicLayer(lyr)) continue;
      if (pts.length >= 3) {
        const fillAtom = atomAt(findList(fpPoly, "fill"), 0);
        graphicPolys.push({
          vertices: pts,
          layer: lyr,
          filled: fillAtom !== "no" && fillAtom !== "none",
        });
      }
    }

    for (const loop of orderEdgeCutsLoops(fabSegs)) fabLoops.push(loop);
    fabLoops.sort((a, b) => polygonAbsArea(b) - polygonAbsArea(a));
    const fabPolygon = fabLoops[0] && polygonAbsArea(fabLoops[0]) >= 1.0 ? fabLoops[0] : undefined;

    const readXyz = (parent: SExprList, head: string, defVal: number): [number, number, number] => {
      const sub = findList(parent, head);
      const xyz = findList(sub, "xyz") ?? sub;
      return [numAt(xyz, 0, defVal), numAt(xyz, 1, defVal), numAt(xyz, 2, defVal)];
    };
    const models3d: KiCadModel3d[] = [];
    for (const mNode of childLists(fpNode, "model")) {
      const modelPath = atomAt(mNode, 0) ?? "";
      if (!modelPath || isTextHidden(mNode, undefined)) continue;
      models3d.push({
        path: modelPath,
        offsetMm: findList(mNode, "offset") ? readXyz(mNode, "offset", 0) : readXyz(mNode, "at", 0),
        scale: readXyz(mNode, "scale", 1),
        rotateDeg: readXyz(mNode, "rotate", 0),
      });
    }

    let bodySizeMm: [number, number] | undefined;
    if (Number.isFinite(fabMinX) && fabMaxX - fabMinX > 0.2 && fabMaxY - fabMinY > 0.2) {
      bodySizeMm = [fabMaxX - fabMinX, fabMaxY - fabMinY];
    } else if (Number.isFinite(crtydMinX) && crtydMaxX - crtydMinX > 0.3 && crtydMaxY - crtydMinY > 0.3) {
      bodySizeMm = [Math.max(0.4, crtydMaxX - crtydMinX - 0.5), Math.max(0.4, crtydMaxY - crtydMinY - 0.5)];
    } else if (Number.isFinite(silkMinX) && silkMaxX - silkMinX > 0.3 && silkMaxY - silkMinY > 0.3) {
      bodySizeMm = [silkMaxX - silkMinX, silkMaxY - silkMinY];
    }

    const fp: KiCadFootprint = {
      libId,
      refDes,
      value,
      layer,
      at,
      rotation,
      pads,
      span: fpNode.span,
    };
    if (mpn !== undefined) fp.mpn = mpn;
    if (dnp !== undefined) fp.dnp = dnp;
    if (bodySizeMm !== undefined) fp.bodySizeMm = bodySizeMm;
    if (fabPolygon !== undefined) fp.fabPolygon = fabPolygon;
    if (models3d.length > 0) fp.models3d = models3d;
    footprints.push(fp);

    const pushFpText = (rawTxt: string, node: SExprList) => {
      const lyr = kicadSilkOrMaskLayer(atomAt(findList(node, "layer"), 0) ?? "");
      if (lyr !== "F.SilkS" && lyr !== "B.SilkS" && lyr !== "F.Mask" && lyr !== "B.Mask") return;
      const eff = parseTextEffects(node);
      if (eff.hidden || eff.charHeightMm < 0.35) return;
      const txt = expandVars(rawTxt, { REFERENCE: refDes, VALUE: value });
      if (!txt || txt === "~") return;
      const tAtNode = findList(node, "at");
      if (!tAtNode) return;
      graphicTexts.push({
        text: txt,
        at: transformPadToBoard(at, rotation, [numAt(tAtNode, 0), numAt(tAtNode, 1)]),
        rotation: numAt(tAtNode, 2, 0),
        charHeightMm: eff.charHeightMm,
        strokeWidthMm: eff.strokeWidthMm,
        layer: lyr,
        mirrored: eff.mirrored || lyr === "B.SilkS" || lyr === "B.Mask",
        justify: eff.justify,
      });
    };
    for (const prop of childLists(fpNode, "property")) {
      const key = (atomAt(prop, 0) ?? "").toLowerCase();
      if (key === "reference" || key === "value") {
        pushFpText(atomAt(prop, 1) ?? "", prop);
      }
    }
    for (const ft of childLists(fpNode, "fp_text")) {
      const kind = (atomAt(ft, 0) ?? "").toLowerCase();
      if (kind === "reference" || kind === "value" || kind === "user") {
        pushFpText(atomAt(ft, 1) ?? "", ft);
      }
    }
  }

  // Segments (Traces)
  const segments: KiCadSegment[] = [];
  for (const seg of childLists(root, "segment")) {
    const startNode = findList(seg, "start");
    const endNode = findList(seg, "end");
    const netId = Math.round(numAt(findList(seg, "net"), 0, 0));
    segments.push({
      start: [numAt(startNode, 0), numAt(startNode, 1)],
      end: [numAt(endNode, 0), numAt(endNode, 1)],
      width: numAt(findList(seg, "width"), 0, 0.25),
      layer: atomAt(findList(seg, "layer"), 0) ?? "F.Cu",
      netId,
      netName: netById.get(netId) ?? "",
      span: seg.span,
    });
  }

  // Arcs
  const arcs: KiCadArc[] = [];
  for (const arc of childLists(root, "arc")) {
    const startNode = findList(arc, "start");
    const midNode = findList(arc, "mid");
    const endNode = findList(arc, "end");
    const netId = Math.round(numAt(findList(arc, "net"), 0, 0));
    arcs.push({
      start: [numAt(startNode, 0), numAt(startNode, 1)],
      mid: [numAt(midNode, 0), numAt(midNode, 1)],
      end: [numAt(endNode, 0), numAt(endNode, 1)],
      width: numAt(findList(arc, "width"), 0, 0.25),
      layer: atomAt(findList(arc, "layer"), 0) ?? "F.Cu",
      netId,
      netName: netById.get(netId) ?? "",
      span: arc.span,
    });
  }

  // Vias
  const vias: KiCadVia[] = [];
  for (const via of childLists(root, "via")) {
    const atNode = findList(via, "at");
    const netId = Math.round(numAt(findList(via, "net"), 0, 0));
    vias.push({
      at: [numAt(atNode, 0), numAt(atNode, 1)],
      size: numAt(findList(via, "size"), 0, 0.6),
      drill: numAt(findList(via, "drill"), 0, 0.3),
      layers: atomValues(findList(via, "layers")),
      netId,
      netName: netById.get(netId) ?? "",
      span: via.span,
    });
  }

  // Copper Zones (outline + filled_polygon copper pours)
  const zones: KiCadZone[] = [];
  for (const zone of childLists(root, "zone")) {
    const netId = Math.round(numAt(findList(zone, "net"), 0, 0));
    const netName = atomAt(findList(zone, "net_name"), 0) ?? netById.get(netId) ?? "";
    const layersNode = findList(zone, "layers");
    const layer = atomAt(findList(zone, "layer"), 0) ?? atomAt(layersNode, 0) ?? "F.Cu";
    const clearanceNode = findList(findList(zone, "connect_pads"), "clearance");
    const ptsNode = findList(findList(zone, "polygon"), "pts");
    const vertices: [number, number][] = childLists(ptsNode, "xy").map((xy) => [numAt(xy, 0), numAt(xy, 1)]);
    const filledPolygons: { layer: string; vertices: [number, number][] }[] = [];
    for (const fpoly of childLists(zone, "filled_polygon")) {
      const fpLayer = atomAt(findList(fpoly, "layer"), 0) ?? layer;
      const fpts = childLists(findList(fpoly, "pts"), "xy").map((xy): [number, number] => [numAt(xy, 0), numAt(xy, 1)]);
      if (fpts.length >= 3) {
        filledPolygons.push({ layer: fpLayer, vertices: fpts });
      }
    }
    const z: KiCadZone = { netId, netName, layer, vertices, span: zone.span };
    if (clearanceNode) z.clearance = numAt(clearanceNode, 0);
    if (filledPolygons.length > 0) z.filledPolygons = filledPolygons;
    zones.push(z);
  }

  // Board Outline & Interior Cutout Holes (Edge.Cuts gr_rect, gr_poly, gr_circle, chained gr_line + gr_arc)
  const edgeLoops: [number, number][][] = [];
  for (const rect of childLists(root, "gr_rect")) {
    if (atomAt(findList(rect, "layer"), 0) !== "Edge.Cuts") continue;
    const s = findList(rect, "start");
    const e = findList(rect, "end");
    if (s && e) {
      const x1 = numAt(s, 0);
      const y1 = numAt(s, 1);
      const x2 = numAt(e, 0);
      const y2 = numAt(e, 1);
      if (Math.abs(x2 - x1) > 1e-3 && Math.abs(y2 - y1) > 1e-3) {
        edgeLoops.push([
          [x1, y1],
          [x2, y1],
          [x2, y2],
          [x1, y2],
        ]);
      }
    }
  }
  for (const poly of childLists(root, "gr_poly")) {
    if (atomAt(findList(poly, "layer"), 0) !== "Edge.Cuts") continue;
    const pts = childLists(findList(poly, "pts"), "xy").map((xy): [number, number] => [numAt(xy, 0), numAt(xy, 1)]);
    if (pts.length >= 3) edgeLoops.push(pts);
  }
  for (const circ of childLists(root, "gr_circle")) {
    if (atomAt(findList(circ, "layer"), 0) !== "Edge.Cuts") continue;
    const c = findList(circ, "center");
    const e = findList(circ, "end");
    if (c && e) {
      const cx = numAt(c, 0),
        cy = numAt(c, 1);
      const r = Math.hypot(numAt(e, 0) - cx, numAt(e, 1) - cy);
      if (r > 1e-3) {
        const pts: [number, number][] = [];
        for (let k = 0; k < 48; k++) {
          const a = (k / 48) * Math.PI * 2;
          pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
        }
        edgeLoops.push(pts);
      }
    }
  }
  const edgeSegs: [[number, number], [number, number]][] = [];
  for (const line of childLists(root, "gr_line")) {
    if (atomAt(findList(line, "layer"), 0) !== "Edge.Cuts") continue;
    const s = findList(line, "start");
    const e = findList(line, "end");
    if (s && e) {
      edgeSegs.push([
        [numAt(s, 0), numAt(s, 1)],
        [numAt(e, 0), numAt(e, 1)],
      ]);
    }
  }
  for (const arc of childLists(root, "gr_arc")) {
    if (atomAt(findList(arc, "layer"), 0) !== "Edge.Cuts") continue;
    const s = findList(arc, "start");
    const m = findList(arc, "mid");
    const e = findList(arc, "end");
    if (s && m && e) {
      const pts = tessellateArcPoints(
        [numAt(s, 0), numAt(s, 1)],
        [numAt(m, 0), numAt(m, 1)],
        [numAt(e, 0), numAt(e, 1)],
        10,
      );
      for (let k = 0; k + 1 < pts.length; k++) {
        edgeSegs.push([pts[k]!, pts[k + 1]!]);
      }
    }
  }
  for (const loop of orderEdgeCutsLoops(edgeSegs)) {
    edgeLoops.push(loop);
  }
  edgeLoops.sort((a, b) => polygonAbsArea(b) - polygonAbsArea(a));
  const outline: [number, number][] = edgeLoops[0] ?? [];
  const outlineHoles: [number, number][][] = edgeLoops.slice(1).filter((h) => polygonAbsArea(h) >= 0.25);

  // Board-level silkscreen & bare-copper solder-mask openings (gr_line, gr_arc, gr_circle, gr_poly, gr_rect)
  for (const line of childLists(root, "gr_line")) {
    const lyr = kicadSilkOrMaskLayer(atomAt(findList(line, "layer"), 0) ?? "");
    if (lyr !== "F.SilkS" && lyr !== "B.SilkS" && lyr !== "F.Mask" && lyr !== "B.Mask") continue;
    const s = findList(line, "start");
    const e = findList(line, "end");
    if (s && e) {
      graphicLines.push({
        start: [numAt(s, 0), numAt(s, 1)],
        end: [numAt(e, 0), numAt(e, 1)],
        width: readStrokeWidth(line, 0.18),
        layer: lyr,
      });
    }
  }
  for (const arc of childLists(root, "gr_arc")) {
    const lyr = kicadSilkOrMaskLayer(atomAt(findList(arc, "layer"), 0) ?? "");
    if (lyr !== "F.SilkS" && lyr !== "B.SilkS" && lyr !== "F.Mask" && lyr !== "B.Mask") continue;
    const s = findList(arc, "start");
    const m = findList(arc, "mid");
    const e = findList(arc, "end");
    if (s && m && e) {
      const pts = tessellateArcPoints(
        [numAt(s, 0), numAt(s, 1)],
        [numAt(m, 0), numAt(m, 1)],
        [numAt(e, 0), numAt(e, 1)],
        10,
      );
      const w = readStrokeWidth(arc, 0.18);
      for (let k = 0; k + 1 < pts.length; k++) {
        graphicLines.push({ start: pts[k]!, end: pts[k + 1]!, width: w, layer: lyr });
      }
    }
  }
  for (const circ of childLists(root, "gr_circle")) {
    const lyr = kicadSilkOrMaskLayer(atomAt(findList(circ, "layer"), 0) ?? "");
    if (lyr !== "F.SilkS" && lyr !== "B.SilkS" && lyr !== "F.Mask" && lyr !== "B.Mask") continue;
    const c = findList(circ, "center");
    const e = findList(circ, "end");
    if (c && e) {
      const cx = numAt(c, 0),
        cy = numAt(c, 1);
      const r = Math.hypot(numAt(e, 0) - cx, numAt(e, 1) - cy);
      if (r <= 1e-4) continue;
      const fillAtom = atomAt(findList(circ, "fill"), 0);
      const filled = fillAtom === "yes" || fillAtom === "solid";
      const pts: [number, number][] = [];
      for (let k = 0; k < 20; k++) {
        const a = (k / 20) * Math.PI * 2;
        pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
      }
      if (filled) {
        graphicPolys.push({ vertices: pts, layer: lyr, filled: true });
      } else {
        const w = readStrokeWidth(circ, 0.18);
        for (let k = 0; k < 20; k++) {
          graphicLines.push({ start: pts[k]!, end: pts[(k + 1) % 20]!, width: w, layer: lyr });
        }
      }
    }
  }
  for (const poly of childLists(root, "gr_poly")) {
    const lyr = kicadSilkOrMaskLayer(atomAt(findList(poly, "layer"), 0) ?? "");
    if (lyr !== "F.Mask" && lyr !== "B.Mask" && lyr !== "F.SilkS" && lyr !== "B.SilkS") continue;
    const pts = childLists(findList(poly, "pts"), "xy").map((xy): [number, number] => [numAt(xy, 0), numAt(xy, 1)]);
    if (pts.length >= 3) {
      const fillAtom = atomAt(findList(poly, "fill"), 0);
      graphicPolys.push({
        vertices: pts,
        layer: lyr,
        filled: fillAtom !== "no" && fillAtom !== "none",
      });
    }
  }
  for (const rect of childLists(root, "gr_rect")) {
    const lyr = kicadSilkOrMaskLayer(atomAt(findList(rect, "layer"), 0) ?? "");
    if (lyr !== "F.Mask" && lyr !== "B.Mask" && lyr !== "F.SilkS" && lyr !== "B.SilkS") continue;
    const s = findList(rect, "start");
    const e = findList(rect, "end");
    if (s && e) {
      const x1 = numAt(s, 0);
      const y1 = numAt(s, 1);
      const x2 = numAt(e, 0);
      const y2 = numAt(e, 1);
      const fillAtom = atomAt(findList(rect, "fill"), 0);
      const filled = fillAtom === "yes" || fillAtom === "solid";
      const pts: [number, number][] = [
        [x1, y1],
        [x2, y1],
        [x2, y2],
        [x1, y2],
      ];
      if (filled) {
        graphicPolys.push({ vertices: pts, layer: lyr, filled: true });
      } else {
        const w = readStrokeWidth(rect, 0.18);
        for (let k = 0; k < 4; k++) {
          graphicLines.push({ start: pts[k]!, end: pts[(k + 1) % 4]!, width: w, layer: lyr });
        }
      }
    }
  }

  for (const gt of childLists(root, "gr_text")) {
    const raw = atomAt(gt, 0) ?? "";
    const lyr = kicadSilkOrMaskLayer(atomAt(findList(gt, "layer"), 0) ?? "");
    if (lyr !== "F.Mask" && lyr !== "B.Mask" && lyr !== "F.SilkS" && lyr !== "B.SilkS") continue;
    const eff = parseTextEffects(gt);
    if (eff.hidden || eff.charHeightMm < 0.35) continue;
    const txt = expandVars(raw);
    if (!txt) continue;
    const atN = findList(gt, "at");
    if (!atN) continue;
    graphicTexts.push({
      text: txt,
      at: [numAt(atN, 0), numAt(atN, 1)],
      rotation: numAt(atN, 2, 0),
      charHeightMm: eff.charHeightMm,
      strokeWidthMm: eff.strokeWidthMm,
      layer: lyr,
      mirrored: eff.mirrored || lyr === "B.SilkS" || lyr === "B.Mask",
      justify: eff.justify,
    });
  }

  return {
    kind: "kicad_pcb",
    version,
    generator,
    layers,
    stackup,
    nets,
    footprints,
    segments,
    arcs,
    vias,
    zones,
    outline,
    ...(outlineHoles.length > 0 ? { outlineHoles } : {}),
    ...(graphicLines.length > 0 ? { graphicLines } : {}),
    ...(graphicPolys.length > 0 ? { graphicPolys } : {}),
    ...(graphicTexts.length > 0 ? { graphicTexts } : {}),
    diagnostics,
  };
}

// ── Schematic (.kicad_sch) Extractor ──

const VALID_PIN_TYPES = new Set<KiCadPinElectricalType>([
  "input",
  "output",
  "bidirectional",
  "tri_state",
  "passive",
  "free",
  "unspecified",
  "power_in",
  "power_out",
  "open_collector",
  "open_emitter",
  "no_connect",
]);

function normalizePinElectricalType(raw: string | undefined): KiCadPinElectricalType {
  if (raw && VALID_PIN_TYPES.has(raw as KiCadPinElectricalType)) {
    return raw as KiCadPinElectricalType;
  }
  return "unspecified";
}

function collectLibSymbolPins(symNode: SExprList, out: KiCadLibPin[]): void {
  for (const pin of childLists(symNode, "pin")) {
    const electricalType = normalizePinElectricalType(atomAt(pin, 0));
    const atNode = findList(pin, "at");
    const name = atomAt(findList(pin, "name"), 0) ?? "~";
    const number = atomAt(findList(pin, "number"), 0) ?? "";
    out.push({
      number,
      name,
      electricalType,
      at: [numAt(atNode, 0), numAt(atNode, 1)],
      rotation: numAt(atNode, 2, 0),
    });
  }
  for (const sub of childLists(symNode, "symbol")) {
    collectLibSymbolPins(sub, out);
  }
}

function transformLibPinToSheet(
  symAt: [number, number],
  symRotDeg: number,
  mirror: "x" | "y" | undefined,
  pinAt: [number, number],
): [number, number] {
  // KiCad lib_symbols use Y-up; schematic sheet uses Y-down.
  let lx = pinAt[0];
  let ly = -pinAt[1];
  if (mirror === "x") ly = -ly;
  else if (mirror === "y") lx = -lx;
  const rad = (-symRotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = lx * cos - ly * sin;
  const ry = lx * sin + ly * cos;
  return [symAt[0] + rx, symAt[1] + ry];
}

export function parseKiCadSchematic(source: string): KiCadSchematic {
  const { roots, diagnostics } = parseKiCadSExpr(source);
  const root = roots.find((r) => r.head === "kicad_sch");

  if (!root) {
    diagnostics.push({
      code: "K1002",
      severity: "error",
      message: "Missing top-level '(kicad_sch ...)' S-expression.",
    });
    return {
      kind: "kicad_sch",
      version: "",
      generator: "",
      libSymbols: {},
      symbols: [],
      wires: [],
      junctions: [],
      noConnects: [],
      labels: [],
      diagnostics,
    };
  }

  const version = atomAt(findList(root, "version"), 0) ?? "";
  const generator = atomAt(findList(root, "generator"), 0) ?? "";

  // Parse embedded (lib_symbols ...) definitions
  const libSymbols: Record<string, KiCadLibSymbol> = {};
  const libSymbolsNode = findList(root, "lib_symbols");
  for (const symDef of childLists(libSymbolsNode, "symbol")) {
    const libId = atomAt(symDef, 0) ?? "";
    if (!libId) continue;
    const isPower = Boolean(findList(symDef, "power")) || libId.startsWith("power:");
    const pins: KiCadLibPin[] = [];
    collectLibSymbolPins(symDef, pins);
    libSymbols[libId] = { libId, isPower, pins };
  }

  const symbols: KiCadSymbolInstance[] = [];
  for (const sym of childLists(root, "symbol")) {
    const libId = atomAt(findList(sym, "lib_id"), 0) ?? "";
    const atNode = findList(sym, "at");
    const at: [number, number] = [numAt(atNode, 0), numAt(atNode, 1)];
    const rotation = numAt(atNode, 2, 0);
    const mirrorAtom = atomAt(findList(sym, "mirror"), 0);
    const mirror = mirrorAtom === "x" || mirrorAtom === "y" ? mirrorAtom : undefined;

    let refDes = "";
    let value = "";
    let footprint: string | undefined;
    let simDevice: string | undefined;
    let simParams: string | undefined;

    for (const prop of childLists(sym, "property")) {
      const k = (atomAt(prop, 0) ?? "").toLowerCase();
      const v = atomAt(prop, 1) ?? "";
      if (k === "reference") refDes = v;
      else if (k === "value") value = v;
      else if (k === "footprint") footprint = v;
      else if (k === "sim.device") simDevice = v;
      else if (k === "sim.params") simParams = v;
    }

    const libDef = libSymbols[libId];
    const resolvedPins: KiCadSymbolPinInstance[] = (libDef?.pins ?? []).map((p) => ({
      number: p.number,
      name: p.name,
      electricalType: p.electricalType,
      sheetPos: transformLibPinToSheet(at, rotation, mirror, p.at),
    }));

    const inst: KiCadSymbolInstance = {
      libId,
      refDes,
      value,
      at,
      rotation,
      pins: resolvedPins,
      span: sym.span,
    };
    if (footprint !== undefined) inst.footprint = footprint;
    if (simDevice !== undefined) inst.simDevice = simDevice;
    if (simParams !== undefined) inst.simParams = simParams;
    if (mirror !== undefined) inst.mirror = mirror;
    symbols.push(inst);
  }

  const wires: KiCadWire[] = [];
  for (const w of childLists(root, "wire")) {
    const pts = childLists(findList(w, "pts"), "xy");
    if (pts.length >= 2) {
      wires.push({
        start: [numAt(pts[0], 0), numAt(pts[0], 1)],
        end: [numAt(pts[1], 0), numAt(pts[1], 1)],
      });
    }
  }

  const junctions: KiCadJunction[] = childLists(root, "junction").map((j) => {
    const atNode = findList(j, "at");
    return { at: [numAt(atNode, 0), numAt(atNode, 1)] };
  });

  const noConnects: KiCadNoConnect[] = childLists(root, "no_connect").map((nc) => {
    const atNode = findList(nc, "at");
    return { at: [numAt(atNode, 0), numAt(atNode, 1)] };
  });

  const labels: KiCadLabel[] = [];
  for (const kind of ["label", "global_label", "hierarchical_label"] as const) {
    for (const lbl of childLists(root, kind)) {
      const name = atomAt(lbl, 0) ?? "";
      const atNode = findList(lbl, "at");
      labels.push({ kind, name, at: [numAt(atNode, 0), numAt(atNode, 1)] });
    }
  }

  return {
    kind: "kicad_sch",
    version,
    generator,
    libSymbols,
    symbols,
    wires,
    junctions,
    noConnects,
    labels,
    diagnostics,
  };
}

export function parseKiCadDocument(source: string): KiCadDocument {
  const { roots, diagnostics } = parseKiCadSExpr(source);
  const first = roots[0] ?? null;
  if (first?.head === "kicad_pcb") return parseKiCadBoard(source);
  if (first?.head === "kicad_sch") return parseKiCadSchematic(source);
  const kind = first?.head === "kicad_symbol_lib" || first?.head === "footprint" ? first.head : "unknown";
  return { kind, root: first, diagnostics };
}
