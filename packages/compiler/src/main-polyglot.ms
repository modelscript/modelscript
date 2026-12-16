// SPDX-License-Identifier: AGPL-3.0-or-later
// Tier-1 Polyglot ModelScript Compiler CLI Entry (`msx-polyglot.wasm`):
// Supports static `import` of `.mo`, `.sysml`, `.kerml`, `.raw`, `.dyr`, `.pscx` files.

import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_write_file,
  sliceEq,
} from "../stage0/arena";
import { AstNode, NK_FN } from "../stage0/ast";
import { checkErrorCount, setCheckDiagLocale } from "../stage0/checker";
import { Buf, bufByte, bufBytes, bufNew, bufStr } from "./buf";
import { loadEntryProgramGlr } from "./loader";
import { setPkgTarget } from "./pkg";
import { expandPolyglotImports } from "./polyglot-dispatch";
import { dceProgram } from "./passes/dce";
import { lowerDeferProgram } from "./passes/lower-to-ir";
import { runFrontendAndOptPasses } from "./pipeline";
import { emitWasmTier1, emitWasmTier1Gc, emitWasmTier1WithOptions } from "./wasm-emitter";

@unsafe
fn hasFlagPrefix(buf: usize, len: i32, patPtr: ptr<u8>, patLen: i32): bool {
  if (len <= patLen) return false;
  for (let i: i32 = 0; i < patLen; i += 1) {
    if (load<u8>(buf + (i as usize)) != patPtr[i]) return false;
  }
  return true;
}

fn isFlagEq(buf: usize, len: i32, patPtr: ptr<u8>, patLen: i32): bool {
  return len == patLen && sliceEq(buf, len, patPtr as usize, patLen);
}

@unsafe
fn parseIntFlag(buf: usize, start: i32, len: i32): i32 {
  let i: i32 = start;
  let val: i32 = 0;
  if (
    i + 2 <= len &&
    load<u8>(buf + (i as usize)) == 48 &&
    (load<u8>(buf + ((i + 1) as usize)) == 120 || load<u8>(buf + ((i + 1) as usize)) == 88)
  ) {
    i += 2;
    while (i < len) {
      let c: i32 = load<u8>(buf + (i as usize)) as i32;
      let d: i32 = -1;
      if (c >= 48 && c <= 57) d = c - 48;
      else if (c >= 97 && c <= 102) d = 10 + (c - 97);
      else if (c >= 65 && c <= 70) d = 10 + (c - 65);
      else break;
      val = (val << 4) | d;
      i += 1;
    }
    return val;
  }
  while (i < len) {
    let c: i32 = load<u8>(buf + (i as usize)) as i32;
    if (c >= 48 && c <= 57) {
      val = val * 10 + (c - 48);
      i += 1;
    } else break;
  }
  return val;
}

@unsafe
export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) {
    host_eprint("Usage: msx-polyglot <file.ms> [-o out.wasm] [--lib|--no-start] [--wasm-gc] [--strict-memory] [--safe-memory] [--emit-js-glue]\n" as usize, 126);
    return 1;
  }

  let inPath: usize = alloc(512);
  let inLen: i32 = 0;

  // Default output: "out.wasm"
  let outPath: usize = alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 119); store<u8>(outPath + 5, 97);
  store<u8>(outPath + 6, 115); store<u8>(outPath + 7, 109);
  let outLen: i32 = 8;

  let sharedMem: bool = false;
  let importMem: bool = false;
  let libMode: bool = false;
  let customHeapBase: i32 = 0;
  let wasmGc: bool = false;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let emitJsGlue: bool = false;

  let argBuf: usize = alloc(512);
  let ai: i32 = 0;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al <= 0) {
      ai += 1;
      continue;
    }
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (isFlagEq(argBuf, al, "--shared-memory" as ptr<u8>, 15)) {
      sharedMem = true;
    } else if (isFlagEq(argBuf, al, "--import-memory" as ptr<u8>, 15)) {
      importMem = true;
    } else if (isFlagEq(argBuf, al, "--lib" as ptr<u8>, 5) || isFlagEq(argBuf, al, "--no-start" as ptr<u8>, 10)) {
      libMode = true;
    } else if (hasFlagPrefix(argBuf, al, "--heap-base=" as ptr<u8>, 12)) {
      customHeapBase = parseIntFlag(argBuf, 12, al);
    } else if (isFlagEq(argBuf, al, "--wasm-gc" as ptr<u8>, 9)) {
      wasmGc = true;
    } else if (isFlagEq(argBuf, al, "--strict-memory" as ptr<u8>, 15)) {
      strictMem = true;
    } else if (isFlagEq(argBuf, al, "--safe-memory" as ptr<u8>, 13)) {
      safeMem = true;
      strictMem = true;
    } else if (isFlagEq(argBuf, al, "--strict-memory=sound" as ptr<u8>, 21)) {
      safeMem = true;
      strictMem = true;
    } else if (isFlagEq(argBuf, al, "--emit-js-glue" as ptr<u8>, 14)) {
      emitJsGlue = true;
    } else if (isFlagEq(argBuf, al, "--diag-lang=ar" as ptr<u8>, 14)) {
      setCheckDiagLocale(1);
    } else if (hasFlagPrefix(argBuf, al, "--target=" as ptr<u8>, 9)) {
      let tLen: i32 = al - 9;
      let tBuf: usize = alloc(tLen + 1);
      for (let k: i32 = 0; k < tLen; k += 1) {
        store<u8>(tBuf + (k as usize), load<u8>(argBuf + ((k + 9) as usize)));
      }
      setPkgTarget(tBuf, tLen);
    } else if (isFlagEq(argBuf, al, "-t" as ptr<u8>, 2) && ai + 1 < argc) {
      let tBuf: usize = alloc(64);
      let tLen: i32 = host_arg_get(ai + 1, tBuf, 64);
      setPkgTarget(tBuf, tLen);
      ai += 2;
      continue;
    } else if (load<u8>(argBuf) != 45 && inLen == 0) {
      inLen = al;
      for (let k: i32 = 0; k < al; k += 1) {
        store<u8>(inPath + (k as usize), load<u8>(argBuf + (k as usize)));
      }
    }
    ai += 1;
  }

  if (inLen <= 0) {
    host_eprint("msx-polyglot: missing input file\n" as usize, 33);
    return 1;
  }

  let mergedProg: usize = loadEntryProgramGlr(inPath, inLen);
  if (expandPolyglotImports(mergedProg) != 0) {
    return 1;
  }
  let passRc: i32 = runFrontendAndOptPasses(mergedProg, strictMem, safeMem, 0);
  let errCnt: i32 = checkErrorCount();
  if (passRc != 0 || errCnt > 0) {
    return passRc != 0 ? passRc : 1;
  }
  lowerDeferProgram(mergedProg);
  dceProgram(mergedProg);

  let wasmLenPtr: usize = alloc(4);
  let hitsPtr: usize = alloc(4);
  let missesPtr: usize = alloc(4);
  let memFlags: i32 = (sharedMem ? 1 : 0) | (importMem ? 2 : 0) | (libMode ? 4 : 0);
  let wasmPtr: usize = (memFlags != 0 || customHeapBase != 0)
    ? emitWasmTier1WithOptions(mergedProg, wasmLenPtr, 0, hitsPtr, missesPtr, memFlags, wasmGc ? 1 : 0, customHeapBase)
    : (wasmGc
      ? emitWasmTier1Gc(mergedProg, wasmLenPtr)
      : emitWasmTier1(mergedProg, wasmLenPtr));
  let wasmLen: i32 = load<i32>(wasmLenPtr);

  let wr: i32 = host_write_file(outPath, outLen, wasmPtr, wasmLen);
  if (wr < 0) return 3;

  if (emitJsGlue) {
    let baseLen: i32 = outLen;
    if (
      baseLen > 5 &&
      load<u8>(outPath + ((baseLen - 5) as usize)) == 46 &&
      load<u8>(outPath + ((baseLen - 4) as usize)) == 119
    ) {
      baseLen -= 5;
    }
    let mjsPath: usize = alloc(baseLen + 5);
    for (let k: i32 = 0; k < baseLen; k += 1) store<u8>(mjsPath + (k as usize), load<u8>(outPath + (k as usize)));
    store<u8>(mjsPath + (baseLen as usize), 46);
    store<u8>(mjsPath + ((baseLen + 1) as usize), 109);
    store<u8>(mjsPath + ((baseLen + 2) as usize), 106);
    store<u8>(mjsPath + ((baseLen + 3) as usize), 115);

    let dtsPath: usize = alloc(baseLen + 6);
    for (let k: i32 = 0; k < baseLen; k += 1) store<u8>(dtsPath + (k as usize), load<u8>(outPath + (k as usize)));
    store<u8>(dtsPath + (baseLen as usize), 46);
    store<u8>(dtsPath + ((baseLen + 1) as usize), 100);
    store<u8>(dtsPath + ((baseLen + 2) as usize), 46);
    store<u8>(dtsPath + ((baseLen + 3) as usize), 116);
    store<u8>(dtsPath + ((baseLen + 4) as usize), 115);

    let slashPos: i32 = outLen - 1;
    while (slashPos >= 0 && load<u8>(outPath + (slashPos as usize)) != 47 && load<u8>(outPath + (slashPos as usize)) != 92) {
      slashPos -= 1;
    }
    let wasmBasePtr: usize = outPath + ((slashPos + 1) as usize);
    let wasmBaseLen: i32 = outLen - (slashPos + 1);

    let jsb: usize = bufNew(2048);
    bufStr(jsb, "// Generated by ModelScript (--emit-js-glue)\n");
    bufStr(jsb, "let mem = null;\nconst dec = new TextDecoder();\n");
    bufStr(jsb, "const env = {\n  host_print: (p, l) => process.stdout.write(dec.decode(new Uint8Array(mem.buffer, p >>> 0, l >>> 0))),\n");
    bufStr(jsb, "  host_eprint: (p, l) => process.stderr.write(dec.decode(new Uint8Array(mem.buffer, p >>> 0, l >>> 0))),\n");
    bufStr(jsb, "  host_read_file: () => -1, host_write_file: () => -1, host_arg_count: () => 0, host_arg_get: () => -1,\n");
    bufStr(jsb, "  host_exit: () => {}, host_thread_id: () => 0, host_thread_spawn: () => -1, host_http_post: () => -1,\n");
    bufStr(jsb, "  dom_query: () => 0, dom_create_elem: () => 0, dom_create_text: () => 0, dom_set_attr() {}, dom_append() {}, dom_on() {},\n  abort: () => { throw new Error('WASM abort'); },\n};\n");
    bufStr(jsb, "const wasmUrl = new URL('./");
    bufBytes(jsb, wasmBasePtr as ptr<u8>, wasmBaseLen);
    bufStr(jsb, "', import.meta.url);\n");
    bufStr(jsb, "const bytes = typeof process !== 'undefined' && process.versions?.node ? (await import('node:fs')).readFileSync(wasmUrl) : await (await fetch(wasmUrl)).arrayBuffer();\n");
    bufStr(jsb, "const { instance } = await WebAssembly.instantiate(bytes, { env });\nmem = instance.exports.memory;\n");

    let dtsb: usize = bufNew(1024);
    bufStr(dtsb, "// Generated by ModelScript (--emit-js-glue)\n");

    let curDecl: usize = changetype<AstNode>(mergedProg).firstChild;
    while (curDecl != 0) {
      let dn: AstNode = changetype<AstNode>(curDecl);
      if (dn.kind == NK_FN && (dn.op & 1) != 0 && dn.nameLen > 0) {
        bufStr(jsb, "export const ");
        bufBytes(jsb, dn.namePtr as ptr<u8>, dn.nameLen);
        bufStr(jsb, " = (...args) => instance.exports.");
        bufBytes(jsb, dn.namePtr as ptr<u8>, dn.nameLen);
        bufStr(jsb, "(...args);\n");

        bufStr(dtsb, "export function ");
        bufBytes(dtsb, dn.namePtr as ptr<u8>, dn.nameLen);
        bufStr(dtsb, "(...args: number[]): number;\n");
      }
      curDecl = dn.next;
    }
    bufStr(jsb, "export default instance.exports;\n");
    host_write_file(mjsPath, baseLen + 4, changetype<Buf>(jsb).data as usize, bufLen(jsb));
    host_write_file(dtsPath, baseLen + 5, changetype<Buf>(dtsb).data as usize, bufLen(dtsb));
  }

  return 0;
}
