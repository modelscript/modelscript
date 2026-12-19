// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S7A promoted Stage-0 features test suite.
import { String } from "@modelscript/std/text/string";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";

enum Color { Red = 1, Green = 2, Blue = 3 }

struct Holder {
  label: String;
  count: i32;
}

struct PairBox<A, B> {
  first: A;
  second: B;
}

struct Wrap<T> {
  value: T;
  get(): T { return this.value; }
}

struct IntSlice {
  data: i32*;
  len: i32;
}

class Greeter {
  base: i32;
  constructor(base: i32) { this.base = base; }
  add(x: i32, y: i32 = 10): i32 {
    return this.base + x + y;
  }
}

function greetStr(s: String): String {
  if (s == "hi") return "hello";
  return s;
}

function takeCStrLen(p: u8*): i32 {
  let n: i32 = 0;
  while (p[n] != 0u8) n += 1;
  return n;
}

function addDefaults(a: i32, b: i32 = 5, c: i32 = 20): i32 {
  return a + b + c;
}

function defaultStr(s: String = "fallback"): String {
  return s;
}

function test_strings_and_exports(): i32 {
  // Re-export alias `String` -> `StringView` + literal coercion
  let s: String = "hello";
  if (s != "hello" || "hello" != s) return 1;
  if (s == "world") return 2;
  s = "world";
  if (s != "world" || s.len != 5) return 3;

  // Function arg & return coercion
  let r1 = greetStr("hi");
  if (r1 != "hello") return 4;
  let r2 = greetStr("bye");
  if (r2 != "bye") return 5;

  // Struct field coercion
  let h = Holder { label: "item", count: 3 };
  if (h.label != "item") return 6;

  // Ternary coercion
  let t1: String = s if false else "alt";
  let t2: String = "alt" if false else s;
  if (t1 != "alt" || t2 != "world") return 7;

  // C-string casts & u8* params still work!
  let rawAddr = "abc" as usize;
  let rawPtr = "abcd" as u8*;
  if (rawAddr == 0 || takeCStrLen(rawPtr) != 4 || takeCStrLen("xy" as u8*) != 2) return 8;
  return 0;
}

function test_switch_and_match(): i32 {
  // Grouped cases + default
  let g = 0;
  switch (2) {
    case 1:
    case 2:
      g = 10;
      break;
    case 3:
      g = 30;
      break;
    default:
      g = 99;
      break;
  }
  if (g != 10) return 1;

  // Grouped empty-body case fallthrough (matching msc switch semantics)
  let ft = 0;
  switch (1) {
    case 1:
    case 2:
      ft += 10;
      break;
    case 3:
      ft += 100;
      break;
  }
  if (ft != 10) return 2;

  // Conditional break inside if skips rest of arm
  let cb = 0;
  let flag = true;
  switch (1) {
    case 1:
      cb += 2;
      if (flag) break;
      cb += 50;
      break;
    case 2:
      cb += 100;
      break;
  }
  if (cb != 2) return 3;

  // Nested switch (unique _swN temps)
  let ns = 0;
  switch (2) {
    case 2:
      switch (3) {
        case 1:
          ns = 1;
          break;
        case 3:
          ns = 33;
          break;
      }
      ns += 2;
      break;
    default:
      ns = -1;
      break;
  }
  if (ns != 35) return 4;

  // Switch inside loop: break exits switch (NOT outer loop!), continue continues loop
  let sum = 0;
  for (let i = 0; i < 5; i += 1) {
    switch (i) {
      case 1:
        sum += 10;
        break;
      case 2:
        continue;
      case 4:
        sum += 40;
        break;
      default:
        sum += i;
        break;
    }
    sum += 1;
  }
  // i=0: 0+1=1, i=1: 10+1=11, i=2: continue (0), i=3: 3+1=4, i=4: 40+1=41 -> 57
  if (sum != 57) return 5;

  // Switch expression (int & OR-patterns & wildcard)
  let x = 3;
  let m1 = switch (x) {
    1 => 10,
    2 | 3 => 20,
    _ => 99,
  };
  if (m1 != 20) return 6;

  // Switch on enum
  let c: i32 = Color.Blue;
  let m2 = switch (c) {
    Color.Red => 100,
    Color.Green => 200,
    Color.Blue => 300,
    _ => -1,
  };
  if (m2 != 300) return 7;

  // Switch statement (pattern arms)
  let ms = 0;
  switch (Color.Green) {
    Color.Red => { ms = 1; }
    Color.Green => { ms = 2; }
    _ => { ms = 9; }
  }
  if (ms != 2) return 8;
  return 0;
}

class OptNode {
  val: i32;
  next: OptNode?;
  constructor(val: i32, next: OptNode?) { this.val = val; this.next = next; }
  read(): i32 { return this.val; }
}

function test_coalesce_and_optchain(): i32 {
  let n2 = new OptNode(22, null);
  let n1 = new OptNode(11, n2);
  let noneN: OptNode? = null;
  if ((noneN ?? n1).val != 11) return 1;
  if ((noneN?.val ?? 99) != 99) return 2;
  if ((n1?.next?.read() ?? 0) != 22) return 3;
  if ((n2?.next?.read() ?? 77) != 77) return 4;
  return 0;
}

function test_generics_vec_and_map(): i32 {
  // Nested generic mangling
  let w: Wrap<PairBox<i32, i32>> = Wrap<PairBox<i32, i32>> {
    value: PairBox<i32, i32> { first: 7, second: 13 },
  };
  let pb = w.get();
  if (pb.first + pb.second != 20) return 1;

  // Vector<i32>
  let v = new Vector<i32>(4);
  v.push(10);
  v.push(20);
  v.push(30);
  if (v.len != 3) return 2;
  if (v.get(0) != 10 || v.get(1) != 20 || v.get(2) != 30) return 3;
  v.set(1, 25);
  if (v.get(1) != 25) return 4;
  if (!v.contains(30) || v.contains(99)) return 5;
  let popped = v.pop();
  if (popped != 30 || v.len != 2) return 6;

  // HashMap<i32, i32>
  let mi = new HashMap<i32, i32>(8);
  mi.put(1, 100);
  mi.put(2, 200);
  mi.put(3, 300);
  if (mi.len != 3) return 7;
  if (mi.getOr(2, -1) != 200 || mi.getOr(99, -1) != -1) return 8;
  if (!mi.contains(1)) return 9;
  mi.remove(1);
  if (mi.contains(1) || mi.len != 2) return 10;

  // HashMap<String, i32>
  let ms = new HashMap<String, i32>(8);
  ms.put("alpha", 11);
  ms.put("beta", 22);
  if (ms.getOr("alpha", 0) != 11 || ms.getOr("beta", 0) != 22 || ms.getOr("gamma", -5) != -5) return 11;
  return 0;
}

function test_template_strings(): i32 {
  let plain: String = `plain`;
  if (plain != "plain") return 1;

  let name: String = "ms";
  let n: i32 = 42;
  let big: i64 = 100000 as i64;
  let u: u32 = 7 as u32;
  let ok: bool = true;
  let cstr: u8* = "ok" as u8*;

  let s1: String = `hi ${name} n=${n} b=${ok}`;
  if (s1 != "hi ms n=42 b=true") return 2;

  let s2: String = `big=${big} u=${u} c=${cstr}`;
  if (s2 != "big=100000 u=7 c=ok") return 3;

  // Nested template string
  let s3: String = `outer(${`inner=${n}`})`;
  if (s3 != "outer(inner=42)") return 4;
  return 0;
}

function test_for_in_and_defaults(): i32 {
  // Exclusive range `0..5`
  let s1 = 0;
  for (i in 0..5) { s1 += i; }
  if (s1 != 10) return 1;

  // Inclusive range `1..=5`
  let s2 = 0;
  for (i in 1..=5) { s2 += i; }
  if (s2 != 15) return 2;

  // Vector<i32> for..in
  let v = new Vector<i32>(4);
  v.push(3); v.push(4); v.push(5);
  let sv = 0;
  for (x in v) { sv += x; }
  if (sv != 12) return 3;

  // StringView for..in (bytes)
  let str: String = "ABC";
  let sb = 0;
  for (ch in str) { sb += ch as i32; }
  if (sb != 65 + 66 + 67) return 4;

  // Custom indexable struct
  let buf = alloc(12) as i32*;
  buf[0] = 2; buf[1] = 4; buf[2] = 6;
  let custom = IntSlice { data: buf, len: 3 };
  let sc = 0;
  for (e in custom) { sc += e; }
  if (sc != 12) return 5;

  // Default parameters on functions & methods
  if (addDefaults(1) != 26) return 6;
  if (addDefaults(1, 2) != 23) return 7;
  if (addDefaults(1, 2, 3) != 6) return 8;
  if (defaultStr() != "fallback" || defaultStr("custom") != "custom") return 9;
  let gr = new Greeter(100);
  if (gr.add(5, 10) != 115 || gr.add(5, 2) != 107) return 10;
  return 0;
}

let gErrLog: i32 = 0;

function mayFail(fail: bool): i32 throws i32 {
  try {
    if (fail) {
      gErrLog = gErrLog * 10 + 2;
      throw 99;
    }
    return 42;
  } finally {
    gErrLog = gErrLog * 10 + 1;
  }
  return 0;
}

function propImplicit(fail: bool): i32 throws i32 {
  try {
    let v = mayFail(fail) catch (e) {
      gErrLog = gErrLog * 10 + 4;
      throw e;
    };
    return v + 1;
  } finally {
    gErrLog = gErrLog * 10 + 3;
  }
  return 0;
}

function test_throws_and_errdefer(): i32 {
  // Normal path: only `defer` runs (1, then 3 -> 13), `errdefer` skipped!
  gErrLog = 0;
  let ok = propImplicit(false) catch -1;
  if (ok != 43 || gErrLog != 13) return 1;

  // Error path: mayFail runs errdefer(2) + defer(1) -> 21, propImplicit runs errdefer(4) + defer(3) -> 2143
  gErrLog = 0;
  let err = propImplicit(true) catch -1;
  if (err != -1 || gErrLog != 2143) return 2;
  return 0;
}

export function test_s7a_all(): i32 {
  let r = test_strings_and_exports();
  if (r != 0) return 100 + r;
  r = test_switch_and_match();
  if (r != 0) return 200 + r;
  r = test_coalesce_and_optchain();
  if (r != 0) return 300 + r;
  r = test_generics_vec_and_map();
  if (r != 0) return 400 + r;
  r = test_template_strings();
  if (r != 0) return 500 + r;
  r = test_for_in_and_defaults();
  if (r != 0) return 600 + r;
  r = test_throws_and_errdefer();
  if (r != 0) return 700 + r;
  return 0;
}
