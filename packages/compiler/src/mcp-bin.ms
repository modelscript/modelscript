// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Pure-ModelScript WASM MCP Backend (compiles to dist/msx_mcp.wasm).

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../std/alloc/arena";
import {
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../std/text/buf";
import { floorF64 } from "../std/math/ad/dual-unboxed";
import { unitInitTable } from "../std/units/units";
import { closedLoopSuggestFixes } from "../dsl/closed-loop";
import { sysmlGlrCountCstErrors, sysmlGlrLastArena, sysmlGlrParseArena } from "../languages/sysml2/glr-tables";
import {
  SYM_USAGE,
  SysmlSymEntry,
  SysmlTable,
  sysmlIndexProgram,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "../languages/sysml2/indexer";
import { sysmlLspDiagnostics, sysmlLspResetCache } from "../languages/sysml2/lsp-service";
import { sysmlFormalVerify } from "../languages/sysml2/verify/formal-bridge";
import { SysmlEvalVal, sysmlEvalAttr, sysmlEvalFormatUnit } from "../languages/sysml2/evaluator";
import { sysmlExportSvg } from "../languages/sysml2/layout-svg";

let gInited: i32 = 0;
let gInBuf: usize = 0;
let gInCap: i32 = 0;
let gInCursor: i32 = 0;
let gResBuf: usize = 0;
let gResCap: i32 = 0;
let gResPtr: usize = 0;
let gResLen: i32 = 0;
let gBaseMark: usize = 0;

function ensureMcpInit(): void {
  if (gInited != 0) return;
  gInited = 1;
  stdArenaInit(64);
  unitInitTable();
  let dummy: ptr<u8> = "package _W {}" as ptr<u8>;
  let _a: usize = sysmlGlrParseArena(dummy as usize, 13);
  gInCap = 1048576;
  gInBuf = stdAlloc(gInCap);
  gInCursor = 0;
  gResCap = 1048576;
  gResBuf = stdAlloc(gResCap);
  gResPtr = gResBuf;
  gResLen = 0;
  gBaseMark = stdArenaMark();
}

@inline
function isInStaticInBuf(p: usize): bool {
  return p >= gInBuf && p < gInBuf + (gInCap as usize);
}

@unsafe
function resetIfSafe(srcPtr: usize): void {
  sysmlLspResetCache();
  if (srcPtr == 0 || isInStaticInBuf(srcPtr)) {
    stdArenaReset(gBaseMark);
  }
}

@unsafe
function copyOwnedSrc(srcPtr: usize, srcLen: i32): usize {
  let owned: usize = stdAlloc(srcLen + 1);
  for (let i: i32 = 0; i < srcLen; i += 1) {
    store<u8>(owned + (i as usize), load<u8>(srcPtr + (i as usize)));
  }
  store<u8>(owned + (srcLen as usize), 0u8);
  return owned;
}

@unsafe
function commitBuf(b: usize): i32 {
  let len: i32 = stdBufLen(b);
  let src: usize = stdBufDataPtr(b);
  sysmlLspResetCache();
  if (len <= 0 || src == 0) {
    gResPtr = gResBuf;
    gResLen = 0;
    stdArenaReset(gBaseMark);
    return 0;
  }
  if (len <= gResCap) {
    for (let i: i32 = 0; i < len; i += 1) {
      store<u8>(gResBuf + (i as usize), load<u8>(src + (i as usize)));
    }
    gResPtr = gResBuf;
    gResLen = len;
    stdArenaReset(gBaseMark);
    return len;
  }
  gResPtr = src;
  gResLen = len;
  return len;
}

@unsafe
function emitJsonKey(out: usize, key: ptr<u8>): void {
  stdBufByte(out, 34);
  stdBufStr(out, key);
  stdBufByte(out, 34);
  stdBufByte(out, 58);
}

@unsafe
function emitJsonStrLit(out: usize, s: ptr<u8>): void {
  stdBufByte(out, 34);
  stdBufStr(out, s);
  stdBufByte(out, 34);
}

@unsafe
function emitJsonStrSlice(out: usize, p: usize, len: i32): void {
  stdBufByte(out, 34);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(out, 92);
        stdBufByte(out, c);
      } else if (c == 10) {
        stdBufByte(out, 92);
        stdBufByte(out, 110);
      } else if (c == 13) {
        stdBufByte(out, 92);
        stdBufByte(out, 114);
      } else if (c == 9) {
        stdBufByte(out, 92);
        stdBufByte(out, 116);
      } else if (c >= 32) {
        stdBufByte(out, c);
      }
    }
  }
  stdBufByte(out, 34);
}

@unsafe
function emitJsonF64(out: usize, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    stdBufStr(out, "0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(out, 45);
    v = -v;
  }
  if (v < 1.0e-12) {
    stdBufByte(out, 48);
    return;
  }
  if (v >= 1.0e9 || v < 1.0e-4) {
    let exp: i32 = 0;
    let m: f64 = v;
    while (m >= 10.0 && exp < 300) { m = m * 0.1; exp += 1; }
    while (m < 1.0 && exp > -300) { m = m * 10.0; exp -= 1; }
    let lead: i32 = floorF64(m + 1.0e-9) as i32;
    stdBufI32(out, lead);
    stdBufByte(out, 46);
    let frac: i32 = floorF64(((m - (lead as f64)) * 1000000.0) + 0.5) as i32;
    if (frac < 0) frac = 0;
    if (frac > 999999) frac = 999999;
    let div: i32 = 100000;
    while (div >= 1) {
      stdBufByte(out, 48 + ((frac / div) % 10));
      div = div / 10;
    }
    stdBufByte(out, 101);
    stdBufI32(out, exp);
    return;
  }
  let rounded: f64 = v + 0.5e-6;
  let intP: i64 = floorF64(rounded) as i64;
  let fracVal: f64 = rounded - (intP as f64);
  let fScaled: i32 = floorF64(fracVal * 1000000.0) as i32;
  if (fScaled < 0) fScaled = 0;
  if (fScaled > 999999) fScaled = 999999;

  if (intP == (0i64)) {
    stdBufByte(out, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let n: i64 = intP;
    while (n > (0i64)) {
      tmp[k] = (48 + ((n % (10i64)) as i32)) as u8;
      k += 1;
      n = n / (10i64);
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(out, tmp[k] as i32);
    }
  }
  if (fScaled > 0) {
    let digits: ptr<i32> = stdAlloc(6 * 4) as ptr<i32>;
    let dDiv: i32 = 100000;
    let lastNz: i32 = -1;
    for (let di: i32 = 0; di < 6; di += 1) {
      let d: i32 = (fScaled / dDiv) % 10;
      digits[di] = d;
      if (d != 0) lastNz = di;
      dDiv = dDiv / 10;
    }
    if (lastNz >= 0) {
      stdBufByte(out, 46);
      for (let di: i32 = 0; di <= lastNz; di += 1) {
        stdBufByte(out, 48 + digits[di]);
      }
    }
  }
}

@unsafe
function emitSourceToolDesc(out: usize, name: ptr<u8>, desc: ptr<u8>): void {
  stdBufByte(out, 123);
  emitJsonKey(out, "name" as ptr<u8>);
  emitJsonStrLit(out, name);
  stdBufByte(out, 44);
  emitJsonKey(out, "description" as ptr<u8>);
  emitJsonStrLit(out, desc);
  stdBufByte(out, 44);
  emitJsonKey(out, "inputSchema" as ptr<u8>);
  stdBufByte(out, 123);
  emitJsonKey(out, "type" as ptr<u8>);
  emitJsonStrLit(out, "object" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonKey(out, "properties" as ptr<u8>);
  stdBufByte(out, 123);
  emitJsonKey(out, "source" as ptr<u8>);
  stdBufByte(out, 123);
  emitJsonKey(out, "type" as ptr<u8>);
  emitJsonStrLit(out, "string" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonKey(out, "description" as ptr<u8>);
  emitJsonStrLit(out, "SysML v2 / KerML source text." as ptr<u8>);
  stdBufByte(out, 125);
  stdBufByte(out, 125);
  stdBufByte(out, 44);
  emitJsonKey(out, "required" as ptr<u8>);
  stdBufByte(out, 91);
  emitJsonStrLit(out, "source" as ptr<u8>);
  stdBufByte(out, 93);
  stdBufByte(out, 125);
  stdBufByte(out, 125);
}

@unsafe
function emitSchemaProp(out: usize, name: ptr<u8>, ty: ptr<u8>, desc: ptr<u8>): void {
  emitJsonKey(out, name);
  stdBufByte(out, 123);
  emitJsonKey(out, "type" as ptr<u8>);
  emitJsonStrLit(out, ty);
  stdBufByte(out, 44);
  emitJsonKey(out, "description" as ptr<u8>);
  emitJsonStrLit(out, desc);
  stdBufByte(out, 125);
}

export function mcp_alloc(size: i32): i32 {
  ensureMcpInit();
  let sz: i32 = (size + 7) & ~7;
  if (sz < 8) sz = 8;
  if (sz > gInCap) {
    return stdAlloc(sz) as i32;
  }
  if (gInCursor + sz > gInCap) {
    gInCursor = 0;
  }
  let p: usize = gInBuf + (gInCursor as usize);
  gInCursor += sz;
  return p as i32;
}

export function mcp_res_ptr(): i32 {
  return gResPtr as i32;
}

export function mcp_res_len(): i32 {
  return gResLen;
}

export function mcp_tools_list(): i32 {
  ensureMcpInit();
  resetIfSafe(0);
  let out: StdBuf = stdBufNew(2048);
  stdBufByte(out, 91);

  emitSourceToolDesc(
    out,
    "sysml_check" as ptr<u8>,
    "Parse and lint a SysML v2 / KerML model, returning parse error count and diagnostics." as ptr<u8>
  );
  stdBufByte(out, 44);
  emitSourceToolDesc(
    out,
    "sysml_prove" as ptr<u8>,
    "Formally verify SysML v2 requirements, contracts, and dimensional consistency." as ptr<u8>
  );
  stdBufByte(out, 44);
  emitSourceToolDesc(
    out,
    "sysml_eval" as ptr<u8>,
    "Evaluate constant and SI-unit-annotated attributes in a SysML v2 model." as ptr<u8>
  );
  stdBufByte(out, 44);
  emitSourceToolDesc(
    out,
    "sysml_svg" as ptr<u8>,
    "Render a SysML v2 model into a deterministic dark-mode SVG diagram." as ptr<u8>
  );
  stdBufByte(out, 44);

  // sysml_quickfix
  stdBufByte(out, 123);
  emitJsonKey(out, "name" as ptr<u8>);
  emitJsonStrLit(out, "sysml_quickfix" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonKey(out, "description" as ptr<u8>);
  emitJsonStrLit(out, "Synthesize and validate closed-loop quickfix edits for a SysML v2 diagnostic." as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonKey(out, "inputSchema" as ptr<u8>);
  stdBufByte(out, 123);
  emitJsonKey(out, "type" as ptr<u8>);
  emitJsonStrLit(out, "object" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonKey(out, "properties" as ptr<u8>);
  stdBufByte(out, 123);
  emitSchemaProp(out, "source" as ptr<u8>, "string" as ptr<u8>, "SysML v2 / KerML source text." as ptr<u8>);
  stdBufByte(out, 44);
  emitSchemaProp(out, "diagCode" as ptr<u8>, "integer" as ptr<u8>, "Diagnostic code (e.g. 1001, 1003, 1004, 1005, 2002, 3004)." as ptr<u8>);
  stdBufByte(out, 44);
  emitSchemaProp(out, "startOff" as ptr<u8>, "integer" as ptr<u8>, "Start byte offset of the diagnostic." as ptr<u8>);
  stdBufByte(out, 44);
  emitSchemaProp(out, "endOff" as ptr<u8>, "integer" as ptr<u8>, "End byte offset of the diagnostic." as ptr<u8>);
  stdBufByte(out, 125);
  stdBufByte(out, 44);
  emitJsonKey(out, "required" as ptr<u8>);
  stdBufByte(out, 91);
  emitJsonStrLit(out, "source" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonStrLit(out, "diagCode" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonStrLit(out, "startOff" as ptr<u8>);
  stdBufByte(out, 44);
  emitJsonStrLit(out, "endOff" as ptr<u8>);
  stdBufByte(out, 93);
  stdBufByte(out, 125);
  stdBufByte(out, 125);

  stdBufByte(out, 93);
  return commitBuf(out);
}

export function mcp_call_sysml_check(srcPtr: i32, srcLen: i32): i32 {
  ensureMcpInit();
  resetIfSafe(srcPtr as usize);
  let out: StdBuf = stdBufNew(1024);
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufByte(out, 123);
    emitJsonKey(out, "parseErrors" as ptr<u8>);
    stdBufByte(out, 48);
    stdBufByte(out, 44);
    emitJsonKey(out, "diagnostics" as ptr<u8>);
    stdBufStr(out, "[]" as ptr<u8>);
    stdBufByte(out, 125);
    return commitBuf(out);
  }

  let owned: usize = copyOwnedSrc(srcPtr as usize, srcLen);
  let diagsBuf: usize = sysmlLspDiagnostics(owned, srcLen);
  let arenaPtr: usize = sysmlGlrLastArena();
  let parseErrs: i32 = sysmlGlrCountCstErrors(arenaPtr) if arenaPtr != 0 else 0;

  stdBufByte(out, 123);
  emitJsonKey(out, "parseErrors" as ptr<u8>);
  stdBufI32(out, parseErrs);
  stdBufByte(out, 44);
  emitJsonKey(out, "diagnostics" as ptr<u8>);
  if (diagsBuf != 0 && stdBufLen(diagsBuf) > 0) {
    stdBufSlice(out, stdBufDataPtr(diagsBuf), stdBufLen(diagsBuf));
  } else {
    stdBufStr(out, "[]" as ptr<u8>);
  }
  stdBufByte(out, 125);
  return commitBuf(out);
}

export function mcp_call_sysml_prove(srcPtr: i32, srcLen: i32): i32 {
  ensureMcpInit();
  resetIfSafe(srcPtr as usize);
  let out: StdBuf = stdBufNew(1024);
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufByte(out, 123);
    emitJsonKey(out, "verdicts" as ptr<u8>);
    stdBufStr(out, "[]," as ptr<u8>);
    emitJsonKey(out, "summary" as ptr<u8>);
    stdBufByte(out, 123);
    emitJsonKey(out, "total" as ptr<u8>);
    stdBufByte(out, 48);
    stdBufByte(out, 125);
    stdBufByte(out, 125);
    return commitBuf(out);
  }

  let owned: usize = copyOwnedSrc(srcPtr as usize, srcLen);
  let arenaPtr: usize = sysmlGlrParseArena(owned, srcLen);
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);
  sysmlFormalVerify(tp as ptr<SysmlTable>, out as ptr<Buf>);
  return commitBuf(out);
}

export function mcp_call_sysml_eval(srcPtr: i32, srcLen: i32): i32 {
  ensureMcpInit();
  resetIfSafe(srcPtr as usize);
  let out: StdBuf = stdBufNew(1024);
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufStr(out, "[]" as ptr<u8>);
    return commitBuf(out);
  }

  let owned: usize = copyOwnedSrc(srcPtr as usize, srcLen);
  let arenaPtr: usize = sysmlGlrParseArena(owned, srcLen);
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);
  let tbl: SysmlTable = tp as SysmlTable;
  let evBox: usize = stdAlloc(sizeof(SysmlEvalVal));
  let ev: SysmlEvalVal = evBox as SysmlEvalVal;
  let unitBuf: StdBuf = stdBufNew(64);

  stdBufByte(out, 91);
  let emitted: i32 = 0;
  for (let si: i32 = 0; si < tbl.symCount; si += 1) {
    let se: SysmlSymEntry = sysmlSymPtr(tp, si) as SysmlSymEntry;
    if (se.kind != SYM_USAGE || se.valCstId < 0 || se.nameId < 0) continue;
    if (sysmlEvalAttr(tp as ptr<SysmlTable>, si, evBox as ptr<SysmlEvalVal>) == 0) continue;

    if (emitted > 0) stdBufByte(out, 44);
    emitted += 1;

    stdBufByte(out, 123);
    emitJsonKey(out, "name" as ptr<u8>);
    emitJsonStrSlice(out, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId));
    stdBufByte(out, 44);
    emitJsonKey(out, "value" as ptr<u8>);
    if (ev.isBool != 0) {
      stdBufStr(out, ("true" if ev.val != 0.0 else "false") as ptr<u8>);
    } else {
      emitJsonF64(out, ev.val);
    }
    stdBufByte(out, 44);
    emitJsonKey(out, "unit" as ptr<u8>);
    if (ev.hasUnit != 0 && ev.unitPtr != 0) {
      (unitBuf as Buf).len = 0;
      sysmlEvalFormatUnit(ev.unitPtr, unitBuf);
      emitJsonStrSlice(out, stdBufDataPtr(unitBuf), stdBufLen(unitBuf));
    } else {
      stdBufByte(out, 34);
      stdBufByte(out, 34);
    }
    stdBufByte(out, 125);
  }
  stdBufByte(out, 93);
  return commitBuf(out);
}

export function mcp_call_sysml_svg(srcPtr: i32, srcLen: i32): i32 {
  ensureMcpInit();
  resetIfSafe(srcPtr as usize);
  let out: StdBuf = stdBufNew(4096);
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufStr(out, "<svg xmlns=" as ptr<u8>);
    stdBufByte(out, 34);
    stdBufStr(out, "http://www.w3.org/2000/svg" as ptr<u8>);
    stdBufByte(out, 34);
    stdBufStr(out, " width=" as ptr<u8>);
    stdBufByte(out, 34);
    stdBufByte(out, 48);
    stdBufByte(out, 34);
    stdBufStr(out, " height=" as ptr<u8>);
    stdBufByte(out, 34);
    stdBufByte(out, 48);
    stdBufByte(out, 34);
    stdBufStr(out, "/>" as ptr<u8>);
    return commitBuf(out);
  }

  let owned: usize = copyOwnedSrc(srcPtr as usize, srcLen);
  let arenaPtr: usize = sysmlGlrParseArena(owned, srcLen);
  let tp: usize = sysmlIndexProgram(arenaPtr, 1);
  sysmlExportSvg(tp as ptr<SysmlTable>, out as ptr<Buf>);
  return commitBuf(out);
}

export function mcp_call_quickfix(srcPtr: i32, srcLen: i32, diagCode: i32, startOff: i32, endOff: i32): i32 {
  ensureMcpInit();
  resetIfSafe(srcPtr as usize);
  let out: StdBuf = stdBufNew(512);
  closedLoopSuggestFixes(srcPtr as usize, srcLen, diagCode, startOff, endOff, 0, 0, out as ptr<Buf>);
  return commitBuf(out);
}

export function main(): i32 {
  ensureMcpInit();
  return 0;
}
