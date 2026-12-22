// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 17 verification: math (SosFilter, Matrix, core/math re-exports, fft isPowerOfTwo),
// units (Unit, UnitRegistry), time (DateTime.format, UtcOffset, ZonedDateTime),
// test barrel (assertSliceEqual, BenchStats, runBenchStats, SARIF/CTRF re-exports),
// and query barrel completeness.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  Matrix,
  SosFilter,
  absF32,
  ceilF32,
  checkedSubUsize,
  clampI64,
  copysign,
  copysignF32,
  cosh,
  floorF32,
  hypot,
  isNaN,
  isPowerOfTwo,
  maxF32,
  minF32,
  nearest,
  nearestF32,
  sinh,
  sqrt,
  sqrtF32,
  tanh,
  trunc,
  truncF32,
} from "@modelscript/std/math";
import { Unit, UnitRegistry } from "@modelscript/std/units";
import { DateTime, UtcOffset, ZonedDateTime } from "@modelscript/std/time";
import {
  CtrfReporter,
  DiagSeverity,
  SarifReporter,
  TestOutcome,
  assertEqual,
  assertEqualStringDiff,
  assertFalse,
  assertNearF64,
  assertSliceEqual,
  assertTrue,
  runBenchStats,
} from "@modelscript/std/test";
import {
  queryFieldChangedAt,
  queryHashHi,
  queryHashLo,
  queryIntern,
  queryInternCount,
  queryInternLen,
  queryInternPtr,
  queryMarkCurrentVolatile,
  queryMarkVolatile,
  queryNew,
  querySetDomainDurability,
  wsComputeSymbolFingerprint,
} from "@modelscript/std/query";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_wave17_math_scalar_reexports_and_fft(): i32 {
  if (assertTrue(isPowerOfTwo(1)) != 0) return 1;
  if (assertTrue(isPowerOfTwo(64)) != 0) return 2;
  if (assertFalse(isPowerOfTwo(0)) != 0) return 3;
  if (assertFalse(isPowerOfTwo(-8)) != 0) return 4;
  if (assertFalse(isPowerOfTwo(6)) != 0) return 5;

  if (assertNearF64(hypot(3.0, 4.0), 5.0, 1e-12) != 0) return 6;
  if (assertNearF64(nearest(2.5), 2.0, 1e-12) != 0) return 7;
  if (assertNearF64(trunc(-3.9), -3.0, 1e-12) != 0) return 8;
  if (assertNearF64(copysign(4.0, -1.0), -4.0, 1e-12) != 0) return 9;
  if (assertNearF64(cosh(0.0), 1.0, 1e-12) != 0) return 10;
  if (assertNearF64(sinh(0.0), 0.0, 1e-12) != 0) return 11;
  if (assertNearF64(tanh(0.0), 0.0, 1e-12) != 0) return 12;

  if (assertNearF64(sqrtF32(9.0 as f32) as f64, 3.0, 1e-6) != 0) return 13;
  if (assertNearF64(floorF32(2.9 as f32) as f64, 2.0, 1e-6) != 0) return 14;
  if (assertNearF64(ceilF32(2.1 as f32) as f64, 3.0, 1e-6) != 0) return 15;
  if (assertNearF64(nearestF32(2.5 as f32) as f64, 2.0, 1e-6) != 0) return 16;
  if (assertNearF64(truncF32(-2.9 as f32) as f64, -2.0, 1e-6) != 0) return 17;
  if (assertNearF64(absF32(-5.0 as f32) as f64, 5.0, 1e-6) != 0) return 18;
  if (assertNearF64(minF32(2.0 as f32, 3.0 as f32) as f64, 2.0, 1e-6) != 0) return 19;
  if (assertNearF64(maxF32(2.0 as f32, 3.0 as f32) as f64, 3.0, 1e-6) != 0) return 20;
  if (assertNearF64(copysignF32(3.0 as f32, -2.0 as f32) as f64, -3.0, 1e-6) != 0) return 21;

  if (assertEqual(clampI64(15 as i64, 0 as i64, 10 as i64), 10 as i64) != 0) return 22;
  if (assertEqual(checkedSubUsize(10 as usize, 3 as usize), 7 as usize) != 0) return 23;
  return 0;
}

export function test_wave17_sos_filter_class(): i32 {
  arenaInit(8);
  let sr = 8000.0;
  let fc = 1000.0;

  let lp = SosFilter.butterworthLowPass(4, sr, fc);
  if (assertEqual(lp.nSections, 2 as isize) != 0) return 1;
  if (assertNearF64(lp.freqResponseMag(0.0, sr), 1.0, 1e-10) != 0) return 2;
  if (assertNearF64(lp.freqResponseMag(fc, sr), 1.0 / sqrt(2.0), 1e-10) != 0) return 3;
  if (assertTrue(lp.freqResponseMag(0.5 * sr, sr) < 1e-10) != 0) return 4;

  unsafe {
    let inBuf = alloc(8 * 8) as f64*;
    let outBuf = alloc(8 * 8) as f64*;
    for (let i: isize = 0; i < 8; i += 1) {
      inBuf[i] = 1.0 if i == 0 else 0.0;
    }
    let y0 = lp.processSample(1.0);
    lp.reset();
    lp.processBlock(inBuf, outBuf, 8);
    if (assertNearF64(outBuf[0], y0, 1e-12) != 0) return 5;
  }

  let hp = SosFilter.butterworthHighPass(4, sr, fc);
  if (assertTrue(hp.freqResponseMag(0.0, sr) < 1e-10) != 0) return 6;
  if (assertNearF64(hp.freqResponseMag(0.5 * sr, sr), 1.0, 1e-10) != 0) return 7;

  let bp = SosFilter.butterworthBandPass(4, sr, 800.0, 1800.0);
  if (assertNearF64(bp.freqResponseMag(sqrt(800.0 * 1800.0), sr), 1.0, 1e-10) != 0) return 8;

  let bs = SosFilter.butterworthBandStop(4, sr, 800.0, 1800.0);
  if (assertTrue(bs.freqResponseMag(sqrt(800.0 * 1800.0), sr) < 1e-10) != 0) return 9;

  let chebLp = SosFilter.chebyshev1LowPass(4, 1.0, sr, fc);
  if (assertEqual(chebLp.nSections, 2 as isize) != 0) return 10;
  if (assertNearF64(chebLp.freqResponseMag(0.0, sr), 0.8912509381337456, 1e-9) != 0) return 11;

  let chebHp = SosFilter.chebyshev1HighPass(4, 1.0, sr, fc);
  if (assertEqual(chebHp.nSections, 2 as isize) != 0) return 12;
  if (assertNearF64(chebHp.freqResponseMag(0.5 * sr, sr), 0.8912509381337456, 1e-9) != 0) return 13;

  let invalid = SosFilter.butterworthLowPass(3, sr, fc);
  if (assertEqual(invalid.nSections, 0 as isize) != 0) return 14;
  return 0;
}

export function test_wave17_matrix_class(): i32 {
  arenaInit(16);
  let id = Matrix.identity(3);
  if (assertNearF64(id.get(0, 0), 1.0, 1e-12) != 0) return 1;
  if (assertNearF64(id.get(0, 1), 0.0, 1e-12) != 0) return 2;
  if (assertNearF64(id.det(), 1.0, 1e-12) != 0) return 3;

  let z = Matrix.zeros(2, 3);
  z.set(1, 2, 7.5);
  if (assertNearF64(z.get(1, 2), 7.5, 1e-12) != 0) return 4;
  if (assertTrue(isNaN(z.det())) != 0) return 5;

  unsafe {
    let aRaw = alloc(4 * 8) as f64*;
    aRaw[0] = 4.0;
    aRaw[1] = 2.0;
    aRaw[2] = 2.0;
    aRaw[3] = 5.0;
    let a = Matrix.fromArray(2, 2, aRaw);
    if (assertNearF64(a.det(), 16.0, 1e-12) != 0) return 6;

    let aInv = a.inv();
    if (aInv == null) return 7;
    let prod = a.mul(aInv);
    if (prod == null) return 8;
    if (assertNearF64(prod.get(0, 0), 1.0, 1e-12) != 0) return 9;
    if (assertNearF64(prod.get(0, 1), 0.0, 1e-12) != 0) return 10;
    if (assertNearF64(prod.get(1, 1), 1.0, 1e-12) != 0) return 11;

    let l = a.cholesky();
    if (l == null) return 12;
    if (assertNearF64(l.get(0, 0), 2.0, 1e-12) != 0) return 13;
    if (assertNearF64(l.get(1, 0), 1.0, 1e-12) != 0) return 14;
    if (assertNearF64(l.get(1, 1), 2.0, 1e-12) != 0) return 15;
    if (assertNearF64(l.get(0, 1), 0.0, 1e-12) != 0) return 16;

    // Solve [[4, 2], [2, 5]] * x = [8, 13] => x = [0.875, 2.25]
    let bRaw = alloc(2 * 8) as f64*;
    bRaw[0] = 8.0;
    bRaw[1] = 13.0;
    let b = Matrix.fromArray(2, 1, bRaw);
    let x = a.solve(b);
    if (x == null) return 17;
    if (assertNearF64(x.get(0, 0), 0.875, 1e-12) != 0) return 18;
    if (assertNearF64(x.get(1, 0), 2.25, 1e-12) != 0) return 19;

    // Pseudoinverse of 2x2 invertible equals inverse.
    let ap = a.pinv();
    if (ap == null) return 20;
    if (assertNearF64(ap.get(0, 0), aInv.get(0, 0), 1e-11) != 0) return 21;
    if (assertNearF64(ap.get(1, 1), aInv.get(1, 1), 1e-11) != 0) return 22;
  }

  // Wide matrix pinv: (1x2) [3, 4] -> pinv is [3/25, 4/25]^T
  unsafe {
    let wRaw = alloc(2 * 8) as f64*;
    wRaw[0] = 3.0;
    wRaw[1] = 4.0;
    let w = Matrix.fromArray(1, 2, wRaw);
    let wp = w.pinv();
    if (wp == null) return 23;
    if (assertEqual(wp.rows, 2 as isize) != 0) return 24;
    if (assertEqual(wp.cols, 1 as isize) != 0) return 25;
    if (assertNearF64(wp.get(0, 0), 0.12, 1e-11) != 0) return 26;
    if (assertNearF64(wp.get(1, 0), 0.16, 1e-11) != 0) return 27;
  }

  return 0;
}

export function test_wave17_units_value_struct_and_registry(): i32 {
  arenaInit(4);
  let degC = UnitRegistry.lookup(sv("degC" as u8*));
  let degF = UnitRegistry.lookup(sv("degF" as u8*));
  let kelvin = UnitRegistry.lookup(sv("K" as u8*));
  let meter = UnitRegistry.lookup(sv("m" as u8*));
  let km = UnitRegistry.lookup(sv("km" as u8*));
  let sec = UnitRegistry.lookup(sv("s" as u8*));
  let missing = UnitRegistry.lookup(sv("nonexistent_unit" as u8*));

  if (degC == null || degF == null || kelvin == null || meter == null || km == null || sec == null) {
    return 1;
  }
  if (assertTrue(missing == null) != 0) return 2;

  if (assertTrue(degC.isCompatible(kelvin)) != 0) return 3;
  if (assertFalse(degC.isCompatible(meter)) != 0) return 4;
  if (assertNearF64(degC.toSI(0.0), 273.15, 1e-9) != 0) return 5;
  if (assertNearF64(degC.fromSI(373.15), 100.0, 1e-9) != 0) return 6;
  if (assertNearF64(degC.convertTo(degF, 100.0), 212.0, 1e-6) != 0) return 7;
  if (assertNearF64(km.convertTo(meter, 2.5), 2500.0, 1e-9) != 0) return 8;

  let m2 = meter.pow(2);
  let area = meter.mul(meter);
  if (assertTrue(m2.isCompatible(area)) != 0) return 9;
  let km2 = km.pow(2);
  if (assertNearF64(km2.toSI(1.0), 1.0e6, 1e-6) != 0) return 10;

  let dimless = meter.div(meter);
  if (assertTrue(dimless.isDimensionless()) != 0) return 11;
  let custom = Unit.dim(1, 0, -1, 0, 0, 0, 0);
  if (assertTrue(custom.isCompatible(meter.div(sec))) != 0) return 12;
  return 0;
}

export function test_wave17_time_offset_zoned_and_format(): i32 {
  arenaInit(4);
  let offZ = UtcOffset.fromMinutes(0) catch (e) { return 1; };
  if (assertEqualStringDiff(offZ.format(), sv("Z" as u8*), sv("offZ" as u8*)) != 0) return 2;

  let offPlus = UtcOffset.fromHoursMinutes(5, 30) catch (e) { return 3; };
  if (assertEqual(offPlus.toMinutes(), 330) != 0) return 4;
  if (assertEqualStringDiff(offPlus.format(), sv("+05:30" as u8*), sv("offPlus" as u8*)) != 0) return 5;

  let offNeg = UtcOffset.fromHoursMinutes(-4, 0) catch (e) { return 6; };
  if (assertEqual(offNeg.toMinutes(), -240) != 0) return 7;
  if (assertEqualStringDiff(offNeg.format(), sv("-04:00" as u8*), sv("offNeg" as u8*)) != 0) return 8;

  let badOff = false;
  UtcOffset.fromMinutes(2000) catch (e) { badOff = true; };
  if (assertTrue(badOff) != 0) return 9;

  // 2026-12-21 is Monday (dayOfWeek == 1 where 0=Sun..6=Sat).
  let dt = DateTime.utc(2026, 12, 21, 9, 5, 7, 0) catch (e) { return 10; };
  if (assertEqual(dt.dayOfWeek(), 1) != 0) return 11;
  if (assertEqualStringDiff(dt.format(sv("%Y-%m-%d %H:%M:%S %%" as u8*)), sv("2026-12-21 09:05:07 %" as u8*), sv("dt.format" as u8*)) != 0) return 12;

  let dtPlus = dt.addDays(10).addSeconds(3600);
  if (assertEqualStringDiff(dtPlus.format(sv("%Y-%m-%d %H:%M:%S" as u8*)), sv("2026-12-31 10:05:07" as u8*), sv("dt.add" as u8*)) != 0) return 13;

  let zdt = ZonedDateTime.parse(sv("2026-12-21T14:35:07+05:30" as u8*)) catch (e) { return 14; };
  if (assertEqual(zdt.offset.toMinutes(), 330) != 0) return 15;
  if (assertEqualStringDiff(zdt.toRfc3339(), sv("2026-12-21T14:35:07+05:30" as u8*), sv("zdt.rfc3339" as u8*)) != 0) return 16;
  let utc = zdt.toUtc();
  if (assertEqualStringDiff(utc.formatIso8601(), sv("2026-12-21T09:05:07Z" as u8*), sv("zdt.toUtc" as u8*)) != 0) return 17;

  let zdtMs = ZonedDateTime.parse(sv("2026-12-21T09:05:07.125Z" as u8*)) catch (e) { return 18; };
  if (assertEqualStringDiff(zdtMs.toRfc3339(), sv("2026-12-21T09:05:07.125Z" as u8*), sv("zdtMs" as u8*)) != 0) return 19;

  return 0;
}

export function test_wave17_test_barrel_and_query_barrel(): i32 {
  arenaInit(8);
  // assertSliceEqual
  let sA = b"abc";
  let sB = b"abc";
  let sC = b"abd";
  if (assertEqual(assertSliceEqual<u8>(sA, sB), 0) != 0) return 1;
  if (assertEqual(assertSliceEqual<u8>(sA, sC), 1) != 0) return 2;

  // runBenchStats
  let stats = runBenchStats(sv("noop" as u8*), 5 as i64, () => {});
  if (assertEqual(stats.iterations, 5 as i64) != 0) return 3;
  if (assertTrue(stats.minNs <= stats.maxNs) != 0) return 4;
  if (assertTrue(stats.meanNs >= 0.0) != 0) return 5;
  if (assertTrue(stats.opsPerSec >= 0.0) != 0) return 6;

  // Reporters re-exported from @modelscript/std/test
  let sarif = new SarifReporter(sv("ms" as u8*), sv("0.1" as u8*));
  sarif.addRule(sv("R1" as u8*), sv("rule" as u8*), sv("desc" as u8*), DiagSeverity.Warning as i32);
  sarif.addResult(sv("R1" as u8*), DiagSeverity.Warning as i32, sv("msg" as u8*), sv("a.ms" as u8*), 1, 1, 1, 2);
  let out1 = new ByteBuffer(256);
  sarif.emitJson(out1);
  if (assertTrue(out1.len > 0) != 0) return 7;

  let ctrf = new CtrfReporter(sv("ms" as u8*), sv("0.1" as u8*));
  ctrf.addTest(sv("t1" as u8*), TestOutcome.Passed as i32, 1, sv("" as u8*));
  let out2 = new ByteBuffer(256);
  ctrf.emitCtrfJson(out2);
  if (assertTrue(out2.len > 0) != 0) return 8;

  // Query barrel exports
  let db = queryNew(4096);
  let key = sv("hello" as u8*);
  let hLo = queryHashLo(key.data as usize, key.len as i32);
  let hHi = queryHashHi(key.data as usize, key.len as i32);
  if (assertTrue(hLo != 0 || hHi != 0) != 0) return 9;
  let id = queryIntern(db, 1, key.data as usize, key.len as i32);
  if (assertTrue(queryInternCount(db) >= 1) != 0) return 10;
  if (assertTrue(queryInternPtr(db, id) != 0) != 0) return 11;
  if (assertEqual(queryInternLen(db, id), key.len as i32) != 0) return 12;
  querySetDomainDurability(db, 1, 2);
  queryMarkVolatile(db, 0);
  queryMarkCurrentVolatile(db);
  let _fc = queryFieldChangedAt(db, 0, 0);
  let _fp = wsComputeSymbolFingerprint(
    1,
    2,
    3,
    4,
    5,
    6,
    key.data as usize,
    key.len as i32,
    key.data as usize,
    key.len as i32,
    7
  );
  if (assertTrue(_fp != 0 || _fc >= -1) != 0) return 13;

  return 0;
}
