// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Bayt al-Mal domain models (`@baytalmal/domain/models`).
// Reuses `@modelscript/std/core/money` and imports `DbRow`/`DbValue` from `@modelscript/std/db/value`
// so this module stays portable across WASM, C23, and elf-x64 without pulling dynamic `dl` externs.
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import {
  Currency,
  FxRate,
  JournalEntry,
  JournalLine,
  Money,
  convertMoney,
  currencyCode,
  currencyMinorUnits,
} from "@modelscript/std/core/money";
import { DbRow, DbValue } from "@modelscript/std/db/value";
import { JsonValue } from "@modelscript/std/json";
import { ByteBuffer, String } from "@modelscript/std/text";

export {
  Currency,
  FxRate,
  JournalEntry,
  JournalLine,
  Money,
  convertMoney,
  currencyCode,
  currencyMinorUnits,
} from "@modelscript/std/core/money";

@derive(Eq, Clone, Json, FromJson, Cbor, Schema, FromRow, Validate)
export struct Tenant {
  id: i64;
  @required
  @length(2, 80)
  name: String;
  @email
  @column("contact_email")
  contactEmail: String;
  @iban
  iban: String;
  @required
  @length(3, 3)
  @column("base_currency")
  baseCurrency: String;
  active: bool;
}

@derive(Eq, Clone, Json, FromJson, Cbor, Schema, FromRow, Validate)
export struct Account {
  id: i64;
  @column("tenant_id")
  tenantId: i64;
  @required
  @length(2, 16)
  code: String;
  @required
  @length(2, 80)
  name: String;
  @required
  @column("account_type")
  accountType: String;
  @required
  @length(3, 3)
  @column("currency_code")
  currencyCode: String;
  @min(0)
  @column("balance_minor")
  balanceMinor: i64;
}

@derive(Eq, Clone, Json, FromJson, Cbor, Schema, FromRow, Validate)
export struct InvoiceLine {
  id: i64;
  @column("invoice_id")
  invoiceId: i64;
  @required
  @length(2, 32)
  sku: String;
  @min(1)
  qty: i32;
  @min(0)
  @column("unit_price_minor")
  unitPriceMinor: i64;
  @min(0)
  @column("discount_minor")
  discountMinor: i64;
  @min(0)
  @column("tax_minor")
  taxMinor: i64;
  @required
  @length(3, 3)
  currency: String;

  grossMinor(): i64 {
    return (this.qty as i64) * this.unitPriceMinor;
  }

  netTotalMinor(): i64 {
    return this.grossMinor() - this.discountMinor + this.taxMinor;
  }
}

@derive(Eq, Clone, Json, FromJson, Cbor, Schema, FromRow, Validate)
export struct Invoice {
  id: i64;
  @column("tenant_id")
  tenantId: i64;
  @required
  @length(3, 40)
  @column("invoice_number")
  invoiceNumber: String;
  @required
  @length(2, 100)
  @column("customer_name")
  customerName: String;
  @email
  @column("customer_email")
  customerEmail: String;
  @required
  @length(3, 3)
  @column("currency_code")
  currencyCode: String;
  @min(0)
  @column("subtotal_minor")
  subtotalMinor: i64;
  @min(0)
  @column("tax_minor")
  taxMinor: i64;
  @min(0)
  @column("discount_minor")
  discountMinor: i64;
  @column("fx_residual_minor")
  fxResidualMinor: i64;
  @min(0)
  @column("total_minor")
  totalMinor: i64;
  @required
  status: String;
  note: String?;

  // Custom Eq override because `@derive(Eq)` does not yet narrow nullable `String?` fields.
  equals(other: Invoice): bool {
    if (this.id != other.id) return false;
    if (this.tenantId != other.tenantId) return false;
    if (!this.invoiceNumber.equals(other.invoiceNumber)) return false;
    if (!this.customerName.equals(other.customerName)) return false;
    if (!this.customerEmail.equals(other.customerEmail)) return false;
    if (!this.currencyCode.equals(other.currencyCode)) return false;
    if (this.subtotalMinor != other.subtotalMinor) return false;
    if (this.taxMinor != other.taxMinor) return false;
    if (this.discountMinor != other.discountMinor) return false;
    if (this.fxResidualMinor != other.fxResidualMinor) return false;
    if (this.totalMinor != other.totalMinor) return false;
    if (!this.status.equals(other.status)) return false;
    let a = this.note;
    let b = other.note;
    if (a == null && b == null) return true;
    if (a == null || b == null) return false;
    return a.equals(b);
  }
}

@derive(Eq, Clone, Json, FromJson, Cbor, Schema, FromRow, Validate)
export struct LedgerLine {
  id: i64;
  @column("voucher_id")
  voucherId: i64;
  @required
  @length(2, 16)
  @column("account_code")
  accountCode: String;
  @required
  @length(3, 3)
  @column("currency_code")
  currencyCode: String;
  @min(0)
  @column("debit_minor")
  debitMinor: i64;
  @min(0)
  @column("credit_minor")
  creditMinor: i64;
  memo: String?;

  // Custom Eq override because `@derive(Eq)` does not yet narrow nullable `String?` fields.
  equals(other: LedgerLine): bool {
    if (this.id != other.id) return false;
    if (this.voucherId != other.voucherId) return false;
    if (!this.accountCode.equals(other.accountCode)) return false;
    if (!this.currencyCode.equals(other.currencyCode)) return false;
    if (this.debitMinor != other.debitMinor) return false;
    if (this.creditMinor != other.creditMinor) return false;
    let a = this.memo;
    let b = other.memo;
    if (a == null && b == null) return true;
    if (a == null || b == null) return false;
    return a.equals(b);
  }
}

@derive(Eq, Clone, Json, FromJson, Cbor, Schema, FromRow, Validate)
export struct LedgerVoucher {
  id: i64;
  @column("tenant_id")
  tenantId: i64;
  @required
  @length(2, 40)
  reference: String;
  @required
  memo: String;
  @required
  @length(3, 3)
  @column("currency_code")
  currencyCode: String;
  @min(0)
  @column("debit_total_minor")
  debitTotalMinor: i64;
  @min(0)
  @column("credit_total_minor")
  creditTotalMinor: i64;
  posted: bool;
}

export function parseCurrencyCode(code: String): Currency throws Error {
  if (code.equals("SAR")) return Currency.SAR;
  if (code.equals("USD")) return Currency.USD;
  if (code.equals("EUR")) return Currency.EUR;
  if (code.equals("TRY")) return Currency.TRY;
  if (code.equals("SYP")) return Currency.SYP;
  if (code.equals("JOD")) return Currency.JOD;
  if (code.equals("AED")) return Currency.AED;
  throw Error.withMessage(ErrorKind.InvalidInput, 0, "domain: unsupported ISO-4217 currency code");
}

export function moneyFromMinor(minorUnits: i64, code: String): Money throws Error {
  let cur = parseCurrencyCode(code);
  return Money.new(minorUnits, cur);
}

// Build a balanced double-entry `JournalEntry` for an invoice including subtotal, tax,
// discount, and signed FX rounding residual (`fxResidualMinor = settledAr - exactNet`).
// - When `fxResidualMinor > 0`: AR receives extra minor units, credited to FX rounding gain.
// - When `fxResidualMinor < 0`: AR is reduced by `-fxResidualMinor`, debited to FX rounding loss.
export function buildInvoiceJournal(
  inv: Invoice,
  arAccount: String,
  revenueAccount: String,
  taxAccount: String,
  discountAccount: String,
  fxRoundingAccount: String
): JournalEntry throws Error {
  let cur = parseCurrencyCode(inv.currencyCode);
  let zero = Money.zero(cur);
  let netPayable = inv.subtotalMinor + inv.taxMinor - inv.discountMinor;
  if (netPayable < (0 as i64)) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, "domain: invoice net payable cannot be negative");
  }
  let arMinor = netPayable + inv.fxResidualMinor;
  if (arMinor < (0 as i64)) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, "domain: invoice receivable after FX rounding cannot be negative");
  }

  let entry = new JournalEntry(inv.invoiceNumber);
  entry.addLine(arAccount, Money.new(arMinor, cur), zero);
  if (inv.discountMinor > (0 as i64)) {
    entry.addLine(discountAccount, Money.new(inv.discountMinor, cur), zero);
  }
  if (inv.fxResidualMinor < (0 as i64)) {
    entry.addLine(fxRoundingAccount, Money.new(-inv.fxResidualMinor, cur), zero);
  }
  entry.addLine(revenueAccount, zero, Money.new(inv.subtotalMinor, cur));
  if (inv.taxMinor > (0 as i64)) {
    entry.addLine(taxAccount, zero, Money.new(inv.taxMinor, cur));
  }
  if (inv.fxResidualMinor > (0 as i64)) {
    entry.addLine(fxRoundingAccount, zero, Money.new(inv.fxResidualMinor, cur));
  }

  let balanced = entry.validateBalanced();
  if (!balanced) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, "domain: generated invoice journal is unbalanced");
  }
  return entry;
}
