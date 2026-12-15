// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BREAK,
  NK_CALL,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FN,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_LET,
  NK_MACRO_FN,
  NK_PARAM,
  NK_RETURN,
  NK_TYPE_NAMED,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { TK_EQEQ, TK_GT, TK_GTE, TK_LT, TK_MINUS, TK_NEQ, TK_PLUS, TK_STAR } from "../../stage0/lexer";

struct MacroVar {
  namePtr: usize;
  nameLen: i32;
  val: i32;
  next: usize;
}

@unsafe
function mStrEq(p1: usize, l1: i32, p2: usize, l2: i32): bool {
  if (l1 != l2) return false;
  let i = 0;
  while (i < l1) {
    if (load<u8>(p1 + (i as usize)) != load<u8>(p2 + (i as usize))) return false;
    i += 1;
  }
  return true;
}

@unsafe
function mMatchLit(ptr: usize, len: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32, c7: i32, c8: i32, c9: i32, c10: i32, c11: i32, c12: i32, c13: i32, c14: i32, targetLen: i32): bool {
  if (len != targetLen) return false;
  if (targetLen > 0 && load<u8>(ptr + 0) != (c0 as u8)) return false;
  if (targetLen > 1 && load<u8>(ptr + 1) != (c1 as u8)) return false;
  if (targetLen > 2 && load<u8>(ptr + 2) != (c2 as u8)) return false;
  if (targetLen > 3 && load<u8>(ptr + 3) != (c3 as u8)) return false;
  if (targetLen > 4 && load<u8>(ptr + 4) != (c4 as u8)) return false;
  if (targetLen > 5 && load<u8>(ptr + 5) != (c5 as u8)) return false;
  if (targetLen > 6 && load<u8>(ptr + 6) != (c6 as u8)) return false;
  if (targetLen > 7 && load<u8>(ptr + 7) != (c7 as u8)) return false;
  if (targetLen > 8 && load<u8>(ptr + 8) != (c8 as u8)) return false;
  if (targetLen > 9 && load<u8>(ptr + 9) != (c9 as u8)) return false;
  if (targetLen > 10 && load<u8>(ptr + 10) != (c10 as u8)) return false;
  if (targetLen > 11 && load<u8>(ptr + 11) != (c11 as u8)) return false;
  if (targetLen > 12 && load<u8>(ptr + 12) != (c12 as u8)) return false;
  if (targetLen > 13 && load<u8>(ptr + 13) != (c13 as u8)) return false;
  if (targetLen > 14 && load<u8>(ptr + 14) != (c14 as u8)) return false;
  return true;
}

function getVar(vars: usize, ptr: usize, len: i32): i32 {
  let c = vars;
  while (c != 0) {
    let v = changetype<MacroVar>(c);
    if (mStrEq(v.namePtr, v.nameLen, ptr, len)) return v.val;
    c = v.next;
  }
  return 0;
}

@unsafe
function setVar(varsPtr: usize, ptr: usize, len: i32, val: i32): void {
  let head = load<usize>(varsPtr);
  let c = head;
  while (c != 0) {
    let v = changetype<MacroVar>(c);
    if (mStrEq(v.namePtr, v.nameLen, ptr, len)) {
      v.val = val;
      return;
    }
    c = v.next;
  }
  let nvPtr = alloc(24);
  let nv = changetype<MacroVar>(nvPtr);
  nv.namePtr = ptr;
  nv.nameLen = len;
  nv.val = val;
  nv.next = head;
  store<usize>(varsPtr, nvPtr);
}

function astSetRetInt(fnPtr: usize, val: i32): void {
  if (fnPtr == 0) return;
  let f = changetype<AstNode>(fnPtr);
  if (f.right == 0) return;
  let blk = changetype<AstNode>(f.right);
  let s = blk.firstChild;
  while (s != 0) {
    let sn = changetype<AstNode>(s);
    if (sn.kind == NK_RETURN && sn.left != 0) {
      let lit = changetype<AstNode>(sn.left);
      if (lit.kind == NK_INT) {
        lit.intVal = val;
        return;
      }
      let newLit = newNode(NK_INT, sn.line, sn.col);
      changetype<AstNode>(newLit).intVal = val;
      sn.left = newLit;
      return;
    }
    s = sn.next;
  }
}

@unsafe
function evalMacroExpr(varsPtr: usize, nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n = changetype<AstNode>(nodePtr);
  if (n.kind == NK_INT) return n.intVal;
  if (n.kind == NK_IDENT) return getVar(load<usize>(varsPtr), n.namePtr, n.nameLen);
  if (n.kind == NK_BINARY) {
    let l = evalMacroExpr(varsPtr, n.left);
    let r = evalMacroExpr(varsPtr, n.right);
    if (n.op == TK_PLUS) return l + r;
    if (n.op == TK_MINUS) return l - r;
    if (n.op == TK_STAR) return l * r;
    if (n.op == TK_EQEQ) return l == r ? 1 : 0;
    if (n.op == TK_NEQ) return l != r ? 1 : 0;
    if (n.op == TK_LT) return l < r ? 1 : 0;
    if (n.op == TK_GT) return l > r ? 1 : 0;
    return 0;
  }
  if (n.kind == NK_ASSIGN) {
    let rv = evalMacroExpr(varsPtr, n.right);
    let lhs = changetype<AstNode>(n.left);
    if (lhs.kind == NK_IDENT) setVar(varsPtr, lhs.namePtr, lhs.nameLen, rv);
    return rv;
  }
  if (n.kind == NK_CALL) {
    let callee = changetype<AstNode>(n.left);
    if (callee.kind == NK_IDENT) {
      // "ast_set_ret_int" (15)
      if (mMatchLit(callee.namePtr, callee.nameLen, 97, 115, 116, 95, 115, 101, 116, 95, 114, 101, 116, 95, 105, 110, 116, 15)) {
        let a1 = n.firstChild;
        let a2 = a1 != 0 ? changetype<AstNode>(a1).next : 0;
        let targetFn = evalMacroExpr(varsPtr, a1) as usize;
        let val = evalMacroExpr(varsPtr, a2);
        astSetRetInt(targetFn, val);
        return 0;
      }
      // "load" (4)
      if (mMatchLit(callee.namePtr, callee.nameLen, 108, 111, 97, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4)) {
        let addr = evalMacroExpr(varsPtr, n.firstChild) as usize;
        return load<i32>(addr);
      }
      // "store" (5)
      if (mMatchLit(callee.namePtr, callee.nameLen, 115, 116, 111, 114, 101, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5)) {
        let a1 = n.firstChild;
        let a2 = a1 != 0 ? changetype<AstNode>(a1).next : 0;
        let addr = evalMacroExpr(varsPtr, a1) as usize;
        let val = evalMacroExpr(varsPtr, a2);
        store<i32>(addr, val);
        return 0;
      }
    }
  }
  return 0;
}

function evalMacroStmt(varsPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let n = changetype<AstNode>(stmtPtr);
  if (n.kind == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      evalMacroStmt(varsPtr, c);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (n.kind == NK_LET) {
    let v = evalMacroExpr(varsPtr, n.right);
    setVar(varsPtr, n.namePtr, n.nameLen, v);
    return;
  }
  if (n.kind == NK_EXPR_STMT) {
    evalMacroExpr(varsPtr, n.left);
    return;
  }
  if (n.kind == NK_IF) {
    if (evalMacroExpr(varsPtr, n.left) != 0) evalMacroStmt(varsPtr, n.firstChild);
    else if (n.right != 0) evalMacroStmt(varsPtr, n.right);
    return;
  }
  if (n.kind == NK_WHILE) {
    while (evalMacroExpr(varsPtr, n.left) != 0) {
      evalMacroStmt(varsPtr, n.firstChild);
    }
    return;
  }
}

@unsafe
function fnvQueryKind(namePtr: usize, nameLen: i32): i32 {
  let h: i32 = -2128831035;
  for (let i: i32 = 0; i < nameLen; i++) {
    h = (h ^ (load<u8>(namePtr + (i as usize)) as i32)) * 16777619;
  }
  return 1000 + (h & 16383);
}

function mMakeType(namePtr: usize, nameLen: i32): usize {
  let p: usize = newNode(NK_TYPE_NAMED, 1, 1);
  let n: AstNode = changetype<AstNode>(p);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  return p;
}

function mMakeIdent(namePtr: usize, nameLen: i32): usize {
  let p: usize = newNode(NK_IDENT, 1, 1);
  let n: AstNode = changetype<AstNode>(p);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  return p;
}

function mMakeInt(v: i32): usize {
  let p: usize = newNode(NK_INT, 1, 1);
  changetype<AstNode>(p).intVal = v;
  return p;
}

function mMakeCall(calleePtr: usize, calleeLen: i32, typeArg: usize): usize {
  let p: usize = newNode(NK_CALL, 1, 1);
  let n: AstNode = changetype<AstNode>(p);
  n.left = mMakeIdent(calleePtr, calleeLen);
  n.extra = typeArg;
  return p;
}

struct LoweredQueryInfo {
  namePtr: usize;
  nameLen: i32;
  qKind: i32;
  dbParamPtr: usize;
  dbParamLen: i32;
  keyParamPtr: usize;
  keyParamLen: i32;
  extraArgsCount: i32;
  next: usize;
}

@unsafe
function retTypeKind(typeNodePtr: usize): i32 {
  if (typeNodePtr == 0) return 0; // i32
  let t: AstNode = changetype<AstNode>(typeNodePtr);
  if (t.nameLen == 3) {
    if (load<u8>(t.namePtr) == 105 && load<u8>(t.namePtr + 1) == 54 && load<u8>(t.namePtr + 2) == 52) return 1; // i64
    if (load<u8>(t.namePtr) == 102 && load<u8>(t.namePtr + 1) == 54 && load<u8>(t.namePtr + 2) == 52) return 2; // f64
    if (load<u8>(t.namePtr) == 112 && load<u8>(t.namePtr + 1) == 116 && load<u8>(t.namePtr + 2) == 114) return 3; // ptr<T>
  } else if (t.nameLen == 5) {
    if (
      load<u8>(t.namePtr) == 117 &&
      load<u8>(t.namePtr + 1) == 115 &&
      load<u8>(t.namePtr + 2) == 105 &&
      load<u8>(t.namePtr + 3) == 122 &&
      load<u8>(t.namePtr + 4) == 101
    ) {
      return 3; // usize
    }
  }
  return 0; // i32 / bool / etc.
}

@unsafe
function lowerQueryAnnotationFn(progPtr: usize, declPtr: usize, qKind: i32, listHeadPtr: usize): void {
  let decl: AstNode = changetype<AstNode>(declPtr);
  let p1Ptr: usize = decl.firstChild;
  if (p1Ptr == 0) return;
  let p2Ptr: usize = changetype<AstNode>(p1Ptr).next;
  if (p2Ptr == 0) return;
  let p1: AstNode = changetype<AstNode>(p1Ptr);
  let p2: AstNode = changetype<AstNode>(p2Ptr);

  let rKind: i32 = retTypeKind(decl.extra);
  let valTypeNode: usize = decl.extra != 0 ? decl.extra : mMakeType("i32" as usize, 3);
  let valBytes: i32 = rKind != 0 ? 8 : 4;

  // Record 2-arg query in pull dispatcher list
  if (changetype<AstNode>(p2Ptr).next == 0) {
    let qiPtr: usize = alloc(sizeof(LoweredQueryInfo));
    let qi: LoweredQueryInfo = changetype<LoweredQueryInfo>(qiPtr);
    qi.namePtr = decl.namePtr;
    qi.nameLen = decl.nameLen;
    qi.qKind = qKind;
    qi.dbParamPtr = p1.namePtr;
    qi.dbParamLen = p1.nameLen;
    qi.keyParamPtr = p2.namePtr;
    qi.keyParamLen = p2.nameLen;
    qi.next = load<usize>(listHeadPtr);
    store<usize>(listHeadPtr, qiPtr);
  }

  // Build private implementation function `__ms_qimpl_<origName>` carrying the original body
  let prefixLen: i32 = 11; // "__ms_qimpl_"
  let implName: usize = alloc(prefixLen + decl.nameLen + 1);
  let pref: ptr<u8> = "__ms_qimpl_" as ptr<u8>;
  for (let i: i32 = 0; i < prefixLen; i++) store<u8>(implName + (i as usize), pref[i]);
  for (let i: i32 = 0; i < decl.nameLen; i++) {
    store<u8>(implName + ((prefixLen + i) as usize), load<u8>(decl.namePtr + (i as usize)));
  }
  store<u8>(implName + ((prefixLen + decl.nameLen) as usize), 0);

  let implPtr: usize = newNode(NK_FN, decl.line, decl.col);
  let implFn: AstNode = changetype<AstNode>(implPtr);
  implFn.namePtr = implName;
  implFn.nameLen = prefixLen + decl.nameLen;
  implFn.op = 0;
  implFn.extra = decl.extra;
  implFn.right = decl.right;

  // Clone parameter list into implFn and record argument names for wrapper call
  let curP: usize = decl.firstChild;
  while (curP != 0) {
    let pn: AstNode = changetype<AstNode>(curP);
    let cpPtr: usize = newNode(NK_PARAM, pn.line, pn.col);
    let cp: AstNode = changetype<AstNode>(cpPtr);
    cp.namePtr = pn.namePtr;
    cp.nameLen = pn.nameLen;
    cp.typeNode = pn.typeNode;
    appendChild(implPtr, cpPtr);
    curP = pn.next;
  }
  appendChild(progPtr, implPtr);

  // Synthesize memoized wrapper body replacing `decl.right`
  let blkPtr: usize = newNode(NK_BLOCK, decl.line, decl.col);

  // let __qsk: usize = alloc(8);
  let skAlloc: usize = mMakeCall("alloc" as usize, 5, 0);
  appendChild(skAlloc, mMakeInt(8));
  let skLetPtr: usize = newNode(NK_LET, decl.line, decl.col);
  let skLet: AstNode = changetype<AstNode>(skLetPtr);
  skLet.namePtr = "__qsk" as usize;
  skLet.nameLen = 5;
  skLet.typeNode = mMakeType("usize" as usize, 5);
  skLet.right = skAlloc;
  appendChild(blkPtr, skLetPtr);

  // while (queryFindStaleDep(db, qKind, key, __qsk, __qsk + 4) != 0) {
  //   if (__ms_query_pull(db, load<i32>(__qsk), load<i32>(__qsk + 4)) == 0) { break; }
  // }
  let plus4Ptr: usize = newNode(NK_BINARY, decl.line, decl.col);
  let plus4: AstNode = changetype<AstNode>(plus4Ptr);
  plus4.op = TK_PLUS;
  plus4.left = mMakeIdent("__qsk" as usize, 5);
  plus4.right = mMakeInt(4);

  let staleCall: usize = mMakeCall("queryFindStaleDep" as usize, 17, 0);
  appendChild(staleCall, mMakeIdent(p1.namePtr, p1.nameLen));
  appendChild(staleCall, mMakeInt(qKind));
  appendChild(staleCall, mMakeIdent(p2.namePtr, p2.nameLen));
  appendChild(staleCall, mMakeIdent("__qsk" as usize, 5));
  appendChild(staleCall, plus4Ptr);

  let wCondPtr: usize = newNode(NK_BINARY, decl.line, decl.col);
  let wCond: AstNode = changetype<AstNode>(wCondPtr);
  wCond.op = TK_NEQ;
  wCond.left = staleCall;
  wCond.right = mMakeInt(0);

  let ldKind: usize = mMakeCall("load" as usize, 4, mMakeType("i32" as usize, 3));
  appendChild(ldKind, mMakeIdent("__qsk" as usize, 5));
  let plus4bPtr: usize = newNode(NK_BINARY, decl.line, decl.col);
  let plus4b: AstNode = changetype<AstNode>(plus4bPtr);
  plus4b.op = TK_PLUS;
  plus4b.left = mMakeIdent("__qsk" as usize, 5);
  plus4b.right = mMakeInt(4);
  let ldKey: usize = mMakeCall("load" as usize, 4, mMakeType("i32" as usize, 3));
  appendChild(ldKey, plus4bPtr);

  let pullCall: usize = mMakeCall("__ms_query_pull" as usize, 15, 0);
  appendChild(pullCall, mMakeIdent(p1.namePtr, p1.nameLen));
  appendChild(pullCall, ldKind);
  appendChild(pullCall, ldKey);

  let pCondPtr: usize = newNode(NK_BINARY, decl.line, decl.col);
  let pCond: AstNode = changetype<AstNode>(pCondPtr);
  pCond.op = TK_EQEQ;
  pCond.left = pullCall;
  pCond.right = mMakeInt(0);

  let brkBlk: usize = newNode(NK_BLOCK, decl.line, decl.col);
  appendChild(brkBlk, newNode(NK_BREAK, decl.line, decl.col));
  let pIfPtr: usize = newNode(NK_IF, decl.line, decl.col);
  changetype<AstNode>(pIfPtr).left = pCondPtr;
  changetype<AstNode>(pIfPtr).right = brkBlk;

  let wBody: usize = newNode(NK_BLOCK, decl.line, decl.col);
  appendChild(wBody, pIfPtr);

  let whilePtr: usize = newNode(NK_WHILE, decl.line, decl.col);
  changetype<AstNode>(whilePtr).left = wCondPtr;
  changetype<AstNode>(whilePtr).right = wBody;
  appendChild(blkPtr, whilePtr);

  // let __qhit: i32 = queryCheckMemo(db, qKind, key);
  let hitCall: usize = mMakeCall("queryCheckMemo" as usize, 14, 0);
  appendChild(hitCall, mMakeIdent(p1.namePtr, p1.nameLen));
  appendChild(hitCall, mMakeInt(qKind));
  appendChild(hitCall, mMakeIdent(p2.namePtr, p2.nameLen));
  let hitLetPtr: usize = newNode(NK_LET, decl.line, decl.col);
  let hitLet: AstNode = changetype<AstNode>(hitLetPtr);
  hitLet.namePtr = "__qhit" as usize;
  hitLet.nameLen = 6;
  hitLet.typeNode = mMakeType("i32" as usize, 3);
  hitLet.right = hitCall;
  appendChild(blkPtr, hitLetPtr);

  // if (__qhit >= 0) { return load<T>(queryMemoValPtr(db, __qhit)); }
  let condPtr: usize = newNode(NK_BINARY, decl.line, decl.col);
  let cond: AstNode = changetype<AstNode>(condPtr);
  cond.op = TK_GTE;
  cond.left = mMakeIdent("__qhit" as usize, 6);
  cond.right = mMakeInt(0);

  let valPtrCall: usize = mMakeCall("queryMemoValPtr" as usize, 15, 0);
  appendChild(valPtrCall, mMakeIdent(p1.namePtr, p1.nameLen));
  appendChild(valPtrCall, mMakeIdent("__qhit" as usize, 6));
  let loadCall: usize = mMakeCall("load" as usize, 4, valTypeNode);
  appendChild(loadCall, valPtrCall);
  let hitRetPtr: usize = newNode(NK_RETURN, decl.line, decl.col);
  changetype<AstNode>(hitRetPtr).left = loadCall;
  let thenBlkPtr: usize = newNode(NK_BLOCK, decl.line, decl.col);
  appendChild(thenBlkPtr, hitRetPtr);
  let ifPtr: usize = newNode(NK_IF, decl.line, decl.col);
  let ifNode: AstNode = changetype<AstNode>(ifPtr);
  ifNode.left = condPtr;
  ifNode.right = thenBlkPtr;
  appendChild(blkPtr, ifPtr);

  // let __qm: i32 = queryBeginCompute(db, qKind, key);
  let beginCall: usize = mMakeCall("queryBeginCompute" as usize, 17, 0);
  appendChild(beginCall, mMakeIdent(p1.namePtr, p1.nameLen));
  appendChild(beginCall, mMakeInt(qKind));
  appendChild(beginCall, mMakeIdent(p2.namePtr, p2.nameLen));
  let mLetPtr: usize = newNode(NK_LET, decl.line, decl.col);
  let mLet: AstNode = changetype<AstNode>(mLetPtr);
  mLet.namePtr = "__qm" as usize;
  mLet.nameLen = 4;
  mLet.typeNode = mMakeType("i32" as usize, 3);
  mLet.right = beginCall;
  appendChild(blkPtr, mLetPtr);

  // let __qres: T = __ms_qimpl_<origName>(db, key, ...);
  let implCall: usize = mMakeCall(implName, prefixLen + decl.nameLen, 0);
  curP = decl.firstChild;
  while (curP != 0) {
    let pn: AstNode = changetype<AstNode>(curP);
    appendChild(implCall, mMakeIdent(pn.namePtr, pn.nameLen));
    curP = pn.next;
  }
  let resLetPtr: usize = newNode(NK_LET, decl.line, decl.col);
  let resLet: AstNode = changetype<AstNode>(resLetPtr);
  resLet.namePtr = "__qres" as usize;
  resLet.nameLen = 6;
  resLet.typeNode = valTypeNode;
  resLet.right = implCall;
  appendChild(blkPtr, resLetPtr);

  // let __qbuf: usize = alloc(valBytes);
  let allocCall: usize = mMakeCall("alloc" as usize, 5, 0);
  appendChild(allocCall, mMakeInt(valBytes));
  let bufLetPtr: usize = newNode(NK_LET, decl.line, decl.col);
  let bufLet: AstNode = changetype<AstNode>(bufLetPtr);
  bufLet.namePtr = "__qbuf" as usize;
  bufLet.nameLen = 6;
  bufLet.typeNode = mMakeType("usize" as usize, 5);
  bufLet.right = allocCall;
  appendChild(blkPtr, bufLetPtr);

  // store<T>(__qbuf, __qres);
  let storeCall: usize = mMakeCall("store" as usize, 5, valTypeNode);
  appendChild(storeCall, mMakeIdent("__qbuf" as usize, 6));
  appendChild(storeCall, mMakeIdent("__qres" as usize, 6));
  let storeStmtPtr: usize = newNode(NK_EXPR_STMT, decl.line, decl.col);
  changetype<AstNode>(storeStmtPtr).left = storeCall;
  appendChild(blkPtr, storeStmtPtr);

  // queryEndCompute(db, __qm, __qbuf, valBytes);
  let endCall: usize = mMakeCall("queryEndCompute" as usize, 15, 0);
  appendChild(endCall, mMakeIdent(p1.namePtr, p1.nameLen));
  appendChild(endCall, mMakeIdent("__qm" as usize, 4));
  appendChild(endCall, mMakeIdent("__qbuf" as usize, 6));
  appendChild(endCall, mMakeInt(valBytes));
  let endStmtPtr: usize = newNode(NK_EXPR_STMT, decl.line, decl.col);
  changetype<AstNode>(endStmtPtr).left = endCall;
  appendChild(blkPtr, endStmtPtr);

  // return __qres;
  let finalRetPtr: usize = newNode(NK_RETURN, decl.line, decl.col);
  changetype<AstNode>(finalRetPtr).left = mMakeIdent("__qres" as usize, 6);
  appendChild(blkPtr, finalRetPtr);

  decl.right = blkPtr;
}

function appendQueryPullDispatcher(progPtr: usize, head: usize): void {
  let fnPtr: usize = newNode(NK_FN, 1, 1);
  let f: AstNode = changetype<AstNode>(fnPtr);
  f.namePtr = "__ms_query_pull" as usize;
  f.nameLen = 15;
  f.op = 0;
  f.extra = mMakeType("i32" as usize, 3);

  let pDb: usize = newNode(NK_PARAM, 1, 1);
  changetype<AstNode>(pDb).namePtr = "db" as usize;
  changetype<AstNode>(pDb).nameLen = 2;
  changetype<AstNode>(pDb).typeNode = mMakeType("usize" as usize, 5);
  appendChild(fnPtr, pDb);

  let pKind: usize = newNode(NK_PARAM, 1, 1);
  changetype<AstNode>(pKind).namePtr = "qk" as usize;
  changetype<AstNode>(pKind).nameLen = 2;
  changetype<AstNode>(pKind).typeNode = mMakeType("i32" as usize, 3);
  appendChild(fnPtr, pKind);

  let pKey: usize = newNode(NK_PARAM, 1, 1);
  changetype<AstNode>(pKey).namePtr = "k" as usize;
  changetype<AstNode>(pKey).nameLen = 1;
  changetype<AstNode>(pKey).typeNode = mMakeType("i32" as usize, 3);
  appendChild(fnPtr, pKey);

  let body: usize = newNode(NK_BLOCK, 1, 1);
  let cur: usize = head;
  while (cur != 0) {
    let qi: LoweredQueryInfo = changetype<LoweredQueryInfo>(cur);
    let eqCond: usize = newNode(NK_BINARY, 1, 1);
    changetype<AstNode>(eqCond).op = TK_EQEQ;
    changetype<AstNode>(eqCond).left = mMakeIdent("qk" as usize, 2);
    changetype<AstNode>(eqCond).right = mMakeInt(qi.qKind);

    let callFn: usize = mMakeCall(qi.namePtr, qi.nameLen, 0);
    appendChild(callFn, mMakeIdent("db" as usize, 2));
    appendChild(callFn, mMakeIdent("k" as usize, 1));
    let stmtCall: usize = newNode(NK_EXPR_STMT, 1, 1);
    changetype<AstNode>(stmtCall).left = callFn;

    let ret1: usize = newNode(NK_RETURN, 1, 1);
    changetype<AstNode>(ret1).left = mMakeInt(1);

    let thenB: usize = newNode(NK_BLOCK, 1, 1);
    appendChild(thenB, stmtCall);
    appendChild(thenB, ret1);

    let ifS: usize = newNode(NK_IF, 1, 1);
    changetype<AstNode>(ifS).left = eqCond;
    changetype<AstNode>(ifS).right = thenB;
    appendChild(body, ifS);

    cur = qi.next;
  }
  let ret0: usize = newNode(NK_RETURN, 1, 1);
  changetype<AstNode>(ret0).left = mMakeInt(0);
  appendChild(body, ret0);

  f.right = body;
  appendChild(progPtr, fnPtr);
}

@unsafe
function isMacroFnDecl(fnPtr: usize): bool {
  let d: AstNode = changetype<AstNode>(fnPtr);
  if (d.kind == NK_MACRO_FN) return true;
  if (d.kind != NK_FN) return false;
  let ann: usize = d.typeNode;
  while (ann != 0) {
    let an: AstNode = changetype<AstNode>(ann);
    if (an.kind == NK_ANNOTATION && sliceEq(an.namePtr, an.nameLen, "macro" as usize, 5)) return true;
    ann = an.next;
  }
  ann = d.extra;
  while (ann != 0) {
    let an2: AstNode = changetype<AstNode>(ann);
    if (an2.kind == NK_ANNOTATION && sliceEq(an2.namePtr, an2.nameLen, "macro" as usize, 5)) return true;
    ann = an2.next;
  }
  return false;
}

@unsafe
function findMacroFn(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (isMacroFnDecl(cur) && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return cur;
    cur = d.next;
  }
  return 0;
}

@unsafe
function unwrapQuoteBlock(blkPtr: usize): usize {
  if (blkPtr == 0) return 0;
  let b: AstNode = changetype<AstNode>(blkPtr);
  if (b.kind == NK_BLOCK && b.firstChild != 0 && changetype<AstNode>(b.firstChild).next == 0) {
    let s: AstNode = changetype<AstNode>(b.firstChild);
    if ((s.kind == NK_EXPR_STMT || s.kind == NK_RETURN) && s.left != 0) return s.left;
  }
  return blkPtr;
}

@unsafe
function extractMacroQuoteTemplate(macroFnPtr: usize): usize {
  let body: usize = changetype<AstNode>(macroFnPtr).right;
  if (body == 0) return 0;
  let cur: usize = changetype<AstNode>(body).firstChild;
  while (cur != 0) {
    let st: AstNode = changetype<AstNode>(cur);
    let inner: usize = 0;
    if ((st.kind == NK_RETURN || st.kind == NK_EXPR_STMT) && st.left != 0) inner = st.left;
    if (inner != 0) {
      let inN: AstNode = changetype<AstNode>(inner);
      if (inN.kind == NK_CALL && inN.left != 0 && inN.firstChild != 0) {
        let cal: AstNode = changetype<AstNode>(inN.left);
        if (sliceEq(cal.namePtr, cal.nameLen, "__quote" as usize, 7)) {
          return unwrapQuoteBlock(inN.firstChild);
        }
      }
      if (st.kind == NK_RETURN) return inner;
    }
    cur = st.next;
  }
  return 0;
}

@unsafe
function cloneMacroAstWithSubst(nodePtr: usize, paramHead: usize, argHead: usize, depth: i32): usize {
  if (nodePtr == 0 || depth > 64) return 0;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_IDENT && paramHead != 0) {
    let p: usize = paramHead;
    let a: usize = argHead;
    while (p != 0 && a != 0) {
      let pn: AstNode = changetype<AstNode>(p);
      if (sliceEq(n.namePtr, n.nameLen, pn.namePtr, pn.nameLen)) {
        return cloneMacroAstWithSubst(a, 0, 0, depth + 1);
      }
      p = pn.next;
      a = changetype<AstNode>(a).next;
    }
  }
  let cp: usize = newNode(n.kind, n.line, n.col);
  let c: AstNode = changetype<AstNode>(cp);
  c.op = n.op;
  c.intVal = n.intVal;
  c.floatVal = n.floatVal;
  c.namePtr = n.namePtr;
  c.nameLen = n.nameLen;
  c.extPtr = n.extPtr;
  c.extLen = n.extLen;
  c.endLine = n.endLine;
  c.endCol = n.endCol;
  c.typeNode = cloneMacroAstWithSubst(n.typeNode, paramHead, argHead, depth + 1);
  c.left = cloneMacroAstWithSubst(n.left, paramHead, argHead, depth + 1);
  c.right = cloneMacroAstWithSubst(n.right, paramHead, argHead, depth + 1);
  c.extra = cloneMacroAstWithSubst(n.extra, paramHead, argHead, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    appendChild(cp, cloneMacroAstWithSubst(ch, paramHead, argHead, depth + 1));
    ch = changetype<AstNode>(ch).next;
  }
  return cp;
}

@unsafe
function overwriteAstNodeInPlace(dstPtr: usize, srcPtr: usize): void {
  if (dstPtr == 0 || srcPtr == 0) return;
  let dst: AstNode = changetype<AstNode>(dstPtr);
  let src: AstNode = changetype<AstNode>(srcPtr);
  dst.kind = src.kind;
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.typeNode = src.typeNode;
  dst.left = src.left;
  dst.right = src.right;
  dst.extra = src.extra;
  dst.firstChild = src.firstChild;
}

@unsafe
function expandMacrosInNode(progPtr: usize, nodePtr: usize, depth: i32): void {
  if (nodePtr == 0 || depth > 64) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  expandMacrosInNode(progPtr, n.left, depth + 1);
  expandMacrosInNode(progPtr, n.right, depth + 1);
  expandMacrosInNode(progPtr, n.extra, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let nxt: usize = changetype<AstNode>(ch).next;
    expandMacrosInNode(progPtr, ch, depth + 1);
    ch = nxt;
  }
  if (n.kind == NK_CALL && n.left != 0) {
    let cal: AstNode = changetype<AstNode>(n.left);
    if (n.op == 2) {
      let mFn: usize = findMacroFn(progPtr, cal.namePtr, cal.nameLen);
      if (mFn != 0) {
        let tmpl: usize = extractMacroQuoteTemplate(mFn);
        if (tmpl != 0) {
          let expanded: usize = cloneMacroAstWithSubst(tmpl, changetype<AstNode>(mFn).firstChild, n.firstChild, 0);
          overwriteAstNodeInPlace(nodePtr, expanded);
          expandMacrosInNode(progPtr, nodePtr, depth + 1);
          return;
        }
      }
    } else if (sliceEq(cal.namePtr, cal.nameLen, "__quote" as usize, 7) && n.firstChild != 0) {
      let unwrapped: usize = unwrapQuoteBlock(n.firstChild);
      if (unwrapped != 0) {
        overwriteAstNodeInPlace(nodePtr, unwrapped);
      }
    }
  }
}

@unsafe
export function macroExpandProgram(progPtr: usize): void {
  let prog = changetype<AstNode>(progPtr);
  let qListHeadPtr: usize = alloc(8);
  store<usize>(qListHeadPtr, 0);
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    let isFnAnn = decl.kind == NK_FN && decl.typeNode != 0;
    let isEntAnn = decl.kind == NK_ENTITY && decl.extra != 0;
    if (isFnAnn || isEntAnn) {
      let annPtr = isFnAnn ? decl.typeNode : decl.extra;
      let keptHead: usize = 0;
      let keptTail: usize = 0;
      while (annPtr != 0) {
        let ann = changetype<AstNode>(annPtr);
        let nextAnn: usize = ann.next;
        let consumed: bool = false;
        if (ann.kind == NK_ANNOTATION) {
          let isQueryAnn: bool = mMatchLit(ann.namePtr, ann.nameLen, 113, 117, 101, 114, 121, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5);
          let isTrackedAnn: bool = mMatchLit(ann.namePtr, ann.nameLen, 116, 114, 97, 99, 107, 101, 100, 0, 0, 0, 0, 0, 0, 0, 0, 7);
          if (decl.kind == NK_FN && (isQueryAnn || isTrackedAnn)) {
            let qk: i32 = ann.intVal > 0 ? ann.intVal : fnvQueryKind(decl.namePtr, decl.nameLen);
            lowerQueryAnnotationFn(progPtr, cur, qk, qListHeadPtr);
            consumed = true;
          } else {
            // Find matching NK_MACRO_FN
            let mCur = prog.firstChild;
            while (mCur != 0) {
              let mNode = changetype<AstNode>(mCur);
              if (mNode.kind == NK_MACRO_FN && mStrEq(mNode.namePtr, mNode.nameLen, ann.namePtr, ann.nameLen)) {
                let varsPtr = alloc(8);
                store<usize>(varsPtr, 0);
                let p1 = mNode.firstChild;
                if (p1 != 0) {
                  let pn1 = changetype<AstNode>(p1);
                  setVar(varsPtr, pn1.namePtr, pn1.nameLen, cur as i32);
                  let p2 = pn1.next;
                  if (p2 != 0) {
                    let pn2 = changetype<AstNode>(p2);
                    setVar(varsPtr, pn2.namePtr, pn2.nameLen, ann.intVal);
                  }
                }
                evalMacroStmt(varsPtr, mNode.right);
                consumed = true;
                break;
              }
              mCur = mNode.next;
            }
          }
        }
        if (!consumed) {
          ann.next = 0;
          if (keptHead == 0) {
            keptHead = annPtr;
            keptTail = annPtr;
          } else {
            changetype<AstNode>(keptTail).next = annPtr;
            keptTail = annPtr;
          }
        }
        annPtr = nextAnn;
      }
      if (isFnAnn) decl.typeNode = keptHead;
      else decl.extra = keptHead;
    }
    cur = decl.next;
  }
  let qListHead: usize = load<usize>(qListHeadPtr);
  if (qListHead != 0) {
    appendQueryPullDispatcher(progPtr, qListHead);
  }

  // Expand expression/statement-level `@macro(...)` calls and `quote { ... }`
  cur = prog.firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (!isMacroFnDecl(cur) && (d.kind == NK_FN || d.kind == NK_GLOBAL_LET)) {
      expandMacrosInNode(progPtr, cur, 0);
    }
    cur = d.next;
  }

  // Unlink `@macro fn` template declarations before type checking
  let prevM: usize = 0;
  cur = prog.firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    let nxt: usize = d.next;
    if (isMacroFnDecl(cur)) {
      if (prevM == 0) prog.firstChild = nxt;
      else changetype<AstNode>(prevM).next = nxt;
    } else {
      prevM = cur;
    }
    cur = nxt;
  }
}
