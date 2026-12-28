// SPDX-License-Identifier: AGPL-3.0-or-later
// Exact integer multi-currency money, FX conversion (banker's rounding), and double-entry journal (`@modelscript/std/core/money`).
// Zero floating-point arithmetic anywhere in this module.
import { Error, ErrorKind } from "./error";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";

export enum Currency {
  SAR = 0,
  USD = 1,
  EUR = 2,
  TRY = 3,
  SYP = 4,
  JOD = 5,
  AED = 6,
}

const CURRENCY_COUNT: isize = 7;

export function currencyCode(c: Currency): String {
  switch (c) {
    Currency.SAR => { return String.fromCString("SAR" as usize); }
    Currency.USD => { return String.fromCString("USD" as usize); }
    Currency.EUR => { return String.fromCString("EUR" as usize); }
    Currency.TRY => { return String.fromCString("TRY" as usize); }
    Currency.SYP => { return String.fromCString("SYP" as usize); }
    Currency.JOD => { return String.fromCString("JOD" as usize); }
    Currency.AED => { return String.fromCString("AED" as usize); }
  }
  return String.fromCString("???" as usize);
}

// ISO-4217 minor unit exponent (`JOD` = 3 fils per dinar, all others = 2).
export function currencyMinorUnits(c: Currency): i32 {
  if (c == Currency.JOD) return 3;
  return 2;
}

function currencyIndex(c: Currency): isize {
  return c as isize;
}

function pow10I64(exp: i32): i64 {
  let result: i64 = 1;
  for (let i: i32 = 0; i < exp; i += 1) {
    result = result * (10 as i64);
  }
  return result;
}

function pow10U64(exp: i32): u64 {
  let result: u64 = 1 as u64;
  for (let i: i32 = 0; i < exp; i += 1) {
    result = result * (10 as u64);
  }
  return result;
}

function checkedAddExactI64(a: i64, b: i64): i64 throws Error {
  let sum = a + b;
  if ((b > 0 && sum < a) || (b < 0 && sum > a)) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: integer overflow" as usize));
  }
  return sum;
}

function checkedSubExactI64(a: i64, b: i64): i64 throws Error {
  let diff = a - b;
  if ((b < 0 && diff < a) || (b > 0 && diff > a)) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: integer overflow" as usize));
  }
  return diff;
}

function checkedMulExactI64(a: i64, b: i64): i64 throws Error {
  if (a == 0 || b == 0) return 0;
  let minVal: i64 = (-9223372036854775807 as i64) - (1 as i64);
  if ((a == -1 && b == minVal) || (b == -1 && a == minVal)) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: integer overflow" as usize));
  }
  let prod = a * b;
  if (prod / b != a) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: integer overflow" as usize));
  }
  return prod;
}

function appendPaddedMinor(buf: StringBuffer, value: u64, digits: i32): void {
  let divisor: u64 = pow10U64(digits - 1);
  let rem = value;
  for (let i: i32 = 0; i < digits; i += 1) {
    let d = rem / divisor;
    buf.appendByte(48 + (d as i32));
    rem = rem % divisor;
    if (divisor > (1 as u64)) {
      divisor = divisor / (10 as u64);
    }
  }
}

export struct Money {
  minorUnits: i64;
  currency: Currency;

  new(minorUnits: i64, currency: Currency): Money {
    return Money { minorUnits: minorUnits, currency: currency };
  }

  static zero(currency: Currency): Money {
    return Money.new(0, currency);
  }

  static fromMajorMinor(major: i64, minor: i64, currency: Currency): Money throws Error {
    let scale = pow10I64(currencyMinorUnits(currency));
    let absMinor = minor if minor >= 0 else -minor;
    if (absMinor >= scale) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("money: minor units out of range" as usize));
    }
    if ((major > 0 && minor < 0) || (major < 0 && minor < 0)) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("money: negative minor units with non-zero major" as usize));
    }
    let scaledMajor = checkedMulExactI64(major, scale);
    let total = checkedAddExactI64(scaledMajor, -absMinor) if major < 0 else checkedAddExactI64(scaledMajor, minor);
    return Money.new(total, currency);
  }

  add(other: Money): Money throws Error {
    if (this.currency != other.currency) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("money: currency mismatch in add" as usize));
    }
    return Money.new(checkedAddExactI64(this.minorUnits, other.minorUnits), this.currency);
  }

  sub(other: Money): Money throws Error {
    if (this.currency != other.currency) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("money: currency mismatch in sub" as usize));
    }
    return Money.new(checkedSubExactI64(this.minorUnits, other.minorUnits), this.currency);
  }

  mulInt(factor: i64): Money {
    return Money.new(this.minorUnits * factor, this.currency);
  }

  neg(): Money {
    return Money.new(-this.minorUnits, this.currency);
  }

  isZero(): bool {
    return this.minorUnits == 0;
  }

  equalsMoney(other: Money): bool {
    return this.currency == other.currency && this.minorUnits == other.minorUnits;
  }

  format(): String {
    let decimals = currencyMinorUnits(this.currency);
    let scale = pow10U64(decimals);
    let buf = new StringBuffer(32);
    let mag: u64 = this.minorUnits as u64;
    if (this.minorUnits < 0) {
      buf.appendByte(45); // '-'
      mag = (0 as u64) - (this.minorUnits as u64);
    }
    let majorPart = mag / scale;
    let minorPart = mag % scale;
    buf.buffer.writeDecimalU64(majorPart);
    buf.appendByte(46); // '.'
    appendPaddedMinor(buf, minorPart, decimals);
    buf.appendByte(32); // ' '
    buf.append(currencyCode(this.currency));
    return buf.toString();
  }
}

// Exact rational foreign-exchange rate `to = from * (numerator / denominator)`.
export struct FxRate {
  fromCurrency: Currency;
  toCurrency: Currency;
  numerator: i64;
  denominator: i64;

  new(fromCurrency: Currency, toCurrency: Currency, numerator: i64, denominator: i64): FxRate {
    return FxRate { fromCurrency: fromCurrency, toCurrency: toCurrency, numerator: numerator, denominator: denominator };
  }
}

// Exact 128-bit unsigned arithmetic for overflow-free banker's rounding (`round-half-to-even`).
struct U128 {
  hi: u64;
  lo: u64;
}

struct U128DivResult {
  qHi: u64;
  qLo: u64;
  rHi: u64;
  rLo: u64;
}

function mulU64To128(a: u64, b: u64): U128 {
  let mask32: u64 = 0xFFFFFFFF as u64;
  let aLo = a & mask32;
  let aHi = a >> (32 as u64);
  let bLo = b & mask32;
  let bHi = b >> (32 as u64);

  let p0 = aLo * bLo;
  let p1 = aLo * bHi;
  let p2 = aHi * bLo;
  let p3 = aHi * bHi;

  let mid = (p0 >> (32 as u64)) + (p1 & mask32) + (p2 & mask32);
  let lo = (p0 & mask32) | (mid << (32 as u64));
  let hi = p3 + (p1 >> (32 as u64)) + (p2 >> (32 as u64)) + (mid >> (32 as u64));
  return U128 { hi: hi, lo: lo };
}

function mulU128ByU64Checked(x: U128, k: u64): U128 throws Error {
  let low = mulU64To128(x.lo, k);
  let high = mulU64To128(x.hi, k);
  if (high.hi != (0 as u64)) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: FX conversion overflow" as usize));
  }
  let newHi = high.lo + low.hi;
  if (newHi < high.lo) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: FX conversion overflow" as usize));
  }
  return U128 { hi: newHi, lo: low.lo };
}

function u128Gte(aHi: u64, aLo: u64, bHi: u64, bLo: u64): bool {
  return aHi > bHi || (aHi == bHi && aLo >= bLo);
}

function u128Gt(aHi: u64, aLo: u64, bHi: u64, bLo: u64): bool {
  return aHi > bHi || (aHi == bHi && aLo > bLo);
}

function u128Sub(aHi: u64, aLo: u64, bHi: u64, bLo: u64): U128 {
  let borrow: u64 = (1 as u64) if aLo < bLo else (0 as u64);
  return U128 { hi: aHi - bHi - borrow, lo: aLo - bLo };
}

function u128DivMod(num: U128, den: U128): U128DivResult {
  let qHi: u64 = 0 as u64;
  let qLo: u64 = 0 as u64;
  let rHi: u64 = 0 as u64;
  let rLo: u64 = 0 as u64;
  for (let i: i32 = 127; i >= 0; i -= 1) {
    let bit: u64 = ((num.hi >> ((i - 64) as u64)) & (1 as u64)) if i >= 64 else ((num.lo >> (i as u64)) & (1 as u64));
    let nextHi = (rHi << (1 as u64)) | (rLo >> (63 as u64));
    let nextLo = (rLo << (1 as u64)) | bit;
    rHi = nextHi;
    rLo = nextLo;
    if (u128Gte(rHi, rLo, den.hi, den.lo)) {
      let diff = u128Sub(rHi, rLo, den.hi, den.lo);
      rHi = diff.hi;
      rLo = diff.lo;
      if (i >= 64) {
        qHi = qHi | ((1 as u64) << ((i - 64) as u64));
      } else {
        qLo = qLo | ((1 as u64) << (i as u64));
      }
    }
  }
  return U128DivResult { qHi: qHi, qLo: qLo, rHi: rHi, rLo: rLo };
}

// Converts `amount` using exact rational `rate` with ISO-4217 minor-unit scaling
// and symmetric banker's rounding (round-half-to-even).
export function convertMoney(amount: Money, rate: FxRate): Money throws Error {
  if (amount.currency != rate.fromCurrency) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("money: FX source currency mismatch" as usize));
  }
  if (rate.denominator <= 0) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("money: FX rate denominator must be positive" as usize));
  }
  if (rate.numerator < 0) {
    throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("money: FX rate numerator must be non-negative" as usize));
  }

  let fromUnits = currencyMinorUnits(rate.fromCurrency);
  let toUnits = currencyMinorUnits(rate.toCurrency);
  let numScale: u64 = pow10U64(toUnits - fromUnits) if toUnits > fromUnits else (1 as u64);
  let denScale: u64 = pow10U64(fromUnits - toUnits) if fromUnits > toUnits else (1 as u64);

  let neg = amount.minorUnits < 0;
  let absAmt: u64 = ((0 as u64) - (amount.minorUnits as u64)) if neg else (amount.minorUnits as u64);
  let absNum: u64 = rate.numerator as u64;
  let absDen: u64 = rate.denominator as u64;

  let prodBase = mulU64To128(absAmt, absNum);
  let prod = mulU128ByU64Checked(prodBase, numScale);
  let den = mulU64To128(absDen, denScale);

  let dm = u128DivMod(prod, den);
  let remComp = u128Sub(den.hi, den.lo, dm.rHi, dm.rLo);
  let qHi = dm.qHi;
  let qLo = dm.qLo;

  let gtHalf = u128Gt(dm.rHi, dm.rLo, remComp.hi, remComp.lo);
  let exactHalf = dm.rHi == remComp.hi && dm.rLo == remComp.lo;
  let isOdd = (qLo & (1 as u64)) == (1 as u64);
  if (gtHalf || (exactHalf && isOdd)) {
    qLo = qLo + (1 as u64);
    if (qLo == (0 as u64)) {
      qHi = qHi + (1 as u64);
    }
  }

  if (qHi != (0 as u64)) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: converted amount overflows i64" as usize));
  }

  let maxPos: u64 = 9223372036854775807 as u64;
  let maxNegMag: u64 = 9223372036854775808 as u64;
  if (neg) {
    if (qLo > maxNegMag) {
      throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: converted amount underflows i64" as usize));
    }
    if (qLo == maxNegMag) {
      return Money.new((-9223372036854775807 as i64) - (1 as i64), rate.toCurrency);
    }
    return Money.new(-(qLo as i64), rate.toCurrency);
  }
  if (qLo > maxPos) {
    throw Error.withMessage(ErrorKind.OutOfBounds, 0, String.fromCString("money: converted amount overflows i64" as usize));
  }
  return Money.new(qLo as i64, rate.toCurrency);
}

// Single debit/credit posting inside a double-entry `JournalEntry`.
export struct JournalLine {
  account: String;
  debit: Money;
  credit: Money;

  new(account: String, debit: Money, credit: Money): JournalLine {
    return JournalLine { account: account, debit: debit, credit: credit };
  }
}

export class JournalEntry {
  memo: String;
  lines: Vector<JournalLine>;

  constructor(memo: String) {
    this.memo = memo;
    this.lines = new Vector<JournalLine>(4);
  }

  addLine(account: String, debit: Money, credit: Money): void {
    this.lines.push(JournalLine.new(account, debit, credit));
  }

  // Enforces `sum(debits) == sum(credits)` independently for every currency.
  // Throws `ErrorKind.InvalidInput` for negative debit/credit amounts and `ErrorKind.OutOfBounds` on overflow.
  validateBalanced(): bool throws Error {
    let net = new Vector<i64>(CURRENCY_COUNT);
    for (let c: isize = 0; c < CURRENCY_COUNT; c += 1) {
      net.push(0);
    }
    for (let i: isize = 0; i < this.lines.len; i += 1) {
      let line = this.lines.get(i);
      if (line.debit.minorUnits < 0 || line.credit.minorUnits < 0) {
        throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("journal: debit and credit must be non-negative" as usize));
      }
      let dIdx = currencyIndex(line.debit.currency);
      net.set(dIdx, checkedAddExactI64(net.get(dIdx), line.debit.minorUnits));
      let cIdx = currencyIndex(line.credit.currency);
      net.set(cIdx, checkedSubExactI64(net.get(cIdx), line.credit.minorUnits));
    }
    for (let c: isize = 0; c < CURRENCY_COUNT; c += 1) {
      if (net.get(c) != 0) return false;
    }
    return true;
  }
}
