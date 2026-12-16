// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative Diagram, Tabular, Section-Schema, UI Panel, Action, Container & Writeback DSL
// Ported from packages/dsl/src/dsl/{diagram,tabular,ui,action,writeback,container,config}-types.ts & section-schema.ts
import { alloc } from "../stage0/arena";
import { bufByte, bufBytes, bufI32, bufLen, bufStr } from "../src/buf";

// ---------------------------------------------------------------------------
// Bidirectional Writeback Edits (reverse-offset surgical patching)
// ---------------------------------------------------------------------------

export struct WritebackEdit {
  startOffset: i32;
  endOffset: i32;
  textPtr: usize;
  textLen: i32;
}

export struct WritebackBatch {
  editsPtr: usize;
  count: i32;
  cap: i32;
}

export function writebackBatchNew(initCap: i32): usize {
  let cap: i32 = initCap > 8 ? initCap : 16;
  let p: usize = alloc(sizeof(WritebackBatch));
  let b: WritebackBatch = changetype<WritebackBatch>(p);
  b.editsPtr = alloc(cap * sizeof(WritebackEdit));
  b.count = 0;
  b.cap = cap;
  return p;
}

export function writebackAddEdit(
  batchPtr: usize,
  startOffset: i32,
  endOffset: i32,
  textPtr: usize,
  textLen: i32
): i32 {
  if (batchPtr == 0) return -1;
  let b: WritebackBatch = changetype<WritebackBatch>(batchPtr);
  if (b.count >= b.cap) {
    let nc: i32 = b.cap * 2;
    let nb: usize = alloc(nc * sizeof(WritebackEdit));
    let bytes: i32 = b.count * sizeof(WritebackEdit);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(nb + (i as usize), load<u8>(b.editsPtr + (i as usize)));
    }
    b.editsPtr = nb;
    b.cap = nc;
  }
  let idx: i32 = b.count;
  let e: WritebackEdit = changetype<WritebackEdit>(b.editsPtr + ((idx * sizeof(WritebackEdit)) as usize));
  e.startOffset = startOffset;
  e.endOffset = endOffset;
  e.textPtr = textPtr;
  e.textLen = textLen;
  b.count = idx + 1;
  return idx;
}

// Apply all edits in ascending offset order, writing patched source to `outBuf`.
export function writebackApplyEdits(srcPtr: usize, srcLen: i32, batchPtr: usize, outBuf: usize): i32 {
  if (outBuf == 0) return 0;
  if (srcPtr == 0 || srcLen < 0) return 0;
  if (batchPtr == 0) {
    bufBytes(outBuf, srcPtr as ptr<u8>, srcLen);
    return bufLen(outBuf);
  }
  let b: WritebackBatch = changetype<WritebackBatch>(batchPtr);
  if (b.count <= 0) {
    bufBytes(outBuf, srcPtr as ptr<u8>, srcLen);
    return bufLen(outBuf);
  }

  // Sort indices by ascending startOffset (insertion sort for small edit batches)
  let order: ptr<i32> = alloc(b.count * 4) as ptr<i32>;
  for (let i: i32 = 0; i < b.count; i++) order[i] = i;
  for (let i: i32 = 1; i < b.count; i++) {
    let keyIdx: i32 = order[i];
    let keyStart: i32 = changetype<WritebackEdit>(b.editsPtr + ((keyIdx * sizeof(WritebackEdit)) as usize)).startOffset;
    let j: i32 = i - 1;
    while (j >= 0) {
      let curIdx: i32 = order[j];
      let curStart: i32 = changetype<WritebackEdit>(b.editsPtr + ((curIdx * sizeof(WritebackEdit)) as usize)).startOffset;
      if (curStart <= keyStart) break;
      order[j + 1] = curIdx;
      j -= 1;
    }
    order[j + 1] = keyIdx;
  }

  let cursor: i32 = 0;
  for (let i: i32 = 0; i < b.count; i++) {
    let e: WritebackEdit = changetype<WritebackEdit>(b.editsPtr + ((order[i] * sizeof(WritebackEdit)) as usize));
    let s: i32 = e.startOffset < 0 ? 0 : (e.startOffset > srcLen ? srcLen : e.startOffset);
    let end: i32 = e.endOffset < s ? s : (e.endOffset > srcLen ? srcLen : e.endOffset);
    if (s > cursor) {
      bufBytes(outBuf, (srcPtr + (cursor as usize)) as ptr<u8>, s - cursor);
    }
    if (e.textPtr != 0 && e.textLen > 0) {
      bufBytes(outBuf, e.textPtr as ptr<u8>, e.textLen);
    }
    if (end > cursor) cursor = end;
  }
  if (cursor < srcLen) {
    bufBytes(outBuf, (srcPtr + (cursor as usize)) as ptr<u8>, srcLen - cursor);
  }
  return bufLen(outBuf);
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

export struct SectionFieldDef {
  namePtr: usize;
  nameLen: i32;
  fieldType: i32;
  optional: i32;
  affectsTopology: i32;
}

export struct SectionSchemaDef {
  namePtr: usize;
  nameLen: i32;
  kind: i32;
  affectsTopology: i32;
  fieldsPtr: usize;
  fieldCount: i32;
  fieldCap: i32;
}

export function sectionSchemaNew(namePtr: usize, nameLen: i32, kind: i32, affectsTopology: i32): usize {
  let p: usize = alloc(sizeof(SectionSchemaDef));
  let s: SectionSchemaDef = changetype<SectionSchemaDef>(p);
  s.namePtr = namePtr;
  s.nameLen = nameLen;
  s.kind = kind;
  s.affectsTopology = affectsTopology;
  s.fieldCap = 16;
  s.fieldsPtr = alloc(s.fieldCap * sizeof(SectionFieldDef));
  s.fieldCount = 0;
  return p;
}

export function sectionSchemaAddField(
  schemaPtr: usize,
  namePtr: usize,
  nameLen: i32,
  fieldType: i32,
  optional: i32,
  affectsTopology: i32
): i32 {
  if (schemaPtr == 0) return -1;
  let s: SectionSchemaDef = changetype<SectionSchemaDef>(schemaPtr);
  if (s.fieldCount >= s.fieldCap) {
    let nc: i32 = s.fieldCap * 2;
    let nf: usize = alloc(nc * sizeof(SectionFieldDef));
    let bytes: i32 = s.fieldCount * sizeof(SectionFieldDef);
    for (let i: i32 = 0; i < bytes; i++) store<u8>(nf + (i as usize), load<u8>(s.fieldsPtr + (i as usize)));
    s.fieldsPtr = nf;
    s.fieldCap = nc;
  }
  let idx: i32 = s.fieldCount;
  let f: SectionFieldDef = changetype<SectionFieldDef>(s.fieldsPtr + ((idx * sizeof(SectionFieldDef)) as usize));
  f.namePtr = namePtr;
  f.nameLen = nameLen;
  f.fieldType = fieldType;
  f.optional = optional;
  f.affectsTopology = affectsTopology;
  s.fieldCount = idx + 1;
  return idx;
}

export function sectionFieldToTabularType(fieldType: i32): i32 {
  if (fieldType == SEC_FIELD_F64 || fieldType == SEC_FIELD_I32) return TAB_COL_NUMBER;
  if (fieldType == SEC_FIELD_ENUM) return TAB_COL_ENUM;
  if (fieldType == SEC_FIELD_IDENTIFIER) return TAB_COL_REFERENCE;
  return TAB_COL_STRING;
}

function bufJsonStr(b: usize, ptr: usize, len: i32): void {
  bufByte(b, 34);
  if (ptr != 0 && len > 0) {
    let p: ptr<u8> = ptr as ptr<u8>;
    for (let i: i32 = 0; i < len; i++) {
      let c: i32 = p[i] as i32;
      if (c == 34 || c == 92) { bufByte(b, 92); bufByte(b, c); }
      else if (c >= 32) { bufByte(b, c); }
    }
  }
  bufByte(b, 34);
}

function emitTabColTypeName(b: usize, colType: i32): void {
  if (colType == TAB_COL_NUMBER) bufStr(b, "\"number\"");
  else if (colType == TAB_COL_BOOLEAN) bufStr(b, "\"boolean\"");
  else if (colType == TAB_COL_ENUM) bufStr(b, "\"enum\"");
  else if (colType == TAB_COL_REFERENCE) bufStr(b, "\"reference\"");
  else bufStr(b, "\"string\"");
}

// Emit TabularSheet JSON descriptor from a SectionSchemaDef.
export function sectionSchemaEmitTabularJson(schemaPtr: usize, outBuf: usize): i32 {
  if (schemaPtr == 0 || outBuf == 0) return 0;
  let s: SectionSchemaDef = changetype<SectionSchemaDef>(schemaPtr);
  bufStr(outBuf, "{\"id\":");
  bufJsonStr(outBuf, s.namePtr, s.nameLen);
  bufStr(outBuf, ",\"affectsTopology\":");
  bufStr(outBuf, s.affectsTopology != 0 ? "true" : "false");
  bufStr(outBuf, ",\"columns\":[");
  for (let i: i32 = 0; i < s.fieldCount; i++) {
    if (i > 0) bufByte(outBuf, 44);
    let f: SectionFieldDef = changetype<SectionFieldDef>(s.fieldsPtr + ((i * sizeof(SectionFieldDef)) as usize));
    bufStr(outBuf, "{\"key\":");
    bufJsonStr(outBuf, f.namePtr, f.nameLen);
    bufStr(outBuf, ",\"type\":");
    emitTabColTypeName(outBuf, sectionFieldToTabularType(f.fieldType));
    bufStr(outBuf, ",\"optional\":");
    bufStr(outBuf, f.optional != 0 ? "true" : "false");
    bufByte(outBuf, 125);
  }
  bufStr(outBuf, "]}");
  return bufLen(outBuf);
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

export struct DiagramNodeSpec {
  kindPtr: usize;
  kindLen: i32;
  shapePtr: usize;
  shapeLen: i32;
  fillPtr: usize;
  fillLen: i32;
  strokePtr: usize;
  strokeLen: i32;
  defaultW: i32;
  defaultH: i32;
}

export struct DiagramEdgeSpec {
  kindPtr: usize;
  kindLen: i32;
  router: i32;
  strokePtr: usize;
  strokeLen: i32;
}

export struct DiagramConfig {
  placementSchema: i32;
  autoLayout: i32;
  invertY: i32;
  nodesPtr: usize;
  nodeCount: i32;
  nodeCap: i32;
  edgesPtr: usize;
  edgeCount: i32;
  edgeCap: i32;
}

export function diagramConfigNew(placementSchema: i32, autoLayout: i32, invertY: i32): usize {
  let p: usize = alloc(sizeof(DiagramConfig));
  let d: DiagramConfig = changetype<DiagramConfig>(p);
  d.placementSchema = placementSchema;
  d.autoLayout = autoLayout;
  d.invertY = invertY;
  d.nodeCap = 16;
  d.nodesPtr = alloc(d.nodeCap * sizeof(DiagramNodeSpec));
  d.nodeCount = 0;
  d.edgeCap = 16;
  d.edgesPtr = alloc(d.edgeCap * sizeof(DiagramEdgeSpec));
  d.edgeCount = 0;
  return p;
}

export function diagramAddNodeSpec(
  cfgPtr: usize,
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
  if (cfgPtr == 0) return -1;
  let d: DiagramConfig = changetype<DiagramConfig>(cfgPtr);
  if (d.nodeCount >= d.nodeCap) {
    let nc: i32 = d.nodeCap * 2;
    let np: usize = alloc(nc * sizeof(DiagramNodeSpec));
    let bytes: i32 = d.nodeCount * sizeof(DiagramNodeSpec);
    for (let i: i32 = 0; i < bytes; i++) store<u8>(np + (i as usize), load<u8>(d.nodesPtr + (i as usize)));
    d.nodesPtr = np;
    d.nodeCap = nc;
  }
  let idx: i32 = d.nodeCount;
  let n: DiagramNodeSpec = changetype<DiagramNodeSpec>(d.nodesPtr + ((idx * sizeof(DiagramNodeSpec)) as usize));
  n.kindPtr = kindPtr;
  n.kindLen = kindLen;
  n.shapePtr = shapePtr;
  n.shapeLen = shapeLen;
  n.fillPtr = fillPtr;
  n.fillLen = fillLen;
  n.strokePtr = strokePtr;
  n.strokeLen = strokeLen;
  n.defaultW = defaultW;
  n.defaultH = defaultH;
  d.nodeCount = idx + 1;
  return idx;
}

export function diagramAddEdgeSpec(
  cfgPtr: usize,
  kindPtr: usize,
  kindLen: i32,
  router: i32,
  strokePtr: usize,
  strokeLen: i32
): i32 {
  if (cfgPtr == 0) return -1;
  let d: DiagramConfig = changetype<DiagramConfig>(cfgPtr);
  if (d.edgeCount >= d.edgeCap) {
    let nc: i32 = d.edgeCap * 2;
    let np: usize = alloc(nc * sizeof(DiagramEdgeSpec));
    let bytes: i32 = d.edgeCount * sizeof(DiagramEdgeSpec);
    for (let i: i32 = 0; i < bytes; i++) store<u8>(np + (i as usize), load<u8>(d.edgesPtr + (i as usize)));
    d.edgesPtr = np;
    d.edgeCap = nc;
  }
  let idx: i32 = d.edgeCount;
  let e: DiagramEdgeSpec = changetype<DiagramEdgeSpec>(d.edgesPtr + ((idx * sizeof(DiagramEdgeSpec)) as usize));
  e.kindPtr = kindPtr;
  e.kindLen = kindLen;
  e.router = router;
  e.strokePtr = strokePtr;
  e.strokeLen = strokeLen;
  d.edgeCount = idx + 1;
  return idx;
}

export function diagramConfigEmitJson(cfgPtr: usize, outBuf: usize): i32 {
  if (cfgPtr == 0 || outBuf == 0) return 0;
  let d: DiagramConfig = changetype<DiagramConfig>(cfgPtr);
  bufStr(outBuf, "{\"schema\":");
  bufI32(outBuf, d.placementSchema);
  bufStr(outBuf, ",\"autoLayout\":");
  bufI32(outBuf, d.autoLayout);
  bufStr(outBuf, ",\"invertY\":");
  bufStr(outBuf, d.invertY != 0 ? "true" : "false");
  bufStr(outBuf, ",\"nodes\":[");
  for (let i: i32 = 0; i < d.nodeCount; i++) {
    if (i > 0) bufByte(outBuf, 44);
    let n: DiagramNodeSpec = changetype<DiagramNodeSpec>(d.nodesPtr + ((i * sizeof(DiagramNodeSpec)) as usize));
    bufStr(outBuf, "{\"kind\":");
    bufJsonStr(outBuf, n.kindPtr, n.kindLen);
    bufStr(outBuf, ",\"shape\":");
    bufJsonStr(outBuf, n.shapePtr, n.shapeLen);
    bufStr(outBuf, ",\"w\":");
    bufI32(outBuf, n.defaultW);
    bufStr(outBuf, ",\"h\":");
    bufI32(outBuf, n.defaultH);
    bufByte(outBuf, 125);
  }
  bufStr(outBuf, "],\"edges\":[");
  for (let i: i32 = 0; i < d.edgeCount; i++) {
    if (i > 0) bufByte(outBuf, 44);
    let e: DiagramEdgeSpec = changetype<DiagramEdgeSpec>(d.edgesPtr + ((i * sizeof(DiagramEdgeSpec)) as usize));
    bufStr(outBuf, "{\"kind\":");
    bufJsonStr(outBuf, e.kindPtr, e.kindLen);
    bufStr(outBuf, ",\"router\":");
    bufI32(outBuf, e.router);
    bufByte(outBuf, 125);
  }
  bufStr(outBuf, "]}");
  return bufLen(outBuf);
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

export struct UiPanelDecl {
  idPtr: usize;
  idLen: i32;
  titlePtr: usize;
  titleLen: i32;
  entryPtr: usize;
  entryLen: i32;
  targetMask: i32;
  defaultMode: i32;
}

export struct ActionDecl {
  idPtr: usize;
  idLen: i32;
  category: i32;
  outputTypePtr: usize;
  outputTypeLen: i32;
}

export struct ContainerEntryMeta {
  namePtr: usize;
  nameLen: i32;
  size: i32;
  compressedSize: i32;
  isDirectory: i32;
  compressionMethod: i32;
}

export function uiPanelEmitJson(pPtr: usize, outBuf: usize): i32 {
  if (pPtr == 0 || outBuf == 0) return 0;
  let p: UiPanelDecl = changetype<UiPanelDecl>(pPtr);
  bufStr(outBuf, "{\"id\":");
  bufJsonStr(outBuf, p.idPtr, p.idLen);
  bufStr(outBuf, ",\"title\":");
  bufJsonStr(outBuf, p.titlePtr, p.titleLen);
  bufStr(outBuf, ",\"entry\":");
  bufJsonStr(outBuf, p.entryPtr, p.entryLen);
  bufStr(outBuf, ",\"targets\":");
  bufI32(outBuf, p.targetMask);
  bufStr(outBuf, ",\"mode\":");
  bufI32(outBuf, p.defaultMode);
  bufByte(outBuf, 125);
  return bufLen(outBuf);
}
