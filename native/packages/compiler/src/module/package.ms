// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0-compatible package.json & .modelscript/lock.json resolver for compiler/frontend/loader.ms.
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { ASCII_BACKSLASH, ASCII_DOT, ASCII_QUOTE, ASCII_SLASH, isAsciiSpace } from "@modelscript/std/text/ascii";
import { StringView } from "@modelscript/std/text/string-view";
import { readFileToStringView } from "@modelscript/std/fs";

struct PackageSpecifier {
  pkgName: StringView;
  subpath: StringView;
}

function emptyStr(): StringView {
  return StringView.new(0, 0);
}

function joinPaths(dir: StringView, rel: StringView): StringView {
  // Strip leading "./" from rel if present
  let rStart: isize = 0;
  if (rel.len >= 2 && rel.data[0] == ASCII_DOT && rel.data[1] == ASCII_SLASH) {
    rStart = 2;
  }
  let rLen = rel.len - rStart;
  let needSlash: isize = 1 if (dir.len > 0 && dir.data[dir.len - 1] != ASCII_SLASH) else 0;
  let total = dir.len + needSlash + rLen;
  let out = alloc(total + 1) as u8*;
  if (dir.len > 0) copyBytes(out as usize, dir.data as usize, dir.len);
  if (needSlash != 0) out[dir.len] = ASCII_SLASH;
  if (rLen > 0) copyBytes((out as usize) + ((dir.len + needSlash) as usize), (rel.data as usize) + (rStart as usize), rLen);
  out[total] = 0 as u8;
  return StringView.fromBytes(out, total);
}

function skipJsonWs(json: StringView, pos: isize): isize {
  while (pos < json.len && isAsciiSpace(json.data[pos])) {
    pos += 1;
  }
  return pos;
}

function skipJsonString(json: StringView, pos: isize): isize {
  if (pos >= json.len || json.data[pos] != ASCII_QUOTE) return pos;
  pos += 1;
  while (pos < json.len) {
    let ch = json.data[pos];
    if (ch == ASCII_BACKSLASH) {
      pos += 2;
    } else if (ch == ASCII_QUOTE) {
      return pos + 1;
    } else {
      pos += 1;
    }
  }
  return pos;
}

function skipJsonValue(json: StringView, pos: isize): isize {
  pos = skipJsonWs(json, pos);
  if (pos >= json.len) return pos;
  let ch = json.data[pos] as i32;
  if (ch == '"') return skipJsonString(json, pos);
  if (ch == '{' || ch == '[') {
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
  while (pos < json.len) {
    let c = json.data[pos] as i32;
    if (c == ',' || c == '}' || c == ']' || c == ' ' || c == '\t' || c == '\n' || c == '\r') break;
    pos += 1;
  }
  return pos;
}

// Find a key in a JSON object starting at objStart ('{'). Returns value start offset, or -1.
function findJsonObjKey(json: StringView, objStart: isize, key: StringView): isize {
  let pos = skipJsonWs(json, objStart);
  if (pos >= json.len || (json.data[pos] as i32) != '{') return -1;
  pos += 1;
  while (pos < json.len) {
    pos = skipJsonWs(json, pos);
    if (pos >= json.len) return -1;
    let ch = json.data[pos] as i32;
    if (ch == '}') return -1;
    if (ch == ',') {
      pos += 1;
      continue;
    }
    if (ch != '"') return -1;
    let kStart = pos + 1;
    let kEnd = skipJsonString(json, pos);
    let kLen = (kEnd - 1) - kStart;
    pos = skipJsonWs(json, kEnd);
    if (pos >= json.len || (json.data[pos] as i32) != ':') return -1;
    pos = skipJsonWs(json, pos + 1);
    if (kLen == key.len && bytesSliceEqual((json.data as usize) + (kStart as usize), kLen, key.data as usize, key.len)) {
      return pos;
    }
    pos = skipJsonValue(json, pos);
  }
  return -1;
}

function readJsonStringAt(json: StringView, valPos: isize): StringView {
  let pos = skipJsonWs(json, valPos);
  if (pos >= json.len || (json.data[pos] as i32) != '"') return emptyStr();
  let sStart = pos + 1;
  let sEnd = skipJsonString(json, pos);
  let sLen = (sEnd - 1) - sStart;
  return StringView.new((json.data as usize) + (sStart as usize), sLen);
}

class PackageTargetState {
  target: StringView;

  constructor() {
    this.target = StringView.new(0, 0);
  }
}

let gPackageTarget: PackageTargetState? = null;

function getPackageTargetState(): PackageTargetState {
  let state = gPackageTarget;
  if (state != null) return state;
  let created = new PackageTargetState();
  gPackageTarget = created;
  return created;
}

export function setPkgTarget(target: StringView): void {
  let state = getPackageTargetState();
  if (target.isValid() && target.len > 0) {
    let copy = alloc(target.len + 1) as u8*;
    copyBytes(copy as usize, target.data as usize, target.len);
    copy[target.len] = 0 as u8;
    state.target = StringView.fromBytes(copy, target.len);
  } else {
    state.target = StringView.new(0, 0);
  }
}

export function getPkgTarget(): StringView {
  return getPackageTargetState().target;
}

// Resolve conditional export value (string or { <target>, wasm, default, node, import })
function resolveExportTarget(json: StringView, valPos: isize): StringView {
  let pos = skipJsonWs(json, valPos);
  if (pos >= json.len) return emptyStr();
  let ch = json.data[pos] as i32;
  if (ch == '"') {
    return readJsonStringAt(json, pos);
  }
  if (ch == '{') {
    let v: isize = -1;
    let state = getPackageTargetState();
    if (state.target.isValid() && state.target.len > 0) {
      v = findJsonObjKey(json, pos, state.target);
    }
    if (v < 0) v = findJsonObjKey(json, pos, StringView.new("wasm" as usize, 4));
    if (v < 0) v = findJsonObjKey(json, pos, StringView.new("default" as usize, 7));
    if (v < 0) v = findJsonObjKey(json, pos, StringView.new("node" as usize, 4));
    if (v < 0) v = findJsonObjKey(json, pos, StringView.new("import" as usize, 6));
    if (v >= 0) {
      return resolveExportTarget(json, v);
    }
  }
  return emptyStr();
}

// Match wildcard export pattern like "./std/*" against subpath "./std/data/json"
function matchWildcardExport(json: StringView, exportsPos: isize, sub: StringView): StringView {
  let pos = skipJsonWs(json, exportsPos);
  if (pos >= json.len || (json.data[pos] as i32) != '{') return emptyStr();
  pos += 1;
  while (pos < json.len) {
    pos = skipJsonWs(json, pos);
    if (pos >= json.len) return emptyStr();
    let ch = json.data[pos] as i32;
    if (ch == '}') return emptyStr();
    if (ch == ',') {
      pos += 1;
      continue;
    }
    if (ch != '"') return emptyStr();
    let kStart = pos + 1;
    let kEnd = skipJsonString(json, pos);
    let kLen = (kEnd - 1) - kStart;
    pos = skipJsonWs(json, kEnd);
    if (pos >= json.len || (json.data[pos] as i32) != ':') return emptyStr();
    pos = skipJsonWs(json, pos + 1);

    let starIdx: isize = -1;
    for (let i: isize = 0; i < kLen; i++) {
      if ((json.data[kStart + i] as i32) == '*') {
        starIdx = i;
        break;
      }
    }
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
            let tStar: isize = -1;
            for (let j: isize = 0; j < target.len; j++) {
              if ((target.data[j] as i32) == '*') {
                tStar = j;
                break;
              }
            }
            if (tStar < 0) return target;
            let outLen = target.len - 1 + capLen;
            let outBuf = alloc(outLen + 1) as u8*;
            if (tStar > 0) copyBytes(outBuf as usize, target.data as usize, tStar);
            if (capLen > 0) copyBytes((outBuf as usize) + (tStar as usize), capPtr, capLen);
            let tailLen = target.len - (tStar + 1);
            if (tailLen > 0) {
              copyBytes((outBuf as usize) + ((tStar + capLen) as usize), (target.data as usize) + ((tStar + 1) as usize), tailLen);
            }
            outBuf[outLen] = 0 as u8;
            return StringView.fromBytes(outBuf, outLen);
          }
        }
      }
    }
    pos = skipJsonValue(json, pos);
  }
  return emptyStr();
}

function resolveInPackageDir(pkgDir: StringView, pkgJson: StringView, sub: StringView): StringView {
  let exportsPos = findJsonObjKey(pkgJson, 0, StringView.new("exports" as usize, 7));
  if (exportsPos >= 0) {
    let ch = pkgJson.data[skipJsonWs(pkgJson, exportsPos)] as i32;
    if (ch == '"' && sub.len == 1 && (sub.data[0] as i32) == '.') {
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
    }
  }
  // Fallback: main when subpath == "."
  if (sub.len == 1 && (sub.data[0] as i32) == '.') {
    let mainPos = findJsonObjKey(pkgJson, 0, StringView.new("main" as usize, 4));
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
function splitPackageSpecifierifier(spec: StringView): PackageSpecifier {
  let slashCount = 0;
  let splitIdx: isize = -1;
  let isScoped = spec.len > 0 && (spec.data[0] as i32) == '@';
  let targetSlashes = 2 if isScoped else 1;
  for (let i: isize = 0; i < spec.len; i++) {
    if ((spec.data[i] as i32) == '/') {
      slashCount += 1;
      if (slashCount == targetSlashes) {
        splitIdx = i;
        break;
      }
    }
  }
  if (splitIdx < 0) {
    return PackageSpecifier { pkgName: spec, subpath: StringView.new("." as usize, 1) };
  }
  let restLen = spec.len - splitIdx; // includes leading '/'
  let subBuf = alloc(restLen + 2) as u8*;
  subBuf[0] = '.' as u8;
  copyBytes((subBuf as usize) + 1, (spec.data as usize) + (splitIdx as usize), restLen);
  subBuf[1 + restLen] = 0 as u8;
  return PackageSpecifier {
    pkgName: StringView.fromBytes(spec.data, splitIdx),
    subpath: StringView.fromBytes(subBuf, restLen + 1),
  };
}

export function resolvePackageImport(fromFile: StringView, spec: StringView): StringView {
  let parsed = splitPackageSpecifierifier(spec);

  // Compute starting directory from fromFile
  let dirLen = fromFile.len;
  while (dirLen > 0) {
    let ch = fromFile.data[dirLen - 1] as i32;
    if (ch == '/' || ch == '\\') {
      dirLen -= 1;
      break;
    }
    dirLen -= 1;
  }

  let curDirData = fromFile.data;
  let curDirLen = dirLen;
  let pkgJsonRel = StringView.new("package.json" as usize, 12);
  let packagesRel = StringView.new("packages" as usize, 8);
  let lockRel = StringView.new(".modelscript/lock.json" as usize, 22);
  let nameKey = StringView.new("name" as usize, 4);
  let pkgsKey = StringView.new("packages" as usize, 8);
  let pathKey = StringView.new("path" as usize, 4);

  // Short folder name for workspace lookup (`@scope/std` -> `std`, `foo` -> `foo`)
  let shortName = parsed.pkgName;
  for (let si: isize = 0; si < parsed.pkgName.len; si++) {
    if ((parsed.pkgName.data[si] as i32) == '/' && si + 1 < parsed.pkgName.len) {
      shortName = StringView.new((parsed.pkgName.data as usize) + ((si + 1) as usize), parsed.pkgName.len - si - 1);
      break;
    }
  }

  // Walk up directories looking for package.json, packages/<pkg>/package.json, or .modelscript/lock.json
  for (let step = 0; step < 16; step++) {
    let curDir = StringView.fromBytes(curDirData, curDirLen) if curDirLen > 0 else StringView.new("." as usize, 1);
    let pkgJson = readFileToStringView(joinPaths(curDir, pkgJsonRel));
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
    let wsPkgJson = readFileToStringView(joinPaths(wsPkgDir, pkgJsonRel));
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
    let lockJson = readFileToStringView(joinPaths(curDir, lockRel));
    if (lockJson.isValid() && lockJson.len > 0) {
      let pkgsPos = findJsonObjKey(lockJson, 0, pkgsKey);
      if (pkgsPos < 0) pkgsPos = 0;
      let entryPos = findJsonObjKey(lockJson, pkgsPos, parsed.pkgName);
      if (entryPos >= 0) {
        let pathPos = findJsonObjKey(lockJson, entryPos, pathKey);
        if (pathPos >= 0) {
          let storeDir = readJsonStringAt(lockJson, pathPos);
          if (storeDir.isValid() && storeDir.len > 0) {
            let depPkgJson = readFileToStringView(joinPaths(storeDir, pkgJsonRel));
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

    if (curDirLen <= 0 || (curDirLen == 1 && (curDirData[0] as i32) == '/')) break;
    let nextLen = curDirLen;
    while (nextLen > 0 && (curDirData[nextLen - 1] as i32) != '/') {
      nextLen -= 1;
    }
    if (nextLen > 1 && (curDirData[nextLen - 1] as i32) == '/') {
      nextLen -= 1;
    }
    if (nextLen == curDirLen) break;
    curDirLen = nextLen;
  }

  return emptyStr();
}
