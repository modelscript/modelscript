// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux x86-64 standalone ELF64 target (zero libc, direct Linux syscalls).
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_read_file,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf, bufByte, bufI32, bufLen, bufNew, bufStr } from "../../src/buf";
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
} from "../../std/incremental/query";
import { emitElf64Dynamic, emitElf64SingleLoad } from "../common/elf";
import {
  addFixup,
  createX64State,
  emitX64Functions,
  emitX64FunctionsCached,
  Fixup,
  newXBuf,
  patchX64CallsAndStrings,
  prepareX64Program,
  prepareX64ProgramMode,
  prepareX64ProgramStrict,
  xByte,
  xLen,
  xPatch32,
  XState,
  xU32,
  xU64,
} from "./codegen";

const Q_BUILD_ELF64: i32 = 13;
const Q_FILE_FRONTEND: i32 = 14;
const MAX_X64_CLOSURE: i32 = 64;

function x64FileFrontendDigest(srcPtr: usize, srcLen: i32): i32 {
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

function x64HasFlagPrefix(buf: usize, len: i32, patPtr: ptr<u8>, patLen: i32): bool {
  if (len <= patLen) return false;
  for (let i: i32 = 0; i < patLen; i++) {
    if (load<u8>(buf + (i as usize)) != patPtr[i]) return false;
  }
  return true;
}

function x64IsFlagEq(buf: usize, len: i32, patPtr: ptr<u8>, patLen: i32): bool {
  return len == patLen && sliceEq(buf, len, patPtr as usize, patLen);
}

function x64DirnameLen(pathPtr: usize, pathLen: i32): i32 {
  let i: i32 = pathLen - 1;
  while (i >= 0) {
    let ch: i32 = load<u8>(pathPtr + (i as usize)) as i32;
    if (ch == 47 || ch == 92) return i + 1;
    i -= 1;
  }
  return 0;
}

function x64ResolveImport(basePtr: usize, baseLen: i32, relPtr: usize, relLen: i32, outLenPtr: usize): usize {
  let dirLen: i32 = x64DirnameLen(basePtr, baseLen);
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

function x64CollectClosure(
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

  while (curIdx < count && count < MAX_X64_CLOSURE) {
    let fp: usize = pPtrs[curIdx];
    let fl: i32 = pLens[curIdx];
    let sBuf: usize = alloc(262144);
    let sLen: i32 = host_read_file(fp, fl, sBuf, 262144);
    if (sLen < 0) sLen = 0;
    bPtrs[curIdx] = sBuf;
    bLens[curIdx] = sLen;

    let i: i32 = 0;
    while (i + 7 < sLen && count < MAX_X64_CLOSURE) {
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
          while (j < sLen && (load<u8>(sBuf + (j as usize)) as i32) != 10 && (load<u8>(sBuf + (j as usize)) as i32) != 34) j += 1;
          if (j < sLen && (load<u8>(sBuf + (j as usize)) as i32) == 34) {
            let rs: i32 = j + 1;
            let re: i32 = rs;
            while (re < sLen && (load<u8>(sBuf + (re as usize)) as i32) != 34 && (load<u8>(sBuf + (re as usize)) as i32) != 10) re += 1;
            if (re < sLen && (load<u8>(sBuf + (re as usize)) as i32) == 34 && re > rs) {
              let candPtr: usize = x64ResolveImport(fp, fl, sBuf + (rs as usize), re - rs, outLenTmp);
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

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 101); store<u8>(outPath + 5, 108); store<u8>(outPath + 6, 102);
  let outLen: i32 = 7;

  let cachePath: usize = alloc(512);
  let cacheLen: i32 = 0;
  let tracePath: usize = alloc(512);
  let traceLen: i32 = 0;
  let printStats: bool = false;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let userland: bool = false;
  let dynamicElf: bool = false;
  let noSsa: bool = false;

  let argBuf: usize = alloc(512);
  let ai: i32 = 1;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (x64HasFlagPrefix(argBuf, al, "--cache=" as ptr<u8>, 8)) {
      cacheLen = al - 8;
      for (let k: i32 = 0; k < cacheLen; k++) {
        store<u8>(cachePath + (k as usize), load<u8>(argBuf + ((k + 8) as usize)));
      }
    } else if (x64IsFlagEq(argBuf, al, "--cache" as ptr<u8>, 7) && ai + 1 < argc) {
      cacheLen = host_arg_get(ai + 1, cachePath, 512);
      ai += 2;
      continue;
    } else if (x64HasFlagPrefix(argBuf, al, "--trace-queries=" as ptr<u8>, 16)) {
      traceLen = al - 16;
      for (let k: i32 = 0; k < traceLen; k++) {
        store<u8>(tracePath + (k as usize), load<u8>(argBuf + ((k + 16) as usize)));
      }
    } else if (x64IsFlagEq(argBuf, al, "--trace-queries" as ptr<u8>, 15) && ai + 1 < argc) {
      traceLen = host_arg_get(ai + 1, tracePath, 512);
      ai += 2;
      continue;
    } else if (x64IsFlagEq(argBuf, al, "--cache-stats" as ptr<u8>, 13)) {
      printStats = true;
    } else if (x64IsFlagEq(argBuf, al, "--strict-memory" as ptr<u8>, 15)) {
      strictMem = true;
    } else if (x64IsFlagEq(argBuf, al, "--safe-memory" as ptr<u8>, 13)) {
      safeMem = true;
      strictMem = true;
    } else if (x64IsFlagEq(argBuf, al, "--strict-memory=sound" as ptr<u8>, 21)) {
      safeMem = true;
      strictMem = true;
    } else if (x64IsFlagEq(argBuf, al, "--userland" as ptr<u8>, 10)) {
      userland = true;
    } else if (x64IsFlagEq(argBuf, al, "--dynamic" as ptr<u8>, 9)) {
      dynamicElf = true;
    } else if (x64IsFlagEq(argBuf, al, "--no-ssa" as ptr<u8>, 8)) {
      noSsa = true;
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
    let pPtrs: ptr<usize> = alloc(MAX_X64_CLOSURE * 8) as ptr<usize>;
    let pLens: ptr<i32> = alloc(MAX_X64_CLOSURE * 4) as ptr<i32>;
    let bPtrs: ptr<usize> = alloc(MAX_X64_CLOSURE * 8) as ptr<usize>;
    let bLens: ptr<i32> = alloc(MAX_X64_CLOSURE * 4) as ptr<i32>;
    fKeys = alloc(MAX_X64_CLOSURE * 4) as ptr<i32>;
    closureCount = x64CollectClosure(inPath, inLen, pPtrs, pLens, bPtrs, bLens);
    db = queryNew(524288);
    let snapBuf: usize = alloc(1048576);
    let snapLen: i32 = host_read_file(cachePath, cacheLen, snapBuf, 1048576);
    if (snapLen >= 40) {
      queryLoadSnapshot(db, snapBuf, snapLen);
    }
    for (let k: i32 = 0; k < closureCount; k++) {
      let fk: i32 = queryContentKey(bPtrs[k], bLens[k]);
      fKeys[k] = fk;
      querySetInput(db, fk, bPtrs[k], bLens[k], QUERY_DUR_LOW);
      merkleRoot = queryMerkleCombine(merkleRoot, queryMerkleCombine(fk, bLens[k]));
    }
    if (safeMem) merkleRoot = queryMerkleCombine(merkleRoot, 7773);
    if (noSsa) merkleRoot = queryMerkleCombine(merkleRoot, 8887);

    let hitIdx: i32 = queryCheckMemo(db, Q_BUILD_ELF64, merkleRoot);
    if (hitIdx >= 0) {
      let wrHit: i32 = host_write_file(outPath, outLen, queryMemoValPtr(db, hitIdx), queryMemoValLen(db, hitIdx));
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
        store<i32>(sumBuf + 4, x64FileFrontendDigest(bPtrs[k], bLens[k]));
        queryEndCompute(db, fem, sumBuf, 8);
      }
    }
  }

  let progPtr: usize = prepareX64ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;
  let b: usize = newXBuf(65536);

  // _start at offset 0 (vaddr 0x401000): save argc/argv; mmap(0, 64MB) -> __elf_bump; call main; exit(eax)
  xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x04); xByte(b, 0x24);
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x05);
  let startArgcPatch: i32 = xLen(b); xU32(b, 0);
  xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0x08);
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x05);
  let startArgvPatch: i32 = xLen(b); xU32(b, 0);

  let startBumpPatch: i32 = 0;
  if (!userland) {
    xByte(b, 0xbf); xU32(b, 0x02000000); // mov edi, 0x02000000 (hint below 2GB, above ELF image)
    xByte(b, 0x48); xByte(b, 0xbe); xU64(b, 0, 2); // movabs rsi, 8GB (0x2_0000_0000; MAP_NORESERVE)
    xByte(b, 0xba); xU32(b, 3); // PROT_READ | PROT_WRITE
    xByte(b, 0x41); xByte(b, 0xba); xU32(b, 0x4022); // MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE
    xByte(b, 0x49); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, -1); // r8 = -1
    xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xc9); // r9 = 0
    xByte(b, 0xb8); xU32(b, 9); // SYS_mmap
    xByte(b, 0x0f); xByte(b, 0x05); // syscall
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x05);
    startBumpPatch = xLen(b); xU32(b, 0);
  }

  xByte(b, 0xe8);
  let startCallPatch: i32 = xLen(b); xU32(b, 0);
  xByte(b, 0x89); xByte(b, 0xc7);
  xByte(b, 0xb8); xU32(b, dynamicElf ? 231 : 60); // SYS_exit_group : SYS_exit
  xByte(b, 0x0f); xByte(b, 0x05);

  let stPtr: usize = createX64State(progPtr, b);
  let st: XState = changetype<XState>(stPtr);
  st.targetMode = userland ? 2 : 1;
  st.noSsa = noSsa ? 1 : 0;
  if (startBumpPatch != 0) {
    st.bumpFixups = addFixup(st.bumpFixups, startBumpPatch, 0);
  }
  st.argcFixups = addFixup(0, startArgcPatch, 0);
  st.argvFixups = addFixup(0, startArgvPatch, 0);

  let hitsPtr: usize = alloc(4);
  let missesPtr: usize = alloc(4);
  let mainWasmIdx: i32 = db != 0
    ? emitX64FunctionsCached(progPtr, st, db, hitsPtr, missesPtr)
    : emitX64Functions(progPtr, st);
  patchX64CallsAndStrings(b, st, startCallPatch, mainWasmIdx);

  while ((xLen(b) & 7) != 0) xByte(b, 0);
  let bumpOff: i32 = xLen(b); xU64(b, 0, 0);
  let argcOff: i32 = xLen(b); xU64(b, 0, 0);
  let argvOff: i32 = xLen(b); xU64(b, 0, 0);
  let codeLen: i32 = xLen(b);
  xPatch32(b, bumpOff, 0x401000 + codeLen);

  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: Fixup = changetype<Fixup>(bf);
    xPatch32(b, fx.patchOffset, bumpOff - (fx.patchOffset + 4));
    bf = fx.next;
  }
  let af1: usize = st.argcFixups;
  while (af1 != 0) {
    let fx: Fixup = changetype<Fixup>(af1);
    xPatch32(b, fx.patchOffset, argcOff - (fx.patchOffset + 4));
    af1 = fx.next;
  }
  let af2: usize = st.argvFixups;
  while (af2 != 0) {
    let fx: Fixup = changetype<Fixup>(af2);
    xPatch32(b, fx.patchOffset, argvOff - (fx.patchOffset + 4));
    af2 = fx.next;
  }

  let memLen: i32 = userland ? (codeLen + 0x100000) : codeLen;
  let elf: usize = dynamicElf
    ? emitElf64Dynamic(b, 0x401000, 0x1000, memLen)
    : emitElf64SingleLoad(b, 2, 0x3e, 0, 0, 0, 0x401000, 0x401000, 0x1000, memLen, 7);
  let elfPtr: usize = changetype<Buf>(elf).data as usize;
  let elfLen: i32 = bufLen(elf);
  let wr: i32 = host_write_file(outPath, outLen, elfPtr, elfLen);
  if (wr < 0) return 3;

  if (db != 0 && elfLen > 0) {
    let m: i32 = queryBeginCompute(db, Q_BUILD_ELF64, merkleRoot);
    for (let k: i32 = 0; k < closureCount; k++) {
      queryGetInputPtr(db, fKeys[k]);
      queryCheckMemo(db, Q_FILE_FRONTEND, fKeys[k]);
    }
    queryEndCompute(db, m, elfPtr, elfLen);

    let outSnap: usize = alloc(1048576);
    let sLen: i32 = querySaveSnapshot(db, outSnap, 1048576);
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
