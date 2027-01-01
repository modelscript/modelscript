// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 3A test suite for `@baytalmal/domain`:
//   - `@derive(Eq, Clone, Json, FromJson, Cbor, Schema, FromRow, Validate)` round-trips & validation
//   - Exact `Money` / `FxRate` arithmetic (banker's rounding) and balanced double-entry posting
//   - Pure contract invariants from `ledger-proof.ms`
//   - `JsonSchema` generation verification
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { CborKind, CborReader } from "@modelscript/std/data/cbor";
import { DbRow, DbValue } from "@modelscript/std/db/value";
import { JsonValue, parseJson } from "@modelscript/std/json";
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer, String } from "@modelscript/std/text";
import {
  doubleEntryConserved,
  fxRoundingResidual,
  invoiceNetPayable,
  ledgerTransferBalanced,
  lineNetAmount,
  totalCreditLeg,
  totalDebitLeg,
  verifyInvoiceDoubleEntry,
} from "./ledger-proof";
import {
  Account,
  Currency,
  FxRate,
  Invoice,
  InvoiceLine,
  LedgerLine,
  LedgerVoucher,
  Money,
  Tenant,
  buildInvoiceJournal,
  convertMoney,
  currencyCode,
  currencyMinorUnits,
} from "./models";

function parseTenantJson(raw: String): Tenant throws Error {
  return Tenant.fromJson(parseJson(raw));
}

function parseAccountJson(raw: String): Account throws Error {
  return Account.fromJson(parseJson(raw));
}

function parseInvoiceJson(raw: String): Invoice throws Error {
  return Invoice.fromJson(parseJson(raw));
}

function parseInvoiceLineJson(raw: String): InvoiceLine throws Error {
  return InvoiceLine.fromJson(parseJson(raw));
}

function decodeTenantCbor(t: Tenant): i32 throws Error {
  let buf = t.toCbor();
  let r = new CborReader(buf.data, buf.len);
  if (r.readMapLen() != 6u64) return 1;
  if (!r.readText().equals("id")) return 2;
  if (r.readI64() != t.id) return 3;
  if (!r.readText().equals("name")) return 4;
  if (!r.readText().equals(t.name)) return 5;
  if (!r.readText().equals("contactEmail")) return 6;
  if (!r.readText().equals(t.contactEmail)) return 7;
  if (!r.readText().equals("iban")) return 8;
  if (!r.readText().equals(t.iban)) return 9;
  if (!r.readText().equals("baseCurrency")) return 10;
  if (!r.readText().equals(t.baseCurrency)) return 11;
  if (!r.readText().equals("active")) return 12;
  if (r.readBool() != t.active) return 13;
  if (r.peekKind() != CborKind.Eof) return 14;
  return 0;
}

function decodeAccountCbor(a: Account): i32 throws Error {
  let buf = a.toCbor();
  let r = new CborReader(buf.data, buf.len);
  if (r.readMapLen() != 7u64) return 1;
  if (!r.readText().equals("id")) return 2;
  if (r.readI64() != a.id) return 3;
  if (!r.readText().equals("tenantId")) return 4;
  if (r.readI64() != a.tenantId) return 5;
  if (!r.readText().equals("code")) return 6;
  if (!r.readText().equals(a.code)) return 7;
  if (!r.readText().equals("name")) return 8;
  if (!r.readText().equals(a.name)) return 9;
  if (!r.readText().equals("accountType")) return 10;
  if (!r.readText().equals(a.accountType)) return 11;
  if (!r.readText().equals("currencyCode")) return 12;
  if (!r.readText().equals(a.currencyCode)) return 13;
  if (!r.readText().equals("balanceMinor")) return 14;
  if (r.readI64() != a.balanceMinor) return 15;
  if (r.peekKind() != CborKind.Eof) return 16;
  return 0;
}

export function test_tenant_derives(): i32 {
  arenaInit(16);

  let cols = new Vector<String>(6);
  cols.push("id");
  cols.push("name");
  cols.push("contact_email");
  cols.push("iban");
  cols.push("base_currency");
  cols.push("active");

  let vals = new Vector<DbValue>(6);
  vals.push(DbValue.Int(1 as i64));
  vals.push(DbValue.Text("Bait al-Mal Cooperative"));
  vals.push(DbValue.Text("ops@baytalmal.org"));
  vals.push(DbValue.Text("GB82WEST12345698765432"));
  vals.push(DbValue.Text("SAR"));
  vals.push(DbValue.Bool(true));

  let row = new DbRow(cols, vals);
  let t = Tenant.fromRow(row) catch Tenant {
    id: 0 as i64,
    name: "",
    contactEmail: "",
    iban: "",
    baseCurrency: "",
    active: false,
  };
  if (t.id != (1 as i64)) return 1;
  if (!t.name.equals("Bait al-Mal Cooperative")) return 2;
  if (!t.active) return 3;
  if (t.validate().len != 0) return 4;

  // JSON round-trip
  let tJson = t.toJson();
  let tBack = parseTenantJson(tJson) catch Tenant {
    id: -1 as i64,
    name: "",
    contactEmail: "",
    iban: "",
    baseCurrency: "",
    active: false,
  };
  if (!tBack.equals(t)) return 5;

  // Clone independence
  let tCopy = t.clone();
  tCopy.name = "Other";
  if (t.name.equals("Other")) return 6;

  // CBOR round-trip
  let cborRc = decodeTenantCbor(t) catch 99;
  if (cborRc != 0) return 10 + cborRc;

  // Validation errors on invalid Tenant
  let bad = Tenant {
    id: 2 as i64,
    name: "",
    contactEmail: "bad-email",
    iban: "GB00WEST12345698765432",
    baseCurrency: "SA",
    active: false,
  };
  let errs = bad.validate();
  if (errs.len != 5) return 30;
  if (!errs.get(0).equals("name: required")) return 31;
  if (!errs.get(1).equals("name: length 2..80")) return 32;
  if (!errs.get(2).equals("contactEmail: invalid email")) return 33;
  if (!errs.get(3).equals("iban: invalid iban")) return 34;
  if (!errs.get(4).equals("baseCurrency: length 3..3")) return 35;

  // Invalid JSON throws InvalidInput
  let threw = false;
  try {
    let _badT = parseTenantJson("{\"id\":1}");
  } catch (e) {
    threw = (e.kind == ErrorKind.InvalidInput);
  }
  if (!threw) return 36;

  return 0;
}

export function test_account_derives(): i32 {
  arenaInit(16);

  let cols = new Vector<String>(7);
  cols.push("id");
  cols.push("tenant_id");
  cols.push("code");
  cols.push("name");
  cols.push("account_type");
  cols.push("currency_code");
  cols.push("balance_minor");

  let vals = new Vector<DbValue>(7);
  vals.push(DbValue.Int(10 as i64));
  vals.push(DbValue.Int(1 as i64));
  vals.push(DbValue.Text("1100"));
  vals.push(DbValue.Text("Accounts Receivable"));
  vals.push(DbValue.Text("asset"));
  vals.push(DbValue.Text("SAR"));
  vals.push(DbValue.Int(250000 as i64));

  let acc = Account.fromRow(new DbRow(cols, vals)) catch Account {
    id: 0 as i64,
    tenantId: 0 as i64,
    code: "",
    name: "",
    accountType: "",
    currencyCode: "",
    balanceMinor: -1 as i64,
  };
  if (acc.id != (10 as i64) || acc.balanceMinor != (250000 as i64)) return 1;
  if (acc.validate().len != 0) return 2;

  let accBack = parseAccountJson(acc.toJson()) catch Account {
    id: -1 as i64,
    tenantId: 0 as i64,
    code: "",
    name: "",
    accountType: "",
    currencyCode: "",
    balanceMinor: 0 as i64,
  };
  if (!accBack.equals(acc)) return 3;

  let cborRc = decodeAccountCbor(acc) catch 99;
  if (cborRc != 0) return 10 + cborRc;

  let badAcc = Account {
    id: 11 as i64,
    tenantId: 1 as i64,
    code: "1",
    name: "X",
    accountType: "",
    currencyCode: "US",
    balanceMinor: -5 as i64,
  };
  let errs = badAcc.validate();
  if (errs.len != 5) return 30;
  if (!errs.get(0).equals("code: length 2..16")) return 31;
  if (!errs.get(1).equals("name: length 2..80")) return 32;
  if (!errs.get(2).equals("accountType: required")) return 33;
  if (!errs.get(3).equals("currencyCode: length 3..3")) return 34;
  if (!errs.get(4).equals("balanceMinor: min 0")) return 35;

  return 0;
}

export function test_invoice_derives(): i32 {
  arenaInit(16);

  // InvoiceLine FromRow, JSON, CBOR, Validate
  let lCols = new Vector<String>(8);
  lCols.push("id");
  lCols.push("invoice_id");
  lCols.push("sku");
  lCols.push("qty");
  lCols.push("unit_price_minor");
  lCols.push("discount_minor");
  lCols.push("tax_minor");
  lCols.push("currency");

  let lVals = new Vector<DbValue>(8);
  lVals.push(DbValue.Int(100 as i64));
  lVals.push(DbValue.Int(50 as i64));
  lVals.push(DbValue.Text("BOOK-001"));
  lVals.push(DbValue.Int(4 as i64));
  lVals.push(DbValue.Int(2500 as i64));
  lVals.push(DbValue.Int(500 as i64));
  lVals.push(DbValue.Int(1425 as i64));
  lVals.push(DbValue.Text("SAR"));

  let line = InvoiceLine.fromRow(new DbRow(lCols, lVals)) catch InvoiceLine {
    id: 0 as i64,
    invoiceId: 0 as i64,
    sku: "",
    qty: 0,
    unitPriceMinor: 0 as i64,
    discountMinor: 0 as i64,
    taxMinor: 0 as i64,
    currency: "",
  };
  if (line.grossMinor() != (10000 as i64)) return 1;
  if (line.netTotalMinor() != (10925 as i64)) return 2;
  if (line.validate().len != 0) return 3;

  let lineBack = parseInvoiceLineJson(line.toJson()) catch InvoiceLine {
    id: -1 as i64,
    invoiceId: 0 as i64,
    sku: "",
    qty: 0,
    unitPriceMinor: 0 as i64,
    discountMinor: 0 as i64,
    taxMinor: 0 as i64,
    currency: "",
  };
  if (!lineBack.equals(line)) return 4;

  let lineCbor = line.toCbor();
  let lr = new CborReader(lineCbor.data, lineCbor.len);
  let lMapLen = lr.readMapLen() catch 0u64;
  if (lMapLen != 8u64) return 5;

  // Invalid InvoiceLine
  let badLine = InvoiceLine {
    id: 101 as i64,
    invoiceId: 50 as i64,
    sku: "A",
    qty: 0,
    unitPriceMinor: -10 as i64,
    discountMinor: -1 as i64,
    taxMinor: -2 as i64,
    currency: "S",
  };
  let lErrs = badLine.validate();
  if (lErrs.len != 6) return 6;
  if (!lErrs.get(0).equals("sku: length 2..32")) return 7;
  if (!lErrs.get(1).equals("qty: min 1")) return 8;
  if (!lErrs.get(2).equals("unitPriceMinor: min 0")) return 9;
  if (!lErrs.get(3).equals("discountMinor: min 0")) return 10;
  if (!lErrs.get(4).equals("taxMinor: min 0")) return 11;
  if (!lErrs.get(5).equals("currency: length 3..3")) return 12;

  // Invoice with null optional note & FromRow
  let iCols = new Vector<String>(13);
  iCols.push("id");
  iCols.push("tenant_id");
  iCols.push("invoice_number");
  iCols.push("customer_name");
  iCols.push("customer_email");
  iCols.push("currency_code");
  iCols.push("subtotal_minor");
  iCols.push("tax_minor");
  iCols.push("discount_minor");
  iCols.push("fx_residual_minor");
  iCols.push("total_minor");
  iCols.push("status");
  iCols.push("note");

  let iVals = new Vector<DbValue>(13);
  iVals.push(DbValue.Int(50 as i64));
  iVals.push(DbValue.Int(1 as i64));
  iVals.push(DbValue.Text("INV-2026-0001"));
  iVals.push(DbValue.Text("Al-Noor Trading"));
  iVals.push(DbValue.Text("ap@alnoor.example"));
  iVals.push(DbValue.Text("SAR"));
  iVals.push(DbValue.Int(10000 as i64));
  iVals.push(DbValue.Int(1425 as i64));
  iVals.push(DbValue.Int(500 as i64));
  iVals.push(DbValue.Int(1 as i64));
  iVals.push(DbValue.Int(10926 as i64));
  iVals.push(DbValue.Text("posted"));
  iVals.push(DbValue.Null);

  let inv = Invoice.fromRow(new DbRow(iCols, iVals)) catch Invoice {
    id: 0 as i64,
    tenantId: 0 as i64,
    invoiceNumber: "",
    customerName: "",
    customerEmail: "",
    currencyCode: "",
    subtotalMinor: 0 as i64,
    taxMinor: 0 as i64,
    discountMinor: 0 as i64,
    fxResidualMinor: 0 as i64,
    totalMinor: 0 as i64,
    status: "",
    note: null,
  };
  if (inv.note != null) return 20;
  if (inv.validate().len != 0) return 21;

  let invBack = parseInvoiceJson(inv.toJson()) catch Invoice {
    id: -1 as i64,
    tenantId: 0 as i64,
    invoiceNumber: "",
    customerName: "",
    customerEmail: "",
    currencyCode: "",
    subtotalMinor: 0 as i64,
    taxMinor: 0 as i64,
    discountMinor: 0 as i64,
    fxResidualMinor: 0 as i64,
    totalMinor: 0 as i64,
    status: "",
    note: "err",
  };
  if (!invBack.equals(inv)) return 22;

  // Present optional note round-trip
  let invNote = inv.clone();
  invNote.note = "Net 30 days";
  let invNoteBack = parseInvoiceJson(invNote.toJson()) catch inv;
  if (!invNoteBack.equals(invNote)) return 23;
  if (invNoteBack.note == null) return 24;

  // Invalid Invoice
  let badInv = Invoice {
    id: 51 as i64,
    tenantId: 1 as i64,
    invoiceNumber: "I1",
    customerName: "",
    customerEmail: "nope",
    currencyCode: "USDD",
    subtotalMinor: -1 as i64,
    taxMinor: -1 as i64,
    discountMinor: -1 as i64,
    fxResidualMinor: 0 as i64,
    totalMinor: -1 as i64,
    status: "",
    note: null,
  };
  let invErrs = badInv.validate();
  if (invErrs.len != 10) return 25;

  // CBOR check on LedgerVoucher and LedgerLine
  let ll = LedgerLine {
    id: 1 as i64,
    voucherId: 9 as i64,
    accountCode: "1100",
    currencyCode: "SAR",
    debitMinor: 10926 as i64,
    creditMinor: 0 as i64,
    memo: "AR posting",
  };
  if (ll.validate().len != 0) return 26;
  let lv = LedgerVoucher {
    id: 9 as i64,
    tenantId: 1 as i64,
    reference: "JV-2026-001",
    memo: "Invoice INV-2026-0001",
    currencyCode: "SAR",
    debitTotalMinor: 11426 as i64,
    creditTotalMinor: 11426 as i64,
    posted: true,
  };
  if (lv.validate().len != 0) return 27;
  let lvBack = LedgerVoucher.fromJson(parseJson(lv.toJson()) catch JsonValue.Null) catch LedgerVoucher {
    id: 0 as i64,
    tenantId: 0 as i64,
    reference: "",
    memo: "",
    currencyCode: "",
    debitTotalMinor: 0 as i64,
    creditTotalMinor: 0 as i64,
    posted: false,
  };
  if (!lvBack.equals(lv)) return 28;

  return 0;
}

export function test_money_fx_and_journal(): i32 {
  arenaInit(16);

  if (currencyMinorUnits(Currency.SAR) != 2) return 1;
  if (currencyMinorUnits(Currency.JOD) != 3) return 2;
  if (!currencyCode(Currency.SAR).equals("SAR")) return 3;

  // Exact banker's rounding: 101 USD cents * (1 / 2) = 50.5 -> rounds to 50 (even)
  let usd101 = Money.new(101 as i64, Currency.USD);
  let halfRate = FxRate.new(Currency.USD, Currency.SAR, 1 as i64, 2 as i64);
  let sarEven = convertMoney(usd101, halfRate) catch Money.zero(Currency.SAR);
  if (sarEven.minorUnits != (50 as i64)) return 4;

  // 103 USD cents * (1 / 2) = 51.5 -> rounds to 52 (even)
  let usd103 = Money.new(103 as i64, Currency.USD);
  let sarUp = convertMoney(usd103, halfRate) catch Money.zero(Currency.SAR);
  if (sarUp.minorUnits != (52 as i64)) return 5;

  // Cross-unit conversion: 10.00 USD (1000 cents) -> JOD (3 minor units) at 709 / 1000 = 7.090 JOD (7090 fils)
  let usdTen = Money.new(1000 as i64, Currency.USD);
  let usdToJod = FxRate.new(Currency.USD, Currency.JOD, 709 as i64, 1000 as i64);
  let jodAmt = convertMoney(usdTen, usdToJod) catch Money.zero(Currency.JOD);
  if (jodAmt.minorUnits != (7090 as i64) || jodAmt.currency != Currency.JOD) return 6;

  // Double-entry invoice journal with POSITIVE FX rounding residual (+2 minor gain)
  let invGain = Invoice {
    id: 1 as i64,
    tenantId: 1 as i64,
    invoiceNumber: "INV-FX-GAIN",
    customerName: "Crescent Co",
    customerEmail: "finance@crescent.example",
    currencyCode: "SAR",
    subtotalMinor: 10000 as i64,
    taxMinor: 1500 as i64,
    discountMinor: 500 as i64,
    fxResidualMinor: 2 as i64,
    totalMinor: 11002 as i64,
    status: "posted",
    note: null,
  };
  let jGain = buildInvoiceJournal(invGain, "1100", "4000", "2100", "4100", "7900") catch new JournalEntry("err");
  if (jGain.lines.len != 5) return 7;
  let okGain = jGain.validateBalanced() catch false;
  if (!okGain) return 8;

  // Double-entry invoice journal with NEGATIVE FX rounding residual (-3 minor loss)
  let invLoss = Invoice {
    id: 2 as i64,
    tenantId: 1 as i64,
    invoiceNumber: "INV-FX-LOSS",
    customerName: "Horizon LLC",
    customerEmail: "billing@horizon.example",
    currencyCode: "SAR",
    subtotalMinor: 10000 as i64,
    taxMinor: 1500 as i64,
    discountMinor: 500 as i64,
    fxResidualMinor: -3 as i64,
    totalMinor: 10997 as i64,
    status: "posted",
    note: "FX rounding loss",
  };
  let jLoss = buildInvoiceJournal(invLoss, "1100", "4000", "2100", "4100", "7900") catch new JournalEntry("err");
  if (jLoss.lines.len != 5) return 9;
  let okLoss = jLoss.validateBalanced() catch false;
  if (!okLoss) return 10;

  return 0;
}

export function test_ledger_proof_invariants(): i32 {
  if (invoiceNetPayable(10000 as i64, 1500 as i64, 500 as i64) != (11000 as i64)) return 1;
  if (lineNetAmount(10000 as i64, 500 as i64, 1425 as i64) != (10925 as i64)) return 2;
  if (fxRoundingResidual(11002 as i64, 11000 as i64) != (2 as i64)) return 3;
  if (fxRoundingResidual(10997 as i64, 11000 as i64) != (-3 as i64)) return 4;

  // Zero FX residual
  if (totalDebitLeg(10000 as i64, 1500 as i64, 500 as i64, 0 as i64) != (11500 as i64)) return 5;
  if (totalCreditLeg(10000 as i64, 1500 as i64, 500 as i64, 0 as i64) != (11500 as i64)) return 6;
  if (verifyInvoiceDoubleEntry(10000 as i64, 1500 as i64, 500 as i64, 0 as i64) != (0 as i64)) return 7;
  if (!doubleEntryConserved(10000 as i64, 1500 as i64, 500 as i64, 0 as i64)) return 8;

  // Positive FX residual (gain credited)
  if (totalDebitLeg(10000 as i64, 1500 as i64, 500 as i64, 2 as i64) != (11502 as i64)) return 9;
  if (totalCreditLeg(10000 as i64, 1500 as i64, 500 as i64, 2 as i64) != (11502 as i64)) return 10;
  if (verifyInvoiceDoubleEntry(10000 as i64, 1500 as i64, 500 as i64, 2 as i64) != (0 as i64)) return 11;
  if (!doubleEntryConserved(10000 as i64, 1500 as i64, 500 as i64, 2 as i64)) return 12;

  // Negative FX residual (loss debited)
  if (totalDebitLeg(10000 as i64, 1500 as i64, 500 as i64, -3 as i64) != (11500 as i64)) return 13;
  if (totalCreditLeg(10000 as i64, 1500 as i64, 500 as i64, -3 as i64) != (11500 as i64)) return 14;
  if (verifyInvoiceDoubleEntry(10000 as i64, 1500 as i64, 500 as i64, -3 as i64) != (0 as i64)) return 15;
  if (!doubleEntryConserved(10000 as i64, 1500 as i64, 500 as i64, -3 as i64)) return 16;

  // Transfer with fee conservation
  if (ledgerTransferBalanced(10050 as i64, 10000 as i64, 50 as i64) != (0 as i64)) return 17;

  return 0;
}

export function test_json_schema(): i32 {
  arenaInit(16);

  let tenantSchema = Tenant.jsonSchema();
  let expTenant = "{\"type\":\"object\",\"properties\":{\"id\":{\"type\":\"integer\"},\"name\":{\"type\":\"string\"},\"contactEmail\":{\"type\":\"string\"},\"iban\":{\"type\":\"string\"},\"baseCurrency\":{\"type\":\"string\"},\"active\":{\"type\":\"boolean\"}},\"required\":[\"id\",\"name\",\"contactEmail\",\"iban\",\"baseCurrency\",\"active\"]}";
  if (!tenantSchema.equals(expTenant)) return 1;

  let invSchema = Invoice.jsonSchema();
  // Ensure JSON Schema parses cleanly and omits optional `note` from `required`
  let parsed = parseJson(invSchema) catch JsonValue.Null;
  switch (parsed) {
    JsonValue.Object(obj) => {
      let tyVal = obj.get("type");
      if (tyVal == null) return 2;
      switch (tyVal) {
        JsonValue.Str(s) => {
          if (!s.equals("object")) return 3;
        }
        _ => return 4;
      }
      let reqVal = obj.get("required");
      if (reqVal == null) return 5;
      switch (reqVal) {
        JsonValue.Array(arr) => {
          if (arr.len != 12) return 6;
        }
        _ => return 7;
      }
    }
    _ => return 8;
  }

  let accSchema = Account.jsonSchema();
  let accParsed = parseJson(accSchema) catch JsonValue.Null;
  switch (accParsed) {
    JsonValue.Object(_) => {}
    _ => return 9;
  }

  return 0;
}

export function main(): i32 {
  let r1 = test_tenant_derives();
  if (r1 != 0) return r1;
  let r2 = test_account_derives();
  if (r2 != 0) return 100 + r2;
  let r3 = test_invoice_derives();
  if (r3 != 0) return 200 + r3;
  let r4 = test_money_fx_and_journal();
  if (r4 != 0) return 300 + r4;
  let r5 = test_ledger_proof_invariants();
  if (r5 != 0) return 400 + r5;
  let r6 = test_json_schema();
  if (r6 != 0) return 500 + r6;
  return 0;
}
