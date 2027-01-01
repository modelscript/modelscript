// SPDX-License-Identifier: AGPL-3.0-or-later
// Dual-dialect transactional outbox, durable job queue, exponential retry backoff,
// and 5-field cron scheduler (`@modelscript/std/db/outbox`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { DialectSqlQuery, InsertBuilder, UpdateBuilder } from "./query-builder";
import { DbExecutor, DbValue, SqlDialect } from "./value";

export enum OutboxStatus {
  Pending = 0,
  Processing = 1,
  Completed = 2,
  DeadLetter = 3,
}

export struct OutboxJob {
  id: String;
  topic: String;
  payload: String;
  idempotencyKey: String;
  status: OutboxStatus;
  attempts: i32;
  maxAttempts: i32;
  runAtEpochSec: i64;
  lastError: String;
}

function outboxErr(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
}

function byteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

export function outboxSchemaSql(dialect: SqlDialect): String {
  if (dialect == SqlDialect.Postgres) {
    return String.fromCString(
      "CREATE TABLE IF NOT EXISTS _ms_outbox (id TEXT PRIMARY KEY, topic TEXT NOT NULL, payload TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5, run_at_epoch_sec BIGINT NOT NULL, last_error TEXT NOT NULL DEFAULT '')" as usize
    );
  }
  return String.fromCString(
    "CREATE TABLE IF NOT EXISTS _ms_outbox (id TEXT PRIMARY KEY, topic TEXT NOT NULL, payload TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, status INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5, run_at_epoch_sec INTEGER NOT NULL, last_error TEXT NOT NULL DEFAULT '')" as usize
  );
}

// Capped exponential retry backoff: min(maxSec, baseSec * 2^attempts).
export function computeRetryBackoffSec(attempts: i32, baseSec: i32, maxSec: i32): i64 {
  if (baseSec <= 0 || maxSec <= 0) return 0 as i64;
  let cap = maxSec as i64;
  let delay = baseSec as i64;
  if (delay >= cap) return cap;
  let shift = attempts if attempts > 0 else 0;
  let i: i32 = 0;
  while (i < shift) {
    if (delay >= cap / (2 as i64)) {
      return cap;
    }
    delay = delay * (2 as i64);
    i += 1;
  }
  return delay if delay < cap else cap;
}

// ---------------------------------------------------------------------------
// 5-field cron expression parser & UTC next-run calculator
// Supports: `*`, exact integer, `*/step` across min/hour/dom/month/dow.
// ---------------------------------------------------------------------------

struct CronField {
  any: bool;
  exact: i32;
  step: i32; // > 0 when `*/step`
}

function parseAsciiUint(s: String): i32 throws Error {
  if (s.len <= 0) throw outboxErr("cron: empty integer field" as u8*);
  let acc: i64 = 0 as i64;
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s, i) as i32;
    if (c < 48 || c > 57) throw outboxErr("cron: invalid character in number" as u8*);
    acc = acc * (10 as i64) + ((c - 48) as i64);
    if (acc > (2147483647 as i64)) throw outboxErr("cron: integer overflow" as u8*);
  }
  return acc as i32;
}

function parseCronField(tok: String, minVal: i32, maxVal: i32, allowSevenAsZero: bool): CronField throws Error {
  if (tok.len <= 0) throw outboxErr("cron: empty field" as u8*);
  if (tok.len == 1 && byteAt(tok, 0) == 42u8) {
    return CronField { any: true, exact: -1, step: 0 };
  }
  if (tok.len >= 3 && byteAt(tok, 0) == 42u8 && byteAt(tok, 1) == 47u8) {
    let stepStr = tok.slice(2, tok.len);
    let step = parseAsciiUint(stepStr);
    if (step <= 0 || step > maxVal + 1) {
      throw outboxErr("cron: step out of range" as u8*);
    }
    return CronField { any: false, exact: -1, step: step };
  }
  let v = parseAsciiUint(tok);
  if (allowSevenAsZero && v == 7) {
    return CronField { any: false, exact: 0, step: 0 };
  }
  if (v < minVal || v > maxVal) {
    throw outboxErr("cron: field value out of range" as u8*);
  }
  return CronField { any: false, exact: v, step: 0 };
}

function cronFieldMatches(f: CronField, value: i32, minVal: i32): bool {
  if (f.any) return true;
  if (f.step > 0) return ((value - minVal) % f.step) == 0;
  return value == f.exact;
}

function splitCronFields(expr: String): Vector<String> throws Error {
  let out = new Vector<String>(5);
  let i: isize = 0;
  let n = expr.len;
  while (i < n) {
    while (i < n && (byteAt(expr, i) == 32u8 || byteAt(expr, i) == 9u8)) {
      i += 1;
    }
    if (i >= n) break;
    let start = i;
    while (i < n && byteAt(expr, i) != 32u8 && byteAt(expr, i) != 9u8) {
      i += 1;
    }
    out.push(expr.slice(start, i));
  }
  if (out.len != 5) {
    throw outboxErr("cron: expected exactly 5 fields" as u8*);
  }
  return out;
}

function isLeapYear(year: i64): bool {
  if ((year % (400 as i64)) == (0 as i64)) return true;
  if ((year % (100 as i64)) == (0 as i64)) return false;
  return (year % (4 as i64)) == (0 as i64);
}

function daysInMonth(year: i64, month: i32): i32 {
  if (month == 2) return 29 if isLeapYear(year) else 28;
  if (month == 4 || month == 6 || month == 9 || month == 11) return 30;
  return 31;
}

// Howard Hinnant's days-from-civil algorithm (days since 1970-01-01).
function daysFromCivil(year: i64, month: i32, day: i32): i64 {
  let y = year - ((1 as i64) if month <= 2 else (0 as i64));
  let era = (y if y >= (0 as i64) else y - (399 as i64)) / (400 as i64);
  let yoe = y - era * (400 as i64);
  let m = month as i64;
  let d = day as i64;
  let adj = m + ((-3 as i64) if m > (2 as i64) else (9 as i64));
  let doy = ((153 as i64) * adj + (2 as i64)) / (5 as i64) + d - (1 as i64);
  let doe = yoe * (365 as i64) + yoe / (4 as i64) - yoe / (100 as i64) + doy;
  return era * (146097 as i64) + doe - (719468 as i64);
}

struct UtcDateTime {
  year: i64;
  month: i32; // 1..12
  day: i32;   // 1..31
  hour: i32;  // 0..23
  minute: i32; // 0..59
  dow: i32;   // 0=Sunday..6=Saturday
}

function floorDiv(a: i64, b: i64): i64 {
  let q = a / b;
  let r = a % b;
  if (r < (0 as i64)) return q - (1 as i64);
  return q;
}

function dayOfWeekFromDays(daysSinceEpoch: i64): i32 {
  // 1970-01-01 was Thursday (4).
  let r = (daysSinceEpoch + (4 as i64)) % (7 as i64);
  if (r < (0 as i64)) r += (7 as i64);
  return r as i32;
}

function epochSecToUtc(epochSec: i64): UtcDateTime {
  let days = floorDiv(epochSec, 86400 as i64);
  let sod = epochSec - days * (86400 as i64);
  let hour = (sod / (3600 as i64)) as i32;
  let minute = ((sod % (3600 as i64)) / (60 as i64)) as i32;

  let z = days + (719468 as i64);
  let era = (z if z >= (0 as i64) else z - (146096 as i64)) / (146097 as i64);
  let doe = z - era * (146097 as i64);
  let yoe = (doe - doe / (1460 as i64) + doe / (36524 as i64) - doe / (146096 as i64)) / (365 as i64);
  let y = yoe + era * (400 as i64);
  let doy = doe - ((365 as i64) * yoe + yoe / (4 as i64) - yoe / (100 as i64));
  let mp = ((5 as i64) * doy + (2 as i64)) / (153 as i64);
  let d = (doy - ((153 as i64) * mp + (2 as i64)) / (5 as i64) + (1 as i64)) as i32;
  let m = (mp + ((3 as i64) if mp < (10 as i64) else (-9 as i64))) as i32;
  if (m <= 2) y += (1 as i64);

  return UtcDateTime {
    year: y,
    month: m,
    day: d,
    hour: hour,
    minute: minute,
    dow: dayOfWeekFromDays(days),
  };
}

// Computes the next UTC epoch second strictly after `fromEpochSec` matching a 5-field cron expression.
export function nextCronEpochSec(cronExpr: String, fromEpochSec: i64): i64 throws Error {
  let parts = splitCronFields(cronExpr);
  let fMin = parseCronField(parts.get(0), 0, 59, false);
  let fHour = parseCronField(parts.get(1), 0, 23, false);
  let fDom = parseCronField(parts.get(2), 1, 31, false);
  let fMonth = parseCronField(parts.get(3), 1, 12, false);
  let fDow = parseCronField(parts.get(4), 0, 6, true);

  let startMinute = floorDiv(fromEpochSec, 60 as i64) + (1 as i64);
  let dt = epochSecToUtc(startMinute * (60 as i64));
  let maxYear = dt.year + (8 as i64);

  let year = dt.year;
  let month = dt.month;
  let day = dt.day;
  let hour = dt.hour;
  let minute = dt.minute;

  while (year <= maxYear) {
    if (!cronFieldMatches(fMonth, month, 1)) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += (1 as i64);
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    let dim = daysInMonth(year, month);
    if (day > dim) {
      month += 1;
      if (month > 12) {
        month = 1;
        year += (1 as i64);
      }
      day = 1;
      hour = 0;
      minute = 0;
      continue;
    }

    let days = daysFromCivil(year, month, day);
    let dow = dayOfWeekFromDays(days);
    if (!cronFieldMatches(fDom, day, 1) || !cronFieldMatches(fDow, dow, 0)) {
      day += 1;
      hour = 0;
      minute = 0;
      continue;
    }

    if (!cronFieldMatches(fHour, hour, 0)) {
      hour += 1;
      minute = 0;
      if (hour > 23) {
        hour = 0;
        day += 1;
      }
      continue;
    }

    if (!cronFieldMatches(fMin, minute, 0)) {
      minute += 1;
      if (minute > 59) {
        minute = 0;
        hour += 1;
        if (hour > 23) {
          hour = 0;
          day += 1;
        }
      }
      continue;
    }

    return days * (86400 as i64) + (hour as i64) * (3600 as i64) + (minute as i64) * (60 as i64);
  }

  throw outboxErr("cron: no matching run time found within 8 years" as u8*);
}

// ---------------------------------------------------------------------------
// Transactional Outbox Queue
// ---------------------------------------------------------------------------

export class OutboxQueue {
  tableName: String;

  constructor(tableName: String = String.fromCString("_ms_outbox" as usize)) {
    this.tableName = tableName;
  }

  enqueueSql(
    dialect: SqlDialect,
    id: String,
    topic: String,
    payload: String,
    idempotencyKey: String,
    runAtEpochSec: i64,
    maxAttempts: i32
  ): DialectSqlQuery {
    let ib = new InsertBuilder(this.tableName);
    ib.setDb(String.fromCString("id" as usize), DbValue.Text(id));
    ib.setDb(String.fromCString("topic" as usize), DbValue.Text(topic));
    ib.setDb(String.fromCString("payload" as usize), DbValue.Text(payload));
    ib.setDb(String.fromCString("idempotency_key" as usize), DbValue.Text(idempotencyKey));
    ib.setDb(String.fromCString("status" as usize), DbValue.Int(OutboxStatus.Pending as i64));
    ib.setDb(String.fromCString("attempts" as usize), DbValue.Int(0 as i64));
    ib.setDb(String.fromCString("max_attempts" as usize), DbValue.Int(maxAttempts as i64));
    ib.setDb(String.fromCString("run_at_epoch_sec" as usize), DbValue.Int(runAtEpochSec));
    ib.setDb(String.fromCString("last_error" as usize), DbValue.Text(String.new(0, 0)));
    ib.onConflictDoNothing(String.fromCString("idempotency_key" as usize));
    return ib.buildFor(dialect);
  }

  enqueue(
    exec: DbExecutor,
    id: String,
    topic: String,
    payload: String,
    idempotencyKey: String,
    runAtEpochSec: i64,
    maxAttempts: i32
  ): void throws Error {
    let q = this.enqueueSql(exec.dialect(), id, topic, payload, idempotencyKey, runAtEpochSec, maxAttempts);
    exec.execSql(q.sql, q.params);
  }

  claimBatchSql(dialect: SqlDialect, nowEpochSec: i64, limit: i32): DialectSqlQuery {
    let params = new Vector<DbValue>(3);
    params.push(DbValue.Int(OutboxStatus.Pending as i64));
    params.push(DbValue.Int(nowEpochSec));
    params.push(DbValue.Int(limit as i64));

    let buf = new StringBuffer(192);
    buf.append(
      String.fromCString(
        "SELECT id, topic, payload, idempotency_key, status, attempts, max_attempts, run_at_epoch_sec, last_error FROM " as usize
      )
    );
    buf.append(this.tableName);
    if (dialect == SqlDialect.Postgres) {
      buf.append(
        String.fromCString(
          " WHERE status = $1 AND run_at_epoch_sec <= $2 ORDER BY run_at_epoch_sec ASC, id ASC LIMIT $3 FOR UPDATE SKIP LOCKED" as usize
        )
      );
    } else {
      buf.append(
        String.fromCString(
          " WHERE status = ? AND run_at_epoch_sec <= ? ORDER BY run_at_epoch_sec ASC, id ASC LIMIT ?" as usize
        )
      );
    }
    return new DialectSqlQuery(buf.toString(), params, dialect);
  }

  markCompletedSql(dialect: SqlDialect, id: String): DialectSqlQuery {
    let ub = new UpdateBuilder(this.tableName);
    ub.setDb(String.fromCString("status" as usize), DbValue.Int(OutboxStatus.Completed as i64));
    ub.setDb(String.fromCString("last_error" as usize), DbValue.Text(String.new(0, 0)));
    ub.whereDb(String.fromCString("id" as usize), String.fromCString("=" as usize), DbValue.Text(id));
    return ub.buildFor(dialect);
  }

  markFailedOrRetrySql(
    dialect: SqlDialect,
    job: OutboxJob,
    nowEpochSec: i64,
    errMsg: String,
    baseBackoffSec: i32,
    maxBackoffSec: i32
  ): DialectSqlQuery {
    let nextAttempts = job.attempts + 1;
    let isDead = nextAttempts >= job.maxAttempts;
    let nextStatus = OutboxStatus.DeadLetter if isDead else OutboxStatus.Pending;
    let nextRunAt = job.runAtEpochSec if isDead else (nowEpochSec + computeRetryBackoffSec(job.attempts, baseBackoffSec, maxBackoffSec));

    let ub = new UpdateBuilder(this.tableName);
    ub.setDb(String.fromCString("status" as usize), DbValue.Int(nextStatus as i64));
    ub.setDb(String.fromCString("attempts" as usize), DbValue.Int(nextAttempts as i64));
    ub.setDb(String.fromCString("run_at_epoch_sec" as usize), DbValue.Int(nextRunAt));
    ub.setDb(String.fromCString("last_error" as usize), DbValue.Text(errMsg));
    ub.whereDb(String.fromCString("id" as usize), String.fromCString("=" as usize), DbValue.Text(job.id));
    return ub.buildFor(dialect);
  }
}
