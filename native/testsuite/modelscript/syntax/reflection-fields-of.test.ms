// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 3 test: compile-time struct reflection via `fieldsOf<T>()`.
// Relies on `check/builtins.ms` registering `fieldsOf` (reserved ID -196) and
// `passes/monomorph.ms` unrolling `for (f in fieldsOf<T>())` with `f.name` and `f.get(obj)`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer, String } from "@modelscript/std/text";

struct Point {
  x: i32;
  y: i32;
}

struct User {
  name: String;
  age: i32;
  active: bool;
}

function appendJsonValue(buf: ByteBuffer, val: i32): void {
  buf.writeDecimalI32(val);
}

function appendJsonValue(buf: ByteBuffer, val: bool): void {
  if (val) {
    buf.writeString("true" as u8*);
  } else {
    buf.writeString("false" as u8*);
  }
}

function appendJsonValue(buf: ByteBuffer, val: String): void {
  buf.writeByte('"' as i32);
  buf.writeView(val);
  buf.writeByte('"' as i32);
}

function toJson<T>(obj: T): String {
  let buf = new ByteBuffer(64);
  buf.writeByte('{' as i32);
  let first = true;
  for (f in fieldsOf<T>()) {
    if (!first) {
      buf.writeByte(',' as i32);
    }
    first = false;
    buf.writeByte('"' as i32);
    buf.writeView(f.name);
    buf.writeByte('"' as i32);
    buf.writeByte(':' as i32);
    appendJsonValue(buf, f.get(obj));
  }
  buf.writeByte('}' as i32);
  return buf.toView();
}

export function test_reflection_to_json(): i32 {
  arenaInit(16);

  let p = Point { x: 10, y: 25 };
  let pJson = toJson<Point>(p);
  if (!pJson.equals("{\"x\":10,\"y\":25}")) return 1;

  let u = User { name: "Ada", age: 36, active: true };
  let uJson = toJson<User>(u);
  if (!uJson.equals("{\"name\":\"Ada\",\"age\":36,\"active\":true}")) return 2;

  return 0;
}
