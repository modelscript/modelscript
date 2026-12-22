// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 17 tests: @modelscript/std/{io,fs,sys,log} barrels and new APIs.
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  BufferOutputStream,
  BufferedInputStream,
  BufferedOutputStream,
  DataReader,
  DataWriter,
  DescriptorInputStream,
  DescriptorOutputStream,
  InputStream,
  OutputStream,
  SliceInputStream,
  copyStream,
  print,
  printError,
  printErrorView,
  printLine,
  printView,
  readAllToView,
  readExact,
  readToEnd,
  stdin,
  writeAll,
  writeCString,
  writeLine,
} from "@modelscript/std/io";
import {
  Directory,
  DirectoryEntry,
  File,
  Path,
  readFile,
  readFileToStringView,
  writeFile,
} from "@modelscript/std/fs";
import {
  Command,
  ExitStatus,
  Instant,
  Random,
  args,
  argumentCount,
  clearProcessHooks,
  envVars,
  environmentCount,
  exit,
  fillRandomSlice,
  fillSecureBytes,
  getArgument,
  getEnvironment,
  monotonicNowMs,
  monotonicNowNs,
  setProcessHooks,
  unixTimeNanoseconds,
  unixTimeSeconds,
} from "@modelscript/std/sys";
import {
  BufferSink,
  LogLevel,
  LogRecord,
  LogSink,
  Logger,
  StderrSink,
  formatLogRecord,
  logLevelName,
} from "@modelscript/std/log";
import { assertEqual, assertFalse, assertNearF64, assertTrue } from "@modelscript/std/test/assert";

function containsView(list: Vector<String>, target: String): bool {
  for (let i: isize = 0; i < list.len; i += 1) {
    if (list.get(i).equals(target)) return true;
  }
  return false;
}

export function test_io_barrel_and_readline(): i32 {
  arenaInit(16);
  let src = new SliceInputStream("line1\r\nline2\n\nlast");
  let reader = new BufferedInputStream(src, 3);

  let l1 = reader.readLine() catch (e) { return 1; };
  if (l1 == null || !l1.equals("line1")) return 2;

  let l2 = reader.readLine() catch (e) { return 3; };
  if (l2 == null || !l2.equals("line2")) return 4;

  let l3 = reader.readLine() catch (e) { return 5; };
  if (l3 == null || !l3.equals("")) return 6;

  let l4 = reader.readLine() catch (e) { return 7; };
  if (l4 == null || !l4.equals("last")) return 8;

  let eof = reader.readLine() catch (e) { return 9; };
  if (eof != null) return 10;

  let inDesc: DescriptorInputStream = stdin();
  let _inStream: InputStream = inDesc;

  let sinkBuf = new ByteBuffer(16);
  let outStream: OutputStream = new BufferedOutputStream(new BufferOutputStream(sinkBuf), 8);
  writeLine(outStream, "ok") catch (e) { return 11; };
  outStream.flush() catch (e) { return 12; };
  if (assertTrue(sinkBuf.toView().equals("ok\n")) != 0) return 13;

  return 0;
}

export function test_io_data_reader_writer(): i32 {
  arenaInit(16);
  let w = DataWriter.withCapacity(64);
  w.writeU8(0xABu8);
  w.writeU16BE(0x1234 as u16);
  w.writeU16LE(0x1234 as u16);
  w.writeU32BE(0x01020304 as u32);
  w.writeU32LE(0x01020304 as u32);
  w.writeU64BE(0x0102030405060708 as u64);
  w.writeU64LE(0x0102030405060708 as u64);
  w.writeI32BE(-123456789);
  w.writeI32LE(-123456789);
  w.writeI64BE(-9223372036854775807 as i64);
  w.writeI64LE(-9223372036854775807 as i64);
  w.writeF64BE(3.141592653589793);
  w.writeF64LE(-123.456789);
  w.writeView("end!");

  let raw = w.buffer().data;
  // Verify BE byte order for U16BE at offset 1..2: 0x12, 0x34
  unsafe {
    if (assertEqual(raw[1], 0x12u8) != 0) return 1;
    if (assertEqual(raw[2], 0x34u8) != 0) return 2;
  }
  // Verify LE byte order for U16LE at offset 3..4: 0x34, 0x12
  unsafe {
    if (assertEqual(raw[3], 0x34u8) != 0) return 3;
    if (assertEqual(raw[4], 0x12u8) != 0) return 4;
  }
  // Verify BE byte order for U32BE at offset 5..8: 01 02 03 04
  unsafe {
    if (assertEqual(raw[5], 0x01u8) != 0) return 5;
    if (assertEqual(raw[8], 0x04u8) != 0) return 6;
  }
  // Verify LE byte order for U32LE at offset 9..12: 04 03 02 01
  unsafe {
    if (assertEqual(raw[9], 0x04u8) != 0) return 7;
    if (assertEqual(raw[12], 0x01u8) != 0) return 8;
  }

  let r = DataReader.fromBuffer(w.buffer());
  if (assertEqual(r.position(), 0 as isize) != 0) return 9;
  if (assertEqual(r.length(), w.len()) != 0) return 10;

  if (assertEqual(r.readU8() catch 0u8, 0xABu8) != 0) return 11;
  if (assertEqual(r.readU16BE() catch (0 as u16), 0x1234 as u16) != 0) return 12;
  if (assertEqual(r.readU16LE() catch (0 as u16), 0x1234 as u16) != 0) return 13;
  if (assertEqual(r.readU32BE() catch (0 as u32), 0x01020304 as u32) != 0) return 14;
  if (assertEqual(r.readU32LE() catch (0 as u32), 0x01020304 as u32) != 0) return 15;
  if (r.readU64BE() catch (0 as u64) != (0x0102030405060708 as u64)) return 16;
  if (r.readU64LE() catch (0 as u64) != (0x0102030405060708 as u64)) return 17;
  if (assertEqual(r.readI32BE() catch 0, -123456789) != 0) return 18;
  if (assertEqual(r.readI32LE() catch 0, -123456789) != 0) return 19;
  if (r.readI64BE() catch (0 as i64) != (-9223372036854775807 as i64)) return 20;
  if (r.readI64LE() catch (0 as i64) != (-9223372036854775807 as i64)) return 21;
  if (assertNearF64(r.readF64BE() catch 0.0, 3.141592653589793, 1e-12) != 0) return 22;
  if (assertNearF64(r.readF64LE() catch 0.0, -123.456789, 1e-12) != 0) return 23;
  let tail = r.readBytes(4) catch "";
  if (assertTrue(tail.equals("end!")) != 0) return 24;
  if (assertTrue(r.isEof()) != 0) return 25;
  if (assertEqual(r.remaining(), 0 as isize) != 0) return 26;

  let eofKind = 0;
  r.readU16BE() catch (e) { eofKind = e.kind; };
  if (assertEqual(eofKind, ErrorKind.UnexpectedEof as i32) != 0) return 27;

  let oobKind = 0;
  r.seek(r.length() + 1) catch (e) { oobKind = e.kind; };
  if (assertEqual(oobKind, ErrorKind.OutOfBounds as i32) != 0) return 28;

  r.seek(1) catch (e) { return 29; };
  r.skip(2) catch (e) { return 30; };
  if (assertEqual(r.readU16LE() catch (0 as u16), 0x1234 as u16) != 0) return 31;

  return 0;
}

export function test_fs_path_extensions(): i32 {
  arenaInit(16);
  // normalize
  if (assertTrue(Path.normalize("").equals(".")) != 0) return 1;
  if (assertTrue(Path.normalize(".").equals(".")) != 0) return 2;
  if (assertTrue(Path.normalize("/").equals("/")) != 0) return 3;
  if (assertTrue(Path.normalize("///").equals("/")) != 0) return 4;
  if (assertTrue(Path.normalize("a/b/").equals("a/b")) != 0) return 5;
  if (assertTrue(Path.normalize("a//b/./c/../d").equals("a/b/d")) != 0) return 6;
  if (assertTrue(Path.normalize("/a/../b").equals("/b")) != 0) return 7;
  if (assertTrue(Path.normalize("/../a").equals("/a")) != 0) return 8;
  if (assertTrue(Path.normalize("../a/../b").equals("../b")) != 0) return 9;
  if (assertTrue(Path.normalize("a/..").equals(".")) != 0) return 10;
  if (assertTrue(Path.normalize("../../a/b/../c").equals("../../a/c")) != 0) return 11;

  // stem
  if (assertTrue(Path.stem("a/b/c.txt").equals("c")) != 0) return 12;
  if (assertTrue(Path.stem("a/b/c.tar.gz").equals("c.tar")) != 0) return 13;
  if (assertTrue(Path.stem("a/b/c").equals("c")) != 0) return 14;
  if (assertTrue(Path.stem("a/.hidden").equals(".hidden")) != 0) return 15;
  if (assertTrue(Path.stem("a/.hidden.txt").equals(".hidden")) != 0) return 16;
  if (assertTrue(Path.stem("").equals("")) != 0) return 17;

  // withExtension
  if (assertTrue(Path.withExtension("a/b.txt", "rs").equals("a/b.rs")) != 0) return 18;
  if (assertTrue(Path.withExtension("a/b", "rs").equals("a/b.rs")) != 0) return 19;
  if (assertTrue(Path.withExtension("a/b.txt", "").equals("a/b")) != 0) return 20;
  if (assertTrue(Path.withExtension("a/.hidden", "rs").equals("a/.hidden.rs")) != 0) return 21;
  if (assertTrue(Path.withExtension("a/b.txt", ".md").equals("a/b.md")) != 0) return 22;
  if (assertTrue(Path.withExtension("a/", "txt").equals("a/")) != 0) return 23;

  // isRelative
  if (assertTrue(Path.isRelative("a/b")) != 0) return 24;
  if (assertFalse(Path.isRelative("/a/b")) != 0) return 25;

  // split
  let p1 = Path.split("a/b/c");
  if (assertEqual(p1.len, 3 as isize) != 0) return 26;
  if (assertTrue(p1.get(0).equals("a") && p1.get(1).equals("b") && p1.get(2).equals("c")) != 0) return 27;
  let p2 = Path.split("/a//b/");
  if (assertEqual(p2.len, 2 as isize) != 0) return 28;
  if (assertTrue(p2.get(0).equals("a") && p2.get(1).equals("b")) != 0) return 29;
  if (assertEqual(Path.split("").len, 0 as isize) != 0) return 30;
  if (assertEqual(Path.split("/").len, 0 as isize) != 0) return 31;

  return 0;
}

export function test_fs_copy_walk_and_temppath(): i32 {
  arenaInit(16);
  let root: String = "dist/wave17_fs_test";
  if (File.exists(root)) Directory.removeAll(root) catch (e) {};
  Directory.createAll(Path.join(root, "sub/deep")) catch (e) { return 1; };

  let f1 = Path.join(root, "root.txt");
  let f2 = Path.join(root, "sub/mid.txt");
  let f3 = Path.join(root, "sub/deep/leaf.txt");
  let fEmpty = Path.join(root, "empty.txt");
  let fCopy = Path.join(root, "copied.txt");
  let fEmptyCopy = Path.join(root, "empty_copy.txt");

  File.writeAll(f1, "hello world") catch (e) { return 2; };
  File.writeAll(f2, "middle") catch (e) { return 3; };
  File.writeAll(f3, "leaf") catch (e) { return 4; };
  File.writeAll(fEmpty, "") catch (e) { return 5; };

  File.copy(f1, fCopy) catch (e) { return 6; };
  let copied = File.readAll(fCopy) catch "";
  if (assertTrue(copied.equals("hello world")) != 0) return 7;

  File.copy(fEmpty, fEmptyCopy) catch (e) { return 8; };
  let copiedEmpty = File.readAll(fEmptyCopy) catch "x";
  if (assertTrue(copiedEmpty.equals("")) != 0) return 9;

  let missKind = 0;
  File.copy(Path.join(root, "nope.txt"), Path.join(root, "dst.txt")) catch (e) {
    missKind = e.kind;
  };
  if (assertEqual(missKind, ErrorKind.NotFound as i32) != 0) return 10;

  let walked = Directory.walk(root) catch (e) { return 11; };
  if (assertEqual(walked.len, 6 as isize) != 0) return 12;
  if (assertTrue(containsView(walked, f1)) != 0) return 13;
  if (assertTrue(containsView(walked, f2)) != 0) return 14;
  if (assertTrue(containsView(walked, f3)) != 0) return 15;
  if (assertTrue(containsView(walked, fCopy)) != 0) return 16;

  // Verify barrel re-export `readFileToStringView` still works.
  if (assertTrue(readFileToStringView(f1).equals("hello world")) != 0) return 17;

  // tempPath uniqueness and prefix.
  let t1 = File.tempPath("msw17");
  let t2 = File.tempPath("msw17");
  if (assertTrue(t1.len > 0 && t2.len > 0) != 0) return 18;
  if (assertFalse(t1.equals(t2)) != 0) return 19;
  if (assertTrue(Path.fileName(t1).startsWith("msw17-")) != 0) return 20;

  Directory.removeAll(root) catch (e) { return 21; };
  if (assertFalse(File.exists(root)) != 0) return 22;
  return 0;
}

export function test_sys_barrel_args_and_envvars(): i32 {
  arenaInit(16);
  let argv = args();
  if (assertEqual(argv.len, argumentCount() as isize) != 0) return 1;

  let env = envVars();
  if (assertTrue(environmentCount() > 0) != 0) return 2;
  if (assertTrue(env.len > 0) != 0) return 3;
  let pathFromGet = getEnvironment("PATH");
  let pathFromMap = env.get("PATH");
  if (pathFromGet == null || pathFromMap == null) return 4;
  if (assertTrue(pathFromMap.equals(pathFromGet)) != 0) return 5;
  if (assertTrue(env.get("MODELSCRIPT_WAVE17_NONEXISTENT") == null) != 0) return 6;

  let cmd = new Command("echo").arg("hello");
  if (assertEqual(cmd.argCount(), 1 as isize) != 0) return 7;
  let st = ExitStatus { code: 0 };
  if (assertTrue(st.success()) != 0) return 8;

  let rng = Random.fromSeed(12345 as u64);
  if (assertTrue(rng.nextU64() != (0 as u64)) != 0) return 9;
  if (assertTrue(monotonicNowNs() >= (0 as u64)) != 0) return 10;
  if (assertTrue(monotonicNowMs() >= (0 as u64)) != 0) return 11;
  let secs = unixTimeSeconds() catch (0 as i64);
  if (assertTrue(secs > (1600000000 as i64)) != 0) return 12;

  return 0;
}

class CountingSink implements LogSink {
  count: i32;
  lastLevel: LogLevel;

  constructor() {
    this.count = 0;
    this.lastLevel = LogLevel.Trace;
  }

  write(record: LogRecord): void {
    this.count += 1;
    this.lastLevel = record.level;
  }
}

export function test_log_module(): i32 {
  arenaInit(16);
  if (assertEqual(LogLevel.Trace as i32, 0) != 0) return 1;
  if (assertEqual(LogLevel.Debug as i32, 1) != 0) return 2;
  if (assertEqual(LogLevel.Info as i32, 2) != 0) return 3;
  if (assertEqual(LogLevel.Warn as i32, 3) != 0) return 4;
  if (assertEqual(LogLevel.Error as i32, 4) != 0) return 5;

  if (assertTrue(logLevelName(LogLevel.Trace).equals("TRACE")) != 0) return 6;
  if (assertTrue(logLevelName(LogLevel.Debug).equals("DEBUG")) != 0) return 7;
  if (assertTrue(logLevelName(LogLevel.Info).equals("INFO")) != 0) return 8;
  if (assertTrue(logLevelName(LogLevel.Warn).equals("WARN")) != 0) return 9;
  if (assertTrue(logLevelName(LogLevel.Error).equals("ERROR")) != 0) return 10;

  let bufSink = new BufferSink(8);
  let logger = new Logger("app", LogLevel.Info, bufSink);
  if (assertEqual(logger.minLevel() as i32, LogLevel.Info as i32) != 0) return 11;
  if (assertFalse(logger.isEnabled(LogLevel.Debug)) != 0) return 12;
  if (assertTrue(logger.isEnabled(LogLevel.Info)) != 0) return 13;

  logger.trace("ignored trace");
  logger.debug("ignored debug");
  logger.info("started");
  logger.warn("careful");
  logger.error("boom");

  if (assertEqual(bufSink.count(), 3 as isize) != 0) return 14;
  let r0 = bufSink.get(0);
  if (assertEqual(r0.level as i32, LogLevel.Info as i32) != 0) return 15;
  if (assertTrue(r0.target.equals("app")) != 0) return 16;
  if (assertTrue(r0.message.equals("started")) != 0) return 17;
  if (assertTrue(r0.timestampNs >= (0 as i64)) != 0) return 18;

  let expectedText = "[INFO] app: started\n[WARN] app: careful\n[ERROR] app: boom\n";
  if (assertTrue(bufSink.toView().equals(expectedText)) != 0) return 19;

  logger.setLevel(LogLevel.Debug);
  if (assertEqual(logger.minLevel() as i32, LogLevel.Debug as i32) != 0) return 20;
  logger.debug("now visible");
  if (assertEqual(bufSink.count(), 4 as isize) != 0) return 21;

  bufSink.clear();
  if (assertEqual(bufSink.count(), 0 as isize) != 0) return 22;
  if (assertTrue(bufSink.toView().equals("")) != 0) return 23;

  let custom = new CountingSink();
  let logger2 = new Logger("", LogLevel.Warn, custom);
  logger2.info("nope");
  logger2.error("yes");
  if (assertEqual(custom.count, 1) != 0) return 24;
  if (assertEqual(custom.lastLevel as i32, LogLevel.Error as i32) != 0) return 25;

  let recNoTarget = LogRecord {
    level: LogLevel.Warn,
    timestampNs: 0 as i64,
    target: "",
    message: "plain",
  };
  if (assertTrue(formatLogRecord(recNoTarget).equals("[WARN] plain\n")) != 0) return 26;

  let _stderr: LogSink = new StderrSink();
  return 0;
}
