// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative Diagram, Tabular, Section-Schema, UI Panel, Action, Container & Writeback DSL.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

// ---------------------------------------------------------------------------
// Bidirectional Writeback Edits (ascending offset surgical patching)
// ---------------------------------------------------------------------------

export class WritebackBatch {
  starts: i32*;
  ends: i32*;
  textPtrs: usize*;
  textLens: i32*;
  count: i32;
  cap: i32;
}

export function writebackBatchNew(initCap: i32): WritebackBatch {
  let cap: i32 = initCap if initCap > 8 else 16;
  let b = new WritebackBatch();
  b.count = 0;
  b.cap = cap;
  unsafe {
    b.starts = alloc((cap as usize) * 4usize) as i32*;
    b.ends = alloc((cap as usize) * 4usize) as i32*;
    b.textPtrs = alloc((cap as usize) * 8usize) as usize*;
    b.textLens = alloc((cap as usize) * 4usize) as i32*;
  }
  return b;
}

export function writebackAddEdit(
  b: WritebackBatch,
  startOffset: i32,
  endOffset: i32,
  textPtr: usize,
  textLen: i32
): i32 {
  unsafe {
    if (b.count >= b.cap) {
      let nc: i32 = b.cap * 2;
      let ns = alloc((nc as usize) * 4usize) as i32*;
      let ne = alloc((nc as usize) * 4usize) as i32*;
      let np = alloc((nc as usize) * 8usize) as usize*;
      let nl = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < b.count; i += 1) {
        ns[i] = b.starts[i];
        ne[i] = b.ends[i];
        np[i] = b.textPtrs[i];
        nl[i] = b.textLens[i];
      }
      b.starts = ns;
      b.ends = ne;
      b.textPtrs = np;
      b.textLens = nl;
      b.cap = nc;
    }
    let idx: i32 = b.count;
    b.starts[idx] = startOffset;
    b.ends[idx] = endOffset;
    b.textPtrs[idx] = textPtr;
    b.textLens[idx] = textLen;
    b.count = idx + 1;
    return idx;
  }
}

// Apply all edits in ascending offset order, writing patched source to `outBuf`.
export function writebackApplyEdits(
  srcPtr: usize,
  srcLen: i32,
  b: WritebackBatch,
  outBuf: ByteBuffer
): i32 {
  if (srcPtr == 0 || srcLen < 0) return 0;
  let startLen: isize = outBuf.len;
  unsafe {
    if (b.count <= 0) {
      outBuf.writeBytes(srcPtr as u8*, srcLen as isize);
      return (outBuf.len - startLen) as i32;
    }

    let order = alloc((b.count as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < b.count; i += 1) {
      order[i] = i;
    }
    for (let i: i32 = 1; i < b.count; i += 1) {
      let keyIdx: i32 = order[i];
      let keyStart: i32 = b.starts[keyIdx];
      let j: i32 = i - 1;
      while (j >= 0 && b.starts[order[j]] > keyStart) {
        order[j + 1] = order[j];
        j -= 1;
      }
      order[j + 1] = keyIdx;
    }

    let cursor: i32 = 0;
    for (let i: i32 = 0; i < b.count; i += 1) {
      let idx: i32 = order[i];
      let rawS: i32 = b.starts[idx];
      let rawE: i32 = b.ends[idx];
      let s: i32 = 0 if rawS < 0 else (srcLen if rawS > srcLen else rawS);
      let end: i32 = s if rawE < s else (srcLen if rawE > srcLen else rawE);
      if (s > cursor) {
        outBuf.writeBytes((srcPtr + (cursor as usize)) as u8*, (s - cursor) as isize);
      }
      let tp: usize = b.textPtrs[idx];
      let tl: i32 = b.textLens[idx];
      if (tp != 0 && tl > 0) {
        outBuf.writeBytes(tp as u8*, tl as isize);
      }
      if (end > cursor) cursor = end;
    }
    if (cursor < srcLen) {
      outBuf.writeBytes((srcPtr + (cursor as usize)) as u8*, (srcLen - cursor) as isize);
    }
  }
  return (outBuf.len - startLen) as i32;
}

// ---------------------------------------------------------------------------
// Tabular & Section Schema Types
// ---------------------------------------------------------------------------

export const TAB_COL_STRING: i32 = 0;
export const TAB_COL_NUMBER: i32 = 1;
export const TAB_COL_BOOLEAN: i32 = 2;
export const TAB_COL_ENUM: i32 = 3;
export const TAB_COL_XHTML: i32 = 4;
export const TAB_COL_DATE: i32 = 5;
export const TAB_COL_REFERENCE: i32 = 6;
export const TAB_COL_CONTRACT: i32 = 7;
export const TAB_COL_BADGE: i32 = 8;
export const TAB_COL_QUANTITY: i32 = 9;
export const TAB_COL_EXPRESSION: i32 = 10;
export const TAB_COL_CUSTOM: i32 = 11;

export const SEC_KIND_POSITIONAL: i32 = 0;
export const SEC_KIND_VARIADIC: i32 = 1;
export const SEC_KIND_KEYWORD: i32 = 2;
export const SEC_KIND_OPAQUE: i32 = 3;

export const SEC_FIELD_IDENTIFIER: i32 = 0;
export const SEC_FIELD_F64: i32 = 1;
export const SEC_FIELD_I32: i32 = 2;
export const SEC_FIELD_STRING: i32 = 3;
export const SEC_FIELD_ENUM: i32 = 4;
export const SEC_FIELD_TIME_HOURS: i32 = 5;

export class SectionSchemaDef {
  namePtr: usize;
  nameLen: i32;
  kind: i32;
  affectsTopology: i32;
  fieldNamePtr: usize*;
  fieldNameLen: i32*;
  fieldType: i32*;
  fieldOptional: i32*;
  fieldAffectsTopo: i32*;
  fieldCount: i32;
  fieldCap: i32;
}

export function sectionSchemaNew(
  namePtr: usize,
  nameLen: i32,
  kind: i32,
  affectsTopology: i32
): SectionSchemaDef {
  let s = new SectionSchemaDef();
  s.namePtr = namePtr;
  s.nameLen = nameLen;
  s.kind = kind;
  s.affectsTopology = affectsTopology;
  s.fieldCap = 16;
  s.fieldCount = 0;
  unsafe {
    s.fieldNamePtr = alloc(16usize * 8usize) as usize*;
    s.fieldNameLen = alloc(16usize * 4usize) as i32*;
    s.fieldType = alloc(16usize * 4usize) as i32*;
    s.fieldOptional = alloc(16usize * 4usize) as i32*;
    s.fieldAffectsTopo = alloc(16usize * 4usize) as i32*;
  }
  return s;
}

export function sectionSchemaAddField(
  s: SectionSchemaDef,
  namePtr: usize,
  nameLen: i32,
  fieldType: i32,
  optional: i32,
  affectsTopology: i32
): i32 {
  unsafe {
    if (s.fieldCount >= s.fieldCap) {
      let nc: i32 = s.fieldCap * 2;
      let np = alloc((nc as usize) * 8usize) as usize*;
      let nl = alloc((nc as usize) * 4usize) as i32*;
      let nt = alloc((nc as usize) * 4usize) as i32*;
      let no = alloc((nc as usize) * 4usize) as i32*;
      let na = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < s.fieldCount; i += 1) {
        np[i] = s.fieldNamePtr[i];
        nl[i] = s.fieldNameLen[i];
        nt[i] = s.fieldType[i];
        no[i] = s.fieldOptional[i];
        na[i] = s.fieldAffectsTopo[i];
      }
      s.fieldNamePtr = np;
      s.fieldNameLen = nl;
      s.fieldType = nt;
      s.fieldOptional = no;
      s.fieldAffectsTopo = na;
      s.fieldCap = nc;
    }
    let idx: i32 = s.fieldCount;
    s.fieldNamePtr[idx] = namePtr;
    s.fieldNameLen[idx] = nameLen;
    s.fieldType[idx] = fieldType;
    s.fieldOptional[idx] = optional;
    s.fieldAffectsTopo[idx] = affectsTopology;
    s.fieldCount = idx + 1;
    return idx;
  }
}

export function sectionFieldToTabularType(fieldType: i32): i32 {
  if (fieldType == SEC_FIELD_F64 || fieldType == SEC_FIELD_I32) return TAB_COL_NUMBER;
  if (fieldType == SEC_FIELD_ENUM) return TAB_COL_ENUM;
  if (fieldType == SEC_FIELD_IDENTIFIER) return TAB_COL_REFERENCE;
  return TAB_COL_STRING;
}

function projWriteJsonStr(outBuf: ByteBuffer, ptr: usize, len: i32): void {
  outBuf.writeByte(34);
  if (ptr != 0 && len > 0) {
    unsafe {
      let p = ptr as u8*;
      for (let i: i32 = 0; i < len; i += 1) {
        let c: i32 = p[i] as i32;
        if (c == 34 || c == 92) {
          outBuf.writeByte(92);
          outBuf.writeByte(c);
        } else if (c >= 32) {
          outBuf.writeByte(c);
        }
      }
    }
  }
  outBuf.writeByte(34);
}

function projWriteTabColTypeName(outBuf: ByteBuffer, colType: i32): void {
  unsafe {
    if (colType == TAB_COL_NUMBER) outBuf.writeString("\"number\"" as u8*);
    else if (colType == TAB_COL_BOOLEAN) outBuf.writeString("\"boolean\"" as u8*);
    else if (colType == TAB_COL_ENUM) outBuf.writeString("\"enum\"" as u8*);
    else if (colType == TAB_COL_REFERENCE) outBuf.writeString("\"reference\"" as u8*);
    else outBuf.writeString("\"string\"" as u8*);
  }
}

// Emit TabularSheet JSON descriptor from a SectionSchemaDef.
export function sectionSchemaEmitTabularJson(s: SectionSchemaDef, outBuf: ByteBuffer): i32 {
  let startLen: isize = outBuf.len;
  unsafe {
    outBuf.writeString("{\"id\":" as u8*);
    projWriteJsonStr(outBuf, s.namePtr, s.nameLen);
    outBuf.writeString(",\"affectsTopology\":" as u8*);
    outBuf.writeString(("true" if s.affectsTopology != 0 else "false") as u8*);
    outBuf.writeString(",\"columns\":[" as u8*);
    for (let i: i32 = 0; i < s.fieldCount; i += 1) {
      if (i > 0) outBuf.writeByte(44);
      outBuf.writeString("{\"key\":" as u8*);
      projWriteJsonStr(outBuf, s.fieldNamePtr[i], s.fieldNameLen[i]);
      outBuf.writeString(",\"type\":" as u8*);
      projWriteTabColTypeName(outBuf, sectionFieldToTabularType(s.fieldType[i]));
      outBuf.writeString(",\"optional\":" as u8*);
      outBuf.writeString(("true" if s.fieldOptional[i] != 0 else "false") as u8*);
      outBuf.writeByte(125);
    }
    outBuf.writeString("]}" as u8*);
  }
  return (outBuf.len - startLen) as i32;
}

// ---------------------------------------------------------------------------
// 2D Diagram Projection Configuration
// ---------------------------------------------------------------------------

export const DIAG_LAYOUT_DAGRE: i32 = 0;
export const DIAG_LAYOUT_ELK: i32 = 1;
export const DIAG_LAYOUT_GRID: i32 = 2;
export const DIAG_LAYOUT_FORCE: i32 = 3;
export const DIAG_LAYOUT_TREE: i32 = 4;
export const DIAG_LAYOUT_SEQUENCE: i32 = 5;
export const DIAG_LAYOUT_CIRCULAR: i32 = 6;

export const DIAG_SCHEMA_EXPLICIT: i32 = 0;
export const DIAG_SCHEMA_MODELICA: i32 = 1;
export const DIAG_SCHEMA_POINT: i32 = 2;
export const DIAG_SCHEMA_BOX: i32 = 3;

export const DIAG_ROUTER_MANHATTAN: i32 = 0;
export const DIAG_ROUTER_ORTH: i32 = 1;
export const DIAG_ROUTER_METRO: i32 = 2;
export const DIAG_ROUTER_NORMAL: i32 = 3;
export const DIAG_ROUTER_BEZIER: i32 = 4;

export class DiagramConfig {
  placementSchema: i32;
  autoLayout: i32;
  invertY: i32;

  nodeKindPtr: usize*;
  nodeKindLen: i32*;
  nodeShapePtr: usize*;
  nodeShapeLen: i32*;
  nodeFillPtr: usize*;
  nodeFillLen: i32*;
  nodeStrokePtr: usize*;
  nodeStrokeLen: i32*;
  nodeDefaultW: i32*;
  nodeDefaultH: i32*;
  nodeCount: i32;
  nodeCap: i32;

  edgeKindPtr: usize*;
  edgeKindLen: i32*;
  edgeRouter: i32*;
  edgeStrokePtr: usize*;
  edgeStrokeLen: i32*;
  edgeCount: i32;
  edgeCap: i32;
}

export function diagramConfigNew(
  placementSchema: i32,
  autoLayout: i32,
  invertY: i32
): DiagramConfig {
  let d = new DiagramConfig();
  d.placementSchema = placementSchema;
  d.autoLayout = autoLayout;
  d.invertY = invertY;
  d.nodeCap = 16;
  d.nodeCount = 0;
  d.edgeCap = 16;
  d.edgeCount = 0;
  unsafe {
    d.nodeKindPtr = alloc(16usize * 8usize) as usize*;
    d.nodeKindLen = alloc(16usize * 4usize) as i32*;
    d.nodeShapePtr = alloc(16usize * 8usize) as usize*;
    d.nodeShapeLen = alloc(16usize * 4usize) as i32*;
    d.nodeFillPtr = alloc(16usize * 8usize) as usize*;
    d.nodeFillLen = alloc(16usize * 4usize) as i32*;
    d.nodeStrokePtr = alloc(16usize * 8usize) as usize*;
    d.nodeStrokeLen = alloc(16usize * 4usize) as i32*;
    d.nodeDefaultW = alloc(16usize * 4usize) as i32*;
    d.nodeDefaultH = alloc(16usize * 4usize) as i32*;
    d.edgeKindPtr = alloc(16usize * 8usize) as usize*;
    d.edgeKindLen = alloc(16usize * 4usize) as i32*;
    d.edgeRouter = alloc(16usize * 4usize) as i32*;
    d.edgeStrokePtr = alloc(16usize * 8usize) as usize*;
    d.edgeStrokeLen = alloc(16usize * 4usize) as i32*;
  }
  return d;
}

export function diagramAddNodeSpec(
  d: DiagramConfig,
  kindPtr: usize,
  kindLen: i32,
  shapePtr: usize,
  shapeLen: i32,
  fillPtr: usize,
  fillLen: i32,
  strokePtr: usize,
  strokeLen: i32,
  defaultW: i32,
  defaultH: i32
): i32 {
  unsafe {
    if (d.nodeCount >= d.nodeCap) {
      let nc: i32 = d.nodeCap * 2;
      let kp = alloc((nc as usize) * 8usize) as usize*;
      let kl = alloc((nc as usize) * 4usize) as i32*;
      let sp = alloc((nc as usize) * 8usize) as usize*;
      let sl = alloc((nc as usize) * 4usize) as i32*;
      let fp = alloc((nc as usize) * 8usize) as usize*;
      let fl = alloc((nc as usize) * 4usize) as i32*;
      let tp = alloc((nc as usize) * 8usize) as usize*;
      let tl = alloc((nc as usize) * 4usize) as i32*;
      let dw = alloc((nc as usize) * 4usize) as i32*;
      let dh = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < d.nodeCount; i += 1) {
        kp[i] = d.nodeKindPtr[i];
        kl[i] = d.nodeKindLen[i];
        sp[i] = d.nodeShapePtr[i];
        sl[i] = d.nodeShapeLen[i];
        fp[i] = d.nodeFillPtr[i];
        fl[i] = d.nodeFillLen[i];
        tp[i] = d.nodeStrokePtr[i];
        tl[i] = d.nodeStrokeLen[i];
        dw[i] = d.nodeDefaultW[i];
        dh[i] = d.nodeDefaultH[i];
      }
      d.nodeKindPtr = kp;
      d.nodeKindLen = kl;
      d.nodeShapePtr = sp;
      d.nodeShapeLen = sl;
      d.nodeFillPtr = fp;
      d.nodeFillLen = fl;
      d.nodeStrokePtr = tp;
      d.nodeStrokeLen = tl;
      d.nodeDefaultW = dw;
      d.nodeDefaultH = dh;
      d.nodeCap = nc;
    }
    let idx: i32 = d.nodeCount;
    d.nodeKindPtr[idx] = kindPtr;
    d.nodeKindLen[idx] = kindLen;
    d.nodeShapePtr[idx] = shapePtr;
    d.nodeShapeLen[idx] = shapeLen;
    d.nodeFillPtr[idx] = fillPtr;
    d.nodeFillLen[idx] = fillLen;
    d.nodeStrokePtr[idx] = strokePtr;
    d.nodeStrokeLen[idx] = strokeLen;
    d.nodeDefaultW[idx] = defaultW;
    d.nodeDefaultH[idx] = defaultH;
    d.nodeCount = idx + 1;
    return idx;
  }
}

export function diagramAddEdgeSpec(
  d: DiagramConfig,
  kindPtr: usize,
  kindLen: i32,
  router: i32,
  strokePtr: usize,
  strokeLen: i32
): i32 {
  unsafe {
    if (d.edgeCount >= d.edgeCap) {
      let nc: i32 = d.edgeCap * 2;
      let kp = alloc((nc as usize) * 8usize) as usize*;
      let kl = alloc((nc as usize) * 4usize) as i32*;
      let rt = alloc((nc as usize) * 4usize) as i32*;
      let sp = alloc((nc as usize) * 8usize) as usize*;
      let sl = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < d.edgeCount; i += 1) {
        kp[i] = d.edgeKindPtr[i];
        kl[i] = d.edgeKindLen[i];
        rt[i] = d.edgeRouter[i];
        sp[i] = d.edgeStrokePtr[i];
        sl[i] = d.edgeStrokeLen[i];
      }
      d.edgeKindPtr = kp;
      d.edgeKindLen = kl;
      d.edgeRouter = rt;
      d.edgeStrokePtr = sp;
      d.edgeStrokeLen = sl;
      d.edgeCap = nc;
    }
    let idx: i32 = d.edgeCount;
    d.edgeKindPtr[idx] = kindPtr;
    d.edgeKindLen[idx] = kindLen;
    d.edgeRouter[idx] = router;
    d.edgeStrokePtr[idx] = strokePtr;
    d.edgeStrokeLen[idx] = strokeLen;
    d.edgeCount = idx + 1;
    return idx;
  }
}

export function diagramConfigEmitJson(d: DiagramConfig, outBuf: ByteBuffer): i32 {
  let startLen: isize = outBuf.len;
  unsafe {
    outBuf.writeString("{\"schema\":" as u8*);
    outBuf.writeDecimalI32(d.placementSchema);
    outBuf.writeString(",\"autoLayout\":" as u8*);
    outBuf.writeDecimalI32(d.autoLayout);
    outBuf.writeString(",\"invertY\":" as u8*);
    outBuf.writeString(("true" if d.invertY != 0 else "false") as u8*);
    outBuf.writeString(",\"nodes\":[" as u8*);
    for (let i: i32 = 0; i < d.nodeCount; i += 1) {
      if (i > 0) outBuf.writeByte(44);
      outBuf.writeString("{\"kind\":" as u8*);
      projWriteJsonStr(outBuf, d.nodeKindPtr[i], d.nodeKindLen[i]);
      outBuf.writeString(",\"shape\":" as u8*);
      projWriteJsonStr(outBuf, d.nodeShapePtr[i], d.nodeShapeLen[i]);
      outBuf.writeString(",\"w\":" as u8*);
      outBuf.writeDecimalI32(d.nodeDefaultW[i]);
      outBuf.writeString(",\"h\":" as u8*);
      outBuf.writeDecimalI32(d.nodeDefaultH[i]);
      outBuf.writeByte(125);
    }
    outBuf.writeString("],\"edges\":[" as u8*);
    for (let i: i32 = 0; i < d.edgeCount; i += 1) {
      if (i > 0) outBuf.writeByte(44);
      outBuf.writeString("{\"kind\":" as u8*);
      projWriteJsonStr(outBuf, d.edgeKindPtr[i], d.edgeKindLen[i]);
      outBuf.writeString(",\"router\":" as u8*);
      outBuf.writeDecimalI32(d.edgeRouter[i]);
      outBuf.writeByte(125);
    }
    outBuf.writeString("]}" as u8*);
  }
  return (outBuf.len - startLen) as i32;
}

// ---------------------------------------------------------------------------
// UI Panel, Stencil & Action Manifests + Container Archive Metadata
// ---------------------------------------------------------------------------

export const UI_TARGET_VSCODE: i32 = 1;
export const UI_TARGET_EDITOR: i32 = 2;
export const UI_TARGET_ARTIFACT: i32 = 4;

export const UI_MODE_WORKBENCH: i32 = 0;
export const UI_MODE_INSPECTOR: i32 = 1;
export const UI_MODE_ARTIFACT: i32 = 2;

export const ACT_CAT_TRANSFORM: i32 = 0;
export const ACT_CAT_SIMULATE: i32 = 1;
export const ACT_CAT_QUERY: i32 = 2;
export const ACT_CAT_VERIFY: i32 = 3;
export const ACT_CAT_GEOMETRY: i32 = 4;
export const ACT_CAT_EXPORT: i32 = 5;
export const ACT_CAT_CUSTOM: i32 = 6;

export class UiPanelDecl {
  idPtr: usize;
  idLen: i32;
  titlePtr: usize;
  titleLen: i32;
  entryPtr: usize;
  entryLen: i32;
  targetMask: i32;
  defaultMode: i32;
}

export class ActionDecl {
  idPtr: usize;
  idLen: i32;
  category: i32;
  outputTypePtr: usize;
  outputTypeLen: i32;
}

export class ContainerEntryMeta {
  namePtr: usize;
  nameLen: i32;
  size: i32;
  compressedSize: i32;
  isDirectory: i32;
  compressionMethod: i32;
}

export function uiPanelEmitJson(p: UiPanelDecl, outBuf: ByteBuffer): i32 {
  let startLen: isize = outBuf.len;
  unsafe {
    outBuf.writeString("{\"id\":" as u8*);
    projWriteJsonStr(outBuf, p.idPtr, p.idLen);
    outBuf.writeString(",\"title\":" as u8*);
    projWriteJsonStr(outBuf, p.titlePtr, p.titleLen);
    outBuf.writeString(",\"entry\":" as u8*);
    projWriteJsonStr(outBuf, p.entryPtr, p.entryLen);
    outBuf.writeString(",\"targets\":" as u8*);
    outBuf.writeDecimalI32(p.targetMask);
    outBuf.writeString(",\"mode\":" as u8*);
    outBuf.writeDecimalI32(p.defaultMode);
    outBuf.writeByte(125);
  }
  return (outBuf.len - startLen) as i32;
}
