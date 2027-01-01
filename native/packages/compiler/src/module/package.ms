// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0-compatible package.mson / package.json & .modelscript/lock.json resolver for compiler/frontend/loader.ms.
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
  unsafe {
    while (pos < json.len) {
      let ch = json.data[pos];
      if (isAsciiSpace(ch)) {
        pos += 1;
      } else if ((ch as i32) == '/' && pos + 1 < json.len) {
        let next = json.data[pos + 1] as i32;
        if (next == '/') {
          pos += 2;
          while (pos < json.len && (json.data[pos] as i32) != '\n') {
            pos += 1;
          }
        } else if (next == '*') {
          pos += 2;
          let closed = false;
          while (pos + 1 < json.len) {
            if ((json.data[pos] as i32) == '*' && (json.data[pos + 1] as i32) == '/') {
              pos += 2;
              closed = true;
              break;
            }
            pos += 1;
          }
          if (!closed) {
            pos = json.len;
          }
        } else {
          break;
        }
      } else {
        break;
      }
    }
  }
  return pos;
}

function isIdentKeyStart(ch: i32): bool {
  return (ch >= 'A' && ch <= 'Z') ||
    (ch >= 'a' && ch <= 'z') ||
    ch == '_' ||
    ch == '$';
}

function isIdentKeyPart(ch: i32): bool {
  return isIdentKeyStart(ch) ||
    (ch >= '0' && ch <= '9') ||
    ch == '-';
}

struct JsonKeySpan {
  start: isize;
  len: isize;
  nextPos: isize;
}

function readJsonKeyAt(json: String, pos: isize): JsonKeySpan {
  if (pos >= json.len) {
    return JsonKeySpan { start: 0, len: 0, nextPos: -1 };
  }
  unsafe {
    let ch = json.data[pos] as i32;
    if (ch == '"') {
      let kStart = pos + 1;
      let kEnd = skipJsonString(json, pos);
      if (kEnd <= pos + 1 || (json.data[kEnd - 1] as i32) != '"') {
        return JsonKeySpan { start: 0, len: 0, nextPos: -1 };
      }
      return JsonKeySpan { start: kStart, len: (kEnd - 1) - kStart, nextPos: kEnd };
    }
    if (isIdentKeyStart(ch)) {
      let kStart = pos;
      let kEnd = pos + 1;
      while (kEnd < json.len && isIdentKeyPart(json.data[kEnd] as i32)) {
        kEnd += 1;
      }
      return JsonKeySpan { start: kStart, len: kEnd - kStart, nextPos: kEnd };
    }
  }
  return JsonKeySpan { start: 0, len: 0, nextPos: -1 };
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
        } else if (
          c == '/' &&
          pos + 1 < json.len &&
          ((json.data[pos + 1] as i32) == '/' || (json.data[pos + 1] as i32) == '*')
        ) {
          pos = skipJsonWs(json, pos);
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
    unsafe {
      let c = json.data[pos] as i32;
      if (
        c == '/' &&
        pos + 1 < json.len &&
        ((json.data[pos + 1] as i32) == '/' || (json.data[pos + 1] as i32) == '*')
      ) {
        return pos;
      }
      switch (c) {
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
      }
    }
    pos += 1;
  }
  return pos;
}

// Find a key in a JSON/MSON object starting at objStart ('{'). Returns value start offset, or -1.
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
    } }
    let keySpan = readJsonKeyAt(json, pos);
    if (keySpan.nextPos < 0) return -1;
    pos = skipJsonWs(json, keySpan.nextPos);
    unsafe { if (pos >= json.len || (json.data[pos] as i32) != ':') return -1; }
    pos = skipJsonWs(json, pos + 1);
    if (keySpan.len == key.len && bytesSliceEqual((json.data as usize) + (keySpan.start as usize), keySpan.len, key.data as usize, key.len)) {
      return pos;
    }
    pos = skipJsonValue(json, pos);
  }
  return -1;
}

// Look up a manifest field inside nested `"modelscript"` object first, falling back to top-level keys.
function findManifestField(manifest: String, key: String): isize {
  let msPos = findJsonObjKey(manifest, 0, "modelscript");
  if (msPos >= 0) {
    let wsPos = skipJsonWs(manifest, msPos);
    unsafe {
      if (wsPos < manifest.len && (manifest.data[wsPos] as i32) == '{') {
        let nested = findJsonObjKey(manifest, wsPos, key);
        if (nested >= 0) return nested;
      }
    }
  }
  return findJsonObjKey(manifest, 0, key);
}

function readPackageManifest(dir: String): String {
  let msonRel: String = "package.mson";
  let mson = readCachedManifest(joinPaths(dir, msonRel));
  if (mson.isValid() && mson.len > 0) return mson;
  let jsonRel: String = "package.json";
  return readCachedManifest(joinPaths(dir, jsonRel));
}

function readJsonStringAt(json: String, valPos: isize): String {
  let pos = skipJsonWs(json, valPos);
  unsafe { if (pos >= json.len || (json.data[pos] as i32) != '"') return emptyStr(); }
  let sStart = pos + 1;
  let sEnd = skipJsonString(json, pos);
  if (sEnd <= pos + 1) return emptyStr();
  unsafe { if ((json.data[sEnd - 1] as i32) != '"') return emptyStr(); }
  let sLen = (sEnd - 1) - sStart;
  return String.new((json.data as usize) + (sStart as usize), sLen);
}

function copyStrToArena(s: String): String {
  if (!s.isValid() || s.len <= 0) return emptyStr();
  unsafe {
    let copy = alloc(s.len + 1) as u8*;
    copyBytes(copy as usize, s.data as usize, s.len);
    copy[s.len] = 0 as u8;
    return String.fromBytes(copy, s.len);
  }
}

class PackageTargetState {
  target: String;
  memory: String;
  verify: String;
  manifestContent: String;

  constructor() {
    this.target = String.new(0, 0);
    this.memory = String.new(0, 0);
    this.verify = String.new(0, 0);
    this.manifestContent = String.new(0, 0);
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
  state.target = copyStrToArena(target);
}

export function getPkgTarget(): String {
  return getPackageTargetState().target;
}

export function setPkgMemory(mem: String): void {
  let state = getPackageTargetState();
  state.memory = copyStrToArena(mem);
}

export function getPkgMemory(): String {
  return getPackageTargetState().memory;
}

export function setPkgVerify(verify: String): void {
  let state = getPackageTargetState();
  state.verify = copyStrToArena(verify);
}

export function getPkgVerify(): String {
  return getPackageTargetState().verify;
}

export function getLoadedManifest(): String {
  return getPackageTargetState().manifestContent;
}

export function getManifestTarget(manifest: String): String {
  if (!manifest.isValid() || manifest.len <= 0) return emptyStr();
  let pos = findManifestField(manifest, "target");
  return readJsonStringAt(manifest, pos) if pos >= 0 else emptyStr();
}

export function getManifestMemory(manifest: String): String {
  if (!manifest.isValid() || manifest.len <= 0) return emptyStr();
  let pos = findManifestField(manifest, "memory");
  return readJsonStringAt(manifest, pos) if pos >= 0 else emptyStr();
}

export function getManifestVerify(manifest: String): String {
  if (!manifest.isValid() || manifest.len <= 0) return emptyStr();
  let pos = findManifestField(manifest, "verify");
  return readJsonStringAt(manifest, pos) if pos >= 0 else emptyStr();
}

export function findManifestNativeDeps(manifest: String): isize {
  if (!manifest.isValid() || manifest.len <= 0) return -1;
  return findManifestField(manifest, "nativeDeps");
}

export function getManifestNativeDepCount(manifest: String): i32 {
  let depPos = findManifestNativeDeps(manifest);
  if (depPos < 0) return 0;
  let pos = skipJsonWs(manifest, depPos);
  if (pos >= manifest.len) return 0;
  let count: i32 = 0;
  unsafe {
    let openCh = manifest.data[pos] as i32;
    if (openCh == '[') {
      pos += 1;
      while (pos < manifest.len) {
        pos = skipJsonWs(manifest, pos);
        if (pos >= manifest.len) break;
        let ch = manifest.data[pos] as i32;
        if (ch == ']') break;
        if (ch == ',') {
          pos += 1;
          continue;
        }
        count += 1;
        pos = skipJsonValue(manifest, pos);
      }
    } else if (openCh == '{') {
      pos += 1;
      while (pos < manifest.len) {
        pos = skipJsonWs(manifest, pos);
        if (pos >= manifest.len) break;
        let ch = manifest.data[pos] as i32;
        if (ch == '}') break;
        if (ch == ',') {
          pos += 1;
          continue;
        }
        let keySpan = readJsonKeyAt(manifest, pos);
        if (keySpan.nextPos < 0) break;
        pos = skipJsonWs(manifest, keySpan.nextPos);
        if (pos >= manifest.len || (manifest.data[pos] as i32) != ':') break;
        count += 1;
        pos = skipJsonValue(manifest, pos + 1);
      }
    }
  }
  return count;
}

export function getManifestNativeDepAt(manifest: String, index: i32): String {
  if (index < 0) return emptyStr();
  let depPos = findManifestNativeDeps(manifest);
  if (depPos < 0) return emptyStr();
  let pos = skipJsonWs(manifest, depPos);
  if (pos >= manifest.len) return emptyStr();
  let cur: i32 = 0;
  unsafe {
    let openCh = manifest.data[pos] as i32;
    if (openCh == '[') {
      pos += 1;
      while (pos < manifest.len) {
        pos = skipJsonWs(manifest, pos);
        if (pos >= manifest.len) break;
        let ch = manifest.data[pos] as i32;
        if (ch == ']') break;
        if (ch == ',') {
          pos += 1;
          continue;
        }
        if (cur == index) return readJsonStringAt(manifest, pos);
        cur += 1;
        pos = skipJsonValue(manifest, pos);
      }
    } else if (openCh == '{') {
      pos += 1;
      while (pos < manifest.len) {
        pos = skipJsonWs(manifest, pos);
        if (pos >= manifest.len) break;
        let ch = manifest.data[pos] as i32;
        if (ch == '}') break;
        if (ch == ',') {
          pos += 1;
          continue;
        }
        let keySpan = readJsonKeyAt(manifest, pos);
        if (keySpan.nextPos < 0) break;
        pos = skipJsonWs(manifest, keySpan.nextPos);
        if (pos >= manifest.len || (manifest.data[pos] as i32) != ':') break;
        if (cur == index) return String.new((manifest.data as usize) + (keySpan.start as usize), keySpan.len);
        cur += 1;
        pos = skipJsonValue(manifest, pos + 1);
      }
    }
  }
  return emptyStr();
}

export function getManifestNativeDepLinkModeAt(manifest: String, index: i32): String {
  let defMode: String = "dynamic";
  if (index < 0 || !manifest.isValid() || manifest.len <= 0) return defMode;
  let depPos = findManifestNativeDeps(manifest);
  if (depPos < 0) return defMode;
  let pos = skipJsonWs(manifest, depPos);
  if (pos >= manifest.len) return defMode;
  let cur: i32 = 0;
  unsafe {
    let openCh = manifest.data[pos] as i32;
    if (openCh == '{') {
      pos += 1;
      while (pos < manifest.len) {
        pos = skipJsonWs(manifest, pos);
        if (pos >= manifest.len) break;
        let ch = manifest.data[pos] as i32;
        if (ch == '}') break;
        if (ch == ',') {
          pos += 1;
          continue;
        }
        let keySpan = readJsonKeyAt(manifest, pos);
        if (keySpan.nextPos < 0) break;
        pos = skipJsonWs(manifest, keySpan.nextPos);
        if (pos >= manifest.len || (manifest.data[pos] as i32) != ':') break;
        pos = skipJsonWs(manifest, pos + 1);
        if (cur == index) {
          if (pos < manifest.len && (manifest.data[pos] as i32) == '{') {
            let linkPos = findJsonObjKey(manifest, pos, "link");
            if (linkPos >= 0) {
              let linkVal = readJsonStringAt(manifest, linkPos);
              if (linkVal.isValid() && linkVal.len > 0) return linkVal;
            }
          }
          return defMode;
        }
        cur += 1;
        pos = skipJsonValue(manifest, pos);
      }
    }
  }
  return defMode;
}

export function formatNativeDepLinkFlag(depName: String): String {
  if (!depName.isValid() || depName.len <= 0) return emptyStr();
  let startOff: isize = 0;
  unsafe {
    let b0 = depName.data[0] as i32;
    if (b0 == '/' || b0 == '.') return copyStrToArena(depName);
    if (depName.len >= 2 && b0 == '-' && (depName.data[1] as i32) == 'l') {
      return copyStrToArena(depName);
    }
    if (
      depName.len > 3 &&
      b0 == 'l' &&
      (depName.data[1] as i32) == 'i' &&
      (depName.data[2] as i32) == 'b'
    ) {
      startOff = 3;
    }
    let tailLen = depName.len - startOff;
    let total = 2 + tailLen;
    let out = alloc(total + 1) as u8*;
    out[0] = '-' as u8;
    out[1] = 'l' as u8;
    copyBytes((out as usize) + 2, (depName.data as usize) + (startOff as usize), tailLen);
    out[total] = 0 as u8;
    return String.fromBytes(out, total);
  }
}

export function getPkgNativeDepCount(): i32 {
  return getManifestNativeDepCount(getLoadedManifest());
}

export function getPkgNativeDepLinkFlagAt(index: i32): String {
  return formatNativeDepLinkFlag(getManifestNativeDepAt(getLoadedManifest(), index));
}

// Walk up from entryFile's directory looking for the nearest package.mson or package.json
// and populate target/memory/verify defaults without overriding already-set CLI values.
export function loadPackageDefaultsFromDir(entryFile: String): void {
  getPackageTargetState().manifestContent = emptyStr();
  if (!entryFile.isValid() || entryFile.len <= 0) return;
  let dirLen = entryFile.len;
  while (dirLen > 0) {
    unsafe {
      let ch = entryFile.data[dirLen - 1] as i32;
      if (ch == '/' || ch == '\\') {
        dirLen -= 1;
        break;
      }
    }
    dirLen -= 1;
  }

  let curDirData = entryFile.data;
  let curDirLen = dirLen;
  for (step in 0..16) {
    let curDir: String = String.fromBytes(curDirData, curDirLen) if curDirLen > 0 else ".";
    let manifest = readPackageManifest(curDir);
    if (manifest.isValid() && manifest.len > 0) {
      let state = getPackageTargetState();
      state.manifestContent = manifest;
      if (!state.target.isValid() || state.target.len <= 0) {
        let tVal = getManifestTarget(manifest);
        if (tVal.isValid() && tVal.len > 0) {
          setPkgTarget(tVal);
        }
      }
      if (!state.memory.isValid() || state.memory.len <= 0) {
        let mVal = getManifestMemory(manifest);
        if (mVal.isValid() && mVal.len > 0) {
          setPkgMemory(mVal);
        }
      }
      if (!state.verify.isValid() || state.verify.len <= 0) {
        let vVal = getManifestVerify(manifest);
        if (vVal.isValid() && vVal.len > 0) {
          setPkgVerify(vVal);
        }
      }
      return;
    }

    unsafe { if (curDirLen <= 0 || (curDirLen == 1 && (curDirData[0] as i32) == '/')) break; }
    let nextLen = curDirLen;
    unsafe {
      while (nextLen > 0 && (curDirData[nextLen - 1] as i32) != '/') {
        nextLen -= 1;
      }
      if (nextLen > 1 && (curDirData[nextLen - 1] as i32) == '/') {
        nextLen -= 1;
      }
    }
    if (nextLen == curDirLen) break;
    curDirLen = nextLen;
  }
}

// Resolve conditional export value (string or { <target>, <fallbacks>, wasm, default, node, import })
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
    let tgt = state.target;
    if (tgt.isValid() && tgt.len > 0) {
      v = findJsonObjKey(json, pos, tgt);
      if (v < 0) {
        if (tgt == "macos" || tgt == "darwin") {
          v = findJsonObjKey(json, pos, "darwin");
          if (v < 0) v = findJsonObjKey(json, pos, "posix");
        } else if (tgt == "ios") {
          v = findJsonObjKey(json, pos, "darwin");
          if (v < 0) v = findJsonObjKey(json, pos, "posix");
        } else if (tgt == "android" || tgt == "linux") {
          v = findJsonObjKey(json, pos, "posix");
        } else if (tgt == "win32") {
          v = findJsonObjKey(json, pos, "windows");
        } else if (tgt == "windows") {
          v = findJsonObjKey(json, pos, "win32");
        } else if (tgt == "baremetal" || tgt == "bare-metal" || tgt == "embedded" || tgt == "kernel") {
          v = findJsonObjKey(json, pos, "freestanding");
        }
      }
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
    } }
    let keySpan = readJsonKeyAt(json, pos);
    if (keySpan.nextPos < 0) return emptyStr();
    let kStart = keySpan.start;
    let kLen = keySpan.len;
    pos = skipJsonWs(json, keySpan.nextPos);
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

function endsWithExt3(s: String, a: u8, b: u8, c: u8): bool {
  if (!s.isValid() || s.len < 3) return false;
  unsafe {
    return s.data[s.len - 3] == a && s.data[s.len - 2] == b && s.data[s.len - 1] == c;
  }
}

function appendChar(s: String, ch: u8): String {
  let total = s.len + 1;
  unsafe {
    let out = alloc(total + 1) as u8*;
    if (s.len > 0) copyBytes(out as usize, s.data as usize, s.len);
    out[s.len] = ch;
    out[total] = 0 as u8;
    return String.fromBytes(out, total);
  }
}

function resolveWithMsxFallback(fullPath: String): String {
  if (fileExists(fullPath)) return fullPath;
  if (endsWithExt3(fullPath, '.' as u8, 'm' as u8, 's' as u8)) {
    let msxPath = appendChar(fullPath, 'x' as u8);
    if (fileExists(msxPath)) return msxPath;
  }
  return fullPath;
}

function resolveInPackageDir(pkgDir: String, pkgJson: String, sub: String): String {
  let exportsPos = findManifestField(pkgJson, "exports");
  if (exportsPos >= 0) {
    let wsPos = skipJsonWs(pkgJson, exportsPos);
    if (wsPos < pkgJson.len) {
      unsafe { let ch = pkgJson.data[wsPos] as i32;
      if (ch == '"' && sub == ".") {
        let t = readJsonStringAt(pkgJson, exportsPos);
        if (t.isValid() && t.len > 0) {
          return resolveWithMsxFallback(joinPaths(pkgDir, t));
        }
      } else if (ch == '{') {
        let exactPos = findJsonObjKey(pkgJson, exportsPos, sub);
        if (exactPos >= 0) {
          let t = resolveExportTarget(pkgJson, exactPos);
          if (t.isValid() && t.len > 0) {
            return resolveWithMsxFallback(joinPaths(pkgDir, t));
          }
        }
        let wild = matchWildcardExport(pkgJson, exportsPos, sub);
        if (wild.isValid() && wild.len > 0) {
          return resolveWithMsxFallback(joinPaths(pkgDir, wild));
        }
      } }
    }
  }
  // Fallback: main when subpath == "."
  if (sub == ".") {
    let mainPos = findManifestField(pkgJson, "main");
    if (mainPos >= 0) {
      let t = readJsonStringAt(pkgJson, mainPos);
      if (t.isValid() && t.len > 0) {
        return resolveWithMsxFallback(joinPaths(pkgDir, t));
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

function tryResolveWorkspaceMember(pkgDir: String, pkgName: String, subpath: String, nameKey: String): String {
  let wsPkgJson = readPackageManifest(pkgDir);
  if (wsPkgJson.isValid() && wsPkgJson.len > 0) {
    let namePos = findJsonObjKey(wsPkgJson, 0, nameKey);
    if (namePos >= 0) {
      let nameStr = readJsonStringAt(wsPkgJson, namePos);
      if (nameStr.isValid() && nameStr.equals(pkgName)) {
        let resolved = resolveInPackageDir(pkgDir, wsPkgJson, subpath);
        if (resolved.isValid() && resolved.len > 0) {
          return resolved;
        }
      }
    }
  }
  return emptyStr();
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
  let packagesRel: String = "packages";
  let workspacesKey: String = "workspaces";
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

  // Walk up directories looking for package.mson/package.json, workspaces / packages/<pkg>/package.{mson,json}, or .modelscript/lock.json
  for (step in 0..16) {
    let curDir: String = String.fromBytes(curDirData, curDirLen) if curDirLen > 0 else ".";
    let pkgJson = readPackageManifest(curDir);
    let hasWorkspaces = false;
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

      // Check declared `workspaces` array (nested `"modelscript"` first, then top-level)
      let wsFieldPos = findManifestField(pkgJson, workspacesKey);
      if (wsFieldPos >= 0) {
        let pos = skipJsonWs(pkgJson, wsFieldPos);
        unsafe {
          if (pos < pkgJson.len && (pkgJson.data[pos] as i32) == '[') {
            hasWorkspaces = true;
            pos += 1;
            while (pos < pkgJson.len) {
              pos = skipJsonWs(pkgJson, pos);
              if (pos >= pkgJson.len) break;
              let ch = pkgJson.data[pos] as i32;
              if (ch == ']') break;
              if (ch == ',') {
                pos += 1;
                continue;
              }
              if (ch == '"') {
                let entry = readJsonStringAt(pkgJson, pos);
                if (entry.isValid() && entry.len > 0) {
                  let candidateDir = emptyStr();
                  if (entry.len >= 2 && (entry.data[entry.len - 2] as i32) == '/' && (entry.data[entry.len - 1] as i32) == '*') {
                    if (entry.len == 2) {
                      candidateDir = joinPaths(curDir, shortName);
                    } else {
                      let prefix = entry.slice(0, entry.len - 2);
                      candidateDir = joinPaths(joinPaths(curDir, prefix), shortName);
                    }
                  } else {
                    candidateDir = joinPaths(curDir, entry);
                  }
                  let resolved = tryResolveWorkspaceMember(candidateDir, parsed.pkgName, parsed.subpath, nameKey);
                  if (resolved.isValid() && resolved.len > 0) {
                    return resolved;
                  }
                }
              }
              pos = skipJsonValue(pkgJson, pos);
            }
          }
        }
      }
    }

    // Default fallback when no `workspaces` array is declared: packages/<shortName>/package.{mson,json}
    if (!hasWorkspaces) {
      let wsPkgDir = joinPaths(joinPaths(curDir, packagesRel), shortName);
      let resolved = tryResolveWorkspaceMember(wsPkgDir, parsed.pkgName, parsed.subpath, nameKey);
      if (resolved.isValid() && resolved.len > 0) {
        return resolved;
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
            let depPkgJson = readPackageManifest(storeDir);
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
