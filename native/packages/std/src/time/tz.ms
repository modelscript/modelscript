// SPDX-License-Identifier: AGPL-3.0-or-later
// IANA TimeZone lookup and rule-based DST offset calculation (`@modelscript/std/time/tz`).
// Handles US/Canada, EU/UK, Australia, and New Zealand DST transitions plus fixed-offset zones.
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { File } from "@modelscript/std/fs/file";
import { String } from "@modelscript/std/text/string";
import { DateTime, UtcOffset, ZonedDateTime, daysInMonth } from "./datetime";

const SECONDS_PER_MINUTE: i64 = 60 as i64;

const RULE_NONE: i32 = 0;
const RULE_US: i32 = 1;
const RULE_EU: i32 = 2;
const RULE_AU: i32 = 3;
const RULE_NZ: i32 = 4;

function cstr(ptr: u8*): String {
  return String.fromCString(ptr as usize);
}

function nthSundayOfMonth(year: i32, month: i32, n: i32): i32 {
  let first = DateTime {
    year: year,
    month: month,
    day: 1,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
    nanosecond: 0,
  };
  let dow1 = first.dayOfWeek(); // 0 = Sunday .. 6 = Saturday
  let firstSun = 1 + ((7 - dow1) % 7);
  return firstSun + (n - 1) * 7;
}

function lastSundayOfMonth(year: i32, month: i32): i32 {
  let lastDay = daysInMonth(year, month);
  let last = DateTime {
    year: year,
    month: month,
    day: lastDay,
    hour: 0,
    minute: 0,
    second: 0,
    millisecond: 0,
    nanosecond: 0,
  };
  return lastDay - last.dayOfWeek();
}

function localToUtcSeconds(year: i32, month: i32, day: i32, hour: i32, minute: i32, offsetMinutes: i32): i64 {
  let local = DateTime {
    year: year,
    month: month,
    day: day,
    hour: hour,
    minute: minute,
    second: 0,
    millisecond: 0,
    nanosecond: 0,
  };
  return local.toUnixSeconds() - (offsetMinutes as i64) * SECONDS_PER_MINUTE;
}

function dstRuleForZone(name: String): i32 {
  if (name.startsWith(cstr("Europe/" as u8*))) return RULE_EU;
  if (name.startsWith(cstr("Australia/" as u8*))) return RULE_AU;
  if (name.equals(cstr("Pacific/Auckland" as u8*))) return RULE_NZ;
  if (name.startsWith(cstr("America/" as u8*))) return RULE_US;
  return RULE_NONE;
}

function makeTz(name: u8*, stdOffsetMinutes: i32, dstOffsetMinutes: i32, hasDst: bool): TimeZone {
  return TimeZone {
    name: cstr(name),
    stdOffsetMinutes: stdOffsetMinutes,
    dstOffsetMinutes: dstOffsetMinutes,
    hasDst: hasDst,
  };
}

// IANA timezone descriptor supporting standard and daylight-saving time offset calculation.
export struct TimeZone {
  name: String;
  stdOffsetMinutes: i32;
  dstOffsetMinutes: i32;
  hasDst: bool;

  // Looks up a major IANA timezone by name. Returns `null` if unknown.
  static find(ianaName: String): TimeZone? {
    // UTC / GMT
    if (ianaName.equals(cstr("UTC" as u8*))) return makeTz("UTC" as u8*, 0, 0, false);
    if (ianaName.equals(cstr("Etc/UTC" as u8*))) return makeTz("Etc/UTC" as u8*, 0, 0, false);
    if (ianaName.equals(cstr("GMT" as u8*))) return makeTz("GMT" as u8*, 0, 0, false);
    if (ianaName.equals(cstr("Etc/GMT" as u8*))) return makeTz("Etc/GMT" as u8*, 0, 0, false);

    // North America
    if (ianaName.equals(cstr("America/New_York" as u8*))) return makeTz("America/New_York" as u8*, -300, -240, true);
    if (ianaName.equals(cstr("America/Toronto" as u8*))) return makeTz("America/Toronto" as u8*, -300, -240, true);
    if (ianaName.equals(cstr("America/Chicago" as u8*))) return makeTz("America/Chicago" as u8*, -360, -300, true);
    if (ianaName.equals(cstr("America/Denver" as u8*))) return makeTz("America/Denver" as u8*, -420, -360, true);
    if (ianaName.equals(cstr("America/Phoenix" as u8*))) return makeTz("America/Phoenix" as u8*, -420, -420, false);
    if (ianaName.equals(cstr("America/Los_Angeles" as u8*))) return makeTz("America/Los_Angeles" as u8*, -480, -420, true);
    if (ianaName.equals(cstr("America/Vancouver" as u8*))) return makeTz("America/Vancouver" as u8*, -480, -420, true);
    if (ianaName.equals(cstr("America/Anchorage" as u8*))) return makeTz("America/Anchorage" as u8*, -540, -480, true);
    if (ianaName.equals(cstr("Pacific/Honolulu" as u8*))) return makeTz("Pacific/Honolulu" as u8*, -600, -600, false);

    // Europe
    if (ianaName.equals(cstr("Europe/London" as u8*))) return makeTz("Europe/London" as u8*, 0, 60, true);
    if (ianaName.equals(cstr("Europe/Dublin" as u8*))) return makeTz("Europe/Dublin" as u8*, 0, 60, true);
    if (ianaName.equals(cstr("Europe/Lisbon" as u8*))) return makeTz("Europe/Lisbon" as u8*, 0, 60, true);
    if (ianaName.equals(cstr("Europe/Paris" as u8*))) return makeTz("Europe/Paris" as u8*, 60, 120, true);
    if (ianaName.equals(cstr("Europe/Berlin" as u8*))) return makeTz("Europe/Berlin" as u8*, 60, 120, true);
    if (ianaName.equals(cstr("Europe/Zurich" as u8*))) return makeTz("Europe/Zurich" as u8*, 60, 120, true);
    if (ianaName.equals(cstr("Europe/Amsterdam" as u8*))) return makeTz("Europe/Amsterdam" as u8*, 60, 120, true);
    if (ianaName.equals(cstr("Europe/Rome" as u8*))) return makeTz("Europe/Rome" as u8*, 60, 120, true);
    if (ianaName.equals(cstr("Europe/Madrid" as u8*))) return makeTz("Europe/Madrid" as u8*, 60, 120, true);
    if (ianaName.equals(cstr("Europe/Stockholm" as u8*))) return makeTz("Europe/Stockholm" as u8*, 60, 120, true);
    if (ianaName.equals(cstr("Europe/Athens" as u8*))) return makeTz("Europe/Athens" as u8*, 120, 180, true);

    // Asia
    if (ianaName.equals(cstr("Asia/Tokyo" as u8*))) return makeTz("Asia/Tokyo" as u8*, 540, 540, false);
    if (ianaName.equals(cstr("Asia/Seoul" as u8*))) return makeTz("Asia/Seoul" as u8*, 540, 540, false);
    if (ianaName.equals(cstr("Asia/Shanghai" as u8*))) return makeTz("Asia/Shanghai" as u8*, 480, 480, false);
    if (ianaName.equals(cstr("Asia/Hong_Kong" as u8*))) return makeTz("Asia/Hong_Kong" as u8*, 480, 480, false);
    if (ianaName.equals(cstr("Asia/Singapore" as u8*))) return makeTz("Asia/Singapore" as u8*, 480, 480, false);
    if (ianaName.equals(cstr("Asia/Kolkata" as u8*))) return makeTz("Asia/Kolkata" as u8*, 330, 330, false);
    if (ianaName.equals(cstr("Asia/Dubai" as u8*))) return makeTz("Asia/Dubai" as u8*, 240, 240, false);
    if (ianaName.equals(cstr("Asia/Riyadh" as u8*))) return makeTz("Asia/Riyadh" as u8*, 180, 180, false);
    if (ianaName.equals(cstr("Asia/Amman" as u8*))) return makeTz("Asia/Amman" as u8*, 180, 180, false);
    if (ianaName.equals(cstr("Asia/Baghdad" as u8*))) return makeTz("Asia/Baghdad" as u8*, 180, 180, false);
    if (ianaName.equals(cstr("Europe/Istanbul" as u8*))) return makeTz("Europe/Istanbul" as u8*, 180, 180, false);
    if (ianaName.equals(cstr("Africa/Cairo" as u8*))) return makeTz("Africa/Cairo" as u8*, 120, 120, false);
    if (ianaName.equals(cstr("America/Sao_Paulo" as u8*))) return makeTz("America/Sao_Paulo" as u8*, -180, -180, false);

    // Australia / Pacific
    if (ianaName.equals(cstr("Australia/Sydney" as u8*))) return makeTz("Australia/Sydney" as u8*, 600, 660, true);
    if (ianaName.equals(cstr("Australia/Melbourne" as u8*))) return makeTz("Australia/Melbourne" as u8*, 600, 660, true);
    if (ianaName.equals(cstr("Australia/Brisbane" as u8*))) return makeTz("Australia/Brisbane" as u8*, 600, 600, false);
    if (ianaName.equals(cstr("Australia/Perth" as u8*))) return makeTz("Australia/Perth" as u8*, 480, 480, false);
    if (ianaName.equals(cstr("Pacific/Auckland" as u8*))) return makeTz("Pacific/Auckland" as u8*, 720, 780, true);

    return null;
  }

  // Computes the UTC offset in effect at the given UTC instant.
  offsetAt(utc: DateTime): UtcOffset {
    if (!this.hasDst) {
      return UtcOffset { totalMinutes: this.stdOffsetMinutes };
    }
    let dstRule = dstRuleForZone(this.name);
    let y = utc.year;
    let t = utc.toUnixSeconds();
    let inDst = false;

    if (dstRule == RULE_US) {
      // Energy Policy Act of 2005: 2nd Sun Mar 02:00 std -> 1st Sun Nov 02:00 dst (from 2007).
      // Pre-2007: 1st Sun Apr 02:00 std -> last Sun Oct 02:00 dst.
      if (y >= 2007) {
        let startDay = nthSundayOfMonth(y, 3, 2);
        let endDay = nthSundayOfMonth(y, 11, 1);
        let startUtc = localToUtcSeconds(y, 3, startDay, 2, 0, this.stdOffsetMinutes);
        let endUtc = localToUtcSeconds(y, 11, endDay, 2, 0, this.dstOffsetMinutes);
        inDst = t >= startUtc && t < endUtc;
      } else {
        let startDay = nthSundayOfMonth(y, 4, 1);
        let endDay = lastSundayOfMonth(y, 10);
        let startUtc = localToUtcSeconds(y, 4, startDay, 2, 0, this.stdOffsetMinutes);
        let endUtc = localToUtcSeconds(y, 10, endDay, 2, 0, this.dstOffsetMinutes);
        inDst = t >= startUtc && t < endUtc;
      }
    } else if (dstRule == RULE_EU) {
      // EU / UK: last Sun Mar 01:00 UTC -> last Sun Oct 01:00 UTC.
      let startDay = lastSundayOfMonth(y, 3);
      let endDay = lastSundayOfMonth(y, 10);
      let startUtc = localToUtcSeconds(y, 3, startDay, 1, 0, 0);
      let endUtc = localToUtcSeconds(y, 10, endDay, 1, 0, 0);
      inDst = t >= startUtc && t < endUtc;
    } else if (dstRule == RULE_AU) {
      // Australia (Sydney/Melbourne): 1st Sun Oct 02:00 AEST -> 1st Sun Apr 03:00 AEDT.
      let endDay = nthSundayOfMonth(y, 4, 1);
      let startDay = nthSundayOfMonth(y, 10, 1);
      let endUtc = localToUtcSeconds(y, 4, endDay, 3, 0, this.dstOffsetMinutes);
      let startUtc = localToUtcSeconds(y, 10, startDay, 2, 0, this.stdOffsetMinutes);
      inDst = t < endUtc || t >= startUtc;
    } else if (dstRule == RULE_NZ) {
      // New Zealand (Auckland): last Sun Sep 02:00 NZST -> 1st Sun Apr 03:00 NZDT.
      let endDay = nthSundayOfMonth(y, 4, 1);
      let startDay = lastSundayOfMonth(y, 9);
      let endUtc = localToUtcSeconds(y, 4, endDay, 3, 0, this.dstOffsetMinutes);
      let startUtc = localToUtcSeconds(y, 9, startDay, 2, 0, this.stdOffsetMinutes);
      inDst = t < endUtc || t >= startUtc;
    }

    let mins = this.dstOffsetMinutes if inDst else this.stdOffsetMinutes;
    return UtcOffset { totalMinutes: mins };
  }

  // Converts a UTC instant into a `ZonedDateTime` in this timezone.
  toZoned(utc: DateTime): ZonedDateTime {
    return ZonedDateTime.fromUtc(utc, this.offsetAt(utc));
  }
}

// ---------------------------------------------------------------------------
// RFC 8536 TZif v1 / v2 / v3 / v4 Binary Timezone Parser (`/usr/share/zoneinfo`)
// ---------------------------------------------------------------------------

function tzErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, cstr(msg));
}

function readBeU32(data: u8*, off: isize): u32 {
  unsafe {
    return ((data[off] as u32) << (24 as u32))
      | ((data[off + 1] as u32) << (16 as u32))
      | ((data[off + 2] as u32) << (8 as u32))
      | (data[off + 3] as u32);
  }
}

function readBeI32(data: u8*, off: isize): i32 {
  return readBeU32(data, off) as i32;
}

function readBeI64(data: u8*, off: isize): i64 {
  let hi = readBeU32(data, off) as u64;
  let lo = readBeU32(data, off + 4) as u64;
  return ((hi << (32 as u64)) | lo) as i64;
}

export struct TzifZone {
  name: String;
  transitions: Vector<i64>;
  typeIndices: Vector<u8>;
  utcOffsetsSec: Vector<i32>;
  isDstFlags: Vector<bool>;

  // Parses an RFC 8536 TZif v1/v2/v3/v4 binary buffer.
  // For v2/v3/v4 files, skips the legacy 32-bit v1 block and reads the 64-bit block.
  static parse(data: u8*, len: isize, name: String): TzifZone throws Error {
    if ((data as usize) == 0 || len < 44) {
      throw tzErr("tzif: buffer too short" as u8*);
    }
    unsafe {
      if (data[0] != 84u8 || data[1] != 90u8 || data[2] != 105u8 || data[3] != 102u8) {
        throw tzErr("tzif: invalid magic header" as u8*);
      }
    }
    let version: u8 = 0u8;
    unsafe { version = data[4]; }
    if (version != 0u8 && version != 50u8 && version != 51u8 && version != 52u8) {
      throw tzErr("tzif: unsupported version" as u8*);
    }

    let hdrOff: isize = 0;
    let timeSize: isize = 4;

    if (version != 0u8) {
      // Skip v1 header + 32-bit data block to reach v2+ 64-bit header.
      let v1IsUtCnt = readBeU32(data, 20) as isize;
      let v1IsStdCnt = readBeU32(data, 24) as isize;
      let v1LeapCnt = readBeU32(data, 28) as isize;
      let v1TimeCnt = readBeU32(data, 32) as isize;
      let v1TypeCnt = readBeU32(data, 36) as isize;
      let v1CharCnt = readBeU32(data, 40) as isize;
      let v1DataBytes =
        v1TimeCnt * 4 +
        v1TimeCnt +
        v1TypeCnt * 6 +
        v1CharCnt +
        v1LeapCnt * 8 +
        v1IsStdCnt +
        v1IsUtCnt;
      hdrOff = 44 + v1DataBytes;
      timeSize = 8;
      if (hdrOff + 44 > len) {
        throw tzErr("tzif: truncated v2+ header" as u8*);
      }
      unsafe {
        if (data[hdrOff] != 84u8 || data[hdrOff + 1] != 90u8 || data[hdrOff + 2] != 105u8 || data[hdrOff + 3] != 102u8) {
          throw tzErr("tzif: invalid v2+ magic header" as u8*);
        }
      }
    }

    let timeCnt = readBeU32(data, hdrOff + 32) as isize;
    let typeCnt = readBeU32(data, hdrOff + 36) as isize;
    if (typeCnt <= 0) {
      throw tzErr("tzif: missing ttinfo records" as u8*);
    }

    let transOff = hdrOff + 44;
    let idxOff = transOff + timeCnt * timeSize;
    let typeOff = idxOff + timeCnt;
    let endOff = typeOff + typeCnt * 6;
    if (endOff > len || transOff < 0 || idxOff < transOff || typeOff < idxOff) {
      throw tzErr("tzif: truncated data block" as u8*);
    }

    let transitions = new Vector<i64>(timeCnt if timeCnt > 0 else 1);
    let typeIndices = new Vector<u8>(timeCnt if timeCnt > 0 else 1);
    for (let i: isize = 0; i < timeCnt; i += 1) {
      let t: i64 = (readBeI32(data, transOff + i * 4) as i64) if timeSize == 4 else readBeI64(data, transOff + i * 8);
      transitions.push(t);
      let ti: u8 = 0u8;
      unsafe { ti = data[idxOff + i]; }
      if ((ti as isize) >= typeCnt) {
        throw tzErr("tzif: type index out of range" as u8*);
      }
      typeIndices.push(ti);
    }

    let utcOffsetsSec = new Vector<i32>(typeCnt);
    let isDstFlags = new Vector<bool>(typeCnt);
    for (let j: isize = 0; j < typeCnt; j += 1) {
      let base = typeOff + j * 6;
      utcOffsetsSec.push(readBeI32(data, base));
      let dstByte: u8 = 0u8;
      unsafe { dstByte = data[base + 4]; }
      isDstFlags.push(dstByte != 0u8);
    }

    return TzifZone {
      name: name,
      transitions: transitions,
      typeIndices: typeIndices,
      utcOffsetsSec: utcOffsetsSec,
      isDstFlags: isDstFlags,
    };
  }

  // Binary search for the active UTC offset at `unixSec`.
  offsetAtUnix(unixSec: i64): UtcOffset {
    let n = this.transitions.len;
    if (n == 0 || unixSec < this.transitions.getUnchecked(0)) {
      return UtcOffset { totalMinutes: this.utcOffsetsSec.getUnchecked(0) / 60 };
    }
    let lo: isize = 0;
    let hi: isize = n - 1;
    let best: isize = 0;
    while (lo <= hi) {
      let mid = lo + (hi - lo) / 2;
      if (this.transitions.getUnchecked(mid) <= unixSec) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    let typeIdx = this.typeIndices.getUnchecked(best) as isize;
    return UtcOffset { totalMinutes: this.utcOffsetsSec.getUnchecked(typeIdx) / 60 };
  }

  offsetAt(utc: DateTime): UtcOffset {
    return this.offsetAtUnix(utc.toUnixSeconds());
  }

  toZoned(utc: DateTime): ZonedDateTime {
    return ZonedDateTime.fromUtc(utc, this.offsetAt(utc));
  }

  // Loads an IANA timezone file from `/usr/share/zoneinfo/<ianaName>`.
  static loadSystem(ianaName: String): TzifZone throws Error {
    if (ianaName.isEmpty() || ianaName.startsWith("/") || ianaName.contains("..")) {
      throw tzErr("tzif: invalid timezone name" as u8*);
    }
    let path = "/usr/share/zoneinfo/" + ianaName;
    let bytes = File.readAll(path);
    return TzifZone.parse(bytes.data, bytes.len, ianaName);
  }
}
