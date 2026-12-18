// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function runZeroCostStdlibDaeSuite(ctx) {
  const { pkgDir, run, runExpectExit, runWasm, shouldRun } = ctx;

  if (shouldRun(133)) {
    console.log("133. Testing struct vs class, @no_gc gate, defer LIFO, trait/impl dispatch, & SROA zero-alloc...");
    const okPath = path.join(pkgDir, "dist", "tmp_s133_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s133_ok.wasm");
    const badPath = path.join(pkgDir, "dist", "tmp_s133_bad.ms");
    const badWasm = path.join(pkgDir, "dist", "tmp_s133_bad.wasm");
    try {
      fs.writeFileSync(
        okPath,
        [
          'import { alloc, arenaInit, arenaMark } from "../stage0/arena";',
          "",
          "struct Pair {",
          "  a: f64;",
          "  b: f64;",
          "}",
          "",
          "class ManagedNode {",
          "  tag: i32;",
          "}",
          "",
          "interface Measurable {",
          "  measure(): i32;",
          "}",
          "",
          "extend Pair implements Measurable {",
          "  measure(): i32 {",
          "    return ((this.a + this.b) as i32);",
          "  }",
          "}",
          "",
          "function testDefer(accPtr: ptr<i32>): i32 {",
          "  let log: i32 = 0;",
          "  {",
          "    defer log = log * 10 + 2;",
          "    defer log = log * 10 + 1;",
          "    log = log * 10 + 9;",
          "  }",
          "  accPtr[0] = log;",
          "  for (let i: i32 = 0; i < 3; i++) {",
          "    defer accPtr[0] = accPtr[0] * 10 + 7;",
          "    if (i == 1) break;",
          "  }",
          "  defer accPtr[0] = accPtr[0] + 1000;",
          "  return 11;",
          "}",
          "",
          "@no_gc",
          "function hotZeroAlloc(iters: i32): i32 {",
          "  let sum: f64 = 0.0;",
          "  for (let i: i32 = 0; i < iters; i++) {",
          "    let p: Pair = Pair { a: 1.5, b: 2.5 };",
          "    p.a = p.a + 1.0;",
          "    sum = sum + p.a + p.b;",
          "  }",
          "  return sum as i32;",
          "}",
          "",
          "function makeManaged(): i32 {",
          "  let m: ManagedNode = ManagedNode { tag: 7 };",
          "  return m.tag;",
          "}",
          "",
          "@no_gc",
          "function bumpPairVal(p: Pair): i32 {",
          "  p.a = p.a + 5.0;",
          "  return p.a as i32;",
          "}",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  let m0: usize = arenaMark();",
          "  let sroaRes: i32 = hotZeroAlloc(50);",
          "  let m1: usize = arenaMark();",
          "  if (m1 != m0) return 101;",
          "  if (sroaRes != 250) return 102;",
          "",
          "  let p: Pair = Pair { a: 10.0, b: 12.0 };",
          "  let pCopy: Pair = p;",
          "  pCopy.a = 99.0;",
          "  if ((p.a as i32) != 10 || (pCopy.a as i32) != 99) return 106;",
          "  let bumped: i32 = bumpPairVal(p);",
          "  if (bumped != 15 || (p.a as i32) != 10) return 107;",
          "  let tr1: i32 = Measurable__Pair__measure(p);",
          "  let tr2: i32 = p.measure();",
          "  if (tr1 != 22 || tr2 != 22) return 103;",
          "",
          "  let acc: ptr<i32> = alloc(4) as ptr<i32>;",
          "  acc[0] = 0;",
          "  let r: i32 = testDefer(acc);",
          "  // block defers: 9 -> 91 -> 912; loop i=0 (+7), i=1 break (+7) => 91277; return defer +1000 => 92277",
          "  if (r != 11 || acc[0] != 92277) return 104;",
          "  if (makeManaged() != 7) return 105;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_ok.ms", "-o", "dist/tmp_s133_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s133_ok.wasm"], 0);

      // Verify @no_gc rejects managed `class` instantiation
      fs.writeFileSync(
        badPath,
        [
          "class ManagedObj { v: i32; }",
          "@no_gc",
          "function badFn(): i32 {",
          "  let m: ManagedObj = ManagedObj { v: 1 };",
          "  return m.v;",
          "}",
          "export function main(): i32 { return badFn(); }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_bad.ms", "-o", "dist/tmp_s133_bad.wasm"], 1);

      // Verify meta class managed/unmanaged settings + Java-style pointer wrapping & auto-dereferencing
      fs.writeFileSync(
        okPath,
        [
          "@managed",
          "meta ManagedMeta {",
          "  baseVal: i32 = 10;",
          "}",
          "meta PropManagedMeta {",
          "  managed: bool = true;",
          "  tag: i32 = 5;",
          "}",
          "meta UnmanagedMeta {",
          "  rawVal: i32 = 7;",
          "}",
          "ManagedMeta ManagedNode {",
          "  val: i32 = 1;",
          "  next: ManagedNode;",
          "  inc(): i32 {",
          "    this.val = this.val + 1;",
          "    return this.val;",
          "  }",
          "}",
          "PropManagedMeta PropNode { x: i32 = 20; }",
          "UnmanagedMeta RawNode { v: i32 = 30; }",
          "struct OverriddenRaw { v: i32 = 40; }",
          "@managed UnmanagedMeta OverriddenManaged { v: i32 = 50; }",
          "",
          "@no_gc",
          "function useUnmanaged(): i32 {",
          "  let r: RawNode = RawNode { v: 31 };",
          "  let o: OverriddenRaw = OverriddenRaw { v: 41 };",
          "  return r.rawVal + r.v + o.v;",
          "}",
          "function mutateViaAlias(n: ManagedNode): void {",
          "  n.inc();",
          "}",
          "export function main(): i32 {",
          "  let a: ManagedNode = ManagedNode { val: 41, next: 0 };",
          "  let b: ManagedNode = a;",
          "  mutateViaAlias(b);",
          "  if (a.val != 42 || a.baseVal != 10) return 1;",
          "  let head: ManagedNode = ManagedNode { val: 100, next: a };",
          "  if (head.next.val != 42 || head.val != 100 || head.next.baseVal != 10) return 2;",
          "  let nullNode: ManagedNode = 0;",
          "  if (nullNode != 0) return 3;",
          "  let p: PropNode = PropNode { x: 22 };",
          "  if (p.tag != 5 || p.x != 22) return 4;",
          "  let om: OverriddenManaged = OverriddenManaged { v: 55 };",
          "  if (om.rawVal != 7 || om.v != 55) return 5;",
          "  if (useUnmanaged() != (7 + 31 + 41)) return 6;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_ok.ms", "-o", "dist/tmp_s133_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s133_ok.wasm"], 0);

      // Verify @no_gc rejects @managed metaclass entity instantiation
      fs.writeFileSync(
        badPath,
        [
          "@managed meta ManagedMeta { baseVal: i32 = 10; }",
          "ManagedMeta ManagedObj { v: i32; }",
          "@no_gc",
          "function badMetaFn(): i32 {",
          "  let m: ManagedObj = ManagedObj { v: 1 };",
          "  return m.v;",
          "}",
          "export function main(): i32 { return badMetaFn(); }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_bad.ms", "-o", "dist/tmp_s133_bad.wasm"], 1);

      // Verify Phase 1: Pythonic/LINQ comprehensions, ranges (..), for-in, chained comparisons, & ?. / ??
      fs.writeFileSync(
        okPath,
        [
          'import { alloc } from "../stage0/arena";',
          "@managed meta NodeMeta { tag: i32 = 1; }",
          "NodeMeta ChainNode { val: i32; next: ChainNode; }",
          "function getNullChain(): ChainNode { return 0; }",
          "@no_gc",
          "function hotFusedComprehensions(n: i32): i32 {",
          "  let s: i32 = sum(x * x for x in 1..n if x % 2 == 1);",
          "  let c: i32 = count(x for x in 0..n if 2 <= x < 6);",
          "  let mn: i32 = min(x * 3 for x in 2..5);",
          "  let mx: i32 = max(x * 3 for x in 2..5);",
          "  let has4: i32 = any(x == 4 for x in 0..6);",
          "  let allSmall: i32 = all(0 <= x < 10 for x in 0..6);",
          "  return s + c + mn + mx + has4 + allSmall;",
          "}",
          "export function main(): i32 {",
          "  // 1..6 odd squares: 1 + 9 + 25 = 35; count(2<=x<6)=4; min=6; max=12; has4=1; allSmall=1 => 59",
          "  if (hotFusedComprehensions(6) != 59) return 1;",
          "  let arr = [x * 2 for x in 1..5 if x != 2];",
          "  if (arr[0] != 2 || arr[1] != 6 || arr[2] != 8) return 2;",
          "  let loopSum: i32 = 0;",
          "  for (i in 0..4) { loopSum += i; }",
          "  for (v in [10, 20, 30]) { loopSum += v; }",
          "  if (loopSum != 66) return 3;",
          "  let x: i32 = 5;",
          "  if (!(1 < x <= 5 < 10)) return 4;",
          "  if (1 < x < 5) return 5;",
          "  let n2: ChainNode = ChainNode { val: 42, next: 0 };",
          "  let n1: ChainNode = ChainNode { val: 10, next: n2 };",
          "  if ((n1?.next?.val ?? 99) != 42) return 6;",
          "  if ((n2?.next?.val ?? 99) != 99) return 7;",
          "  if ((getNullChain()?.val ?? 77) != 77) return 8;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_ok.ms", "-o", "dist/tmp_s133_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s133_ok.wasm"], 0);

      // Verify Tracks A-E: MsValue + JSON, stream.ms, lambdas, spread, slicing, `in`, `from..where..limit..select`, `?.method()`, & f-strings
      fs.writeFileSync(
        okPath,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { MsValue, valInt, valArray, valObject, valArrPush, valArrLen, valObjSet, valObjGet, valEntity, valFn, VAL_OBJECT, VAL_INT } from "../std/data/value";',
          'import { parseJson, stringifyJson } from "../std/data/json";',
          'import { streamRangeSum, streamI32Sum, streamI32Slice, streamI32Contains } from "../std/collections/stream";',
          'import { qgraphNew, qgraphAddNode, qgraphAddEdge, qgraphIn, qgraphReach, qgraphTriangles, qgraphSetTaxonomy, qgraphIsType } from "../std/graph/query-graph";',
          'import { taxNew, taxAddSubtype, taxComputeIntervals } from "../std/knowledge/taxonomy";',
          'import { sparqlStore, storeGraph, storePushdownSelect, storePushdownValues } from "../std/data/store";',
          "",
          'prefix ex = "urn:ex#";',
          "@managed meta NodeMeta { tag: i32 = 1; }",
          "NodeMeta Box {",
          "  v: i32 = 10;",
          "  w: i32 = 20;",
          "  inc(): i32 { this.v = this.v + 1; return this.v; }",
          "}",
          "",
          "function makeAdder(k: i32): usize { return x => x + k; }",
          "function applyClosure(f: usize, x: i32): i32 { return f(x); }",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. MsValue + stringifyJson + parseJson round-trip + valEntity + valFn",
          "  let obj0: MsValue = valObject();",
          '  valObjSet(obj0, "a" as usize, 1, valInt(42 as i64));',
          "  let lenOut: ptr<i32> = alloc(4) as ptr<i32>;",
          "  let jsStr: usize = stringifyJson(obj0, lenOut);",
          "  if (lenOut[0] <= 0 || jsStr == 0) return 1;",
          "  let js: MsValue = parseJson(jsStr, lenOut[0]);",
          "  if (js.tag != VAL_OBJECT) return 2;",
          '  let av: MsValue = valObjGet(js, "a" as usize, 1);',
          "  if (av.tag != VAL_INT || (av.iVal as i32) != 42) return 3;",
          "",
          "  // 2. Object spread { ...base, w: 99 }",
          "  let b1: Box = Box { v: 11, w: 22 };",
          "  let b2: Box = Box { ...b1, w: 99 };",
          "  if (b2.v != 11 || b2.w != 99) return 4;",
          "",
          "  // 3. Optional method call obj?.method() + f-string",
          "  let bNull: Box = 0;",
          "  if ((b1?.inc() ?? 0) != 12) return 5;",
          "  if ((bNull?.inc() ?? 77) != 77) return 6;",
          '  let fstr: usize = f"ok";',
          "  if (fstr == 0) return 7;",
          "",
          "  // 4. Slicing arr[lo:hi], `in` range check, & stream.ms",
          "  let nums: ptr<i32> = [10, 20, 30, 40, 50];",
          "  let sub: ptr<i32> = nums[1:4];",
          "  if (sub[0] != 20 || sub[1] != 30 || sub[2] != 40) return 8;",
          "  if (!(5 in 0..10) || (10 in 0..10)) return 9;",
          "  if (streamRangeSum(1, 6) != 15) return 10;",
          "  let slLen: ptr<i32> = alloc(4) as ptr<i32>;",
          "  let sl: ptr<i32> = streamI32Slice(nums, 5, 1, -1, slLen);",
          "  if (slLen[0] != 3 || streamI32Sum(sl, slLen[0]) != 90) return 11;",
          "  if (!streamI32Contains(nums, 5, 30)) return 12;",
          "",
          "  // 5. Lambda lifting + from..where..limit..select query",
          "  let dbl: usize = x => x * 2;",
          "  let fval: MsValue = valFn(dbl as i32, 0);",
          "  let evalObj: MsValue = valEntity(1, b2 as usize);",
          "  if (fval.ptrVal != 0 || evalObj.ptrVal == 0) return 13;",
          "  let q = from x in 0..10 where x % 2 == 0 limit 3 select x * 10;",
          "  if (q[0] != 0 || q[1] != 20 || q[2] != 40) return 14;",
          "",
          "  // 6. Full from..join..group..order..select, query{}, closures, stream fusion, f-string interp, & array spread",
          "  let qArr = from x in [10, 20, 30] where x >= 20 select x + 1;",
          "  if (qArr[0] != 21 || qArr[1] != 31) return 15;",
          "  let qJoin = from a in 1..4 join b in 1..4 on a == b select a * 10 + b;",
          "  if (qJoin[0] != 11 || qJoin[1] != 22 || qJoin[2] != 33) return 16;",
          "  let qOrd = from x in [3, 1, 4, 2] order by x desc select x;",
          "  if (qOrd[0] != 4 || qOrd[1] != 3 || qOrd[2] != 2 || qOrd[3] != 1) return 17;",
          "  let qGrp = from x in [2, 1, 2, 2] group by x into g select g.key * 10 + g.count;",
          "  if (qGrp[0] + qGrp[1] != (23 + 11)) return 18;",
          "  let qGraph = query { a in 0..4 b in 0..4 where a + b == 4 select a * 10 + b };",
          "  if (qGraph[0] != 13 || qGraph[1] != 22 || qGraph[2] != 31) return 19;",
          "  let kCap: i32 = 10;",
          "  let addK = x => x + kCap;",
          "  if (addK(32) != 42) return 20;",
          "  let stSum: i32 = (1..6).filter(x => x % 2 == 1).map(x => x * x).sum();",
          "  if (stSum != 35) return 21;",
          "  let fv: i32 = 42;",
          '  let fi: ptr<u8> = f"v={fv}" as ptr<u8>;',
          "  if (fi[0] != 118 || fi[1] != 61 || fi[2] != 52 || fi[3] != 50 || fi[4] != 0) return 22;",
          "  let spArr: ptr<i32> = [...[1, 2], 3, ...[4, 5]];",
          "  if (spArr[0] != 1 || spArr[2] != 3 || spArr[4] != 5) return 23;",
          "  let escFn: usize = makeAdder(10);",
          "  if (applyClosure(escFn, 32) != 42) return 24;",
          "  if (makeAdder(15)(27) != 42) return 25;",
          "  let piVal: f64 = 3.14;",
          '  let lbl: ptr<u8> = "ok" as ptr<u8>;',
          '  let fGen: ptr<u8> = f"{lbl:s}:{fv + 1}:{piVal}" as ptr<u8>;',
          "  if (fGen[0] != 111 || fGen[1] != 107 || fGen[2] != 58 || fGen[3] != 52 || fGen[4] != 51 || fGen[5] != 58 || fGen[6] != 51 || fGen[7] != 46 || fGen[8] != 49 || fGen[9] != 52 || fGen[10] != 0) return 26;",
          "",
          "  // 7. SPARQL-in-FLWOR: prefix + single-colon QNames, `is Type`, `let`, `optional join`, `select distinct`, QGraph (WCOJ/Datalog/Taxonomy), & RemoteStore pushdown",
          "  let qm: MsValue = valObject();",
          '  valObjSet(qm, "urn:ex#score" as usize, 12, valInt(77 as i64));',
          "  if (qm.ex::score.iVal != 77) return 27;",
          "  let qUri: ptr<u8> = ex::Person as ptr<u8>;",
          "  if (qUri[0] != 117 || qUri[7] != 80) return 28;",
          "  if ((ex::ok if fv > 0 else ex::no) == ex::no) return 29;",
          "  if (!(b2 is Box) || !(b2 is NodeMeta)) return 30;",
          "  let qLet = from x in 1..4 let y = x * 10 where y >= 20 select y + 1;",
          "  if (qLet[0] != 21 || qLet[1] != 31) return 31;",
          "  let qOpt = from r in [1, 2, 3] optional join p in [2] on r == p select p;",
          "  if (qOpt[0] != 0 || qOpt[1] != 2 || qOpt[2] != 0) return 32;",
          "  let qDist = from x in [1, 2, 2, 3, 1] select distinct x;",
          "  if (qDist[0] != 1 || qDist[1] != 2 || qDist[2] != 3) return 33;",
          "  let gp: usize = qgraphNew(16, 32);",
          "  let tx: usize = taxNew(8);",
          "  taxAddSubtype(tx, 1, 2);",
          "  taxComputeIntervals(tx);",
          "  qgraphSetTaxonomy(gp, tx);",
          "  qgraphAddNode(gp, 1, 2, 1.0); qgraphAddNode(gp, 2, 1, 2.0); qgraphAddNode(gp, 3, 2, 3.0);",
          '  qgraphAddEdge(gp, 1, "knows" as usize, 5, 2, 1.0);',
          '  qgraphAddEdge(gp, 2, "knows" as usize, 5, 3, 1.0);',
          '  qgraphAddEdge(gp, 3, "knows" as usize, 5, 1, 1.0);',
          '  qgraphAddEdge(gp, 1, "knows" as usize, 5, 3, 1.0);',
          "  let reachBuf: ptr<i32> = alloc(64) as ptr<i32>;",
          '  let reachCnt: i32 = qgraphReach(gp, 1, "knows" as usize, 5, 0, reachBuf);',
          "  if (reachCnt != 2) return 34;",
          "  let inBuf: ptr<i32> = alloc(64) as ptr<i32>;",
          '  if (qgraphIn(gp, 3, "knows" as usize, 5, inBuf) != 2) return 35;',
          "  let triBuf: ptr<i32> = alloc(256) as ptr<i32>;",
          '  if (qgraphTriangles(gp, "knows" as usize, 5, triBuf) < 1) return 36;',
          "  if (qgraphIsType(gp, 1, 1) != 1) return 37;",
          '  let rs: usize = sparqlStore("http://localhost:0/sparql" as usize, 25);',
          '  let ng: usize = storeGraph(rs, "urn:g1" as usize, 6);',
          "  let qOutBuf: ptr<u8> = alloc(256) as ptr<u8>;",
          '  let qLen: i32 = storePushdownSelect(rs, "?s ?o" as usize, 5, "?s <urn:ex#k> ?o" as usize, 16, 10, qOutBuf);',
          "  if (ng == 0 || qLen <= 0 || qOutBuf[0] != 83) return 38;",
          "  let vArr: ptr<i32> = [10, 20];",
          '  let vLen: i32 = storePushdownValues("id" as usize, 2, vArr, 2, qOutBuf);',
          "  if (vLen <= 0 || qOutBuf[0] != 86) return 39;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_ok.ms", "-o", "dist/tmp_s133_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s133_ok.wasm"], 0);

      // Verify 3-backend parity (WASM + interp.wasm + C99) for escaping closures, general f-strings, queries, streams, & spread
      const parityMs = path.join(pkgDir, "dist", "tmp_s133_parity.ms");
      const parityWasm = path.join(pkgDir, "dist", "tmp_s133_parity.wasm");
      const parityC = path.join(pkgDir, "dist", "tmp_s133_parity.c");
      const parityC99 = path.join(pkgDir, "dist", "tmp_s133_parity_c99");
      try {
        fs.writeFileSync(
          parityMs,
          [
            'import { alloc, arenaInit } from "../stage0/arena";',
            'import { tableNew, tablePushI32, tableGetI32, tableLen } from "../std/data/table";',
            "function makeAdder(k: i32): usize { return x => x + k; }",
            "function applyFn(f: usize, x: i32): i32 { return f(x); }",
            "export function main(): i32 {",
            "  arenaInit(32);",
            "  let esc: usize = makeAdder(10);",
            "  if (applyFn(esc, 32) != 42) return 1;",
            "  if (makeAdder(15)(27) != 42) return 2;",
            "  let qJoin = from a in 1..4 join b in 1..4 on a == b select a * 10 + b;",
            "  if (qJoin[0] != 11 || qJoin[2] != 33) return 3;",
            "  let qGraph = query { a in 0..4 b in 0..4 where a + b == 4 select a * 10 + b };",
            "  if (qGraph[0] != 13 || qGraph[2] != 31) return 4;",
            "  let st: i32 = (1..6).filter(x => x % 2 == 1).map(x => x * x).sum();",
            "  if (st != 35) return 5;",
            "  let sp: ptr<i32> = [...[1, 2], 3, ...[4, 5]];",
            "  if (sp[0] != 1 || sp[2] != 3 || sp[4] != 5) return 6;",
            "  let fv: i32 = 42; let piVal: f64 = 3.14;",
            '  let lbl: ptr<u8> = "ok" as ptr<u8>;',
            '  let fs: ptr<u8> = f"{lbl:s}:{fv + 1}:{piVal}" as ptr<u8>;',
            "  if (fs[0] != 111 || fs[2] != 58 || fs[3] != 52 || fs[4] != 51 || fs[6] != 51 || fs[7] != 46 || fs[9] != 52 || fs[10] != 0) return 7;",
            "  // Unified DataTable FLWOR query (WASM + C99 parity)",
            "  let tbl: usize = tableNew(8, 4);",
            "  tablePushI32(tbl, 10);",
            "  tablePushI32(tbl, 25);",
            "  let qTbl = from r in 0..tableLen(tbl) where tableGetI32(tbl, r) > 15 select tableGetI32(tbl, r) * 10;",
            "  if (qTbl[0] != 250) return 8;",
            "  return 0;",
            "}",
          ].join("\n") + "\n"
        );
        run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_parity.ms", "-o", "dist/tmp_s133_parity.wasm"]);
        runExpectExit("node", [runWasm, "dist/tmp_s133_parity.wasm"], 0);
        run("node", ["host/ms.mjs", "dist/tmp_s133_parity.ms", "--target=c99", "-o", "dist/tmp_s133_parity.c"]);
        run("cc", ["-O2", parityC, "-o", parityC99, "-lm", "-lpthread"]);
        runExpectExit(parityC99, [], 0);
      } finally {
        for (const p of [parityMs, parityWasm, parityC, parityC99]) {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
      }
      // GLR FLWOR extensions: having, g.min/max/avg, offset, exists, xs[cond], QGraph ../^
      const glrFlworMs = path.join(pkgDir, "dist", "tmp_s133_glr_flwor.ms");
      const glrFlworWasm = path.join(pkgDir, "dist", "tmp_s133_glr_flwor.wasm");
      try {
        fs.writeFileSync(
          glrFlworMs,
          [
            'import { alloc, arenaInit } from "../stage0/arena";',
            'import { qgraphNew, qgraphAddEdge, qgraphIn, qgraphReach } from "../std/graph/query-graph";',
            'import { tableNew, tablePushI32, tableGetI32, tableLen } from "../std/data/table";',
            'import { daeNew, daeVar, daeParam, daeExprVar, daeEq, daeVarCount, daeEqCount, daeSetParam, daeEvalResidual } from "../std/dae/dae-model";',
            "export function main(): i32 {",
            "  arenaInit(32);",
            "  let qGrp = from x in [1, 1, 2, 2, 2] group by x into g having g.count > 2 select g.key * 100 + g.min + g.max + g.avg;",
            "  if (qGrp[0] != 206) return 1;",
            "  let qOff = from x in 10..16 order by x desc offset 2 limit 2 select x;",
            "  if (qOff[0] != 13 || qOff[1] != 12) return 2;",
            "  if (!exists(from x in 1..5 where x == 3 select x)) return 3;",
            "  if (exists(from x in 1..5 where x == 99 select x)) return 4;",
            "  let filt = [5, 12, 8, 20][it > 10];",
            "  if (filt[0] != 12 || filt[1] != 20) return 5;",
            "  let gp: usize = qgraphNew(8, 8);",
            '  qgraphAddEdge(gp, 0, "to" as usize, 2, 1, 1.0);',
            '  qgraphAddEdge(gp, 1, "to" as usize, 2, 2, 1.0);',
            "  let reach = from v in gp[0]..* select v;",
            "  if (reach[0] != 1 || reach[1] != 2) return 6;",
            "  let inv = from v in gp[2].^to select v;",
            "  if (inv[0] != 1) return 7;",
            "  let tbl: usize = tableNew(8, 4);",
            "  tablePushI32(tbl, 10);",
            "  tablePushI32(tbl, 25);",
            "  let dm: usize = daeNew();",
            '  let vx: i32 = daeVar(dm, "x" as usize, 1, 250.0);',
            '  let vp: i32 = daeParam(dm, "p" as usize, 1, 1.0);',
            "  daeEq(dm, daeExprVar(dm, vx), daeExprVar(dm, vp));",
            "  if (daeVarCount(dm) != 2 || daeEqCount(dm) != 1) return 8;",
            "  let synth = from r in 0..tableLen(tbl) where tableGetI32(tbl, r) > 20 select tableGetI32(tbl, r) * 10;",
            '  daeSetParam(dm, "p" as usize, 1, synth[0] as f64);',
            "  let xv: ptr<f64> = alloc(16) as ptr<f64>;",
            "  xv[0] = 250.0; xv[1] = 250.0;",
            "  if (daeEvalResidual(dm, 0, xv, xv, 0.1) != 0.0) return 9;",
            "  return 0;",
            "}",
          ].join("\n") + "\n"
        );
        run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_glr_flwor.ms", "-o", "dist/tmp_s133_glr_flwor.wasm"]);
        runExpectExit("node", [runWasm, "dist/tmp_s133_glr_flwor.wasm"], 0);
      } finally {
        for (const p of [glrFlworMs, glrFlworWasm]) {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
      }
      // OntologyModel disjoint-type FLWOR `where` warning check (must warn without failing compilation)
      const ontoWarnMs = path.join(pkgDir, "dist", "tmp_s133_onto_warn.ms");
      const ontoWarnWasm = path.join(pkgDir, "dist", "tmp_s133_onto_warn.wasm");
      try {
        fs.writeFileSync(
          ontoWarnMs,
          [
            'import { alloc } from "../stage0/arena";',
            "class Component { id: i32; }",
            "class Sensor { x: i32; }",
            "class Actuator { y: i32; }",
            "entity NetOntology {",
            "  axiom {",
            "    subClass(Sensor, Component);",
            "    subClass(Actuator, Component);",
            "    disjoint(Sensor, Actuator);",
            "  }",
            "}",
            "export function main(): i32 {",
            "  let q = from x in 0..2 where x is Sensor && x is Actuator select x;",
            "  return 0;",
            "}",
          ].join("\n") + "\n"
        );
        const wRes = spawnSync("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133_onto_warn.ms", "-o", "dist/tmp_s133_onto_warn.wasm"], {
          cwd: pkgDir,
          encoding: "utf8",
        });
        if (wRes.status !== 0) {
          throw new Error(`Expected ontology warning test to compile (exit 0), got ${wRes.status}: ${wRes.stderr}`);
        }
        if (!String(wRes.stderr || "").includes("warning: unsatisfiable query predicate")) {
          throw new Error(`Expected disjoint ontology predicate warning in stderr, got: ${wRes.stderr}`);
        }
      } finally {
        for (const p of [ontoWarnMs, ontoWarnWasm]) {
          if (fs.existsSync(p)) fs.unlinkSync(p);
        }
      }
      console.log("   OK: struct/class split, meta managed/unmanaged, Java-style ptr/deref, @no_gc gate, defer LIFO, trait/impl static dispatch, & SROA zero-alloc verified");
    } finally {
      for (const p of [okPath, okWasm, badPath, badWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(134)) {
    console.log("134. Testing portable zero-cost stdlib (std/alloc, std/collections, std/io, std/os)...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s132.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s132.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { allocBumpNew, allocStackNew, allocPoolNew, allocBytes, allocFree, allocReset, allocUsed } from "../std/alloc/allocator";',
          'import { sliceNew, sliceGetI32, sliceSubStride, vecI32New, vecI32Push, vecI32Get, vecI32Len, smallVecNew, smallVecPush, smallVecGet, smallVecIsSpilled, flatMapNew, flatMapPut, flatMapGet, flatMapHas, bitSetNew, bitSetSet, bitSetHas, bitSetCount, sparseSetNew, sparseSetAdd, sparseSetHas, sparseSetLen, ringNew, ringPush, ringPop, ringLen } from "../std/collections/containers";',
          'import { streamFromMem, bwNew, bwWriteStr, bwWriteI32, bwFlush, brNew, brReadByte, rangeNew, rangeNext, iterSumEvenSq } from "../std/io/streams";',
          'import { OS_TARGET_WASM, OS_TARGET_BARE_UART, OS_TARGET_GPU, OS_CAP_ALLOC, OS_CAP_FS, OS_CAP_GPU, osHasCapability, osBindConsoleStub, osWriteConsole, osConsoleStubLen, osAllocPages, osTimeNs } from "../std/platform/os/os";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  let stackBuf: usize = alloc(64);",
          "  let sa: usize = allocStackNew(stackBuf, 64);",
          "  let p1: usize = allocBytes(sa, 24);",
          "  let p2: usize = allocBytes(sa, 24);",
          "  let p3: usize = allocBytes(sa, 32);", // OOM -> 0
          "  if (p1 == 0 || p2 == 0 || p3 != 0 || allocUsed(sa) != 48) return 1;",
          "  allocReset(sa);",
          "  if (allocUsed(sa) != 0) return 2;",
          "",
          "  let poolBuf: usize = alloc(128);",
          "  let pa: usize = allocPoolNew(poolBuf, 16, 4);",
          "  let q1: usize = allocBytes(pa, 16);",
          "  let q2: usize = allocBytes(pa, 16);",
          "  allocFree(pa, q1);",
          "  let q3: usize = allocBytes(pa, 16);",
          "  if (q3 != q1 || q2 == 0) return 3;",
          "",
          "  let ba: usize = allocBumpNew();",
          "  let v: usize = vecI32New(ba, 4);",
          "  for (let i: i32 = 0; i < 10; i++) vecI32Push(v, i * 3);",
          "  if (vecI32Len(v) != 10 || vecI32Get(v, 7) != 21) return 4;",
          "",
          "  let rawArr: ptr<i32> = alloc(16) as ptr<i32>;",
          "  rawArr[0] = 10; rawArr[1] = 20; rawArr[2] = 30; rawArr[3] = 40;",
          "  let sl: usize = sliceNew(rawArr as usize, 4);",
          "  let sub: usize = sliceSubStride(sl, 1, 3, 4);",
          "  if (sliceGetI32(sub, 1) != 30) return 5;",
          "",
          "  let sv: usize = smallVecNew(ba);",
          "  for (let i: i32 = 0; i < 8; i++) smallVecPush(sv, i + 1);",
          "  if (smallVecIsSpilled(sv) != 0) return 6;",
          "  smallVecPush(sv, 99);",
          "  if (smallVecIsSpilled(sv) == 0 || smallVecGet(sv, 8) != 99) return 7;",
          "",
          "  let fm: usize = flatMapNew(ba, 4);",
          "  for (let i: i32 = 0; i < 20; i++) flatMapPut(fm, i * 11, i + 100);",
          "  if (!flatMapHas(fm, 110) || flatMapGet(fm, 110) != 110) return 8;",
          "",
          "  let bs: usize = bitSetNew(ba, 64);",
          "  bitSetSet(bs, 5); bitSetSet(bs, 37);",
          "  if (!bitSetHas(bs, 37) || bitSetCount(bs) != 2) return 9;",
          "",
          "  let ss: usize = sparseSetNew(ba, 32);",
          "  sparseSetAdd(ss, 12); sparseSetAdd(ss, 4); sparseSetAdd(ss, 12);",
          "  if (!sparseSetHas(ss, 12) || sparseSetLen(ss) != 2) return 10;",
          "",
          "  let rb: usize = ringNew(ba, 4);",
          "  ringPush(rb, 65); ringPush(rb, 66); ringPush(rb, 67);",
          "  if (ringPop(rb) != 65 || ringLen(rb) != 2) return 11;",
          "",
          "  let ioBuf: usize = alloc(64);",
          "  let st: usize = streamFromMem(ioBuf, 0, 64);",
          "  let bw: usize = bwNew(st, 8);",
          "  bwWriteStr(bw, \"V=\"); bwWriteI32(bw, 42); bwFlush(bw);",
          "  let stR: usize = streamFromMem(ioBuf, 4, 64);",
          "  let br: usize = brNew(stR, 4);",
          "  if (brReadByte(br) != 86 || brReadByte(br) != 61) return 12;",
          "  if (iterSumEvenSq(0, 6) != 20) return 13;",
          "",
          "  if (!osHasCapability(OS_TARGET_WASM, OS_CAP_ALLOC) || osHasCapability(OS_TARGET_GPU, OS_CAP_FS)) return 14;",
          "  if (!osHasCapability(OS_TARGET_GPU, OS_CAP_GPU)) return 15;",
          "  let uartBuf: usize = alloc(32);",
          "  osBindConsoleStub(uartBuf, 32, 0);",
          "  osWriteConsole(OS_TARGET_BARE_UART, \"OK\" as usize, 2);",
          "  if (osConsoleStubLen() != 2 || osAllocPages(OS_TARGET_WASM, 1) == 0 || osTimeNs(OS_TARGET_WASM) <= 0) return 16;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s132.ms", "-o", "dist/tmp_s132.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s132.wasm"], 0);
      console.log("   OK: std/alloc, std/collections, std/io, & std/os verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(135)) {
    console.log("135. Testing unboxed Dual AD (0 arena alloc), ranked Tensor broadcast/matmul, & TensorGraph Tape VM...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s133.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s133.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          'import { alloc, arenaInit, arenaMark } from "../stage0/arena";',
          'import { absF64, dualEvalPolyUnboxed, dualSinInto, dualExpInto, dualKSet, dualKMul, dualValAt, dualDerAt } from "../std/math/ad/dual-unboxed";',
          'import { tensorScalar, tensorScalarVal, tensor1D, tensor2D, tensorAdd, tensorMul, tensorSum, tensorDot, tensorMatmul, tensorSet1, tensorGet2, tensorSet2 } from "../std/tensor/tensor";',
          'import { tgNew, tgConst, tgInput, tgAdd, tgMul, tgSin, tgSetOutput, tgNodeCount, tgPlanScratch, tgEvalTape, tgEvalDual } from "../std/tensor/tensor-graph";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // Pre-allocate caller-owned flat buffers, then assert 0 arena bytes allocated in hot AD loop",
          "  let sA: ptr<f64> = alloc(32) as ptr<f64>;",
          "  let sB: ptr<f64> = alloc(32) as ptr<f64>;",
          "  let kA: ptr<f64> = alloc(64) as ptr<f64>;",
          "  let kB: ptr<f64> = alloc(64) as ptr<f64>;",
          "  let kO: ptr<f64> = alloc(64) as ptr<f64>;",
          "  let dA: ptr<f64> = alloc(16) as ptr<f64>;",
          "  let dB: ptr<f64> = alloc(16) as ptr<f64>;",
          "  dA[0] = 1.0; dA[1] = 0.0;",
          "  dB[0] = 0.0; dB[1] = 1.0;",
          "  let m0: usize = arenaMark();",
          "  for (let i: i32 = 0; i < 100; i++) {",
          "    dualEvalPolyUnboxed(1.0, 2.0, 3.0, 4.0, sA);",
          "    dualSinInto(sA, sB);",
          "    dualExpInto(sB, sA);",
          "    dualKSet(2, kA, 3.0, dA);",
          "    dualKSet(2, kB, 4.0, dB);",
          "    dualKMul(2, kO, kA, kB);",
          "  }",
          "  let m1: usize = arenaMark();",
          "  if (m1 != m0) return 1;",
          "  // p(x) = 1 + 2x + 3x^2 at x=4 => val=57, der=2+24=26",
          "  dualEvalPolyUnboxed(1.0, 2.0, 3.0, 4.0, sA);",
          "  if (absF64(dualValAt(sA) - 57.0) > 1e-9 || absF64(dualDerAt(sA) - 26.0) > 1e-9) return 2;",
          "  if (absF64(kO[0] - 12.0) > 1e-9 || absF64(kO[1] - 4.0) > 1e-9 || absF64(kO[2] - 3.0) > 1e-9) return 3;",
          "",
          "  // Ranked Tensor broadcast + matmul",
          "  let sc: usize = tensorScalar(2.0);",
          "  let v1: usize = tensor1D(3);",
          "  tensorSet1(v1, 0, 1.0); tensorSet1(v1, 1, 1.0); tensorSet1(v1, 2, 1.0);",
          "  let v2: usize = tensorAdd(v1, sc);", // [3, 3, 3]
          "  if (absF64(tensorSum(v2) - 9.0) > 1e-9 || absF64(tensorDot(v2, v2) - 27.0) > 1e-9) return 4;",
          "  if (absF64(tensorScalarVal(sc) - 2.0) > 1e-9) return 5;",
          "  let A: usize = tensor2D(2, 2);",
          "  let B: usize = tensor2D(2, 2);",
          "  tensorSet2(A, 0, 0, 1.0); tensorSet2(A, 0, 1, 3.0); tensorSet2(A, 1, 0, 1.0); tensorSet2(A, 1, 1, 1.0);",
          "  tensorSet2(B, 0, 0, 2.0); tensorSet2(B, 0, 1, 2.0); tensorSet2(B, 1, 0, 2.0); tensorSet2(B, 1, 1, 2.0);",
          "  let C: usize = tensorMatmul(A, B);",
          "  if (absF64(tensorGet2(C, 0, 0) - 8.0) > 1e-9 || absF64(tensorGet2(C, 1, 0) - 4.0) > 1e-9) return 6;",
          "  let M: usize = tensorMul(A, sc);",
          "  if (absF64(tensorGet2(M, 0, 1) - 6.0) > 1e-9) return 7;",
          "",
          "  // TensorGraph Tape VM & scratch reuse",
          "  let tg: usize = tgNew(32);",
          "  let x: i32 = tgInput(tg, 0);",
          "  let y: i32 = tgInput(tg, 1);",
          "  let c2: i32 = tgConst(tg, 2.0);",
          "  let t1: i32 = tgMul(tg, x, y);",
          "  let t2: i32 = tgAdd(tg, t1, c2);",
          "  let t3: i32 = tgSin(tg, t2);",
          "  let t4: i32 = tgMul(tg, t3, x);",
          "  tgSetOutput(tg, t4);",
          "  let slots: i32 = tgPlanScratch(tg);",
          "  if (slots >= tgNodeCount(tg)) return 8;",
          "  let inP: ptr<f64> = alloc(16) as ptr<f64>;",
          "  let tanP: ptr<f64> = alloc(16) as ptr<f64>;",
          "  let ov: ptr<f64> = alloc(8) as ptr<f64>;",
          "  let od: ptr<f64> = alloc(8) as ptr<f64>;",
          "  inP[0] = 0.5; inP[1] = 2.0;",
          "  tanP[0] = 1.0; tanP[1] = 0.0;",
          "  tgEvalTape(tg, inP, ov);",
          "  tgEvalDual(tg, inP, tanP, ov, od);",
          "  // f(x,y) = sin(xy + 2) * x; at (0.5, 2.0): sin(3)*0.5; df/dx = sin(3) + 0.5*2*cos(3)",
          "  if (absF64(ov[0] - 0.5 * 0.1411200080598672) > 1e-6) return 9;",
          "  if (absF64(od[0] - (0.1411200080598672 - 0.9899924966004454)) > 1e-6) return 10;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s133.ms", "-o", "dist/tmp_s133.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s133.wasm"], 0);
      console.log("   OK: Unboxed Dual AD (0 arena allocs), Tensor broadcast/matmul, & TensorGraph Tape VM verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(136)) {
    console.log("136. Testing tensor transforms (tfJvp, tfVjp/OP_SOLVE, tfGrad, tfVmap, tfScanGrad, tfCompile)...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s134.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s134.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import { tgNew, tgConst, tgInput, tgAdd, tgMul, tgSolve, tgSetOutput, tgNodeCount } from "../std/tensor/tensor-graph";',
          'import { tfJvp, tfVjp, tfGrad, tfVmap, tfScan, tfScanGrad, tfCompile, tfInstCount, tfRun } from "../std/tensor/transform";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. Implicit solve VJP: f(a, b) = solve(a, b) = b / a",
          "  let gSolve: usize = tgNew(32);",
          "  let a: i32 = tgInput(gSolve, 0);",
          "  let b: i32 = tgInput(gSolve, 1);",
          "  let x: i32 = tgSolve(gSolve, a, b);",
          "  tgSetOutput(gSolve, x);",
          "  let inS: ptr<f64> = alloc(16) as ptr<f64>;",
          "  let grS: ptr<f64> = alloc(16) as ptr<f64>;",
          "  inS[0] = 4.0; inS[1] = 12.0;", // x = 3.0; dx/da = -3/4 = -0.75; dx/db = 1/4 = 0.25
          "  tfGrad(gSolve, inS, grS);",
          "  if (absF64(grS[0] + 0.75) > 1e-8 || absF64(grS[1] - 0.25) > 1e-8) return 1;",
          "",
          "  // 2. tfCompile fusion & algebraic cleanup: (x * 1 + 0) * y + 3 -> FMA-fused plan",
          "  let gJit: usize = tgNew(32);",
          "  let jx: i32 = tgInput(gJit, 0);",
          "  let jy: i32 = tgInput(gJit, 1);",
          "  let c0: i32 = tgConst(gJit, 0.0);",
          "  let c1: i32 = tgConst(gJit, 1.0);",
          "  let c3: i32 = tgConst(gJit, 3.0);",
          "  let s1: i32 = tgAdd(gJit, tgMul(gJit, jx, c1), c0);",
          "  let s2: i32 = tgAdd(gJit, tgMul(gJit, s1, jy), c3);",
          "  tgSetOutput(gJit, s2);",
          "  let plan: usize = tfCompile(gJit);",
          "  if (tfInstCount(plan) >= tgNodeCount(gJit)) return 2;",
          "  let jOut: ptr<f64> = alloc(8) as ptr<f64>;",
          "  inS[0] = 2.5; inS[1] = 4.0;",
          "  tfRun(plan, inS, jOut);",
          "  if (absF64(jOut[0] - 13.0) > 1e-8) return 3;",
          "",
          "  // 3. tfJvp & tfVmap over batch=3",
          "  let tanS: ptr<f64> = alloc(16) as ptr<f64>;",
          "  let ov: ptr<f64> = alloc(8) as ptr<f64>;",
          "  let ot: ptr<f64> = alloc(8) as ptr<f64>;",
          "  tanS[0] = 1.0; tanS[1] = 0.5;", // d/dt (x*y + 3) = 4.0*1.0 + 2.5*0.5 = 5.25
          "  tfJvp(gJit, inS, tanS, ov, ot);",
          "  if (absF64(ot[0] - 5.25) > 1e-8) return 4;",
          "  let bIn: ptr<f64> = alloc(48) as ptr<f64>;",
          "  let bOut: ptr<f64> = alloc(24) as ptr<f64>;",
          "  bIn[0] = 1.0; bIn[1] = 2.0;",
          "  bIn[2] = 2.0; bIn[3] = 3.0;",
          "  bIn[4] = 3.0; bIn[5] = 4.0;",
          "  tfVmap(gJit, 3, bIn, bOut);",
          "  if (absF64(bOut[0] - 5.0) > 1e-8 || absF64(bOut[1] - 9.0) > 1e-8 || absF64(bOut[2] - 15.0) > 1e-8) return 5;",
          "",
          "  // 4. tfScan + checkpointed tfScanGrad: state' = 2*state + x, 3 steps",
          "  let gStep: usize = tgNew(32);",
          "  let stIn: i32 = tgInput(gStep, 0);",
          "  let xIn: i32 = tgInput(gStep, 1);",
          "  let two: i32 = tgConst(gStep, 2.0);",
          "  tgSetOutput(gStep, tgAdd(gStep, tgMul(gStep, stIn, two), xIn));",
          "  let xs: ptr<f64> = alloc(24) as ptr<f64>;",
          "  xs[0] = 1.0; xs[1] = 2.0; xs[2] = 3.0;",
          "  let hist: ptr<f64> = alloc(24) as ptr<f64>;",
          "  let finalSt: f64 = tfScan(gStep, 1.0, xs, 3, hist);",
          "  // s0=1 -> s1=3 -> s2=8 -> s3=19",
          "  if (absF64(finalSt - 19.0) > 1e-8) return 6;",
          "  let dInit: ptr<f64> = alloc(8) as ptr<f64>;",
          "  let dXs: ptr<f64> = alloc(24) as ptr<f64>;",
          "  tfScanGrad(gStep, 1.0, xs, 3, 1.0, dInit, dXs);",
          "  // d(s3)/ds0 = 8, d(s3)/dx0 = 4, d(s3)/dx1 = 2, d(s3)/dx2 = 1",
          "  if (absF64(dInit[0] - 8.0) > 1e-8 || absF64(dXs[0] - 4.0) > 1e-8 || absF64(dXs[1] - 2.0) > 1e-8 || absF64(dXs[2] - 1.0) > 1e-8) return 7;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s134.ms", "-o", "dist/tmp_s134.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s134.wasm"], 0);
      console.log("   OK: Tensor transform jvp, vjp/solve-IFT, grad, vmap, checkpointed scanGrad, & compile fusion verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(137)) {
    console.log("137. Testing implicit DaeModel (static entity + dynamic DaeGraph + daeCompose mix-and-match)...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s137.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s137.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          'import { alloc, arenaInit, arenaMark } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import {',
          '  daeFromStaticSym, daeBindStaticProps, daeDynamicNew,',
          '  daeVar, daeParam, daeDer, daeExprVar, daeExprConst,',
          '  daeExprAdd, daeExprSub, daeExprMul, daeExprDiv, daeEq,',
          '  daeCompose, daeComposedVarId, daeFindVar, daeActiveIndexOfVar,',
          '  daeStructuralSimplify, daeLinearize, daeSolve,',
          '  daeActiveEqCount, daeSccCount, daeStructuralSingularCount,',
          '} from "../std/dae/dae-model";',
          "",
          "entity StaticRC1 {",
          "  vs: f64 = 5.0;",
          "  R1: f64 = 100.0;",
          "  C1: f64 = 0.01;",
          "  v1: f64 = 0.0;",
          "  i1: f64 = 0.0;",
          "  equation {",
          "    C1 * der(v1) = i1;",
          "    i1 = (vs - v1) / R1;",
          "  }",
          "}",
          "",
          "export function runCoupledTest(symPtr: usize, symCount: i32, propPtr: usize, propCount: i32): i32 {",
          "  arenaInit(32);",
          "  // 1. Static entity zero-copy DaeModel view from .rodata SymNode table",
          "  let stModel: usize = daeFromStaticSym(symPtr, symCount, 0, \"StaticRC1\" as usize, 9);",
          "  if (stModel == 0) return 1;",
          "  daeBindStaticProps(stModel, propPtr, propCount, 0);",
          "",
          "  // 2. Dynamic ModelingToolkit/CasADi DaeGraph for stage 2: C2*der(v2) = (v_in - v2)/R2",
          "  let dynModel: usize = daeDynamicNew();",
          "  let vIn: i32 = daeVar(dynModel, \"v_in\" as usize, 4, 0.0);",
          "  let v2: i32 = daeVar(dynModel, \"v2\" as usize, 2, 0.0);",
          "  let i2: i32 = daeVar(dynModel, \"i2\" as usize, 2, 0.0);",
          "  let R2: i32 = daeParam(dynModel, \"R2\" as usize, 2, 100.0);",
          "  let C2: i32 = daeParam(dynModel, \"C2\" as usize, 2, 0.01);",
          "  // C2 * der(v2) = i2",
          "  daeEq(dynModel, daeExprMul(dynModel, daeExprVar(dynModel, C2), daeDer(dynModel, v2)), daeExprVar(dynModel, i2));",
          "  // i2 = (v_in - v2) / R2",
          "  daeEq(dynModel, daeExprVar(dynModel, i2), daeExprDiv(dynModel, daeExprSub(dynModel, daeExprVar(dynModel, vIn), daeExprVar(dynModel, v2)), daeExprVar(dynModel, R2)));",
          "",
          "  // 3. Mix-and-match compose: connect StaticRC1.v1 -> dynModel.v_in (trivial alias v_in - v1 = 0)",
          "  let coupled: usize = daeCompose(stModel, dynModel);",
          "  let stV1Local: i32 = daeFindVar(stModel, \"v1\" as usize, 2);",
          "  let cV1: i32 = daeComposedVarId(coupled, stModel, stV1Local);",
          "  let cVIn: i32 = daeComposedVarId(coupled, dynModel, vIn);",
          "  if (cV1 < 0 || cVIn < 0) return 2;",
          "  daeEq(coupled, daeExprVar(coupled, cVIn), daeExprVar(coupled, cV1));",
          "",
          "  // 4. Structural simplify: eliminates v_in = v1 alias (5 eqs -> 4 active eqs: v1, i1, v2, i2)",
          "  let scc: i32 = daeStructuralSimplify(coupled);",
          "  if (scc < 1 || daeStructuralSingularCount(coupled) != 0) return 3;",
          "  if (daeActiveEqCount(coupled) != 4) return 4;",
          "",
          "  // 5. Zero-alloc daeLinearize & daeSolve over tEnd=1.0, steps=100",
          "  let x0: ptr<f64> = alloc(32) as ptr<f64>;",
          "  let J: ptr<f64> = alloc(128) as ptr<f64>;",
          "  x0[0] = 1.0; x0[1] = 0.04; x0[2] = 0.5; x0[3] = 0.005;",
          "  let lm0: usize = arenaMark();",
          "  daeLinearize(coupled, x0, J);",
          "  if (arenaMark() != lm0) return 5;",
          "",
          "  let out: ptr<f64> = alloc(100 * 4 * 8) as ptr<f64>;",
          "  let ok: i32 = daeSolve(coupled, 1.0, 100, out);",
          "  if (ok != 4) return 6;",
          "  let aV1: i32 = daeActiveIndexOfVar(coupled, cV1);",
          "  let cV2: i32 = daeComposedVarId(coupled, dynModel, v2);",
          "  let aV2: i32 = daeActiveIndexOfVar(coupled, cV2);",
          "  let v1End: f64 = out[99 * 4 + aV1];",
          "  let v2End: f64 = out[99 * 4 + aV2];",
          "  // Unloaded cascade RC1 -> RC2: v1(1.0) ~= 5*(1 - e^-1) ~= 3.1606V, v2(1.0) ~= 5*(1 - 2*e^-1) ~= 1.3212V",
          "  if (absF64(v1End - 3.1606) > 0.05 || absF64(v2End - 1.3212) > 0.05) return 7;",
          "  if (daeSccCount(coupled) < 1) return 8;",
          "  return 0;",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s137.ms", "-o", "dist/tmp_s137.wasm"]);
      const wasmBytes = fs.readFileSync(wasmPath);
      const { instance } = await WebAssembly.instantiate(wasmBytes, {
        env: {
          host_print() {},
          host_eprint() {},
          host_read_file() { return -1; },
          host_write_file() { return 0; },
          host_list_dir() { return 0; },
          host_exec() { return -1; },
          host_arg_count() { return 0; },
          host_arg_get() { return 0; },
          host_exit() {},
        },
      });
      const rc = instance.exports.runCoupledTest(
        instance.exports.__ms_sym_ptr(),
        instance.exports.__ms_sym_count(),
        instance.exports.__ms_prop_ptr(),
        instance.exports.__ms_prop_count()
      );
      assert.equal(rc, 0, `expected runCoupledTest to return 0, got ${rc}`);
      console.log("   OK: Implicit DaeModel static+dynamic compose, Pantelides/BLT simplify, zero-alloc linearize, & daeSolve verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(138)) {
    console.log("138. Testing proof-erased @require stripping (verify-requires.ms) & egraph-opt.ms fusion rewrites...");
    const drvPath = path.join(pkgDir, "dist", "tmp_s136_drv.ms");
    const drvWasm = path.join(pkgDir, "dist", "tmp_s136_drv.wasm");
    const tgtPath = path.join(pkgDir, "dist", "tmp_s136_tgt.ms");
    const tgtOutWasm = path.join(pkgDir, "dist", "tmp_s136_tgt.wasm");
    try {
      fs.writeFileSync(
        tgtPath,
        [
          '@external("env", "host_exit")',
          "declare function host_exit(code: i32): void;",
          "entity Box {",
          "  w: i32 = 10;",
          "  h: i32 = 20;",
          "  require {",
          "    w > 0;",
          "    h >= w;",
          "  }",
          "  equation {",
          "    w = 10;",
          "  }",
          "}",
          "function checkProven(x: i32, y: i32): i32 {",
          "  let a: i32 = 5;",
          "  if (a < 0) {",
          "    host_exit(1);",
          "  }",
          "  return (x * 1 + 0) + (y - y) + (-(-x)) + (2 * 3 + 4);",
          "}",
          "export function main(): i32 {",
          "  return checkProven(15, 9);",
          "}",
        ].join("\n") + "\n"
      );

      fs.writeFileSync(
        drvPath,
        [
          'import { AstNode, NK_ENTITY } from "../stage0/ast";',
          'import { alloc, arenaInit, host_arg_count, host_arg_get, host_read_file, host_write_file } from "../stage0/arena";',
          'import { parseProgram } from "../stage0/parser";',
          'import { tokenize } from "../stage0/lexer";',
          'import { elaborateProgram } from "../stage0/elaborate";',
          'import { checkProgram } from "../stage0/checker";',
          'import { verifyRequiresProgram, verifyRequiresErasedCount } from "../src/passes/verify-requires";',
          'import { egraphOptProgram, egraphRewriteCount } from "../src/passes/egraph-opt";',
          'import { emitWasm } from "../stage0/wasm-emitter";',
          "",
          "export function main(): i32 {",
          "  arenaInit(64);",
          "  if (host_arg_count() < 2) return 1;",
          "  let inP: usize = alloc(256);",
          "  let inL: i32 = host_arg_get(0, inP, 256);",
          "  let outP: usize = alloc(256);",
          "  let outL: i32 = host_arg_get(1, outP, 256);",
          "  let src: usize = alloc(65536);",
          "  let srcL: i32 = host_read_file(inP, inL, src, 65536);",
          "  if (srcL <= 0) return 2;",
          "  let prog: usize = parseProgram(tokenize(src, srcL));",
          "  elaborateProgram(prog);",
          "  // Verify equation-bearing entity Box was implicitly tagged as DaeModel (intVal & 1)",
          "  let dc: usize = (prog as AstNode).firstChild;",
          "  let tagged: i32 = 0;",
          "  while (dc != 0) {",
          "    let dn: AstNode = (dc as AstNode);",
          "    if (dn.kind == NK_ENTITY && (dn.intVal & 1) != 0) tagged += 1;",
          "    dc = dn.next;",
          "  }",
          "  if (tagged != 1) return 7;",
          "  checkProgram(prog);",
          "  verifyRequiresProgram(prog);",
          "  if (verifyRequiresErasedCount() < 2) return 4;",
          "  egraphOptProgram(prog);",
          "  if (egraphRewriteCount() < 3) return 5;",
          "  let lenPtr: usize = alloc(4);",
          "  let wasmPtr: usize = emitWasm(prog, lenPtr);",
          "  let wLen: i32 = load<i32>(lenPtr);",
          "  if (wasmPtr == 0 || wLen <= 0) return 6;",
          "  host_write_file(outP, outL, wasmPtr, wLen);",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );

      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s136_drv.ms", "-o", "dist/tmp_s136_drv.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s136_drv.wasm", "dist/tmp_s136_tgt.ms", "dist/tmp_s136_tgt.wasm"], 0);
      // checkProven(15, 9) = 15 + 0 + 15 + 10 = 40
      runExpectExit("node", [runWasm, "dist/tmp_s136_tgt.wasm"], 40);
      console.log("   OK: verify-requires proof erasure (>=2 erased) & egraph-opt algebraic/FMA rewrites (>=3 fired, res=40) verified");
    } finally {
      for (const p of [drvPath, drvWasm, tgtPath, tgtOutWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(153)) {
    console.log("153. Testing newtype (@unit), @packed/@align, enum/match, with, if comptime, & monomorph<T>...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s153.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s153.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          '@unit("m")',
          "newtype Meters = f64;",
          "",
          "@packed",
          "struct PackedHdr { tag: u8; id: i32; }",
          "",
          "@align(16)",
          "struct AlignedVec { x: i32; y: i32; }",
          "",
          "enum Mode { Idle = 1, Active = 5 }",
          "enum Opt { None, Some(i32) }",
          "",
          "struct ResLog {",
          "  closedPtr: ptr<i32>;",
          "  exit(): void { this.closedPtr[0] = 77; }",
          "}",
          "",
          "struct Box<T> {",
          "  val: T;",
          "  get(): T { return this.val; }",
          "}",
          "",
          "function identity<T>(x: T): T { return x; }",
          "",
          "export function main(): i32 {",
          "  let dist: Meters = 12.5;",
          "  if (sizeof(Meters) != 8 || (dist as i32) != 12) return 1;",
          "  if (sizeof(PackedHdr) != 5) return 2;",
          "  if (sizeof(AlignedVec) != 16) return 3;",
          "",
          "  let m: Mode = Mode.Active;",
          "  let mRes: i32 = 0;",
          "  switch (m) {",
          "    Idle => { mRes = 1; },",
          "    Active => { mRes = 55; },",
          "    _ => { mRes = -1; }",
          "  }",
          "  if (mRes != 55) return 4;",
          "",
          "  let o: Opt = Opt.Some(42);",
          "  let oRes: i32 = 0;",
          "  switch (o) {",
          "    Some(v) => { oRes = v + 8; },",
          "    None => { oRes = -1; }",
          "  }",
          "  if (oRes != 50) return 5;",
          "",
          "  let logCell: ptr<i32> = [0] as ptr<i32>;",
          "  with (ResLog { closedPtr: logCell }) {",
          "    if (logCell[0] != 0) return 6;",
          "  }",
          "  if (logCell[0] != 77) return 7;",
          "",
          "  let ctVal: i32 = 0;",
          "  if comptime (1 + 2 == 3) { ctVal = 99; } else { ctVal = 111; }",
          "  if (ctVal != 99) return 8;",
          "",
          "  let bi: Box<i32> = Box<i32> { val: 31 };",
          "  let bf: Box<f64> = Box<f64> { val: 3.0 };",
          "  let gi: i32 = identity<i32>(9);",
          "  let gf: f64 = identity<f64>(4.0);",
          "  if (bi.get() != 31 || ((bf.get() + gf) as i32) != 7 || gi != 9) return 9;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s153.ms", "-o", "dist/tmp_s153.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s153.wasm"], 0);
      console.log("   OK: newtype, @packed/@align, enum/match destructuring, with RAII, if comptime, & monomorph<T> verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(154)) {
    console.log("154. Testing --wasm-gc struct type emission (0x5f) & ARC escape-elision pass (src/passes/arc.ms)...");
    const gcSrc = path.join(pkgDir, "dist", "tmp_s154_gc.ms");
    const gcWasm = path.join(pkgDir, "dist", "tmp_s154_gc.wasm");
    const drvSrc = path.join(pkgDir, "dist", "tmp_s154_drv.ms");
    const drvWasm = path.join(pkgDir, "dist", "tmp_s154_drv.wasm");
    const tgtSrc = path.join(pkgDir, "dist", "tmp_s154_tgt.ms");
    const tgtWasm = path.join(pkgDir, "dist", "tmp_s154_tgt.wasm");
    try {
      fs.writeFileSync(
        gcSrc,
        [
          "class GcPair { a: i32; b: f64; }",
          "export function makePair(x: i32): i32 {",
          "  let p: GcPair = GcPair { a: x, b: 2.5 };",
          "  return p.a;",
          "}",
          "export function main(): i32 { return makePair(42); }",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s154_gc.ms", "--wasm-gc", "-o", "dist/tmp_s154_gc.wasm"]);
      const gcBytes = fs.readFileSync(gcWasm);
      // Scan WASM Type section (id=1) for 0x5f struct composite type
      let pos = 8;
      let foundGcStruct = false;
      while (pos < gcBytes.length) {
        const secId = gcBytes[pos++];
        let secLen = 0, shift = 0;
        while (true) {
          const b = gcBytes[pos++];
          secLen |= (b & 0x7f) << shift;
          if ((b & 0x80) === 0) break;
          shift += 7;
        }
        if (secId === 1) {
          const secSlice = gcBytes.subarray(pos, pos + secLen);
          foundGcStruct = secSlice.includes(0x5f);
          break;
        }
        pos += secLen;
      }
      assert.ok(foundGcStruct, "Expected WASM-GC struct type (0x5f) in Type Section 1 with --wasm-gc");

      // Self-hosted ARC escape-elision check via src/passes/arc.ms
      fs.writeFileSync(
        tgtSrc,
        [
          "class Node { v: i32; }",
          "let gRelCount: i32 = 0;",
          "let gSink: usize = 0;",
          "export function __ms_arc_release(p: usize): void { gRelCount += 1; }",
          "function borrowRead(n: Node): i32 { return n.v + 1; }",
          "function escapeSink(n: Node): void { gSink = n as usize; }",
          "function testNonEscaping(): i32 {",
          "  let a: Node = Node { v: 10 };",
          "  return borrowRead(a);",
          "}",
          "function testEscaping(): i32 {",
          "  let b: Node = Node { v: 20 };",
          "  escapeSink(b);",
          "  return b.v;",
          "}",
          "export function main(): i32 {",
          "  let r1: i32 = testNonEscaping();",
          "  if (gRelCount != 0 || r1 != 11) return 1;",
          "  let r2: i32 = testEscaping();",
          "  if (gRelCount != 1 || r2 != 20) return 2;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      fs.writeFileSync(
        drvSrc,
        [
          'import { alloc, arenaInit, host_arg_count, host_arg_get, host_write_file } from "../stage0/arena";',
          'import { elaborateProgram } from "../stage0/elaborate";',
          'import { checkProgram } from "../stage0/checker";',
          'import { loadEntryProgramGlr } from "../src/loader";',
          'import { arcProgram, arcElidedCount, arcInsertedCount } from "../src/passes/arc";',
          'import { lowerDeferProgram } from "../src/passes/lower-to-ir";',
          'import { emitWasmTier1 } from "../src/wasm-emitter";',
          "",
          "export function main(): i32 {",
          "  arenaInit(64);",
          "  if (host_arg_count() < 2) return 10;",
          "  let inP: usize = alloc(256);",
          "  let inL: i32 = host_arg_get(0, inP, 256);",
          "  let outP: usize = alloc(256);",
          "  let outL: i32 = host_arg_get(1, outP, 256);",
          "  let prog: usize = loadEntryProgramGlr(inP, inL);",
          "  elaborateProgram(prog);",
          "  checkProgram(prog);",
          "  arcProgram(prog);",
          "  if (arcElidedCount() < 1 || arcInsertedCount() < 1) return 11;",
          "  lowerDeferProgram(prog);",
          "  let wLenP: usize = alloc(4);",
          "  let wPtr: usize = emitWasmTier1(prog, wLenP);",
          "  let wLen: i32 = load<i32>(wLenP);",
          "  if (wPtr == 0 || wLen <= 0) return 12;",
          "  host_write_file(outP, outL, wPtr, wLen);",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s154_drv.ms", "-o", "dist/tmp_s154_drv.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s154_drv.wasm", "dist/tmp_s154_tgt.ms", "dist/tmp_s154_tgt.wasm"], 0);
      runExpectExit("node", [runWasm, "dist/tmp_s154_tgt.wasm"], 0);
      console.log("   OK: --wasm-gc 0x5f struct type & ARC pass (elided non-escaping + inserted escaping defer) verified");
    } finally {
      for (const p of [gcSrc, gcWasm, drvSrc, drvWasm, tgtSrc, tgtWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(155)) {
    console.log("155. Testing std/tensor/transform GPU lowering (tfEmitWgsl, tfEmitSpirv), tfSparseJacobian, & OP_CSR_MATVEC...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s155.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s155.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import { tgNew, tgInput, tgConst, tgAdd, tgMul, tgSin, tgCsrMatvec, tgSetNodeShape, tgSetOutput, OP_CSR_MATVEC } from "../std/tensor/tensor-graph";',
          'import { tfCompile, tfRun, tfEmitWgsl, tfEmitSpirv, tfSparseJacobian } from "../std/tensor/transform";',
          'import { CsrMatrix, csrFromDense } from "../std/math/sparse-matrix";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  if (OP_CSR_MATVEC != 18) return 1;",
          "  // 1. WGSL & SPIR-V v1.3 GPU lowering from compiled tensor plan",
          "  let g: usize = tgNew(32);",
          "  let x0: i32 = tgInput(g, 0);",
          "  let x1: i32 = tgInput(g, 1);",
          "  let c3: i32 = tgConst(g, 3.0);",
          "  tgSetOutput(g, tgAdd(g, tgMul(g, tgSin(g, x0), x1), c3));",
          "  let plan: usize = tfCompile(g);",
          "  let wgslBuf: usize = alloc(8192);",
          "  let wgslLen: i32 = tfEmitWgsl(plan, wgslBuf, 8192);",
          "  if (wgslLen < 40) return 2;",
          "  let spvBuf: usize = alloc(8192);",
          "  let spvLen: i32 = tfEmitSpirv(plan, spvBuf, 8192);",
          "  if (spvLen < 40 || (spvLen & 3) != 0) return 3;",
          "  // Verify SPIR-V magic 0x07230203 and version 0x00010300",
          "  if (load<i32>(spvBuf) != 0x07230203 || load<i32>(spvBuf + 4) != 0x00010300) return 4;",
          "",
          "  // 2. OP_CSR_MATVEC & graph-colored tfSparseJacobian on diagonal 4x4 system",
          "  let rp: ptr<i32> = alloc(20) as ptr<i32>;",
          "  let ci: ptr<i32> = alloc(16) as ptr<i32>;",
          "  let av: ptr<f64> = alloc(32) as ptr<f64>;",
          "  rp[0] = 0; rp[1] = 1; rp[2] = 2; rp[3] = 3; rp[4] = 4;",
          "  ci[0] = 0; ci[1] = 1; ci[2] = 2; ci[3] = 3;",
          "  av[0] = 2.0; av[1] = 3.0; av[2] = 4.0; av[3] = 5.0;",
          "  let csr: usize = alloc(sizeof(CsrMatrix));",
          "  let cm: CsrMatrix = (csr as CsrMatrix);",
          "  cm.rows = 4; cm.cols = 4; cm.nnz = 4;",
          "  cm.rowPtr = rp as usize; cm.colIdx = ci as usize; cm.valsPtr = av as usize;",
          "  let sg: usize = tgNew(64);",
          "  let sIn: i32 = tgInput(sg, 0);",
          "  tgSetNodeShape(sg, sIn, 4, 1);",
          "  let mv: i32 = tgCsrMatvec(sg, csr, sIn);",
          "  tgSetOutput(sg, mv);",
          "  let mvPlan: usize = tfCompile(sg);",
          "  let xv: ptr<f64> = alloc(32) as ptr<f64>;",
          "  let yv: ptr<f64> = alloc(32) as ptr<f64>;",
          "  xv[0] = 1.0; xv[1] = 2.0; xv[2] = 3.0; xv[3] = 4.0;",
          "  tfRun(mvPlan, xv, yv);",
          "  if (absF64(yv[0] - 2.0) > 1e-8 || absF64(yv[3] - 20.0) > 1e-8) return 5;",
          "",
          "  // Graph-colored Sparse Jacobian of tridiagonal 3x3 linear CSR operator",
          "  let dense: ptr<f64> = alloc(72) as ptr<f64>;",
          "  dense[0] = 3.0; dense[1] = 1.0; dense[2] = 0.0;",
          "  dense[3] = 0.0; dense[4] = 4.0; dense[5] = 0.0;",
          "  dense[6] = 0.0; dense[7] = 2.0; dense[8] = 5.0;",
          "  let csr3: usize = csrFromDense(3, 3, dense, 1e-12);",
          "  let jg: usize = tgNew(64);",
          "  let ju: i32 = tgInput(jg, 0);",
          "  tgSetNodeShape(jg, ju, 3, 1);",
          "  let jy: i32 = tgCsrMatvec(jg, csr3, ju);",
          "  tgSetOutput(jg, jy);",
          "  let jRp: ptr<i32> = alloc(16) as ptr<i32>;",
          "  let jCi: ptr<i32> = alloc(36) as ptr<i32>;",
          "  let jVa: ptr<f64> = alloc(72) as ptr<f64>;",
          "  let jx: ptr<f64> = alloc(24) as ptr<f64>;",
          "  jx[0] = 1.0; jx[1] = 2.0; jx[2] = 3.0;",
          "  let nnz: i32 = tfSparseJacobian(jg, 3, 3, jx as usize, jRp as usize, jCi as usize, jVa as usize);",
          "  if (nnz != 5 || jRp[3] != 5) return 6;",
          "  if (absF64(jVa[0] - 3.0) > 1e-8 || absF64(jVa[1] - 1.0) > 1e-8 || absF64(jVa[4] - 5.0) > 1e-8) return 7;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s155.ms", "-o", "dist/tmp_s155.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s155.wasm"], 0);
      console.log("   OK: tfEmitWgsl, tfEmitSpirv (0x07230203), OP_CSR_MATVEC, & tfSparseJacobian verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(156)) {
    console.log("156. Testing daeFromEntity (__ms_sym_*), hybrid custom AD ops, & daeEmitFlatResidualMs...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s156.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s156.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import {',
          '  CUSTOM_OP_POLY, daeFromEntity, daeDynamicNew, daeVar, daeExprVar,',
          '  daeRegisterCustomOp, daeExprCustom1, daeEq, daeStructuralSimplify, daeSolve,',
          '  daeEvalResidual, daeEvalReverseGrad, daeEmitFlatResidualMs, daeActiveEqCount,',
          '} from "../std/dae/dae-model";',
          "",
          "entity BridgeRC {",
          "  vs: f64 = 5.0;",
          "  R: f64 = 100.0;",
          "  C: f64 = 0.01;",
          "  v: f64 = 0.0;",
          "  i: f64 = 0.0;",
          "  equation {",
          "    C * der(v) = i;",
          "    i = (vs - v) / R;",
          "  }",
          "}",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. Live daeFromEntity reading compiler built-ins __ms_sym_ptr/__ms_prop_ptr",
          '  let m: usize = daeFromEntity("BridgeRC" as usize, 8);',
          "  if (m == 0) return 1;",
          "  let scc: i32 = daeStructuralSimplify(m);",
          "  if (scc < 1 || daeActiveEqCount(m) != 2) return 2;",
          "  let out: ptr<f64> = alloc(100 * 2 * 8) as ptr<f64>;",
          "  let ok: i32 = daeSolve(m, 1.0, 100, out);",
          "  if (ok != 2) return 3;",
          "  if (absF64(out[198] - 3.1606) > 0.05) return 4;",
          "",
          "  // 2. Hybrid custom polynomial/surrogate op + reverse AD",
          "  let coef: ptr<f64> = alloc(24) as ptr<f64>;",
          "  coef[0] = 1.0; coef[1] = 2.0; coef[2] = 3.0; // p(x) = 1 + 2x + 3x^2",
          '  let opId: i32 = daeRegisterCustomOp("my_poly" as usize, 7, 1, CUSTOM_OP_POLY, coef as usize, 3, 0.0);',
          "  if (opId < 0) return 5;",
          "  let dm: usize = daeDynamicNew();",
          '  let vx: i32 = daeVar(dm, "x" as usize, 1, 2.0);',
          "  daeEq(dm, daeExprCustom1(dm, opId, daeExprVar(dm, vx)), daeExprVar(dm, vx));",
          "  let xv: ptr<f64> = alloc(8) as ptr<f64>;",
          "  let xp: ptr<f64> = alloc(8) as ptr<f64>;",
          "  let grad: ptr<f64> = alloc(8) as ptr<f64>;",
          "  xv[0] = 2.0; xp[0] = 2.0;",
          "  // res = (1 + 4 + 12) - 2 = 15; d(res)/dx = (2 + 12) - 1 = 13",
          "  let rv: f64 = daeEvalResidual(dm, 0, xv, xp, 0.01);",
          "  let rv2: f64 = daeEvalReverseGrad(dm, 0, xv, xp, 0.01, grad);",
          "  if (absF64(rv - 15.0) > 1e-8 || absF64(rv2 - 15.0) > 1e-8 || absF64(grad[0] - 13.0) > 1e-8) return 6;",
          "",
          "  // 3. Emit flat ModelScript residual code",
          "  let msBuf: usize = alloc(8192);",
          "  let msLen: i32 = daeEmitFlatResidualMs(m, msBuf, 8192);",
          "  if (msLen < 30) return 7;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s156.ms", "-o", "dist/tmp_s156.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s156.wasm"], 0);
      console.log("   OK: daeFromEntity (__ms_sym_*), custom surrogate AD ops, & daeEmitFlatResidualMs verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(157)) {
    console.log("157. Testing std/platform/os/os, src/buf.ms bufNewWithAlloc, & native x86-64 host_time_ns()...");
    const wasmSrc = path.join(pkgDir, "dist", "tmp_s157_w.ms");
    const wasmBin = path.join(pkgDir, "dist", "tmp_s157_w.wasm");
    const elfSrc = path.join(pkgDir, "dist", "tmp_s157_n.ms");
    const elfBin = path.join(pkgDir, "dist", "tmp_s157_n.elf");
    try {
      fs.writeFileSync(
        wasmSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { allocStackNew } from "../std/alloc/allocator";',
          'import { OS_TARGET_WASM, OS_CAP_CLOCK, OS_CAP_CONSOLE, osHasCapability } from "../std/platform/os/os";',
          'import { streamFromOs, STREAM_OS } from "../std/io/streams";',
          'import { bufNewWithAlloc, bufByte, bufI32, bufLen } from "../src/buf";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  if (!osHasCapability(OS_TARGET_WASM, OS_CAP_CLOCK) || !osHasCapability(OS_TARGET_WASM, OS_CAP_CONSOLE)) return 1;",
          "  let s: usize = streamFromOs(OS_TARGET_WASM);",
          "  if (s == 0) return 2;",
          "  let sMem: usize = alloc(256);",
          "  let sa: usize = allocStackNew(sMem, 256);",
          "  let b: usize = bufNewWithAlloc(sa, 32);",
          "  bufByte(b, 65); bufI32(b, 123);",
          "  if (bufLen(b) != 4) return 3;",
          "  let _st: i32 = STREAM_OS;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s157_w.ms", "-o", "dist/tmp_s157_w.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s157_w.wasm"], 0);

      // x86-64 native ELF64 host_time_ns() via SYS_clock_gettime
      run("node", [runWasm, "dist/msx.wasm", "backends/x86_64/elf64.ms", "-o", "dist/arch_x86_64.wasm"]);
      fs.writeFileSync(
        elfSrc,
        [
          '@external("env", "host_time_ns")',
          "declare function host_time_ns(): i64;",
          "",
          "export function main(): i32 {",
          "  let t0: i64 = host_time_ns();",
          "  let acc: i64 = 0;",
          "  for (let i: i32 = 0; i < 100000; i++) { acc += i as i64; }",
          "  let t1: i64 = host_time_ns();",
          "  if (t0 <= 0 || t1 < t0 || acc == 0) return 1;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s157_n.ms", "-o", "dist/tmp_s157_n.elf"]);
      fs.chmodSync(elfBin, 0o755);
      runExpectExit("./dist/tmp_s157_n.elf", [], 0);
      console.log("   OK: std/platform/os/os, bufNewWithAlloc, & x86-64 native host_time_ns() monotonic clock verified");
    } finally {
      for (const p of [wasmSrc, wasmBin, elfSrc, elfBin]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(175)) {
    console.log("175. Testing Compile-time & Runtime Ontology + Reasoner (std/knowledge/ontology.ms, verify-ontology.ms, & DAEModel bridge)...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s173_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s173_ok.wasm");
    const badSrc = path.join(pkgDir, "dist", "tmp_s173_bad.ms");
    const badWasm = path.join(pkgDir, "dist", "tmp_s173_bad.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import { daeActiveEqCount, daeFromEntity, daeSolve, daeStructuralSimplify } from "../std/dae/dae-model";',
          'import {',
          '  ontoAddClass, ontoAddFact, ontoAddSubClass, ontoCheckConnect, ontoClassify,',
          '  ontoCompose, ontoDynamicNew, ontoEmitFlatCheckerMs, ontoEvalRules,',
          '  ontoFromEntity, ontoHasFact, ontoIntern, ontoIsSubtype, ontoRetractToken,',
          '} from "../std/knowledge/ontology";',
          "",
          "entity Component {}",
          "entity ElectricalPin : Component {}",
          "entity ThermalPort : Component {}",
          "entity Resistor : Component {}",
          "",
          "entity GridOntology {",
          "  axiom {",
          "    disjoint(ElectricalPin, ThermalPort);",
          "    transitive(connected);",
          "    domain(hasR, Resistor);",
          "  }",
          "  facts {",
          "    isA(src, VoltageSource);",
          "    connected(src, n1);",
          "    connected(n1, r1);",
          "    hasR(r1, val100);",
          "  }",
          "  rules {",
          "    infer(energized(x), VoltageSource(x));",
          "    infer(energized(y), energized(x), connected(x, y));",
          "    infer(alert(x), overVoltage(x), not(protected(x)));",
          "  }",
          "  require {",
          "    consistent();",
          "    subClass(ElectricalPin, Component);",
          "    hasFact(energized(r1));",
          "    not(hasFact(alert(r1)));",
          "  }",
          "}",
          "",
          "entity BridgeRC {",
          "  vs: f64 = 5.0;",
          "  R: f64 = 100.0;",
          "  C: f64 = 0.01;",
          "  v: f64 = 0.0;",
          "  i: f64 = 0.0;",
          "  equation {",
          "    C * der(v) = i;",
          "    i = (vs - v) / R;",
          "  }",
          "}",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. Static ontology reified from .rodata __ms_sym_ptr()",
          '  let st: usize = ontoFromEntity("GridOntology" as usize, 12);',
          "  if (st == 0) return 1;",
          "  if (!ontoClassify(st)) return 2;",
          "  ontoEvalRules(st);",
          '  let pEnergized: i32 = ontoIntern(st, "energized" as usize, 9);',
          '  let sR1: i32 = ontoIntern(st, "r1" as usize, 2);',
          '  let pResistor: i32 = ontoIntern(st, "Resistor" as usize, 8);',
          "  if (!ontoHasFact(st, pEnergized, sR1, 0, 0)) return 3;",
          "  // domain(hasR, Resistor) => Resistor(r1)",
          "  if (!ontoHasFact(st, pResistor, sR1, 0, 0)) return 4;",
          "",
          "  // 2. Dynamic ontology + provenance-tracked facts + ontoCompose",
          "  let dyn: usize = ontoDynamicNew();",
          '  let dComp: i32 = ontoAddClass(dyn, "Component" as usize, 9);',
          '  let dPin: i32 = ontoAddClass(dyn, "ElectricalPin" as usize, 13);',
          '  let dTherm: i32 = ontoAddClass(dyn, "ThermalPort" as usize, 11);',
          "  ontoAddSubClass(dyn, dPin, dComp);",
          "  ontoAddSubClass(dyn, dTherm, dComp);",
          "  if (!ontoClassify(dyn)) return 5;",
          "  if (!ontoIsSubtype(dyn, dPin, dComp)) return 6;",
          "  if (!ontoCheckConnect(dyn, dPin, dPin)) return 7;",
          "  if (ontoCheckConnect(dyn, dPin, dTherm)) return 8;",
          "",
          "  let composed: usize = ontoCompose(st, dyn);",
          "  if (!ontoClassify(composed)) return 9;",
          '  let cOverV: i32 = ontoIntern(composed, "overVoltage" as usize, 11);',
          '  let cAlert: i32 = ontoIntern(composed, "alert" as usize, 5);',
          '  let cBridge: i32 = ontoIntern(composed, "BridgeRC" as usize, 8);',
          "",
          "  // 3. Co-simulate BridgeRC DAEModel and assert threshold-triggered fact into composed OntologyModel",
          '  let m: usize = daeFromEntity("BridgeRC" as usize, 8);',
          "  if (m == 0) return 10;",
          "  if (daeStructuralSimplify(m) < 1 || daeActiveEqCount(m) != 2) return 11;",
          "  let out: ptr<f64> = alloc(100 * 2 * 8) as ptr<f64>;",
          "  if (daeSolve(m, 1.0, 100, out) != 2) return 12;",
          "  let vEnd: f64 = out[198];",
          "  if (absF64(vEnd - 3.1606) > 0.05) return 13;",
          "  if (vEnd > 3.0) {",
          "    // Assert with provenance token bit 2 (mask 4)",
          "    ontoAddFact(composed, cOverV, cBridge, 0, 0, 4);",
          "  }",
          "  ontoEvalRules(composed);",
          "  if (!ontoHasFact(composed, cAlert, cBridge, 0, 0)) return 14;",
          "",
          "  // Retract token 2 => overVoltage(BridgeRC) & alert(BridgeRC) disappear",
          "  ontoRetractToken(composed, 2);",
          "  if (ontoHasFact(composed, cOverV, cBridge, 0, 0)) return 15;",
          "",
          "  // 4. Flat zero-alloc checker codegen",
          "  let flatBuf: usize = alloc(2048);",
          "  let flatLen: i32 = ontoEmitFlatCheckerMs(dyn, flatBuf, 2048);",
          "  if (flatLen < 40) return 16;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s173_ok.ms", "-o", "dist/tmp_s173_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s173_ok.wasm"], 0);

      // Negative compile-time test: disjointness violation must fail compilation
      fs.writeFileSync(
        badSrc,
        [
          "entity BadOntology {",
          "  axiom {",
          "    disjoint(VoltageSource, CurrentSource);",
          "  }",
          "  facts {",
          "    isA(badNode, VoltageSource);",
          "    isA(badNode, CurrentSource);",
          "  }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s173_bad.ms", "-o", "dist/tmp_s173_bad.wasm"], 1);
      console.log("   OK: Compile-time verify-ontology, static/dynamic/composed OntologyModel, & DAEModel bridge verified");
    } finally {
      for (const p of [okSrc, okWasm, badSrc, badWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(186)) {
    console.log("186. Testing OWL 2 EL++/Cardinality (Octagon), OML Bundle/ReifiedRelation, & Turtle (.ttl) I/O...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s176_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s176_ok.wasm");
    const badSrc = path.join(pkgDir, "dist", "tmp_s176_bad.ms");
    const badWasm = path.join(pkgDir, "dist", "tmp_s176_bad.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import {',
          '  ontoAddAllValuesFrom, ontoAddExactCard, ontoAddFact, ontoAddReifiedRelation,',
          '  ontoCheckBundle, ontoClassify, ontoDynamicNew, ontoEmitTurtle, ontoEvalRules,',
          '  ontoFindSymbol, ontoHasFact, ontoIntern, ontoIsSubtype, ontoLoadTurtle,',
          '} from "../std/knowledge/ontology";',
          "",
          "entity TwoPort {}",
          "entity Resistor : TwoPort {}",
          "entity Pin {}",
          "",
          "entity CircuitBundle {",
          "  axiom {",
          "    reifiedRelation(hasPin, TwoPort, Pin);",
          "    allValuesFrom(TwoPort, hasPin, Pin);",
          "    exactCard(Resistor, hasPin, 2);",
          "    propertyChain(feeds, feeds, reaches2Hop);",
          "    irreflexive(feeds);",
          "  }",
          "  facts {",
          "    isA(r1, Resistor);",
          "    hasPin(r1, p1);",
          "    hasPin(r1, p2);",
          "    feeds(src, r1);",
          "    feeds(r1, c1);",
          "  }",
          "  require {",
          "    closedWorld();",
          "    hasFact(Pin(p1));",
          "    hasFact(reaches2Hop(src, c1));",
          "  }",
          "}",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. Turtle (.ttl) import -> classify -> rule eval -> Turtle export",
          "  let o: usize = ontoDynamicNew();",
          '  let ttl: ptr<u8> = "@prefix ex: <http://example.org/sys#> .\\n@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\\n@prefix owl: <http://www.w3.org/2002/07/owl#> .\\nex:Sensor rdfs:subClassOf ex:Device .\\nex:Actuator owl:disjointWith ex:Sensor .\\nex:s1 a ex:Sensor .\\nex:monitors a owl:FunctionalProperty .\\nex:s1 ex:monitors ex:motor1 .\\n" as ptr<u8>;',
          "  let ttlLen: i32 = 0;",
          "  while (ttl[ttlLen] != 0) ttlLen += 1;",
          "  let loaded: i32 = ontoLoadTurtle(o, ttl as usize, ttlLen);",
          "  if (loaded < 5) return 1;",
          "  if (!ontoClassify(o)) return 2;",
          '  let idSensor: i32 = ontoFindSymbol(o, "Sensor" as usize, 6);',
          '  let idDevice: i32 = ontoFindSymbol(o, "Device" as usize, 6);',
          '  let idMonitors: i32 = ontoFindSymbol(o, "monitors" as usize, 8);',
          '  let idS1: i32 = ontoFindSymbol(o, "s1" as usize, 2);',
          '  let idMotor1: i32 = ontoFindSymbol(o, "motor1" as usize, 6);',
          "  if (!ontoIsSubtype(o, idSensor, idDevice)) return 3;",
          "  if (!ontoHasFact(o, idMonitors, idS1, idMotor1, 0)) return 4;",
          "",
          "  // Export back to Turtle",
          "  let outTtl: usize = alloc(4096);",
          "  let outLen: i32 = ontoEmitTurtle(o, outTtl, 4096);",
          "  if (outLen < 80) return 5;",
          "",
          "  // 2. Runtime OML bundle + exactCard(2) + allValuesFrom",
          "  let b: usize = ontoDynamicNew();",
          '  let cTwoPort: i32 = ontoIntern(b, "TwoPort" as usize, 7);',
          '  let cPin: i32 = ontoIntern(b, "Pin" as usize, 3);',
          '  let rHasPin: i32 = ontoIntern(b, "hasPin" as usize, 6);',
          '  let iR1: i32 = ontoIntern(b, "r1" as usize, 2);',
          '  let iP1: i32 = ontoIntern(b, "p1" as usize, 2);',
          '  let iP2: i32 = ontoIntern(b, "p2" as usize, 2);',
          '  let pIsA: i32 = ontoIntern(b, "isA" as usize, 3);',
          "  ontoAddReifiedRelation(b, rHasPin, cTwoPort, cPin);",
          "  ontoAddAllValuesFrom(b, cTwoPort, rHasPin, cPin);",
          "  ontoAddExactCard(b, cTwoPort, rHasPin, 2);",
          "  ontoAddFact(b, pIsA, iR1, cTwoPort, 0, 1);",
          "  ontoAddFact(b, rHasPin, iR1, iP1, 0, 1);",
          "  // Missing 2nd pin => closed-world bundle must fail",
          "  if (ontoCheckBundle(b)) return 6;",
          "  ontoAddFact(b, rHasPin, iR1, iP2, 0, 1);",
          "  ontoEvalRules(b);",
          "  if (!ontoCheckBundle(b)) return 7;",
          "  if (!ontoHasFact(b, cPin, iP2, 0, 0)) return 8;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s176_ok.ms", "-o", "dist/tmp_s176_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s176_ok.wasm"], 0);

      // Negative compile-time test: Octagon catches minCard(Sub, R, 3) vs maxCard(Super, R, 2)
      fs.writeFileSync(
        badSrc,
        [
          "entity Super {}",
          "entity Sub : Super {}",
          "entity BadCard {",
          "  axiom {",
          "    maxCard(Super, hasPin, 2);",
          "    minCard(Sub, hasPin, 3);",
          "  }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s176_bad.ms", "-o", "dist/tmp_s176_bad.wasm"], 1);
      console.log("   OK: OWL 2 EL++/Cardinality (Octagon), OML Bundle/ReifiedRelation, & Turtle (.ttl) I/O verified");
    } finally {
      for (const p of [okSrc, okWasm, badSrc, badWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(179)) {
    console.log("179. Testing SysML v2 / BFO Space-Time TemporalIntervals (Octagon) + DAEModel Hybrid Reconciliation...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s179_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s179_ok.wasm");
    const badSrc = path.join(pkgDir, "dist", "tmp_s179_bad.ms");
    const badWasm = path.join(pkgDir, "dist", "tmp_s179_bad.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import { daeFromEntity, daeSolve, daeStructuralSimplify } from "../std/dae/dae-model";',
          'import {',
          '  ontoAddFact, ontoClassify, ontoEmitTurtle, ontoEvalRules,',
          '  ontoFromEntity, ontoHasFact, ontoIntern,',
          '} from "../std/knowledge/ontology";',
          "",
          "entity MaterialArtifact {}",
          "entity Capacitor : MaterialArtifact {}",
          "entity Resistor : MaterialArtifact {}",
          "entity Process {}",
          "entity TemporalInterval {}",
          "",
          "entity SpaceTimeCircuitOnto {",
          "  axiom {",
          "    disjoint(MaterialArtifact, Process);",
          "    reifiedRelation(participatesIn, MaterialArtifact, Process);",
          "    reifiedRelation(occupiesTime, Process, TemporalInterval);",
          "    exactCard(Process, occupiesTime, 1);",
          "    temporalInterval(T_0_1, 0, 1000);",
          "    temporalInterval(T_1_2, 1000, 2000);",
          "    happensBefore(T_0_1, T_1_2);",
          "    maxDuration(T_0_1, 1000);",
          "    transitive(precedes);",
          "    irreflexive(precedes);",
          "  }",
          "  facts {",
          "    isA(c1, Capacitor);",
          "    isA(r1, Resistor);",
          "    isA(ChargePhase, Process);",
          "    isA(DischargePhase, Process);",
          "    isA(T_0_1, TemporalInterval);",
          "    isA(T_1_2, TemporalInterval);",
          "    participatesIn(c1, ChargePhase);",
          "    participatesIn(c1, DischargePhase);",
          "    occupiesTime(ChargePhase, T_0_1);",
          "    occupiesTime(DischargePhase, T_1_2);",
          "    precedes(ChargePhase, DischargePhase);",
          "  }",
          "  rules {",
          "    infer(requiresTransition(p), participatesIn(c, p), overVoltage(c));",
          "    infer(downstreamAffected(p2), requiresTransition(p1), precedes(p1, p2));",
          "  }",
          "  require {",
          "    consistent();",
          "    closedWorld();",
          "  }",
          "}",
          "",
          "entity ChargePhaseDAE {",
          "  vs: f64 = 5.0;",
          "  R: f64 = 100.0;",
          "  C: f64 = 0.01;",
          "  v: f64 = 0.0;",
          "  i: f64 = 0.0;",
          "  equation {",
          "    C * der(v) = i;",
          "    i = (vs - v) / R;",
          "  }",
          "}",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          '  let onto: usize = ontoFromEntity("SpaceTimeCircuitOnto" as usize, 20);',
          "  if (onto == 0) return 1;",
          "  if (!ontoClassify(onto)) return 2;",
          "",
          '  let dae: usize = daeFromEntity("ChargePhaseDAE" as usize, 14);',
          "  if (dae == 0) return 3;",
          "  if (daeStructuralSimplify(dae) < 1) return 4;",
          "  let out: ptr<f64> = alloc(100 * 2 * 8) as ptr<f64>;",
          "  if (daeSolve(dae, 1.0, 100, out) != 2) return 5;",
          "  let vAt1s: f64 = out[198];",
          "  if (absF64(vAt1s - 3.1606) > 0.05) return 6;",
          "  if (vAt1s > 3.0) {",
          '    let pOverV: i32 = ontoIntern(onto, "overVoltage" as usize, 11);',
          '    let iC1: i32 = ontoIntern(onto, "c1" as usize, 2);',
          "    ontoAddFact(onto, pOverV, iC1, 0, 0, 8);",
          "  }",
          "  ontoEvalRules(onto);",
          '  let pDown: i32 = ontoIntern(onto, "downstreamAffected" as usize, 18);',
          '  let iDischarge: i32 = ontoIntern(onto, "DischargePhase" as usize, 14);',
          "  if (!ontoHasFact(onto, pDown, iDischarge, 0, 0)) return 7;",
          "  let ttlBuf: usize = alloc(4096);",
          "  if (ontoEmitTurtle(onto, ttlBuf, 4096) < 80) return 8;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s179_ok.ms", "-o", "dist/tmp_s179_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s179_ok.wasm"], 0);

      // Negative compile-time test: Octagon rejects impossible happensBefore(T1, T2) schedule
      fs.writeFileSync(
        badSrc,
        [
          "entity BadSchedule {",
          "  axiom {",
          "    temporalInterval(T1, 1000, 2000);",
          "    temporalInterval(T2, 500, 900);",
          "    happensBefore(T1, T2);",
          "  }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s179_bad.ms", "-o", "dist/tmp_s179_bad.wasm"], 1);
      console.log("   OK: SysML v2 / BFO Space-Time TemporalIntervals (Octagon) + DAEModel reconciliation verified");
    } finally {
      for (const p of [okSrc, okWasm, badSrc, badWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(183)) {
    console.log("183. Testing Vtable/EH (runtime/{vtable,eh}), Complex64+FLWOR (math/complex, data/flwor), & OWL2 Tableau+KerML...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s183_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s183_ok.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import { Complex64, cxAbs, cxAdd, cxDiv, cxMul, cxNew } from "../std/math/complex";',
          'import { daeDynamicNew, daeEq, daeExprConst, daeSolve, daeStructuralSimplify, daeVar } from "../std/dae/dae-model";',
          'import {',
          '  FLWOR_SUM, FlworTuple, flworBuildDaeWeightedSum, flworGroupAdd,',
          '  flworGroupGet, flworGroupNew, flworReduceDense, flworSparseJoinReduce,',
          '} from "../std/data/flwor";',
          'import {',
          '  tabAddAll, tabAddDisjoint, tabAddSome, tabAddSubClass, tabAddUnion,',
          '  tabCheckSat, tabCheckSubsumes, tabNew,',
          '} from "../std/verify/tableau";',
          'import { ontoAddRedefines, ontoAddSubClass, ontoAddSubsets, ontoDynamicNew, ontoIntern, ontoIsSubtype } from "../std/knowledge/ontology";',
          'import { vtAddSubtype, vtAllocObject, vtBindMethod, vtFinalize, vtInstanceOf, vtNew, vtResolveMethod } from "../std/platform/runtime/vtable";',
          'import { ehCatch, ehNew, ehPushTry, ehRegisterDefer, ehThrow, ehUnwoundCount } from "../std/platform/runtime/eh";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. Pillar 1: Vtable + O(1) instanceof + Shadow-Frame EH unwinding",
          "  let vt: usize = vtNew();",
          "  vtAddSubtype(vt, 1, 2);",
          "  vtAddSubtype(vt, 2, 3);",
          "  vtFinalize(vt);",
          "  vtBindMethod(vt, 3, 0, 42);",
          "  let obj: usize = vtAllocObject(3, 16);",
          "  if (!vtInstanceOf(vt, obj, 1)) return 1;",
          "  if (vtInstanceOf(vt, obj, 4)) return 2;",
          "  if (vtResolveMethod(vt, obj, 0) != 42) return 3;",
          "",
          "  let eh: usize = ehNew();",
          "  ehPushTry(eh, 99);",
          "  ehRegisterDefer(eh, 1, 0);",
          "  ehPushTry(eh, 55);",
          "  ehRegisterDefer(eh, 2, 0);",
          "  ehThrow(eh, 99, 0);",
          "  if (ehUnwoundCount(eh) != 2) return 4;",
          "  if (!ehCatch(eh, 99)) return 5;",
          "",
          "  // 2. Pillar 2: Complex64 phasor + FLWOR reductions + DAE weighted sum",
          "  let z1: Complex64 = cxNew(3.0, 4.0);",
          "  let z2: Complex64 = cxNew(1.0, -2.0);",
          "  let zMul: Complex64 = cxMul(z1, z2);",
          "  let zDiv: Complex64 = cxDiv(zMul, z2);",
          "  if (absF64(cxAbs(z1) - 5.0) > 1e-6) return 6;",
          "  if (absF64(zDiv.re - 3.0) > 1e-6 || absF64(zDiv.im - 4.0) > 1e-6) return 7;",
          "",
          "  let vals: ptr<f64> = alloc(32) as ptr<f64>;",
          "  let mask: ptr<i32> = alloc(16) as ptr<i32>;",
          "  vals[0] = 10.0; vals[1] = 20.0; vals[2] = 30.0; vals[3] = 40.0;",
          "  mask[0] = 1; mask[1] = 0; mask[2] = 1; mask[3] = 1;",
          "  if (absF64(flworReduceDense(FLWOR_SUM, 0, 4, vals, mask) - 80.0) > 1e-6) return 8;",
          "",
          "  let grp: usize = flworGroupNew(16);",
          "  flworGroupAdd(grp, FLWOR_SUM, 7, 12.5);",
          "  flworGroupAdd(grp, FLWOR_SUM, 7, 7.5);",
          "  if (absF64(flworGroupGet(grp, 7, 0.0) - 20.0) > 1e-6) return 9;",
          "",
          "  let dm: usize = daeDynamicNew();",
          '  let x0: i32 = daeVar(dm, "x0" as usize, 2, 1.0);',
          '  let x1: i32 = daeVar(dm, "x1" as usize, 2, 2.0);',
          "  let vIds: ptr<i32> = alloc(8) as ptr<i32>;",
          "  vIds[0] = x0; vIds[1] = x1;",
          "  let sumExpr: i32 = flworBuildDaeWeightedSum(dm, 2, vIds, 0 as ptr<f64>, 0 as ptr<i32>);",
          "  // x0 + x1 = 10.0, x0 = 3.0 => x1 = 7.0",
          "  daeEq(dm, sumExpr, daeExprConst(dm, 10.0));",
          "  daeEq(dm, daeExprVar(dm, x0), daeExprConst(dm, 3.0));",
          "  if (daeStructuralSimplify(dm) < 1) return 10;",
          "",
          "  // 3. Pillar 3: OWL 2 DL Open-World Tableau + KerML subsets/redefines",
          "  let tb: usize = tabNew();",
          "  // C(1) <= exists R(0).D(2) and C(1) <= forall R(0).E(3) with disjoint(D(2), E(3)) => C unsatisfiable!",
          "  tabAddSome(tb, 1, 0, 2);",
          "  tabAddAll(tb, 1, 0, 3);",
          "  tabAddDisjoint(tb, 2, 3);",
          "  if (tabCheckSat(tb, 1)) return 11;",
          "  // U(4) <= A(5) u B(6) with disjoint(A(5), B(6)) => U is satisfiable, and U subsumes via branch!",
          "  tabAddUnion(tb, 4, 5, 6);",
          "  tabAddDisjoint(tb, 5, 6);",
          "  tabAddSubClass(tb, 5, 7);",
          "  tabAddSubClass(tb, 6, 7);",
          "  if (!tabCheckSat(tb, 4)) return 12;",
          "  if (!tabCheckSubsumes(tb, 4, 7)) return 13;",
          "",
          "  let ko: usize = ontoDynamicNew();",
          '  let cPort: i32 = ontoIntern(ko, "Port" as usize, 4);',
          '  let cElecPort: i32 = ontoIntern(ko, "ElecPort" as usize, 8);',
          '  let fPin: i32 = ontoIntern(ko, "pin" as usize, 3);',
          '  let fAcPin: i32 = ontoIntern(ko, "acPin" as usize, 5);',
          "  ontoAddSubClass(ko, cElecPort, cPort);",
          "  if (!ontoAddSubsets(ko, fAcPin, fPin)) return 14;",
          "  if (!ontoAddRedefines(ko, fAcPin, fPin, cElecPort, cPort)) return 15;",
          "  if (ontoAddRedefines(ko, fAcPin, fPin, cPort, cElecPort)) return 16;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s183_ok.ms", "-o", "dist/tmp_s183_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s183_ok.wasm"], 0);
      console.log("   OK: Vtable/EH, Complex64+FLWOR, & OWL2 Tableau+KerML verified");
    } finally {
      for (const p of [okSrc, okWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(184)) {
    console.log("184. Testing Julia Multiple Dispatch, Java Monitor (synchronized), & MATLAB Backslash/Slice/Transpose...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s184_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s184_ok.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import {',
          '  tensor1D, tensor2D, tensorBackslash, tensorGet1, tensorGet2,',
          '  tensorSet1, tensorSet2, tensorSlice2D, tensorTranspose2D,',
          '} from "../std/tensor/tensor";',
          'import {',
          '  vtAddSubtype, vtAllocObject, vtFinalize, vtMonitorEnter, vtMonitorExit,',
          '  vtNew, vtRegisterMulti, vtResolveMulti,',
          '} from "../std/platform/runtime/vtable";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. Julia Multiple Dispatch + Java Monitor",
          "  let vt: usize = vtNew();",
          "  // 1=Number, 2=Real, 3=Float64, 4=Int64",
          "  vtAddSubtype(vt, 1, 2);",
          "  vtAddSubtype(vt, 2, 3);",
          "  vtAddSubtype(vt, 2, 4);",
          "  vtFinalize(vt);",
          "",
          "  let sig: ptr<i32> = alloc(16) as ptr<i32>;",
          "  sig[0] = 2; sig[1] = 2; vtRegisterMulti(vt, 1, 2, sig, 10); // (Real, Real)",
          "  sig[0] = 3; sig[1] = 2; vtRegisterMulti(vt, 1, 2, sig, 20); // (Float64, Real)",
          "  sig[0] = 3; sig[1] = 3; vtRegisterMulti(vt, 1, 2, sig, 30); // (Float64, Float64)",
          "  sig[0] = 2; sig[1] = 4; vtRegisterMulti(vt, 1, 2, sig, 50); // (Real, Int64)",
          "",
          "  let args: ptr<i32> = alloc(16) as ptr<i32>;",
          "  args[0] = 3; args[1] = 3; // (Float64, Float64) -> 30",
          "  if (vtResolveMulti(vt, 1, 2, args) != 30) return 1;",
          "  args[0] = 4; args[1] = 4; // (Int64, Int64) -> 50 (Real, Int64 beats Real, Real)",
          "  if (vtResolveMulti(vt, 1, 2, args) != 50) return 2;",
          "  args[0] = 3; args[1] = 4; // (Float64, Int64) -> ambiguous between (Float64, Real) and (Real, Int64) => -1",
          "  if (vtResolveMulti(vt, 1, 2, args) != -1) return 3;",
          "",
          "  let obj: usize = vtAllocObject(3, 8);",
          "  vtMonitorEnter(obj);",
          "  vtMonitorExit(obj);",
          "",
          "  // 2. MATLAB A \\ b, Transpose A', & Slice A[0:2, 1:2]",
          "  let A: usize = tensor2D(2, 2);",
          "  tensorSet2(A, 0, 0, 2.0); tensorSet2(A, 0, 1, 1.0);",
          "  tensorSet2(A, 1, 0, 1.0); tensorSet2(A, 1, 1, 3.0);",
          "  let b: usize = tensor1D(2);",
          "  tensorSet1(b, 0, 5.0); tensorSet1(b, 1, 10.0);",
          "  let x: usize = tensorBackslash(A, b);",
          "  if (x == 0) return 4;",
          "  if (absF64(tensorGet1(x, 0) - 1.0) > 1e-9 || absF64(tensorGet1(x, 1) - 3.0) > 1e-9) return 5;",
          "",
          "  let At: usize = tensorTranspose2D(A);",
          "  if (absF64(tensorGet2(At, 0, 1) - 1.0) > 1e-9 || absF64(tensorGet2(At, 1, 0) - 1.0) > 1e-9) return 6;",
          "  let S: usize = tensorSlice2D(A, 0, 2, 1, 2);",
          "  if (absF64(tensorGet2(S, 0, 0) - 1.0) > 1e-9 || absF64(tensorGet2(S, 1, 0) - 3.0) > 1e-9) return 7;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s184_ok.ms", "-o", "dist/tmp_s184_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s184_ok.wasm"], 0);
      console.log("   OK: Julia Multiple Dispatch, Java Monitor, & MATLAB Backslash/Slice/Transpose verified");
    } finally {
      for (const p of [okSrc, okWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(185)) {
    console.log("185. Testing C++ Span<T>, TS Option/Result & is-narrowing (std/{collections/span,core/result,runtime/vtable})...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s185_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s185_ok.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import { spanF64Get, spanF64New, spanF64Set, spanF64Subspan } from "../std/collections/span";',
          'import {',
          '  Option, Result, optNone, optSome,',
          '  resErr, resOk,',
          '} from "../std/core/result";',
          'import { vtAddSubtype, vtAllocObject, vtFinalize, vtNarrow, vtNew } from "../std/platform/runtime/vtable";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. C++20 SpanF64 + subspan + bounds check",
          "  let buf: usize = alloc(4 * 8);",
          "  let sp: usize = spanF64New(buf, 4);",
          "  spanF64Set(sp, 0, 1.0); spanF64Set(sp, 1, 2.0); spanF64Set(sp, 2, 3.0); spanF64Set(sp, 3, 4.0);",
          "  let sub: usize = spanF64Subspan(sp, 1, 2);",
          "  if (sub == 0) return 1;",
          "  if (absF64(spanF64Get(sub, 0, -1.0) - 2.0) > 1e-9) return 2;",
          "  if (absF64(spanF64Get(sub, 1, -1.0) - 3.0) > 1e-9) return 3;",
          "  if (absF64(spanF64Get(sub, 5, -99.0) + 99.0) > 1e-9) return 4;",
          "  if (spanF64Subspan(sp, 2, 5) != 0) return 5;",
          "",
          "  // 2. TS Option / Result & nullish coalescing",
          "  let o1: Option<i32> = optSome<i32>(42);",
          "  let o2: Option<i32> = optNone<i32>(0);",
          "  if (o1.unwrapOr(7) != 42 || o2.unwrapOr(7) != 7) return 6;",
          "  let r1: Result<f64> = resOk<f64>(3.5);",
          "  let r2: Result<f64> = resErr<f64>(0.0, 404);",
          "  if (absF64(r1.unwrapOr(0.0) - 3.5) > 1e-9 || absF64(r2.unwrapOr(9.5) - 9.5) > 1e-9) return 7;",
          "",
          "  // 3. TS `is` narrowing (`vtNarrow`)",
          "  let vt: usize = vtNew();",
          "  vtAddSubtype(vt, 1, 2);",
          "  vtFinalize(vt);",
          "  let obj: usize = vtAllocObject(2, 8);",
          "  if (vtNarrow(vt, obj, 1) != obj) return 8;",
          "  if (vtNarrow(vt, obj, 3) != 0) return 9;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s185_ok.ms", "-o", "dist/tmp_s185_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s185_ok.wasm"], 0);
      console.log("   OK: C++ Span<T>, TS Option/Result & is-narrowing verified");
    } finally {
      for (const p of [okSrc, okWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(187)) {
    console.log("187. Testing C++ Struct Operator Overloading (Complex64, Vec4f64), Zig SIMD, & Julia Multi-Dispatch Cache...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s187_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s187_ok.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import { absF64 } from "../std/math/ad/dual-unboxed";',
          'import { Complex64, Complex64__opAdd, Complex64__opDiv, Complex64__opMul, cxNew } from "../std/math/complex";',
          'import { Vec4f64, Vec4f64__opAdd, Vec4f64__opMul, vec4Dot, vec4Fma, vec4Hsum, vec4New, vec4Splat } from "../std/math/simd";',
          'import { vtAddSubtype, vtFinalize, vtNew, vtNewMultiCache, vtRegisterMulti, vtResolveMultiCached } from "../std/platform/runtime/vtable";',
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. C++ / MATLAB infix struct operator overloading (+, *, /) on Complex64",
          "  let z1: Complex64 = cxNew(3.0, 4.0);",
          "  let z2: Complex64 = cxNew(1.0, -2.0);",
          "  let zSum: Complex64 = z1 + z2;",
          "  let zProd: Complex64 = z1 * z2;",
          "  let zQuot: Complex64 = zProd / z2;",
          "  if (absF64(zSum.re - 4.0) > 1e-9 || absF64(zSum.im - 2.0) > 1e-9) return 1;",
          "  if (absF64(zQuot.re - 3.0) > 1e-6 || absF64(zQuot.im - 4.0) > 1e-6) return 2;",
          "",
          "  // 2. Zig @Vector-style Vec4f64 with infix + and *",
          "  let va: Vec4f64 = vec4New(1.0, 2.0, 3.0, 4.0);",
          "  let vb: Vec4f64 = vec4Splat(2.0);",
          "  let vc: Vec4f64 = (va + vb) * vb;",
          "  if (absF64(vec4Hsum(vc) - 36.0) > 1e-9) return 3;",
          "  if (absF64(vec4Dot(va, vb) - 20.0) > 1e-9) return 4;",
          "  if (absF64(vec4Hsum(vec4Fma(va, vb, va)) - 30.0) > 1e-9) return 5;",
          "",
          "  // 3. Julia multi-dispatch inline cache",
          "  let vt: usize = vtNew();",
          "  vtAddSubtype(vt, 1, 2);",
          "  vtAddSubtype(vt, 2, 3);",
          "  vtFinalize(vt);",
          "  let sig: ptr<i32> = alloc(8) as ptr<i32>;",
          "  sig[0] = 2; sig[1] = 2; vtRegisterMulti(vt, 1, 2, sig, 10);",
          "  sig[0] = 3; sig[1] = 2; vtRegisterMulti(vt, 1, 2, sig, 20);",
          "  let cache: usize = vtNewMultiCache();",
          "  if (vtResolveMultiCached(vt, cache, 1, 3, 2) != 20) return 6;",
          "  if (vtResolveMultiCached(vt, cache, 1, 3, 2) != 20) return 7;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s187_ok.ms", "-o", "dist/tmp_s187_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s187_ok.wasm"], 0);
      console.log("   OK: C++ Struct Operator Overloading, Zig Vec4f64 SIMD, & Julia Multi-Dispatch Cache verified");
    } finally {
      for (const p of [okSrc, okWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(188)) {
    console.log("188. Testing Spring-like DI (@Managed, @Module, @Provide, @Inject, @Singleton/@Transient, @Default, @Named)...");
    const okSrc = path.join(pkgDir, "dist", "tmp_s188_ok.ms");
    const okWasm = path.join(pkgDir, "dist", "tmp_s188_ok.wasm");
    const badSrc = path.join(pkgDir, "dist", "tmp_s188_bad.ms");
    const badWasm = path.join(pkgDir, "dist", "tmp_s188_bad.wasm");
    try {
      fs.writeFileSync(
        okSrc,
        [
          'import { alloc, arenaInit } from "../stage0/arena";',
          'import {',
          '  DI_SCOPE_SINGLETON, DI_SCOPE_TRANSIENT, diAddDependency, diAddSubtype,',
          '  diDestroyCount, diGetCached, diGetDestroyLifo, diHasCached, diNew,',
          '  diRegister, diResolve, diSetCached, diVerifyGraph,',
          '} from "../std/platform/runtime/di";',
          "",
          "entity WorldEnv { g: f64 = 9.81; }",
          "",
          "@Managed",
          "@Default",
          "entity LunarEnv : WorldEnv { g: f64 = 1.62; }",
          "",
          "@Managed",
          '@Named("earth")',
          "entity EarthEnv : WorldEnv { g: f64 = 9.81; }",
          "",
          "@Managed",
          "entity HydroPipe {",
          "  @Inject",
          "  inject {",
          "    env(WorldEnv);",
          "  }",
          "  dz: f64 = 5.0;",
          "}",
          "",
          "let initCalls: i32 = 0;",
          "function initSvc(ptrVal: usize): void {",
          "  initCalls += 1;",
          "  store<i32>(ptrVal, 777);",
          "}",
          "",
          '@Provide(initMethod: "initSvc", destroyMethod: "closeSvc")',
          "@Singleton",
          "function provideSingletonSvc(): usize {",
          "  return alloc(16);",
          "}",
          "",
          "@Provide",
          "@Transient",
          "function provideTransientSvc(): usize {",
          "  return alloc(16);",
          "}",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. @Singleton @Provide inter-method memoization + initMethod",
          "  let s1: usize = provideSingletonSvc();",
          "  let s2: usize = provideSingletonSvc();",
          "  if (s1 == 0 || s1 != s2) return 1;",
          "  if (initCalls != 1 || load<i32>(s1) != 777) return 2;",
          "",
          "  // 2. @Transient @Provide produces distinct instances",
          "  let t1: usize = provideTransientSvc();",
          "  let t2: usize = provideTransientSvc();",
          "  if (t1 == 0 || t2 == 0 || t1 == t2) return 3;",
          "",
          "  // 3. Runtime DiContainer: subtype + @Default + @Named + Tarjan SCC + LIFO destroy",
          "  let di: usize = diNew();",
          "  diAddSubtype(di, 1, 2); // LunarEnv(2) <: WorldEnv(1)",
          "  diAddSubtype(di, 1, 3); // EarthEnv(3) <: WorldEnv(1)",
          '  let pLunar: i32 = diRegister(di, 2, "lunar" as usize, 5, DI_SCOPE_SINGLETON, 1, 10, 100, 200);',
          '  let pEarth: i32 = diRegister(di, 3, "earth" as usize, 5, DI_SCOPE_TRANSIENT, 0, 11, 101, 201);',
          "  let pPipe: i32 = diRegister(di, 4, 0, 0, DI_SCOPE_SINGLETON, 0, 12, 0, 202);",
          "  diAddDependency(di, pPipe, 1, 0, 0);",
          "  if (!diVerifyGraph(di)) return 4;",
          "  if (diResolve(di, 1, 0, 0) != pLunar) return 5;",
          '  if (diResolve(di, 1, "earth" as usize, 5) != pEarth) return 6;',
          "  diSetCached(di, pLunar, s1);",
          "  diSetCached(di, pPipe, t1);",
          "  if (!diHasCached(di, pLunar) || diGetCached(di, pLunar) != s1) return 7;",
          "  if (diDestroyCount(di) != 2 || diGetDestroyLifo(di, 0) != 202 || diGetDestroyLifo(di, 1) != 200) return 8;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s188_ok.ms", "-o", "dist/tmp_s188_ok.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s188_ok.wasm"], 0);

      // Negative compile-time test: circular @Inject dependency fails compilation
      fs.writeFileSync(
        badSrc,
        [
          "@Managed",
          "entity CycleA { @Inject inject { b(CycleB); } }",
          "@Managed",
          "entity CycleB { @Inject inject { a(CycleA); } }",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s188_bad.ms", "-o", "dist/tmp_s188_bad.wasm"], 1);
      console.log("   OK: Spring-like DI (@Managed, @Module, @Provide, @Inject, @Singleton/@Transient, @Default, @Named) verified");
    } finally {
      for (const p of [okSrc, okWasm, badSrc, badWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(197)) {
    console.log("197. Testing DI destroyMethod defer + diResolveAll + @Inject field, @advected daeAddAdvectedMix, and Zig errdefer...");
    const srcPath = path.join(pkgDir, "dist/tmp_s197.ms");
    const wasmPath = path.join(pkgDir, "dist/tmp_s197.wasm");
    try {
      fs.writeFileSync(
        srcPath,
        [
          'import { arenaInit, alloc } from "../stage0/arena";',
          'import { diNew, diAddSubtype, diRegister, diResolveAll, DI_SCOPE_SINGLETON } from "../std/platform/runtime/di";',
          'import { daeNew, daeVar, daeAddAdvectedMix, daeEqCount } from "../std/dae/dae-model";',
          "declare function host_print(ptr: usize, len: i32): void;",
          "",
          "let errCleanupCount: i32 = 0;",
          "",
          "function workWithErrDefer(fail: i32): i32 {",
          "  errdefer { errCleanupCount += 1; }",
          "  if (fail != 0) return -1;",
          "  return 0;",
          "}",
          "",
          "function initSvc(p: usize): void { store<i32>(p, 42); }",
          'function destroySvc(p: usize): void { host_print("DI_DESTROYED" as usize, 12); }',
          "",
          "@Singleton",
          '@Provide(initMethod: "initSvc", destroyMethod: "destroySvc")',
          "function provideSvc(): usize {",
          "  return alloc(8);",
          "}",
          "",
          "@Managed",
          "entity Env {}",
          "",
          "@Managed",
          "entity Consumer {",
          "  @Inject env: Env;",
          "}",
          "",
          "export function main(): i32 {",
          "  arenaInit(32);",
          "  // 1. errdefer: runs on non-zero return, skipped on 0 return",
          "  if (workWithErrDefer(0) != 0 || errCleanupCount != 0) return 1;",
          "  if (workWithErrDefer(-1) != -1 || errCleanupCount != 1) return 2;",
          "",
          "  // 2. diResolveAll multi-bean injection",
          "  let di: usize = diNew();",
          "  diAddSubtype(di, 1, 2);",
          "  diAddSubtype(di, 1, 3);",
          "  let p1: i32 = diRegister(di, 2, 0, 0, DI_SCOPE_SINGLETON, 0, 10, 0, 0);",
          "  let p2: i32 = diRegister(di, 3, 0, 0, DI_SCOPE_SINGLETON, 0, 11, 0, 0);",
          "  let outPtr: ptr<i32> = alloc(16) as ptr<i32>;",
          "  let found: i32 = diResolveAll(di, 1, outPtr, 4);",
          "  if (found != 2 || outPtr[0] != p1 || outPtr[1] != p2) return 3;",
          "",
          "  // 3. @advected(by: m_flow) C-infinity regularized mixing equation",
          "  let m: usize = daeNew();",
          "  let flows: ptr<i32> = alloc(8) as ptr<i32>;",
          "  let props: ptr<i32> = alloc(8) as ptr<i32>;",
          '  flows[0] = daeVar(m, "m0" as usize, 2, 2.0);',
          '  flows[1] = daeVar(m, "m1" as usize, 2, -2.0);',
          '  props[0] = daeVar(m, "h0" as usize, 2, 100.0);',
          '  props[1] = daeVar(m, "h1" as usize, 2, 50.0);',
          "  let mixId: i32 = daeAddAdvectedMix(m, 2, flows, props, 1e-6);",
          "  if (mixId < 0 || daeEqCount(m) != 1) return 4;",
          "",
          "  // 4. @Provide with destroyMethod (defer emits destroySvc on main exit)",
          "  let svc: usize = provideSvc();",
          "  if (svc == 0 || load<i32>(svc) != 42) return 5;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s197.ms", "-o", "dist/tmp_s197.wasm"]);
      const out = execFileSync("node", [runWasm, "dist/tmp_s197.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.ok(out.includes("DI_DESTROYED"), `Expected destroyMethod defer output, got: ${out}`);
      console.log("   OK: destroyMethod defer, diResolveAll, @Inject field, daeAddAdvectedMix, and errdefer verified");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(198)) {
    console.log("198. Testing compiler review regression fixes (arena chunk-reset, printI32 INT32_MIN, regalloc loop liveness, struct align, nominal newtype, ptr/bool, definite return)...");
    const posSrc = path.join(pkgDir, "dist", "tmp_s198_pos.ms");
    const posWasm = path.join(pkgDir, "dist", "tmp_s198_pos.wasm");
    const posElf = path.join(pkgDir, "dist", "tmp_s198_pos_elf");
    const negSrc = path.join(pkgDir, "dist", "tmp_s198_neg.ms");
    const negWasm = path.join(pkgDir, "dist", "tmp_s198_neg.wasm");
    try {
      fs.writeFileSync(
        posSrc,
        [
          'import { alloc, arenaInit, printI32, scratchAlloc, scratchMark, scratchReset } from "../stage0/arena";',
          "struct MixedAlign { x: f64; y: i32; }",
          "function loopLiveWhile(n: i32): i32 {",
          "  let carry: i32 = 100;",
          "  let i: i32 = 0;",
          "  while (i < n) {",
          "    let t0: i32 = carry + i;",
          "    let t1: i32 = i * 3 + 7;",
          "    if (t1 == 999999) return t0;",
          "    i = i + 1;",
          "  }",
          "  return carry;",
          "}",
          "function loopLiveFor(n: i32): i32 {",
          "  let carry: i32 = 55;",
          "  for (let i: i32 = 0; i < n; i = i + 1) {",
          "    let tmp: i32 = i * 5 + 1;",
          "    if (tmp == 888888) return tmp;",
          "  }",
          "  return carry;",
          "}",
          "export function main(): i32 {",
          "  if (sizeof(MixedAlign) != 16) return 1;",
          "  if (loopLiveWhile(4) != 100) return 2;",
          "  if (loopLiveFor(4) != 55) return 3;",
          "  arenaInit(16);",
          "  let m: usize = scratchMark();",
          "  let a1: ptr<i32> = alloc(128 * 1024) as ptr<i32>;",
          "  a1[0] = 4242;",
          "  let s1: ptr<i32> = scratchAlloc(1200 * 1024) as ptr<i32>;",
          "  s1[0] = 111;",
          "  let a2: ptr<i32> = alloc(1100 * 1024) as ptr<i32>;",
          "  a2[0] = 777;",
          "  scratchReset(m);",
          "  if (a1[0] != 4242 || a2[0] != 777) return 4;",
          "  printI32(-2147483648);",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s198_pos.ms", "-o", "dist/tmp_s198_pos.wasm"]);
      const outWasm = execFileSync("node", [runWasm, "dist/tmp_s198_pos.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(outWasm.trim(), "-2147483648", `Expected -2147483648, got: ${outWasm}`);

      run("node", [runWasm, "dist/arch_x86_64.wasm", "dist/tmp_s198_pos.ms", "-o", "dist/tmp_s198_pos_elf"]);
      fs.chmodSync(posElf, 0o755);
      const outElf = execFileSync(posElf, [], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(outElf.trim(), "-2147483648", `Expected ELF64 -2147483648, got: ${outElf}`);

      const negCases = [
        ["newtype Meters = f64; newtype Seconds = f64; export function main(): i32 { let m: Meters = 1.0; let s: Seconds = m; return 0; }", "nominal newtype"],
        ["export function main(): i32 { let b: bool = true; let p: ptr<f64> = b; return 0; }", "bool <-> ptr<f64>"],
        ["export function main(): i32 { let x: i32 = 1; if (x > 0) { return 1; } }", "missing return"],
      ];
      for (const [code, label] of negCases) {
        fs.writeFileSync(negSrc, code + "\n");
        runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s198_neg.ms", "-o", "dist/tmp_s198_neg.wasm"], 1);
        void label;
      }
      console.log("   OK: arena chunk-reset, printI32(-2147483648), regalloc loop liveness, 8-byte struct align, nominal newtype, bool/ptr, & missing-return verified");
    } finally {
      for (const p of [posSrc, posWasm, posElf, negSrc, negWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(199)) {
    console.log("199. Testing ported DSL runtime & polyglot modules (glr-disambig, topology, lsp-runtime, codec-indexes, xml, unparser-tx, tgg, tgg-verify, wcoj, datalog-sat)...");
    const srcPath = path.join(pkgDir, "dist", "tmp_s199_dsl.ms");
    const wasmPath = path.join(pkgDir, "dist", "tmp_s199_dsl.wasm");
    fs.writeFileSync(
      srcPath,
      [
        'import { alloc, arenaInit, printI32 } from "../stage0/arena";',
        'import { bufLen, bufNew } from "../src/buf";',
        'import { ASSOC_LEFT, glrDeferredAlloc, glrDeferredIsDeferred, glrDeferredPoolNew, glrPickByPrec, glrPrecSet, glrPrecTableNew } from "../dsl/glr-disambig";',
        'import { TOPO_EDGE_DEP, topoAddEdge, topoComputeSccs, topoDetectCycles, topoNew } from "../dsl/topology";',
        'import { LSP_DIAG_ERROR, lspBufNew, lspEmitSemTokensDelta, lspPushDiag, lspPushSemToken } from "../dsl/lsp-runtime";',
        'import { binIdxAddEntry, binIdxFinalize, binIdxLookup, binIdxNew, codecDecodeUleb128, codecEncodeUleb128 } from "../dsl/codec-indexes";',
        'import { xmlAttrGet, xmlFindChild, xmlNewDoc, xmlParse } from "../dsl/xml";',
        'import { unparseSessionEmit, unparseSessionNew, unparseTxBegin, unparseTxCommit, unparseTxReplaceRange, unparseTxRollback } from "../dsl/unparser-tx";',
        'import { dpoAddEdge, dpoAddNode, dpoGraphNew } from "../dsl/tgg";',
        'import { cpaAddRulePattern, cpaCountConflicts, cpaNew } from "../dsl/tgg-verify";',
        'import { wcojJoin2, wcojRelAddTuple, wcojRelNew, wcojRelSort } from "../dsl/wcoj";',
        'import { DL_PRED_SUBCLASS_OF, datalogAddFact, datalogAddRule, datalogNew, datalogSolve, reasonerAddSubtype, reasonerCheckSubtype, satAddClause, satNew, satSolve } from "../dsl/datalog-sat";',
        "",
        "export function main(): i32 {",
        "  arenaInit(32);",
        "  // 1. glr-disambig",
        "  let pt: usize = glrPrecTableNew(16);",
        "  glrPrecSet(pt, 10, 5, ASSOC_LEFT, 0);",
        "  glrPrecSet(pt, 11, 12, ASSOC_LEFT, 0);",
        "  if (glrPickByPrec(pt, 10, 11) != 1) return 1;",
        "  let dp: usize = glrDeferredPoolNew(16, 64);",
        "  let dTag: i32 = glrDeferredAlloc(dp, 10, 0, 0, 0, 0, 0);",
        "  if (!glrDeferredIsDeferred(dTag)) return 2;",
        "",
        "  // 2. topology (3-node cycle -> 1 SCC of size 3)",
        "  let tg: usize = topoNew(3, 8);",
        "  topoAddEdge(tg, 0, 1, TOPO_EDGE_DEP);",
        "  topoAddEdge(tg, 1, 2, TOPO_EDGE_DEP);",
        "  topoAddEdge(tg, 2, 0, TOPO_EDGE_DEP);",
        "  if (topoComputeSccs(tg) < 1) return 3;",
        "  if (topoDetectCycles(tg) != 1) return 4;",
        "",
        "  // 3. lsp-runtime",
        "  let lb: usize = lspBufNew(16);",
        "  lspPushSemToken(lb, 1, 2, 3, 0, 0);",
        "  lspPushDiag(lb, 1, 2, 1, 5, LSP_DIAG_ERROR, 1001, \"err\" as usize, 3);",
        "  let lOut: usize = bufNew(128);",
        "  lspEmitSemTokensDelta(lb, lOut);",
        "  if (bufLen(lOut) < 10) return 5;",
        "",
        "  // 4. codec-indexes",
        "  let bi: usize = binIdxNew(8);",
        "  binIdxAddEntry(bi, 30, 300, 4);",
        "  binIdxAddEntry(bi, 10, 100, 4);",
        "  binIdxAddEntry(bi, 20, 200, 4);",
        "  binIdxFinalize(bi);",
        "  let outLenP: usize = alloc(4);",
        "  if (binIdxLookup(bi, 20, outLenP) != 200) return 6;",
        "  let uBuf: usize = bufNew(16);",
        "  codecEncodeUleb128(uBuf, 16385);",
        "  let uOut: usize = alloc(4);",
        "  let adv: i32 = codecDecodeUleb128((uBuf + 16) as usize, 0, uOut);",
        "  if (adv <= 0) return 7;",
        "",
        "  // 5. xml & unparser-tx",
        "  let xSrc: usize = \"<root><item id=\\\"42\\\">hi</item></root>\" as usize;",
        "  let xDoc: usize = xmlNewDoc(xSrc, 36);",
        "  if (xmlParse(xDoc) < 0) return 8;",
        "  let itemId: i32 = xmlFindChild(xDoc, 0, \"item\" as usize, 4);",
        "  if (itemId < 0) return 9;",
        "  let sess: usize = unparseSessionNew(\"hello world\" as usize, 11);",
        "  let tx1: usize = unparseTxBegin(sess);",
        "  unparseTxReplaceRange(tx1, 6, 11, \"earth\" as usize, 5);",
        "  unparseTxRollback(tx1);",
        "  let tx2: usize = unparseTxBegin(sess);",
        "  unparseTxReplaceRange(tx2, 6, 11, \"msx\" as usize, 3);",
        "  unparseTxCommit(tx2);",
        "  let uEmit: usize = bufNew(64);",
        "  unparseSessionEmit(sess, uEmit);",
        "  if (bufLen(uEmit) != 9) return 10;",
        "",
        "  // 6. tgg & tgg-verify",
        "  let dg: usize = dpoGraphNew(16, 16);",
        "  let n0: i32 = dpoAddNode(dg, 1);",
        "  let n1: i32 = dpoAddNode(dg, 2);",
        "  if (dpoAddEdge(dg, n0, n1, 5) < 0) return 11;",
        "  let cpa: usize = cpaNew();",
        "  cpaAddRulePattern(cpa, 1, 10, 20, 1, 2, 1, 0, 0, 0);",
        "  cpaAddRulePattern(cpa, 2, 10, 30, 1, 2, 1, 0, 0, 0);",
        "  if (cpaCountConflicts(cpa) < 1) return 12;",
        "",
        "  // 7. wcoj",
        "  let r1: usize = wcojRelNew(2, 8);",
        "  let r2: usize = wcojRelNew(2, 8);",
        "  wcojRelAddTuple(r1, 1, 10, 0);",
        "  wcojRelAddTuple(r1, 2, 20, 0);",
        "  wcojRelAddTuple(r2, 2, 200, 0);",
        "  wcojRelSort(r1);",
        "  wcojRelSort(r2);",
        "  let jOut: ptr<i32> = alloc(64) as ptr<i32>;",
        "  if (wcojJoin2(r1, r2, jOut, 8) != 1) return 13;",
        "",
        "  // 8. datalog-sat & reasoner",
        "  let dl: usize = datalogNew();",
        "  datalogAddFact(dl, DL_PRED_SUBCLASS_OF, 1, 2, 0);",
        "  datalogAddFact(dl, DL_PRED_SUBCLASS_OF, 2, 3, 0);",
        "  datalogAddRule(dl, DL_PRED_SUBCLASS_OF, 0, 2, -1, DL_PRED_SUBCLASS_OF, 0, 1, DL_PRED_SUBCLASS_OF, 1, 2, 0);",
        "  if (datalogSolve(dl, 16) < 1) return 14;",
        "  let sat: usize = satNew(4);",
        "  let c1: ptr<u32> = alloc(8) as ptr<u32>;",
        "  c1[0] = 2; c1[1] = 4;",
        "  let c2: ptr<u32> = alloc(8) as ptr<u32>;",
        "  c2[0] = 3; c2[1] = 4;",
        "  satAddClause(sat, c1, 2);",
        "  satAddClause(sat, c2, 2);",
        "  if (!satSolve(sat)) return 15;",
        "  reasonerAddSubtype(dl, 10, 20);",
        "  reasonerAddSubtype(dl, 20, 30);",
        "  if (!reasonerCheckSubtype(dl, 10, 30)) return 16;",
        "",
        "  printI32(42);",
        "  return 0;",
        "}",
        "",
      ].join("\n")
    );
    try {
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s199_dsl.ms", "-o", "dist/tmp_s199_dsl.wasm"]);
      const outWasm = execFileSync("node", [runWasm, "dist/tmp_s199_dsl.wasm"], { cwd: pkgDir, encoding: "utf8" });
      assert.equal(outWasm.trim(), "42", `Expected 42, got: ${outWasm}`);
      console.log("   OK: all 10 ported DSL modules (glr-disambig, topology, lsp-runtime, codec-indexes, xml, unparser-tx, tgg, tgg-verify, wcoj, datalog-sat) executed & verified (=> 42)");
    } finally {
      for (const p of [srcPath, wasmPath]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(200)) {
    console.log("200. Testing @annotations reification, extends + nested overrides, optim/rule lowerers, & unit/HDL passes...");
    const modelPath = path.join(pkgDir, "dist", "tmp_s200_model.ms");
    const modelWasm = path.join(pkgDir, "dist", "tmp_s200_model.wasm");
    const daeLowWasm = path.join(pkgDir, "dist", "tmp_s200_dae_low.wasm");
    const optLowWasm = path.join(pkgDir, "dist", "tmp_s200_opt_low.wasm");
    const ruleLowWasm = path.join(pkgDir, "dist", "tmp_s200_rule_low.wasm");
    const badUnitPath = path.join(pkgDir, "dist", "tmp_s200_bad_unit.ms");
    const badUnitWasm = path.join(pkgDir, "dist", "tmp_s200_bad_unit.wasm");
    const badHdlPath = path.join(pkgDir, "dist", "tmp_s200_bad_hdl.ms");
    const badHdlWasm = path.join(pkgDir, "dist", "tmp_s200_bad_hdl.wasm");
    try {
      fs.writeFileSync(
        modelPath,
        [
          "entity BaseRes {",
          '  @parameter @unit("Ohm") R: f64 = 100.0,',
          '  @unit("V") v: f64 = 0.0,',
          '  @flow @unit("A") i: f64 = 0.0,',
          "  equation {",
          "    v = i * R;",
          "  }",
          "}",
          "entity DerivedRes : BaseRes {",
          "  @parameter k: f64 = 2.0,",
          "}",
          "entity SubNet {",
          "  r1: DerivedRes { R: 200.0 },",
          "}",
          "entity TopNet {",
          "  sub: SubNet { r1: { R: 250.0 } },",
          "}",
          "entity OptProb {",
          "  @var @nonneg @integer x: f64 = 1.0,",
          "  @var @binary y: f64 = 0.0,",
          "  @minimize objective {",
          "    x + 2.0 * y;",
          "  }",
          "  @subject_to constraint {",
          "    x + y >= 1.0;",
          "  }",
          "}",
          "entity ChemNet {",
          "  A: f64 = 100.0,",
          "  B: f64 = 50.0,",
          "  C: f64 = 0.0,",
          "  @rate(2) rule {",
          "    A + B = C;",
          "  }",
          "}",
          "entity SyncCell {",
          "  y: f64 = 0.0,",
          "  @comb process {",
          "    y = pre(y);",
          "  }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );

      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s200_model.ms", "-o", "dist/tmp_s200_model.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/dae-lowerer.ms", "-o", "dist/tmp_s200_dae_low.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/optim-lowerer.ms", "-o", "dist/tmp_s200_opt_low.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/rule-lowerer.ms", "-o", "dist/tmp_s200_rule_low.wasm"]);

      const modelBytes = fs.readFileSync(modelWasm);
      const modelMod = await WebAssembly.compile(modelBytes);
      const modelInst = await WebAssembly.instantiate(modelMod, {});
      assert.equal(typeof modelInst.exports.__ms_ann_ptr, "function", "Expected __ms_ann_ptr export");
      assert.equal(typeof modelInst.exports.__ms_ann_count, "function", "Expected __ms_ann_count export");
      assert.ok(modelInst.exports.__ms_ann_count() > 0, "Expected non-zero annotation count");

      const withHostStubs = (mod, env) => {
        for (const imp of WebAssembly.Module.imports(mod)) {
          if (imp.module === "env" && imp.kind === "function" && !(imp.name in env)) env[imp.name] = () => 0;
        }
        return { env };
      };

      // 1. Verify extends + nested override resolution in dae-lowerer.ms
      const daeVars = new Map();
      const daeEqs = [];
      const daeLowMod = await WebAssembly.compile(fs.readFileSync(daeLowWasm));
      let daeLowMem;
      const dec = new TextDecoder();
      const readLowStr = (p, l) => dec.decode(new Uint8Array(daeLowMem.buffer, p, l));
      const daeLowInst = await WebAssembly.instantiate(daeLowMod, withHostStubs(daeLowMod, {
        dae_add_var: (np, nl, startVal, isParam) => { const n = readLowStr(np, nl); if (!daeVars.has(n)) daeVars.set(n, { startVal, isParam }); return daeVars.size - 1; },
        dae_real: () => 1,
        dae_var_expr: () => 2,
        dae_neg: () => 3,
        dae_bin: () => 4,
        dae_der: () => 5,
        dae_eq: (l, r) => { daeEqs.push([l, r]); },
      }));
      daeLowMem = daeLowInst.exports.memory;
      const modelMem = new Uint8Array(modelInst.exports.memory.buffer);
      const copyEnd = modelMem.length;
      const targetBuf = Buffer.from("TopNet");
      const needed = copyEnd + targetBuf.length + 1024;
      if (daeLowMem.buffer.byteLength < needed) daeLowMem.grow(Math.ceil((needed - daeLowMem.buffer.byteLength) / 65536));
      new Uint8Array(daeLowMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(daeLowMem.buffer, copyEnd, targetBuf.length).set(targetBuf);
      const daeEqCount = daeLowInst.exports.lowerHierarchicalToDaeEx(
        modelInst.exports.__ms_prop_ptr(),
        modelInst.exports.__ms_prop_count(),
        modelInst.exports.__ms_sym_ptr(),
        modelInst.exports.__ms_sym_count(),
        modelInst.exports.__ms_ann_ptr(),
        modelInst.exports.__ms_ann_count(),
        copyEnd,
        targetBuf.length
      );
      assert.equal(daeEqCount, 1, `Expected 1 inherited equation from DerivedRes -> BaseRes, got ${daeEqCount}`);
      assert.equal(daeVars.get("sub_r1_R")?.startVal, 250.0, "Expected nested override sub.r1.R = 250.0");
      assert.equal(daeVars.get("sub_r1_R")?.isParam, 1, "Expected @parameter R to be parameter");
      assert.equal(daeVars.get("sub_r1_i")?.isParam, 0, "Expected @flow i to be continuous var");

      // 2. Verify optim-lowerer.ms
      const optVars = [];
      const optObjs = [];
      const optCons = [];
      let optMem;
      const optLowMod = await WebAssembly.compile(fs.readFileSync(optLowWasm));
      const optLowInst = await WebAssembly.instantiate(optLowMod, withHostStubs(optLowMod, {
        opt_add_var: (np, nl, initVal, isInt, lb, ub) => { optVars.push({ name: dec.decode(new Uint8Array(optMem.buffer, np, nl)), initVal, isInt, lb, ub }); return optVars.length - 1; },
        opt_real: () => 1,
        opt_var_expr: () => 2,
        opt_neg: () => 3,
        opt_bin: () => 4,
        opt_set_objective: (isMax, e) => { optObjs.push({ isMax, e }); },
        opt_add_constraint: (op, l, r) => { optCons.push({ op, l, r }); },
      }));
      optMem = optLowInst.exports.memory;
      const optTarget = Buffer.from("OptProb");
      if (optMem.buffer.byteLength < copyEnd + optTarget.length + 1024) optMem.grow(Math.ceil((copyEnd + optTarget.length + 1024 - optMem.buffer.byteLength) / 65536));
      new Uint8Array(optMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(optMem.buffer, copyEnd, optTarget.length).set(optTarget);
      const optCnt = optLowInst.exports.lowerToOptim(
        modelInst.exports.__ms_prop_ptr(),
        modelInst.exports.__ms_prop_count(),
        modelInst.exports.__ms_sym_ptr(),
        modelInst.exports.__ms_sym_count(),
        modelInst.exports.__ms_ann_ptr(),
        modelInst.exports.__ms_ann_count(),
        copyEnd,
        optTarget.length
      );
      assert.equal(optCnt, 2, `Expected 1 objective + 1 constraint, got ${optCnt} (objs=${JSON.stringify(optObjs)}, cons=${JSON.stringify(optCons)})`);
      assert.equal(optObjs.length, 1);
      assert.equal(optObjs[0].isMax, 0, "Expected @minimize objective");
      assert.equal(optCons.length, 1);
      assert.equal(optVars.find((v) => v.name === "x")?.isInt, 1);
      assert.equal(optVars.find((v) => v.name === "x")?.lb, 0.0);
      assert.equal(optVars.find((v) => v.name === "y")?.ub, 1.0);

      // 3. Verify rule-lowerer.ms
      const species = [];
      const rules = [];
      let curRule = null;
      let ruleMem;
      const ruleLowMod = await WebAssembly.compile(fs.readFileSync(ruleLowWasm));
      const ruleLowInst = await WebAssembly.instantiate(ruleLowMod, withHostStubs(ruleLowMod, {
        rule_add_species: (np, nl, initPop) => { species.push({ name: dec.decode(new Uint8Array(ruleMem.buffer, np, nl)), initPop }); return species.length - 1; },
        rule_begin: (np, nl, rate) => { curRule = { rate, reactants: [], products: [] }; },
        rule_add_reactant: (np, nl) => { curRule.reactants.push(dec.decode(new Uint8Array(ruleMem.buffer, np, nl))); },
        rule_add_product: (np, nl) => { curRule.products.push(dec.decode(new Uint8Array(ruleMem.buffer, np, nl))); },
        rule_end: () => { rules.push(curRule); curRule = null; },
      }));
      ruleMem = ruleLowInst.exports.memory;
      const ruleTarget = Buffer.from("ChemNet");
      if (ruleMem.buffer.byteLength < copyEnd + ruleTarget.length + 1024) ruleMem.grow(Math.ceil((copyEnd + ruleTarget.length + 1024 - ruleMem.buffer.byteLength) / 65536));
      new Uint8Array(ruleMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(ruleMem.buffer, copyEnd, ruleTarget.length).set(ruleTarget);
      const ruleCnt = ruleLowInst.exports.lowerToRules(
        modelInst.exports.__ms_prop_ptr(),
        modelInst.exports.__ms_prop_count(),
        modelInst.exports.__ms_sym_ptr(),
        modelInst.exports.__ms_sym_count(),
        modelInst.exports.__ms_ann_ptr(),
        modelInst.exports.__ms_ann_count(),
        copyEnd,
        ruleTarget.length
      );
      assert.equal(ruleCnt, 1, "Expected 1 stochastic reaction rule");
      assert.equal(rules[0].rate, 2);
      assert.deepEqual(rules[0].reactants, ["A", "B"]);
      assert.deepEqual(rules[0].products, ["C"]);

      // 4. Verify unit mismatch rejection & HDL @comb loop rejection
      fs.writeFileSync(
        badUnitPath,
        [
          "entity BadUnit {",
          '  @unit("V") v: f64 = 1.0,',
          '  @unit("A") i: f64 = 1.0,',
          "  equation { v = i; }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s200_bad_unit.ms", "-o", "dist/tmp_s200_bad_unit.wasm"], 1);

      fs.writeFileSync(
        badHdlPath,
        [
          "entity BadComb {",
          "  y: f64 = 0.0,",
          "  @comb process { y = y + 1.0; }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s200_bad_hdl.ms", "-o", "dist/tmp_s200_bad_hdl.wasm"], 1);

      console.log("   OK: @annotations reification, extends + nested overrides, optim/rule lowerers, & unit/HDL passes verified");
    } finally {
      for (const p of [modelPath, modelWasm, daeLowWasm, optLowWasm, ruleLowWasm, badUnitPath, badUnitWasm, badHdlPath, badHdlWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(201)) {
    console.log("201. Testing compound SI units, Quantity<T,U>, transitive @comb/Bits<N>, hdl-lowerer, for-loop DAE/optim, & new std/ modules...");
    const mPath = path.join(pkgDir, "dist", "tmp_s201_m.ms");
    const mWasm = path.join(pkgDir, "dist", "tmp_s201_m.wasm");
    const hdlLowWasm = path.join(pkgDir, "dist", "tmp_s201_hdl_low.wasm");
    const daeLowWasm = path.join(pkgDir, "dist", "tmp_s201_dae_low.wasm");
    const optLowWasm = path.join(pkgDir, "dist", "tmp_s201_opt_low.wasm");
    const stdPath = path.join(pkgDir, "dist", "tmp_s201_std.ms");
    const stdWasm = path.join(pkgDir, "dist", "tmp_s201_std.wasm");
    const badCombPath = path.join(pkgDir, "dist", "tmp_s201_bad_comb.ms");
    const badCombWasm = path.join(pkgDir, "dist", "tmp_s201_bad_comb.wasm");
    const badBitsPath = path.join(pkgDir, "dist", "tmp_s201_bad_bits.ms");
    const badBitsWasm = path.join(pkgDir, "dist", "tmp_s201_bad_bits.wasm");
    try {
      fs.writeFileSync(
        mPath,
        [
          "type m = f64; type s = f64; type mps = f64;",
          "type Quantity<T, U> = f64;",
          "function speed(d: Quantity<f64, m>, t: Quantity<f64, s>): Quantity<f64, mps> {",
          "  return d / t;",
          "}",
          "entity PowerCell {",
          '  @unit("kV") v: f64 = 1.0,',
          '  @unit("mA") i: f64 = 2.0,',
          '  @unit("kg*m^2/s^3") p: f64 = 0.0,',
          "  equation {",
          "    p = v * i;",
          "    for (k in 0..3) {",
          "      p = k + 1.0;",
          "    }",
          "  }",
          "}",
          "entity CounterHdl {",
          "  @reg @bits(8) q: u64 = 0,",
          "  @bits(8) d: u64 = 1,",
          "  process {",
          "    q = pre(q) + d;",
          "  }",
          "}",
          "entity GridOpt {",
          "  @var @nonneg x: f64 = 1.0,",
          "  @subject_to constraint {",
          "    for (i in 0..2) {",
          "      x >= i;",
          "    }",
          "  }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s201_m.ms", "-o", "dist/tmp_s201_m.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/hdl-lowerer.ms", "-o", "dist/tmp_s201_hdl_low.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/dae-lowerer.ms", "-o", "dist/tmp_s201_dae_low.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/optim-lowerer.ms", "-o", "dist/tmp_s201_opt_low.wasm"]);

      const mInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(mWasm)), {});
      const modelMem = new Uint8Array(mInst.exports.memory.buffer);
      const copyEnd = modelMem.length;
      const dec = new TextDecoder();
      const withHostStubs = (mod, env) => {
        for (const imp of WebAssembly.Module.imports(mod)) {
          if (imp.module === "env" && imp.kind === "function" && !(imp.name in env)) env[imp.name] = () => 0;
        }
        return { env };
      };

      // 1. HDL lowerer
      const hdlSigs = [];
      const hdlAssigns = [];
      let hdlMem;
      const hdlMod = await WebAssembly.compile(fs.readFileSync(hdlLowWasm));
      const hdlInst = await WebAssembly.instantiate(hdlMod, withHostStubs(hdlMod, {
        hdl_add_signal: (np, nl, iv, isReg) => { hdlSigs.push({ name: dec.decode(new Uint8Array(hdlMem.buffer, np, nl)), iv, isReg }); return hdlSigs.length - 1; },
        hdl_begin_block: () => {},
        hdl_const: () => 1,
        hdl_var: () => 2,
        hdl_pre: () => 3,
        hdl_unary: () => 4,
        hdl_bin: () => 5,
        hdl_emit_assign: (lp, ll, eid) => { hdlAssigns.push({ lhs: dec.decode(new Uint8Array(hdlMem.buffer, lp, ll)), eid }); },
        hdl_end_block: () => {},
      }));
      hdlMem = hdlInst.exports.memory;
      const hdlTarget = Buffer.from("CounterHdl");
      if (hdlMem.buffer.byteLength < copyEnd + hdlTarget.length + 1024) hdlMem.grow(Math.ceil((copyEnd + hdlTarget.length + 1024 - hdlMem.buffer.byteLength) / 65536));
      new Uint8Array(hdlMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(hdlMem.buffer, copyEnd, hdlTarget.length).set(hdlTarget);
      const hdlCnt = hdlInst.exports.lowerToHdl(
        mInst.exports.__ms_prop_ptr(), mInst.exports.__ms_prop_count(),
        mInst.exports.__ms_sym_ptr(), mInst.exports.__ms_sym_count(),
        mInst.exports.__ms_ann_ptr(), mInst.exports.__ms_ann_count(),
        copyEnd, hdlTarget.length
      );
      assert.equal(hdlCnt, 1);
      assert.equal(hdlSigs.find((s) => s.name === "q")?.isReg, 1);
      assert.equal(hdlAssigns[0].lhs, "q");

      // 2. DAE for-loop expansion (1 + 3 = 4 equations)
      let daeEqs = 0;
      const daeMod = await WebAssembly.compile(fs.readFileSync(daeLowWasm));
      const daeInst = await WebAssembly.instantiate(daeMod, withHostStubs(daeMod, {
        dae_add_var: () => 0,
        dae_real: () => 1,
        dae_var_expr: () => 2,
        dae_neg: () => 3,
        dae_bin: () => 4,
        dae_der: () => 5,
        dae_eq: () => { daeEqs += 1; },
      }));
      const daeMem = daeInst.exports.memory;
      const daeTarget = Buffer.from("PowerCell");
      if (daeMem.buffer.byteLength < copyEnd + daeTarget.length + 1024) daeMem.grow(Math.ceil((copyEnd + daeTarget.length + 1024 - daeMem.buffer.byteLength) / 65536));
      new Uint8Array(daeMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(daeMem.buffer, copyEnd, daeTarget.length).set(daeTarget);
      const dCnt = daeInst.exports.lowerHierarchicalToDaeEx(
        mInst.exports.__ms_prop_ptr(), mInst.exports.__ms_prop_count(),
        mInst.exports.__ms_sym_ptr(), mInst.exports.__ms_sym_count(),
        mInst.exports.__ms_ann_ptr(), mInst.exports.__ms_ann_count(),
        copyEnd, daeTarget.length
      );
      assert.equal(dCnt, 4, `Expected 1 + 3 = 4 equations from for-loop expansion, got ${dCnt}`);

      // 3. Optim for-loop constraint expansion (2 constraints)
      let optCons = 0;
      const optMod = await WebAssembly.compile(fs.readFileSync(optLowWasm));
      const optInst = await WebAssembly.instantiate(optMod, withHostStubs(optMod, {
        opt_add_var: () => 0,
        opt_real: () => 1,
        opt_var_expr: () => 2,
        opt_neg: () => 3,
        opt_bin: () => 4,
        opt_set_objective: () => {},
        opt_add_constraint: () => { optCons += 1; },
      }));
      const optMem = optInst.exports.memory;
      const optTarget = Buffer.from("GridOpt");
      if (optMem.buffer.byteLength < copyEnd + optTarget.length + 1024) optMem.grow(Math.ceil((copyEnd + optTarget.length + 1024 - optMem.buffer.byteLength) / 65536));
      new Uint8Array(optMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(optMem.buffer, copyEnd, optTarget.length).set(optTarget);
      const oCnt = optInst.exports.lowerToOptim(
        mInst.exports.__ms_prop_ptr(), mInst.exports.__ms_prop_count(),
        mInst.exports.__ms_sym_ptr(), mInst.exports.__ms_sym_count(),
        mInst.exports.__ms_ann_ptr(), mInst.exports.__ms_ann_count(),
        copyEnd, optTarget.length
      );
      assert.equal(oCnt, 2, `Expected 2 constraints from for-loop expansion, got ${oCnt}`);

      // 4. Reject transitive @comb loop & Bits<0>
      fs.writeFileSync(
        badCombPath,
        [
          "entity TransLoop {",
          "  a: f64 = 0.0, b: f64 = 0.0,",
          "  @comb process { a = b; b = a; }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s201_bad_comb.ms", "-o", "dist/tmp_s201_bad_comb.wasm"], 1);

      fs.writeFileSync(
        badBitsPath,
        [
          "entity BadWidth { @bits(0) w: u64 = 0 }",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      runExpectExit("node", [runWasm, "dist/msx.wasm", "dist/tmp_s201_bad_bits.ms", "-o", "dist/tmp_s201_bad_bits.wasm"], 1);

      // 5. Compile & run new std/ modules (des, ssa, bitcodec, field, dsp, dl)
      fs.writeFileSync(
        stdPath,
        [
          'import { stdAlloc, stdArenaInit } from "../std/alloc/arena";',
          'import { desNew, desSchedule, desPopNext, desResourceNew, desSeize, desRelease, DesEvent } from "../std/numeric/ode/des";',
          'import { ssaNew, ssaAddSpecies, ssaAddReaction, ssaGetPop, ssaRun } from "../std/numeric/ode/ssa";',
          'import { bitStreamNew, bitWriteBe, bitReadBe, crc16Ccitt } from "../std/data/bitcodec";',
          'import { fieldLaplacian1d, fieldApplyDirichlet1d } from "../std/numeric/field";',
          'import { dspOscSine, dspLowpass1p } from "../std/numeric/dsp";',
          'import { ontoDynamicNew, ontoIntern, ontoIsSubtype, ontoClassify } from "../std/knowledge/ontology";',
          'import { dlUnionOf } from "../std/knowledge/dl";',
          "export function main(): i32 {",
          "  stdArenaInit(4);",
          "  // DES",
          "  let des: usize = desNew(16);",
          "  desSchedule(des, 5.0, 1, 10, 0);",
          "  desSchedule(des, 2.0, 2, 20, 0);",
          "  let evPtr: usize = stdAlloc(sizeof(DesEvent) as i32);",
          "  if (!desPopNext(des, evPtr)) return 1;",
          "  if ((evPtr as DesEvent).kind != 2) return 2;",
          "  let res: usize = desResourceNew(1, 8);",
          "  if (!desSeize(res, 1) || desSeize(res, 2)) return 3;",
          "  if (desRelease(res) != 2) return 4;",
          "  // SSA",
          "  let ssa: usize = ssaNew(8, 8, 12345);",
          "  let sA: i32 = ssaAddSpecies(ssa, 50);",
          "  let sB: i32 = ssaAddSpecies(ssa, 0);",
          "  ssaAddReaction(ssa, 0.5, sA, -1, sB, -1);",
          "  if (ssaRun(ssa, 1.0, 200) <= 0) return 5;",
          "  if (ssaGetPop(ssa, sA) + ssaGetPop(ssa, sB) != 50) return 6;",
          "  // BitCodec",
          "  let buf: usize = stdAlloc(8);",
          "  let bw: usize = bitStreamNew(buf, 8);",
          "  bitWriteBe(bw, 0xABC, 12);",
          "  let br: usize = bitStreamNew(buf, 8);",
          "  if (bitReadBe(br, 12) != 0xABC) return 7;",
          "  if (crc16Ccitt(buf, 2) == 0) return 8;",
          "  // Field PDE",
          "  let u: usize = stdAlloc(40);",
          "  let lap: usize = stdAlloc(40);",
          "  for (let i: i32 = 0; i < 5; i++) store<f64>(u + ((i * 8) as usize), (i * i) as f64);",
          "  fieldLaplacian1d(u, lap, 5, 1.0);",
          "  if ((load<f64>(lap + 16) as i32) != 2) return 9;",
          "  fieldApplyDirichlet1d(u, 5, 7.0, 9.0);",
          "  if ((load<f64>(u) as i32) != 7) return 10;",
          "  // DSP",
          "  let ph: usize = stdAlloc(8); store<f64>(ph, 0.0);",
          "  let st: usize = stdAlloc(8); store<f64>(st, 0.0);",
          "  let abuf: usize = stdAlloc(64);",
          "  let obuf: usize = stdAlloc(64);",
          "  dspOscSine(abuf, 8, 440.0, 1.0, 48000.0, ph);",
          "  dspLowpass1p(abuf, obuf, 8, 0.5, st);",
          "  if (load<f64>(obuf + 8) <= 0.0) return 11;",
          "  // OWL2 DL",
          "  let onto: usize = ontoDynamicNew();",
          '  let carId: i32 = ontoIntern(onto, "Car" as usize, 3);',
          '  let uId: i32 = dlUnionOf(onto, "Vehicle" as usize, 7, "Car" as usize, 3, "Bike" as usize, 4);',
          "  ontoClassify(onto);",
          "  if (!ontoIsSubtype(onto, carId, uId)) return 12;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s201_std.ms", "-o", "dist/tmp_s201_std.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s201_std.wasm"], 0);

      console.log("   OK: compound SI units, Quantity<T,U>, transitive @comb/Bits<N>, hdl-lowerer, for-loop DAE/optim, & new std/ modules verified");
    } finally {
      for (const p of [mPath, mWasm, hdlLowWasm, daeLowWasm, optLowWasm, stdPath, stdWasm, badCombPath, badCombWasm, badBitsPath, badBitsWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }

  if (shouldRun(202)) {
    console.log("202. Testing CLI drivers (ms opt/ssa/hdl), inline sum(), generic @flow/@across connect(), & @pack auto-codec...");
    const optIn = path.join(pkgDir, "dist", "tmp_s202_opt.ms");
    const ssaIn = path.join(pkgDir, "dist", "tmp_s202_ssa.ms");
    const hdlIn = path.join(pkgDir, "dist", "tmp_s202_hdl.ms");
    const mPath = path.join(pkgDir, "dist", "tmp_s202_m.ms");
    const mWasm = path.join(pkgDir, "dist", "tmp_s202_m.wasm");
    const daeLowWasm = path.join(pkgDir, "dist", "tmp_s202_dae_low.wasm");
    const optLowWasm = path.join(pkgDir, "dist", "tmp_s202_opt_low.wasm");
    const packPath = path.join(pkgDir, "dist", "tmp_s202_pack.ms");
    const packWasm = path.join(pkgDir, "dist", "tmp_s202_pack.wasm");
    try {
      // Build CLI binaries
      run("node", [runWasm, "dist/msx.wasm", "domains/optim-cli.ms", "-o", "dist/optim_cli.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/ssa-cli.ms", "-o", "dist/ssa_cli.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/hdl-cli.ms", "-o", "dist/hdl_cli.wasm"]);

      // 1. ms opt
      fs.writeFileSync(
        optIn,
        [
          "entity LpTest {",
          "  x: f64 = 0.0, y: f64 = 0.0,",
          "  @maximize objective { 3.0 * x + 2.0 * y; }",
          "  @subject_to constraint { x + y <= 4.0; x <= 2.0; }",
          "}",
        ].join("\n") + "\n"
      );
      const optOut = execFileSync("node", ["host/ms.mjs", "opt", "dist/tmp_s202_opt.ms", "LpTest"], { cwd: pkgDir, encoding: "utf8" });
      const optJson = JSON.parse(optOut.trim());
      assert.equal(optJson.status, 1, `Expected optimal LP status 1, got ${optOut}`);
      assert.ok(Math.abs(optJson.opt - 10.0) < 1e-3, `Expected LP opt=10.0, got ${optOut}`);

      // 2. ms ssa
      fs.writeFileSync(
        ssaIn,
        [
          "entity BioTest {",
          "  A: f64 = 40.0, B: f64 = 0.0,",
          "  @rate(2) rule { A = B; }",
          "}",
        ].join("\n") + "\n"
      );
      const ssaOut = execFileSync("node", ["host/ms.mjs", "ssa", "dist/tmp_s202_ssa.ms", "BioTest"], { cwd: pkgDir, encoding: "utf8" });
      const ssaJson = JSON.parse(ssaOut.trim());
      assert.ok(ssaJson.steps > 0, `Expected SSA steps > 0, got ${ssaOut}`);
      assert.equal(ssaJson.A + ssaJson.B, 40, `Expected mass conservation A+B=40, got ${ssaOut}`);

      // 3. ms hdl
      fs.writeFileSync(
        hdlIn,
        [
          "entity AccHdl {",
          "  q: i32 = 0,",
          "  process { q = pre(q) + 2; }",
          "}",
        ].join("\n") + "\n"
      );
      const hdlOut = execFileSync("node", ["host/ms.mjs", "hdl", "dist/tmp_s202_hdl.ms", "AccHdl"], { cwd: pkgDir, encoding: "utf8" });
      const hdlJson = JSON.parse(hdlOut.trim());
      assert.equal(hdlJson.cycles, 5);
      assert.equal(hdlJson.q, 10, `Expected q=10 after 5 cycles, got ${hdlOut}`);

      // 4. Inline sum() + generic @across/@flow connect()
      fs.writeFileSync(
        mPath,
        [
          "entity HeatPort {",
          "  @across T: f64 = 300.0,",
          "  @flow q: f64 = 0.0,",
          "}",
          "entity ThermalLink {",
          "  a: HeatPort,",
          "  b: HeatPort,",
          "  total: f64 = 0.0,",
          "  equation {",
          "    connect(a, b);",
          "    total = sum(k, 0, 3, k + 1.0);",
          "  }",
          "}",
          "entity SumOpt {",
          "  @var x: f64 = 1.0,",
          "  @minimize objective {",
          "    sum(i, 0, 3, x * (i + 1.0));",
          "  }",
          "}",
          "export function main(): i32 { return 0; }",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s202_m.ms", "-o", "dist/tmp_s202_m.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/dae-lowerer.ms", "-o", "dist/tmp_s202_dae_low.wasm"]);
      run("node", [runWasm, "dist/msx.wasm", "domains/optim-lowerer.ms", "-o", "dist/tmp_s202_opt_low.wasm"]);

      const mInst = await WebAssembly.instantiate(await WebAssembly.compile(fs.readFileSync(mWasm)), {});
      const modelMem = new Uint8Array(mInst.exports.memory.buffer);
      const copyEnd = modelMem.length;
      const dec = new TextDecoder();
      const withHostStubs = (mod, env) => {
        for (const imp of WebAssembly.Module.imports(mod)) {
          if (imp.module === "env" && imp.kind === "function" && !(imp.name in env)) env[imp.name] = () => 0;
        }
        return { env };
      };

      const daeVars = [];
      let daeMem;
      const daeMod = await WebAssembly.compile(fs.readFileSync(daeLowWasm));
      const daeInst = await WebAssembly.instantiate(daeMod, withHostStubs(daeMod, {
        dae_add_var: (np, nl) => { daeVars.push(dec.decode(new Uint8Array(daeMem.buffer, np, nl))); return daeVars.length - 1; },
        dae_real: () => 1,
        dae_var_expr: () => 2,
        dae_neg: () => 3,
        dae_bin: () => 4,
        dae_der: () => 5,
        dae_eq: () => {},
      }));
      daeMem = daeInst.exports.memory;
      const daeTarget = Buffer.from("ThermalLink");
      if (daeMem.buffer.byteLength < copyEnd + daeTarget.length + 1024) daeMem.grow(Math.ceil((copyEnd + daeTarget.length + 1024 - daeMem.buffer.byteLength) / 65536));
      new Uint8Array(daeMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(daeMem.buffer, copyEnd, daeTarget.length).set(daeTarget);
      const dCnt = daeInst.exports.lowerHierarchicalToDaeEx(
        mInst.exports.__ms_prop_ptr(), mInst.exports.__ms_prop_count(),
        mInst.exports.__ms_sym_ptr(), mInst.exports.__ms_sym_count(),
        mInst.exports.__ms_ann_ptr(), mInst.exports.__ms_ann_count(),
        copyEnd, daeTarget.length
      );
      assert.equal(dCnt, 3, `Expected 2 HeatPort connect eqs + 1 sum eq = 3, got ${dCnt}`);
      assert.ok(daeVars.includes("a_T") && daeVars.includes("b_q"), `Expected @across T and @flow q vars, got ${daeVars}`);

      let optBins = 0;
      const optMod = await WebAssembly.compile(fs.readFileSync(optLowWasm));
      const optInst = await WebAssembly.instantiate(optMod, withHostStubs(optMod, {
        opt_add_var: () => 0,
        opt_real: () => 1,
        opt_var_expr: () => 2,
        opt_neg: () => 3,
        opt_bin: () => { optBins += 1; return 4; },
        opt_set_objective: () => {},
        opt_add_constraint: () => {},
      }));
      const optMem = optInst.exports.memory;
      const optTarget = Buffer.from("SumOpt");
      if (optMem.buffer.byteLength < copyEnd + optTarget.length + 1024) optMem.grow(Math.ceil((copyEnd + optTarget.length + 1024 - optMem.buffer.byteLength) / 65536));
      new Uint8Array(optMem.buffer, 1024, copyEnd - 1024).set(modelMem.subarray(1024, copyEnd));
      new Uint8Array(optMem.buffer, copyEnd, optTarget.length).set(optTarget);
      const oCnt = optInst.exports.lowerToOptim(
        mInst.exports.__ms_prop_ptr(), mInst.exports.__ms_prop_count(),
        mInst.exports.__ms_sym_ptr(), mInst.exports.__ms_sym_count(),
        mInst.exports.__ms_ann_ptr(), mInst.exports.__ms_ann_count(),
        copyEnd, optTarget.length
      );
      assert.equal(oCnt, 1);
      assert.ok(optBins >= 6, `Expected unrolled sum() binary ops >= 6, got ${optBins}`);

      // 5. @pack auto-codec
      fs.writeFileSync(
        packPath,
        [
          "@pack",
          "struct CanHdr {",
          "  @bits(11) id: u32;",
          "  @bits(4) dlc: u32;",
          "}",
          "export function main(): i32 {",
          "  if (CanHdr_bitSize() != 15) return 1;",
          "  if (CanHdr_byteSize() != 2) return 2;",
          "  let h: CanHdr = CanHdr { id: 0x123, dlc: 8 };",
          "  let packed: u32 = CanHdr_packU32(h);",
          "  if (packed != ((0x123 << 4) | 8)) return 3;",
          "  return 0;",
          "}",
        ].join("\n") + "\n"
      );
      run("node", [runWasm, "dist/msx.wasm", "dist/tmp_s202_pack.ms", "-o", "dist/tmp_s202_pack.wasm"]);
      runExpectExit("node", [runWasm, "dist/tmp_s202_pack.wasm"], 0);

      console.log("   OK: ms opt/ssa/hdl CLIs, inline sum(), generic @flow/@across connect(), & @pack auto-codec verified");
    } finally {
      for (const p of [optIn, ssaIn, hdlIn, mPath, mWasm, daeLowWasm, optLowWasm, packPath, packWasm]) {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
    }
  }
}
