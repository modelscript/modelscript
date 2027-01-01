// SPDX-License-Identifier: AGPL-3.0-or-later
// Batch 2 Track 2D tests: Transactional Outbox/Jobs/Cron, UBL 2.1/XAdES-BES P-256 Signer,
// Code128B & EAN-13 Barcodes, ESC/POS Builder, Arabic Shaping, and PDF/A-3b Generator.
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import {
  decodeEcdsaDerSig,
  p256PublicKeyFromPrivate,
  p256Verify,
} from "@modelscript/std/crypto/p256";
import {
  EscPosBuilder,
  PdfInvoiceDoc,
  UblInvoice,
  UblLineItem,
  UblParty,
  buildPdfA3Invoice,
  buildUblInvoiceXml,
  computeEan13CheckDigit,
  computeUblInvoiceHashBase64,
  decodeZatcaTlv,
  encodeCode128B,
  encodeEan13,
  shapeArabicText,
  signZatcaUblInvoice,
} from "@modelscript/std/data";
import {
  DbExecutor,
  DbRow,
  DbValue,
  SqlDialect,
} from "../src/db/value";
import {
  OutboxJob,
  OutboxQueue,
  OutboxStatus,
  computeRetryBackoffSec,
  nextCronEpochSec,
  outboxSchemaSql,
} from "../src/db/outbox";
import { base64Decode } from "@modelscript/std/encoding/base64";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String, utf8DecodeAt, utf8SeqLen } from "@modelscript/std/text/string";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function byteAt(buf: u8*, idx: isize): u8 {
  unsafe {
    return buf[idx];
  }
}

function findBytes(hay: u8*, hayLen: isize, needle: u8*): isize {
  let hs = String.fromBytes(hay, hayLen);
  return hs.find(sv(needle));
}

function containsBytes(hay: u8*, hayLen: isize, needle: u8*): bool {
  return findBytes(hay, hayLen, needle) >= 0;
}

class RecordingExecutor extends DbExecutor {
  d: SqlDialect;
  lastSql: String;
  lastParamCount: isize;
  execCalls: i32;

  constructor(d: SqlDialect) {
    this.d = d;
    this.lastSql = String.new(0, 0);
    this.lastParamCount = 0;
    this.execCalls = 0;
  }

  override dialect(): SqlDialect {
    return this.d;
  }

  override execSql(sql: String, params: Vector<DbValue>): i32 throws Error {
    this.lastSql = sql;
    this.lastParamCount = params.len;
    this.execCalls += 1;
    return 1;
  }

  override querySql(_sql: String, _params: Vector<DbValue>): Vector<DbRow> throws Error {
    return new Vector<DbRow>(0);
  }
}

export function test_outbox_sql_and_retry(): i32 {
  arenaInit(16);

  let sqSchema = outboxSchemaSql(SqlDialect.Sqlite);
  let pgSchema = outboxSchemaSql(SqlDialect.Postgres);
  if (!sqSchema.contains(sv("CREATE TABLE IF NOT EXISTS _ms_outbox" as u8*))) return 1;
  if (!sqSchema.contains(sv("INTEGER NOT NULL" as u8*))) return 2;
  if (!pgSchema.contains(sv("CREATE TABLE IF NOT EXISTS _ms_outbox" as u8*))) return 3;
  if (!pgSchema.contains(sv("BIGINT NOT NULL" as u8*))) return 4;

  // Backoff tests
  if (computeRetryBackoffSec(0, 5, 60) != (5 as i64)) return 10;
  if (computeRetryBackoffSec(1, 5, 60) != (10 as i64)) return 11;
  if (computeRetryBackoffSec(2, 5, 60) != (20 as i64)) return 12;
  if (computeRetryBackoffSec(4, 5, 60) != (60 as i64)) return 13;
  if (computeRetryBackoffSec(30, 5, 60) != (60 as i64)) return 14;
  if (computeRetryBackoffSec(0, 0, 60) != (0 as i64)) return 15;
  if (computeRetryBackoffSec(0, 10, 0) != (0 as i64)) return 16;

  let q = new OutboxQueue();

  // Enqueue SQL on SQLite & Postgres (direct dialect builder avoids pulling SqliteDbExecutor
  // `@external("dl", ...)` into WASM via dynamic `DbExecutor` vtable dispatch).
  let sqExec = new RecordingExecutor(SqlDialect.Sqlite);
  let pgExec = new RecordingExecutor(SqlDialect.Postgres);
  let sqEnq = q.enqueueSql(
    sqExec.dialect(),
    sv("job-1" as u8*),
    sv("invoice.submit" as u8*),
    sv("{\"id\":1}" as u8*),
    sv("idem-1" as u8*),
    1000 as i64,
    3
  );
  let pgEnq = q.enqueueSql(
    pgExec.dialect(),
    sv("job-1" as u8*),
    sv("invoice.submit" as u8*),
    sv("{\"id\":1}" as u8*),
    sv("idem-1" as u8*),
    1000 as i64,
    3
  );
  try {
    sqExec.execSql(sqEnq.sql, sqEnq.params);
    pgExec.execSql(pgEnq.sql, pgEnq.params);
  } catch (_e) {
    return 20;
  }
  if (sqExec.execCalls != 1 || sqExec.lastParamCount != 9) return 21;
  if (!sqExec.lastSql.contains(sv("INSERT INTO _ms_outbox" as u8*))) return 22;
  if (!sqExec.lastSql.contains(sv("ON CONFLICT (idempotency_key) DO NOTHING" as u8*))) return 23;
  if (!sqExec.lastSql.contains(sv("?" as u8*))) return 24;
  if (pgExec.execCalls != 1 || pgExec.lastParamCount != 9) return 25;
  if (!pgExec.lastSql.contains(sv("$1" as u8*)) || !pgExec.lastSql.contains(sv("$9" as u8*))) return 26;

  // Claim batch SQL
  let sqClaim = q.claimBatchSql(SqlDialect.Sqlite, 1500 as i64, 10);
  if (!sqClaim.sql.contains(sv("status = ? AND run_at_epoch_sec <= ?" as u8*))) return 30;
  if (sqClaim.sql.contains(sv("SKIP LOCKED" as u8*))) return 31;
  if (sqClaim.params.len != 3) return 32;

  let pgClaim = q.claimBatchSql(SqlDialect.Postgres, 1500 as i64, 10);
  if (!pgClaim.sql.contains(sv("status = $1 AND run_at_epoch_sec <= $2" as u8*))) return 33;
  if (!pgClaim.sql.contains(sv("LIMIT $3 FOR UPDATE SKIP LOCKED" as u8*))) return 34;
  if (pgClaim.params.len != 3) return 35;

  // Mark completed SQL
  let sqDone = q.markCompletedSql(SqlDialect.Sqlite, sv("job-1" as u8*));
  if (!sqDone.sql.contains(sv("UPDATE _ms_outbox SET status = ?" as u8*))) return 40;
  if (sqDone.params.len != 3) return 41;

  let pgDone = q.markCompletedSql(SqlDialect.Postgres, sv("job-1" as u8*));
  if (!pgDone.sql.contains(sv("WHERE id = $3" as u8*))) return 42;

  // Retry transition (attempts 0 -> 1, max 3 => Pending, runAt = 2000 + 5 = 2005)
  let jobRetry = OutboxJob {
    id: sv("job-2" as u8*),
    topic: sv("mail.send" as u8*),
    payload: sv("{}" as u8*),
    idempotencyKey: sv("idem-2" as u8*),
    status: OutboxStatus.Processing,
    attempts: 0,
    maxAttempts: 3,
    runAtEpochSec: 2000 as i64,
    lastError: String.new(0, 0),
  };
  let retryQ = q.markFailedOrRetrySql(SqlDialect.Postgres, jobRetry, 2000 as i64, sv("timeout" as u8*), 5, 60);
  if (!retryQ.sql.contains(sv("UPDATE _ms_outbox SET status = $1, attempts = $2, run_at_epoch_sec = $3" as u8*))) return 50;
  switch (retryQ.params.get(0)) {
    DbValue.Int(s) => { if (s != (OutboxStatus.Pending as i64)) return 51; }
    _ => { return 52; }
  }
  switch (retryQ.params.get(1)) {
    DbValue.Int(a) => { if (a != (1 as i64)) return 53; }
    _ => { return 54; }
  }
  switch (retryQ.params.get(2)) {
    DbValue.Int(r) => { if (r != (2005 as i64)) return 55; }
    _ => { return 56; }
  }

  // Dead-letter transition (attempts 2 -> 3, max 3 => DeadLetter)
  let jobDead = OutboxJob {
    id: sv("job-2" as u8*),
    topic: sv("mail.send" as u8*),
    payload: sv("{}" as u8*),
    idempotencyKey: sv("idem-2" as u8*),
    status: OutboxStatus.Processing,
    attempts: 2,
    maxAttempts: 3,
    runAtEpochSec: 2020 as i64,
    lastError: String.new(0, 0),
  };
  let deadQ = q.markFailedOrRetrySql(SqlDialect.Sqlite, jobDead, 2050 as i64, sv("fatal" as u8*), 5, 60);
  switch (deadQ.params.get(0)) {
    DbValue.Int(s) => { if (s != (OutboxStatus.DeadLetter as i64)) return 60; }
    _ => { return 61; }
  }
  switch (deadQ.params.get(1)) {
    DbValue.Int(a) => { if (a != (3 as i64)) return 62; }
    _ => { return 63; }
  }

  return 0;
}

export function test_cron_next_run(): i32 {
  arenaInit(16);
  // 2025-01-01T00:00:00Z = 1735689600
  let base: i64 = 1735689600 as i64;

  // Hourly: next after 00:00:00 is 01:00:00 (+3600)
  let t1: i64 = 0 as i64;
  try {
    t1 = nextCronEpochSec(sv("0 * * * *" as u8*), base);
  } catch (_e) {
    return 1;
  }
  if (t1 != base + (3600 as i64)) return 2;

  // Every 15 min: next after 00:00:00 is 00:15:00 (+900)
  let t2: i64 = 0 as i64;
  try {
    t2 = nextCronEpochSec(sv("*/15 * * * *" as u8*), base);
  } catch (_e) {
    return 3;
  }
  if (t2 != base + (900 as i64)) return 4;

  // Mid-minute 00:14:30 with */15 -> 00:15:00
  let t3: i64 = 0 as i64;
  try {
    t3 = nextCronEpochSec(sv("*/15 * * * *" as u8*), base + (870 as i64));
  } catch (_e) {
    return 5;
  }
  if (t3 != base + (900 as i64)) return 6;

  // Day-of-week 7 == Sunday (2025-01-01 is Wednesday, Sunday is 2025-01-05 = +4 days)
  let t4: i64 = 0 as i64;
  try {
    t4 = nextCronEpochSec(sv("0 0 * * 7" as u8*), base);
  } catch (_e) {
    return 7;
  }
  if (t4 != base + (4 as i64) * (86400 as i64)) return 8;

  // Invalid crons must throw InvalidInput
  let badCount = 0;
  let b1 = false;
  try { let _ = nextCronEpochSec(sv("0 * *" as u8*), base); } catch (e) { if (e.kind == ErrorKind.InvalidInput) b1 = true; }
  if (b1) badCount += 1;
  let b2 = false;
  try { let _ = nextCronEpochSec(sv("60 * * * *" as u8*), base); } catch (e) { if (e.kind == ErrorKind.InvalidInput) b2 = true; }
  if (b2) badCount += 1;
  let b3 = false;
  try { let _ = nextCronEpochSec(sv("*/0 * * * *" as u8*), base); } catch (e) { if (e.kind == ErrorKind.InvalidInput) b3 = true; }
  if (b3) badCount += 1;
  let b4 = false;
  try { let _ = nextCronEpochSec(sv("bad * * * *" as u8*), base); } catch (e) { if (e.kind == ErrorKind.InvalidInput) b4 = true; }
  if (b4) badCount += 1;
  if (badCount != 4) return 9;

  return 0;
}

function sampleInvoice(pih: u8*): UblInvoice {
  let lines = new Vector<UblLineItem>(1);
  lines.push(UblLineItem {
    id: sv("1" as u8*),
    description: sv("Widget & Gadget" as u8*),
    quantity: sv("2.00" as u8*),
    unitPrice: sv("50.00" as u8*),
    lineTotal: sv("100.00" as u8*),
    taxPercent: sv("15.00" as u8*),
    taxAmount: sv("15.00" as u8*),
  });
  return UblInvoice {
    invoiceId: sv("INV-2026-0001" as u8*),
    uuid: sv("550e8400-e29b-41d4-a716-446655440000" as u8*),
    issueDate: sv("2026-12-30" as u8*),
    issueTime: sv("10:15:00" as u8*),
    currencyCode: sv("SAR" as u8*),
    profile: sv("reporting:1.0" as u8*),
    previousInvoiceHash: sv(pih),
    supplier: UblParty {
      name: sv("Acme & Co" as u8*),
      vatId: sv("300000000000003" as u8*),
      street: sv("King Fahd Rd" as u8*),
      city: sv("Riyadh" as u8*),
      postalCode: sv("11564" as u8*),
      countryCode: sv("SA" as u8*),
    },
    customer: UblParty {
      name: sv("Buyer LLC" as u8*),
      vatId: sv("310000000000003" as u8*),
      street: sv("Olaya St" as u8*),
      city: sv("Riyadh" as u8*),
      postalCode: sv("12211" as u8*),
      countryCode: sv("SA" as u8*),
    },
    lines: lines,
    taxExclusiveAmount: sv("100.00" as u8*),
    taxInclusiveAmount: sv("115.00" as u8*),
    taxTotalAmount: sv("15.00" as u8*),
    payableAmount: sv("115.00" as u8*),
  };
}

export function test_ubl_build_hash_and_sign(): i32 {
  arenaInit(16);

  let inv1 = sampleInvoice("NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==" as u8*);
  let inv2 = sampleInvoice("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" as u8*);

  let xml1 = buildUblInvoiceXml(inv1);
  let xml2 = buildUblInvoiceXml(inv2);
  if (!xml1.contains(sv("Acme &amp; Co" as u8*))) return 1;
  if (!xml1.contains(sv("Widget &amp; Gadget" as u8*))) return 2;
  if (!xml1.contains(sv("<cbc:ID>PIH</cbc:ID>" as u8*))) return 3;

  let h1 = computeUblInvoiceHashBase64(xml1);
  let h1Again = computeUblInvoiceHashBase64(xml1);
  let h2 = computeUblInvoiceHashBase64(xml2);
  if (!h1.equals(h1Again)) return 4;
  if (h1.equals(h2)) return 5; // PIH chaining must change invoice hash

  // Derive deterministic pure-MS P-256 keypair (zero @external("dl"))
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
      priv32[i] = ((i + 1) as u8);
    }
  }
  if (!p256PublicKeyFromPrivate(priv32, pub65)) return 10;

  let certB64 = sv("MIIBFAKECERTBASE64==" as u8*);
  let signed = signZatcaUblInvoice(inv1, priv32, pub65, certB64) catch (_e) {
    return 11;
  };

  if (!signed.invoiceHashBase64.equals(h1)) return 12;
  if (!signed.xml.contains(sv("<ext:UBLExtensions>" as u8*))) return 13;
  if (!signed.xml.contains(sv("<cbc:ID>QR</cbc:ID>" as u8*))) return 14;
  if (!signed.signedPropertiesXml.contains(sv("<xades:SignedProperties" as u8*))) return 15;
  if (!signed.signedPropertiesXml.contains(sv("<xades:SigningCertificate>" as u8*))) return 16;

  // Verify ECDSA P-256 DER signature over decoded canonical invoice hash
  let hashBytes = base64Decode(signed.invoiceHashBase64) catch (_e) {
    return 20;
  };
  let sigBytes = base64Decode(signed.signatureBase64) catch (_e) {
    return 21;
  };
  if (hashBytes.len != 32) return 22;
  if (!decodeEcdsaDerSig(sigBytes.data, sigBytes.len, r32, s32)) return 23;
  if (!p256Verify(pub65, hashBytes.data, r32, s32)) return 24;

  // Verify Phase 2 ZATCA BER TLV QR round-trip (tags 1..8)
  let qrRaw = base64Decode(signed.qrBase64) catch (_e) {
    return 30;
  };
  let fields = decodeZatcaTlv(qrRaw.data, qrRaw.len) catch (_e) {
    return 31;
  };
  if (fields.len != 8) return 32;
  if (!fields.get(0).value.equals(inv1.supplier.name)) return 33;
  if (!fields.get(1).value.equals(inv1.supplier.vatId)) return 34;
  if (!fields.get(5).value.equals(signed.invoiceHashBase64)) return 35;
  if (!fields.get(6).value.equals(signed.signatureBase64)) return 36;
  if (fields.get(7).value.len != 65) return 37;

  return 0;
}

export function test_barcodes_code128b_and_ean13(): i32 {
  arenaInit(16);

  // Code128B: "MS-123" (6 chars => (6 + 2) * 11 + 13 = 101 modules)
  let c128 = encodeCode128B(sv("MS-123" as u8*)) catch (_e) {
    return 1;
  };
  if (c128.moduleCount != 101) return 2;
  if (c128.modules.len != 101) return 3;
  // Start B begins with 2 dark, 1 light, 1 dark, 2 light, 1 dark, 4 light
  if (c128.modules.get(0) != 1u8 || c128.modules.get(1) != 1u8 || c128.modules.get(2) != 0u8) return 4;
  // Stop ends with 2 dark bars
  if (c128.modules.get(99) != 1u8 || c128.modules.get(100) != 1u8) return 5;
  let c128Svg = c128.toSvg(2, 40, 5);
  if (!c128Svg.contains(sv("<svg" as u8*)) || !c128Svg.contains(sv("<rect" as u8*)) || !c128Svg.contains(sv("</svg>" as u8*))) return 6;

  // Invalid Code128B must throw
  let c128Bad = false;
  try { let _ = encodeCode128B(String.new(0, 0)); } catch (e) { if (e.kind == ErrorKind.InvalidInput) c128Bad = true; }
  if (!c128Bad) return 7;

  // EAN-13 check digit: "400638133393" -> 1
  let chk = computeEan13CheckDigit(sv("400638133393" as u8*)) catch (_e) {
    return 10;
  };
  if (chk != 1) return 11;

  let e12 = encodeEan13(sv("400638133393" as u8*)) catch (_e) {
    return 12;
  };
  let e13 = encodeEan13(sv("4006381333931" as u8*)) catch (_e) {
    return 13;
  };
  if (e12.moduleCount != 95 || e13.moduleCount != 95) return 14;
  if (!e12.text.equals(sv("4006381333931" as u8*))) return 15;
  // Left guard 101
  if (e12.modules.get(0) != 1u8 || e12.modules.get(1) != 0u8 || e12.modules.get(2) != 1u8) return 16;
  // Center guard 01010 at indices 45..49
  if (
    e12.modules.get(45) != 0u8 ||
    e12.modules.get(46) != 1u8 ||
    e12.modules.get(47) != 0u8 ||
    e12.modules.get(48) != 1u8 ||
    e12.modules.get(49) != 0u8
  ) return 17;
  // Right guard 101 at indices 92..94
  if (e12.modules.get(92) != 1u8 || e12.modules.get(93) != 0u8 || e12.modules.get(94) != 1u8) return 18;

  for (let i: isize = 0; i < 95; i += 1) {
    if (e12.modules.get(i) != e13.modules.get(i)) return 19;
  }

  let eSvg = e13.toSvg(2, 50, 7);
  if (!eSvg.contains(sv("<svg" as u8*)) || !eSvg.contains(sv("</svg>" as u8*))) return 20;

  let eBad = false;
  try { let _ = encodeEan13(sv("4006381333939" as u8*)); } catch (e) { if (e.kind == ErrorKind.InvalidInput) eBad = true; }
  if (!eBad) return 21;

  return 0;
}

export function test_esc_pos_builder(): i32 {
  arenaInit(16);

  let pos = new EscPosBuilder();
  pos.init()
    .align(1)
    .bold(true)
    .doubleHeight(true)
    .line(sv("STORE" as u8*))
    .doubleHeight(false)
    .bold(false)
    .align(0)
    .text(sv("Total: 115.00" as u8*))
    .feed(2)
    .qrCode(sv("ZATCA-QR" as u8*), 4)
    .barcodeCode128(sv("MS-123" as u8*), 48)
    .cutPartial()
    .cutFull()
    .openCashDrawer();

  let buf = pos.toBytes();
  if (buf.len < 40) return 1;
  // ESC @ init at start
  if (byteAt(buf.data, 0) != 0x1Bu8 || byteAt(buf.data, 1) != 0x40u8) return 2;

  // Check GS ( k QR marker
  let hasQr = false;
  let hasCutPartial = false;
  let hasCutFull = false;
  let hasDrawer = false;
  let hasCode128 = false;
  for (let i: isize = 0; i < buf.len; i += 1) {
    if (i + 2 < buf.len && byteAt(buf.data, i) == 0x1Du8 && byteAt(buf.data, i + 1) == 0x28u8 && byteAt(buf.data, i + 2) == 0x6Bu8) {
      hasQr = true;
    }
    if (i + 2 < buf.len && byteAt(buf.data, i) == 0x1Du8 && byteAt(buf.data, i + 1) == 0x6Bu8 && byteAt(buf.data, i + 2) == 0x49u8) {
      hasCode128 = true;
    }
    if (i + 3 < buf.len && byteAt(buf.data, i) == 0x1Du8 && byteAt(buf.data, i + 1) == 0x56u8 && byteAt(buf.data, i + 2) == 0x42u8 && byteAt(buf.data, i + 3) == 0x00u8) {
      hasCutPartial = true;
    }
    if (i + 3 < buf.len && byteAt(buf.data, i) == 0x1Du8 && byteAt(buf.data, i + 1) == 0x56u8 && byteAt(buf.data, i + 2) == 0x41u8 && byteAt(buf.data, i + 3) == 0x00u8) {
      hasCutFull = true;
    }
    if (i + 4 < buf.len && byteAt(buf.data, i) == 0x1Bu8 && byteAt(buf.data, i + 1) == 0x70u8 && byteAt(buf.data, i + 2) == 0x00u8 && byteAt(buf.data, i + 3) == 0x19u8 && byteAt(buf.data, i + 4) == 0xFAu8) {
      hasDrawer = true;
    }
  }
  if (!hasQr) return 3;
  if (!hasCode128) return 4;
  if (!hasCutPartial) return 5;
  if (!hasCutFull) return 6;
  if (!hasDrawer) return 7;
  return 0;
}

function decodeAllCps(s: String): Vector<i32> {
  let out = new Vector<i32>(s.len);
  let off: isize = 0;
  while (off < s.len) {
    let cp = utf8DecodeAt(s.data, s.len, off);
    let step = utf8SeqLen(s.data, s.len, off);
    if (step <= 0) break;
    out.push(cp);
    off += step;
  }
  return out;
}

export function test_arabic_shaping_and_pdf_a3(): i32 {
  arenaInit(16);

  // ASCII passthrough
  let ascii = sv("Hello 123" as u8*);
  if (!shapeArabicText(ascii).equals(ascii)) return 1;

  // Lam-Alef isolated: "لا" (U+0644 U+0627) -> U+FEFB
  let lamAlef = sv("لا" as u8*);
  let shapedLa = decodeAllCps(shapeArabicText(lamAlef));
  if (shapedLa.len != 1 || shapedLa.get(0) != 0xFEFB) return 2;

  // Beh + Lam + Alef: "بلا" -> visual RTL: [Lam-Alef final 0xFEFC, Beh initial 0xFE91]
  let bla = sv("بلا" as u8*);
  let shapedBla = decodeAllCps(shapeArabicText(bla));
  if (shapedBla.len != 2) return 3;
  if (shapedBla.get(0) != 0xFEFC || shapedBla.get(1) != 0xFE91) return 4;

  // Joining forms: "كتب" -> visual RTL: [Beh final 0xFE90, Teh medial 0xFE98, Kaf initial 0xFEDB]
  let ktb = sv("كتب" as u8*);
  let shapedKtb = decodeAllCps(shapeArabicText(ktb));
  if (shapedKtb.len != 3) return 5;
  if (shapedKtb.get(0) != 0xFE90 || shapedKtb.get(1) != 0xFE98 || shapedKtb.get(2) != 0xFEDB) return 6;

  // Build PDF/A-3b invoice
  let doc = PdfInvoiceDoc {
    title: sv("Tax Invoice" as u8*),
    invoiceNumber: sv("INV-2026-0001" as u8*),
    sellerName: sv("Acme Trading" as u8*),
    totalText: sv("115.00 SAR" as u8*),
    qrPayload: sv("AQVBY21lAg8zMDAwMDAwMDAwMDAwMDM=" as u8*),
    ublXmlAttachment: sv("<Invoice><cbc:ID>INV-2026-0001</cbc:ID></Invoice>" as u8*),
    ublFilename: sv("invoice.xml" as u8*),
  };
  let pdf = buildPdfA3Invoice(doc) catch (_e) {
    return 10;
  };
  if (pdf.len < 500) return 11;
  if (findBytes(pdf.data, pdf.len, "%PDF-1.7" as u8*) != 0) return 12;
  if (!containsBytes(pdf.data, pdf.len, "/AF [5 0 R]" as u8*)) return 13;
  if (!containsBytes(pdf.data, pdf.len, "/EmbeddedFiles" as u8*)) return 14;
  if (!containsBytes(pdf.data, pdf.len, "/Subtype /text#2Fxml" as u8*)) return 15;
  if (!containsBytes(pdf.data, pdf.len, "pdfaid:part>3" as u8*)) return 16;
  if (!containsBytes(pdf.data, pdf.len, "pdfaid:conformance>B" as u8*)) return 17;
  if (!containsBytes(pdf.data, pdf.len, "<Invoice><cbc:ID>INV-2026-0001</cbc:ID></Invoice>" as u8*)) return 18;
  if (!containsBytes(pdf.data, pdf.len, " re f\n" as u8*)) return 19; // vector QR rects
  if (!containsBytes(pdf.data, pdf.len, "%%EOF" as u8*)) return 20;

  // Verify startxref points exactly to "xref\n"
  let sxPos = findBytes(pdf.data, pdf.len, "startxref\n" as u8*);
  if (sxPos < 0) return 21;
  let numPos = sxPos + 10;
  let xrefOff: isize = 0;
  while (numPos < pdf.len) {
    let ch = byteAt(pdf.data, numPos) as i32;
    if (ch < 48 || ch > 57) break;
    xrefOff = xrefOff * 10 + ((ch - 48) as isize);
    numPos += 1;
  }
  if (xrefOff <= 0 || xrefOff + 5 > pdf.len) return 22;
  if (
    byteAt(pdf.data, xrefOff) != 120u8 || // 'x'
    byteAt(pdf.data, xrefOff + 1) != 114u8 || // 'r'
    byteAt(pdf.data, xrefOff + 2) != 101u8 || // 'e'
    byteAt(pdf.data, xrefOff + 3) != 102u8 || // 'f'
    byteAt(pdf.data, xrefOff + 4) != 10u8 // '\n'
  ) return 23;

  // Verify object 1 offset from xref actually points to "1 0 obj\n"
  let obj1Entry = findBytes(pdf.data, pdf.len, "65535 f \n" as u8*);
  if (obj1Entry < 0) return 24;
  let e1 = obj1Entry + 9;
  let o1Off: isize = 0;
  for (let i: isize = 0; i < 10; i += 1) {
    o1Off = o1Off * 10 + (((byteAt(pdf.data, e1 + i) as i32) - 48) as isize);
  }
  if (o1Off <= 0 || o1Off + 7 > pdf.len) return 25;
  if (
    byteAt(pdf.data, o1Off) != 49u8 || // '1'
    byteAt(pdf.data, o1Off + 1) != 32u8 || // ' '
    byteAt(pdf.data, o1Off + 2) != 48u8 || // '0'
    byteAt(pdf.data, o1Off + 3) != 32u8 || // ' '
    byteAt(pdf.data, o1Off + 4) != 111u8 || // 'o'
    byteAt(pdf.data, o1Off + 5) != 98u8 || // 'b'
    byteAt(pdf.data, o1Off + 6) != 106u8 // 'j'
  ) return 26;

  return 0;
}
