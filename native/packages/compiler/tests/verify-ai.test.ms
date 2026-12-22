// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker 4C Test Suite: Reduced-Product Abstract Interpretation Lattice
// Tests:
//   - TVPI (2-variable-per-inequality) Fourier-Motzkin closure
//   - Congruence (aZ + b) CRT meet & subsumption
//   - KnownBits / tnum sound and/or/xor/shl/shr/add/sub/mul + variable shifts
//   - IEEE-754 FloatError rounding accumulation bound & NaN/Inf detection
//   - Array-Segment partitioning domain (bounds verdicts, updates, join/meet)
//   - Shape (PTS/LSEG/fold/acyclicity) & Typestate (File/Mutex lock cycle/Heap leak)
//   - Granger reduced-product propagator:
//       * x in [0, 10], x == 1 (mod 2) -> [1, 9]
//       * (x & 3) | 4 -> [4, 7]
//       * Octagon + Interval + Congruence cross-tightening & bottom detection
//   - AliasSolver (must/may/no-alias, escape propagation) + AbstractHeap + CallString summaries
//   - MemSafetyChecker (OOB, null deref, UAF, double-free, dangling return, leak)
//   - Generic monotone worklist dataflow engine (widening/narrowing loop convergence)
//   - MIR mir-abstract-interp.ms reduced-product pass ((x & 3) | 4 -> [4, 7], pow2 div/rem, casts)
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../src/ir/mir";
import { f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import {
  CAST_ZEXT,
  CC_DEFAULT,
  EFF_ALL,
  LINK_EXPORT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_CONST_INT,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SHL,
  MIR_OP_SREM,
  OVF_WRAP,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_I32,
  TY_MIR_I8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VF_NONZERO,
  VF_NOTRAP,
} from "../src/ir/mir-types";
import {
  congConst,
  congContains,
  congIsSubsumed,
  congMake,
  congMeet,
  feAccumulate,
  feAdd,
  feConst,
  feDiv,
  feFma,
  feIsDefinitelyFinite,
  feMaxAbsError,
  feMul,
  feRange,
  feTotalHi,
  feTotalLo,
  kbAdd,
  kbAnd,
  kbAshrConst,
  kbConst,
  kbIsNonZero,
  kbIsSubsumed,
  kbLshrConst,
  kbMake,
  kbMaxUnsigned,
  kbMinUnsigned,
  kbMul,
  kbOr,
  kbShlConst,
  kbSub,
  kbTop,
  kbXor,
  ReducedProduct,
  rpAdd,
  rpAnd,
  rpDiv,
  rpOr,
  rpRange,
  rpReduce,
  rpRem,
  rpTop,
} from "../src/verify/ai-domains";
import {
  ARRAY_MAYBE_OOB,
  ARRAY_OOB,
  ARRAY_SAFE,
  arrSegWithLen,
  GrangerProduct,
  kbAshrRange,
  kbContainsU64,
  kbLshrRange,
  kbShlRange,
  PURE_NEQ,
  SHAPE_FIELD_NEXT,
  SymbolicHeap,
  tnumFromBits,
  tnumMask,
  tnumValue,
  TS_OP_FILE_CLOSE,
  TS_OP_FILE_OPEN_R,
  TS_OP_FILE_READ,
  TS_OP_FILE_WRITE,
  TS_OP_HEAP_ALLOC,
  TS_OP_HEAP_FREE,
  TS_OP_HEAP_USE,
  TS_OP_MUTEX_LOCK,
  TS_OP_MUTEX_UNLOCK,
  TS_PROTO_FILE,
  TS_PROTO_HEAP,
  TS_PROTO_MUTEX,
  TvpiStore,
  TypestateEnv,
} from "../src/verify/ai-ext";
import {
  ALIAS_MAY,
  ALIAS_MUST,
  ALIAS_NO,
  ALLOC_HEAP,
  AliasSolver,
  NULL_MUST,
  NULL_NONNULL,
} from "../src/verify/alias-domain";
import {
  AbstractHeap,
  CallString,
  CallStringSummaryTable,
  computeIpCallGraphSccs,
  IP_ROLE_ESCAPE,
  IP_ROLE_FREE,
  IpCallGraph,
  IpFnSummary,
} from "../src/verify/ai-heap-interproc";
import {
  MemSafetyChecker,
  MS_ERR_DANGLING_RETURN,
  MS_ERR_DOUBLE_FREE,
  MS_ERR_FREE_STACK,
  MS_ERR_NULL_DEREF,
  MS_ERR_OOB,
  MS_ERR_POTENTIAL_OOB,
  MS_ERR_USE_AFTER_FREE,
  MS_OK,
} from "../src/verify/memory-safety";
import {
  DF_FWD,
  DF_UNION,
  DfCfg,
  dfSolveBitVec,
  dfSolveWorklist,
} from "../src/verify/dataflow";
import { ivRange } from "../src/verify/interval";
import { mirRunAbstractInterp } from "../src/passes/mir-opt/mir-abstract-interp";

// ─── 1. TVPI Domain ──────────────────────────────────────────────────────────

export function test_tvpi_domain(): i32 {
  // 2x + y <= 10, x - y <= 2, y >= 0, x >= 0
  // Eliminating y: 3x <= 12 => x <= 4; from y <= 10 - 2x with x >= 0 => y <= 10
  let t = new TvpiStore(2);
  if (!t.addConstraint(0, 2.0, 1, 1.0, 10.0)) return 1;
  if (!t.addConstraint(0, 1.0, 1, -1.0, 2.0)) return 2;
  if (!t.addLower(0, 0.0)) return 3;
  if (!t.addLower(1, 0.0)) return 4;
  if (!t.close()) return 5;
  if (t.getUpper(0) > 4.0001 || t.getUpper(0) < 3.9999) return 6;
  if (t.getUpper(1) > 10.0001) return 7;

  // Infeasible system: x + y <= 3, x >= 2, y >= 2
  let bad = new TvpiStore(2);
  bad.addConstraint(0, 1.0, 1, 1.0, 3.0);
  bad.addLower(0, 2.0);
  bad.addLower(1, 2.0);
  if (bad.close()) return 8;

  // Box join preserves bounds
  let t2 = new TvpiStore(2);
  t2.addLower(0, 1.0);
  t2.addUpper(0, 6.0);
  t2.addLower(1, 0.0);
  t2.addUpper(1, 5.0);
  let j = t.joinBox(t2);
  if (!j.feasible || j.getLower(0) > 0.001 || j.getUpper(0) < 5.999) return 9;
  return 0;
}

// ─── 2. Congruence & KnownBits / tnum ────────────────────────────────────────

export function test_congruence_and_known_bits_tnum(): i32 {
  // Congruence subsumption & CRT meet
  let c4_1 = congMake(4 as i64, 1 as i64);
  let c2_1 = congMake(2 as i64, 1 as i64);
  let c3_2 = congMake(3 as i64, 2 as i64);
  if (!congIsSubsumed(c4_1, c2_1)) return 1;
  if (congIsSubsumed(c2_1, c4_1)) return 2;
  let crt = congMeet(c2_1, c3_2);
  if (crt.isBot || crt.stride != (6 as i64) || crt.offset != (5 as i64)) return 3;
  if (!congContains(crt, 17 as i64) || congContains(crt, 16 as i64)) return 4;

  // tnum <-> KnownBits roundtrip: value=0b0100, unknownMask=0b0011 => [4, 7]
  let tn = tnumFromBits(0b0100 as u64, 0b0011 as u64, 8);
  if (tnumValue(tn) != (0b0100 as u64) || tnumMask(tn) != (0b0011 as u64)) return 5;
  if (!kbContainsU64(tn, 4 as u64) || !kbContainsU64(tn, 7 as u64) || kbContainsU64(tn, 8 as u64)) return 6;

  // Sound bitwise ops: (x & 3) | 4 => zeros=~7, ones=4, range [4, 7]
  let masked = kbOr(kbAnd(kbTop(32), kbConst(3 as u64, 32)), kbConst(4 as u64, 32));
  if (kbMinUnsigned(masked) != (4 as u64) || kbMaxUnsigned(masked) != (7 as u64)) return 7;

  // XOR flips known bits cleanly: 0b1010 ^ 0b01?? == 0b11??
  let xored = kbXor(kbConst(0b1010 as u64, 8), masked);
  if ((xored.ones & (0b1100 as u64)) != (0b1100 as u64)) return 8;
  if (((xored.ones | xored.zeros) & (0b0011 as u64)) != (0 as u64)) return 8;

  // Sound add / sub / mul
  let kbEven = kbMake(1 as u64, 0 as u64, 32);
  let kbOdd = kbAdd(kbEven, kbConst(1 as u64, 32));
  if (!kbIsNonZero(kbOdd)) return 9;
  let kbDiff = kbSub(kbConst(10 as u64, 8), kbConst(3 as u64, 8));
  if (kbMinUnsigned(kbDiff) != (7 as u64) || kbMaxUnsigned(kbDiff) != (7 as u64)) return 10;

  let kbShift2 = kbShlConst(kbTop(32), 2);
  let kbProd = kbMul(kbShift2, kbConst(3 as u64, 32));
  if ((kbProd.zeros & (3 as u64)) != (3 as u64)) return 11;

  // Variable-count shifts preserve common bits
  let shRange = kbShlRange(kbConst(1 as u64, 16), 2, 4);
  if ((shRange.zeros & (3 as u64)) != (3 as u64)) return 12;
  let lshrRange = kbLshrRange(kbConst(0x10 as u64, 16), 1, 2);
  if (kbMaxUnsigned(lshrRange) < (8 as u64)) return 13;
  let ashrNeg = kbAshrConst(kbMake(0 as u64, 0x80 as u64, 8), 2);
  if ((ashrNeg.ones & (0xe0 as u64)) != (0xe0 as u64)) return 14;
  let ashrR = kbAshrRange(kbMake(0 as u64, 0x80 as u64, 8), 1, 3);
  if ((ashrR.ones & (0xc0 as u64)) != (0xc0 as u64)) return 15;

  if (!kbIsSubsumed(kbConst(5 as u64, 8), tn)) return 16;
  return 0;
}

// ─── 3. IEEE-754 Rounding Accumulation Bound ─────────────────────────────────

export function test_ieee754_rounding_accumulation(): i32 {
  // Accumulate 0.1 (non-exact binary float) 100 times in f64
  let acc = feConst(0.0, false);
  let step = feConst(0.1, false);
  let total = feAccumulate(acc, step, 100);
  if (!feIsDefinitelyFinite(total)) return 1;
  let err = feMaxAbsError(total);
  if (err <= 0.0 || err > 1.0e-11) return 2;

  // True mathematical sum is 10.0; verify [totalLo, totalHi] soundly encloses 10.0
  let lo = feTotalLo(total);
  let hi = feTotalHi(total);
  if (lo > 10.0 || hi < 10.0) return 3;

  // FMA error bound stays tight and finite
  let fmaRes = feFma(feConst(3.0, false), feConst(0.1, false), feConst(0.7, false));
  if (!feIsDefinitelyFinite(fmaRes)) return 4;
  if (feTotalLo(fmaRes) > 1.0 || feTotalHi(fmaRes) < 1.0) return 5;

  // f32 accumulates strictly larger error bound than f64
  let total32 = feAccumulate(feConst(0.0, true), feConst(0.1, true), 100);
  if (!feIsDefinitelyFinite(total32)) return 6;
  if (feMaxAbsError(total32) <= feMaxAbsError(total)) return 7;

  // Division spanning zero loses finiteness guarantee
  let qBad = feDiv(feConst(1.0, false), feRange(-1.0, 1.0, false));
  if (feIsDefinitelyFinite(qBad) || !qBad.mayBeNaN || !qBad.mayBeInf) return 8;
  // Safe addition/mul check
  let m = feMul(feAdd(feConst(1.0, false), feConst(2.0, false)), feConst(4.0, false));
  if (feTotalLo(m) > 12.0 || feTotalHi(m) < 12.0) return 9;
  return 0;
}

// ─── 4. Array-Segment, Shape & Typestate Domains ─────────────────────────────

export function test_array_segment_shape_and_typestate(): i32 {
  // Array-Segment (0-based array of length 10, elements in [0, 100])
  let seg = arrSegWithLen(10.0, 10.0, ivRange(0.0, 100.0), true);
  if (seg.checkIndexI64(0 as i64, 9 as i64) != ARRAY_SAFE) return 1;
  if (seg.checkIndexI64(10 as i64, 15 as i64) != ARRAY_OOB) return 2;
  if (seg.checkIndexI64(5 as i64, 12 as i64) != ARRAY_MAYBE_OOB) return 3;
  if (seg.checkIndexI64(-2 as i64, -1 as i64) != ARRAY_OOB) return 4;

  let upd = seg.updateElement(ivRange(50.0, 200.0));
  if (upd.universal.hi < 200.0 || upd.current.lo < 50.0) return 5;

  // Shape domain: x |-> y, y |-> z => fold into lseg(x, z, minLen=2), acyclic, safe deref
  let sh = new SymbolicHeap(16);
  sh.addPts(1, SHAPE_FIELD_NEXT, 2);
  sh.addPts(2, SHAPE_FIELD_NEXT, 3);
  sh.addPure(PURE_NEQ, 1, 3);
  let dc1 = sh.checkDeref(1, SHAPE_FIELD_NEXT);
  if (!dc1.safe || dc1.mayBeNull) return 6;
  let dcNull = sh.checkDeref(0, SHAPE_FIELD_NEXT);
  if (dcNull.safe || !dcNull.definiteNull) return 7;
  if (!sh.isAcyclic(1)) return 8;
  if (!sh.foldStep()) return 9;
  let dcFold = sh.checkDeref(1, SHAPE_FIELD_NEXT);
  if (!dcFold.safe) return 10;

  // Typestate: File protocol (OpenR -> Read OK, Write violation, Close OK, scope leak = 0)
  let ts = new TypestateEnv(8);
  ts.initResource(0, TS_PROTO_FILE);
  if (ts.transition(0, TS_OP_FILE_OPEN_R) != 0) return 11;
  if (ts.transition(0, TS_OP_FILE_READ) != 0) return 12;
  if (ts.transition(0, TS_OP_FILE_WRITE) == 0) return 13;
  if (ts.transition(0, TS_OP_FILE_CLOSE) != 0) return 14;
  if (ts.checkScopeExitLeaks() != 0) return 15;

  // Typestate: Mutex deadlock cycle detection (A->B and B->A)
  let tm = new TypestateEnv(8);
  tm.initResource(0, TS_PROTO_MUTEX);
  tm.initResource(1, TS_PROTO_MUTEX);
  tm.transition(0, TS_OP_MUTEX_LOCK);
  tm.transition(1, TS_OP_MUTEX_LOCK);
  tm.transition(1, TS_OP_MUTEX_UNLOCK);
  tm.transition(0, TS_OP_MUTEX_UNLOCK);
  if (tm.detectLockOrderCycle()) return 16;
  tm.transition(1, TS_OP_MUTEX_LOCK);
  tm.transition(0, TS_OP_MUTEX_LOCK);
  if (!tm.detectLockOrderCycle()) return 17;

  // Typestate: Heap use-after-free violation
  let th = new TypestateEnv(8);
  th.initResource(0, TS_PROTO_HEAP);
  if (th.transition(0, TS_OP_HEAP_ALLOC) != 0) return 18;
  if (th.transition(0, TS_OP_HEAP_FREE) != 0) return 19;
  if (th.transition(0, TS_OP_HEAP_USE) == 0) return 20;
  return 0;
}

// ─── 5. Granger Reduced-Product Propagator ───────────────────────────────────

export function test_granger_reduced_product(): i32 {
  // Case 1: x in [0, 10], x == 1 (mod 2) => tightened to [1, 9]
  let g1 = new GrangerProduct(2, 32, true);
  g1.setInterval(0, 0 as i64, 10 as i64);
  g1.setCong(0, congMake(2 as i64, 1 as i64));
  if (!g1.reduce(12)) return 1;
  if (g1.getLo(0) != (1 as i64) || g1.getHi(0) != (9 as i64)) return 2;
  // KnownBits should also know bit 0 == 1!
  if ((g1.getKb(0).ones & (1 as u64)) == (0 as u64)) return 3;

  // Case 2: (x & 3) | 4 => [4, 7] via KnownBits <-> Interval reduction
  let rpXor = rpOr(rpAnd(rpTop(32, true), rpRange(3 as i64, 3 as i64, 32, true)), rpRange(4 as i64, 4 as i64, 32, true));
  let rpTight = rpReduce(rpXor);
  if (rpTight.isBot || rpTight.lo != (4 as i64) || rpTight.hi != (7 as i64)) return 4;

  // Granger with KnownBits directly for (x & 3) | 4
  let g2 = new GrangerProduct(1, 32, true);
  g2.setKb(0, kbOr(kbAnd(kbTop(32), kbConst(3 as u64, 32)), kbConst(4 as u64, 32)));
  if (!g2.reduce(12)) return 5;
  if (g2.getLo(0) != (4 as i64) || g2.getHi(0) != (7 as i64)) return 6;

  // Case 3: Cross-domain Octagon + Congruence + Interval:
  // v0 in [0, 10], v0 == 0 (mod 4) => v0 in [0, 8]
  // v1 - v0 <= 1 and v0 - v1 <= -1 (i.e. v1 == v0 + 1) => v1 in [1, 9]
  let g3 = new GrangerProduct(2, 32, true);
  g3.setInterval(0, 0 as i64, 10 as i64);
  g3.setCong(0, congMake(4 as i64, 0 as i64));
  g3.addDiff(1, 0, 1);
  g3.addDiff(0, 1, -1);
  if (!g3.reduce(12)) return 7;
  if (g3.getLo(0) != (0 as i64) || g3.getHi(0) != (8 as i64)) return 8;
  if (g3.getLo(1) != (1 as i64) || g3.getHi(1) != (9 as i64)) return 9;

  // Case 4: Contradiction detected across Congruence + Interval: x in [2, 2], x == 1 (mod 2) => bottom
  let gBad = new GrangerProduct(1, 32, true);
  gBad.setInterval(0, 2 as i64, 2 as i64);
  gBad.setCong(0, congMake(2 as i64, 1 as i64));
  if (gBad.reduce(8) || !gBad.isBot) return 10;

  return 0;
}

// ─── 6. Alias + Interprocedural Heap + Memory Safety ─────────────────────────

export function test_alias_heap_and_memory_safety(): i32 {
  // Alias lattice: must / may / no alias + escape propagation
  let al = new AliasSolver(16, 16, 32);
  let sA = al.registerAllocSite(ALLOC_HEAP, 40 as i64, 40 as i64, false, 10);
  let sB = al.registerAllocSite(ALLOC_HEAP, 16 as i64, 16 as i64, false, 11);
  al.addAddrOf(0, sA);
  al.addMustCopy(1, 0);
  al.addAddrOf(2, sB);
  al.addCopy(3, 0);
  al.addCopy(3, 2);
  al.markVarEscaped(1);
  al.solve();

  if (al.queryAlias(0, 1) != ALIAS_MUST) return 1;
  if (al.queryAlias(0, 2) != ALIAS_NO) return 2;
  if (al.queryAlias(3, 0) != ALIAS_MAY) return 3;
  if (!al.isSiteEscaped(sA) || al.isSiteEscaped(sB)) return 4;

  // Call-string table & Tarjan SCC
  let cs0 = new CallString();
  let cs1 = cs0.push(101);
  let cs2 = cs0.push(202);
  if (cs1.equals(cs2)) return 5;
  let tbl = new CallStringSummaryTable(16);
  let sum1 = new IpFnSummary(7, cs1.hash(), 2);
  sum1.orParamRole(0, IP_ROLE_FREE);
  sum1.orParamRole(1, IP_ROLE_ESCAPE);
  sum1.returnNullState = NULL_NONNULL;
  if (!tbl.insertOrJoin(sum1)) return 6;
  let hit = tbl.lookup(7, cs1);
  if (hit == null || (hit.getParamRole(0) & IP_ROLE_FREE) == 0) return 7;
  if (tbl.lookup(7, cs2) != null) return 8;

  let cg = new IpCallGraph(3);
  cg.addEdge(0, 1);
  cg.addEdge(1, 2);
  cg.addEdge(2, 1);
  let sccs = computeIpCallGraphSccs(cg);
  if (sccs.sccCount != 2) return 9;

  // Memory safety: OOB, null deref, UAF through alias, double-free, free stack, dangling return, leak
  let ms = new MemSafetyChecker(16, 16, 32);
  ms.allocHeap(0, 40 as i64, 40 as i64, 1); // 10 * i32
  ms.assignMustCopy(1, 0);                  // alias to var 0
  ms.assignNull(2);                         // definitely null
  ms.allocStack(3, 16 as i64, 2);           // stack buffer

  // Valid access i in [0, 9]
  if (ms.checkArrayAccess(0, 0 as i64, 9 as i64, 4 as i64, 10) != MS_OK) return 10;
  // Definite out-of-bounds: index 12 on length 10 array
  if (ms.checkArrayAccess(0, 12 as i64, 12 as i64, 4 as i64, 11) != MS_ERR_OOB) return 11;
  // Potential out-of-bounds: index in [8, 12]
  if (ms.checkArrayAccess(0, 8 as i64, 12 as i64, 4 as i64, 12) != MS_ERR_POTENTIAL_OOB) return 12;
  // Definite null dereference
  if (ms.checkDeref(2, 0 as i64, 0 as i64, 4 as i64, 13) != MS_ERR_NULL_DEREF) return 13;
  // Free through summary applied to var 0 -> alias var 1 triggers UAF!
  unsafe {
    let args = alloc(8 as usize) as i32*;
    args[0] = 0;
    args[1] = 3;
    let freeSum = new IpFnSummary(9, 1 as u64, 1);
    freeSum.orParamRole(0, IP_ROLE_FREE);
    ms.applySummary(freeSum, args, 1, -1, 14);
  }
  if (ms.checkDeref(1, 0 as i64, 0 as i64, 4 as i64, 15) != MS_ERR_USE_AFTER_FREE) return 14;
  // Double-free
  if (ms.freePtr(0, 16) != MS_ERR_DOUBLE_FREE) return 15;
  // Free stack buffer
  if (ms.freePtr(3, 17) != MS_ERR_FREE_STACK) return 16;
  // Returning stack pointer
  if (ms.checkReturn(3, 18) != MS_ERR_DANGLING_RETURN) return 17;
  // Unfreed non-escaped heap allocation -> leak warning
  ms.allocHeap(4, 8 as i64, 8 as i64, 19);
  if (ms.checkLeaks() != 1) return 18;
  // Sanity: all violations recorded
  if (!ms.hasViolationCode(MS_ERR_OOB) || !ms.hasViolationCode(MS_ERR_NULL_DEREF) || !ms.hasViolationCode(MS_ERR_USE_AFTER_FREE)) return 19;

  // AbstractHeap field-sensitive store/load
  let ah = new AbstractHeap(8, 8, 16);
  ah.allocHeap(0, 32 as i64, 32 as i64, false, 1);
  ah.allocHeap(1, 16 as i64, 16 as i64, false, 2);
  ah.storeField(0, 0, 1);
  ah.loadField(2, 0, 0);
  if (!ah.isMayAlias(2, 1)) return 20;
  return 0;
}

// ─── 7. Generic Monotone Worklist Dataflow Engine (Widening + Narrowing) ─────

// State: pointer to [lo, hi, isBot] (3 x i64)
function ivStateMake(lo: i64, hi: i64, isBot: bool): usize {
  unsafe {
    let p = alloc(24 as usize) as i64*;
    p[0] = lo;
    p[1] = hi;
    p[2] = (1 as i64) if isBot else (0 as i64);
    return p as usize;
  }
}

function ivStateLo(s: usize): i64 {
  unsafe { return (s as i64*)[0]; }
}

function ivStateHi(s: usize): i64 {
  unsafe { return (s as i64*)[1]; }
}

function ivStateIsBot(s: usize): bool {
  unsafe { return (s as i64*)[2] != (0 as i64); }
}

// Loop CFG: 0 (entry: i=0) -> 1 (header: guard i < 10) -> 2 (body: i = i + 1) -> 1; 1 -> 3 (exit)
function loopTransfer(blk: i32, inS: usize, ctx: usize): usize {
  if (ivStateIsBot(inS)) return inS;
  let lo = ivStateLo(inS);
  let hi = ivStateHi(inS);
  if (blk == 0) {
    return ivStateMake(0 as i64, 0 as i64, false);
  }
  if (blk == 1) {
    // Header passes state; narrowing/exit will refine
    return inS;
  }
  if (blk == 2) {
    // Loop body guard: i <= 9, then increment i = i + 1 => [lo+1, min(hi, 9)+1]
    let gHi = hi if hi <= (9 as i64) else (9 as i64);
    if (lo > gHi) return ivStateMake(1 as i64, 0 as i64, true);
    return ivStateMake(lo + (1 as i64), gHi + (1 as i64), false);
  }
  if (blk == 3) {
    // Exit guard: i >= 10
    let eLo = lo if lo >= (10 as i64) else (10 as i64);
    if (eLo > hi) return ivStateMake(1 as i64, 0 as i64, true);
    return ivStateMake(eLo, hi, false);
  }
  return inS;
}

function loopJoin(a: usize, b: usize, ctx: usize): usize {
  if (ivStateIsBot(a)) return b;
  if (ivStateIsBot(b)) return a;
  let lo = ivStateLo(a) if ivStateLo(a) < ivStateLo(b) else ivStateLo(b);
  let hi = ivStateHi(a) if ivStateHi(a) > ivStateHi(b) else ivStateHi(b);
  return ivStateMake(lo, hi, false);
}

function loopWiden(prev: usize, next: usize, ctx: usize): usize {
  if (ivStateIsBot(prev)) return next;
  if (ivStateIsBot(next)) return prev;
  let lo = (-1000000 as i64) if ivStateLo(next) < ivStateLo(prev) else ivStateLo(prev);
  let hi = (1000000 as i64) if ivStateHi(next) > ivStateHi(prev) else ivStateHi(prev);
  return ivStateMake(lo, hi, false);
}

function loopNarrow(prev: usize, next: usize, ctx: usize): usize {
  if (ivStateIsBot(prev) || ivStateIsBot(next)) return ivStateMake(1 as i64, 0 as i64, true);
  let lo = ivStateLo(next) if ivStateLo(prev) == (-1000000 as i64) else (ivStateLo(prev) if ivStateLo(prev) > ivStateLo(next) else ivStateLo(next));
  let hi = ivStateHi(next) if ivStateHi(prev) == (1000000 as i64) else (ivStateHi(prev) if ivStateHi(prev) < ivStateHi(next) else ivStateHi(next));
  if (lo > hi) return ivStateMake(1 as i64, 0 as i64, true);
  return ivStateMake(lo, hi, false);
}

function loopEquals(a: usize, b: usize, ctx: usize): bool {
  if (ivStateIsBot(a) && ivStateIsBot(b)) return true;
  if (ivStateIsBot(a) || ivStateIsBot(b)) return false;
  return ivStateLo(a) == ivStateLo(b) && ivStateHi(a) == ivStateHi(b);
}

export function test_dataflow_worklist_widen_narrow(): i32 {
  let cfg = new DfCfg(8, 16);
  let b0 = cfg.addBlock();
  let b1 = cfg.addBlock();
  let b2 = cfg.addBlock();
  let b3 = cfg.addBlock();
  cfg.addEdge(b0, b1);
  cfg.addEdge(b1, b2);
  cfg.addEdge(b2, b1); // back-edge
  cfg.addEdge(b1, b3);

  let bot = ivStateMake(1 as i64, 0 as i64, true);
  let entry = ivStateMake(0 as i64, 0 as i64, false);
  let res = dfSolveWorklist(
    cfg,
    b0,
    DF_FWD,
    bot,
    entry,
    0 as usize,
    2,
    3,
    64,
    loopTransfer,
    loopJoin,
    loopWiden,
    loopNarrow,
    loopEquals
  );

  if (!res.converged) return 1;
  if (res.widenCount < 1) return 2;
  if (res.narrowCount < 1) return 3;
  // After narrowing, loop header b1 must tighten from [0, 1000000] down to [0, 10]!
  let hdrIn = res.getIn(b1);
  if (ivStateLo(hdrIn) != (0 as i64) || ivStateHi(hdrIn) != (10 as i64)) return 4;
  // Exit block b3 sees exact loop exit value [10, 10]!
  let exitOut = res.getOut(b3);
  if (ivStateLo(exitOut) != (10 as i64) || ivStateHi(exitOut) != (10 as i64)) return 5;

  // Also test bit-vector reaching-defs solver
  cfg.setGenKill(b0, 1 as u32, 0 as u32, 0 as u32, 0 as u32);
  cfg.setGenKill(b2, 2 as u32, 0 as u32, 1 as u32, 0 as u32);
  let bv = dfSolveBitVec(cfg, b0, DF_FWD, DF_UNION, 0 as u32, 0 as u32, 32);
  unsafe {
    if (bv.inLo[b1] != (3 as u32)) return 6;
    if (bv.outLo[b2] != (2 as u32)) return 7;
  }
  return 0;
}

// ─── 8. MIR Abstract Interpreter Reduced-Product Integration ─────────────────

export function test_mir_reduced_product_pass(): i32 {
  let mod = new MirModule();
  let fn = new MirFunc(0, "rp_fn" as usize, 5, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let pX = b.addFuncParam(TY_MIR_I32);
  let r = b.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = b.addBlock(r);

  b.positionAtBlock(bb);
  let c3 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 3 as i64, 0);
  let c4 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 4 as i64, 0);
  let c2 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
  let c10 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 10 as i64, 0);
  let m = b.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, pX, c3);
  let orv = b.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, m, c4);
  // orv is in [4, 7] => safe non-zero divisor!
  let q = b.appendInst2(MIR_OP_SDIV, TY_MIR_I32, 0, 0, 0 as i64, 0, c10, orv);
  // sh = pX << 2 => congruence 0 mod 4; sh % 4 == 0
  let sh = b.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, pX, c2);
  let rem = b.appendInst2(MIR_OP_SREM, TY_MIR_I32, 0, 0, 0 as i64, 0, sh, c4);
  b.setTermRet(bb, q);
  mirAnalyzeFunc(fn);

  let ai = mirRunAbstractInterp(mod, fn, true);
  unsafe {
    // (x & 3) | 4 must tighten to exact range [4, 7]
    if (ai.rpValid[orv] == (0 as u8)) return 1;
    if (ai.rpLo[orv] != (4 as i64) || ai.rpHi[orv] != (7 as i64)) return 2;
    // Division by orv in [4, 7] must be proved non-zero & no-trap!
    if ((fn.valFlags[orv] & VF_NONZERO) == 0 || (fn.valFlags[q] & VF_NOTRAP) == 0) return 3;
    // Quotient 10 / [4, 7] must be in [1, 2]
    if (ai.rpValid[q] == (0 as u8) || ai.rpLo[q] != (1 as i64) || ai.rpHi[q] != (2 as i64)) return 4;
    // Reduced-product tightening counter recorded
    if (ai.reducedTightenings < 2) return 5;
    if (ai.rpValid[rem] == (0 as u8)) return 6;
  }
  if (rem < 0) return 7;

  // Test power-of-2 rpDiv / rpRem & no-trap
  unsafe {
    let noTrap = alloc(4 as usize) as i32*;
    let a = rpRange(8 as i64, 24 as i64, 32, true);
    let d4 = rpRange(4 as i64, 4 as i64, 32, true);
    let quot = rpDiv(a, d4, true, noTrap);
    if (noTrap[0] != 1 || quot.lo != (2 as i64) || quot.hi != (6 as i64)) return 8;
    let r4 = rpRem(rpRange(0 as i64, 100 as i64, 32, true), d4, true, noTrap);
    if (noTrap[0] != 1 || r4.lo != (0 as i64) || r4.hi != (3 as i64)) return 9;
    let evenAdd = rpAdd(rpRange(0 as i64, 10 as i64, 32, true), rpRange(1 as i64, 1 as i64, 32, true), OVF_WRAP, noTrap);
    if (evenAdd.lo != (1 as i64) || evenAdd.hi != (11 as i64)) return 10;
  }

  return 0;
}
