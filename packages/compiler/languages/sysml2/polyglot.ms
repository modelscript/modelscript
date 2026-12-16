// SPDX-License-Identifier: AGPL-3.0-or-later
// In-Process Polyglot SysML v2 <-> Modelica & Digital Thread Bridge.

import { stdSliceEq } from "../../std/alloc/arena";
import { stdBufByte, stdBufNew, stdBufSlice, stdBufStr } from "../../std/text/buf";
import { wsLinkCorrSlots } from "../../std/incremental/workspace-index";
import { CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  REL_CONNECTS,
  SYM_DEF,
  SYM_PACKAGE,
  SYM_USAGE,
  SYF_IN,
  SYF_OUT,
  SYF_READONLY,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function emitModelicaType(buf: usize, tp: usize, typeNameId: i32): void {
  if (typeNameId < 0) {
    stdBufStr(buf, "Real" as ptr<u8>);
    return;
  }
  let p: usize = sysmlStrPtr(tp, typeNameId);
  let l: i32 = sysmlStrLen(tp, typeNameId);
  if (stdSliceEq(p, l, "Integer" as usize, 7) || stdSliceEq(p, l, "Natural" as usize, 7)) {
    stdBufStr(buf, "Integer" as ptr<u8>);
  } else if (stdSliceEq(p, l, "Boolean" as usize, 7)) {
    stdBufStr(buf, "Boolean" as ptr<u8>);
  } else if (stdSliceEq(p, l, "String" as usize, 6)) {
    stdBufStr(buf, "String" as ptr<u8>);
  } else if (stdSliceEq(p, l, "Real" as usize, 4) || stdSliceEq(p, l, "Length" as usize, 6) || stdSliceEq(p, l, "Mass" as usize, 4) || stdSliceEq(p, l, "Time" as usize, 4) || stdSliceEq(p, l, "Force" as usize, 5) || stdSliceEq(p, l, "Power" as usize, 5)) {
    stdBufStr(buf, "Real" as ptr<u8>);
  } else {
    stdBufSlice(buf, p, l);
  }
}

// Export SysML v2 definitions, parts, attributes, ports, & constraints into Modelica (.mo) source
export fn sysmlToModelicaSource(tp: usize): usize {
  let out: usize = stdBufNew(4096);
  stdBufStr(out, "// Auto-generated from SysML v2 via @modelscript/compiler polyglot TGG" as ptr<u8>);
  stdBufByte(out, 10);
  if (tp == 0) return out;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ca: CstArena = changetype<CstArena>(tbl.arenaPtr);

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.kind != SYM_DEF || se.nameId < 0) continue;

    let isPort: bool = kwIs(tp, se.elemKwId, "port" as ptr<u8>, 4);
    let isPart: bool = kwIs(tp, se.elemKwId, "part" as ptr<u8>, 4) || kwIs(tp, se.elemKwId, "item" as ptr<u8>, 4);
    let isBlock: bool = kwIs(tp, se.elemKwId, "calc" as ptr<u8>, 4) || kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10);
    if (!isPort && !isPart && !isBlock) continue;

    if (isPort) stdBufStr(out, "connector " as ptr<u8>);
    else if (isBlock) stdBufStr(out, "block " as ptr<u8>);
    else stdBufStr(out, "model " as ptr<u8>);

    let np: usize = sysmlStrPtr(tp, se.nameId);
    let nl: i32 = sysmlStrLen(tp, se.nameId);
    stdBufSlice(out, np, nl);
    stdBufByte(out, 10);

    if (se.superNameId >= 0) {
      stdBufStr(out, "  extends " as ptr<u8>);
      stdBufSlice(out, sysmlStrPtr(tp, se.superNameId), sysmlStrLen(tp, se.superNameId));
      stdBufByte(out, 59);
      stdBufByte(out, 10);
    }

    // Emit member attributes / sub-parts / ports
    for (let j: i32 = 0; j < tbl.symCount; j += 1) {
      let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (ch.parentId != i || ch.nameId < 0) continue;
      if (ch.kind != SYM_USAGE) continue;
      if (
        !kwIs(tp, ch.elemKwId, "attribute" as ptr<u8>, 9) &&
        !kwIs(tp, ch.elemKwId, "part" as ptr<u8>, 4) &&
        !kwIs(tp, ch.elemKwId, "port" as ptr<u8>, 4)
      ) {
        continue;
      }
      stdBufStr(out, "  " as ptr<u8>);
      if ((ch.flags & SYF_READONLY) != 0) stdBufStr(out, "parameter " as ptr<u8>);
      if ((ch.flags & SYF_IN) != 0) stdBufStr(out, "input " as ptr<u8>);
      else if ((ch.flags & SYF_OUT) != 0) stdBufStr(out, "output " as ptr<u8>);
      emitModelicaType(out, tp, ch.typeNameId);
      stdBufStr(out, " " as ptr<u8>);
      stdBufSlice(out, sysmlStrPtr(tp, ch.nameId), sysmlStrLen(tp, ch.nameId));
      if (ch.valCstId >= 0) {
        let chArena: usize = sysmlSymArena(tp, j);
        let vn: CstNode = changetype<CstNode>(cstNodePtr(chArena, ch.valCstId));
        let chSrc: usize = changetype<CstArena>(chArena).srcPtr;
        if (vn.end > vn.start) {
          stdBufStr(out, " = " as ptr<u8>);
          stdBufSlice(out, chSrc + (vn.start as usize), vn.end - vn.start);
        }
      }
      stdBufByte(out, 59);
      stdBufByte(out, 10);
    }

    // Emit connect equations belonging to this part
    let hasConn: bool = false;
    for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
      let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
      if (r.ownerSymId == i && r.kind == REL_CONNECTS && r.srcNameId >= 0 && r.tgtNameId >= 0) {
        if (!hasConn) {
          stdBufStr(out, "equation" as ptr<u8>);
          stdBufByte(out, 10);
          hasConn = true;
        }
        stdBufStr(out, "  connect(" as ptr<u8>);
        stdBufSlice(out, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
        stdBufStr(out, ", " as ptr<u8>);
        stdBufSlice(out, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
        stdBufStr(out, ");" as ptr<u8>);
        stdBufByte(out, 10);
      }
    }

    stdBufStr(out, "end " as ptr<u8>);
    stdBufSlice(out, np, nl);
    stdBufByte(out, 59);
    stdBufByte(out, 10);
    stdBufByte(out, 10);
  }

  return out;
}

// Register correspondence link in shared WorkspaceIndex between a SysML slot & target domain slot
export fn sysmlRegisterCorrespondence(tp: usize, slotA: i32, slotB: i32, relKind: i32): i32 {
  if (tp == 0) return -1;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  return wsLinkCorrSlots(tbl.wsPtr, slotA, slotB, relKind);
}
