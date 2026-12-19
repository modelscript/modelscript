// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test (Track 16B): calling `throws Error` methods (returning `i32`, `void`,
// value `struct`, and `class`, including `@resource` classes and `TcpListener`) inside
// `try { ... } catch (e) { ... }` blocks.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { INVALID_DESCRIPTOR } from "@modelscript/std/sys/pal";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpListener } from "@modelscript/std/net/tcp";

struct Payload {
  a: i32;
  b: i32;
}

class BoxedItem {
  value: i32;

  constructor(v: i32) {
    this.value = v;
  }
}

class Worker {
  fail: bool;
  calls: i32;

  constructor(fail: bool) {
    this.fail = fail;
    this.calls = 0;
  }

  getNumber(): i32 throws Error {
    this.calls += 1;
    if (this.fail) throw Error.new(ErrorKind.InvalidInput as i32, 11);
    return 42;
  }

  doAction(): void throws Error {
    this.calls += 1;
    if (this.fail) throw Error.new(ErrorKind.PermissionDenied as i32, 22);
  }

  makePayload(): Payload throws Error {
    this.calls += 1;
    if (this.fail) throw Error.new(ErrorKind.NotFound as i32, 33);
    return Payload { a: 7, b: 9 };
  }

  makeBoxed(): BoxedItem throws Error {
    this.calls += 1;
    if (this.fail) throw Error.new(ErrorKind.OutOfBounds as i32, 44);
    return new BoxedItem(123);
  }
}

@resource
class FakeChannel {
  private fd: i32;
  private shouldFail: bool;

  constructor(fd: i32, shouldFail: bool) {
    this.fd = fd;
    this.shouldFail = shouldFail;
  }

  @closes("default")
  dispose(): void {
    this.fd = -1;
  }

  static open(shouldFail: bool): FakeChannel throws Error {
    if (shouldFail) throw Error.new(ErrorKind.ConnectionRefused as i32, 55);
    return new FakeChannel(5, false);
  }

  localPort(): i32 throws Error {
    if (this.shouldFail || this.fd < 0) throw Error.new(ErrorKind.InvalidDescriptor as i32, 66);
    return 8080;
  }

  ping(): void throws Error {
    if (this.shouldFail || this.fd < 0) throw Error.new(ErrorKind.BrokenPipe as i32, 77);
  }

  snapshot(): Payload throws Error {
    if (this.shouldFail || this.fd < 0) throw Error.new(ErrorKind.TimedOut as i32, 88);
    return Payload { a: this.fd, b: 8080 };
  }

  @closes
  close(): void throws Error {
    if (this.fd < 0) return;
    this.fd = -1;
  }
}

export function test_try_block_custom_class_methods(): i32 {
  // Non-throwing path: i32, void, struct, class
  let ok = new Worker(false);
  let gotNum = 0;
  let gotSum = 0;
  let gotBox = 0;
  let caughtOk = 0;
  try {
    let n = ok.getNumber();
    ok.doAction();
    let p = ok.makePayload();
    let b = ok.makeBoxed();
    gotNum = n;
    gotSum = p.a + p.b;
    gotBox = b.value;
  } catch (e) {
    caughtOk = e.code;
  }
  if (caughtOk != 0) return 1;
  if (gotNum != 42 || gotSum != 16 || gotBox != 123 || ok.calls != 4) return 2;

  // Throwing path for i32 method
  let bad1 = new Worker(true);
  let code1 = 0;
  try {
    let n = bad1.getNumber();
    gotNum = n;
  } catch (e) {
    code1 = e.code;
  }
  if (code1 != 11) return 3;

  // Throwing path for void method
  let bad2 = new Worker(true);
  let code2 = 0;
  try {
    bad2.doAction();
  } catch (e) {
    code2 = e.code;
  }
  if (code2 != 22) return 4;

  // Throwing path for struct-returning method
  let bad3 = new Worker(true);
  let code3 = 0;
  try {
    let p = bad3.makePayload();
    gotSum = p.a;
  } catch (e) {
    code3 = e.code;
  }
  if (code3 != 33) return 5;

  // Throwing path for class-returning method
  let bad4 = new Worker(true);
  let code4 = 0;
  try {
    let b = bad4.makeBoxed();
    gotBox = b.value;
  } catch (e) {
    code4 = e.code;
  }
  if (code4 != 44) return 6;

  return 0;
}

export function test_try_block_resource_methods(): i32 {
  // Non-throwing path with @resource created via throwing static method inside try block
  let port = 0;
  let sum = 0;
  let errCode = 0;
  try {
    let ch = FakeChannel.open(false);
    port = ch.localPort();
    ch.ping();
    let snap = ch.snapshot();
    sum = snap.a + snap.b;
    ch.close();
  } catch (e) {
    errCode = e.code;
  }
  if (errCode != 0 || port != 8080 || sum != 8085) return 1;

  // Throwing path on static open
  let openErr = 0;
  try {
    let ch = FakeChannel.open(true);
    port = ch.localPort();
    ch.close();
  } catch (e) {
    openErr = e.code;
  }
  if (openErr != 55) return 2;

  // Throwing path on instance method of @resource constructed outside try block
  let badCh = new FakeChannel(5, true);
  let instErr = 0;
  try {
    let p = badCh.localPort();
    port = p;
  } catch (e) {
    instErr = e.code;
  }
  badCh.close() catch (ce) {};
  if (instErr != 66) return 3;

  return 0;
}

export function test_try_block_tcp_listener(): i32 {
  // Invalid descriptor: localPort() must throw Error inside try block on both WASM and C23.
  let listener = TcpListener.fromPreopened(INVALID_DESCRIPTOR);
  let caughtKind = 0;
  try {
    let port = listener.localPort();
    if (port > 0) return 10;
  } catch (e) {
    caughtKind = e.kind;
  }
  listener.close() catch (ce) {};
  if (caughtKind == 0) return 1;

  // Bind + localPort() inside try block (on WASI hosts without socket support, bind throws Unsupported).
  let bindPort = 0;
  let bindKind = 0;
  try {
    let l = TcpListener.bind(SocketAddress.loopback(0));
    let port = l.localPort();
    bindPort = port;
    l.close();
  } catch (e) {
    bindKind = e.kind;
  }
  if (bindKind != 0) {
    if (bindKind != ErrorKind.Unsupported as i32) return 2;
  } else {
    if (bindPort <= 0) return 3;
  }

  // Exact Track 14A pattern: `let l = ... catch (e) { ... };` followed by `try { l.localPort(); } catch (e)`
  // in the same outer block (tests live `blk.firstChild` after hoisted `catch` binding).
  let l2 = TcpListener.bind(SocketAddress.loopback(0)) catch (e) {
    if (e.kind == ErrorKind.Unsupported as i32) return 0;
    return 4;
  };
  let port2 = 0;
  let err2 = 0;
  try {
    let p = l2.localPort();
    port2 = p;
    l2.close();
  } catch (e) {
    err2 = e.kind;
  }
  if (err2 != 0 || port2 <= 0) return 5;

  return 0;
}

class StageB {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }

  finish(fail: bool): i32 throws i32 {
    if (fail) throw 909;
    return this.val + 1;
  }
}

class StageA {
  nextStage(fail: bool): StageB throws Error {
    if (fail) throw Error.new(ErrorKind.NotFound as i32, 707);
    return new StageB(41);
  }
}

function makeStageA(fail: bool): StageA throws Error {
  if (fail) throw Error.new(ErrorKind.InvalidInput as i32, 606);
  return new StageA();
}

function implicitPropagationHelper(): i32 throws Error {
  let ch = FakeChannel.open(false);
  let p = ch.localPort();
  ch.ping();
  let snap = ch.snapshot();
  ch.close();
  return p + snap.a;
}

export function test_try_block_chained_and_sequential(): i32 {
  // Chained unlowered `let` bindings throwing different error types (`Error` and `i32`)
  let okVal = 0;
  let caughtUnion = 0;
  try {
    let a = makeStageA(false);
    let b = a.nextStage(false);
    okVal = b.finish(false);
  } catch (e) {
    caughtUnion = 1;
  }
  if (caughtUnion != 0 || okVal != 42) return 1;

  let caughtSecond = 0;
  try {
    let a = makeStageA(false);
    let b = a.nextStage(false);
    okVal = b.finish(true);
  } catch (e) {
    caughtSecond = 1;
  }
  if (caughtSecond != 1) return 2;

  // Implicit propagation in a `throws Error` function
  let propRes = implicitPropagationHelper() catch (e) {
    return 3;
  };
  if (propRes != 8085) return 4;

  // Sequential `try` blocks with a `let` declared between them
  let firstCaught = 0;
  try {
    let w1 = new Worker(true);
    let _n = w1.getNumber();
  } catch (e) {
    firstCaught = e.code;
  }
  let w2 = new Worker(false);
  let secondVal = 0;
  try {
    secondVal = w2.getNumber();
    w2.doAction();
  } catch (e) {
    return 5;
  }
  if (firstCaught != 11 || secondVal != 42) return 6;

  return 0;
}
