// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-Contained Dark/Light Theme SVG Diagram Renderer.
// Pure GC-free ModelScript composing std/text/buf; zero \" escapes; WASM32 & x86-64 ELF64 safe.

import { scratchAlloc, scratchMark, scratchReset } from "../../stage0/arena";
import { fabs, roundF64 } from "../math/elementary";
import { StdBuf as Buf, stdBufByte, stdBufI32, stdBufSlice, stdBufStr } from "../text/buf";
import { DiagEdgeKind, DiagNodeKind, DiagramScene, diagInvertHexColor } from "./ir";

@inline
function emitQuote(out: usize): void {
  stdBufByte(out, 34);
}

@inline
function emitNl(out: usize): void {
  stdBufByte(out, 10);
}

@inline
function emitAttrLit(out: usize, name: ptr<u8>, val: ptr<u8>): void {
  stdBufByte(out, 32);
  stdBufStr(out, name);
  stdBufByte(out, 61);
  emitQuote(out);
  stdBufStr(out, val);
  emitQuote(out);
}

@inline
function emitAttrI32(out: usize, name: ptr<u8>, val: i32): void {
  stdBufByte(out, 32);
  stdBufStr(out, name);
  stdBufByte(out, 61);
  emitQuote(out);
  stdBufI32(out, val);
  emitQuote(out);
}

function cstrLen(p: usize): i32 {
  if (p == 0) return 0;
  let n: i32 = 0;
  while ((load<u8>(p + (n as usize)) as i32) != 0) n += 1;
  return n;
}

function hexVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function hexBrightness(hexPtr: usize, hexLen: i32): i32 {
  if (hexPtr == 0 || hexLen < 7) return 128;
  let off: i32 = (load<u8>(hexPtr) as i32) == 35 ? 1 : 0;
  if (hexLen - off < 6) return 128;
  let r: i32 = (hexVal(load<u8>(hexPtr + (off as usize)) as i32) << 4) | hexVal(load<u8>(hexPtr + ((off + 1) as usize)) as i32);
  let g: i32 = (hexVal(load<u8>(hexPtr + ((off + 2) as usize)) as i32) << 4) | hexVal(load<u8>(hexPtr + ((off + 3) as usize)) as i32);
  let b: i32 = (hexVal(load<u8>(hexPtr + ((off + 4) as usize)) as i32) << 4) | hexVal(load<u8>(hexPtr + ((off + 5) as usize)) as i32);
  if (r < 0 || g < 0 || b < 0) return 128;
  return (r * 299 + g * 587 + b * 114) / 1000;
}

function emitThemeHex(out: usize, hexLit: ptr<u8>, isDark: bool): void {
  let p: usize = hexLit as usize;
  let len: i32 = cstrLen(p);
  if (isDark) {
    stdBufSlice(out, p, len);
  } else {
    let rc: i32 = diagInvertHexColor(p, len, out as ptr<Buf>);
    if (rc < 0) stdBufSlice(out, p, len);
  }
}

function emitAttrThemeHex(out: usize, name: ptr<u8>, hexLit: ptr<u8>, isDark: bool): void {
  stdBufByte(out, 32);
  stdBufStr(out, name);
  stdBufByte(out, 61);
  emitQuote(out);
  emitThemeHex(out, hexLit, isDark);
  emitQuote(out);
}

function emitAttrCustomHex(out: usize, name: ptr<u8>, hexPtr: usize, hexLen: i32, isDark: bool): void {
  stdBufByte(out, 32);
  stdBufStr(out, name);
  stdBufByte(out, 61);
  emitQuote(out);
  let luma: i32 = hexBrightness(hexPtr, hexLen);
  let needInvert: bool = (isDark && luma < 75) || (!isDark && luma > 180);
  if (needInvert) {
    let rc: i32 = diagInvertHexColor(hexPtr, hexLen, out as ptr<Buf>);
    if (rc < 0) stdBufSlice(out, hexPtr, hexLen);
  } else {
    stdBufSlice(out, hexPtr, hexLen);
  }
  emitQuote(out);
}

function emitXmlEscaped(out: usize, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 60) stdBufStr(out, "&lt;" as ptr<u8>);
    else if (c == 62) stdBufStr(out, "&gt;" as ptr<u8>);
    else if (c == 38) stdBufStr(out, "&amp;" as ptr<u8>);
    else if (c == 34) stdBufStr(out, "&quot;" as ptr<u8>);
    else if (c == 39) stdBufStr(out, "&apos;" as ptr<u8>);
    else if (c == 10 || c == 13 || c == 9) stdBufByte(out, 32);
    else if (c >= 32) stdBufByte(out, c);
  }
}

function nodeStrokeHex(kind: i32): ptr<u8> {
  match (kind as DiagNodeKind) {
    Container => { return "#475569" as ptr<u8>; },
    Block => { return "#38bdf8" as ptr<u8>; },
    Port => { return "#60a5fa" as ptr<u8>; },
    State => { return "#34d399" as ptr<u8>; },
    Action => { return "#c084fc" as ptr<u8>; },
    Requirement => { return "#fbbf24" as ptr<u8>; },
    _ => { return "#94a3b8" as ptr<u8>; }
  }
}

function nodeFillHex(kind: i32): ptr<u8> {
  match (kind as DiagNodeKind) {
    Container => { return "#0f172a" as ptr<u8>; },
    Block => { return "#162235" as ptr<u8>; },
    Port => { return "#172554" as ptr<u8>; },
    State => { return "#122624" as ptr<u8>; },
    Action => { return "#211936" as ptr<u8>; },
    Requirement => { return "#261d15" as ptr<u8>; },
    _ => { return "#1e293b" as ptr<u8>; }
  }
}

function nodeStereotypeLit(kind: i32): ptr<u8> {
  match (kind as DiagNodeKind) {
    Container => { return "package" as ptr<u8>; },
    Block => { return "block" as ptr<u8>; },
    Port => { return "port" as ptr<u8>; },
    State => { return "state" as ptr<u8>; },
    Action => { return "action" as ptr<u8>; },
    Requirement => { return "requirement" as ptr<u8>; },
    _ => { return "element" as ptr<u8>; }
  }
}

function edgeHex(kind: i32): ptr<u8> {
  match (kind as DiagEdgeKind) {
    Assoc => { return "#94a3b8" as ptr<u8>; },
    Specializes => { return "#38bdf8" as ptr<u8>; },
    TypedBy => { return "#a78bfa" as ptr<u8>; },
    Flow => { return "#34d399" as ptr<u8>; },
    Satisfy => { return "#fbbf24" as ptr<u8>; },
    _ => { return "#94a3b8" as ptr<u8>; }
  }
}

function edgeMarkerUrl(kind: i32): ptr<u8> {
  match (kind as DiagEdgeKind) {
    Assoc => { return "url(#diag-arrow-assoc)" as ptr<u8>; },
    Specializes => { return "url(#diag-arrow-spec)" as ptr<u8>; },
    TypedBy => { return "url(#diag-arrow-typed)" as ptr<u8>; },
    Flow => { return "url(#diag-arrow-flow)" as ptr<u8>; },
    Satisfy => { return "url(#diag-arrow-sat)" as ptr<u8>; },
    _ => { return "url(#diag-arrow-assoc)" as ptr<u8>; }
  }
}

function edgeStereotypeLit(kind: i32): ptr<u8> {
  match (kind as DiagEdgeKind) {
    Assoc => { return "assoc" as ptr<u8>; },
    Specializes => { return "specializes" as ptr<u8>; },
    TypedBy => { return "typed by" as ptr<u8>; },
    Flow => { return "flow" as ptr<u8>; },
    Satisfy => { return "satisfy" as ptr<u8>; },
    _ => { return "rel" as ptr<u8>; }
  }
}

function emitMarker(
  out: usize,
  id: ptr<u8>,
  colorHex: ptr<u8>,
  bgHex: ptr<u8>,
  isHollow: bool,
  isDark: bool
): void {
  stdBufStr(out, "    <marker" as ptr<u8>);
  emitAttrLit(out, "id" as ptr<u8>, id);
  emitAttrLit(out, "viewBox" as ptr<u8>, "0 0 10 10" as ptr<u8>);
  emitAttrLit(out, "refX" as ptr<u8>, "9" as ptr<u8>);
  emitAttrLit(out, "refY" as ptr<u8>, "5" as ptr<u8>);
  emitAttrLit(out, "markerWidth" as ptr<u8>, "8" as ptr<u8>);
  emitAttrLit(out, "markerHeight" as ptr<u8>, "8" as ptr<u8>);
  emitAttrLit(out, "orient" as ptr<u8>, "auto-start-reverse" as ptr<u8>);
  stdBufStr(out, "><path" as ptr<u8>);
  emitAttrLit(out, "d" as ptr<u8>, "M 0 1 L 10 5 L 0 9 z" as ptr<u8>);
  emitAttrThemeHex(out, "fill" as ptr<u8>, isHollow ? bgHex : colorHex, isDark);
  emitAttrThemeHex(out, "stroke" as ptr<u8>, colorHex, isDark);
  emitAttrLit(out, "stroke-width" as ptr<u8>, "1.5" as ptr<u8>);
  stdBufStr(out, "/></marker>" as ptr<u8>);
  emitNl(out);
}

function computeDepth(sc: DiagramScene, n: i32, idx: i32): i32 {
  let d: i32 = 0;
  let cur: i32 = sc.parentIdx[idx];
  let guard: i32 = 0;
  while (cur >= 0 && cur < n && guard < 32) {
    d += 1;
    cur = sc.parentIdx[cur];
    guard += 1;
  }
  return d;
}

export fn diagRenderSvg(scPtr: usize, out: ptr<Buf>): i32 {
  let outAddr: usize = out as usize;
  if (scPtr == 0 || outAddr == 0) return -1;

  let sc: DiagramScene = changetype<DiagramScene>(scPtr);
  let n: i32 = sc.nodeCount;
  let m: i32 = sc.edgeCount;
  let isDark: bool = sc.darkTheme != 0;

  // Compute scene bounding box over nodes & routed edge waypoints
  let minX: f64 = 1.0e18;
  let minY: f64 = 1.0e18;
  let maxX: f64 = -1.0e18;
  let maxY: f64 = -1.0e18;

  for (let i: i32 = 0; i < n; i += 1) {
    if (sc.x[i] < minX) minX = sc.x[i];
    if (sc.y[i] < minY) minY = sc.y[i];
    if (sc.x[i] + sc.w[i] > maxX) maxX = sc.x[i] + sc.w[i];
    if (sc.y[i] + sc.h[i] > maxY) maxY = sc.y[i] + sc.h[i];
  }
  for (let p: i32 = 0; p < sc.ptsCount; p += 1) {
    if (sc.ptsX[p] < minX) minX = sc.ptsX[p];
    if (sc.ptsY[p] < minY) minY = sc.ptsY[p];
    if (sc.ptsX[p] > maxX) maxX = sc.ptsX[p];
    if (sc.ptsY[p] > maxY) maxY = sc.ptsY[p];
  }

  let pad: i32 = 36;
  let vx: i32 = 0;
  let vy: i32 = 0;
  let vw: i32 = 640;
  let vh: i32 = 400;
  if (maxX > minX && maxY > minY) {
    vx = (roundF64(minX) as i32) - pad;
    vy = (roundF64(minY) as i32) - pad;
    if (vx > 0 && vx < 48) vx = 0;
    if (vy > 0 && vy < 48) vy = 0;
    vw = (roundF64(maxX) as i32) + pad - vx;
    vh = (roundF64(maxY) as i32) + pad - vy;
    if (vw < 320) vw = 320;
    if (vh < 200) vh = 200;
  }

  stdBufStr(outAddr, "<svg" as ptr<u8>);
  emitAttrLit(outAddr, "xmlns" as ptr<u8>, "http://www.w3.org/2000/svg" as ptr<u8>);
  emitAttrI32(outAddr, "width" as ptr<u8>, vw);
  emitAttrI32(outAddr, "height" as ptr<u8>, vh);
  stdBufStr(outAddr, " viewBox=" as ptr<u8>);
  emitQuote(outAddr);
  stdBufI32(outAddr, vx);
  stdBufByte(outAddr, 32);
  stdBufI32(outAddr, vy);
  stdBufByte(outAddr, 32);
  stdBufI32(outAddr, vw);
  stdBufByte(outAddr, 32);
  stdBufI32(outAddr, vh);
  emitQuote(outAddr);
  stdBufByte(outAddr, 62);
  emitNl(outAddr);

  // Defs & arrowheads
  let bgBaseHex: ptr<u8> = "#0b1120" as ptr<u8>;
  stdBufStr(outAddr, "  <defs>" as ptr<u8>);
  emitNl(outAddr);
  emitMarker(outAddr, "diag-arrow-assoc" as ptr<u8>, "#94a3b8" as ptr<u8>, bgBaseHex, false, isDark);
  emitMarker(outAddr, "diag-arrow-spec" as ptr<u8>, "#38bdf8" as ptr<u8>, bgBaseHex, true, isDark);
  emitMarker(outAddr, "diag-arrow-typed" as ptr<u8>, "#a78bfa" as ptr<u8>, bgBaseHex, false, isDark);
  emitMarker(outAddr, "diag-arrow-flow" as ptr<u8>, "#34d399" as ptr<u8>, bgBaseHex, false, isDark);
  emitMarker(outAddr, "diag-arrow-sat" as ptr<u8>, "#fbbf24" as ptr<u8>, bgBaseHex, false, isDark);
  stdBufStr(outAddr, "  </defs>" as ptr<u8>);
  emitNl(outAddr);

  // Theme background rect
  stdBufStr(outAddr, "  <rect" as ptr<u8>);
  emitAttrI32(outAddr, "x" as ptr<u8>, vx);
  emitAttrI32(outAddr, "y" as ptr<u8>, vy);
  emitAttrI32(outAddr, "width" as ptr<u8>, vw);
  emitAttrI32(outAddr, "height" as ptr<u8>, vh);
  emitAttrThemeHex(outAddr, "fill" as ptr<u8>, bgBaseHex, isDark);
  stdBufStr(outAddr, "/>" as ptr<u8>);
  emitNl(outAddr);

  // 1. Render Container frames back-to-front by nesting depth
  let mark: usize = scratchMark();
  let nAlloc: i32 = n > 0 ? n : 1;
  let nodeDepth: ptr<i32> = scratchAlloc(nAlloc * 4) as ptr<i32>;
  let maxDepth: i32 = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    let d: i32 = computeDepth(sc, n, i);
    nodeDepth[i] = d;
    if (d > maxDepth) maxDepth = d;
  }

  for (let d: i32 = 0; d <= maxDepth; d += 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      if (sc.kind[i] != (DiagNodeKind.Container as i32) || nodeDepth[i] != d) continue;
      let cx: i32 = roundF64(sc.x[i]) as i32;
      let cy: i32 = roundF64(sc.y[i]) as i32;
      let cw: i32 = roundF64(sc.w[i]) as i32;
      let ch: i32 = roundF64(sc.h[i]) as i32;

      stdBufStr(outAddr, "  <g>" as ptr<u8>);
      emitNl(outAddr);
      stdBufStr(outAddr, "    <rect" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, cx);
      emitAttrI32(outAddr, "y" as ptr<u8>, cy);
      emitAttrI32(outAddr, "width" as ptr<u8>, cw);
      emitAttrI32(outAddr, "height" as ptr<u8>, ch);
      emitAttrI32(outAddr, "rx" as ptr<u8>, 10);
      emitAttrThemeHex(outAddr, "fill" as ptr<u8>, "#0f172a" as ptr<u8>, isDark);
      emitAttrLit(outAddr, "fill-opacity" as ptr<u8>, "0.55" as ptr<u8>);
      if (sc.colorHexPtr[i] != 0 && sc.colorHexLen[i] > 0) {
        emitAttrCustomHex(outAddr, "stroke" as ptr<u8>, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
      } else {
        emitAttrThemeHex(outAddr, "stroke" as ptr<u8>, "#475569" as ptr<u8>, isDark);
      }
      emitAttrLit(outAddr, "stroke-dasharray" as ptr<u8>, "6,4" as ptr<u8>);
      stdBufStr(outAddr, "/>" as ptr<u8>);
      emitNl(outAddr);
      stdBufStr(outAddr, "    <text" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, cx + 12);
      emitAttrI32(outAddr, "y" as ptr<u8>, cy + 20);
      emitAttrThemeHex(outAddr, "fill" as ptr<u8>, "#94a3b8" as ptr<u8>, isDark);
      emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
      emitAttrLit(outAddr, "font-size" as ptr<u8>, "11" as ptr<u8>);
      emitAttrLit(outAddr, "font-weight" as ptr<u8>, "bold" as ptr<u8>);
      stdBufByte(outAddr, 62);
      if (sc.labelPtr[i] != 0 && sc.labelLen[i] > 0) {
        emitXmlEscaped(outAddr, sc.labelPtr[i], sc.labelLen[i]);
      } else {
        stdBufStr(outAddr, "container" as ptr<u8>);
      }
      stdBufStr(outAddr, "</text>" as ptr<u8>);
      emitNl(outAddr);
      stdBufStr(outAddr, "  </g>" as ptr<u8>);
      emitNl(outAddr);
    }
  }
  scratchReset(mark);

  // 2. Render orthogonal routed edges
  for (let e: i32 = 0; e < m; e += 1) {
    let s: i32 = sc.edgeSrc[e];
    let d: i32 = sc.edgeDst[e];
    if (s < 0 || s >= n || d < 0 || d >= n) continue;
    let ek: i32 = sc.edgeKind[e];
    let off: i32 = sc.routeOff[e];
    let len: i32 = sc.routeLen[e];

    stdBufStr(outAddr, "  <polyline" as ptr<u8>);
    stdBufStr(outAddr, " points=" as ptr<u8>);
    emitQuote(outAddr);
    let lx: i32 = 0;
    let ly: i32 = 0;
    if (len >= 2 && off >= 0 && off + len <= sc.ptsCount) {
      for (let k: i32 = 0; k < len; k += 1) {
        if (k > 0) stdBufByte(outAddr, 32);
        stdBufI32(outAddr, roundF64(sc.ptsX[off + k]) as i32);
        stdBufByte(outAddr, 44);
        stdBufI32(outAddr, roundF64(sc.ptsY[off + k]) as i32);
      }
      let midIdx: i32 = len / 2;
      let prevIdx: i32 = midIdx > 0 ? midIdx - 1 : 0;
      lx = roundF64((sc.ptsX[off + prevIdx] + sc.ptsX[off + midIdx]) * 0.5) as i32;
      ly = (roundF64((sc.ptsY[off + prevIdx] + sc.ptsY[off + midIdx]) * 0.5) as i32) - 6;
    } else {
      let sx: i32 = roundF64(sc.x[s] + sc.w[s] * 0.5) as i32;
      let sy: i32 = roundF64(sc.y[s] + sc.h[s] * 0.5) as i32;
      let dx: i32 = roundF64(sc.x[d] + sc.w[d] * 0.5) as i32;
      let dy: i32 = roundF64(sc.y[d] + sc.h[d] * 0.5) as i32;
      stdBufI32(outAddr, sx);
      stdBufByte(outAddr, 44);
      stdBufI32(outAddr, sy);
      stdBufByte(outAddr, 32);
      stdBufI32(outAddr, dx);
      stdBufByte(outAddr, 44);
      stdBufI32(outAddr, dy);
      lx = (sx + dx) / 2;
      ly = (sy + dy) / 2 - 6;
    }
    emitQuote(outAddr);

    let eColor: ptr<u8> = edgeHex(ek);
    emitAttrLit(outAddr, "fill" as ptr<u8>, "none" as ptr<u8>);
    emitAttrThemeHex(outAddr, "stroke" as ptr<u8>, eColor, isDark);
    emitAttrLit(outAddr, "stroke-width" as ptr<u8>, "1.6" as ptr<u8>);
    if (ek == (DiagEdgeKind.TypedBy as i32) || ek == (DiagEdgeKind.Satisfy as i32)) {
      emitAttrLit(outAddr, "stroke-dasharray" as ptr<u8>, "6,4" as ptr<u8>);
    }
    emitAttrLit(outAddr, "marker-end" as ptr<u8>, edgeMarkerUrl(ek));
    stdBufStr(outAddr, "/>" as ptr<u8>);
    emitNl(outAddr);

    // Edge label
    if (sc.edgeLabelPtr[e] != 0 && sc.edgeLabelLen[e] > 0) {
      stdBufStr(outAddr, "  <text" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, lx);
      emitAttrI32(outAddr, "y" as ptr<u8>, ly);
      emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
      emitAttrThemeHex(outAddr, "fill" as ptr<u8>, eColor, isDark);
      emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
      emitAttrLit(outAddr, "font-size" as ptr<u8>, "10" as ptr<u8>);
      stdBufByte(outAddr, 62);
      emitXmlEscaped(outAddr, sc.edgeLabelPtr[e], sc.edgeLabelLen[e]);
      stdBufStr(outAddr, "</text>" as ptr<u8>);
      emitNl(outAddr);
    } else if (ek != (DiagEdgeKind.Assoc as i32)) {
      stdBufStr(outAddr, "  <text" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, lx);
      emitAttrI32(outAddr, "y" as ptr<u8>, ly);
      emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
      emitAttrThemeHex(outAddr, "fill" as ptr<u8>, eColor, isDark);
      emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
      emitAttrLit(outAddr, "font-size" as ptr<u8>, "10" as ptr<u8>);
      stdBufStr(outAddr, ">&#171;" as ptr<u8>);
      stdBufStr(outAddr, edgeStereotypeLit(ek));
      stdBufStr(outAddr, "&#187;</text>" as ptr<u8>);
      emitNl(outAddr);
    }
  }

  // 3. Render compartment nodes
  for (let i: i32 = 0; i < n; i += 1) {
    let nk: i32 = sc.kind[i];
    if (nk == (DiagNodeKind.Container as i32)) continue;

    let nx: i32 = roundF64(sc.x[i]) as i32;
    let ny: i32 = roundF64(sc.y[i]) as i32;
    let nw: i32 = roundF64(sc.w[i]) as i32;
    let nh: i32 = roundF64(sc.h[i]) as i32;
    let strokeDef: ptr<u8> = nodeStrokeHex(nk);
    let fillDef: ptr<u8> = nodeFillHex(nk);
    let hasCustomColor: bool = sc.colorHexPtr[i] != 0 && sc.colorHexLen[i] > 0;

    stdBufStr(outAddr, "  <g>" as ptr<u8>);
    emitNl(outAddr);
    stdBufStr(outAddr, "    <rect" as ptr<u8>);
    emitAttrI32(outAddr, "x" as ptr<u8>, nx);
    emitAttrI32(outAddr, "y" as ptr<u8>, ny);
    emitAttrI32(outAddr, "width" as ptr<u8>, nw);
    emitAttrI32(outAddr, "height" as ptr<u8>, nh);
    emitAttrI32(outAddr, "rx" as ptr<u8>, 6);
    emitAttrThemeHex(outAddr, "fill" as ptr<u8>, fillDef, isDark);
    if (hasCustomColor) {
      emitAttrCustomHex(outAddr, "stroke" as ptr<u8>, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
    } else {
      emitAttrThemeHex(outAddr, "stroke" as ptr<u8>, strokeDef, isDark);
    }
    emitAttrLit(outAddr, "stroke-width" as ptr<u8>, "1.8" as ptr<u8>);
    stdBufStr(outAddr, "/>" as ptr<u8>);
    emitNl(outAddr);

    // Stereotype header (skip on small Port boxes)
    if (nh >= 44) {
      stdBufStr(outAddr, "    <text" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, nx + nw / 2);
      emitAttrI32(outAddr, "y" as ptr<u8>, ny + 16);
      emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
      if (hasCustomColor) {
        emitAttrCustomHex(outAddr, "fill" as ptr<u8>, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
      } else {
        emitAttrThemeHex(outAddr, "fill" as ptr<u8>, strokeDef, isDark);
      }
      emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
      emitAttrLit(outAddr, "font-size" as ptr<u8>, "10" as ptr<u8>);
      stdBufStr(outAddr, ">&#171;" as ptr<u8>);
      stdBufStr(outAddr, nodeStereotypeLit(nk));
      stdBufStr(outAddr, "&#187;</text>" as ptr<u8>);
      emitNl(outAddr);
    }

    // Primary label
    let labelY: i32 = nh >= 44 ? (ny + 35) : (ny + nh / 2 + 4);
    stdBufStr(outAddr, "    <text" as ptr<u8>);
    emitAttrI32(outAddr, "x" as ptr<u8>, nx + nw / 2);
    emitAttrI32(outAddr, "y" as ptr<u8>, labelY);
    emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
    emitAttrThemeHex(outAddr, "fill" as ptr<u8>, "#f8fafc" as ptr<u8>, isDark);
    emitAttrLit(outAddr, "font-family" as ptr<u8>, "sans-serif" as ptr<u8>);
    emitAttrLit(outAddr, "font-size" as ptr<u8>, "13" as ptr<u8>);
    emitAttrLit(outAddr, "font-weight" as ptr<u8>, "bold" as ptr<u8>);
    stdBufByte(outAddr, 62);
    if (sc.labelPtr[i] != 0 && sc.labelLen[i] > 0) {
      emitXmlEscaped(outAddr, sc.labelPtr[i], sc.labelLen[i]);
    } else {
      stdBufStr(outAddr, "node" as ptr<u8>);
    }
    stdBufStr(outAddr, "</text>" as ptr<u8>);
    emitNl(outAddr);

    // Compartment divider & subLabel
    if (sc.subLabelPtr[i] != 0 && sc.subLabelLen[i] > 0 && nh >= 56) {
      stdBufStr(outAddr, "    <line" as ptr<u8>);
      emitAttrI32(outAddr, "x1" as ptr<u8>, nx);
      emitAttrI32(outAddr, "y1" as ptr<u8>, ny + 44);
      emitAttrI32(outAddr, "x2" as ptr<u8>, nx + nw);
      emitAttrI32(outAddr, "y2" as ptr<u8>, ny + 44);
      if (hasCustomColor) {
        emitAttrCustomHex(outAddr, "stroke" as ptr<u8>, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
      } else {
        emitAttrThemeHex(outAddr, "stroke" as ptr<u8>, strokeDef, isDark);
      }
      emitAttrLit(outAddr, "stroke-opacity" as ptr<u8>, "0.45" as ptr<u8>);
      stdBufStr(outAddr, "/>" as ptr<u8>);
      emitNl(outAddr);
      stdBufStr(outAddr, "    <text" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, nx + nw / 2);
      emitAttrI32(outAddr, "y" as ptr<u8>, ny + 60);
      emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
      emitAttrThemeHex(outAddr, "fill" as ptr<u8>, "#cbd5e1" as ptr<u8>, isDark);
      emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
      emitAttrLit(outAddr, "font-size" as ptr<u8>, "11" as ptr<u8>);
      stdBufByte(outAddr, 62);
      emitXmlEscaped(outAddr, sc.subLabelPtr[i], sc.subLabelLen[i]);
      stdBufStr(outAddr, "</text>" as ptr<u8>);
      emitNl(outAddr);
    }

    stdBufStr(outAddr, "  </g>" as ptr<u8>);
    emitNl(outAddr);
  }

  stdBufStr(outAddr, "</svg>" as ptr<u8>);
  emitNl(outAddr);
  return n;
}
