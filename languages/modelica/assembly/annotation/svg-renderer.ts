// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  GRAPHIC_RECTANGLE,
  GRAPHIC_ELLIPSE,
  GRAPHIC_LINE,
  GRAPHIC_POLYGON,
  GRAPHIC_TEXT,
  GRAPHIC_BITMAP,
  FILL_NONE,
  FILL_SOLID,
  FILL_HORIZONTAL,
  FILL_VERTICAL,
  FILL_CROSS,
  FILL_FORWARD,
  FILL_BACKWARD,
  FILL_CROSSDIAG,
  FILL_HORIZ_CYLINDER,
  FILL_VERT_CYLINDER,
  FILL_SPHERE,
  LINE_NONE,
  LINE_DASH,
  LINE_DOT,
  LINE_DASHDOT,
  LINE_DASHDOTDOT,
  SMOOTH_BEZIER,
  ALIGN_LEFT,
  ALIGN_RIGHT,
  ARROW_NONE,
  ARROW_OPEN,
  ARROW_FILLED,
  ARROW_HALF,
  CLOSURE_NONE,
  CLOSURE_CHORD,
  CLOSURE_RADIAL,
  CLOSURE_AUTOMATIC,
  TEXT_STYLE_BOLD,
  TEXT_STYLE_ITALIC,
  TEXT_STYLE_UNDERLINE,
  SVG_BUFFER_CAP,
  GraphicSlot,
  AnnState,
  ensureSvgBuffer,
  getSlot,
  getPointX,
  getPointY,
  getPoolChar,
  getIconNameChar,
  isIdentStart,
} from "./state";
import { annotation_scanIcon } from "./scanner";

@inline
function writeByte(b: u8): void {
  if (AnnState.svgLen < SVG_BUFFER_CAP - 1) {
    store<u8>(AnnState.svgBuffer + (AnnState.svgLen++), b);
  }
}

function writeString(str: string): void {
  let len = str.length;
  for (let i = 0; i < len; ++i) {
    writeByte(str.charCodeAt(i) as u8);
  }
}

@inline
function writeXmlEscapedChar(ch: u16): void {
  if (ch == 38) {
    writeString("&amp;");
  } else if (ch == 60) {
    writeString("&lt;");
  } else if (ch == 62) {
    writeString("&gt;");
  } else if (ch == 34) {
    writeString("&quot;");
  } else if (ch < 128) {
    writeByte(ch as u8);
  } else if (ch < 0x800) {
    writeByte((0xc0 | (ch >> 6)) as u8);
    writeByte((0x80 | (ch & 0x3f)) as u8);
  } else {
    writeByte((0xe0 | (ch >> 12)) as u8);
    writeByte((0x80 | ((ch >> 6) & 0x3f)) as u8);
    writeByte((0x80 | (ch & 0x3f)) as u8);
  }
}

function writeXmlEscapedPoolText(poolOff: u32, poolLen: u32): void {
  for (let i: u32 = 0; i < poolLen; ++i) {
    writeXmlEscapedChar(getPoolChar(poolOff + i));
  }
}

function writeInt(val: i32): void {
  if (val == 0) {
    writeByte(48); // '0'
    return;
  }
  if (val < 0) {
    writeByte(45); // '-'
    val = -val;
  }
  let pos: usize = 0;
  while (val > 0 && pos < 16) {
    store<u8>(AnnState.digitBuf + pos, ((val % 10) + 48) as u8);
    pos++;
    val = val / 10;
  }
  while (pos > 0) {
    pos--;
    writeByte(load<u8>(AnnState.digitBuf + pos));
  }
}

function writeFloat(val: f64, decimals: i32 = 2): void {
  if (val < 0.0) {
    if (val > -0.00005) {
      val = 0.0;
    } else {
      writeByte(45); // '-'
      val = -val;
    }
  }
  let intPart = Math.floor(val + 1e-9) as i64;
  let fracPart = val - (intPart as f64);
  if (fracPart < 0.0) fracPart = 0.0;
  writeInt(intPart as i32);
  if (decimals > 0 && fracPart > 0.0001) {
    writeByte(46); // '.'
    for (let d = 0; d < decimals; ++d) {
      fracPart *= 10.0;
      let digit = Math.floor(fracPart + 1e-7) as i32;
      if (digit > 9) digit = 9;
      writeByte((digit + 48) as u8);
      fracPart -= digit as f64;
      if (fracPart <= 0.0001) break;
    }
  }
}

function writeColorRgb(packed: i32, defaultVal: string): void {
  if (packed < 0) {
    writeString(defaultVal);
    return;
  }
  let r = (packed >> 16) & 0xff;
  let g = (packed >> 8) & 0xff;
  let b = packed & 0xff;
  writeString("rgb(");
  writeInt(r);
  writeString(",");
  writeInt(g);
  writeString(",");
  writeInt(b);
  writeString(")");
}

function brightenPackedColor(packed: i32, factor: f64): i32 {
  if (packed < 0) packed = 0;
  let r = (packed >> 16) & 0xff;
  let g = (packed >> 8) & 0xff;
  let b = packed & 0xff;
  let nr = Math.min(255.0, Math.round((r as f64) + (255.0 - (r as f64)) * factor)) as i32;
  let ng = Math.min(255.0, Math.round((g as f64) + (255.0 - (g as f64)) * factor)) as i32;
  let nb = Math.min(255.0, Math.round((b as f64) + (255.0 - (b as f64)) * factor)) as i32;
  return ((nr & 0xff) << 16) | ((ng & 0xff) << 8) | (nb & 0xff);
}

// ── In-WASM SVG Serializer ──────────────────────────────────────────────────

@inline
function isPoolPercentNameAt(poolOff: u32, poolLen: u32, i: u32): bool {
  if (i + 5 > poolLen) return false;
  if (
    getPoolChar(poolOff + i + 1) != 110 || // 'n'
    getPoolChar(poolOff + i + 2) != 97 ||  // 'a'
    getPoolChar(poolOff + i + 3) != 109 || // 'm'
    getPoolChar(poolOff + i + 4) != 101    // 'e'
  ) {
    return false;
  }
  if (i + 5 < poolLen) {
    let nextCh = getPoolChar(poolOff + i + 5) as i32;
    if (isIdentStart(nextCh) || (nextCh >= 48 && nextCh <= 57)) {
      return false;
    }
  }
  return true;
}

function poolTextHasUnsupportedMacro(poolOff: u32, poolLen: u32): bool {
  let i: u32 = 0;
  while (i < poolLen) {
    if (getPoolChar(poolOff + i) == 37) {
      // '%%' escaped literal percent
      if (i + 1 < poolLen && getPoolChar(poolOff + i + 1) == 37) {
        i += 2;
        continue;
      }
      // '%name' word-boundary macro
      if (isPoolPercentNameAt(poolOff, poolLen, i)) {
        i += 5;
        continue;
      }
      return true;
    }
    i++;
  }
  return false;
}

function computeExpandedPoolTextLen(poolOff: u32, poolLen: u32): u32 {
  let outLen: u32 = 0;
  let i: u32 = 0;
  while (i < poolLen) {
    if (getPoolChar(poolOff + i) == 37) {
      if (i + 1 < poolLen && getPoolChar(poolOff + i + 1) == 37) {
        outLen += 1;
        i += 2;
        continue;
      }
      if (isPoolPercentNameAt(poolOff, poolLen, i)) {
        outLen += AnnState.iconNameLen;
        i += 5;
        continue;
      }
    }
    outLen += 1;
    i++;
  }
  return outLen;
}

function writeXmlEscapedPoolTextWithMacros(poolOff: u32, poolLen: u32): void {
  let i: u32 = 0;
  while (i < poolLen) {
    let ch = getPoolChar(poolOff + i);
    if (ch == 37) {
      if (i + 1 < poolLen && getPoolChar(poolOff + i + 1) == 37) {
        writeByte(37);
        i += 2;
        continue;
      }
      if (isPoolPercentNameAt(poolOff, poolLen, i)) {
        for (let k: u32 = 0; k < AnnState.iconNameLen; ++k) {
          writeXmlEscapedChar(getIconNameChar(k));
        }
        i += 5;
        continue;
      }
    }
    writeXmlEscapedChar(ch);
    i++;
  }
}

function writeSlotFillAttr(slot: GraphicSlot, idx: i32, seq: i32): void {
  let fp = slot.fillPattern;
  let fillColorPacked = slot.fillColor >= 0 ? slot.fillColor : slot.strokeColor;
  writeString('" fill="');
  if (fp == FILL_SOLID) {
    writeColorRgb(fillColorPacked, "rgb(0,0,0)");
  } else if (fp == FILL_HORIZ_CYLINDER || fp == FILL_VERT_CYLINDER || fp == FILL_SPHERE) {
    writeString("url(#ms-grad-");
    writeInt(seq);
    writeString("-");
    writeInt(idx);
    writeString(")");
  } else if (fp >= FILL_HORIZONTAL && fp <= FILL_CROSSDIAG) {
    writeString("url(#ms-pat-");
    writeInt(seq);
    writeString("-");
    writeInt(idx);
    writeString(")");
  } else {
    writeString("none");
  }
}

function writeArrowMarkerDef(
  idPrefix: string,
  seq: i32,
  idx: i32,
  arrowKind: u8,
  arrowSize: f64,
  colorPacked: i32,
  thickness: f64,
): void {
  writeString('<marker id="');
  writeString(idPrefix);
  writeInt(seq);
  writeString("-");
  writeInt(idx);
  writeString('" markerWidth="');
  writeFloat(arrowSize, 2);
  writeString('" markerHeight="');
  writeFloat(arrowSize, 2);
  writeString('" refX="10" refY="5" viewBox="0 0 10 10" orient="auto-start-reverse" markerUnits="userSpaceOnUse">');
  if (arrowKind == ARROW_OPEN) {
    writeString('<path d="M 0 0 L 10 5 L 0 10" fill="none" stroke="');
    writeColorRgb(colorPacked, "rgb(0,0,0)");
    writeString('" stroke-width="');
    writeFloat(thickness, 2);
    writeString('"/>');
  } else if (arrowKind == ARROW_HALF) {
    writeString('<path d="M 0 0 L 10 5" fill="none" stroke="');
    writeColorRgb(colorPacked, "rgb(0,0,0)");
    writeString('" stroke-width="');
    writeFloat(thickness, 2);
    writeString('"/>');
  } else {
    writeString('<path d="M 0 0 L 10 5 L 0 10 z" fill="');
    writeColorRgb(colorPacked, "rgb(0,0,0)");
    writeString('"/>');
  }
  writeString("</marker>");
}

function renderCurrentIconSvg(size: f32): u32 {
  let count = AnnState.graphicCount;
  if (count <= 0 || AnnState.bailOut) return 0;

  let needsDefs = false;
  for (let i = 0; i < count; ++i) {
    let slot = getSlot(i);
    if (slot.kind == GRAPHIC_BITMAP) return 0;
    if (slot.kind == GRAPHIC_TEXT && poolTextHasUnsupportedMacro(slot.poolTextOffset, slot.poolTextLen)) {
      return 0;
    }
    if (slot.fillPattern >= FILL_HORIZONTAL && slot.fillPattern <= FILL_SPHERE) {
      needsDefs = true;
    }
    if (slot.kind == GRAPHIC_LINE && (slot.arrowStart != ARROW_NONE || slot.arrowEnd != ARROW_NONE)) {
      needsDefs = true;
    }
  }

  ensureSvgBuffer();
  let seq = ++AnnState.svgRenderSeq as i32;

  // Convert coordinate system extent via convertPoint: [x, -y]
  let cx1 = AnnState.coordX1;
  let cy1 = -AnnState.coordY1;
  let cx2 = AnnState.coordX2;
  let cy2 = -AnnState.coordY2;

  let vw = Math.abs(cx2 - cx1);
  let vh = Math.abs(cy2 - cy1);
  let vx = Math.min(cx1, cx2);
  let vy = Math.min(cy1, cy2);

  let padX = vw * 0.02;
  let padY = vh * 0.02;

  let targetSize = size > 0.0 ? (size as f64) : 16.0;
  let scale = Math.max(vw / targetSize, vh / targetSize);

  writeString('<svg xmlns="http://www.w3.org/2000/svg" width="');
  writeFloat(targetSize * 2.0, 2);
  writeString('" height="');
  writeFloat(targetSize * 2.0, 2);
  writeString('" viewBox="0 0 ');
  writeFloat(vw + padX * 2.0, 2);
  writeString(" ");
  writeFloat(vh + padY * 2.0, 2);
  writeString('" preserveAspectRatio="none" overflow="visible">');

  if (needsDefs) {
    writeString("<defs>");
    for (let i = 0; i < count; ++i) {
      let slot = getSlot(i);
      let fp = slot.fillPattern;
      let fillCol = slot.fillColor >= 0 ? slot.fillColor : slot.strokeColor;
      let lineCol = slot.strokeColor >= 0 ? slot.strokeColor : 0;
      if (fp == FILL_HORIZ_CYLINDER || fp == FILL_VERT_CYLINDER) {
        let midCol = brightenPackedColor(fillCol, 0.35);
        writeString('<linearGradient id="ms-grad-');
        writeInt(seq);
        writeString("-");
        writeInt(i);
        if (fp == FILL_HORIZ_CYLINDER) {
          writeString('" x1="0%" y1="0%" x2="0%" y2="100%">');
        } else {
          writeString('" x1="0%" y1="0%" x2="100%" y2="0%">');
        }
        writeString('<stop offset="0%" stop-color="');
        writeColorRgb(lineCol, "rgb(0,0,0)");
        writeString('"/><stop offset="30%" stop-color="');
        writeColorRgb(midCol, "rgb(128,128,128)");
        writeString('"/><stop offset="50%" stop-color="');
        writeColorRgb(fillCol, "rgb(200,200,200)");
        writeString('"/><stop offset="70%" stop-color="');
        writeColorRgb(midCol, "rgb(128,128,128)");
        writeString('"/><stop offset="100%" stop-color="');
        writeColorRgb(lineCol, "rgb(0,0,0)");
        writeString('"/></linearGradient>');
      } else if (fp == FILL_SPHERE) {
        let hiCol = brightenPackedColor(fillCol, 0.55);
        writeString('<radialGradient id="ms-grad-');
        writeInt(seq);
        writeString("-");
        writeInt(i);
        writeString('" cx="50%" cy="50%" r="50%" fx="35%" fy="35%"><stop offset="0%" stop-color="');
        writeColorRgb(hiCol, "rgb(255,255,255)");
        writeString('"/><stop offset="55%" stop-color="');
        writeColorRgb(fillCol, "rgb(180,180,180)");
        writeString('"/><stop offset="100%" stop-color="');
        writeColorRgb(lineCol, "rgb(0,0,0)");
        writeString('"/></radialGradient>');
      } else if (fp >= FILL_HORIZONTAL && fp <= FILL_CROSSDIAG) {
        writeString('<pattern id="ms-pat-');
        writeInt(seq);
        writeString("-");
        writeInt(i);
        writeString('" width="8" height="8" patternUnits="userSpaceOnUse">');
        if (slot.fillColor >= 0) {
          writeString('<rect width="8" height="8" fill="');
          writeColorRgb(slot.fillColor, "none");
          writeString('"/>');
        }
        writeString('<path d="');
        if (fp == FILL_HORIZONTAL) writeString("M 0 4 H 8");
        else if (fp == FILL_VERTICAL) writeString("M 4 0 V 8");
        else if (fp == FILL_CROSS) writeString("M 0 4 H 8 M 4 0 V 8");
        else if (fp == FILL_FORWARD) writeString("M 0 8 L 8 0");
        else if (fp == FILL_BACKWARD) writeString("M 0 0 L 8 8");
        else writeString("M 0 8 L 8 0 M 0 0 L 8 8");
        writeString('" stroke="');
        writeColorRgb(lineCol, "rgb(0,0,0)");
        writeString('" stroke-width="1" fill="none"/></pattern>');
      }
      if (slot.kind == GRAPHIC_LINE) {
        let aSize = slot.arrowSize > 0.0 ? slot.arrowSize : 3.0;
        if (aSize > 0.0) {
          if (slot.arrowStart != ARROW_NONE) {
            writeArrowMarkerDef("ms-mks-", seq, i, slot.arrowStart, aSize, lineCol, slot.thickness);
          }
          if (slot.arrowEnd != ARROW_NONE) {
            writeArrowMarkerDef("ms-mke-", seq, i, slot.arrowEnd, aSize, lineCol, slot.thickness);
          }
        }
      }
    }
    writeString("</defs>");
  }

  writeString('<g transform="translate(');
  writeFloat(-vx + padX, 2);
  writeString(", ");
  writeFloat(-vy + padY, 2);
  writeString(')"><g>');

  for (let i = 0; i < count; ++i) {
    let slot = getSlot(i);
    let kind = slot.kind;
    let ox = slot.originX;
    let oy = -slot.originY;
    let rot = -slot.rotation;
    let vis = slot.visible != 0 ? "visible" : "hidden";

    writeString('<g visibility="');
    writeString(vis);
    writeString('" transform="translate(');
    writeFloat(ox, 2);
    writeString(", ");
    writeFloat(oy, 2);
    writeString(") rotate(");
    writeFloat(rot, 2);
    writeString(')">');

    let strokeW = slot.thickness * 2.0 * scale;
    if (strokeW < 1.0) strokeW = 1.0;

    let hasStroke = slot.linePattern != LINE_NONE;
    let dashArray = "none";
    if (slot.linePattern == LINE_DASH) dashArray = "4, 2";
    else if (slot.linePattern == LINE_DOT) dashArray = "1, 2";
    else if (slot.linePattern == LINE_DASHDOT) dashArray = "4, 2, 1, 2";
    else if (slot.linePattern == LINE_DASHDOTDOT) dashArray = "4, 2, 1, 2, 1, 2";

    if (kind == GRAPHIC_RECTANGLE) {
      let x1 = slot.x1;
      let y1 = -slot.y1;
      let x2 = slot.x2;
      let y2 = -slot.y2;
      let rx = Math.min(x1, x2);
      let ry = Math.min(y1, y2);
      let rw = Math.abs(x2 - x1);
      let rh = Math.abs(y2 - y1);
      let radius = slot.radius;

      writeString('<path d="');
      if (radius > 0.0) {
        let r = Math.min(radius, Math.min(rw / 2.0, rh / 2.0));
        writeString("M ");
        writeFloat(rx + r, 2);
        writeString(" ");
        writeFloat(ry, 2);
        writeString(" H ");
        writeFloat(rx + rw - r, 2);
        writeString(" A ");
        writeFloat(r, 2);
        writeString(" ");
        writeFloat(r, 2);
        writeString(" 0 0 1 ");
        writeFloat(rx + rw, 2);
        writeString(" ");
        writeFloat(ry + r, 2);
        writeString(" V ");
        writeFloat(ry + rh - r, 2);
        writeString(" A ");
        writeFloat(r, 2);
        writeString(" ");
        writeFloat(r, 2);
        writeString(" 0 0 1 ");
        writeFloat(rx + rw - r, 2);
        writeString(" ");
        writeFloat(ry + rh, 2);
        writeString(" H ");
        writeFloat(rx + r, 2);
        writeString(" A ");
        writeFloat(r, 2);
        writeString(" ");
        writeFloat(r, 2);
        writeString(" 0 0 1 ");
        writeFloat(rx, 2);
        writeString(" ");
        writeFloat(ry + rh - r, 2);
        writeString(" V ");
        writeFloat(ry + r, 2);
        writeString(" A ");
        writeFloat(r, 2);
        writeString(" ");
        writeFloat(r, 2);
        writeString(" 0 0 1 ");
        writeFloat(rx + r, 2);
        writeString(" ");
        writeFloat(ry, 2);
        writeString(" Z");
      } else {
        writeString("M ");
        writeFloat(rx, 2);
        writeString(" ");
        writeFloat(ry, 2);
        writeString(" H ");
        writeFloat(rx + rw, 2);
        writeString(" V ");
        writeFloat(ry + rh, 2);
        writeString(" H ");
        writeFloat(rx, 2);
        writeString(" Z");
      }
      writeSlotFillAttr(slot, i, seq);
      writeString('" stroke="');
      if (hasStroke) writeColorRgb(slot.strokeColor, "rgb(0,0,0)");
      else writeString("none");
      if (hasStroke) {
        writeString('" stroke-width="');
        writeFloat(strokeW, 2);
        if (dashArray != "none") {
          writeString('" stroke-dasharray="');
          writeString(dashArray);
        }
      }
      writeString('"/>');
    } else if (kind == GRAPHIC_LINE) {
      let offset = slot.pointsOffset;
      let ptCount = slot.pointsCount;
      let aSize = slot.arrowSize > 0.0 ? slot.arrowSize : 3.0;
      if (ptCount == 2) {
        writeString('<line x1="');
        writeFloat(getPointX(offset), 2);
        writeString('" y1="');
        writeFloat(-getPointY(offset), 2);
        writeString('" x2="');
        writeFloat(getPointX(offset + 1), 2);
        writeString('" y2="');
        writeFloat(-getPointY(offset + 1), 2);
        writeString('" fill="none" stroke="');
        if (hasStroke) writeColorRgb(slot.strokeColor, "rgb(0,0,0)");
        else writeString("none");
        if (hasStroke) {
          writeString('" stroke-width="');
          writeFloat(strokeW, 2);
          if (dashArray != "none") {
            writeString('" stroke-dasharray="');
            writeString(dashArray);
          }
        }
        if (aSize > 0.0) {
          if (slot.arrowStart != ARROW_NONE) {
            writeString('" marker-start="url(#ms-mks-');
            writeInt(seq);
            writeString("-");
            writeInt(i);
            writeString(")");
          }
          if (slot.arrowEnd != ARROW_NONE) {
            writeString('" marker-end="url(#ms-mke-');
            writeInt(seq);
            writeString("-");
            writeInt(i);
            writeString(")");
          }
        }
        writeString('"/>');
      } else if (ptCount > 2) {
        if (slot.smooth == SMOOTH_BEZIER) {
          writeString('<path d="M ');
          writeFloat(getPointX(offset), 2);
          writeString(" ");
          writeFloat(-getPointY(offset), 2);
          let m0x = (getPointX(offset) + getPointX(offset + 1)) * 0.5;
          let m0y = (-getPointY(offset) - getPointY(offset + 1)) * 0.5;
          writeString(" L ");
          writeFloat(m0x, 2);
          writeString(" ");
          writeFloat(m0y, 2);
          for (let p = 1; p < ptCount - 1; ++p) {
            let cpx = getPointX(offset + p);
            let cpy = -getPointY(offset + p);
            let ex = p == ptCount - 2 ? getPointX(offset + p + 1) : (cpx + getPointX(offset + p + 1)) * 0.5;
            let ey = p == ptCount - 2 ? -getPointY(offset + p + 1) : (cpy - getPointY(offset + p + 1)) * 0.5;
            writeString(" Q ");
            writeFloat(cpx, 2);
            writeString(" ");
            writeFloat(cpy, 2);
            writeString(" ");
            writeFloat(ex, 2);
            writeString(" ");
            writeFloat(ey, 2);
          }
          writeString('" fill="none" stroke="');
        } else {
          writeString('<polyline points="');
          for (let p = 0; p < ptCount; ++p) {
            if (p > 0) writeString(" ");
            writeFloat(getPointX(offset + p), 2);
            writeString(",");
            writeFloat(-getPointY(offset + p), 2);
          }
          writeString('" fill="none" stroke="');
        }
        if (hasStroke) writeColorRgb(slot.strokeColor, "rgb(0,0,0)");
        else writeString("none");
        if (hasStroke) {
          writeString('" stroke-width="');
          writeFloat(strokeW, 2);
          if (dashArray != "none") {
            writeString('" stroke-dasharray="');
            writeString(dashArray);
          }
        }
        if (aSize > 0.0) {
          if (slot.arrowStart != ARROW_NONE) {
            writeString('" marker-start="url(#ms-mks-');
            writeInt(seq);
            writeString("-");
            writeInt(i);
            writeString(")");
          }
          if (slot.arrowEnd != ARROW_NONE) {
            writeString('" marker-end="url(#ms-mke-');
            writeInt(seq);
            writeString("-");
            writeInt(i);
            writeString(")");
          }
        }
        writeString('"/>');
      }
    } else if (kind == GRAPHIC_POLYGON) {
      let offset = slot.pointsOffset;
      let ptCount = slot.pointsCount;
      if (ptCount >= 3) {
        if (slot.smooth == SMOOTH_BEZIER) {
          let x0 = getPointX(offset);
          let y0 = -getPointY(offset);
          let x1 = getPointX(offset + 1);
          let y1 = -getPointY(offset + 1);
          writeString('<path d="M ');
          writeFloat((x0 + x1) * 0.5, 2);
          writeString(" ");
          writeFloat((y0 + y1) * 0.5, 2);
          for (let p = 1; p <= ptCount; ++p) {
            let currIdx = p % ptCount;
            let nextIdx = (p + 1) % ptCount;
            let cpx = getPointX(offset + currIdx);
            let cpy = -getPointY(offset + currIdx);
            let nx = getPointX(offset + nextIdx);
            let ny = -getPointY(offset + nextIdx);
            writeString(" Q ");
            writeFloat(cpx, 2);
            writeString(" ");
            writeFloat(cpy, 2);
            writeString(" ");
            writeFloat((cpx + nx) * 0.5, 2);
            writeString(" ");
            writeFloat((cpy + ny) * 0.5, 2);
          }
          writeString(" Z");
        } else {
          writeString('<polygon points="');
          for (let p = 0; p < ptCount; ++p) {
            if (p > 0) writeString(" ");
            writeFloat(getPointX(offset + p), 2);
            writeString(",");
            writeFloat(-getPointY(offset + p), 2);
          }
        }
        writeSlotFillAttr(slot, i, seq);
        writeString('" stroke="');
        if (hasStroke) writeColorRgb(slot.strokeColor, "rgb(0,0,0)");
        else writeString("none");
        if (hasStroke) {
          writeString('" stroke-width="');
          writeFloat(strokeW, 2);
          if (dashArray != "none") {
            writeString('" stroke-dasharray="');
            writeString(dashArray);
          }
        }
        writeString('"/>');
      }
    } else if (kind == GRAPHIC_ELLIPSE) {
      let x1 = slot.x1;
      let y1 = -slot.y1;
      let x2 = slot.x2;
      let y2 = -slot.y2;
      let ew = Math.abs(x2 - x1);
      let eh = Math.abs(y2 - y1);
      let rx = ew / 2.0;
      let ry = eh / 2.0;
      let cx = Math.min(x1, x2) + rx;
      let cy = Math.min(y1, y2) + ry;
      let deltaAngle = slot.endAngle - slot.startAngle;

      if (Math.abs(deltaAngle) < 360.0 && Math.abs(deltaAngle) > 1e-6) {
        let radStart = (slot.startAngle * Math.PI) / 180.0;
        let radEnd = (slot.endAngle * Math.PI) / 180.0;
        let xStart = cx + rx * Math.cos(radStart);
        let yStart = cy - ry * Math.sin(radStart);
        let xEnd = cx + rx * Math.cos(radEnd);
        let yEnd = cy - ry * Math.sin(radEnd);
        let largeArc: i32 = Math.abs(deltaAngle) > 180.0 ? 1 : 0;
        let sweep: i32 = deltaAngle >= 0.0 ? 0 : 1;

        const effectiveClosure: u8 =
          slot.closure == CLOSURE_AUTOMATIC
            ? slot.fillPattern != FILL_NONE
              ? CLOSURE_RADIAL
              : CLOSURE_NONE
            : slot.closure;

        writeString('<path d="M ');
        if (effectiveClosure == CLOSURE_RADIAL) {
          writeFloat(cx, 2);
          writeByte(32);
          writeFloat(cy, 2);
          writeString(" L ");
        }
        writeFloat(xStart, 2);
        writeByte(32);
        writeFloat(yStart, 2);
        writeString(" A ");
        writeFloat(rx, 2);
        writeByte(32);
        writeFloat(ry, 2);
        writeString(" 0 ");
        writeInt(largeArc);
        writeByte(32);
        writeInt(sweep);
        writeByte(32);
        writeFloat(xEnd, 2);
        writeByte(32);
        writeFloat(yEnd, 2);
        if (effectiveClosure == CLOSURE_RADIAL || effectiveClosure == CLOSURE_CHORD) {
          writeString(" Z");
        }
        writeSlotFillAttr(slot, i, seq);
        writeString('" stroke="');
        if (hasStroke) writeColorRgb(slot.strokeColor, "rgb(0,0,0)");
        else writeString("none");
        if (hasStroke) {
          writeString('" stroke-width="');
          writeFloat(strokeW, 2);
          if (dashArray != "none") {
            writeString('" stroke-dasharray="');
            writeString(dashArray);
          }
        }
        writeString('"/>');
      } else {
        writeString('<ellipse cx="');
        writeFloat(cx, 2);
        writeString('" cy="');
        writeFloat(cy, 2);
        writeString('" rx="');
        writeFloat(rx, 2);
        writeString('" ry="');
        writeFloat(ry, 2);
        writeSlotFillAttr(slot, i, seq);
        writeString('" stroke="');
        if (hasStroke) writeColorRgb(slot.strokeColor, "rgb(0,0,0)");
        else writeString("none");
        if (hasStroke) {
          writeString('" stroke-width="');
          writeFloat(strokeW, 2);
          if (dashArray != "none") {
            writeString('" stroke-dasharray="');
            writeString(dashArray);
          }
        }
        writeString('"/>');
      }
    } else if (kind == GRAPHIC_TEXT && slot.poolTextLen > 0) {
      let x1 = slot.x1;
      let y1 = -slot.y1;
      let x2 = slot.x2;
      let y2 = -slot.y2;
      let bw = Math.abs(x2 - x1);
      let bh = Math.abs(y2 - y1);
      let bx = Math.min(x1, x2);
      let by = Math.min(y1, y2);
      let tx = bx + bw * 0.5;
      let anchor = "middle";
      if (slot.textAlignment == ALIGN_LEFT) {
        tx = bx;
        anchor = "start";
      } else if (slot.textAlignment == ALIGN_RIGHT) {
        tx = bx + bw;
        anchor = "end";
      }
      let ty = by + bh * 0.5;
      let expandedLen = computeExpandedPoolTextLen(slot.poolTextOffset, slot.poolTextLen);
      let charCount = Math.max(expandedLen as f64, 1.0);
      let maxByWidth = bw > 0.0 ? bw / (charCount * 0.6) : 12.0;
      let maxByHeight = bh > 0.0 ? bh : 12.0;
      let fSize = slot.fontSize > 0.0 ? slot.fontSize : Math.max(Math.min(maxByWidth, maxByHeight) * 0.9, 4.0);

      writeString('<text x="');
      writeFloat(tx, 2);
      writeString('" y="');
      writeFloat(ty, 2);
      writeString('" text-anchor="');
      writeString(anchor);
      writeString('" dominant-baseline="central" font-family="');
      if (slot.fontNamePoolLen > 0) {
        writeXmlEscapedPoolText(slot.fontNamePoolOffset, slot.fontNamePoolLen);
      } else {
        writeString("sans-serif");
      }
      writeString('" font-size="');
      writeFloat(fSize, 2);
      if ((slot.textStyleMask & TEXT_STYLE_ITALIC) != 0) {
        writeString('" font-style="italic');
      }
      if ((slot.textStyleMask & TEXT_STYLE_BOLD) != 0) {
        writeString('" font-weight="bold');
      }
      if ((slot.textStyleMask & TEXT_STYLE_UNDERLINE) != 0) {
        writeString('" text-decoration="underline');
      }
      writeString('" fill="');
      writeColorRgb(slot.strokeColor, "rgb(0,0,0)");
      writeString('">');
      writeXmlEscapedPoolTextWithMacros(slot.poolTextOffset, slot.poolTextLen);
      writeString("</text>");
    }

    writeString("</g>");
  }

  writeString("</g></g></svg>");
  writeByte(0);

  return AnnState.svgLen - 1;
}

export function annotation_renderIconSvg(classNodePtr: u32, startOffset: u32, size: f32): u32 {
  let count = annotation_scanIcon(classNodePtr, startOffset);
  if (count <= 0) return 0;
  return renderCurrentIconSvg(size);
}

export function annotation_renderAccumulatedIconSvg(size: f32): u32 {
  return renderCurrentIconSvg(size);
}
