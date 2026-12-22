// SPDX-License-Identifier: AGPL-3.0-or-later
// Contextual lambda parameter & return-type inference for generic calls (e.g. `words.map(s => s.len)`).
// Stage-0 safe: no generics, no 6-char *Mark locals, no ternary string literals.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind, appendChild, makeType, newNode } from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import {
  TK_ANDAND,
  TK_BANG,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_NEQ,
  TK_OROR,
} from "../parse/tokens";

// Lightweight linked-list environment binding lambda parameter and local names to their type AST nodes.
export class LambdaInferEnv {
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  next: LambdaInferEnv?;

  constructor(namePtr: usize, nameLen: i32, typeNode: AstNode?, next: LambdaInferEnv?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.typeNode = typeNode;
    this.next = next;
  }
}

export function isLambdaArgNode(node: AstNode?): bool {
  return node != null && node.kind == NodeKind.Lambda;
}

export function isUnannotatedLambdaParam(paramNode: AstNode?): bool {
  return paramNode != null && paramNode.kind == NodeKind.Param && paramNode.typeNode == null;
}

function isFnTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  return ty.nameLen == 2 && bytesSliceEqual(ty.namePtr, 2, "Fn" as usize, 2);
}

// Unwraps `opt<Fn(...)>` or `Fn(...)` to its underlying `Fn` TypeNamed node.
export function unwrapExpectedFnType(ty: AstNode?): AstNode? {
  let cur = ty;
  let hops = 0;
  while (cur != null && hops < 8) {
    if (cur.kind == NodeKind.TypeNamed && cur.firstChild != null && cur.nameLen == 3 && bytesSliceEqual(cur.namePtr, 3, "opt" as usize, 3)) {
      cur = cur.firstChild;
      hops += 1;
      continue;
    }
    break;
  }
  if (isFnTypeNode(cur)) return cur;
  return null;
}

function unwrapOptOrPtrTypeNode(ty: AstNode?): AstNode? {
  let cur = ty;
  let hops = 0;
  while (cur != null && hops < 8) {
    if (cur.kind == NodeKind.TypeNamed && cur.firstChild != null) {
      if (cur.nameLen == 3 && bytesSliceEqual(cur.namePtr, 3, "opt" as usize, 3)) {
        cur = cur.firstChild;
        hops += 1;
        continue;
      }
      if (cur.nameLen == 3 && bytesSliceEqual(cur.namePtr, 3, "ptr" as usize, 3)) {
        cur = cur.firstChild;
        hops += 1;
        continue;
      }
    }
    break;
  }
  return cur;
}

function stripModPfx(sv: String): String {
  unsafe {
    if (sv.len >= 4 && sv.data[0] == 95u8 && sv.data[1] == 109u8) {
      let i: isize = 2;
      while (i < sv.len && sv.data[i] >= 48u8 && sv.data[i] <= 57u8) i += 1;
      if (i > 2 && i < sv.len && sv.data[i] == 95u8) {
        return sv.slice(i + 1, sv.len);
      }
    }
  }
  return sv;
}

function nameMatchesNode(node: AstNode, namePtr: usize, nameLen: i32): bool {
  return node.nameLen == nameLen && nameLen > 0 && bytesSliceEqual(node.namePtr, node.nameLen, namePtr, nameLen);
}

// Returns true if `ty` contains any type parameter declared in `paramHead`.
export function typeMentionsParam(ty: AstNode?, paramHead: AstNode?, depth: i32): bool {
  if (ty == null || paramHead == null || depth > 24) return false;
  if (ty.kind == NodeKind.TypeNamed && ty.firstChild == null && ty.nameLen > 0) {
    let p: AstNode? = paramHead;
    while (p != null) {
      if (nameMatchesNode(p, ty.namePtr, ty.nameLen)) return true;
      p = p.next;
    }
  }
  if (typeMentionsParam(ty.right, paramHead, depth + 1)) return true;
  let ch = ty.firstChild;
  while (ch != null) {
    if (typeMentionsParam(ch, paramHead, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

// Substitutes `paramHead -> argHead` inside `ty`, returning a fresh cloned AST node.
export function substTypeParamInAst(
  ty: AstNode?,
  paramHead: AstNode?,
  argHead: AstNode?,
  depth: i32
): AstNode? {
  if (ty == null || depth > 24) return null;
  if (ty.kind == NodeKind.TypeNamed && ty.firstChild == null && paramHead != null && argHead != null) {
    let p: AstNode? = paramHead;
    let a: AstNode? = argHead;
    while (p != null && a != null) {
      if (nameMatchesNode(p, ty.namePtr, ty.nameLen)) {
        return cloneAstTree(a, 0);
      }
      p = p.next;
      a = a.next;
    }
  }
  let cp = newNode(ty.kind, ty.line, ty.col);
  cp.op = ty.op;
  cp.intVal = ty.intVal;
  cp.intVal64 = ty.intVal64;
  cp.namePtr = ty.namePtr;
  cp.nameLen = ty.nameLen;
  cp.extPtr = ty.extPtr;
  cp.extLen = ty.extLen;
  if (ty.right != null) {
    cp.right = substTypeParamInAst(ty.right, paramHead, argHead, depth + 1);
  }
  let ch = ty.firstChild;
  while (ch != null) {
    let sub = substTypeParamInAst(ch, paramHead, argHead, depth + 1);
    if (sub != null) appendChild(cp, sub);
    ch = ch.next;
  }
  return cp;
}

function lookupLambdaEnv(env: LambdaInferEnv?, namePtr: usize, nameLen: i32): AstNode? {
  let cur = env;
  while (cur != null) {
    if (cur.nameLen == nameLen && nameLen > 0 && bytesSliceEqual(cur.namePtr, cur.nameLen, namePtr, nameLen)) {
      return cur.typeNode;
    }
    cur = cur.next;
  }
  return null;
}

function findTypeDeclForInfer(prog: AstNode, typeName: String): AstNode? {
  let plain = stripModPfx(typeName);
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Metaclass) {
      let nm = cur.nameView();
      if (nm.equals(typeName) || stripModPfx(nm).equals(plain)) {
        return cur;
      }
    }
    cur = cur.next;
  }
  return null;
}

function findMethodDeclOnType(prog: AstNode, typeName: String, methodName: String): AstNode? {
  let curName = typeName;
  let hops = 0;
  while (hops < 16) {
    let decl = findTypeDeclForInfer(prog, curName);
    if (decl != null) {
      // Search inline methods first (generic types keep methods inline before monomorphization).
      let ch = decl.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Fn && ch.hasName(methodName)) return ch;
        ch = ch.next;
      }
    }
    // Search hoisted `Type_method` functions at program scope.
    let plainType = stripModPfx(curName);
    let fnCur = prog.firstChild;
    while (fnCur != null) {
      if (fnCur.kind == NodeKind.Fn && fnCur.nameLen > (plainType.len as i32) + 1 + (methodName.len as i32) - 1) {
        let fnNm = stripModPfx(fnCur.nameView());
        if (fnNm.len == plainType.len + 1 + methodName.len) {
          let p = fnNm.data as usize;
          unsafe {
            if (
              (p as u8*)[plainType.len] == ('_' as u8) &&
              bytesSliceEqual(p, plainType.len as i32, plainType.data as usize, plainType.len as i32) &&
              bytesSliceEqual(p + ((plainType.len + 1) as usize), methodName.len as i32, methodName.data as usize, methodName.len as i32)
            ) {
              return fnCur;
            }
          }
        }
      }
      fnCur = fnCur.next;
    }
    if (decl != null && decl.kind == NodeKind.Class && decl.right != null && decl.right.kind == NodeKind.TypeNamed) {
      curName = decl.right.nameView();
      hops += 1;
      continue;
    }
    break;
  }
  return null;
}

function findFieldTypeOnType(prog: AstNode, typeTy: AstNode, fieldName: String): AstNode? {
  let plain = stripModPfx(typeTy.nameView());
  // Fast paths for built-in stdlib property types used heavily in `.map` / `.filter`.
  if (fieldName.len == 3 && bytesSliceEqual(fieldName.data as usize, 3, "len" as usize, 3)) {
    if (
      plain.equals(String.fromCString("String" as usize)) ||
      plain.equals(String.fromCString("Vector" as usize)) ||
      plain.equals(String.fromCString("Slice" as usize)) ||
      plain.equals(String.fromCString("ByteBuffer" as usize)) ||
      plain.equals(String.fromCString("HashMap" as usize)) ||
      plain.equals(String.fromCString("HashSet" as usize))
    ) {
      return makeType("isize" as usize, 5, typeTy.line, typeTy.col);
    }
  }
  let curName = typeTy.nameView();
  let curArgs = typeTy.firstChild;
  let hops = 0;
  while (hops < 16) {
    let decl = findTypeDeclForInfer(prog, curName);
    if (decl == null) break;
    let ch = decl.firstChild;
    while (ch != null) {
      if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(fieldName)) {
        let fTy = ch.typeNode;
        if (fTy == null) return null;
        if (decl.left != null && curArgs != null) {
          return substTypeParamInAst(fTy, decl.left, curArgs, 0);
        }
        return cloneAstTree(fTy, 0);
      }
      // Getter methods (`get foo(): T`) act as property accesses in ModelScript.
      if (ch.kind == NodeKind.Fn && ch.isGetter() && ch.hasName(fieldName)) {
        let rTy = ch.extra;
        if (rTy == null) return null;
        if (decl.left != null && curArgs != null) {
          return substTypeParamInAst(rTy, decl.left, curArgs, 0);
        }
        return cloneAstTree(rTy, 0);
      }
      ch = ch.next;
    }
    let baseRef = decl.right;
    if (decl.kind == NodeKind.Class && baseRef != null && baseRef.kind == NodeKind.TypeNamed) {
      curName = baseRef.nameView();
      curArgs = baseRef.firstChild;
      hops += 1;
      continue;
    }
    break;
  }
  return null;
}

function findFreeFnDecl(prog: AstNode, namePtr: usize, nameLen: i32): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && nameMatchesNode(cur, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function isBoolBinaryOp(op: i32): bool {
  return (
    op == TK_EQEQ ||
    op == TK_NEQ ||
    op == TK_LT ||
    op == TK_LTE ||
    op == TK_GT ||
    op == TK_GTE ||
    op == TK_ANDAND ||
    op == TK_OROR
  );
}

// Infers an expression's AST type node inside a lambda body given typed parameter bindings `env`.
export function inferExprTypeInLambdaEnv(
  prog: AstNode,
  expr: AstNode?,
  env: LambdaInferEnv?,
  depth: i32
): AstNode? {
  if (expr == null || depth > 24) return null;
  let k = expr.kind;
  let ln = expr.line;
  let cl = expr.col;

  if (k == NodeKind.Int) {
    let maxU32 = ((1 as i64) << (32 as i64)) - (1 as i64);
    let minI32 = (0 as i64) - ((1 as i64) << (31 as i64));
    if ((expr.intVal64 as i32) == expr.intVal && (expr.intVal64 > maxU32 || expr.intVal64 < minI32)) {
      return makeType("i64" as usize, 3, ln, cl);
    }
    return makeType("i32" as usize, 3, ln, cl);
  }
  if (k == NodeKind.Float) {
    if (expr.op == 1) return makeType("f32" as usize, 3, ln, cl);
    return makeType("f64" as usize, 3, ln, cl);
  }
  if (k == NodeKind.Bool || k == NodeKind.Is) {
    return makeType("bool" as usize, 4, ln, cl);
  }
  if (k == NodeKind.Str || k == NodeKind.Fstr || k == NodeKind.Template) {
    return makeType("String" as usize, 6, ln, cl);
  }
  if (k == NodeKind.Null) {
    return makeType("usize" as usize, 5, ln, cl);
  }
  if (k == NodeKind.Cast || k == NodeKind.NewExpr) {
    if (expr.typeNode != null) return cloneAstTree(expr.typeNode, 0);
    return null;
  }
  if (k == NodeKind.Ident) {
    let bound = lookupLambdaEnv(env, expr.namePtr, expr.nameLen);
    if (bound != null) return cloneAstTree(bound, 0);
    return null;
  }
  if (k == NodeKind.RecordLit) {
    let rl = expr.left;
    if (rl != null && rl.kind == NodeKind.Ident && rl.nameLen > 0) {
      let rt = makeType(rl.namePtr, rl.nameLen, ln, cl);
      let ex = expr.extra;
      while (ex != null) {
        let cp = cloneAstTree(ex, 0);
        if (cp != null) appendChild(rt, cp);
        ex = ex.next;
      }
      return rt;
    }
    return null;
  }
  if (k == NodeKind.Member) {
    let baseRaw = inferExprTypeInLambdaEnv(prog, expr.left, env, depth + 1);
    let base = unwrapOptOrPtrTypeNode(baseRaw);
    if (base != null && base.kind == NodeKind.TypeNamed && expr.nameLen > 0) {
      return findFieldTypeOnType(prog, base, expr.nameView());
    }
    return null;
  }
  if (k == NodeKind.Call) {
    let cal = expr.left;
    if (cal == null) return null;
    if (cal.kind == NodeKind.Member) {
      let baseRaw = inferExprTypeInLambdaEnv(prog, cal.left, env, depth + 1);
      let base = unwrapOptOrPtrTypeNode(baseRaw);
      if (base != null && base.kind == NodeKind.TypeNamed && cal.nameLen > 0) {
        let mFn = findMethodDeclOnType(prog, base.nameView(), cal.nameView());
        if (mFn != null && mFn.extra != null) {
          let ownerDecl = findTypeDeclForInfer(prog, base.nameView());
          if (ownerDecl != null && ownerDecl.left != null && base.firstChild != null) {
            return substTypeParamInAst(mFn.extra, ownerDecl.left, base.firstChild, 0);
          }
          return cloneAstTree(mFn.extra, 0);
        }
      }
      return null;
    }
    if (cal.kind == NodeKind.Ident && cal.nameLen > 0) {
      let fnDecl = findFreeFnDecl(prog, cal.namePtr, cal.nameLen);
      if (fnDecl != null && fnDecl.extra != null) {
        return cloneAstTree(fnDecl.extra, 0);
      }
    }
    return null;
  }
  if (k == NodeKind.Unary) {
    if (expr.op == TK_BANG) return makeType("bool" as usize, 4, ln, cl);
    return inferExprTypeInLambdaEnv(prog, expr.left, env, depth + 1);
  }
  if (k == NodeKind.Binary) {
    if (isBoolBinaryOp(expr.op)) return makeType("bool" as usize, 4, ln, cl);
    let lt = inferExprTypeInLambdaEnv(prog, expr.left, env, depth + 1);
    let rt = inferExprTypeInLambdaEnv(prog, expr.right, env, depth + 1);
    if (lt == null) return rt;
    if (rt == null) return lt;
    // Basic numeric widening: f64 beats f32 beats i64 beats i32.
    let lnNm = lt.nameView();
    let rnNm = rt.nameView();
    if (rnNm.equals(String.fromCString("f64" as usize))) return rt;
    if (lnNm.equals(String.fromCString("f64" as usize))) return lt;
    if (rnNm.equals(String.fromCString("f32" as usize))) return rt;
    if (lnNm.equals(String.fromCString("f32" as usize))) return lt;
    if (rnNm.equals(String.fromCString("i64" as usize)) || rnNm.equals(String.fromCString("u64" as usize))) return rt;
    return lt;
  }
  if (k == NodeKind.Ternary) {
    let t1 = inferExprTypeInLambdaEnv(prog, expr.right, env, depth + 1);
    if (t1 != null) return t1;
    return inferExprTypeInLambdaEnv(prog, expr.extra, env, depth + 1);
  }
  return null;
}

// Infers the return type AST node of a lambda body (expression body or block body with `return`).
export function inferLambdaBodyReturnType(
  prog: AstNode,
  body: AstNode?,
  env: LambdaInferEnv?
): AstNode? {
  if (body == null) return null;
  if (body.kind != NodeKind.Block) {
    return inferExprTypeInLambdaEnv(prog, body, env, 0);
  }
  let curEnv = env;
  let ch = body.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Let && ch.nameLen > 0) {
      let lTy: AstNode? = ch.typeNode;
      if (lTy == null && ch.right != null) {
        lTy = inferExprTypeInLambdaEnv(prog, ch.right, curEnv, 0);
      }
      if (lTy != null) {
        curEnv = new LambdaInferEnv(ch.namePtr, ch.nameLen, lTy, curEnv);
      }
    } else if (ch.kind == NodeKind.Return && ch.left != null) {
      return inferExprTypeInLambdaEnv(prog, ch.left, curEnv, 0);
    } else if (ch.kind == NodeKind.Block) {
      let bRet = inferLambdaBodyReturnType(prog, ch, curEnv);
      if (bRet != null) return bRet;
    } else if (ch.kind == NodeKind.If) {
      let r1 = inferLambdaBodyReturnType(prog, ch.right, curEnv);
      if (r1 != null) return r1;
      let r2 = inferLambdaBodyReturnType(prog, ch.extra, curEnv);
      if (r2 != null) return r2;
    } else if (ch.kind == NodeKind.While) {
      let wr = inferLambdaBodyReturnType(prog, ch.right, curEnv);
      if (wr != null) return wr;
    } else if (ch.kind == NodeKind.For) {
      let fr = inferLambdaBodyReturnType(prog, ch.firstChild, curEnv);
      if (fr != null) return fr;
    }
    ch = ch.next;
  }
  return null;
}

// Fills missing parameter type annotations on `lamNode` using `expectedFnTy` after substituting
// receiver/class type parameters (`classParamHead -> classArgHead`), skipping any type that still
// mentions an unresolved method type parameter from `methodParamHead`.
// Returns the number of parameter annotations filled.
export function inferLambdaParamTypes(
  lamNode: AstNode?,
  expectedFnTy: AstNode?,
  classParamHead: AstNode?,
  classArgHead: AstNode?,
  methodParamHead: AstNode?
): i32 {
  if (lamNode == null || lamNode.kind != NodeKind.Lambda) return 0;
  let rawFn = unwrapExpectedFnType(expectedFnTy);
  if (rawFn == null) return 0;
  let fnTy: AstNode? = rawFn;
  if (classParamHead != null && classArgHead != null) {
    fnTy = substTypeParamInAst(rawFn, classParamHead, classArgHead, 0);
  }
  if (fnTy == null || !isFnTypeNode(fnTy)) return 0;
  let filled = 0;
  let p = lamNode.firstChild;
  let expP = fnTy.firstChild;
  while (p != null && expP != null) {
    if (p.kind == NodeKind.Param) {
      if (p.typeNode == null) {
        let unresolvedMethod = methodParamHead != null && typeMentionsParam(expP, methodParamHead, 0);
        let unresolvedClass = classParamHead != null && classArgHead == null && typeMentionsParam(expP, classParamHead, 0);
        if (!unresolvedMethod && !unresolvedClass) {
          let cloned = cloneAstTree(expP, 0);
          if (cloned != null) {
            p.typeNode = cloned;
            filled += 1;
          }
        }
      }
      expP = expP.next;
    }
    p = p.next;
  }
  return filled;
}

// Synthesizes a `Fn(paramTypes...) => retType` AST node from a lambda after contextual inference.
function buildInferredFnTypeNode(lamNode: AstNode, retTy: AstNode?): AstNode {
  let fnTy = makeType("Fn" as usize, 2, lamNode.line, lamNode.col);
  let p = lamNode.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      if (p.typeNode != null) {
        let pCp = cloneAstTree(p.typeNode, 0);
        if (pCp != null) appendChild(fnTy, pCp);
      } else {
        appendChild(fnTy, makeType("i32" as usize, 3, p.line, p.col));
      }
    }
    p = p.next;
  }
  if (retTy != null) {
    fnTy.right = cloneAstTree(retTy, 0);
  } else {
    fnTy.right = makeType("void" as usize, 4, lamNode.line, lamNode.col);
  }
  return fnTy;
}

// Main contextual lambda inference entry point.
// Given a call argument `lamNode` and the callee's expected parameter type `expectedFnTy`
// (e.g. `Vector<String>.map<U>(f: (T) => U)` with `classParamHead=[T]`, `classArgHead=[String]`,
// `methodParamHead=[U]`):
// 1. Annotates missing lambda parameter types (`s: String`).
// 2. Infers the lambda body's return type in that parameter environment (`s.len` -> `isize`).
// 3. Sets `lamNode.typeNode` when missing and returns the inferred `Fn(String) => isize` AST node.
export function inferLambdaFromExpectedCallType(
  prog: AstNode,
  lamNode: AstNode?,
  expectedFnTy: AstNode?,
  classParamHead: AstNode?,
  classArgHead: AstNode?,
  methodParamHead: AstNode?
): AstNode? {
  if (lamNode == null || lamNode.kind != NodeKind.Lambda) return null;
  inferLambdaParamTypes(lamNode, expectedFnTy, classParamHead, classArgHead, methodParamHead);

  let env: LambdaInferEnv? = null;
  let p = lamNode.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.typeNode != null && p.nameLen > 0) {
      env = new LambdaInferEnv(p.namePtr, p.nameLen, p.typeNode, env);
    }
    p = p.next;
  }

  let retTy: AstNode? = lamNode.typeNode;
  if (retTy == null) {
    let rawFn = unwrapExpectedFnType(expectedFnTy);
    if (rawFn != null) {
      let expRet = rawFn.right;
      if (expRet != null) {
        let expMentionsClass = classParamHead != null && typeMentionsParam(expRet, classParamHead, 0);
        let expMentionsMethod = methodParamHead != null && typeMentionsParam(expRet, methodParamHead, 0);
        if (!expMentionsClass && !expMentionsMethod) {
          retTy = cloneAstTree(expRet, 0);
          lamNode.typeNode = retTy;
        }
      }
    }
  }
  if (retTy == null && lamNode.right != null) {
    let bodyRet = inferLambdaBodyReturnType(prog, lamNode.right, env);
    if (bodyRet != null) {
      let hasUnresolvedMethod = methodParamHead != null && typeMentionsParam(bodyRet, methodParamHead, 0);
      if (!hasUnresolvedMethod) {
        retTy = bodyRet;
        lamNode.typeNode = cloneAstTree(bodyRet, 0);
      }
    }
  }
  return buildInferredFnTypeNode(lamNode, retTy);
}

// Convenience helper for generic method/function call inference:
// Walks `callNode`'s arguments against `targetFn`'s parameters (skipping `this`/`self` when present),
// runs `inferLambdaFromExpectedCallType` on each lambda argument, and returns the inferred return type
// of the first lambda argument whose return type could be determined.
export function inferLambdaReturnTypeForCall(
  prog: AstNode,
  callNode: AstNode,
  targetFn: AstNode,
  classParamHead: AstNode?,
  classArgHead: AstNode?
): AstNode? {
  let pCur = targetFn.firstChild;
  if (pCur != null && pCur.kind == NodeKind.Param) {
    let isThis = pCur.nameLen == 4 && bytesSliceEqual(pCur.namePtr, 4, "this" as usize, 4);
    let isSelf = pCur.nameLen == 4 && bytesSliceEqual(pCur.namePtr, 4, "self" as usize, 4);
    if (isThis || isSelf) {
      pCur = pCur.next;
    }
  }
  let methodParamHead = targetFn.left;
  let aCur = callNode.firstChild;
  let firstInferredRet: AstNode? = null;
  while (aCur != null && pCur != null) {
    while (pCur != null && pCur.kind != NodeKind.Param) pCur = pCur.next;
    if (pCur == null) break;
    if (aCur.kind == NodeKind.Lambda && pCur.typeNode != null) {
      let lamFnTy = inferLambdaFromExpectedCallType(
        prog,
        aCur,
        pCur.typeNode,
        classParamHead,
        classArgHead,
        methodParamHead
      );
      if (firstInferredRet == null && lamFnTy != null && lamFnTy.right != null) {
        firstInferredRet = lamFnTy.right;
      }
    }
    aCur = aCur.next;
    pCur = pCur.next;
  }
  return firstInferredRet;
}
