// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { Directory, DirectoryEntry, File } from "@modelscript/std/fs/file";
import { Path } from "@modelscript/std/fs/path";
import { readFileToStringView } from "@modelscript/std/fs";
import { ERROR_KIND_NOT_FOUND } from "@modelscript/std/core/error";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { SEEK_START } from "@modelscript/std/sys/pal/wasi-fs";

function view(text: u8*): StringView {
  return StringView.fromCString(text as usize);
}

export function test_file_roundtrip(): i32 {
  arenaInit(16);
  let dir: StringView = view("dist/std_test_dir" as u8*);
  if (File.exists(dir)) try Directory.remove(dir) catch (e) {};
  try Directory.create(dir) catch (e) { return 1; };
  if (assertTrue(Directory.exists(dir)) != 0) return 2;
  let path: StringView = Path.join(dir, view("a.txt" as u8*));
  try File.writeAll(path, view("hello file" as u8*)) catch (e) { return 3; };
  if (assertTrue(File.isFile(path)) != 0) return 4;
  let sz = try File.size(path) catch (-1 as i64);
  if (assertEqual(sz, 10 as i64) != 0) return 5;
  let content = try File.readAll(path) catch (e) { return 6; };
  if (assertTrue(content.equals(view("hello file" as u8*))) != 0) return 7;
  if (assertTrue(readFileToStringView(path).equals(view("hello file" as u8*))) != 0) return 8;

  let append = try File.openAppend(path) catch (e) { return 9; };
  try append.write(" more" as u8*, 5) catch (e) { return 10; };
  try append.close() catch (e) { return 11; };
  let after = try File.readAll(path) catch (e) { return 12; };
  if (assertTrue(after.equals(view("hello file more" as u8*))) != 0) return 13;

  let reader = try File.open(path) catch (e) { return 14; };
  let pos = try reader.seek(6 as i64, SEEK_START) catch (-1 as i64);
  if (assertEqual(pos, 6 as i64) != 0) return 15;
  let probe: u8* = "123456789012345" as u8*;
  let rest = try reader.read(probe, 15) catch -1;
  if (assertEqual(rest, 9) != 0) return 16;
  try reader.close() catch (e) { return 17; };

  try File.remove(path) catch (e) { return 18; };
  if (assertFalse(File.exists(path)) != 0) return 19;
  let missingKind = 0;
  try File.remove(path) catch (e) { missingKind = e.kind; };
  if (assertEqual(missingKind, ERROR_KIND_NOT_FOUND) != 0) return 20;
  try Directory.remove(dir) catch (e) { return 21; };
  return 0;
}

export function test_file_open_missing(): i32 {
  arenaInit(16);
  let kind = 0;
  try File.open(view("dist/definitely-missing.bin" as u8*)) catch (e) {
    kind = e.kind;
  };
  if (assertEqual(kind, ERROR_KIND_NOT_FOUND) != 0) return 1;
  return 0;
}

export function test_paths(): i32 {
  arenaInit(16);
  if (assertTrue(Path.join(view("a" as u8*), view("b" as u8*)).equals(view("a/b" as u8*))) != 0) return 1;
  if (assertTrue(Path.join(view("a/" as u8*), view("b" as u8*)).equals(view("a/b" as u8*))) != 0) return 2;
  if (assertTrue(Path.join(view("a" as u8*), view("/b" as u8*)).equals(view("/b" as u8*))) != 0) return 3;
  if (assertTrue(Path.parent(view("a/b/c.txt" as u8*)).equals(view("a/b" as u8*))) != 0) return 4;
  if (assertTrue(Path.fileName(view("a/b/c.txt" as u8*)).equals(view("c.txt" as u8*))) != 0) return 5;
  if (assertTrue(Path.extension(view("a/b/c.txt" as u8*)).equals(view("txt" as u8*))) != 0) return 6;
  if (assertEqual(Path.extension(view("a/.hidden" as u8*)).len, 0) != 0) return 7;
  if (assertTrue(Path.isAbsolute(view("/x" as u8*))) != 0) return 8;
  return 0;
}

export function test_read_directory_and_mkdir_all(): i32 {
  arenaInit(16);
  let nested: StringView = view("dist/std_dir_a/sub" as u8*);
  let root: StringView = view("dist/std_dir_a" as u8*);
  try Directory.createAll(nested) catch (e) { return 1; };
  if (assertTrue(Directory.exists(nested)) != 0) return 2;
  let f1: StringView = Path.join(root, view("alpha.txt" as u8*));
  try File.writeAll(f1, view("hi" as u8*)) catch (e) { return 3; };

  let entries = try Directory.read(root) catch (e) { return 4; };
  if (assertEqual(entries.len, 2 as isize) != 0) return 5;
  if (assertTrue(entries.get(0).name.equals(view("alpha.txt" as u8*))) != 0) return 6;
  if (assertFalse(entries.get(0).isDirectory) != 0) return 7;
  if (assertTrue(entries.get(1).name.equals(view("sub" as u8*))) != 0) return 8;
  if (assertTrue(entries.get(1).isDirectory) != 0) return 9;

  try Directory.removeAll(root) catch (e) { return 10; };
  if (assertFalse(File.exists(root)) != 0) return 11;
  return 0;
}

export function test_file_and_directory_static_and_raii(): i32 {
  arenaInit(16);
  let dir = view("dist/std_static_dir" as u8*);
  if (Directory.exists(dir)) try Directory.removeAll(dir) catch (e) {};
  try Directory.createAll(dir) catch (e) { return 1; };
  if (assertTrue(Directory.exists(dir)) != 0) return 2;

  let path = Path.join(dir, view("raii.txt" as u8*));
  if (assertTrue(Path.fileName(path).equals(view("raii.txt" as u8*))) != 0) return 13;
  if (assertTrue(Path.extension(path).equals(view("txt" as u8*))) != 0) return 14;
  {
    let f = try File.create(path) catch (e) { return 3; };
    try f.write("raii ok" as u8*, 7) catch (e) { return 4; };
  }
  if (assertTrue(File.exists(path)) != 0) return 5;
  if (assertTrue(File.isFile(path)) != 0) return 6;
  let sz = try File.size(path) catch (-1 as i64);
  if (assertEqual(sz, 7 as i64) != 0) return 7;
  let got = try File.readAll(path) catch view("" as u8*);
  if (assertTrue(got.equals(view("raii ok" as u8*))) != 0) return 8;

  try File.remove(path) catch (e) { return 9; };
  if (assertFalse(File.exists(path)) != 0) return 10;
  try Directory.remove(dir) catch (e) { return 11; };
  if (assertFalse(Directory.exists(dir)) != 0) return 12;
  return 0;
}
