// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0-compatible package.json & .modelscript/lock.json resolver for compiler/frontend/loader.ms.
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { ASCII_BACKSLASH, ASCII_DOT, ASCII_QUOTE, ASCII_SLASH, isAsciiSpace } from "@modelscript/std/text/ascii";
import { String } from "@modelscript/std/text/string";
import { readFile, readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";

class ManifestCacheEntry {
  path: String;
  content: String;
  next: usize;

  constructor(path: String, content: String, next: usize) {
    this.path = path;
    this.content = content;
    this.next = next;
  }
}

let gManifestBuckets: usize = 0;
let gProbeBuf: usize = 0;

function manifestHash64(s: String): i32 {
  let h: i32 = 2166136261 as i32;
  let data = s.data;
  let n = s.len;
  for (let i: isize = 0; i < n; i += 1) {
    unsafe { h = (h ^ (data[i] as i32)) * (16777619 as i32); }
  }
  return h & 63;
}

function readCachedManifest(path: String): String {
  if (!path.isValid() || path.len <= 0) return emptyStr();
  if (gManifestBuckets == 0) {
    gManifestBuckets = alloc(64 * 8);
  }
  unsafe { let buckets = gManifestBuckets as usize*;
  let idx = manifestHash64(path);
  let curPtr = buckets[idx];
  while (curPtr != 0) {
    let e = curPtr as ManifestCacheEntry;
    if (e.path.equals(path)) return e.content;
    curPtr = e.next;
  }
  let keyBuf = alloc(path.len + 1) as u8*;
  copyBytes(keyBuf as usize, path.data as usize, path.len);
  keyBuf[path.len] = 0 as u8;
  let key = String.fromBytes(keyBuf, path.len);
  let content = readFileToStringView(key);
  let val = content if (content.isValid() && content.len > 0) else emptyStr();
  let entry = new ManifestCacheEntry(key, val, buckets[idx]);
  buckets[idx] = entry as usize;
  return val; }
}

struct PackageSpecifier {
  pkgName: String;
  subpath: String;
}

function emptyStr(): String {
  return String.new(0, 0);
}

function joinPaths(dir: String, rel: String): String {
  // Strip leading "./" from rel if present
  let rStart: isize = 0;
  unsafe { if (rel.len >= 2 && rel.data[0] == ASCII_DOT && rel.data[1] == ASCII_SLASH) {
    rStart = 2;
  } }
  let rLen = rel.len - rStart;
  unsafe { let needSlash: isize = 1 if (dir.len > 0 && dir.data[dir.len - 1] != ASCII_SLASH) else 0;
  let total = dir.len + needSlash + rLen;
  let out = alloc(total + 1) as u8*;
  if (dir.len > 0) copyBytes(out as usize, dir.data as usize, dir.len);
  if (needSlash != 0) out[dir.len] = ASCII_SLASH;
  if (rLen > 0) copyBytes((out as usize) + ((dir.len + needSlash) as usize), (rel.data as usize) + (rStart as usize), rLen);
  out[total] = 0 as u8;
  return String.fromBytes(out, total); }
}

function skipJsonWs(json: String, pos: isize): isize {
  unsafe { while (pos < json.len && isAsciiSpace(json.data[pos])) {
    pos += 1;
  } }
  return pos;
}

function skipJsonString(json: String, pos: isize): isize {
  unsafe { if (pos >= json.len || json.data[pos] != ASCII_QUOTE) return pos; }
  pos += 1;
  while (pos < json.len) {
    unsafe { let ch = json.data[pos];
    if (ch == ASCII_BACKSLASH) {
      pos += 2;
    } else if (ch == ASCII_QUOTE) {
      return pos + 1;
    } else {
      pos += 1;
    } }
  }
  return pos;
}

function skipJsonValue(json: String, pos: isize): isize {
  pos = skipJsonWs(json, pos);
  if (pos >= json.len) return pos;
  unsafe { let ch = json.data[pos] as i32;
  switch (ch) {
    case '"':
      return skipJsonString(json, pos);
    case '{':
    case '[': {
      let openCh = ch;
      let closeCh = '}' if ch == '{' else ']';
      let depth = 1;
      pos += 1;
      while (pos < json.len && depth > 0) {
        let c = json.data[pos] as i32;
        if (c == '"') {
          pos = skipJsonString(json, pos);
        } else {
          if (c == openCh) depth += 1;
          else if (c == closeCh) depth -= 1;
          pos += 1;
        }
      }
      return pos;
    }
    default:
      break;
  } }
  while (pos < json.len) {
    unsafe { switch (json.data[pos] as i32) {
      case ',':
      case '}':
      case ']':
      case ' ':
      case '\t':
      case '\n':
      case '\r':
        return pos;
      default:
        break;
    } }
    pos += 1;
  }
  return pos;
}

// Find a key in a JSON object starting at objStart ('{'). Returns value start offset, or -1.
function findJsonObjKey(json: String, objStart: isize, key: String): isize {
  let pos = skipJsonWs(json, objStart);
  unsafe { if (pos >= json.len || (json.data[pos] as i32) != '{') return -1; }
  pos += 1;
  while (pos < json.len) {
    pos = skipJsonWs(json, pos);
    if (pos >= json.len) return -1;
    unsafe { let ch = json.data[pos] as i32;
    if (ch == '}') return -1;
    if (ch == ',') {
      pos += 1;
      continue;
    }
    if (ch != '"') return -1; }
    let kStart = pos + 1;
    let kEnd = skipJsonString(json, pos);
    let kLen = (kEnd - 1) - kStart;
    pos = skipJsonWs(json, kEnd);
    unsafe { if (pos >= json.len || (json.data[pos] as i32) != ':') return -1; }
    pos = skipJsonWs(json, pos + 1);
    if (kLen == key.len && bytesSliceEqual((json.data as usize) + (kStart as usize), kLen, key.data as usize, key.len)) {
      return pos;
    }
    pos = skipJsonValue(json, pos);
  }
  return -1;
}

function readJsonStringAt(json: String, valPos: isize): String {
  let pos = skipJsonWs(json, valPos);
  unsafe { if (pos >= json.len || (json.data[pos] as i32) != '"') return emptyStr(); }
  let sStart = pos + 1;
  let sEnd = skipJsonString(json, pos);
  let sLen = (sEnd - 1) - sStart;
  return String.new((json.data as usize) + (sStart as usize), sLen);
}

class PackageTargetState {
  target: String;

  constructor() {
    this.target = String.new(0, 0);
  }
}

let gPackageTarget: PackageTargetState? = null;

function getPackageTargetState(): PackageTargetState {
  let state = gPackageTarget ?? new PackageTargetState();
  gPackageTarget = state;
  return state;
}

export function setPkgTarget(target: String): void {
  let state = getPackageTargetState();
  if (target.isValid() && target.len > 0) {
    unsafe { let copy = alloc(target.len + 1) as u8*;
    copyBytes(copy as usize, target.data as usize, target.len);
    copy[target.len] = 0 as u8;
    state.target = String.fromBytes(copy, target.len); }
  } else {
    state.target = String.new(0, 0);
  }
}

export function getPkgTarget(): String {
  return getPackageTargetState().target;
}

// Resolve conditional export value (string or { <target>, wasm, default, node, import })
function resolveExportTarget(json: String, valPos: isize): String {
  let pos = skipJsonWs(json, valPos);
  if (pos >= json.len) return emptyStr();
  unsafe { let ch = json.data[pos] as i32;
  if (ch == '"') {
    return readJsonStringAt(json, pos);
  }
  if (ch == '{') {
    let v: isize = -1;
    let state = getPackageTargetState();
    if (state.target.isValid() && state.target.len > 0) {
      v = findJsonObjKey(json, pos, state.target);
    }
    if (v < 0) v = findJsonObjKey(json, pos, "wasm");
    if (v < 0) v = findJsonObjKey(json, pos, "default");
    if (v < 0) v = findJsonObjKey(json, pos, "node");
    if (v < 0) v = findJsonObjKey(json, pos, "import");
    if (v >= 0) {
      return resolveExportTarget(json, v);
    }
  } }
  return emptyStr();
}

// Match wildcard export pattern like "./std/*" against subpath "./std/data/json"
function matchWildcardExport(json: String, exportsPos: isize, sub: String): String {
  let pos = skipJsonWs(json, exportsPos);
  unsafe { if (pos >= json.len || (json.data[pos] as i32) != '{') return emptyStr(); }
  pos += 1;
  while (pos < json.len) {
    pos = skipJsonWs(json, pos);
    if (pos >= json.len) return emptyStr();
    unsafe { let ch = json.data[pos] as i32;
    if (ch == '}') return emptyStr();
    if (ch == ',') {
      pos += 1;
      continue;
    }
    if (ch != '"') return emptyStr(); }
    let kStart = pos + 1;
    let kEnd = skipJsonString(json, pos);
    let kLen = (kEnd - 1) - kStart;
    pos = skipJsonWs(json, kEnd);
    unsafe { if (pos >= json.len || (json.data[pos] as i32) != ':') return emptyStr(); }
    pos = skipJsonWs(json, pos + 1);

    let kView = json.slice(kStart, kStart + kLen);
    let starIdx = kView.indexOf('*' as u8);
    if (starIdx >= 0) {
      let prefixLen = starIdx;
      let suffixLen = kLen - starIdx - 1;
      if (sub.len >= prefixLen + suffixLen) {
        let prefixOk = bytesSliceEqual((json.data as usize) + (kStart as usize), prefixLen, sub.data as usize, prefixLen);
        let suffixOk = suffixLen == 0 || bytesSliceEqual(
          (json.data as usize) + ((kStart + starIdx + 1) as usize),
          suffixLen,
          (sub.data as usize) + ((sub.len - suffixLen) as usize),
          suffixLen
        );
        if (prefixOk && suffixOk) {
          let target = resolveExportTarget(json, pos);
          if (target.isValid() && target.len > 0) {
            let capLen = sub.len - prefixLen - suffixLen;
            let capPtr = (sub.data as usize) + (prefixLen as usize);
            let tStar = target.indexOf('*' as u8);
            if (tStar < 0) return target;
            let outLen = target.len - 1 + capLen;
            unsafe { let outBuf = alloc(outLen + 1) as u8*;
            if (tStar > 0) copyBytes(outBuf as usize, target.data as usize, tStar);
            if (capLen > 0) copyBytes((outBuf as usize) + (tStar as usize), capPtr, capLen);
            let tailLen = target.len - (tStar + 1);
            if (tailLen > 0) {
              copyBytes((outBuf as usize) + ((tStar + capLen) as usize), (target.data as usize) + ((tStar + 1) as usize), tailLen);
            }
            outBuf[outLen] = 0 as u8;
            return String.fromBytes(outBuf, outLen); }
          }
        }
      }
    }
    pos = skipJsonValue(json, pos);
  }
  return emptyStr();
}

function resolveInPackageDir(pkgDir: String, pkgJson: String, sub: String): String {
  let exportsPos = findJsonObjKey(pkgJson, 0, "exports");
  if (exportsPos >= 0) {
    let wsPos = skipJsonWs(pkgJson, exportsPos);
    if (wsPos < pkgJson.len) {
      unsafe { let ch = pkgJson.data[wsPos] as i32;
      if (ch == '"' && sub == ".") {
        let t = readJsonStringAt(pkgJson, exportsPos);
        if (t.isValid() && t.len > 0) {
          return joinPaths(pkgDir, t);
        }
      } else if (ch == '{') {
        let exactPos = findJsonObjKey(pkgJson, exportsPos, sub);
        if (exactPos >= 0) {
          let t = resolveExportTarget(pkgJson, exactPos);
          if (t.isValid() && t.len > 0) {
            return joinPaths(pkgDir, t);
          }
        }
        let wild = matchWildcardExport(pkgJson, exportsPos, sub);
        if (wild.isValid() && wild.len > 0) {
          return joinPaths(pkgDir, wild);
        }
      } }
    }
  }
  // Fallback: main when subpath == "."
  if (sub == ".") {
    let mainPos = findJsonObjKey(pkgJson, 0, "main");
    if (mainPos >= 0) {
      let t = readJsonStringAt(pkgJson, mainPos);
      if (t.isValid() && t.len > 0) {
        return joinPaths(pkgDir, t);
      }
    }
  }
  return emptyStr();
}

// Parse bare specifier "@scope/pkg/sub/path" or "pkg/sub" into (pkgName, subpath "./...")
function splitPackageSpecifierifier(spec: String): PackageSpecifier {
  let slashCount = 0;
  let splitIdx: isize = -1;
  unsafe { let isScoped = spec.len > 0 && (spec.data[0] as i32) == '@';
  let targetSlashes = 2 if isScoped else 1;
  for (i in 0..spec.len) {
    if ((spec.data[i] as i32) == '/') {
      slashCount += 1;
      if (slashCount == targetSlashes) {
        splitIdx = i;
        break;
      }
    }
  } }
  if (splitIdx < 0) {
    return PackageSpecifier { pkgName: spec, subpath: "." };
  }
  let restLen = spec.len - splitIdx; // includes leading '/'
  unsafe { let subBuf = alloc(restLen + 2) as u8*;
  subBuf[0] = '.' as u8;
  copyBytes((subBuf as usize) + 1, (spec.data as usize) + (splitIdx as usize), restLen);
  subBuf[1 + restLen] = 0 as u8;
  return PackageSpecifier {
    pkgName: String.fromBytes(spec.data, splitIdx),
    subpath: String.fromBytes(subBuf, restLen + 1),
  }; }
}

function fileExists(path: String): bool {
  if (!path.isValid() || path.len <= 0) return false;
  if (gProbeBuf == 0) gProbeBuf = alloc(16);
  let probe = readFile(path.data as usize, path.len, gProbeBuf, 16);
  return probe >= 0 || probe == -2;
}

function concatPrefix(prefix: String, rest: String): String {
  let total = prefix.len + rest.len;
  unsafe { let out = alloc(total + 1) as u8*;
  if (prefix.len > 0) copyBytes(out as usize, prefix.data as usize, prefix.len);
  if (rest.len > 0) copyBytes((out as usize) + (prefix.len as usize), rest.data as usize, rest.len);
  out[total] = 0 as u8;
  return String.fromBytes(out, total); }
}

function buildScopedFromColon(scope: String, rest: String, withAt: bool): String {
  let lead: isize = 1 if withAt else 0;
  let total = lead + scope.len + 1 + rest.len;
  unsafe { let out = alloc(total + 1) as u8*;
  let pos: isize = 0;
  if (withAt) {
    out[0] = '@' as u8;
    pos = 1;
  }
  if (scope.len > 0) copyBytes((out as usize) + (pos as usize), scope.data as usize, scope.len);
  pos += scope.len;
  out[pos] = '/' as u8;
  pos += 1;
  if (rest.len > 0) copyBytes((out as usize) + (pos as usize), rest.data as usize, rest.len);
  out[total] = 0 as u8;
  return String.fromBytes(out, total); }
}

function resolvePackageImportDirect(fromFile: String, spec: String): String {
  let parsed = splitPackageSpecifierifier(spec);

  // Compute starting directory from fromFile
  let dirLen = fromFile.len;
  while (dirLen > 0) {
    unsafe { let ch = fromFile.data[dirLen - 1] as i32;
    if (ch == '/' || ch == '\\') {
      dirLen -= 1;
      break;
    } }
    dirLen -= 1;
  }

  let curDirData = fromFile.data;
  let curDirLen = dirLen;
  let pkgJsonRel: String = "package.json";
  let packagesRel: String = "packages";
  let lockRel: String = ".modelscript/lock.json";
  let nameKey: String = "name";
  let pkgsKey: String = "packages";
  let pathKey: String = "path";

  // Short folder name for workspace lookup (`@scope/std` -> `std`, `foo` -> `foo`)
  let shortName = parsed.pkgName;
  let pkgSlash = parsed.pkgName.indexOf('/' as u8);
  if (pkgSlash >= 0 && pkgSlash + 1 < parsed.pkgName.len) {
    shortName = parsed.pkgName.slice(pkgSlash + 1, parsed.pkgName.len);
  }

  // Walk up directories looking for package.json, packages/<pkg>/package.json, or .modelscript/lock.json
  for (step in 0..16) {
    let curDir: String = String.fromBytes(curDirData, curDirLen) if curDirLen > 0 else ".";
    let pkgJson = readCachedManifest(joinPaths(curDir, pkgJsonRel));
    if (pkgJson.isValid() && pkgJson.len > 0) {
      let namePos = findJsonObjKey(pkgJson, 0, nameKey);
      if (namePos >= 0) {
        let nameStr = readJsonStringAt(pkgJson, namePos);
        if (nameStr.isValid() && nameStr.equals(parsed.pkgName)) {
          let resolved = resolveInPackageDir(curDir, pkgJson, parsed.subpath);
          if (resolved.isValid() && resolved.len > 0) {
            return resolved;
          }
        }
      }
    }

    // Check workspace packages/<shortName>/package.json
    let wsPkgDir = joinPaths(joinPaths(curDir, packagesRel), shortName);
    let wsPkgJson = readCachedManifest(joinPaths(wsPkgDir, pkgJsonRel));
    if (wsPkgJson.isValid() && wsPkgJson.len > 0) {
      let namePos = findJsonObjKey(wsPkgJson, 0, nameKey);
      if (namePos >= 0) {
        let nameStr = readJsonStringAt(wsPkgJson, namePos);
        if (nameStr.isValid() && nameStr.equals(parsed.pkgName)) {
          let resolved = resolveInPackageDir(wsPkgDir, wsPkgJson, parsed.subpath);
          if (resolved.isValid() && resolved.len > 0) {
            return resolved;
          }
        }
      }
    }

    // Check .modelscript/lock.json in curDir
    let lockJson = readCachedManifest(joinPaths(curDir, lockRel));
    if (lockJson.isValid() && lockJson.len > 0) {
      let pkgsPos = findJsonObjKey(lockJson, 0, pkgsKey);
      if (pkgsPos < 0) pkgsPos = 0;
      let entryPos = findJsonObjKey(lockJson, pkgsPos, parsed.pkgName);
      if (entryPos >= 0) {
        let pathPos = findJsonObjKey(lockJson, entryPos, pathKey);
        if (pathPos >= 0) {
          let storeDir = readJsonStringAt(lockJson, pathPos);
          if (storeDir.isValid() && storeDir.len > 0) {
            let depPkgJson = readCachedManifest(joinPaths(storeDir, pkgJsonRel));
            if (depPkgJson.isValid() && depPkgJson.len > 0) {
              let resolved = resolveInPackageDir(storeDir, depPkgJson, parsed.subpath);
              if (resolved.isValid() && resolved.len > 0) {
                return resolved;
              }
            }
          }
        }
      }
    }

    unsafe { if (curDirLen <= 0 || (curDirLen == 1 && (curDirData[0] as i32) == '/')) break; }
    let nextLen = curDirLen;
    unsafe { while (nextLen > 0 && (curDirData[nextLen - 1] as i32) != '/') {
      nextLen -= 1;
    }
    if (nextLen > 1 && (curDirData[nextLen - 1] as i32) == '/') {
      nextLen -= 1;
    } }
    if (nextLen == curDirLen) break;
    curDirLen = nextLen;
  }

  return emptyStr();
}

export function resolvePackageImport(fromFile: String, spec: String): String {
  if (!spec.isValid() || spec.len <= 0) return emptyStr();

  // Handle `scope:rest` shorthand (e.g. `std:mem`, `thirdparty:lib`)
  let colonIdx = spec.indexOf(':' as u8);
  unsafe { if (colonIdx > 0 && colonIdx + 1 < spec.len && (spec.data[0] as i32) != '@') {
    let scope = spec.slice(0, colonIdx);
    let rest = spec.slice(colonIdx + 1, spec.len);
    let stdName: String = "std";
    if (scope.equals(stdName)) {
      let stdPrefix: String = "@modelscript/std/";
      return resolvePackageImportDirect(fromFile, concatPrefix(stdPrefix, rest));
    }
    let scopedSpec = buildScopedFromColon(scope, rest, true);
    let scopedRes = resolvePackageImportDirect(fromFile, scopedSpec);
    if (scopedRes.isValid() && scopedRes.len > 0 && fileExists(scopedRes)) {
      return scopedRes;
    }
    let unscopedSpec = buildScopedFromColon(scope, rest, false);
    let unscopedRes = resolvePackageImportDirect(fromFile, unscopedSpec);
    if (unscopedRes.isValid() && unscopedRes.len > 0) {
      return unscopedRes;
    }
    return emptyStr();
  }

  // Handle bare single-segment specifier (e.g. `coll`, `mem`, `io`):
  // try `@modelscript/std/<spec>` first (when the resolved file exists), then fall back to package `<spec>`.
  if ((spec.data[0] as i32) != '@' && spec.indexOf('/' as u8) < 0) {
    let stdPrefix: String = "@modelscript/std/";
    let stdRes = resolvePackageImportDirect(fromFile, concatPrefix(stdPrefix, spec));
    if (stdRes.isValid() && stdRes.len > 0 && fileExists(stdRes)) {
      return stdRes;
    }
  } }

  return resolvePackageImportDirect(fromFile, spec);
}
