// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured logger and sinks (`@modelscript/std/log/logger`).
import { Vector } from "@modelscript/std/coll/vector";
import { printErrorView } from "@modelscript/std/sys/bootstrap/io";
import { monotonicNowNs } from "@modelscript/std/sys/time";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { LogLevel, logLevelName } from "./level";

export struct LogRecord {
  level: LogLevel;
  timestampNs: i64;
  target: String;
  message: String;
}

export interface LogSink {
  write(record: LogRecord): void;
}

export function formatLogRecord(record: LogRecord): String {
  let buf = new ByteBuffer(record.target.len + record.message.len + 16);
  buf.writeByte('[' as i32);
  buf.writeView(logLevelName(record.level));
  buf.writeByte(']' as i32);
  buf.writeByte(' ' as i32);
  if (record.target.len > 0) {
    buf.writeView(record.target);
    buf.writeByte(':' as i32);
    buf.writeByte(' ' as i32);
  }
  buf.writeView(record.message);
  buf.writeByte('\n' as i32);
  return buf.toView();
}

function hexDigitLower(n: u8): i32 {
  let v = (n & 0x0Fu8) as i32;
  if (v < 10) return 48 + v;
  return 87 + v;
}

function writeJsonEscaped(buf: ByteBuffer, s: String): void {
  for (let i: isize = 0; i < s.len; i += 1) {
    let b: u8 = 0u8;
    unsafe {
      b = s.data[i];
    }
    if (b == 34u8) { // '"'
      buf.writeByte(92);
      buf.writeByte(34);
    } else if (b == 92u8) { // '\\'
      buf.writeByte(92);
      buf.writeByte(92);
    } else if (b == 8u8) { // '\b'
      buf.writeByte(92);
      buf.writeByte('b' as i32);
    } else if (b == 12u8) { // '\f'
      buf.writeByte(92);
      buf.writeByte('f' as i32);
    } else if (b == 10u8) { // '\n'
      buf.writeByte(92);
      buf.writeByte('n' as i32);
    } else if (b == 13u8) { // '\r'
      buf.writeByte(92);
      buf.writeByte('r' as i32);
    } else if (b == 9u8) { // '\t'
      buf.writeByte(92);
      buf.writeByte('t' as i32);
    } else if (b < 32u8) {
      buf.writeByte(92);
      buf.writeByte('u' as i32);
      buf.writeByte('0' as i32);
      buf.writeByte('0' as i32);
      buf.writeByte(hexDigitLower(b >> 4u8));
      buf.writeByte(hexDigitLower(b));
    } else {
      buf.writeByte(b as i32);
    }
  }
}

export function formatJsonLogRecord(record: LogRecord): String {
  let buf = new ByteBuffer(record.target.len + record.message.len + 80);
  buf.writeView("{\"level\":\"");
  buf.writeView(logLevelName(record.level));
  buf.writeView("\",\"timestampNs\":");
  buf.writeDecimalI64(record.timestampNs);
  buf.writeView(",\"target\":\"");
  writeJsonEscaped(buf, record.target);
  buf.writeView("\",\"message\":\"");
  writeJsonEscaped(buf, record.message);
  buf.writeView("\"}\n");
  return buf.toView();
}

export class JsonLogSink implements LogSink {
  buffer: ByteBuffer;
  private recordCount: isize;

  constructor(cap: isize = 128) {
    this.buffer = new ByteBuffer(cap if cap > 0 else 128);
    this.recordCount = 0;
  }

  write(record: LogRecord): void {
    this.buffer.writeView(formatJsonLogRecord(record));
    this.recordCount += 1;
  }

  count(): isize {
    return this.recordCount;
  }

  toView(): String {
    return this.buffer.toView();
  }

  clear(): void {
    this.buffer.clear();
    this.recordCount = 0;
  }
}

export class StderrSink implements LogSink {
  constructor() {}

  write(record: LogRecord): void {
    printErrorView(formatLogRecord(record));
  }
}

export class BufferSink implements LogSink {
  records: Vector<LogRecord>;
  buffer: ByteBuffer;

  constructor(cap: isize = 16) {
    this.records = new Vector<LogRecord>(cap if cap > 0 else 16);
    this.buffer = new ByteBuffer(128);
  }

  write(record: LogRecord): void {
    this.records.push(record);
    this.buffer.writeView(formatLogRecord(record));
  }

  count(): isize {
    return this.records.len;
  }

  get(index: isize): LogRecord {
    return this.records.get(index);
  }

  toView(): String {
    return this.buffer.toView();
  }

  clear(): void {
    this.records.clear();
    this.buffer.clear();
  }
}

export class Logger {
  name: String;
  private level: LogLevel;
  private sink: LogSink;

  constructor(name: String, level: LogLevel, sink: LogSink) {
    this.name = name;
    this.level = level;
    this.sink = sink;
  }

  minLevel(): LogLevel {
    return this.level;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  isEnabled(level: LogLevel): bool {
    return (level as i32) >= (this.level as i32);
  }

  log(level: LogLevel, message: String): void {
    if ((level as i32) < (this.level as i32)) return;
    let rec = LogRecord {
      level: level,
      timestampNs: monotonicNowNs() as i64,
      target: this.name,
      message: message,
    };
    this.sink.write(rec);
  }

  trace(message: String): void {
    this.log(LogLevel.Trace, message);
  }

  debug(message: String): void {
    this.log(LogLevel.Debug, message);
  }

  info(message: String): void {
    this.log(LogLevel.Info, message);
  }

  warn(message: String): void {
    this.log(LogLevel.Warn, message);
  }

  error(message: String): void {
    this.log(LogLevel.Error, message);
  }
}
