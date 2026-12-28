// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 4 verification: @modelscript/std/db (query builder + FFI graceful absence) and @modelscript/std/core/money.
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import {
  InsertBuilder,
  SelectBuilder,
  SqliteDatabase,
  SqliteValue,
  UpdateBuilder,
  loadSqliteFfi,
  sqliteIsAvailable,
} from "../src/db/index";
import {
  Currency,
  FxRate,
  JournalEntry,
  Money,
  convertMoney,
  currencyCode,
  currencyMinorUnits,
} from "../src/core/money";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
}

export function test_query_builder_select_parameterized(): i32 {
  arenaInit(16);

  let q1 = new SelectBuilder(s("accounts" as u8*))
    .select(s("id" as u8*))
    .select(s("name" as u8*))
    .whereEq(s("currency" as u8*), SqliteValue.Text(s("USD" as u8*)))
    .whereGt(s("balance" as u8*), SqliteValue.Int(1000))
    .orderBy(s("balance" as u8*), true)
    .limit(10)
    .offset(20)
    .build();

  let expectedSql = s("SELECT id, name FROM accounts WHERE currency = ? AND balance > ? ORDER BY balance DESC LIMIT ? OFFSET ?" as u8*);
  if (assertTrue(q1.sql.equals(expectedSql)) != 0) return 1;
  if (assertEqual(q1.params.len, 4 as isize) != 0) return 2;

  switch (q1.params.get(0)) {
    SqliteValue.Text(t) => { if (assertTrue(t.equals(s("USD" as u8*))) != 0) return 3; }
    _ => { return 4; }
  }
  switch (q1.params.get(1)) {
    SqliteValue.Int(v) => { if (assertEqual(v, 1000 as i64) != 0) return 5; }
    _ => { return 6; }
  }
  switch (q1.params.get(2)) {
    SqliteValue.Int(v) => { if (assertEqual(v, 10 as i64) != 0) return 7; }
    _ => { return 8; }
  }
  switch (q1.params.get(3)) {
    SqliteValue.Int(v) => { if (assertEqual(v, 20 as i64) != 0) return 9; }
    _ => { return 10; }
  }

  // Default SELECT * with ASC ordering and SQL injection attempt stays parameterized.
  let injection = s("' OR '1'='1" as u8*);
  let q2 = new SelectBuilder(s("users" as u8*))
    .whereEq(s("email" as u8*), SqliteValue.Text(injection))
    .orderBy(s("id" as u8*))
    .build();
  if (assertTrue(q2.sql.equals(s("SELECT * FROM users WHERE email = ? ORDER BY id ASC" as u8*))) != 0) return 11;
  if (assertFalse(q2.sql.contains(injection)) != 0) return 12;
  if (assertEqual(q2.params.len, 1 as isize) != 0) return 13;
  return 0;
}

export function test_query_builder_insert_and_update(): i32 {
  arenaInit(16);

  let ins = new InsertBuilder(s("ledger" as u8*))
    .value(s("account" as u8*), SqliteValue.Text(s("cash" as u8*)))
    .value(s("amount" as u8*), SqliteValue.Int(5000))
    .value(s("rate" as u8*), SqliteValue.Float(3.75))
    .value(s("note" as u8*), SqliteValue.Null)
    .build();
  if (assertTrue(ins.sql.equals(s("INSERT INTO ledger (account, amount, rate, note) VALUES (?, ?, ?, ?)" as u8*))) != 0) return 1;
  if (assertEqual(ins.params.len, 4 as isize) != 0) return 2;
  switch (ins.params.get(2)) {
    SqliteValue.Float(f) => { if (assertTrue(f == 3.75) != 0) return 3; }
    _ => { return 4; }
  }
  switch (ins.params.get(3)) {
    SqliteValue.Null => {}
    _ => { return 5; }
  }

  let upd = new UpdateBuilder(s("ledger" as u8*))
    .set(s("amount" as u8*), SqliteValue.Int(7500))
    .set(s("note" as u8*), SqliteValue.Text(s("adjusted" as u8*)))
    .whereEq(s("id" as u8*), SqliteValue.Int(42))
    .whereGt(s("version" as u8*), SqliteValue.Int(1))
    .build();
  if (assertTrue(upd.sql.equals(s("UPDATE ledger SET amount = ?, note = ? WHERE id = ? AND version > ?" as u8*))) != 0) return 6;
  if (assertEqual(upd.params.len, 4 as isize) != 0) return 7;
  return 0;
}

export function test_sqlite_ffi_graceful_when_absent(): i32 {
  arenaInit(16);

  // On backends without dlopen bridge / libsqlite3, loading fails cleanly with Unsupported Error.
  if (!sqliteIsAvailable()) {
    let errKind: i32 = -1;
    let _ffi = loadSqliteFfi() catch (e) {
      errKind = e.kind;
    };
    if (assertEqual(errKind, ErrorKind.Unsupported as i32) != 0) return 1;

    let openKind: i32 = -1;
    let _db = SqliteDatabase.openMemory() catch (e) {
      openKind = e.kind;
    };
    if (assertEqual(openKind, ErrorKind.Unsupported as i32) != 0) return 2;
  }
  return 0;
}

export function test_money_arithmetic_formatting_and_mismatch(): i32 {
  arenaInit(16);

  if (assertEqual(currencyMinorUnits(Currency.USD), 2) != 0) return 1;
  if (assertEqual(currencyMinorUnits(Currency.SAR), 2) != 0) return 2;
  if (assertEqual(currencyMinorUnits(Currency.JOD), 3) != 0) return 3;
  if (assertTrue(currencyCode(Currency.EUR).equals(s("EUR" as u8*))) != 0) return 4;
  if (assertTrue(currencyCode(Currency.TRY).equals(s("TRY" as u8*))) != 0) return 5;
  if (assertTrue(currencyCode(Currency.SYP).equals(s("SYP" as u8*))) != 0) return 6;
  if (assertTrue(currencyCode(Currency.AED).equals(s("AED" as u8*))) != 0) return 7;

  let a = Money.fromMajorMinor(12, 34, Currency.USD) catch Money.zero(Currency.USD);
  let b = Money.fromMajorMinor(0, 70, Currency.USD) catch Money.zero(Currency.USD);
  let sum = a.add(b) catch Money.zero(Currency.USD);
  if (assertEqual(sum.minorUnits, 1304 as i64) != 0) return 8;
  if (assertTrue(sum.format().equals(s("13.04 USD" as u8*))) != 0) return 9;

  let diff = a.sub(b) catch Money.zero(Currency.USD);
  if (assertEqual(diff.minorUnits, 1164 as i64) != 0) return 10;
  if (assertTrue(diff.format().equals(s("11.64 USD" as u8*))) != 0) return 11;

  let negSmall = Money.new(-5, Currency.USD);
  if (assertTrue(negSmall.format().equals(s("-0.05 USD" as u8*))) != 0) return 12;

  let jod = Money.fromMajorMinor(1, 234, Currency.JOD) catch Money.zero(Currency.JOD);
  if (assertTrue(jod.format().equals(s("1.234 JOD" as u8*))) != 0) return 13;

  let jodNeg = Money.new(-5, Currency.JOD);
  if (assertTrue(jodNeg.format().equals(s("-0.005 JOD" as u8*))) != 0) return 14;

  let doubled = a.mulInt(2);
  if (assertEqual(doubled.minorUnits, 2468 as i64) != 0) return 15;
  if (assertTrue(a.neg().equalsMoney(Money.new(-1234, Currency.USD))) != 0) return 16;
  if (assertTrue(Money.zero(Currency.SAR).isZero()) != 0) return 17;

  // Currency mismatch must throw Error on add and sub.
  let eur = Money.fromMajorMinor(1, 0, Currency.EUR) catch Money.zero(Currency.EUR);
  let addErrKind: i32 = -1;
  let _badAdd = a.add(eur) catch (e) {
    addErrKind = e.kind;
  };
  if (assertEqual(addErrKind, ErrorKind.InvalidInput as i32) != 0) return 18;

  let subErrKind: i32 = -1;
  let _badSub = a.sub(eur) catch (e) {
    subErrKind = e.kind;
  };
  if (assertEqual(subErrKind, ErrorKind.InvalidInput as i32) != 0) return 19;
  if (assertFalse(a.equalsMoney(Money.new(1234, Currency.EUR))) != 0) return 20;

  // Negative major with positive minor units means negative total magnitude.
  let negMaj = Money.fromMajorMinor(-10, 50, Currency.SAR) catch Money.zero(Currency.SAR);
  if (assertEqual(negMaj.minorUnits, -1050 as i64) != 0) return 21;
  if (assertTrue(negMaj.format().equals(s("-10.50 SAR" as u8*))) != 0) return 22;
  return 0;
}

export function test_fx_rate_bankers_rounding(): i32 {
  arenaInit(16);

  let half = FxRate.new(Currency.USD, Currency.USD, 1, 2);
  // Exact half-to-even cases:
  // 1/2 = 0.5 -> 0 (even)
  let r1 = convertMoney(Money.new(1, Currency.USD), half) catch Money.new(-999, Currency.USD);
  if (assertEqual(r1.minorUnits, 0 as i64) != 0) return 1;
  // 3/2 = 1.5 -> 2 (even)
  let r2 = convertMoney(Money.new(3, Currency.USD), half) catch Money.new(-999, Currency.USD);
  if (assertEqual(r2.minorUnits, 2 as i64) != 0) return 2;
  // 5/2 = 2.5 -> 2 (even)
  let r3 = convertMoney(Money.new(5, Currency.USD), half) catch Money.new(-999, Currency.USD);
  if (assertEqual(r3.minorUnits, 2 as i64) != 0) return 3;
  // 7/2 = 3.5 -> 4 (even)
  let r4 = convertMoney(Money.new(7, Currency.USD), half) catch Money.new(-999, Currency.USD);
  if (assertEqual(r4.minorUnits, 4 as i64) != 0) return 4;
  // Symmetric negative half-to-even: -3/2 -> -2, -5/2 -> -2
  let r5 = convertMoney(Money.new(-3, Currency.USD), half) catch Money.new(-999, Currency.USD);
  if (assertEqual(r5.minorUnits, -2 as i64) != 0) return 5;
  let r6 = convertMoney(Money.new(-5, Currency.USD), half) catch Money.new(-999, Currency.USD);
  if (assertEqual(r6.minorUnits, -2 as i64) != 0) return 6;

  // Cross minor-unit conversion: USD (2 decimals) -> JOD (3 decimals)
  let usdToJod = FxRate.new(Currency.USD, Currency.JOD, 71, 100);
  let jodOut = convertMoney(Money.new(100, Currency.USD), usdToJod) catch Money.zero(Currency.JOD);
  if (assertEqual(jodOut.minorUnits, 710 as i64) != 0) return 7;
  if (assertTrue(jodOut.format().equals(s("0.710 JOD" as u8*))) != 0) return 8;

  // JOD (3 decimals) -> USD (2 decimals) with exact half-to-even rounding:
  let jodToUsd = FxRate.new(Currency.JOD, Currency.USD, 1, 1);
  // 1.005 JOD -> 1.00 USD (even)
  let u1 = convertMoney(Money.new(1005, Currency.JOD), jodToUsd) catch Money.zero(Currency.USD);
  if (assertEqual(u1.minorUnits, 100 as i64) != 0) return 9;
  // 1.015 JOD -> 1.02 USD (even)
  let u2 = convertMoney(Money.new(1015, Currency.JOD), jodToUsd) catch Money.zero(Currency.USD);
  if (assertEqual(u2.minorUnits, 102 as i64) != 0) return 10;

  // Invalid denominator and currency mismatch throw Error.
  let badDenErr: i32 = -1;
  let _b1 = convertMoney(Money.new(100, Currency.USD), FxRate.new(Currency.USD, Currency.EUR, 1, 0)) catch (e) {
    badDenErr = e.kind;
  };
  if (assertEqual(badDenErr, ErrorKind.InvalidInput as i32) != 0) return 11;

  let mismatchErr: i32 = -1;
  let _b2 = convertMoney(Money.new(100, Currency.SAR), FxRate.new(Currency.USD, Currency.EUR, 1, 1)) catch (e) {
    mismatchErr = e.kind;
  };
  if (assertEqual(mismatchErr, ErrorKind.InvalidInput as i32) != 0) return 12;
  return 0;
}

export function test_journal_entry_multi_currency_balance(): i32 {
  arenaInit(16);

  // Balanced multi-currency journal entry (USD + SAR + JOD).
  let balanced = new JournalEntry(s("FX desk settlement" as u8*));
  balanced.addLine(s("cash_usd" as u8*), Money.new(10000, Currency.USD), Money.zero(Currency.USD));
  balanced.addLine(s("fx_clear_usd" as u8*), Money.zero(Currency.USD), Money.new(10000, Currency.USD));
  balanced.addLine(s("fx_clear_sar" as u8*), Money.new(37500, Currency.SAR), Money.zero(Currency.SAR));
  balanced.addLine(s("cash_sar" as u8*), Money.zero(Currency.SAR), Money.new(37500, Currency.SAR));
  balanced.addLine(s("fee_jod" as u8*), Money.new(1250, Currency.JOD), Money.zero(Currency.JOD));
  balanced.addLine(s("cash_jod" as u8*), Money.zero(Currency.JOD), Money.new(1250, Currency.JOD));

  let isBal = balanced.validateBalanced() catch false;
  if (assertTrue(isBal) != 0) return 1;

  // Unbalanced in one currency must fail even if another currency balances.
  let unbalanced = new JournalEntry(s("Missing SAR penny" as u8*));
  unbalanced.addLine(s("cash_usd" as u8*), Money.new(5000, Currency.USD), Money.zero(Currency.USD));
  unbalanced.addLine(s("rev_usd" as u8*), Money.zero(Currency.USD), Money.new(5000, Currency.USD));
  unbalanced.addLine(s("cash_sar" as u8*), Money.new(1000, Currency.SAR), Money.zero(Currency.SAR));
  unbalanced.addLine(s("rev_sar" as u8*), Money.zero(Currency.SAR), Money.new(999, Currency.SAR));

  let isUnbal = unbalanced.validateBalanced() catch true;
  if (assertFalse(isUnbal) != 0) return 2;

  // Negative debit must throw InvalidInput.
  let bad = new JournalEntry(s("Invalid negative line" as u8*));
  bad.addLine(s("cash_usd" as u8*), Money.new(-100, Currency.USD), Money.zero(Currency.USD));
  let negErr: i32 = -1;
  let _r = bad.validateBalanced() catch (e) {
    negErr = e.kind;
  };
  if (assertEqual(negErr, ErrorKind.InvalidInput as i32) != 0) return 3;
  return 0;
}
