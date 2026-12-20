// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 tests: Salsa-2022 QueryDb, WorkspaceIndex, and SARIF/CTRF/JUnit reporters.
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  CtrfReporter,
  DiagSeverity,
  SarifReporter,
  TestOutcome,
} from "@modelscript/std/data";
import {
  QUERY_DUR_HIGH,
  QUERY_DUR_LOW,
  QUERY_STATUS_HIT,
  QUERY_STATUS_MISS,
  WS_DOMAIN_MS,
  queryBeginCompute,
  queryDbHits,
  queryDbRevision,
  queryEndCompute,
  queryGetInputLen,
  queryGetInputPtr,
  queryIntern,
  queryLoadSnapshot,
  queryMemoBackdates,
  queryMemoValLen,
  queryNew,
  querySaveSnapshot,
  querySetInput,
  queryCheckMemo,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsLastChangedCount,
  wsLastUnchangedCount,
  wsNew,
  wsSymbolCount,
  wsUpsertSymbol,
} from "@modelscript/std/query";

export function test_salsa_query_backdate_and_snapshot(): i32 {
  arenaInit(16);
  let db = queryNew(65536);

  let v1: String = "hello";
  let v2: String = "hello";
  let v3: String = "world!";

  let r0 = querySetInput(db, 1, v1.data as usize, v1.len as i32, QUERY_DUR_LOW);
  if (r0 <= 0) return 1;
  if (queryGetInputLen(db, 1) != 5) return 2;
  if (queryGetInputPtr(db, 1) == 0) return 3;

  // Setting identical bytes must NOT bump revision (early-cutoff on input).
  let revBefore = queryDbRevision(db);
  querySetInput(db, 1, v2.data as usize, v2.len as i32, QUERY_DUR_LOW);
  if (queryDbRevision(db) != revBefore) return 4;

  // Compute a memo that depends on input 1 and outputs "ok" (constant result).
  if (queryCheckMemo(db, 10, 1) != QUERY_STATUS_MISS) return 5;
  let mIdx = queryBeginCompute(db, 10, 1);
  if (mIdx < 0) return 6;
  let outOk: String = "ok";
  // Touch input 1 so dependency is recorded, then complete memo.
  let _inPtr = queryGetInputPtr(db, 1);
  queryEndCompute(db, mIdx, outOk.data as usize, outOk.len as i32);

  if (queryCheckMemo(db, 10, 1) != QUERY_STATUS_HIT) return 7;
  if (queryDbHits(db) < 1) return 8;
  if (queryMemoValLen(db, mIdx) != 2) return 9;

  // Change input 1 -> memo must recompute, and returning identical "ok" should backdate.
  querySetInput(db, 1, v3.data as usize, v3.len as i32, QUERY_DUR_LOW);
  let mIdx2 = queryBeginCompute(db, 10, 1);
  if (mIdx2 < 0) return 10;
  let _inPtr2 = queryGetInputPtr(db, 1);
  let _bd = queryEndCompute(db, mIdx2, outOk.data as usize, outOk.len as i32);
  if (queryMemoBackdates(db, mIdx2) < 1) return 11;

  // Intern deduplication
  let idA = queryIntern(db, 1, v1.data as usize, v1.len as i32);
  let idB = queryIntern(db, 1, v2.data as usize, v2.len as i32);
  let idC = queryIntern(db, 1, v3.data as usize, v3.len as i32);
  if (idA != idB || idA == idC) return 12;

  // QDB1 snapshot round-trip
  let snapBuf = new ByteBuffer(65536);
  let snapLen = querySaveSnapshot(db, snapBuf.data as usize, 65536);
  if (snapLen <= 0) return 13;

  let db2 = queryNew(65536);
  let loaded = queryLoadSnapshot(db2, snapBuf.data as usize, snapLen);
  if (loaded < 0) return 14;
  if (queryGetInputLen(db2, 1) != 6) return 15;
  return 0;
}

export function test_workspace_index_diffing(): i32 {
  arenaInit(16);
  let db = queryNew(32768);
  let ws = wsNew(db as usize, 32768);

  let nameA: String = "Point";
  let fqnA: String = "geom.Point";

  wsBeginResourceUpdate(ws, 1);
  let s1 = wsUpsertSymbol(ws, 1, WS_DOMAIN_MS, 0, 1, 0, 20, nameA.data as usize, nameA.len as i32, fqnA.data as usize, fqnA.len as i32, 11, 22, 33);
  if (s1 < 0) return 1;
  wsFinishResourceUpdate(ws, 1);
  if (wsSymbolCount(ws) != 1) return 2;
  if (wsLastChangedCount(ws) != 1) return 3;

  // Identical re-index -> unchanged
  wsBeginResourceUpdate(ws, 1);
  wsUpsertSymbol(ws, 1, WS_DOMAIN_MS, 0, 1, 0, 20, nameA.data as usize, nameA.len as i32, fqnA.data as usize, fqnA.len as i32, 11, 22, 33);
  wsFinishResourceUpdate(ws, 1);
  if (wsLastUnchangedCount(ws) != 1) return 4;
  if (wsLastChangedCount(ws) != 0) return 5;

  // Modified fingerprint -> changed
  wsBeginResourceUpdate(ws, 1);
  wsUpsertSymbol(ws, 1, WS_DOMAIN_MS, 0, 1, 0, 25, nameA.data as usize, nameA.len as i32, fqnA.data as usize, fqnA.len as i32, 11, 99, 33);
  wsFinishResourceUpdate(ws, 1);
  if (wsLastChangedCount(ws) != 1) return 6;
  return 0;
}

export function test_reporters_sarif_ctrf_junit(): i32 {
  arenaInit(8);
  let sarif = new SarifReporter("msc", "0.1.0");
  sarif.addRule("E001", "TypeMismatch", "Expected \"matching\" types", DiagSeverity.Error);
  sarif.addResult("E001", DiagSeverity.Error, "expected Point, got Vec2", "a.ms", 3, 5, 3, 12);
  if (sarif.resultCount() != 1) return 1;

  let sb = new ByteBuffer(512);
  sarif.emitJson(sb);
  let sj = sb.toView();
  if (!sj.contains("\"version\":\"2.1.0\"")) return 2;
  if (!sj.contains("\"ruleId\":\"E001\"")) return 3;
  if (!sj.contains("expected Point, got Vec2")) return 4;

  let ctrf = new CtrfReporter("msc-test", "0.1.0");
  ctrf.addTest("a < b & c", TestOutcome.Passed, 12, "");
  ctrf.addTest("fail_case", TestOutcome.Failed, 5, "boom \"bad\"");
  ctrf.addTest("skip_case", TestOutcome.Skipped, 0, "");
  if (ctrf.testCount() != 3) return 5;

  let cb = new ByteBuffer(512);
  ctrf.emitCtrfJson(cb);
  let cj = cb.toView();
  if (!cj.contains("\"passed\":1")) return 6;
  if (!cj.contains("\"failed\":1")) return 7;
  if (!cj.contains("\"skipped\":1")) return 8;
  if (!cj.contains("boom \\\"bad\\\"")) return 9;

  let jb = new ByteBuffer(512);
  ctrf.emitJUnitXml(jb, "phase1");
  let jx = jb.toView();
  if (!jx.contains("<testsuite name=\"phase1\" tests=\"3\" failures=\"1\" skipped=\"1\">")) return 10;
  if (!jx.contains("a &lt; b &amp; c")) return 11;
  if (!jx.contains("<skipped/>")) return 12;
  return 0;
}
