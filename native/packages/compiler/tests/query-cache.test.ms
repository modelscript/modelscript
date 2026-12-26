// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for Salsa QueryDb compiler driver, durability tiers,
// early-cutoff per-file exported signature & per-function body hashing,
// QDB2 snapshot persistence, reverse-importer dirty classification,
// and content-addressed MIRB2 module caching.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  QUERY_CLAIM_CLAIMED,
  QUERY_CLAIM_CYCLE,
  QUERY_CLAIM_HIT,
  QUERY_CLAIM_WAIT,
  QUERY_DUR_HIGH,
  QUERY_DUR_LOW,
  QUERY_DUR_MED,
  queryCheckMemoWith,
  queryMemoBackdates,
  queryMemoValLen,
  queryMemoValPtr,
  queryNew,
} from "@modelscript/query/query";
import {
  QSH_MAGIC,
  QSH_SLAB_OFFSET,
  querySharedClaimForMemo,
  querySharedComputedCount,
  querySharedDedupHits,
  querySharedHasWaitCycle,
  querySharedHashKey,
  querySharedInit,
  querySharedPrewarmBegin,
  querySharedPrewarmPublish,
  querySharedPrewarmWorkspace,
  querySharedPublish,
  querySharedPublishForMemo,
  querySharedSetWaitingOn,
  querySharedSlotOwner,
  querySharedSlotState,
  querySharedTryClaim,
  querySharedTryClaimNonBlocking,
  querySharedValLen,
  querySharedValPtr,
} from "@modelscript/query/shared-query";
import {
  AstNode,
  DECL_FLAG_EXPORT,
  NodeKind,
  appendChild,
  makeBlock,
  makeField,
  makeInt,
  makeParam,
  makeType,
  newNode,
} from "../src/ir/ast";
import { MirFunc, MirModule } from "../src/ir/mir";
import { MirBuilder } from "../src/ir/mir-builder";
import {
  CC_DEFAULT,
  EFF_ALL,
  LINK_EXPORT,
  MIR_OP_CALL,
  MIR_OP_CONST_INT,
  REG_SEQ,
  TY_MIR_I32,
  TY_MIR_I64,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { decodeMirModule, encodeMirModule } from "../src/ir/mir-codec";
import {
  WASM_MIR_WBC_VERSION,
  WBC_HEADER_BYTES,
  WBC_MAGIC,
  clearWasmBodyCache,
  emitWasmMir,
  getWasmBodyCacheMisses,
  getWasmBodyCacheOutputLen,
  getWasmBodyCacheOutputPtr,
  setWasmBodyCacheConfig,
} from "../src/emit/wasm-mir";
import {
  DIRTY_BODY_ONLY,
  DIRTY_CLEAN,
  DIRTY_NEW_FILE,
  DIRTY_SIG_CHANGED,
  classifyPathDurability,
  cleanCacheDir,
  clearCompilerCacheFingerprintOverride,
  clearMirFnBodyHashes,
  compilerDbClassifyDirtyModules,
  compilerDbLoadQdb2,
  compilerDbLoadSnapshot,
  compilerDbLookupFn,
  compilerDbLookupSignature,
  compilerDbNew,
  compilerDbRecordFn,
  compilerDbRecordImport,
  compilerDbRecordInput,
  compilerDbRecordModule,
  compilerDbRecordSignature,
  compilerDbSaveQdb2,
  compilerDbSaveSnapshot,
  computeContentHash64,
  computeExportedSignatureHash,
  computeFileExportedSignatureHash,
  computeFnBodyHash,
  computeNormalizedContentHash64,
  decodeAstModule,
  encodeAstModule,
  ensureDirRecursive,
  formatHash64Hex,
  getCompilerCacheFingerprint,
  getCompilerCacheFingerprint32,
  saveCachedAst,
  saveCachedMir,
  saveCachedMirIncremental,
  saveCachedMirWithHashes,
  saveCachedWasmBodies,
  saveDepsManifest,
  saveDepsManifestWithNorm,
  setCompilerCacheFingerprintOverride,
  setDepsUseNormalized,
  spliceUnchangedMirFuncs,
  tryLoadCachedAst,
  tryLoadCachedMir,
  tryLoadCachedMirIndex,
  tryLoadCachedWasmBodies,
  tryLoadPreviousMirForSplice,
  verifyDepsManifest,
  verifyDepsManifestNormalized,
} from "../src/module/query-driver";

function makeExportedProg(retTypeName: String, bodyIntVal: i32, structFieldName: String): AstNode {
  let prog = newNode(NodeKind.Program, 1, 1);

  // export struct Point { <structFieldName>: i32; }
  let st = newNode(NodeKind.Struct, 1, 1);
  st.op = DECL_FLAG_EXPORT;
  st.setNameView("Point");
  let f1 = makeField(structFieldName.data as usize, structFieldName.len as i32, makeType("i32" as usize, 3, 1, 1), 1, 1);
  appendChild(st, f1);
  appendChild(prog, st);

  // export function add(a: i32, b: i32): <retTypeName> { return <bodyIntVal>; }
  let fn = newNode(NodeKind.Fn, 2, 1);
  fn.op = DECL_FLAG_EXPORT;
  fn.setNameView("add");
  appendChild(fn, makeParam("a" as usize, 1, makeType("i32" as usize, 3, 2, 1), 2, 1));
  appendChild(fn, makeParam("b" as usize, 1, makeType("i32" as usize, 3, 2, 1), 2, 1));
  fn.extra = makeType(retTypeName.data as usize, retTypeName.len as i32, 2, 1);
  let blk = makeBlock(2, 1);
  let ret = newNode(NodeKind.Return, 2, 1);
  ret.left = makeInt(bodyIntVal, 2, 1);
  appendChild(blk, ret);
  fn.right = blk;
  appendChild(prog, fn);

  return prog;
}

export function test_durability_classification(): i32 {
  arenaInit(4);
  if (classifyPathDurability("/repo/native/packages/std/src/mem/arena.ms") != QUERY_DUR_HIGH) return 1;
  if (classifyPathDurability("/repo/.modelscript/lock.json") != QUERY_DUR_HIGH) return 2;
  if (classifyPathDurability("/repo/native/packages/query/src/query.ms") != QUERY_DUR_MED) return 3;
  if (classifyPathDurability("/repo/native/packages/foo/src/lib.ms") != QUERY_DUR_MED) return 4;
  if (classifyPathDurability("/repo/native/tools/bootstrap/main.ms") != QUERY_DUR_LOW) return 5;
  if (classifyPathDurability("src/app.ms") != QUERY_DUR_LOW) return 6;
  return 0;
}

export function test_signature_hash_early_cutoff(): i32 {
  arenaInit(8);
  let p1 = makeExportedProg("i32", 42, "x");
  let p2 = makeExportedProg("i32", 9999, "x"); // Body-only change
  let p3 = makeExportedProg("i64", 42, "x");   // Return type change
  let p4 = makeExportedProg("i32", 42, "y");   // Exported struct field rename

  let h1 = computeExportedSignatureHash(p1);
  let h2 = computeExportedSignatureHash(p2);
  let h3 = computeExportedSignatureHash(p3);
  let h4 = computeExportedSignatureHash(p4);

  if (h1 != h2) return 1; // Body edit MUST preserve exported signature hash
  if (h1 == h3) return 2; // Return type change MUST alter signature hash
  if (h1 == h4) return 3; // Exported struct field change MUST alter signature hash

  // Verify QueryDb memo backdating when recording identical signature hash
  let db = compilerDbNew(".msc-cache-unused");
  compilerDbRecordInput(db, 0, "src/app.ms", "let a = 1;" as usize, 10);
  let m1 = compilerDbRecordSignature(db, 0, h1);
  if (m1 < 0) return 4;
  compilerDbRecordInput(db, 0, "src/app.ms", "let a = 2;" as usize, 10);
  let m2 = compilerDbRecordSignature(db, 0, h2);
  if (m2 != m1) return 5;
  if (queryMemoBackdates(db.qdb, m2) < 1) return 6;
  return 0;
}

export function test_qdb2_and_mirb2_roundtrip(): i32 {
  arenaInit(16);
  let db = compilerDbNew(".msc-cache-unused");
  let sigHash: u64 = 0x0123456789abcdef as u64;
  let src: String = "export function main(): i32 { return 7; }";
  compilerDbRecordInput(db, 1, "/repo/native/src/main.ms", src.data as usize, src.len as i32);
  if (compilerDbRecordSignature(db, 1, sigHash) < 0) return 1;
  if (compilerDbRecordModule(db, "/repo/native/src/main.ms", 0xaaaaaaaaaaaaaaaa as u64, sigHash) < 0) return 15;
  if (compilerDbRecordFn(db, 0xbbbbbbbbbbbbbbbb as u64, 0, 0xcccccccccccccccc as u64, 0xdddddddddddddddd as u64) < 0) return 16;

  // In-memory QDB2 roundtrip
  let snapBuf = alloc(262144);
  let snapLen = compilerDbSaveQdb2(db, snapBuf, 262144);
  if (snapLen <= 40) return 2;
  let db2 = compilerDbNew(".msc-cache-unused");
  if (compilerDbLoadQdb2(db2, snapBuf, snapLen) != 0) return 3;
  unsafe {
    let outBox = alloc(8) as u64*;
    if (!compilerDbLookupSignature(db2, 1, outBox)) return 4;
    if (outBox[0] != sigHash) return 5;
    if (db2.modCount != 1 || db2.modSrcHashes[0] != (0xaaaaaaaaaaaaaaaa as u64) || db2.modSigHashes[0] != sigHash) return 17;
    let bodyBox = alloc(8) as u64*;
    let fnSigBox = alloc(8) as u64*;
    if (!compilerDbLookupFn(db2, 0xbbbbbbbbbbbbbbbb as u64, 0, bodyBox, fnSigBox)) return 18;
    if (bodyBox[0] != (0xcccccccccccccccc as u64) || fnSigBox[0] != (0xdddddddddddddddd as u64)) return 19;

    // Corrupt checksum byte MUST be rejected
    (snapBuf as u8*)[snapLen - 1] = ((snapBuf as u8*)[snapLen - 1] ^ 0xffu8);
  }
  let dbBad = compilerDbNew(".msc-cache-unused");
  if (compilerDbLoadQdb2(dbBad, snapBuf, snapLen) >= 0) return 20;

  // In-memory MIRB2 roundtrip
  let mod = new MirModule();
  let fn = new MirFunc(0, "answer" as usize, 6, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let r0 = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let b0 = bld.addBlock(r0);
  bld.positionAtBlock(b0);
  let v0 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 42 as i64, 0);
  bld.setTermRet(b0, v0);

  let enc = encodeMirModule(mod);
  if (enc.len <= 20) return 6;
  let errBuf = new ByteBuffer(128);
  let dec = decodeMirModule(enc.data as usize, enc.len as i32, errBuf);
  if (dec == null) return 7;
  let decMod = dec;
  if (decMod.fnCount != 1) return 8;
  let decFn = decMod.getFunc(0);
  if (decFn.blkCount != 1 || decFn.instCount != 1) return 9;
  unsafe { if (decFn.instImm64[0] != (42 as i64)) return 10; }

  // Best-effort disk roundtrip (silently skipped if cwd is read-only)
  let tmpDir: String = "dist/.query-cache-test-tmp";
  if (compilerDbSaveSnapshot(db, tmpDir)) {
    let db3 = compilerDbNew(tmpDir);
    if (!compilerDbLoadSnapshot(db3, tmpDir)) { cleanCacheDir(tmpDir); return 11; }
    let keyHex = formatHash64Hex(sigHash);
    if (!saveCachedMir(tmpDir, keyHex, mod)) { cleanCacheDir(tmpDir); return 12; }
    let loadedMir = tryLoadCachedMir(tmpDir, keyHex);
    if (loadedMir == null) { cleanCacheDir(tmpDir); return 13; }
    if (loadedMir.fnCount != 1) { cleanCacheDir(tmpDir); return 14; }
    cleanCacheDir(tmpDir);
  }
  return 0;
}

function makeSimpleFnNode(name: String, retVal: i32, line: i32, col: i32, fileId: i32): AstNode {
  let fn = newNode(NodeKind.Fn, line, col);
  fn.fileId = fileId;
  fn.op = DECL_FLAG_EXPORT;
  fn.setNameView(name);
  fn.setEndSpan(line + 5, col + 1);
  appendChild(fn, makeParam("x" as usize, 1, makeType("i32" as usize, 3, line, col), line, col));
  fn.extra = makeType("i32" as usize, 3, line, col);
  let blk = makeBlock(line, col);
  blk.fileId = fileId;
  let ret = newNode(NodeKind.Return, line + 1, col + 2);
  ret.fileId = fileId;
  ret.left = makeInt(retVal, line + 1, col + 9);
  appendChild(blk, ret);
  fn.right = blk;
  return fn;
}

export function test_fn_body_hash_and_per_file_sig(): i32 {
  arenaInit(8);
  // Same body, different line/col/fileId/comment-shifted positions -> SAME hash
  let f1 = makeSimpleFnNode("compute", 42, 10, 1, 0);
  let f2 = makeSimpleFnNode("compute", 42, 250, 9, 3);
  // Different literal in body -> DIFFERENT hash
  let f3 = makeSimpleFnNode("compute", 99, 10, 1, 0);

  let h1 = computeFnBodyHash(f1);
  let h2 = computeFnBodyHash(f2);
  let h3 = computeFnBodyHash(f3);
  if (h1 != h2) return 1;
  if (h1 == h3) return 2;

  // Per-file signature hash isolates fileId 0 from fileId 1 in the same Program AST
  let progA = newNode(NodeKind.Program, 1, 1);
  appendChild(progA, makeSimpleFnNode("alpha", 1, 1, 1, 0));
  appendChild(progA, makeSimpleFnNode("beta", 2, 1, 1, 1));

  let progB = newNode(NodeKind.Program, 1, 1);
  appendChild(progB, makeSimpleFnNode("alpha", 1, 1, 1, 0));
  appendChild(progB, makeSimpleFnNode("beta_renamed", 2, 1, 1, 1));

  if (computeFileExportedSignatureHash(progA, 0) != computeFileExportedSignatureHash(progB, 0)) return 3;
  if (computeFileExportedSignatureHash(progA, 1) == computeFileExportedSignatureHash(progB, 1)) return 4;
  return 0;
}

export function test_dirty_classification_early_cutoff(): i32 {
  arenaInit(8);
  // Graph: app.ms (0) -> mid.ms (1) -> lib.ms (2)
  let prev = compilerDbNew(".msc-cache-unused");
  compilerDbRecordModule(prev, "src/app.ms", 100 as u64, 1000 as u64);
  compilerDbRecordModule(prev, "src/mid.ms", 200 as u64, 2000 as u64);
  compilerDbRecordModule(prev, "src/lib.ms", 300 as u64, 3000 as u64);

  unsafe {
    let status = alloc(4 * 4) as i32*;
    let inv = alloc(4) as u8*;

    // Case 1: Body-only edit in lib.ms (srcHash changes 300 -> 301, sigHash stays 3000)
    let curBody = compilerDbNew(".msc-cache-unused");
    compilerDbRecordModule(curBody, "src/app.ms", 100 as u64, 1000 as u64);
    compilerDbRecordModule(curBody, "src/mid.ms", 200 as u64, 2000 as u64);
    compilerDbRecordModule(curBody, "src/lib.ms", 301 as u64, 3000 as u64);
    compilerDbRecordImport(curBody, 0, 1);
    compilerDbRecordImport(curBody, 1, 2);

    let dirty1 = compilerDbClassifyDirtyModules(curBody, prev, status, inv, 4);
    if (dirty1 != 1) return 1;
    if (status[0] != DIRTY_CLEAN || inv[0] != 0u8) return 2;
    if (status[1] != DIRTY_CLEAN || inv[1] != 0u8) return 3;
    if (status[2] != DIRTY_BODY_ONLY || inv[2] != 1u8) return 4;

    // Case 2: Signature edit in lib.ms (srcHash 300 -> 302, sigHash 3000 -> 3999)
    // MUST invalidate lib.ms AND transitively invalidate mid.ms and app.ms!
    let curSig = compilerDbNew(".msc-cache-unused");
    compilerDbRecordModule(curSig, "src/app.ms", 100 as u64, 1000 as u64);
    compilerDbRecordModule(curSig, "src/mid.ms", 200 as u64, 2000 as u64);
    compilerDbRecordModule(curSig, "src/lib.ms", 302 as u64, 3999 as u64);
    compilerDbRecordImport(curSig, 0, 1);
    compilerDbRecordImport(curSig, 1, 2);

    let dirty2 = compilerDbClassifyDirtyModules(curSig, prev, status, inv, 4);
    if (dirty2 != 3) return 5;
    if (status[2] != DIRTY_SIG_CHANGED || inv[2] != 1u8) return 6;
    if (status[1] != DIRTY_CLEAN || inv[1] != 1u8) return 7;
    if (status[0] != DIRTY_CLEAN || inv[0] != 1u8) return 8;

    // Case 3: New file added
    let curNew = compilerDbNew(".msc-cache-unused");
    compilerDbRecordModule(curNew, "src/app.ms", 100 as u64, 1000 as u64);
    compilerDbRecordModule(curNew, "src/extra.ms", 400 as u64, 4000 as u64);
    let dirty3 = compilerDbClassifyDirtyModules(curNew, prev, status, inv, 4);
    if (dirty3 != 1 || status[1] != DIRTY_NEW_FILE) return 9;
  }
  return 0;
}

export function test_qsh1_atomic_table_and_dedup(): i32 {
  arenaInit(8);
  let base = alloc((QSH_SLAB_OFFSET + 4096) as usize);
  if (querySharedInit(base, 4096) != 0) return 1;
  unsafe {
    if ((base as i32*)[0] != QSH_MAGIC) return 2;
  }
  if (querySharedComputedCount(base) != 0) return 3;
  if (querySharedDedupHits(base) != 0) return 4;

  unsafe {
    let slotBox = alloc(4) as i32*;
    let keyHash = querySharedHashKey(10, 42, 7);
    if (querySharedTryClaim(base, keyHash, 1, slotBox as usize) != QUERY_CLAIM_CLAIMED) return 5;
    let s1 = slotBox[0];
    if (querySharedSlotState(base, s1) != 1 || querySharedSlotOwner(base, s1) != 1) return 6;

    let payload: String = "hello-qsh1";
    if (querySharedPublish(base, s1, payload.data as usize, payload.len as i32) != 0) return 7;
    if (querySharedSlotState(base, s1) != 2) return 8;
    if (querySharedComputedCount(base) != 1) return 9;

    if (querySharedTryClaim(base, keyHash, 2, slotBox as usize) != QUERY_CLAIM_HIT) return 10;
    let s2 = slotBox[0];
    if (s2 != s1) return 11;
    if (querySharedDedupHits(base) != 1) return 12;
    let vp = querySharedValPtr(base, s2);
    let vl = querySharedValLen(base, s2);
    if (vl != (payload.len as i32)) return 13;
    if (!String.fromBytes(vp as u8*, vl as isize).equals(payload)) return 14;

    // Bridge two separate QueryDb instances through QSH1
    let db1 = queryNew(4096);
    let db2 = queryNew(4096);
    let memoBox = alloc(4) as i32*;
    let bSt1 = querySharedClaimForMemo(base, db1 as usize, 20, 99, 3, 1, slotBox as usize, memoBox as usize);
    if (bSt1 != QUERY_CLAIM_CLAIMED) return 15;
    let bridgeVal: String = "sig-99-v1";
    if (querySharedPublishForMemo(base, db1 as usize, memoBox[0], slotBox[0], bridgeVal.data as usize, bridgeVal.len as i32) != 0) return 16;

    let bSt2 = querySharedClaimForMemo(base, db2 as usize, 20, 99, 3, 2, slotBox as usize, memoBox as usize);
    if (bSt2 != QUERY_CLAIM_HIT) return 17;
    let localHit = queryCheckMemoWith(db2, 20, 99, 3);
    if (localHit < 0) return 18;
    let lvp = queryMemoValPtr(db2, localHit);
    let lvl = queryMemoValLen(db2, localHit);
    if (lvl != (bridgeVal.len as i32)) return 19;
    if (!String.fromBytes(lvp as u8*, lvl as isize).equals(bridgeVal)) return 20;
  }
  return 0;
}

export function test_qsh1_cycle_detection_and_prewarm(): i32 {
  arenaInit(8);
  let base = alloc((QSH_SLAB_OFFSET + 4096) as usize);
  if (querySharedInit(base, 4096) != 0) return 1;

  unsafe {
    let slotBox = alloc(4) as i32*;
    let kA = querySharedHashKey(30, 1, 0);
    let kB = querySharedHashKey(30, 2, 0);

    // Worker 1 claims A; self-reclaim MUST detect cycle immediately.
    if (querySharedTryClaim(base, kA, 1, slotBox as usize) != QUERY_CLAIM_CLAIMED) return 2;
    let slotA = slotBox[0];
    if (querySharedTryClaim(base, kA, 1, slotBox as usize) != QUERY_CLAIM_CYCLE) return 3;

    // Worker 2 claims B; simulate wait-for edge 1 -> 2, then worker 2 asks for A -> cycle!
    if (querySharedTryClaim(base, kB, 2, slotBox as usize) != QUERY_CLAIM_CLAIMED) return 4;
    querySharedSetWaitingOn(base, 1, 2);
    if (!querySharedHasWaitCycle(base, 2, 1)) return 5;
    if (querySharedTryClaim(base, kA, 2, slotBox as usize) != QUERY_CLAIM_CYCLE) return 6;
    querySharedSetWaitingOn(base, 1, 0);

    // 3-worker transitive wait-for cycle: 1 -> 2 -> 3 -> 1
    querySharedSetWaitingOn(base, 1, 2);
    querySharedSetWaitingOn(base, 2, 3);
    if (!querySharedHasWaitCycle(base, 3, 1)) return 7;
    querySharedSetWaitingOn(base, 1, 0);
    querySharedSetWaitingOn(base, 2, 0);

    // Non-blocking claim returns QUERY_CLAIM_WAIT for in-progress peer slot (no cycle).
    if (querySharedTryClaimNonBlocking(base, kA, 3, slotBox as usize) != QUERY_CLAIM_WAIT) return 8;

    // Prewarm workspace batch: key 10 (pre-published), key 11 (held by worker 1), key 12 & 13 (fresh).
    let k10 = querySharedHashKey(40, 10, 0);
    if (querySharedPrewarmBegin(base, k10, 1, slotBox as usize) != QUERY_CLAIM_CLAIMED) return 9;
    let v10: String = "prewarm-10";
    if (querySharedPrewarmPublish(base, slotBox[0], v10.data as usize, v10.len as i32) != 0) return 10;

    let k11 = querySharedHashKey(40, 11, 0);
    if (querySharedPrewarmBegin(base, k11, 1, slotBox as usize) != QUERY_CLAIM_CLAIMED) return 11;

    let keyIds = alloc(16) as i32*;
    keyIds[0] = 10;
    keyIds[1] = 11;
    keyIds[2] = 12;
    keyIds[3] = 13;
    let claimedBox = alloc(4) as i32*;
    let hitsBox = alloc(4) as i32*;
    let cyclesBox = alloc(4) as i32*;
    let db = queryNew(4096);
    let ready = querySharedPrewarmWorkspace(
      base,
      db as usize,
      40,
      keyIds as usize,
      4,
      2,
      claimedBox as usize,
      hitsBox as usize,
      cyclesBox as usize
    );
    if (ready != 3) return 12;
    if (hitsBox[0] != 1 || claimedBox[0] != 2 || cyclesBox[0] != 0) return 13;
    if (queryCheckMemoWith(db, 40, 10, 0) < 0) return 14;
    // Clean up slotA reference sanity
    if (querySharedSlotState(base, slotA) != 1) return 15;
  }
  return 0;
}

function writeTestFile(path: String, content: String): bool {
  return writeFile(path.data as usize, path.len as usize, content.data as usize, content.len as usize) == 0;
}

export function test_normalized_hash_comments_and_quotes(): i32 {
  arenaInit(8);
  let base: String = "export function f(): i32 { return 1; }";
  let withLineComment: String = "// header\nexport function f(): i32 { return 1; } // 1-line body edit comment\n";
  let withBlockComment: String = "/* lead */ export /* mid */ function   f():\ti32\n{ return 1; }";
  let bodyEdit: String = "export function f(): i32 { return 2; }";

  let hBase = computeNormalizedContentHash64(base.data as usize, base.len as i32);
  let hLine = computeNormalizedContentHash64(withLineComment.data as usize, withLineComment.len as i32);
  let hBlock = computeNormalizedContentHash64(withBlockComment.data as usize, withBlockComment.len as i32);
  let hBody = computeNormalizedContentHash64(bodyEdit.data as usize, bodyEdit.len as i32);

  if (hBase != hLine) return 1;
  if (hBase != hBlock) return 2;
  if (hBase == hBody) return 3;

  // Quoted literals containing // and /* */ MUST NOT be stripped.
  let urlA: String = "let u = \"http://a\";";
  let urlB: String = "let u = \"http://b\";";
  let urlComment: String = "let u = \"http://a\"; // trailing";
  let hUrlA = computeNormalizedContentHash64(urlA.data as usize, urlA.len as i32);
  let hUrlB = computeNormalizedContentHash64(urlB.data as usize, urlB.len as i32);
  let hUrlC = computeNormalizedContentHash64(urlComment.data as usize, urlComment.len as i32);
  if (hUrlA == hUrlB) return 4;
  if (hUrlA != hUrlC) return 5;

  let blkA: String = "let s = \"/* alpha */\";";
  let blkB: String = "let s = \"/* beta */\";";
  if (computeNormalizedContentHash64(blkA.data as usize, blkA.len as i32) ==
      computeNormalizedContentHash64(blkB.data as usize, blkB.len as i32)) return 6;

  // Escaped quote inside double-quoted literal must keep following // inside the string.
  let escA: String = "let s = \"a\\\"//one\";";
  let escB: String = "let s = \"a\\\"//two\";";
  if (computeNormalizedContentHash64(escA.data as usize, escA.len as i32) ==
      computeNormalizedContentHash64(escB.data as usize, escB.len as i32)) return 7;

  // Single-quoted and backtick literals preserved verbatim (including internal spaces/comments).
  let sqA: String = "let c = '//x';";
  let sqB: String = "let c = '//y';";
  if (computeNormalizedContentHash64(sqA.data as usize, sqA.len as i32) ==
      computeNormalizedContentHash64(sqB.data as usize, sqB.len as i32)) return 8;

  let btA: String = "let t = `a  /* 1 */  b`;";
  let btB: String = "let t = `a /* 1 */ b`;";
  let btC: String = "let t = `a  /* 2 */  b`;";
  let hBtA = computeNormalizedContentHash64(btA.data as usize, btA.len as i32);
  if (hBtA == computeNormalizedContentHash64(btB.data as usize, btB.len as i32)) return 9;
  if (hBtA == computeNormalizedContentHash64(btC.data as usize, btC.len as i32)) return 10;

  // Identifiers separated by a block comment must NOT collapse into one identifier.
  let sepComment: String = "a/*c*/b";
  let sepSpace: String = "a b";
  let merged: String = "ab";
  if (computeNormalizedContentHash64(sepComment.data as usize, sepComment.len as i32) !=
      computeNormalizedContentHash64(sepSpace.data as usize, sepSpace.len as i32)) return 11;
  if (computeNormalizedContentHash64(sepComment.data as usize, sepComment.len as i32) ==
      computeNormalizedContentHash64(merged.data as usize, merged.len as i32)) return 12;

  return 0;
}

export function test_deps_manifest_normalized_and_legacy(): i32 {
  arenaInit(16);
  let tmpDir: String = "dist/.query-cache-deps-tmp";
  cleanCacheDir(tmpDir);
  if (!ensureDirRecursive(tmpDir)) return 0; // Skip silently if cwd is read-only

  let srcPath: String = "dist/.query-cache-deps-tmp/sample.ms";
  let v1: String = "export function main(): i32 { return 7; }\n";
  let vComment: String = "export function main(): i32 { return 7; } // comment-only edit\n";
  let vBody: String = "export function main(): i32 { return 8; }\n";
  if (!writeTestFile(srcPath, v1)) { cleanCacheDir(tmpDir); return 1; }

  let entryKey: String = "1111111111111111";
  let mirKey: String = "2222222222222222";
  let sigKey: String = "3333333333333333";

  unsafe {
    let pPtrs = alloc(sizeof(usize)) as usize*;
    let pLens = alloc(4) as i32*;
    let rawArr = alloc(8) as u64*;
    let normArr = alloc(8) as u64*;
    pPtrs[0] = srcPath.data as usize;
    pLens[0] = srcPath.len as i32;
    rawArr[0] = computeContentHash64(v1.data as usize, v1.len as i32);
    normArr[0] = computeNormalizedContentHash64(v1.data as usize, v1.len as i32);

    if (!saveDepsManifestWithNorm(tmpDir, entryKey, mirKey, sigKey, 1, pPtrs, pLens, rawArr, normArr)) {
      cleanCacheDir(tmpDir);
      return 2;
    }

    // Exact match hits both normalized and raw checks.
    if (!verifyDepsManifestNormalized(tmpDir, entryKey, false).equals(mirKey)) { cleanCacheDir(tmpDir); return 3; }
    if (!verifyDepsManifestNormalized(tmpDir, entryKey, true).equals(mirKey)) { cleanCacheDir(tmpDir); return 4; }

    // Comment-only edit hits normalized manifest, misses raw-only manifest.
    if (!writeTestFile(srcPath, vComment)) { cleanCacheDir(tmpDir); return 5; }
    if (verifyDepsManifestNormalized(tmpDir, entryKey, false).len != 0) { cleanCacheDir(tmpDir); return 6; }
    if (!verifyDepsManifestNormalized(tmpDir, entryKey, true).equals(mirKey)) { cleanCacheDir(tmpDir); return 7; }
    setDepsUseNormalized(true);
    if (!verifyDepsManifest(tmpDir, entryKey).equals(mirKey)) { cleanCacheDir(tmpDir); return 8; }
    setDepsUseNormalized(false);
    if (verifyDepsManifest(tmpDir, entryKey).len != 0) { cleanCacheDir(tmpDir); return 9; }
    setDepsUseNormalized(true);

    // Real 1-line body edit misses even with normalized checking enabled.
    if (!writeTestFile(srcPath, vBody)) { cleanCacheDir(tmpDir); return 10; }
    if (verifyDepsManifestNormalized(tmpDir, entryKey, true).len != 0) { cleanCacheDir(tmpDir); return 11; }

    // Legacy 2-column `<rawHex> <path>` manifest remains backward compatible.
    if (!writeTestFile(srcPath, v1)) { cleanCacheDir(tmpDir); return 12; }
    let depsDir = "dist/.query-cache-deps-tmp/deps";
    ensureDirRecursive(depsDir);
    let legacyKey: String = "4444444444444444";
    let legacyPath: String = "dist/.query-cache-deps-tmp/deps/4444444444444444.deps";
    let rawHex = formatHash64Hex(rawArr[0]);
    let legacyBuf = new ByteBuffer(256);
    legacyBuf.writeView(mirKey);
    legacyBuf.writeByte(10);
    legacyBuf.writeView(sigKey);
    legacyBuf.writeByte(10);
    legacyBuf.writeView(rawHex);
    legacyBuf.writeByte(32);
    legacyBuf.writeView(srcPath);
    legacyBuf.writeByte(10);
    if (!writeTestFile(legacyPath, legacyBuf.toView())) { cleanCacheDir(tmpDir); return 13; }
    if (!verifyDepsManifestNormalized(tmpDir, legacyKey, true).equals(mirKey)) { cleanCacheDir(tmpDir); return 14; }
    if (!writeTestFile(srcPath, vComment)) { cleanCacheDir(tmpDir); return 15; }
    if (verifyDepsManifestNormalized(tmpDir, legacyKey, true).len != 0) { cleanCacheDir(tmpDir); return 16; }

    // saveDepsManifest auto-computes normalized hash when file is readable on disk.
    if (!writeTestFile(srcPath, v1)) { cleanCacheDir(tmpDir); return 17; }
    let autoKey: String = "5555555555555555";
    if (!saveDepsManifest(tmpDir, autoKey, mirKey, sigKey, 1, pPtrs, pLens, rawArr)) { cleanCacheDir(tmpDir); return 18; }
    if (!writeTestFile(srcPath, vComment)) { cleanCacheDir(tmpDir); return 19; }
    if (!verifyDepsManifestNormalized(tmpDir, autoKey, true).equals(mirKey)) { cleanCacheDir(tmpDir); return 20; }
  }
  cleanCacheDir(tmpDir);
  return 0;
}

function makeConstRetMirFunc(id: i32, mod: MirModule, name: String, retTy: i32, val: i64): MirFunc {
  let fn = new MirFunc(id, name.data as usize, name.len as i32, retTy, retTy, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let r0 = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let b0 = bld.addBlock(r0);
  bld.positionAtBlock(b0);
  let v0 = bld.appendInst0(MIR_OP_CONST_INT, retTy, 0, 0, val, 0);
  bld.setTermRet(b0, v0);
  return fn;
}

function makeCallMirFunc(id: i32, mod: MirModule, name: String, retTy: i32, calleeId: i32): MirFunc {
  let fn = new MirFunc(id, name.data as usize, name.len as i32, retTy, retTy, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let bld = new MirBuilder(mod, fn);
  let r0 = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let b0 = bld.addBlock(r0);
  bld.positionAtBlock(b0);
  let v0 = bld.appendInst0(MIR_OP_CALL, retTy, 0, calleeId, 0 as i64, 0);
  bld.setTermRet(b0, v0);
  return fn;
}

export function test_mir_splice_unchanged_funcs(): i32 {
  arenaInit(16);
  clearMirFnBodyHashes();
  let tmpDir: String = "dist/.query-cache-splice-tmp";
  cleanCacheDir(tmpDir);
  if (!ensureDirRecursive(tmpDir)) return 0; // Skip silently if cwd is read-only

  let prevMod = new MirModule();
  makeConstRetMirFunc(0, prevMod, "helper", TY_MIR_I32, 100 as i64);
  makeConstRetMirFunc(1, prevMod, "edited", TY_MIR_I32, 1 as i64);
  makeCallMirFunc(2, prevMod, "caller_ok", TY_MIR_I32, 0);
  makeConstRetMirFunc(3, prevMod, "sig_changed", TY_MIR_I32, 7 as i64);
  makeCallMirFunc(4, prevMod, "caller_bad", TY_MIR_I32, 3);

  unsafe {
    let prevHashes = alloc(5 * 8) as u64*;
    prevHashes[0] = 0x101 as u64;
    prevHashes[1] = 0x202 as u64;
    prevHashes[2] = 0x303 as u64;
    prevHashes[3] = 0x404 as u64;
    prevHashes[4] = 0x505 as u64;

    let entryKey: String = "aaaaaaaaaaaaaaaa";
    let mirKey: String = "bbbbbbbbbbbbbbbb";
    let sigKey: String = "cccccccccccccccc";
    if (!saveCachedMirWithHashes(tmpDir, mirKey, prevMod, prevHashes, 5)) {
      cleanCacheDir(tmpDir);
      return 1;
    }

    // Write a .deps manifest pointing at a modified file so verifyDepsManifest misses,
    // while tryLoadPreviousMirForSplice still loads the old MIRB2 + hashes.
    let srcPath: String = "dist/.query-cache-splice-tmp/app.ms";
    let oldSrc: String = "export function edited(): i32 { return 1; }";
    let newSrc: String = "export function edited(): i32 { return 2; }";
    if (!writeTestFile(srcPath, oldSrc)) { cleanCacheDir(tmpDir); return 2; }
    let pPtrs = alloc(sizeof(usize)) as usize*;
    let pLens = alloc(4) as i32*;
    let rawArr = alloc(8) as u64*;
    pPtrs[0] = srcPath.data as usize;
    pLens[0] = srcPath.len as i32;
    rawArr[0] = computeContentHash64(oldSrc.data as usize, oldSrc.len as i32);
    if (!saveDepsManifest(tmpDir, entryKey, mirKey, sigKey, 1, pPtrs, pLens, rawArr)) {
      cleanCacheDir(tmpDir);
      return 3;
    }
    if (!writeTestFile(srcPath, newSrc)) { cleanCacheDir(tmpDir); return 4; }
    if (verifyDepsManifestNormalized(tmpDir, entryKey, true).len != 0) {
      cleanCacheDir(tmpDir);
      return 5;
    }

    let loadedPrevOpt = tryLoadPreviousMirForSplice(tmpDir, entryKey);
    if (loadedPrevOpt == null) { cleanCacheDir(tmpDir); return 6; }
    let loadedPrev = loadedPrevOpt;

    let newMod = new MirModule();
    makeConstRetMirFunc(0, newMod, "helper", TY_MIR_I32, 999 as i64);      // unchanged -> splice!
    makeConstRetMirFunc(1, newMod, "edited", TY_MIR_I32, 2 as i64);        // bodyHash changed -> skip
    makeCallMirFunc(2, newMod, "caller_ok", TY_MIR_I32, 0);                // calls unchanged helper -> splice!
    makeConstRetMirFunc(3, newMod, "sig_changed", TY_MIR_I64, 7 as i64);   // sig changed -> skip
    makeCallMirFunc(4, newMod, "caller_bad", TY_MIR_I32, 3);               // calls sig_changed -> skip!

    let newHashes = alloc(5 * 8) as u64*;
    newHashes[0] = 0x101 as u64;
    newHashes[1] = 0x999 as u64;
    newHashes[2] = 0x303 as u64;
    newHashes[3] = 0x404 as u64;
    newHashes[4] = 0x505 as u64;

    let mask = alloc(5) as u8*;
    let splicedCount = spliceUnchangedMirFuncs(loadedPrev, newMod, newHashes, 5, mask);
    if (splicedCount != 2) { cleanCacheDir(tmpDir); return 7; }
    if (mask[0] != 1u8 || mask[1] != 0u8 || mask[2] != 1u8 || mask[3] != 0u8 || mask[4] != 0u8) {
      cleanCacheDir(tmpDir);
      return 8;
    }
    // Verify fn 0 now carries the spliced pre-optimized body (100, not 999).
    if (newMod.getFunc(0).instImm64[0] != (100 as i64)) { cleanCacheDir(tmpDir); return 9; }
    // Verify fn 1 kept its freshly lowered body (2).
    if (newMod.getFunc(1).instImm64[0] != (2 as i64)) { cleanCacheDir(tmpDir); return 10; }
  }
  clearMirFnBodyHashes();
  cleanCacheDir(tmpDir);
  return 0;
}

export function test_compiler_versioned_cache_invalidation(): i32 {
  arenaInit(16);
  clearCompilerCacheFingerprintOverride();

  // 1. Default fingerprint is deterministic and non-zero.
  let fp1 = getCompilerCacheFingerprint();
  let fp2 = getCompilerCacheFingerprint();
  if (fp1 == (0 as u64) || fp1 != fp2) return 1;
  let fp32 = getCompilerCacheFingerprint32();
  if (fp32 != (((fp1 ^ (fp1 >> (32 as u64))) & (0xffffffff as u64)) as u32)) return 2;

  let fpA: u64 = 0x1122334455667788 as u64;
  let fpB: u64 = 0x8877665544332211 as u64;
  let fpZero: u64 = 0 as u64;

  // Override hook handles zero explicitly.
  setCompilerCacheFingerprintOverride(fpZero);
  if (getCompilerCacheFingerprint() != fpZero) { clearCompilerCacheFingerprintOverride(); return 3; }

  // 2. QDB2 in-memory fingerprint validation + legacy version rejection.
  setCompilerCacheFingerprintOverride(fpA);
  let db = compilerDbNew(".msc-cache-unused");
  let src: String = "export function ver_test(): i32 { return 1; }";
  let sigHash: u64 = 0xfedcba9876543210 as u64;
  compilerDbRecordInput(db, 1, "src/ver.ms", src.data as usize, src.len as i32);
  if (compilerDbRecordSignature(db, 1, sigHash) < 0) { clearCompilerCacheFingerprintOverride(); return 4; }
  let snapBuf = alloc(262144);
  let snapLen = compilerDbSaveQdb2(db, snapBuf, 262144);
  if (snapLen <= 36) { clearCompilerCacheFingerprintOverride(); return 5; }

  // Matching fingerprint accepts.
  let dbOk = compilerDbNew(".msc-cache-unused");
  if (compilerDbLoadQdb2(dbOk, snapBuf, snapLen) != 0) { clearCompilerCacheFingerprintOverride(); return 6; }

  // Mismatched fingerprint rejects with -9.
  setCompilerCacheFingerprintOverride(fpB);
  let dbMismatch = compilerDbNew(".msc-cache-unused");
  if (compilerDbLoadQdb2(dbMismatch, snapBuf, snapLen) != -9) { clearCompilerCacheFingerprintOverride(); return 7; }

  // Legacy QDB2 version byte (2) rejects with -2 even with matching fingerprint.
  setCompilerCacheFingerprintOverride(fpA);
  unsafe { (snapBuf as u8*)[4] = 2u8; }
  let dbLegacy = compilerDbNew(".msc-cache-unused");
  if (compilerDbLoadQdb2(dbLegacy, snapBuf, snapLen) != -2) { clearCompilerCacheFingerprintOverride(); return 8; }

  // 3. ASTC in-memory fingerprint validation + legacy version rejection.
  let prog = makeExportedProg("i32", 42, "x");
  let srcHash = computeContentHash64(src.data as usize, src.len as i32);
  unsafe {
    let astLenBox = alloc(4) as i32*;
    let astBuf = encodeAstModule(prog, srcHash, sigHash, src.data as usize, src.len as i32, astLenBox);
    if (astBuf == 0 || astLenBox[0] <= 52) { clearCompilerCacheFingerprintOverride(); return 9; }
    let outSigBox = alloc(8) as u64*;
    if (decodeAstModule(astBuf, astLenBox[0], srcHash, src.data as usize, src.len as i32, 0, outSigBox) == null) {
      clearCompilerCacheFingerprintOverride();
      return 10;
    }
    if (outSigBox[0] != sigHash) { clearCompilerCacheFingerprintOverride(); return 11; }

    // Mismatched fingerprint rejects ASTC.
    setCompilerCacheFingerprintOverride(fpB);
    if (decodeAstModule(astBuf, astLenBox[0], srcHash, src.data as usize, src.len as i32, 0, outSigBox) != null) {
      clearCompilerCacheFingerprintOverride();
      return 12;
    }

    // Legacy ASTC version (1) rejects even with matching fingerprint.
    setCompilerCacheFingerprintOverride(fpA);
    (astBuf as u8*)[4] = 1u8;
    if (decodeAstModule(astBuf, astLenBox[0], srcHash, src.data as usize, src.len as i32, 0, outSigBox) != null) {
      clearCompilerCacheFingerprintOverride();
      return 13;
    }
  }

  // 4. On-disk QDB2 / ASTC / MIRB2 (MCV1) roundtrip & stale-fingerprint rejection.
  let tmpDir: String = "dist/.query-cache-ver-tmp";
  cleanCacheDir(tmpDir);
  if (ensureDirRecursive(tmpDir)) {
    setCompilerCacheFingerprintOverride(fpA);
    let keyHex: String = "0123456789abcdef";
    let srcHashHex = formatHash64Hex(srcHash);

    if (!compilerDbSaveSnapshot(db, tmpDir)) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 14; }
    if (!saveCachedAst(tmpDir, srcHashHex, srcHash, sigHash, prog, src.data as usize, src.len as i32)) {
      clearCompilerCacheFingerprintOverride();
      cleanCacheDir(tmpDir);
      return 15;
    }

    let mod = new MirModule();
    makeConstRetMirFunc(0, mod, "ver_fn", TY_MIR_I32, 77 as i64);
    unsafe {
      let hashes = alloc(8) as u64*;
      hashes[0] = 0x555 as u64;
      if (!saveCachedMirWithHashes(tmpDir, keyHex, mod, hashes, 1)) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 16;
      }

      // Matching fingerprint accepts all three disk caches.
      let dbHit = compilerDbNew(tmpDir);
      if (!compilerDbLoadSnapshot(dbHit, tmpDir)) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 17; }
      let outSig2 = alloc(8) as u64*;
      if (tryLoadCachedAst(tmpDir, srcHashHex, srcHash, src.data as usize, src.len as i32, 0, outSig2) == null) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 18;
      }
      if (tryLoadCachedMir(tmpDir, keyHex) == null) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 19; }
      if (tryLoadCachedMirIndex(tmpDir, keyHex) == null) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 20; }

      // Mismatched fingerprint cleanly rejects all three disk caches.
      setCompilerCacheFingerprintOverride(fpB);
      let dbMiss = compilerDbNew(tmpDir);
      if (compilerDbLoadSnapshot(dbMiss, tmpDir)) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 21; }
      if (tryLoadCachedAst(tmpDir, srcHashHex, srcHash, src.data as usize, src.len as i32, 0, outSig2) != null) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 22;
      }
      if (tryLoadCachedMir(tmpDir, keyHex) != null) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 23; }
      if (tryLoadCachedMirIndex(tmpDir, keyHex) != null) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 24; }

      // Also verify tryLoadPreviousMirForSplice rejects stale .mirb under mismatched fingerprint.
      let entryKey: String = "deadbeefcafebabe";
      let srcPath: String = "dist/.query-cache-ver-tmp/ver.ms";
      if (writeTestFile(srcPath, src)) {
        let pPtrs = alloc(sizeof(usize)) as usize*;
        let pLens = alloc(4) as i32*;
        let rawArr = alloc(8) as u64*;
        pPtrs[0] = srcPath.data as usize;
        pLens[0] = srcPath.len as i32;
        rawArr[0] = srcHash;
        if (saveDepsManifest(tmpDir, entryKey, keyHex, keyHex, 1, pPtrs, pLens, rawArr)) {
          if (tryLoadPreviousMirForSplice(tmpDir, entryKey) != null) {
            clearCompilerCacheFingerprintOverride();
            cleanCacheDir(tmpDir);
            return 25;
          }
          setCompilerCacheFingerprintOverride(fpA);
          if (tryLoadPreviousMirForSplice(tmpDir, entryKey) == null) {
            clearCompilerCacheFingerprintOverride();
            cleanCacheDir(tmpDir);
            return 26;
          }
        }
      }

      // Raw unwrapped legacy MIRB2 file written directly to .mirb path MUST be rejected.
      let legacyKey: String = "fedcba9876543210";
      let legacyMirPath: String = "dist/.query-cache-ver-tmp/mir/fedcba9876543210.mirb";
      let rawMir = encodeMirModule(mod);
      if (writeFile(legacyMirPath.data as usize, legacyMirPath.len as usize, rawMir.data as usize, rawMir.len as usize) != 0) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 27;
      }
      if (tryLoadCachedMir(tmpDir, legacyKey) != null) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 28; }
      if (tryLoadCachedMirIndex(tmpDir, legacyKey) != null) { clearCompilerCacheFingerprintOverride(); cleanCacheDir(tmpDir); return 29; }
    }
    cleanCacheDir(tmpDir);
  }

  clearCompilerCacheFingerprintOverride();
  if (getCompilerCacheFingerprint() != fp1) return 30;
  return 0;
}

function bufBytesEqual(a: ByteBuffer, b: ByteBuffer): bool {
  if (a.len != b.len) return false;
  unsafe {
    let ap = a.data as u8*;
    let bp = b.data as u8*;
    for (let i: isize = 0; i < a.len; i += 1) {
      if (ap[i] != bp[i]) return false;
    }
  }
  return true;
}

function readTestLeU32(base: usize): u32 {
  unsafe {
    let p = base as u8*;
    return (p[0] as u32)
      | ((p[1] as u32) << (8 as u32))
      | ((p[2] as u32) << (16 as u32))
      | ((p[3] as u32) << (24 as u32));
  }
}

function readTestLeU64(base: usize): u64 {
  let lo = readTestLeU32(base) as u64;
  let hi = readTestLeU32(base + (4 as usize)) as u64;
  return lo | (hi << (32 as u64));
}

export function test_wbc_stale_fingerprint_rejection(): i32 {
  arenaInit(16);
  if (WASM_MIR_WBC_VERSION <= 0) return 1;

  let fpA: u64 = 0xaaaa1111bbbb2222 as u64;
  let fpB: u64 = 0xcccc3333dddd4444 as u64;
  let mod = new MirModule();
  makeConstRetMirFunc(0, mod, "wbc_fn_a", TY_MIR_I32, 42 as i64);
  makeConstRetMirFunc(1, mod, "wbc_fn_b", TY_MIR_I32, 99 as i64);

  // 1. Cold emit with fpA records a valid WBC1 buffer stamped with WASM_MIR_WBC_VERSION & fpA.
  setCompilerCacheFingerprintOverride(fpA);
  setWasmBodyCacheConfig(0, 0, getCompilerCacheFingerprint(), true, true);
  let wasmCold = emitWasmMir(mod);
  let wbcPtrA = getWasmBodyCacheOutputPtr();
  let wbcLenA = getWasmBodyCacheOutputLen();
  let missCold = getWasmBodyCacheMisses();
  clearWasmBodyCache();
  if (wbcPtrA == 0 || wbcLenA <= WBC_HEADER_BYTES + 4) { clearCompilerCacheFingerprintOverride(); return 2; }
  if (missCold != 2) { clearCompilerCacheFingerprintOverride(); return 3; }
  if ((readTestLeU32(wbcPtrA) as i32) != WBC_MAGIC) { clearCompilerCacheFingerprintOverride(); return 4; }
  if ((readTestLeU32(wbcPtrA + (4 as usize)) as i32) != WASM_MIR_WBC_VERSION) { clearCompilerCacheFingerprintOverride(); return 5; }
  if (readTestLeU64(wbcPtrA + (16 as usize)) != fpA) { clearCompilerCacheFingerprintOverride(); return 6; }

  // Copy WBC1 buffer into arena before next emit reuses scratch memory.
  let savedWbcA = alloc(wbcLenA as usize);
  copyBytes(savedWbcA, wbcPtrA, wbcLenA as usize);

  // 2. Warm emit with matching fpA hits all cached bodies with 0 misses and identical WASM bytes.
  setWasmBodyCacheConfig(savedWbcA, wbcLenA, getCompilerCacheFingerprint(), true, false);
  let wasmHit = emitWasmMir(mod);
  let missHit = getWasmBodyCacheMisses();
  clearWasmBodyCache();
  if (missHit != 0) { clearCompilerCacheFingerprintOverride(); return 7; }
  if (!bufBytesEqual(wasmCold, wasmHit)) { clearCompilerCacheFingerprintOverride(); return 8; }

  // 3. Emit with mismatched fpB MUST reject stale WBC1 entry, rebuild both functions, and restamp fpB.
  setCompilerCacheFingerprintOverride(fpB);
  setWasmBodyCacheConfig(savedWbcA, wbcLenA, getCompilerCacheFingerprint(), true, false);
  let wasmRebuilt = emitWasmMir(mod);
  let wbcPtrB = getWasmBodyCacheOutputPtr();
  let wbcLenB = getWasmBodyCacheOutputLen();
  let missRebuilt = getWasmBodyCacheMisses();
  clearWasmBodyCache();
  if (missRebuilt != 2) { clearCompilerCacheFingerprintOverride(); return 9; }
  if (!bufBytesEqual(wasmCold, wasmRebuilt)) { clearCompilerCacheFingerprintOverride(); return 10; }
  if (wbcPtrB == 0 || wbcLenB <= WBC_HEADER_BYTES + 4) { clearCompilerCacheFingerprintOverride(); return 11; }
  if (readTestLeU64(wbcPtrB + (16 as usize)) != fpB) { clearCompilerCacheFingerprintOverride(); return 12; }

  // 4. On-disk WBC1 validation accepts matching fingerprint, rejects mismatched fingerprint & bad version.
  let tmpDir: String = "dist/.query-cache-wbc-tmp";
  cleanCacheDir(tmpDir);
  if (ensureDirRecursive(tmpDir)) {
    let keyHex: String = "0123456789abcdef";
    setCompilerCacheFingerprintOverride(fpA);
    if (!saveCachedWasmBodies(tmpDir, keyHex, savedWbcA, wbcLenA)) {
      clearCompilerCacheFingerprintOverride();
      cleanCacheDir(tmpDir);
      return 13;
    }
    unsafe {
      let outLenBox = alloc(4) as i32*;
      let loadedOk = tryLoadCachedWasmBodies(tmpDir, keyHex, outLenBox);
      if (loadedOk == 0 || outLenBox[0] != wbcLenA) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 14;
      }
      // Mismatched fingerprint MUST be rejected on load.
      setCompilerCacheFingerprintOverride(fpB);
      if (tryLoadCachedWasmBodies(tmpDir, keyHex, outLenBox) != 0) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 15;
      }
      // Bad version byte in WBC1 header MUST be rejected even with matching fingerprint.
      setCompilerCacheFingerprintOverride(fpA);
      let badKey: String = "fedcba9876543210";
      let badBuf = alloc(wbcLenA as usize);
      copyBytes(badBuf, savedWbcA, wbcLenA as usize);
      (badBuf as u8*)[4] = ((WASM_MIR_WBC_VERSION + 1) & 0xff) as u8;
      if (!saveCachedWasmBodies(tmpDir, badKey, badBuf, wbcLenA)) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 16;
      }
      if (tryLoadCachedWasmBodies(tmpDir, badKey, outLenBox) != 0) {
        clearCompilerCacheFingerprintOverride();
        cleanCacheDir(tmpDir);
        return 17;
      }
    }
    cleanCacheDir(tmpDir);
  }

  clearCompilerCacheFingerprintOverride();
  return 0;
}

export function test_incremental_mirb2_save_bit_identity(): i32 {
  arenaInit(16);
  let tmpDir: String = "dist/.query-cache-incrmir-tmp";
  cleanCacheDir(tmpDir);
  if (!ensureDirRecursive(tmpDir)) return 0;

  let mod1 = new MirModule();
  makeConstRetMirFunc(0, mod1, "inc_f0", TY_MIR_I32, 10 as i64);
  makeConstRetMirFunc(1, mod1, "inc_f1", TY_MIR_I32, 20 as i64);
  let keyBase: String = "1000000000000001";
  let keyIncr: String = "1000000000000002";
  let keyFull: String = "1000000000000003";

  unsafe {
    let h1 = alloc(2 * 8) as u64*;
    h1[0] = 0x111 as u64;
    h1[1] = 0x222 as u64;
    if (!saveCachedMirWithHashes(tmpDir, keyBase, mod1, h1, 2)) {
      cleanCacheDir(tmpDir);
      return 1;
    }
    let prevIdx = tryLoadCachedMirIndex(tmpDir, keyBase);
    if (prevIdx == null) { cleanCacheDir(tmpDir); return 2; }

    let mod2 = new MirModule();
    makeConstRetMirFunc(0, mod2, "inc_f0", TY_MIR_I32, 10 as i64);
    makeConstRetMirFunc(1, mod2, "inc_f1", TY_MIR_I32, 20 as i64);
    makeConstRetMirFunc(2, mod2, "inc_f2", TY_MIR_I32, 30 as i64);
    let h2 = alloc(3 * 8) as u64*;
    h2[0] = 0x111 as u64;
    h2[1] = 0x222 as u64;
    h2[2] = 0x333 as u64;
    let mask = alloc(3) as u8*;
    mask[0] = 1u8;
    mask[1] = 1u8;
    mask[2] = 0u8;

    if (!saveCachedMirIncremental(tmpDir, keyIncr, mod2, h2, 3, prevIdx, mask, 3)) {
      cleanCacheDir(tmpDir);
      return 3;
    }
    if (!saveCachedMirWithHashes(tmpDir, keyFull, mod2, h2, 3)) {
      cleanCacheDir(tmpDir);
      return 4;
    }
    let loadedIncr = tryLoadCachedMir(tmpDir, keyIncr);
    let loadedFull = tryLoadCachedMir(tmpDir, keyFull);
    if (loadedIncr == null || loadedFull == null) { cleanCacheDir(tmpDir); return 5; }
    if (loadedIncr.fnCount != 3 || loadedFull.fnCount != 3) { cleanCacheDir(tmpDir); return 6; }
    if (loadedIncr.getFunc(0).instImm64[0] != (10 as i64)) { cleanCacheDir(tmpDir); return 7; }
    if (loadedIncr.getFunc(1).instImm64[0] != (20 as i64)) { cleanCacheDir(tmpDir); return 8; }
    if (loadedIncr.getFunc(2).instImm64[0] != (30 as i64)) { cleanCacheDir(tmpDir); return 9; }
  }
  cleanCacheDir(tmpDir);
  return 0;
}

export function main(): i32 {
  let r1 = test_durability_classification();
  if (r1 != 0) return 10 + r1;
  let r2 = test_signature_hash_early_cutoff();
  if (r2 != 0) return 20 + r2;
  let r3 = test_qdb2_and_mirb2_roundtrip();
  if (r3 != 0) return 30 + r3;
  let r4 = test_fn_body_hash_and_per_file_sig();
  if (r4 != 0) return 50 + r4;
  let r5 = test_dirty_classification_early_cutoff();
  if (r5 != 0) return 70 + r5;
  let r6 = test_qsh1_atomic_table_and_dedup();
  if (r6 != 0) return 90 + r6;
  let r7 = test_qsh1_cycle_detection_and_prewarm();
  if (r7 != 0) return 120 + r7;
  let r8 = test_normalized_hash_comments_and_quotes();
  if (r8 != 0) return 140 + r8;
  let r9 = test_deps_manifest_normalized_and_legacy();
  if (r9 != 0) return 160 + r9;
  let r10 = test_mir_splice_unchanged_funcs();
  if (r10 != 0) return 190 + r10;
  let r11 = test_compiler_versioned_cache_invalidation();
  if (r11 != 0) return 220 + r11;
  let r12 = test_wbc_stale_fingerprint_rejection();
  if (r12 != 0) return 260 + r12;
  let r13 = test_incremental_mirb2_save_bit_identity();
  if (r13 != 0) return 290 + r13;
  return 0;
}
