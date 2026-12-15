// SPDX-License-Identifier: AGPL-3.0-or-later
// Tier-1 Self-Hosted ModelScript Compiler Entry (`msx`):
// Compiled by minimal Tier-0 (`tier0.wasm`), then self-hosts to a fixed point
// with all optimization passes, the `meta language` DSL, multi-file `--cache=<file.qcache>`,
// and per-function incremental WASM codegen (`emitWasmTier1Cached`) included.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_read_file,
  host_write_file,
  sliceEq,
} from "../stage0/arena";
import { setCheckDiagLocale } from "../stage0/checker";
import {
  QUERY_DUR_LOW,
  queryBeginCompute,
  queryCheckMemo,
  queryContentKey,
  queryEndCompute,
  queryExportDot,
  queryGetInputPtr,
  queryHashLo,
  queryLoadSnapshot,
  queryMemoValLen,
  queryMemoValPtr,
  queryMerkleCombine,
  queryNew,
  querySaveSnapshot,
  querySetInput,
} from "../std/incremental/query";
import { AstNode, NK_FN, NK_PROGRAM } from "../stage0/ast";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufNew, bufStr } from "./buf";
import { loadEntryProgramGlr } from "./loader";
import { setPkgTarget } from "./pkg";
import { dceProgram } from "./passes/dce";
import { lowerDeferProgram } from "./passes/lower-to-ir";
import { runFrontendAndOptPasses } from "./pipeline";
import { emitWasmTier1, emitWasmTier1Cached, emitWasmTier1Gc, emitWasmTier1Shared } from "./wasm-emitter";
import { language } from "../dsl/language";

const Q_BUILD_WASM: i32 = 10;
const Q_FILE_FRONTEND: i32 = 14;
const Q_FN_OWNERSHIP: i32 = 15;
const MAX_CLOSURE_FILES: i32 = 64;

@unsafe
function computeFileFrontendDigest(srcPtr: usize, srcLen: i32): i32 {
  let h: i32 = -2128831035;
  let decls: i32 = 0;
  let i: i32 = 0;
  while (i < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    let prevSep: bool = i == 0 || load<u8>(srcPtr + ((i - 1) as usize)) <= 32;
    if (prevSep && i + 2 < srcLen && ch == 102 && load<u8>(srcPtr + ((i + 1) as usize)) == 110 && load<u8>(srcPtr + ((i + 2) as usize)) <= 32) {
      decls += 1;
      h = (h ^ 101 ^ i) * 16777619;
    } else if (prevSep && i + 6 < srcLen && ch == 115 && load<u8>(srcPtr + ((i + 1) as usize)) == 116 && load<u8>(srcPtr + ((i + 2) as usize)) == 114) {
      decls += 1;
      h = (h ^ 202 ^ i) * 16777619;
    } else if (prevSep && i + 5 < srcLen && ch == 99 && load<u8>(srcPtr + ((i + 1) as usize)) == 108 && load<u8>(srcPtr + ((i + 2) as usize)) == 97) {
      decls += 1;
      h = (h ^ 303 ^ i) * 16777619;
    }
    i += 1;
  }
  return (h ^ (decls * 2654435761)) & 2147483647;
}

@unsafe
function hasFlagPrefix(buf: usize, len: i32, patPtr: ptr<u8>, patLen: i32): bool {
  if (len <= patLen) return false;
  for (let i: i32 = 0; i < patLen; i++) {
    if (load<u8>(buf + (i as usize)) != patPtr[i]) return false;
  }
  return true;
}

function isFlagEq(buf: usize, len: i32, patPtr: ptr<u8>, patLen: i32): bool {
  return len == patLen && sliceEq(buf, len, patPtr as usize, patLen);
}

@unsafe
function dirnameLenCli(pathPtr: usize, pathLen: i32): i32 {
  let i: i32 = pathLen - 1;
  while (i >= 0) {
    let ch: i32 = load<u8>(pathPtr + (i as usize)) as i32;
    if (ch == 47 || ch == 92) return i + 1;
    i -= 1;
  }
  return 0;
}

@unsafe
function resolveImportTarget(
  basePtr: usize,
  baseLen: i32,
  relPtr: usize,
  relLen: i32,
  outLenPtr: usize
): usize {
  let dirLen: i32 = dirnameLenCli(basePtr, baseLen);
  let rStart: i32 = 0;
  if (relLen >= 2 && load<u8>(relPtr) == 46 && load<u8>(relPtr + 1) == 47) rStart = 2;
  while (
    rStart + 3 <= relLen &&
    load<u8>(relPtr + (rStart as usize)) == 46 &&
    load<u8>(relPtr + ((rStart + 1) as usize)) == 46 &&
    load<u8>(relPtr + ((rStart + 2) as usize)) == 47
  ) {
    if (dirLen > 0) {
      let k: i32 = dirLen - 2;
      while (k >= 0 && (load<u8>(basePtr + (k as usize)) as i32) != 47) k -= 1;
      dirLen = k >= 0 ? k + 1 : 0;
    }
    rStart += 3;
  }
  let rem: i32 = relLen - rStart;
  let hasExt: bool =
    rem >= 3 &&
    (load<u8>(relPtr + ((relLen - 3) as usize)) as i32) == 46 &&
    (load<u8>(relPtr + ((relLen - 2) as usize)) as i32) == 109 &&
    (load<u8>(relPtr + ((relLen - 1) as usize)) as i32) == 115;
  let total: i32 = dirLen + rem + (hasExt ? 0 : 3);
  let out: usize = alloc(total + 4);
  for (let i: i32 = 0; i < dirLen; i++) store<u8>(out + (i as usize), load<u8>(basePtr + (i as usize)));
  for (let i: i32 = 0; i < rem; i++) store<u8>(out + ((dirLen + i) as usize), load<u8>(relPtr + ((rStart + i) as usize)));
  if (!hasExt) {
    store<u8>(out + ((dirLen + rem) as usize), 46);
    store<u8>(out + ((dirLen + rem + 1) as usize), 109);
    store<u8>(out + ((dirLen + rem + 2) as usize), 115);
  }
  store<i32>(outLenPtr, total);
  return out;
}

@unsafe
function collectImportClosure(
  entryPtr: usize,
  entryLen: i32,
  pPtrs: ptr<usize>,
  pLens: ptr<i32>,
  bPtrs: ptr<usize>,
  bLens: ptr<i32>
): i32 {
  pPtrs[0] = entryPtr;
  pLens[0] = entryLen;
  let count: i32 = 1;
  let curIdx: i32 = 0;
  let outLenTmp: usize = alloc(4);

  while (curIdx < count && count < MAX_CLOSURE_FILES) {
    let fp: usize = pPtrs[curIdx];
    let fl: i32 = pLens[curIdx];
    let sBuf: usize = alloc(524288);
    let sLen: i32 = host_read_file(fp, fl, sBuf, 524288);
    if (sLen < 0) sLen = 0;
    bPtrs[curIdx] = sBuf;
    bLens[curIdx] = sLen;

    // Scan lines for `import ... "<rel>"`
    let i: i32 = 0;
    while (i + 7 < sLen && count < MAX_CLOSURE_FILES) {
      if (
        load<u8>(sBuf + (i as usize)) == 105 &&
        load<u8>(sBuf + ((i + 1) as usize)) == 109 &&
        load<u8>(sBuf + ((i + 2) as usize)) == 112 &&
        load<u8>(sBuf + ((i + 3) as usize)) == 111 &&
        load<u8>(sBuf + ((i + 4) as usize)) == 114 &&
        load<u8>(sBuf + ((i + 5) as usize)) == 116
      ) {
        let prevOk: bool = i == 0 || load<u8>(sBuf + ((i - 1) as usize)) <= 32;
        let nxt: u8 = load<u8>(sBuf + ((i + 6) as usize));
        if (prevOk && (nxt <= 32 || nxt == 123)) {
          let j: i32 = i + 6;
          while (j < sLen && (load<u8>(sBuf + (j as usize)) as i32) != 10 && (load<u8>(sBuf + (j as usize)) as i32) != 34) {
            j += 1;
          }
          if (j < sLen && (load<u8>(sBuf + (j as usize)) as i32) == 34) {
            let rs: i32 = j + 1;
            let re: i32 = rs;
            while (re < sLen && (load<u8>(sBuf + (re as usize)) as i32) != 34 && (load<u8>(sBuf + (re as usize)) as i32) != 10) {
              re += 1;
            }
            if (re < sLen && (load<u8>(sBuf + (re as usize)) as i32) == 34 && re > rs) {
              let candPtr: usize = resolveImportTarget(fp, fl, sBuf + (rs as usize), re - rs, outLenTmp);
              let candLen: i32 = load<i32>(outLenTmp);
              let dup: bool = false;
              for (let k: i32 = 0; k < count; k++) {
                if (sliceEq(pPtrs[k], pLens[k], candPtr, candLen)) { dup = true; break; }
              }
              if (!dup) {
                pPtrs[count] = candPtr;
                pLens[count] = candLen;
                count += 1;
              }
            }
            i = re + 1;
            continue;
          }
        }
      }
      i += 1;
    }
    curIdx += 1;
  }
  return count;
}

@unsafe
export function compileWasmCli(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  // Default output: "out.wasm"
  let outPath: usize = alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 119); store<u8>(outPath + 5, 97);
  store<u8>(outPath + 6, 115); store<u8>(outPath + 7, 109);
  let outLen: i32 = 8;

  let cachePath: usize = alloc(512);
  let cacheLen: i32 = 0;
  let tracePath: usize = alloc(512);
  let traceLen: i32 = 0;
  let printStats: bool = false;
  let sharedMem: bool = false;
  let wasmGc: bool = false;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let emitJsGlue: bool = false;

  let argBuf: usize = alloc(512);
  let ai: i32 = 1;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (hasFlagPrefix(argBuf, al, "--cache=" as ptr<u8>, 8)) {
      cacheLen = al - 8;
      for (let k: i32 = 0; k < cacheLen; k++) {
        store<u8>(cachePath + (k as usize), load<u8>(argBuf + ((k + 8) as usize)));
      }
    } else if (isFlagEq(argBuf, al, "--cache" as ptr<u8>, 7) && ai + 1 < argc) {
      cacheLen = host_arg_get(ai + 1, cachePath, 512);
      ai += 2;
      continue;
    } else if (hasFlagPrefix(argBuf, al, "--trace-queries=" as ptr<u8>, 16)) {
      traceLen = al - 16;
      for (let k: i32 = 0; k < traceLen; k++) {
        store<u8>(tracePath + (k as usize), load<u8>(argBuf + ((k + 16) as usize)));
      }
    } else if (isFlagEq(argBuf, al, "--trace-queries" as ptr<u8>, 15) && ai + 1 < argc) {
      traceLen = host_arg_get(ai + 1, tracePath, 512);
      ai += 2;
      continue;
    } else if (isFlagEq(argBuf, al, "--cache-stats" as ptr<u8>, 13)) {
      printStats = true;
    } else if (isFlagEq(argBuf, al, "--shared-memory" as ptr<u8>, 15)) {
      sharedMem = true;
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
      for (let k: i32 = 0; k < tLen; k++) {
        store<u8>(tBuf + (k as usize), load<u8>(argBuf + ((k + 9) as usize)));
      }
      setPkgTarget(tBuf, tLen);
    } else if (isFlagEq(argBuf, al, "-t" as ptr<u8>, 2) && ai + 1 < argc) {
      let tBuf: usize = alloc(64);
      let tLen: i32 = host_arg_get(ai + 1, tBuf, 64);
      setPkgTarget(tBuf, tLen);
      ai += 2;
      continue;
    }
    ai += 1;
  }

  let db: usize = 0;
  let closureCount: i32 = 0;
  let merkleRoot: i32 = 1;
  let fKeys: ptr<i32> = 0 as ptr<i32>;
  let feHits: i32 = 0;
  let feMisses: i32 = 0;
  if (cacheLen > 0) {
    let pPtrs: ptr<usize> = alloc(MAX_CLOSURE_FILES * 8) as ptr<usize>;
    let pLens: ptr<i32> = alloc(MAX_CLOSURE_FILES * 4) as ptr<i32>;
    let bPtrs: ptr<usize> = alloc(MAX_CLOSURE_FILES * 8) as ptr<usize>;
    let bLens: ptr<i32> = alloc(MAX_CLOSURE_FILES * 4) as ptr<i32>;
    fKeys = alloc(MAX_CLOSURE_FILES * 4) as ptr<i32>;
    closureCount = collectImportClosure(inPath, inLen, pPtrs, pLens, bPtrs, bLens);
    db = queryNew(262144);
    let snapBuf: usize = alloc(524288);
    let snapLen: i32 = host_read_file(cachePath, cacheLen, snapBuf, 524288);
    if (snapLen >= 40) {
      queryLoadSnapshot(db, snapBuf, snapLen);
    }
    for (let k: i32 = 0; k < closureCount; k++) {
      let fk: i32 = queryContentKey(bPtrs[k], bLens[k]);
      fKeys[k] = fk;
      querySetInput(db, fk, bPtrs[k], bLens[k], QUERY_DUR_LOW);
      merkleRoot = queryMerkleCombine(merkleRoot, queryMerkleCombine(fk, bLens[k]));
    }
    if (sharedMem) merkleRoot = queryMerkleCombine(merkleRoot, 7771);
    if (safeMem) merkleRoot = queryMerkleCombine(merkleRoot, 7773);

    let hitIdx: i32 = queryCheckMemo(db, Q_BUILD_WASM, merkleRoot);
    if (hitIdx >= 0) {
      let wrHit: i32 = host_write_file(
        outPath,
        outLen,
        queryMemoValPtr(db, hitIdx),
        queryMemoValLen(db, hitIdx)
      );
      if (wrHit < 0) return 3;
      if (printStats) {
        let sb: usize = bufNew(128);
        bufStr(sb, "cache_hit=1 files=");
        bufI32(sb, closureCount);
        bufStr(sb, " merkle=");
        bufI32(sb, merkleRoot);
        bufByte(sb, 10);
        host_eprint(changetype<Buf>(sb).data as usize, bufLen(sb));
      }
      if (traceLen > 0) {
        let dotBuf: usize = alloc(131072);
        let dLen: i32 = queryExportDot(db, dotBuf, 131072);
        if (dLen > 0) host_write_file(tracePath, traceLen, dotBuf, dLen);
      }
      return 0;
    }

    for (let k: i32 = 0; k < closureCount; k++) {
      let fk: i32 = fKeys[k];
      let feHit: i32 = queryCheckMemo(db, Q_FILE_FRONTEND, fk);
      if (feHit >= 0) {
        feHits += 1;
      } else {
        feMisses += 1;
        let fem: i32 = queryBeginCompute(db, Q_FILE_FRONTEND, fk);
        queryGetInputPtr(db, fk);
        let sumBuf: usize = alloc(8);
        store<i32>(sumBuf, bLens[k]);
        store<i32>(sumBuf + 4, computeFileFrontendDigest(bPtrs[k], bLens[k]));
        queryEndCompute(db, fem, sumBuf, 8);
      }
    }
  }

  let mergedProg: usize = loadEntryProgramGlr(inPath, inLen);
  let passRc: i32 = runFrontendAndOptPasses(mergedProg, strictMem, safeMem, db);
  if (passRc != 0) return passRc;
  lowerDeferProgram(mergedProg);
  dceProgram(mergedProg);

  let wasmLenPtr: usize = alloc(4);
  let hitsPtr: usize = alloc(4);
  let missesPtr: usize = alloc(4);
  let wasmPtr: usize = sharedMem
    ? emitWasmTier1Shared(mergedProg, wasmLenPtr)
    : (wasmGc
      ? emitWasmTier1Gc(mergedProg, wasmLenPtr)
      : (db != 0
        ? emitWasmTier1Cached(mergedProg, wasmLenPtr, db, hitsPtr, missesPtr)
        : emitWasmTier1(mergedProg, wasmLenPtr)));
  let wasmLen: i32 = load<i32>(wasmLenPtr);

  let wr: i32 = host_write_file(outPath, outLen, wasmPtr, wasmLen);
  if (wr < 0) return 3;

  if (emitJsGlue) {
    // Strip ".wasm" suffix if present to form "<base>.mjs" and "<base>.d.ts"
    let baseLen: i32 = outLen;
    if (
      baseLen > 5 &&
      load<u8>(outPath + ((baseLen - 5) as usize)) == 46 &&
      load<u8>(outPath + ((baseLen - 4) as usize)) == 119
    ) {
      baseLen -= 5;
    }
    let mjsPath: usize = alloc(baseLen + 5);
    for (let k: i32 = 0; k < baseLen; k++) store<u8>(mjsPath + (k as usize), load<u8>(outPath + (k as usize)));
    store<u8>(mjsPath + (baseLen as usize), 46);
    store<u8>(mjsPath + ((baseLen + 1) as usize), 109);
    store<u8>(mjsPath + ((baseLen + 2) as usize), 106);
    store<u8>(mjsPath + ((baseLen + 3) as usize), 115);

    let dtsPath: usize = alloc(baseLen + 6);
    for (let k: i32 = 0; k < baseLen; k++) store<u8>(dtsPath + (k as usize), load<u8>(outPath + (k as usize)));
    store<u8>(dtsPath + (baseLen as usize), 46);
    store<u8>(dtsPath + ((baseLen + 1) as usize), 100);
    store<u8>(dtsPath + ((baseLen + 2) as usize), 46);
    store<u8>(dtsPath + ((baseLen + 3) as usize), 116);
    store<u8>(dtsPath + ((baseLen + 4) as usize), 115);

    // Basename of outPath for relative fetch/readFile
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

  if (db != 0 && wasmLen > 0) {
    let m: i32 = queryBeginCompute(db, Q_BUILD_WASM, merkleRoot);
    for (let k: i32 = 0; k < closureCount; k++) {
      queryGetInputPtr(db, fKeys[k]);
      queryCheckMemo(db, Q_FILE_FRONTEND, fKeys[k]);
    }
    queryEndCompute(db, m, wasmPtr, wasmLen);

    let outSnap: usize = alloc(524288);
    let sLen: i32 = querySaveSnapshot(db, outSnap, 524288);
    if (sLen >= 40) {
      host_write_file(cachePath, cacheLen, outSnap, sLen);
    }
    if (printStats) {
      let sb: usize = bufNew(192);
      bufStr(sb, "cache_hit=0 files=");
      bufI32(sb, closureCount);
      bufStr(sb, " fn_hits=");
      bufI32(sb, load<i32>(hitsPtr));
      bufStr(sb, " fn_misses=");
      bufI32(sb, load<i32>(missesPtr));
      bufStr(sb, " fe_hits=");
      bufI32(sb, feHits);
      bufStr(sb, " fe_misses=");
      bufI32(sb, feMisses);
      bufStr(sb, " merkle=");
      bufI32(sb, merkleRoot);
      bufByte(sb, 10);
      host_eprint(changetype<Buf>(sb).data as usize, bufLen(sb));
    }
    if (traceLen > 0) {
      let dotBuf: usize = alloc(131072);
      let dLen: i32 = queryExportDot(db, dotBuf, 131072);
      if (dLen > 0) host_write_file(tracePath, traceLen, dotBuf, dLen);
    }
  }

  return 0;
}
