// SPDX-License-Identifier: AGPL-3.0-or-later
// Lossless OMG SysML v2 JSON-LD (.sysmlx) & SSP SystemStructureDescription XML Interchange.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import {
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
  stdBufU32,
} from "../../std/text/buf";
import { inflateDeflate } from "../../std/text/inflate";
import { sha256Compute, sha256ToHex } from "../../std/knowledge/ontology-ext";
import { CstArena } from "../../dsl/linear-cst";
import {
  MsValue,
  VAL_ARRAY,
  VAL_OBJECT,
  VAL_STR,
  valArrGet,
  valArrLen,
  valObjGet,
} from "../../std/data/value";
import { parseJson } from "../../std/data/json";
import {
  REL_ALLOCATES,
  REL_CONNECTS,
  REL_DISJOINT,
  REL_IMPORT,
  REL_REDEFINES,
  REL_SATISFIES,
  REL_SPECIALIZES,
  REL_TRANSITIONS,
  REL_TYPED_BY,
  REL_VERIFIES,
  SYF_ABSTRACT,
  SYF_CONJUGATED,
  SYF_DERIVED,
  SYF_IN,
  SYF_OUT,
  SYF_READONLY,
  SYM_ALIAS,
  SYM_DEF,
  SYM_IMPORT,
  SYM_PACKAGE,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "./indexer";

function emitJsonEscaped(b: usize, ptr: usize, len: i32): void {
  stdBufByte(b, 34); // '"'
  if (ptr != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(ptr + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(b, 92);
        stdBufByte(b, c);
      } else if (c == 10) {
        stdBufByte(b, 92);
        stdBufByte(b, 110);
      } else if (c >= 32) {
        stdBufByte(b, c);
      }
    }
  }
  stdBufByte(b, 34);
}

function emitQuotedLit(b: usize, s: ptr<u8>): void {
  stdBufByte(b, 34);
  stdBufStr(b, s);
  stdBufByte(b, 34);
}

function emitJsonKey(b: usize, key: ptr<u8>): void {
  stdBufByte(b, 34);
  stdBufStr(b, key);
  stdBufByte(b, 34);
  stdBufStr(b, ": " as ptr<u8>);
}

function emitNl(b: usize): void {
  stdBufByte(b, 10);
}

// Serialize indexed SysML v2 model into OMG JSON-LD (.sysmlx)
export function sysmlExportSysmlx(tp: usize): usize {
  let b: usize = stdBufNew(4096);
  stdBufByte(b, 123);
  emitNl(b);
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "@context" as ptr<u8>);
  emitQuotedLit(b, "https://www.omg.org/spec/SysML/20230201" as ptr<u8>);
  stdBufByte(b, 44);
  emitNl(b);
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "elements" as ptr<u8>);
  stdBufByte(b, 91);
  emitNl(b);

  if (tp != 0) {
    let tbl: SysmlTable = (tp as SysmlTable);
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = ((sysmlSymPtr(tp, i)) as SysmlSymEntry);
      if (i > 0) {
        stdBufByte(b, 44);
        emitNl(b);
      }
      stdBufStr(b, "    {" as ptr<u8>);
      emitJsonKey(b, "@id" as ptr<u8>);
      stdBufByte(b, 34);
      stdBufStr(b, "el-" as ptr<u8>);
      stdBufI32(b, se.symId);
      stdBufByte(b, 34);

      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "@type" as ptr<u8>);
      if (se.kind == SYM_PACKAGE) emitQuotedLit(b, "Package" as ptr<u8>);
      else if (se.kind == SYM_DEF) emitQuotedLit(b, "Definition" as ptr<u8>);
      else emitQuotedLit(b, "Usage" as ptr<u8>);

      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "elementKind" as ptr<u8>);
      if (se.elemKwId >= 0) emitJsonEscaped(b, sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId));
      else emitQuotedLit(b, "element" as ptr<u8>);

      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "declaredName" as ptr<u8>);
      if (se.nameId >= 0) emitJsonEscaped(b, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
      else stdBufStr(b, "null" as ptr<u8>);

      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "qualifiedName" as ptr<u8>);
      if (se.qNameId >= 0) emitJsonEscaped(b, sysmlStrPtr(tp, se.qNameId), sysmlStrLen(tp, se.qNameId));
      else stdBufStr(b, "null" as ptr<u8>);

      if (se.typeNameId >= 0) {
        stdBufStr(b, ", " as ptr<u8>);
        emitJsonKey(b, "type" as ptr<u8>);
        emitJsonEscaped(b, sysmlStrPtr(tp, se.typeNameId), sysmlStrLen(tp, se.typeNameId));
      }
      if (se.superNameId >= 0) {
        stdBufStr(b, ", " as ptr<u8>);
        emitJsonKey(b, "specializes" as ptr<u8>);
        emitJsonEscaped(b, sysmlStrPtr(tp, se.superNameId), sysmlStrLen(tp, se.superNameId));
      }
      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "parentId" as ptr<u8>);
      stdBufI32(b, se.parentId);
      stdBufByte(b, 125);
    }
  }
  emitNl(b);
  stdBufStr(b, "  ]" as ptr<u8>);
  emitNl(b);
  stdBufByte(b, 125);
  emitNl(b);
  return b;
}

// Import .sysmlx JSON-LD back into textual SysML v2 source
export function sysmlImportSysmlx(jsonPtr: usize, jsonLen: i32): usize {
  let out: usize = stdBufNew(2048);
  let root: MsValue = parseJson(jsonPtr, jsonLen);
  if (root.tag != VAL_OBJECT) return out;
  let elems: MsValue = valObjGet(root, "elements" as ptr<u8>, 8);
  if (elems.tag != VAL_ARRAY) return out;

  let n: i32 = valArrLen(elems);
  for (let i: i32 = 0; i < n; i += 1) {
    let el: MsValue = valArrGet(elems, i);
    if (el.tag != VAL_OBJECT) continue;
    let ty: MsValue = valObjGet(el, "@type" as ptr<u8>, 5);
    let kw: MsValue = valObjGet(el, "elementKind" as ptr<u8>, 11);
    let nm: MsValue = valObjGet(el, "declaredName" as ptr<u8>, 12);
    let fType: MsValue = valObjGet(el, "type" as ptr<u8>, 4);
    let fSup: MsValue = valObjGet(el, "specializes" as ptr<u8>, 11);
    let parentV: MsValue = valObjGet(el, "parentId" as ptr<u8>, 8);

    // Emit top-level elements cleanly (or indented if nested)
    if ((parentV.iVal as i32) >= 0) stdBufStr(out, "  " as ptr<u8>);
    if (ty.tag == VAL_STR && stdSliceEq(ty.ptrVal, ty.len, "Package" as usize, 7)) {
      stdBufStr(out, "package " as ptr<u8>);
      if (nm.tag == VAL_STR) stdBufSlice(out, nm.ptrVal, nm.len);
      stdBufStr(out, " {}" as ptr<u8>);
      emitNl(out);
    } else {
      if (kw.tag == VAL_STR) stdBufSlice(out, kw.ptrVal, kw.len);
      else stdBufStr(out, "part" as ptr<u8>);
      if (ty.tag == VAL_STR && stdSliceEq(ty.ptrVal, ty.len, "Definition" as usize, 10)) {
        stdBufStr(out, " def" as ptr<u8>);
      }
      if (nm.tag == VAL_STR) {
        stdBufStr(out, " " as ptr<u8>);
        stdBufSlice(out, nm.ptrVal, nm.len);
      }
      if (fSup.tag == VAL_STR) {
        stdBufStr(out, " :> " as ptr<u8>);
        stdBufSlice(out, fSup.ptrVal, fSup.len);
      }
      if (fType.tag == VAL_STR) {
        stdBufStr(out, " : " as ptr<u8>);
        stdBufSlice(out, fType.ptrVal, fType.len);
      }
      stdBufByte(out, 59);
      emitNl(out);
    }
  }
  return out;
}

// Export SSP SystemStructureDescription (.ssd) XML manifest from SysML v2 architecture
export function sysmlExportSspManifest(tp: usize): usize {
  let b: usize = stdBufNew(2048);
  stdBufStr(b, "<?xml version=" as ptr<u8>);
  emitQuotedLit(b, "1.0" as ptr<u8>);
  stdBufStr(b, " encoding=" as ptr<u8>);
  emitQuotedLit(b, "UTF-8" as ptr<u8>);
  stdBufStr(b, "?>" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "<ssd:SystemStructureDescription version=" as ptr<u8>);
  emitQuotedLit(b, "1.0" as ptr<u8>);
  stdBufStr(b, " name=" as ptr<u8>);
  emitQuotedLit(b, "SysMLSystem" as ptr<u8>);
  stdBufStr(b, " xmlns:ssd=" as ptr<u8>);
  emitQuotedLit(b, "http://ssp-standard.org/SSP1/SystemStructureDescription" as ptr<u8>);
  stdBufByte(b, 62);
  emitNl(b);
  stdBufStr(b, "  <ssd:System name=" as ptr<u8>);
  emitQuotedLit(b, "RootSystem" as ptr<u8>);
  stdBufByte(b, 62);
  emitNl(b);
  stdBufStr(b, "    <ssd:Elements>" as ptr<u8>);
  emitNl(b);
  if (tp != 0) {
    let tbl: SysmlTable = (tp as SysmlTable);
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = ((sysmlSymPtr(tp, i)) as SysmlSymEntry);
      if (se.kind != SYM_DEF && se.kind != SYM_USAGE) continue;
      if (se.nameId < 0) continue;
      if (se.elemKwId >= 0 && stdSliceEq(sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId), "part" as usize, 4)) {
        stdBufStr(b, "      <ssd:Component type=" as ptr<u8>);
        emitQuotedLit(b, "application/x-fmu-sharedlibrary" as ptr<u8>);
        stdBufStr(b, " name=" as ptr<u8>);
        stdBufByte(b, 34);
        stdBufSlice(b, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
        stdBufByte(b, 34);
        stdBufStr(b, " source=" as ptr<u8>);
        stdBufByte(b, 34);
        stdBufStr(b, "resources/" as ptr<u8>);
        stdBufSlice(b, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
        stdBufStr(b, ".fmu" as ptr<u8>);
        stdBufByte(b, 34);
        stdBufStr(b, "/>" as ptr<u8>);
        emitNl(b);
      }
    }
  }
  stdBufStr(b, "    </ssd:Elements>" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "  </ssd:System>" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "</ssd:SystemStructureDescription>" as ptr<u8>);
  emitNl(b);
  return b;
}

function emitXmlEscaped(b: usize, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (c == 38) stdBufStr(b, "&amp;" as ptr<u8>);
    else if (c == 60) stdBufStr(b, "&lt;" as ptr<u8>);
    else if (c == 62) stdBufStr(b, "&gt;" as ptr<u8>);
    else if (c == 34) stdBufStr(b, "&quot;" as ptr<u8>);
    else if (c == 39) stdBufStr(b, "&apos;" as ptr<u8>);
    else if (c >= 32) stdBufByte(b, c);
  }
}

function emitXmlAttrStrId(b: usize, tp: usize, key: ptr<u8>, strId: i32): void {
  if (strId < 0) return;
  stdBufByte(b, 32);
  stdBufStr(b, key);
  stdBufByte(b, 61);
  stdBufByte(b, 34);
  emitXmlEscaped(b, sysmlStrPtr(tp, strId), sysmlStrLen(tp, strId));
  stdBufByte(b, 34);
}

function emitXmlAttrLit(b: usize, key: ptr<u8>, val: ptr<u8>): void {
  stdBufByte(b, 32);
  stdBufStr(b, key);
  stdBufByte(b, 61);
  stdBufByte(b, 34);
  stdBufStr(b, val);
  stdBufByte(b, 34);
}

function kwEqLit(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function xmiTypeForSym(tp: usize, se: SysmlSymEntry): ptr<u8> {
  if (se.kind == SYM_PACKAGE) {
    if (kwEqLit(tp, se.elemKwId, "namespace" as ptr<u8>, 9)) return "kerml:Namespace" as ptr<u8>;
    return "sysml:Package" as ptr<u8>;
  }
  if (se.kind == SYM_ALIAS) return "kerml:Membership" as ptr<u8>;
  if (se.kind == SYM_IMPORT) return "kerml:NamespaceImport" as ptr<u8>;

  let isDef: bool = se.kind == SYM_DEF;
  if (kwEqLit(tp, se.elemKwId, "part" as ptr<u8>, 4)) return ("sysml:PartDefinition" if isDef else "sysml:PartUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "port" as ptr<u8>, 4)) return ("sysml:PortDefinition" if isDef else "sysml:PortUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "attribute" as ptr<u8>, 9)) return ("sysml:AttributeDefinition" if isDef else "sysml:AttributeUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "item" as ptr<u8>, 4)) return ("sysml:ItemDefinition" if isDef else "sysml:ItemUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "action" as ptr<u8>, 6)) return ("sysml:ActionDefinition" if isDef else "sysml:ActionUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "state" as ptr<u8>, 5)) return ("sysml:StateDefinition" if isDef else "sysml:StateUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "requirement" as ptr<u8>, 11)) return ("sysml:RequirementDefinition" if isDef else "sysml:RequirementUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "constraint" as ptr<u8>, 10)) return ("sysml:ConstraintDefinition" if isDef else "sysml:ConstraintUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "connection" as ptr<u8>, 10)) return ("sysml:ConnectionDefinition" if isDef else "sysml:ConnectionUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "interface" as ptr<u8>, 9)) return ("sysml:InterfaceDefinition" if isDef else "sysml:InterfaceUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "allocation" as ptr<u8>, 10)) return ("sysml:AllocationDefinition" if isDef else "sysml:AllocationUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "calc" as ptr<u8>, 4)) return ("sysml:CalculationDefinition" if isDef else "sysml:CalculationUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "case" as ptr<u8>, 4)) return ("sysml:CaseDefinition" if isDef else "sysml:CaseUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "analysis" as ptr<u8>, 8)) return ("sysml:AnalysisCaseDefinition" if isDef else "sysml:AnalysisCaseUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "verification" as ptr<u8>, 12)) return ("sysml:VerificationCaseDefinition" if isDef else "sysml:VerificationCaseUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "view" as ptr<u8>, 4)) return ("sysml:ViewDefinition" if isDef else "sysml:ViewUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "viewpoint" as ptr<u8>, 9)) return ("sysml:ViewpointDefinition" if isDef else "sysml:ViewpointUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "rendering" as ptr<u8>, 9)) return ("sysml:RenderingDefinition" if isDef else "sysml:RenderingUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "concern" as ptr<u8>, 7)) return ("sysml:ConcernDefinition" if isDef else "sysml:ConcernUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "enum" as ptr<u8>, 4)) return ("sysml:EnumerationDefinition" if isDef else "sysml:EnumerationUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "occurrence" as ptr<u8>, 10)) return ("sysml:OccurrenceDefinition" if isDef else "sysml:OccurrenceUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "flow" as ptr<u8>, 4)) return ("sysml:FlowConnectionDefinition" if isDef else "sysml:FlowConnectionUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "metadata" as ptr<u8>, 8)) return ("sysml:MetadataDefinition" if isDef else "sysml:MetadataUsage") as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "ref" as ptr<u8>, 3)) return "sysml:ReferenceUsage" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "class" as ptr<u8>, 5)) return "kerml:Class" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "struct" as ptr<u8>, 6)) return "kerml:Structure" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "datatype" as ptr<u8>, 8)) return "kerml:DataType" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "classifier" as ptr<u8>, 10)) return "kerml:Classifier" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "assoc" as ptr<u8>, 5)) return "kerml:Association" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "behavior" as ptr<u8>, 8)) return "kerml:Behavior" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "function" as ptr<u8>, 8)) return "kerml:Function" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "predicate" as ptr<u8>, 9)) return "kerml:Predicate" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "interaction" as ptr<u8>, 11)) return "kerml:Interaction" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "metaclass" as ptr<u8>, 9)) return "kerml:Metaclass" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "feature" as ptr<u8>, 7)) return "kerml:Feature" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "step" as ptr<u8>, 4)) return "kerml:Step" as ptr<u8>;
  if (kwEqLit(tp, se.elemKwId, "expr" as ptr<u8>, 4)) return "kerml:Expression" as ptr<u8>;

  return ("sysml:Definition" if isDef else "sysml:Usage") as ptr<u8>;
}

function xmiTypeForRel(kind: i32): ptr<u8> {
  if (kind == REL_SPECIALIZES) return "kerml:Subclassification" as ptr<u8>;
  if (kind == REL_TYPED_BY) return "kerml:FeatureTyping" as ptr<u8>;
  if (kind == REL_REDEFINES) return "kerml:Redefinition" as ptr<u8>;
  if (kind == REL_SATISFIES) return "sysml:SatisfyRequirementUsage" as ptr<u8>;
  if (kind == REL_VERIFIES) return "sysml:VerifyRequirementUsage" as ptr<u8>;
  if (kind == REL_ALLOCATES) return "sysml:AllocationUsage" as ptr<u8>;
  if (kind == REL_CONNECTS) return "sysml:ConnectionUsage" as ptr<u8>;
  if (kind == REL_TRANSITIONS) return "sysml:TransitionUsage" as ptr<u8>;
  if (kind == REL_IMPORT) return "kerml:NamespaceImport" as ptr<u8>;
  if (kind == REL_DISJOINT) return "kerml:Disjoining" as ptr<u8>;
  return "kerml:Relationship" as ptr<u8>;
}

function emitIndentSpaces(b: usize, level: i32): void {
  for (let i: i32 = 0; i < level; i += 1) {
    stdBufStr(b, "  " as ptr<u8>);
  }
}

function emitXmiRel(b: usize, tp: usize, ri: i32, level: i32): void {
  let r: SysmlRelEdge = ((sysmlRelPtr(tp, ri)) as SysmlRelEdge);
  emitIndentSpaces(b, level);
  stdBufStr(b, "<ownedRelationship" as ptr<u8>);
  emitXmlAttrLit(b, "xmi:type" as ptr<u8>, xmiTypeForRel(r.kind));
  stdBufStr(b, " xmi:id=" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, "rel-" as ptr<u8>);
  stdBufI32(b, ri);
  stdBufByte(b, 34);
  if (r.srcNameId >= 0) emitXmlAttrStrId(b, tp, "source" as ptr<u8>, r.srcNameId);
  if (r.tgtNameId >= 0) emitXmlAttrStrId(b, tp, "target" as ptr<u8>, r.tgtNameId);
  if (r.isConjugated != 0) emitXmlAttrLit(b, "isConjugated" as ptr<u8>, "true" as ptr<u8>);
  stdBufStr(b, " />" as ptr<u8>);
  emitNl(b);
}

@unsafe
function emitXmiSymNode(
  b: usize,
  tp: usize,
  symId: i32,
  firstChild: ptr<i32>,
  nextSib: ptr<i32>,
  relHead: ptr<i32>,
  relNext: ptr<i32>,
  level: i32,
  depth: i32
): void {
  if (depth > 64 || symId < 0) return;
  let se: SysmlSymEntry = ((sysmlSymPtr(tp, symId)) as SysmlSymEntry);
  emitIndentSpaces(b, level);
  stdBufStr(b, "<ownedMember" as ptr<u8>);
  emitXmlAttrLit(b, "xmi:type" as ptr<u8>, xmiTypeForSym(tp, se));
  stdBufStr(b, " xmi:id=" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, "el-" as ptr<u8>);
  stdBufI32(b, se.symId);
  stdBufByte(b, 34);

  if (se.nameId >= 0) emitXmlAttrStrId(b, tp, "name" as ptr<u8>, se.nameId);
  if (se.shortNameId >= 0) emitXmlAttrStrId(b, tp, "shortName" as ptr<u8>, se.shortNameId);
  if (se.qNameId >= 0) emitXmlAttrStrId(b, tp, "qualifiedName" as ptr<u8>, se.qNameId);
  emitXmlAttrLit(b, "visibility" as ptr<u8>, "public" as ptr<u8>);

  if (se.flags != 0) {
    stdBufStr(b, " flags=" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufI32(b, se.flags);
    stdBufByte(b, 34);
    if ((se.flags & SYF_ABSTRACT) != 0) emitXmlAttrLit(b, "isAbstract" as ptr<u8>, "true" as ptr<u8>);
    if ((se.flags & SYF_READONLY) != 0) emitXmlAttrLit(b, "isReadOnly" as ptr<u8>, "true" as ptr<u8>);
    if ((se.flags & SYF_DERIVED) != 0) emitXmlAttrLit(b, "isDerived" as ptr<u8>, "true" as ptr<u8>);
    if ((se.flags & SYF_IN) != 0 && (se.flags & SYF_OUT) != 0) emitXmlAttrLit(b, "direction" as ptr<u8>, "inout" as ptr<u8>);
    else if ((se.flags & SYF_IN) != 0) emitXmlAttrLit(b, "direction" as ptr<u8>, "in" as ptr<u8>);
    else if ((se.flags & SYF_OUT) != 0) emitXmlAttrLit(b, "direction" as ptr<u8>, "out" as ptr<u8>);
    if ((se.flags & SYF_CONJUGATED) != 0) emitXmlAttrLit(b, "isConjugated" as ptr<u8>, "true" as ptr<u8>);
  }
  if (se.typeNameId >= 0) emitXmlAttrStrId(b, tp, "type" as ptr<u8>, se.typeNameId);
  if (se.superNameId >= 0) emitXmlAttrStrId(b, tp, "specializes" as ptr<u8>, se.superNameId);

  let fc: i32 = firstChild[symId];
  let fr: i32 = relHead[symId];
  if (fc < 0 && fr < 0) {
    stdBufStr(b, " />" as ptr<u8>);
    emitNl(b);
    return;
  }

  stdBufByte(b, 62);
  emitNl(b);

  let ri: i32 = fr;
  while (ri >= 0) {
    emitXmiRel(b, tp, ri, level + 1);
    ri = relNext[ri];
  }

  let ch: i32 = fc;
  while (ch >= 0) {
    emitXmiSymNode(b, tp, ch, firstChild, nextSib, relHead, relNext, level + 1, depth + 1);
    ch = nextSib[ch];
  }

  emitIndentSpaces(b, level);
  stdBufStr(b, "</ownedMember>" as ptr<u8>);
  emitNl(b);
}

// Export OMG XMI 2.5.1 serialization walking SysmlTable packages/defs/usages/relationships
@unsafe
export function sysmlExportXmi(tp: usize): usize {
  let b: usize = stdBufNew(4096);
  stdBufStr(b, "<?xml version=" as ptr<u8>);
  emitQuotedLit(b, "1.0" as ptr<u8>);
  stdBufStr(b, " encoding=" as ptr<u8>);
  emitQuotedLit(b, "UTF-8" as ptr<u8>);
  stdBufStr(b, "?>" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "<xmi:XMI xmlns:xmi=" as ptr<u8>);
  emitQuotedLit(b, "http://www.omg.org/spec/XMI/20131001" as ptr<u8>);
  stdBufStr(b, " xmlns:sysml=" as ptr<u8>);
  emitQuotedLit(b, "https://www.omg.org/spec/SysML/20250201" as ptr<u8>);
  stdBufStr(b, " xmlns:kerml=" as ptr<u8>);
  emitQuotedLit(b, "https://www.omg.org/spec/KerML/20250201" as ptr<u8>);
  stdBufByte(b, 62);
  emitNl(b);

  if (tp != 0) {
    let tbl: SysmlTable = (tp as SysmlTable);
    let n: i32 = tbl.symCount;
    let rCnt: i32 = tbl.relCount;
    let firstChild: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
    let lastChild: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
    let nextSib: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
    let relHead: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
    let relTail: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
    let relNext: ptr<i32> = stdAlloc((rCnt if rCnt > 0 else 1) * 4) as ptr<i32>;

    for (let i: i32 = 0; i < n; i += 1) {
      firstChild[i] = -1;
      lastChild[i] = -1;
      nextSib[i] = -1;
      relHead[i] = -1;
      relTail[i] = -1;
    }
    for (let i: i32 = 0; i < rCnt; i += 1) {
      relNext[i] = -1;
    }

    let rootHead: i32 = -1;
    let rootTail: i32 = -1;
    for (let i: i32 = 0; i < n; i += 1) {
      let se: SysmlSymEntry = ((sysmlSymPtr(tp, i)) as SysmlSymEntry);
      let pid: i32 = se.parentId;
      if (pid >= 0 && pid < n && pid != i) {
        if (firstChild[pid] < 0) firstChild[pid] = i;
        else nextSib[lastChild[pid]] = i;
        lastChild[pid] = i;
      } else {
        if (rootHead < 0) rootHead = i;
        else nextSib[rootTail] = i;
        rootTail = i;
      }
    }

    let topRelHead: i32 = -1;
    let topRelTail: i32 = -1;
    for (let ri: i32 = 0; ri < rCnt; ri += 1) {
      let r: SysmlRelEdge = ((sysmlRelPtr(tp, ri)) as SysmlRelEdge);
      let oid: i32 = r.ownerSymId;
      if (oid >= 0 && oid < n) {
        if (relHead[oid] < 0) relHead[oid] = ri;
        else relNext[relTail[oid]] = ri;
        relTail[oid] = ri;
      } else {
        if (topRelHead < 0) topRelHead = ri;
        else relNext[topRelTail] = ri;
        topRelTail = ri;
      }
    }

    let curRoot: i32 = rootHead;
    while (curRoot >= 0) {
      emitXmiSymNode(b, tp, curRoot, firstChild, nextSib, relHead, relNext, 1, 0);
      curRoot = nextSib[curRoot];
    }

    let curTopRel: i32 = topRelHead;
    while (curTopRel >= 0) {
      emitXmiRel(b, tp, curTopRel, 1);
      curTopRel = relNext[curTopRel];
    }
  }

  stdBufStr(b, "</xmi:XMI>" as ptr<u8>);
  emitNl(b);
  return b;
}

// Export OMG .kpar container metadata manifest (.meta.json / .project.json style)
@unsafe
export function sysmlExportKparManifest(tp: usize): usize {
  let b: usize = stdBufNew(2048);
  let srcPtr: usize = 0;
  let srcLen: i32 = 0;
  let symCount: i32 = 0;
  let relCount: i32 = 0;
  let pkgNameId: i32 = -1;

  let pkgSymIds: ptr<i32> = 0 as ptr<i32>;
  let pkgCount: i32 = 0;

  if (tp != 0) {
    let tbl: SysmlTable = (tp as SysmlTable);
    symCount = tbl.symCount;
    relCount = tbl.relCount;
    if (tbl.arenaPtr != 0) {
      let ca: CstArena = (tbl.arenaPtr as CstArena);
      srcPtr = ca.srcPtr;
      srcLen = ca.srcLen;
    }
    if (symCount > 0) {
      pkgSymIds = stdAlloc(symCount * 4) as ptr<i32>;
      for (let i: i32 = 0; i < symCount; i += 1) {
        let se: SysmlSymEntry = ((sysmlSymPtr(tp, i)) as SysmlSymEntry);
        if (se.kind == SYM_PACKAGE && se.nameId >= 0) {
          if (pkgNameId < 0 && se.parentId < 0) pkgNameId = se.nameId;
          pkgSymIds[pkgCount] = i;
          pkgCount += 1;
        }
      }
      if (pkgNameId < 0 && pkgCount > 0) {
        pkgNameId = ((sysmlSymPtr(tp, pkgSymIds[0])) as SysmlSymEntry).nameId;
      }
    }
  }

  let scratch: ptr<ScratchPool> = scratchPoolNew(4096);
  let digest32: ptr<u8> = stdAlloc(32) as ptr<u8>;
  let hex64: ptr<u8> = stdAlloc(64) as ptr<u8>;
  sha256Compute(srcPtr, srcLen, digest32, scratch);
  sha256ToHex(digest32, hex64);

  stdBufByte(b, 123);
  emitNl(b);
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "metamodel" as ptr<u8>);
  emitQuotedLit(b, "https://www.omg.org/spec/SysML/20250201" as ptr<u8>);
  stdBufByte(b, 44);
  emitNl(b);

  // .project.json section
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "project" as ptr<u8>);
  stdBufStr(b, "{ " as ptr<u8>);
  emitJsonKey(b, "name" as ptr<u8>);
  if (pkgNameId >= 0) emitJsonEscaped(b, sysmlStrPtr(tp, pkgNameId), sysmlStrLen(tp, pkgNameId));
  else emitQuotedLit(b, "SysMLProject" as ptr<u8>);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "version" as ptr<u8>);
  emitQuotedLit(b, "1.0.0" as ptr<u8>);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "usage" as ptr<u8>);
  stdBufStr(b, "[] }" as ptr<u8>);
  stdBufByte(b, 44);
  emitNl(b);

  // .meta.json package index (deduplicated by qualifiedName)
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "index" as ptr<u8>);
  stdBufByte(b, 123);
  let idxEmitted: i32 = 0;
  for (let i: i32 = 0; i < pkgCount; i += 1) {
    let se: SysmlSymEntry = ((sysmlSymPtr(tp, pkgSymIds[i])) as SysmlSymEntry);
    let keyId: i32 = se.qNameId if se.qNameId >= 0 else se.nameId;
    if (keyId < 0) continue;
    let dup: bool = false;
    for (let j: i32 = 0; j < i; j += 1) {
      let prev: SysmlSymEntry = ((sysmlSymPtr(tp, pkgSymIds[j])) as SysmlSymEntry);
      let prevKeyId: i32 = prev.qNameId if prev.qNameId >= 0 else prev.nameId;
      if (prevKeyId == keyId) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    if (idxEmitted > 0) stdBufStr(b, ", " as ptr<u8>);
    emitJsonEscaped(b, sysmlStrPtr(tp, keyId), sysmlStrLen(tp, keyId));
    stdBufStr(b, ": " as ptr<u8>);
    emitQuotedLit(b, "model.sysml" as ptr<u8>);
    idxEmitted += 1;
  }
  stdBufByte(b, 125);
  stdBufByte(b, 44);
  emitNl(b);

  // Packages summary list
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "packages" as ptr<u8>);
  stdBufByte(b, 91);
  for (let i: i32 = 0; i < pkgCount; i += 1) {
    let se: SysmlSymEntry = ((sysmlSymPtr(tp, pkgSymIds[i])) as SysmlSymEntry);
    let keyId: i32 = se.qNameId if se.qNameId >= 0 else se.nameId;
    if (i > 0) stdBufStr(b, ", " as ptr<u8>);
    emitJsonEscaped(b, sysmlStrPtr(tp, keyId), sysmlStrLen(tp, keyId));
  }
  stdBufByte(b, 93);
  stdBufByte(b, 44);
  emitNl(b);

  // Files summary
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "files" as ptr<u8>);
  stdBufStr(b, "[{" as ptr<u8>);
  emitJsonKey(b, "path" as ptr<u8>);
  emitQuotedLit(b, "model.sysml" as ptr<u8>);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "byteLength" as ptr<u8>);
  stdBufI32(b, srcLen);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "symbolCount" as ptr<u8>);
  stdBufI32(b, symCount);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "relationshipCount" as ptr<u8>);
  stdBufI32(b, relCount);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "checksum" as ptr<u8>);
  stdBufByte(b, 123);
  emitJsonKey(b, "algorithm" as ptr<u8>);
  emitQuotedLit(b, "SHA256" as ptr<u8>);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "value" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufSlice(b, hex64 as usize, 64);
  stdBufByte(b, 34);
  stdBufStr(b, "}}]" as ptr<u8>);
  stdBufByte(b, 44);
  emitNl(b);

  // Top-level .meta.json checksum map
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "checksum" as ptr<u8>);
  stdBufByte(b, 123);
  emitJsonKey(b, "model.sysml" as ptr<u8>);
  stdBufByte(b, 123);
  emitJsonKey(b, "algorithm" as ptr<u8>);
  emitQuotedLit(b, "SHA256" as ptr<u8>);
  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "value" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufSlice(b, hex64 as usize, 64);
  stdBufByte(b, 34);
  stdBufStr(b, "}}" as ptr<u8>);
  emitNl(b);

  stdBufByte(b, 125);
  emitNl(b);
  return b;
}

// --- IEEE 802.3 CRC-32 & Binary ZIP Helpers (.kpar) ---

@inline
function stdBufU16(b: usize, v: i32): void {
  stdBufByte(b, v & 255);
  stdBufByte(b, (v >> 8) & 255);
}

@inline
function readU16LE(p: usize, off: i32): i32 {
  return (load<u8>(p + (off as usize)) as i32) | ((load<u8>(p + ((off + 1) as usize)) as i32) << 8);
}

@inline
function readU32LE(p: usize, off: i32): i32 {
  return (
    (load<u8>(p + (off as usize)) as i32) |
    ((load<u8>(p + ((off + 1) as usize)) as i32) << 8) |
    ((load<u8>(p + ((off + 2) as usize)) as i32) << 16) |
    ((load<u8>(p + ((off + 3) as usize)) as i32) << 24)
  );
}

function crc32Bytes(p: usize, len: i32): i32 {
  let c: i64 = 0xFFFFFFFF as i64;
  let poly: i64 = 0xEDB88320 as i64;
  for (let i: i32 = 0; i < len; i += 1) {
    c = c ^ ((load<u8>(p + (i as usize)) as i64) & (255i64));
    for (let k: i32 = 0; k < 8; k += 1) {
      if ((c & (1i64)) != (0i64)) {
        c = poly ^ ((c >> (1i64)) & (0x7FFFFFFF as i64));
      } else {
        c = (c >> (1i64)) & (0x7FFFFFFF as i64);
      }
    }
  }
  return ((c ^ (0xFFFFFFFF as i64)) & (0xFFFFFFFF as i64)) as i32;
}

function endsWithAscii(p: usize, len: i32, sfx: ptr<u8>, sfxLen: i32): bool {
  if (p == 0 || len < sfxLen) return false;
  return stdSliceEq(p + ((len - sfxLen) as usize), sfxLen, sfx as usize, sfxLen);
}

function writeZipLocalEntry(
  out: usize,
  baseOff: i32,
  namePtr: usize,
  nameLen: i32,
  dataPtr: usize,
  dataLen: i32,
  crcOut: ptr<i32>,
  relOffOut: ptr<i32>
): void {
  let relOff: i32 = stdBufLen(out) - baseOff;
  let crc: i32 = crc32Bytes(dataPtr, dataLen);
  relOffOut[0] = relOff;
  crcOut[0] = crc;

  stdBufU32(out, 0x04034B50); // Local file header signature
  stdBufU16(out, 20);         // Version needed (2.0)
  stdBufU16(out, 0x0800);     // UTF-8 filename flag
  stdBufU16(out, 0);          // Method 0 = stored
  stdBufU16(out, 0);          // Mod time
  stdBufU16(out, 0x0021);     // Mod date (1980-01-01)
  stdBufU32(out, crc);        // CRC-32
  stdBufU32(out, dataLen);    // Compressed size
  stdBufU32(out, dataLen);    // Uncompressed size
  stdBufU16(out, nameLen);    // File name length
  stdBufU16(out, 0);          // Extra field length
  stdBufSlice(out, namePtr, nameLen);
  stdBufSlice(out, dataPtr, dataLen);
}

function writeZipCentralEntry(
  out: usize,
  namePtr: usize,
  nameLen: i32,
  dataLen: i32,
  crc: i32,
  localOff: i32
): void {
  stdBufU32(out, 0x02014B50); // Central directory header signature
  stdBufU16(out, 20);         // Version made by
  stdBufU16(out, 20);         // Version needed
  stdBufU16(out, 0x0800);     // UTF-8 flag
  stdBufU16(out, 0);          // Method 0 = stored
  stdBufU16(out, 0);          // Mod time
  stdBufU16(out, 0x0021);     // Mod date
  stdBufU32(out, crc);        // CRC-32
  stdBufU32(out, dataLen);    // Compressed size
  stdBufU32(out, dataLen);    // Uncompressed size
  stdBufU16(out, nameLen);    // File name length
  stdBufU16(out, 0);          // Extra field length
  stdBufU16(out, 0);          // File comment length
  stdBufU16(out, 0);          // Disk number start
  stdBufU16(out, 0);          // Internal file attributes
  stdBufU32(out, 0);          // External file attributes
  stdBufU32(out, localOff);   // Relative offset of local header
  stdBufSlice(out, namePtr, nameLen);
}

// Export standard OMG .kpar binary ZIP archive (.project.json + .meta.json + model.sysml)
@unsafe
export function sysmlExportKparZip(
  srcPtr: ptr<u8>,
  srcLen: i32,
  metaNamePtr: ptr<u8>,
  metaNameLen: i32,
  out: ptr<Buf>
): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  let baseOff: i32 = stdBufLen(b);

  let sPtr: usize = srcPtr as usize;
  let sLen: i32 = srcLen if srcLen > 0 && sPtr != 0 else 0;

  let projNamePtr: usize = (metaNamePtr as usize) if (metaNamePtr as usize) != 0 && metaNameLen > 0 else ("SysMLProject" as usize);
  let projNameLen: i32 = metaNameLen if (metaNamePtr as usize) != 0 && metaNameLen > 0 else 12;

  // 1. Build .project.json
  let projBuf: StdBuf = stdBufNew(256);
  stdBufByte(projBuf, 123);
  emitJsonKey(projBuf, "name" as ptr<u8>);
  emitJsonEscaped(projBuf, projNamePtr, projNameLen);
  stdBufStr(projBuf, ", " as ptr<u8>);
  emitJsonKey(projBuf, "version" as ptr<u8>);
  emitQuotedLit(projBuf, "1.0.0" as ptr<u8>);
  stdBufStr(projBuf, ", " as ptr<u8>);
  emitJsonKey(projBuf, "usage" as ptr<u8>);
  stdBufStr(projBuf, "[]" as ptr<u8>);
  stdBufByte(projBuf, 125);
  emitNl(projBuf);

  // 2. Build .meta.json with SHA-256 checksum of model.sysml
  let scratch: ptr<ScratchPool> = scratchPoolNew(4096);
  let digest32: ptr<u8> = stdAlloc(32) as ptr<u8>;
  let hex64: ptr<u8> = stdAlloc(64) as ptr<u8>;
  sha256Compute(sPtr, sLen, digest32, scratch);
  sha256ToHex(digest32, hex64);

  let metaBuf: StdBuf = stdBufNew(512);
  stdBufByte(metaBuf, 123);
  emitJsonKey(metaBuf, "metamodel" as ptr<u8>);
  emitQuotedLit(metaBuf, "https://www.omg.org/spec/SysML/20250201" as ptr<u8>);
  stdBufStr(metaBuf, ", " as ptr<u8>);
  emitJsonKey(metaBuf, "project" as ptr<u8>);
  emitJsonEscaped(metaBuf, projNamePtr, projNameLen);
  stdBufStr(metaBuf, ", " as ptr<u8>);
  emitJsonKey(metaBuf, "index" as ptr<u8>);
  stdBufStr(metaBuf, "{}" as ptr<u8>);
  stdBufStr(metaBuf, ", " as ptr<u8>);
  emitJsonKey(metaBuf, "checksum" as ptr<u8>);
  stdBufByte(metaBuf, 123);
  emitJsonKey(metaBuf, "model.sysml" as ptr<u8>);
  stdBufByte(metaBuf, 123);
  emitJsonKey(metaBuf, "algorithm" as ptr<u8>);
  emitQuotedLit(metaBuf, "SHA256" as ptr<u8>);
  stdBufStr(metaBuf, ", " as ptr<u8>);
  emitJsonKey(metaBuf, "value" as ptr<u8>);
  stdBufByte(metaBuf, 34);
  stdBufSlice(metaBuf, hex64 as usize, 64);
  stdBufByte(metaBuf, 34);
  stdBufStr(metaBuf, "}}" as ptr<u8>);
  stdBufByte(metaBuf, 125);
  emitNl(metaBuf);

  // 3. Emit Local File Headers + Stored Payloads
  let crc0: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let off0: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let crc1: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let off1: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let crc2: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let off2: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let n0Ptr: usize = ".project.json" as usize;
  let n0Len: i32 = 13;
  let n1Ptr: usize = ".meta.json" as usize;
  let n1Len: i32 = 10;
  let n2Ptr: usize = "model.sysml" as usize;
  let n2Len: i32 = 11;

  writeZipLocalEntry(b, baseOff, n0Ptr, n0Len, stdBufDataPtr(projBuf), stdBufLen(projBuf), crc0, off0);
  writeZipLocalEntry(b, baseOff, n1Ptr, n1Len, stdBufDataPtr(metaBuf), stdBufLen(metaBuf), crc1, off1);
  writeZipLocalEntry(b, baseOff, n2Ptr, n2Len, sPtr, sLen, crc2, off2);

  // 4. Emit Central Directory
  let cdStart: i32 = stdBufLen(b) - baseOff;
  writeZipCentralEntry(b, n0Ptr, n0Len, stdBufLen(projBuf), crc0[0], off0[0]);
  writeZipCentralEntry(b, n1Ptr, n1Len, stdBufLen(metaBuf), crc1[0], off1[0]);
  writeZipCentralEntry(b, n2Ptr, n2Len, sLen, crc2[0], off2[0]);
  let cdSize: i32 = (stdBufLen(b) - baseOff) - cdStart;

  // 5. Emit End of Central Directory (EOCD)
  stdBufU32(b, 0x06054B50);
  stdBufU16(b, 0);       // Disk number
  stdBufU16(b, 0);       // Central dir start disk
  stdBufU16(b, 3);       // Entries on disk
  stdBufU16(b, 3);       // Total entries
  stdBufU32(b, cdSize);  // Central dir size
  stdBufU32(b, cdStart); // Central dir offset
  stdBufU16(b, 0);       // Comment length

  return stdBufLen(b) - baseOff;
}

// Import OMG .kpar binary ZIP archive (supports stored method 0 & DEFLATE method 8 via std/text/inflate.ms)
@unsafe
export function sysmlImportKparZip(
  zipPtr: ptr<u8>,
  zipLen: i32,
  outSrc: ptr<Buf>,
  outMeta: ptr<Buf>
): i32 {
  let zp: usize = zipPtr as usize;
  if (zp == 0 || zipLen < 22) return -1;

  // Locate EOCD signature 0x06054B50 from end of archive
  let minSearch: i32 = zipLen - 65557;
  if (minSearch < 0) minSearch = 0;
  let eocdOff: i32 = -1;
  let scan: i32 = zipLen - 22;
  while (scan >= minSearch) {
    if (readU32LE(zp, scan) == 0x06054B50) {
      eocdOff = scan;
      break;
    }
    scan -= 1;
  }
  if (eocdOff < 0) return -1;

  let cdSize: i32 = readU32LE(zp, eocdOff + 12);
  let cdOff: i32 = readU32LE(zp, eocdOff + 16);
  if (cdOff < 0 || cdSize < 0 || cdOff + cdSize > zipLen) return -1;

  let scratch: usize = stdAlloc(8192);
  let pos: i32 = cdOff;
  let cdEnd: i32 = cdOff + cdSize;
  let modelFilesFound: i32 = 0;
  let metaFound: i32 = 0;

  while (pos + 46 <= cdEnd && readU32LE(zp, pos) == 0x02014B50) {
    let method: i32 = readU16LE(zp, pos + 10);
    let crcExp: i32 = readU32LE(zp, pos + 16);
    let compSize: i32 = readU32LE(zp, pos + 20);
    let uncompSize: i32 = readU32LE(zp, pos + 24);
    let nameLen: i32 = readU16LE(zp, pos + 28);
    let extraLen: i32 = readU16LE(zp, pos + 30);
    let commentLen: i32 = readU16LE(zp, pos + 32);
    let localOff: i32 = readU32LE(zp, pos + 42);

    if (pos + 46 + nameLen > cdEnd) return -1;
    let namePtr: usize = zp + ((pos + 46) as usize);
    pos += 46 + nameLen + extraLen + commentLen;

    if (nameLen <= 0) continue;
    if ((load<u8>(namePtr + ((nameLen - 1) as usize)) as i32) == 47) continue; // directory entry

    let isMeta: bool =
      stdSliceEq(namePtr, nameLen, ".meta.json" as usize, 10) ||
      endsWithAscii(namePtr, nameLen, "/.meta.json" as ptr<u8>, 11);
    let isModel: bool =
      endsWithAscii(namePtr, nameLen, ".sysml" as ptr<u8>, 6) ||
      endsWithAscii(namePtr, nameLen, ".kerml" as ptr<u8>, 6);
    if (!isMeta && !isModel) continue;

    if (localOff < 0 || localOff + 30 > zipLen || readU32LE(zp, localOff) != 0x04034B50) {
      return -1;
    }
    let lNameLen: i32 = readU16LE(zp, localOff + 26);
    let lExtraLen: i32 = readU16LE(zp, localOff + 28);
    let dataStart: i32 = localOff + 30 + lNameLen + lExtraLen;
    if (compSize < 0 || dataStart + compSize > zipLen) return -1;

    let decPtr: usize = 0;
    let decLen: i32 = 0;
    if (method == 0) {
      decPtr = zp + (dataStart as usize);
      decLen = compSize;
    } else if (method == 8) {
      let cap: i32 = (uncompSize + 64) if uncompSize > 0 else (compSize * 16 + 4096);
      let tmp: usize = stdAlloc(cap);
      let got: i32 = inflateDeflate(zp + (dataStart as usize), compSize, tmp, cap, scratch);
      if (got < 0) return -2;
      decPtr = tmp;
      decLen = got;
    } else {
      return -3;
    }

    if (crcExp != 0 || decLen > 0) {
      if (crc32Bytes(decPtr, decLen) != crcExp) return -4;
    }

    if (isMeta && (outMeta as usize) != 0) {
      let mb: usize = outMeta as usize;
      stdBufSlice(mb, decPtr, decLen);
      metaFound += 1;
    } else if (isModel && (outSrc as usize) != 0) {
      let sb: usize = outSrc as usize;
      let curLen: i32 = stdBufLen(sb);
      if (curLen > 0) {
        let prevData: usize = stdBufDataPtr(sb);
        if ((load<u8>(prevData + ((curLen - 1) as usize)) as i32) != 10) {
          stdBufByte(sb, 10);
        }
      }
      stdBufSlice(sb, decPtr, decLen);
      modelFilesFound += 1;
    }
  }

  return modelFilesFound if modelFilesFound > 0 else (1 if metaFound > 0 else 0);
}

// --- OMG Systems Modeling API v2 REST JSON Serialization ---

function emitApiV2TypeSlice(b: usize, rawPtr: ptr<u8>): void {
  let p: usize = rawPtr as usize;
  if (p == 0) {
    emitQuotedLit(b, "Element" as ptr<u8>);
    return;
  }
  let len: i32 = 0;
  let start: i32 = 0;
  while (true) {
    let ch: i32 = load<u8>(p + (len as usize)) as i32;
    if (ch == 0) break;
    if (ch == 58) start = len + 1;
    len += 1;
  }
  emitJsonEscaped(b, p + (start as usize), len - start);
}

@unsafe
function emitApiV2Element(
  b: usize,
  tp: usize,
  symId: i32,
  relHead: ptr<i32>,
  relNext: ptr<i32>
): void {
  let se: SysmlSymEntry = ((sysmlSymPtr(tp, symId)) as SysmlSymEntry);
  stdBufByte(b, 123);

  emitJsonKey(b, "@type" as ptr<u8>);
  emitApiV2TypeSlice(b, xmiTypeForSym(tp, se));

  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "@id" as ptr<u8>);
  stdBufByte(b, 34);
  stdBufStr(b, "el-" as ptr<u8>);
  stdBufI32(b, se.symId);
  stdBufByte(b, 34);

  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "declaredName" as ptr<u8>);
  if (se.nameId >= 0) emitJsonEscaped(b, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
  else stdBufStr(b, "null" as ptr<u8>);

  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "qualifiedName" as ptr<u8>);
  if (se.qNameId >= 0) emitJsonEscaped(b, sysmlStrPtr(tp, se.qNameId), sysmlStrLen(tp, se.qNameId));
  else stdBufStr(b, "null" as ptr<u8>);

  if (se.shortNameId >= 0) {
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "declaredShortName" as ptr<u8>);
    emitJsonEscaped(b, sysmlStrPtr(tp, se.shortNameId), sysmlStrLen(tp, se.shortNameId));
  }

  if (se.parentId >= 0) {
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "owningNamespace" as ptr<u8>);
    stdBufByte(b, 123);
    emitJsonKey(b, "@id" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, "el-" as ptr<u8>);
    stdBufI32(b, se.parentId);
    stdBufByte(b, 34);
    stdBufByte(b, 125);
  }

  if ((se.flags & SYF_ABSTRACT) != 0) {
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "isAbstract" as ptr<u8>);
    stdBufStr(b, "true" as ptr<u8>);
  }
  if ((se.flags & SYF_READONLY) != 0) {
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "isReadOnly" as ptr<u8>);
    stdBufStr(b, "true" as ptr<u8>);
  }
  if ((se.flags & SYF_DERIVED) != 0) {
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "isDerived" as ptr<u8>);
    stdBufStr(b, "true" as ptr<u8>);
  }
  if ((se.flags & SYF_CONJUGATED) != 0) {
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "isConjugated" as ptr<u8>);
    stdBufStr(b, "true" as ptr<u8>);
  }
  if ((se.flags & (SYF_IN | SYF_OUT)) != 0) {
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "direction" as ptr<u8>);
    if ((se.flags & SYF_IN) != 0 && (se.flags & SYF_OUT) != 0) emitQuotedLit(b, "inout" as ptr<u8>);
    else if ((se.flags & SYF_IN) != 0) emitQuotedLit(b, "in" as ptr<u8>);
    else emitQuotedLit(b, "out" as ptr<u8>);
  }

  stdBufStr(b, ", " as ptr<u8>);
  emitJsonKey(b, "ownedRelationship" as ptr<u8>);
  stdBufByte(b, 91);
  let ri: i32 = relHead[symId];
  let firstR: bool = true;
  while (ri >= 0) {
    let r: SysmlRelEdge = ((sysmlRelPtr(tp, ri)) as SysmlRelEdge);
    if (!firstR) stdBufStr(b, ", " as ptr<u8>);
    firstR = false;
    stdBufByte(b, 123);
    emitJsonKey(b, "@type" as ptr<u8>);
    emitApiV2TypeSlice(b, xmiTypeForRel(r.kind));
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "@id" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, "rel-" as ptr<u8>);
    stdBufI32(b, ri);
    stdBufByte(b, 34);
    stdBufStr(b, ", " as ptr<u8>);
    emitJsonKey(b, "source" as ptr<u8>);
    stdBufStr(b, "[{" as ptr<u8>);
    emitJsonKey(b, "@id" as ptr<u8>);
    stdBufByte(b, 34);
    stdBufStr(b, "el-" as ptr<u8>);
    stdBufI32(b, se.symId);
    stdBufByte(b, 34);
    stdBufStr(b, "}]" as ptr<u8>);
    if (r.tgtNameId >= 0) {
      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "target" as ptr<u8>);
      stdBufStr(b, "[{" as ptr<u8>);
      emitJsonKey(b, "qualifiedName" as ptr<u8>);
      emitJsonEscaped(b, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
      stdBufStr(b, "}]" as ptr<u8>);
    }
    stdBufByte(b, 125);
    ri = relNext[ri];
  }
  stdBufByte(b, 93);
  stdBufByte(b, 125);
}

@unsafe
function buildRelAdjacency(
  tp: usize,
  n: i32,
  rCnt: i32,
  relHead: ptr<i32>,
  relNext: ptr<i32>
): void {
  let relTail: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < (n if n > 0 else 1); i += 1) {
    relHead[i] = -1;
    relTail[i] = -1;
  }
  for (let i: i32 = 0; i < (rCnt if rCnt > 0 else 1); i += 1) {
    relNext[i] = -1;
  }
  for (let ri: i32 = 0; ri < rCnt; ri += 1) {
    let r: SysmlRelEdge = ((sysmlRelPtr(tp, ri)) as SysmlRelEdge);
    let oid: i32 = r.ownerSymId;
    if (oid >= 0 && oid < n) {
      if (relHead[oid] < 0) relHead[oid] = ri;
      else relNext[relTail[oid]] = ri;
      relTail[oid] = ri;
    }
  }
}

// Export OMG Systems Modeling API v2 JSON array of Element payloads
@unsafe
export function sysmlExportApiV2Elements(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  if ((tp as usize) == 0) {
    stdBufStr(b, "[]" as ptr<u8>);
    return 0;
  }
  let tbl: SysmlTable = ((tp as usize) as SysmlTable);
  let n: i32 = tbl.symCount;
  let rCnt: i32 = tbl.relCount;
  let relHead: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
  let relNext: ptr<i32> = stdAlloc((rCnt if rCnt > 0 else 1) * 4) as ptr<i32>;
  buildRelAdjacency(tp as usize, n, rCnt, relHead, relNext);

  stdBufByte(b, 91);
  for (let i: i32 = 0; i < n; i += 1) {
    if (i > 0) stdBufStr(b, ", " as ptr<u8>);
    emitApiV2Element(b, tp as usize, i, relHead, relNext);
  }
  stdBufByte(b, 93);
  return n;
}

// Export OMG Systems Modeling API v2 Commit wrapper JSON (`@type: "Commit"`, `change: [{ DataVersion, payload }]`)
@unsafe
export function sysmlExportApiV2Commit(
  tp: ptr<SysmlTable>,
  projectIdPtr: ptr<u8>,
  projectIdLen: i32,
  out: ptr<Buf>
): i32 {
  if ((out as usize) == 0) return -1;
  let b: usize = out as usize;
  let pidPtr: usize = (projectIdPtr as usize) if (projectIdPtr as usize) != 0 && projectIdLen > 0 else ("sysml2-project" as usize);
  let pidLen: i32 = projectIdLen if (projectIdPtr as usize) != 0 && projectIdLen > 0 else 14;

  stdBufByte(b, 123);
  emitNl(b);
  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "@type" as ptr<u8>);
  emitQuotedLit(b, "Commit" as ptr<u8>);
  stdBufByte(b, 44);
  emitNl(b);

  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "owningProject" as ptr<u8>);
  stdBufByte(b, 123);
  emitJsonKey(b, "@id" as ptr<u8>);
  emitJsonEscaped(b, pidPtr, pidLen);
  stdBufByte(b, 125);
  stdBufByte(b, 44);
  emitNl(b);

  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "description" as ptr<u8>);
  emitQuotedLit(b, "SysML v2 model commit" as ptr<u8>);
  stdBufByte(b, 44);
  emitNl(b);

  stdBufStr(b, "  " as ptr<u8>);
  emitJsonKey(b, "change" as ptr<u8>);
  stdBufByte(b, 91);

  let n: i32 = 0;
  if ((tp as usize) != 0) {
    let tbl: SysmlTable = ((tp as usize) as SysmlTable);
    n = tbl.symCount;
    let rCnt: i32 = tbl.relCount;
    let relHead: ptr<i32> = stdAlloc((n if n > 0 else 1) * 4) as ptr<i32>;
    let relNext: ptr<i32> = stdAlloc((rCnt if rCnt > 0 else 1) * 4) as ptr<i32>;
    buildRelAdjacency(tp as usize, n, rCnt, relHead, relNext);

    for (let i: i32 = 0; i < n; i += 1) {
      if (i > 0) stdBufByte(b, 44);
      emitNl(b);
      stdBufStr(b, "    {" as ptr<u8>);
      emitJsonKey(b, "@type" as ptr<u8>);
      emitQuotedLit(b, "DataVersion" as ptr<u8>);
      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "identity" as ptr<u8>);
      stdBufByte(b, 123);
      emitJsonKey(b, "@id" as ptr<u8>);
      stdBufByte(b, 34);
      stdBufStr(b, "el-" as ptr<u8>);
      stdBufI32(b, i);
      stdBufByte(b, 34);
      stdBufByte(b, 125);
      stdBufStr(b, ", " as ptr<u8>);
      emitJsonKey(b, "payload" as ptr<u8>);
      emitApiV2Element(b, tp as usize, i, relHead, relNext);
      stdBufByte(b, 125);
    }
  }

  if (n > 0) emitNl(b);
  stdBufStr(b, "  ]" as ptr<u8>);
  emitNl(b);
  stdBufByte(b, 125);
  emitNl(b);
  return n;
}
