// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-Contained Dark/Light Theme SVG Diagram Renderer.
import { scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { cStringLength } from "../mem/bytes";
import { round } from "../core/math";
import { ByteBuffer } from "../text/byte-buffer";
import { String } from "../text/string";
import { DiagEdgeKind, DiagNodeKind, DiagramScene, diagInvertHexColor } from "./ir";

function diagSvgQuote(out: ByteBuffer): void {
  out.writeByte(34);
}

function diagSvgNl(out: ByteBuffer): void {
  out.writeByte(10);
}

function diagSvgAttrLit(out: ByteBuffer, name: u8*, val: u8*): void {
  out.writeByte(32);
  out.writeString(name);
  out.writeByte(61);
  diagSvgQuote(out);
  out.writeString(val);
  diagSvgQuote(out);
}

function diagSvgAttrI32(out: ByteBuffer, name: u8*, val: i32): void {
  out.writeByte(32);
  out.writeString(name);
  out.writeByte(61);
  diagSvgQuote(out);
  out.writeDecimalI32(val);
  diagSvgQuote(out);
}

function diagSvgHexVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function diagSvgHexBrightness(hexPtr: usize, hexLen: i32): i32 {
  if (hexPtr == 0 || hexLen < 7) return 128;
  unsafe {
    let p: u8* = hexPtr as u8*;
    let off: i32 = 1 if (p[0] as i32) == 35 else 0;
    if (hexLen - off < 6) return 128;
    let r: i32 = (diagSvgHexVal(p[off] as i32) << 4) | diagSvgHexVal(p[off + 1] as i32);
    let g: i32 = (diagSvgHexVal(p[off + 2] as i32) << 4) | diagSvgHexVal(p[off + 3] as i32);
    let b: i32 = (diagSvgHexVal(p[off + 4] as i32) << 4) | diagSvgHexVal(p[off + 5] as i32);
    if (r < 0 || g < 0 || b < 0) return 128;
    return (r * 299 + g * 587 + b * 114) / 1000;
  }
}

function diagSvgEmitThemeHex(out: ByteBuffer, hexLit: u8*, isDark: bool): void {
  let len: i32 = cStringLength(hexLit as usize) as i32;
  if (isDark) {
    out.writeBytes(hexLit, len as isize);
  } else {
    let rc: i32 = diagInvertHexColor(String.new(hexLit as usize, len as isize), out);
    if (rc < 0) out.writeBytes(hexLit, len as isize);
  }
}

function diagSvgAttrThemeHex(out: ByteBuffer, name: u8*, hexLit: u8*, isDark: bool): void {
  out.writeByte(32);
  out.writeString(name);
  out.writeByte(61);
  diagSvgQuote(out);
  diagSvgEmitThemeHex(out, hexLit, isDark);
  diagSvgQuote(out);
}

function diagSvgAttrCustomHex(out: ByteBuffer, name: u8*, hexPtr: usize, hexLen: i32, isDark: bool): void {
  out.writeByte(32);
  out.writeString(name);
  out.writeByte(61);
  diagSvgQuote(out);
  let luma: i32 = diagSvgHexBrightness(hexPtr, hexLen);
  let needInvert: bool = (isDark && luma < 75) || (!isDark && luma > 180);
  if (needInvert) {
    let rc: i32 = diagInvertHexColor(String.new(hexPtr, hexLen as isize), out);
    if (rc < 0) {
      unsafe { out.writeBytes(hexPtr as u8*, hexLen as isize); }
    }
  } else {
    unsafe { out.writeBytes(hexPtr as u8*, hexLen as isize); }
  }
  diagSvgQuote(out);
}

function diagSvgEmitXmlEscaped(out: ByteBuffer, pAddr: usize, len: i32): void {
  if (pAddr == 0 || len <= 0) return;
  unsafe {
    let p: u8* = pAddr as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = p[i] as i32;
      if (c == 60) out.writeString("&lt;" as u8*);
      else if (c == 62) out.writeString("&gt;" as u8*);
      else if (c == 38) out.writeString("&amp;" as u8*);
      else if (c == 34) out.writeString("&quot;" as u8*);
      else if (c == 39) out.writeString("&apos;" as u8*);
      else if (c == 10 || c == 13 || c == 9) out.writeByte(32);
      else if (c >= 32) out.writeByte(c);
    }
  }
}

function diagSvgNodeStrokeHex(kind: i32): u8* {
  if (kind == (DiagNodeKind.Container as i32)) return "#475569" as u8*;
  if (kind == (DiagNodeKind.Block as i32)) return "#38bdf8" as u8*;
  if (kind == (DiagNodeKind.Port as i32)) return "#60a5fa" as u8*;
  if (kind == (DiagNodeKind.State as i32)) return "#34d399" as u8*;
  if (kind == (DiagNodeKind.Action as i32)) return "#c084fc" as u8*;
  if (kind == (DiagNodeKind.Requirement as i32)) return "#fbbf24" as u8*;
  return "#94a3b8" as u8*;
}

function diagSvgNodeFillHex(kind: i32): u8* {
  if (kind == (DiagNodeKind.Container as i32)) return "#0f172a" as u8*;
  if (kind == (DiagNodeKind.Block as i32)) return "#162235" as u8*;
  if (kind == (DiagNodeKind.Port as i32)) return "#172554" as u8*;
  if (kind == (DiagNodeKind.State as i32)) return "#122624" as u8*;
  if (kind == (DiagNodeKind.Action as i32)) return "#211936" as u8*;
  if (kind == (DiagNodeKind.Requirement as i32)) return "#261d15" as u8*;
  return "#1e293b" as u8*;
}

function diagSvgNodeStereotype(kind: i32): u8* {
  if (kind == (DiagNodeKind.Container as i32)) return "package" as u8*;
  if (kind == (DiagNodeKind.Block as i32)) return "block" as u8*;
  if (kind == (DiagNodeKind.Port as i32)) return "port" as u8*;
  if (kind == (DiagNodeKind.State as i32)) return "state" as u8*;
  if (kind == (DiagNodeKind.Action as i32)) return "action" as u8*;
  if (kind == (DiagNodeKind.Requirement as i32)) return "requirement" as u8*;
  return "element" as u8*;
}

function diagSvgEdgeHex(kind: i32): u8* {
  if (kind == (DiagEdgeKind.Assoc as i32)) return "#94a3b8" as u8*;
  if (kind == (DiagEdgeKind.Specializes as i32)) return "#38bdf8" as u8*;
  if (kind == (DiagEdgeKind.TypedBy as i32)) return "#a78bfa" as u8*;
  if (kind == (DiagEdgeKind.Flow as i32)) return "#34d399" as u8*;
  if (kind == (DiagEdgeKind.Satisfy as i32)) return "#fbbf24" as u8*;
  return "#94a3b8" as u8*;
}

function diagSvgEdgeMarkerUrl(kind: i32): u8* {
  if (kind == (DiagEdgeKind.Assoc as i32)) return "url(#diag-arrow-assoc)" as u8*;
  if (kind == (DiagEdgeKind.Specializes as i32)) return "url(#diag-arrow-spec)" as u8*;
  if (kind == (DiagEdgeKind.TypedBy as i32)) return "url(#diag-arrow-typed)" as u8*;
  if (kind == (DiagEdgeKind.Flow as i32)) return "url(#diag-arrow-flow)" as u8*;
  if (kind == (DiagEdgeKind.Satisfy as i32)) return "url(#diag-arrow-sat)" as u8*;
  return "url(#diag-arrow-assoc)" as u8*;
}

function diagSvgEdgeStereotype(kind: i32): u8* {
  if (kind == (DiagEdgeKind.Assoc as i32)) return "assoc" as u8*;
  if (kind == (DiagEdgeKind.Specializes as i32)) return "specializes" as u8*;
  if (kind == (DiagEdgeKind.TypedBy as i32)) return "typed by" as u8*;
  if (kind == (DiagEdgeKind.Flow as i32)) return "flow" as u8*;
  if (kind == (DiagEdgeKind.Satisfy as i32)) return "satisfy" as u8*;
  return "rel" as u8*;
}

function diagSvgEmitMarker(
  out: ByteBuffer,
  id: u8*,
  colorHex: u8*,
  bgHex: u8*,
  isHollow: bool,
  isDark: bool
): void {
  out.writeString("    <marker" as u8*);
  diagSvgAttrLit(out, "id" as u8*, id);
  diagSvgAttrLit(out, "viewBox" as u8*, "0 0 10 10" as u8*);
  diagSvgAttrLit(out, "refX" as u8*, "9" as u8*);
  diagSvgAttrLit(out, "refY" as u8*, "5" as u8*);
  diagSvgAttrLit(out, "markerWidth" as u8*, "8" as u8*);
  diagSvgAttrLit(out, "markerHeight" as u8*, "8" as u8*);
  diagSvgAttrLit(out, "orient" as u8*, "auto-start-reverse" as u8*);
  out.writeString("><path" as u8*);
  diagSvgAttrLit(out, "d" as u8*, "M 0 1 L 10 5 L 0 9 z" as u8*);
  diagSvgAttrThemeHex(out, "fill" as u8*, bgHex if isHollow else colorHex, isDark);
  diagSvgAttrThemeHex(out, "stroke" as u8*, colorHex, isDark);
  diagSvgAttrLit(out, "stroke-width" as u8*, "1.5" as u8*);
  out.writeString("/></marker>" as u8*);
  diagSvgNl(out);
}

function diagSvgComputeDepth(sc: DiagramScene, n: i32, idx: i32): i32 {
  let d: i32 = 0;
  unsafe {
    let cur: i32 = sc.parentIdx[idx];
    let guard: i32 = 0;
    while (cur >= 0 && cur < n && guard < 32) {
      d += 1;
      cur = sc.parentIdx[cur];
      guard += 1;
    }
  }
  return d;
}

@alloc(ManualScratch)
export function diagRenderSvg(sc: DiagramScene, out: ByteBuffer): i32 {
  if ((sc as usize) == 0 || (out as usize) == 0) return -1;

  let n: i32 = sc.nodeCount;
  let m: i32 = sc.edgeCount;
  let isDark: bool = sc.darkTheme != 0;

  let minX: f64 = 1.0e18;
  let minY: f64 = 1.0e18;
  let maxX: f64 = -1.0e18;
  let maxY: f64 = -1.0e18;

  unsafe {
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
  }

  let pad: i32 = 36;
  let vx: i32 = 0;
  let vy: i32 = 0;
  let vw: i32 = 640;
  let vh: i32 = 400;
  if (maxX > minX && maxY > minY) {
    vx = (round(minX) as i32) - pad;
    vy = (round(minY) as i32) - pad;
    if (vx > 0 && vx < 48) vx = 0;
    if (vy > 0 && vy < 48) vy = 0;
    vw = (round(maxX) as i32) + pad - vx;
    vh = (round(maxY) as i32) + pad - vy;
    if (vw < 320) vw = 320;
    if (vh < 200) vh = 200;
  }

  out.writeString("<svg" as u8*);
  diagSvgAttrLit(out, "xmlns" as u8*, "http://www.w3.org/2000/svg" as u8*);
  diagSvgAttrI32(out, "width" as u8*, vw);
  diagSvgAttrI32(out, "height" as u8*, vh);
  out.writeString(" viewBox=" as u8*);
  diagSvgQuote(out);
  out.writeDecimalI32(vx);
  out.writeByte(32);
  out.writeDecimalI32(vy);
  out.writeByte(32);
  out.writeDecimalI32(vw);
  out.writeByte(32);
  out.writeDecimalI32(vh);
  diagSvgQuote(out);
  out.writeByte(62);
  diagSvgNl(out);

  let bgBaseHex: u8* = "#0b1120" as u8*;
  out.writeString("  <defs>" as u8*);
  diagSvgNl(out);
  diagSvgEmitMarker(out, "diag-arrow-assoc" as u8*, "#94a3b8" as u8*, bgBaseHex, false, isDark);
  diagSvgEmitMarker(out, "diag-arrow-spec" as u8*, "#38bdf8" as u8*, bgBaseHex, true, isDark);
  diagSvgEmitMarker(out, "diag-arrow-typed" as u8*, "#a78bfa" as u8*, bgBaseHex, false, isDark);
  diagSvgEmitMarker(out, "diag-arrow-flow" as u8*, "#34d399" as u8*, bgBaseHex, false, isDark);
  diagSvgEmitMarker(out, "diag-arrow-sat" as u8*, "#fbbf24" as u8*, bgBaseHex, false, isDark);
  out.writeString("  </defs>" as u8*);
  diagSvgNl(out);

  out.writeString("  <rect" as u8*);
  diagSvgAttrI32(out, "x" as u8*, vx);
  diagSvgAttrI32(out, "y" as u8*, vy);
  diagSvgAttrI32(out, "width" as u8*, vw);
  diagSvgAttrI32(out, "height" as u8*, vh);
  diagSvgAttrThemeHex(out, "fill" as u8*, bgBaseHex, isDark);
  out.writeString("/>" as u8*);
  diagSvgNl(out);

  // 1. Render Container frames back-to-front by nesting depth
  let saved: usize = scratchMark();
  let nAlloc: i32 = n if n > 0 else 1;
  unsafe {
    let nodeDepth: i32* = scratchAlloc((nAlloc as usize) * 4usize) as i32*;
    let maxDepth: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let d: i32 = diagSvgComputeDepth(sc, n, i);
      nodeDepth[i] = d;
      if (d > maxDepth) maxDepth = d;
    }

    for (let d: i32 = 0; d <= maxDepth; d += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        if (sc.kind[i] != (DiagNodeKind.Container as i32) || nodeDepth[i] != d) continue;
        let cx: i32 = round(sc.x[i]) as i32;
        let cy: i32 = round(sc.y[i]) as i32;
        let cw: i32 = round(sc.w[i]) as i32;
        let ch: i32 = round(sc.h[i]) as i32;

        out.writeString("  <g>" as u8*);
        diagSvgNl(out);
        out.writeString("    <rect" as u8*);
        diagSvgAttrI32(out, "x" as u8*, cx);
        diagSvgAttrI32(out, "y" as u8*, cy);
        diagSvgAttrI32(out, "width" as u8*, cw);
        diagSvgAttrI32(out, "height" as u8*, ch);
        diagSvgAttrI32(out, "rx" as u8*, 10);
        diagSvgAttrThemeHex(out, "fill" as u8*, "#0f172a" as u8*, isDark);
        diagSvgAttrLit(out, "fill-opacity" as u8*, "0.55" as u8*);
        if (sc.colorHexPtr[i] != 0 && sc.colorHexLen[i] > 0) {
          diagSvgAttrCustomHex(out, "stroke" as u8*, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
        } else {
          diagSvgAttrThemeHex(out, "stroke" as u8*, "#475569" as u8*, isDark);
        }
        diagSvgAttrLit(out, "stroke-dasharray" as u8*, "6,4" as u8*);
        out.writeString("/>" as u8*);
        diagSvgNl(out);
        out.writeString("    <text" as u8*);
        diagSvgAttrI32(out, "x" as u8*, cx + 12);
        diagSvgAttrI32(out, "y" as u8*, cy + 20);
        diagSvgAttrThemeHex(out, "fill" as u8*, "#94a3b8" as u8*, isDark);
        diagSvgAttrLit(out, "font-family" as u8*, "monospace" as u8*);
        diagSvgAttrLit(out, "font-size" as u8*, "11" as u8*);
        diagSvgAttrLit(out, "font-weight" as u8*, "bold" as u8*);
        out.writeByte(62);
        if (sc.labelPtr[i] != 0 && sc.labelLen[i] > 0) {
          diagSvgEmitXmlEscaped(out, sc.labelPtr[i], sc.labelLen[i]);
        } else {
          out.writeString("container" as u8*);
        }
        out.writeString("</text>" as u8*);
        diagSvgNl(out);
        out.writeString("  </g>" as u8*);
        diagSvgNl(out);
      }
    }
  }
  scratchReset(saved);

  // 2. Render orthogonal routed edges
  unsafe {
    for (let e: i32 = 0; e < m; e += 1) {
      let s: i32 = sc.edgeSrc[e];
      let d: i32 = sc.edgeDst[e];
      if (s < 0 || s >= n || d < 0 || d >= n) continue;
      let ek: i32 = sc.edgeKind[e];
      let off: i32 = sc.routeOff[e];
      let len: i32 = sc.routeLen[e];

      out.writeString("  <polyline" as u8*);
      out.writeString(" points=" as u8*);
      diagSvgQuote(out);
      let lx: i32 = 0;
      let ly: i32 = 0;
      if (len >= 2 && off >= 0 && off + len <= sc.ptsCount) {
        for (let k: i32 = 0; k < len; k += 1) {
          if (k > 0) out.writeByte(32);
          out.writeDecimalI32(round(sc.ptsX[off + k]) as i32);
          out.writeByte(44);
          out.writeDecimalI32(round(sc.ptsY[off + k]) as i32);
        }
        let midIdx: i32 = len / 2;
        let prevIdx: i32 = midIdx - 1 if midIdx > 0 else 0;
        lx = round((sc.ptsX[off + prevIdx] + sc.ptsX[off + midIdx]) * 0.5) as i32;
        ly = (round((sc.ptsY[off + prevIdx] + sc.ptsY[off + midIdx]) * 0.5) as i32) - 6;
      } else {
        let sx: i32 = round(sc.x[s] + sc.w[s] * 0.5) as i32;
        let sy: i32 = round(sc.y[s] + sc.h[s] * 0.5) as i32;
        let dx: i32 = round(sc.x[d] + sc.w[d] * 0.5) as i32;
        let dy: i32 = round(sc.y[d] + sc.h[d] * 0.5) as i32;
        out.writeDecimalI32(sx);
        out.writeByte(44);
        out.writeDecimalI32(sy);
        out.writeByte(32);
        out.writeDecimalI32(dx);
        out.writeByte(44);
        out.writeDecimalI32(dy);
        lx = (sx + dx) / 2;
        ly = (sy + dy) / 2 - 6;
      }
      diagSvgQuote(out);

      let eColor: u8* = diagSvgEdgeHex(ek);
      diagSvgAttrLit(out, "fill" as u8*, "none" as u8*);
      diagSvgAttrThemeHex(out, "stroke" as u8*, eColor, isDark);
      diagSvgAttrLit(out, "stroke-width" as u8*, "1.6" as u8*);
      if (ek == (DiagEdgeKind.TypedBy as i32) || ek == (DiagEdgeKind.Satisfy as i32)) {
        diagSvgAttrLit(out, "stroke-dasharray" as u8*, "6,4" as u8*);
      }
      diagSvgAttrLit(out, "marker-end" as u8*, diagSvgEdgeMarkerUrl(ek));
      out.writeString("/>" as u8*);
      diagSvgNl(out);

      if (sc.edgeLabelPtr[e] != 0 && sc.edgeLabelLen[e] > 0) {
        out.writeString("  <text" as u8*);
        diagSvgAttrI32(out, "x" as u8*, lx);
        diagSvgAttrI32(out, "y" as u8*, ly);
        diagSvgAttrLit(out, "text-anchor" as u8*, "middle" as u8*);
        diagSvgAttrThemeHex(out, "fill" as u8*, eColor, isDark);
        diagSvgAttrLit(out, "font-family" as u8*, "monospace" as u8*);
        diagSvgAttrLit(out, "font-size" as u8*, "10" as u8*);
        out.writeByte(62);
        diagSvgEmitXmlEscaped(out, sc.edgeLabelPtr[e], sc.edgeLabelLen[e]);
        out.writeString("</text>" as u8*);
        diagSvgNl(out);
      } else if (ek != (DiagEdgeKind.Assoc as i32)) {
        out.writeString("  <text" as u8*);
        diagSvgAttrI32(out, "x" as u8*, lx);
        diagSvgAttrI32(out, "y" as u8*, ly);
        diagSvgAttrLit(out, "text-anchor" as u8*, "middle" as u8*);
        diagSvgAttrThemeHex(out, "fill" as u8*, eColor, isDark);
        diagSvgAttrLit(out, "font-family" as u8*, "monospace" as u8*);
        diagSvgAttrLit(out, "font-size" as u8*, "10" as u8*);
        out.writeString(">&#171;" as u8*);
        out.writeString(diagSvgEdgeStereotype(ek));
        out.writeString("&#187;</text>" as u8*);
        diagSvgNl(out);
      }
    }

    // 3. Render compartment nodes
    for (let i: i32 = 0; i < n; i += 1) {
      let nk: i32 = sc.kind[i];
      if (nk == (DiagNodeKind.Container as i32)) continue;

      let nx: i32 = round(sc.x[i]) as i32;
      let ny: i32 = round(sc.y[i]) as i32;
      let nw: i32 = round(sc.w[i]) as i32;
      let nh: i32 = round(sc.h[i]) as i32;
      let strokeDef: u8* = diagSvgNodeStrokeHex(nk);
      let fillDef: u8* = diagSvgNodeFillHex(nk);
      let hasCustomColor: bool = sc.colorHexPtr[i] != 0 && sc.colorHexLen[i] > 0;

      out.writeString("  <g>" as u8*);
      diagSvgNl(out);
      out.writeString("    <rect" as u8*);
      diagSvgAttrI32(out, "x" as u8*, nx);
      diagSvgAttrI32(out, "y" as u8*, ny);
      diagSvgAttrI32(out, "width" as u8*, nw);
      diagSvgAttrI32(out, "height" as u8*, nh);
      diagSvgAttrI32(out, "rx" as u8*, 6);
      diagSvgAttrThemeHex(out, "fill" as u8*, fillDef, isDark);
      if (hasCustomColor) {
        diagSvgAttrCustomHex(out, "stroke" as u8*, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
      } else {
        diagSvgAttrThemeHex(out, "stroke" as u8*, strokeDef, isDark);
      }
      diagSvgAttrLit(out, "stroke-width" as u8*, "1.8" as u8*);
      out.writeString("/>" as u8*);
      diagSvgNl(out);

      if (nh >= 44) {
        out.writeString("    <text" as u8*);
        diagSvgAttrI32(out, "x" as u8*, nx + nw / 2);
        diagSvgAttrI32(out, "y" as u8*, ny + 16);
        diagSvgAttrLit(out, "text-anchor" as u8*, "middle" as u8*);
        if (hasCustomColor) {
          diagSvgAttrCustomHex(out, "fill" as u8*, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
        } else {
          diagSvgAttrThemeHex(out, "fill" as u8*, strokeDef, isDark);
        }
        diagSvgAttrLit(out, "font-family" as u8*, "monospace" as u8*);
        diagSvgAttrLit(out, "font-size" as u8*, "10" as u8*);
        out.writeString(">&#171;" as u8*);
        out.writeString(diagSvgNodeStereotype(nk));
        out.writeString("&#187;</text>" as u8*);
        diagSvgNl(out);
      }

      let labelY: i32 = (ny + 35) if nh >= 44 else (ny + nh / 2 + 4);
      out.writeString("    <text" as u8*);
      diagSvgAttrI32(out, "x" as u8*, nx + nw / 2);
      diagSvgAttrI32(out, "y" as u8*, labelY);
      diagSvgAttrLit(out, "text-anchor" as u8*, "middle" as u8*);
      diagSvgAttrThemeHex(out, "fill" as u8*, "#f8fafc" as u8*, isDark);
      diagSvgAttrLit(out, "font-family" as u8*, "sans-serif" as u8*);
      diagSvgAttrLit(out, "font-size" as u8*, "13" as u8*);
      diagSvgAttrLit(out, "font-weight" as u8*, "bold" as u8*);
      out.writeByte(62);
      if (sc.labelPtr[i] != 0 && sc.labelLen[i] > 0) {
        diagSvgEmitXmlEscaped(out, sc.labelPtr[i], sc.labelLen[i]);
      } else {
        out.writeString("node" as u8*);
      }
      out.writeString("</text>" as u8*);
      diagSvgNl(out);

      if (sc.subLabelPtr[i] != 0 && sc.subLabelLen[i] > 0 && nh >= 56) {
        out.writeString("    <line" as u8*);
        diagSvgAttrI32(out, "x1" as u8*, nx);
        diagSvgAttrI32(out, "y1" as u8*, ny + 44);
        diagSvgAttrI32(out, "x2" as u8*, nx + nw);
        diagSvgAttrI32(out, "y2" as u8*, ny + 44);
        if (hasCustomColor) {
          diagSvgAttrCustomHex(out, "stroke" as u8*, sc.colorHexPtr[i], sc.colorHexLen[i], isDark);
        } else {
          diagSvgAttrThemeHex(out, "stroke" as u8*, strokeDef, isDark);
        }
        diagSvgAttrLit(out, "stroke-opacity" as u8*, "0.45" as u8*);
        out.writeString("/>" as u8*);
        diagSvgNl(out);
        out.writeString("    <text" as u8*);
        diagSvgAttrI32(out, "x" as u8*, nx + nw / 2);
        diagSvgAttrI32(out, "y" as u8*, ny + 60);
        diagSvgAttrLit(out, "text-anchor" as u8*, "middle" as u8*);
        diagSvgAttrThemeHex(out, "fill" as u8*, "#cbd5e1" as u8*, isDark);
        diagSvgAttrLit(out, "font-family" as u8*, "monospace" as u8*);
        diagSvgAttrLit(out, "font-size" as u8*, "11" as u8*);
        out.writeByte(62);
        diagSvgEmitXmlEscaped(out, sc.subLabelPtr[i], sc.subLabelLen[i]);
        out.writeString("</text>" as u8*);
        diagSvgNl(out);
      }

      out.writeString("  </g>" as u8*);
      diagSvgNl(out);
    }
  }

  out.writeString("</svg>" as u8*);
  diagSvgNl(out);
  return n;
}
