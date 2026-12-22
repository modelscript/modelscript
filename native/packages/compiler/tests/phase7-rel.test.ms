// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7.1 unit tests: REG_REL relational/WCOJ/DL/e-graph/standoff/DRed/HornCert/MIR lowering.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { checkErrorCount } from "../src/check/diag";
import { emitC23Mir } from "../src/emit/c23-mir";
import { emitWasmMir } from "../src/emit/wasm-mir";
import { MirModule } from "../src/ir/mir";
import { parseMir } from "../src/ir/mir-parse";
import { printMir } from "../src/ir/mir-print";
import { verifyMir } from "../src/ir/mir-verify";
import { optimizeMir } from "../src/passes/mir-opt/mir-opt";
import {
  CLASS_BOT,
  CLASS_TOP,
  COMB_ADD,
  COMB_LEFT,
  ElppTBox,
  LATTICE_MIN,
  LATTICE_NONE,
  mirLowerRelShortestPathFixpoint,
  mirLowerRelTriangleWcoj,
  mirLowerRelWcojJoin2,
  mirLowerStandoffOverlap,
  mirLowerTaxonomySubsumes,
  recordHornMirCert,
  RelDredEngine,
  RelEGraph,
  RelProgram,
  StandoffIndex,
  verifyHornCert,
  wcojBinaryJoin,
  wcojTriangleJoin,
  WcojTrie,
} from "../src/passes/mir-opt/mir-rel";

export function test_wcoj_binary_and_triangle(): i32 {
  arenaInit(16);
  // Binary join A(k, a1) /\ B(k, b1) with duplicates and lattice min
  let a = new WcojTrie(2, LATTICE_MIN, 16);
  a.addTuple(1, 10, 0, 5);
  a.addTuple(1, 10, 0, 2); // merges to val=2
  a.addTuple(1, 20, 0, 4);
  a.addTuple(3, 30, 0, 7);
  a.addTuple(5, 50, 0, 1);

  let b = new WcojTrie(2, LATTICE_NONE, 16);
  b.addTuple(1, 100, 0, 10);
  b.addTuple(1, 200, 0, 20);
  b.addTuple(2, 999, 0, 1);
  b.addTuple(5, 500, 0, 9);

  let out2 = new WcojTrie(3, LATTICE_NONE, 16);
  let emitted = wcojBinaryJoin(a, b, out2, COMB_ADD);
  if (emitted != 5) return 1;
  if (out2.count != 5) return 2;
  unsafe {
    let found = alloc(4) as i32*;
    let v = out2.lookupVal(1, 10, 100, found);
    if (found[0] == 0 || v != 12) return 3;
  }
  if (!out2.contains(1, 20, 200)) return 4;
  if (!out2.contains(5, 50, 500)) return 5;
  if (out2.contains(2, 0, 999)) return 6;

  // Directed triangle join R(x,y) /\ S(y,z) /\ T(x,z)
  // Triangles: (0,1,2), (0,2,3), (1,2,3)
  let e = new WcojTrie(2, LATTICE_NONE, 16);
  e.addTuple(0, 1, 0, 0);
  e.addTuple(0, 2, 0, 0);
  e.addTuple(0, 3, 0, 0);
  e.addTuple(1, 2, 0, 0);
  e.addTuple(1, 3, 0, 0);
  e.addTuple(2, 3, 0, 0);
  e.addTuple(2, 3, 0, 0); // duplicate edge must dedup
  e.addTuple(3, 4, 0, 0);
  e.addTuple(4, 0, 0, 0);

  let tris = new WcojTrie(3, LATTICE_NONE, 16);
  let tc = wcojTriangleJoin(e, e, e, tris);
  if (tc != 4) return 10; // (0,1,2), (0,1,3), (0,2,3), (1,2,3)
  if (!tris.contains(0, 1, 2)) return 11;
  if (!tris.contains(0, 1, 3)) return 12;
  if (!tris.contains(0, 2, 3)) return 13;
  if (!tris.contains(1, 2, 3)) return 14;
  if (tris.contains(2, 3, 4)) return 15;
  return 0;
}

export function test_rel_program_seminaive_lattice_and_horn_cert(): i32 {
  arenaInit(16);
  // 1. Transitive closure + stratified negation + HornCert
  let p = new RelProgram();
  let rNode = p.addRelation(1, LATTICE_NONE);
  let rEdge = p.addRelation(2, LATTICE_NONE);
  let rReach = p.addRelation(2, LATTICE_NONE);
  let rUnreach = p.addRelation(1, LATTICE_NONE);

  p.addFact(rNode, 0, 0, 0, 0, 1);
  p.addFact(rNode, 1, 0, 0, 0, 1);
  p.addFact(rNode, 2, 0, 0, 0, 1);
  p.addFact(rNode, 3, 0, 0, 0, 1);
  p.addFact(rEdge, 0, 1, 0, 0, 2);
  p.addFact(rEdge, 1, 2, 0, 0, 4);
  p.addFact(rEdge, 2, 0, 0, 0, 8); // cycle

  // reach(x,y) :- edge(x,y)
  p.addProjRule(0, rReach, rEdge, 1, 2, 0);
  // reach(x,z) :- reach(x,y), edge(y,z)
  p.addJoinRule(0, rReach, rReach, rEdge, 1, 0, 1, 5, 0, COMB_LEFT);
  // unreach(x) :- node(x), !reach(0, x)
  p.addNegRule(1, rUnreach, rNode, rReach, 0, 1, 1, 0, 0);

  let derived = p.evalFixpoint();
  if (derived <= 0) return 1;
  let f02 = p.findFact(rReach, 0, 2, 0);
  if (f02 < 0) return 2;
  if (p.findFact(rReach, 0, 0, 0) < 0) return 3;
  if (p.findFact(rUnreach, 3, 0, 0) < 0) return 4;
  if (p.findFact(rUnreach, 1, 0, 0) >= 0) return 5;
  if (p.countRelFacts(rUnreach) != 1) return 6;

  // HornCert extraction, independent verification, tamper rejection, MIR cert recording
  let cert = p.extractHornCert(f02);
  if (!verifyHornCert(p, cert)) return 7;
  let mod = new MirModule();
  let cid = recordHornMirCert(mod, p, cert, 0);
  unsafe {
    if (cid <= 0 || mod.certValid[cid - 1] != 1u8) return 8;

    // Tamper with a derived key -> must fail verification
    cert.stepK1[cert.stepCount - 1] = 99;
  }
  if (verifyHornCert(p, cert)) return 9;

  // 2. Min-lattice shortest path with cycle & competing paths
  let sp = new RelProgram();
  let spEdge = sp.addRelation(2, LATTICE_MIN);
  let spDist = sp.addRelation(2, LATTICE_MIN);
  sp.addFact(spEdge, 0, 1, 0, 10, 1);
  sp.addFact(spEdge, 0, 2, 0, 2, 1);
  sp.addFact(spEdge, 2, 3, 0, 3, 1);
  sp.addFact(spEdge, 3, 1, 0, 1, 1); // 0->2->3->1 costs 6 < 10
  sp.addFact(spEdge, 1, 2, 0, 5, 1); // positive cycle
  sp.addProjRule(0, spDist, spEdge, 1, 2, 0);
  sp.addJoinRule(0, spDist, spDist, spEdge, 1, 0, 1, 5, 0, COMB_ADD);

  let sd = sp.evalFixpoint();
  if (sd <= 0) return 10;
  let d01 = sp.findFact(spDist, 0, 1, 0);
  if (d01 < 0 || sp.getFactVal(d01) != 6) return 11;
  let d03 = sp.findFact(spDist, 0, 3, 0);
  if (d03 < 0 || sp.getFactVal(d03) != 5) return 12;

  // 3. Unstratifiable negative cycle must be rejected
  let bad = new RelProgram();
  let bP = bad.addRelation(1, LATTICE_NONE);
  let bQ = bad.addRelation(1, LATTICE_NONE);
  bad.addProjRule(0, bQ, bP, 1, 0, 0);
  bad.addNegRule(0, bP, bQ, bP, 0, 0, 1, 0, 0);
  if (bad.validateStratification()) return 13;
  if (bad.evalFixpoint() != -1) return 14;
  return 0;
}

export function test_rel_egraph_congruence(): i32 {
  arenaInit(16);
  let eg = new RelEGraph(16);
  let a = eg.makeClass();
  let b = eg.makeClass();
  let c = eg.makeClass();
  let d = eg.makeClass();

  let fAc = eg.addNode(1, a, c);
  let fBc = eg.addNode(1, b, c);
  let gFac = eg.addNode(2, fAc, -1);
  let gFbc = eg.addNode(2, fBc, -1);
  let gD = eg.addNode(2, d, -1);

  if (eg.equiv(gFac, gFbc)) return 1;
  eg.unionClasses(a, b);
  let merges = eg.rebuild();
  if (merges < 2) return 2;
  if (!eg.equiv(fAc, fBc)) return 3;
  if (!eg.equiv(gFac, gFbc)) return 4;
  if (eg.equiv(gFac, gD)) return 5;
  return 0;
}

export function test_elpp_classify_and_taxonomy(): i32 {
  arenaInit(16);
  // Classes: 0=BOT, 1=TOP, 2=Vehicle, 3=MotorVehicle, 4=ElectricCar,
  //          5=Battery, 6=ZeroEmission, 7=Combustion, 8=BadHybrid, 9=Cell, 10=LithiumOwner
  let tb = new ElppTBox(11, 4); // roles: 0=hasPart, 1=subPartOf, 2=hasComponent, 3=contains
  tb.addSubClass(3, 2);           // MotorVehicle <= Vehicle
  tb.addSubClass(4, 3);           // ElectricCar <= MotorVehicle
  tb.addExistsRhs(4, 0, 5);       // ElectricCar <= exists hasPart.Battery
  tb.addExistsRhs(5, 1, 9);       // Battery <= exists subPartOf.Cell
  tb.addRoleSub(0, 2);            // hasPart <= hasComponent
  tb.addRoleChain(0, 1, 3);       // hasPart o subPartOf <= contains
  tb.addExistsLhs(2, 5, 6);       // exists hasComponent.Battery <= ZeroEmission
  tb.addExistsLhs(3, 9, 10);      // exists contains.Cell <= LithiumOwner
  tb.addDisjoint(6, 7);           // ZeroEmission /\ Combustion <= BOT
  tb.addSubClass(8, 4);           // BadHybrid <= ElectricCar
  tb.addSubClass(8, 7);           // BadHybrid <= Combustion

  let tax = tb.classify();
  if (!tax.isSubClass(4, 2)) return 1; // ElectricCar <= Vehicle
  if (!tax.isSubClass(4, 6)) return 2; // via hasPart <= hasComponent + exists
  if (!tax.isSubClass(4, 10)) return 3; // via role chain hasPart o subPartOf <= contains
  if (!tax.isSubClass(4, CLASS_TOP)) return 4;
  if (tax.isSubClass(2, 4)) return 5;
  if (tax.isUnsatisfiable(4)) return 6;
  if (!tax.isUnsatisfiable(8)) return 7; // BadHybrid <= BOT
  if (!tax.isSubClass(8, CLASS_BOT)) return 8;
  if (tax.inconsistentCount != 1) return 9;
  return 0;
}

export function test_standoff_interval_index(): i32 {
  arenaInit(16);
  let idx = new StandoffIndex(16);
  let s0 = idx.addSpan(1, 0, 10, 100);
  let s1 = idx.addSpan(1, 5, 15, 101);
  let s2 = idx.addSpan(1, 10, 20, 102);
  let s3 = idx.addSpan(1, 6, 9, 103);
  let s4 = idx.addSpan(2, 4, 12, 200); // different docId

  unsafe {
    let out = alloc(64) as i32*;
    let nOv = idx.queryOverlap(1, 10, 12, out, 16);
    if (nOv != 2) return 1; // s1 [5,15) and s2 [10,20); s0 [0,10) is half-open excluded
    let nIn = idx.queryContainedIn(1, 0, 11, out, 16);
    if (nIn != 2) return 2; // s0 [0,10) and s3 [6,9)
    let nCt = idx.queryContains(1, 6, 8, out, 16);
    if (nCt != 3) return 3; // s0, s1, s3
    let nMt = idx.queryMeets(1, 10, out, 16);
    if (nMt != 2) return 4; // s0 ends at 10, s2 starts at 10
    let nD2 = idx.queryOverlap(2, 0, 5, out, 16);
    if (nD2 != 1 || out[0] != s4) return 5;
  }
  let _unused = s0 + s1 + s2 + s3;
  return 0;
}

export function test_rel_dred_incremental(): i32 {
  arenaInit(16);
  // Predicate 1 = edge, Predicate 2 = reach
  let d = new RelDredEngine(64, 128);
  // reach(x, 2, y) :- edge(x, 1, y)
  d.addRule(2, 1, -1, 0, 0, 1, 0, 3);
  // reach(x, 2, z) :- reach(x, 2, y), edge(y, 1, z)
  d.addRule(2, 2, 1, 3, 1, 1, 0, 6);

  // Diamond: 0 -> 1 -> 3 and 0 -> 2 -> 3
  d.assertFact(0, 1, 1);
  d.assertFact(1, 1, 3);
  d.assertFact(0, 1, 2);
  d.assertFact(2, 1, 3);
  d.recompute();
  if (!d.isPresent(0, 2, 3)) return 1;
  if (!d.isPresent(0, 2, 1)) return 2;

  // Retract upper path (0->1): reach(0,3) MUST survive via 0->2->3!
  if (!d.retractFact(0, 1, 1)) return 3;
  d.recompute();
  if (d.isPresent(0, 2, 1)) return 4;
  if (!d.isPresent(0, 2, 3)) return 5;

  // Retract lower path (2->3): reach(0,3) MUST now disappear!
  if (!d.retractFact(2, 1, 3)) return 6;
  d.recompute();
  if (d.isPresent(0, 2, 3)) return 7;
  if (!d.isPresent(0, 2, 2)) return 8;

  // Re-assert (2->3): reach(0,3) MUST reappear!
  d.assertFact(2, 1, 3);
  d.recompute();
  if (!d.isPresent(0, 2, 3)) return 9;
  return 0;
}

export function test_mir_rel_lower_verify_roundtrip(): i32 {
  arenaInit(32);
  let tb = new ElppTBox(6, 2);
  tb.addSubClass(3, 2);
  tb.addSubClass(4, 3);
  tb.addDisjoint(4, 5);
  let tax = tb.classify();

  let mod = new MirModule();
  let _f0 = mirLowerTaxonomySubsumes(mod, tax, "tax_subsumes" as usize, 12);
  let _f1 = mirLowerRelWcojJoin2(mod, "rel_join2" as usize, 9);
  let _f2 = mirLowerRelTriangleWcoj(mod, "rel_triangles" as usize, 13);
  let _f3 = mirLowerStandoffOverlap(mod, "standoff_overlap" as usize, 16);
  let _f4 = mirLowerRelShortestPathFixpoint(mod, "rel_shortest_path" as usize, 17);

  if (verifyMir(mod, null) != 0) return 1;

  // Lossless print -> parse -> verify round-trip
  let txt = printMir(mod);
  let parsed = parseMir(txt.data, txt.len, null);
  if (parsed == null) return 2;
  let pm = parsed;
  if (verifyMir(pm, null) != 0) return 3;

  // Optimization passes preserve MIR validity
  if (optimizeMir(mod, 2, true, null) != 0) return 4;

  let wasmBytes = emitWasmMir(mod);
  if (wasmBytes.len < 64) return 5;
  let cBytes = emitC23Mir(mod);
  if (cBytes.len < 64) return 6;
  return 0;
}
