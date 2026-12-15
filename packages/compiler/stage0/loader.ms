import { alloc, host_eprint, host_exit, host_read_file, sliceEq } from "./arena";
import {
  AstNode,
  NK_BLOCK,
  NK_CALL,
  NK_EXPR_STMT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_IMPORT,
  NK_JUMP,
  NK_LAMBDA,
  NK_LET,
  NK_PROGRAM,
  NK_RETURN,
  NK_SLICE,
  NK_SPREAD,
  NK_TERNARY,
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

@unsafe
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

@unsafe
function markLoaded(ptr: usize, len: i32): void {
  let lpPtr = alloc(24);
  let lp = changetype<LoadedPath>(lpPtr);
  lp.ptr = ptr;
  lp.len = len;
  lp.next = firstLoaded;
  firstLoaded = lpPtr;
}

@unsafe
function dirnameLen(pathPtr: usize, pathLen: i32): i32 {
  let i = pathLen - 1;
  while (i >= 0) {
    let ch = load<u8>(pathPtr + (i as usize)) as i32;
    if (ch == 47 || ch == 92) return i + 1;
    i -= 1;
  }
  return 0;
}

@unsafe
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

@unsafe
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

@unsafe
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
  if (k == NK_BLOCK || k == NK_ARRAY_LIT || k == NK_RECORD_LIT || k == NK_METACLASS || k == NK_ENTITY || k == NK_STRUCT) {
    let c = node.firstChild;
    while (c != 0) { mangleAstRefs(c, privHead); c = changetype<AstNode>(c).next; }
    return;
  }
  if (k == NK_PROP) { mangleAstRefs(node.right, privHead); return; }
  if (k == NK_FN) { mangleAstRefs(node.right, privHead); return; }
  if (k == NK_GLOBAL_LET || k == NK_LET) { mangleAstRefs(node.right, privHead); return; }
  if (k == NK_RETURN || k == NK_EXPR_STMT || k == NK_UNARY || k == NK_CAST || k == NK_SPREAD) { mangleAstRefs(node.left, privHead); return; }
  if (k == NK_IF || k == NK_TERNARY || k == NK_COMP || k == NK_SLICE) {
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
  if (k == NK_WHILE || k == NK_BINARY || k == NK_ASSIGN || k == NK_INDEX || k == NK_COALESCE || k == NK_RANGE || k == NK_FOR_IN) {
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

@unsafe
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

  // First pass: load imports depth-first (try .ms first, then .ts)
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_IMPORT) {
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
    cur = decl.next;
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

export function loadEntryProgram(inPath: usize, inLen: i32): usize {
  resetLoadedModules();
  let mergedProg = newNode(NK_PROGRAM, 1, 1);
  loadModule(inPath, inLen, mergedProg);
  return mergedProg;
}
