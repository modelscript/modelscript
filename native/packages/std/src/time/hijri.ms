// SPDX-License-Identifier: AGPL-3.0-or-later
// Tabular / Kuwaiti civil Islamic (Hijri) calendar conversion (`@modelscript/std/time/hijri`).
//
// Uses the standard 30-year tabular civil Islamic calendar (epoch: 1 Muharram 1 AH =
// Julian Day Number 1948440 = 622-07-19 proleptic Gregorian / 622-07-16 Julian),
// with leap years at cycle positions {2, 5, 7, 10, 13, 16, 18, 21, 24, 26, 29}.
// All arithmetic is exact integer math via Julian Day Number, providing an exact
// bidirectional Gregorian <-> Hijri round-trip for every date.
//
// Note: Observational / Umm al-Qura astronomical calendars can differ by ±1 day from
// the tabular civil calendar for specific months.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DateTime } from "./datetime";

const ISLAMIC_EPOCH_JDN: i64 = 1948440 as i64;
const UNIX_EPOCH_JDN: i64 = 2440588 as i64; // 1970-01-01 Gregorian

export struct HijriDate {
  year: i32;
  month: i32;
  day: i32;
}

// Euclidean floor division `floor(a / b)` for `b > 0`.
function floorDiv(a: i64, b: i64): i64 {
  let q = a / b;
  let r = a % b;
  if (r < (0 as i64)) {
    q = q - (1 as i64);
  }
  return q;
}

// Howard Hinnant's O(1) proleptic Gregorian date -> Julian Day Number.
function gregorianToJdn(year: i32, month: i32, day: i32): i64 {
  let y = (year as i64) - (1 as i64 if month <= 2 else 0 as i64);
  let era = floorDiv(y, 400 as i64);
  let yoe = y - era * (400 as i64);
  let m = month as i64;
  let d = day as i64;
  let mp = m + (-3 as i64 if m > (2 as i64) else 9 as i64);
  let doy = ((153 as i64) * mp + (2 as i64)) / (5 as i64) + d - (1 as i64);
  let doe = yoe * (365 as i64) + yoe / (4 as i64) - yoe / (100 as i64) + doy;
  let daysSinceUnix = era * (146097 as i64) + doe - (719468 as i64);
  return daysSinceUnix + UNIX_EPOCH_JDN;
}

// Howard Hinnant's O(1) Julian Day Number -> proleptic Gregorian DateTime (00:00:00 UTC).
function jdnToGregorian(jdn: i64): DateTime {
  let zz = jdn - UNIX_EPOCH_JDN + (719468 as i64);
  let era = floorDiv(zz, 146097 as i64);
  let doe = zz - era * (146097 as i64);
  let yoe = (doe - doe / (1460 as i64) + doe / (36524 as i64) - doe / (146096 as i64)) / (365 as i64);
  let y = yoe + era * (400 as i64);
  let doy = doe - ((365 as i64) * yoe + yoe / (4 as i64) - yoe / (100 as i64));
  let mp = ((5 as i64) * doy + (2 as i64)) / (153 as i64);
  let d = doy - ((153 as i64) * mp + (2 as i64)) / (5 as i64) + (1 as i64);
  let m = mp + (3 as i64 if mp < (10 as i64) else -9 as i64);
  let year = (y + (1 as i64 if m <= (2 as i64) else 0 as i64)) as i32;
  return DateTime {
    year: year,
    month: m as i32,
    day: d as i32,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
    nanosecond: 0,
  };
}

// Tabular civil Islamic (Hijri) date -> Julian Day Number.
function hijriToJdn(hy: i32, hm: i32, hd: i32): i64 {
  let y = hy as i64;
  let m = hm as i64;
  let d = hd as i64;
  let daysBeforeYear = (y - (1 as i64)) * (354 as i64) + floorDiv((3 as i64) + (11 as i64) * y, 30 as i64);
  let daysBeforeMonth = (m - (1 as i64)) * (29 as i64) + floorDiv(m, 2 as i64);
  return ISLAMIC_EPOCH_JDN + daysBeforeYear + daysBeforeMonth + (d - (1 as i64));
}

// Converts a proleptic Gregorian calendar date to a tabular civil Islamic (Hijri) date.
export function gregorianToHijri(year: i32, month: i32, day: i32): HijriDate {
  let jdn = gregorianToJdn(year, month, day);
  let days = jdn - ISLAMIC_EPOCH_JDN;
  let hy = floorDiv((30 as i64) * days + (10646 as i64), 10631 as i64) as i32;
  let firstDayOfYear = hijriToJdn(hy, 1, 1);
  let dayOfYear = jdn - firstDayOfYear;
  let pair = dayOfYear / (59 as i64);
  let rem = dayOfYear % (59 as i64);
  let hm = (pair * (2 as i64) + ((1 as i64) if rem < (30 as i64) else (2 as i64))) as i32;
  if (hm > 12) hm = 12;
  let hd = (jdn - hijriToJdn(hy, hm, 1) + (1 as i64)) as i32;
  return HijriDate { year: hy, month: hm, day: hd };
}

// Converts a tabular civil Islamic (Hijri) date to a Gregorian `DateTime` (00:00:00 UTC).
export function hijriToGregorian(hy: i32, hm: i32, hd: i32): DateTime {
  let jdn = hijriToJdn(hy, hm, hd);
  return jdnToGregorian(jdn);
}

// Returns the English transliterated name of Hijri month `1..12` (empty for out-of-range).
export function hijriMonthNameEn(month: i32): String {
  switch (month) {
    case 1: return String.fromCString("Muharram" as u8* as usize);
    case 2: return String.fromCString("Safar" as u8* as usize);
    case 3: return String.fromCString("Rabi' al-Awwal" as u8* as usize);
    case 4: return String.fromCString("Rabi' al-Thani" as u8* as usize);
    case 5: return String.fromCString("Jumada al-Ula" as u8* as usize);
    case 6: return String.fromCString("Jumada al-Thani" as u8* as usize);
    case 7: return String.fromCString("Rajab" as u8* as usize);
    case 8: return String.fromCString("Sha'ban" as u8* as usize);
    case 9: return String.fromCString("Ramadan" as u8* as usize);
    case 10: return String.fromCString("Shawwal" as u8* as usize);
    case 11: return String.fromCString("Dhu al-Qi'dah" as u8* as usize);
    case 12: return String.fromCString("Dhu al-Hijjah" as u8* as usize);
    default: return String.new(0, 0);
  }
}

// Returns the Arabic name of Hijri month `1..12` (empty for out-of-range).
export function hijriMonthNameAr(month: i32): String {
  switch (month) {
    case 1: return String.fromCString("محرم" as u8* as usize);
    case 2: return String.fromCString("صفر" as u8* as usize);
    case 3: return String.fromCString("ربيع الأول" as u8* as usize);
    case 4: return String.fromCString("ربيع الثاني" as u8* as usize);
    case 5: return String.fromCString("جمادى الأولى" as u8* as usize);
    case 6: return String.fromCString("جمادى الآخرة" as u8* as usize);
    case 7: return String.fromCString("رجب" as u8* as usize);
    case 8: return String.fromCString("شعبان" as u8* as usize);
    case 9: return String.fromCString("رمضان" as u8* as usize);
    case 10: return String.fromCString("شوال" as u8* as usize);
    case 11: return String.fromCString("ذو القعدة" as u8* as usize);
    case 12: return String.fromCString("ذو الحجة" as u8* as usize);
    default: return String.new(0, 0);
  }
}

function writePaddedI32(buf: ByteBuffer, value: i32, width: i32): void {
  let v = value;
  let divisor = 1;
  let i = 1;
  while (i < width) {
    divisor = divisor * 10;
    i += 1;
  }
  while (divisor > 0) {
    buf.writeByte(48 + ((v / divisor) % 10));
    divisor = divisor / 10;
  }
}

// Formats a `HijriDate` as `YYYY-MM-DD`.
export function formatHijri(d: HijriDate): String {
  let buf = new ByteBuffer(12);
  if (d.year < 0) {
    buf.writeByte(45); // '-'
    let y = -d.year;
    if (y < 10000) writePaddedI32(buf, y, 4);
    else buf.writeDecimalI32(y);
  } else {
    if (d.year < 10000) writePaddedI32(buf, d.year, 4);
    else buf.writeDecimalI32(d.year);
  }
  buf.writeByte(45); // '-'
  writePaddedI32(buf, d.month, 2);
  buf.writeByte(45); // '-'
  writePaddedI32(buf, d.day, 2);
  return buf.toView();
}
