// SPDX-License-Identifier: AGPL-3.0-or-later
// UTC calendar date and time (`DateTime`) with O(1) Howard Hinnant civil calendar conversion
// and ISO-8601 formatting/parsing.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Eq, Ord } from "@modelscript/std/core/ops";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

const SECONDS_PER_DAY: i64 = 86400 as i64;
const SECONDS_PER_HOUR: i64 = 3600 as i64;
const SECONDS_PER_MINUTE: i64 = 60 as i64;
const MILLIS_PER_SECOND: i64 = 1000 as i64;
const NANOS_PER_SECOND: i64 = 1000000000 as i64;
const NANOS_PER_MILLI: i32 = 1000000;

function dtErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
}

export function isLeapYear(year: i32): bool {
  return (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0);
}

export function daysInMonth(year: i32, month: i32): i32 {
  if (month == 2) return 29 if isLeapYear(year) else 28;
  if (month == 4 || month == 6 || month == 9 || month == 11) return 30;
  if (month >= 1 && month <= 12) return 31;
  return 0;
}

// Howard Hinnant's O(1) days-since-1970-01-01 from proleptic Gregorian date.
function daysFromCivil(year: i32, month: i32, day: i32): i64 {
  let y = (year as i64) - (1 as i64 if month <= 2 else 0 as i64);
  let era = (y if y >= (0 as i64) else y - (399 as i64)) / (400 as i64);
  let yoe = y - era * (400 as i64); // [0, 399]
  let m = month as i64;
  let d = day as i64;
  let mp = m + (-3 as i64 if m > (2 as i64) else 9 as i64); // [0, 11]
  let doy = ((153 as i64) * mp + (2 as i64)) / (5 as i64) + d - (1 as i64); // [0, 365]
  let doe = yoe * (365 as i64) + yoe / (4 as i64) - yoe / (100 as i64) + doy; // [0, 146096]
  return era * (146097 as i64) + doe - (719468 as i64);
}

// Howard Hinnant's O(1) proleptic Gregorian date from days-since-1970-01-01.
function civilFromDays(z: i64, hour: i32, minute: i32, second: i32, millisecond: i32, nanosecond: i32 = 0): DateTime {
  let zz = z + (719468 as i64);
  let era = (zz if zz >= (0 as i64) else zz - (146096 as i64)) / (146097 as i64);
  let doe = zz - era * (146097 as i64); // [0, 146096]
  let yoe = (doe - doe / (1460 as i64) + doe / (36524 as i64) - doe / (146096 as i64)) / (365 as i64); // [0, 399]
  let y = yoe + era * (400 as i64);
  let doy = doe - ((365 as i64) * yoe + yoe / (4 as i64) - yoe / (100 as i64)); // [0, 365]
  let mp = ((5 as i64) * doy + (2 as i64)) / (153 as i64); // [0, 11]
  let d = doy - ((153 as i64) * mp + (2 as i64)) / (5 as i64) + (1 as i64); // [1, 31]
  let m = mp + (3 as i64 if mp < (10 as i64) else -9 as i64); // [1, 12]
  let year = (y + (1 as i64 if m <= (2 as i64) else 0 as i64)) as i32;
  return DateTime {
    year: year,
    month: m as i32,
    day: d as i32,
    hour: hour,
    minute: minute,
    second: second,
    millisecond: millisecond,
    nanosecond: nanosecond,
  };
}

function writePadded(buf: ByteBuffer, value: i32, width: i32): void {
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

function parseDigits(s: String, pos: isize, count: isize): i32 throws Error {
  if (pos < 0 || pos + count > s.len) {
    throw dtErr("datetime: unexpected end of ISO-8601 string" as u8*);
  }
  let acc = 0;
  for (let i: isize = 0; i < count; i += 1) {
    let b = strByteAt(s, pos + i) as i32;
    if (b < 48 || b > 57) {
      throw dtErr("datetime: expected digit in ISO-8601 string" as u8*);
    }
    acc = acc * 10 + (b - 48);
  }
  return acc;
}

export struct DateTime implements Eq<DateTime>, Ord<DateTime> {
  year: i32;
  month: i32;
  day: i32;
  hour: i32;
  minute: i32;
  second: i32;
  millisecond: i32;
  nanosecond: i32;

  static utc(
    year: i32,
    month: i32,
    day: i32,
    hour: i32,
    minute: i32,
    second: i32,
    millisecond: i32 = 0,
    nanosecond: i32 = -1
  ): DateTime throws Error {
    if (month < 1 || month > 12) throw dtErr("datetime: month out of range (1..12)" as u8*);
    let maxDay = daysInMonth(year, month);
    if (day < 1 || day > maxDay) throw dtErr("datetime: day out of range for month" as u8*);
    if (hour < 0 || hour > 23) throw dtErr("datetime: hour out of range (0..23)" as u8*);
    if (minute < 0 || minute > 59) throw dtErr("datetime: minute out of range (0..59)" as u8*);
    if (second < 0 || second > 59) throw dtErr("datetime: second out of range (0..59)" as u8*);
    let ms = millisecond;
    let ns = 0;
    if (nanosecond < 0) {
      if (millisecond < 0 || millisecond > 999) throw dtErr("datetime: millisecond out of range (0..999)" as u8*);
      ns = millisecond * NANOS_PER_MILLI;
    } else {
      if (nanosecond > 999999999) throw dtErr("datetime: nanosecond out of range (0..999999999)" as u8*);
      ns = nanosecond;
      ms = nanosecond / NANOS_PER_MILLI;
    }
    return DateTime {
      year: year,
      month: month,
      day: day,
      hour: hour,
      minute: minute,
      second: second,
      millisecond: ms,
      nanosecond: ns,
    };
  }

  static fromUnixSeconds(secs: i64): DateTime {
    let days = secs / SECONDS_PER_DAY;
    let rem = secs % SECONDS_PER_DAY;
    if (rem < (0 as i64)) {
      rem = rem + SECONDS_PER_DAY;
      days = days - (1 as i64);
    }
    let hour = (rem / SECONDS_PER_HOUR) as i32;
    let remMin = rem % SECONDS_PER_HOUR;
    let minute = (remMin / SECONDS_PER_MINUTE) as i32;
    let second = (remMin % SECONDS_PER_MINUTE) as i32;
    return civilFromDays(days, hour, minute, second, 0, 0);
  }

  static fromUnixMillis(ms: i64): DateTime {
    let secs = ms / MILLIS_PER_SECOND;
    let millis = ms % MILLIS_PER_SECOND;
    if (millis < (0 as i64)) {
      millis = millis + MILLIS_PER_SECOND;
      secs = secs - (1 as i64);
    }
    let dt = DateTime.fromUnixSeconds(secs);
    dt.millisecond = millis as i32;
    dt.nanosecond = dt.millisecond * NANOS_PER_MILLI;
    return dt;
  }

  static fromUnixNanos(ns: i64): DateTime {
    let secs = ns / NANOS_PER_SECOND;
    let rem = ns % NANOS_PER_SECOND;
    if (rem < (0 as i64)) {
      rem = rem + NANOS_PER_SECOND;
      secs = secs - (1 as i64);
    }
    let dt = DateTime.fromUnixSeconds(secs);
    dt.nanosecond = rem as i32;
    dt.millisecond = dt.nanosecond / NANOS_PER_MILLI;
    return dt;
  }

  static parseIso8601(s: String): DateTime throws Error {
    let pos: isize = 0;
    let negYear = false;
    if (pos < s.len && strByteAt(s, pos) == 45u8) {
      negYear = true;
      pos += 1;
    }
    let rawYear = parseDigits(s, pos, 4);
    let year = -rawYear if negYear else rawYear;
    pos += 4;

    if (pos >= s.len || strByteAt(s, pos) != 45u8) throw dtErr("datetime: expected '-' after year" as u8*);
    pos += 1;
    let month = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || strByteAt(s, pos) != 45u8) throw dtErr("datetime: expected '-' after month" as u8*);
    pos += 1;
    let day = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || (strByteAt(s, pos) != 84u8 && strByteAt(s, pos) != 116u8)) {
      throw dtErr("datetime: expected 'T' separator" as u8*);
    }
    pos += 1;
    let hour = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || strByteAt(s, pos) != 58u8) throw dtErr("datetime: expected ':' after hour" as u8*);
    pos += 1;
    let minute = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || strByteAt(s, pos) != 58u8) throw dtErr("datetime: expected ':' after minute" as u8*);
    pos += 1;
    let second = parseDigits(s, pos, 2);
    pos += 2;

    let nanosecond = 0;
    if (pos < s.len && strByteAt(s, pos) == 46u8) {
      pos += 1;
      let fracCount = 0;
      let scale = 100000000;
      while (pos < s.len && strByteAt(s, pos) >= 48u8 && strByteAt(s, pos) <= 57u8) {
        let d = (strByteAt(s, pos) as i32) - 48;
        if (scale > 0) {
          nanosecond += d * scale;
          scale = scale / 10;
        }
        fracCount += 1;
        pos += 1;
      }
      if (fracCount == 0) throw dtErr("datetime: expected fractional digits after '.'" as u8*);
    }
    let millisecond = nanosecond / NANOS_PER_MILLI;

    if (pos >= s.len) throw dtErr("datetime: missing timezone offset" as u8*);
    let offsetSeconds: i64 = 0 as i64;
    let tz = strByteAt(s, pos) as i32;
    if (tz == 90 || tz == 122) {
      // 'Z' / 'z'
      pos += 1;
    } else if (tz == 43 || tz == 45) {
      // '+' / '-'
      let sign: i64 = 1 as i64 if tz == 43 else -1 as i64;
      pos += 1;
      let tzHour = parseDigits(s, pos, 2);
      pos += 2;
      if (pos >= s.len || strByteAt(s, pos) != 58u8) throw dtErr("datetime: expected ':' in timezone offset" as u8*);
      pos += 1;
      let tzMin = parseDigits(s, pos, 2);
      pos += 2;
      if (tzHour > 23 || tzMin > 59) throw dtErr("datetime: timezone offset out of range" as u8*);
      offsetSeconds = sign * ((tzHour as i64) * SECONDS_PER_HOUR + (tzMin as i64) * SECONDS_PER_MINUTE);
    } else {
      throw dtErr("datetime: invalid timezone designator" as u8*);
    }

    if (pos != s.len) throw dtErr("datetime: unexpected trailing characters" as u8*);

    let local = DateTime.utc(year, month, day, hour, minute, second, millisecond, nanosecond);
    if (offsetSeconds == (0 as i64)) return local;
    let utcSec = local.toUnixSeconds() - offsetSeconds;
    let dt = DateTime.fromUnixSeconds(utcSec);
    dt.nanosecond = nanosecond;
    dt.millisecond = millisecond;
    return dt;
  }

  // Parses using strftime-like specifiers: %Y (4-digit year, optional '-'), %m (01..12),
  // %d (01..31), %H (00..23), %M (00..59), %S (00..59), and %% (literal '%').
  static parseFormat(text: String, pattern: String): DateTime throws Error {
    let year = 1970;
    let month = 1;
    let day = 1;
    let hour = 0;
    let minute = 0;
    let second = 0;
    let pPos: isize = 0;
    let tPos: isize = 0;
    while (pPos < pattern.len) {
      let c = strByteAt(pattern, pPos) as i32;
      if (c == 37 && pPos + 1 < pattern.len) {
        let spec = strByteAt(pattern, pPos + 1) as i32;
        if (spec == 89) {
          // %Y
          let neg = false;
          if (tPos < text.len && strByteAt(text, tPos) == 45u8) {
            neg = true;
            tPos += 1;
          }
          let rawY = parseDigits(text, tPos, 4);
          year = -rawY if neg else rawY;
          tPos += 4;
        } else if (spec == 109) {
          // %m
          month = parseDigits(text, tPos, 2);
          tPos += 2;
        } else if (spec == 100) {
          // %d
          day = parseDigits(text, tPos, 2);
          tPos += 2;
        } else if (spec == 72) {
          // %H
          hour = parseDigits(text, tPos, 2);
          tPos += 2;
        } else if (spec == 77) {
          // %M
          minute = parseDigits(text, tPos, 2);
          tPos += 2;
        } else if (spec == 83) {
          // %S
          second = parseDigits(text, tPos, 2);
          tPos += 2;
        } else if (spec == 37) {
          // %%
          if (tPos >= text.len || strByteAt(text, tPos) != 37u8) {
            throw dtErr("datetime: expected literal '%' in formatted string" as u8*);
          }
          tPos += 1;
        } else {
          throw dtErr("datetime: unsupported format specifier" as u8*);
        }
        pPos += 2;
      } else {
        if (tPos >= text.len || (strByteAt(text, tPos) as i32) != c) {
          throw dtErr("datetime: literal mismatch in formatted string" as u8*);
        }
        pPos += 1;
        tPos += 1;
      }
    }
    if (tPos != text.len) {
      throw dtErr("datetime: unexpected trailing characters in formatted string" as u8*);
    }
    return DateTime.utc(year, month, day, hour, minute, second, 0);
  }

  equals(other: DateTime): bool {
    return this.year == other.year &&
      this.month == other.month &&
      this.day == other.day &&
      this.hour == other.hour &&
      this.minute == other.minute &&
      this.second == other.second &&
      this.nanosecond == other.nanosecond;
  }

  compare(other: DateTime): i32 {
    if (this.year != other.year) return -1 if this.year < other.year else 1;
    if (this.month != other.month) return -1 if this.month < other.month else 1;
    if (this.day != other.day) return -1 if this.day < other.day else 1;
    if (this.hour != other.hour) return -1 if this.hour < other.hour else 1;
    if (this.minute != other.minute) return -1 if this.minute < other.minute else 1;
    if (this.second != other.second) return -1 if this.second < other.second else 1;
    if (this.nanosecond != other.nanosecond) return -1 if this.nanosecond < other.nanosecond else 1;
    return 0;
  }

  toUnixSeconds(): i64 {
    let days = daysFromCivil(this.year, this.month, this.day);
    return days * SECONDS_PER_DAY +
      (this.hour as i64) * SECONDS_PER_HOUR +
      (this.minute as i64) * SECONDS_PER_MINUTE +
      (this.second as i64);
  }

  toUnixMillis(): i64 {
    return this.toUnixSeconds() * MILLIS_PER_SECOND + (this.millisecond as i64);
  }

  toUnixNanos(): i64 {
    return this.toUnixSeconds() * NANOS_PER_SECOND + (this.nanosecond as i64);
  }

  // Returns 0 = Sunday, 1 = Monday, ..., 6 = Saturday.
  dayOfWeek(): i32 {
    let days = daysFromCivil(this.year, this.month, this.day);
    let w = (days + (4 as i64)) % (7 as i64);
    if (w < (0 as i64)) w = w + (7 as i64);
    return w as i32;
  }

  addSeconds(delta: i64): DateTime {
    let dt = DateTime.fromUnixSeconds(this.toUnixSeconds() + delta);
    dt.nanosecond = this.nanosecond;
    dt.millisecond = this.millisecond;
    return dt;
  }

  addDays(days: i64): DateTime {
    let newDays = daysFromCivil(this.year, this.month, this.day) + days;
    return civilFromDays(newDays, this.hour, this.minute, this.second, this.millisecond, this.nanosecond);
  }

  // Adds `months` (positive or negative), clamping `day` to the target month's last valid day.
  addMonths(months: i32): DateTime {
    let totalMonths = (this.year as i64) * (12 as i64) + ((this.month - 1) as i64) + (months as i64);
    let newYear64 = totalMonths / (12 as i64);
    let newMonth0 = totalMonths % (12 as i64);
    if (newMonth0 < (0 as i64)) {
      newMonth0 = newMonth0 + (12 as i64);
      newYear64 = newYear64 - (1 as i64);
    }
    let newYear = newYear64 as i32;
    let newMonth = (newMonth0 as i32) + 1;
    let maxDay = daysInMonth(newYear, newMonth);
    let newDay = maxDay if this.day > maxDay else this.day;
    return DateTime {
      year: newYear,
      month: newMonth,
      day: newDay,
      hour: this.hour,
      minute: this.minute,
      second: this.second,
      millisecond: this.millisecond,
      nanosecond: this.nanosecond,
    };
  }

  // Adds `years` (positive or negative), clamping Feb 29 to Feb 28 in non-leap years.
  addYears(years: i32): DateTime {
    let newYear = this.year + years;
    let maxDay = daysInMonth(newYear, this.month);
    let newDay = maxDay if this.day > maxDay else this.day;
    return DateTime {
      year: newYear,
      month: this.month,
      day: newDay,
      hour: this.hour,
      minute: this.minute,
      second: this.second,
      millisecond: this.millisecond,
      nanosecond: this.nanosecond,
    };
  }

  formatIso8601(): String {
    let buf = new ByteBuffer(24);
    if (this.year < 0) {
      buf.writeByte(45);
      let y = -this.year;
      if (y < 10000) writePadded(buf, y, 4);
      else buf.writeDecimalI32(y);
    } else {
      if (this.year < 10000) writePadded(buf, this.year, 4);
      else buf.writeDecimalI32(this.year);
    }
    buf.writeByte(45);
    writePadded(buf, this.month, 2);
    buf.writeByte(45);
    writePadded(buf, this.day, 2);
    buf.writeByte(84);
    writePadded(buf, this.hour, 2);
    buf.writeByte(58);
    writePadded(buf, this.minute, 2);
    buf.writeByte(58);
    writePadded(buf, this.second, 2);
    buf.writeByte(90);
    return buf.toView();
  }

  formatIso8601Millis(): String {
    let buf = new ByteBuffer(28);
    if (this.year < 0) {
      buf.writeByte(45);
      let y = -this.year;
      if (y < 10000) writePadded(buf, y, 4);
      else buf.writeDecimalI32(y);
    } else {
      if (this.year < 10000) writePadded(buf, this.year, 4);
      else buf.writeDecimalI32(this.year);
    }
    buf.writeByte(45);
    writePadded(buf, this.month, 2);
    buf.writeByte(45);
    writePadded(buf, this.day, 2);
    buf.writeByte(84);
    writePadded(buf, this.hour, 2);
    buf.writeByte(58);
    writePadded(buf, this.minute, 2);
    buf.writeByte(58);
    writePadded(buf, this.second, 2);
    buf.writeByte(46);
    writePadded(buf, this.millisecond, 3);
    buf.writeByte(90);
    return buf.toView();
  }

  formatIso8601Nanos(): String {
    let buf = new ByteBuffer(34);
    if (this.year < 0) {
      buf.writeByte(45);
      let y = -this.year;
      if (y < 10000) writePadded(buf, y, 4);
      else buf.writeDecimalI32(y);
    } else {
      if (this.year < 10000) writePadded(buf, this.year, 4);
      else buf.writeDecimalI32(this.year);
    }
    buf.writeByte(45);
    writePadded(buf, this.month, 2);
    buf.writeByte(45);
    writePadded(buf, this.day, 2);
    buf.writeByte(84);
    writePadded(buf, this.hour, 2);
    buf.writeByte(58);
    writePadded(buf, this.minute, 2);
    buf.writeByte(58);
    writePadded(buf, this.second, 2);
    buf.writeByte(46);
    writePadded(buf, this.nanosecond, 9);
    buf.writeByte(90);
    return buf.toView();
  }

  // Formats using strftime-like specifiers: %Y (4-digit year), %m (01..12), %d (01..31),
  // %H (00..23), %M (00..59), %S (00..59), and %% (literal '%').
  format(pattern: String): String {
    let buf = new ByteBuffer(pattern.len + 16);
    let i: isize = 0;
    while (i < pattern.len) {
      let c = strByteAt(pattern, i) as i32;
      if (c == 37 && i + 1 < pattern.len) {
        let next = strByteAt(pattern, i + 1) as i32;
        if (next == 89) {
          // %Y
          if (this.year < 0) {
            buf.writeByte(45);
            let y = -this.year;
            if (y < 10000) writePadded(buf, y, 4);
            else buf.writeDecimalI32(y);
          } else {
            if (this.year < 10000) writePadded(buf, this.year, 4);
            else buf.writeDecimalI32(this.year);
          }
        } else if (next == 109) {
          // %m
          writePadded(buf, this.month, 2);
        } else if (next == 100) {
          // %d
          writePadded(buf, this.day, 2);
        } else if (next == 72) {
          // %H
          writePadded(buf, this.hour, 2);
        } else if (next == 77) {
          // %M
          writePadded(buf, this.minute, 2);
        } else if (next == 83) {
          // %S
          writePadded(buf, this.second, 2);
        } else if (next == 37) {
          // %%
          buf.writeByte(37);
        } else {
          buf.writeByte(37);
          buf.writeByte(next);
        }
        i += 2;
      } else {
        buf.writeByte(c);
        i += 1;
      }
    }
    return buf.toView();
  }
}

// Fixed UTC offset in signed minutes east of UTC (range -1439..+1439, i.e., -23:59..+23:59).
export struct UtcOffset {
  totalMinutes: i32;

  static utc(): UtcOffset {
    return UtcOffset { totalMinutes: 0 };
  }

  static fromMinutes(minutes: i32): UtcOffset throws Error {
    if (minutes < -1439 || minutes > 1439) {
      throw dtErr("utcoffset: minutes out of range (-1439..1439)" as u8*);
    }
    return UtcOffset { totalMinutes: minutes };
  }

  // Constructs an offset from hours (-23..23) and minutes (0..59, or -59..59 when hours == 0).
  // For negative hours, positive minutes extend the magnitude west of UTC (e.g. (-5, 30) => -05:30).
  static fromHoursMinutes(hours: i32, minutes: i32): UtcOffset throws Error {
    if (hours < -23 || hours > 23) {
      throw dtErr("utcoffset: hours out of range (-23..23)" as u8*);
    }
    if (hours == 0) {
      if (minutes < -59 || minutes > 59) {
        throw dtErr("utcoffset: minutes out of range (-59..59)" as u8*);
      }
      return UtcOffset { totalMinutes: minutes };
    }
    if (minutes < 0 || minutes > 59) {
      throw dtErr("utcoffset: minutes out of range (0..59)" as u8*);
    }
    let total = (hours * 60 + minutes) if hours > 0 else (hours * 60 - minutes);
    return UtcOffset { totalMinutes: total };
  }

  toMinutes(): i32 {
    return this.totalMinutes;
  }

  // Formats as "Z" for zero offset or "+HH:MM" / "-HH:MM" otherwise.
  format(): String {
    if (this.totalMinutes == 0) {
      let buf = new ByteBuffer(1);
      buf.writeByte(90); // 'Z'
      return buf.toView();
    }
    let buf = new ByteBuffer(6);
    let neg = this.totalMinutes < 0;
    let absMin = -this.totalMinutes if neg else this.totalMinutes;
    buf.writeByte(45 if neg else 43); // '-' or '+'
    writePadded(buf, absMin / 60, 2);
    buf.writeByte(58); // ':'
    writePadded(buf, absMin % 60, 2);
    return buf.toView();
  }
}

// Local civil DateTime paired with a fixed UtcOffset (RFC 3339).
export struct ZonedDateTime {
  local: DateTime;
  offset: UtcOffset;

  static fromLocal(local: DateTime, offset: UtcOffset): ZonedDateTime {
    return ZonedDateTime { local: local, offset: offset };
  }

  static fromUtc(utc: DateTime, offset: UtcOffset): ZonedDateTime {
    let shifted = utc.addSeconds((offset.totalMinutes as i64) * SECONDS_PER_MINUTE);
    return ZonedDateTime { local: shifted, offset: offset };
  }

  // Parses an RFC 3339 timestamp (`YYYY-MM-DDTHH:MM:SS[.frac](Z|z|±HH:MM)`), preserving local time and offset.
  static parse(s: String): ZonedDateTime throws Error {
    let pos: isize = 0;
    let negYear = false;
    if (pos < s.len && strByteAt(s, pos) == 45u8) {
      negYear = true;
      pos += 1;
    }
    let rawYear = parseDigits(s, pos, 4);
    let year = -rawYear if negYear else rawYear;
    pos += 4;

    if (pos >= s.len || strByteAt(s, pos) != 45u8) throw dtErr("zoneddatetime: expected '-' after year" as u8*);
    pos += 1;
    let month = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || strByteAt(s, pos) != 45u8) throw dtErr("zoneddatetime: expected '-' after month" as u8*);
    pos += 1;
    let day = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || (strByteAt(s, pos) != 84u8 && strByteAt(s, pos) != 116u8)) {
      throw dtErr("zoneddatetime: expected 'T' separator" as u8*);
    }
    pos += 1;
    let hour = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || strByteAt(s, pos) != 58u8) throw dtErr("zoneddatetime: expected ':' after hour" as u8*);
    pos += 1;
    let minute = parseDigits(s, pos, 2);
    pos += 2;

    if (pos >= s.len || strByteAt(s, pos) != 58u8) throw dtErr("zoneddatetime: expected ':' after minute" as u8*);
    pos += 1;
    let second = parseDigits(s, pos, 2);
    pos += 2;

    let millisecond = 0;
    if (pos < s.len && strByteAt(s, pos) == 46u8) {
      pos += 1;
      let fracCount = 0;
      let scale = 100;
      while (pos < s.len && strByteAt(s, pos) >= 48u8 && strByteAt(s, pos) <= 57u8) {
        let d = (strByteAt(s, pos) as i32) - 48;
        if (scale > 0) {
          millisecond += d * scale;
          scale = scale / 10;
        }
        fracCount += 1;
        pos += 1;
      }
      if (fracCount == 0) throw dtErr("zoneddatetime: expected fractional digits after '.'" as u8*);
    }

    if (pos >= s.len) throw dtErr("zoneddatetime: missing timezone offset" as u8*);
    let offset = UtcOffset.utc();
    let tz = strByteAt(s, pos) as i32;
    if (tz == 90 || tz == 122) {
      pos += 1;
    } else if (tz == 43 || tz == 45) {
      let neg = tz == 45;
      pos += 1;
      let tzHour = parseDigits(s, pos, 2);
      pos += 2;
      if (pos >= s.len || strByteAt(s, pos) != 58u8) throw dtErr("zoneddatetime: expected ':' in timezone offset" as u8*);
      pos += 1;
      let tzMin = parseDigits(s, pos, 2);
      pos += 2;
      if (tzHour > 23 || tzMin > 59) throw dtErr("zoneddatetime: timezone offset out of range" as u8*);
      let total = tzHour * 60 + tzMin;
      offset = UtcOffset { totalMinutes: -total if neg else total };
    } else {
      throw dtErr("zoneddatetime: invalid timezone designator" as u8*);
    }

    if (pos != s.len) throw dtErr("zoneddatetime: unexpected trailing characters" as u8*);
    let local = DateTime.utc(year, month, day, hour, minute, second, millisecond);
    return ZonedDateTime { local: local, offset: offset };
  }

  toUtc(): DateTime {
    return this.local.addSeconds(-(this.offset.totalMinutes as i64) * SECONDS_PER_MINUTE);
  }

  // Formats as RFC 3339 (`YYYY-MM-DDTHH:MM:SS[.mmm](Z|±HH:MM)`), omitting `.mmm` when millisecond == 0.
  toRfc3339(): String {
    let buf = new ByteBuffer(32);
    if (this.local.year < 0) {
      buf.writeByte(45);
      let y = -this.local.year;
      if (y < 10000) writePadded(buf, y, 4);
      else buf.writeDecimalI32(y);
    } else {
      if (this.local.year < 10000) writePadded(buf, this.local.year, 4);
      else buf.writeDecimalI32(this.local.year);
    }
    buf.writeByte(45);
    writePadded(buf, this.local.month, 2);
    buf.writeByte(45);
    writePadded(buf, this.local.day, 2);
    buf.writeByte(84);
    writePadded(buf, this.local.hour, 2);
    buf.writeByte(58);
    writePadded(buf, this.local.minute, 2);
    buf.writeByte(58);
    writePadded(buf, this.local.second, 2);
    if (this.local.millisecond != 0) {
      buf.writeByte(46);
      writePadded(buf, this.local.millisecond, 3);
    }
    let off = this.offset.format();
    buf.writeView(off);
    return buf.toView();
  }
}
