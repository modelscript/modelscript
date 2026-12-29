// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2 tests: compile-time `@derive(Eq, Clone, Json, Schema)` macro pass on structs and classes.
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer, String } from "@modelscript/std/text";
import { Vector } from "@modelscript/std/coll/vector";

@derive(Eq, Clone, Json, Schema)
struct InvoiceLine {
  sku: String;
  qty: i32;
  priceCents: i64;
  taxable: bool;
}

@derive(Eq, Clone, Json, Schema)
struct EmptyMarker {}

@derive(Schema)
struct TaxSpec {
  rate: f64;
  note: String?;
  codes: Vector<i32>;
}

@derive(Schema)
struct CustomSchema {
  id: i32;

  static jsonSchema(): String {
    return "{\"type\":\"object\",\"x-custom\":true}";
  }
}

@derive(Eq, Clone, Json, Schema)
class BaseEntry {
  accountId: i32;

  constructor(accountId: i32) {
    this.accountId = accountId;
  }
}

@derive(Eq, Clone, Json, Schema)
class LedgerEntry extends BaseEntry {
  memo: String;
  amountCents: i64;

  constructor(accountId: i32, memo: String, amountCents: i64) {
    super(accountId);
    this.memo = memo;
    this.amountCents = amountCents;
  }
}

export function test_derive_invoice_line(): i32 {
  arenaInit(16);

  let a = InvoiceLine { sku: "DINAR-1", qty: 3, priceCents: 12500 as i64, taxable: true };
  let b = InvoiceLine { sku: "DINAR-1", qty: 3, priceCents: 12500 as i64, taxable: true };
  let c = InvoiceLine { sku: "DINAR-2", qty: 1, priceCents: 5000 as i64, taxable: false };

  // Eq
  if (!a.equals(b)) return 1;
  if (!(a == b)) return 2;
  if (a.equals(c)) return 3;
  if (!(a != c)) return 4;

  // Clone (independent value copy)
  let d = a.clone();
  if (!d.equals(a)) return 5;
  d.qty = 9;
  if (a.qty != 3) return 6;
  if (d.equals(a)) return 7;

  // Json
  let j = a.toJson();
  if (!j.equals("{\"sku\":\"DINAR-1\",\"qty\":3,\"priceCents\":12500,\"taxable\":true}")) return 8;

  // Schema
  let s = InvoiceLine.jsonSchema();
  let expSchema = "{\"type\":\"object\",\"properties\":{\"sku\":{\"type\":\"string\"},\"qty\":{\"type\":\"integer\"},\"priceCents\":{\"type\":\"integer\"},\"taxable\":{\"type\":\"boolean\"}},\"required\":[\"sku\",\"qty\",\"priceCents\",\"taxable\"]}";
  if (!s.equals(expSchema)) return 9;

  return 0;
}

export function test_derive_schema_edge_cases(): i32 {
  arenaInit(16);

  // Empty struct
  let e1 = EmptyMarker {};
  let e2 = EmptyMarker {};
  if (!e1.equals(e2)) return 1;
  let ec = e1.clone();
  if (!ec.equals(e1)) return 2;
  if (!e1.toJson().equals("{}")) return 3;
  if (!EmptyMarker.jsonSchema().equals("{\"type\":\"object\",\"properties\":{},\"required\":[]}")) return 4;

  // Float, optional (omitted from required), Vector<i32>
  let taxSchema = TaxSpec.jsonSchema();
  let expTax = "{\"type\":\"object\",\"properties\":{\"rate\":{\"type\":\"number\"},\"note\":{\"type\":\"string\"},\"codes\":{\"type\":\"array\",\"items\":{\"type\":\"integer\"}}},\"required\":[\"rate\",\"codes\"]}";
  if (!taxSchema.equals(expTax)) return 5;

  // Custom static jsonSchema() override preserved
  if (!CustomSchema.jsonSchema().equals("{\"type\":\"object\",\"x-custom\":true}")) return 6;

  // Class inheritance
  let l1 = new LedgerEntry(42, "tithe", 1000 as i64);
  let l2 = l1.clone();
  if (!l1.equals(l2)) return 7;
  if (!l1.toJson().equals("{\"accountId\":42,\"memo\":\"tithe\",\"amountCents\":1000}")) return 8;
  let expLedger = "{\"type\":\"object\",\"properties\":{\"accountId\":{\"type\":\"integer\"},\"memo\":{\"type\":\"string\"},\"amountCents\":{\"type\":\"integer\"}},\"required\":[\"accountId\",\"memo\",\"amountCents\"]}";
  if (!LedgerEntry.jsonSchema().equals(expLedger)) return 9;

  return 0;
}

export function main(): i32 {
  let r1 = test_derive_invoice_line();
  if (r1 != 0) return r1;
  let r2 = test_derive_schema_edge_cases();
  if (r2 != 0) return 100 + r2;
  return 0;
}
