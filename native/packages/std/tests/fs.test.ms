// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { Directory, DirectoryEntry, File } from "@modelscript/std/fs/file";
import { Path } from "@modelscript/std/fs/path";
import { readFileToStringView } from "@modelscript/std/fs";
import { ErrorKind } from "@modelscript/std/core/error";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { SeekWhence } from "@modelscript/std/sys/pal/wasi-fs";

export function test_file_roundtrip(): i32 {
  arenaInit(16);
  let dir: StringView = "dist/std_test_dir";
  if (File.exists(dir)) Directory.remove(dir) catch (e) {};
  Directory.create(dir) catch (e) { return 1; };
  if (assertTrue(Directory.exists(dir)) != 0) return 2;
  let path: StringView = Path.join(dir, "a.txt");
  File.writeAll(path, "hello file") catch (e) { return 3; };
  if (assertTrue(File.isFile(path)) != 0) return 4;
  let sz = File.size(path) catch (-1 as i64);
  if (assertEqual(sz, 10 as i64) != 0) return 5;
  let content = File.readAll(path) catch (e) { return 6; };
  if (assertTrue(content.equals("hello file")) != 0) return 7;
  if (assertTrue(readFileToStringView(path).equals("hello file")) != 0) return 8;

  let append = File.openAppend(path) catch (e) { return 9; };
  append.write(" more" as u8*, 5) catch (e) { return 10; };
  append.close() catch (e) { return 11; };
  let after = File.readAll(path) catch (e) { return 12; };
  if (assertTrue(after.equals("hello file more")) != 0) return 13;

  let reader = File.open(path) catch (e) { return 14; };
  let pos = reader.seek(6 as i64, SeekWhence.Start) catch (-1 as i64);
  if (assertEqual(pos, 6 as i64) != 0) return 15;
  let probe: u8* = alloc(16) as u8*;
  let rest = reader.read(probe, 15) catch -1;
  if (assertEqual(rest, 9) != 0) return 16;
  reader.close() catch (e) { return 17; };

  File.remove(path) catch (e) { return 18; };
  if (assertFalse(File.exists(path)) != 0) return 19;
  let missingKind = 0;
  File.remove(path) catch (e) { missingKind = e.kind; };
  if (assertEqual(missingKind, ErrorKind.NotFound as i32) != 0) return 20;
  Directory.remove(dir) catch (e) { return 21; };
  return 0;
}

export function test_file_open_missing(): i32 {
  arenaInit(16);
  let kind = 0;
  File.open("dist/definitely-missing.bin") catch (e) {
    kind = e.kind;
  };
  if (assertEqual(kind, ErrorKind.NotFound as i32) != 0) return 1;
  return 0;
}

export function test_paths(): i32 {
  arenaInit(16);
  if (assertTrue(Path.join("a", "b").equals("a/b")) != 0) return 1;
  if (assertTrue(Path.join("a/", "b").equals("a/b")) != 0) return 2;
  if (assertTrue(Path.join("a", "/b").equals("/b")) != 0) return 3;
  if (assertTrue(Path.parent("a/b/c.txt").equals("a/b")) != 0) return 4;
  if (assertTrue(Path.fileName("a/b/c.txt").equals("c.txt")) != 0) return 5;
  if (assertTrue(Path.extension("a/b/c.txt").equals("txt")) != 0) return 6;
  if (assertEqual(Path.extension("a/.hidden").len, 0) != 0) return 7;
  if (assertTrue(Path.isAbsolute("/x")) != 0) return 8;
  return 0;
}

export function test_read_directory_and_mkdir_all(): i32 {
  arenaInit(16);
  let nested: StringView = "dist/std_dir_a/sub";
  let root: StringView = "dist/std_dir_a";
  Directory.createAll(nested) catch (e) { return 1; };
  if (assertTrue(Directory.exists(nested)) != 0) return 2;
  let f1: StringView = Path.join(root, "alpha.txt");
  File.writeAll(f1, "hi") catch (e) { return 3; };

  let entries = Directory.read(root) catch (e) { return 4; };
  if (assertEqual(entries.len, 2 as isize) != 0) return 5;
  if (assertTrue(entries.get(0).name.equals("alpha.txt")) != 0) return 6;
  if (assertFalse(entries.get(0).isDirectory) != 0) return 7;
  if (assertTrue(entries.get(1).name.equals("sub")) != 0) return 8;
  if (assertTrue(entries.get(1).isDirectory) != 0) return 9;

  Directory.removeAll(root) catch (e) { return 10; };
  if (assertFalse(File.exists(root)) != 0) return 11;
  return 0;
}

export function test_file_and_directory_static_and_raii(): i32 {
  arenaInit(16);
  let dir: StringView = "dist/std_static_dir";
  if (Directory.exists(dir)) Directory.removeAll(dir) catch (e) {};
  Directory.createAll(dir) catch (e) { return 1; };
  if (assertTrue(Directory.exists(dir)) != 0) return 2;

  let path = Path.join(dir, "raii.txt");
  if (assertTrue(Path.fileName(path).equals("raii.txt")) != 0) return 13;
  if (assertTrue(Path.extension(path).equals("txt")) != 0) return 14;
  {
    let f = File.create(path) catch (e) { return 3; };
    f.write("raii ok" as u8*, 7) catch (e) { return 4; };
  }
  if (assertTrue(File.exists(path)) != 0) return 5;
  if (assertTrue(File.isFile(path)) != 0) return 6;
  let sz = File.size(path) catch (-1 as i64);
  if (assertEqual(sz, 7 as i64) != 0) return 7;
  let got = File.readAll(path) catch "";
  if (assertTrue(got.equals("raii ok")) != 0) return 8;

  File.remove(path) catch (e) { return 9; };
  if (assertFalse(File.exists(path)) != 0) return 10;
  Directory.remove(dir) catch (e) { return 11; };
  if (assertFalse(Directory.exists(dir)) != 0) return 12;
  return 0;
}
