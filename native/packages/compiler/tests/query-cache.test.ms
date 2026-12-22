// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for Salsa QueryDb compiler driver, durability tiers,
// early-cutoff per-file exported signature & per-function body hashing,
// QDB2 snapshot persistence, reverse-importer dirty classification,
// and content-addressed MIRB2 module caching.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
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
  MIR_OP_CONST_INT,
  REG_SEQ,
  TY_MIR_I32,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { decodeMirModule, encodeMirModule } from "../src/ir/mir-codec";
import {
  DIRTY_BODY_ONLY,
  DIRTY_CLEAN,
  DIRTY_NEW_FILE,
  DIRTY_SIG_CHANGED,
  classifyPathDurability,
  cleanCacheDir,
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
  computeExportedSignatureHash,
  computeFileExportedSignatureHash,
  computeFnBodyHash,
  formatHash64Hex,
  saveCachedMir,
  tryLoadCachedMir,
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
  return 0;
}
