// SPDX-License-Identifier: AGPL-3.0-or-later
// Exercises all 5 stage0 upgrades under `--stage0` (`bootstrap.wasm`):
// 1. import aliases (`as`) and namespace imports (`* as`)
// 2. enum member access in expressions + negative enum values
// 3. implicit `alloc` prelude (no `import { alloc }` needed)
// 4. `throws` / `throw` / `try` / `catch`
// 5. single-parameter generics (`struct Box<T>`, `function id<T>`)
import { clamp as clampVal } from "@modelscript/std/core/num";
import * as math from "@modelscript/std/core/math";

enum Kind { None = 0, Alpha = 1, Gamma = 7, Neg = -2 }

class AutoAllocBox {
  v: i32;
  new(v: i32): AutoAllocBox { this.v = v; }
}

let gS0Destroyed: i32 = 0;
let gS0Dealloced: i32 = 0;

class S0Widget {
  x: i32;
  y: i32;
  constructor(x: i32, y: i32) {
    this.x = x;
    this.y = y;
  }
  @closes
  destructor() {
    gS0Destroyed += 1;
  }
  static magic(): i32 {
    return 77;
  }
}

extend S0Widget {
  sum(): i32 {
    return this.x + this.y;
  }
}

class S0PolicyAlloc {
  static allocate(bytes: usize): usize {
    return alloc(bytes);
  }
  static deallocate(ptr: usize): void {
    if (ptr != 0) gS0Dealloced += 1;
  }
}

interface S0Printable {
  code(): i32;
}

class S0Pair2<A, B> implements S0Printable {
  first: A;
  second: B;
  code(): i32 { return 5; }
}

let gS0DeferLog: i32 = 0;

function s0DeferHelper(): i32 {
  try {
    try {
      return 42;
    } finally {
      gS0DeferLog = gS0DeferLog * 2 + 1;
    }
  } finally {
    gS0DeferLog += 10;
  }
}

struct Pair1<T> {
  a: T;
  b: T;
  getA(): T { return this.a; }
}

function id<T>(x: T): T {
  return x;
}

function divSafe(a: i32, b: i32): i32 throws i32 {
  if (b == 0) throw -9;
  return a / b;
}

function divPlusOne(a: i32, b: i32): i32 throws i32 {
  let q = divSafe(a, b);
  return q + 1;
}

export function test_stage0_all_five_upgrades(): i32 {
  // 1. import alias + namespace import
  if (math.floor(3.9) != 3.0) return 1;
  // 2. enum member access in expressions & negative enum values
  let k: i32 = Kind.Gamma;
  if (Kind.Gamma != 7 || k != 7) return 2;
  if (Kind.Neg != -2) return 3;
  // 3. implicit alloc prelude (AutoAllocBox.new uses alloc without importing it)
  let box = AutoAllocBox.new(42);
  if (box.v != 42) return 4;
  // 4. throws / throw / catch
  let okV = divPlusOne(10, 2) catch -1;
  if (okV != 6) return 5;
  let errV = divPlusOne(10, 0) catch -1;
  if (errV != -1) return 6;
  let caught = 0;
  divSafe(1, 0) catch (e) { caught = e; };
  if (caught != -9) return 7;
  // 5. single-parameter generics
  if (id<i32>(19) != 19) return 8;
  let p: Pair1<i32> = Pair1<i32> { a: 5, b: 9 };
  if (p.getA() != 5 || p.b != 9) return 9;
  // 6. static methods, constructor/destructor, new/policy alloc
  if (S0Widget.magic() != 77) return 10;
  let w1 = new S0Widget(3, 4);
  if (w1.sum() != 7) return 11;
  gS0Destroyed = 0;
  gS0Dealloced = 0;
  let w2 = new S0Widget(10, 20);
  if (w2.x + w2.y != 30) return 12;
  w2.destructor();
  S0PolicyAlloc.deallocate(S0PolicyAlloc.allocate(16));
  if (gS0Destroyed != 1 || gS0Dealloced != 1) return 13;
  // 7. multi-param generics, interface/implements, defer (LIFO)
  let p2: S0Pair2<i32, i32> = S0Pair2<i32, i32> { first: 11, second: 22 };
  if (p2.first + p2.second != 33 || p2.code() != 5) return 14;
  gS0DeferLog = 0;
  if (s0DeferHelper() != 42) return 15;
  if (gS0DeferLog != 11) return 16;
  // 8. char literals
  if ('/' != 47 || '\n' != 10 || '\'' != 39) return 17;
  // 9. T?, null, ??, ?., and class extends
  if (test_stage0_nullable_and_extends() != 0) return 18;
  return 0;
}

let gS0BumpHits: i32 = 0;
let gS0EvalCount: i32 = 0;

class S0Node {
  val: i32;
  next: S0Node?;
  constructor(val: i32, next: S0Node?) {
    this.val = val;
    this.next = next;
  }
  getVal(): i32 {
    return this.val;
  }
  bump(): void {
    gS0BumpHits += this.val;
  }
}

class S0ExtWidget extends S0Widget {
  z: i32;
}

function maybeNode(n: S0Node?, retNull: bool): S0Node? {
  if (retNull) return null;
  return n;
}

function maybePtr(retNull: bool): i32*? {
  if (retNull) return null;
  return 4096 as i32*;
}

function nextOrNull(n: S0Node?, retNull: bool): S0Node? {
  gS0EvalCount += 1;
  if (retNull) return null;
  return n;
}

function acceptNullable(n: S0Node?): i32 {
  if (n == null) return -1;
  return n.val;
}

function test_stage0_nullable_and_extends(): i32 {
  let wn: S0Node? = null;
  let pn: i32*? = null;
  if (wn != null || !(wn == null) || !(null == wn)) return 101;
  if (pn != null || !(pn == null)) return 102;
  if (acceptNullable(null) != -1) return 103;

  let n2 = new S0Node(20, null);
  let n1 = new S0Node(10, n2);
  if (n1 == null || null == n1 || !(n1 != null) || !(null != n1)) return 104;
  if (acceptNullable(n1) != 10) return 105;

  let rNull = maybeNode(n1, true);
  let rSome = maybeNode(n1, false);
  if (rNull != null || rSome == null) return 106;

  let pNull = maybePtr(true);
  let pSome = maybePtr(false);
  if (pNull != null || pSome == null) return 107;

  // Ternary unifying ClassType and null in both orders
  let t1 = n1 if false else null;
  let t2 = null if true else n1;
  let t3 = n1 if true else null;
  let t4 = null if false else n1;
  if (t1 != null || t2 != null || t3 == null || t4 == null) return 108;

  // Null-coalescing on ident and arbitrary call (single eval)
  let c1 = wn ?? n1;
  let c2 = n2 ?? n1;
  if (c1.val != 10 || c2.val != 20) return 109;
  gS0EvalCount = 0;
  let c3 = nextOrNull(n1, true) ?? n2;
  let c4 = nextOrNull(n1, false) ?? n2;
  if (c3.val != 20 || c4.val != 10 || gS0EvalCount != 2) return 110;
  let c5 = wn ?? null ?? n2;
  if (c5.val != 20) return 111;

  // Optional chaining: field, method, void method, chained, and with ??
  if ((wn?.val ?? 99) != 99) return 112;
  if ((n1?.val ?? 99) != 10) return 113;
  if ((wn?.getVal() ?? 88) != 88) return 114;
  if ((n1?.getVal() ?? 88) != 10) return 115;
  if ((n1?.next?.val ?? 0) != 20) return 116;
  if ((n2?.next?.val ?? 77) != 77) return 117;

  gS0EvalCount = 0;
  if ((nextOrNull(n1, false)?.getVal() ?? 0) != 10 || gS0EvalCount != 1) return 118;
  if ((nextOrNull(n1, true)?.getVal() ?? 55) != 55 || gS0EvalCount != 2) return 119;

  gS0BumpHits = 0;
  wn?.bump();
  n1?.bump();
  n2?.bump();
  if (gS0BumpHits != 30) return 120;

  // class extends
  let ext: S0ExtWidget = S0ExtWidget { z: 3 };
  if (ext.z != 3) return 121;
  return 0;
}
