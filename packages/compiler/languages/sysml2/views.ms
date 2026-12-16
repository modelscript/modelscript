// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Engineering Views & Matrix Generators:
//   - Bill of Materials (BOM) with recursive multiplicity & mass rollup
//   - Requirements Traceability Matrix (RTM: requirement <- satisfy / verify / allocate)
//   - Interface Control Document (ICD: port, connection, interface, flow endpoints & item types)
//   - View / Expose / Filter projection
// Composes std/data/table.ms, std/data/value.ms, std/data/json.ms, & std/data/csv.ms.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../std/text/buf";
import { floorF64 } from "../../std/math/ad-dual-unboxed";
import { tableGetPtr, tableLen, tableNew, tablePushPtr } from "../../std/data/table";
import { parseF64Slice } from "../../std/data/csv";
import {
  MsValue,
  valArrPush,
  valArray,
  valFloat,
  valInt,
  valObjSet,
  valObject,
  valStr,
} from "../../std/data/value";
import { stringifyJson } from "../../std/data/json";
import { UnitSpec } from "../../std/units/units";
import { CST_ANON_LIST, CstArena, CstNode, cstChildByField, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_F_TARGET,
  CST_R_BLOCK_BODY,
  CST_R_EXPOSE_STMT,
  CST_R_EXPR,
  CST_R_FILTER_STMT,
  CST_R_METADATA_ANN,
  CST_R_NAMESPACE_MEMBER,
  CST_R_PAYLOAD_SPEC,
  CST_R_PREFIX_META,
} from "./glr-tables";
import {
  REL_ALLOCATES,
  REL_CONNECTS,
  REL_SATISFIES,
  REL_SPECIALIZES,
  REL_TYPED_BY,
  REL_VERIFIES,
  SYF_CONJUGATED,
  SYF_IN,
  SYF_OUT,
  SYM_DEF,
  SYM_PACKAGE,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_IDENT,
  SE_NUM,
  SE_STR,
  SE_UNIT,
  SOP_AND,
  SOP_EQ,
  SOP_GE,
  SOP_GT,
  SOP_LE,
  SOP_LT,
  SOP_NEQ,
  SOP_OR,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "./expr-ir";
import { sysmlCollectMembers, sysmlInferUnitSpec, sysmlQueryResolve } from "./queries";

struct BomRow {
  pathPtr: usize;
  pathLen: i32;
  namePtr: usize;
  nameLen: i32;
  typePtr: usize;
  typeLen: i32;
  depth: i32;
  mult: i32;
  totalQty: i32;
  unitMassKg: f64;
  totalMassKg: f64;
}

struct RtmRow {
  reqSymId: i32;
  namePtr: usize;
  nameLen: i32;
  qNamePtr: usize;
  qNameLen: i32;
  satCount: i32;
  satListPtr: usize;
  satListLen: i32;
  verCount: i32;
  verListPtr: usize;
  verListLen: i32;
  allocCount: i32;
  allocListPtr: usize;
  allocListLen: i32;
  statusPtr: usize;
  statusLen: i32;
}

struct IcdRow {
  ownerPtr: usize;
  ownerLen: i32;
  namePtr: usize;
  nameLen: i32;
  kindPtr: usize;
  kindLen: i32;
  srcPtr: usize;
  srcLen: i32;
  tgtPtr: usize;
  tgtLen: i32;
  itemTypePtr: usize;
  itemTypeLen: i32;
}

struct ExposeRow {
  symId: i32;
  namePtr: usize;
  nameLen: i32;
  qNamePtr: usize;
  qNameLen: i32;
  kindPtr: usize;
  kindLen: i32;
  typePtr: usize;
  typeLen: i32;
}

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
function cstrLen(s: ptr<u8>): i32 {
  let n: i32 = 0;
  while (load<u8>((s as usize) + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

@unsafe
function valStrLit(s: ptr<u8>): MsValue {
  return valStr(s as usize, cstrLen(s));
}

@unsafe
function setKeyStr(obj: MsValue, key: ptr<u8>, v: MsValue): void {
  valObjSet(obj, key as usize, cstrLen(key), v);
}

@unsafe
function emitJsonResult(v: MsValue, out: ptr<Buf>): i32 {
  let lenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  lenBox[0] = 0;
  let dp: usize = stringifyJson(v, lenBox as usize);
  let dl: i32 = lenBox[0];
  if (dp != 0 && dl > 0) {
    stdBufSlice(out as usize, dp, dl);
  }
  return 0;
}

@unsafe
function emitCsvField(out: ptr<Buf>, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  let needsQuote: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (c == 44 || c == 34 || c == 10 || c == 13) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) {
    stdBufSlice(out as usize, ptr, len);
    return;
  }
  stdBufByte(out as usize, 34);
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (c == 34) {
      stdBufByte(out as usize, 34);
      stdBufByte(out as usize, 34);
    } else {
      stdBufByte(out as usize, c);
    }
  }
  stdBufByte(out as usize, 34);
}

@unsafe
function emitCsvLit(out: ptr<Buf>, s: ptr<u8>): void {
  let i: i32 = 0;
  while (true) {
    let c: i32 = load<u8>((s as usize) + (i as usize)) as i32;
    if (c == 0) break;
    stdBufByte(out as usize, c);
    i += 1;
  }
}

@unsafe
function emitF64Csv(out: ptr<Buf>, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    emitCsvLit(out, "0.0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(out as usize, 45);
    v = -v;
  }
  if (v < 1.0e-12) {
    emitCsvLit(out, "0.0" as ptr<u8>);
    return;
  }
  let rounded: f64 = v + 0.5e-6;
  let intP: i64 = floorF64(rounded) as i64;
  let fScaled: i32 = floorF64((rounded - (intP as f64)) * 1000000.0) as i32;
  if (fScaled < 0) fScaled = 0;
  if (fScaled > 999999) fScaled = 999999;
  if (intP == (0 as i64)) {
    stdBufByte(out as usize, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let n: i64 = intP;
    while (n > (0 as i64)) {
      tmp[k] = (48 + ((n % (10 as i64)) as i32)) as u8;
      k += 1;
      n = n / (10 as i64);
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(out as usize, tmp[k] as i32);
    }
  }
  stdBufByte(out as usize, 46);
  let digits: ptr<i32> = stdAlloc(6 * 4) as ptr<i32>;
  let dDiv: i32 = 100000;
  let lastNz: i32 = 0;
  for (let di: i32 = 0; di < 6; di += 1) {
    let d: i32 = (fScaled / dDiv) % 10;
    digits[di] = d;
    if (d != 0) lastNz = di;
    dDiv = dDiv / 10;
  }
  for (let di: i32 = 0; di <= lastNz; di += 1) {
    stdBufByte(out as usize, 48 + digits[di]);
  }
}

function allocJoinBytes(aPtr: usize, aLen: i32, sepPtr: usize, sepLen: i32, bPtr: usize, bLen: i32, outLen: ptr<i32>): usize {
  let tot: i32 = aLen + sepLen + bLen;
  let dst: usize = stdAlloc(tot > 0 ? tot + 1 : 1);
  let pos: i32 = 0;
  for (let i: i32 = 0; i < aLen; i += 1) {
    store<u8>(dst + (pos as usize), load<u8>(aPtr + (i as usize)));
    pos += 1;
  }
  for (let i: i32 = 0; i < sepLen; i += 1) {
    store<u8>(dst + (pos as usize), load<u8>(sepPtr + (i as usize)));
    pos += 1;
  }
  for (let i: i32 = 0; i < bLen; i += 1) {
    store<u8>(dst + (pos as usize), load<u8>(bPtr + (i as usize)));
    pos += 1;
  }
  store<u8>(dst + (pos as usize), 0 as u8);
  outLen[0] = pos;
  return dst;
}

@unsafe
function isMassAttrName(tp: usize, nameId: i32): bool {
  if (nameId < 0) return false;
  let p: usize = sysmlStrPtr(tp, nameId);
  let l: i32 = sysmlStrLen(tp, nameId);
  return (
    stdSliceEq(p, l, "mass" as usize, 4) ||
    stdSliceEq(p, l, "massKg" as usize, 6) ||
    stdSliceEq(p, l, "unitMass" as usize, 8) ||
    stdSliceEq(p, l, "unitMassKg" as usize, 10) ||
    stdSliceEq(p, l, "dryMass" as usize, 7)
  );
}

@unsafe
function getDirectPartMassKg(tp: usize, ea: usize, symId: i32): f64 {
  if (symId < 0) return 0.0;
  let members: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let mCnt: i32 = sysmlCollectMembers(tp, symId, members, 64);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  for (let mi: i32 = 0; mi < mCnt; mi += 1) {
    let mSymId: i32 = members[mi];
    let mSe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, mSymId));
    if (!kwIs(tp, mSe.elemKwId, "attribute" as ptr<u8>, 9)) continue;
    let uSpec: usize = sysmlInferUnitSpec(tp, mSymId);
    let isMassUnit: bool = false;
    let scale: f64 = 1.0;
    if (uSpec != 0) {
      let u: UnitSpec = changetype<UnitSpec>(uSpec);
      if (u.kg == 1 && u.m == 0 && u.s == 0 && u.a == 0 && u.k == 0) {
        isMassUnit = true;
        scale = u.scale;
      }
    }
    if (!isMassAttrName(tp, mSe.nameId) && !isMassUnit) continue;
    if (mSe.valCstId >= 0) {
      let eid: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, mSymId), mSe.valCstId);
      let v: f64 = sysmlEvalExpr(ea, eid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0) return v * scale;
      // Fallback: parse numeric literal directly with csv.parseF64Slice
      let a: CstArena = changetype<CstArena>(sysmlSymArena(tp, mSymId));
      let vn: CstNode = changetype<CstNode>(cstNodePtr(sysmlSymArena(tp, mSymId), mSe.valCstId));
      let parsed: f64 = parseF64Slice(a.srcPtr as ptr<u8>, vn.start, vn.end);
      if (parsed != 0.0) return parsed * scale;
    }
  }
  return 0.0;
}

@unsafe
function collectBomChildren(
  tp: usize,
  ea: usize,
  ownerSymId: i32,
  outChildSyms: ptr<i32>,
  maxOut: i32
): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let cnt: i32 = 0;
  // Direct child `part` usages
  for (let i: i32 = 0; i < tbl.symCount && cnt < maxOut; i += 1) {
    let e: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (e.parentId == ownerSymId && e.kind == SYM_USAGE && kwIs(tp, e.elemKwId, "part" as ptr<u8>, 4)) {
      outChildSyms[cnt] = i;
      cnt += 1;
    }
  }
  // If ownerSymId is a typed usage, also inspect its `typeNameId` definition's child parts
  let owner: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, ownerSymId));
  if (owner.typeNameId >= 0) {
    let tSym: i32 = sysmlQueryResolve(tp, owner.parentId, owner.typeNameId);
    if (tSym >= 0 && tSym != ownerSymId) {
      for (let i: i32 = 0; i < tbl.symCount && cnt < maxOut; i += 1) {
        let e: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
        if (e.parentId == tSym && e.kind == SYM_USAGE && kwIs(tp, e.elemKwId, "part" as ptr<u8>, 4)) {
          let dup: bool = false;
          for (let k: i32 = 0; k < cnt; k += 1) {
            if (changetype<SysmlSymEntry>(sysmlSymPtr(tp, outChildSyms[k])).nameId == e.nameId) {
              dup = true;
              break;
            }
          }
          if (!dup) {
            outChildSyms[cnt] = i;
            cnt += 1;
          }
        }
      }
    }
  }
  return cnt;
}

@unsafe
function expandBomNode(
  tp: usize,
  ea: usize,
  dt: usize,
  symId: i32,
  parentPathPtr: usize,
  parentPathLen: i32,
  parentQty: i32,
  depth: i32
): f64 {
  if (symId < 0 || depth > 12) return 0.0;
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  let nPtr: usize = se.nameId >= 0 ? sysmlStrPtr(tp, se.nameId) : ("<part>" as usize);
  let nLen: i32 = se.nameId >= 0 ? sysmlStrLen(tp, se.nameId) : 6;
  let tPtr: usize = se.typeNameId >= 0 ? sysmlStrPtr(tp, se.typeNameId) : ("" as usize);
  let tLen: i32 = se.typeNameId >= 0 ? sysmlStrLen(tp, se.typeNameId) : 0;

  let pathLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let pathPtr: usize = parentPathLen > 0
    ? allocJoinBytes(parentPathPtr, parentPathLen, "." as usize, 1, nPtr, nLen, pathLenBox)
    : allocJoinBytes(nPtr, nLen, "" as usize, 0, "" as usize, 0, pathLenBox);
  let pathLen: i32 = pathLenBox[0];

  let mult: i32 = 1;
  if (se.hasMult != 0) {
    if (se.multHigh > 0) mult = se.multHigh;
    else if (se.multLow > 0) mult = se.multLow;
  }
  let totalQty: i32 = parentQty * mult;

  // Pre-allocate row so parent appears before children in BOM
  let rp: usize = stdAlloc(sizeof(BomRow));
  let row: BomRow = changetype<BomRow>(rp);
  row.pathPtr = pathPtr;
  row.pathLen = pathLen;
  row.namePtr = nPtr;
  row.nameLen = nLen;
  row.typePtr = tPtr;
  row.typeLen = tLen;
  row.depth = depth;
  row.mult = mult;
  row.totalQty = totalQty;
  tablePushPtr(dt, rp);

  let ownMass: f64 = getDirectPartMassKg(tp, ea, symId);
  let subMassSum: f64 = 0.0;
  let childSyms: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let cCnt: i32 = collectBomChildren(tp, ea, symId, childSyms, 64);
  for (let ci: i32 = 0; ci < cCnt; ci += 1) {
    subMassSum += expandBomNode(tp, ea, dt, childSyms[ci], pathPtr, pathLen, totalQty, depth + 1);
  }

  let unitMass: f64 = ownMass + (totalQty > 0 ? subMassSum / (totalQty as f64) : 0.0);
  let totalMass: f64 = ownMass * (totalQty as f64) + subMassSum;
  row.unitMassKg = unitMass;
  row.totalMassKg = totalMass;
  return totalMass;
}

// 1. Bill of Materials (BOM) with recursive multiplicity & mass rollup
@unsafe
export fn sysmlViewBom(tp: ptr<SysmlTable>, formatCsv: i32, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let tpAddr: usize = tp as usize;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);
  let ea: usize = sysmlExprArenaNew(64);
  let dt: usize = tableNew(tbl.symCount > 16 ? tbl.symCount * 2 : 32, 8);

  // Determine root part definitions / top-level part usages (not referenced as child part types)
  let isReferencedType: ptr<u8> = stdAlloc(tbl.symCount > 0 ? tbl.symCount : 1) as ptr<u8>;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) isReferencedType[i] = 0;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let e: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    if (e.kind == SYM_USAGE && kwIs(tpAddr, e.elemKwId, "part" as ptr<u8>, 4) && e.typeNameId >= 0) {
      let tSym: i32 = sysmlQueryResolve(tpAddr, e.parentId, e.typeNameId);
      if (tSym >= 0 && tSym < tbl.symCount) isReferencedType[tSym] = 1;
    }
  }

  let totalSystemMass: f64 = 0.0;
  let rootCount: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let e: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    if (!kwIs(tpAddr, e.elemKwId, "part" as ptr<u8>, 4)) continue;
    let isTopPartUsage: bool = e.kind == SYM_USAGE && (e.parentId < 0 || changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, e.parentId)).kind == SYM_PACKAGE);
    let isRootPartDef: bool = e.kind == SYM_DEF && isReferencedType[i] == 0;
    if (isTopPartUsage || isRootPartDef) {
      totalSystemMass += expandBomNode(tpAddr, ea, dt, i, 0, 0, 1, 0);
      rootCount += 1;
    }
  }

  let nRows: i32 = tableLen(dt);
  if (formatCsv != 0) {
    emitCsvLit(out, "path,name,type,depth,multiplicity,total_qty,unit_mass_kg,total_mass_kg" as ptr<u8>);
    stdBufByte(out as usize, 10);
    for (let i: i32 = 0; i < nRows; i += 1) {
      let r: BomRow = changetype<BomRow>(tableGetPtr(dt, i));
      emitCsvField(out, r.pathPtr, r.pathLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.namePtr, r.nameLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.typePtr, r.typeLen);
      stdBufByte(out as usize, 44);
      stdBufI32(out as usize, r.depth);
      stdBufByte(out as usize, 44);
      stdBufI32(out as usize, r.mult);
      stdBufByte(out as usize, 44);
      stdBufI32(out as usize, r.totalQty);
      stdBufByte(out as usize, 44);
      emitF64Csv(out, r.unitMassKg);
      stdBufByte(out as usize, 44);
      emitF64Csv(out, r.totalMassKg);
      stdBufByte(out as usize, 10);
    }
    return 0;
  }

  let rootObj: MsValue = valObject();
  setKeyStr(rootObj, "view" as ptr<u8>, valStrLit("bom" as ptr<u8>));
  setKeyStr(rootObj, "rootCount" as ptr<u8>, valInt(rootCount as i64));
  setKeyStr(rootObj, "totalMassKg" as ptr<u8>, valFloat(totalSystemMass));
  let rowsArr: MsValue = valArray();
  for (let i: i32 = 0; i < nRows; i += 1) {
    let r: BomRow = changetype<BomRow>(tableGetPtr(dt, i));
    let ro: MsValue = valObject();
    setKeyStr(ro, "path" as ptr<u8>, valStr(r.pathPtr, r.pathLen));
    setKeyStr(ro, "name" as ptr<u8>, valStr(r.namePtr, r.nameLen));
    setKeyStr(ro, "type" as ptr<u8>, valStr(r.typePtr, r.typeLen));
    setKeyStr(ro, "depth" as ptr<u8>, valInt(r.depth as i64));
    setKeyStr(ro, "multiplicity" as ptr<u8>, valInt(r.mult as i64));
    setKeyStr(ro, "totalQty" as ptr<u8>, valInt(r.totalQty as i64));
    setKeyStr(ro, "unitMassKg" as ptr<u8>, valFloat(r.unitMassKg));
    setKeyStr(ro, "totalMassKg" as ptr<u8>, valFloat(r.totalMassKg));
    valArrPush(rowsArr, ro);
  }
  setKeyStr(rootObj, "rows" as ptr<u8>, rowsArr);
  return emitJsonResult(rootObj, out);
}

@unsafe
function appendCommaList(prevPtr: usize, prevLen: i32, addPtr: usize, addLen: i32, outLen: ptr<i32>): usize {
  if (prevLen <= 0) {
    return allocJoinBytes(addPtr, addLen, "" as usize, 0, "" as usize, 0, outLen);
  }
  return allocJoinBytes(prevPtr, prevLen, "; " as usize, 2, addPtr, addLen, outLen);
}

// 2. Requirements Traceability Matrix (RTM)
@unsafe
export fn sysmlViewRtm(tp: ptr<SysmlTable>, formatCsv: i32, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let tpAddr: usize = tp as usize;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);
  let dt: usize = tableNew(64, 8);
  let coveredCount: i32 = 0;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let req: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    if (!kwIs(tpAddr, req.elemKwId, "requirement" as ptr<u8>, 11)) continue;

    let rp: usize = stdAlloc(sizeof(RtmRow));
    let row: RtmRow = changetype<RtmRow>(rp);
    row.reqSymId = i;
    row.namePtr = req.nameId >= 0 ? sysmlStrPtr(tpAddr, req.nameId) : ("<req>" as usize);
    row.nameLen = req.nameId >= 0 ? sysmlStrLen(tpAddr, req.nameId) : 5;
    row.qNamePtr = req.qNameId >= 0 ? sysmlStrPtr(tpAddr, req.qNameId) : row.namePtr;
    row.qNameLen = req.qNameId >= 0 ? sysmlStrLen(tpAddr, req.qNameId) : row.nameLen;
    row.satCount = 0;
    row.satListPtr = 0;
    row.satListLen = 0;
    row.verCount = 0;
    row.verListPtr = 0;
    row.verListLen = 0;
    row.allocCount = 0;
    row.allocListPtr = 0;
    row.allocListLen = 0;

    let tmpLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

    for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
      let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tpAddr, ri));
      if (r.kind != REL_SATISFIES && r.kind != REL_VERIFIES && r.kind != REL_ALLOCATES) continue;

      let sSym: i32 = r.srcNameId >= 0 ? sysmlQueryResolve(tpAddr, r.ownerSymId, r.srcNameId) : -1;
      let tSym: i32 = r.tgtNameId >= 0 ? sysmlQueryResolve(tpAddr, r.ownerSymId, r.tgtNameId) : -1;
      let matchesReq: bool = sSym == i || tSym == i;
      if (!matchesReq && req.nameId >= 0) {
        if (r.srcNameId == req.nameId || r.tgtNameId == req.nameId) matchesReq = true;
      }
      if (!matchesReq) continue;

      let otherPtr: usize = 0;
      let otherLen: i32 = 0;
      if (sSym == i || (r.srcNameId >= 0 && r.srcNameId == req.nameId)) {
        if (r.tgtNameId >= 0) {
          otherPtr = sysmlStrPtr(tpAddr, r.tgtNameId);
          otherLen = sysmlStrLen(tpAddr, r.tgtNameId);
        } else if (r.ownerSymId >= 0) {
          let oe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, r.ownerSymId));
          if (oe.nameId >= 0) {
            otherPtr = sysmlStrPtr(tpAddr, oe.nameId);
            otherLen = sysmlStrLen(tpAddr, oe.nameId);
          }
        }
      } else {
        if (r.srcNameId >= 0) {
          otherPtr = sysmlStrPtr(tpAddr, r.srcNameId);
          otherLen = sysmlStrLen(tpAddr, r.srcNameId);
        } else if (r.ownerSymId >= 0) {
          let oe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, r.ownerSymId));
          if (oe.nameId >= 0) {
            otherPtr = sysmlStrPtr(tpAddr, oe.nameId);
            otherLen = sysmlStrLen(tpAddr, oe.nameId);
          }
        }
      }
      if (otherPtr == 0 || otherLen <= 0) {
        otherPtr = "<owner>" as usize;
        otherLen = 7;
      }

      if (r.kind == REL_SATISFIES) {
        row.satListPtr = appendCommaList(row.satListPtr, row.satListLen, otherPtr, otherLen, tmpLenBox);
        row.satListLen = tmpLenBox[0];
        row.satCount += 1;
      } else if (r.kind == REL_VERIFIES) {
        row.verListPtr = appendCommaList(row.verListPtr, row.verListLen, otherPtr, otherLen, tmpLenBox);
        row.verListLen = tmpLenBox[0];
        row.verCount += 1;
      } else if (r.kind == REL_ALLOCATES) {
        row.allocListPtr = appendCommaList(row.allocListPtr, row.allocListLen, otherPtr, otherLen, tmpLenBox);
        row.allocListLen = tmpLenBox[0];
        row.allocCount += 1;
      }
    }

    if (row.verCount > 0) {
      row.statusPtr = "VERIFIED" as usize;
      row.statusLen = 8;
      coveredCount += 1;
    } else if (row.satCount > 0) {
      row.statusPtr = "SATISFIED" as usize;
      row.statusLen = 9;
      coveredCount += 1;
    } else if (row.allocCount > 0) {
      row.statusPtr = "ALLOCATED" as usize;
      row.statusLen = 9;
      coveredCount += 1;
    } else {
      row.statusPtr = "UNCOVERED" as usize;
      row.statusLen = 9;
    }
    tablePushPtr(dt, rp);
  }

  let nRows: i32 = tableLen(dt);
  if (formatCsv != 0) {
    emitCsvLit(out, "requirement,qname,satisfied_by,verified_by,allocated_to,status" as ptr<u8>);
    stdBufByte(out as usize, 10);
    for (let i: i32 = 0; i < nRows; i += 1) {
      let r: RtmRow = changetype<RtmRow>(tableGetPtr(dt, i));
      emitCsvField(out, r.namePtr, r.nameLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.qNamePtr, r.qNameLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.satListPtr, r.satListLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.verListPtr, r.verListLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.allocListPtr, r.allocListLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.statusPtr, r.statusLen);
      stdBufByte(out as usize, 10);
    }
    return 0;
  }

  let rootObj: MsValue = valObject();
  setKeyStr(rootObj, "view" as ptr<u8>, valStrLit("rtm" as ptr<u8>));
  setKeyStr(rootObj, "totalRequirements" as ptr<u8>, valInt(nRows as i64));
  setKeyStr(rootObj, "covered" as ptr<u8>, valInt(coveredCount as i64));
  let rowsArr: MsValue = valArray();
  for (let i: i32 = 0; i < nRows; i += 1) {
    let r: RtmRow = changetype<RtmRow>(tableGetPtr(dt, i));
    let ro: MsValue = valObject();
    setKeyStr(ro, "requirement" as ptr<u8>, valStr(r.namePtr, r.nameLen));
    setKeyStr(ro, "qname" as ptr<u8>, valStr(r.qNamePtr, r.qNameLen));
    setKeyStr(ro, "satisfiedBy" as ptr<u8>, valStr(r.satListPtr, r.satListLen));
    setKeyStr(ro, "verifiedBy" as ptr<u8>, valStr(r.verListPtr, r.verListLen));
    setKeyStr(ro, "allocatedTo" as ptr<u8>, valStr(r.allocListPtr, r.allocListLen));
    setKeyStr(ro, "status" as ptr<u8>, valStr(r.statusPtr, r.statusLen));
    valArrPush(rowsArr, ro);
  }
  setKeyStr(rootObj, "rows" as ptr<u8>, rowsArr);
  return emitJsonResult(rootObj, out);
}

@unsafe
function findPayloadTypeSpan(arenaPtr: usize, nodeId: i32, outPtr: ptr<usize>, outLen: ptr<i32>): void {
  outPtr[0] = 0;
  outLen[0] = 0;
  if (arenaPtr == 0 || nodeId < 0) return;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_PAYLOAD_SPEC) {
    let s: i32 = cn.start;
    while (s < cn.end && (load<u8>(a.srcPtr + (s as usize)) as i32) <= 32) s += 1;
    let e: i32 = cn.end;
    while (e > s && (load<u8>(a.srcPtr + ((e - 1) as usize)) as i32) <= 32) e -= 1;
    if (e > s) {
      outPtr[0] = a.srcPtr + (s as usize);
      outLen[0] = e - s;
    }
    return;
  }
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    findPayloadTypeSpan(arenaPtr, ch, outPtr, outLen);
    if (outLen[0] > 0) return;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

// 3. Interface Control Document (ICD: ports, connections, interfaces, flows)
@unsafe
export fn sysmlViewIcd(tp: ptr<SysmlTable>, formatCsv: i32, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let tpAddr: usize = tp as usize;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);
  let dt: usize = tableNew(64, 8);
  let plPtrBox: ptr<usize> = stdAlloc(sizeof(usize)) as ptr<usize>;
  let plLenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tpAddr, ri));
    if (r.kind != REL_CONNECTS) continue;

    let rp: usize = stdAlloc(sizeof(IcdRow));
    let row: IcdRow = changetype<IcdRow>(rp);

    if (r.ownerSymId >= 0) {
      let oe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, r.ownerSymId));
      row.ownerPtr = oe.nameId >= 0 ? sysmlStrPtr(tpAddr, oe.nameId) : ("" as usize);
      row.ownerLen = oe.nameId >= 0 ? sysmlStrLen(tpAddr, oe.nameId) : 0;
    } else {
      row.ownerPtr = "" as usize;
      row.ownerLen = 0;
    }

    let rArena: usize = r.arenaPtr != 0 ? r.arenaPtr : tbl.arenaPtr;
    let a: CstArena = changetype<CstArena>(rArena);
    let kindPtr: usize = "connect" as usize;
    let kindLen: i32 = 7;
    if (r.cstNodeId >= 0 && rArena != 0) {
      let cn: CstNode = changetype<CstNode>(cstNodePtr(rArena, r.cstNodeId));
      let s: i32 = cn.start;
      while (s < cn.end && (load<u8>(a.srcPtr + (s as usize)) as i32) <= 32) s += 1;
      if (s + 9 <= cn.end && stdSliceEq(a.srcPtr + (s as usize), 9, "interface" as usize, 9)) {
        kindPtr = "interface" as usize;
        kindLen = 9;
      } else if (s + 4 <= cn.end && stdSliceEq(a.srcPtr + (s as usize), 4, "flow" as usize, 4)) {
        kindPtr = "flow" as usize;
        kindLen = 4;
      } else if (s + 10 <= cn.end && stdSliceEq(a.srcPtr + (s as usize), 10, "connection" as usize, 10)) {
        kindPtr = "connection" as usize;
        kindLen = 10;
      } else if (s + 4 <= cn.end && stdSliceEq(a.srcPtr + (s as usize), 4, "bind" as usize, 4)) {
        kindPtr = "bind" as usize;
        kindLen = 4;
      }
    }
    row.kindPtr = kindPtr;
    row.kindLen = kindLen;
    row.namePtr = "" as usize;
    row.nameLen = 0;
    row.srcPtr = r.srcNameId >= 0 ? sysmlStrPtr(tpAddr, r.srcNameId) : ("" as usize);
    row.srcLen = r.srcNameId >= 0 ? sysmlStrLen(tpAddr, r.srcNameId) : 0;
    row.tgtPtr = r.tgtNameId >= 0 ? sysmlStrPtr(tpAddr, r.tgtNameId) : ("" as usize);
    row.tgtLen = r.tgtNameId >= 0 ? sysmlStrLen(tpAddr, r.tgtNameId) : 0;

    findPayloadTypeSpan(rArena, r.cstNodeId, plPtrBox, plLenBox);
    if (plLenBox[0] > 0) {
      row.itemTypePtr = plPtrBox[0];
      row.itemTypeLen = plLenBox[0];
    } else {
      let sSym: i32 = r.srcNameId >= 0 ? sysmlQueryResolve(tpAddr, r.ownerSymId, r.srcNameId) : -1;
      let tSym: i32 = r.tgtNameId >= 0 ? sysmlQueryResolve(tpAddr, r.ownerSymId, r.tgtNameId) : -1;
      let itSym: i32 = sSym >= 0 ? sSym : tSym;
      if (itSym >= 0) {
        let ise: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, itSym));
        row.itemTypePtr = ise.typeNameId >= 0 ? sysmlStrPtr(tpAddr, ise.typeNameId) : ("" as usize);
        row.itemTypeLen = ise.typeNameId >= 0 ? sysmlStrLen(tpAddr, ise.typeNameId) : 0;
      } else {
        row.itemTypePtr = "" as usize;
        row.itemTypeLen = 0;
      }
    }
    tablePushPtr(dt, rp);
  }

  let nRows: i32 = tableLen(dt);
  if (formatCsv != 0) {
    emitCsvLit(out, "owner,kind,source,target,item_type" as ptr<u8>);
    stdBufByte(out as usize, 10);
    for (let i: i32 = 0; i < nRows; i += 1) {
      let r: IcdRow = changetype<IcdRow>(tableGetPtr(dt, i));
      emitCsvField(out, r.ownerPtr, r.ownerLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.kindPtr, r.kindLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.srcPtr, r.srcLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.tgtPtr, r.tgtLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.itemTypePtr, r.itemTypeLen);
      stdBufByte(out as usize, 10);
    }
    return 0;
  }

  let rootObj: MsValue = valObject();
  setKeyStr(rootObj, "view" as ptr<u8>, valStrLit("icd" as ptr<u8>));

  // Ports summary array
  let portsArr: MsValue = valArray();
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    if (se.kind != SYM_USAGE || !kwIs(tpAddr, se.elemKwId, "port" as ptr<u8>, 4)) continue;
    let po: MsValue = valObject();
    if (se.parentId >= 0) {
      let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, se.parentId));
      setKeyStr(po, "owner" as ptr<u8>, pe.nameId >= 0 ? valStr(sysmlStrPtr(tpAddr, pe.nameId), sysmlStrLen(tpAddr, pe.nameId)) : valStrLit("" as ptr<u8>));
    } else {
      setKeyStr(po, "owner" as ptr<u8>, valStrLit("" as ptr<u8>));
    }
    setKeyStr(po, "port" as ptr<u8>, se.nameId >= 0 ? valStr(sysmlStrPtr(tpAddr, se.nameId), sysmlStrLen(tpAddr, se.nameId)) : valStrLit("" as ptr<u8>));
    setKeyStr(po, "type" as ptr<u8>, se.typeNameId >= 0 ? valStr(sysmlStrPtr(tpAddr, se.typeNameId), sysmlStrLen(tpAddr, se.typeNameId)) : valStrLit("" as ptr<u8>));
    let dirLit: ptr<u8> = ((se.flags & SYF_IN) != 0 && (se.flags & SYF_OUT) != 0)
      ? ("inout" as ptr<u8>)
      : ((se.flags & SYF_IN) != 0 ? ("in" as ptr<u8>) : ((se.flags & SYF_OUT) != 0 ? ("out" as ptr<u8>) : ("none" as ptr<u8>)));
    setKeyStr(po, "direction" as ptr<u8>, valStrLit(dirLit));
    setKeyStr(po, "conjugated" as ptr<u8>, valInt(((se.flags & SYF_CONJUGATED) != 0 ? 1 : 0) as i64));
    valArrPush(portsArr, po);
  }
  setKeyStr(rootObj, "ports" as ptr<u8>, portsArr);

  let linksArr: MsValue = valArray();
  for (let i: i32 = 0; i < nRows; i += 1) {
    let r: IcdRow = changetype<IcdRow>(tableGetPtr(dt, i));
    let lo: MsValue = valObject();
    setKeyStr(lo, "owner" as ptr<u8>, valStr(r.ownerPtr, r.ownerLen));
    setKeyStr(lo, "kind" as ptr<u8>, valStr(r.kindPtr, r.kindLen));
    setKeyStr(lo, "source" as ptr<u8>, valStr(r.srcPtr, r.srcLen));
    setKeyStr(lo, "target" as ptr<u8>, valStr(r.tgtPtr, r.tgtLen));
    setKeyStr(lo, "itemType" as ptr<u8>, valStr(r.itemTypePtr, r.itemTypeLen));
    valArrPush(linksArr, lo);
  }
  setKeyStr(rootObj, "links" as ptr<u8>, linksArr);
  return emitJsonResult(rootObj, out);
}

@unsafe
function collectViewDirectives(
  arenaPtr: usize,
  nodeId: i32,
  exposeTargets: ptr<i32>,
  exposeRec: ptr<i32>,
  expCnt: ptr<i32>,
  filterExprNodes: ptr<i32>,
  fltCnt: ptr<i32>,
  tp: usize,
  depth: i32
): void {
  if (arenaPtr == 0 || nodeId < 0 || depth > 16) return;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == CST_R_EXPOSE_STMT) {
    let tgtC: i32 = cstChildByField(arenaPtr, nodeId, CST_F_TARGET);
    if (tgtC >= 0 && expCnt[0] < 32) {
      let tn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, tgtC));
      let s: i32 = tn.start;
      while (s < tn.end && (load<u8>(a.srcPtr + (s as usize)) as i32) <= 32) s += 1;
      let e: i32 = tn.end;
      while (e > s && (load<u8>(a.srcPtr + ((e - 1) as usize)) as i32) <= 32) e -= 1;
      let mode: i32 = 0; // 0 = exact, 1 = wildcard *, 2 = recursive **
      for (let k: i32 = cn.start; k < cn.end; k += 1) {
        if ((load<u8>(a.srcPtr + (k as usize)) as i32) == 42) {
          if (k + 1 < cn.end && (load<u8>(a.srcPtr + ((k + 1) as usize)) as i32) == 42) mode = 2;
          else if (mode == 0) mode = 1;
        }
      }
      if (e > s) {
        exposeTargets[expCnt[0]] = sysmlIntern(tp, a.srcPtr + (s as usize), e - s);
        exposeRec[expCnt[0]] = mode;
        expCnt[0] = expCnt[0] + 1;
      }
    }
    return;
  }
  if (cn.kind == CST_R_FILTER_STMT) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
      if (chn.kind == CST_R_EXPR && fltCnt[0] < 16) {
        filterExprNodes[fltCnt[0]] = ch;
        fltCnt[0] = fltCnt[0] + 1;
      }
      ch = chn.nextSibling;
    }
    return;
  }
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    collectViewDirectives(arenaPtr, ch, exposeTargets, exposeRec, expCnt, filterExprNodes, fltCnt, tp, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
}

@unsafe
function symHasMetaTag(tp: usize, symId: i32, tagPtr: usize, tagLen: i32): bool {
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  let arenaPtr: usize = sysmlSymArena(tp, symId);
  if (arenaPtr == 0) return false;
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let s: i32 = se.startByte;
  let e: i32 = se.endByte;
  if (s < 0 || e > a.srcLen || e <= s) return false;
  // Scan `[s, e)` for `@Tag` or `#Tag`
  for (let i: i32 = s; i + tagLen < e; i += 1) {
    let c: i32 = load<u8>(a.srcPtr + (i as usize)) as i32;
    if (c == 64 || c == 35) {
      let p: i32 = i + 1;
      if (c == 64 && p < e && (load<u8>(a.srcPtr + (p as usize)) as i32) == 64) p += 1;
      if (p + tagLen <= e && stdSliceEq(a.srcPtr + (p as usize), tagLen, tagPtr, tagLen)) {
        return true;
      }
    }
  }
  return false;
}

@unsafe
function isDescendantOf(tp: usize, symId: i32, ancSymId: i32): bool {
  let cur: i32 = symId;
  let hops: i32 = 0;
  while (cur >= 0 && hops < 32) {
    if (cur == ancSymId) return true;
    cur = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur)).parentId;
    hops += 1;
  }
  return false;
}

@unsafe
function symMatchesFilterExpr(tp: usize, ea: usize, symId: i32, eid: i32): bool {
  if (eid < 0) return true;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  if (en.kind == SE_IDENT) {
    // Metadata annotation check `@Tag` (stripped of `@`)
    let tp0: usize = en.textPtr;
    let tl0: i32 = en.textLen;
    if (tl0 > 1 && (load<u8>(tp0) as i32) == 64) {
      tp0 = tp0 + (1 as usize);
      tl0 -= 1;
      if (tl0 > 1 && (load<u8>(tp0) as i32) == 64) {
        tp0 = tp0 + (1 as usize);
        tl0 -= 1;
      }
    }
    if (symHasMetaTag(tp, symId, tp0, tl0)) return true;
    if (se.elemKwId >= 0 && stdSliceEq(sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId), tp0, tl0)) return true;
    return false;
  }
  if (en.kind == SE_BIN) {
    if (en.op == SOP_AND) return symMatchesFilterExpr(tp, ea, symId, en.left) && symMatchesFilterExpr(tp, ea, symId, en.right);
    if (en.op == SOP_OR) return symMatchesFilterExpr(tp, ea, symId, en.left) || symMatchesFilterExpr(tp, ea, symId, en.right);
    if (en.op == SOP_EQ) {
      let ln: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, en.left));
      let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, en.right));
      if (ln.kind == SE_IDENT && rn.kind == SE_STR && rn.textLen >= 2) {
        let sPtr: usize = rn.textPtr + (1 as usize);
        let sLen: i32 = rn.textLen - 2;
        if (stdSliceEq(ln.textPtr, ln.textLen, "kind" as usize, 4) || stdSliceEq(ln.textPtr, ln.textLen, "elemKind" as usize, 8)) {
          return se.elemKwId >= 0 && stdSliceEq(sysmlStrPtr(tp, se.elemKwId), sysmlStrLen(tp, se.elemKwId), sPtr, sLen);
        }
      }
    }
  }
  return true;
}

// 4. SysML v2 `view` / `expose` / `filter` projection
@unsafe
export fn sysmlViewExpose(tp: ptr<SysmlTable>, viewSym: i32, formatCsv: i32, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let tpAddr: usize = tp as usize;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);

  let vId: i32 = viewSym;
  if (vId < 0 || vId >= tbl.symCount) {
    vId = -1;
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
      if (kwIs(tpAddr, se.elemKwId, "view" as ptr<u8>, 4)) {
        vId = i;
        break;
      }
    }
  }

  let exposeTargets: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let exposeModes: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
  let expCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
  expCnt[0] = 0;
  let filterNodes: ptr<i32> = stdAlloc(16 * 4) as ptr<i32>;
  let fltCnt: ptr<i32> = stdAlloc(4) as ptr<i32>;
  fltCnt[0] = 0;

  let viewArena: usize = 0;
  let viewNamePtr: usize = "<default>" as usize;
  let viewNameLen: i32 = 9;
  if (vId >= 0) {
    let ve: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, vId));
    viewArena = sysmlSymArena(tpAddr, vId);
    if (ve.nameId >= 0) {
      viewNamePtr = sysmlStrPtr(tpAddr, ve.nameId);
      viewNameLen = sysmlStrLen(tpAddr, ve.nameId);
    }
    collectViewDirectives(viewArena, ve.cstNodeId, exposeTargets, exposeModes, expCnt, filterNodes, fltCnt, tpAddr, 0);
  }

  let ea: usize = sysmlExprArenaNew(64);
  let filterEids: ptr<i32> = stdAlloc(16 * 4) as ptr<i32>;
  for (let fi: i32 = 0; fi < fltCnt[0]; fi += 1) {
    filterEids[fi] = sysmlLowerCstExpr(ea, viewArena, filterNodes[fi]);
  }

  let dt: usize = tableNew(tbl.symCount > 16 ? tbl.symCount : 32, 8);
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    if (i == vId) continue;
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    if (se.nameId < 0) continue;

    // Match against expose targets (if any exist; otherwise expose all non-view symbols)
    let exposed: bool = expCnt[0] == 0;
    for (let ei: i32 = 0; ei < expCnt[0]; ei += 1) {
      let tgtSym: i32 = sysmlQueryResolve(tpAddr, vId >= 0 ? changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, vId)).parentId : -1, exposeTargets[ei]);
      if (tgtSym < 0) continue;
      let mode: i32 = exposeModes[ei];
      if (mode == 0 && i == tgtSym) { exposed = true; break; }
      if (mode == 1 && se.parentId == tgtSym) { exposed = true; break; }
      if (mode == 2 && i != tgtSym && isDescendantOf(tpAddr, i, tgtSym)) { exposed = true; break; }
    }
    if (!exposed) continue;

    // Apply all filter predicates
    let passFilters: bool = true;
    for (let fi: i32 = 0; fi < fltCnt[0]; fi += 1) {
      if (!symMatchesFilterExpr(tpAddr, ea, i, filterEids[fi])) {
        passFilters = false;
        break;
      }
    }
    if (!passFilters) continue;

    let rp: usize = stdAlloc(sizeof(ExposeRow));
    let row: ExposeRow = changetype<ExposeRow>(rp);
    row.symId = i;
    row.namePtr = sysmlStrPtr(tpAddr, se.nameId);
    row.nameLen = sysmlStrLen(tpAddr, se.nameId);
    row.qNamePtr = se.qNameId >= 0 ? sysmlStrPtr(tpAddr, se.qNameId) : row.namePtr;
    row.qNameLen = se.qNameId >= 0 ? sysmlStrLen(tpAddr, se.qNameId) : row.nameLen;
    row.kindPtr = se.elemKwId >= 0 ? sysmlStrPtr(tpAddr, se.elemKwId) : ("element" as usize);
    row.kindLen = se.elemKwId >= 0 ? sysmlStrLen(tpAddr, se.elemKwId) : 7;
    row.typePtr = se.typeNameId >= 0 ? sysmlStrPtr(tpAddr, se.typeNameId) : ("" as usize);
    row.typeLen = se.typeNameId >= 0 ? sysmlStrLen(tpAddr, se.typeNameId) : 0;
    tablePushPtr(dt, rp);
  }

  let nRows: i32 = tableLen(dt);
  if (formatCsv != 0) {
    emitCsvLit(out, "name,qname,kind,type" as ptr<u8>);
    stdBufByte(out as usize, 10);
    for (let i: i32 = 0; i < nRows; i += 1) {
      let r: ExposeRow = changetype<ExposeRow>(tableGetPtr(dt, i));
      emitCsvField(out, r.namePtr, r.nameLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.qNamePtr, r.qNameLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.kindPtr, r.kindLen);
      stdBufByte(out as usize, 44);
      emitCsvField(out, r.typePtr, r.typeLen);
      stdBufByte(out as usize, 10);
    }
    return 0;
  }

  let rootObj: MsValue = valObject();
  setKeyStr(rootObj, "view" as ptr<u8>, valStrLit("expose" as ptr<u8>));
  setKeyStr(rootObj, "viewName" as ptr<u8>, valStr(viewNamePtr, viewNameLen));
  setKeyStr(rootObj, "exposedCount" as ptr<u8>, valInt(nRows as i64));
  let elsArr: MsValue = valArray();
  for (let i: i32 = 0; i < nRows; i += 1) {
    let r: ExposeRow = changetype<ExposeRow>(tableGetPtr(dt, i));
    let eo: MsValue = valObject();
    setKeyStr(eo, "name" as ptr<u8>, valStr(r.namePtr, r.nameLen));
    setKeyStr(eo, "qname" as ptr<u8>, valStr(r.qNamePtr, r.qNameLen));
    setKeyStr(eo, "kind" as ptr<u8>, valStr(r.kindPtr, r.kindLen));
    setKeyStr(eo, "type" as ptr<u8>, valStr(r.typePtr, r.typeLen));
    valArrPush(elsArr, eo);
  }
  setKeyStr(rootObj, "elements" as ptr<u8>, elsArr);
  return emitJsonResult(rootObj, out);
}
