// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc run <file.ms> [--wasm] [-- args...]` — compile and execute immediately,
// forwarding command-line arguments and returning the exact child exit code.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { readFile, readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ensureDirRecursive, formatHash64Hex, hashMixBytes } from "../module/query-driver";

@external("env", "ms_posix_spawn")
declare function msPosixSpawn(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argc: i32
): i32;

@external("env", "ms_posix_waitpid")
declare function msPosixWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_self_exe")
declare function msPosixSelfExe(outPtr: usize, outCap: i32): i32;

const RUN_MAX_ARGS: i32 = 128;
const RUN_MAX_CPP_HEADERS: i32 = 32;

function cloneRunStr(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  unsafe {
    let buf = alloc((s.len + 1) as usize) as u8*;
    copyBytes(buf as usize, s.data as usize, s.len as usize);
    buf[s.len] = 0u8;
    return String.fromBytes(buf, s.len);
  }
}

function readRunArg(idx: i32): String {
  let buf = alloc(512);
  let n = getArgument(idx, buf, 512);
  return String.new(buf, n);
}

function pushRunArg(argvBuf: u32*, argc: i32, s: String): i32 {
  if (argc >= RUN_MAX_ARGS) return argc;
  unsafe {
    argvBuf[argc * 2] = (s.data as usize) as u32;
    argvBuf[argc * 2 + 1] = s.len as u32;
  }
  return argc + 1;
}

function spawnInheritWait(exe: String, argvBuf: u32*, argc: i32): i32 {
  unsafe {
    let pid = msPosixSpawn(exe.data as usize, exe.len as i32, argvBuf as usize, argc);
    if (pid < 0) return -1;
    let statusSlot = alloc(4) as i32*;
    statusSlot[0] = 0;
    while (true) {
      let r = msPosixWaitpid(pid, statusSlot as usize);
      if (r == -4) continue; // EINTR
      if (r < 0) return -1;
      break;
    }
    return statusSlot[0];
  }
}

function printRunErr(msg: String): void {
  if (msg.len > 0) printError(msg.data as usize, msg.len as usize);
}

function resolveSelfExePath(): String {
  let buf = alloc(4096);
  let n = 0;
  unsafe {
    n = msPosixSelfExe(buf, 4095);
    if (n <= 0) return String.new(0, -1);
    (buf as u8*)[n] = 0u8;
  }
  return String.new(buf, n as isize);
}

function makeRunArtifactPath(inPath: String, ext: String): String {
  let h = hashMixBytes(0xcbf29ce484222325 as u64, inPath.data as usize, inPath.len as i32);
  let hex = formatHash64Hex(h);
  let b = new ByteBuffer(64);
  b.writeString(".msc-cache/run/bin_" as u8*);
  b.writeView(hex);
  b.writeView(ext);
  return cloneRunStr(b.toView());
}

function chmodExec(binPath: String): i32 {
  unsafe {
    let argv = alloc((4 * 8) as usize) as u32*;
    let n = 0;
    n = pushRunArg(argv, n, "chmod");
    n = pushRunArg(argv, n, "+x");
    n = pushRunArg(argv, n, binPath);
    return spawnInheritWait("chmod", argv, n);
  }
}

function fnv1a64BytesRun(data: u8*, len: isize): u64 {
  let h: u64 = 0xcbf29ce484222325 as u64;
  let prime: u64 = 0x100000001b3 as u64;
  if ((data as usize) == 0 || len <= 0) return h;
  for (let i: isize = 0; i < len; i += 1) {
    unsafe {
      let b = (data[i] as u64) & (0xff as u64);
      h = (h ^ b) * prime;
    }
  }
  return h;
}

function trimRunTail(s: String): String {
  let end = s.len;
  while (end > 0) {
    unsafe {
      let ch = s.data[end - 1] as i32;
      if (ch == '\n' || ch == '\r' || ch == ' ' || ch == '\t') {
        end -= 1;
      } else {
        break;
      }
    }
  }
  return s.slice(0, end);
}

function runFileExists(path: String, probeBuf: usize): bool {
  if (!path.isValid() || path.len <= 0) return false;
  let probe = readFile(path.data as usize, path.len, probeBuf, 16);
  return probe >= 0 || probe == -2;
}

function joinRunStr2(a: String, b: String): String {
  let cap = a.len + b.len + 1;
  if (cap < 16) cap = 16;
  let buf = new ByteBuffer(cap as usize);
  buf.writeView(a);
  buf.writeView(b);
  return cloneRunStr(buf.toView());
}

function joinRunStr3(a: String, b: String, c: String): String {
  let cap = a.len + b.len + c.len + 1;
  if (cap < 16) cap = 16;
  let buf = new ByteBuffer(cap as usize);
  buf.writeView(a);
  buf.writeView(b);
  buf.writeView(c);
  return cloneRunStr(buf.toView());
}

function isIdentCharRun(ch: i32): bool {
  if (ch >= 'a' && ch <= 'z') return true;
  if (ch >= 'A' && ch <= 'Z') return true;
  if (ch >= '0' && ch <= '9') return true;
  return ch == '_';
}

function hasRunStrInList(listBuf: u32*, count: i32, needle: String): bool {
  for (let i = 0; i < count; i += 1) {
    unsafe {
      let ptr = listBuf[i * 2] as usize;
      let len = listBuf[i * 2 + 1] as isize;
      let existing = String.new(ptr, len);
      if (existing.equals(needle)) return true;
    }
  }
  return false;
}

function pushRunStrToList(listBuf: u32*, count: i32, maxCount: i32, item: String): i32 {
  if (count >= maxCount || !item.isValid() || item.len <= 0) return count;
  if (hasRunStrInList(listBuf, count, item)) return count;
  let owned = cloneRunStr(item);
  unsafe {
    listBuf[count * 2] = (owned.data as usize) as u32;
    listBuf[count * 2 + 1] = owned.len as u32;
  }
  return count + 1;
}

// Scans `src` for scoped `cpp:"<header>"` (or `cpp:'<header>'`) imports while
// skipping comments and ordinary string literals. Stage-0 safe.
function scanCppImports(src: String, outBuf: u32*, maxCount: i32): i32 {
  let count = 0;
  let i: isize = 0;
  let n = src.len;
  unsafe {
    while (i < n) {
      let ch = src.data[i] as i32;
      // Line comment
      if (ch == '/' && i + 1 < n && (src.data[i + 1] as i32) == '/') {
        i += 2;
        while (i < n && (src.data[i] as i32) != '\n') i += 1;
        continue;
      }
      // Block comment
      if (ch == '/' && i + 1 < n && (src.data[i + 1] as i32) == '*') {
        i += 2;
        while (i + 1 < n) {
          if ((src.data[i] as i32) == '*' && (src.data[i + 1] as i32) == '/') {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      // Check for scoped `cpp:"..."` before skipping ordinary string literals.
      if (ch == 'c' && i + 4 < n) {
        let prevOk = true;
        if (i > 0) prevOk = !isIdentCharRun(src.data[i - 1] as i32);
        if (
          prevOk &&
          (src.data[i + 1] as i32) == 'p' &&
          (src.data[i + 2] as i32) == 'p' &&
          (src.data[i + 3] as i32) == ':'
        ) {
          let j = i + 4;
          while (j < n && ((src.data[j] as i32) == ' ' || (src.data[j] as i32) == '\t')) {
            j += 1;
          }
          if (j < n) {
            let qch = src.data[j] as i32;
            if (qch == '"' || qch == '\'') {
              let start = j + 1;
              let k = start;
              let valid = true;
              while (k < n) {
                let c = src.data[k] as i32;
                if (c == qch) break;
                if (c == '\n' || c == '\r') {
                  valid = false;
                  break;
                }
                if (c == '\\' && k + 1 < n) {
                  k += 2;
                  continue;
                }
                k += 1;
              }
              if (valid && k < n && k > start) {
                let hdr = src.slice(start, k);
                count = pushRunStrToList(outBuf, count, maxCount, hdr);
                i = k + 1;
                continue;
              }
            }
          }
        }
      }
      // Skip ordinary string literal
      if (ch == '"' || ch == '\'') {
        let qch = ch;
        i += 1;
        while (i < n) {
          let c = src.data[i] as i32;
          if (c == '\\' && i + 1 < n) {
            i += 2;
            continue;
          }
          i += 1;
          if (c == qch) break;
        }
        continue;
      }
      i += 1;
    }
  }
  return count;
}

function getRunDirname(p: String): String {
  let lastSlash: isize = -1;
  for (let i: isize = 0; i < p.len; i += 1) {
    unsafe {
      let c = p.data[i] as i32;
      if (c == '/' || c == '\\') lastSlash = i;
    }
  }
  if (lastSlash < 0) return String.new(0, 0);
  if (lastSlash == 0) return "/";
  return p.slice(0, lastSlash);
}

function stripLeadingDotSlash(s: String): String {
  if (s.len > 2) {
    unsafe {
      if ((s.data[0] as i32) == '.' && (s.data[1] as i32) == '/') {
        return s.slice(2, s.len);
      }
    }
  }
  return s;
}

function joinRunPath(dir: String, rel: String): String {
  if (rel.len > 0) {
    unsafe {
      let c0 = rel.data[0] as i32;
      if (c0 == '/' || c0 == '\\') return rel;
    }
  }
  if (!dir.isValid() || dir.len <= 0) return rel;
  let cleanRel = stripLeadingDotSlash(rel);
  if (dir.equals("/")) return joinRunStr2("/", cleanRel);
  return joinRunStr3(dir, "/", cleanRel);
}

function extractJsonStringField(text: String, fieldStart: isize, fieldName: String, maxScan: isize): String {
  let keyBuf = new ByteBuffer((fieldName.len + 4) as usize);
  keyBuf.writeByte('"' as u8);
  keyBuf.writeView(fieldName);
  keyBuf.writeByte('"' as u8);
  let keyStr = keyBuf.toView();
  let limit = fieldStart + maxScan;
  if (limit > text.len) limit = text.len;
  unsafe {
    let i = fieldStart;
    while (i + keyStr.len < limit) {
      let matched = true;
      for (let m: isize = 0; m < keyStr.len; m += 1) {
        if ((text.data[i + m] as i32) != (keyStr.data[m] as i32)) {
          matched = false;
          break;
        }
      }
      if (!matched) {
        i += 1;
        continue;
      }
      let j = i + keyStr.len;
      while (j < limit && ((text.data[j] as i32) == ' ' || (text.data[j] as i32) == '\t' || (text.data[j] as i32) == '\n' || (text.data[j] as i32) == '\r')) {
        j += 1;
      }
      if (j < limit && (text.data[j] as i32) == ':') {
        j += 1;
        while (j < limit && ((text.data[j] as i32) == ' ' || (text.data[j] as i32) == '\t' || (text.data[j] as i32) == '\n' || (text.data[j] as i32) == '\r')) {
          j += 1;
        }
        if (j < limit && (text.data[j] as i32) == '"') {
          let vStart = j + 1;
          let vEnd = vStart;
          while (vEnd < limit && (text.data[vEnd] as i32) != '"') {
            if ((text.data[vEnd] as i32) == '\\' && vEnd + 1 < limit) {
              vEnd += 2;
              continue;
            }
            vEnd += 1;
          }
          if (vEnd < limit && vEnd > vStart) {
            return cloneRunStr(text.slice(vStart, vEnd));
          }
        }
      }
      i += 1;
    }
  }
  return String.new(0, 0);
}

function tryResolveShimFromIndex(cacheDir: String, headerKey: String, probeBuf: usize): String {
  if (!headerKey.isValid() || headerKey.len <= 0) return String.new(0, 0);
  let hHex = formatHash64Hex(fnv1a64BytesRun(headerKey.data, headerKey.len));
  let idxPath = joinRunStr3(cacheDir, "/index_", joinRunStr2(hHex, ".txt"));
  let entryRaw = readFileToStringView(idxPath);
  if (!entryRaw.isValid() || entryRaw.len <= 0) return String.new(0, 0);
  let entry = trimRunTail(entryRaw);
  if (!entry.isValid() || entry.len <= 3) return String.new(0, 0);
  let keyName = entry;
  if (entry.len > 3 && entry.slice(entry.len - 3, entry.len).equals(".ms")) {
    keyName = entry.slice(0, entry.len - 3);
  }
  // Prefer `artifacts.shimObj` from `<key>.json` when present.
  let metaPath = joinRunStr3(cacheDir, "/", joinRunStr2(keyName, ".json"));
  let metaText = readFileToStringView(metaPath);
  if (metaText.isValid() && metaText.len > 0) {
    let fromJson = extractJsonStringField(metaText, 0, "shimObj", metaText.len);
    if (fromJson.isValid() && fromJson.len > 0) {
      let jsonCand = fromJson;
      unsafe {
        let c0 = fromJson.data[0] as i32;
        if (c0 != '/' && c0 != '\\') {
          jsonCand = joinRunStr3(cacheDir, "/", fromJson);
        }
      }
      if (runFileExists(jsonCand, probeBuf)) return jsonCand;
    }
  }
  let fallback = joinRunStr3(cacheDir, "/", joinRunStr2(keyName, "_shim.o"));
  if (runFileExists(fallback, probeBuf)) return fallback;
  return String.new(0, 0);
}

function tryResolveShimFromManifest(cacheDir: String, headerKey: String, probeBuf: usize): String {
  if (!headerKey.isValid() || headerKey.len <= 0) return String.new(0, 0);
  let manifestPath = joinRunStr2(cacheDir, "/manifest.json");
  let text = readFileToStringView(manifestPath);
  if (!text.isValid() || text.len <= 0) return String.new(0, 0);
  let keyBuf = new ByteBuffer((headerKey.len + 4) as usize);
  keyBuf.writeByte('"' as u8);
  keyBuf.writeView(headerKey);
  keyBuf.writeByte('"' as u8);
  let keyStr = keyBuf.toView();
  unsafe {
    let i: isize = 0;
    while (i + keyStr.len < text.len) {
      let matched = true;
      for (let m: isize = 0; m < keyStr.len; m += 1) {
        if ((text.data[i + m] as i32) != (keyStr.data[m] as i32)) {
          matched = false;
          break;
        }
      }
      if (matched) {
        let j = i + keyStr.len;
        while (j < text.len && ((text.data[j] as i32) == ' ' || (text.data[j] as i32) == '\t')) {
          j += 1;
        }
        if (j < text.len && (text.data[j] as i32) == ':') {
          let shimField = extractJsonStringField(text, j, "shimObj", 512);
          if (shimField.isValid() && shimField.len > 0) {
            let cand = shimField;
            let c0 = shimField.data[0] as i32;
            if (c0 != '/' && c0 != '\\') {
              cand = joinRunStr3(cacheDir, "/", shimField);
            }
            if (runFileExists(cand, probeBuf)) return cand;
          }
        }
      }
      i += 1;
    }
  }
  return String.new(0, 0);
}

function resolveCppShimObj(cacheDir: String, entryPath: String, rawHeader: String, probeBuf: usize): String {
  let hit = tryResolveShimFromIndex(cacheDir, rawHeader, probeBuf);
  if (hit.isValid() && hit.len > 0) return hit;

  let stripped = stripLeadingDotSlash(rawHeader);
  if (!stripped.equals(rawHeader)) {
    hit = tryResolveShimFromIndex(cacheDir, stripped, probeBuf);
    if (hit.isValid() && hit.len > 0) return hit;
  }

  let dir = getRunDirname(entryPath);
  let joined = joinRunPath(dir, rawHeader);
  if (!joined.equals(rawHeader)) {
    hit = tryResolveShimFromIndex(cacheDir, joined, probeBuf);
    if (hit.isValid() && hit.len > 0) return hit;
  }

  hit = tryResolveShimFromManifest(cacheDir, rawHeader, probeBuf);
  if (hit.isValid() && hit.len > 0) return hit;

  if (!joined.equals(rawHeader)) {
    hit = tryResolveShimFromManifest(cacheDir, joined, probeBuf);
    if (hit.isValid() && hit.len > 0) return hit;
  }

  return String.new(0, 0);
}

function resolveBridgeScriptPath(probeBuf: usize): String {
  let cand1: String = "native/tools/cpp-bridge/bridge.mjs";
  if (runFileExists(cand1, probeBuf)) return cand1;
  let cand2: String = "tools/cpp-bridge/bridge.mjs";
  if (runFileExists(cand2, probeBuf)) return cand2;
  return String.new(0, 0);
}

function resolveRunHeaderArg(entryPath: String, rawHeader: String, probeBuf: usize): String {
  let dir = getRunDirname(entryPath);
  let joined = joinRunPath(dir, rawHeader);
  if (!joined.equals(rawHeader) && runFileExists(joined, probeBuf)) {
    return joined;
  }
  return rawHeader;
}

// Compiles `inPath` into `.msc-cache/run/` via self-exe and executes it,
// forwarding CLI arguments from `forwardStartIdx..argc-1` and returning its exit code.
export function runCliRun(inPath: String, forwardStartIdx: i32, argc: i32, useWasm: bool): i32 {
  if (!inPath.isValid() || inPath.len <= 0) {
    printRunErr("usage: msc run [--wasm] <file.ms> [-- args...]\n");
    return 1;
  }
  let src = readFileToStringView(inPath);
  if (!src.isValid() || src.len < 0) {
    let eb = new ByteBuffer(256);
    eb.writeString("error: cannot read input file '" as u8*);
    eb.writeView(inPath);
    eb.writeString("'\n" as u8*);
    printRunErr(eb.toView());
    return 1;
  }
  let selfExe = resolveSelfExePath();
  if (!selfExe.isValid() || selfExe.len <= 0) {
    printRunErr("error: 'msc run' requires a native POSIX host (ms_posix_self_exe unavailable)\n");
    return 1;
  }
  let cacheDir: String = ".msc-cache/run";
  if (!ensureDirRecursive(cacheDir)) {
    printRunErr("error: failed to create .msc-cache/run directory\n");
    return 1;
  }

  let ext: String = "";
  if (useWasm) ext = ".wasm";
  let outBin = makeRunArtifactPath(inPath, ext);
  let emitFlag: String = "--emit=elf-x64";
  if (useWasm) emitFlag = "--emit=wasm";

  // Detect scoped `cpp:"<header>"` imports, auto-invoke the bridge when bindings
  // are missing, and collect `<key>_shim.o` objects for linking via `clang`.
  let cppCount = 0;
  let shimCount = 0;
  let cppShimsBuf: u32* = 0 as u32*;
  if (!useWasm) {
    unsafe {
      let cppHeadersBuf = alloc((RUN_MAX_CPP_HEADERS * 8) as usize) as u32*;
      cppShimsBuf = alloc((RUN_MAX_CPP_HEADERS * 8) as usize) as u32*;
      let probeBuf = alloc(16);
      cppCount = scanCppImports(src, cppHeadersBuf, RUN_MAX_CPP_HEADERS);
      if (cppCount > 0) {
        let cppCacheDir: String = ".msc-cache/cpp";
        if (!ensureDirRecursive(cppCacheDir)) {
          printRunErr("error: failed to create .msc-cache/cpp directory\n");
          return 1;
        }
        let bridgeScript = String.new(0, 0);
        for (let ci = 0; ci < cppCount; ci += 1) {
          let rawHdr = String.new(cppHeadersBuf[ci * 2] as usize, cppHeadersBuf[ci * 2 + 1] as isize);
          let shimObj = resolveCppShimObj(cppCacheDir, inPath, rawHdr, probeBuf);
          if (!shimObj.isValid() || shimObj.len <= 0) {
            if (!bridgeScript.isValid() || bridgeScript.len <= 0) {
              bridgeScript = resolveBridgeScriptPath(probeBuf);
              if (!bridgeScript.isValid() || bridgeScript.len <= 0) {
                printRunErr("error: could not locate tools/cpp-bridge/bridge.mjs for cpp:\"...\" import\n");
                return 1;
              }
            }
            let hdrArg = resolveRunHeaderArg(inPath, rawHdr, probeBuf);
            let bArgv = alloc((8 * 8) as usize) as u32*;
            let bn = 0;
            bn = pushRunArg(bArgv, bn, "node");
            bn = pushRunArg(bArgv, bn, bridgeScript);
            bn = pushRunArg(bArgv, bn, "--header");
            bn = pushRunArg(bArgv, bn, hdrArg);
            bn = pushRunArg(bArgv, bn, "--cache-dir");
            bn = pushRunArg(bArgv, bn, cppCacheDir);
            let bRc = spawnInheritWait("node", bArgv, bn);
            if (bRc != 0) {
              if (bRc < 0) {
                printRunErr("error: failed to invoke node for cpp-bridge\n");
                return 1;
              }
              return bRc;
            }
            shimObj = resolveCppShimObj(cppCacheDir, inPath, hdrArg, probeBuf);
            if (!shimObj.isValid() || shimObj.len <= 0) {
              shimObj = resolveCppShimObj(cppCacheDir, inPath, rawHdr, probeBuf);
            }
            if (!shimObj.isValid() || shimObj.len <= 0) {
              let mb = new ByteBuffer(256);
              mb.writeString("error: cpp-bridge did not produce shim object for '" as u8*);
              mb.writeView(rawHdr);
              mb.writeString("'\n" as u8*);
              printRunErr(mb.toView());
              return 1;
            }
          }
          shimCount = pushRunStrToList(cppShimsBuf, shimCount, RUN_MAX_CPP_HEADERS, shimObj);
        }
      }
    }
  }

  if (cppCount > 0 && !useWasm) {
    let outC = makeRunArtifactPath(inPath, ".c");
    unsafe {
      let cArgv = alloc((8 * 8) as usize) as u32*;
      let cn = 0;
      cn = pushRunArg(cArgv, cn, selfExe);
      cn = pushRunArg(cArgv, cn, inPath);
      cn = pushRunArg(cArgv, cn, "--emit=c23-mir");
      cn = pushRunArg(cArgv, cn, "--addr-model=flat64");
      cn = pushRunArg(cArgv, cn, "-o");
      cn = pushRunArg(cArgv, cn, outC);
      let cRc = spawnInheritWait(selfExe, cArgv, cn);
      if (cRc != 0) {
        if (cRc < 0) {
          printRunErr("error: failed to invoke compiler for 'msc run'\n");
          return 1;
        }
        return cRc;
      }

      let ccArgv = alloc((RUN_MAX_ARGS * 8) as usize) as u32*;
      let ccn = 0;
      ccn = pushRunArg(ccArgv, ccn, "clang");
      ccn = pushRunArg(ccArgv, ccn, "-std=c23");
      ccn = pushRunArg(ccArgv, ccn, "-O2");
      ccn = pushRunArg(ccArgv, ccn, outC);
      for (let si = 0; si < shimCount; si += 1) {
        let sObj = String.new(cppShimsBuf[si * 2] as usize, cppShimsBuf[si * 2 + 1] as isize);
        ccn = pushRunArg(ccArgv, ccn, sObj);
      }
      ccn = pushRunArg(ccArgv, ccn, "-lstdc++");
      ccn = pushRunArg(ccArgv, ccn, "-lm");
      ccn = pushRunArg(ccArgv, ccn, "-o");
      ccn = pushRunArg(ccArgv, ccn, outBin);
      let ccRc = spawnInheritWait("clang", ccArgv, ccn);
      if (ccRc != 0) {
        if (ccRc < 0) {
          printRunErr("error: failed to invoke clang to link C++ bridge shims\n");
          return 1;
        }
        return ccRc;
      }
    }
  } else {
    unsafe {
      let cArgv = alloc((8 * 8) as usize) as u32*;
      let cn = 0;
      cn = pushRunArg(cArgv, cn, selfExe);
      cn = pushRunArg(cArgv, cn, inPath);
      cn = pushRunArg(cArgv, cn, emitFlag);
      cn = pushRunArg(cArgv, cn, "-o");
      cn = pushRunArg(cArgv, cn, outBin);
      let cRc = spawnInheritWait(selfExe, cArgv, cn);
      if (cRc != 0) {
        if (cRc < 0) {
          printRunErr("error: failed to invoke compiler for 'msc run'\n");
          return 1;
        }
        return cRc;
      }
    }
  }

  let startIdx = forwardStartIdx;
  if (startIdx < argc) {
    let maybeDashDash = readRunArg(startIdx);
    if (maybeDashDash.equals("--")) {
      startIdx += 1;
    }
  }

  if (useWasm) {
    let runnerScript: String = "native/tools/host/run-wasm.mjs";
    let probe = readFileToStringView(runnerScript);
    if (!probe.isValid() || probe.len <= 0) {
      runnerScript = "tools/host/run-wasm.mjs";
      probe = readFileToStringView(runnerScript);
    }
    if (!probe.isValid() || probe.len <= 0) {
      printRunErr("error: 'msc run --wasm' could not locate tools/host/run-wasm.mjs\n");
      return 1;
    }
    unsafe {
      let wArgv = alloc((RUN_MAX_ARGS * 8) as usize) as u32*;
      let wn = 0;
      wn = pushRunArg(wArgv, wn, "node");
      wn = pushRunArg(wArgv, wn, runnerScript);
      wn = pushRunArg(wArgv, wn, outBin);
      wn = pushRunArg(wArgv, wn, "--");
      for (let i = startIdx; i < argc; i += 1) {
        let fa = readRunArg(i);
        wn = pushRunArg(wArgv, wn, cloneRunStr(fa));
      }
      let wRc = spawnInheritWait("node", wArgv, wn);
      if (wRc < 0) {
        printRunErr("error: failed to spawn node for 'msc run --wasm'\n");
        return 1;
      }
      return wRc;
    }
  }

  let chmodRc = chmodExec(outBin);
  if (chmodRc != 0) {
    printRunErr("error: failed to mark compiled binary executable\n");
    return 1;
  }

  unsafe {
    let rArgv = alloc((RUN_MAX_ARGS * 8) as usize) as u32*;
    let rn = 0;
    rn = pushRunArg(rArgv, rn, outBin);
    for (let i = startIdx; i < argc; i += 1) {
      let fa = readRunArg(i);
      rn = pushRunArg(rArgv, rn, cloneRunStr(fa));
    }
    let rRc = spawnInheritWait(outBin, rArgv, rn);
    if (rRc < 0) {
      printRunErr("error: failed to execute compiled binary\n");
      return 1;
    }
    return rRc;
  }
}
