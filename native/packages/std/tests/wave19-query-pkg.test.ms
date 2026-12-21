// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 19 verification: @modelscript/query standalone package extraction
// and backwards-compatible @modelscript/std/query{,/query,/workspace-index} facades.
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  QUERY_DUR_LOW,
  QUERY_STATUS_HIT,
  QUERY_STATUS_MISS,
  WS_DOMAIN_MS,
  queryBeginCompute,
  queryCheckMemo,
  queryEndCompute,
  queryGetInputLen,
  queryGetInputPtr,
  queryNew,
  querySetInput,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsLastChangedCount,
  wsLastUnchangedCount,
  wsNew,
  wsSymbolCount,
  wsUpsertSymbol,
} from "@modelscript/query";
import {
  queryDbHits,
  queryDbRevision,
  queryHashLo,
  queryIntern,
  queryInternCount,
  queryMemoBackdates,
} from "@modelscript/query/query";
import {
  WS_DOMAIN_MODELICA,
  wsComputeSymbolFingerprint,
  wsLastStructuralChangedCount,
} from "@modelscript/query/workspace-index";
import {
  queryDbLiveMemos,
  queryHashHi,
} from "@modelscript/std/query/query";
import {
  WS_DOMAIN_SYSML,
  wsGetSymbolTraits,
  wsSetSymbolTraits,
} from "@modelscript/std/query/workspace-index";

export function test_wave19_query_pkg_direct_barrel(): i32 {
  arenaInit(16);
  let db = queryNew(65536);

  let a: String = "alpha";
  let b: String = "alpha";
  let c: String = "beta!";

  let r1 = querySetInput(db, 1, a.data as usize, a.len as i32, QUERY_DUR_LOW);
  if (r1 <= 0) return 1;
  if (queryGetInputLen(db, 1) != 5) return 2;
  if (queryGetInputPtr(db, 1) == 0) return 3;

  let rev0 = queryDbRevision(db);
  querySetInput(db, 1, b.data as usize, b.len as i32, QUERY_DUR_LOW);
  if (queryDbRevision(db) != rev0) return 4;

  if (queryCheckMemo(db, 7, 1) != QUERY_STATUS_MISS) return 5;
  let m = queryBeginCompute(db, 7, 1);
  if (m < 0) return 6;
  let _p = queryGetInputPtr(db, 1);
  let out: String = "const";
  queryEndCompute(db, m, out.data as usize, out.len as i32);

  if (queryCheckMemo(db, 7, 1) != QUERY_STATUS_HIT) return 7;
  if (queryDbHits(db) < 1) return 8;
  if (queryDbLiveMemos(db) < 1) return 9;

  querySetInput(db, 1, c.data as usize, c.len as i32, QUERY_DUR_LOW);
  let m2 = queryBeginCompute(db, 7, 1);
  if (m2 < 0) return 10;
  let _p2 = queryGetInputPtr(db, 1);
  queryEndCompute(db, m2, out.data as usize, out.len as i32);
  if (queryMemoBackdates(db, m2) < 1) return 11;

  let i1 = queryIntern(db, 1, a.data as usize, a.len as i32);
  let i2 = queryIntern(db, 1, b.data as usize, b.len as i32);
  let i3 = queryIntern(db, 1, c.data as usize, c.len as i32);
  if (i1 != i2 || i1 == i3) return 12;
  if (queryInternCount(db) != 2) return 13;

  let hLo = queryHashLo(a.data as usize, a.len as i32);
  let hHi = queryHashHi(a.data as usize, a.len as i32);
  if (hLo == 0 && hHi == 0) return 14;
  return 0;
}

export function test_wave19_query_pkg_workspace_and_facades(): i32 {
  arenaInit(16);
  let db = queryNew(32768);
  let ws = wsNew(db as usize, 32768);

  if (WS_DOMAIN_MODELICA == WS_DOMAIN_SYSML) return 1;

  let name: String = "Valve";
  let fqn: String = "fluid.Valve";

  let fp = wsComputeSymbolFingerprint(
    0,
    WS_DOMAIN_MS,
    1,
    10,
    0,
    30,
    name.data as usize,
    name.len as i32,
    fqn.data as usize,
    fqn.len as i32,
    77
  );
  if (fp == 0) return 2;

  wsBeginResourceUpdate(ws, 1);
  let rc = wsUpsertSymbol(
    ws,
    10,
    0,
    WS_DOMAIN_MS,
    1,
    10,
    0,
    30,
    name.data as usize,
    name.len as i32,
    fqn.data as usize,
    fqn.len as i32,
    77,
    QUERY_DUR_LOW
  );
  if (rc <= 0) return 3;
  wsFinishResourceUpdate(ws, 1);

  if (wsSymbolCount(ws) != 1) return 4;
  if (wsLastChangedCount(ws) != 1) return 5;
  if (wsLastStructuralChangedCount(ws) != 1) return 6;

  // Re-insert identical symbol -> unchanged
  wsBeginResourceUpdate(ws, 1);
  wsUpsertSymbol(
    ws,
    10,
    0,
    WS_DOMAIN_MS,
    1,
    10,
    0,
    30,
    name.data as usize,
    name.len as i32,
    fqn.data as usize,
    fqn.len as i32,
    77,
    QUERY_DUR_LOW
  );
  wsFinishResourceUpdate(ws, 1);
  if (wsLastUnchangedCount(ws) != 1) return 7;
  if (wsLastChangedCount(ws) != 0) return 8;

  // Verify @modelscript/std/query/workspace-index facade works identically
  if (wsSetSymbolTraits(ws, 10, 42) != 0) return 9;
  if (wsGetSymbolTraits(ws, 10) != 42) return 10;

  return 0;
}
