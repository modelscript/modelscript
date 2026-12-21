// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 18 verification:
//   - math: RngSource interface implemented by SplitMix64 and Rng
//   - time: TimeZone (IANA lookup + US/EU/AU DST rules), DateTime.parseFormat, addMonths, addYears
//   - test: assertMatches, BenchStats (medianNs, p95Ns, stddevNs), TestSuite
//   - i18n: Locale, NumberFormatter, Collator
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { Rng, RngSource, SplitMix64 } from "@modelscript/std/math";
import { DateTime, TimeZone } from "@modelscript/std/time";
import {
  TestSuite,
  assertEqual,
  assertEqualStringDiff,
  assertFalse,
  assertMatches,
  assertTrue,
  runBenchStats,
} from "@modelscript/std/test";
import { Collator, Locale, NumberFormatter } from "@modelscript/std/i18n";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function drawTwo<T>(src: T): u64 {
  let a = src.nextU64();
  let b = src.nextU64();
  return a ^ b;
}

function drawTwoDyn(src: RngSource): u64 {
  let a = src.nextU64();
  let b = src.nextU64();
  return a ^ b;
}

function makeUtf8Cafe(upperC: bool, composed: bool): String {
  let buf = new ByteBuffer(8);
  buf.writeByte(67 if upperC else 99); // 'C' or 'c'
  buf.writeByte(97); // 'a'
  buf.writeByte(102); // 'f'
  if (composed) {
    // U+00E9 'é' in UTF-8: 0xC3 0xA9
    buf.writeByte(0xC3);
    buf.writeByte(0xA9);
  } else {
    // 'e' + U+0301 combining acute in UTF-8: 0x65 0xCC 0x81
    buf.writeByte(101);
    buf.writeByte(0xCC);
    buf.writeByte(0x81);
  }
  return buf.toView();
}

function makeEuroSymbol(): String {
  // U+20AC '€' in UTF-8: 0xE2 0x82 0xAC
  let buf = new ByteBuffer(4);
  buf.writeByte(0xE2);
  buf.writeByte(0x82);
  buf.writeByte(0xAC);
  return buf.toView();
}

function makePoundSymbol(): String {
  // U+00A3 '£' in UTF-8: 0xC2 0xA3
  let buf = new ByteBuffer(4);
  buf.writeByte(0xC2);
  buf.writeByte(0xA3);
  return buf.toView();
}

function suitePass(): i32 {
  return 0;
}

function suiteFail(): i32 {
  return 1;
}

export function test_wave18_math_rng_source(): i32 {
  arenaInit(4);
  let sm1 = SplitMix64.fromSeed(42u64);
  let sm2 = SplitMix64.fromSeed(42u64);
  let expectedSm = sm1.nextU64() ^ sm1.nextU64();
  let gotSm = drawTwo<SplitMix64>(sm2);
  if (assertEqual(gotSm, expectedSm) != 0) return 1;

  let r1 = Rng.fromSeed(99u64);
  let r2 = Rng.fromSeed(99u64);
  let r3 = Rng.fromSeed(99u64);
  let expectedR = r1.nextU64() ^ r1.nextU64();
  let gotR = drawTwo<Rng>(r2);
  let gotDyn = drawTwoDyn(r3);
  if (assertEqual(gotR, expectedR) != 0) return 2;
  if (assertEqual(gotDyn, expectedR) != 0) return 3;

  return 0;
}

export function test_wave18_time_tz_dst_and_date_ops(): i32 {
  arenaInit(8);

  // Unknown zone returns null
  if (assertTrue(TimeZone.find(sv("Mars/Olympus" as u8*)) == null) != 0) return 1;

  // UTC fixed
  let tzUtc = TimeZone.find(sv("UTC" as u8*));
  let tzEtcUtc = TimeZone.find(sv("Etc/UTC" as u8*));
  if (tzUtc == null || tzEtcUtc == null) return 2;
  let winterUtc = DateTime.utc(2026, 1, 15, 12, 0, 0, 0) catch (_e) { return 3; };
  if (assertEqual(tzUtc.offsetAt(winterUtc).toMinutes(), 0) != 0) return 4;

  // US DST (America/New_York 2026):
  // 2nd Sun Mar 2026 = 2026-03-08 02:00 EST -> 07:00 UTC
  // 1st Sun Nov 2026 = 2026-11-01 02:00 EDT -> 06:00 UTC
  let tzNy = TimeZone.find(sv("America/New_York" as u8*));
  if (tzNy == null) return 5;
  let nyBeforeSpring = DateTime.utc(2026, 3, 8, 6, 59, 59, 0) catch (_e) { return 6; };
  let nyAtSpring = DateTime.utc(2026, 3, 8, 7, 0, 0, 0) catch (_e) { return 7; };
  let nyBeforeFall = DateTime.utc(2026, 11, 1, 5, 59, 59, 0) catch (_e) { return 8; };
  let nyAtFall = DateTime.utc(2026, 11, 1, 6, 0, 0, 0) catch (_e) { return 9; };
  if (assertEqual(tzNy.offsetAt(nyBeforeSpring).toMinutes(), -300) != 0) return 10;
  if (assertEqual(tzNy.offsetAt(nyAtSpring).toMinutes(), -240) != 0) return 11;
  if (assertEqual(tzNy.offsetAt(nyBeforeFall).toMinutes(), -240) != 0) return 12;
  if (assertEqual(tzNy.offsetAt(nyAtFall).toMinutes(), -300) != 0) return 13;

  let zdtNy = tzNy.toZoned(nyAtSpring);
  if (assertEqualStringDiff(zdtNy.toRfc3339(), sv("2026-03-08T03:00:00-04:00" as u8*), sv("zdtNy" as u8*)) != 0) return 14;

  // EU DST (Europe/Berlin 2026):
  // Last Sun Mar 2026 = 2026-03-29 01:00 UTC
  // Last Sun Oct 2026 = 2026-10-25 01:00 UTC
  let tzBerlin = TimeZone.find(sv("Europe/Berlin" as u8*));
  if (tzBerlin == null) return 15;
  let euBeforeSpring = DateTime.utc(2026, 3, 29, 0, 59, 59, 0) catch (_e) { return 16; };
  let euAtSpring = DateTime.utc(2026, 3, 29, 1, 0, 0, 0) catch (_e) { return 17; };
  let euBeforeFall = DateTime.utc(2026, 10, 25, 0, 59, 59, 0) catch (_e) { return 18; };
  let euAtFall = DateTime.utc(2026, 10, 25, 1, 0, 0, 0) catch (_e) { return 19; };
  if (assertEqual(tzBerlin.offsetAt(euBeforeSpring).toMinutes(), 60) != 0) return 20;
  if (assertEqual(tzBerlin.offsetAt(euAtSpring).toMinutes(), 120) != 0) return 21;
  if (assertEqual(tzBerlin.offsetAt(euBeforeFall).toMinutes(), 120) != 0) return 22;
  if (assertEqual(tzBerlin.offsetAt(euAtFall).toMinutes(), 60) != 0) return 23;

  // AU DST (Australia/Sydney 2026):
  // Ends 1st Sun Apr 2026 = 2026-04-05 03:00 AEDT -> 2026-04-04 16:00 UTC
  // Starts 1st Sun Oct 2026 = 2026-10-04 02:00 AEST -> 2026-10-03 16:00 UTC
  let tzSydney = TimeZone.find(sv("Australia/Sydney" as u8*));
  if (tzSydney == null) return 24;
  let auJan = DateTime.utc(2026, 1, 15, 0, 0, 0, 0) catch (_e) { return 25; };
  let auBeforeEnd = DateTime.utc(2026, 4, 4, 15, 59, 59, 0) catch (_e) { return 26; };
  let auAtEnd = DateTime.utc(2026, 4, 4, 16, 0, 0, 0) catch (_e) { return 27; };
  let auBeforeStart = DateTime.utc(2026, 10, 3, 15, 59, 59, 0) catch (_e) { return 28; };
  let auAtStart = DateTime.utc(2026, 10, 3, 16, 0, 0, 0) catch (_e) { return 29; };
  if (assertEqual(tzSydney.offsetAt(auJan).toMinutes(), 660) != 0) return 30;
  if (assertEqual(tzSydney.offsetAt(auBeforeEnd).toMinutes(), 660) != 0) return 31;
  if (assertEqual(tzSydney.offsetAt(auAtEnd).toMinutes(), 600) != 0) return 32;
  if (assertEqual(tzSydney.offsetAt(auBeforeStart).toMinutes(), 600) != 0) return 33;
  if (assertEqual(tzSydney.offsetAt(auAtStart).toMinutes(), 660) != 0) return 34;

  // Fixed Asia zones
  let tzTokyo = TimeZone.find(sv("Asia/Tokyo" as u8*));
  let tzKolkata = TimeZone.find(sv("Asia/Kolkata" as u8*));
  let tzSingapore = TimeZone.find(sv("Asia/Singapore" as u8*));
  let tzShanghai = TimeZone.find(sv("Asia/Shanghai" as u8*));
  if (tzTokyo == null || tzKolkata == null || tzSingapore == null || tzShanghai == null) return 35;
  if (assertEqual(tzTokyo.offsetAt(auJan).toMinutes(), 540) != 0) return 36;
  if (assertEqual(tzKolkata.offsetAt(auJan).toMinutes(), 330) != 0) return 37;
  if (assertEqual(tzSingapore.offsetAt(auJan).toMinutes(), 480) != 0) return 38;
  if (assertEqual(tzShanghai.offsetAt(auJan).toMinutes(), 480) != 0) return 39;

  // Other required zones exist
  if (TimeZone.find(sv("America/Chicago" as u8*)) == null) return 40;
  if (TimeZone.find(sv("America/Denver" as u8*)) == null) return 41;
  if (TimeZone.find(sv("America/Los_Angeles" as u8*)) == null) return 42;
  if (TimeZone.find(sv("America/Toronto" as u8*)) == null) return 43;
  if (TimeZone.find(sv("Europe/London" as u8*)) == null) return 44;
  if (TimeZone.find(sv("Europe/Paris" as u8*)) == null) return 45;
  if (TimeZone.find(sv("Europe/Zurich" as u8*)) == null) return 46;

  // DateTime.parseFormat
  let parsed = DateTime.parseFormat(sv("21/12/2026 09:05:07 %" as u8*), sv("%d/%m/%Y %H:%M:%S %%" as u8*)) catch (_e) { return 47; };
  if (assertEqualStringDiff(parsed.formatIso8601(), sv("2026-12-21T09:05:07Z" as u8*), sv("parseFormat" as u8*)) != 0) return 48;

  let badParse = false;
  DateTime.parseFormat(sv("2026-02-29" as u8*), sv("%Y-%m-%d" as u8*)) catch (_e) { badParse = true; };
  if (assertTrue(badParse) != 0) return 49;

  let badTrail = false;
  DateTime.parseFormat(sv("2026-12-21X" as u8*), sv("%Y-%m-%d" as u8*)) catch (_e) { badTrail = true; };
  if (assertTrue(badTrail) != 0) return 50;

  // addMonths with clamping (leap and non-leap)
  let jan31Leap = DateTime.utc(2024, 1, 31, 8, 30, 0, 0) catch (_e) { return 51; };
  if (assertEqualStringDiff(jan31Leap.addMonths(1).formatIso8601(), sv("2024-02-29T08:30:00Z" as u8*), sv("leapFeb" as u8*)) != 0) return 52;

  let jan31NonLeap = DateTime.utc(2025, 1, 31, 8, 30, 0, 0) catch (_e) { return 53; };
  if (assertEqualStringDiff(jan31NonLeap.addMonths(1).formatIso8601(), sv("2025-02-28T08:30:00Z" as u8*), sv("nonLeapFeb" as u8*)) != 0) return 54;
  if (assertEqualStringDiff(jan31NonLeap.addMonths(-1).formatIso8601(), sv("2024-12-31T08:30:00Z" as u8*), sv("prevDec" as u8*)) != 0) return 55;
  if (assertEqualStringDiff(jan31NonLeap.addMonths(-13).formatIso8601(), sv("2023-12-31T08:30:00Z" as u8*), sv("prevYearDec" as u8*)) != 0) return 56;

  // addYears with leap-day clamping
  let leapDay = DateTime.utc(2024, 2, 29, 12, 0, 0, 0) catch (_e) { return 57; };
  if (assertEqualStringDiff(leapDay.addYears(1).formatIso8601(), sv("2025-02-28T12:00:00Z" as u8*), sv("addYears+1" as u8*)) != 0) return 58;
  if (assertEqualStringDiff(leapDay.addYears(4).formatIso8601(), sv("2028-02-29T12:00:00Z" as u8*), sv("addYears+4" as u8*)) != 0) return 59;
  if (assertEqualStringDiff(leapDay.addYears(-1).formatIso8601(), sv("2023-02-28T12:00:00Z" as u8*), sv("addYears-1" as u8*)) != 0) return 60;

  return 0;
}

export function test_wave18_test_assert_bench_suite(): i32 {
  arenaInit(16);

  // assertMatches
  if (assertEqual(assertMatches(sv("hello 2026 world" as u8*), sv("\\d{4}" as u8*)), 0) != 0) return 1;
  if (assertEqual(assertMatches(sv("hello world" as u8*), sv("\\d+" as u8*)), 1) != 0) return 2;
  if (assertEqual(assertMatches(sv("abc" as u8*), sv("[unclosed" as u8*)), 1) != 0) return 3;

  // BenchStats new fields
  let zeroStats = runBenchStats(sv("zero" as u8*), 0 as i64, () => {});
  if (assertEqual(zeroStats.medianNs, 0u64) != 0) return 4;
  if (assertEqual(zeroStats.p95Ns, 0u64) != 0) return 5;
  if (assertTrue(zeroStats.stddevNs == 0.0) != 0) return 6;

  let stats = runBenchStats(sv("work" as u8*), 20 as i64, () => {});
  if (assertEqual(stats.iterations, 20 as i64) != 0) return 7;
  if (assertTrue(stats.medianNs >= (stats.minNs as u64)) != 0) return 8;
  if (assertTrue(stats.p95Ns >= stats.medianNs) != 0) return 9;
  if (assertTrue(stats.p95Ns <= (stats.maxNs as u64)) != 0) return 10;
  if (assertTrue(stats.stddevNs >= 0.0) != 0) return 11;

  // TestSuite
  let suite = new TestSuite();
  suite.add(sv("pass1" as u8*), suitePass);
  suite.add(sv("fail1" as u8*), suiteFail);
  suite.add(sv("pass2" as u8*), suitePass);
  if (assertEqual(suite.total(), 3) != 0) return 12;
  let failures = suite.run();
  if (assertEqual(failures, 1) != 0) return 13;
  if (assertEqual(suite.passed(), 2) != 0) return 14;
  if (assertEqual(suite.failed(), 1) != 0) return 15;

  return 0;
}

export function test_wave18_i18n_locale_format_collator(): i32 {
  arenaInit(16);

  // Locale parsing / formatting / equality
  let enUS = Locale.parse(sv("en_us" as u8*));
  let enUS2 = Locale.parse(sv("EN-US" as u8*));
  if (assertEqualStringDiff(enUS.language, sv("en" as u8*), sv("lang" as u8*)) != 0) return 1;
  if (assertEqualStringDiff(enUS.script, sv("" as u8*), sv("script" as u8*)) != 0) return 2;
  if (assertEqualStringDiff(enUS.region, sv("US" as u8*), sv("region" as u8*)) != 0) return 3;
  if (assertEqualStringDiff(enUS.toString(), sv("en-US" as u8*), sv("toString" as u8*)) != 0) return 4;
  if (assertTrue(enUS.equals(enUS2)) != 0) return 5;

  let zhHant = Locale.parse(sv("zh_hant_tw" as u8*));
  if (assertEqualStringDiff(zhHant.toString(), sv("zh-Hant-TW" as u8*), sv("zhHant" as u8*)) != 0) return 6;
  if (assertFalse(zhHant.equals(enUS)) != 0) return 7;

  // NumberFormatter: US
  let usFmt = new NumberFormatter(enUS).withDecimals(2);
  if (assertEqualStringDiff(usFmt.format(1234.56), sv("1,234.56" as u8*), sv("us.fmt" as u8*)) != 0) return 8;
  if (assertEqualStringDiff(usFmt.formatInt(1234567 as i64), sv("1,234,567" as u8*), sv("us.int" as u8*)) != 0) return 9;
  usFmt.withCurrency(sv("$" as u8*));
  if (assertEqualStringDiff(usFmt.format(1234.56), sv("$1,234.56" as u8*), sv("us.cur" as u8*)) != 0) return 10;
  if (assertEqualStringDiff(usFmt.format(-1234.56), sv("-$1,234.56" as u8*), sv("us.negCur" as u8*)) != 0) return 11;

  // NumberFormatter: UK
  let enGB = Locale.parse(sv("en-GB" as u8*));
  let ukFmt = new NumberFormatter(enGB).withDecimals(2).withCurrency(makePoundSymbol());
  let expectedUk = new ByteBuffer(16);
  expectedUk.writeView(makePoundSymbol());
  expectedUk.writeString("1,234.56" as u8*);
  if (assertEqualStringDiff(ukFmt.format(1234.56), expectedUk.toView(), sv("uk.cur" as u8*)) != 0) return 12;

  // NumberFormatter: DE
  let deDE = Locale.parse(sv("de-DE" as u8*));
  let deFmt = new NumberFormatter(deDE).withDecimals(2);
  if (assertEqualStringDiff(deFmt.format(1234.56), sv("1.234,56" as u8*), sv("de.fmt" as u8*)) != 0) return 13;
  if (assertEqualStringDiff(deFmt.formatInt(1234567 as i64), sv("1.234.567" as u8*), sv("de.int" as u8*)) != 0) return 14;
  let euro = makeEuroSymbol();
  deFmt.withCurrency(euro);
  let expectedDe = new ByteBuffer(16);
  expectedDe.writeString("1.234,56 " as u8*);
  expectedDe.writeView(euro);
  if (assertEqualStringDiff(deFmt.format(1234.56), expectedDe.toView(), sv("de.cur" as u8*)) != 0) return 15;

  // NumberFormatter: FR
  let frFR = Locale.parse(sv("fr-FR" as u8*));
  let frFmt = new NumberFormatter(frFR).withDecimals(2);
  if (assertEqualStringDiff(frFmt.format(1234.56), sv("1 234,56" as u8*), sv("fr.fmt" as u8*)) != 0) return 16;
  if (assertEqualStringDiff(frFmt.formatInt(1234567 as i64), sv("1 234 567" as u8*), sv("fr.int" as u8*)) != 0) return 17;
  frFmt.withCurrency(euro);
  let expectedFr = new ByteBuffer(16);
  expectedFr.writeString("-1 234,56 " as u8*);
  expectedFr.writeView(euro);
  if (assertEqualStringDiff(frFmt.format(-1234.56), expectedFr.toView(), sv("fr.negCur" as u8*)) != 0) return 18;

  // Rounding carry
  let carryFmt = new NumberFormatter(enUS).withDecimals(2);
  if (assertEqualStringDiff(carryFmt.format(9.999), sv("10.00" as u8*), sv("carry" as u8*)) != 0) return 19;

  // Collator (ignoreCase = true): NFC/NFD + accent stripping + case folding
  let ci = new Collator(enUS, true);
  let cafeUpperNfc = makeUtf8Cafe(true, true);
  let cafeLowerNfd = makeUtf8Cafe(false, false);
  if (assertTrue(ci.equals(cafeUpperNfc, cafeLowerNfd)) != 0) return 20;
  if (assertTrue(ci.equals(cafeUpperNfc, sv("cafe" as u8*))) != 0) return 21;
  if (assertTrue(ci.compare(cafeUpperNfc, sv("caff" as u8*)) < 0) != 0) return 22;
  if (assertTrue(ci.compare(sv("apple" as u8*), sv("Banana" as u8*)) < 0) != 0) return 23;

  // Collator (ignoreCase = false): distinguishes case, keeps NFC == NFD
  let cs = new Collator(enUS, false);
  let cafeLowerNfc = makeUtf8Cafe(false, true);
  if (assertTrue(cs.equals(cafeLowerNfc, cafeLowerNfd)) != 0) return 24;
  if (assertFalse(cs.equals(cafeUpperNfc, cafeLowerNfc)) != 0) return 25;
  if (assertTrue(cs.compare(cafeUpperNfc, cafeLowerNfc) < 0) != 0) return 26;
  if (assertTrue(cs.compare(sv("apple" as u8*), sv("Banana" as u8*)) < 0) != 0) return 27;

  return 0;
}
