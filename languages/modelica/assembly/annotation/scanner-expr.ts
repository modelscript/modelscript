// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { inputEncoding } from "../arena";
import { SourceTextView } from "../array";
import { SyntaxType } from "../types";
import {
  locIsNull,
  locOffset,
  locByteLen,
  locBytes,
  locMatches,
  locFindLastDescendant,
} from "../flattener";
import {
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
  LINE_SOLID,
  LINE_DASH,
  LINE_DOT,
  LINE_DASHDOT,
  LINE_DASHDOTDOT,
  SMOOTH_NONE,
  SMOOTH_BEZIER,
  ALIGN_LEFT,
  ALIGN_CENTER,
  ALIGN_RIGHT,
  ARROW_NONE,
  ARROW_OPEN,
  ARROW_FILLED,
  ARROW_HALF,
  BORDER_NONE,
  BORDER_RAISED,
  BORDER_SUNKEN,
  BORDER_ENGRAVED,
  CLOSURE_NONE,
  CLOSURE_CHORD,
  CLOSURE_RADIAL,
  CLOSURE_AUTOMATIC,
  TEXT_STYLE_BOLD,
  TEXT_STYLE_ITALIC,
  TEXT_STYLE_UNDERLINE,
  TEXT_POOL_CAP,
  AnnState,
  setPoolChar,
  isSpaceChar,
  isIdentStart,
  isIdentPart,
} from "./state";

let g_exprPos: u32 = 0;

@inline
function skipExprSpaces(text: SourceTextView, n: u32): void {
  while (g_exprPos < n && isSpaceChar(text.charAt(g_exprPos))) {
    g_exprPos++;
  }
}

function textSpanMatches(text: SourceTextView, start: u32, end: u32, target: string): bool {
  let tLen = target.length as u32;
  if (end - start != tLen) return false;
  for (let i: u32 = 0; i < tLen; ++i) {
    if (text.charAt(start + i) != target.charCodeAt(i)) return false;
  }
  return true;
}

function textSpanEndsWith(text: SourceTextView, start: u32, end: u32, suffix: string): bool {
  let sLen = suffix.length as u32;
  if (end - start < sLen) return false;
  let offset = end - sLen;
  for (let i: u32 = 0; i < sLen; ++i) {
    if (text.charAt(offset + i) != suffix.charCodeAt(i)) return false;
  }
  return true;
}

function parseExprPrimary(text: SourceTextView, n: u32): f64 {
  skipExprSpaces(text, n);
  if (g_exprPos >= n) {
    AnnState.bailOut = true;
    return 0.0;
  }
  let c = text.charAt(g_exprPos);

  // Parenthesized sub-expression: ( expr )
  if (c == 40) {
    g_exprPos++;
    let val = parseExprAddSub(text, n);
    if (AnnState.bailOut) return 0.0;
    skipExprSpaces(text, n);
    if (g_exprPos >= n || text.charAt(g_exprPos) != 41) {
      AnnState.bailOut = true;
      return 0.0;
    }
    g_exprPos++;
    return val;
  }

  // Constant or built-in math function: pi, Modelica.Constants.pi, sin(...), cos(...), etc.
  if (isIdentStart(c)) {
    let idStart = g_exprPos;
    while (g_exprPos < n && isIdentPart(text.charAt(g_exprPos))) {
      g_exprPos++;
    }
    let idEnd = g_exprPos;
    skipExprSpaces(text, n);
    if (g_exprPos < n && text.charAt(g_exprPos) == 40) {
      g_exprPos++;
      let arg = parseExprAddSub(text, n);
      if (AnnState.bailOut) return 0.0;
      skipExprSpaces(text, n);
      if (g_exprPos >= n || text.charAt(g_exprPos) != 41) {
        AnnState.bailOut = true;
        return 0.0;
      }
      g_exprPos++;
      if (textSpanMatches(text, idStart, idEnd, "cos") || textSpanEndsWith(text, idStart, idEnd, ".cos")) {
        return Math.cos(arg);
      }
      if (textSpanMatches(text, idStart, idEnd, "sin") || textSpanEndsWith(text, idStart, idEnd, ".sin")) {
        return Math.sin(arg);
      }
      if (textSpanMatches(text, idStart, idEnd, "tan") || textSpanEndsWith(text, idStart, idEnd, ".tan")) {
        return Math.tan(arg);
      }
      if (textSpanMatches(text, idStart, idEnd, "sqrt") || textSpanEndsWith(text, idStart, idEnd, ".sqrt")) {
        return arg >= 0.0 ? Math.sqrt(arg) : 0.0;
      }
      if (textSpanMatches(text, idStart, idEnd, "abs") || textSpanEndsWith(text, idStart, idEnd, ".abs")) {
        return Math.abs(arg);
      }
      AnnState.bailOut = true;
      return 0.0;
    }
    if (textSpanMatches(text, idStart, idEnd, "pi") || textSpanEndsWith(text, idStart, idEnd, ".pi")) {
      return 3.141592653589793;
    }
    AnnState.bailOut = true;
    return 0.0;
  }

  // Numeric literal
  let intPart: f64 = 0.0;
  let hasDigits = false;
  while (g_exprPos < n) {
    let d = text.charAt(g_exprPos);
    if (d >= 48 && d <= 57) {
      intPart = intPart * 10.0 + ((d - 48) as f64);
      hasDigits = true;
      g_exprPos++;
    } else {
      break;
    }
  }
  let fracPart: f64 = 0.0;
  let fracDiv: f64 = 1.0;
  if (g_exprPos < n && text.charAt(g_exprPos) == 46) {
    g_exprPos++;
    while (g_exprPos < n) {
      let d = text.charAt(g_exprPos);
      if (d >= 48 && d <= 57) {
        fracPart = fracPart * 10.0 + ((d - 48) as f64);
        fracDiv *= 10.0;
        hasDigits = true;
        g_exprPos++;
      } else {
        break;
      }
    }
  }
  if (!hasDigits) {
    AnnState.bailOut = true;
    return 0.0;
  }
  let expSign: i32 = 1;
  let expVal: i32 = 0;
  if (g_exprPos < n && (text.charAt(g_exprPos) == 101 || text.charAt(g_exprPos) == 69)) {
    g_exprPos++;
    if (g_exprPos < n) {
      let ec = text.charAt(g_exprPos);
      if (ec == 45) {
        expSign = -1;
        g_exprPos++;
      } else if (ec == 43) {
        g_exprPos++;
      }
    }
    let hasExpDigits = false;
    while (g_exprPos < n) {
      let ec = text.charAt(g_exprPos);
      if (ec >= 48 && ec <= 57) {
        expVal = expVal * 10 + ((ec - 48) as i32);
        hasExpDigits = true;
        g_exprPos++;
      } else {
        break;
      }
    }
    if (!hasExpDigits) {
      AnnState.bailOut = true;
      return 0.0;
    }
  }
  let val = intPart + (fracDiv > 1.0 ? fracPart / fracDiv : 0.0);
  if (expVal != 0) {
    val *= Math.pow(10.0, (expSign * expVal) as f64);
  }
  return val;
}

function parseExprPower(text: SourceTextView, n: u32): f64 {
  let base = parseExprPrimary(text, n);
  if (AnnState.bailOut) return 0.0;
  skipExprSpaces(text, n);
  if (g_exprPos < n && text.charAt(g_exprPos) == 94) {
    g_exprPos++;
    let exp = parseExprUnary(text, n);
    if (AnnState.bailOut) return 0.0;
    return Math.pow(base, exp);
  }
  return base;
}

function parseExprUnary(text: SourceTextView, n: u32): f64 {
  skipExprSpaces(text, n);
  if (g_exprPos >= n) {
    AnnState.bailOut = true;
    return 0.0;
  }
  let c = text.charAt(g_exprPos);
  if (c == 45) {
    g_exprPos++;
    return -parseExprUnary(text, n);
  }
  if (c == 43) {
    g_exprPos++;
    return parseExprUnary(text, n);
  }
  return parseExprPower(text, n);
}

function parseExprMulDiv(text: SourceTextView, n: u32): f64 {
  let left = parseExprUnary(text, n);
  if (AnnState.bailOut) return 0.0;
  while (g_exprPos < n) {
    skipExprSpaces(text, n);
    if (g_exprPos >= n) break;
    let op = text.charAt(g_exprPos);
    if (op == 42 || op == 47) {
      g_exprPos++;
      let right = parseExprUnary(text, n);
      if (AnnState.bailOut) return 0.0;
      if (op == 42) {
        left *= right;
      } else if (right != 0.0) {
        left /= right;
      } else {
        AnnState.bailOut = true;
        return 0.0;
      }
    } else {
      break;
    }
  }
  return left;
}

function parseExprAddSub(text: SourceTextView, n: u32): f64 {
  let left = parseExprMulDiv(text, n);
  if (AnnState.bailOut) return 0.0;
  while (g_exprPos < n) {
    skipExprSpaces(text, n);
    if (g_exprPos >= n) break;
    let op = text.charAt(g_exprPos);
    if (op == 43 || op == 45) {
      g_exprPos++;
      let right = parseExprMulDiv(text, n);
      if (AnnState.bailOut) return 0.0;
      if (op == 43) left += right;
      else left -= right;
    } else {
      break;
    }
  }
  return left;
}

export function parseNumberStrict(loc: u64): f64 {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return 0.0;
  }
  let src = locBytes(loc);
  let byteLen = locByteLen(loc);
  if (src == 0 || byteLen == 0) {
    AnnState.bailOut = true;
    return 0.0;
  }
  let text = SourceTextView.at(src, byteLen, inputEncoding == 1 || inputEncoding == 2);
  let n = text.charCount;
  g_exprPos = 0;
  let val = parseExprAddSub(text, n);
  if (AnnState.bailOut) return 0.0;
  skipExprSpaces(text, n);
  if (g_exprPos < n) {
    AnnState.bailOut = true;
    return 0.0;
  }
  return val;
}

export let g_parsedPoolOff: u32 = 0;
export let g_parsedPoolLen: u32 = 0;
export let g_parsedSrcOff: u32 = 0;
export let g_parsedSrcLen: u32 = 0;

export function parseStringLiteralToPool(loc: u64): bool {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return false;
  }
  let src = locBytes(loc);
  let byteLen = locByteLen(loc);
  if (src == 0 || byteLen == 0) {
    AnnState.bailOut = true;
    return false;
  }
  let text = SourceTextView.at(src, byteLen, inputEncoding == 1 || inputEncoding == 2);
  let n = text.charCount;
  let start: u32 = 0;
  while (start < n && isSpaceChar(text.charAt(start))) start++;
  let end: u32 = n;
  while (end > start && isSpaceChar(text.charAt(end - 1))) end--;

  if (end - start < 2 || text.charAt(start) != 34 || text.charAt(end - 1) != 34) {
    AnnState.bailOut = true;
    return false;
  }

  let poolStart = AnnState.textPoolLen;
  let i = start + 1;
  let innerEnd = end - 1;
  while (i < innerEnd) {
    let c = text.charAt(i);
    if (c == 34) {
      // Unescaped quote inside expression -> e.g. "a" + "b" string concatenation
      AnnState.textPoolLen = poolStart;
      AnnState.bailOut = true;
      return false;
    }
    if (c == 92) {
      // Backslash escape
      i++;
      if (i >= innerEnd) {
        AnnState.textPoolLen = poolStart;
        AnnState.bailOut = true;
        return false;
      }
      let esc = text.charAt(i);
      if (esc == 110) c = 10;
      else if (esc == 114) c = 13;
      else if (esc == 116) c = 9;
      else c = esc;
    }
    if (AnnState.textPoolLen >= TEXT_POOL_CAP) {
      AnnState.textPoolLen = poolStart;
      AnnState.bailOut = true;
      return false;
    }
    setPoolChar(AnnState.textPoolLen++, c as u16);
    i++;
  }

  g_parsedPoolOff = poolStart;
  g_parsedPoolLen = AnnState.textPoolLen - poolStart;
  g_parsedSrcOff = locOffset(loc) + start + 1;
  g_parsedSrcLen = innerEnd - (start + 1);
  return true;
}


export function parseFillPattern(loc: u64): u8 {
  if (locIsNull(loc)) return FILL_NONE;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "None")) return FILL_NONE;
  if (locMatches(target, "Solid")) return FILL_SOLID;
  if (locMatches(target, "Horizontal")) return FILL_HORIZONTAL;
  if (locMatches(target, "Vertical")) return FILL_VERTICAL;
  if (locMatches(target, "Cross")) return FILL_CROSS;
  if (locMatches(target, "Forward")) return FILL_FORWARD;
  if (locMatches(target, "Backward")) return FILL_BACKWARD;
  if (locMatches(target, "CrossDiag")) return FILL_CROSSDIAG;
  if (locMatches(target, "HorizontalCylinder")) return FILL_HORIZ_CYLINDER;
  if (locMatches(target, "VerticalCylinder")) return FILL_VERT_CYLINDER;
  if (locMatches(target, "Sphere")) return FILL_SPHERE;
  AnnState.bailOut = true;
  return FILL_NONE;
}

export function parseLinePattern(loc: u64): u8 {
  if (locIsNull(loc)) return LINE_SOLID;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "None")) return LINE_NONE;
  if (locMatches(target, "Solid")) return LINE_SOLID;
  if (locMatches(target, "Dash")) return LINE_DASH;
  if (locMatches(target, "Dot")) return LINE_DOT;
  if (locMatches(target, "DashDot")) return LINE_DASHDOT;
  if (locMatches(target, "DashDotDot")) return LINE_DASHDOTDOT;
  AnnState.bailOut = true;
  return LINE_SOLID;
}

export function parseSmooth(loc: u64): u8 {
  if (locIsNull(loc)) return SMOOTH_NONE;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "None")) return SMOOTH_NONE;
  if (locMatches(target, "Bezier")) return SMOOTH_BEZIER;
  AnnState.bailOut = true;
  return SMOOTH_NONE;
}

export function parseTextAlignment(loc: u64): u8 {
  if (locIsNull(loc)) return ALIGN_CENTER;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "Left")) return ALIGN_LEFT;
  if (locMatches(target, "Center")) return ALIGN_CENTER;
  if (locMatches(target, "Right")) return ALIGN_RIGHT;
  AnnState.bailOut = true;
  return ALIGN_CENTER;
}

export function parseBorderPattern(loc: u64): u8 {
  if (locIsNull(loc)) return BORDER_NONE;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "None")) return BORDER_NONE;
  if (locMatches(target, "Raised")) return BORDER_RAISED;
  if (locMatches(target, "Sunken")) return BORDER_SUNKEN;
  if (locMatches(target, "Engraved")) return BORDER_ENGRAVED;
  AnnState.bailOut = true;
  return BORDER_NONE;
}

export function parseEllipseClosure(loc: u64): u8 {
  if (locIsNull(loc)) return CLOSURE_NONE;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "None")) return CLOSURE_NONE;
  if (locMatches(target, "Chord")) return CLOSURE_CHORD;
  if (locMatches(target, "Radial")) return CLOSURE_RADIAL;
  if (locMatches(target, "Automatic")) return CLOSURE_AUTOMATIC;
  AnnState.bailOut = true;
  return CLOSURE_NONE;
}

export function parseTextStyleItem(loc: u64): u8 {
  if (locIsNull(loc)) return 0;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "Bold")) return TEXT_STYLE_BOLD;
  if (locMatches(target, "Italic")) return TEXT_STYLE_ITALIC;
  if (locMatches(target, "Underline")) return TEXT_STYLE_UNDERLINE;
  AnnState.bailOut = true;
  return 0;
}


export function parseArrow(loc: u64): u8 {
  if (locIsNull(loc)) return ARROW_NONE;
  let lastId = locFindLastDescendant(loc, SyntaxType.IDENTIFIER);
  let target = !locIsNull(lastId) ? lastId : loc;
  if (locMatches(target, "None")) return ARROW_NONE;
  if (locMatches(target, "Open")) return ARROW_OPEN;
  if (locMatches(target, "Filled")) return ARROW_FILLED;
  if (locMatches(target, "Half")) return ARROW_HALF;
  AnnState.bailOut = true;
  return ARROW_NONE;
}

