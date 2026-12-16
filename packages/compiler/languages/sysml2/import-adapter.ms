// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot Import Adapter for SysML v2 / KerML -> PolyglotImportResult (DAE, Ontology, DataTable).

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { tableNew, tablePushPtr } from "../../std/data/table";
import { OntologyModel, ontoClassify, ontoDynamicNew } from "../../std/formal/ontology";
import { LANG_SYSML2, PolyglotImportResult, polyglotResultNew } from "../../std/interop/polyglot-types";
import { sysmlGlrCountCstErrors, sysmlGlrParseArena } from "./glr-tables";
import {
  SYM_DEF,
  SysmlSymEntry,
  SysmlTable,
  sysmlIndexProgram,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "./indexer";
import { sysmlLowerToDae } from "./lower-dae";

export struct SysmlSummaryRow {
  symId: i32;
  kind: i32;
  parentId: i32;
  flags: i32;
  elemKwPtr: usize;
  elemKwLen: i32;
  namePtr: usize;
  nameLen: i32;
  qNamePtr: usize;
  qNameLen: i32;
  typePtr: usize;
  typeLen: i32;
}

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
export fn sysmlExtractTable(tp: usize): usize {
  if (tp == 0) return tableNew(0, 8);
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let count: i32 = tbl.symCount;
  let dt: usize = tableNew(count, 8);
  for (let i: i32 = 0; i < count; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let rp: usize = stdAlloc(sizeof(SysmlSummaryRow));
    let row: SysmlSummaryRow = changetype<SysmlSummaryRow>(rp);
    row.symId = se.symId;
    row.kind = se.kind;
    row.parentId = se.parentId;
    row.flags = se.flags;
    row.elemKwPtr = sysmlStrPtr(tp, se.elemKwId);
    row.elemKwLen = sysmlStrLen(tp, se.elemKwId);
    row.namePtr = sysmlStrPtr(tp, se.nameId);
    row.nameLen = sysmlStrLen(tp, se.nameId);
    row.qNamePtr = sysmlStrPtr(tp, se.qNameId);
    row.qNameLen = sysmlStrLen(tp, se.qNameId);
    row.typePtr = sysmlStrPtr(tp, se.typeNameId);
    row.typeLen = sysmlStrLen(tp, se.typeNameId);
    tablePushPtr(dt, rp);
  }
  return dt;
}

@unsafe
export fn sysml2ImportSource(srcPtr: usize, srcLen: i32, targetPtr: usize, targetLen: i32): usize {
  let resPtr: usize = polyglotResultNew(LANG_SYSML2);
  let r: PolyglotImportResult = changetype<PolyglotImportResult>(resPtr);

  if (srcPtr == 0 || srcLen <= 0) {
    r.errCount = 1;
    r.tablePtr = tableNew(0, 8);
    return resPtr;
  }

  let arenaPtr: usize = sysmlGlrParseArena(srcPtr, srcLen);
  if (arenaPtr == 0) {
    r.errCount = 1;
    r.tablePtr = tableNew(0, 8);
    return resPtr;
  }

  r.errCount = sysmlGlrCountCstErrors(arenaPtr);
  let tp: usize = sysmlIndexProgram(arenaPtr, 0);
  r.auxPtr = tp;

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ontoPtr: usize = tbl.ontoPtr;
  if (ontoPtr == 0) {
    ontoPtr = ontoDynamicNew();
    tbl.ontoPtr = ontoPtr;
  }
  let o: OntologyModel = changetype<OntologyModel>(ontoPtr);
  if (o.symCount <= 1 || tbl.symCount > 4096) {
    ontoClassify(ontoPtr);
  }
  r.ontoPtr = ontoPtr;

  let effTargetPtr: usize = targetPtr;
  let effTargetLen: i32 = targetLen;
  if (effTargetPtr == 0 || effTargetLen <= 0) {
    effTargetPtr = 0;
    effTargetLen = 0;
    // sysmlLowerToDae(tp, 0, 0) selects the first `part def`; fall back to first `calc def` if none exists
    let hasPartDef: bool = false;
    let calcSym: i32 = -1;
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (se.kind != SYM_DEF || se.nameId < 0) continue;
      if (kwIs(tp, se.elemKwId, "part" as ptr<u8>, 4)) {
        hasPartDef = true;
        break;
      }
      if (calcSym < 0 && kwIs(tp, se.elemKwId, "calc" as ptr<u8>, 4)) {
        calcSym = i;
      }
    }
    if (!hasPartDef && calcSym >= 0) {
      let cse: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, calcSym));
      effTargetPtr = sysmlStrPtr(tp, cse.nameId);
      effTargetLen = sysmlStrLen(tp, cse.nameId);
    }
  }

  r.daePtr = sysmlLowerToDae(tp, effTargetPtr, effTargetLen);
  r.tablePtr = sysmlExtractTable(tp);
  return resPtr;
}
