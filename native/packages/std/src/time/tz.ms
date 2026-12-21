// SPDX-License-Identifier: AGPL-3.0-or-later
// IANA TimeZone lookup and rule-based DST offset calculation (`@modelscript/std/time/tz`).
// Handles US/Canada, EU/UK, Australia, and New Zealand DST transitions plus fixed-offset zones.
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
