import { s0Alloc, host_eprint, host_exit, host_read_file, sliceEq } from "./arena";
import {
  AstNode,
  NK_BLOCK,
  NK_CALL,
  NK_COMPTIME_IF,
  NK_ENUM,
  NK_EXPR_STMT,
  NK_FN,
  NK_FOR,
  NK_FSTR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPL,
  NK_IMPORT,
  NK_JUMP,
  NK_LAMBDA,
  NK_LET,
  NK_MATCH,
  NK_PROGRAM,
  NK_RETURN,
  NK_DEFER,
  NK_SLICE,
  NK_SPREAD,
  NK_TERNARY,
  NK_THROW,
  NK_TRY,
  NK_WITH,
  NK_NEW_EXPR,
  NK_DELETE_STMT,
  NK_UNARY,
  NK_BINARY,
  NK_ASSIGN,
  NK_COALESCE,
  NK_COMP,
  NK_ENTITY,
  NK_FOR_IN,
  NK_METACLASS,
  NK_OPT_MEMBER,
  NK_QUERY,
  NK_CLASS,
  NK_STRUCT,
  NK_MEMBER,
  NK_INDEX,
  NK_CAST,
  NK_RANGE,
  NK_RECORD_LIT,
  NK_ARRAY_LIT,
  NK_PROP,
  NK_WHILE,
  NK_PARAM,
  NK_FIELD,
  NK_TYPE_NAMED,
  appendChild,
  newNode,
} from "./ast";
import { tokenize } from "./lexer";
import { parseProgram } from "./parser";

@reference
struct LoadedPath {
  ptr: usize;
  len: i32;
  next: usize;
}

@reference
struct PrivSym {
  oldPtr: usize;
  oldLen: i32;
  newPtr: usize;
  newLen: i32;
  next: usize;
}

@reference
struct ModAlias {
  modPtr: usize;
  modLen: i32;
  aliasPtr: usize;
  aliasLen: i32;
  targetPtr: usize;
  targetLen: i32;
  next: usize;
}

@reference
struct ImportMap {
  declPtr: usize;
  pathPtr: usize;
  pathLen: i32;
  next: usize;
}

let firstLoaded: usize = 0;
let firstModAlias: usize = 0;
let nextModuleId: i32 = 0;
let gHasFstr: i32 = 0;

export function resetLoadedModules(): void {
  firstLoaded = 0;
  firstModAlias = 0;
  nextModuleId = 0;
  gHasFstr = 0;
}

function addModAlias(modPtr: usize, modLen: i32, aliasPtr: usize, aliasLen: i32, targetPtr: usize, targetLen: i32): void {
  if (aliasLen <= 0 || targetLen <= 0 || sliceEq(aliasPtr, aliasLen, targetPtr, targetLen)) return;
  let cur = firstModAlias;
  while (cur != 0) {
    let ma = changetype<ModAlias>(cur);
    if (sliceEq(ma.modPtr, ma.modLen, modPtr, modLen) && sliceEq(ma.aliasPtr, ma.aliasLen, aliasPtr, aliasLen)) {
      ma.targetPtr = targetPtr;
      ma.targetLen = targetLen;
      return;
    }
    cur = ma.next;
  }
  let maPtr = s0Alloc(sizeof(ModAlias));
  let ma = changetype<ModAlias>(maPtr);
  ma.modPtr = modPtr;
  ma.modLen = modLen;
  ma.aliasPtr = aliasPtr;
  ma.aliasLen = aliasLen;
  ma.targetPtr = targetPtr;
  ma.targetLen = targetLen;
  ma.next = firstModAlias;
  firstModAlias = maPtr;
}

function findModAlias(modPtr: usize, modLen: i32, aliasPtr: usize, aliasLen: i32): usize {
  let cur = firstModAlias;
  while (cur != 0) {
    let ma = changetype<ModAlias>(cur);
    if (sliceEq(ma.modPtr, ma.modLen, modPtr, modLen) && sliceEq(ma.aliasPtr, ma.aliasLen, aliasPtr, aliasLen)) {
      return cur;
    }
    cur = ma.next;
  }
  return 0;
}

function resolveImportMap(head: usize, declPtr: usize): usize {
  let cur = head;
  while (cur != 0) {
    let im = changetype<ImportMap>(cur);
    if (im.declPtr == declPtr) return cur;
    cur = im.next;
  }
  return 0;
}

function resolveTargetAlias(head: usize, ptr: usize, len: i32, outLenPtr: usize): usize {
  let curPtr = ptr;
  let curLen = len;
  let steps = 0;
  while (steps < 8) {
    let psPtr = findPrivSym(head, curPtr, curLen);
    if (psPtr == 0) break;
    let ps = changetype<PrivSym>(psPtr);
    if (sliceEq(ps.newPtr, ps.newLen, curPtr, curLen)) break;
    curPtr = ps.newPtr;
    curLen = ps.newLen;
    steps += 1;
  }
  store<i32>(outLenPtr, curLen);
  return curPtr;
}

function pushAlias(head: usize, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): usize {
  if (oldLen <= 0 || newLen <= 0 || sliceEq(oldPtr, oldLen, newPtr, newLen)) return head;
  let psPtr = s0Alloc(sizeof(PrivSym));
  let ps = changetype<PrivSym>(psPtr);
  ps.oldPtr = oldPtr;
  ps.oldLen = oldLen;
  ps.newPtr = newPtr;
  ps.newLen = newLen;
  ps.next = head;
  return psPtr;
}

function hasFstrInAst(nodePtr: usize, depth: i32): bool {
  if (nodePtr == 0 || depth > 128) return false;
  let n = changetype<AstNode>(nodePtr);
  if (n.kind == NK_FSTR) return true;
  if (n.left != 0 && hasFstrInAst(n.left, depth + 1)) return true;
  if (n.right != 0 && hasFstrInAst(n.right, depth + 1)) return true;
  if (n.extra != 0 && (n.kind == NK_IF || n.kind == NK_TERNARY || n.kind == NK_FOR || n.kind == NK_COMPTIME_IF)) {
    if (hasFstrInAst(n.extra, depth + 1)) return true;
  }
  let c = n.firstChild;
  while (c != 0) {
    if (hasFstrInAst(c, depth + 1)) return true;
    c = changetype<AstNode>(c).next;
  }
  return false;
}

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
  let lpPtr = s0Alloc(sizeof(LoadedPath));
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

function buildImportPath(basePtr: usize, baseLen: i32, relPtr: usize, relLen: i32, ext0: i32, ext1: i32, ext2: i32, outLenPtr: usize): usize {
  let dirLen = dirnameLen(basePtr, baseLen);
  let rStart = 0;
  while (rStart < relLen) {
    if (
      rStart + 2 <= relLen &&
      load<u8>(relPtr + (rStart as usize)) == 46 &&
      load<u8>(relPtr + ((rStart + 1) as usize)) == 47
    ) {
      rStart += 2;
    } else if (
      rStart + 3 <= relLen &&
      load<u8>(relPtr + (rStart as usize)) == 46 &&
      load<u8>(relPtr + ((rStart + 1) as usize)) == 46 &&
      load<u8>(relPtr + ((rStart + 2) as usize)) == 47
    ) {
      rStart += 3;
      if (dirLen > 0) {
        dirLen = dirnameLen(basePtr, dirLen - 1);
      }
    } else {
      break;
    }
  }
  let cleanRelLen = relLen - rStart;
  let totalLen = dirLen + cleanRelLen + 3;
  let buf = s0Alloc(totalLen + 1);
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
  store<u8>(buf + ((dirLen + cleanRelLen) as usize), ext0 as u8);
  store<u8>(buf + ((dirLen + cleanRelLen + 1) as usize), ext1 as u8);
  store<u8>(buf + ((dirLen + cleanRelLen + 2) as usize), ext2 as u8);
  store<i32>(outLenPtr, totalLen);
  return buf;
}

function readWholeFile(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  let cap = 262144;
  while (true) {
    let buf = s0Alloc(cap);
    let n = host_read_file(pathPtr, pathLen, buf, cap);
    if (n == -2) {
      cap = cap * 2;
      continue;
    }
    store<i32>(outLenPtr, n);
    return buf;
  }
}

function makeMangledName(modId: i32, ptr: usize, len: i32, outLenPtr: usize): usize {
  let buf = s0Alloc(len + 16);
  store<u8>(buf, 95);     // '_'
  store<u8>(buf + 1, 109); // 'm'
  let pos = 2;
  if (modId == 0) {
    store<u8>(buf + 2, 48);
    pos = 3;
  } else {
    let tmp = s0Alloc(12);
    let ti = 0;
    let v = modId;
    while (v > 0) {
      store<u8>(tmp + (ti as usize), (48 + (v % 10)) as u8);
      ti += 1;
      v = v / 10;
    }
    while (ti > 0) {
      ti -= 1;
      store<u8>(buf + (pos as usize), load<u8>(tmp + (ti as usize)));
      pos += 1;
    }
  }
  store<u8>(buf + (pos as usize), 95); // '_'
  pos += 1;
  let i = 0;
  while (i < len) {
    store<u8>(buf + ((pos + i) as usize), load<u8>(ptr + (i as usize)));
    i += 1;
  }
  store<i32>(outLenPtr, pos + len);
  return buf;
}

function findPrivSym(head: usize, ptr: usize, len: i32): usize {
  let cur = head;
  while (cur != 0) {
    let ps = changetype<PrivSym>(cur);
    if (sliceEq(ps.oldPtr, ps.oldLen, ptr, len)) return cur;
    cur = ps.next;
  }
  return 0;
}

function mangleAstRefs(nodePtr: usize, privHead: usize): void {
  mangleAstRefsMode(nodePtr, privHead, 0);
}

function mangleAstRefsMode(nodePtr: usize, privHead: usize, includeTypes: i32): void {
  if (nodePtr == 0 || privHead == 0) return;
  let node = changetype<AstNode>(nodePtr);
  let k = node.kind;

  if (k == NK_IDENT) {
    let psPtr = findPrivSym(privHead, node.namePtr, node.nameLen);
    if (psPtr != 0) {
      let ps = changetype<PrivSym>(psPtr);
      node.namePtr = ps.newPtr;
      node.nameLen = ps.newLen;
    }
    return;
  }
  if (k == NK_TYPE_NAMED) {
    if (includeTypes != 0) {
      let psPtr = findPrivSym(privHead, node.namePtr, node.nameLen);
      if (psPtr != 0) {
        let ps = changetype<PrivSym>(psPtr);
        node.namePtr = ps.newPtr;
        node.nameLen = ps.newLen;
      }
      let tc = node.firstChild;
      while (tc != 0) { mangleAstRefsMode(tc, privHead, includeTypes); tc = changetype<AstNode>(tc).next; }
    }
    return;
  }
  if (k == NK_STRUCT || k == NK_CLASS) {
    if (includeTypes != 0 && node.typeNode != 0) mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    let c = node.firstChild;
    while (c != 0) { mangleAstRefsMode(c, privHead, includeTypes); c = changetype<AstNode>(c).next; }
    return;
  }
  if (k == NK_FIELD) {
    if (includeTypes != 0 && node.typeNode != 0) mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    return;
  }
  if (k == NK_PARAM) {
    if (includeTypes != 0 && node.typeNode != 0) mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    if (node.right != 0) mangleAstRefsMode(node.right, privHead, includeTypes);
    return;
  }
  if (k == NK_BLOCK || k == NK_ARRAY_LIT || k == NK_RECORD_LIT || k == NK_METACLASS || k == NK_ENTITY || k == NK_ENUM || k == NK_FSTR) {
    if (k == NK_RECORD_LIT) {
      mangleAstRefsMode(node.left, privHead, includeTypes);
      if (includeTypes != 0 && node.extra != 0) mangleAstRefsMode(node.extra, privHead, includeTypes);
    }
    let c = node.firstChild;
    while (c != 0) { mangleAstRefsMode(c, privHead, includeTypes); c = changetype<AstNode>(c).next; }
    return;
  }
  if (k == NK_MATCH) {
    mangleAstRefsMode(node.left, privHead, includeTypes);
    let c = node.firstChild;
    while (c != 0) { mangleAstRefsMode(c, privHead, includeTypes); c = changetype<AstNode>(c).next; }
    return;
  }
  if (k == NK_PROP) {
    if (includeTypes != 0 && node.typeNode != 0) mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    mangleAstRefsMode(node.left, privHead, includeTypes);
    mangleAstRefsMode(node.right, privHead, includeTypes);
    return;
  }
  if (k == NK_FN) {
    if (includeTypes != 0) {
      if (node.extra != 0) mangleAstRefsMode(node.extra, privHead, includeTypes);
      if (node.throwsType != 0) mangleAstRefsMode(node.throwsType, privHead, includeTypes);
      let pc = node.firstChild;
      while (pc != 0) { mangleAstRefsMode(pc, privHead, includeTypes); pc = changetype<AstNode>(pc).next; }
    }
    mangleAstRefsMode(node.right, privHead, includeTypes);
    return;
  }
  if (k == NK_GLOBAL_LET || k == NK_LET) {
    if (includeTypes != 0 && node.typeNode != 0) mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    mangleAstRefsMode(node.right, privHead, includeTypes);
    return;
  }
  if (k == NK_CAST) {
    if (includeTypes != 0 && node.typeNode != 0) mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    mangleAstRefsMode(node.left, privHead, includeTypes);
    return;
  }
  if (k == NK_RETURN || k == NK_DEFER || k == NK_EXPR_STMT || k == NK_UNARY || k == NK_SPREAD || k == NK_THROW) { mangleAstRefsMode(node.left, privHead, includeTypes); return; }
  if (k == NK_IF || k == NK_COMPTIME_IF || k == NK_TERNARY || k == NK_COMP || k == NK_SLICE) {
    mangleAstRefsMode(node.left, privHead, includeTypes);
    mangleAstRefsMode(node.right, privHead, includeTypes);
    mangleAstRefsMode(node.extra, privHead, includeTypes);
    return;
  }
  if (k == NK_LAMBDA) {
    mangleAstRefsMode(node.right, privHead, includeTypes);
    return;
  }
  if (k == NK_QUERY) {
    mangleAstRefsMode(node.left, privHead, includeTypes);
    mangleAstRefsMode(node.right, privHead, includeTypes);
    let qc = node.firstChild;
    while (qc != 0) {
      let qn = changetype<AstNode>(qc);
      mangleAstRefsMode(qn.left, privHead, includeTypes);
      mangleAstRefsMode(qn.right, privHead, includeTypes);
      qc = qn.next;
    }
    return;
  }
  if (k == NK_IMPL) {
    mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    let c = node.firstChild;
    while (c != 0) {
      mangleAstRefsMode(c, privHead, includeTypes);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_NEW_EXPR) {
    mangleAstRefsMode(node.typeNode, privHead, includeTypes);
    mangleAstRefsMode(node.extra, privHead, includeTypes);
    let c = node.firstChild;
    while (c != 0) {
      mangleAstRefsMode(c, privHead, includeTypes);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_DELETE_STMT) {
    mangleAstRefsMode(node.left, privHead, includeTypes);
    mangleAstRefsMode(node.extra, privHead, includeTypes);
    return;
  }
  if (k == NK_WHILE || k == NK_BINARY || k == NK_ASSIGN || k == NK_INDEX || k == NK_COALESCE || k == NK_RANGE || k == NK_FOR_IN || k == NK_TRY || k == NK_WITH) {
    mangleAstRefsMode(node.left, privHead, includeTypes);
    mangleAstRefsMode(node.right, privHead, includeTypes);
    return;
  }
  if (k == NK_FOR) {
    mangleAstRefsMode(node.extra, privHead, includeTypes);
    mangleAstRefsMode(node.left, privHead, includeTypes);
    mangleAstRefsMode(node.right, privHead, includeTypes);
    mangleAstRefsMode(node.firstChild, privHead, includeTypes);
    return;
  }
  if (k == NK_MEMBER || k == NK_OPT_MEMBER) { mangleAstRefsMode(node.left, privHead, includeTypes); return; }
  if (k == NK_CALL) {
    mangleAstRefsMode(node.left, privHead, includeTypes);
    if (includeTypes != 0 && node.extra != 0) mangleAstRefsMode(node.extra, privHead, includeTypes);
    let a = node.firstChild;
    while (a != 0) { mangleAstRefsMode(a, privHead, includeTypes); a = changetype<AstNode>(a).next; }
    return;
  }
  if (k == NK_JUMP) {
    mangleAstRefsMode(node.left, privHead, includeTypes);
    let a = node.firstChild;
    while (a != 0) { mangleAstRefsMode(a, privHead, includeTypes); a = changetype<AstNode>(a).next; }
    if (node.right != 0) mangleAstRefsMode(node.right, privHead, includeTypes);
    return;
  }
}

export function loadModule(pathPtr: usize, pathLen: i32, mergedProg: usize): void {
  if (isLoaded(pathPtr, pathLen)) return;
  markLoaded(pathPtr, pathLen);

  let lenOut = s0Alloc(4);
  let srcBuf = readWholeFile(pathPtr, pathLen, lenOut);
  let srcLen = load<i32>(lenOut);
  if (srcLen < 0) {
    host_eprint(pathPtr, pathLen);
    host_exit(2);
    return;
  }

  let stream = tokenize(srcBuf, srcLen);
  let progPtr = parseProgram(stream);
  let prog = changetype<AstNode>(progPtr);
  let modId = nextModuleId;
  nextModuleId += 1;

  // Scope non-exported functions & globals to this module
  let privHead: usize = 0;
  let mCur = prog.firstChild;
  while (mCur != 0) {
    let md = changetype<AstNode>(mCur);
    if (
      ((md.kind == NK_FN && (md.op & 3) == 0) || (md.kind == NK_GLOBAL_LET && (md.op & 1) == 0)) &&
      md.nameLen > 0
    ) {
      let newLenOut = s0Alloc(4);
      let newPtr = makeMangledName(modId, md.namePtr, md.nameLen, newLenOut);
      let newLen = load<i32>(newLenOut);
      let psPtr = s0Alloc(sizeof(PrivSym));
      let ps = changetype<PrivSym>(psPtr);
      ps.oldPtr = md.namePtr;
      ps.oldLen = md.nameLen;
      ps.newPtr = newPtr;
      ps.newLen = newLen;
      ps.next = privHead;
      privHead = psPtr;
      md.namePtr = newPtr;
      md.nameLen = newLen;
    }
    mCur = md.next;
  }
  if (privHead != 0) {
    mCur = prog.firstChild;
    while (mCur != 0) {
      mangleAstRefs(mCur, privHead);
      mCur = changetype<AstNode>(mCur).next;
    }
  }
  if (gHasFstr == 0) {
    mCur = prog.firstChild;
    while (mCur != 0) {
      if (changetype<AstNode>(mCur).kind != NK_IMPORT && hasFstrInAst(mCur, 0)) {
        gHasFstr = 1;
        break;
      }
      mCur = changetype<AstNode>(mCur).next;
    }
  }

  // First pass: load imports depth-first (workspace @modelscript/<pkg>/<subpath>, or relative .ms/.ts)
  let impMapHead: usize = 0;
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_IMPORT && decl.intVal != 3) {
      let resolvedPtr: usize = 0;
      let resolvedLen: i32 = 0;
      let handledPkg = false;
      if (decl.nameLen > 14 && load<u8>(decl.namePtr) == 64) {
        // Resolve `@scope/<pkg>/<subpath>` -> `packages/<pkg>/src/<subpath>.ms`
        let s1: i32 = -1;
        let s2: i32 = -1;
        for (let si: i32 = 1; si < decl.nameLen; si++) {
          if (load<u8>(decl.namePtr + (si as usize)) == 47) {
            if (s1 < 0) s1 = si;
            else { s2 = si; break; }
          }
        }
        if (s1 > 0 && s2 > s1 + 1 && s2 + 1 < decl.nameLen) {
          let pkgLen = s2 - (s1 + 1);
          let subLen = decl.nameLen - (s2 + 1);
          let baseLen = 9 + pkgLen + 5 + subLen; // "packages/" + pkg + "/src/" + sub
          let outBuf = s0Alloc(baseLen + 16);
          store<u8>(outBuf + 0, 112); store<u8>(outBuf + 1, 97); store<u8>(outBuf + 2, 99);
          store<u8>(outBuf + 3, 107); store<u8>(outBuf + 4, 97); store<u8>(outBuf + 5, 103);
          store<u8>(outBuf + 6, 101); store<u8>(outBuf + 7, 115); store<u8>(outBuf + 8, 47);
          for (let i: i32 = 0; i < pkgLen; i++) store<u8>(outBuf + ((9 + i) as usize), load<u8>(decl.namePtr + ((s1 + 1 + i) as usize)));
          let m = (9 + pkgLen) as usize;
          store<u8>(outBuf + m, 47); store<u8>(outBuf + m + 1, 115); store<u8>(outBuf + m + 2, 114);
          store<u8>(outBuf + m + 3, 99); store<u8>(outBuf + m + 4, 47);
          for (let i: i32 = 0; i < subLen; i++) store<u8>(outBuf + ((14 + pkgLen + i) as usize), load<u8>(decl.namePtr + ((s2 + 1 + i) as usize)));
          let e = baseLen as usize;
          let probeBuf = s0Alloc(16);
          // 1. Try <base>.ms
          store<u8>(outBuf + e, 46); store<u8>(outBuf + e + 1, 109); store<u8>(outBuf + e + 2, 115);
          let pr1 = host_read_file(outBuf, baseLen + 3, probeBuf, 16);
          if (pr1 >= 0 || pr1 == -2) {
            resolvedPtr = outBuf; resolvedLen = baseLen + 3;
            loadModule(outBuf, baseLen + 3, mergedProg);
          } else {
            // 2. Try <base>/index.ms
            store<u8>(outBuf + e, 47); store<u8>(outBuf + e + 1, 105); store<u8>(outBuf + e + 2, 110);
            store<u8>(outBuf + e + 3, 100); store<u8>(outBuf + e + 4, 101); store<u8>(outBuf + e + 5, 120);
            store<u8>(outBuf + e + 6, 46); store<u8>(outBuf + e + 7, 109); store<u8>(outBuf + e + 8, 115);
            let pr2 = host_read_file(outBuf, baseLen + 9, probeBuf, 16);
            if (pr2 >= 0 || pr2 == -2) {
              resolvedPtr = outBuf; resolvedLen = baseLen + 9;
              loadModule(outBuf, baseLen + 9, mergedProg);
            } else {
              // 3. Try <base>/wasi.ms (PAL target fallback for bootstrap)
              store<u8>(outBuf + e, 47); store<u8>(outBuf + e + 1, 119); store<u8>(outBuf + e + 2, 97);
              store<u8>(outBuf + e + 3, 115); store<u8>(outBuf + e + 4, 105); store<u8>(outBuf + e + 5, 46);
              store<u8>(outBuf + e + 6, 109); store<u8>(outBuf + e + 7, 115);
              let pr3 = host_read_file(outBuf, baseLen + 8, probeBuf, 16);
              if (pr3 >= 0 || pr3 == -2) {
                resolvedPtr = outBuf; resolvedLen = baseLen + 8;
                loadModule(outBuf, baseLen + 8, mergedProg);
              } else {
                // 4. Try <parent>/wasi-<cap>.ms for `@modelscript/std/sys/pal/<cap>`
                //    where <cap> is one of fs, net, env, random, time, poll.
                let matchedPal = false;
                let lastSlash: i32 = -1;
                for (let i: i32 = 0; i < baseLen; i++) {
                  if (load<u8>(outBuf + (i as usize)) == 47) lastSlash = i;
                }
                if (lastSlash >= 8 && lastSlash + 1 < baseLen) {
                  let pfx = outBuf + ((lastSlash - 8) as usize);
                  let capPtr = outBuf + ((lastSlash + 1) as usize);
                  let capLen = baseLen - (lastSlash + 1);
                  let isSysPal = (
                    load<u8>(pfx) == 47 && load<u8>(pfx + 1) == 115 && load<u8>(pfx + 2) == 121 &&
                    load<u8>(pfx + 3) == 115 && load<u8>(pfx + 4) == 47 && load<u8>(pfx + 5) == 112 &&
                    load<u8>(pfx + 6) == 97 && load<u8>(pfx + 7) == 108 && load<u8>(pfx + 8) == 47
                  );
                  let isPalCap = false;
                  if (isSysPal) {
                    // "fs", "net", "env", "time", "poll", "random"
                    if (capLen == 2 && load<u8>(capPtr) == 102 && load<u8>(capPtr + 1) == 115) isPalCap = true;
                    else if (capLen == 3 && load<u8>(capPtr) == 110 && load<u8>(capPtr + 1) == 101 && load<u8>(capPtr + 2) == 116) isPalCap = true;
                    else if (capLen == 3 && load<u8>(capPtr) == 101 && load<u8>(capPtr + 1) == 110 && load<u8>(capPtr + 2) == 118) isPalCap = true;
                    else if (capLen == 4 && load<u8>(capPtr) == 116 && load<u8>(capPtr + 1) == 105 && load<u8>(capPtr + 2) == 109 && load<u8>(capPtr + 3) == 101) isPalCap = true;
                    else if (capLen == 4 && load<u8>(capPtr) == 112 && load<u8>(capPtr + 1) == 111 && load<u8>(capPtr + 2) == 108 && load<u8>(capPtr + 3) == 108) isPalCap = true;
                    else if (capLen == 6 && load<u8>(capPtr) == 114 && load<u8>(capPtr + 1) == 97 && load<u8>(capPtr + 2) == 110 && load<u8>(capPtr + 3) == 100 && load<u8>(capPtr + 4) == 111 && load<u8>(capPtr + 5) == 109) isPalCap = true;
                  }
                  if (isPalCap) {
                    let wasiBuf = s0Alloc(baseLen + 16);
                    for (let i: i32 = 0; i <= lastSlash; i++) store<u8>(wasiBuf + (i as usize), load<u8>(outBuf + (i as usize)));
                    let wp = (lastSlash + 1) as usize;
                    store<u8>(wasiBuf + wp, 119); store<u8>(wasiBuf + wp + 1, 97); store<u8>(wasiBuf + wp + 2, 115);
                    store<u8>(wasiBuf + wp + 3, 105); store<u8>(wasiBuf + wp + 4, 45);
                    for (let i: i32 = 0; i < capLen; i++) store<u8>(wasiBuf + wp + 5 + (i as usize), load<u8>(capPtr + (i as usize)));
                    let we = (baseLen + 5) as usize;
                    store<u8>(wasiBuf + we, 46); store<u8>(wasiBuf + we + 1, 109); store<u8>(wasiBuf + we + 2, 115);
                    let pr4 = host_read_file(wasiBuf, baseLen + 8, probeBuf, 16);
                    if (pr4 >= 0 || pr4 == -2) {
                      resolvedPtr = wasiBuf; resolvedLen = baseLen + 8;
                      loadModule(wasiBuf, baseLen + 8, mergedProg);
                      matchedPal = true;
                    }
                  }
                }
                if (!matchedPal) {
                  resolvedPtr = outBuf; resolvedLen = baseLen + 8;
                  loadModule(outBuf, baseLen + 8, mergedProg);
                }
              }
            }
          }
          handledPkg = true;
        }
      }
      if (!handledPkg && decl.nameLen > 0 && load<u8>(decl.namePtr) != 46 && load<u8>(decl.namePtr) != 47 && load<u8>(decl.namePtr) != 64) {
        // Resolve `std:<subpath>`, `<scope>:<pkg>`, or bare std barrel `<ns>` (e.g. `coll`, `mem`)
        let colonIdx: i32 = -1;
        let slashIdx: i32 = -1;
        for (let si: i32 = 0; si < decl.nameLen; si++) {
          let ch = load<u8>(decl.namePtr + (si as usize));
          if (ch == 58 && colonIdx < 0) colonIdx = si;
          if (ch == 47 && slashIdx < 0) slashIdx = si;
        }
        let subPtr: usize = 0;
        let subLen: i32 = 0;
        if (colonIdx == 3 && load<u8>(decl.namePtr) == 115 && load<u8>(decl.namePtr + 1) == 116 && load<u8>(decl.namePtr + 2) == 100 && colonIdx + 1 < decl.nameLen) {
          subPtr = decl.namePtr + 4;
          subLen = decl.nameLen - 4;
        } else if (colonIdx < 0 && slashIdx < 0) {
          subPtr = decl.namePtr;
          subLen = decl.nameLen;
        }
        if (subLen > 0) {
          // Try `packages/std/src/<sub>/index.ms`, then `packages/std/src/<sub>.ms`
          let baseLen = 17 + subLen; // "packages/std/src/" + sub
          let outBuf = s0Alloc(baseLen + 16);
          store<u8>(outBuf + 0, 112); store<u8>(outBuf + 1, 97); store<u8>(outBuf + 2, 99);
          store<u8>(outBuf + 3, 107); store<u8>(outBuf + 4, 97); store<u8>(outBuf + 5, 103);
          store<u8>(outBuf + 6, 101); store<u8>(outBuf + 7, 115); store<u8>(outBuf + 8, 47);
          store<u8>(outBuf + 9, 115); store<u8>(outBuf + 10, 116); store<u8>(outBuf + 11, 100);
          store<u8>(outBuf + 12, 47); store<u8>(outBuf + 13, 115); store<u8>(outBuf + 14, 114);
          store<u8>(outBuf + 15, 99); store<u8>(outBuf + 16, 47);
          for (let i: i32 = 0; i < subLen; i++) store<u8>(outBuf + ((17 + i) as usize), load<u8>(subPtr + (i as usize)));
          let e = baseLen as usize;
          let probeBuf = s0Alloc(16);
          store<u8>(outBuf + e, 47); store<u8>(outBuf + e + 1, 105); store<u8>(outBuf + e + 2, 110);
          store<u8>(outBuf + e + 3, 100); store<u8>(outBuf + e + 4, 101); store<u8>(outBuf + e + 5, 120);
          store<u8>(outBuf + e + 6, 46); store<u8>(outBuf + e + 7, 109); store<u8>(outBuf + e + 8, 115);
          let pr1 = host_read_file(outBuf, baseLen + 9, probeBuf, 16);
          if (pr1 >= 0 || pr1 == -2) {
            resolvedPtr = outBuf; resolvedLen = baseLen + 9;
            loadModule(outBuf, baseLen + 9, mergedProg);
            handledPkg = true;
          } else {
            store<u8>(outBuf + e, 46); store<u8>(outBuf + e + 1, 109); store<u8>(outBuf + e + 2, 115);
            let pr2 = host_read_file(outBuf, baseLen + 3, probeBuf, 16);
            if (pr2 >= 0 || pr2 == -2) {
              resolvedPtr = outBuf; resolvedLen = baseLen + 3;
              loadModule(outBuf, baseLen + 3, mergedProg);
              handledPkg = true;
            }
          }
        }
      }
      if (!handledPkg) {
        let probeBuf = s0Alloc(16);
        let msPath = buildImportPath(pathPtr, pathLen, decl.namePtr, decl.nameLen, 46, 109, 115, lenOut); // ".ms"
        let msLen = load<i32>(lenOut);
        let probe = host_read_file(msPath, msLen, probeBuf, 16);
        if (probe >= 0 || probe == -2) {
          resolvedPtr = msPath; resolvedLen = msLen;
          loadModule(msPath, msLen, mergedProg);
        } else {
          let tsPath = buildImportPath(pathPtr, pathLen, decl.namePtr, decl.nameLen, 46, 116, 115, lenOut); // ".ts"
          let tsLen = load<i32>(lenOut);
          resolvedPtr = tsPath; resolvedLen = tsLen;
          loadModule(tsPath, tsLen, mergedProg);
        }
      }
      if (resolvedPtr != 0 && resolvedLen > 0) {
        let imPtr = s0Alloc(sizeof(ImportMap));
        let im = changetype<ImportMap>(imPtr);
        im.declPtr = cur;
        im.pathPtr = resolvedPtr;
        im.pathLen = resolvedLen;
        im.next = impMapHead;
        impMapHead = imPtr;
      }
    }
    cur = decl.next;
  }

  // Build import alias map (including re-export aliases from imported modules) and register this module's re-exports.
  let aliasHead: usize = 0;
  let tmpLenOut = s0Alloc(4);
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_IMPORT) {
      let imPtr = resolveImportMap(impMapHead, cur);
      let modPtr: usize = (changetype<ImportMap>(imPtr).pathPtr if imPtr != 0 else 0);
      let modLen: i32 = (changetype<ImportMap>(imPtr).pathLen if imPtr != 0 else 0);
      if (decl.intVal == 2 && decl.extLen > 0) {
        let rc = prog.firstChild;
        while (rc != 0) {
          if (changetype<AstNode>(rc).kind != NK_IMPORT) {
            rewriteNamespaceRefs(rc, decl.extPtr, decl.extLen, 0);
          }
          rc = changetype<AstNode>(rc).next;
        }
        if (modPtr != 0) {
          let maCur = firstModAlias;
          while (maCur != 0) {
            let ma = changetype<ModAlias>(maCur);
            if (sliceEq(ma.modPtr, ma.modLen, modPtr, modLen)) {
              aliasHead = pushAlias(aliasHead, ma.aliasPtr, ma.aliasLen, ma.targetPtr, ma.targetLen);
            }
            maCur = ma.next;
          }
        }
      } else if (decl.intVal == 5 && modPtr != 0) {
        // `export * from "..."` -> propagate all aliases from target module
        let maCur = firstModAlias;
        while (maCur != 0) {
          let ma = changetype<ModAlias>(maCur);
          if (sliceEq(ma.modPtr, ma.modLen, modPtr, modLen)) {
            addModAlias(pathPtr, pathLen, ma.aliasPtr, ma.aliasLen, ma.targetPtr, ma.targetLen);
          }
          maCur = ma.next;
        }
      } else if (decl.intVal == 4 && modPtr != 0) {
        // `export { orig [as alias] } from "..."`
        let ac = decl.firstChild;
        while (ac != 0) {
          let an = changetype<AstNode>(ac);
          if (an.kind == NK_PROP && an.nameLen > 0 && an.extLen > 0) {
            let tPtr = an.extPtr;
            let tLen = an.extLen;
            let maPtr = findModAlias(modPtr, modLen, tPtr, tLen);
            if (maPtr != 0) {
              let ma = changetype<ModAlias>(maPtr);
              tPtr = ma.targetPtr;
              tLen = ma.targetLen;
            }
            addModAlias(pathPtr, pathLen, an.namePtr, an.nameLen, tPtr, tLen);
          }
          ac = an.next;
        }
      } else if (decl.intVal == 3) {
        // Local `export { orig [as alias] };`
        let ac = decl.firstChild;
        while (ac != 0) {
          let an = changetype<AstNode>(ac);
          if (an.kind == NK_PROP && an.nameLen > 0 && an.extLen > 0) {
            let tPtr = resolveTargetAlias(privHead, an.extPtr, an.extLen, tmpLenOut);
            let tLen = load<i32>(tmpLenOut);
            tPtr = resolveTargetAlias(aliasHead, tPtr, tLen, tmpLenOut);
            tLen = load<i32>(tmpLenOut);
            addModAlias(pathPtr, pathLen, an.namePtr, an.nameLen, tPtr, tLen);
          }
          ac = an.next;
        }
      } else {
        // `import { orig [as alias] } from "..."`
        let ac = decl.firstChild;
        while (ac != 0) {
          let an = changetype<AstNode>(ac);
          if (an.kind == NK_PROP && an.nameLen > 0 && an.extLen > 0) {
            let tPtr = an.extPtr;
            let tLen = an.extLen;
            if (modPtr != 0) {
              let maPtr = findModAlias(modPtr, modLen, tPtr, tLen);
              if (maPtr != 0) {
                let ma = changetype<ModAlias>(maPtr);
                tPtr = ma.targetPtr;
                tLen = ma.targetLen;
              }
            }
            aliasHead = pushAlias(aliasHead, an.namePtr, an.nameLen, tPtr, tLen);
          }
          ac = an.next;
        }
      }
    }
    cur = decl.next;
  }
  if (aliasHead != 0) {
    let rc2 = prog.firstChild;
    while (rc2 != 0) {
      if (changetype<AstNode>(rc2).kind != NK_IMPORT) {
        mangleAstRefsMode(rc2, aliasHead, 1);
      }
      rc2 = changetype<AstNode>(rc2).next;
    }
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


function rewriteNamespaceRefs(nodePtr: usize, nsPtr: usize, nsLen: i32, depth: i32): void {
  if (nodePtr == 0 || depth > 200) return;
  let n = changetype<AstNode>(nodePtr);
  if (n.kind == NK_MEMBER && n.left != 0 && changetype<AstNode>(n.left).kind == NK_IDENT) {
    let base = changetype<AstNode>(n.left);
    if (sliceEq(base.namePtr, base.nameLen, nsPtr, nsLen)) {
      n.kind = NK_IDENT;
      n.left = 0;
      return;
    }
  }
  if (n.left != 0) rewriteNamespaceRefs(n.left, nsPtr, nsLen, depth + 1);
  if (n.right != 0) rewriteNamespaceRefs(n.right, nsPtr, nsLen, depth + 1);
  if (n.extra != 0 && (n.kind == NK_IF || n.kind == NK_TERNARY || n.kind == NK_FOR)) {
    rewriteNamespaceRefs(n.extra, nsPtr, nsLen, depth + 1);
  }
  let ch = n.firstChild;
  while (ch != 0) {
    rewriteNamespaceRefs(ch, nsPtr, nsLen, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
}

export function loadEntryProgram(inPath: usize, inLen: i32): usize {
  resetLoadedModules();
  let mergedProg = newNode(NK_PROGRAM, 1, 1);
  loadModule(inPath, inLen, mergedProg);
  // Implicit arena prelude (only when the program does not already define `s0Alloc`, e.g. stage0 itself).
  let hasAlloc = false;
  let ac = changetype<AstNode>(mergedProg).firstChild;
  while (ac != 0) {
    let ad = changetype<AstNode>(ac);
    if (ad.kind == NK_FN && ad.nameLen == 5 && load<u8>(ad.namePtr) == 97 && load<u8>(ad.namePtr + 1) == 108 && load<u8>(ad.namePtr + 2) == 108 && load<u8>(ad.namePtr + 3) == 111 && load<u8>(ad.namePtr + 4) == 99) {
      hasAlloc = true;
      break;
    }
    ac = ad.next;
  }
  if (!hasAlloc) {
  let arenaPath = s0Alloc(32);
  store<u8>(arenaPath + 0, 112); store<u8>(arenaPath + 1, 97); store<u8>(arenaPath + 2, 99); store<u8>(arenaPath + 3, 107); store<u8>(arenaPath + 4, 97); store<u8>(arenaPath + 5, 103); store<u8>(arenaPath + 6, 101); store<u8>(arenaPath + 7, 115); store<u8>(arenaPath + 8, 47); store<u8>(arenaPath + 9, 115); store<u8>(arenaPath + 10, 116); store<u8>(arenaPath + 11, 100); store<u8>(arenaPath + 12, 47); store<u8>(arenaPath + 13, 115); store<u8>(arenaPath + 14, 114); store<u8>(arenaPath + 15, 99); store<u8>(arenaPath + 16, 47); store<u8>(arenaPath + 17, 109); store<u8>(arenaPath + 18, 101); store<u8>(arenaPath + 19, 109); store<u8>(arenaPath + 20, 47); store<u8>(arenaPath + 21, 97); store<u8>(arenaPath + 22, 114); store<u8>(arenaPath + 23, 101); store<u8>(arenaPath + 24, 110); store<u8>(arenaPath + 25, 97); store<u8>(arenaPath + 26, 46); store<u8>(arenaPath + 27, 109); store<u8>(arenaPath + 28, 115);
  let probeBuf = s0Alloc(16);
  let pr = host_read_file(arenaPath, 29, probeBuf, 16);
    if (pr >= 0 || pr == -2) {
      loadModule(arenaPath, 29, mergedProg);
    }
  }
  if (gHasFstr != 0) {
    // Auto-load "packages/std/src/text/string-buffer.ms" (40 bytes) for template string lowering.
    let sbPath = s0Alloc(48);
    store<u8>(sbPath + 0, 112); store<u8>(sbPath + 1, 97); store<u8>(sbPath + 2, 99); store<u8>(sbPath + 3, 107); store<u8>(sbPath + 4, 97); store<u8>(sbPath + 5, 103); store<u8>(sbPath + 6, 101); store<u8>(sbPath + 7, 115);
    store<u8>(sbPath + 8, 47); store<u8>(sbPath + 9, 115); store<u8>(sbPath + 10, 116); store<u8>(sbPath + 11, 100); store<u8>(sbPath + 12, 47); store<u8>(sbPath + 13, 115); store<u8>(sbPath + 14, 114); store<u8>(sbPath + 15, 99);
    store<u8>(sbPath + 16, 47); store<u8>(sbPath + 17, 116); store<u8>(sbPath + 18, 101); store<u8>(sbPath + 19, 120); store<u8>(sbPath + 20, 116); store<u8>(sbPath + 21, 47);
    store<u8>(sbPath + 22, 115); store<u8>(sbPath + 23, 116); store<u8>(sbPath + 24, 114); store<u8>(sbPath + 25, 105); store<u8>(sbPath + 26, 110); store<u8>(sbPath + 27, 103); store<u8>(sbPath + 28, 45);
    store<u8>(sbPath + 29, 98); store<u8>(sbPath + 30, 117); store<u8>(sbPath + 31, 102); store<u8>(sbPath + 32, 102); store<u8>(sbPath + 33, 101); store<u8>(sbPath + 34, 114);
    store<u8>(sbPath + 35, 46); store<u8>(sbPath + 36, 109); store<u8>(sbPath + 37, 115);
    let probeBuf2 = s0Alloc(16);
    let pr2 = host_read_file(sbPath, 38, probeBuf2, 16);
    if (pr2 >= 0 || pr2 == -2) {
      loadModule(sbPath, 38, mergedProg);
    }
  }
  return mergedProg;
}
