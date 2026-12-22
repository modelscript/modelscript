// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc api [list | all | <ns> | @modelscript/std/<ns>]` — zero-drift public API
// signature lookup parsed directly from `@modelscript/std` barrel `index.ms` files
// and their re-exported sibling `.ms` modules.
// Stage-0 safe: zero generics, no `Class*` pointer arrays, no ternary string literals.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { closeDescriptor } from "@modelscript/std/sys/pal";
import { FileKind, openDirectory, pathKind, readDirectoryRaw } from "@modelscript/std/sys/pal/wasi-fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind, astPoolInit } from "../ir/ast";
import { diagError, diagFlushStructured, diagRegisterFile, diagRegisterFileSource } from "../diag";
import { aotGlrLastArena, ensureAotTablesLoaded, parseWithAot } from "../parse/driver";
import { setLowerFileId } from "../syntax/helpers";
import { lowerGlrCstToAst } from "../syntax/lower";
import { outlineAstToBuffer, outlineFileFilteredToBuffer } from "./outline";

class ApiStrList {
  ptrs: usize*;
  lens: i32*;
  count: i32;
  cap: i32;
}

function strListNew(initialCap: i32): ApiStrList {
  let c = initialCap;
  if (c < 8) c = 8;
  unsafe {
    let pSz = sizeof(usize);
    let ptrs = alloc((c as usize) * pSz) as usize*;
    let lens = alloc((c * 4) as usize) as i32*;
    return ApiStrList { ptrs: ptrs, lens: lens, count: 0, cap: c };
  }
}

function strListPush(list: ApiStrList, s: String): void {
  unsafe {
    if (list.count >= list.cap) {
      let nc = list.cap * 2;
      let pSz = sizeof(usize);
      let np = alloc((nc as usize) * pSz) as usize*;
      copyBytes(np as usize, list.ptrs as usize, (list.cap as usize) * pSz);
      let nl = alloc((nc * 4) as usize) as i32*;
      copyBytes(nl as usize, list.lens as usize, (list.cap * 4) as usize);
      list.ptrs = np;
      list.lens = nl;
      list.cap = nc;
    }
    list.ptrs[list.count] = s.data as usize;
    list.lens[list.count] = s.len as i32;
    list.count += 1;
  }
}

function strListContains(list: ApiStrList, s: String): bool {
  unsafe {
    let i = 0;
    while (i < list.count) {
      let cur = String.new(list.ptrs[i], list.lens[i] as isize);
      if (cur.equals(s)) return true;
      i += 1;
    }
  }
  return false;
}

function strListSort(list: ApiStrList): void {
  unsafe {
    let i = 1;
    while (i < list.count) {
      let keyPtr = list.ptrs[i];
      let keyLen = list.lens[i];
      let keyStr = String.new(keyPtr, keyLen as isize);
      let j = i - 1;
      while (j >= 0) {
        let curStr = String.new(list.ptrs[j], list.lens[j] as isize);
        if (curStr.compare(keyStr) <= 0) break;
        list.ptrs[j + 1] = list.ptrs[j];
        list.lens[j + 1] = list.lens[j];
        j -= 1;
      }
      list.ptrs[j + 1] = keyPtr;
      list.lens[j + 1] = keyLen;
      i += 1;
    }
  }
}

function joinPath(a: String, b: String): String {
  let out = new ByteBuffer((a.len + b.len + 2) as usize);
  if (a.len > 0) {
    out.writeView(a);
    let lastByte = 0;
    unsafe { lastByte = a.data[a.len - 1] as i32; }
    if (lastByte != 47) out.writeByte(47);
  }
  out.writeView(b);
  return out.toView();
}

function dirNameOf(path: String): String {
  let i = path.len - 1;
  while (i >= 0) {
    let ch = 0;
    unsafe { ch = path.data[i] as i32; }
    if (ch == 47) {
      if (i == 0) return "/";
      return path.slice(0, i);
    }
    i -= 1;
  }
  return ".";
}

function normalizeJoinedPath(baseDir: String, relPath: String): String {
  let combined = joinPath(baseDir, relPath);
  let segs = strListNew(16);
  let isAbs = false;
  if (combined.len > 0) {
    unsafe { if ((combined.data[0] as i32) == 47) isAbs = true; }
  }
  let p: isize = 0;
  while (p < combined.len) {
    while (p < combined.len) {
      let c = 0;
      unsafe { c = combined.data[p] as i32; }
      if (c != 47) break;
      p += 1;
    }
    if (p >= combined.len) break;
    let s = p;
    while (p < combined.len) {
      let c = 0;
      unsafe { c = combined.data[p] as i32; }
      if (c == 47) break;
      p += 1;
    }
    let seg = combined.slice(s, p);
    if (seg.equals(".")) {
      continue;
    } else if (seg.equals("..")) {
      if (segs.count > 0) {
        unsafe {
          let lastSeg = String.new(segs.ptrs[segs.count - 1], segs.lens[segs.count - 1] as isize);
          if (!lastSeg.equals("..")) {
            segs.count -= 1;
            continue;
          }
        }
      }
      if (!isAbs) strListPush(segs, seg);
    } else {
      strListPush(segs, seg);
    }
  }
  let out = new ByteBuffer((combined.len + 8) as usize);
  if (isAbs) out.writeByte(47);
  unsafe {
    let i = 0;
    while (i < segs.count) {
      if (i > 0) out.writeByte(47);
      out.writeBytes(segs.ptrs[i] as u8*, segs.lens[i] as isize);
      i += 1;
    }
  }
  if (out.len == 0) return ".";
  return out.toView();
}

function isRegularFile(path: String): bool {
  return pathKind(path.data as usize, path.len as usize) == (FileKind.Regular as i32);
}

function isDirectoryPath(path: String): bool {
  return pathKind(path.data as usize, path.len as usize) == (FileKind.Directory as i32);
}

function resolveStdSrcRoot(): String {
  let c1: String = "native/packages/std/src";
  if (isDirectoryPath(c1)) return c1;
  let c2: String = "packages/std/src";
  if (isDirectoryPath(c2)) return c2;
  let c3: String = "../packages/std/src";
  if (isDirectoryPath(c3)) return c3;
  return String.new(0, 0);
}

function copyArenaString(s: String): String {
  let buf = alloc((s.len + 1) as usize);
  copyBytes(buf, s.data as usize, s.len as usize);
  unsafe { (buf as u8*)[s.len] = 0 as u8; }
  return String.new(buf, s.len);
}

function collectNamespacesInDir(stdRoot: String, relPrefix: String, out: ApiStrList, depth: i32): void {
  if (depth > 2) return;
  let dirPath = stdRoot;
  if (relPrefix.len > 0) dirPath = joinPath(stdRoot, relPrefix);
  let fd = openDirectory(dirPath.data as usize, dirPath.len as usize);
  if (fd < 0) return;

  let bufCap = 16384;
  unsafe {
    let buf = alloc(bufCap as usize) as u8*;
    let cookie: i64 = 0 as i64;
    while (true) {
      let used = readDirectoryRaw(fd, buf as usize, bufCap as usize, cookie);
      if (used <= 0) break;
      let off = 0;
      let advanced = false;
      while (off + 24 <= used) {
        let dNext = ((buf as usize) + (off as usize)) as i64*;
        let nextCookie = dNext[0];
        let dNamlen = (((buf as usize) + (off as usize) + 16) as u32*)[0] as i32;
        let dType = buf[off + 20] as i32;
        if (off + 24 + dNamlen > used) break;
        cookie = nextCookie;
        advanced = true;
        let rawName = String.new((buf as usize) + (off as usize) + 24, dNamlen as isize);
        let isDot = rawName.len == 1 && rawName.data[0] == 46u8;
        let isDotDot = rawName.len == 2 && rawName.data[0] == 46u8 && rawName.data[1] == 46u8;
        if (!isDot && !isDotDot && dNamlen > 0 && dType == (FileKind.Directory as i32)) {
          let nameCopy = copyArenaString(rawName);
          let nsName = nameCopy;
          if (relPrefix.len > 0) nsName = joinPath(relPrefix, nameCopy);
          let fullDir = joinPath(stdRoot, nsName);
          let idxFile = joinPath(fullDir, "index.ms");
          if (isRegularFile(idxFile)) {
            strListPush(out, nsName);
            // Recurse into domain/* so nested domain barrels are listed too.
            if (depth == 0 && nameCopy.equals("domain")) {
              collectNamespacesInDir(stdRoot, nsName, out, depth + 1);
            }
          }
        }
        off += 24 + dNamlen;
      }
      if (!advanced) break;
    }
  }
  closeDescriptor(fd);
}

function resolveReexportTarget(curFilePath: String, modSpec: String): String {
  let baseDir = dirNameOf(curFilePath);
  let resolved = normalizeJoinedPath(baseDir, modSpec);
  if (resolved.endsWith(".ms")) {
    if (isRegularFile(resolved)) return resolved;
    return String.new(0, 0);
  }
  let msFile = new ByteBuffer((resolved.len + 4) as usize);
  msFile.writeView(resolved);
  msFile.writeString(".ms" as u8*);
  let msPath = msFile.toView();
  if (isRegularFile(msPath)) return msPath;
  let idxPath = joinPath(resolved, "index.ms");
  if (isRegularFile(idxPath)) return idxPath;
  return String.new(0, 0);
}

function hasReexportDecls(prog: AstNode): bool {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Import && cur.intVal == 1 && cur.nameLen > 0) return true;
    cur = cur.next;
  }
  return false;
}

function expandBarrelFile(
  filePath: String,
  stdRoot: String,
  out: ByteBuffer,
  visited: ApiStrList,
  filterPtrs: usize*,
  filterLens: i32*,
  filterCount: i32,
  depth: i32
): i32 {
  if (depth > 4) return 0;
  if (strListContains(visited, filePath)) return 0;
  strListPush(visited, filePath);

  let src = readFileToStringView(filePath);
  if (!src.isValid() || src.len < 0) return 0;
  let fid = diagRegisterFile(filePath);
  diagRegisterFileSource(fid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) return 0;
  setLowerFileId(fid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);

  let emitted = 0;
  let relLabel = filePath;
  if (stdRoot.len > 0 && filePath.startsWith(stdRoot) && filePath.len > stdRoot.len + 1) {
    relLabel = filePath.slice(stdRoot.len + 1, filePath.len);
  }

  // Emit any direct declarations exported from this file itself.
  let directCount = outlineAstToBuffer(prog, src, relLabel, out, filterPtrs, filterLens, filterCount);
  emitted += directCount;

  // Follow `export { ... } from "./..."` and `export * from "./..."` re-exports.
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Import && cur.intVal == 1 && cur.nameLen > 0) {
      let modSpec = cur.nameView();
      let isRel = modSpec.startsWith("./") || modSpec.startsWith("../");
      if (isRel) {
        let targetPath = resolveReexportTarget(filePath, modSpec);
        if (targetPath.len > 0) {
          let targetLabel = targetPath;
          if (stdRoot.len > 0 && targetPath.startsWith(stdRoot) && targetPath.len > stdRoot.len + 1) {
            targetLabel = targetPath.slice(stdRoot.len + 1, targetPath.len);
          }
          if (cur.firstChild == null) {
            // Wildcard `export * from "./..."`
            emitted += expandBarrelFile(targetPath, stdRoot, out, visited, filterPtrs, filterLens, filterCount, depth + 1);
          } else {
            // Named `export { A, B } from "./..."`
            let specList = strListNew(16);
            let sp = cur.firstChild;
            while (sp != null) {
              if (sp.kind == NodeKind.Prop && sp.extLen > 0) {
                let sym = sp.extView();
                let keep = filterCount == 0;
                if (!keep) {
                  let fList = ApiStrList { ptrs: filterPtrs, lens: filterLens, count: filterCount, cap: filterCount };
                  if (strListContains(fList, sym)) keep = true;
                  else if (sp.nameLen > 0 && strListContains(fList, sp.nameView())) keep = true;
                }
                if (keep) strListPush(specList, sym);
              }
              sp = sp.next;
            }
            if (specList.count > 0) {
              let tRc = outlineFileFilteredToBuffer(targetPath, targetLabel, out, specList.ptrs, specList.lens, specList.count);
              if (tRc > 0) emitted += tRc;
            }
          }
        }
      }
    }
    cur = cur.next;
  }

  return emitted;
}

function collectBarrelSymbols(filePath: String, outSyms: ApiStrList, visited: ApiStrList, depth: i32): void {
  if (depth > 3) return;
  if (strListContains(visited, filePath)) return;
  strListPush(visited, filePath);

  let src = readFileToStringView(filePath);
  if (!src.isValid() || src.len < 0) return;
  let fid = diagRegisterFile(filePath);
  diagRegisterFileSource(fid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) return;
  setLowerFileId(fid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);

  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Import && cur.intVal == 1 && cur.nameLen > 0) {
      if (cur.firstChild != null) {
        let sp: AstNode? = cur.firstChild;
        while (sp != null) {
          if (sp.kind == NodeKind.Prop) {
            let sym = sp.extView();
            if (sp.nameLen > 0) sym = sp.nameView();
            if (sym.len > 0) strListPush(outSyms, sym);
          }
          sp = sp.next;
        }
      } else {
        let modSpec = cur.nameView();
        if (modSpec.startsWith("./") || modSpec.startsWith("../")) {
          let targetPath = resolveReexportTarget(filePath, modSpec);
          if (targetPath.len > 0) {
            collectBarrelSymbols(targetPath, outSyms, visited, depth + 1);
          }
        }
      }
    } else if (cur.isExport() && cur.nameLen > 0) {
      strListPush(outSyms, cur.nameView());
    }
    cur = cur.next;
  }
}

function runApiList(stdRoot: String): i32 {
  let namespaces = strListNew(64);
  collectNamespacesInDir(stdRoot, "", namespaces, 0);
  strListSort(namespaces);

  let out = new ByteBuffer(2048);
  unsafe {
    let i = 0;
    while (i < namespaces.count) {
      out.writeString("@modelscript/std/" as u8*);
      out.writeBytes(namespaces.ptrs[i] as u8*, namespaces.lens[i] as isize);
      out.writeByte(10);
      i += 1;
    }
  }
  print(out.data as usize, out.len as usize);
  return 0;
}

function runApiAll(stdRoot: String): i32 {
  astPoolInit();
  if (!ensureAotTablesLoaded()) {
    diagError("failed to load grammar tables for api");
    diagFlushStructured();
    return 2;
  }
  let namespaces = strListNew(64);
  collectNamespacesInDir(stdRoot, "", namespaces, 0);
  strListSort(namespaces);

  let out = new ByteBuffer(16384);
  unsafe {
    let i = 0;
    while (i < namespaces.count) {
      let ns = String.new(namespaces.ptrs[i], namespaces.lens[i] as isize);
      let idxPath = joinPath(joinPath(stdRoot, ns), "index.ms");
      let syms = strListNew(64);
      let visited = strListNew(16);
      collectBarrelSymbols(idxPath, syms, visited, 0);
      out.writeString("@modelscript/std/" as u8*);
      out.writeView(ns);
      out.writeString(": " as u8*);
      let limit = syms.count;
      let truncated = false;
      if (limit > 24) {
        limit = 24;
        truncated = true;
      }
      let j = 0;
      while (j < limit) {
        if (j > 0) out.writeString(", " as u8*);
        out.writeBytes(syms.ptrs[j] as u8*, syms.lens[j] as isize);
        j += 1;
      }
      if (truncated) {
        out.writeString(", ... (+" as u8*);
        out.writeDecimalI32(syms.count - limit);
        out.writeString(")" as u8*);
      }
      out.writeByte(10);
      i += 1;
    }
  }
  print(out.data as usize, out.len as usize);
  return 0;
}

function normalizeModuleArg(moduleArg: String): String {
  let ns = moduleArg.trim();
  let prefix: String = "@modelscript/std/";
  if (ns.startsWith(prefix)) {
    ns = ns.slice(prefix.len, ns.len);
  }
  while (ns.len > 0) {
    let lastByte = 0;
    unsafe { lastByte = ns.data[ns.len - 1] as i32; }
    if (lastByte != 47) break;
    ns = ns.slice(0, ns.len - 1);
  }
  return ns;
}

export function runCliApi(moduleArg: String): i32 {
  let stdRoot = resolveStdSrcRoot();
  if (stdRoot.len <= 0) {
    diagError("failed to locate @modelscript/std/src directory");
    diagFlushStructured();
    return 2;
  }

  let trimmed = moduleArg.trim();
  if (trimmed.len == 0 || trimmed.equals("list")) {
    return runApiList(stdRoot);
  }
  if (trimmed.equals("all")) {
    return runApiAll(stdRoot);
  }

  let ns = normalizeModuleArg(trimmed);
  if (ns.len == 0) {
    return runApiList(stdRoot);
  }

  let candidateDir = joinPath(stdRoot, ns);
  let targetFile = joinPath(candidateDir, "index.ms");
  if (!isRegularFile(targetFile)) {
    let directFileBuf = new ByteBuffer((candidateDir.len + 4) as usize);
    directFileBuf.writeView(candidateDir);
    directFileBuf.writeString(".ms" as u8*);
    let directFile = directFileBuf.toView();
    if (isRegularFile(directFile)) {
      targetFile = directFile;
    } else {
      let msg = new ByteBuffer(256);
      msg.writeString("error: unknown std namespace '@modelscript/std/" as u8*);
      msg.writeView(ns);
      msg.writeString("'\n" as u8*);
      printError(msg.data as usize, msg.len as usize);
      return 1;
    }
  }

  astPoolInit();
  if (!ensureAotTablesLoaded()) {
    diagError("failed to load grammar tables for api");
    diagFlushStructured();
    return 2;
  }

  let out = new ByteBuffer(8192);
  out.writeString("// @modelscript/std/" as u8*);
  out.writeView(ns);
  out.writeByte(10);

  let visited = strListNew(32);
  let _ = expandBarrelFile(targetFile, stdRoot, out, visited, 0 as usize*, 0 as i32*, 0, 0);
  print(out.data as usize, out.len as usize);
  return 0;
}
