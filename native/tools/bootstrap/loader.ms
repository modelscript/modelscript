import { alloc, host_eprint, host_exit, host_read_file, sliceEq } from "./arena";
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
  appendChild,
  newNode,
} from "./ast";
import { tokenize } from "./lexer";
import { parseProgram } from "./parser";

struct LoadedPath {
  ptr: usize;
  len: i32;
  next: usize;
}

struct PrivSym {
  oldPtr: usize;
  oldLen: i32;
  newPtr: usize;
  newLen: i32;
  next: usize;
}

let firstLoaded: usize = 0;
let nextModuleId: i32 = 0;

export function resetLoadedModules(): void {
  firstLoaded = 0;
  nextModuleId = 0;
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
  let lpPtr = alloc(24);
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
  if (relLen >= 2 && load<u8>(relPtr) == 46 && load<u8>(relPtr + 1) == 47) {
    rStart = 2;
  }
  while (
    rStart + 3 <= relLen &&
    load<u8>(relPtr + (rStart as usize)) == 46 &&
    load<u8>(relPtr + ((rStart + 1) as usize)) == 46 &&
    load<u8>(relPtr + ((rStart + 2) as usize)) == 47
  ) {
    rStart += 3;
    if (dirLen > 0) {
      dirLen = dirnameLen(basePtr, dirLen - 1);
    }
  }
  let cleanRelLen = relLen - rStart;
  let totalLen = dirLen + cleanRelLen + 3;
  let buf = alloc(totalLen + 1);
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
    let buf = alloc(cap);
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
  let buf = alloc(len + 16);
  store<u8>(buf, 95);     // '_'
  store<u8>(buf + 1, 109); // 'm'
  let pos = 2;
  if (modId == 0) {
    store<u8>(buf + 2, 48);
    pos = 3;
  } else {
    let tmp = alloc(12);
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
  if (k == NK_BLOCK || k == NK_ARRAY_LIT || k == NK_RECORD_LIT || k == NK_METACLASS || k == NK_ENTITY || k == NK_STRUCT || k == NK_CLASS || k == NK_ENUM || k == NK_FSTR) {
    let c = node.firstChild;
    while (c != 0) { mangleAstRefs(c, privHead); c = changetype<AstNode>(c).next; }
    return;
  }
  if (k == NK_MATCH) {
    mangleAstRefs(node.left, privHead);
    let c = node.firstChild;
    while (c != 0) { mangleAstRefs(c, privHead); c = changetype<AstNode>(c).next; }
    return;
  }
  if (k == NK_PROP) {
    mangleAstRefs(node.left, privHead);
    mangleAstRefs(node.right, privHead);
    return;
  }
  if (k == NK_FN) { mangleAstRefs(node.right, privHead); return; }
  if (k == NK_GLOBAL_LET || k == NK_LET) { mangleAstRefs(node.right, privHead); return; }
  if (k == NK_RETURN || k == NK_DEFER || k == NK_EXPR_STMT || k == NK_UNARY || k == NK_CAST || k == NK_SPREAD || k == NK_THROW) { mangleAstRefs(node.left, privHead); return; }
  if (k == NK_IF || k == NK_COMPTIME_IF || k == NK_TERNARY || k == NK_COMP || k == NK_SLICE) {
    mangleAstRefs(node.left, privHead);
    mangleAstRefs(node.right, privHead);
    mangleAstRefs(node.extra, privHead);
    return;
  }
  if (k == NK_LAMBDA) {
    mangleAstRefs(node.right, privHead);
    return;
  }
  if (k == NK_QUERY) {
    mangleAstRefs(node.left, privHead);
    mangleAstRefs(node.right, privHead);
    let qc = node.firstChild;
    while (qc != 0) {
      let qn = changetype<AstNode>(qc);
      mangleAstRefs(qn.left, privHead);
      mangleAstRefs(qn.right, privHead);
      qc = qn.next;
    }
    return;
  }
  if (k == NK_IMPL) {
    mangleAstRefs(node.typeNode, privHead);
    let c = node.firstChild;
    while (c != 0) {
      mangleAstRefs(c, privHead);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_NEW_EXPR) {
    mangleAstRefs(node.typeNode, privHead);
    mangleAstRefs(node.extra, privHead);
    let c = node.firstChild;
    while (c != 0) {
      mangleAstRefs(c, privHead);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_DELETE_STMT) {
    mangleAstRefs(node.left, privHead);
    mangleAstRefs(node.extra, privHead);
    return;
  }
  if (k == NK_WHILE || k == NK_BINARY || k == NK_ASSIGN || k == NK_INDEX || k == NK_COALESCE || k == NK_RANGE || k == NK_FOR_IN || k == NK_TRY || k == NK_WITH) {
    mangleAstRefs(node.left, privHead);
    mangleAstRefs(node.right, privHead);
    return;
  }
  if (k == NK_FOR) {
    mangleAstRefs(node.extra, privHead);
    mangleAstRefs(node.left, privHead);
    mangleAstRefs(node.right, privHead);
    mangleAstRefs(node.firstChild, privHead);
    return;
  }
  if (k == NK_MEMBER || k == NK_OPT_MEMBER) { mangleAstRefs(node.left, privHead); return; }
  if (k == NK_CALL) {
    mangleAstRefs(node.left, privHead);
    let a = node.firstChild;
    while (a != 0) { mangleAstRefs(a, privHead); a = changetype<AstNode>(a).next; }
    return;
  }
  if (k == NK_JUMP) {
    mangleAstRefs(node.left, privHead);
    let a = node.firstChild;
    while (a != 0) { mangleAstRefs(a, privHead); a = changetype<AstNode>(a).next; }
    if (node.right != 0) mangleAstRefs(node.right, privHead);
    return;
  }
}

export function loadModule(pathPtr: usize, pathLen: i32, mergedProg: usize): void {
  if (isLoaded(pathPtr, pathLen)) return;
  markLoaded(pathPtr, pathLen);

  let lenOut = alloc(4);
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
      let newLenOut = alloc(4);
      let newPtr = makeMangledName(modId, md.namePtr, md.nameLen, newLenOut);
      let newLen = load<i32>(newLenOut);
      let psPtr = alloc(40);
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

  // First pass: load imports depth-first (workspace @modelscript/<pkg>/<subpath>, or relative .ms/.ts)
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_IMPORT) {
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
          let outBuf = alloc(baseLen + 16);
          store<u8>(outBuf + 0, 112); store<u8>(outBuf + 1, 97); store<u8>(outBuf + 2, 99);
          store<u8>(outBuf + 3, 107); store<u8>(outBuf + 4, 97); store<u8>(outBuf + 5, 103);
          store<u8>(outBuf + 6, 101); store<u8>(outBuf + 7, 115); store<u8>(outBuf + 8, 47);
          for (let i: i32 = 0; i < pkgLen; i++) store<u8>(outBuf + ((9 + i) as usize), load<u8>(decl.namePtr + ((s1 + 1 + i) as usize)));
          let m = (9 + pkgLen) as usize;
          store<u8>(outBuf + m, 47); store<u8>(outBuf + m + 1, 115); store<u8>(outBuf + m + 2, 114);
          store<u8>(outBuf + m + 3, 99); store<u8>(outBuf + m + 4, 47);
          for (let i: i32 = 0; i < subLen; i++) store<u8>(outBuf + ((14 + pkgLen + i) as usize), load<u8>(decl.namePtr + ((s2 + 1 + i) as usize)));
          let e = baseLen as usize;
          let probeBuf = alloc(16);
          // 1. Try <base>.ms
          store<u8>(outBuf + e, 46); store<u8>(outBuf + e + 1, 109); store<u8>(outBuf + e + 2, 115);
          let pr1 = host_read_file(outBuf, baseLen + 3, probeBuf, 16);
          if (pr1 >= 0 || pr1 == -2) {
            loadModule(outBuf, baseLen + 3, mergedProg);
          } else {
            // 2. Try <base>/index.ms
            store<u8>(outBuf + e, 47); store<u8>(outBuf + e + 1, 105); store<u8>(outBuf + e + 2, 110);
            store<u8>(outBuf + e + 3, 100); store<u8>(outBuf + e + 4, 101); store<u8>(outBuf + e + 5, 120);
            store<u8>(outBuf + e + 6, 46); store<u8>(outBuf + e + 7, 109); store<u8>(outBuf + e + 8, 115);
            let pr2 = host_read_file(outBuf, baseLen + 9, probeBuf, 16);
            if (pr2 >= 0 || pr2 == -2) {
              loadModule(outBuf, baseLen + 9, mergedProg);
            } else {
              // 3. Try <base>/wasi.ms (PAL target fallback for bootstrap)
              store<u8>(outBuf + e, 47); store<u8>(outBuf + e + 1, 119); store<u8>(outBuf + e + 2, 97);
              store<u8>(outBuf + e + 3, 115); store<u8>(outBuf + e + 4, 105); store<u8>(outBuf + e + 5, 46);
              store<u8>(outBuf + e + 6, 109); store<u8>(outBuf + e + 7, 115);
              loadModule(outBuf, baseLen + 8, mergedProg);
            }
          }
          handledPkg = true;
        }
      }
      if (!handledPkg) {
        let probeBuf = alloc(16);
        let msPath = buildImportPath(pathPtr, pathLen, decl.namePtr, decl.nameLen, 46, 109, 115, lenOut); // ".ms"
        let msLen = load<i32>(lenOut);
        let probe = host_read_file(msPath, msLen, probeBuf, 16);
        if (probe >= 0 || probe == -2) {
          loadModule(msPath, msLen, mergedProg);
        } else {
          let tsPath = buildImportPath(pathPtr, pathLen, decl.namePtr, decl.nameLen, 46, 116, 115, lenOut); // ".ts"
          let tsLen = load<i32>(lenOut);
          loadModule(tsPath, tsLen, mergedProg);
        }
      }
    }
    cur = decl.next;
  }

  // Rewrite namespace imports (`import * as ns`) and aliased imports (`import { a as b }`) in this module.
  let aliasHead: usize = 0;
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_IMPORT) {
      if (decl.intVal == 2 && decl.extLen > 0) {
        let rc = prog.firstChild;
        while (rc != 0) {
          if (changetype<AstNode>(rc).kind != NK_IMPORT) {
            rewriteNamespaceRefs(rc, decl.extPtr, decl.extLen, 0);
          }
          rc = changetype<AstNode>(rc).next;
        }
      }
      let ac = decl.firstChild;
      while (ac != 0) {
        let an = changetype<AstNode>(ac);
        if (an.kind == NK_PROP && an.nameLen > 0 && an.extLen > 0) {
          let psPtr = alloc(40);
          let ps = changetype<PrivSym>(psPtr);
          ps.oldPtr = an.namePtr;
          ps.oldLen = an.nameLen;
          ps.newPtr = an.extPtr;
          ps.newLen = an.extLen;
          ps.next = aliasHead;
          aliasHead = psPtr;
        }
        ac = an.next;
      }
    }
    cur = decl.next;
  }
  if (aliasHead != 0) {
    let rc2 = prog.firstChild;
    while (rc2 != 0) {
      if (changetype<AstNode>(rc2).kind != NK_IMPORT) {
        mangleAstRefs(rc2, aliasHead);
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
  // Implicit arena prelude (only when the program does not already define `alloc`, e.g. stage0 itself).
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
  let arenaPath = alloc(32);
  store<u8>(arenaPath + 0, 112); store<u8>(arenaPath + 1, 97); store<u8>(arenaPath + 2, 99); store<u8>(arenaPath + 3, 107); store<u8>(arenaPath + 4, 97); store<u8>(arenaPath + 5, 103); store<u8>(arenaPath + 6, 101); store<u8>(arenaPath + 7, 115); store<u8>(arenaPath + 8, 47); store<u8>(arenaPath + 9, 115); store<u8>(arenaPath + 10, 116); store<u8>(arenaPath + 11, 100); store<u8>(arenaPath + 12, 47); store<u8>(arenaPath + 13, 115); store<u8>(arenaPath + 14, 114); store<u8>(arenaPath + 15, 99); store<u8>(arenaPath + 16, 47); store<u8>(arenaPath + 17, 109); store<u8>(arenaPath + 18, 101); store<u8>(arenaPath + 19, 109); store<u8>(arenaPath + 20, 47); store<u8>(arenaPath + 21, 97); store<u8>(arenaPath + 22, 114); store<u8>(arenaPath + 23, 101); store<u8>(arenaPath + 24, 110); store<u8>(arenaPath + 25, 97); store<u8>(arenaPath + 26, 46); store<u8>(arenaPath + 27, 109); store<u8>(arenaPath + 28, 115);
  let probeBuf = alloc(16);
  let pr = host_read_file(arenaPath, 29, probeBuf, 16);
    if (pr >= 0 || pr == -2) {
      loadModule(arenaPath, 29, mergedProg);
    }
  }
  return mergedProg;
}
