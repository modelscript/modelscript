// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --debug
// Track S10D tests: Error cause chaining (`withCause`, `hasCause`, `causeError`/`getCause`, `causeChain`)
// and lightweight `--debug` error trace frames (`msErrorTraceCount`, `msErrorTraceFramePtr`, `msErrorTraceFrameLen`).
import { arenaInit } from "@modelscript/std/mem/arena";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { StringView } from "@modelscript/std/text/string-view";

struct BigClobber {
  a: i64;
  b: i64;
  c: i64;
  d: i64;
}

function clobberShadowStack(): BigClobber {
  return BigClobber { a: 0x11111111i64, b: 0x22222222i64, c: 0x33333333i64, d: 0x44444444i64 };
}

function traceFrameView(idx: i32): StringView {
  let ptr = msErrorTraceFramePtr(idx);
  let len = msErrorTraceFrameLen(idx);
  return StringView.new(ptr, len as isize);
}

export function test_error_defaults_no_cause(): i32 {
  arenaInit(16);
  let e0 = Error.new(ErrorKind.NotFound, 44);
  if (e0.hasCause()) return 1;
  if (e0.causeError() != null) return 2;
  if (e0.getCause() != null) return 3;
  if (!e0.causeChain().equals("not found")) return 4;

  let e1 = Error.withMessage(ErrorKind.InvalidInput, 7, "bad config");
  if (e1.hasCause()) return 5;
  if (e1.causeError() != null) return 6;
  if (!e1.causeChain().equals("bad config")) return 7;
  return 0;
}

export function test_error_cause_chain_multilevel(): i32 {
  arenaInit(16);
  let root = Error.new(ErrorKind.NotFound, 44);
  let mid = Error.withCause(ErrorKind.InvalidInput, 12, "parse failed", root);
  let top = Error.withCause(ErrorKind.Other, 99, "startup aborted", mid);

  // Backwards-compatible equality compares kind & code only.
  if (!mid.equals(Error.new(ErrorKind.InvalidInput, 12))) return 1;
  if (mid.equals(Error.new(ErrorKind.InvalidInput, 13))) return 2;

  if (!top.hasCause()) return 3;
  if (!top.causeChain().equals("startup aborted <- parse failed <- not found")) return 4;

  // Walk cause chain via both `causeError()` and `getCause()`, clobbering shadow stack in between.
  let c1 = top.causeError();
  let _cl1 = clobberShadowStack();
  if (_cl1.a == 0i64) return 99;
  if (c1 == null) return 5;
  if (c1.kind != ErrorKind.InvalidInput || c1.code != 12) return 6;
  if (!c1.describe().equals("parse failed")) return 7;
  if (!c1.hasCause()) return 8;

  let c2 = c1.getCause();
  let _cl2 = clobberShadowStack();
  if (_cl2.d == 0i64) return 98;
  if (c2 == null) return 9;
  if (c2.kind != ErrorKind.NotFound || c2.code != 44) return 10;
  if (c2.hasCause()) return 11;
  if (c2.causeError() != null) return 12;

  // Copy-by-value preserves full cause chain.
  let copyTop = top;
  if (!copyTop.causeChain().equals("startup aborted <- parse failed <- not found")) return 13;
  return 0;
}

function innerFail(): i32 throws Error {
  throw Error.withMessage(ErrorKind.PermissionDenied, 2, "denied reading file");
}

function middleWrap(): i32 throws Error {
  try {
    return innerFail();
  } catch (e) {
    throw Error.withCause(ErrorKind.InvalidInput, 10, "load config failed", e);
  }
}

function outerPropagate(): i32 throws Error {
  return middleWrap();
}

export function test_cause_preserved_across_throws_and_catch(): i32 {
  arenaInit(16);
  let ok = false;
  try {
    let _ = outerPropagate();
  } catch (e) {
    let _cl = clobberShadowStack();
    if (_cl.b == 0i64) return 99;
    if (e.kind != ErrorKind.InvalidInput || e.code != 10) return 1;
    if (!e.hasCause()) return 2;
    if (!e.causeChain().equals(StringView.fromCString("load config failed <- denied reading file" as usize))) return 3;
    let cause = e.causeError();
    if (cause == null) return 4;
    if (cause.kind != ErrorKind.PermissionDenied || cause.code != 2) return 5;
    if (!cause.describe().equals(StringView.fromCString("denied reading file" as usize))) return 6;
    ok = true;
  }
  if (!ok) return 7;
  return 0;
}

function throwSingle(): i32 throws Error {
  throw Error.withMessage(ErrorKind.Other, 1, "boom");
}

function traceLeaf(): i32 throws Error {
  throw Error.new(ErrorKind.TimedOut, 73);
}

function traceMid(): i32 throws Error {
  return traceLeaf();
}

function traceOuter(): i32 throws Error {
  return traceMid();
}

function traceDepth(n: i32): i32 throws Error {
  if (n <= 0) throw Error.new(ErrorKind.OutOfBounds, 1);
  return traceDepth(n - 1);
}

function throwReset(): i32 throws Error {
  throw Error.new(ErrorKind.InvalidInput, 5);
}

export function test_debug_error_trace_frames(): i32 {
  arenaInit(16);

  // 1. Single throw frame.
  let c1 = 0;
  try {
    let _ = throwSingle();
  } catch (e) {
    c1 = msErrorTraceCount();
    if (c1 != 1) return 1;
    if (!traceFrameView(0).equals("throwSingle")) return 2;
  }
  if (c1 != 1) return 3;

  // 2. Multi-level propagation: leaf -> mid -> outer.
  let c2 = 0;
  try {
    let _ = traceOuter();
  } catch (e) {
    c2 = msErrorTraceCount();
    if (c2 != 3) return 4;
    if (!traceFrameView(0).equals("traceLeaf")) return 5;
    if (!traceFrameView(1).equals("traceMid")) return 6;
    if (!traceFrameView(2).equals("traceOuter")) return 7;
  }
  if (c2 != 3) return 8;

  // 3. New throw resets the trace buffer cleanly.
  let c3 = 0;
  try {
    let _ = throwReset();
  } catch (e) {
    c3 = msErrorTraceCount();
    if (c3 != 1) return 9;
    if (!traceFrameView(0).equals("throwReset")) return 10;
  }
  if (c3 != 1) return 11;

  // 4. Out-of-bounds frame inspection is safe and returns 0.
  if (msErrorTraceFramePtr(-1) != (0 as usize)) return 12;
  if (msErrorTraceFrameLen(-1) != 0) return 13;
  if (msErrorTraceFramePtr(99) != (0 as usize)) return 14;
  if (msErrorTraceFrameLen(99) != 0) return 15;

  // 5. Direct throw inside `try { ... } catch` records enclosing function name.
  let c4 = 0;
  try {
    throw Error.new(ErrorKind.None, 0);
  } catch (e) {
    c4 = msErrorTraceCount();
    if (c4 != 1) return 16;
    if (!traceFrameView(0).equals("test_debug_error_trace_frames")) return 17;
  }
  if (c4 != 1) return 18;

  // 6. Deep propagation (> 16 frames) caps cleanly at 16 without trapping.
  let c5 = 0;
  try {
    let _ = traceDepth(25);
  } catch (e) {
    c5 = msErrorTraceCount();
    if (c5 != 16) return 19;
    if (!traceFrameView(0).equals("traceDepth")) return 20;
    if (!traceFrameView(15).equals("traceDepth")) return 21;
  }
  if (c5 != 16) return 22;

  return 0;
}
