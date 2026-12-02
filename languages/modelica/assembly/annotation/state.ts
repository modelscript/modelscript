// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { atomicChunkAlloc } from "../arena";

// ── Graphic Item Kinds ───────────────────────────────────────────────────────
export const GRAPHIC_NONE: u8 = 0;
export const GRAPHIC_RECTANGLE: u8 = 1;
export const GRAPHIC_ELLIPSE: u8 = 2;
export const GRAPHIC_LINE: u8 = 3;
export const GRAPHIC_POLYGON: u8 = 4;
export const GRAPHIC_TEXT: u8 = 5;
export const GRAPHIC_BITMAP: u8 = 6;

// ── Pattern Enums ────────────────────────────────────────────────────────────
export const FILL_NONE: u8 = 0;
export const FILL_SOLID: u8 = 1;
export const FILL_HORIZONTAL: u8 = 2;
export const FILL_VERTICAL: u8 = 3;
export const FILL_CROSS: u8 = 4;
export const FILL_FORWARD: u8 = 5;
export const FILL_BACKWARD: u8 = 6;
export const FILL_CROSSDIAG: u8 = 7;
export const FILL_HORIZ_CYLINDER: u8 = 8;
export const FILL_VERT_CYLINDER: u8 = 9;
export const FILL_SPHERE: u8 = 10;

export const LINE_NONE: u8 = 0;
export const LINE_SOLID: u8 = 1;
export const LINE_DASH: u8 = 2;
export const LINE_DOT: u8 = 3;
export const LINE_DASHDOT: u8 = 4;
export const LINE_DASHDOTDOT: u8 = 5;

export const SMOOTH_NONE: u8 = 0;
export const SMOOTH_BEZIER: u8 = 1;

export const ALIGN_LEFT: u8 = 0;
export const ALIGN_CENTER: u8 = 1;
export const ALIGN_RIGHT: u8 = 2;

export const ARROW_NONE: u8 = 0;
export const ARROW_OPEN: u8 = 1;
export const ARROW_FILLED: u8 = 2;
export const ARROW_HALF: u8 = 3;

export const BORDER_NONE: u8 = 0;
export const BORDER_RAISED: u8 = 1;
export const BORDER_SUNKEN: u8 = 2;
export const BORDER_ENGRAVED: u8 = 3;

export const CLOSURE_NONE: u8 = 0;
export const CLOSURE_CHORD: u8 = 1;
export const CLOSURE_RADIAL: u8 = 2;
export const CLOSURE_AUTOMATIC: u8 = 3;

export const TEXT_STYLE_BOLD: u8 = 1;
export const TEXT_STYLE_ITALIC: u8 = 2;
export const TEXT_STYLE_UNDERLINE: u8 = 4;

// ── Unmanaged Linear Graphics Arena ─────────────────────────────────────────
export const MAX_GRAPHICS: i32 = 2048;
export const MAX_POINTS: i32 = 32768;
export const SVG_BUFFER_CAP: u32 = 1048576; // 1 MB
export const TEXT_POOL_CAP: u32 = 65536; // 64K u16 code units (128 KB)
export const ICON_NAME_CAP: u32 = 256; // 256 u16 code units for %name macro replacement

@unmanaged
export class GraphicSlot {
  x1: f64;
  y1: f64;
  x2: f64;
  y2: f64;
  originX: f64;
  originY: f64;
  rotation: f64;
  thickness: f64;
  radius: f64;
  fontSize: f64;
  arrowSize: f64;
  startAngle: f64;
  endAngle: f64;
  strokeColor: i32;
  fillColor: i32;
  pointsOffset: i32;
  pointsCount: i32;
  textOffset: u32;
  textLen: u32;
  poolTextOffset: u32;
  poolTextLen: u32;
  fontNamePoolOffset: u32;
  fontNamePoolLen: u32;
  fileNamePoolOffset: u32;
  fileNamePoolLen: u32;
  imageSourcePoolOffset: u32;
  imageSourcePoolLen: u32;
  kind: u8;
  fillPattern: u8;
  linePattern: u8;
  smooth: u8;
  visible: u8;
  textAlignment: u8;
  arrowStart: u8;
  arrowEnd: u8;
  borderPattern: u8;
  closure: u8;
  textStyleMask: u8;
  hasEndAngle: u8;
  _pad: u32;
}

export class AnnState {
  static graphicsBuf: usize = 0;
  static pointsXBuf: usize = 0;
  static pointsYBuf: usize = 0;
  static digitBuf: usize = 0;
  static textPoolBuf: usize = 0;
  static textPoolLen: u32 = 0;
  static iconNameBuf: usize = 0;
  static iconNameLen: u32 = 0;
  static svgBuffer: usize = 0;
  static svgLen: u32 = 0;
  static svgRenderSeq: u32 = 0;
  static tmpX1: f64 = 0.0;
  static tmpY1: f64 = 0.0;
  static ptCoordIdx: i32 = 0;
  static extX1: f64 = 0.0;
  static extY1: f64 = 0.0;
  static extX2: f64 = 0.0;
  static extY2: f64 = 0.0;
  static extPtIdx: i32 = 0;
  static colR: i32 = 0;
  static colG: i32 = 0;
  static colB: i32 = 0;
  static colIdx: i32 = 0;
  static arrowIdx: i32 = 0;
  static posArgIdx: i32 = 0;
  static foundIconMod: u64 = 0;
  static iconClauseCount: i32 = 0;
  static scanTargetDiagram: bool = false;
  static layerGraphicStart: i32 = 0;
  static foundPlacementMod: u64 = 0;
  static placementClauseCount: i32 = 0;
  static hasPlacement: bool = false;
  static placementVisible: i8 = -1;
  static placementIconVisible: i8 = -1;
  static hasTrans: bool = false;
  static transHasOrigin: bool = false;
  static transHasExtent: bool = false;
  static transHasRotation: bool = false;
  static transOriginX: f64 = 0.0;
  static transOriginY: f64 = 0.0;
  static transX1: f64 = 0.0;
  static transY1: f64 = 0.0;
  static transX2: f64 = 0.0;
  static transY2: f64 = 0.0;
  static transRotation: f64 = 0.0;
  static hasIconTrans: bool = false;
  static iconTransHasOrigin: bool = false;
  static iconTransHasExtent: bool = false;
  static iconTransHasRotation: bool = false;
  static iconTransOriginX: f64 = 0.0;
  static iconTransOriginY: f64 = 0.0;
  static iconTransX1: f64 = 0.0;
  static iconTransY1: f64 = 0.0;
  static iconTransX2: f64 = 0.0;
  static iconTransY2: f64 = 0.0;
  static iconTransRotation: f64 = 0.0;
  static foundLineMod: u64 = 0;
  static lineClauseCount: i32 = 0;
  static hasConnectLine: bool = false;
  static coordX1: f64 = -100.0;
  static coordY1: f64 = -100.0;
  static coordX2: f64 = 100.0;
  static coordY2: f64 = 100.0;
  static preserveAspectRatio: bool = true;
  static hasCoordSys: bool = false;
  static hasGrid: bool = false;
  static gridX: f64 = 0.0;
  static gridY: f64 = 0.0;
  static hasIcon: bool = false;
  static bailOut: bool = false;
  static graphicCount: i32 = 0;
  static totalPoints: i32 = 0;
}

export const ARRAY_MODE_POINT_XY: i32 = 1;
export const ARRAY_MODE_EXTENT_POINTS: i32 = 2;
export const ARRAY_MODE_POINT_LIST: i32 = 3;
export const ARRAY_MODE_COLOR_RGB: i32 = 4;
export const ARRAY_MODE_GRAPHIC_ITEMS: i32 = 5;
export const ARRAY_MODE_ARROWS: i32 = 6;
export const ARRAY_MODE_TEXT_STYLES: i32 = 7;

export const MOD_MODE_FIND_ICON: i32 = 1;
export const MOD_MODE_ICON_PROPS: i32 = 2;
export const MOD_MODE_COORDSYS_PROPS: i32 = 3;
export const MOD_MODE_FIND_PLACEMENT: i32 = 4;
export const MOD_MODE_PLACEMENT_PROPS: i32 = 5;
export const MOD_MODE_TRANS_PROPS: i32 = 6;
export const MOD_MODE_ICON_TRANS_PROPS: i32 = 7;
export const MOD_MODE_FIND_CONNECT_LINE: i32 = 8;
export const MOD_MODE_CONNECT_LINE_PROPS: i32 = 9;

export function ensureAnnotationArena(): void {
  if (AnnState.graphicsBuf == 0) {
    AnnState.graphicsBuf = atomicChunkAlloc((MAX_GRAPHICS as u32) * offsetof<GraphicSlot>());
    AnnState.pointsXBuf = atomicChunkAlloc((MAX_POINTS as u32) * sizeof<f64>());
    AnnState.pointsYBuf = atomicChunkAlloc((MAX_POINTS as u32) * sizeof<f64>());
    AnnState.digitBuf = atomicChunkAlloc(32);
    AnnState.textPoolBuf = atomicChunkAlloc(TEXT_POOL_CAP * sizeof<u16>());
    AnnState.iconNameBuf = atomicChunkAlloc(ICON_NAME_CAP * sizeof<u16>());
  }
}

export function ensureSvgBuffer(): void {
  ensureAnnotationArena();
  if (AnnState.svgBuffer == 0) {
    AnnState.svgBuffer = atomicChunkAlloc(SVG_BUFFER_CAP);
  }
  AnnState.svgLen = 0;
}

@inline
export function getSlot(idx: i32): GraphicSlot {
  return changetype<GraphicSlot>(AnnState.graphicsBuf + (idx as usize) * offsetof<GraphicSlot>());
}

@inline
export function getPointX(ptIdx: i32): f64 {
  return load<f64>(AnnState.pointsXBuf + (ptIdx as usize) * sizeof<f64>());
}

@inline
export function setPointX(ptIdx: i32, val: f64): void {
  store<f64>(AnnState.pointsXBuf + (ptIdx as usize) * sizeof<f64>(), val);
}

@inline
export function getPointY(ptIdx: i32): f64 {
  return load<f64>(AnnState.pointsYBuf + (ptIdx as usize) * sizeof<f64>());
}

@inline
export function setPointY(ptIdx: i32, val: f64): void {
  store<f64>(AnnState.pointsYBuf + (ptIdx as usize) * sizeof<f64>(), val);
}

@inline
export function getPoolChar(charIdx: u32): u16 {
  return load<u16>(AnnState.textPoolBuf + (charIdx as usize) * sizeof<u16>());
}

@inline
export function setPoolChar(charIdx: u32, ch: u16): void {
  store<u16>(AnnState.textPoolBuf + (charIdx as usize) * sizeof<u16>(), ch);
}

@inline
export function getIconNameChar(charIdx: u32): u16 {
  return load<u16>(AnnState.iconNameBuf + (charIdx as usize) * sizeof<u16>());
}

@inline
export function isSpaceChar(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

@inline
export function isIdentStart(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

@inline
export function isIdentPart(c: i32): bool {
  return isIdentStart(c) || (c >= 48 && c <= 57) || c == 46;
}

// ── Public Boundary Exports ──────────────────────────────────────────────────

export function annotation_getSvgBufferPtr(): usize {
  return AnnState.svgBuffer;
}

export function annotation_getTextPoolPtr(): usize {
  return AnnState.textPoolBuf;
}

export function annotation_getGraphicsBufferPtr(): usize {
  return AnnState.graphicsBuf;
}

export function annotation_getGraphicSlotStride(): u32 {
  return offsetof<GraphicSlot>();
}

export function annotation_getPointsXBufferPtr(): usize {
  return AnnState.pointsXBuf;
}

export function annotation_getPointsYBufferPtr(): usize {
  return AnnState.pointsYBuf;
}

export function annotation_getIconNameBufferPtr(): usize {
  ensureAnnotationArena();
  return AnnState.iconNameBuf;
}

export function annotation_setIconNameLen(len: u32): void {
  AnnState.iconNameLen = len <= ICON_NAME_CAP ? len : ICON_NAME_CAP;
}

export function annotation_hasIcon(): u8 {
  return AnnState.hasIcon ? 1 : 0;
}

export function annotation_hasCoordSys(): u8 {
  return AnnState.hasCoordSys ? 1 : 0;
}

export function annotation_getPreserveAspectRatio(): u8 {
  return AnnState.preserveAspectRatio ? 1 : 0;
}

export function annotation_getGraphicCount(): i32 {
  return AnnState.graphicCount;
}

export function annotation_getCoordX1(): f64 { return AnnState.coordX1; }
export function annotation_getCoordY1(): f64 { return AnnState.coordY1; }
export function annotation_getCoordX2(): f64 { return AnnState.coordX2; }
export function annotation_getCoordY2(): f64 { return AnnState.coordY2; }
export function annotation_hasGrid(): i32 { return AnnState.hasGrid ? 1 : 0; }
export function annotation_getGridX(): f64 { return AnnState.gridX; }
export function annotation_getGridY(): f64 { return AnnState.gridY; }

export function annotation_getGraphicKind(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).kind;
  return GRAPHIC_NONE;
}

export function annotation_getGraphicStroke(index: i32): i32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).strokeColor;
  return -1;
}

export function annotation_getGraphicFill(index: i32): i32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).fillColor;
  return -1;
}

export function annotation_getGraphicFillPattern(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).fillPattern;
  return FILL_NONE;
}

export function annotation_getGraphicLinePattern(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).linePattern;
  return LINE_SOLID;
}

export function annotation_getGraphicThickness(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).thickness;
  return 0.25;
}

export function annotation_getGraphicRadius(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).radius;
  return 0.0;
}

export function annotation_getGraphicSmooth(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).smooth;
  return SMOOTH_NONE;
}

export function annotation_getGraphicVisible(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).visible;
  return 1;
}

export function annotation_getGraphicRectX1(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).x1;
  return 0.0;
}

export function annotation_getGraphicRectY1(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).y1;
  return 0.0;
}

export function annotation_getGraphicRectX2(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).x2;
  return 0.0;
}

export function annotation_getGraphicRectY2(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).y2;
  return 0.0;
}

export function annotation_getGraphicOriginX(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).originX;
  return 0.0;
}

export function annotation_getGraphicOriginY(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).originY;
  return 0.0;
}

export function annotation_getGraphicRotation(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).rotation;
  return 0.0;
}

export function annotation_getGraphicPointsOffset(index: i32): i32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).pointsOffset;
  return 0;
}

export function annotation_getGraphicPointsCount(index: i32): i32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).pointsCount;
  return 0;
}

export function annotation_getPointX(ptIndex: i32): f64 {
  if (ptIndex >= 0 && ptIndex < AnnState.totalPoints) return getPointX(ptIndex);
  return 0.0;
}

export function annotation_getPointY(ptIndex: i32): f64 {
  if (ptIndex >= 0 && ptIndex < AnnState.totalPoints) return getPointY(ptIndex);
  return 0.0;
}

export function annotation_getGraphicTextOffset(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).textOffset;
  return 0;
}

export function annotation_getGraphicTextLen(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).textLen;
  return 0;
}

export function annotation_getGraphicPoolTextOffset(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).poolTextOffset;
  return 0;
}

export function annotation_getGraphicPoolTextLen(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).poolTextLen;
  return 0;
}

export function annotation_getGraphicFontNamePoolOffset(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).fontNamePoolOffset;
  return 0;
}

export function annotation_getGraphicFontNamePoolLen(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).fontNamePoolLen;
  return 0;
}

export function annotation_getGraphicFileNamePoolOffset(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).fileNamePoolOffset;
  return 0;
}

export function annotation_getGraphicFileNamePoolLen(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).fileNamePoolLen;
  return 0;
}

export function annotation_getGraphicImageSourcePoolOffset(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).imageSourcePoolOffset;
  return 0;
}

export function annotation_getGraphicImageSourcePoolLen(index: i32): u32 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).imageSourcePoolLen;
  return 0;
}

export function annotation_getGraphicFontSize(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).fontSize;
  return 0.0;
}

export function annotation_getGraphicTextAlignment(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).textAlignment;
  return ALIGN_CENTER;
}

export function annotation_getGraphicBorderPattern(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).borderPattern;
  return BORDER_NONE;
}

export function annotation_getGraphicStartAngle(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).startAngle;
  return 0.0;
}

export function annotation_getGraphicEndAngle(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).endAngle;
  return 360.0;
}

export function annotation_getGraphicHasEndAngle(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).hasEndAngle;
  return 0;
}

export function annotation_getGraphicClosure(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).closure;
  return CLOSURE_NONE;
}

export function annotation_getGraphicTextStyleMask(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).textStyleMask;
  return 0;
}

export function annotation_getGraphicArrowStart(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).arrowStart;
  return ARROW_NONE;
}

export function annotation_getGraphicArrowEnd(index: i32): u8 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).arrowEnd;
  return ARROW_NONE;
}

export function annotation_getGraphicArrowSize(index: i32): f64 {
  if (index >= 0 && index < AnnState.graphicCount) return getSlot(index).arrowSize;
  return 0.0;
}

export function annotation_getPlacementVisible(): i32 { return AnnState.placementVisible as i32; }
export function annotation_getPlacementIconVisible(): i32 { return AnnState.placementIconVisible as i32; }

export function annotation_hasTransformation(): u8 { return AnnState.hasTrans ? 1 : 0; }
export function annotation_transHasOrigin(): u8 { return AnnState.transHasOrigin ? 1 : 0; }
export function annotation_transHasExtent(): u8 { return AnnState.transHasExtent ? 1 : 0; }
export function annotation_transHasRotation(): u8 { return AnnState.transHasRotation ? 1 : 0; }
export function annotation_getTransOriginX(): f64 { return AnnState.transOriginX; }
export function annotation_getTransOriginY(): f64 { return AnnState.transOriginY; }
export function annotation_getTransX1(): f64 { return AnnState.transX1; }
export function annotation_getTransY1(): f64 { return AnnState.transY1; }
export function annotation_getTransX2(): f64 { return AnnState.transX2; }
export function annotation_getTransY2(): f64 { return AnnState.transY2; }
export function annotation_getTransRotation(): f64 { return AnnState.transRotation; }

export function annotation_hasIconTransformation(): u8 { return AnnState.hasIconTrans ? 1 : 0; }
export function annotation_iconTransHasOrigin(): u8 { return AnnState.iconTransHasOrigin ? 1 : 0; }
export function annotation_iconTransHasExtent(): u8 { return AnnState.iconTransHasExtent ? 1 : 0; }
export function annotation_iconTransHasRotation(): u8 { return AnnState.iconTransHasRotation ? 1 : 0; }
export function annotation_getIconTransOriginX(): f64 { return AnnState.iconTransOriginX; }
export function annotation_getIconTransOriginY(): f64 { return AnnState.iconTransOriginY; }
export function annotation_getIconTransX1(): f64 { return AnnState.iconTransX1; }
export function annotation_getIconTransY1(): f64 { return AnnState.iconTransY1; }
export function annotation_getIconTransX2(): f64 { return AnnState.iconTransX2; }
export function annotation_getIconTransY2(): f64 { return AnnState.iconTransY2; }
export function annotation_getIconTransRotation(): f64 { return AnnState.iconTransRotation; }


