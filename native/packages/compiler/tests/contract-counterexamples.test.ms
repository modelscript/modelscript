// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for Wave 14C counterexample-driven contract diagnostics:
// structured CounterexampleModel formatting, unit-mismatch metadata,
// concrete witness synthesis, LRA extraction, and diag.ms JSON integration.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  CONTRACT_ENSURE,
  CONTRACT_REQUIRE,
  NodeKind,
  makeIdent,
  newNode,
} from "../src/ir/ast";
import {
  TK_ANDAND,
  TK_GTE,
  TK_GT,
  TK_LT,
  TK_LTE,
  TK_NEQ,
  TK_PLUS,
} from "../src/parse/tokens";
import {
  DIAG_FORMAT_JSON,
  DIAG_FORMAT_TEXT,
  diagClearRecords,
  diagErrorAtFileId,
  diagFormatStructuredToBuffer,
  diagRecordCount,
  diagRecordGetHelp,
  diagRegisterFile,
  diagReset,
  diagSetFormat,
} from "../src/diag";
import {
  VERIFY_MODE_INFER,
  VERIFY_MODE_STRICT,
  formatContractsJsonToBuffer,
  setEmitContractsJson,
  setVerifyMode,
  validateAndInheritContracts,
} from "../src/passes/contracts";
import { IntervalEnv, ivEnvBind, ivRange } from "../src/verify/interval";
import { LRA_OP_GE, LRA_OP_LE, LRA_SAT, LraTableau } from "../src/verify/lra";
import { MAX_OCT_VARS, Octagon } from "../src/verify/octagon";
import {
  CounterexampleModel,
  attachCounterexampleHelp,
  attachUnitMismatchCounterexample,
  evalPredWithModel,
  extractCounterexampleFromLra,
  synthesizeCounterexampleForExpr,
  synthesizeIntervalViolation,
} from "../src/verify/counterexample";

function contains(hay: String, needle: String): bool {
  if (!hay.isValid() || !needle.isValid()) return false;
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let limit = hay.len - needle.len;
  unsafe {
    let i: isize = 0;
    while (i <= limit) {
      let ok = true;
      let j: isize = 0;
      while (j < needle.len) {
        if (hay.data[i + j] != needle.data[j]) {
          ok = false;
          break;
        }
        j += 1;
      }
      if (ok) return true;
      i += 1;
    }
  }
  return false;
}

function mkId(name: String): AstNode {
  return makeIdent(name.data as usize, name.len as i32, 1, 1);
}

function mkInt(v: i32): AstNode {
  let n = newNode(NodeKind.Int, 1, 1);
  n.intVal = v;
  return n;
}

function mkF64(v: f64): AstNode {
  let n = newNode(NodeKind.Float, 1, 1);
  n.setFloatVal(v);
  return n;
}

function mkBin(op: i32, l: AstNode, r: AstNode): AstNode {
  let n = newNode(NodeKind.Binary, 1, 1);
  n.op = op;
  n.left = l;
  n.right = r;
  return n;
}

function testDeterministicFormatting(): i32 {
  let m = new CounterexampleModel();
  // Insert out of order (`b` before `a`) to verify deterministic sorting.
  m.setInt("b", 0 as i64);
  m.setInt("a", -1 as i64);
  let js = m.toJson();
  if (!js.equals(String.fromCString("{\"a\": -1, \"b\": 0}" as usize))) return 1;
  let txt = m.toText();
  if (!txt.equals(String.fromCString("when a = -1, b = 0" as usize))) return 2;

  // Update existing binding in place.
  m.setInt("a", 42 as i64);
  if (m.count != 2) return 3;
  if (!m.toJson().equals(String.fromCString("{\"a\": 42, \"b\": 0}" as usize))) return 4;

  // Mixed value types: bool, float, string with quote.
  let m2 = new CounterexampleModel();
  m2.setBool("flag", false);
  m2.setFloat("x", -3.0);
  m2.setStr("tag", "a\"b");
  let js2 = m2.toJson();
  if (!contains(js2, "\"flag\": false")) return 5;
  if (!contains(js2, "\"tag\": \"a\\\"b\"")) return 6;
  if (!contains(js2, "\"x\": -3.0")) return 7;
  return 0;
}

function testUnitMismatchFormatting(): i32 {
  let m = new CounterexampleModel();
  m.setUnitMismatch("m", "s");
  let js = m.toJson();
  if (!js.equals(String.fromCString("{\"expectedUnit\": \"m\", \"actualUnit\": \"s\"}" as usize))) return 1;
  let txt = m.toText();
  if (!txt.equals(String.fromCString("unit mismatch: expected 'm', got 's'" as usize))) return 2;

  // Combined bindings + unit mismatch.
  let m2 = new CounterexampleModel();
  m2.setInt("v", 5 as i64);
  m2.setUnitMismatch("m/s", "m");
  let js2 = m2.toJson();
  if (!js2.equals(String.fromCString("{\"v\": 5, \"expectedUnit\": \"m/s\", \"actualUnit\": \"m\"}" as usize))) return 3;
  let txt2 = m2.toText();
  if (!contains(txt2, "when v = 5")) return 4;
  if (!contains(txt2, "unit mismatch: expected 'm/s', got 'm'")) return 5;
  return 0;
}

function testLinearAndBoundSynthesis(): i32 {
  let emptyOct: Octagon? = null;
  let emptyIv: IntervalEnv? = null;

  // 1) x >= 0  ->  {"x": -1}
  let e1 = mkBin(TK_GTE, mkId("x"), mkInt(0));
  let c1 = synthesizeCounterexampleForExpr(e1, emptyOct, emptyIv, false, "direct");
  if (c1 == null) return 1;
  if (!c1.toJson().equals(String.fromCString("{\"x\": -1}" as usize))) return 2;
  if (evalPredWithModel(e1, c1, false, 0) != -1) return 3;

  // 2) x > 0  ->  {"x": 0}
  let e2 = mkBin(TK_GT, mkId("x"), mkInt(0));
  let c2 = synthesizeCounterexampleForExpr(e2, emptyOct, emptyIv, false, "direct");
  if (c2 == null) return 4;
  if (!c2.toJson().equals(String.fromCString("{\"x\": 0}" as usize))) return 5;
  if (evalPredWithModel(e2, c2, false, 0) != -1) return 6;

  // 3) a < b  ->  {"a": 0, "b": 0}
  let e3 = mkBin(TK_LT, mkId("a"), mkId("b"));
  let c3 = synthesizeCounterexampleForExpr(e3, emptyOct, emptyIv, false, "direct");
  if (c3 == null) return 7;
  if (!c3.toJson().equals(String.fromCString("{\"a\": 0, \"b\": 0}" as usize))) return 8;
  if (evalPredWithModel(e3, c3, false, 0) != -1) return 9;

  // 4) x != 0  ->  {"x": 0}
  let e4 = mkBin(TK_NEQ, mkId("x"), mkInt(0));
  let c4 = synthesizeCounterexampleForExpr(e4, emptyOct, emptyIv, false, "direct");
  if (c4 == null) return 10;
  if (!c4.toJson().equals(String.fromCString("{\"x\": 0}" as usize))) return 11;
  if (evalPredWithModel(e4, c4, false, 0) != -1) return 12;

  // 5) 0 <= x && x <= 10 (unconstrained -> -1; with x >= 0 -> 11)
  let e5 = mkBin(TK_ANDAND, mkBin(TK_LTE, mkInt(0), mkId("x")), mkBin(TK_LTE, mkId("x"), mkInt(10)));
  let c5a = synthesizeCounterexampleForExpr(e5, emptyOct, emptyIv, false, "direct");
  if (c5a == null) return 13;
  if (!c5a.toJson().equals(String.fromCString("{\"x\": -1}" as usize))) return 14;
  if (evalPredWithModel(e5, c5a, false, 0) != -1) return 15;

  let oct5 = new Octagon(MAX_OCT_VARS);
  let vx = oct5.internVar("x");
  oct5.addLower(vx, 0);
  oct5.close();
  let c5b = synthesizeCounterexampleForExpr(e5, oct5, emptyIv, false, "octagon");
  if (c5b == null) return 16;
  if (!c5b.toJson().equals(String.fromCString("{\"x\": 11}" as usize))) return 17;
  if (evalPredWithModel(e5, c5b, false, 0) != -1) return 18;

  // 6) a + b < 5 with Octagon bounds a >= 3, b >= 4  ->  {"a": 3, "b": 4}
  let e6 = mkBin(TK_LT, mkBin(TK_PLUS, mkId("a"), mkId("b")), mkInt(5));
  let oct6 = new Octagon(MAX_OCT_VARS);
  let va = oct6.internVar("a");
  let vb = oct6.internVar("b");
  oct6.addLower(va, 3);
  oct6.addLower(vb, 4);
  oct6.close();
  let c6 = synthesizeCounterexampleForExpr(e6, oct6, emptyIv, false, "lra");
  if (c6 == null) return 19;
  if (!c6.toJson().equals(String.fromCString("{\"a\": 3, \"b\": 4}" as usize))) return 20;
  if (evalPredWithModel(e6, c6, false, 0) != -1) return 21;

  // 7) Float interval violation: y > 0.0 with y in [-3.0, -3.0]  ->  {"y": -3.0}
  let e7 = mkBin(TK_GT, mkId("y"), mkF64(0.0));
  let ivEnv = ivEnvBind(null, "y", ivRange(-3.0, -3.0));
  let c7 = synthesizeCounterexampleForExpr(e7, emptyOct, ivEnv, true, "interval");
  if (c7 == null) return 22;
  if (!c7.toJson().equals(String.fromCString("{\"y\": -3.0}" as usize))) return 23;
  if (evalPredWithModel(e7, c7, true, 0) != -1) return 24;

  // 8) Interval domain helper for sqrt(negVal)
  let c8 = synthesizeIntervalViolation("negVal", ivRange(-4.0, -1.0), true, -1.0);
  if (c8 == null) return 25;
  if (!c8.toJson().equals(String.fromCString("{\"negVal\": -4.0}" as usize))) return 26;
  return 0;
}

function testLraExtraction(): i32 {
  let tab = new LraTableau();
  let va = tab.internVar("a");
  let vb = tab.internVar("b");
  if (va < 0 || vb < 0) return 1;
  unsafe {
    let cs = alloc(16 as usize) as f64*;
    cs[0] = 1.0; cs[1] = 0.0;
    if (!tab.addConstraint(cs, 2, LRA_OP_GE, 2.0)) return 2;
    cs[0] = 0.0; cs[1] = 1.0;
    if (!tab.addConstraint(cs, 2, LRA_OP_LE, -1.0)) return 3;
  }
  if (tab.check(64) != LRA_SAT) return 4;
  let m = extractCounterexampleFromLra(tab);
  if (m == null) return 5;
  let ea = m.find("a");
  let eb = m.find("b");
  if (ea == null || eb == null) return 6;
  if (ea.intVal < (2 as i64)) return 7;
  if (eb.intVal > (-1 as i64)) return 8;
  let js = m.toJson();
  if (!contains(js, "\"a\": ")) return 9;
  if (!contains(js, "\"b\": ")) return 10;
  return 0;
}

function testDiagJsonIntegration(): i32 {
  diagReset();
  diagClearRecords();
  diagSetFormat(DIAG_FORMAT_JSON);

  let fid = diagRegisterFile("cx.ms");
  diagErrorAtFileId(fid, 12, 3, "contract precondition violated in call to 'pos'");
  let m = new CounterexampleModel();
  m.setInt("b", 0 as i64);
  m.setInt("a", -1 as i64);
  attachCounterexampleHelp(m);

  diagErrorAtFileId(fid, 20, 5, "physical unit mismatch");
  attachUnitMismatchCounterexample("m", "s");

  if (diagRecordCount() != 2) return 1;
  let h0 = diagRecordGetHelp(0);
  if (!h0.equals(String.fromCString("counterexample: {\"a\": -1, \"b\": 0}" as usize))) return 2;
  let h1 = diagRecordGetHelp(1);
  if (!h1.equals(String.fromCString("counterexample: {\"expectedUnit\": \"m\", \"actualUnit\": \"s\"}" as usize))) return 3;

  let jb = new ByteBuffer(512);
  diagFormatStructuredToBuffer(jb);
  let js = jb.toView();
  if (!contains(js, "\"help\":\"counterexample: {\\\"a\\\": -1, \\\"b\\\": 0}\"")) return 4;
  if (!contains(js, "\"help\":\"counterexample: {\\\"expectedUnit\\\": \\\"m\\\", \\\"actualUnit\\\": \\\"s\\\"}\"")) return 5;

  diagClearRecords();
  diagReset();
  diagSetFormat(DIAG_FORMAT_TEXT);
  return 0;
}

function mkParam(name: String): AstNode {
  let p = newNode(NodeKind.Param, 1, 1);
  p.namePtr = name.data as usize;
  p.nameLen = name.len as i32;
  return p;
}

function appendChildLocal(parent: AstNode, child: AstNode): void {
  child.next = null;
  let cur = parent.firstChild;
  if (cur == null) {
    parent.firstChild = child;
    return;
  }
  while (cur != null) {
    let nxt = cur.next;
    if (nxt == null) {
      cur.next = child;
      return;
    }
    cur = nxt;
  }
}

function mkFn(name: String, fileId: i32, line: i32): AstNode {
  let f = newNode(NodeKind.Fn, line, 1);
  f.fileId = fileId;
  f.namePtr = name.data as usize;
  f.nameLen = name.len as i32;
  let blk = newNode(NodeKind.Block, line, 1);
  blk.fileId = fileId;
  f.right = blk;
  return f;
}

function mkContract(op: i32, expr: AstNode, fileId: i32, line: i32): AstNode {
  let c = newNode(NodeKind.Contract, line, 1);
  c.fileId = fileId;
  c.op = op;
  c.intVal = 0;
  c.left = expr;
  return c;
}

function testContractsPassEndToEnd(): i32 {
  diagReset();
  diagClearRecords();
  diagSetFormat(DIAG_FORMAT_JSON);
  setVerifyMode(VERIFY_MODE_INFER);
  setEmitContractsJson(true);

  let fid = diagRegisterFile("e2e_contracts.ms");
  let prog = newNode(NodeKind.Program, 1, 1);
  prog.fileId = fid;

  // fn requireSumLt(a, b, limit) { require a + b < limit; }
  let callee = mkFn("requireSumLt", fid, 1);
  appendChildLocal(callee, mkParam("a"));
  appendChildLocal(callee, mkParam("b"));
  appendChildLocal(callee, mkParam("limit"));
  callee.typeNode = mkContract(CONTRACT_REQUIRE, mkBin(TK_LT, mkBin(TK_PLUS, mkId("a"), mkId("b")), mkId("limit")), fid, 2);
  appendChildLocal(prog, callee);

  // fn badCall(a, b) { require a >= 3 && b >= 4; return requireSumLt(a, b, 5); }
  let caller = mkFn("badCall", fid, 5);
  appendChildLocal(caller, mkParam("a"));
  appendChildLocal(caller, mkParam("b"));
  caller.typeNode = mkContract(
    CONTRACT_REQUIRE,
    mkBin(TK_ANDAND, mkBin(TK_GTE, mkId("a"), mkInt(3)), mkBin(TK_GTE, mkId("b"), mkInt(4))),
    fid,
    6
  );
  let call = newNode(NodeKind.Call, 7, 10);
  call.fileId = fid;
  call.left = mkId("requireSumLt");
  appendChildLocal(call, mkId("a"));
  appendChildLocal(call, mkId("b"));
  appendChildLocal(call, mkInt(5));
  let ret = newNode(NodeKind.Return, 7, 3);
  ret.fileId = fid;
  ret.left = call;
  let cBody = caller.right;
  if (cBody != null) appendChildLocal(cBody, ret);
  appendChildLocal(prog, caller);

  // fn badEnsure() { ensure result >= 0; return -1; }
  let ensureFn = mkFn("badEnsure", fid, 10);
  ensureFn.typeNode = mkContract(CONTRACT_ENSURE, mkBin(TK_GTE, mkId("result"), mkInt(0)), fid, 11);
  let retNeg = newNode(NodeKind.Return, 12, 3);
  retNeg.fileId = fid;
  retNeg.left = mkInt(-1);
  let eBody = ensureFn.right;
  if (eBody != null) appendChildLocal(eBody, retNeg);
  appendChildLocal(prog, ensureFn);

  validateAndInheritContracts(prog);

  if (diagRecordCount() < 2) return 1;
  let h0 = diagRecordGetHelp(0);
  if (!h0.equals(String.fromCString("counterexample: {\"a\": 3, \"b\": 4}" as usize))) return 2;
  let h1 = diagRecordGetHelp(1);
  if (!h1.equals(String.fromCString("counterexample: {\"result\": -1}" as usize))) return 3;

  let dj = new ByteBuffer(1024);
  diagFormatStructuredToBuffer(dj);
  let djs = dj.toView();
  if (!contains(djs, "\"help\":\"counterexample: {\\\"a\\\": 3, \\\"b\\\": 4}\"")) return 4;
  if (!contains(djs, "\"help\":\"counterexample: {\\\"result\\\": -1}\"")) return 5;

  let cj = new ByteBuffer(1024);
  formatContractsJsonToBuffer(cj);
  let cjs = cj.toView();
  if (!contains(cjs, "\"counterexamples\":[{\"a\": 3, \"b\": 4}]")) return 6;
  if (!contains(cjs, "\"counterexamples\":[{\"result\": -1}]")) return 7;

  // Now check strict-mode unproved precondition emits concrete counterexample via LRA/synthesis.
  diagReset();
  diagClearRecords();
  setVerifyMode(VERIFY_MODE_STRICT);
  let prog2 = newNode(NodeKind.Program, 1, 1);
  prog2.fileId = fid;
  let posFn = mkFn("posOnly", fid, 20);
  appendChildLocal(posFn, mkParam("b"));
  posFn.typeNode = mkContract(CONTRACT_REQUIRE, mkBin(TK_GT, mkId("b"), mkInt(0)), fid, 21);
  appendChildLocal(prog2, posFn);

  let unproved = mkFn("unprovedCaller", fid, 24);
  appendChildLocal(unproved, mkParam("y"));
  let call2 = newNode(NodeKind.Call, 25, 10);
  call2.fileId = fid;
  call2.left = mkId("posOnly");
  appendChildLocal(call2, mkId("y"));
  let ret2 = newNode(NodeKind.Return, 25, 3);
  ret2.fileId = fid;
  ret2.left = call2;
  let uBody = unproved.right;
  if (uBody != null) appendChildLocal(uBody, ret2);
  appendChildLocal(prog2, unproved);

  validateAndInheritContracts(prog2);
  if (diagRecordCount() != 1) return 8;
  let hu = diagRecordGetHelp(0);
  if (!contains(hu, "counterexample: {\"y\": ")) return 9;

  let cj2 = new ByteBuffer(1024);
  formatContractsJsonToBuffer(cj2);
  if (!contains(cj2.toView(), "\"counterexamples\":[{\"y\": ")) return 10;

  diagClearRecords();
  diagReset();
  diagSetFormat(DIAG_FORMAT_TEXT);
  setVerifyMode(VERIFY_MODE_INFER);
  setEmitContractsJson(false);
  return 0;
}

export function main(): i32 {
  arenaInit(16);
  let r1 = testDeterministicFormatting();
  if (r1 != 0) return 10 + r1;
  let r2 = testUnitMismatchFormatting();
  if (r2 != 0) return 30 + r2;
  let r3 = testLinearAndBoundSynthesis();
  if (r3 != 0) return 50 + r3;
  let r4 = testLraExtraction();
  if (r4 != 0) return 100 + r4;
  let r5 = testDiagJsonIntegration();
  if (r5 != 0) return 120 + r5;
  let r6 = testContractsPassEndToEnd();
  if (r6 != 0) return 140 + r6;
  return 0;
}
