// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S8D tests: @modelscript/std/json, @modelscript/std/regex, Error.message, and sync Executor/Waker.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";
import { JsonValue, parseJson, stringifyJson } from "@modelscript/std/json";
import { compileRegex } from "@modelscript/std/regex";
import { Executor, Waker } from "@modelscript/std/sync";
import { Vector } from "@modelscript/std/coll/vector";

function s(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_error_message(): i32 {
  let e0 = Error.new(ErrorKind.NotFound, 44);
  if (e0.hasMessage()) return 1;
  if (!e0.describe().equals(s("not found" as u8*))) return 2;

  let e1 = Error.withMessage(ErrorKind.InvalidInput, 7, s("bad token" as u8*));
  if (!e1.hasMessage()) return 3;
  if (!e1.describe().equals(s("bad token" as u8*))) return 4;
  // Equality compares kind & code so existing Error.new checks stay backwards-compatible.
  if (!e1.equals(Error.new(ErrorKind.InvalidInput, 7))) return 5;
  if (e1.equals(Error.new(ErrorKind.InvalidInput, 8))) return 6;
  return 0;
}

export function test_json_primitives_and_escapes(): i32 {
  let vNull = parseJson(s("null" as u8*)) catch JsonValue.Bool(true);
  switch (vNull) {
    JsonValue.Null => {}
    _ => { return 1; }
  }
  if (!stringifyJson(vNull).equals(s("null" as u8*))) return 2;

  let vBool = parseJson(s("  true \n" as u8*)) catch JsonValue.Null;
  switch (vBool) {
    JsonValue.Bool(b) => { if (!b) return 3; }
    _ => { return 4; }
  }
  if (!stringifyJson(vBool).equals(s("true" as u8*))) return 5;

  let vNum = parseJson(s("-42.5" as u8*)) catch JsonValue.Null;
  switch (vNum) {
    JsonValue.Number(n) => { if (n != -42.5) return 6; }
    _ => { return 7; }
  }
  if (!stringifyJson(vNum).equals(s("-42.5" as u8*))) return 8;

  let vInt = parseJson(s("12345" as u8*)) catch JsonValue.Null;
  if (!stringifyJson(vInt).equals(s("12345" as u8*))) return 9;

  let vExp = parseJson(s("1.5e2" as u8*)) catch JsonValue.Null;
  switch (vExp) {
    JsonValue.Number(n) => { if (n != 150.0) return 10; }
    _ => { return 11; }
  }

  let vStr = parseJson(s("\"hi\\n\\\"\\\\\\u0041\"" as u8*)) catch JsonValue.Null;
  switch (vStr) {
    JsonValue.Str(st) => {
      if (st.len != 6) return 12;
      if (st.data[0] != 104u8 || st.data[1] != 105u8 || st.data[2] != 10u8) return 13;
      if (st.data[3] != 34u8 || st.data[4] != 92u8 || st.data[5] != 65u8) return 14;
    }
    _ => { return 15; }
  }
  let rt = stringifyJson(vStr);
  if (!rt.equals(s("\"hi\\n\\\"\\\\A\"" as u8*))) return 16;

  // UTF-16 surrogate pair U+1F600 -> F0 9F 98 80
  let vEmo = parseJson(s("\"\\uD83D\\uDE00\"" as u8*)) catch JsonValue.Null;
  switch (vEmo) {
    JsonValue.Str(st) => {
      if (st.len != 4) return 17;
      if (st.data[0] != 0xF0u8 || st.data[1] != 0x9Fu8 || st.data[2] != 0x98u8 || st.data[3] != 0x80u8) return 18;
    }
    _ => { return 19; }
  }
  return 0;
}

export function test_json_containers_and_errors(): i32 {
  let doc = s("{\"ok\":true,\"nums\":[1,2,3],\"nested\":{\"k\":\"v\"},\"empty\":[]}" as u8*);
  let val = parseJson(doc) catch JsonValue.Null;
  switch (val) {
    JsonValue.Object(obj) => {
      if (obj == null) return 1;
      let okIdx = obj.find(s("ok" as u8*));
      if (okIdx < 0) return 2;
      let okVal = obj.values[okIdx];
      switch (okVal) {
        JsonValue.Bool(b) => { if (!b) return 3; }
        _ => { return 4; }
      }
      let numsIdx = obj.find(s("nums" as u8*));
      if (numsIdx < 0) return 5;
      let numsVal = obj.values[numsIdx];
      switch (numsVal) {
        JsonValue.Array(arr) => {
          if (arr == null) return 6;
          if (arr.len != 3) return 7;
          if (!stringifyJson(numsVal).equals(s("[1,2,3]" as u8*))) return 8;
        }
        _ => { return 9; }
      }
      let nestIdx = obj.find(s("nested" as u8*));
      if (nestIdx < 0) return 10;
      let nestVal = obj.values[nestIdx];
      if (!stringifyJson(nestVal).equals(s("{\"k\":\"v\"}" as u8*))) return 11;
    }
    _ => { return 12; }
  }

  // Round-trip re-parse
  let out = stringifyJson(val);
  let val2 = parseJson(out) catch JsonValue.Null;
  switch (val2) {
    JsonValue.Object(obj2) => {
      if (obj2 == null || obj2.len != 4) return 13;
    }
    _ => { return 14; }
  }

  // Error cases
  let badInputs = new Vector<String>(8);
  badInputs.push(s("" as u8*));
  badInputs.push(s("[1, 2,]" as u8*));
  badInputs.push(s("01" as u8*));
  badInputs.push(s("123 trailing" as u8*));
  badInputs.push(s("\"unterminated" as u8*));
  badInputs.push(s("\"\\x\"" as u8*));
  badInputs.push(s("\"\\uD83D\"" as u8*));
  badInputs.push(s("{\"a\" 1}" as u8*));

  for (let i: isize = 0; i < badInputs.len; i += 1) {
    let failed = false;
    let hasMsg = false;
    try {
      let _p = parseJson(badInputs.get(i));
      let _u = _p;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput;
      hasMsg = e.hasMessage();
    }
    if (!failed || !hasMsg) return 20 + (i as i32);
  }
  return 0;
}

export function test_regex_core_features(): i32 {
  let r1 = compileRegex(s("hello" as u8*)) catch (e) { let _e = e; return 1; };
  if (!r1.isMatch(s("say hello world" as u8*))) return 2;
  if (r1.find(s("say hello world" as u8*)) != 4) return 3;
  if (r1.find(s("goodbye" as u8*)) != -1) return 4;

  let r2 = compileRegex(s("^a.c$" as u8*)) catch (e) { let _e = e; return 5; };
  if (!r2.isMatch(s("abc" as u8*))) return 6;
  if (r2.isMatch(s("a\nc" as u8*))) return 7;
  if (r2.isMatch(s("xabc" as u8*))) return 8;
  if (r2.isMatch(s("abcx" as u8*))) return 9;

  let r3 = compileRegex(s("(cat|dog)+s?" as u8*)) catch (e) { let _e = e; return 10; };
  if (!r3.isFullMatch(s("catdogs" as u8*))) return 11;
  if (!r3.isFullMatch(s("dog" as u8*))) return 12;
  if (r3.isFullMatch(s("bird" as u8*))) return 13;

  let r4 = compileRegex(s("^[a-zA-Z_][\\w]*=\\d+$" as u8*)) catch (e) { let _e = e; return 14; };
  if (!r4.isMatch(s("foo_1=42" as u8*))) return 15;
  if (r4.isMatch(s("1foo=42" as u8*))) return 16;
  if (r4.isMatch(s("foo=bar" as u8*))) return 17;

  let r5 = compileRegex(s("[^0-9]+\\s+\\d+" as u8*)) catch (e) { let _e = e; return 18; };
  if (r5.find(s("123 abc\t99" as u8*)) != 3) return 19;
  if (r5.isMatch(s("123456" as u8*))) return 20;

  let r6 = compileRegex(s("^$" as u8*)) catch (e) { let _e = e; return 21; };
  if (!r6.isMatch(s("" as u8*))) return 22;
  if (r6.isMatch(s("x" as u8*))) return 23;

  // Linear-time Thompson NFA immune to catastrophic backtracking on `(a+)+b`.
  let r7 = compileRegex(s("(a+)+b" as u8*)) catch (e) { let _e = e; return 24; };
  if (r7.isMatch(s("aaaaaaaaaaaaaaaaaaaaaaaaaaaa" as u8*))) return 25;
  if (!r7.isMatch(s("aaaaaaaaaaaaaaaaaaaaaaaaaaaab" as u8*))) return 26;

  // Invalid regex patterns must throw Error with message.
  let badPats = new Vector<String>(8);
  badPats.push(s("(abc" as u8*));
  badPats.push(s("abc)" as u8*));
  badPats.push(s("[abc" as u8*));
  badPats.push(s("*abc" as u8*));
  badPats.push(s("abc\\" as u8*));
  badPats.push(s("[z-a]" as u8*));

  for (let i: isize = 0; i < badPats.len; i += 1) {
    let failed = false;
    try {
      let _r = compileRegex(badPats.get(i));
      let _u = _r;
    } catch (e) {
      failed = e.kind == ErrorKind.InvalidInput && e.hasMessage();
    }
    if (!failed) return 30 + (i as i32);
  }
  return 0;
}

class CounterTask {
  remaining: i32;
  id: i32;
  log: Vector<i32>;

  constructor(id: i32, steps: i32, log: Vector<i32>) {
    this.id = id;
    this.remaining = steps;
    this.log = log;
  }
}

function pollCounterTask(ctx: usize): bool {
  let t = ctx as CounterTask;
  t.log.push(t.id);
  t.remaining -= 1;
  return t.remaining <= 0;
}

class ParkedTask {
  readyFlag: bool;
  polls: i32;

  constructor() {
    this.readyFlag = false;
    this.polls = 0;
  }
}

function pollParkedTask(ctx: usize): bool {
  let t = ctx as ParkedTask;
  t.polls += 1;
  return t.readyFlag;
}

export function test_sync_executor_and_waker(): i32 {
  let exec = new Executor();
  let log = new Vector<i32>(8);
  let t1 = new CounterTask(1, 2, log);
  let t2 = new CounterTask(2, 2, log);

  let id1 = exec.spawn(pollCounterTask, t1 as usize);
  let id2 = exec.spawn(pollCounterTask, t2 as usize);
  if (exec.pendingCount() != 2) return 1;
  if (exec.readyCount() != 2) return 2;

  let tick1 = exec.runTick();
  if (tick1 != 2) return 3;
  // Cooperative round-robin ran 1 then 2.
  if (log.get(0) != 1 || log.get(1) != 2) return 4;
  if (exec.isDone(id1) || exec.isDone(id2)) return 5;

  let totalRest = exec.runAll();
  if (totalRest != 2) return 6;
  if (!exec.isDone(id1) || !exec.isDone(id2)) return 7;
  if (!exec.isIdle()) return 8;
  if (log.get(2) != 1 || log.get(3) != 2) return 9;

  // Waker-driven parked task test with duplicate wake coalescing.
  let parked = new ParkedTask();
  let pid = exec.spawnParked(pollParkedTask, parked as usize);
  let w: Waker = exec.waker(pid);

  let p1 = exec.runUntilIdle();
  if (p1 != 1) return 10;
  if (parked.polls != 1) return 11;
  if (exec.isDone(pid)) return 12;
  if (exec.hasReady()) return 13;

  // Duplicate wakes must coalesce to a single queued entry.
  w.wake();
  w.wake();
  exec.wake(pid);
  if (exec.readyCount() != 1) return 14;

  parked.readyFlag = true;
  let p2 = exec.runUntilIdle();
  if (p2 != 1) return 15;
  if (parked.polls != 2) return 16;
  if (!exec.isDone(pid)) return 17;
  if (!exec.isIdle()) return 18;
  return 0;
}
