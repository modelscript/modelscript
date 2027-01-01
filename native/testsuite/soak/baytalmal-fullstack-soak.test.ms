// SPDX-License-Identifier: AGPL-3.0-or-later
// Batch 3 Track 3D: Dual-runtime (--memory=rc & --memory=gc) full-stack soak gate.
// Exercises HttpRouter + RFC 7807 Problem Details + compressionMiddleware, RpcRouter CBOR/JSON
// round-trips with exact i64 Money values, SqliteDatabase + OutboxQueue cycles, ReactiveDomRoot +
// Signal + Computed + renderToString + dispose(), TaskPool concurrent workers, and deterministic
// @resource cleanup — using ordinary `let`, `new`, `class`, `struct`, `Signal`, and `@resource`.
import { Vector } from "@modelscript/std/coll/vector";
import { Error } from "@modelscript/std/core/error";
import { Currency, Money } from "@modelscript/std/core/money";
import { CborKind, CborReader, CborWriter } from "@modelscript/std/data/cbor";
import {
  DbValue,
  OutboxQueue,
  OutboxStatus,
  SqlDialect,
  SqliteDatabase,
  SqliteDbExecutor,
  outboxSchemaSql,
  sqliteIsAvailable,
} from "@modelscript/std/db";
import { HttpHeader } from "@modelscript/std/http/headers";
import { HttpRequest } from "@modelscript/std/http/request";
import { HttpRouter, RouteContext, problemDetailsResponse } from "@modelscript/std/http/router";
import { compressionMiddleware } from "@modelscript/std/http/middleware";
import {
  RpcEncoding,
  RpcRequest,
  RpcResponse,
  RpcRouter,
  decodeRpcEnvelopeCbor,
  encodeRpcEnvelopeCbor,
  encodeRpcEnvelopeJson,
  negotiateRpcEncoding,
} from "@modelscript/std/http/rpc";
import { println } from "@modelscript/std/io/print";
import { arenaInit } from "@modelscript/std/mem/arena";
import { Atomic } from "@modelscript/std/sync/atomic";
import { TaskPool } from "@modelscript/std/sync/pool";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  Computed,
  ReactiveDomRoot,
  Signal,
  createMemo,
  createSignal,
  msx,
  msxChild,
  msxMemoInt,
  msxProp,
  msxSignalText,
  renderToString,
} from "@modelscript/std/ui";

const HANDLE_ITERS: i32 = 2000;
const HTTP_ITERS: i32 = 1500;
const RPC_ITERS: i32 = 2000;
const DB_OPEN_CLOSE_ITERS: i32 = 20;
const DB_TX_PER_OPEN: i32 = 50;
const UI_ITERS: i32 = 2000;
const POOL_ITERS: i32 = 40;
const TASKS_PER_POOL: i32 = 64;

let gHandleOpens: i32 = 0;
let gHandleCloses: i32 = 0;

function sv(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function makeDecimalI64(v: i64): String {
  let buf = new ByteBuffer(24);
  buf.writeDecimalI64(v);
  return buf.toView();
}

function makeKeyedId(prefix: u8*, n: i32): String {
  let buf = new ByteBuffer(32);
  buf.writeString(prefix);
  buf.writeDecimalI32(n);
  return buf.toView();
}

function makeReq(method: u8*, target: u8*, headers: Vector<HttpHeader>, body: String): HttpRequest {
  return HttpRequest {
    method: sv(method),
    target: sv(target),
    version: sv("HTTP/1.1" as u8*),
    headers: headers,
    body: body,
  };
}

// ---------------------------------------------------------------------------
// 1. Explicit @resource handle acquisition & deterministic cleanup
// ---------------------------------------------------------------------------

@resource
class LedgerHandle {
  seed: i64;
  closed: bool;

  constructor(seed: i64) {
    this.seed = seed;
    this.closed = false;
    gHandleOpens += 1;
  }

  readAdjusted(): i64 {
    return (this.seed * (3 as i64)) + (7 as i64);
  }

  @closes("default")
  dispose(): void {
    if (!this.closed) {
      this.closed = true;
      gHandleCloses += 1;
    }
  }
}

function useLedgerHandle(seed: i64): i64 {
  let h = new LedgerHandle(seed);
  return h.readAdjusted();
}

function soakResources(): i64 {
  gHandleOpens = 0;
  gHandleCloses = 0;
  let sum: i64 = 0 as i64;
  let i: i32 = 0;
  while (i < HANDLE_ITERS) {
    let v = useLedgerHandle(i as i64);
    sum += v;
    i += 1;
  }
  if (gHandleOpens != HANDLE_ITERS) return -10 as i64;
  if (gHandleCloses != HANDLE_ITERS) return -11 as i64;
  return sum;
}

// ---------------------------------------------------------------------------
// 2. HttpRouter dispatch (JSON + RFC 7807 Problem Details + compression)
// ---------------------------------------------------------------------------

function soakHttpRouter(): i64 {
  let router = new HttpRouter();
  router.use(compressionMiddleware(32));

  router.get(sv("/api/ledger/:id" as u8*), (ctx: RouteContext) => {
    let id = ctx.param(sv("id" as u8*)) ?? sv("0" as u8*);
    let buf = new ByteBuffer(256);
    buf.writeString("{\"ledgerId\":\"" as u8*);
    buf.writeView(id);
    buf.writeString("\",\"currency\":\"SAR\",\"balanceMinor\":\"9007199254740993\"," as u8*);
    buf.writeString("\"status\":\"settled\",\"auditTrail\":\"baytalmal-soak-ledger-entry-verified\"}" as u8*);
    return ctx.json(200, buf.toView());
  });

  router.get(sv("/api/problem/:code" as u8*), (ctx: RouteContext) => {
    let code = ctx.param(sv("code" as u8*)) ?? sv("ERR_DEFAULT" as u8*);
    return problemDetailsResponse(
      422,
      sv("Unprocessable Entry" as u8*),
      sv("Double-entry journal imbalance detected during validation." as u8*),
      code
    );
  });

  let gzipHdrs = new Vector<HttpHeader>(2);
  gzipHdrs.push(HttpHeader { name: sv("Accept-Encoding" as u8*), value: sv("gzip" as u8*) });
  gzipHdrs.push(HttpHeader { name: sv("Accept" as u8*), value: sv("application/json" as u8*) });

  let plainHdrs = new Vector<HttpHeader>(1);
  plainHdrs.push(HttpHeader { name: sv("Accept" as u8*), value: sv("application/problem+json" as u8*) });

  let checksum: i64 = 0 as i64;
  let i: i32 = 0;
  while (i < HTTP_ITERS) {
    let okReq = makeReq("GET" as u8*, "/api/ledger/acct-42" as u8*, gzipHdrs, String.new(0, 0));
    let okRes = router.dispatch(okReq);
    if (okRes.statusCode != 200) return -20 as i64;
    let enc = okRes.getHeader(sv("Content-Encoding" as u8*));
    if (enc == null || !enc.equals(sv("gzip" as u8*))) return -21 as i64;
    checksum += (okRes.body.len as i64);

    let errReq = makeReq("GET" as u8*, "/api/problem/IMBALANCE" as u8*, plainHdrs, String.new(0, 0));
    let errRes = router.dispatch(errReq);
    if (errRes.statusCode != 422) return -22 as i64;
    let errCt = errRes.getHeader(sv("Content-Type" as u8*));
    if (errCt == null || !errCt.equals(sv("application/problem+json" as u8*))) return -23 as i64;
    if (!errRes.body.contains(sv("\"code\":\"IMBALANCE\"" as u8*))) return -24 as i64;
    checksum += (errRes.body.len as i64);

    if ((i & 15) == 0) {
      let nfReq = makeReq("GET" as u8*, "/api/missing/route" as u8*, plainHdrs, String.new(0, 0));
      let nfRes = router.dispatch(nfReq);
      if (nfRes.statusCode != 404) return -25 as i64;
      checksum += (nfRes.statusCode as i64);
    }
    i += 1;
  }
  return checksum;
}

// ---------------------------------------------------------------------------
// 3. RpcRouter CBOR/JSON envelope encode/decode preserving exact i64 Money
// ---------------------------------------------------------------------------

function encodeMoneyCbor(m: Money): String {
  let w = new CborWriter();
  w.writeMapHeader(2u64);
  w.writeText(sv("minor" as u8*));
  w.writeI64(m.minorUnits);
  w.writeText(sv("cur" as u8*));
  w.writeI64(m.currency as i64);
  let bytes = w.toBytes();
  return String.fromBytes(bytes.data, bytes.len);
}

function decodeMoneyCbor(payload: String): Money throws Error {
  let r = new CborReader(payload.data, payload.len);
  if (r.peekKind() != CborKind.Map) return Money.zero(Currency.SAR);
  let pairs = r.readMapLen();
  let minor: i64 = 0 as i64;
  let curCode: i64 = 0 as i64;
  let kMinor = sv("minor" as u8*);
  let kCur = sv("cur" as u8*);
  let p: u64 = 0u64;
  while (p < pairs) {
    let k = r.readText();
    if (k.equals(kMinor)) {
      minor = r.readI64();
    } else if (k.equals(kCur)) {
      curCode = r.readI64();
    } else {
      r.skipValue();
    }
    p += 1u64;
  }
  let cur = Currency.JOD if curCode == (Currency.JOD as i64) else Currency.SAR;
  return Money.new(minor, cur);
}

function soakRpcRouter(): i64 {
  let router = new RpcRouter();
  router.register(sv("ledger.quote" as u8*), (r: RpcRequest): RpcResponse => {
    return RpcResponse {
      id: r.id,
      ok: true,
      body: r.body,
      errorCode: sv("" as u8*),
      errorMessage: sv("" as u8*),
      encoding: r.encoding,
    };
  });

  // Start beyond IEEE-754 safe integer range (2^53) to verify exact i64 fidelity.
  let baseExact: i64 = 9007199254740993 as i64;
  let checksum: i64 = 0 as i64;
  let i: i32 = 0;
  while (i < RPC_ITERS) {
    let delta: i64 = (i as i64) * (137 as i64);
    let exactAmount: i64 = (baseExact + delta) if ((i & 1) == 0) else -(baseExact + delta);
    let cur = Currency.SAR if ((i & 1) == 0) else Currency.JOD;
    let money = Money.new(exactAmount, cur);
    let cborPayload = encodeMoneyCbor(money);
    let idStr = makeDecimalI64(exactAmount);

    let cborHdrs = new Vector<HttpHeader>(2);
    cborHdrs.push(HttpHeader { name: sv("Content-Type" as u8*), value: sv("application/cbor" as u8*) });
    cborHdrs.push(HttpHeader { name: sv("X-Rpc-Id" as u8*), value: idStr });

    let cborReq = makeReq("POST" as u8*, "/rpc/ledger.quote" as u8*, cborHdrs, cborPayload);
    if (negotiateRpcEncoding(cborReq) != RpcEncoding.Cbor) return -30 as i64;
    let cborHttpRes = router.dispatch(cborReq);
    if (cborHttpRes.statusCode != 200) return -31 as i64;

    let decodedEnv = decodeRpcEnvelopeCbor(cborHttpRes.body.data, cborHttpRes.body.len) catch (_e) {
      return -32 as i64;
    };
    if (!decodedEnv.ok || decodedEnv.id != exactAmount) return -33 as i64;
    let decodedMoney = decodeMoneyCbor(decodedEnv.body) catch (_e) {
      return -34 as i64;
    };
    if (!decodedMoney.equalsMoney(money)) return -34 as i64;

    // Direct encode/decode envelope check + JSON dispatch check.
    let directEnv = encodeRpcEnvelopeCbor(decodedEnv);
    let directDec = decodeRpcEnvelopeCbor(directEnv.data, directEnv.len) catch (_e) {
      return -35 as i64;
    };
    if (directDec.id != exactAmount) return -36 as i64;

    let jsonHdrs = new Vector<HttpHeader>(1);
    jsonHdrs.push(HttpHeader { name: sv("X-Rpc-Id" as u8*), value: idStr });
    let jsonReq = makeReq("POST" as u8*, "/rpc/ledger.quote" as u8*, jsonHdrs, sv("ok" as u8*));
    if (negotiateRpcEncoding(jsonReq) != RpcEncoding.Json) return -37 as i64;
    let jsonHttpRes = router.dispatch(jsonReq);
    if (jsonHttpRes.statusCode != 200) return -38 as i64;
    if (!jsonHttpRes.body.contains(idStr)) return -39 as i64;

    let _envJson = encodeRpcEnvelopeJson(RpcResponse {
      id: exactAmount,
      ok: true,
      body: idStr,
      errorCode: sv("" as u8*),
      errorMessage: sv("" as u8*),
      encoding: RpcEncoding.Json,
    });
    checksum += (exactAmount & (0xffff as i64));
    i += 1;
  }
  return checksum;
}

// ---------------------------------------------------------------------------
// 4. SqliteDatabase in-memory CRUD + OutboxQueue enqueue/claim/complete cycle
// ---------------------------------------------------------------------------

function soakSqliteOutbox(): i64 {
  if (!sqliteIsAvailable()) return 0 as i64;

  let queue = new OutboxQueue();
  let schemaSql = outboxSchemaSql(SqlDialect.Sqlite);
  let createLedgerSql = sv("CREATE TABLE IF NOT EXISTS ledger_items (id INTEGER PRIMARY KEY, amount_minor INTEGER NOT NULL, note TEXT NOT NULL);" as u8*);
  let insertLedgerSql = sv("INSERT INTO ledger_items (id, amount_minor, note) VALUES (?, ?, ?);" as u8*);
  let selectLedgerSql = sv("SELECT amount_minor FROM ledger_items WHERE id = ?;" as u8*);
  let deleteLedgerSql = sv("DELETE FROM ledger_items WHERE id = ?;" as u8*);
  let deleteOutboxSql = sv("DELETE FROM _ms_outbox WHERE id = ?;" as u8*);
  let topicStr = sv("ledger.posted" as u8*);
  let payloadStr = sv("{\"status\":\"posted\"}" as u8*);

  let checksum: i64 = 0 as i64;
  let outer: i32 = 0;
  while (outer < DB_OPEN_CLOSE_ITERS) {
    let db = SqliteDatabase.openMemory() catch (_e) {
      return -40 as i64;
    };
    db.exec(schemaSql) catch (_e) {
      db.dispose();
      return -41 as i64;
    };
    db.exec(createLedgerSql) catch (_e) {
      db.dispose();
      return -42 as i64;
    };
    let exec = new SqliteDbExecutor(db);

    let j: i32 = 0;
    while (j < DB_TX_PER_OPEN) {
      let rowId: i64 = ((outer * DB_TX_PER_OPEN) + j + 1) as i64;
      let amount: i64 = (9007199254740993 as i64) + rowId;
      let jobId = makeKeyedId("job-" as u8*, rowId as i32);
      let idemKey = makeKeyedId("idem-" as u8*, rowId as i32);

      // Insert + verify + delete ledger row
      let insParams = new Vector<DbValue>(3);
      insParams.push(DbValue.Int(rowId));
      insParams.push(DbValue.Int(amount));
      insParams.push(DbValue.Text(jobId));
      exec.execSql(insertLedgerSql, insParams) catch (_e) {
        exec.release();
        db.dispose();
        return -43 as i64;
      };

      let selParams = new Vector<DbValue>(1);
      selParams.push(DbValue.Int(rowId));
      let rows = exec.querySql(selectLedgerSql, selParams) catch (_e) {
        exec.release();
        db.dispose();
        return -44 as i64;
      };
      if (rows.len != 1) {
        exec.release();
        db.dispose();
        return -45 as i64;
      }
      let gotAmt = rows.get(0).getInt(0) catch (_e) {
        exec.release();
        db.dispose();
        return -46 as i64;
      };
      if (gotAmt != amount) {
        exec.release();
        db.dispose();
        return -47 as i64;
      }

      // Outbox enqueue -> claim -> markCompleted -> delete
      queue.enqueue(exec, jobId, topicStr, payloadStr, idemKey, 100 as i64, 5) catch (_e) {
        exec.release();
        db.dispose();
        return -48 as i64;
      };
      let claimQ = queue.claimBatchSql(SqlDialect.Sqlite, 100 as i64, 4);
      let claimed = exec.querySql(claimQ.sql, claimQ.params) catch (_e) {
        exec.release();
        db.dispose();
        return -48 as i64;
      };
      if (claimed.len != 1) {
        exec.release();
        db.dispose();
        return -49 as i64;
      }
      let doneQ = queue.markCompletedSql(SqlDialect.Sqlite, jobId);
      exec.execSql(doneQ.sql, doneQ.params) catch (_e) {
        exec.release();
        db.dispose();
        return -49 as i64;
      };

      let delOutParams = new Vector<DbValue>(1);
      delOutParams.push(DbValue.Text(jobId));
      exec.execSql(deleteOutboxSql, delOutParams) catch (_e) {
        exec.release();
        db.dispose();
        return -49 as i64;
      };

      let delParams = new Vector<DbValue>(1);
      delParams.push(DbValue.Int(rowId));
      exec.execSql(deleteLedgerSql, delParams) catch (_e) {
        exec.release();
        db.dispose();
        return -49 as i64;
      };

      checksum += (gotAmt & (0xfff as i64)) + (OutboxStatus.Completed as i64);
      j += 1;
    }

    exec.release();
    db.dispose();
    outer += 1;
  }
  return checksum;
}

// ---------------------------------------------------------------------------
// 5. ReactiveDomRoot + Signal + Computed + renderToString SSR + dispose()
// ---------------------------------------------------------------------------

function soakReactiveUi(): i64 {
  let checksum: i64 = 0 as i64;
  let i: i32 = 0;
  while (i < UI_ITERS) {
    let countSig: Signal<i32> = createSignal<i32>(i);
    let labelSig: Signal<String> = createSignal<String>(sv("SAR" as u8*));
    let doubled: Computed<i32> = createMemo<i32>(() => countSig.get() * 2);

    let badge = msx("span", msxProp("class" as u8*, "badge" as u8*, null), msxChild(msxSignalText(labelSig), null));
    let valNode = msx("strong", null, msxChild(msxMemoInt(doubled), null));
    let tree = msx(
      "div",
      msxProp("data-row" as u8*, i, null),
      msxChild(badge, msxChild(valNode, null))
    );

    let html = renderToString(tree);
    if (!html.contains(sv("SAR" as u8*))) return -50 as i64;
    if (!html.contains(sv("data-row=\"" as u8*))) return -51 as i64;

    let root = ReactiveDomRoot.mount(tree, 0);
    if (root.activeEffectCount() <= 0) {
      root.dispose();
      return -52 as i64;
    }
    let _initPatches = root.takePatches();

    countSig.set(i + 5);
    labelSig.set(sv("JOD" as u8*));
    if (root.pendingOpCount() <= 0) {
      root.dispose();
      return -53 as i64;
    }
    let _updPatches = root.takePatches();
    if (doubled.get() != ((i + 5) * 2)) {
      root.dispose();
      return -54 as i64;
    }

    root.dispose();
    if (root.activeEffectCount() != 0) return -55 as i64;

    checksum += (html.len as i64) + (doubled.get() as i64);
    i += 1;
  }
  return checksum;
}

// ---------------------------------------------------------------------------
// 6. TaskPool concurrent worker cycles
// ---------------------------------------------------------------------------

class PoolCounter {
  count: Atomic<i64>;

  constructor() {
    this.count = new Atomic<i64>(0 as i64);
  }
}

function poolWorkerIncrement(ctx: usize): void {
  unsafe {
    let box = ctx as PoolCounter;
    box.count.fetchAdd(1 as i64);
  }
}

function soakTaskPool(): i64 {
  let totalDone: i64 = 0 as i64;
  let half: i32 = TASKS_PER_POOL / 2;
  let iter: i32 = 0;
  while (iter < POOL_ITERS) {
    let box = new PoolCounter();
    let pool = new TaskPool(2);

    let k: i32 = 0;
    while (k < half) {
      if (!pool.submit(poolWorkerIncrement, box as usize)) return -60 as i64;
      k += 1;
    }
    let _started = pool.startWorkers();
    while (k < TASKS_PER_POOL) {
      if (!pool.submit(poolWorkerIncrement, box as usize)) return -61 as i64;
      k += 1;
    }
    pool.joinWorkers();

    if (box.count.load() != (TASKS_PER_POOL as i64)) return -62 as i64;
    if (pool.completed() != (TASKS_PER_POOL as i64)) return -63 as i64;
    if (!pool.isShutdown()) return -64 as i64;
    totalDone += box.count.load();
    iter += 1;
  }
  return totalDone;
}

export function test_baytalmal_fullstack_soak(): i32 {
  arenaInit(16);

  let rRes = soakResources();
  if (rRes < (0 as i64)) return (-rRes) as i32;

  let rHttp = soakHttpRouter();
  if (rHttp < (0 as i64)) return (-rHttp) as i32;

  let rRpc = soakRpcRouter();
  if (rRpc < (0 as i64)) return (-rRpc) as i32;

  let rDb = soakSqliteOutbox();
  if (rDb < (0 as i64)) return (-rDb) as i32;

  let rUi = soakReactiveUi();
  if (rUi < (0 as i64)) return (-rUi) as i32;

  let rPool = soakTaskPool();
  if (rPool < (0 as i64)) return (-rPool) as i32;

  let checksum: i64 = (rRes ^ rHttp ^ rRpc ^ rDb ^ rUi ^ rPool);

  let out = new ByteBuffer(160);
  out.writeString("soak ok: http=" as u8*);
  out.writeDecimalI32(HTTP_ITERS);
  out.writeString(" rpc=" as u8*);
  out.writeDecimalI32(RPC_ITERS);
  out.writeString(" db=" as u8*);
  out.writeDecimalI32(DB_OPEN_CLOSE_ITERS * DB_TX_PER_OPEN);
  out.writeString(" ui=" as u8*);
  out.writeDecimalI32(UI_ITERS);
  out.writeString(" pool=" as u8*);
  out.writeDecimalI32(POOL_ITERS * TASKS_PER_POOL);
  out.writeString(" handles=" as u8*);
  out.writeDecimalI32(gHandleOpens);
  out.writeString("/" as u8*);
  out.writeDecimalI32(gHandleCloses);
  out.writeString(" checksum=" as u8*);
  out.writeDecimalI64(checksum);
  println(out.toView());

  return 0;
}

export function main(): i32 {
  return test_baytalmal_fullstack_soak();
}
