// SPDX-License-Identifier: AGPL-3.0-or-later
// Modelica Flattener State & Hierarchical Path Lookup.

import { scratchAlloc, scratchMark, scratchReset } from "../../../stage0/arena";
import { stdAlloc } from "../../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../../std/collections/hashmap-u64";
import { StdBuf, stdBufByte, stdBufNew, stdBufSlice } from "../../../std/text/buf";
import { stringInternerIntern, stringInternerLen, stringInternerLookup, stringInternerPtr } from "../../../std/text/interner";
import { DaeBuilder, daeBuilderNew, DaeVarRec, dbFindVar, dbStrLen, dbStrPtr, dbVarPtr } from "../../../std/dae/dae-builder";
import { connectGraphNew } from "../../../std/dae/connect";
import { pathIntern, pathMaterialize, PathNode, PathPool, pathPoolNew } from "../../../std/dae/mod-env";
import { CstArena } from "../../../dsl/linear-cst";
import { CLASS_NONE, ClassId, CST_NONE, CstId, NameId, PATH_NONE, PathId, PORT_NONE, PortId, VAR_NONE, VarId } from "../types";
import { MoClassTable, moIndexProgram } from "../indexer";
import { moParseProgram } from "../cst-helpers";
import { MoQueryDb, moQueryDbNew } from "../queries";

export const MO_ARRAY_PRESERVE: i32 = 0;
export const MO_ARRAY_SCALARIZE: i32 = 1;
export const MO_ARRAY_AUTO: i32 = 2;

export struct MoFlattenerState {
  arena: CstArena;
  rootCstId: CstId;
  tbl: MoClassTable;
  mq: MoQueryDb;
  dae: DaeBuilder;
  cgPtr: usize;
  pathPoolPtr: usize;
  arrayMode: i32;
  portMap: usize;          // pathId -> ConnectGraph portId
  loopVarMap: usize;       // interned nameId -> loop integer value
  loopActiveMap: usize;    // interned nameId -> 1 if active
  subDaeCache: usize;      // (classId << 32 | modHash) -> cached DaeBuilder ptr
  innerMap: usize;         // interned nameId -> varId
  expandableMap: usize;    // pathId -> 1 if expandable connector instance
  curScopeClassId: ClassId;
  evalOkBox: ptr<i32>;
  innerCompMap: usize;     // interned compNameId -> innerPathId
  outerAliasMap: usize;    // pairKey(parentPathId, compNameId) -> innerPathId
  pathClassMap: usize;     // pathId -> classId
  innerArrayMap: usize;    // interned compNameId -> first varId
  arrayModCstMap: usize;   // ModEntry ptr -> CST node id of array/compound modifier rhs
  fnDepth: i32;            // recursion guard for user function inlining
  bodyDepth: i32;          // recursion guard for flattenClassBody
  bodyStackPtr: ptr<i32>;  // active classId stack for cycle detection
  mainDaePtr: usize;       // primary DaeBuilder ptr for O(1) var lookup index
  varNameMap: usize;       // interned nameId -> (varId + 1)
  indexedVarCount: i32;
  pathChildMap: usize;     // pairKey(parentPathId, nameId) -> (pathId + 1)
  indexedPathCount: i32;
  pureArchCache: usize;    // classId -> 1 (false) or 2 (true)
  shortBuiltinCache: usize;// classId -> ShortBuiltinCacheEntry ptr
  inheritedPfx: i32;       // inherited component prefixes (flow/input/output/param/const/discrete)
}

function isIdentByte(b: u8): bool {
  let c: i32 = b as i32;
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95;
}

function hasRecordComplexDef(hay: usize, hayLen: i32): bool {
  let needle: ptr<u8> = "record Complex" as ptr<u8>;
  let needleLen: i32 = 14;
  if (hayLen < needleLen) return false;
  let limit: i32 = hayLen - needleLen;
  for (let i: i32 = 0; i <= limit; i += 1) {
    if (load<u8>(hay + (i as usize)) == (114u8)) { // 'r'
      let ok: bool = true;
      for (let j: i32 = 1; j < needleLen; j += 1) {
        if (load<u8>(hay + ((i + j) as usize)) != load<u8>((needle as usize) + (j as usize))) {
          ok = false;
          break;
        }
      }
      if (ok) {
        if (i + needleLen >= hayLen || !isIdentByte(load<u8>(hay + ((i + needleLen) as usize)))) {
          return true;
        }
      }
    }
  }
  return false;
}

const BUILTIN_COMPLEX_SRC: ptr<u8> = "operator record Complex
  Real re;
  Real im;
  operator '+'
    function add
      input Complex c1;
      input Complex c2;
      output Complex res;
    algorithm
      res.re := c1.re + c2.re;
      res.im := c1.im + c2.im;
    end add;
    function addReal1
      input Real r;
      input Complex c;
      output Complex res;
    algorithm
      res.re := r + c.re;
      res.im := c.im;
    end addReal1;
    function addReal2
      input Complex c;
      input Real r;
      output Complex res;
    algorithm
      res.re := c.re + r;
      res.im := c.im;
    end addReal2;
  end '+';
  operator '-'
    function neg
      input Complex c;
      output Complex res;
    algorithm
      res.re := -c.re;
      res.im := -c.im;
    end neg;
    function sub
      input Complex c1;
      input Complex c2;
      output Complex res;
    algorithm
      res.re := c1.re - c2.re;
      res.im := c1.im - c2.im;
    end sub;
    function subReal1
      input Real r;
      input Complex c;
      output Complex res;
    algorithm
      res.re := r - c.re;
      res.im := -c.im;
    end subReal1;
    function subReal2
      input Complex c;
      input Real r;
      output Complex res;
    algorithm
      res.re := c.re - r;
      res.im := c.im;
    end subReal2;
  end '-';
  operator '*'
    function mul
      input Complex c1;
      input Complex c2;
      output Complex res;
    algorithm
      res.re := c1.re * c2.re - c1.im * c2.im;
      res.im := c1.re * c2.im + c1.im * c2.re;
    end mul;
    function mulReal1
      input Real r;
      input Complex c;
      output Complex res;
    algorithm
      res.re := r * c.re;
      res.im := r * c.im;
    end mulReal1;
    function mulReal2
      input Complex c;
      input Real r;
      output Complex res;
    algorithm
      res.re := c.re * r;
      res.im := c.im * r;
    end mulReal2;
  end '*';
  operator '/'
    function div
      input Complex c1;
      input Complex c2;
      output Complex res;
    algorithm
      res.re := (c1.re * c2.re + c1.im * c2.im) / (c2.re * c2.re + c2.im * c2.im);
      res.im := (c1.im * c2.re - c1.re * c2.im) / (c2.re * c2.re + c2.im * c2.im);
    end div;
    function divReal1
      input Real r;
      input Complex c;
      output Complex res;
    algorithm
      res.re := r * c.re / (c.re * c.re + c.im * c.im);
      res.im := -r * c.im / (c.re * c.re + c.im * c.im);
    end divReal1;
    function divReal2
      input Complex c;
      input Real r;
      output Complex res;
    algorithm
      res.re := c.re / r;
      res.im := c.im / r;
    end divReal2;
  end '/';
end Complex;
" as ptr<u8>;
const BUILTIN_COMPLEX_LEN: i32 = 1978;

export function moFlattenerStateNew(
  srcPtr: usize,
  srcLen: i32,
  rootNamePtr: usize,
  rootNameLen: i32,
  arrayMode: i32
): MoFlattenerState {
  let parseSrcPtr: usize = srcPtr;
  let parseSrcLen: i32 = srcLen;
  if (!hasRecordComplexDef(srcPtr, srcLen)) {
    let cLen: i32 = 0;
    while (load<u8>((BUILTIN_COMPLEX_SRC as usize) + (cLen as usize)) != (0u8)) cLen += 1;
    parseSrcLen = cLen + srcLen;
    parseSrcPtr = stdAlloc(parseSrcLen + 1);
    memory.copy(parseSrcPtr, BUILTIN_COMPLEX_SRC as usize, cLen);
    memory.copy(parseSrcPtr + (cLen as usize), srcPtr, srcLen);
    store<u8>(parseSrcPtr + (parseSrcLen as usize), 0u8);
  }
  let mark: usize = scratchMark();
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(parseSrcPtr, parseSrcLen, rootBox);
  let rootId: CstId = rootBox[0];
  scratchReset(mark);
  let tbl: MoClassTable = moIndexProgram(arena, rootId);
  let mq: MoQueryDb = moQueryDbNew(tbl);
  let daePtr: usize = daeBuilderNew(rootNamePtr, rootNameLen);
  let cgPtr: usize = connectGraphNew(daePtr);

  let st: MoFlattenerState = stdAlloc(sizeof(MoFlattenerState)) as MoFlattenerState;
  st.arena = arena;
  st.rootCstId = rootId;
  st.tbl = tbl;
  st.mq = mq;
  st.dae = daePtr as DaeBuilder;
  st.cgPtr = cgPtr;
  st.pathPoolPtr = pathPoolNew(128);
  st.arrayMode = arrayMode;
  st.portMap = hashMapU64New(0, 128);
  st.loopVarMap = hashMapU64New(0, 32);
  st.loopActiveMap = hashMapU64New(0, 32);
  st.subDaeCache = hashMapU64New(0, 64);
  st.innerMap = hashMapU64New(0, 32);
  st.expandableMap = hashMapU64New(0, 32);
  st.curScopeClassId = CLASS_NONE;
  st.evalOkBox = stdAlloc(4) as ptr<i32>;
  st.innerCompMap = hashMapU64New(0, 32);
  st.outerAliasMap = hashMapU64New(0, 64);
  st.pathClassMap = hashMapU64New(0, 128);
  st.innerArrayMap = hashMapU64New(0, 32);
  st.arrayModCstMap = hashMapU64New(0, 64);
  st.fnDepth = 0;
  st.bodyDepth = 0;
  st.bodyStackPtr = stdAlloc(32 * 4) as ptr<i32>;
  st.mainDaePtr = daePtr;
  st.varNameMap = hashMapU64New(0, 256);
  st.indexedVarCount = 0;
  st.pathChildMap = hashMapU64New(0, 256);
  st.indexedPathCount = 0;
  st.pureArchCache = hashMapU64New(0, 128);
  st.shortBuiltinCache = hashMapU64New(0, 128);
  st.inheritedPfx = 0;
  return st;
}

export function moIntern(st: MoFlattenerState, p: usize, len: i32): NameId {
  return stringInternerIntern(st.dae.internerPtr, p, len);
}

export function moBuildQualifiedBuf(st: MoFlattenerState, pathId: PathId, localPtr: usize, localLen: i32): StdBuf {
  let buf: StdBuf = stdBufNew(64);
  if (pathId >= 0) {
    pathMaterialize(st.pathPoolPtr, pathId, st.dae.internerPtr, buf);
    if (localLen > 0) stdBufByte(buf, 46); // '.'
  }
  if (localLen > 0) stdBufSlice(buf, localPtr, localLen);
  return buf as StdBuf;
}

function pathMaterializedLen(pool: PathPool, pathId: PathId, internerPtr: usize): i32 {
  let total: i32 = 0;
  let cur: PathId = pathId;
  while (cur >= 0 && cur < pool.count) {
    let pn: PathNode = ((pool.nodesPtr as usize) + ((cur * sizeof(PathNode)) as usize)) as PathNode;
    if (total > 0) total += 1;
    total += stringInternerLen(internerPtr, pn.nameId);
    cur = pn.parentId;
  }
  return total;
}

function writePathToMem(pool: PathPool, pathId: PathId, internerPtr: usize, dst: usize, endOff: i32): void {
  let pos: i32 = endOff;
  let cur: PathId = pathId;
  let first: bool = true;
  while (cur >= 0 && cur < pool.count) {
    let pn: PathNode = ((pool.nodesPtr as usize) + ((cur * sizeof(PathNode)) as usize)) as PathNode;
    if (!first) {
      pos -= 1;
      store<u8>(dst + (pos as usize), 46u8);
    }
    first = false;
    let slen: i32 = stringInternerLen(internerPtr, pn.nameId);
    let sptr: usize = stringInternerPtr(internerPtr, pn.nameId);
    pos -= slen;
    if (slen > 0) memory.copy(dst + (pos as usize), sptr, slen);
    cur = pn.parentId;
  }
}

export function moScratchBufNew(cap: i32): usize {
  let c: i32 = cap if cap > 0 else 64;
  let bPtr: usize = scratchAlloc(sizeof(StdBuf));
  let dPtr: usize = scratchAlloc(c);
  let b: StdBuf = bPtr as StdBuf;
  b.data = dPtr as ptr<u8>;
  b.len = 0;
  b.cap = c;
  b.allocPtr = 0;
  return bPtr;
}

export function moBuildQualifiedScratch(
  st: MoFlattenerState,
  pathId: PathId,
  localPtr: usize,
  localLen: i32,
  outLenBox: ptr<i32>
): usize {
  if (pathId < 0) {
    outLenBox[0] = localLen;
    return localPtr;
  }
  let pool: PathPool = st.pathPoolPtr as PathPool;
  let internerPtr: usize = st.dae.internerPtr;
  let pLen: i32 = pathMaterializedLen(pool, pathId, internerPtr);
  let sep: i32 = 1 if (pLen > 0 && localLen > 0) else 0;
  let totalLen: i32 = pLen + sep + localLen;
  let buf: usize = scratchAlloc(totalLen if totalLen > 0 else 1);
  if (pLen > 0) writePathToMem(pool, pathId, internerPtr, buf, pLen);
  if (sep != 0) store<u8>(buf + (pLen as usize), 46u8);
  if (localLen > 0) memory.copy(buf + ((pLen + sep) as usize), localPtr, localLen);
  outLenBox[0] = totalLen;
  return buf;
}

export function moFindVarFast(st: MoFlattenerState, p: usize, len: i32): VarId {
  let daePtr: usize = st.dae as usize;
  if (daePtr != st.mainDaePtr) return dbFindVar(daePtr, p, len);
  let b: DaeBuilder = st.dae;
  while (st.indexedVarCount < b.varCount) {
    let vid: i32 = st.indexedVarCount;
    let v: DaeVarRec = ((b.varsPtr as usize) + ((vid * sizeof(DaeVarRec)) as usize)) as DaeVarRec;
    if (v.removed == 0 && v.nameId >= 0) {
      if (hashMapU64Get(st.varNameMap, v.nameId as u64, 0i64) == 0) {
        hashMapU64Set(st.varNameMap, v.nameId as u64, (vid + 1) as i64);
      }
    }
    st.indexedVarCount = vid + 1;
  }
  let nid: i32 = stringInternerLookup(b.internerPtr, p, len);
  if (nid < 0) return VAR_NONE;
  let hit: i64 = hashMapU64Get(st.varNameMap, nid as u64, 0i64);
  return ((hit as i32) - 1) if hit > 0 else VAR_NONE;
}

function syncPathChildMap(st: MoFlattenerState): void {
  let pool: PathPool = st.pathPoolPtr as PathPool;
  while (st.indexedPathCount < pool.count) {
    let idx: i32 = st.indexedPathCount;
    let pn: PathNode = ((pool.nodesPtr as usize) + ((idx * sizeof(PathNode)) as usize)) as PathNode;
    let key: u64 = moPairKey(pn.parentId, pn.nameId);
    if (hashMapU64Get(st.pathChildMap, key, 0i64) == 0) {
      hashMapU64Set(st.pathChildMap, key, (idx + 1) as i64);
    }
    st.indexedPathCount = idx + 1;
  }
}

export function moFindPathChild(st: MoFlattenerState, parentId: PathId, nameId: NameId): PathId {
  syncPathChildMap(st);
  let hit: i64 = hashMapU64Get(st.pathChildMap, moPairKey(parentId, nameId), 0i64);
  return ((hit as i32) - 1) if hit > 0 else PATH_NONE;
}

export function moPathIntern(st: MoFlattenerState, parentId: PathId, nameId: NameId): PathId {
  syncPathChildMap(st);
  let id: PathId = pathIntern(st.pathPoolPtr, parentId, nameId);
  let key: u64 = moPairKey(parentId, nameId);
  if (hashMapU64Get(st.pathChildMap, key, 0i64) == 0) {
    hashMapU64Set(st.pathChildMap, key, (id + 1) as i64);
  }
  if (st.indexedPathCount == id) st.indexedPathCount = id + 1;
  return id;
}

function findVarQualified(st: MoFlattenerState, pathId: PathId, localPtr: usize, localLen: i32): VarId {
  if (pathId < 0) return moFindVarFast(st, localPtr, localLen);
  let pool: PathPool = st.pathPoolPtr as PathPool;
  let internerPtr: usize = st.dae.internerPtr;
  let pLen: i32 = pathMaterializedLen(pool, pathId, internerPtr);
  let sep: i32 = 1 if (pLen > 0 && localLen > 0) else 0;
  let totalLen: i32 = pLen + sep + localLen;
  let mark: usize = scratchMark();
  let buf: usize = scratchAlloc(totalLen if totalLen > 0 else 1);
  if (pLen > 0) writePathToMem(pool, pathId, internerPtr, buf, pLen);
  if (sep != 0) store<u8>(buf + (pLen as usize), 46u8);
  if (localLen > 0) memory.copy(buf + ((pLen + sep) as usize), localPtr, localLen);
  let vid: VarId = moFindVarFast(st, buf, totalLen);
  scratchReset(mark);
  return vid;
}

function resolveOuterPathFrom(st: MoFlattenerState, startPath: PathId, localPtr: usize, localLen: i32): VarId {
  let curP: PathId = startPath;
  let pos: i32 = 0;
  let usedAlias: bool = false;
  while (pos < localLen) {
    let segStart: i32 = pos;
    while (pos < localLen && load<u8>(localPtr + (pos as usize)) != (46u8)) pos += 1;
    let segLen: i32 = pos - segStart;
    if (segLen <= 0) break;
    let segId: NameId = stringInternerLookup(st.dae.internerPtr, localPtr + (segStart as usize), segLen);
    if (segId < 0) {
      if (usedAlias) {
        let remLen: i32 = localLen - segStart;
        let vid: VarId = findVarQualified(st, curP, localPtr + (segStart as usize), remLen);
        if (vid >= 0) return vid;
      }
      break;
    }
    let aliasTarget: i64 = hashMapU64Get(st.outerAliasMap, moPairKey(curP, segId), -2i64);
    if (aliasTarget != (-2i64)) {
      curP = aliasTarget as PathId;
      usedAlias = true;
      if (pos < localLen && load<u8>(localPtr + (pos as usize)) == (46u8)) pos += 1;
      continue;
    }
    let matched: PathId = moFindPathChild(st, curP, segId);
    if (matched >= 0) {
      curP = matched;
      if (pos < localLen && load<u8>(localPtr + (pos as usize)) == (46u8)) pos += 1;
      continue;
    }
    if (usedAlias) {
      let remLen: i32 = localLen - segStart;
      let vid: VarId = findVarQualified(st, curP, localPtr + (segStart as usize), remLen);
      if (vid >= 0) return vid;
    }
    break;
  }
  return VAR_NONE;
}

// Resolves `localPtr` relative to `pathId`, walking up enclosing paths until found in `st.dae`.
export function moResolveVarId(st: MoFlattenerState, pathId: PathId, localPtr: usize, localLen: i32): VarId {
  let pool: PathPool = st.pathPoolPtr as PathPool;
  let curPath: PathId = pathId;
  while (curPath >= 0) {
    let vid: VarId = findVarQualified(st, curPath, localPtr, localLen);
    if (vid >= 0) return vid;
    let aliasVid: VarId = resolveOuterPathFrom(st, curPath, localPtr, localLen);
    if (aliasVid >= 0) return aliasVid;
    let pn: PathNode = ((pool.nodesPtr as usize) + ((curPath * sizeof(PathNode)) as usize)) as PathNode;
    curPath = pn.parentId;
  }
  let rootId: VarId = moFindVarFast(st, localPtr, localLen);
  if (rootId >= 0) return rootId;
  let rootAliasVid: VarId = resolveOuterPathFrom(st, PATH_NONE, localPtr, localLen);
  if (rootAliasVid >= 0) return rootAliasVid;

  // Check inner/outer fallback
  let nameId: NameId = stringInternerLookup(st.dae.internerPtr, localPtr, localLen);
  if (nameId >= 0) {
    let scalarInner: VarId = hashMapU64Get(st.innerMap, nameId as u64, -1i64) as VarId;
    if (scalarInner >= 0) return scalarInner;
  }

  // Check inner array element fallback (`a[i]` -> `<innerPath>.a[i]`)
  let brPos: i32 = -1;
  for (let i: i32 = 0; i < localLen; i += 1) {
    if (load<u8>(localPtr + (i as usize)) == (91u8)) { brPos = i; break; }
  }
  if (brPos > 0) {
    let baseId: NameId = stringInternerLookup(st.dae.internerPtr, localPtr, brPos);
    let firstVid: VarId = (hashMapU64Get(st.innerArrayMap, baseId as u64, -1i64) as VarId) if baseId >= 0 else VAR_NONE;
    if (firstVid >= 0) {
      let fvPtr: usize = dbVarPtr(st.dae as usize, firstVid);
      if (fvPtr != 0) {
        let fnId: NameId = (fvPtr as DaeVarRec).nameId;
        let fnP: usize = dbStrPtr(st.dae as usize, fnId);
        let fnL: i32 = dbStrLen(st.dae as usize, fnId);
        let fvBr: i32 = -1;
        for (let k: i32 = 0; k < fnL; k += 1) {
          if (load<u8>(fnP + (k as usize)) == (91u8)) { fvBr = k; break; }
        }
        if (fvBr > 0) {
          let mark: usize = scratchMark();
          let sufLen: i32 = localLen - brPos;
          let ab: usize = scratchAlloc(fvBr + sufLen);
          memory.copy(ab, fnP, fvBr);
          memory.copy(ab + (fvBr as usize), localPtr + (brPos as usize), sufLen);
          let arrVid: VarId = moFindVarFast(st, ab, fvBr + sufLen);
          scratchReset(mark);
          if (arrVid >= 0) return arrVid;
        }
      }
    }
  }
  return VAR_NONE;
}

export function moResolvePortAndSign(
  st: MoFlattenerState,
  pathId: PathId,
  identPtr: usize,
  identLen: i32,
  outInvert: ptr<i32>
): PortId {
  // Split dotted ident if needed (e.g. `r.p` -> child `r` then `p`) or walk PathPool children
  let curPath: PathId = pathId;
  let pos: i32 = 0;
  let segCount: i32 = 0;
  let crossedAlias: bool = false;
  while (pos < identLen) {
    let segStart: i32 = pos;
    while (pos < identLen && load<u8>(identPtr + (pos as usize)) != (46u8)) pos += 1;
    let segLen: i32 = pos - segStart;
    let segId: NameId = stringInternerLookup(st.dae.internerPtr, identPtr + (segStart as usize), segLen);
    if (segId < 0) return PORT_NONE;
    let matchedPath: PathId = moFindPathChild(st, curPath, segId);
    if (matchedPath < 0) {
      let aliasTarget: i64 = hashMapU64Get(st.outerAliasMap, moPairKey(curPath, segId), -2i64);
      if (aliasTarget != (-2i64)) {
        matchedPath = aliasTarget as PathId;
        crossedAlias = true;
      }
    }
    if (matchedPath < 0) return PORT_NONE;
    curPath = matchedPath;
    segCount += 1;
    if (pos < identLen && load<u8>(identPtr + (pos as usize)) == (46u8)) pos += 1;
  }
  if ((outInvert as usize) != 0) {
    outInvert[0] = 1 if (pathId >= 0 && segCount == 1 && !crossedAlias) else 0;
  }
  return hashMapU64Get(st.portMap, curPath as u64, -1i64) as PortId;
}

export function moResolvePortId(st: MoFlattenerState, pathId: PathId, identPtr: usize, identLen: i32): PortId {
  return moResolvePortAndSign(st, pathId, identPtr, identLen, 0 as ptr<i32>);
}

@inline
export function moPairKey(a: i32, b: i32): u64 {
  return (((a as u64) & (0xFFFFFFFF as u64)) << (32u64)) | ((b as u64) & (0xFFFFFFFF as u64));
}

export function moSetLoopVar(st: MoFlattenerState, nameId: NameId, val: i32, active: bool): void {
  hashMapU64Set(st.loopVarMap, nameId as u64, val as i64);
  hashMapU64Set(st.loopActiveMap, nameId as u64, (1 if active else 0) as i64);
}
