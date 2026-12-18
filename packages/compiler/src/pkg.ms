// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0-compatible package.json & .modelscript/lock.json resolver for src/loader.ms.
import {
  alloc,
  host_read_file,
  scratchAlloc,
  scratchMark,
  scratchReset,
  sliceEq,
} from "../stage0/arena";

@unsafe
function readPkgFile(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  let cap: i32 = 65536;
  let mark: usize = scratchMark();
  while (true) {
    let tmpBuf: usize = scratchAlloc(cap);
    let n: i32 = host_read_file(pathPtr, pathLen, tmpBuf, cap);
    if (n == -2 || n >= cap) {
      scratchReset(mark);
      cap = cap * 2;
      continue;
    }
    if (n < 0) {
      scratchReset(mark);
      store<i32>(outLenPtr, -1);
      return 0;
    }
    let outBuf: usize = alloc(n + 1);
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(outBuf + (i as usize), load<u8>(tmpBuf + (i as usize)));
    }
    store<u8>(outBuf + (n as usize), 0);
    store<i32>(outLenPtr, n);
    scratchReset(mark);
    return outBuf;
  }
  return 0;
}

@unsafe
function joinPaths(dirPtr: usize, dirLen: i32, relPtr: usize, relLen: i32, outLenPtr: usize): usize {
  // Strip leading "./" from rel if present
  let rStart: i32 = 0;
  if (relLen >= 2 && load<u8>(relPtr) == 46 && load<u8>(relPtr + 1) == 47) {
    rStart = 2;
  }
  let rLen: i32 = relLen - rStart;
  let needSlash: i32 = 1 if (dirLen > 0 && load<u8>(dirPtr + ((dirLen - 1) as usize)) != 47) else 0;
  let total: i32 = dirLen + needSlash + rLen;
  let out: usize = alloc(total + 1);
  for (let i: i32 = 0; i < dirLen; i++) {
    store<u8>(out + (i as usize), load<u8>(dirPtr + (i as usize)));
  }
  if (needSlash != 0) {
    store<u8>(out + (dirLen as usize), 47);
  }
  for (let i: i32 = 0; i < rLen; i++) {
    store<u8>(out + ((dirLen + needSlash + i) as usize), load<u8>(relPtr + ((rStart + i) as usize)));
  }
  store<u8>(out + (total as usize), 0);
  store<i32>(outLenPtr, total);
  return out;
}

@unsafe
function skipJsonWs(buf: usize, len: i32, pos: i32): i32 {
  while (pos < len) {
    let ch: i32 = load<u8>(buf + (pos as usize)) as i32;
    if (ch == 32 || ch == 9 || ch == 10 || ch == 13) {
      pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

@unsafe
function skipJsonString(buf: usize, len: i32, pos: i32): i32 {
  if (pos >= len || load<u8>(buf + (pos as usize)) != 34) return pos;
  pos += 1;
  while (pos < len) {
    let ch: i32 = load<u8>(buf + (pos as usize)) as i32;
    if (ch == 92) {
      pos += 2;
    } else if (ch == 34) {
      return pos + 1;
    } else {
      pos += 1;
    }
  }
  return pos;
}

@unsafe
function skipJsonValue(buf: usize, len: i32, pos: i32): i32 {
  pos = skipJsonWs(buf, len, pos);
  if (pos >= len) return pos;
  let ch: i32 = load<u8>(buf + (pos as usize)) as i32;
  if (ch == 34) return skipJsonString(buf, len, pos);
  if (ch == 123 || ch == 91) {
    let openCh: i32 = ch;
    let closeCh: i32 = 125 if ch == 123 else 93;
    let depth: i32 = 1;
    pos += 1;
    while (pos < len && depth > 0) {
      let c: i32 = load<u8>(buf + (pos as usize)) as i32;
      if (c == 34) {
        pos = skipJsonString(buf, len, pos);
      } else {
        if (c == openCh) depth += 1;
        else if (c == closeCh) depth -= 1;
        pos += 1;
      }
    }
    return pos;
  }
  while (pos < len) {
    let c: i32 = load<u8>(buf + (pos as usize)) as i32;
    if (c == 44 || c == 125 || c == 93 || c == 32 || c == 9 || c == 10 || c == 13) break;
    pos += 1;
  }
  return pos;
}

// Find a key in a JSON object starting at objStart ('{'). Returns value start offset, or -1.
@unsafe
function findJsonObjKey(buf: usize, len: i32, objStart: i32, keyPtr: usize, keyLen: i32): i32 {
  let pos: i32 = skipJsonWs(buf, len, objStart);
  if (pos >= len || load<u8>(buf + (pos as usize)) != 123) return -1;
  pos += 1;
  while (pos < len) {
    pos = skipJsonWs(buf, len, pos);
    if (pos >= len) return -1;
    let ch: i32 = load<u8>(buf + (pos as usize)) as i32;
    if (ch == 125) return -1;
    if (ch == 44) {
      pos += 1;
      continue;
    }
    if (ch != 34) return -1;
    let kStart: i32 = pos + 1;
    let kEnd: i32 = skipJsonString(buf, len, pos);
    let kLen: i32 = (kEnd - 1) - kStart;
    pos = skipJsonWs(buf, len, kEnd);
    if (pos >= len || load<u8>(buf + (pos as usize)) != 58) return -1;
    pos = skipJsonWs(buf, len, pos + 1);
    if (kLen == keyLen && sliceEq(buf + (kStart as usize), kLen, keyPtr, keyLen)) {
      return pos;
    }
    pos = skipJsonValue(buf, len, pos);
  }
  return -1;
}

@unsafe
function readJsonStringAt(buf: usize, len: i32, valPos: i32, outLenPtr: usize): usize {
  let pos: i32 = skipJsonWs(buf, len, valPos);
  if (pos >= len || load<u8>(buf + (pos as usize)) != 34) return 0;
  let sStart: i32 = pos + 1;
  let sEnd: i32 = skipJsonString(buf, len, pos);
  let sLen: i32 = (sEnd - 1) - sStart;
  store<i32>(outLenPtr, sLen);
  return buf + (sStart as usize);
}

let pkgTargetPtr: usize = 0;
let pkgTargetLen: i32 = 0;

@unsafe
export function setPkgTarget(targetPtr: usize, targetLen: i32): void {
  if (targetPtr != 0 && targetLen > 0) {
    pkgTargetPtr = targetPtr;
    pkgTargetLen = targetLen;
  }
}

// Resolve conditional export value (string or { <target>, wasm, default, node, import })
@unsafe
function resolveExportTarget(buf: usize, len: i32, valPos: i32, outLenPtr: usize): usize {
  let pos: i32 = skipJsonWs(buf, len, valPos);
  if (pos >= len) return 0;
  let ch: i32 = load<u8>(buf + (pos as usize)) as i32;
  if (ch == 34) {
    return readJsonStringAt(buf, len, pos, outLenPtr);
  }
  if (ch == 123) {
    let v: i32 = -1;
    if (pkgTargetPtr != 0 && pkgTargetLen > 0) {
      v = findJsonObjKey(buf, len, pos, pkgTargetPtr, pkgTargetLen);
    }
    if (v < 0) v = findJsonObjKey(buf, len, pos, "wasm" as usize, 4);
    if (v < 0) v = findJsonObjKey(buf, len, pos, "default" as usize, 7);
    if (v < 0) v = findJsonObjKey(buf, len, pos, "node" as usize, 4);
    if (v < 0) v = findJsonObjKey(buf, len, pos, "import" as usize, 6);
    if (v >= 0) {
      return resolveExportTarget(buf, len, v, outLenPtr);
    }
  }
  return 0;
}

// Match wildcard export pattern like "./std/*" against subpath "./std/data/json"
@unsafe
function matchWildcardExport(
  buf: usize,
  len: i32,
  exportsPos: i32,
  subPtr: usize,
  subLen: i32,
  outLenPtr: usize
): usize {
  let pos: i32 = skipJsonWs(buf, len, exportsPos);
  if (pos >= len || load<u8>(buf + (pos as usize)) != 123) return 0;
  pos += 1;
  while (pos < len) {
    pos = skipJsonWs(buf, len, pos);
    if (pos >= len) return 0;
    let ch: i32 = load<u8>(buf + (pos as usize)) as i32;
    if (ch == 125) return 0;
    if (ch == 44) {
      pos += 1;
      continue;
    }
    if (ch != 34) return 0;
    let kStart: i32 = pos + 1;
    let kEnd: i32 = skipJsonString(buf, len, pos);
    let kLen: i32 = (kEnd - 1) - kStart;
    pos = skipJsonWs(buf, len, kEnd);
    if (pos >= len || load<u8>(buf + (pos as usize)) != 58) return 0;
    pos = skipJsonWs(buf, len, pos + 1);

    // Check if key contains '*'
    let starIdx: i32 = -1;
    for (let i: i32 = 0; i < kLen; i++) {
      if (load<u8>(buf + ((kStart + i) as usize)) == 42) {
        starIdx = i;
        break;
      }
    }
    if (starIdx >= 0) {
      let prefixLen: i32 = starIdx;
      let suffixLen: i32 = kLen - starIdx - 1;
      if (subLen >= prefixLen + suffixLen) {
        let prefixOk: bool = sliceEq(buf + (kStart as usize), prefixLen, subPtr, prefixLen);
        let suffixOk: bool = suffixLen == 0 || sliceEq(
          buf + ((kStart + starIdx + 1) as usize),
          suffixLen,
          subPtr + ((subLen - suffixLen) as usize),
          suffixLen
        );
        if (prefixOk && suffixOk) {
          let tLenPtr: usize = scratchAlloc(4);
          let tPtr: usize = resolveExportTarget(buf, len, pos, tLenPtr);
          let tLen: i32 = load<i32>(tLenPtr);
          if (tPtr != 0 && tLen > 0) {
            let capLen: i32 = subLen - prefixLen - suffixLen;
            let capPtr: usize = subPtr + (prefixLen as usize);
            // Substitute '*' in target
            let tStar: i32 = -1;
            for (let j: i32 = 0; j < tLen; j++) {
              if (load<u8>(tPtr + (j as usize)) == 42) {
                tStar = j;
                break;
              }
            }
            if (tStar < 0) {
              store<i32>(outLenPtr, tLen);
              return tPtr;
            }
            let outLen: i32 = tLen - 1 + capLen;
            let outBuf: usize = alloc(outLen + 1);
            for (let j: i32 = 0; j < tStar; j++) {
              store<u8>(outBuf + (j as usize), load<u8>(tPtr + (j as usize)));
            }
            for (let j: i32 = 0; j < capLen; j++) {
              store<u8>(outBuf + ((tStar + j) as usize), load<u8>(capPtr + (j as usize)));
            }
            for (let j: i32 = tStar + 1; j < tLen; j++) {
              store<u8>(outBuf + ((capLen + j - 1) as usize), load<u8>(tPtr + (j as usize)));
            }
            store<u8>(outBuf + (outLen as usize), 0);
            store<i32>(outLenPtr, outLen);
            return outBuf;
          }
        }
      }
    }
    pos = skipJsonValue(buf, len, pos);
  }
  return 0;
}

@unsafe
function resolveInPackageDir(
  pkgDirPtr: usize,
  pkgDirLen: i32,
  pkgBuf: usize,
  pkgLen: i32,
  subPtr: usize,
  subLen: i32,
  outLenPtr: usize
): usize {
  let mark: usize = scratchMark();
  let tLenPtr: usize = scratchAlloc(4);
  let exportsPos: i32 = findJsonObjKey(pkgBuf, pkgLen, 0, "exports" as usize, 7);
  if (exportsPos >= 0) {
    let ch: i32 = load<u8>(pkgBuf + (skipJsonWs(pkgBuf, pkgLen, exportsPos) as usize)) as i32;
    if (ch == 34 && subLen == 1 && load<u8>(subPtr) == 46) {
      let tPtr: usize = readJsonStringAt(pkgBuf, pkgLen, exportsPos, tLenPtr);
      if (tPtr != 0) {
        let res: usize = joinPaths(pkgDirPtr, pkgDirLen, tPtr, load<i32>(tLenPtr), outLenPtr);
        scratchReset(mark);
        return res;
      }
    } else if (ch == 123) {
      let exactPos: i32 = findJsonObjKey(pkgBuf, pkgLen, exportsPos, subPtr, subLen);
      if (exactPos >= 0) {
        let tPtr: usize = resolveExportTarget(pkgBuf, pkgLen, exactPos, tLenPtr);
        if (tPtr != 0) {
          let res: usize = joinPaths(pkgDirPtr, pkgDirLen, tPtr, load<i32>(tLenPtr), outLenPtr);
          scratchReset(mark);
          return res;
        }
      }
      let wildPtr: usize = matchWildcardExport(pkgBuf, pkgLen, exportsPos, subPtr, subLen, tLenPtr);
      if (wildPtr != 0) {
        let res: usize = joinPaths(pkgDirPtr, pkgDirLen, wildPtr, load<i32>(tLenPtr), outLenPtr);
        scratchReset(mark);
        return res;
      }
    }
  }
  // Fallback: main or ./src/main.ms when subpath == "."
  if (subLen == 1 && load<u8>(subPtr) == 46) {
    let mainPos: i32 = findJsonObjKey(pkgBuf, pkgLen, 0, "main" as usize, 4);
    if (mainPos >= 0) {
      let tPtr: usize = readJsonStringAt(pkgBuf, pkgLen, mainPos, tLenPtr);
      if (tPtr != 0) {
        let res: usize = joinPaths(pkgDirPtr, pkgDirLen, tPtr, load<i32>(tLenPtr), outLenPtr);
        scratchReset(mark);
        return res;
      }
    }
  }
  scratchReset(mark);
  return 0;
}

// Parse bare specifier "@scope/pkg/sub/path" or "pkg/sub" into (pkgName, subpath "./...")
@unsafe
function splitBareSpecifier(
  specPtr: usize,
  specLen: i32,
  pkgLenOut: usize,
  subPtrOut: usize,
  subLenOut: usize
): usize {
  let slashCount: i32 = 0;
  let splitIdx: i32 = -1;
  let isScoped: bool = specLen > 0 && load<u8>(specPtr) == 64; // '@'
  let targetSlashes: i32 = 2 if isScoped else 1;
  for (let i: i32 = 0; i < specLen; i++) {
    if (load<u8>(specPtr + (i as usize)) == 47) {
      slashCount += 1;
      if (slashCount == targetSlashes) {
        splitIdx = i;
        break;
      }
    }
  }
  if (splitIdx < 0) {
    store<i32>(pkgLenOut, specLen);
    let dot: usize = alloc(2);
    store<u8>(dot, 46);
    store<u8>(dot + 1, 0);
    store<usize>(subPtrOut, dot);
    store<i32>(subLenOut, 1);
    return specPtr;
  }
  store<i32>(pkgLenOut, splitIdx);
  let restLen: i32 = specLen - splitIdx; // includes leading '/'
  let subBuf: usize = alloc(restLen + 2);
  store<u8>(subBuf, 46); // '.'
  for (let i: i32 = 0; i < restLen; i++) {
    store<u8>(subBuf + ((1 + i) as usize), load<u8>(specPtr + ((splitIdx + i) as usize)));
  }
  store<u8>(subBuf + ((1 + restLen) as usize), 0);
  store<usize>(subPtrOut, subBuf);
  store<i32>(subLenOut, restLen + 1);
  return specPtr;
}

@unsafe
export function resolvePackageImportGlr(
  fromFilePtr: usize,
  fromFileLen: i32,
  specPtr: usize,
  specLen: i32,
  outLenPtr: usize
): usize {
  let mark: usize = scratchMark();
  let pkgLenOut: usize = scratchAlloc(4);
  let subPtrOut: usize = scratchAlloc(8);
  let subLenOut: usize = scratchAlloc(4);
  let pkgNamePtr: usize = splitBareSpecifier(specPtr, specLen, pkgLenOut, subPtrOut, subLenOut);
  let pkgNameLen: i32 = load<i32>(pkgLenOut);
  let subPtr: usize = load<usize>(subPtrOut);
  let subLen: i32 = load<i32>(subLenOut);

  // Compute starting directory from fromFilePtr
  let dirLen: i32 = fromFileLen;
  while (dirLen > 0) {
    let ch: i32 = load<u8>(fromFilePtr + ((dirLen - 1) as usize)) as i32;
    if (ch == 47 || ch == 92) {
      dirLen -= 1;
      break;
    }
    dirLen -= 1;
  }

  let tmpLenPtr: usize = scratchAlloc(4);
  let curDirPtr: usize = fromFilePtr;
  let curDirLen: i32 = dirLen;

  // Walk up directories looking for package.json or .modelscript/lock.json
  for (let step: i32 = 0; step < 16; step++) {
    let curDirUseLen: i32 = curDirLen;
    let curDirUsePtr: usize = curDirPtr;
    if (curDirUseLen == 0) {
      curDirUsePtr = "." as usize;
      curDirUseLen = 1;
    }
    let pkgJsonPath: usize = joinPaths(curDirUsePtr, curDirUseLen, "package.json" as usize, 12, tmpLenPtr);
    let pkgJsonBuf: usize = readPkgFile(pkgJsonPath, load<i32>(tmpLenPtr), tmpLenPtr);
    let pkgJsonLen: i32 = load<i32>(tmpLenPtr);
    if (pkgJsonBuf != 0 && pkgJsonLen > 0) {
      let namePos: i32 = findJsonObjKey(pkgJsonBuf, pkgJsonLen, 0, "name" as usize, 4);
      if (namePos >= 0) {
        let nameStr: usize = readJsonStringAt(pkgJsonBuf, pkgJsonLen, namePos, tmpLenPtr);
        let nameLen: i32 = load<i32>(tmpLenPtr);
        if (nameStr != 0 && nameLen == pkgNameLen && sliceEq(nameStr, nameLen, pkgNamePtr, pkgNameLen)) {
          let resolved: usize = resolveInPackageDir(
            curDirUsePtr,
            curDirUseLen,
            pkgJsonBuf,
            pkgJsonLen,
            subPtr,
            subLen,
            outLenPtr
          );
          if (resolved != 0) {
            scratchReset(mark);
            return resolved;
          }
        }
      }
    }

    // Check .modelscript/lock.json in curDir
    let lockPath: usize = joinPaths(curDirUsePtr, curDirUseLen, ".modelscript/lock.json" as usize, 22, tmpLenPtr);
    let lockBuf: usize = readPkgFile(lockPath, load<i32>(tmpLenPtr), tmpLenPtr);
    let lockLen: i32 = load<i32>(tmpLenPtr);
    if (lockBuf != 0 && lockLen > 0) {
      let pkgsPos: i32 = findJsonObjKey(lockBuf, lockLen, 0, "packages" as usize, 8);
      if (pkgsPos < 0) pkgsPos = 0;
      let entryPos: i32 = findJsonObjKey(lockBuf, lockLen, pkgsPos, pkgNamePtr, pkgNameLen);
      if (entryPos >= 0) {
        let pathPos: i32 = findJsonObjKey(lockBuf, lockLen, entryPos, "path" as usize, 4);
        if (pathPos >= 0) {
          let storeDirPtr: usize = readJsonStringAt(lockBuf, lockLen, pathPos, tmpLenPtr);
          let storeDirLen: i32 = load<i32>(tmpLenPtr);
          if (storeDirPtr != 0 && storeDirLen > 0) {
            let depPkgPath: usize = joinPaths(storeDirPtr, storeDirLen, "package.json" as usize, 12, tmpLenPtr);
            let depPkgBuf: usize = readPkgFile(depPkgPath, load<i32>(tmpLenPtr), tmpLenPtr);
            let depPkgLen: i32 = load<i32>(tmpLenPtr);
            if (depPkgBuf != 0 && depPkgLen > 0) {
              let resolved: usize = resolveInPackageDir(
                storeDirPtr,
                storeDirLen,
                depPkgBuf,
                depPkgLen,
                subPtr,
                subLen,
                outLenPtr
              );
              if (resolved != 0) {
                scratchReset(mark);
                return resolved;
              }
            }
          }
        }
      }
    }

    if (curDirLen <= 0 || (curDirLen == 1 && load<u8>(curDirPtr) == 47)) break;
    // Move to parent directory
    let nextLen: i32 = curDirLen;
    while (nextLen > 0 && load<u8>(curDirPtr + ((nextLen - 1) as usize)) != 47) {
      nextLen -= 1;
    }
    if (nextLen > 1 && load<u8>(curDirPtr + ((nextLen - 1) as usize)) == 47) {
      nextLen -= 1;
    }
    if (nextLen == curDirLen) break;
    curDirLen = nextLen;
  }

  scratchReset(mark);
  store<i32>(outLenPtr, 0);
  return 0;
}
