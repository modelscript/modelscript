// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript tests for @baytalmal/host-server server-core.
// Intentionally free of `@modelscript/std/db` barrel, `sqlite.ms`, and `pg-client.ms`
// so all tests execute identically on C23 and WASM.
import { Vector } from "@modelscript/std/coll/vector";
import {
  decodeEcdsaDerSig,
  p256PublicKeyFromPrivate,
  p256Verify,
} from "@modelscript/std/crypto/p256";
import { shapeArabicText } from "@modelscript/std/data/barcode-pos-pdf";
import { decodeZatcaTlv } from "@modelscript/std/data/zatca-qr";
import { base64Decode } from "@modelscript/std/encoding/base64";
import { HttpHeader } from "@modelscript/std/http/headers";
import { HttpRequest } from "@modelscript/std/http/request";
import {
  RpcEncoding,
  decodeRpcEnvelopeCbor,
  encodeRpcEnvelopeJson,
} from "@modelscript/std/http/rpc";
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
  authorizeTenantRequest,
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
  formatMinorUnits,
  invoicesSchemaSql,
  issueInvoiceArtifacts,
  ledgerPostingsSchemaSql,
  mintTenantJwt,
  outboxBackoffSec,
  outboxSchemaSqlFor,
  postgresRlsPolicySql,
  postgresSetTenantConfigSql,
  validateLedgerBalanced,
  verifyTenantJwt,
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

function makeSampleInvoice(tenantId: u8*, invId: u8*, invNum: u8*, pih: u8*): InvoiceRecord {
  return InvoiceRecord {
    id: sv(invId),
    tenantId: sv(tenantId),
    invoiceNumber: sv(invNum),
    uuid: sv("550e8400-e29b-41d4-a716-446655440001" as u8*),
    issueDate: sv("2026-12-31" as u8*),
    issueTime: sv("09:30:00" as u8*),
    currency: sv("SAR" as u8*),
    sellerName: sv("متجر بيت المال" as u8*),
    sellerVatId: sv("300000000000003" as u8*),
    buyerName: sv("Buyer Corp" as u8*),
    buyerVatId: sv("310000000000003" as u8*),
    subtotalMinor: 10000 as i64,
    taxMinor: 1500 as i64,
    totalMinor: 11500 as i64,
    previousInvoiceHash: sv(pih),
    invoiceHashBase64: String.new(0, 0),
    signatureBase64: String.new(0, 0),
    qrBase64: String.new(0, 0),
  };
}

function makeSampleLines(): Vector<InvoiceLineRecord> {
  let lines = new Vector<InvoiceLineRecord>(1);
  lines.push(InvoiceLineRecord {
    id: sv("1" as u8*),
    description: sv("ERP Hosting Subscription" as u8*),
    quantityText: sv("1.00" as u8*),
    unitPriceMinor: 10000 as i64,
    lineTotalMinor: 10000 as i64,
    taxPercentText: sv("15.00" as u8*),
    taxAmountMinor: 1500 as i64,
  });
  return lines;
}

export function test_dual_dialect_sql_and_rls_builders(): i32 {
  arenaInit(16);

  if (!formatMinorUnits(11500 as i64).equals(sv("115.00" as u8*))) return 1;
  if (!formatMinorUnits(-505 as i64).equals(sv("-5.05" as u8*))) return 2;
  if (!formatMinorUnits(0 as i64).equals(sv("0.00" as u8*))) return 3;

  // Schema DDLs
  if (!invoicesSchemaSql(SqlDialect.Sqlite).contains(sv("INTEGER NOT NULL" as u8*))) return 4;
  if (!invoicesSchemaSql(SqlDialect.Postgres).contains(sv("BIGINT NOT NULL" as u8*))) return 5;
  if (!ledgerPostingsSchemaSql(SqlDialect.Sqlite).contains(sv("bm_ledger_postings" as u8*))) return 6;
  if (!ledgerPostingsSchemaSql(SqlDialect.Postgres).contains(sv("BIGINT NOT NULL" as u8*))) return 7;
  if (!outboxSchemaSqlFor(SqlDialect.Postgres).contains(sv("_ms_outbox" as u8*))) return 8;

  // RLS policy and set_config
  let rls = postgresRlsPolicySql();
  if (!rls.contains(sv("ENABLE ROW LEVEL SECURITY" as u8*))) return 9;
  if (!rls.contains(sv("current_setting('app.current_tenant_id', true)" as u8*))) return 10;
  let setCfg = postgresSetTenantConfigSql(sv("tenant-alpha" as u8*));
  if (!setCfg.sql.equals(sv("SELECT set_config('app.current_tenant_id', $1, true)" as u8*))) return 11;
  if (setCfg.params.len != 1) return 12;

  // Parameterized SQL parity between SQLite (`?`) and Postgres (`$1, $2, ...`)
  let inv = makeSampleInvoice(
    "tenant-alpha" as u8*,
    "inv-1" as u8*,
    "INV-0001" as u8*,
    "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==" as u8*
  );
  let insSq = buildInsertInvoiceSql(SqlDialect.Sqlite, inv);
  let insPg = buildInsertInvoiceSql(SqlDialect.Postgres, inv);
  if (insSq.params.len != 18 || insPg.params.len != 18) return 13;
  if (!insSq.sql.contains(sv("VALUES (?, ?" as u8*))) return 14;
  if (!insPg.sql.contains(sv("VALUES ($1, $2" as u8*)) || !insPg.sql.contains(sv("$18)" as u8*))) return 15;

  let selSq = buildSelectInvoiceByIdSql(SqlDialect.Sqlite, inv.tenantId, inv.id);
  let selPg = buildSelectInvoiceByIdSql(SqlDialect.Postgres, inv.tenantId, inv.id);
  if (!selSq.sql.contains(sv("WHERE tenant_id = ? AND id = ?" as u8*))) return 16;
  if (!selPg.sql.contains(sv("WHERE tenant_id = $1 AND id = $2" as u8*))) return 17;

  let listSq = buildSelectInvoicesForTenantSql(SqlDialect.Sqlite, inv.tenantId, 20 as i64);
  let listPg = buildSelectInvoicesForTenantSql(SqlDialect.Postgres, inv.tenantId, 20 as i64);
  if (!listSq.sql.contains(sv("WHERE tenant_id = ? ORDER BY id ASC LIMIT ?" as u8*))) return 18;
  if (!listPg.sql.contains(sv("WHERE tenant_id = $1 ORDER BY id ASC LIMIT $2" as u8*))) return 19;

  // Double-entry ledger balance invariant
  let postings = buildInvoiceLedgerPostings(inv);
  if (postings.len != 3) return 20;
  if (!validateLedgerBalanced(postings)) return 21;
  let postSq = buildInsertLedgerPostingSql(SqlDialect.Sqlite, postings.get(0));
  let postPg = buildInsertLedgerPostingSql(SqlDialect.Postgres, postings.get(0));
  if (postSq.params.len != 7 || postPg.params.len != 7) return 22;
  if (!postPg.sql.contains(sv("$7)" as u8*))) return 23;

  let jeSq = buildSelectLedgerByEntrySql(SqlDialect.Sqlite, inv.tenantId, sv("JE-INV-0001" as u8*));
  let jePg = buildSelectLedgerByEntrySql(SqlDialect.Postgres, inv.tenantId, sv("JE-INV-0001" as u8*));
  if (!jeSq.sql.contains(sv("WHERE tenant_id = ? AND entry_id = ?" as u8*))) return 24;
  if (!jePg.sql.contains(sv("WHERE tenant_id = $1 AND entry_id = $2" as u8*))) return 25;

  return 0;
}

export function test_jwt_auth_and_http_router_tenant_isolation(): i32 {
  arenaInit(16);

  let secret = sv("baytalmal-test-hs256-secret-key" as u8*);
  let now: i64 = 1767150000 as i64;
  let cfg = new HostServerConfig(secret, now, sv("MIIBTESTCERT==" as u8*));
  let router = buildHostHttpRouter(cfg);

  let tokAlpha = mintTenantJwt(
    sv("user-1" as u8*),
    sv("tenant-alpha" as u8*),
    sv("admin" as u8*),
    now + (3600 as i64),
    secret
  );
  let claims = verifyTenantJwt(tokAlpha, secret, now) catch (_e) { return 1; };
  if (!claims.tenantId.equals(sv("tenant-alpha" as u8*))) return 2;
  if (!claims.subject.equals(sv("user-1" as u8*))) return 3;

  // Missing token -> RFC 7807 401
  let reqNoTok = HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/api/tenants/tenant-alpha/invoices" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: new Vector<HttpHeader>(1),
    body: String.new(0, 0),
  };
  let r401 = router.dispatch(reqNoTok);
  if (r401.statusCode != 401) return 4;
  let ct401 = r401.getHeader(sv("Content-Type" as u8*));
  if (ct401 == null || !ct401.equals(sv("application/problem+json" as u8*))) return 5;
  if (!r401.body.contains(sv("AUTH_MISSING_TOKEN" as u8*))) return 6;

  // Wrong-tenant token -> RFC 7807 403
  let wrongHdrs = new Vector<HttpHeader>(1);
  wrongHdrs.push(HttpHeader {
    name: sv("Authorization" as u8*),
    value: sv("Bearer " as u8*).add(tokAlpha),
  });
  let reqWrongTenant = HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/api/tenants/tenant-beta/invoices" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: wrongHdrs,
    body: String.new(0, 0),
  };
  let r403 = router.dispatch(reqWrongTenant);
  if (r403.statusCode != 403) return 7;
  let ct403 = r403.getHeader(sv("Content-Type" as u8*));
  if (ct403 == null || !ct403.equals(sv("application/problem+json" as u8*))) return 8;
  if (!r403.body.contains(sv("TENANT_MISMATCH" as u8*))) return 9;

  // Matching tenant token -> 200 + security headers
  let reqOk = HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/api/tenants/tenant-alpha/invoices" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: wrongHdrs,
    body: String.new(0, 0),
  };
  let r200 = router.dispatch(reqOk);
  if (r200.statusCode != 200) return 10;
  if (!r200.body.contains(sv("tenant-alpha" as u8*))) return 11;
  let nosniff = r200.getHeader(sv("X-Content-Type-Options" as u8*));
  if (nosniff == null || !nosniff.equals(sv("nosniff" as u8*))) return 12;

  // Direct authorize helper
  if (authorizeTenantRequest(reqOk, sv("tenant-alpha" as u8*), secret, now) != null) return 13;

  // Static traversal rejected with RFC 7807 403
  let reqTrav = HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/static/../etc/passwd" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: new Vector<HttpHeader>(1),
    body: String.new(0, 0),
  };
  let rTrav = router.dispatch(reqTrav);
  if (rTrav.statusCode != 403) return 14;

  // Safe static asset -> 200
  let reqStatic = HttpRequest {
    method: sv("GET" as u8*),
    target: sv("/static/index.html" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: new Vector<HttpHeader>(1),
    body: String.new(0, 0),
  };
  let rStatic = router.dispatch(reqStatic);
  if (rStatic.statusCode != 200) return 15;

  return 0;
}

export function test_rpc_cbor_and_json_exact_i64(): i32 {
  arenaInit(16);

  let rpc = buildHostRpcRouter();
  let exactId: i64 = 9007199254740993 as i64; // > 2^53

  // CBOR dispatch preserving exact i64 ID and exact minor units
  let cborHdrs = new Vector<HttpHeader>(3);
  cborHdrs.push(HttpHeader { name: sv("Content-Type" as u8*), value: sv("application/cbor" as u8*) });
  cborHdrs.push(HttpHeader { name: sv("Accept" as u8*), value: sv("application/cbor" as u8*) });
  cborHdrs.push(HttpHeader { name: sv("X-Rpc-Id" as u8*), value: sv("9007199254740993" as u8*) });
  let cborReq = HttpRequest {
    method: sv("POST" as u8*),
    target: sv("/rpc/ledger.quote" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: cborHdrs,
    body: sv("100000000000000" as u8*), // 1e14 minor units
  };
  let cborRes = rpc.dispatch(cborReq);
  if (cborRes.statusCode != 200) return 1;
  let cborCt = cborRes.getHeader(sv("Content-Type" as u8*));
  if (cborCt == null || !cborCt.equals(sv("application/cbor" as u8*))) return 2;

  let decoded = decodeRpcEnvelopeCbor(cborRes.body.data, cborRes.body.len) catch (_e) { return 3; };
  if (decoded.id != exactId) return 4;
  if (!decoded.ok) return 5;
  if (decoded.encoding != RpcEncoding.Cbor) return 6;
  if (!decoded.body.contains(sv("\"subtotalMinor\":100000000000000" as u8*))) return 7;
  if (!decoded.body.contains(sv("\"taxMinor\":15000000000000" as u8*))) return 8;
  if (!decoded.body.contains(sv("\"totalMinor\":115000000000000" as u8*))) return 9;

  // JSON dispatch preserving exact i64 ID and exact minor units
  let jsonHdrs = new Vector<HttpHeader>(2);
  jsonHdrs.push(HttpHeader { name: sv("Content-Type" as u8*), value: sv("application/json" as u8*) });
  jsonHdrs.push(HttpHeader { name: sv("X-Rpc-Id" as u8*), value: sv("9007199254740993" as u8*) });
  let jsonReq = HttpRequest {
    method: sv("POST" as u8*),
    target: sv("/rpc/ledger.quote" as u8*),
    version: sv("HTTP/1.1" as u8*),
    headers: jsonHdrs,
    body: sv("100000000000000" as u8*),
  };
  let jsonRes = rpc.dispatch(jsonReq);
  if (jsonRes.statusCode != 200) return 10;
  let jsonCt = jsonRes.getHeader(sv("Content-Type" as u8*));
  if (jsonCt == null || !jsonCt.equals(sv("application/json" as u8*))) return 11;
  if (!jsonRes.body.contains(sv("\"id\":9007199254740993" as u8*))) return 12;
  if (!jsonRes.body.contains(sv("115000000000000" as u8*))) return 13;

  // Ensure encodeRpcEnvelopeJson preserves i64 ID cleanly
  let directJson = encodeRpcEnvelopeJson(decoded);
  if (!directJson.contains(sv("\"id\":9007199254740993" as u8*))) return 14;

  return 0;
}

export function test_ubl_xades_pdf_a3_escpos_and_pih_chain(): i32 {
  arenaInit(16);

  let lines = makeSampleLines();
  let inv1 = makeSampleInvoice(
    "tenant-alpha" as u8*,
    "inv-1" as u8*,
    "INV-0001" as u8*,
    "NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==" as u8*
  );

  // Derive deterministic pure-MS P-256 keypair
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
      priv32[i] = ((i + 7) as u8);
    }
  }
  if (!p256PublicKeyFromPrivate(priv32, pub65)) return 1;

  let certB64 = sv("MIIBTESTCERTBASE64==" as u8*);
  let art1 = issueInvoiceArtifacts(inv1, lines, priv32, pub65, certB64) catch (_e) { return 2; };

  // Verify UBL 2.1 hash matches canonical XML hash & P-256 signature verifies
  let unsignedXml1 = buildUblInvoiceXml(buildUblFromRecord(inv1, lines));
  let h1 = computeUblInvoiceHashBase64(unsignedXml1);
  if (!art1.invoiceHashBase64.equals(h1)) return 3;
  if (!art1.ublXml.contains(sv("<ext:UBLExtensions>" as u8*))) return 4;
  if (!art1.signedPropertiesXml.contains(sv("<xades:SignedProperties" as u8*))) return 5;

  let h1Bytes = base64Decode(art1.invoiceHashBase64) catch (_e) { return 6; };
  let sig1Bytes = base64Decode(art1.signatureBase64) catch (_e) { return 7; };
  if (!decodeEcdsaDerSig(sig1Bytes.data, sig1Bytes.len, r32, s32)) return 8;
  if (!p256Verify(pub65, h1Bytes.data, r32, s32)) return 9;

  // PIH chain: invoice 2 embeds invoice 1's hash -> distinct hash
  let inv2 = makeSampleInvoice(
    "tenant-alpha" as u8*,
    "inv-2" as u8*,
    "INV-0002" as u8*,
    "placeholder" as u8*
  );
  inv2.previousInvoiceHash = art1.invoiceHashBase64;
  let unsignedXml2 = buildUblInvoiceXml(buildUblFromRecord(inv2, lines));
  if (!unsignedXml2.contains(art1.invoiceHashBase64)) return 10;
  let h2 = computeUblInvoiceHashBase64(unsignedXml2);
  if (h2.equals(h1)) return 11;

  // Verify Phase 2 BER TLV QR (tags 1..8)
  let qrRaw = base64Decode(art1.qrBase64) catch (_e) { return 12; };
  let fields = decodeZatcaTlv(qrRaw.data, qrRaw.len) catch (_e) { return 13; };
  if (fields.len != 8) return 14;
  if (!fields.get(5).value.equals(art1.invoiceHashBase64)) return 15;

  // Verify PDF/A-3b bytes, /EmbeddedFiles, and shaped Arabic seller text
  let pdf = art1.pdfBytes;
  if (!containsBytes(pdf.data, pdf.len, "%PDF-1.7" as u8*)) return 16;
  if (!containsBytes(pdf.data, pdf.len, "/EmbeddedFiles" as u8*)) return 17;
  if (!containsBytes(pdf.data, pdf.len, "/AF [5 0 R]" as u8*)) return 18;
  if (!containsBytes(pdf.data, pdf.len, "pdfaid:part>3" as u8*)) return 19;
  let shapedSeller = shapeArabicText(inv1.sellerName);
  if (shapedSeller.equals(inv1.sellerName)) return 20;
  if (!String.fromBytes(pdf.data, pdf.len).contains(shapedSeller)) return 21;

  // Verify ESC/POS receipt bytes (ESC @ init, GS ( k QR, GS V partial cut)
  let pos = art1.escPosBytes;
  if (pos.len < 32) return 22;
  if (byteAt(pos.data, 0) != 0x1Bu8 || byteAt(pos.data, 1) != 0x40u8) return 23;
  let hasCut = false;
  let hasQr = false;
  for (let i: isize = 0; i + 3 < pos.len; i += 1) {
    if (byteAt(pos.data, i) == 0x1Du8 && byteAt(pos.data, i + 1) == 0x28u8 && byteAt(pos.data, i + 2) == 0x6Bu8) {
      hasQr = true;
    }
    if (byteAt(pos.data, i) == 0x1Du8 && byteAt(pos.data, i + 1) == 0x56u8 && byteAt(pos.data, i + 2) == 0x42u8 && byteAt(pos.data, i + 3) == 0x00u8) {
      hasCut = true;
    }
  }
  if (!hasQr || !hasCut) return 24;

  return 0;
}

export function test_outbox_sql_lifecycle_and_backoff(): i32 {
  arenaInit(16);

  if (outboxBackoffSec(0, 5, 60) != (5 as i64)) return 1;
  if (outboxBackoffSec(1, 5, 60) != (10 as i64)) return 2;
  if (outboxBackoffSec(4, 5, 60) != (60 as i64)) return 3;

  let q = new OutboxQueue();
  let inv = makeSampleInvoice(
    "tenant-alpha" as u8*,
    "inv-1" as u8*,
    "INV-0001" as u8*,
    "pih-0" as u8*
  );
  inv.invoiceHashBase64 = sv("hash-1" as u8*);

  let enqSq = buildEnqueueZatcaJobSql(q, SqlDialect.Sqlite, inv, 1000 as i64, 3);
  let enqPg = buildEnqueueZatcaJobSql(q, SqlDialect.Postgres, inv, 1000 as i64, 3);
  if (!enqSq.sql.contains(sv("ON CONFLICT (idempotency_key) DO NOTHING" as u8*))) return 4;
  if (!enqPg.sql.contains(sv("$9)" as u8*))) return 5;

  let claimSq = buildClaimOutboxSql(q, SqlDialect.Sqlite, 1000 as i64, 10);
  let claimPg = buildClaimOutboxSql(q, SqlDialect.Postgres, 1000 as i64, 10);
  if (claimSq.sql.contains(sv("SKIP LOCKED" as u8*))) return 6;
  if (!claimPg.sql.contains(sv("FOR UPDATE SKIP LOCKED" as u8*))) return 7;

  let job = OutboxJob {
    id: sv("job-inv-1" as u8*),
    topic: sv("zatca.report" as u8*),
    payload: sv("{}" as u8*),
    idempotencyKey: sv("tenant-alpha:inv-1" as u8*),
    status: OutboxStatus.Processing,
    attempts: 0,
    maxAttempts: 3,
    runAtEpochSec: 1000 as i64,
    lastError: String.new(0, 0),
  };
  let retryQ = buildMarkOutboxRetrySql(q, SqlDialect.Postgres, job, 1000 as i64, sv("net-timeout" as u8*), 5, 60);
  switch (retryQ.params.get(0)) {
    DbValue.Int(st) => { if (st != (OutboxStatus.Pending as i64)) return 8; }
    _ => { return 9; }
  }
  switch (retryQ.params.get(2)) {
    DbValue.Int(ra) => { if (ra != (1005 as i64)) return 10; }
    _ => { return 11; }
  }

  let doneQ = buildMarkOutboxCompletedSql(q, SqlDialect.Sqlite, job.id);
  if (!doneQ.sql.contains(sv("UPDATE _ms_outbox SET status = ?" as u8*))) return 12;

  return 0;
}
