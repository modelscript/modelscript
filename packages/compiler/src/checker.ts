// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, host_eprint, host_exit, printI32, sliceEq } from "./arena";
import {
  AstNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CONTINUE,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_MEMBER,
  NK_METACLASS,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
} from "./ast";
import { deepMergeProps } from "./elaborate";
import {
  TK_AMP,
  TK_ANDAND,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_NEQ,
  TK_OROR,
} from "./lexer";

export const TY_VOID: i32 = 0;
export const TY_I32: i32 = 1;
export const TY_U8: i32 = 2;
export const TY_BOOL: i32 = 3;
export const TY_USIZE: i32 = 4;
export const TY_U32: i32 = 5;
export const TY_F64: i32 = 6;
export const TY_STRUCT_BASE: i32 = 100;

@unmanaged
export class FieldInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  offset: i32;
  size: i32;
  next: usize;
}

@unmanaged
export class StructInfo {
  id: i32;
  namePtr: usize;
  nameLen: i32;
  firstField: usize;
  size: i32;
  nodePtr: usize;
  next: usize;
}

@unmanaged
export class FnInfo {
  namePtr: usize;
  nameLen: i32;
  isExport: i32;
  isDeclare: i32;
  extPtr: usize;
  extLen: i32;
  paramCount: i32;
  retType: i32;
  wasmIdx: i32;
  nodePtr: usize;
  next: usize;
}

@unmanaged
export class GlobalInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  globalIdx: i32;
  nodePtr: usize;
  next: usize;
}

@unmanaged
export class LocalInfo {
  namePtr: usize;
  nameLen: i32;
  typeId: i32;
  localIdx: i32;
  depth: i32;
  next: usize;
}

@unmanaged
export class StrEntry {
  ptr: usize;
  len: i32;
  offset: i32;
  next: usize;
}

@unmanaged
export class CheckContext {
  firstStruct: usize;
  structCount: i32;
  firstFn: usize;
  importCount: i32;
  defFnCount: i32;
  firstGlobal: usize;
  globalCount: i32;
  // String literal data segment
  firstStr: usize;
  lastStr: usize;
  dataLen: i32;
  // Symbolic block flag
  inSymBlock: i32;
  symBlockCount: i32;
  // Per-function state
  firstLocal: usize;
  localCount: i32;
  localTypesPtr: usize;
  scopeDepth: i32;
  curRetType: i32;
}

function chkMatchLit(ptr: usize, len: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32, c7: i32, c8: i32, c9: i32, targetLen: i32): bool {
  if (len != targetLen) return false;
  if (targetLen > 0 && load<u8>(ptr) != (c0 as u8)) return false;
  if (targetLen > 1 && load<u8>(ptr + 1) != (c1 as u8)) return false;
  if (targetLen > 2 && load<u8>(ptr + 2) != (c2 as u8)) return false;
  if (targetLen > 3 && load<u8>(ptr + 3) != (c3 as u8)) return false;
  if (targetLen > 4 && load<u8>(ptr + 4) != (c4 as u8)) return false;
  if (targetLen > 5 && load<u8>(ptr + 5) != (c5 as u8)) return false;
  if (targetLen > 6 && load<u8>(ptr + 6) != (c6 as u8)) return false;
  if (targetLen > 7 && load<u8>(ptr + 7) != (c7 as u8)) return false;
  if (targetLen > 8 && load<u8>(ptr + 8) != (c8 as u8)) return false;
  if (targetLen > 9 && load<u8>(ptr + 9) != (c9 as u8)) return false;
  return true;
}

function checkError(node: AstNode): void {
  printI32(node.line);
  if (node.namePtr != 0 && node.nameLen > 0) {
    host_eprint(node.namePtr, node.nameLen);
  }
  host_exit(1);
}

function findStruct(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  let cur = ctx.firstStruct;
  while (cur != 0) {
    let st = changetype<StructInfo>(cur);
    if (sliceEq(st.namePtr, st.nameLen, namePtr, nameLen)) return cur;
    cur = st.next;
  }
  return 0;
}

function findStructById(ctx: CheckContext, id: i32): usize {
  let cur = ctx.firstStruct;
  while (cur != 0) {
    let st = changetype<StructInfo>(cur);
    if (st.id == id) return cur;
    cur = st.next;
  }
  return 0;
}

function findFn(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  let cur = ctx.firstFn;
  while (cur != 0) {
    let f = changetype<FnInfo>(cur);
    if (sliceEq(f.namePtr, f.nameLen, namePtr, nameLen)) return cur;
    cur = f.next;
  }
  return 0;
}

function findGlobal(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  let cur = ctx.firstGlobal;
  while (cur != 0) {
    let g = changetype<GlobalInfo>(cur);
    if (sliceEq(g.namePtr, g.nameLen, namePtr, nameLen)) return cur;
    cur = g.next;
  }
  return 0;
}

function findLocal(ctx: CheckContext, namePtr: usize, nameLen: i32): usize {
  let cur = ctx.firstLocal;
  while (cur != 0) {
    let l = changetype<LocalInfo>(cur);
    if (sliceEq(l.namePtr, l.nameLen, namePtr, nameLen)) return cur;
    cur = l.next;
  }
  return 0;
}

function resolveTypeNode(ctx: CheckContext, typeNodePtr: usize): i32 {
  if (typeNodePtr == 0) return TY_VOID;
  let node = changetype<AstNode>(typeNodePtr);
  let p = node.namePtr;
  let l = node.nameLen;
  // void
  if (chkMatchLit(p, l, 118, 111, 105, 100, 0, 0, 0, 0, 0, 0, 4)) return TY_VOID;
  // i32
  if (chkMatchLit(p, l, 105, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_I32;
  // u8
  if (chkMatchLit(p, l, 117, 56, 0, 0, 0, 0, 0, 0, 0, 0, 2)) return TY_U8;
  // u32
  if (chkMatchLit(p, l, 117, 51, 50, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_U32;
  // f64
  if (chkMatchLit(p, l, 102, 54, 52, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_F64;
  // bool
  if (chkMatchLit(p, l, 98, 111, 111, 108, 0, 0, 0, 0, 0, 0, 4)) return TY_BOOL;
  // usize
  if (chkMatchLit(p, l, 117, 115, 105, 122, 101, 0, 0, 0, 0, 0, 5)) return TY_USIZE;
  // ptr<T>
  if (chkMatchLit(p, l, 112, 116, 114, 0, 0, 0, 0, 0, 0, 0, 3)) return TY_USIZE;
  // Slice
  if (chkMatchLit(p, l, 83, 108, 105, 99, 101, 0, 0, 0, 0, 0, 5)) return TY_USIZE;

  let stPtr = findStruct(ctx, p, l);
  if (stPtr != 0) {
    return TY_STRUCT_BASE + changetype<StructInfo>(stPtr).id;
  }
  checkError(node);
  return TY_I32;
}

export function typeByteSize(ty: i32): i32 {
  if (ty == TY_U8) return 1;
  if (ty == TY_F64) return 8;
  if (ty == TY_VOID) return 0;
  return 4;
}

function addLocal(ctx: CheckContext, namePtr: usize, nameLen: i32, typeId: i32): i32 {
  let idx = ctx.localCount;
  ctx.localCount += 1;
  if (ctx.localTypesPtr != 0) {
    store<i32>(ctx.localTypesPtr + ((idx * 4) as usize), typeId);
  }
  let lPtr = alloc(24);
  let l = changetype<LocalInfo>(lPtr);
  l.namePtr = namePtr;
  l.nameLen = nameLen;
  l.typeId = typeId;
  l.localIdx = idx;
  l.depth = ctx.scopeDepth;
  // Prepend so inner scopes shadow outer scopes
  l.next = ctx.firstLocal;
  ctx.firstLocal = lPtr;
  return idx;
}

function popScopeLocals(ctx: CheckContext, depth: i32): void {
  while (ctx.firstLocal != 0) {
    let l = changetype<LocalInfo>(ctx.firstLocal);
    if (l.depth < depth) break;
    ctx.firstLocal = l.next;
  }
}

function checkExpr(ctx: CheckContext, exprPtr: usize): i32 {
  if (exprPtr == 0) return TY_VOID;
  let node = changetype<AstNode>(exprPtr);
  let k = node.kind;

  if (k == NK_INT) {
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  if (k == NK_FLOAT) {
    node.resolvedType = TY_F64;
    return TY_F64;
  }
  if (k == NK_BOOL) {
    node.resolvedType = TY_BOOL;
    return TY_BOOL;
  }
  if (k == NK_STR) {
    let offset = 1024 + ctx.dataLen;
    let sPtr = alloc(24);
    let s = changetype<StrEntry>(sPtr);
    s.ptr = node.namePtr;
    s.len = node.nameLen;
    s.offset = offset;
    if (ctx.lastStr == 0) {
      ctx.firstStr = sPtr;
    } else {
      changetype<StrEntry>(ctx.lastStr).next = sPtr;
    }
    ctx.lastStr = sPtr;
    ctx.dataLen += node.nameLen + 1; // null-terminated
    node.resolvedIdx = offset;
    node.resolvedType = TY_USIZE;
    return TY_USIZE;
  }
  if (k == NK_IDENT) {
    let lPtr = findLocal(ctx, node.namePtr, node.nameLen);
    if (lPtr != 0) {
      let l = changetype<LocalInfo>(lPtr);
      node.resolvedIdx = l.localIdx;
      node.resolvedType = l.typeId;
      return l.typeId;
    }
    let gPtr = findGlobal(ctx, node.namePtr, node.nameLen);
    if (gPtr != 0) {
      let g = changetype<GlobalInfo>(gPtr);
      node.resolvedIdx = -(g.globalIdx + 1);
      node.resolvedType = g.typeId;
      return g.typeId;
    }
    checkError(node);
    return TY_I32;
  }
  if (k == NK_UNARY) {
    let t = checkExpr(ctx, node.left);
    node.resolvedType = t;
    return t;
  }
  if (k == NK_BINARY) {
    let lt = checkExpr(ctx, node.left);
    let rt = checkExpr(ctx, node.right);
    let op = node.op;
    let opTy = (lt == TY_F64 || rt == TY_F64) ? TY_F64 : lt;
    node.intVal = opTy;
    if (
      op == TK_EQEQ ||
      op == TK_NEQ ||
      op == TK_LT ||
      op == TK_LTE ||
      op == TK_GT ||
      op == TK_GTE ||
      op == TK_ANDAND ||
      op == TK_OROR
    ) {
      node.resolvedType = TY_BOOL;
      return TY_BOOL;
    }
    node.resolvedType = opTy;
    return opTy;
  }
  if (k == NK_TERNARY) {
    checkExpr(ctx, node.left);
    let tt = checkExpr(ctx, node.right);
    checkExpr(ctx, node.extra);
    node.resolvedType = tt;
    return tt;
  }
  if (k == NK_ASSIGN) {
    let lt = checkExpr(ctx, node.left);
    let _rt = checkExpr(ctx, node.right);
    node.resolvedType = lt;
    return lt;
  }
  if (k == NK_CAST) {
    let srcTy = checkExpr(ctx, node.left);
    let ty = resolveTypeNode(ctx, node.typeNode);
    node.intVal = srcTy;
    node.resolvedType = ty;
    return ty;
  }
  if (k == NK_MEMBER) {
    let targetTy = checkExpr(ctx, node.left);
    // Check memory.grow
    if (changetype<AstNode>(node.left).kind == NK_IDENT) {
      let idNode = changetype<AstNode>(node.left);
      if (chkMatchLit(idNode.namePtr, idNode.nameLen, 109, 101, 109, 111, 114, 121, 0, 0, 0, 0, 6)) {
        node.resolvedType = TY_I32;
        node.resolvedIdx = -1;
        return TY_I32;
      }
    }
    if (targetTy < TY_STRUCT_BASE) {
      checkError(node);
      return TY_I32;
    }
    let stPtr = findStructById(ctx, targetTy - TY_STRUCT_BASE);
    if (stPtr == 0) {
      checkError(node);
      return TY_I32;
    }
    let fPtr = changetype<StructInfo>(stPtr).firstField;
    while (fPtr != 0) {
      let f = changetype<FieldInfo>(fPtr);
      if (sliceEq(f.namePtr, f.nameLen, node.namePtr, node.nameLen)) {
        node.resolvedIdx = f.offset;
        node.resolvedType = f.typeId;
        return f.typeId;
      }
      fPtr = f.next;
    }
    checkError(node);
    return TY_I32;
  }
  if (k == NK_INDEX) {
    checkExpr(ctx, node.left);
    checkExpr(ctx, node.right);
    node.resolvedType = TY_I32;
    return TY_I32;
  }
  if (k == NK_ARRAY_LIT) {
    let cur = node.firstChild;
    while (cur != 0) {
      checkExpr(ctx, cur);
      cur = changetype<AstNode>(cur).next;
    }
    node.resolvedType = TY_USIZE;
    return TY_USIZE;
  }
  if (k == NK_RECORD_LIT) {
    let stPtr: usize = 0;
    if (node.left != 0) {
      let typeIdent = changetype<AstNode>(node.left);
      stPtr = findStruct(ctx, typeIdent.namePtr, typeIdent.nameLen);
      if (stPtr == 0) {
        checkError(typeIdent);
        return TY_I32;
      }
      let st = changetype<StructInfo>(stPtr);
      // Deep-merge entity/metaclass defaults underneath literal overrides
      deepMergeProps(exprPtr, st.nodePtr);
      let pPtr = node.firstChild;
      while (pPtr != 0) {
        let prop = changetype<AstNode>(pPtr);
        if (prop.kind == NK_PROP) {
          let fPtr = st.firstField;
          while (fPtr != 0) {
            let f = changetype<FieldInfo>(fPtr);
            if (sliceEq(f.namePtr, f.nameLen, prop.namePtr, prop.nameLen)) {
              prop.resolvedIdx = f.offset;
              prop.resolvedType = f.typeId;
              break;
            }
            fPtr = f.next;
          }
          if (prop.right != 0) {
            checkExpr(ctx, prop.right);
          }
        }
        pPtr = prop.next;
      }
      node.resolvedIdx = (st.size + 7) & ~7;
      node.resolvedType = TY_STRUCT_BASE + st.id;
      return node.resolvedType;
    } else {
      // Anonymous JSONiq record `{ a: 1, b: 2.0 }`
      let newStPtr = alloc(40);
      let st = changetype<StructInfo>(newStPtr);
      st.id = ctx.structCount;
      ctx.structCount += 1;
      st.nodePtr = exprPtr;
      let offset = 0;
      let lastField: usize = 0;
      let pPtr = node.firstChild;
      while (pPtr != 0) {
        let prop = changetype<AstNode>(pPtr);
        if (prop.kind == NK_PROP) {
          let fTy = prop.right != 0 ? checkExpr(ctx, prop.right) : TY_I32;
          if (prop.typeNode != 0) fTy = resolveTypeNode(ctx, prop.typeNode);
          let fSize = typeByteSize(fTy);
          if (fSize > 1) offset = (offset + fSize - 1) & ~(fSize - 1);
          prop.resolvedIdx = offset;
          prop.resolvedType = fTy;

          let fInfoPtr = alloc(24);
          let fInfo = changetype<FieldInfo>(fInfoPtr);
          fInfo.namePtr = prop.namePtr;
          fInfo.nameLen = prop.nameLen;
          fInfo.typeId = fTy;
          fInfo.offset = offset;
          fInfo.size = fSize;
          if (lastField == 0) st.firstField = fInfoPtr;
          else changetype<FieldInfo>(lastField).next = fInfoPtr;
          lastField = fInfoPtr;
          offset += fSize;
        }
        pPtr = prop.next;
      }
      st.size = (offset + 7) & ~7;
      st.next = ctx.firstStruct;
      ctx.firstStruct = newStPtr;
      node.resolvedIdx = st.size;
      node.resolvedType = TY_STRUCT_BASE + st.id;
      return node.resolvedType;
    }
  }
  if (k == NK_CALL) {
    let arg = node.firstChild;
    while (arg != 0) {
      checkExpr(ctx, arg);
      arg = changetype<AstNode>(arg).next;
    }
    let callee = changetype<AstNode>(node.left);
    // Builtins: load<T>, store<T>, changetype<T>, memory.grow
    if (callee.kind == NK_IDENT) {
      let cp = callee.namePtr;
      let cl = callee.nameLen;
      // load
      if (chkMatchLit(cp, cl, 108, 111, 97, 100, 0, 0, 0, 0, 0, 0, 4)) {
        let ty = resolveTypeNode(ctx, node.extra);
        node.resolvedIdx = -2; // builtin load
        node.resolvedType = ty;
        return ty;
      }
      // store
      if (chkMatchLit(cp, cl, 115, 116, 111, 114, 101, 0, 0, 0, 0, 0, 5)) {
        let ty = resolveTypeNode(ctx, node.extra);
        node.resolvedIdx = -3; // builtin store
        node.resolvedType = TY_VOID;
        if (node.extra != 0) changetype<AstNode>(node.extra).resolvedType = ty;
        return TY_VOID;
      }
      // changetype
      if (chkMatchLit(cp, cl, 99, 104, 97, 110, 103, 101, 116, 121, 112, 101, 10)) {
        let ty = resolveTypeNode(ctx, node.extra);
        node.resolvedIdx = -4; // builtin changetype
        node.resolvedType = ty;
        return ty;
      }
      let fnPtr = findFn(ctx, cp, cl);
      if (fnPtr == 0) {
        if (ctx.inSymBlock != 0) {
          // Symbolic operators (e.g., der, connect, pre) are valid inside @symbolic blocks
          node.resolvedIdx = -10;
          node.resolvedType = TY_F64;
          return TY_F64;
        }
        checkError(callee);
        return TY_I32;
      }
      let fnInfo = changetype<FnInfo>(fnPtr);
      node.resolvedIdx = fnInfo.wasmIdx;
      node.resolvedType = fnInfo.retType;
      return fnInfo.retType;
    }
    if (callee.kind == NK_MEMBER) {
      // memory.grow(pages)
      node.resolvedIdx = -5;
      node.resolvedType = TY_I32;
      return TY_I32;
    }
    checkError(node);
    return TY_I32;
  }
  return TY_VOID;
}

function checkStmt(ctx: CheckContext, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;

  if (k == NK_BLOCK) {
    ctx.scopeDepth += 1;
    let cur = node.firstChild;
    while (cur != 0) {
      checkStmt(ctx, cur);
      cur = changetype<AstNode>(cur).next;
    }
    popScopeLocals(ctx, ctx.scopeDepth);
    ctx.scopeDepth -= 1;
    return;
  }
  if (k == NK_LET) {
    let ty = TY_I32;
    if (node.right != 0) {
      ty = checkExpr(ctx, node.right);
    }
    if (node.typeNode != 0) {
      ty = resolveTypeNode(ctx, node.typeNode);
    }
    let idx = addLocal(ctx, node.namePtr, node.nameLen, ty);
    node.resolvedIdx = idx;
    node.resolvedType = ty;
    return;
  }
  if (k == NK_RETURN) {
    if (node.left != 0) {
      checkExpr(ctx, node.left);
    }
    return;
  }
  if (k == NK_IF) {
    checkExpr(ctx, node.left);
    checkStmt(ctx, node.right);
    if (node.extra != 0) checkStmt(ctx, node.extra);
    return;
  }
  if (k == NK_WHILE) {
    checkExpr(ctx, node.left);
    checkStmt(ctx, node.right);
    return;
  }
  if (k == NK_EXPR_STMT) {
    if (node.left != 0) checkExpr(ctx, node.left);
    return;
  }
  if (k == NK_BREAK || k == NK_CONTINUE) {
    return;
  }
}

export function checkProgram(progPtr: usize): usize {
  let ctxPtr = alloc(128);
  let ctx = changetype<CheckContext>(ctxPtr);
  let prog = changetype<AstNode>(progPtr);

  // Pass 1a: Register structs, entities, and metaclasses
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_STRUCT || decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let stPtr = alloc(40);
      let st = changetype<StructInfo>(stPtr);
      st.id = ctx.structCount;
      ctx.structCount += 1;
      st.namePtr = decl.namePtr;
      st.nameLen = decl.nameLen;
      st.nodePtr = cur;
      st.next = ctx.firstStruct;
      ctx.firstStruct = stPtr;
      decl.resolvedIdx = st.id;
    }
    cur = decl.next;
  }

  // Pass 1b: Compute struct/entity field offsets & sizes
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_STRUCT || decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let stPtr = findStruct(ctx, decl.namePtr, decl.nameLen);
      let st = changetype<StructInfo>(stPtr);
      let offset = 0;
      let lastField: usize = 0;
      let fNodePtr = decl.firstChild;
      while (fNodePtr != 0) {
        let fNode = changetype<AstNode>(fNodePtr);
        if (fNode.kind == NK_FIELD || fNode.kind == NK_PROP) {
          let fTy = TY_I32;
          if (fNode.typeNode != 0) {
            fTy = resolveTypeNode(ctx, fNode.typeNode);
          } else if (fNode.right != 0) {
            let rk = changetype<AstNode>(fNode.right).kind;
            if (rk == NK_FLOAT) fTy = TY_F64;
            else if (rk == NK_BOOL) fTy = TY_BOOL;
            else if (rk == NK_STR) fTy = TY_USIZE;
          }
          let fSize = typeByteSize(fTy);
          let align = fSize;
          if (align > 1) {
            offset = (offset + align - 1) & ~(align - 1);
          }
          let fInfoPtr = alloc(24);
          let fInfo = changetype<FieldInfo>(fInfoPtr);
          fInfo.namePtr = fNode.namePtr;
          fInfo.nameLen = fNode.nameLen;
          fInfo.typeId = fTy;
          fInfo.offset = offset;
          fInfo.size = fSize;
          if (lastField == 0) st.firstField = fInfoPtr;
          else changetype<FieldInfo>(lastField).next = fInfoPtr;
          lastField = fInfoPtr;
          offset += fSize;
        }
        fNodePtr = fNode.next;
      }
      st.size = (offset + 3) & ~3;
      decl.resolvedType = st.size;
    }
    cur = decl.next;
  }

  // Pass 1c: Register globals and functions (imports first, then defined)
  let fnIdx = 0;
  // Imports
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_FN && (decl.op & 2) != 0) {
      let fnPtr = alloc(48);
      let f = changetype<FnInfo>(fnPtr);
      f.namePtr = decl.namePtr;
      f.nameLen = decl.nameLen;
      f.isExport = decl.op & 1;
      f.isDeclare = 1;
      f.extPtr = decl.extLen > 0 ? decl.extPtr : decl.namePtr;
      f.extLen = decl.extLen > 0 ? decl.extLen : decl.nameLen;
      f.retType = resolveTypeNode(ctx, decl.extra);
      f.wasmIdx = fnIdx;
      f.nodePtr = cur;
      fnIdx += 1;
      ctx.importCount += 1;

      let pPtr = decl.firstChild;
      while (pPtr != 0) {
        let pNode = changetype<AstNode>(pPtr);
        pNode.resolvedType = resolveTypeNode(ctx, pNode.typeNode);
        f.paramCount += 1;
        pPtr = pNode.next;
      }
      decl.resolvedIdx = f.wasmIdx;
      decl.resolvedType = f.retType;
      f.next = ctx.firstFn;
      ctx.firstFn = fnPtr;
    }
    cur = decl.next;
  }

  // Defined functions & globals
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_FN && (decl.op & 2) == 0) {
      let fnPtr = alloc(48);
      let f = changetype<FnInfo>(fnPtr);
      f.namePtr = decl.namePtr;
      f.nameLen = decl.nameLen;
      f.isExport = decl.op & 1;
      f.isDeclare = 0;
      f.retType = resolveTypeNode(ctx, decl.extra);
      f.wasmIdx = fnIdx;
      f.nodePtr = cur;
      fnIdx += 1;
      ctx.defFnCount += 1;

      let pPtr = decl.firstChild;
      while (pPtr != 0) {
        let pNode = changetype<AstNode>(pPtr);
        pNode.resolvedType = resolveTypeNode(ctx, pNode.typeNode);
        f.paramCount += 1;
        pPtr = pNode.next;
      }
      decl.resolvedIdx = f.wasmIdx;
      decl.resolvedType = f.retType;
      f.next = ctx.firstFn;
      ctx.firstFn = fnPtr;
    } else if (decl.kind == NK_GLOBAL_LET) {
      let gPtr = alloc(24);
      let g = changetype<GlobalInfo>(gPtr);
      g.namePtr = decl.namePtr;
      g.nameLen = decl.nameLen;
      g.typeId = decl.typeNode != 0 ? resolveTypeNode(ctx, decl.typeNode) : TY_I32;
      g.globalIdx = ctx.globalCount;
      g.nodePtr = cur;
      ctx.globalCount += 1;
      decl.resolvedIdx = g.globalIdx;
      decl.resolvedType = g.typeId;
      g.next = ctx.firstGlobal;
      ctx.firstGlobal = gPtr;
    }
    cur = decl.next;
  }

  // Pass 2: Check function bodies, global initializers, & symbolic blocks
  cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_GLOBAL_LET && decl.right != 0) {
      checkExpr(ctx, decl.right);
    } else if (decl.kind == NK_RECORD_LIT || decl.kind == NK_ARRAY_LIT) {
      checkExpr(ctx, cur);
    } else if (decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let stPtr = findStruct(ctx, decl.namePtr, decl.nameLen);
      if (stPtr != 0) {
        ctx.firstLocal = 0;
        ctx.localCount = 0;
        ctx.localTypesPtr = 0;
        ctx.scopeDepth = 1;
        let fPtr = changetype<StructInfo>(stPtr).firstField;
        while (fPtr != 0) {
          let f = changetype<FieldInfo>(fPtr);
          addLocal(ctx, f.namePtr, f.nameLen, f.typeId);
          fPtr = f.next;
        }
        ctx.inSymBlock = 1;
        let child = decl.firstChild;
        while (child != 0) {
          let ch = changetype<AstNode>(child);
          if (ch.kind == NK_SYM_BLOCK) {
            ctx.symBlockCount += 1;
            let stmtExpr = ch.firstChild;
            while (stmtExpr != 0) {
              checkExpr(ctx, stmtExpr);
              stmtExpr = changetype<AstNode>(stmtExpr).next;
            }
          }
          child = ch.next;
        }
        ctx.inSymBlock = 0;
        popScopeLocals(ctx, 1);
        ctx.scopeDepth = 0;
      }
    } else if (decl.kind == NK_FN && (decl.op & 2) == 0) {
      ctx.firstLocal = 0;
      ctx.localCount = 0;
      ctx.localTypesPtr = alloc(1024);
      ctx.scopeDepth = 0;
      ctx.curRetType = decl.resolvedType;

      let pPtr = decl.firstChild;
      while (pPtr != 0) {
        let pNode = changetype<AstNode>(pPtr);
        pNode.resolvedIdx = addLocal(ctx, pNode.namePtr, pNode.nameLen, pNode.resolvedType);
        pPtr = pNode.next;
      }
      checkStmt(ctx, decl.right);
      // Store total local count (params + body locals) in decl.intVal and localTypesPtr in decl.extPtr
      decl.intVal = ctx.localCount;
      decl.extPtr = ctx.localTypesPtr;
    }
    cur = decl.next;
  }

  prog.extra = ctxPtr;
  return ctxPtr;
}
