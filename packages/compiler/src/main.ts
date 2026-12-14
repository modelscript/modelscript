// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_exit,
  host_read_file,
  host_write_file,
  sliceEq,
} from "./arena";
import { AstNode, NK_IMPORT, NK_PROGRAM, appendChild, newNode } from "./ast";
import { checkProgram } from "./checker";
import { elaborateProgram } from "./elaborate";
import { tokenize } from "./lexer";
import { parseProgram } from "./parser";
import { emitWasm } from "./wasm_emitter";

@unmanaged
class LoadedPath {
  ptr: usize;
  len: i32;
  next: usize;
}

let firstLoaded: usize = 0;

function isLoaded(ptr: usize, len: i32): bool {
  let cur = firstLoaded;
  while (cur != 0) {
    let lp = changetype<LoadedPath>(cur);
    if (sliceEq(lp.ptr, lp.len, ptr, len)) return true;
    cur = lp.next;
  }
  return false;
}

function markLoaded(ptr: usize, len: i32): void {
  let lpPtr = alloc(16);
  let lp = changetype<LoadedPath>(lpPtr);
  lp.ptr = ptr;
  lp.len = len;
  lp.next = firstLoaded;
  firstLoaded = lpPtr;
}

function dirnameLen(pathPtr: usize, pathLen: i32): i32 {
  let i = pathLen - 1;
  while (i >= 0) {
    let ch = load<u8>(pathPtr + (i as usize)) as i32;
    if (ch == 47 || ch == 92) return i + 1;
    i -= 1;
  }
  return 0;
}

function joinImportPath(basePtr: usize, baseLen: i32, relPtr: usize, relLen: i32, outLenPtr: usize): usize {
  let dirLen = dirnameLen(basePtr, baseLen);
  let rStart = 0;
  // Strip leading "./"
  if (relLen >= 2 && load<u8>(relPtr) == 46 && load<u8>(relPtr + 1) == 47) {
    rStart = 2;
  }
  let cleanRelLen = relLen - rStart;
  // Append ".ts" (3 bytes)
  let totalLen = dirLen + cleanRelLen + 3;
  let buf = alloc(totalLen + 1);
  let i = 0;
  while (i < dirLen) {
    store<u8>(buf + (i as usize), load<u8>(basePtr + (i as usize)));
    i += 1;
  }
  i = 0;
  while (i < cleanRelLen) {
    store<u8>(buf + ((dirLen + i) as usize), load<u8>(relPtr + ((rStart + i) as usize)));
    i += 1;
  }
  // ".ts"
  store<u8>(buf + ((dirLen + cleanRelLen) as usize), 46);
  store<u8>(buf + ((dirLen + cleanRelLen + 1) as usize), 116);
  store<u8>(buf + ((dirLen + cleanRelLen + 2) as usize), 115);
  store<i32>(outLenPtr, totalLen);
  return buf;
}

function loadModule(pathPtr: usize, pathLen: i32, mergedProg: usize): void {
  if (isLoaded(pathPtr, pathLen)) return;
  markLoaded(pathPtr, pathLen);

  let srcBuf = alloc(262144);
  let srcLen = host_read_file(pathPtr, pathLen, srcBuf, 262144);
  if (srcLen < 0) {
    host_eprint(pathPtr, pathLen);
    host_exit(2);
    return;
  }

  let stream = tokenize(srcBuf, srcLen);
  let progPtr = parseProgram(stream);
  let prog = changetype<AstNode>(progPtr);

  // First pass: load imports depth-first
  let cur = prog.firstChild;
  let lenOut = alloc(4);
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_IMPORT) {
      let impPath = joinImportPath(pathPtr, pathLen, decl.namePtr, decl.nameLen, lenOut);
      let impLen = load<i32>(lenOut);
      loadModule(impPath, impLen, mergedProg);
    }
    cur = decl.next;
  }

  // Second pass: append non-import declarations
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    let nextDecl = decl.next;
    if (decl.kind != NK_IMPORT) {
      decl.next = 0;
      appendChild(mergedProg, cur);
    }
    cur = nextDecl;
  }
}

export function main(): i32 {
  arenaInit(32);
  let argc = host_arg_count();
  if (argc < 1) return 1;

  let inPath = alloc(512);
  let inLen = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  // Default output: "out.wasm"
  let outPath = alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 119); store<u8>(outPath + 5, 97);
  store<u8>(outPath + 6, 115); store<u8>(outPath + 7, 109);
  let outLen = 8;

  if (argc >= 3) {
    let flagBuf = alloc(16);
    let flagLen = host_arg_get(1, flagBuf, 16);
    if (flagLen == 2 && load<u8>(flagBuf) == 45 && load<u8>(flagBuf + 1) == 111) {
      outLen = host_arg_get(2, outPath, 512);
    }
  }

  let mergedProg = newNode(NK_PROGRAM, 1, 1);
  loadModule(inPath, inLen, mergedProg);

  elaborateProgram(mergedProg);
  checkProgram(mergedProg);

  let wasmLenPtr = alloc(4);
  let wasmPtr = emitWasm(mergedProg, wasmLenPtr);
  let wasmLen = load<i32>(wasmLenPtr);

  let wr = host_write_file(outPath, outLen, wasmPtr, wasmLen);
  if (wr < 0) return 3;
  return 0;
}
