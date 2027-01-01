// SPDX-License-Identifier: AGPL-3.0-or-later
// Stream B: Deeper @modelscript/std 1.0 polish tests:
//   - Unicode combining marks, regional indicators, grapheme clusters, NFC/NFD normalization
//   - Expanded vstd contracts on Deque, BitSet, HashMap, BTreeMap
//   - Math extensions: Tsitouras 5(4), SDIRK2, Two-Phase Simplex LP, NSGA-II, UKF, Particle Filter
import { bitsetBitShift, BitSet, bitsetWordCount, bitsetWordIndex } from "@modelscript/std/coll/bit-set";
import { btreeChildCount, BTreeMap, btreeMaxKeys } from "@modelscript/std/coll/btree-map";
import { Deque, dequeRingIndex } from "@modelscript/std/coll/deque";
import { hashLoadExceeds, HashMap, hashSlotIndex } from "@modelscript/std/coll/hash-map";
import { abs, cos, exp, sin } from "@modelscript/std/core/math";
import {
  nsga2CrowdingDistance,
  nsga2NonDominatedSort,
  particleFilterEss,
  particleFilterNormalizeWeights,
  particleFilterResampleSystematic,
  sdirk2Integrate,
  sdirk2Step,
  simplexSolveLP,
  SimplexStatus,
  tsit5Integrate,
  ukfPredict,
  ukfUpdate,
} from "@modelscript/std/math";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import {
  composeCanonical,
  decomposeCanonical,
  graphemeClusterCount,
  isCombiningMark,
  isRegionalIndicator,
  normalizeNfcUtf8,
  normalizeNfdUtf8,
  String,
} from "@modelscript/std/text";

// Helper: exact byte-wise equality for String views.
function strEq(a: String, b: String): bool {
  if (a.len != b.len) return false;
  for (let i: isize = 0; i < a.len; i += 1) {
    unsafe { if (a.data[i] != b.data[i]) return false; }
  }
  return true;
}

export function test_unicode_graphemes_and_normalization(): i32 {
  arenaInit(16);

  // Combining marks & variation selectors
  if (!isCombiningMark(0x0301)) return 1; // acute
  if (!isCombiningMark(0x0327)) return 2; // cedilla
  if (!isCombiningMark(0x1AB0)) return 3;
  if (!isCombiningMark(0x1DC0)) return 4;
  if (!isCombiningMark(0x20D0)) return 5;
  if (!isCombiningMark(0xFE0F)) return 6; // VS16
  if (!isCombiningMark(0xFE20)) return 7;
  if (isCombiningMark(0x0041)) return 8; // 'A'

  // Regional indicators
  if (!isRegionalIndicator(0x1F1E6)) return 9;  // 🇦
  if (!isRegionalIndicator(0x1F1FF)) return 10; // 🇿
  if (isRegionalIndicator(0x1F1E5)) return 11;

  // Grapheme cluster counts
  let ascii = String.fromCString("hello" as usize);
  if (graphemeClusterCount(ascii) != 5) return 12;

  let crlf = String.fromCString("a\r\nb\r\n" as usize);
  if (graphemeClusterCount(crlf) != 4) return 13; // 'a', '\r\n', 'b', '\r\n'

  let comb = String.fromCString("éx" as usize);
  if (graphemeClusterCount(comb) != 2) return 14; // 'e'+'acute', 'x'

  // ZWJ sequence: woman + ZWJ + rocket (3 code points -> 1 cluster)
  let zwj = String.fromCString("👩‍🚀" as usize);
  if (graphemeClusterCount(zwj) != 1) return 15;

  // Regional Indicator pairs: US flag (2 RIs -> 1 cluster), US+DE (4 RIs -> 2 clusters)
  let flagUS = String.fromCString("🇺🇸" as usize);
  if (graphemeClusterCount(flagUS) != 1) return 16;
  let flags = String.fromCString("🇺🇸🇩🇪" as usize);
  if (graphemeClusterCount(flags) != 2) return 17;

  // Canonical decomposition / composition spot checks
  unsafe {
    let pair = alloc(8) as i32*;
    if (!decomposeCanonical(0x00E9, &pair[0], &pair[1])) return 18; // é
    if (pair[0] != 0x0065 || pair[1] != 0x0301) return 19;
    if (composeCanonical(0x0065, 0x0301) != 0x00E9) return 20;
    if (!decomposeCanonical(0x00C7, &pair[0], &pair[1])) return 21; // Ç
    if (pair[0] != 0x0043 || pair[1] != 0x0327) return 22;
  }
  if (composeCanonical(0x0043, 0x0327) != 0x00C7) return 23;
  if (composeCanonical(0x00DC, 0x0301) != 0x01D7) return 24; // Ǘ (Ü + acute)
  if (composeCanonical(0x0061, 0x0062) != -1) return 25;
  if (composeCanonical(0x0079, 0x0308) != 0x00FF) return 26; // ÿ
  if (composeCanonical(0x0041, 0x030A) != 0x00C5) return 27; // Å

  // NFD / NFC round-trip & idempotence on "Café naïve résumé Über"
  let sample = String.fromCString("Café naïve résumé Über" as usize);
  let nfd = normalizeNfdUtf8(sample);
  let nfc = normalizeNfcUtf8(sample);
  let nfcFromNfd = normalizeNfcUtf8(nfd);
  let nfdFromNfc = normalizeNfdUtf8(nfc);
  let nfdIdem = normalizeNfdUtf8(nfd);
  let nfcIdem = normalizeNfcUtf8(nfc);

  // Decomposed string has 5 extra combining marks (é, ï, é, é, Ü), each 2 bytes UTF-8 vs precomposed 2 bytes -> +5 bytes.
  if (nfd.len != sample.len + 5) return 28;
  if (!strEq(nfc, sample)) return 29;
  if (!strEq(nfcFromNfd, nfc)) return 30;
  if (!strEq(nfdFromNfc, nfd)) return 31;
  if (!strEq(nfdIdem, nfd)) return 32;
  if (!strEq(nfcIdem, nfc)) return 33;
  // Grapheme count should match NFC and NFD.
  if (graphemeClusterCount(nfd) != graphemeClusterCount(sample)) return 34;

  // Empty string safety
  let empty = String.new(0, 0);
  if (graphemeClusterCount(empty) != 0) return 35;
  if (normalizeNfdUtf8(empty).len != 0) return 36;
  if (normalizeNfcUtf8(empty).len != 0) return 37;
  return 0;
}

export function test_container_vstd_contracts(): i32 {
  arenaInit(16);

  // Deque ring index + safe/unchecked helpers
  if (dequeRingIndex(0, 0, 8) != 0) return 1;
  if (dequeRingIndex(6, 3, 8) != 1) return 2;
  if (dequeRingIndex(7, 7, 8) != 6) return 3;
  let dq = new Deque<i32>(8);
  dq.pushBack(10);
  dq.pushBack(20);
  dq.pushFront(5);
  if (dq.size() != 3) return 4;
  let pf = dq.peekFront();
  let pb = dq.peekBack();
  if (pf == null || pf != 5) return 5;
  if (pb == null || pb != 20) return 6;
  if (dq.getUnchecked(1) != 10) return 7;

  // BitSet math helpers + unchecked access
  if (bitsetWordCount(0) != 0) return 8;
  if (bitsetWordCount(1) != 1) return 9;
  if (bitsetWordCount(64) != 1) return 10;
  if (bitsetWordCount(65) != 2) return 11;
  if (bitsetWordIndex(0) != 0 || bitsetWordIndex(63) != 0 || bitsetWordIndex(64) != 1) return 12;
  if (bitsetBitShift(0) != 0 || bitsetBitShift(63) != 63 || bitsetBitShift(64) != 0) return 13;
  let bs = new BitSet(128);
  bs.setUnchecked(70);
  if (!bs.testUnchecked(70)) return 14;
  if (bs.testUnchecked(69)) return 15;
  // Defensive OOB test still returns false
  if (bs.test(-1) || bs.test(128)) return 16;

  // HashMap helpers
  if (hashSlotIndex(0x12345u64, 7) != 5) return 17;
  if (hashSlotIndex(0xFFFFu64, 15) != 15) return 18;
  if (hashLoadExceeds(5, 8)) return 19;
  if (!hashLoadExceeds(6, 8)) return 20;
  let hm = new HashMap<i32, i32>(8);
  hm.put(1, 11);
  let hv = hm.get(1);
  if (hv == null || hv != 11) return 21;

  // BTreeMap helpers
  if (btreeMaxKeys(8) != 7) return 22;
  if (btreeChildCount(0) != 1 || btreeChildCount(7) != 8) return 23;
  let bt = new BTreeMap<i32, i32>();
  bt.set(3, 30);
  let bv = bt.get(3);
  if (bv == null || bv != 30) return 24;
  return 0;
}

function rhsExpDecay(t: f64, y: f64*, dy: f64*): void {
  let _t = t;
  unsafe { dy[0] = -y[0]; }
}

function rhsHarmonic(t: f64, y: f64*, dy: f64*): void {
  let _t = t;
  unsafe {
    dy[0] = y[1];
    dy[1] = -y[0];
  }
}

function rhsStiff500(t: f64, y: f64*, dy: f64*): void {
  let _t = t;
  unsafe { dy[0] = -500.0 * y[0]; }
}

export function test_ode_ext_tsit5_and_sdirk2(): i32 {
  arenaInit(16);

  // 1. Tsit5 on y' = -y over [0, 2]
  unsafe {
    let y1 = alloc(8) as f64*;
    let s1 = alloc(8 * 8) as f64*;
    y1[0] = 1.0;
    let r1 = tsit5Integrate(rhsExpDecay, 0.0, 2.0, 0.1, y1, s1, 1, 1e-10, 1e-12, 10000);
    if (!r1.converged) return 1;
    if (abs(y1[0] - exp(-2.0)) > 1e-8) return 2;
  }

  // 2. Tsit5 on harmonic oscillator y'' = -y over [0, 3.0]
  unsafe {
    let y2 = alloc(2 * 8) as f64*;
    let s2 = alloc(16 * 8) as f64*;
    y2[0] = 1.0;
    y2[1] = 0.0;
    let r2 = tsit5Integrate(rhsHarmonic, 0.0, 3.0, 0.1, y2, s2, 2, 1e-10, 1e-12, 10000);
    if (!r2.converged) return 3;
    if (abs(y2[0] - cos(3.0)) > 1e-8) return 4;
    if (abs(y2[1] + sin(3.0)) > 1e-8) return 5;
  }

  // 3. SDIRK2 single stiff step on y' = -500 y with dt = 0.05 (L-stable: |R(-25)| < 0.2)
  unsafe {
    let y3 = alloc(8) as f64*;
    let y3Out = alloc(8) as f64*;
    let s3 = alloc(9 * 8) as f64*;
    y3[0] = 1.0;
    let st = sdirk2Step(rhsStiff500, 0.0, 0.05, y3, y3Out, s3, 1, 1.0, 1.0);
    if (!st.accepted) return 6;
    if (abs(y3Out[0]) > 0.25) return 7; // Bounded, no blow-up!

    // 4. SDIRK2 adaptive integrate on stiff y' = -500 y from 0 to 0.2 starting at dtInit = 0.05
    y3[0] = 1.0;
    let r3 = sdirk2Integrate(rhsStiff500, 0.0, 0.2, 0.05, y3, s3, 1, 1e-3, 1e-6, 5000);
    if (!r3.converged) return 8;
    if (abs(y3[0] - exp(-100.0)) > 1e-3) return 9;
  }
  return 0;
}

export function test_opt_ext_simplex_and_nsga2(): i32 {
  arenaInit(16);

  // 1. Standard LP: max 3x1 + 2x2 s.t. x1 + x2 <= 4, x1 <= 2, x2 <= 3, x >= 0
  //    Optimal: x = (2, 2), obj = 10.
  unsafe {
    let c1 = alloc(2 * 8) as f64*;
    let a1 = alloc(6 * 8) as f64*;
    let b1 = alloc(3 * 8) as f64*;
    let x1 = alloc(2 * 8) as f64*;
    c1[0] = 3.0; c1[1] = 2.0;
    a1[0] = 1.0; a1[1] = 1.0; b1[0] = 4.0;
    a1[2] = 1.0; a1[3] = 0.0; b1[1] = 2.0;
    a1[4] = 0.0; a1[5] = 1.0; b1[2] = 3.0;
    let res1 = simplexSolveLP(c1, a1, b1, 3, 2, x1, 100);
    if (res1.status != SimplexStatus.Optimal) return 1;
    if (abs(x1[0] - 2.0) > 1e-7 || abs(x1[1] - 2.0) > 1e-7 || abs(res1.objVal - 10.0) > 1e-7) return 2;
  }

  // 2. LP with negative RHS (exercises Phase I): max x1 + x2 s.t. x1 + x2 <= 5, -x1 - x2 <= -3
  //    Feasible region: 3 <= x1 + x2 <= 5, optimal obj = 5.
  unsafe {
    let c2 = alloc(2 * 8) as f64*;
    let a2 = alloc(4 * 8) as f64*;
    let b2 = alloc(2 * 8) as f64*;
    let x2 = alloc(2 * 8) as f64*;
    c2[0] = 1.0; c2[1] = 1.0;
    a2[0] = 1.0; a2[1] = 1.0; b2[0] = 5.0;
    a2[2] = -1.0; a2[3] = -1.0; b2[1] = -3.0;
    let res2 = simplexSolveLP(c2, a2, b2, 2, 2, x2, 100);
    if (res2.status != SimplexStatus.Optimal) return 3;
    if (abs(res2.objVal - 5.0) > 1e-7) return 4;

    // 3. Infeasible LP: x1 + x2 <= 2 and -x1 - x2 <= -5 (sum >= 5)
    let b3 = alloc(2 * 8) as f64*;
    b3[0] = 2.0; b3[1] = -5.0;
    let res3 = simplexSolveLP(c2, a2, b3, 2, 2, x2, 100);
    if (res3.status != SimplexStatus.Infeasible) return 5;

    // 4. Unbounded LP: max x1 + x2 s.t. x1 - x2 <= 1, x >= 0
    let a4 = alloc(2 * 8) as f64*;
    let b4 = alloc(8) as f64*;
    a4[0] = 1.0; a4[1] = -1.0; b4[0] = 1.0;
    let res4 = simplexSolveLP(c2, a4, b4, 1, 2, x2, 100);
    if (res4.status != SimplexStatus.Unbounded) return 6;
  }

  // 5. NSGA-II non-dominated sort & crowding distance on 2 objectives (5 points)
  // Front 0: p0=(1,5), p1=(2,3), p2=(5,1)
  // Front 1: p3=(3,4) dominated by p1=(2,3)
  // Front 2: p4=(4,5) dominated by p3=(3,4)
  unsafe {
    let objs = alloc(10 * 8) as f64*;
    let ranks = alloc((5 as usize) * (sizeof(isize) as usize)) as isize*;
    let crowd = alloc(5 * 8) as f64*;
    objs[0] = 1.0; objs[1] = 5.0;
    objs[2] = 2.0; objs[3] = 3.0;
    objs[4] = 5.0; objs[5] = 1.0;
    objs[6] = 3.0; objs[7] = 4.0;
    objs[8] = 4.0; objs[9] = 5.0;

    let nFronts = nsga2NonDominatedSort(objs, 5, 2, ranks);
    if (nFronts != 3) return 7;
    if (ranks[0] != 0 || ranks[1] != 0 || ranks[2] != 0) return 8;
    if (ranks[3] != 1 || ranks[4] != 2) return 9;

    nsga2CrowdingDistance(objs, ranks, 5, 2, crowd);
    let inf = 1.0 / 0.0;
    if (crowd[0] != inf || crowd[2] != inf) return 10;
    // Interior front-0 point p1: (5-1)/4 + (5-1)/4 = 2.0
    if (abs(crowd[1] - 2.0) > 1e-12) return 11;
  }
  return 0;
}

// Constant-velocity 2D state: [px, py, vx, vy] with dt = 1.0
function ukfCvTransition(xIn: f64*, xOut: f64*, ctx: usize): void {
  let _c = ctx;
  unsafe {
    xOut[0] = xIn[0] + xIn[2];
    xOut[1] = xIn[1] + xIn[3];
    xOut[2] = xIn[2];
    xOut[3] = xIn[3];
  }
}

// Position measurement: [px, py]
function ukfPosMeas(xIn: f64*, zOut: f64*, ctx: usize): void {
  let _c = ctx;
  unsafe {
    zOut[0] = xIn[0];
    zOut[1] = xIn[1];
  }
}

export function test_uq_ext_ukf_and_particle_filter(): i32 {
  arenaInit(16);

  // 1. UKF tracking a 2D constant-velocity target moving at (1.0, 0.5) per step
  unsafe {
    let x = alloc(4 * 8) as f64*;
    let cov = alloc(16 * 8) as f64*;
    let q = alloc(16 * 8) as f64*;
    let r = alloc(4 * 8) as f64*;
    let z = alloc(2 * 8) as f64*;

    for (let i: isize = 0; i < 4; i += 1) x[i] = 0.0;
    for (let i: isize = 0; i < 16; i += 1) {
      cov[i] = 0.0;
      q[i] = 0.0;
    }
    cov[0] = 4.0; cov[5] = 4.0; cov[10] = 1.0; cov[15] = 1.0;
    q[0] = 0.01; q[5] = 0.01; q[10] = 0.01; q[15] = 0.01;
    r[0] = 0.1; r[1] = 0.0; r[2] = 0.0; r[3] = 0.1;

    let initPosVar = cov[0];
    for (let step: isize = 1; step <= 8; step += 1) {
      if (!ukfPredict(ukfCvTransition, 0 as usize, x, cov, q, 4, 0.5, 2.0, 0.0)) return 1;
      z[0] = step as f64;
      z[1] = 0.5 * (step as f64);
      if (!ukfUpdate(ukfPosMeas, 0 as usize, x, cov, z, r, 4, 2, 0.5, 2.0, 0.0)) return 2;
    }
    if (abs(x[0] - 8.0) > 0.25 || abs(x[1] - 4.0) > 0.25) return 3;
    if (abs(x[2] - 1.0) > 0.25 || abs(x[3] - 0.5) > 0.25) return 4;
    if (!(cov[0] < initPosVar)) return 5; // Covariance reduced!
  }

  // 2. Particle filter log-sum-exp normalization, ESS, and systematic resampling
  unsafe {
    let logW = alloc(5 * 8) as f64*;
    let w = alloc(5 * 8) as f64*;
    let idx = alloc((5 as usize) * (sizeof(isize) as usize)) as isize*;
    // Use large negative offset to verify log-sum-exp numerical stability.
    logW[0] = -1005.0;
    logW[1] = -1005.0;
    logW[2] = -1000.0; // Dominant particle
    logW[3] = -1005.0;
    logW[4] = -1005.0;

    let logZ = particleFilterNormalizeWeights(logW, 5, w);
    if (logZ < -1001.0 || logZ > -999.0) return 6;

    let wSum = 0.0;
    for (let i: isize = 0; i < 5; i += 1) wSum += w[i];
    if (abs(wSum - 1.0) > 1e-12) return 7;
    if (w[2] < 0.95) return 8;

    let ess = particleFilterEss(w, 5);
    if (ess <= 1.0 || ess > 1.2) return 9;

    // Uniform weights should yield ESS == N.
    let uLogW = alloc(4 * 8) as f64*;
    let uW = alloc(4 * 8) as f64*;
    for (let i: isize = 0; i < 4; i += 1) uLogW[i] = 0.0;
    let _uz = particleFilterNormalizeWeights(uLogW, 4, uW);
    if (abs(particleFilterEss(uW, 4) - 4.0) > 1e-12) return 10;

    // Systematic resampling must preserve dominant particle index 2 in majority of slots.
    particleFilterResampleSystematic(w, 5, 0.37, idx);
    let domCount: isize = 0;
    for (let i: isize = 0; i < 5; i += 1) {
      if (idx[i] < 0 || idx[i] >= 5) return 11;
      if (idx[i] == 2) domCount += 1;
    }
    if (domCount < 4) return 12;
  }
  return 0;
}
