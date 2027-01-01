// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript multi-tenant dual-store API and fiscal core for @baytalmal/host-server.
// Intentionally free of `@modelscript/std/db` barrel, `sqlite.ms`, and `pg-client.ms` imports
// so the exact same code runs on C23, WASM, and elf-x64.
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { jwtCheckExpiry, jwtSignHs256, jwtVerifyHs256 } from "@modelscript/std/crypto/jwt";
import {
  EscPosBuilder,
  PdfInvoiceDoc,
  buildPdfA3Invoice,
  shapeArabicText,
} from "@modelscript/std/data/barcode-pos-pdf";
import {
  SignedUblResult,
  UblInvoice,
  UblLineItem,
  UblParty,
  buildUblInvoiceXml,
  computeUblInvoiceHashBase64,
  signZatcaUblInvoice,
} from "@modelscript/std/data/ubl-xades";
import { encodeZatcaPhase1QrBase64 } from "@modelscript/std/data/zatca-qr";
import {
  OutboxJob,
  OutboxQueue,
  OutboxStatus,
  computeRetryBackoffSec,
  outboxSchemaSql,
} from "@modelscript/std/db/outbox";
import {
  DialectSqlQuery,
  InsertBuilder,
  SelectBuilder,
  UpdateBuilder,
} from "@modelscript/std/db/query-builder";
import { DbValue, SqlDialect } from "@modelscript/std/db/value";
import { HttpHeader } from "@modelscript/std/http/headers";
import {
  buildStaticResponse,
  extractBearerToken,
  isSafeStaticSubpath,
  securityHeadersMiddleware,
} from "@modelscript/std/http/middleware";
import { HttpRequest } from "@modelscript/std/http/request";
import { HttpResponse } from "@modelscript/std/http/response";
import {
  HttpRouter,
  RouteContext,
  problemDetailsResponse,
} from "@modelscript/std/http/router";
import {
  RpcRequest,
  RpcResponse,
  RpcRouter,
} from "@modelscript/std/http/rpc";
import { JsonValue, parseJson } from "@modelscript/std/json/value";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";

function sv(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function hostErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, sv(msg));
}

function writeJsonEscaped(buf: ByteBuffer, s: String): void {
  buf.writeByte(34); // '"'
  for (let i: isize = 0; i < s.len; i += 1) {
    let b: u8 = 0u8;
    unsafe { b = s.data[i]; }
    let c = b as i32;
    if (c == 34) buf.writeString("\\\"" as u8*);
    else if (c == 92) buf.writeString("\\\\" as u8*);
    else if (c == 10) buf.writeString("\\n" as u8*);
    else if (c == 13) buf.writeString("\\r" as u8*);
    else if (c == 9) buf.writeString("\\t" as u8*);
    else buf.writeByte(c);
  }
  buf.writeByte(34); // '"'
}

// Formats exact integer minor units (scale = 2, e.g. 11505 -> "115.05") without floating point.
export function formatMinorUnits(minor: i64): String {
  let buf = new ByteBuffer(32);
  let neg = minor < (0 as i64);
  let mag: i64 = -minor if neg else minor;
  let whole = mag / (100 as i64);
  let frac = mag % (100 as i64);
  if (neg) buf.writeByte(45); // '-'
  buf.writeDecimalI64(whole);
  buf.writeByte(46); // '.'
  if (frac < (10 as i64)) buf.writeByte(48); // '0'
  buf.writeDecimalI64(frac);
  return buf.toView();
}

// ---------------------------------------------------------------------------
// Self-contained fiscal & multi-tenant domain records
// ---------------------------------------------------------------------------

export struct InvoiceLineRecord {
  id: String;
  description: String;
  quantityText: String;
  unitPriceMinor: i64;
  lineTotalMinor: i64;
  taxPercentText: String;
  taxAmountMinor: i64;
}

export struct InvoiceRecord {
  id: String;
  tenantId: String;
  invoiceNumber: String;
  uuid: String;
  issueDate: String;
  issueTime: String;
  currency: String;
  sellerName: String;
  sellerVatId: String;
  buyerName: String;
  buyerVatId: String;
  subtotalMinor: i64;
  taxMinor: i64;
  totalMinor: i64;
  previousInvoiceHash: String;
  invoiceHashBase64: String;
  signatureBase64: String;
  qrBase64: String;
}

export struct LedgerPostingRecord {
  id: String;
  tenantId: String;
  entryId: String;
  accountCode: String;
  debitMinor: i64;
  creditMinor: i64;
  currency: String;
}

export struct TenantClaims {
  subject: String;
  tenantId: String;
  role: String;
  exp: i64;
}

export struct IssuedInvoiceArtifacts {
  ublXml: String;
  invoiceHashBase64: String;
  signatureBase64: String;
  qrBase64: String;
  signedPropertiesXml: String;
  pdfBytes: ByteBuffer;
  escPosBytes: ByteBuffer;
}

export class HostServerConfig {
  jwtSecret: String;
  nowEpochSec: i64;
  certBase64: String;
  staticFixtureHtml: String;

  constructor(jwtSecret: String, nowEpochSec: i64, certBase64: String) {
    this.jwtSecret = jwtSecret;
    this.nowEpochSec = nowEpochSec;
    this.certBase64 = certBase64;
    this.staticFixtureHtml = sv("<!doctype html><html><body>Bayt al-Mal Host</body></html>" as u8*);
  }
}

// ---------------------------------------------------------------------------
// Dual-dialect schema DDL & PostgreSQL RLS helpers
// ---------------------------------------------------------------------------

export function invoicesSchemaSql(dialect: SqlDialect): String {
  if (dialect == SqlDialect.Postgres) {
    return sv(
      "CREATE TABLE IF NOT EXISTS bm_invoices (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, invoice_number TEXT NOT NULL, uuid TEXT NOT NULL, issue_date TEXT NOT NULL, issue_time TEXT NOT NULL, currency TEXT NOT NULL, seller_name TEXT NOT NULL, seller_vat_id TEXT NOT NULL, buyer_name TEXT NOT NULL, buyer_vat_id TEXT NOT NULL, subtotal_minor BIGINT NOT NULL, tax_minor BIGINT NOT NULL, total_minor BIGINT NOT NULL, pih TEXT NOT NULL, invoice_hash TEXT NOT NULL, signature_b64 TEXT NOT NULL, qr_b64 TEXT NOT NULL)" as u8*
    );
  }
  return sv(
    "CREATE TABLE IF NOT EXISTS bm_invoices (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, invoice_number TEXT NOT NULL, uuid TEXT NOT NULL, issue_date TEXT NOT NULL, issue_time TEXT NOT NULL, currency TEXT NOT NULL, seller_name TEXT NOT NULL, seller_vat_id TEXT NOT NULL, buyer_name TEXT NOT NULL, buyer_vat_id TEXT NOT NULL, subtotal_minor INTEGER NOT NULL, tax_minor INTEGER NOT NULL, total_minor INTEGER NOT NULL, pih TEXT NOT NULL, invoice_hash TEXT NOT NULL, signature_b64 TEXT NOT NULL, qr_b64 TEXT NOT NULL)" as u8*
  );
}

export function ledgerPostingsSchemaSql(dialect: SqlDialect): String {
  if (dialect == SqlDialect.Postgres) {
    return sv(
      "CREATE TABLE IF NOT EXISTS bm_ledger_postings (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, entry_id TEXT NOT NULL, account_code TEXT NOT NULL, debit_minor BIGINT NOT NULL, credit_minor BIGINT NOT NULL, currency TEXT NOT NULL)" as u8*
    );
  }
  return sv(
    "CREATE TABLE IF NOT EXISTS bm_ledger_postings (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, entry_id TEXT NOT NULL, account_code TEXT NOT NULL, debit_minor INTEGER NOT NULL, credit_minor INTEGER NOT NULL, currency TEXT NOT NULL)" as u8*
  );
}

export function outboxSchemaSqlFor(dialect: SqlDialect): String {
  return outboxSchemaSql(dialect);
}

export function postgresRlsPolicySql(): String {
  return sv(
    "ALTER TABLE bm_invoices ENABLE ROW LEVEL SECURITY; CREATE POLICY bm_invoices_tenant_iso ON bm_invoices USING (tenant_id = current_setting('app.current_tenant_id', true)); ALTER TABLE bm_ledger_postings ENABLE ROW LEVEL SECURITY; CREATE POLICY bm_ledger_tenant_iso ON bm_ledger_postings USING (tenant_id = current_setting('app.current_tenant_id', true));" as u8*
  );
}

export function postgresSetTenantConfigSql(tenantId: String): DialectSqlQuery {
  let params = new Vector<DbValue>(1);
  params.push(DbValue.Text(tenantId));
  return new DialectSqlQuery(
    sv("SELECT set_config('app.current_tenant_id', $1, true)" as u8*),
    params,
    SqlDialect.Postgres
  );
}

// ---------------------------------------------------------------------------
// Strictly parameterized dual-dialect SQL builders
// ---------------------------------------------------------------------------

export function buildInsertInvoiceSql(dialect: SqlDialect, inv: InvoiceRecord): DialectSqlQuery {
  let ib = new InsertBuilder(sv("bm_invoices" as u8*));
  ib.setDb(sv("id" as u8*), DbValue.Text(inv.id));
  ib.setDb(sv("tenant_id" as u8*), DbValue.Text(inv.tenantId));
  ib.setDb(sv("invoice_number" as u8*), DbValue.Text(inv.invoiceNumber));
  ib.setDb(sv("uuid" as u8*), DbValue.Text(inv.uuid));
  ib.setDb(sv("issue_date" as u8*), DbValue.Text(inv.issueDate));
  ib.setDb(sv("issue_time" as u8*), DbValue.Text(inv.issueTime));
  ib.setDb(sv("currency" as u8*), DbValue.Text(inv.currency));
  ib.setDb(sv("seller_name" as u8*), DbValue.Text(inv.sellerName));
  ib.setDb(sv("seller_vat_id" as u8*), DbValue.Text(inv.sellerVatId));
  ib.setDb(sv("buyer_name" as u8*), DbValue.Text(inv.buyerName));
  ib.setDb(sv("buyer_vat_id" as u8*), DbValue.Text(inv.buyerVatId));
  ib.setDb(sv("subtotal_minor" as u8*), DbValue.Int(inv.subtotalMinor));
  ib.setDb(sv("tax_minor" as u8*), DbValue.Int(inv.taxMinor));
  ib.setDb(sv("total_minor" as u8*), DbValue.Int(inv.totalMinor));
  ib.setDb(sv("pih" as u8*), DbValue.Text(inv.previousInvoiceHash));
  ib.setDb(sv("invoice_hash" as u8*), DbValue.Text(inv.invoiceHashBase64));
  ib.setDb(sv("signature_b64" as u8*), DbValue.Text(inv.signatureBase64));
  ib.setDb(sv("qr_b64" as u8*), DbValue.Text(inv.qrBase64));
  return ib.buildFor(dialect);
}

export function buildSelectInvoiceByIdSql(
  dialect: SqlDialect,
  tenantId: String,
  invoiceId: String
): DialectSqlQuery {
  let sb = new SelectBuilder(sv("bm_invoices" as u8*))
    .select(sv("id" as u8*))
    .select(sv("tenant_id" as u8*))
    .select(sv("invoice_number" as u8*))
    .select(sv("total_minor" as u8*))
    .select(sv("invoice_hash" as u8*))
    .select(sv("pih" as u8*))
    .whereDb(sv("tenant_id" as u8*), sv("=" as u8*), DbValue.Text(tenantId))
    .whereDb(sv("id" as u8*), sv("=" as u8*), DbValue.Text(invoiceId));
  return sb.buildFor(dialect);
}

export function buildSelectInvoicesForTenantSql(
  dialect: SqlDialect,
  tenantId: String,
  limit: i64
): DialectSqlQuery {
  let sb = new SelectBuilder(sv("bm_invoices" as u8*))
    .select(sv("id" as u8*))
    .select(sv("invoice_number" as u8*))
    .select(sv("total_minor" as u8*))
    .select(sv("invoice_hash" as u8*))
    .whereDb(sv("tenant_id" as u8*), sv("=" as u8*), DbValue.Text(tenantId))
    .orderBy(sv("id" as u8*), false)
    .limit(limit);
  return sb.buildFor(dialect);
}

export function buildInsertLedgerPostingSql(
  dialect: SqlDialect,
  p: LedgerPostingRecord
): DialectSqlQuery {
  let ib = new InsertBuilder(sv("bm_ledger_postings" as u8*));
  ib.setDb(sv("id" as u8*), DbValue.Text(p.id));
  ib.setDb(sv("tenant_id" as u8*), DbValue.Text(p.tenantId));
  ib.setDb(sv("entry_id" as u8*), DbValue.Text(p.entryId));
  ib.setDb(sv("account_code" as u8*), DbValue.Text(p.accountCode));
  ib.setDb(sv("debit_minor" as u8*), DbValue.Int(p.debitMinor));
  ib.setDb(sv("credit_minor" as u8*), DbValue.Int(p.creditMinor));
  ib.setDb(sv("currency" as u8*), DbValue.Text(p.currency));
  return ib.buildFor(dialect);
}

export function buildSelectLedgerByEntrySql(
  dialect: SqlDialect,
  tenantId: String,
  entryId: String
): DialectSqlQuery {
  let sb = new SelectBuilder(sv("bm_ledger_postings" as u8*))
    .select(sv("id" as u8*))
    .select(sv("account_code" as u8*))
    .select(sv("debit_minor" as u8*))
    .select(sv("credit_minor" as u8*))
    .select(sv("currency" as u8*))
    .whereDb(sv("tenant_id" as u8*), sv("=" as u8*), DbValue.Text(tenantId))
    .whereDb(sv("entry_id" as u8*), sv("=" as u8*), DbValue.Text(entryId))
    .orderBy(sv("id" as u8*), false);
  return sb.buildFor(dialect);
}

// Builds balanced double-entry postings for an invoice (DR AR, CR Revenue, CR VAT Payable).
export function buildInvoiceLedgerPostings(inv: InvoiceRecord): Vector<LedgerPostingRecord> {
  let out = new Vector<LedgerPostingRecord>(3);
  let entryId = sv("JE-" as u8*).add(inv.invoiceNumber);
  out.push(LedgerPostingRecord {
    id: inv.id.add(sv("-p1" as u8*)),
    tenantId: inv.tenantId,
    entryId: entryId,
    accountCode: sv("1200-AR" as u8*),
    debitMinor: inv.totalMinor,
    creditMinor: 0 as i64,
    currency: inv.currency,
  });
  out.push(LedgerPostingRecord {
    id: inv.id.add(sv("-p2" as u8*)),
    tenantId: inv.tenantId,
    entryId: entryId,
    accountCode: sv("4000-REVENUE" as u8*),
    debitMinor: 0 as i64,
    creditMinor: inv.subtotalMinor,
    currency: inv.currency,
  });
  out.push(LedgerPostingRecord {
    id: inv.id.add(sv("-p3" as u8*)),
    tenantId: inv.tenantId,
    entryId: entryId,
    accountCode: sv("2200-VAT-PAYABLE" as u8*),
    debitMinor: 0 as i64,
    creditMinor: inv.taxMinor,
    currency: inv.currency,
  });
  return out;
}

// Exact integer double-entry invariant check: non-negative postings and sum(debits) == sum(credits).
export function validateLedgerBalanced(postings: Vector<LedgerPostingRecord>): bool {
  if (postings.len <= 0) return false;
  let totalDebit: i64 = 0 as i64;
  let totalCredit: i64 = 0 as i64;
  for (let i: isize = 0; i < postings.len; i += 1) {
    let p = postings.get(i);
    if (p.debitMinor < (0 as i64) || p.creditMinor < (0 as i64)) {
      return false;
    }
    totalDebit += p.debitMinor;
    totalCredit += p.creditMinor;
  }
  return totalDebit == totalCredit;
}

// ---------------------------------------------------------------------------
// Outbox queue wrappers (dialect-agnostic SQL builders)
// ---------------------------------------------------------------------------

export function buildEnqueueZatcaJobSql(
  queue: OutboxQueue,
  dialect: SqlDialect,
  inv: InvoiceRecord,
  runAtEpochSec: i64,
  maxAttempts: i32
): DialectSqlQuery {
  let payloadBuf = new ByteBuffer(128 + inv.invoiceHashBase64.len + inv.tenantId.len);
  payloadBuf.writeString("{\"tenant_id\":" as u8*);
  writeJsonEscaped(payloadBuf, inv.tenantId);
  payloadBuf.writeString(",\"invoice_id\":" as u8*);
  writeJsonEscaped(payloadBuf, inv.id);
  payloadBuf.writeString(",\"hash\":" as u8*);
  writeJsonEscaped(payloadBuf, inv.invoiceHashBase64);
  payloadBuf.writeByte(125); // '}'
  return queue.enqueueSql(
    dialect,
    sv("job-" as u8*).add(inv.id),
    sv("zatca.report" as u8*),
    payloadBuf.toView(),
    inv.tenantId.add(sv(":" as u8*)).add(inv.id),
    runAtEpochSec,
    maxAttempts
  );
}

export function buildClaimOutboxSql(
  queue: OutboxQueue,
  dialect: SqlDialect,
  nowEpochSec: i64,
  limit: i32
): DialectSqlQuery {
  return queue.claimBatchSql(dialect, nowEpochSec, limit);
}

export function buildMarkOutboxCompletedSql(
  queue: OutboxQueue,
  dialect: SqlDialect,
  jobId: String
): DialectSqlQuery {
  return queue.markCompletedSql(dialect, jobId);
}

export function buildMarkOutboxRetrySql(
  queue: OutboxQueue,
  dialect: SqlDialect,
  job: OutboxJob,
  nowEpochSec: i64,
  errMsg: String,
  baseBackoffSec: i32,
  maxBackoffSec: i32
): DialectSqlQuery {
  return queue.markFailedOrRetrySql(dialect, job, nowEpochSec, errMsg, baseBackoffSec, maxBackoffSec);
}

export function outboxBackoffSec(attempts: i32, baseSec: i32, maxSec: i32): i64 {
  return computeRetryBackoffSec(attempts, baseSec, maxSec);
}

// ---------------------------------------------------------------------------
// HS256 JWT mint/verify & tenant isolation enforcement (RFC 7807 errors)
// ---------------------------------------------------------------------------

export function mintTenantJwt(
  subject: String,
  tenantId: String,
  role: String,
  expEpochSec: i64,
  secret: String
): String {
  let buf = new ByteBuffer(128 + subject.len + tenantId.len + role.len);
  buf.writeString("{\"sub\":" as u8*);
  writeJsonEscaped(buf, subject);
  buf.writeString(",\"tenant_id\":" as u8*);
  writeJsonEscaped(buf, tenantId);
  buf.writeString(",\"role\":" as u8*);
  writeJsonEscaped(buf, role);
  buf.writeString(",\"exp\":" as u8*);
  buf.writeDecimalI64(expEpochSec);
  buf.writeByte(125); // '}'
  return jwtSignHs256(buf.toView(), secret, sv("bm-hs256-v1" as u8*));
}

function readJsonStringField(obj: HashMap<String, JsonValue>, key: u8*): String throws Error {
  let idx = obj.find(sv(key));
  if (idx < 0) {
    throw hostErr(ErrorKind.InvalidInput, "jwt: missing required string claim" as u8*);
  }
  let val = JsonValue.Null;
  unsafe { val = obj.values[idx]; }
  switch (val) {
    JsonValue.Str(s) => { return s; }
    _ => { throw hostErr(ErrorKind.InvalidInput, "jwt: claim must be a string" as u8*); }
  }
}

function readJsonI64Field(obj: HashMap<String, JsonValue>, key: u8*): i64 throws Error {
  let idx = obj.find(sv(key));
  if (idx < 0) {
    throw hostErr(ErrorKind.InvalidInput, "jwt: missing required numeric claim" as u8*);
  }
  let val = JsonValue.Null;
  unsafe { val = obj.values[idx]; }
  switch (val) {
    JsonValue.Number(n) => { return n as i64; }
    _ => { throw hostErr(ErrorKind.InvalidInput, "jwt: claim must be a number" as u8*); }
  }
}

export function verifyTenantJwt(
  token: String,
  secret: String,
  nowEpochSec: i64
): TenantClaims throws Error {
  let verified = jwtVerifyHs256(token, secret);
  let fresh = jwtCheckExpiry(verified.payloadJson, nowEpochSec, 0 as i64);
  if (!fresh) {
    throw hostErr(ErrorKind.PermissionDenied, "jwt: token expired" as u8*);
  }
  let parsed = parseJson(verified.payloadJson);
  switch (parsed) {
    JsonValue.Object(obj) => {
      let sub = readJsonStringField(obj, "sub" as u8*);
      let tenantId = readJsonStringField(obj, "tenant_id" as u8*);
      let role = readJsonStringField(obj, "role" as u8*);
      let exp = readJsonI64Field(obj, "exp" as u8*);
      return TenantClaims {
        subject: sub,
        tenantId: tenantId,
        role: role,
        exp: exp,
      };
    }
    _ => {
      throw hostErr(ErrorKind.InvalidInput, "jwt: payload must be an object" as u8*);
    }
  }
}

// Enforces Bearer HS256 JWT + tenant match. Returns `null` when authorized,
// or an RFC 7807 `application/problem+json` response (401/403) when rejected.
export function authorizeTenantRequest(
  req: HttpRequest,
  expectedTenantId: String,
  secret: String,
  nowEpochSec: i64
): HttpResponse? {
  let token = extractBearerToken(req);
  if (token == null) {
    return problemDetailsResponse(
      401,
      sv("Unauthorized" as u8*),
      sv("Missing Bearer token" as u8*),
      sv("AUTH_MISSING_TOKEN" as u8*)
    );
  }
  let claims = verifyTenantJwt(token, secret, nowEpochSec) catch (e) {
    return problemDetailsResponse(
      401,
      sv("Unauthorized" as u8*),
      e.message,
      sv("AUTH_INVALID_TOKEN" as u8*)
    );
  };
  if (!claims.tenantId.equals(expectedTenantId)) {
    return problemDetailsResponse(
      403,
      sv("Forbidden" as u8*),
      sv("JWT tenant_id does not match requested tenant" as u8*),
      sv("TENANT_MISMATCH" as u8*)
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// ZATCA Phase 2 UBL 2.1 + XAdES-BES + PDF/A-3b + ESC/POS pipeline
// ---------------------------------------------------------------------------

export function buildUblFromRecord(inv: InvoiceRecord, lines: Vector<InvoiceLineRecord>): UblInvoice {
  let ublLines = new Vector<UblLineItem>(lines.len if lines.len > 0 else 1);
  for (let i: isize = 0; i < lines.len; i += 1) {
    let l = lines.get(i);
    ublLines.push(UblLineItem {
      id: l.id,
      description: l.description,
      quantity: l.quantityText,
      unitPrice: formatMinorUnits(l.unitPriceMinor),
      lineTotal: formatMinorUnits(l.lineTotalMinor),
      taxPercent: l.taxPercentText,
      taxAmount: formatMinorUnits(l.taxAmountMinor),
    });
  }
  let taxExcl = formatMinorUnits(inv.subtotalMinor);
  let taxIncl = formatMinorUnits(inv.totalMinor);
  let taxAmt = formatMinorUnits(inv.taxMinor);
  return UblInvoice {
    invoiceId: inv.invoiceNumber,
    uuid: inv.uuid,
    issueDate: inv.issueDate,
    issueTime: inv.issueTime,
    currencyCode: inv.currency,
    profile: sv("reporting:1.0" as u8*),
    previousInvoiceHash: inv.previousInvoiceHash,
    supplier: UblParty {
      name: inv.sellerName,
      vatId: inv.sellerVatId,
      street: sv("King Fahd Rd" as u8*),
      city: sv("Riyadh" as u8*),
      postalCode: sv("11564" as u8*),
      countryCode: sv("SA" as u8*),
    },
    customer: UblParty {
      name: inv.buyerName,
      vatId: inv.buyerVatId,
      street: sv("Olaya St" as u8*),
      city: sv("Riyadh" as u8*),
      postalCode: sv("12211" as u8*),
      countryCode: sv("SA" as u8*),
    },
    lines: ublLines,
    taxExclusiveAmount: taxExcl,
    taxInclusiveAmount: taxIncl,
    taxTotalAmount: taxAmt,
    payableAmount: taxIncl,
  };
}

export function buildEscPosReceipt(inv: InvoiceRecord, qrBase64: String): ByteBuffer {
  let shapedSeller = shapeArabicText(inv.sellerName);
  let totalStr = formatMinorUnits(inv.totalMinor).add(sv(" " as u8*)).add(inv.currency);
  let builder = new EscPosBuilder(512);
  builder
    .init()
    .align(1)
    .bold(true)
    .doubleHeight(true)
    .line(shapedSeller)
    .doubleHeight(false)
    .bold(false)
    .line(sv("VAT: " as u8*).add(inv.sellerVatId))
    .line(sv("INV: " as u8*).add(inv.invoiceNumber))
    .align(0)
    .line(sv("TOTAL: " as u8*).add(totalStr))
    .align(1)
    .qrCode(qrBase64, 4)
    .barcodeCode128(inv.invoiceNumber, 48)
    .feed(2)
    .cutPartial();
  return builder.toBytes();
}

export function issueInvoiceArtifacts(
  inv: InvoiceRecord,
  lines: Vector<InvoiceLineRecord>,
  privKey32: u8*,
  pubKey65: u8*,
  certBase64: String
): IssuedInvoiceArtifacts throws Error {
  let ubl = buildUblFromRecord(inv, lines);
  let signed: SignedUblResult = signZatcaUblInvoice(ubl, privKey32, pubKey65, certBase64);

  let totalText = formatMinorUnits(inv.totalMinor).add(sv(" " as u8*)).add(inv.currency);
  let timestamp = inv.issueDate.add(sv("T" as u8*)).add(inv.issueTime).add(sv("Z" as u8*));
  // Note: std/data/zatca-qr's encodeQrCode supports QR Versions 1-10 (max 213 bytes ECC M).
  // The full 8-tag Phase 2 QR TLV stays inside `signed.xml` and `IssuedInvoiceArtifacts.qrBase64`
  // (plus the ESC/POS receipt), while the PDF vector QR embeds the compact Phase 1 TLV (tags 1-5).
  let pdfQrPayload = encodeZatcaPhase1QrBase64(
    inv.sellerName,
    inv.sellerVatId,
    timestamp,
    formatMinorUnits(inv.totalMinor),
    formatMinorUnits(inv.taxMinor)
  );
  let pdfDoc = PdfInvoiceDoc {
    title: sv("Tax Invoice" as u8*),
    invoiceNumber: inv.invoiceNumber,
    sellerName: inv.sellerName,
    totalText: totalText,
    qrPayload: pdfQrPayload,
    ublXmlAttachment: signed.xml,
    ublFilename: sv("invoice.xml" as u8*),
  };
  let pdfBytes = buildPdfA3Invoice(pdfDoc);
  let escPosBytes = buildEscPosReceipt(inv, signed.qrBase64);

  return IssuedInvoiceArtifacts {
    ublXml: signed.xml,
    invoiceHashBase64: signed.invoiceHashBase64,
    signatureBase64: signed.signatureBase64,
    qrBase64: signed.qrBase64,
    signedPropertiesXml: signed.signedPropertiesXml,
    pdfBytes: pdfBytes,
    escPosBytes: escPosBytes,
  };
}

// ---------------------------------------------------------------------------
// Isomorphic CBOR/JSON RPC router & HTTP router
// ---------------------------------------------------------------------------

// Parses an exact i64 minor unit string (without going through f64 precision loss).
function parseMinorUnitText(raw: String): i64 throws Error {
  let trimmed = raw.trim();
  if (trimmed.isEmpty()) throw hostErr(ErrorKind.InvalidInput, "rpc: empty minor unit amount" as u8*);
  return parseI64(trimmed);
}

export function buildHostRpcRouter(): RpcRouter {
  let router = new RpcRouter();

  router.register(sv("health.ping" as u8*), (req: RpcRequest): RpcResponse => {
    return RpcResponse {
      id: req.id,
      ok: true,
      body: sv("pong" as u8*),
      errorCode: String.new(0, 0),
      errorMessage: String.new(0, 0),
      encoding: req.encoding,
    };
  });

  // Exact i64 minor-unit quote calculation: request body is decimal minor units string,
  // returns `{"subtotalMinor":<i64>,"taxMinor":<i64>,"totalMinor":<i64>}` (15% VAT).
  router.register(sv("ledger.quote" as u8*), (req: RpcRequest): RpcResponse => {
    let subtotal = parseMinorUnitText(req.body) catch (_e) {
      return RpcResponse {
        id: req.id,
        ok: false,
        body: String.new(0, 0),
        errorCode: sv("BAD_REQUEST" as u8*),
        errorMessage: sv("Invalid i64 minor unit amount" as u8*),
        encoding: req.encoding,
      };
    };
    let tax = (subtotal * (15 as i64)) / (100 as i64);
    let total = subtotal + tax;
    let buf = new ByteBuffer(96);
    buf.writeString("{\"subtotalMinor\":" as u8*);
    buf.writeDecimalI64(subtotal);
    buf.writeString(",\"taxMinor\":" as u8*);
    buf.writeDecimalI64(tax);
    buf.writeString(",\"totalMinor\":" as u8*);
    buf.writeDecimalI64(total);
    buf.writeByte(125);
    return RpcResponse {
      id: req.id,
      ok: true,
      body: buf.toView(),
      errorCode: String.new(0, 0),
      errorMessage: String.new(0, 0),
      encoding: req.encoding,
    };
  });

  router.register(sv("zatca.hash" as u8*), (req: RpcRequest): RpcResponse => {
    let h = computeUblInvoiceHashBase64(req.body);
    return RpcResponse {
      id: req.id,
      ok: true,
      body: h,
      errorCode: String.new(0, 0),
      errorMessage: String.new(0, 0),
      encoding: req.encoding,
    };
  });

  return router;
}

class HostHttpState {
  cfg: HostServerConfig;
  rpc: RpcRouter;

  constructor(cfg: HostServerConfig, rpc: RpcRouter) {
    this.cfg = cfg;
    this.rpc = rpc;
  }
}

export function buildHostHttpRouter(cfg: HostServerConfig): HttpRouter {
  let state = new HostHttpState(cfg, buildHostRpcRouter());
  let router = new HttpRouter();
  router.use(securityHeadersMiddleware());

  router.get(sv("/health" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.json(200, sv("{\"status\":\"ok\"}" as u8*));
  });

  router.get(sv("/static/*" as u8*), (ctx: RouteContext): HttpResponse => {
    let relOpt = ctx.param(sv("*" as u8*));
    let rel = relOpt if relOpt != null else String.new(0, 0);
    if (!isSafeStaticSubpath(rel)) {
      return problemDetailsResponse(
        403,
        sv("Forbidden" as u8*),
        sv("Unsafe static asset path" as u8*),
        sv("STATIC_PATH_FORBIDDEN" as u8*)
      );
    }
    return buildStaticResponse(
      ctx.req,
      rel,
      state.cfg.staticFixtureHtml,
      sv("public, max-age=300" as u8*)
    );
  });

  router.get(sv("/api/tenants/:tenantId/invoices" as u8*), (ctx: RouteContext): HttpResponse => {
    let tenantOpt = ctx.param(sv("tenantId" as u8*));
    let tenantId = tenantOpt if tenantOpt != null else String.new(0, 0);
    let errRes = authorizeTenantRequest(
      ctx.req,
      tenantId,
      state.cfg.jwtSecret,
      state.cfg.nowEpochSec
    );
    if (errRes != null) return errRes;

    let q = buildSelectInvoicesForTenantSql(SqlDialect.Postgres, tenantId, 50 as i64);
    let buf = new ByteBuffer(64 + tenantId.len + q.sql.len);
    buf.writeString("{\"tenant_id\":" as u8*);
    writeJsonEscaped(buf, tenantId);
    buf.writeString(",\"sql\":" as u8*);
    writeJsonEscaped(buf, q.sql);
    buf.writeByte(125);
    return ctx.json(200, buf.toView());
  });

  router.post(sv("/rpc/*" as u8*), (ctx: RouteContext): HttpResponse => {
    return state.rpc.dispatch(ctx.req);
  });

  return router;
}

// Re-exports for convenient single-module consumption.
export {
  DbValue,
  SqlDialect,
} from "@modelscript/std/db/value";
export { DialectSqlQuery } from "@modelscript/std/db/query-builder";
export { OutboxJob, OutboxQueue, OutboxStatus } from "@modelscript/std/db/outbox";
export {
  UblInvoice,
  buildUblInvoiceXml,
  computeUblInvoiceHashBase64,
} from "@modelscript/std/data/ubl-xades";
