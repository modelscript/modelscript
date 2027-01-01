// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end C23 verification for @baytalmal/host-server:
// - SQLite in-memory schema, tenant-scoped invoice + double-entry ledger persistence
// - Postgres wire-protocol dialect/RLS `set_config` verification via `pg-client.ms` / `postgres.ms`
// - JWT auth & tenant isolation with RFC 7807 Problem Details
// - CBOR and JSON `RpcRouter` dispatch preserving exact `i64` minor units
// - ZATCA Phase 2 UBL 2.1 XML + SHA-256 + XAdES-BES + `PIH` chaining
// - PDF/A-3b invoice (`%PDF-1.7`, `/EmbeddedFiles`, Arabic shaped text) + ESC/POS receipt bytes
// - Transactional `OutboxQueue` enqueue, claim, retry backoff, and completion on SQLite
import { Vector } from "@modelscript/std/coll/vector";
import {
  decodeEcdsaDerSig,
  p256PublicKeyFromPrivate,
  p256Verify,
} from "@modelscript/std/crypto/p256";
import { shapeArabicText } from "@modelscript/std/data/barcode-pos-pdf";
import { PG_SSL_REQUEST_CODE, pgEncodeSslRequest } from "@modelscript/std/db/pg-client";
import { pgEncodeBind, pgEncodeParse } from "@modelscript/std/db/postgres";
import { SqliteDatabase, SqliteDbExecutor, SqliteValue } from "@modelscript/std/db/sqlite";
import { dbValueToSqlite } from "@modelscript/std/db/value";
import { base64Decode } from "@modelscript/std/encoding/base64";
import { HttpHeader } from "@modelscript/std/http/headers";
import { HttpRequest } from "@modelscript/std/http/request";
import { decodeRpcEnvelopeCbor } from "@modelscript/std/http/rpc";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  DbValue,
  HostServerConfig,
  InvoiceLineRecord,
  InvoiceRecord,
  OutboxJob,
  OutboxQueue,
  OutboxStatus,
  SqlDialect,
  buildClaimOutboxSql,
  buildEnqueueZatcaJobSql,
  buildHostHttpRouter,
  buildHostRpcRouter,
  buildInsertInvoiceSql,
  buildInsertLedgerPostingSql,
  buildInvoiceLedgerPostings,
  buildMarkOutboxCompletedSql,
  buildMarkOutboxRetrySql,
  buildSelectInvoiceByIdSql,
  buildSelectInvoicesForTenantSql,
  buildSelectLedgerByEntrySql,
  buildUblFromRecord,
  buildUblInvoiceXml,
  computeUblInvoiceHashBase64,
  invoicesSchemaSql,
  issueInvoiceArtifacts,
  ledgerPostingsSchemaSql,
  mintTenantJwt,
  outboxSchemaSqlFor,
  postgresRlsPolicySql,
  postgresSetTenantConfigSql,
  validateLedgerBalanced,
} from "./server-core";

function sv(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function byteAt(buf: u8*, idx: isize): u8 {
  unsafe { return buf[idx]; }
}

function containsBytes(hay: u8*, hayLen: isize, needle: u8*): bool {
  return String.fromBytes(hay, hayLen).find(sv(needle)) >= 0;
}

function makeInvoice(tenantId: u8*, invId: u8*, invNum: u8*, pih: u8*, subtotal: i64, tax: i64): InvoiceRecord {
  return InvoiceRecord {
    id: sv(invId),
    tenantId: sv(tenantId),
    invoiceNumber: sv(invNum),
    uuid: sv("550e8400-e29b-41d4-a716-446655440099" as u8*),
    issueDate: sv("2026-12-31" as u8*),
    issueTime: sv("10:00:00" as u8*),
    currency: sv("SAR" as u8*),
    sellerName: sv("متجر بيت المال" as u8*),
    sellerVatId: sv("300000000000003" as u8*),
    buyerName: sv("Customer Co" as u8*),
    buyerVatId: sv("310000000000003" as u8*),
    subtotalMinor: subtotal,
    taxMinor: tax,
    totalMinor: subtotal + tax,
    previousInvoiceHash: sv(pih),
    invoiceHashBase64: String.new(0, 0),
    signatureBase64: String.new(0, 0),
    qrBase64: String.new(0, 0),
  };
}

function makeLines(subtotal: i64, tax: i64): Vector<InvoiceLineRecord> {
  let lines = new Vector<InvoiceLineRecord>(1);
  lines.push(InvoiceLineRecord {
    id: sv("1" as u8*),
    description: sv("Fiscal Core License" as u8*),
    quantityText: sv("1.00" as u8*),
    unitPriceMinor: subtotal,
    lineTotalMinor: subtotal,
    taxPercentText: sv("15.00" as u8*),
    taxAmountMinor: tax,
  });
  return lines;
}

export function test_e2e_sqlite_persistence_and_tenant_isolation(): i32 {
  arenaInit(16);

  let db = SqliteDatabase.openMemory() catch (_e) { return 1; };
  let exec = new SqliteDbExecutor(db);

  // Create schema on SQLite
  exec.execSql(invoicesSchemaSql(SqlDialect.Sqlite), new Vector<DbValue>(0)) catch (_e) { db.dispose(); return 2; };
  exec.execSql(ledgerPostingsSchemaSql(SqlDialect.Sqlite), new Vector<DbValue>(0)) catch (_e) { db.dispose(); return 3; };
  exec.execSql(outboxSchemaSqlFor(SqlDialect.Sqlite), new Vector<DbValue>(0)) catch (_e) { db.dispose(); return 4; };

  // Derive P-256 keypair and issue two PIH-chained invoices for tenant-alpha + one for tenant-beta
  let priv32: u8* = 0 as u8*;
  let pub65: u8* = 0 as u8*;
  let r32: u8* = 0 as u8*;
  let s32: u8* = 0 as u8*;
  unsafe {
    priv32 = alloc(32) as u8*;
    pub65 = alloc(65) as u8*;
    r32 = alloc(32) as u8*;
    s32 = alloc(32) as u8*;
    for (let i: isize = 0; i < 32; i += 1) {
      priv32[i] = ((i + 11) as u8);
    }
  }
  if (!p256PublicKeyFromPrivate(priv32, pub65)) { db.dispose(); return 5; }
  let certB64 = sv("MIIBE2ECERTBASE64==" as u8*);

  let genesisPih = "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==" as u8*;
  let inv1 = makeInvoice("tenant-alpha" as u8*, "inv-a1" as u8*, "INV-A-001" as u8*, genesisPih, 20000 as i64, 3000 as i64);
  let lines1 = makeLines(20000 as i64, 3000 as i64);
  let art1 = issueInvoiceArtifacts(inv1, lines1, priv32, pub65, certB64) catch (_e) { db.dispose(); return 6; };
  inv1.invoiceHashBase64 = art1.invoiceHashBase64;
  inv1.signatureBase64 = art1.signatureBase64;
  inv1.qrBase64 = art1.qrBase64;

  // Verify XAdES P-256 signature & PDF/A-3b & ESC/POS
  let h1Bytes = base64Decode(art1.invoiceHashBase64) catch (_e) { db.dispose(); return 7; };
  let sig1Bytes = base64Decode(art1.signatureBase64) catch (_e) { db.dispose(); return 8; };
  if (!decodeEcdsaDerSig(sig1Bytes.data, sig1Bytes.len, r32, s32)) { db.dispose(); return 9; }
  if (!p256Verify(pub65, h1Bytes.data, r32, s32)) { db.dispose(); return 10; }
  if (!containsBytes(art1.pdfBytes.data, art1.pdfBytes.len, "%PDF-1.7" as u8*)) { db.dispose(); return 11; }
  if (!containsBytes(art1.pdfBytes.data, art1.pdfBytes.len, "/EmbeddedFiles" as u8*)) { db.dispose(); return 12; }
  if (!String.fromBytes(art1.pdfBytes.data, art1.pdfBytes.len).contains(shapeArabicText(inv1.sellerName))) { db.dispose(); return 13; }
  if (byteAt(art1.escPosBytes.data, 0) != 0x1Bu8 || byteAt(art1.escPosBytes.data, 1) != 0x40u8) { db.dispose(); return 14; }

  // Chain invoice 2 onto invoice 1 hash
  let inv2 = makeInvoice("tenant-alpha" as u8*, "inv-a2" as u8*, "INV-A-002" as u8*, "x" as u8*, 10000 as i64, 1500 as i64);
  inv2.previousInvoiceHash = inv1.invoiceHashBase64;
  let lines2 = makeLines(10000 as i64, 1500 as i64);
  let art2 = issueInvoiceArtifacts(inv2, lines2, priv32, pub65, certB64) catch (_e) { db.dispose(); return 15; };
  inv2.invoiceHashBase64 = art2.invoiceHashBase64;
  inv2.signatureBase64 = art2.signatureBase64;
  inv2.qrBase64 = art2.qrBase64;
  if (inv2.invoiceHashBase64.equals(inv1.invoiceHashBase64)) { db.dispose(); return 16; }

  // Tenant-beta invoice (must stay isolated from tenant-alpha queries)
  let invB = makeInvoice("tenant-beta" as u8*, "inv-b1" as u8*, "INV-B-001" as u8*, genesisPih, 50000 as i64, 7500 as i64);
  invB.invoiceHashBase64 = computeUblInvoiceHashBase64(buildUblInvoiceXml(buildUblFromRecord(invB, makeLines(50000 as i64, 7500 as i64))));

  // Persist invoice 1 + balanced double-entry postings + outbox job atomically in one transaction
  let postings1 = buildInvoiceLedgerPostings(inv1);
  if (!validateLedgerBalanced(postings1)) { db.dispose(); return 17; }
  let queue = new OutboxQueue();

  exec.beginTx() catch (_e) { db.dispose(); return 18; };
  let qIns1 = buildInsertInvoiceSql(SqlDialect.Sqlite, inv1);
  exec.execSql(qIns1.sql, qIns1.params) catch (_e) { db.dispose(); return 19; };
  for (let i: isize = 0; i < postings1.len; i += 1) {
    let qp = buildInsertLedgerPostingSql(SqlDialect.Sqlite, postings1.get(i));
    exec.execSql(qp.sql, qp.params) catch (_e) { db.dispose(); return 20; };
  }
  let qOut1 = buildEnqueueZatcaJobSql(queue, SqlDialect.Sqlite, inv1, 1000 as i64, 3);
  exec.execSql(qOut1.sql, qOut1.params) catch (_e) { db.dispose(); return 21; };
  exec.commitTx() catch (_e) { db.dispose(); return 22; };

  // Insert invoice 2 and tenant-beta invoice
  let qIns2 = buildInsertInvoiceSql(SqlDialect.Sqlite, inv2);
  exec.execSql(qIns2.sql, qIns2.params) catch (_e) { db.dispose(); return 23; };
  let qInsB = buildInsertInvoiceSql(SqlDialect.Sqlite, invB);
  exec.execSql(qInsB.sql, qInsB.params) catch (_e) { db.dispose(); return 24; };

  // Query tenant-alpha invoices -> exactly 2 rows, never tenant-beta
  let qListA = buildSelectInvoicesForTenantSql(SqlDialect.Sqlite, sv("tenant-alpha" as u8*), 10 as i64);
  let rowsA = exec.querySql(qListA.sql, qListA.params) catch (_e) { db.dispose(); return 25; };
  if (rowsA.len != 2) { db.dispose(); return 26; }
  let row0Id = rowsA.get(0).getText(0) catch (_e) { db.dispose(); return 27; };
  let row0Total = rowsA.get(0).getInt(2) catch (_e) { db.dispose(); return 28; };
  if (!row0Id.equals(sv("inv-a1" as u8*)) || row0Total != (23000 as i64)) { db.dispose(); return 29; }

  // Cross-tenant lookup by ID returns 0 rows
  let qCross = buildSelectInvoiceByIdSql(SqlDialect.Sqlite, sv("tenant-alpha" as u8*), sv("inv-b1" as u8*));
  let crossRows = exec.querySql(qCross.sql, qCross.params) catch (_e) { db.dispose(); return 30; };
  if (crossRows.len != 0) { db.dispose(); return 31; }

  // Verify persisted ledger balance (sum debits == sum credits == 23000)
  let qJe = buildSelectLedgerByEntrySql(SqlDialect.Sqlite, sv("tenant-alpha" as u8*), sv("JE-INV-A-001" as u8*));
  let jeRows = exec.querySql(qJe.sql, qJe.params) catch (_e) { db.dispose(); return 32; };
  if (jeRows.len != 3) { db.dispose(); return 33; };
  let drSum: i64 = 0 as i64;
  let crSum: i64 = 0 as i64;
  for (let i: isize = 0; i < jeRows.len; i += 1) {
    let dr = jeRows.get(i).getInt(2) catch (_e) { db.dispose(); return 34; };
    let cr = jeRows.get(i).getInt(3) catch (_e) { db.dispose(); return 35; };
    drSum += dr;
    crSum += cr;
  }
  if (drSum != (23000 as i64) || crSum != (23000 as i64)) { db.dispose(); return 36; }

  // Verify Outbox transactional lifecycle on SQLite: enqueue -> idempotent dup -> claim -> retry -> claim later -> complete
  let qDup = buildEnqueueZatcaJobSql(queue, SqlDialect.Sqlite, inv1, 1000 as i64, 3);
  exec.execSql(qDup.sql, qDup.params) catch (_e) { db.dispose(); return 37; };

  let qClaim1 = buildClaimOutboxSql(queue, SqlDialect.Sqlite, 1000 as i64, 10);
  let claimed1 = exec.querySql(qClaim1.sql, qClaim1.params) catch (_e) { db.dispose(); return 38; };
  if (claimed1.len != 1) { db.dispose(); return 39; }
  let jobId = claimed1.get(0).getText(0) catch (_e) { db.dispose(); return 40; };
  let jobObj = OutboxJob {
    id: jobId,
    topic: claimed1.get(0).getText(1) catch (_e) { db.dispose(); return 41; },
    payload: claimed1.get(0).getText(2) catch (_e) { db.dispose(); return 42; },
    idempotencyKey: claimed1.get(0).getText(3) catch (_e) { db.dispose(); return 43; },
    status: OutboxStatus.Processing,
    attempts: (claimed1.get(0).getInt(5) catch (_e) { db.dispose(); return 44; }) as i32,
    maxAttempts: (claimed1.get(0).getInt(6) catch (_e) { db.dispose(); return 45; }) as i32,
    runAtEpochSec: claimed1.get(0).getInt(7) catch (_e) { db.dispose(); return 46; },
    lastError: String.new(0, 0),
  };

  // Retry transition: attempts 0 -> 1, backoff 5s -> run_at = 1005
  let qRetry = buildMarkOutboxRetrySql(queue, SqlDialect.Sqlite, jobObj, 1000 as i64, sv("503" as u8*), 5, 60);
  exec.execSql(qRetry.sql, qRetry.params) catch (_e) { db.dispose(); return 47; };

  // Not due at 1004, due at 1005
  let qNotDue = buildClaimOutboxSql(queue, SqlDialect.Sqlite, 1004 as i64, 10);
  let notDueRows = exec.querySql(qNotDue.sql, qNotDue.params) catch (_e) { db.dispose(); return 48; };
  if (notDueRows.len != 0) { db.dispose(); return 49; }

  let qDue = buildClaimOutboxSql(queue, SqlDialect.Sqlite, 1005 as i64, 10);
  let dueRows = exec.querySql(qDue.sql, qDue.params) catch (_e) { db.dispose(); return 50; };
  if (dueRows.len != 1) { db.dispose(); return 51; }
  let attemptsNow = dueRows.get(0).getInt(5) catch (_e) { db.dispose(); return 52; };
  if (attemptsNow != (1 as i64)) { db.dispose(); return 53; }

  // Mark completed -> no longer claimable
  let qDone = buildMarkOutboxCompletedSql(queue, SqlDialect.Sqlite, jobId);
  exec.execSql(qDone.sql, qDone.params) catch (_e) { db.dispose(); return 54; };
  let qAfterDone = buildClaimOutboxSql(queue, SqlDialect.Sqlite, 2000 as i64, 10);
  let afterDoneRows = exec.querySql(qAfterDone.sql, qAfterDone.params) catch (_e) { db.dispose(); return 55; };
  if (afterDoneRows.len != 0) { db.dispose(); return 56; }

  db.dispose();
  return 0;
}

export function test_e2e_postgres_wire_rls_jwt_and_rpc(): i32 {
  arenaInit(16);

  // Verify Postgres SSLRequest wire framing & RLS set_config Parse/Bind framing
  let sslReq = pgEncodeSslRequest();
  if (sslReq.len != 8 || PG_SSL_REQUEST_CODE != 80877103) return 1;

  let rlsPolicy = postgresRlsPolicySql();
  if (!rlsPolicy.contains(sv("bm_invoices_tenant_iso" as u8*))) return 2;
  if (!rlsPolicy.contains(sv("bm_ledger_tenant_iso" as u8*))) return 3;

  let setCfg = postgresSetTenantConfigSql(sv("tenant-alpha" as u8*));
  let parseFrame = pgEncodeParse(String.new(0, 0), setCfg.sql);
  if (parseFrame.len <= 0 || byteAt(parseFrame.data, 0) != 80u8) return 4; // 'P'
  if (!containsBytes(parseFrame.data, parseFrame.len, "set_config('app.current_tenant_id', $1, true)" as u8*)) return 5;

  let bindParams = new Vector<SqliteValue>(1);
  bindParams.push(dbValueToSqlite(setCfg.params.get(0)));
  let bindFrame = pgEncodeBind(String.new(0, 0), String.new(0, 0), bindParams);
  if (bindFrame.len <= 0 || byteAt(bindFrame.data, 0) != 66u8) return 13; // 'B'
  if (!containsBytes(bindFrame.data, bindFrame.len, "tenant-alpha" as u8*)) return 14;
  // Build Postgres parameterized query via QueryBuilder and verify Parse frame
  let pgSel = buildSelectInvoicesForTenantSql(SqlDialect.Postgres, sv("tenant-alpha" as u8*), 25 as i64);
  let selFrame = pgEncodeParse(String.new(0, 0), pgSel.sql);
  if (!containsBytes(selFrame.data, selFrame.len, "WHERE tenant_id = $1 ORDER BY id ASC LIMIT $2" as u8*)) return 6;

  // Verify JWT auth + RFC 7807 Problem Details + RPC CBOR/JSON on HostHttpRouter
  let secret = sv("e2e-host-server-jwt-secret" as u8*);
  let now: i64 = 1767150000 as i64;
  let cfg = new HostServerConfig(secret, now, sv("MIIBE2ECERT==" as u8*));
  let httpRouter = buildHostHttpRouter(cfg);
  let tok = mintTenantJwt(sv("cashier-1" as u8*), sv("tenant-alpha" as u8*), sv("cashier" as u8*), now + (600 as i64), secret);

  // Missing JWT -> 401 problem+json
  let rMissing = httpRouter.dispatch(HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/api/tenants/tenant-alpha/invoices" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: new Vector<HttpHeader>(1),
    body: String.new(0, 0),
  });
  if (rMissing.statusCode != 401 || !rMissing.body.contains(sv("AUTH_MISSING_TOKEN" as u8*))) return 7;

  // Wrong tenant -> 403 problem+json
  let hdrs = new Vector<HttpHeader>(1);
  hdrs.push(HttpHeader { name: sv("Authorization" as u8*), value: sv("Bearer " as u8*).add(tok) });
  let rWrong = httpRouter.dispatch(HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/api/tenants/tenant-omega/invoices" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: hdrs,
    body: String.new(0, 0),
  });
  if (rWrong.statusCode != 403 || !rWrong.body.contains(sv("TENANT_MISMATCH" as u8*))) return 8;

  // Valid CBOR RPC through HTTP router preserving exact i64 ID and minor units
  let rpc = buildHostRpcRouter();
  let cborHdrs = new Vector<HttpHeader>(3);
  cborHdrs.push(HttpHeader { name: sv("Content-Type" as u8*), value: sv("application/cbor" as u8*) });
  cborHdrs.push(HttpHeader { name: sv("Accept" as u8*), value: sv("application/cbor" as u8*) });
  cborHdrs.push(HttpHeader { name: sv("X-Rpc-Id" as u8*), value: sv("9007199254740993" as u8*) });
  let rpcRes = rpc.dispatch(HttpRequest {
    method: sv("POST" as u8*),
    target: sv("/rpc/ledger.quote" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: cborHdrs,
    body: sv("1234567890123400" as u8*),
  });
  if (rpcRes.statusCode != 200) return 9;
  let env = decodeRpcEnvelopeCbor(rpcRes.body.data, rpcRes.body.len) catch (_e) { return 10; };
  if (env.id != (9007199254740993 as i64) || !env.ok) return 11;
  if (!env.body.contains(sv("\"totalMinor\":1419753073641910" as u8*))) return 12;

  return 0;
}
