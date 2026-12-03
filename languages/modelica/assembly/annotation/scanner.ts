// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  getNodeType,
  getNodePadding,
  inputEncoding,
} from "../arena";
import { SourceTextView } from "../array";
import { SyntaxType } from "../types";
import {
  locMake,
  locIsNull,
  locLen,
  locByteLen,
  locType,
  locBytes,
  locStartsWith,
  locFirstChild,
  locNextSibling,
  locMatches,
  locFindChild,
  locFindDescendant,
} from "../flattener";
import {
  GRAPHIC_NONE,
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
  MAX_GRAPHICS,
  MAX_POINTS,
  TEXT_POOL_CAP,
  ARRAY_MODE_POINT_XY,
  ARRAY_MODE_EXTENT_POINTS,
  ARRAY_MODE_POINT_LIST,
  ARRAY_MODE_COLOR_RGB,
  ARRAY_MODE_GRAPHIC_ITEMS,
  ARRAY_MODE_ARROWS,
  ARRAY_MODE_TEXT_STYLES,
  MOD_MODE_FIND_ICON,
  MOD_MODE_ICON_PROPS,
  MOD_MODE_COORDSYS_PROPS,
  MOD_MODE_FIND_PLACEMENT,
  MOD_MODE_PLACEMENT_PROPS,
  MOD_MODE_TRANS_PROPS,
  MOD_MODE_ICON_TRANS_PROPS,
  MOD_MODE_FIND_CONNECT_LINE,
  MOD_MODE_CONNECT_LINE_PROPS,
  AnnState,
  ensureAnnotationArena,
  getSlot,
  setPointX,
  setPointY,
  setPoolChar,
  isSpaceChar,
  isIdentStart,
  isIdentPart,
} from "./state";

import {
  g_parsedPoolOff,
  g_parsedPoolLen,
  g_parsedSrcOff,
  g_parsedSrcLen,
  parseNumberStrict,
  parseStringLiteralToPool,
  parseFillPattern,
  parseLinePattern,
  parseSmooth,
  parseTextAlignment,
  parseBorderPattern,
  parseEllipseClosure,
  parseTextStyleItem,
  parseArrow,
} from "./scanner-expr";

function visitArrayElements(loc: u64, mode: i32, slotIdx: i32): void {
  if (locIsNull(loc) || AnnState.bailOut) return;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && !AnnState.bailOut) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.EXPRESSION) {
        if (mode == ARRAY_MODE_POINT_XY) {
          if (AnnState.ptCoordIdx == 0) {
            AnnState.tmpX1 = parseNumberStrict(ch);
            AnnState.ptCoordIdx = 1;
          } else if (AnnState.ptCoordIdx == 1) {
            AnnState.tmpY1 = parseNumberStrict(ch);
            AnnState.ptCoordIdx = 2;
          } else {
            AnnState.bailOut = true;
          }
        } else if (mode == ARRAY_MODE_EXTENT_POINTS) {
          if (AnnState.extPtIdx == 0) {
            if (parsePointPairIntoScratch(ch)) {
              AnnState.extX1 = AnnState.tmpX1;
              AnnState.extY1 = AnnState.tmpY1;
              AnnState.extPtIdx = 1;
            }
          } else if (AnnState.extPtIdx == 1) {
            if (parsePointPairIntoScratch(ch)) {
              AnnState.extX2 = AnnState.tmpX1;
              AnnState.extY2 = AnnState.tmpY1;
              AnnState.extPtIdx = 2;
            }
          } else {
            AnnState.bailOut = true;
          }
        } else if (mode == ARRAY_MODE_POINT_LIST) {
          if (parsePointPairIntoScratch(ch)) {
            if (AnnState.totalPoints < MAX_POINTS) {
              setPointX(AnnState.totalPoints, AnnState.tmpX1);
              setPointY(AnnState.totalPoints, AnnState.tmpY1);
              AnnState.totalPoints++;
              getSlot(slotIdx).pointsCount++;
            } else {
              AnnState.bailOut = true;
            }
          }
        } else if (mode == ARRAY_MODE_COLOR_RGB) {
          let val = Math.round(parseNumberStrict(ch)) as i32;
          if (!AnnState.bailOut) {
            if (AnnState.colIdx == 0) AnnState.colR = val;
            else if (AnnState.colIdx == 1) AnnState.colG = val;
            else if (AnnState.colIdx == 2) AnnState.colB = val;
            else AnnState.bailOut = true;
            AnnState.colIdx++;
          }
        } else if (mode == ARRAY_MODE_GRAPHIC_ITEMS) {
          parseGraphicItem(ch);
        } else if (mode == ARRAY_MODE_ARROWS) {
          let arrVal = parseArrow(ch);
          if (!AnnState.bailOut) {
            if (AnnState.arrowIdx == 0) getSlot(slotIdx).arrowStart = arrVal;
            else if (AnnState.arrowIdx == 1) getSlot(slotIdx).arrowEnd = arrVal;
            else AnnState.bailOut = true;
            AnnState.arrowIdx++;
          }
        } else if (mode == ARRAY_MODE_TEXT_STYLES) {
          let stMask = parseTextStyleItem(ch);
          if (!AnnState.bailOut) {
            getSlot(slotIdx).textStyleMask |= stMask;
          }
        }
      } else {
        visitArrayElements(ch, mode, slotIdx);
      }
    }
    ch = locNextSibling(ch);
  }
}

function visitMatrixRowLists(loc: u64, mode: i32, slotIdx: i32): void {
  if (locIsNull(loc) || AnnState.bailOut) return;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && !AnnState.bailOut) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.EXPRESSION_LIST) {
        if (mode == ARRAY_MODE_EXTENT_POINTS) {
          if (AnnState.extPtIdx == 0) {
            if (parsePointPairIntoScratch(ch)) {
              AnnState.extX1 = AnnState.tmpX1;
              AnnState.extY1 = AnnState.tmpY1;
              AnnState.extPtIdx = 1;
            }
          } else if (AnnState.extPtIdx == 1) {
            if (parsePointPairIntoScratch(ch)) {
              AnnState.extX2 = AnnState.tmpX1;
              AnnState.extY2 = AnnState.tmpY1;
              AnnState.extPtIdx = 2;
            }
          } else {
            AnnState.bailOut = true;
          }
        } else if (mode == ARRAY_MODE_POINT_LIST) {
          if (parsePointPairIntoScratch(ch)) {
            if (AnnState.totalPoints < MAX_POINTS) {
              setPointX(AnnState.totalPoints, AnnState.tmpX1);
              setPointY(AnnState.totalPoints, AnnState.tmpY1);
              AnnState.totalPoints++;
              getSlot(slotIdx).pointsCount++;
            } else {
              AnnState.bailOut = true;
            }
          }
        }
      } else {
        visitMatrixRowLists(ch, mode, slotIdx);
      }
    }
    ch = locNextSibling(ch);
  }
}

function parsePointPairIntoScratch(loc: u64): bool {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return false;
  }
  let arrArgs: u64 = 0;
  let t = locType(loc);
  if (t == SyntaxType.ARRAY_ARGUMENTS || t == SyntaxType.EXPRESSION_LIST) {
    arrArgs = loc;
  } else {
    arrArgs = locFindDescendant(loc, SyntaxType.ARRAY_ARGUMENTS);
    if (locIsNull(arrArgs)) {
      arrArgs = locFindDescendant(loc, SyntaxType.EXPRESSION_LIST);
    }
  }
  if (locIsNull(arrArgs)) {
    AnnState.bailOut = true;
    return false;
  }
  AnnState.ptCoordIdx = 0;
  visitArrayElements(arrArgs, ARRAY_MODE_POINT_XY, 0);
  if (AnnState.ptCoordIdx != 2 || AnnState.bailOut) {
    AnnState.bailOut = true;
    return false;
  }
  return true;
}

function parseExtentToScratch(loc: u64): bool {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return false;
  }
  let arrArgs = locType(loc) == SyntaxType.ARRAY_ARGUMENTS ? loc : locFindDescendant(loc, SyntaxType.ARRAY_ARGUMENTS);
  AnnState.extPtIdx = 0;
  if (!locIsNull(arrArgs)) {
    visitArrayElements(arrArgs, ARRAY_MODE_EXTENT_POINTS, 0);
  } else if (!locIsNull(locFindDescendant(loc, SyntaxType.EXPRESSION_LIST))) {
    visitMatrixRowLists(loc, ARRAY_MODE_EXTENT_POINTS, 0);
  } else {
    AnnState.bailOut = true;
    return false;
  }
  if (AnnState.extPtIdx != 2 || AnnState.bailOut) {
    AnnState.bailOut = true;
    return false;
  }
  return true;
}

function parsePoints(loc: u64, slotIdx: i32): void {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return;
  }
  let slot = getSlot(slotIdx);
  slot.pointsOffset = AnnState.totalPoints;
  slot.pointsCount = 0;

  let arrArgs = locType(loc) == SyntaxType.ARRAY_ARGUMENTS ? loc : locFindDescendant(loc, SyntaxType.ARRAY_ARGUMENTS);
  if (!locIsNull(arrArgs)) {
    visitArrayElements(arrArgs, ARRAY_MODE_POINT_LIST, slotIdx);
  } else if (!locIsNull(locFindDescendant(loc, SyntaxType.EXPRESSION_LIST))) {
    visitMatrixRowLists(loc, ARRAY_MODE_POINT_LIST, slotIdx);
  }
}

function parseColor(loc: u64): i32 {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return -1;
  }
  let arrArgs = locType(loc) == SyntaxType.ARRAY_ARGUMENTS ? loc : locFindDescendant(loc, SyntaxType.ARRAY_ARGUMENTS);
  if (locIsNull(arrArgs)) {
    arrArgs = locType(loc) == SyntaxType.EXPRESSION_LIST ? loc : locFindDescendant(loc, SyntaxType.EXPRESSION_LIST);
  }
  if (locIsNull(arrArgs)) {
    AnnState.bailOut = true;
    return -1;
  }
  AnnState.colIdx = 0;
  visitArrayElements(arrArgs, ARRAY_MODE_COLOR_RGB, 0);
  if (AnnState.colIdx == 3 && !AnnState.bailOut) {
    return ((AnnState.colR & 0xff) << 16) | ((AnnState.colG & 0xff) << 8) | (AnnState.colB & 0xff);
  }
  AnnState.bailOut = true;
  return -1;
}

function parseTextStyles(loc: u64, slotIdx: i32): void {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return;
  }
  getSlot(slotIdx).textStyleMask = 0;
  let arrArgs = locType(loc) == SyntaxType.ARRAY_ARGUMENTS ? loc : locFindDescendant(loc, SyntaxType.ARRAY_ARGUMENTS);
  if (locIsNull(arrArgs)) {
    return;
  }
  visitArrayElements(arrArgs, ARRAY_MODE_TEXT_STYLES, slotIdx);
}

function parseArrows(loc: u64, slotIdx: i32): void {
  if (locIsNull(loc)) {
    AnnState.bailOut = true;
    return;
  }
  let arrArgs = locType(loc) == SyntaxType.ARRAY_ARGUMENTS ? loc : locFindDescendant(loc, SyntaxType.ARRAY_ARGUMENTS);
  if (locIsNull(arrArgs)) {
    AnnState.bailOut = true;
    return;
  }
  AnnState.arrowIdx = 0;
  visitArrayElements(arrArgs, ARRAY_MODE_ARROWS, slotIdx);
  if (AnnState.arrowIdx != 2) {
    AnnState.bailOut = true;
  }
}

// ── Graphic Item Evaluator ──────────────────────────────────────────────────

function applyGraphicProp(ident: u64, argVal: u64, slotIdx: i32): void {
  if (locIsNull(ident) || locIsNull(argVal)) {
    AnnState.bailOut = true;
    return;
  }

  let slot = getSlot(slotIdx);
  if (locMatches(ident, "extent")) {
    if (parseExtentToScratch(argVal)) {
      slot.x1 = AnnState.extX1;
      slot.y1 = AnnState.extY1;
      slot.x2 = AnnState.extX2;
      slot.y2 = AnnState.extY2;
    }
  } else if (locMatches(ident, "points")) {
    parsePoints(argVal, slotIdx);
  } else if (locMatches(ident, "lineColor") || locMatches(ident, "color") || locMatches(ident, "textColor")) {
    slot.strokeColor = parseColor(argVal);
  } else if (locMatches(ident, "fillColor")) {
    slot.fillColor = parseColor(argVal);
  } else if (locMatches(ident, "fillPattern")) {
    slot.fillPattern = parseFillPattern(argVal);
  } else if (locMatches(ident, "linePattern") || locMatches(ident, "pattern")) {
    slot.linePattern = parseLinePattern(argVal);
  } else if (locMatches(ident, "lineThickness") || locMatches(ident, "thickness")) {
    slot.thickness = parseNumberStrict(argVal);
  } else if (locMatches(ident, "radius") || locMatches(ident, "cornerRadius")) {
    slot.radius = parseNumberStrict(argVal);
  } else if (locMatches(ident, "smooth")) {
    slot.smooth = parseSmooth(argVal);
  } else if (locMatches(ident, "origin")) {
    if (parsePointPairIntoScratch(argVal)) {
      slot.originX = AnnState.tmpX1;
      slot.originY = AnnState.tmpY1;
    }
  } else if (locMatches(ident, "rotation")) {
    slot.rotation = parseNumberStrict(argVal);
  } else if (locMatches(ident, "visible")) {
    if (locMatches(argVal, "true")) {
      slot.visible = 1;
    } else if (locMatches(argVal, "false")) {
      slot.visible = 0;
    } else {
      AnnState.bailOut = true;
    }
  } else if (locMatches(ident, "textString") || locMatches(ident, "string")) {
    if (parseStringLiteralToPool(argVal)) {
      slot.textOffset = g_parsedSrcOff;
      slot.textLen = g_parsedSrcLen;
      slot.poolTextOffset = g_parsedPoolOff;
      slot.poolTextLen = g_parsedPoolLen;
    }
  } else if (locMatches(ident, "fontName")) {
    if (parseStringLiteralToPool(argVal)) {
      slot.fontNamePoolOffset = g_parsedPoolOff;
      slot.fontNamePoolLen = g_parsedPoolLen;
    }
  } else if (locMatches(ident, "textStyle")) {
    parseTextStyles(argVal, slotIdx);
  } else if (locMatches(ident, "fontSize")) {
    slot.fontSize = parseNumberStrict(argVal);
  } else if (locMatches(ident, "horizontalAlignment")) {
    slot.textAlignment = parseTextAlignment(argVal);
  } else if (locMatches(ident, "borderPattern")) {
    slot.borderPattern = parseBorderPattern(argVal);
  } else if (locMatches(ident, "startAngle")) {
    slot.startAngle = parseNumberStrict(argVal);
  } else if (locMatches(ident, "endAngle")) {
    slot.endAngle = parseNumberStrict(argVal);
    slot.hasEndAngle = 1;
  } else if (locMatches(ident, "closure")) {
    slot.closure = parseEllipseClosure(argVal);
  } else if (locMatches(ident, "arrow")) {
    parseArrows(argVal, slotIdx);
  } else if (locMatches(ident, "arrowSize")) {
    slot.arrowSize = parseNumberStrict(argVal);
  } else if (locMatches(ident, "fileName")) {
    if (parseStringLiteralToPool(argVal)) {
      slot.fileNamePoolOffset = g_parsedPoolOff;
      slot.fileNamePoolLen = g_parsedPoolLen;
    }
  } else if (locMatches(ident, "imageSource")) {
    if (parseStringLiteralToPool(argVal)) {
      slot.imageSourcePoolOffset = g_parsedPoolOff;
      slot.imageSourcePoolLen = g_parsedPoolLen;
    }
  } else if (locMatches(ident, "index")) {
    let _idx = parseNumberStrict(argVal);
  } else if (locStartsWith(ident, "__")) {
    // Ignore vendor-specific extensions on graphic items
  } else {
    AnnState.bailOut = true;
  }
}

function processPositionalGraphicArg(funcArg: u64, slotIdx: i32): void {
  let argVal = locFindDescendant(funcArg, SyntaxType.EXPRESSION);
  if (locIsNull(argVal)) argVal = funcArg;
  if (locIsNull(argVal)) {
    AnnState.bailOut = true;
    return;
  }

  let slot = getSlot(slotIdx);
  let kind = slot.kind;

  // 1. Optional leading boolean `visible`
  if (AnnState.posArgIdx == 0 && (locMatches(argVal, "true") || locMatches(argVal, "false"))) {
    slot.visible = locMatches(argVal, "true") ? 1 : 0;
    AnnState.posArgIdx = 1;
    return;
  }

  // 2. Primary geometry (`points` for Line/Polygon, `extent` for Rectangle/Ellipse/Text/Bitmap)
  if (AnnState.posArgIdx <= 1) {
    if (kind == GRAPHIC_LINE || kind == GRAPHIC_POLYGON) {
      parsePoints(argVal, slotIdx);
      AnnState.posArgIdx = 2;
      return;
    } else if (
      kind == GRAPHIC_RECTANGLE ||
      kind == GRAPHIC_ELLIPSE ||
      kind == GRAPHIC_TEXT ||
      kind == GRAPHIC_BITMAP
    ) {
      if (parseExtentToScratch(argVal)) {
        slot.x1 = AnnState.extX1;
        slot.y1 = AnnState.extY1;
        slot.x2 = AnnState.extX2;
        slot.y2 = AnnState.extY2;
      }
      AnnState.posArgIdx = 2;
      return;
    }
  }

  // 3. String literal (`textString` for Text, `fileName` for Bitmap) or positional RGB `color`/`lineColor`
  let strLit = locType(argVal) == SyntaxType.STRING_LITERAL ? argVal : locFindDescendant(argVal, SyntaxType.STRING_LITERAL);
  if (!locIsNull(strLit) && AnnState.posArgIdx == 2) {
    if (kind == GRAPHIC_TEXT && parseStringLiteralToPool(argVal)) {
      slot.textOffset = g_parsedSrcOff;
      slot.textLen = g_parsedSrcLen;
      slot.poolTextOffset = g_parsedPoolOff;
      slot.poolTextLen = g_parsedPoolLen;
      AnnState.posArgIdx = 3;
      return;
    } else if (kind == GRAPHIC_BITMAP && parseStringLiteralToPool(argVal)) {
      slot.fileNamePoolOffset = g_parsedPoolOff;
      slot.fileNamePoolLen = g_parsedPoolLen;
      AnnState.posArgIdx = 3;
      return;
    }
  } else if (
    AnnState.posArgIdx == 2 &&
    (kind == GRAPHIC_LINE || kind == GRAPHIC_POLYGON || kind == GRAPHIC_RECTANGLE || kind == GRAPHIC_ELLIPSE)
  ) {
    slot.strokeColor = parseColor(argVal);
    AnnState.posArgIdx = 3;
    return;
  }

  AnnState.bailOut = true;
}

function processNamedGraphicArg(namedArg: u64, slotIdx: i32): void {
  let ident = locFindChild(namedArg, SyntaxType.IDENTIFIER);
  if (locIsNull(ident)) ident = locFindDescendant(namedArg, SyntaxType.IDENTIFIER);
  let funcArg = locFindChild(namedArg, SyntaxType.FUNCTION_ARGUMENT);
  if (locIsNull(funcArg)) funcArg = locFindDescendant(namedArg, SyntaxType.FUNCTION_ARGUMENT);
  let argVal = !locIsNull(funcArg) ? locFindDescendant(funcArg, SyntaxType.EXPRESSION) : 0;
  if (locIsNull(argVal)) argVal = funcArg;

  applyGraphicProp(ident, argVal, slotIdx);
}

function visitCallArgs(loc: u64, slotIdx: i32): void {
  if (locIsNull(loc) || AnnState.bailOut) return;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && !AnnState.bailOut) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.NAMED_ARGUMENT) {
        processNamedGraphicArg(ch, slotIdx);
      } else if (t == SyntaxType.FUNCTION_ARGUMENT) {
        processPositionalGraphicArg(ch, slotIdx);
      } else {
        visitCallArgs(ch, slotIdx);
      }
    }
    ch = locNextSibling(ch);
  }
}

function initGraphicSlot(slotIdx: i32, kind: u8): void {
  let slot = getSlot(slotIdx);
  slot.kind = kind;
  slot.strokeColor = 0x000000;
  slot.fillColor = -1;
  slot.fillPattern = FILL_NONE;
  slot.linePattern = LINE_SOLID;
  slot.thickness = 0.25;
  slot.radius = 0.0;
  slot.smooth = SMOOTH_NONE;
  slot.visible = 1;
  slot.originX = 0.0;
  slot.originY = 0.0;
  slot.rotation = 0.0;
  slot.x1 = kind == GRAPHIC_ELLIPSE ? -100.0 : 0.0;
  slot.y1 = kind == GRAPHIC_ELLIPSE ? -100.0 : 0.0;
  slot.x2 = kind == GRAPHIC_ELLIPSE ? 100.0 : 0.0;
  slot.y2 = kind == GRAPHIC_ELLIPSE ? 100.0 : 0.0;
  slot.pointsOffset = 0;
  slot.pointsCount = 0;
  slot.textOffset = 0;
  slot.textLen = 0;
  slot.poolTextOffset = 0;
  slot.poolTextLen = 0;
  slot.fontNamePoolOffset = 0;
  slot.fontNamePoolLen = 0;
  slot.fileNamePoolOffset = 0;
  slot.fileNamePoolLen = 0;
  slot.imageSourcePoolOffset = 0;
  slot.imageSourcePoolLen = 0;
  slot.fontSize = 0.0;
  slot.arrowSize = 0.0;
  slot.startAngle = 0.0;
  slot.endAngle = 360.0;
  slot.textAlignment = ALIGN_CENTER;
  slot.arrowStart = ARROW_NONE;
  slot.arrowEnd = ARROW_NONE;
  slot.borderPattern = BORDER_NONE;
  slot.closure = CLOSURE_AUTOMATIC;
  slot.textStyleMask = 0;
  slot.hasEndAngle = 0;
}

function parseGraphicItem(exprLoc: u64): void {
  if (locIsNull(exprLoc) || AnnState.bailOut) return;
  if (AnnState.graphicCount >= MAX_GRAPHICS) {
    AnnState.bailOut = true;
    return;
  }

  let primaryLoc = locType(exprLoc) == SyntaxType.PRIMARY ? exprLoc : locFindDescendant(exprLoc, SyntaxType.PRIMARY);
  if (locIsNull(primaryLoc)) {
    AnnState.bailOut = true;
    return;
  }

  let compRef = locFindDescendant(primaryLoc, SyntaxType.COMPONENT_REFERENCE);
  let callArgs = locFindDescendant(primaryLoc, SyntaxType.FUNCTION_CALL_ARGS);
  if (locIsNull(compRef) || locIsNull(callArgs)) {
    AnnState.bailOut = true;
    return;
  }

  let kind: u8 = GRAPHIC_NONE;
  if (locMatches(compRef, "Rectangle")) kind = GRAPHIC_RECTANGLE;
  else if (locMatches(compRef, "Polygon")) kind = GRAPHIC_POLYGON;
  else if (locMatches(compRef, "Line")) kind = GRAPHIC_LINE;
  else if (locMatches(compRef, "Ellipse")) kind = GRAPHIC_ELLIPSE;
  else if (locMatches(compRef, "Text")) kind = GRAPHIC_TEXT;
  else if (locMatches(compRef, "Bitmap")) kind = GRAPHIC_BITMAP;
  else {
    AnnState.bailOut = true;
    return;
  }

  let slotIdx = AnnState.graphicCount;
  initGraphicSlot(slotIdx, kind);
  AnnState.posArgIdx = 0;

  visitCallArgs(callArgs, slotIdx);
  if (!AnnState.bailOut) {
    AnnState.graphicCount++;
  }
}

// ── Icon, Diagram, Placement & Connect Line Scanners ────────────────────────

function visitClassModArgs(loc: u64, mode: i32): void {
  if (locIsNull(loc) || AnnState.bailOut) return;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && !AnnState.bailOut) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.ELEMENT_MODIFICATION) {
        let nameLoc = locFindChild(ch, SyntaxType.NAME);
        if (locIsNull(nameLoc)) nameLoc = locFindDescendant(ch, SyntaxType.NAME);
        if (locIsNull(nameLoc)) nameLoc = locFindDescendant(ch, SyntaxType.IDENTIFIER);

        if (!locIsNull(nameLoc)) {
          if (mode == MOD_MODE_FIND_ICON) {
            if (!AnnState.scanTargetDiagram) {
              if (locMatches(nameLoc, "Icon") || locMatches(nameLoc, "icon")) {
                AnnState.foundIconMod = ch;
                AnnState.iconClauseCount++;
                AnnState.hasIcon = true;
                let iconMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
                if (!locIsNull(iconMod)) {
                  visitClassModArgs(iconMod, MOD_MODE_ICON_PROPS);
                }
              }
            } else {
              if (locMatches(nameLoc, "Diagram") || locMatches(nameLoc, "diagram")) {
                AnnState.foundIconMod = ch;
                AnnState.iconClauseCount++;
                AnnState.hasIcon = true;
                let diagMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
                if (!locIsNull(diagMod)) {
                  visitClassModArgs(diagMod, MOD_MODE_ICON_PROPS);
                }
              }
            }
          } else if (mode == MOD_MODE_ICON_PROPS) {
            if (locMatches(nameLoc, "coordinateSystem")) {
              AnnState.hasCoordSys = true;
              let csMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
              if (!locIsNull(csMod)) {
                visitClassModArgs(csMod, MOD_MODE_COORDSYS_PROPS);
              }
            } else if (locMatches(nameLoc, "graphics")) {
              let arrArgs = locFindDescendant(ch, SyntaxType.ARRAY_ARGUMENTS);
              if (!locIsNull(arrArgs)) {
                visitArrayElements(arrArgs, ARRAY_MODE_GRAPHIC_ITEMS, 0);
              }
            } else if (locStartsWith(nameLoc, "__")) {
              // Ignore vendor-specific extensions inside Icon/Diagram
            } else {
              AnnState.bailOut = true;
            }
          } else if (mode == MOD_MODE_COORDSYS_PROPS) {
            if (locMatches(nameLoc, "extent")) {
              let extVal = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(extVal) && parseExtentToScratch(extVal)) {
                if (
                  AnnState.layerGraphicStart > 0 &&
                  (AnnState.extX1 != AnnState.coordX1 || AnnState.extY1 != AnnState.coordY1 || AnnState.extX2 != AnnState.coordX2 || AnnState.extY2 != AnnState.coordY2)
                ) {
                  AnnState.bailOut = true;
                }
                AnnState.coordX1 = AnnState.extX1;
                AnnState.coordY1 = AnnState.extY1;
                AnnState.coordX2 = AnnState.extX2;
                AnnState.coordY2 = AnnState.extY2;
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "preserveAspectRatio")) {
              let parVal = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(parVal)) {
                if (locMatches(parVal, "false")) AnnState.preserveAspectRatio = false;
                else if (locMatches(parVal, "true")) AnnState.preserveAspectRatio = true;
                else AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "grid")) {
              let gridVal = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(gridVal) && parsePointPairIntoScratch(gridVal)) {
                AnnState.gridX = AnnState.tmpX1;
                AnnState.gridY = AnnState.tmpY1;
                AnnState.hasGrid = true;
              }
            } else if (locMatches(nameLoc, "initialScale") || locStartsWith(nameLoc, "__")) {
              // Allowed coordinateSystem properties not affecting SVG bounds
            } else {
              AnnState.bailOut = true;
            }
          } else if (mode == MOD_MODE_FIND_PLACEMENT) {
            if (locMatches(nameLoc, "Placement") || locMatches(nameLoc, "placement")) {
              AnnState.foundPlacementMod = ch;
              AnnState.placementClauseCount++;
              AnnState.hasPlacement = true;
              let plMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
              if (!locIsNull(plMod)) {
                visitClassModArgs(plMod, MOD_MODE_PLACEMENT_PROPS);
              }
            }
          } else if (mode == MOD_MODE_PLACEMENT_PROPS) {
            if (locMatches(nameLoc, "visible")) {
              let visVal = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(visVal)) {
                if (locMatches(visVal, "true")) AnnState.placementVisible = 1;
                else if (locMatches(visVal, "false")) AnnState.placementVisible = 0;
                else AnnState.bailOut = true;
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "iconVisible")) {
              let visVal = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(visVal)) {
                if (locMatches(visVal, "true")) AnnState.placementIconVisible = 1;
                else if (locMatches(visVal, "false")) AnnState.placementIconVisible = 0;
                else AnnState.bailOut = true;
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "transformation")) {
              AnnState.hasTrans = true;
              let trMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
              if (!locIsNull(trMod)) {
                visitClassModArgs(trMod, MOD_MODE_TRANS_PROPS);
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "iconTransformation")) {
              AnnState.hasIconTrans = true;
              let trMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
              if (!locIsNull(trMod)) {
                visitClassModArgs(trMod, MOD_MODE_ICON_TRANS_PROPS);
              } else {
                AnnState.bailOut = true;
              }
            } else if (locStartsWith(nameLoc, "__")) {
              // Ignore vendor-specific Placement extensions
            } else {
              AnnState.bailOut = true;
            }
          } else if (mode == MOD_MODE_TRANS_PROPS) {
            if (locMatches(nameLoc, "origin")) {
              let valLoc = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(valLoc) && parsePointPairIntoScratch(valLoc)) {
                AnnState.transHasOrigin = true;
                AnnState.transOriginX = AnnState.tmpX1;
                AnnState.transOriginY = AnnState.tmpY1;
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "extent")) {
              let valLoc = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(valLoc) && parseExtentToScratch(valLoc)) {
                AnnState.transHasExtent = true;
                AnnState.transX1 = AnnState.extX1;
                AnnState.transY1 = AnnState.extY1;
                AnnState.transX2 = AnnState.extX2;
                AnnState.transY2 = AnnState.extY2;
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "rotation")) {
              let valLoc = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(valLoc)) {
                let rot = parseNumberStrict(valLoc);
                if (!AnnState.bailOut) {
                  AnnState.transHasRotation = true;
                  AnnState.transRotation = rot;
                }
              } else {
                AnnState.bailOut = true;
              }
            } else if (locStartsWith(nameLoc, "__")) {
              // Ignore vendor-specific transformation extensions
            } else {
              AnnState.bailOut = true;
            }
          } else if (mode == MOD_MODE_ICON_TRANS_PROPS) {
            if (locMatches(nameLoc, "origin")) {
              let valLoc = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(valLoc) && parsePointPairIntoScratch(valLoc)) {
                AnnState.iconTransHasOrigin = true;
                AnnState.iconTransOriginX = AnnState.tmpX1;
                AnnState.iconTransOriginY = AnnState.tmpY1;
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "extent")) {
              let valLoc = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(valLoc) && parseExtentToScratch(valLoc)) {
                AnnState.iconTransHasExtent = true;
                AnnState.iconTransX1 = AnnState.extX1;
                AnnState.iconTransY1 = AnnState.extY1;
                AnnState.iconTransX2 = AnnState.extX2;
                AnnState.iconTransY2 = AnnState.extY2;
              } else {
                AnnState.bailOut = true;
              }
            } else if (locMatches(nameLoc, "rotation")) {
              let valLoc = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
              if (!locIsNull(valLoc)) {
                let rot = parseNumberStrict(valLoc);
                if (!AnnState.bailOut) {
                  AnnState.iconTransHasRotation = true;
                  AnnState.iconTransRotation = rot;
                }
              } else {
                AnnState.bailOut = true;
              }
            } else if (locStartsWith(nameLoc, "__")) {
              // Ignore vendor-specific iconTransformation extensions
            } else {
              AnnState.bailOut = true;
            }
          } else if (mode == MOD_MODE_FIND_CONNECT_LINE) {
            if (locMatches(nameLoc, "Line") || locMatches(nameLoc, "line")) {
              AnnState.foundLineMod = ch;
              AnnState.lineClauseCount++;
              if (!AnnState.hasConnectLine) {
                AnnState.hasConnectLine = true;
                initGraphicSlot(0, GRAPHIC_LINE);
                AnnState.graphicCount = 1;
              }
              let lineMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
              if (!locIsNull(lineMod)) {
                visitClassModArgs(lineMod, MOD_MODE_CONNECT_LINE_PROPS);
              }
            }
          } else if (mode == MOD_MODE_CONNECT_LINE_PROPS) {
            let valLoc = locFindDescendant(ch, SyntaxType.MODIFICATION_EXPRESSION);
            let exprLoc = !locIsNull(valLoc) ? locFindDescendant(valLoc, SyntaxType.EXPRESSION) : 0;
            if (locIsNull(exprLoc)) exprLoc = valLoc;
            applyGraphicProp(nameLoc, exprLoc, 0);
          }
        }
      } else if (t == SyntaxType.ELEMENT_REDECLARATION || t == SyntaxType.ELEMENT_REPLACEABLE) {
        if (
          mode != MOD_MODE_FIND_ICON &&
          mode != MOD_MODE_FIND_PLACEMENT &&
          mode != MOD_MODE_FIND_CONNECT_LINE
        ) {
          AnnState.bailOut = true;
        }
      } else {
        visitClassModArgs(ch, mode);
      }
    }
    ch = locNextSibling(ch);
  }
}

function findIconClauseInClass(loc: u64, isRoot: bool): void {
  if (locIsNull(loc) || AnnState.bailOut) return;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && !AnnState.bailOut) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.ANNOTATION_CLAUSE) {
        let classMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
        if (!locIsNull(classMod)) {
          visitClassModArgs(classMod, MOD_MODE_FIND_ICON);
        }
      } else if (
        t == SyntaxType.CLASS_DEFINITION ||
        t == SyntaxType.SHORT_CLASS_DEFINITION ||
        t == SyntaxType.COMPONENT_CLAUSE ||
        t == SyntaxType.COMPONENT_CLAUSE1 ||
        t == SyntaxType.SOME_EQUATION ||
        t == SyntaxType.STATEMENT ||
        t == SyntaxType.EXTENDS_CLAUSE ||
        t == SyntaxType.IMPORT_CLAUSE ||
        t == SyntaxType.EXTERNAL_CLAUSE
      ) {
        // Do not descend into nested classes, components, extends, equations, or statements
      } else {
        findIconClauseInClass(ch, false);
      }
    }
    ch = locNextSibling(ch);
  }
}

function findLeafAnnotationClause(loc: u64, findMode: i32): void {
  if (locIsNull(loc) || AnnState.bailOut) return;
  if (locType(loc) == SyntaxType.ANNOTATION_CLAUSE) {
    let classMod = locFindDescendant(loc, SyntaxType.CLASS_MODIFICATION);
    if (!locIsNull(classMod)) {
      visitClassModArgs(classMod, findMode);
    }
    return;
  }
  let ch = locFirstChild(loc);
  while (!locIsNull(ch) && !AnnState.bailOut) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.ANNOTATION_CLAUSE) {
        let classMod = locFindDescendant(ch, SyntaxType.CLASS_MODIFICATION);
        if (!locIsNull(classMod)) {
          visitClassModArgs(classMod, findMode);
        }
      } else if (
        t == SyntaxType.DECLARATION ||
        t == SyntaxType.CONDITION_ATTRIBUTE ||
        t == SyntaxType.CONNECT_EQUATION ||
        t == SyntaxType.IF_EQUATION ||
        t == SyntaxType.FOR_EQUATION ||
        t == SyntaxType.WHEN_EQUATION ||
        t == SyntaxType.SIMPLE_EQUATION
      ) {
        // Do not descend into declaration modifications or equation bodies
      } else {
        findLeafAnnotationClause(ch, findMode);
      }
    }
    ch = locNextSibling(ch);
  }
}

let g_topClassCount: i32 = 0;
let g_topClassLoc: u64 = 0;

function findTopClassDefs(loc: u64): void {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) {
      let t = locType(ch);
      if (t == SyntaxType.CLASS_DEFINITION) {
        g_topClassLoc = ch;
        g_topClassCount++;
      } else if (t == 0) {
        findTopClassDefs(ch);
      }
    }
    ch = locNextSibling(ch);
  }
}

export function annotation_beginLayer(isDiagram: u8): void {
  ensureAnnotationArena();
  AnnState.graphicCount = 0;
  AnnState.layerGraphicStart = 0;
  AnnState.totalPoints = 0;
  AnnState.textPoolLen = 0;
  AnnState.coordX1 = -100.0;
  AnnState.coordY1 = -100.0;
  AnnState.coordX2 = 100.0;
  AnnState.coordY2 = 100.0;
  AnnState.preserveAspectRatio = true;
  AnnState.hasCoordSys = false;
  AnnState.hasGrid = false;
  AnnState.gridX = 0.0;
  AnnState.gridY = 0.0;
  AnnState.hasIcon = false;
  AnnState.bailOut = false;
  AnnState.foundIconMod = 0;
  AnnState.iconClauseCount = 0;
  AnnState.scanTargetDiagram = isDiagram != 0;
}

export function annotation_appendClassLayer(classNodePtr: u32, startOffset: u32, isDiagram: u8): i32 {
  ensureAnnotationArena();
  if (AnnState.bailOut) return -1;
  AnnState.scanTargetDiagram = isDiagram != 0;
  AnnState.layerGraphicStart = AnnState.graphicCount;
  AnnState.foundIconMod = 0;
  AnnState.iconClauseCount = 0;

  if (classNodePtr == 0) return AnnState.graphicCount;

  let actualOffset = startOffset > 0 ? startOffset : getNodePadding(classNodePtr);
  let rootLoc = locMake(classNodePtr, actualOffset);
  if (locType(rootLoc) == SyntaxType.STORED_DEFINITION) {
    g_topClassCount = 0;
    g_topClassLoc = 0;
    findTopClassDefs(rootLoc);
    if (g_topClassCount == 1 && !locIsNull(g_topClassLoc)) {
      rootLoc = g_topClassLoc;
    } else if (g_topClassCount > 1) {
      AnnState.bailOut = true;
      return -1;
    } else {
      return AnnState.graphicCount;
    }
  }

  findIconClauseInClass(rootLoc, true);
  if (AnnState.bailOut) return -1;

  return AnnState.graphicCount;
}

function scanClassGraphicsLayer(classNodePtr: u32, startOffset: u32, isDiagram: bool): i32 {
  annotation_beginLayer(isDiagram ? 1 : 0);
  return annotation_appendClassLayer(classNodePtr, startOffset, isDiagram ? 1 : 0);
}

export function annotation_scanIcon(classNodePtr: u32, startOffset: u32): i32 {
  return scanClassGraphicsLayer(classNodePtr, startOffset, false);
}

export function annotation_scanDiagram(classNodePtr: u32, startOffset: u32): i32 {
  return scanClassGraphicsLayer(classNodePtr, startOffset, true);
}

export function annotation_scanPlacement(compNodePtr: u32, startOffset: u32): i32 {
  ensureAnnotationArena();
  AnnState.bailOut = false;
  AnnState.foundPlacementMod = 0;
  AnnState.placementClauseCount = 0;
  AnnState.hasPlacement = false;
  AnnState.placementVisible = -1;
  AnnState.placementIconVisible = -1;

  AnnState.hasTrans = false;
  AnnState.transHasOrigin = false;
  AnnState.transHasExtent = false;
  AnnState.transHasRotation = false;
  AnnState.transOriginX = 0.0;
  AnnState.transOriginY = 0.0;
  AnnState.transX1 = 0.0;
  AnnState.transY1 = 0.0;
  AnnState.transX2 = 0.0;
  AnnState.transY2 = 0.0;
  AnnState.transRotation = 0.0;

  AnnState.hasIconTrans = false;
  AnnState.iconTransHasOrigin = false;
  AnnState.iconTransHasExtent = false;
  AnnState.iconTransHasRotation = false;
  AnnState.iconTransOriginX = 0.0;
  AnnState.iconTransOriginY = 0.0;
  AnnState.iconTransX1 = 0.0;
  AnnState.iconTransY1 = 0.0;
  AnnState.iconTransX2 = 0.0;
  AnnState.iconTransY2 = 0.0;
  AnnState.iconTransRotation = 0.0;

  if (compNodePtr == 0) return 0;

  let actualOffset = startOffset > 0 ? startOffset : getNodePadding(compNodePtr);
  let rootLoc = locMake(compNodePtr, actualOffset);

  findLeafAnnotationClause(rootLoc, MOD_MODE_FIND_PLACEMENT);
  if (AnnState.bailOut) return -1;
  if (!AnnState.hasPlacement) return 0;

  return 1;
}

export function annotation_scanConnectLine(eqNodePtr: u32, startOffset: u32): i32 {
  ensureAnnotationArena();
  AnnState.graphicCount = 0;
  AnnState.totalPoints = 0;
  AnnState.textPoolLen = 0;
  AnnState.bailOut = false;
  AnnState.foundLineMod = 0;
  AnnState.lineClauseCount = 0;
  AnnState.hasConnectLine = false;

  if (eqNodePtr == 0) return 0;

  let actualOffset = startOffset > 0 ? startOffset : getNodePadding(eqNodePtr);
  let rootLoc = locMake(eqNodePtr, actualOffset);

  findLeafAnnotationClause(rootLoc, MOD_MODE_FIND_CONNECT_LINE);
  if (AnnState.bailOut) {
    AnnState.graphicCount = 0;
    return -1;
  }
  if (!AnnState.hasConnectLine) return 0;

  return 1;
}
