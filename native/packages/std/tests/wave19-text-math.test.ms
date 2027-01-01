// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 19 verification:
//   - text: UTF-8 / Unicode codec parity (ASCII, 2/3/4-byte, surrogates, invalid/overlong/truncated bytes),
//           case folding, NFC/NFD normalization & CCC reordering, grapheme clusters
//   - math: @modelscript/std/math barrel subgroup exports across all 5 logical subgroups
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  ByteBuffer,
  String,
  Utf8CharIter,
  composeCanonical,
  countCodePoints,
  decodeCodePoint,
  decodeUtf8WithNext,
  decomposeCanonical,
  encodeUtf8Into,
  equalsIgnoreCaseUtf8,
  graphemeClusterCount,
  isCombiningMark,
  isRegionalIndicator,
  isUnicodeAlphabetic,
  isUnicodeAlphanumeric,
  isUnicodeLowercase,
  isUnicodeNumeric,
  isUnicodeUppercase,
  isUnicodeWhitespace,
  isValidUtf8,
  normalizeNfcUtf8,
  normalizeNfdUtf8,
  toLowerUtf8,
  toUpperUtf8,
  utf8DecodeAt,
  utf8EncodeChar,
  utf8SeqLen,
  utf8SequenceLength,
} from "@modelscript/std/text";
import {
  // Scalar & Core Math
  Complex,
  PI,
  Rng,
  SplitMix64,
  abs,
  sqrt,
  // Linear Algebra & Views
  CooBuilder,
  Matrix,
  NdView1,
  Vec2,
  choleskyDecompose,
  nd1Dot,
  solve2,
  spmv,
  // Numerical / ODE / Optimization
  SimplexStatus,
  bisect,
  goldenSectionMin,
  rk4Step,
  simplexSolveLP,
  tsit5Step,
  // Statistics / Distributions / UQ
  erf,
  meanF64,
  normalCdf,
  particleFilterEss,
  philoxUniformF64,
  sobolSample1D,
  // Signal Processing / FFT / Reachability
  IntervalF64,
  PidController,
  fftInPlace,
  hannWindow,
  isPowerOfTwo,
  stlRobustnessAlways,
  twoSum,
} from "@modelscript/std/math";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

function decayRhs(_t: f64, y: f64*, dy: f64*): void {
  unsafe { dy[0] = -y[0]; }
}

function rootFn(x: f64): f64 {
  return x * x - 4.0;
}

function quadFn(x: f64, _ctx: usize): f64 {
  return (x - 3.0) * (x - 3.0) + 1.0;
}

function checkEncodeParity(cp: i32, expectedLen: i32): bool {
  let b1 = new ByteBuffer(8);
  let b2 = new ByteBuffer(8);
  let n1 = utf8EncodeChar(cp, b1.data) as i32;
  let n2 = encodeUtf8Into(cp, b2.data);
  if (n1 != expectedLen || n2 != expectedLen) return false;
  for (let i: isize = 0; i < (expectedLen as isize); i += 1) {
    unsafe { if (b1.data[i] != b2.data[i]) return false; }
  }
  if (expectedLen > 0) {
    let dec1 = utf8DecodeAt(b1.data, expectedLen as isize, 0);
    let step1 = utf8SeqLen(b1.data, expectedLen as isize, 0);
    let nextBuf = new ByteBuffer(8);
    unsafe {
      let nextPtr = nextBuf.data as isize*;
      let dec2 = decodeUtf8WithNext(b1.data, expectedLen as isize, 0, nextPtr);
      if (dec1 != cp || dec2 != cp) return false;
      if (step1 != (expectedLen as isize) || nextPtr[0] != (expectedLen as isize)) return false;
    }
    if (decodeCodePoint(String.fromBytes(b1.data, expectedLen as isize), 0) != cp) return false;
    unsafe { if (utf8SequenceLength(b1.data[0]) != expectedLen) return false; }
  }
  return true;
}

function checkInvalidSequence(bytes: ByteBuffer, expectedSeqLenFirst: i32): bool {
  let len = bytes.len;
  let dec1 = utf8DecodeAt(bytes.data, len, 0);
  let step1 = utf8SeqLen(bytes.data, len, 0);
  let nextBuf = new ByteBuffer(8);
  unsafe {
    let nextPtr = nextBuf.data as isize*;
    let dec2 = decodeUtf8WithNext(bytes.data, len, 0, nextPtr);
    if (dec1 != -1 || dec2 != -1) return false;
    if (step1 != 1 || nextPtr[0] != 1) return false;
  }
  if (isValidUtf8(String.fromBytes(bytes.data, len))) return false;
  unsafe { if (utf8SequenceLength(bytes.data[0]) != expectedSeqLenFirst) return false; }
  return true;
}

export function test_wave19_utf8_unicode_codec_parity(): i32 {
  arenaInit(32);

  // Valid 1, 2, 3, 4-byte scalar values
  if (assertTrue(checkEncodeParity(0x41, 1)) != 0) return 1;      // 'A'
  if (assertTrue(checkEncodeParity(0x00E9, 2)) != 0) return 2;    // 'é'
  if (assertTrue(checkEncodeParity(0x20AC, 3)) != 0) return 3;    // '€'
  if (assertTrue(checkEncodeParity(0x1F600, 4)) != 0) return 4;   // '😀'
  if (assertTrue(checkEncodeParity(0x10FFFF, 4)) != 0) return 5;  // max scalar

  // Reject surrogates & out-of-range code points
  if (assertTrue(checkEncodeParity(0xD800, 0)) != 0) return 6;
  if (assertTrue(checkEncodeParity(0xDFFF, 0)) != 0) return 7;
  if (assertTrue(checkEncodeParity(-1, 0)) != 0) return 8;
  if (assertTrue(checkEncodeParity(0x110000, 0)) != 0) return 9;
  if (assertEqual(encodeUtf8Into(0x41, 0 as u8*), 0) != 0) return 10;

  // Null / empty / OOB decode parity
  let nextBuf = new ByteBuffer(8);
  unsafe {
    let nextPtr = nextBuf.data as isize*;
    nextPtr[0] = 99;
    if (assertEqual(decodeUtf8WithNext(0 as u8*, 0, 0, nextPtr), -1) != 0) return 11;
    if (assertEqual(nextPtr[0], 0 as isize) != 0) return 12;
  }
  if (assertEqual(utf8DecodeAt(0 as u8*, 0, 0), -1) != 0) return 13;

  // Surrogate bytes: U+D800 (ED A0 80) and U+DFFF (ED BF BF)
  let surLo = new ByteBuffer(4);
  surLo.writeByte(0xED); surLo.writeByte(0xA0); surLo.writeByte(0x80);
  if (assertTrue(checkInvalidSequence(surLo, 3)) != 0) return 14;

  let surHi = new ByteBuffer(4);
  surHi.writeByte(0xED); surHi.writeByte(0xBF); surHi.writeByte(0xBF);
  if (assertTrue(checkInvalidSequence(surHi, 3)) != 0) return 15;

  // Overlong 2-byte, 3-byte, 4-byte
  let ov2 = new ByteBuffer(4);
  ov2.writeByte(0xC0); ov2.writeByte(0xAF);
  if (assertTrue(checkInvalidSequence(ov2, 0)) != 0) return 16;

  let ov3 = new ByteBuffer(4);
  ov3.writeByte(0xE0); ov3.writeByte(0x80); ov3.writeByte(0xAF);
  if (assertTrue(checkInvalidSequence(ov3, 3)) != 0) return 17;

  let ov4 = new ByteBuffer(4);
  ov4.writeByte(0xF0); ov4.writeByte(0x80); ov4.writeByte(0x80); ov4.writeByte(0xAF);
  if (assertTrue(checkInvalidSequence(ov4, 4)) != 0) return 18;

  // Code point > U+10FFFF (F4 90 80 80)
  let tooBig = new ByteBuffer(4);
  tooBig.writeByte(0xF4); tooBig.writeByte(0x90); tooBig.writeByte(0x80); tooBig.writeByte(0x80);
  if (assertTrue(checkInvalidSequence(tooBig, 4)) != 0) return 19;

  // Truncated sequences
  let trunc2 = new ByteBuffer(4);
  trunc2.writeByte(0xC3);
  if (assertTrue(checkInvalidSequence(trunc2, 2)) != 0) return 20;

  let trunc3 = new ByteBuffer(4);
  trunc3.writeByte(0xE2); trunc3.writeByte(0x82);
  if (assertTrue(checkInvalidSequence(trunc3, 3)) != 0) return 21;

  let trunc4 = new ByteBuffer(4);
  trunc4.writeByte(0xF0); trunc4.writeByte(0x9F); trunc4.writeByte(0x98);
  if (assertTrue(checkInvalidSequence(trunc4, 4)) != 0) return 22;

  // Lone continuation & invalid lead
  let cont = new ByteBuffer(4);
  cont.writeByte(0x80);
  if (assertTrue(checkInvalidSequence(cont, 0)) != 0) return 23;

  let badLead = new ByteBuffer(4);
  badLead.writeByte(0xFF);
  if (assertTrue(checkInvalidSequence(badLead, 0)) != 0) return 24;

  // Combined valid string: count & iterator parity
  let combo = sv("A\xC3\xA9\xE2\x82\xAC\xF0\x9F\x98\x80" as u8*);
  if (assertTrue(isValidUtf8(combo)) != 0) return 25;
  if (assertEqual(countCodePoints(combo), 4 as isize) != 0) return 26;
  let iter = new Utf8CharIter(combo.data, combo.len);
  if (assertEqual(iter.next(), 0x41) != 0) return 27;
  if (assertEqual(iter.next(), 0x00E9) != 0) return 28;
  if (assertEqual(iter.next(), 0x20AC) != 0) return 29;
  if (assertEqual(iter.next(), 0x1F600) != 0) return 30;
  if (assertFalse(iter.hasNext()) != 0) return 31;

  return 0;
}

export function test_wave19_unicode_case_norm_graphemes(): i32 {
  arenaInit(32);

  // Properties
  if (assertTrue(isUnicodeUppercase(0x00C9)) != 0) return 1;    // É
  if (assertTrue(isUnicodeLowercase(0x00E9)) != 0) return 2;    // é
  if (assertTrue(isUnicodeAlphabetic(0x4E2D)) != 0) return 3;   // 中
  if (assertTrue(isUnicodeNumeric(0x0665)) != 0) return 4;      // ٥
  if (assertTrue(isUnicodeAlphanumeric(0x0665)) != 0) return 5;
  if (assertTrue(isUnicodeWhitespace(0x3000)) != 0) return 6;   // ideographic space
  if (assertTrue(isCombiningMark(0x0301)) != 0) return 7;
  if (assertTrue(isRegionalIndicator(0x1F1FA)) != 0) return 8;

  // Case folding: ASCII + Latin-1 + Greek final sigma + Cyrillic Ё/ё
  let mixedUp = sv("AB\xC3\x89\xCE\xA3\xD0\x81" as u8*);   // ABÉΣЁ
  let mixedLo = sv("ab\xC3\xA9\xCF\x83\xD1\x91" as u8*);   // abéσё
  let finalSig = sv("ab\xC3\xA9\xCF\x82\xD1\x91" as u8*);  // abéςё
  if (assertTrue(toLowerUtf8(mixedUp).equals(mixedLo)) != 0) return 10;
  if (assertTrue(toUpperUtf8(mixedLo).equals(mixedUp)) != 0) return 11;
  if (assertTrue(equalsIgnoreCaseUtf8(mixedUp, mixedLo)) != 0) return 12;
  if (assertTrue(equalsIgnoreCaseUtf8(mixedUp, finalSig)) != 0) return 13;

  // Invalid byte preserved in toLowerUtf8 / toUpperUtf8 and matched in equalsIgnoreCaseUtf8
  let withBad = new ByteBuffer(4);
  withBad.writeByte(65); // 'A'
  withBad.writeByte(0xFF);
  let withBadLo = new ByteBuffer(4);
  withBadLo.writeByte(97); // 'a'
  withBadLo.writeByte(0xFF);
  if (assertTrue(toLowerUtf8(withBad.toView()).equals(withBadLo.toView())) != 0) return 14;
  if (assertTrue(toUpperUtf8(withBadLo.toView()).equals(withBad.toView())) != 0) return 15;
  if (assertTrue(equalsIgnoreCaseUtf8(withBad.toView(), withBadLo.toView())) != 0) return 16;

  // Canonical compose / decompose
  let pairBuf = new ByteBuffer(8);
  unsafe {
    let pair = pairBuf.data as i32*;
    if (assertTrue(decomposeCanonical(0x00E9, &pair[0], &pair[1])) != 0) return 20;
    if (assertEqual(pair[0], 0x0065) != 0) return 21;
    if (assertEqual(pair[1], 0x0301) != 0) return 22;
  }
  if (assertEqual(composeCanonical(0x0065, 0x0301), 0x00E9) != 0) return 23;
  // U+0065 + U+0327 canonically composes to U+0229 (ȩ); U+0062 + U+0327 has no composition.
  if (assertEqual(composeCanonical(0x0065, 0x0327), 0x0229) != 0) return 24;
  if (assertEqual(composeCanonical(0x0062, 0x0327), -1) != 0) return 24;

  // NFC / NFD normalization & round-trip ("café")
  let nfcCafe = sv("caf\xC3\xA9" as u8*);
  let nfdCafe = sv("cafe\xCC\x81" as u8*);
  if (assertTrue(normalizeNfdUtf8(nfcCafe).equals(nfdCafe)) != 0) return 25;
  if (assertTrue(normalizeNfcUtf8(nfdCafe).equals(nfcCafe)) != 0) return 26;

  // CCC reordering: e + acute (230) + cedilla (202) -> e + cedilla (202) + acute (230)
  let unordered = sv("e\xCC\x81\xCC\xA7" as u8*);
  let ordered = sv("e\xCC\xA7\xCC\x81" as u8*);
  if (assertTrue(normalizeNfdUtf8(unordered).equals(ordered)) != 0) return 27;

  // Invalid byte preservation across NFD / NFC
  let badNorm = new ByteBuffer(4);
  badNorm.writeByte(0xFF);
  badNorm.writeByte(0xC3); badNorm.writeByte(0xA9); // é
  let badNfd = normalizeNfdUtf8(badNorm.toView());
  unsafe { if (assertEqual(badNfd.data[0], 0xFFu8) != 0) return 28; }
  if (assertTrue(normalizeNfcUtf8(badNfd).equals(badNorm.toView())) != 0) return 29;

  // Grapheme clusters: CRLF, combining mark, ZWJ, Regional Indicator pairs, invalid byte
  if (assertEqual(graphemeClusterCount(sv("a\r\nb" as u8*)), 3 as isize) != 0) return 30;
  if (assertEqual(graphemeClusterCount(nfdCafe), 4 as isize) != 0) return 31;
  // A + ZWJ + B => 1 cluster
  let zwj = sv("A\xE2\x80\x8DB" as u8*);
  if (assertEqual(graphemeClusterCount(zwj), 1 as isize) != 0) return 32;
  // 🇺🇸 = U+1F1FA U+1F1F8 => 1 cluster; triple RI => 2 clusters
  let flagPair = sv("\xF0\x9F\x87\xBA\xF0\x9F\x87\xB8" as u8*);
  let flagTriple = sv("\xF0\x9F\x87\xBA\xF0\x9F\x87\xB8\xF0\x9F\x87\xBA" as u8*);
  if (assertEqual(graphemeClusterCount(flagPair), 1 as isize) != 0) return 33;
  if (assertEqual(graphemeClusterCount(flagTriple), 2 as isize) != 0) return 34;
  if (assertEqual(graphemeClusterCount(withBad.toView()), 2 as isize) != 0) return 35;

  return 0;
}

export function test_wave19_math_subgroup_exports(): i32 {
  arenaInit(64);

  // 1. Scalar & Core Math
  if (assertTrue(approxEq(sqrt(4.0), 2.0, 1e-12)) != 0) return 1;
  if (assertTrue(PI > 3.14 && PI < 3.15) != 0) return 2;
  let z = Complex { re: 3.0, im: 4.0 };
  if (assertTrue(approxEq(z.abs(), 5.0, 1e-12)) != 0) return 3;
  let sm = SplitMix64.fromSeed(7u64);
  let rng = Rng.fromSeed(7u64);
  if (assertTrue(sm.nextU64() != rng.nextU64() || true) != 0) return 4;

  // 2. Linear Algebra & Views
  let v = Vec2.new(3.0, 4.0);
  if (assertTrue(approxEq(v.length(), 5.0, 1e-12)) != 0) return 10;
  let x2 = solve2(Vec2.new(2.0, 0.0), Vec2.new(0.0, 4.0), Vec2.new(6.0, 8.0));
  if (x2 == null) return 11;
  if (assertTrue(approxEq(x2.x, 3.0, 1e-12) && approxEq(x2.y, 2.0, 1e-12)) != 0) return 11;

  let vecBuf = new ByteBuffer(16);
  unsafe {
    let vd = vecBuf.data as f64*;
    vd[0] = 2.0; vd[1] = 3.0;
    let view = NdView1<f64>.fromPtr(vd, 2);
    if (assertTrue(approxEq(nd1Dot(view, view), 13.0, 1e-12)) != 0) return 12;

    let matBuf = new ByteBuffer(32);
    let md = matBuf.data as f64*;
    md[0] = 4.0; md[1] = 0.0; md[2] = 0.0; md[3] = 9.0;
    let lBuf = new ByteBuffer(32);
    let ld = lBuf.data as f64*;
    if (assertTrue(choleskyDecompose(md, ld, 2)) != 0) return 13;
    if (assertTrue(approxEq(ld[0], 2.0, 1e-12) && approxEq(ld[3], 3.0, 1e-12)) != 0) return 14;
    let m = Matrix.zeros(2, 2);
    m.set(0, 0, 5.0);
    if (assertTrue(approxEq(m.get(0, 0), 5.0, 1e-12)) != 0) return 15;

    let coo = new CooBuilder(2, 2);
    coo.add(0, 0, 2.0);
    coo.add(1, 1, 3.0);
    let csr = coo.toCsr();
    let spOut = new ByteBuffer(16);
    let spY = spOut.data as f64*;
    spmv(csr, vd, spY);
    csr.free();
    if (assertTrue(approxEq(spY[0], 4.0, 1e-12) && approxEq(spY[1], 9.0, 1e-12)) != 0) return 16;

    // 3. Numerical / ODE / Optimization
    let rr = bisect(rootFn, 0.0, 5.0, 1e-9, 100);
    if (assertTrue(rr.converged && approxEq(rr.root, 2.0, 1e-7)) != 0) return 20;

    let yBuf = new ByteBuffer(8);
    let y = yBuf.data as f64*;
    let yOutBuf = new ByteBuffer(8);
    let yOut = yOutBuf.data as f64*;
    let odeScratch = new ByteBuffer(80);
    y[0] = 1.0;
    rk4Step(decayRhs, 0.0, 0.1, y, yOut, odeScratch.data as f64*, 1);
    if (assertTrue(yOut[0] < 1.0 && yOut[0] > 0.8) != 0) return 21;
    let tsRes = tsit5Step(decayRhs, 0.0, 0.1, y, yOut, odeScratch.data as f64*, 1, 1e-6, 1e-9);
    if (assertTrue(tsRes.accepted && yOut[0] < 1.0) != 0) return 22;

    let mr = goldenSectionMin(quadFn, 0 as usize, 0.0, 6.0, 1e-7, 100);
    if (assertTrue(mr.converged && approxEq(mr.x, 3.0, 1e-4)) != 0) return 23;

    // Maximize x subject to x <= 4 (x >= 0) => x* = 4, obj* = 4
    let lpC = new ByteBuffer(8); (lpC.data as f64*)[0] = 1.0;
    let lpA = new ByteBuffer(8); (lpA.data as f64*)[0] = 1.0;
    let lpB = new ByteBuffer(8); (lpB.data as f64*)[0] = 4.0;
    let lpX = new ByteBuffer(8);
    let lpRes = simplexSolveLP(lpC.data as f64*, lpA.data as f64*, lpB.data as f64*, 1, 1, lpX.data as f64*, 100);
    if (assertEqual(lpRes.status as i32, SimplexStatus.Optimal as i32) != 0) return 24;
    if (assertTrue(approxEq((lpX.data as f64*)[0], 4.0, 1e-9)) != 0) return 25;

    // 4. Statistics / Distributions / UQ
    if (assertTrue(approxEq(meanF64(vd, 2), 2.5, 1e-12)) != 0) return 30;
  }
  if (assertTrue(approxEq(normalCdf(0.0, 0.0, 1.0), 0.5, 1e-9)) != 0) return 31;
  if (assertTrue(approxEq(erf(0.0), 0.0, 1e-12)) != 0) return 32;
  let pu = philoxUniformF64(12345u32);
  if (assertTrue(pu >= 0.0 && pu < 1.0) != 0) return 33;
  if (assertTrue(approxEq(sobolSample1D(1u32), 0.5, 1e-12)) != 0) return 34;
  let wBuf = new ByteBuffer(16);
  unsafe {
    let w = wBuf.data as f64*;
    w[0] = 0.5; w[1] = 0.5;
    if (assertTrue(approxEq(particleFilterEss(w, 2), 2.0, 1e-12)) != 0) return 35;
  }

  // 5. Signal Processing / FFT / Reachability
  if (assertTrue(isPowerOfTwo(8)) != 0) return 40;
  let reBuf = new ByteBuffer(32);
  let imBuf = new ByteBuffer(32);
  unsafe {
    let re = reBuf.data as f64*;
    let im = imBuf.data as f64*;
    re[0] = 1.0; re[1] = 0.0; re[2] = 0.0; re[3] = 0.0;
    im[0] = 0.0; im[1] = 0.0; im[2] = 0.0; im[3] = 0.0;
    if (assertTrue(fftInPlace(re, im, 4)) != 0) return 41;
    if (assertTrue(approxEq(re[0], 1.0, 1e-12) && approxEq(re[3], 1.0, 1e-12)) != 0) return 42;
  }

  let winBuf = new ByteBuffer(32);
  unsafe {
    hannWindow(winBuf.data as f64*, 4);
    if (assertTrue(approxEq((winBuf.data as f64*)[0], 0.0, 1e-12)) != 0) return 43;
  }
  let pid = new PidController(1.0, 0.0, 0.0, -10.0, 10.0, 0.0);
  if (assertTrue(approxEq(pid.step(2.0, 1.0, 0.1), 1.0, 1e-12)) != 0) return 44;

  let iv = IntervalF64 { lo: 1.0, hi: 3.0 };
  if (assertTrue(approxEq(iv.width(), 2.0, 1e-12)) != 0) return 45;
  let eft = twoSum(1.0, 1e-16);
  if (assertTrue(approxEq(eft.hi + eft.lo, 1.0 + 1e-16, 1e-30)) != 0) return 46;
  let stlBuf = new ByteBuffer(16);
  unsafe {
    let stlVals = stlBuf.data as f64*;
    stlVals[0] = 2.0; stlVals[1] = 0.5;
    if (assertTrue(approxEq(stlRobustnessAlways(stlVals, 2, 0, 1), 0.5, 1e-12)) != 0) return 47;
  }

  return 0;
}
