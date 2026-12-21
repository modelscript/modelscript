// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 18 tests: io combinators/lines/seek, fs metadata/rename/truncate/symlink/glob/fromWindows,
// sys osInfo/tempDir/homeDir/cwd/setEnv/unsetEnv/Command.output, and log JsonLogSink.
import { Vector } from "@modelscript/std/coll/vector";
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  BufferOutputStream,
  BufferedInputStream,
  LimitInputStream,
  LinesIter,
  MultiOutputStream,
  OutputStream,
  Seek,
  SliceInputStream,
  TeeInputStream,
  readToEnd,
  writeAll,
} from "@modelscript/std/io";
import {
  Directory,
  File,
  FileMetadata,
  Path,
  glob,
  globMatch,
} from "@modelscript/std/fs";
import { FileKind } from "@modelscript/std/sys/pal/fs";
import {
  Command,
  CommandOutput,
  OsInfo,
  clearProcessHooks,
  clearProcessOutputHook,
  cwd,
  envVars,
  environmentCount,
  getEnvironment,
  homeDir,
  osInfo,
  setEnv,
  setProcessOutputHook,
  tempDir,
  unsetEnv,
} from "@modelscript/std/sys";
import {
  JsonLogSink,
  LogLevel,
  LogRecord,
  LogSink,
  Logger,
  formatJsonLogRecord,
} from "@modelscript/std/log";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function containsView(list: Vector<String>, target: String): bool {
  for (let i: isize = 0; i < list.len; i += 1) {
    if (list.get(i).equals(target)) return true;
  }
  return false;
}

function fakeOutputHook(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  argvCount: i32,
  outStdout: ByteBuffer,
  outStderr: ByteBuffer
): i32 {
  outStdout.writeView("captured:");
  outStdout.writeDecimalI32(argvCount);
  outStderr.writeView("warn-line");
  return 0;
}

export function test_io_seek_lines_and_combinators(): i32 {
  arenaInit(16);

  // LinesIter on BufferedInputStream.
  let src = new SliceInputStream("alpha\r\nbeta\n\ngamma");
  let bufIn = new BufferedInputStream(src, 4);
  let it: LinesIter = bufIn.lines();

  let a = it.next() catch (e) { return 1; };
  if (a == null || !a.equals("alpha")) return 2;
  let b = it.next() catch (e) { return 3; };
  if (b == null || !b.equals("beta")) return 4;
  let c = it.next() catch (e) { return 5; };
  if (c == null || !c.equals("")) return 6;
  let d = it.next() catch (e) { return 7; };
  if (d == null || !d.equals("gamma")) return 8;
  let e = it.next() catch (e) { return 9; };
  if (e != null) return 10;

  // LimitInputStream.
  let limited = new LimitInputStream(new SliceInputStream("hello world"), 5 as i64);
  if (limited.bytesRemaining() != (5 as i64)) return 11;
  let limitedText = readToEnd(limited) catch "";
  if (assertTrue(limitedText.equals("hello")) != 0) return 12;
  if (limited.bytesRemaining() != (0 as i64)) return 13;

  // LimitInputStream with negative limit clamps to 0.
  let zeroLimit = new LimitInputStream(new SliceInputStream("abc"), -3 as i64);
  let zeroText = readToEnd(zeroLimit) catch "x";
  if (assertTrue(zeroText.equals("")) != 0) return 14;

  // TeeInputStream.
  let teeBuf = new ByteBuffer(16);
  let tee = new TeeInputStream(new SliceInputStream("stream-data"), new BufferOutputStream(teeBuf));
  let teeOut = readToEnd(tee) catch "";
  if (assertTrue(teeOut.equals("stream-data")) != 0) return 15;
  if (assertTrue(teeBuf.toView().equals("stream-data")) != 0) return 16;

  // MultiOutputStream.
  let outA = new ByteBuffer(16);
  let outB = new ByteBuffer(16);
  let multi = new MultiOutputStream();
  multi.add(new BufferOutputStream(outA)).add(new BufferOutputStream(outB));
  if (assertEqual(multi.count(), 2 as isize) != 0) return 17;
  let _asOut: OutputStream = multi;
  writeAll(_asOut, "broadcast!") catch (err) { return 18; };
  _asOut.flush() catch (err) { return 19; };
  if (assertTrue(outA.toView().equals("broadcast!")) != 0) return 20;
  if (assertTrue(outB.toView().equals("broadcast!")) != 0) return 21;

  // Verify File implements Seek interface.
  let root: String = "dist/wave18_io_seek_test";
  if (File.exists(root)) Directory.removeAll(root) catch (err) {};
  Directory.createAll(root) catch (err) { return 22; };
  let seekPath = Path.join(root, "seek.txt");
  File.writeAll(seekPath, "abcdef") catch (err) { return 23; };
  let rf = File.open(seekPath) catch (err) { return 24; };
  let seeker: Seek = rf;
  let p1 = seeker.seek(2 as i64, 0) catch (err) { return 25; };
  if (p1 != (2 as i64)) return 26;
  let p2 = seeker.position() catch (err) { return 27; };
  if (p2 != (2 as i64)) return 28;
  let tail = readToEnd(rf) catch "";
  if (assertTrue(tail.equals("cdef")) != 0) return 29;
  let p0 = seeker.rewind() catch (err) { return 30; };
  if (p0 != (0 as i64)) return 31;
  rf.close() catch (err) { return 32; };
  Directory.removeAll(root) catch (err) { return 33; };

  return 0;
}

export function test_fs_metadata_rename_truncate_symlink(): i32 {
  arenaInit(16);
  let root: String = "dist/wave18_fs_test";
  if (File.exists(root)) Directory.removeAll(root) catch (e) {};
  Directory.createAll(root) catch (e) { return 1; };

  let orig = Path.join(root, "orig.txt");
  let moved = Path.join(root, "moved.txt");
  let link = Path.join(root, "link.txt");

  File.writeAll(orig, "0123456789") catch (e) { return 2; };

  // stat on regular file.
  let st: FileMetadata = File.stat(orig) catch (e) { return 3; };
  if (assertEqual(st.kind, FileKind.Regular as i32) != 0) return 4;
  if (st.size != (10 as i64)) return 5;
  if (assertTrue(st.isFile) != 0) return 6;
  if (assertFalse(st.isDirectory) != 0) return 7;
  if (assertFalse(st.isSymlink) != 0) return 8;
  if (assertTrue(st.modifiedNs > (0 as i64)) != 0) return 9;

  // stat on directory.
  let dst = File.stat(root) catch (e) { return 10; };
  if (assertTrue(dst.isDirectory) != 0) return 11;
  if (assertFalse(dst.isFile) != 0) return 12;

  // stat on missing path throws NotFound.
  let missKind = 0;
  File.stat(Path.join(root, "missing.txt")) catch (e) { missKind = e.kind; };
  if (assertEqual(missKind, ErrorKind.NotFound as i32) != 0) return 13;

  // rename.
  File.rename(orig, moved) catch (e) { return 14; };
  if (assertFalse(File.exists(orig)) != 0) return 15;
  if (assertTrue(File.exists(moved)) != 0) return 16;

  // truncate (shrink) via open handle.
  let tf = File.openAppend(moved) catch (e) { return 17; };
  tf.truncate(4 as i64) catch (e) { return 18; };
  tf.close() catch (e) { return 19; };
  let afterShrink = File.readAll(moved) catch "";
  if (assertTrue(afterShrink.equals("0123")) != 0) return 20;

  // truncate (grow / zero-pad).
  let tf2 = File.openAppend(moved) catch (e) { return 21; };
  tf2.truncate(7 as i64) catch (e) { return 22; };
  tf2.close() catch (e) { return 23; };
  let st2 = File.stat(moved) catch (e) { return 24; };
  if (st2.size != (7 as i64)) return 25;

  // symlink + readLink + lstat vs stat.
  File.symlink("moved.txt", link) catch (e) { return 26; };
  let target = File.readLink(link) catch "";
  if (assertTrue(target.equals("moved.txt")) != 0) return 27;

  let lst = File.lstat(link) catch (e) { return 28; };
  if (assertEqual(lst.kind, FileKind.Symlink as i32) != 0) return 29;
  if (assertTrue(lst.isSymlink) != 0) return 30;
  if (assertFalse(lst.isFile) != 0) return 31;

  let fst = File.stat(link) catch (e) { return 32; };
  if (assertTrue(fst.isFile) != 0) return 33;
  if (assertFalse(fst.isSymlink) != 0) return 34;
  if (fst.size != (7 as i64)) return 35;

  // Clean up test directory (including symlink).
  File.remove(link) catch (e) { return 36; };
  Directory.removeAll(root) catch (e) { return 37; };
  if (assertFalse(File.exists(root)) != 0) return 38;

  return 0;
}

export function test_fs_glob_and_from_windows(): i32 {
  arenaInit(16);

  // globMatch: *, ?, **, [abc], [a-z], [!a-z].
  if (assertTrue(globMatch("*.ms", "main.ms")) != 0) return 1;
  if (assertFalse(globMatch("*.ms", "src/main.ms")) != 0) return 2;
  if (assertTrue(globMatch("src/*.ms", "src/main.ms")) != 0) return 3;
  if (assertFalse(globMatch("src/*.ms", "src/sub/main.ms")) != 0) return 4;
  if (assertTrue(globMatch("**/*.ms", "main.ms")) != 0) return 5;
  if (assertTrue(globMatch("**/*.ms", "src/main.ms")) != 0) return 6;
  if (assertTrue(globMatch("**/*.ms", "src/a/b/main.ms")) != 0) return 7;
  if (assertFalse(globMatch("src/**/foo.ms", "src/xfoo.ms")) != 0) return 8;
  if (assertTrue(globMatch("src/**/foo.ms", "src/foo.ms")) != 0) return 9;
  if (assertTrue(globMatch("src/**/foo.ms", "src/a/b/foo.ms")) != 0) return 10;
  if (assertTrue(globMatch("a/**/", "a/")) != 0) return 11;
  if (assertTrue(globMatch("a/**", "a/b/c.txt")) != 0) return 12;
  if (assertTrue(globMatch("f?.txt", "f1.txt")) != 0) return 13;
  if (assertFalse(globMatch("f?.txt", "f12.txt")) != 0) return 14;
  if (assertFalse(globMatch("f?.txt", "f/.txt")) != 0) return 15;
  if (assertTrue(globMatch("file[0-9].txt", "file5.txt")) != 0) return 16;
  if (assertFalse(globMatch("file[0-9].txt", "filea.txt")) != 0) return 17;
  if (assertTrue(globMatch("[abc].ms", "b.ms")) != 0) return 18;
  if (assertFalse(globMatch("[abc].ms", "d.ms")) != 0) return 19;
  if (assertTrue(globMatch("[!0-9].ms", "a.ms")) != 0) return 20;
  if (assertFalse(globMatch("[!0-9].ms", "5.ms")) != 0) return 21;

  // Path.fromWindows.
  if (assertTrue(Path.fromWindows("a\\b\\c.txt").equals("a/b/c.txt")) != 0) return 22;
  if (assertTrue(Path.fromWindows("C:\\Users\\omar\\file.ms").equals("C:/Users/omar/file.ms")) != 0) return 23;
  if (assertTrue(Path.fromWindows("\\\\?\\C:\\dir\\a.ms").equals("C:/dir/a.ms")) != 0) return 24;
  if (assertTrue(Path.fromWindows("\\\\?\\UNC\\srv\\share\\f.ms").equals("//srv/share/f.ms")) != 0) return 25;
  if (assertTrue(Path.fromWindows("already/posix.ms").equals("already/posix.ms")) != 0) return 26;

  // Recursive filesystem glob().
  let root: String = "dist/wave18_fs_test_glob";
  if (File.exists(root)) Directory.removeAll(root) catch (e) {};
  Directory.createAll(Path.join(root, "src/nested")) catch (e) { return 27; };

  let f1 = Path.join(root, "top.ms");
  let f2 = Path.join(root, "src/a.ms");
  let f3 = Path.join(root, "src/nested/b.ms");
  let f4 = Path.join(root, "src/readme.md");

  File.writeAll(f1, "1") catch (e) { return 28; };
  File.writeAll(f2, "2") catch (e) { return 29; };
  File.writeAll(f3, "3") catch (e) { return 30; };
  File.writeAll(f4, "4") catch (e) { return 31; };

  let allMs = glob(root, "**/*.ms") catch (e) { return 32; };
  if (assertEqual(allMs.len, 3 as isize) != 0) return 33;
  if (assertTrue(containsView(allMs, f1) && containsView(allMs, f2) && containsView(allMs, f3)) != 0) return 34;

  let topMs = glob(root, "*.ms") catch (e) { return 35; };
  if (assertEqual(topMs.len, 1 as isize) != 0) return 36;
  if (assertTrue(containsView(topMs, f1)) != 0) return 37;

  let srcMd = glob(root, "src/*.md") catch (e) { return 38; };
  if (assertEqual(srcMd.len, 1 as isize) != 0) return 39;
  if (assertTrue(containsView(srcMd, f4)) != 0) return 40;

  Directory.removeAll(root) catch (e) { return 41; };
  return 0;
}

export function test_sys_os_env_overlay_and_command_output(): i32 {
  arenaInit(16);

  // osInfo.
  let info: OsInfo = osInfo();
  if (assertTrue(info.platform.equals("wasi")) != 0) return 1;
  if (assertTrue(info.arch.equals("wasm32")) != 0) return 2;
  if (assertTrue(info.pathSeparator.equals("/")) != 0) return 3;
  if (assertTrue(info.newline.equals("\n")) != 0) return 4;

  // setEnv / unsetEnv overlay checked by getEnvironment, envVars, environmentCount, tempDir, homeDir, cwd.
  let baseCount = environmentCount();
  let k: String = "MODELSCRIPT_WAVE18_TEST_VAR";
  if (getEnvironment(k) != null) return 5;

  setEnv(k, "value-1");
  let v1 = getEnvironment(k);
  if (v1 == null || !v1.equals("value-1")) return 6;
  let m1 = envVars();
  let mv1 = m1.get(k);
  if (mv1 == null || !mv1.equals("value-1")) return 7;
  if (assertEqual(environmentCount(), baseCount + 1) != 0) return 8;

  // Override existing var.
  setEnv(k, "value-2");
  let v2 = getEnvironment(k);
  if (v2 == null || !v2.equals("value-2")) return 9;
  if (assertEqual(environmentCount(), baseCount + 1) != 0) return 10;

  // Unset removes it from getEnvironment and envVars.
  unsetEnv(k);
  if (getEnvironment(k) != null) return 11;
  if (envVars().contains(k)) return 12;
  if (assertEqual(environmentCount(), baseCount) != 0) return 13;

  // Unset existing host var (PATH) hides it in overlay.
  if (getEnvironment("PATH") == null) return 14;
  unsetEnv("PATH");
  if (getEnvironment("PATH") != null) return 15;
  if (envVars().contains("PATH")) return 16;

  // tempDir / homeDir / cwd respond to overlay.
  setEnv("TMPDIR", "/custom/tmp");
  if (assertTrue(tempDir().equals("/custom/tmp")) != 0) return 17;
  unsetEnv("TMPDIR");
  if (assertTrue(tempDir().equals("/tmp")) != 0) return 18;

  setEnv("HOME", "/custom/home");
  let hd = homeDir();
  if (hd == null || !hd.equals("/custom/home")) return 19;
  unsetEnv("HOME");
  if (homeDir() != null) return 20;

  setEnv("PWD", "/work/dir");
  if (assertTrue(cwd().equals("/work/dir")) != 0) return 21;
  unsetEnv("PWD");
  if (assertTrue(cwd().equals(".")) != 0) return 22;

  // Command.output() returns Unsupported when no hook is configured.
  clearProcessOutputHook();
  let cmd = new Command("echo").arg("hi");
  let unsupKind = 0;
  cmd.output() catch (e) { unsupKind = e.kind; };
  if (assertEqual(unsupKind, ErrorKind.Unsupported as i32) != 0) return 23;

  // Command.output() succeeds with an installed output hook.
  setProcessOutputHook(fakeOutputHook);
  let out: CommandOutput = cmd.output() catch (e) { return 24; };
  if (assertTrue(out.status.success()) != 0) return 25;
  if (assertTrue(out.stdout.equals("captured:2")) != 0) return 26;
  if (assertTrue(out.stderr.equals("warn-line")) != 0) return 27;
  clearProcessHooks();

  return 0;
}

export function test_log_json_sink(): i32 {
  arenaInit(16);

  let sink = new JsonLogSink();
  let _asSink: LogSink = sink;
  let rec = LogRecord {
    level: LogLevel.Warn,
    timestampNs: 12345 as i64,
    target: "net\"io",
    message: "line1\nline2\t\"quoted\"\\end\r\x01",
  };
  let formatted = formatJsonLogRecord(rec);
  let expected = "{\"level\":\"WARN\",\"timestampNs\":12345,\"target\":\"net\\\"io\",\"message\":\"line1\\nline2\\t\\\"quoted\\\"\\\\end\\r\\u0001\"}\n";
  if (assertTrue(formatted.equals(expected)) != 0) return 1;

  _asSink.write(rec);
  if (assertEqual(sink.count(), 1 as isize) != 0) return 2;
  if (assertTrue(sink.toView().equals(expected)) != 0) return 3;

  let logger = new Logger("app", LogLevel.Info, sink);
  logger.debug("skipped");
  logger.error("boom");
  if (assertEqual(sink.count(), 2 as isize) != 0) return 4;
  let all = sink.toView();
  if (assertTrue(all.contains("\"level\":\"ERROR\"")) != 0) return 5;
  if (assertTrue(all.contains("\"target\":\"app\"")) != 0) return 6;
  if (assertTrue(all.contains("\"message\":\"boom\"")) != 0) return 7;

  sink.clear();
  if (assertEqual(sink.count(), 0 as isize) != 0) return 8;
  if (assertTrue(sink.toView().equals("")) != 0) return 9;

  return 0;
}
