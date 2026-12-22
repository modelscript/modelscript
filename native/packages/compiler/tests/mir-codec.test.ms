// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for MIRB2 binary codec (`mir-codec.ms`) and incremental `LintRunner` (`@modelscript/query`).
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  LINT_STEP_DONE,
  LINT_STEP_TASK,
  lintCacheHits,
  lintCheckSymbolCache,
  lintClearDiags,
  lintDiagCode,
  lintDiagCount,
  lintDiagRelSymbol,
  lintDiagSymbol,
  lintEmitDiag,
  lintEvictSymbolDiags,
  lintFailureCount,
  lintMarkDirtyTransitive,
  lintMarkSymbolDirty,
  lintNextPendingTask,
  lintRecomputes,
  lintRecordFailure,
  lintRegisterRule,
  lintResetCursor,
  lintResolveDiagRange,
  lintRunnerNew,
  lintStoreSymbolCache,
} from "@modelscript/query/lint-runner";
import {
  QUERY_DUR_LOW,
  queryNew,
  querySetInput,
} from "@modelscript/query/query";
import {
  WS_DOMAIN_MS,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsNew,
  wsUpsertSymbol,
} from "@modelscript/query/workspace-index";
import { MirFunc, MirModule } from "../src/ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import {
  MIRB_FLAG_HAS_FN_INDEX,
  MIRB_VERSION,
  decodeMirFunc,
  decodeMirFuncAt,
  decodeMirFuncByIndex,
  decodeMirModule,
  decodeMirModuleIndex,
  encodeMirFunc,
  encodeMirModule,
  encodeMirModuleWithHashes,
} from "../src/ir/mir-codec";
import { mirStructuralEqual } from "../src/ir/mir-parse";
import {
  AS_GLOBAL,
  AS_STORAGE_RO,
  AS_STORAGE_RW,
  CC_DEFAULT,
  CERT_INTERVAL,
  DIST_UNIFORM,
  EFF_ALL,
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_OP_ADD,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  REG_SEQ,
  REPR_DEFAULT,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VF_NOALIAS,
  VF_NOTRAP,
} from "../src/ir/mir-types";

function buildRichModule(): MirModule {
  let mod = new MirModule();
  mod.internBvType(12);
  mod.internVecType(TY_MIR_F64, 4);
  mod.internNdViewType(TY_MIR_F64, 2, AS_STORAGE_RO);
  mod.internSliceType(TY_MIR_I32, AS_STORAGE_RW);
  let re0 = mod.pushTypeExtra(TY_MIR_I32);
  mod.pushTypeExtra(TY_MIR_F64);
  mod.internTaggedUnionType(re0, 2);

  let sid = mod.addStruct("Vec2" as usize, 4, 16, 8, REPR_DEFAULT, 1);
  unsafe { mod.structIsManaged[sid] = 1u8; }
  mod.addStructField(sid, "x" as usize, 1, TY_MIR_F64, 0, 8);
  mod.addStructField(sid, "y" as usize, 1, TY_MIR_F64, 8, 8);
  mod.internStructType(sid);

  mod.addGlobal("g_scale" as usize, 7, TY_MIR_F64, 2, f64ToBits(2.5), AS_GLOBAL, LINK_INTERNAL, 1);
  let binStr: String = "\x00hello\n\"world\"\xff";
  mod.addStringWithOffset(binStr.data as usize, binStr.len as i32, 16);

  let loc1 = mod.addLoc(1, 10, 4, -1);
  let loc2 = mod.addLoc(1, 12, 8, loc1);
  let cert1 = mod.addCert(CERT_INTERVAL, 1, loc1);

  let fn = new MirFunc(0, "rich_fn" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  fn.wgSizeX = 64;
  fn.wgSizeY = 1;
  fn.wgSizeZ = 1;
  mod.addFunc(fn);

  let bld = new MirBuilder(mod, fn);
  let r0 = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = bld.addBlock(r0);
  let bb1 = bld.addBlock(r0);
  let bb2 = bld.addBlock(r0);
  let bb3 = bld.addBlock(r0);
  let bb4 = bld.addBlock(r0);

  bld.positionAtBlock(bb0);
  let p0 = bld.addFuncParam(TY_MIR_I32);
  let c1 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 42 as i64, loc1);
  let fv = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, (0x8000000000000000 as u64) as i64, loc2);
  bld.setValMeta(c1, 3, AS_STORAGE_RO, UNIF_WORKGROUP, 0, VF_NOALIAS | VF_NOTRAP);
  bld.setValCert(c1, cert1);
  fn.ensureUncertMeta();
  unsafe {
    fn.umDistKind[fv] = DIST_UNIFORM as u8;
    fn.umLoBits[fv] = f64ToBits(-1.0);
    fn.umHiBits[fv] = f64ToBits(1.0);
  }
  let cond = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 1 as i64, loc1);
  bld.setTermBr(bb0, cond, bb1, 0, 0, bb2, 0, 0);

  bld.positionAtBlock(bb1);
  let swStart = fn.pushSwitchCase(1 as i64, bb3);
  fn.pushSwitchCase(2 as i64, bb4);
  bld.setTermSwitch(bb1, p0, bb2, swStart, 2);

  bld.positionAtBlock(bb2);
  let sum = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, loc2, p0, c1);
  bld.setTermRet(bb2, sum);

  bld.positionAtBlock(bb3);
  bld.setTermRet(bb3, c1);

  bld.positionAtBlock(bb4);
  bld.setTermRet(bb4, p0);

  computeFuncCanonicalHash(mod, fn);
  return mod;
}

export function test_mir_codec_module_roundtrip(): i32 {
  arenaInit(16);
  let mod = buildRichModule();
  let buf = encodeMirModule(mod);
  if (buf.len <= 20) return 1;

  let err = new ByteBuffer(256);
  let decodedOpt = decodeMirModule(buf.data as usize, buf.len as i32, err);
  if (decodedOpt == null) return 2;
  let decoded = decodedOpt;
  if (!mirStructuralEqual(mod, decoded, err)) return 3;

  // Verify lazy metadata preserved identically
  let fa = mod.getFunc(0);
  let fb = decoded.getFunc(0);
  if (fb.hasInstLocs == 0 || fb.hasValMeta == 0 || fb.hasVerifyMeta == 0 || fb.hasUncertMeta == 0) return 4;
  unsafe {
    if (fb.instLocId[0] != fa.instLocId[0] || fb.instLocId[1] != fa.instLocId[1]) return 5;
    if (fb.valFlags[1] != fa.valFlags[1] || fb.valAliasRegion[1] != fa.valAliasRegion[1]) return 6;
    if (fb.vmCertId[1] != fa.vmCertId[1]) return 7;
    if (fb.umDistKind[2] != fa.umDistKind[2] || fb.umLoBits[2] != fa.umLoBits[2] || fb.umHiBits[2] != fa.umHiBits[2]) return 8;
    if (decoded.structIsManaged[0] != 1u8) return 9;
  }
  if (decoded.locCount != mod.locCount || decoded.certCount != mod.certCount) return 10;
  return 0;
}

export function test_mir_codec_func_roundtrip(): i32 {
  arenaInit(16);
  let mod = buildRichModule();
  let fn = mod.getFunc(0);
  let buf = new ByteBuffer(512);
  encodeMirFunc(buf, mod, fn);

  unsafe {
    let posBox = alloc(4) as i32*;
    posBox[0] = 0;
    let err = new ByteBuffer(256);
    let dfnOpt = decodeMirFunc(buf.data as usize, buf.len as i32, posBox, mod, 7, err);
    if (dfnOpt == null) return 1;
    let dfn = dfnOpt;
    if (dfn.id != 7) return 2;
    if (posBox[0] != (buf.len as i32)) return 3;
    if (dfn.blkCount != fn.blkCount || dfn.instCount != fn.instCount || dfn.switchCount != fn.switchCount) return 4;
    if (dfn.valCount != fn.valCount || dfn.argCount != fn.argCount || dfn.regCount != fn.regCount) return 5;
    if (dfn.canonicalSha256 != fn.canonicalSha256) return 6;
    if (dfn.getInstLocId(1) != fn.getInstLocId(1)) return 7;
    if (dfn.getValFlags(1) != fn.getValFlags(1)) return 8;
  }
  return 0;
}

export function test_mir_codec_rejects_corrupt_and_truncated(): i32 {
  arenaInit(16);
  let mod = buildRichModule();
  let buf = encodeMirModule(mod);
  let len = buf.len as i32;
  let err = new ByteBuffer(256);

  // Too short header
  err.clear();
  if (decodeMirModule(buf.data as usize, 8, err) != null) return 1;
  if (err.len == 0) return 2;

  // Truncated payload
  err.clear();
  if (decodeMirModule(buf.data as usize, len - 5, err) != null) return 3;
  if (err.len == 0) return 4;

  // Corrupt magic
  let copyPtr = alloc(len as usize);
  copyBytes(copyPtr, buf.data as usize, len as usize);
  unsafe { (copyPtr as u8*)[0] = 88u8; } // 'X'
  err.clear();
  if (decodeMirModule(copyPtr, len, err) != null) return 5;
  if (err.len == 0) return 6;

  // Corrupt version
  copyBytes(copyPtr, buf.data as usize, len as usize);
  unsafe { (copyPtr as u8*)[4] = 99u8; }
  err.clear();
  if (decodeMirModule(copyPtr, len, err) != null) return 7;
  if (err.len == 0) return 8;

  // Corrupt payload byte (checksum mismatch)
  copyBytes(copyPtr, buf.data as usize, len as usize);
  unsafe { (copyPtr as u8*)[len - 1] = ((copyPtr as u8*)[len - 1] ^ 0xffu8); }
  err.clear();
  if (decodeMirModule(copyPtr, len, err) != null) return 9;
  if (err.len == 0) return 10;

  // Truncated standalone function
  let fnBuf = new ByteBuffer(256);
  encodeMirFunc(fnBuf, mod, mod.getFunc(0));
  unsafe {
    let posBox = alloc(4) as i32*;
    posBox[0] = 0;
    err.clear();
    if (decodeMirFunc(fnBuf.data as usize, (fnBuf.len as i32) - 4, posBox, mod, 0, err) != null) return 11;
  }
  if (err.len == 0) return 12;

  // Reject legacy MIRB1 version (1) cleanly
  copyBytes(copyPtr, buf.data as usize, len as usize);
  unsafe {
    (copyPtr as u8*)[4] = 1u8;
    (copyPtr as u8*)[5] = 0u8;
    (copyPtr as u8*)[6] = 0u8;
    (copyPtr as u8*)[7] = 0u8;
  }
  err.clear();
  if (decodeMirModule(copyPtr, len, err) != null) return 13;
  if (err.len == 0) return 14;

  return 0;
}

export function test_mirb2_selective_func_decode_and_hashes(): i32 {
  arenaInit(16);
  let mod = new MirModule();
  unsafe {
    let names = alloc(3 * sizeof(usize)) as usize*;
    names[0] = "fn_alpha" as usize;
    names[1] = "fn_bravo" as usize;
    names[2] = "fn_charlie" as usize;
    let vals = alloc(3 * 4) as i32*;
    vals[0] = 101;
    vals[1] = 202;
    vals[2] = 303;
    let lens = alloc(3 * 4) as i32*;
    lens[0] = 8;
    lens[1] = 8;
    lens[2] = 10;

    let hashes = alloc(3 * 8) as u64*;
    hashes[0] = 0x1111111111111111 as u64;
    hashes[1] = 0x2222222222222222 as u64;
    hashes[2] = 0x3333333333333333 as u64;

    for (let i: i32 = 0; i < 3; i += 1) {
      let fn = new MirFunc(i, names[i], lens[i], TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
      mod.addFunc(fn);
      let bld = new MirBuilder(mod, fn);
      let r0 = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
      let b0 = bld.addBlock(r0);
      bld.positionAtBlock(b0);
      let c = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, vals[i] as i64, 0);
      bld.setTermRet(b0, c);
    }

    let enc = encodeMirModuleWithHashes(mod, hashes, 3);
    if (enc.len <= 20) return 1;
    let hdrWords = enc.data as i32*;
    if (hdrWords[1] != MIRB_VERSION) return 2;
    if ((hdrWords[2] & MIRB_FLAG_HAS_FN_INDEX) == 0) return 3;

    let err = new ByteBuffer(256);
    let idxOpt = decodeMirModuleIndex(enc.data as usize, enc.len as i32, err);
    if (idxOpt == null) return 4;
    let idx = idxOpt;
    if (idx.fnCount != 3) return 5;
    if (idx.mod.fnCount != 0) return 6; // Must NOT eagerly decode function bodies!
    if (idx.fnBodyHashes[0] != hashes[0] || idx.fnBodyHashes[1] != hashes[1] || idx.fnBodyHashes[2] != hashes[2]) {
      return 7;
    }

    // Decode ONLY fn_bravo directly via index table
    let fn1Opt = decodeMirFuncByIndex(idx, 1, err);
    if (fn1Opt == null) return 8;
    let fn1 = fn1Opt;
    if (fn1.id != 1 || fn1.instCount != 1 || fn1.instImm64[0] != (202 as i64)) return 9;
    if (fn1.nameLen != 8) return 10;

    // Decode fn_charlie via explicit decodeMirFuncAt
    let fn2Opt = decodeMirFuncAt(
      enc.data as usize,
      enc.len as i32,
      idx.fnOffsets[2],
      idx.fnLengths[2],
      idx.mod,
      2,
      err
    );
    if (fn2Opt == null) return 11;
    let fn2 = fn2Opt;
    if (fn2.instImm64[0] != (303 as i64)) return 12;

    // Reject out-of-bounds offset/length
    err.clear();
    if (decodeMirFuncAt(enc.data as usize, enc.len as i32, (enc.len as u32) + (16 as u32), 32 as u32, idx.mod, 0, err) != null) {
      return 13;
    }
    if (decodeMirFuncByIndex(idx, 3, err) != null) return 14;

    // Full decodeMirModule also succeeds and preserves all 3 functions
    let fullOpt = decodeMirModule(enc.data as usize, enc.len as i32, err);
    if (fullOpt == null) return 15;
    let full = fullOpt;
    if (full.fnCount != 3) return 16;
    if (full.getFunc(0).instImm64[0] != (101 as i64)) return 17;
    if (full.getFunc(2).instImm64[0] != (303 as i64)) return 18;
  }
  return 0;
}

export function test_lint_runner_cache_invalidation_and_eviction(): i32 {
  arenaInit(16);
  let db = queryNew(65536);
  let ws = wsNew(db as usize, 32768);

  let s1Name: String = "ModelA";
  let s1Fqn: String = "pkg.ModelA";
  let s2Name: String = "ModelB";
  let s2Fqn: String = "pkg.ModelB";

  wsBeginResourceUpdate(ws, 1);
  wsUpsertSymbol(ws, 1, 0, WS_DOMAIN_MS, 1, 10, 0, 50, s1Name.data as usize, s1Name.len as i32, s1Fqn.data as usize, s1Fqn.len as i32, 11, QUERY_DUR_LOW);
  wsUpsertSymbol(ws, 2, 0, WS_DOMAIN_MS, 1, 10, 51, 99, s2Name.data as usize, s2Name.len as i32, s2Fqn.data as usize, s2Fqn.len as i32, 22, QUERY_DUR_LOW);
  wsFinishResourceUpdate(ws, 1);

  let lr = lintRunnerNew(ws, db as usize);
  let rName: String = "lint__check";
  let rIdx = lintRegisterRule(lr, 10, 1, 1, 2, rName.data as usize, rName.len as i32);
  if (rIdx != 0) return 1;

  unsafe {
    let outSym = alloc(4) as i32*;
    let outLint = alloc(4) as i32*;

    // First pending task is sym 1, rule 1
    if (lintNextPendingTask(lr, 1, 10, outSym, outLint) != LINT_STEP_TASK) return 2;
    if (outSym[0] != 1 || outLint[0] != 1) return 3;

    // Emit one diagnostic with related location and cache it
    let msg: String = "type mismatch";
    let dStart = lintDiagCount(lr);
    lintEmitDiag(lr, 1, 1, 2, 5, 12, 2, 60, 65, 3001, msg.data as usize, msg.len as i32);
    let dEnd = lintDiagCount(lr);
    if (lintStoreSymbolCache(lr, 1, 1, 1, dStart, dEnd) < 0) return 4;
    if (lintRecomputes(lr) != 1) return 5;
    if (lintDiagCode(lr, 0) != 3001 || lintDiagSymbol(lr, 0) != 1 || lintDiagRelSymbol(lr, 0) != 2) return 6;

    // Range resolution
    let rStart = alloc(4) as i32*;
    let rEnd = alloc(4) as i32*;
    if (lintResolveDiagRange(lr, 0, rStart, rEnd) != 1) return 7;
    if (rStart[0] != 5 || rEnd[0] != 12) return 8;

    // Second task is sym 2, cache empty result
    if (lintNextPendingTask(lr, 1, 10, outSym, outLint) != LINT_STEP_TASK) return 9;
    if (outSym[0] != 2) return 10;
    lintStoreSymbolCache(lr, 2, 1, 1, lintDiagCount(lr), lintDiagCount(lr));
    if (lintNextPendingTask(lr, 1, 10, outSym, outLint) != LINT_STEP_DONE) return 11;

    // Reset and re-run -> both should hit cache and replay sym 1's diagnostic
    lintClearDiags(lr);
    lintResetCursor(lr);
    if (lintNextPendingTask(lr, 1, 10, outSym, outLint) != LINT_STEP_DONE) return 12;
  }
  if (lintCacheHits(lr) != 2) return 13;
  if (lintDiagCount(lr) != 1 || lintDiagCode(lr, 0) != 3001) return 14;

  // Input revision change invalidates sym 1's memo cache
  let newSrc: String = "changed";
  querySetInput(db, 1, newSrc.data as usize, newSrc.len as i32, QUERY_DUR_LOW);
  if (lintCheckSymbolCache(lr, 1, 1, 1) != 0) return 15;

  // Explicit dirty marking blocks cache hit even when memo is valid
  lintMarkSymbolDirty(lr, 2);
  if (lintCheckSymbolCache(lr, 2, 1, 1) != 0) return 16;

  // Transitive dirty marking + eviction + fault recording
  if (lintMarkDirtyTransitive(lr, 1) < 1) return 17;
  let removed = lintEvictSymbolDiags(lr, 1);
  if (removed != 1 || lintDiagCount(lr) != 0) return 18;
  lintRecordFailure(lr, 1, 1, 42);
  if (lintFailureCount(lr) != 1) return 19;

  return 0;
}
