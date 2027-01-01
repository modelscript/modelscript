// SPDX-License-Identifier: AGPL-3.0-or-later
// Batch 2 Track 2A tests: `@derive(FromRow)` (with `@column`) and `@derive(Validate)`
// (`@required`, `@nonEmpty`, `@min`, `@max`, `@length`, `@email`, `@iban`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error } from "@modelscript/std/core/error";
import { DbRow, DbValue } from "@modelscript/std/db/value";
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";

@derive(FromRow)
struct AccountRow {
  id: i64;
  @column("full_name")
  fullName: String;
  @column("nick_name")
  nickName: String?;
  active: bool;
  score: f64;
}

@derive(Validate)
struct SignupForm {
  @required
  name: String;
  @length(3, 12)
  handle: String;
  @min(18)
  @max(120)
  age: i32;
  @email
  email: String;
  @iban
  iban: String;
}

@derive(FromRow, Validate)
struct MemberRecord {
  id: i64;
  @nonEmpty
  @column("display_name")
  displayName: String;
  @email
  email: String;
}

export function test_derive_from_row(): i32 {
  arenaInit(8);
  let cols = new Vector<String>(5);
  cols.push("id");
  cols.push("full_name");
  cols.push("nick_name");
  cols.push("active");
  cols.push("score");

  let vals = new Vector<DbValue>(5);
  vals.push(DbValue.Int(101 as i64));
  vals.push(DbValue.Text("Amina"));
  vals.push(DbValue.Null);
  vals.push(DbValue.Bool(true));
  vals.push(DbValue.Float(9.5));

  let row = new DbRow(cols, vals);
  let acc: AccountRow;
  try {
    acc = AccountRow.fromRow(row);
  } catch (_e) {
    return 1;
  }
  if (acc.id != (101 as i64)) return 2;
  if (!acc.fullName.equals("Amina")) return 3;
  if (acc.nickName != null) return 4;
  if (!acc.active) return 5;
  if (acc.score != 9.5) return 6;
  return 0;
}

export function test_derive_validate(): i32 {
  arenaInit(8);
  let okForm = SignupForm {
    name: "Zayd",
    handle: "zayd_01",
    age: 30,
    email: "zayd@example.org",
    iban: "GB82WEST12345698765432",
  };
  let okErrs = okForm.validate();
  if (okErrs.len != 0) return 1;

  let badForm = SignupForm {
    name: "",
    handle: "ab",
    age: 12,
    email: "not-an-email",
    iban: "GB00WEST12345698765432",
  };
  let badErrs = badForm.validate();
  if (badErrs.len != 5) return 2;
  if (!badErrs.get(0).equals("name: required")) return 3;
  if (!badErrs.get(1).equals("handle: length 3..12")) return 4;
  if (!badErrs.get(2).equals("age: min 18")) return 5;
  if (!badErrs.get(3).equals("email: invalid email")) return 6;
  if (!badErrs.get(4).equals("iban: invalid iban")) return 7;

  let oldForm = SignupForm {
    name: "Salma",
    handle: "salma",
    age: 150,
    email: "salma@example.org",
    iban: "GB82WEST12345698765432",
  };
  let oldErrs = oldForm.validate();
  if (oldErrs.len != 1) return 8;
  if (!oldErrs.get(0).equals("age: max 120")) return 9;
  return 0;
}

export function test_derive_combined(): i32 {
  arenaInit(8);
  let cols = new Vector<String>(3);
  cols.push("id");
  cols.push("display_name");
  cols.push("email");

  let vals = new Vector<DbValue>(3);
  vals.push(DbValue.Int(7 as i64));
  vals.push(DbValue.Text("Tariq"));
  vals.push(DbValue.Text("tariq@example.com"));

  let row = new DbRow(cols, vals);
  let rec: MemberRecord;
  try {
    rec = MemberRecord.fromRow(row);
  } catch (_e) {
    return 1;
  }
  if (rec.id != (7 as i64)) return 2;
  if (!rec.displayName.equals("Tariq")) return 3;
  if (rec.validate().len != 0) return 4;
  return 0;
}

export function main(): i32 {
  let r1 = test_derive_from_row();
  if (r1 != 0) return r1;
  let r2 = test_derive_validate();
  if (r2 != 0) return 10 + r2;
  let r3 = test_derive_combined();
  if (r3 != 0) return 20 + r3;
  return 0;
}
