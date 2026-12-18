// SPDX-License-Identifier: AGPL-3.0-or-later
// Monomorphization pass: specializes generic `fn name<T>(...)` calls and
// generic `struct Box<T> { ... }` / `class Box<T> { ... }` instantiations before typechecking.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/io";
import { exit } from "@modelscript/std/sys";
import { StringView } from "@modelscript/std/text/string-view";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { TK_ANDAND, TK_EQEQ, TK_GT, TK_GTE, TK_LT, TK_LTE, TK_NEQ, TK_OROR } from "../parse/tokens";
import { AstNode, NodeKind, appendChild, makeIdentView, makeInt, makeTypeView, newNode } from "../ir/ast";
import { hoistMethods } from "../elaborate/decls";
import { Elaborator } from "../elaborate/util";
import {} from "../elaborate/index";

class TypeBinding {
  paramName: StringView;
  typeNode: AstNode?;
  next: TypeBinding?;
}

class MonomorphSpec {
  name: StringView;
  next: MonomorphSpec?;
}

class CarFloatBinding {
  name: StringView;
  tyKind: i32; // 1 = f64, 2 = f32
  next: CarFloatBinding?;
}

function typeNodeToIdentLen(ty: AstNode?): i32 {
  if (ty == null) return 0;
  let len = ty.nameLen;
  let ch = ty.firstChild;
  while (ch != null) {
    len += 2 + typeNodeToIdentLen(ch);
    ch = ch.next;
  }
  if (ty.right != null) {
    len += 3 + typeNodeToIdentLen(ty.right);
  }
  return len;
}

function writeTypeNodeIdent(ty: AstNode?, dst: usize, pos: i32): i32 {
  if (ty == null) return pos;
  for (let i = 0; i < ty.nameLen; i++) {
    (dst as u8*)[pos] = (ty.namePtr as u8*)[i];
    pos += 1;
  }
  let ch = ty.firstChild;
  while (ch != null) {
    (dst as u8*)[pos] = '_' as u8;
    pos += 1;
    (dst as u8*)[pos] = '_' as u8;
    pos += 1;
    pos = writeTypeNodeIdent(ch, dst, pos);
    ch = ch.next;
  }
  if (ty.right != null) {
    (dst as u8*)[pos] = '_' as u8;
    pos += 1;
    (dst as u8*)[pos] = 'r' as u8;
    pos += 1;
    (dst as u8*)[pos] = '_' as u8;
    pos += 1;
    pos = writeTypeNodeIdent(ty.right, dst, pos);
  }
  return pos;
}

function mangleSpecName(base: StringView, typeArgs: AstNode?): StringView {
  let baseLen = base.len as i32;
  let total = baseLen;
  let ta = typeArgs;
  while (ta != null) {
    total += 2 + typeNodeToIdentLen(ta);
    ta = ta.next;
  }
  let buf = alloc(total + 1) as u8*;
  let pos = 0;
  for (let i = 0; i < baseLen; i++) {
    buf[pos] = base.data[i];
    pos += 1;
  }
  ta = typeArgs;
  while (ta != null) {
    buf[pos] = '_' as u8; pos += 1;
    buf[pos] = '_' as u8; pos += 1;
    pos = writeTypeNodeIdent(ta, buf as usize, pos);
    ta = ta.next;
  }
  buf[pos] = 0 as u8;
  return StringView.fromBytes(buf, pos);
}

function findTypeBinding(bindings: TypeBinding?, name: StringView): AstNode? {
  let cur = bindings;
  while (cur != null) {
    if (cur.paramName.equals(name)) return cur.typeNode;
    cur = cur.next;
  }
  return null;
}

function cloneAstSubst(node: AstNode?, bindings: TypeBinding?, depth: i32): AstNode? {
  if (node == null || depth > 96) return null;
  let src = node;
  if (src.kind == NodeKind.TypeNamed) {
    let boundTy = findTypeBinding(bindings, src.nameView());
    if (boundTy != null && src.firstChild == null) {
      return cloneAstSubst(boundTy, null, depth + 1);
    }
  }
  let dst = newNode(src.kind, src.line, src.col);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.typeNode = cloneAstSubst(src.typeNode, bindings, depth + 1);
  dst.throwsType = cloneAstSubst(src.throwsType, bindings, depth + 1);
  dst.left = cloneAstSubst(src.left, bindings, depth + 1);
  dst.right = cloneAstSubst(src.right, bindings, depth + 1);
  // `extra` can hold a list (explicit type arguments chained through `next`): clone the whole chain.
  let exTail: AstNode? = null;
  let exCur = src.extra;
  while (exCur != null) {
    let exClone = cloneAstSubst(exCur, bindings, depth + 1);
    if (exClone != null) {
      exClone.next = null;
      if (exTail == null) dst.extra = exClone;
      else exTail.next = exClone;
      exTail = exClone;
    }
    exCur = exCur.next;
  }
  let ch = src.firstChild;
  while (ch != null) {
    appendChild(dst, cloneAstSubst(ch, bindings, depth + 1));
    ch = ch.next;
  }
  let callee = dst.left;
  let arg0 = dst.firstChild;
  if (dst.kind == NodeKind.Call && callee != null && arg0 != null) {
    if (callee.kind == NodeKind.Ident && callee.hasName(StringView.fromCString("sizeof" as usize)) && arg0.kind == NodeKind.Ident) {
      let boundTy = findTypeBinding(bindings, arg0.nameView());
      if (boundTy != null) {
        let bt = boundTy;
        let bfc = bt.firstChild;
        if (bfc != null && bt.hasName(StringView.fromCString("ptr" as usize))) {
          arg0.namePtr = "usize" as usize;
          arg0.nameLen = 5;
        } else if (bfc != null) {
          let spec = mangleSpecName(bt.nameView(), bfc);
          arg0.setNameView(spec);
        } else {
          arg0.namePtr = bt.namePtr;
          arg0.nameLen = bt.nameLen;
        }
      }
    }
  }
  return dst;
}

function buildBindings(paramHead: AstNode?, argHead: AstNode?): TypeBinding? {
  let head: TypeBinding? = null;
  let p = paramHead;
  let a = argHead;
  while (p != null && a != null) {
    head = TypeBinding { paramName: p.nameView(), typeNode: a, next: head };
    p = p.next;
    a = a.next;
  }
  return head;
}

function findGenericDecl(prog: AstNode, kindA: i32, kindB: i32, name: StringView): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    if ((d.kind == kindA || d.kind == kindB) && d.left != null && d.hasName(name)) {
      return d;
    }
    cur = d.next;
  }
  return null;
}

function rewriteReceiverType(f: AstNode, newName: StringView): void {
  let p = f.firstChild;
  if (p != null) {
    let tn = p.typeNode;
    if (p.hasName(StringView.fromCString("self" as usize)) && tn != null) {
      tn.namePtr = newName.data as usize;
      tn.nameLen = newName.len as i32;
      tn.firstChild = null;
    }
  }
}

function hasStructMethod(prog: AstNode, tyName: StringView, methodName: StringView): bool {
  let tyLen = tyName.len as i32;
  let mLen = methodName.len as i32;
  let needLen = tyLen + 1 + mLen;
  let c = prog.firstChild;
  while (c != null) {
    let d = c;
    if (
      d.kind == NodeKind.Fn &&
      d.nameLen == needLen &&
      bytesSliceEqual(d.namePtr, tyLen, tyName.data as usize, tyLen) &&
      (d.namePtr as u8*)[tyLen] == ('_' as u8) &&
      bytesSliceEqual(d.namePtr + ((tyLen + 1) as usize), mLen, methodName.data as usize, mLen)
    ) {
      return true;
    }
    c = d.next;
  }
  return false;
}

function hasTraitImplMethod(prog: AstNode, traitName: StringView, tyName: StringView): bool {
  let trLen = traitName.len as i32;
  let tyLen = tyName.len as i32;
  let c = prog.firstChild;
  let needPrefixLen = trLen + 2 + tyLen + 2;
  let ifaceNode: AstNode? = null;
  while (c != null) {
    let d = c;
    if (d.kind == NodeKind.Trait && d.hasName(traitName)) {
      ifaceNode = d;
    } else if (d.kind == NodeKind.Fn && d.nameLen > needPrefixLen) {
      let off = trLen + 2;
      if (
        bytesSliceEqual(d.namePtr, trLen, traitName.data as usize, trLen) &&
        (d.namePtr as u8*)[trLen] == ('_' as u8) &&
        (d.namePtr as u8*)[trLen + 1] == ('_' as u8) &&
        bytesSliceEqual(d.namePtr + (off as usize), tyLen, tyName.data as usize, tyLen) &&
        (d.namePtr as u8*)[off + tyLen] == ('_' as u8) &&
        (d.namePtr as u8*)[off + tyLen + 1] == ('_' as u8)
      ) {
        return true;
      }
    }
    c = d.next;
  }
  // Structural conformance: every method in the interface exists on the type
  if (ifaceNode != null) {
    let m = ifaceNode.firstChild;
    while (m != null) {
      let mn = m;
      if (mn.kind == NodeKind.Fn && mn.nameLen > 0) {
        if (!hasStructMethod(prog, tyName, mn.nameView())) {
          return false;
        }
      }
      m = mn.next;
    }
    return true;
  }
  return false;
}

function verifyTraitBounds(prog: AstNode, tpHead: AstNode?, typeArgs: AstNode?): void {
  let tp = tpHead;
  let ta = typeArgs;
  while (tp != null && ta != null) {
    let tpn = tp;
    let tan = ta;
    let bCur = tpn.typeNode;
    while (bCur != null) {
      let bn = bCur;
      if (bn.nameLen > 0 && tan.nameLen > 0) {
        if (!hasTraitImplMethod(prog, bn.nameView(), tan.nameView())) {
          printError("error: Type '" as usize, 13);
          printError(tan.namePtr, tan.nameLen);
          printError("' does not implement trait bound '" as usize, 34);
          printError(bn.namePtr, bn.nameLen);
          printError("'\n" as usize, 2);
          exit(1);
        }
      }
      bCur = bn.next;
    }
    tp = tpn.next;
    ta = tan.next;
  }
}

function makePrimTypeNode(name: StringView, line: i32, col: i32): AstNode {
  return makeTypeView(name, line, col);
}

// A generic call whose type arguments cannot be inferred from its arguments must spell them out.
function reportCannotInfer(callee: AstNode, line: i32, col: i32): void {
  // Strip the module mangling prefix `_m<digits>_` for display.
  let namePtr = callee.namePtr;
  let nameLen = callee.nameLen;
  if (nameLen > 3 && (namePtr as u8*)[0] == ('_' as u8) && (namePtr as u8*)[1] == ('m' as u8)) {
    let k = 2;
    while (k < nameLen && (namePtr as u8*)[k] >= ('0' as u8) && (namePtr as u8*)[k] <= ('9' as u8)) k += 1;
    if (k < nameLen && k > 2 && (namePtr as u8*)[k] == ('_' as u8)) {
      namePtr = namePtr + ((k + 1) as usize);
      nameLen = nameLen - (k + 1);
    }
  }
  let b = new ByteBuffer(96);
  b.writeDecimalI32(line);
  b.writeByte(':');
  b.writeDecimalI32(col);
  b.writeString(": error: cannot infer the type arguments of '" as u8*);
  b.writeBytes(namePtr as u8*, nameLen);
  b.writeString("'; write " as u8*);
  b.writeBytes(namePtr as u8*, nameLen);
  b.writeString("<T>(...)\n" as u8*);
  printError(b.data as usize, b.len);
  exit(1);
}

// ---------------------------------------------------------------------------------------------
// Syntactic type inference used to pick type arguments of generic calls (`wrap(x)`, `err(e)`).
// It runs before checking, so it only follows declared types: literals, casts, typed or initialised locals,
// parameters, struct fields, method / function return types and nested generic calls. Every returned type
// node is a fresh clone (callers chain results through `next`).
// ---------------------------------------------------------------------------------------------
export function findConcreteDecl(prog: AstNode?, kind1: i32, kind2: i32, namePtr: usize, nameLen: i32): AstNode? {
  if (prog == null) return null;
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    if ((d.kind == kind1 || d.kind == kind2) && d.left == null && bytesSliceEqual(d.namePtr, d.nameLen, namePtr, nameLen)) return d;
    cur = d.next;
  }
  return null;
}

function joinMethodNameSv(a: StringView, b: StringView): StringView {
  let aLen = a.len as i32;
  let bLen = b.len as i32;
  let buf = alloc(aLen + 1 + bLen + 1) as u8*;
  for (let i = 0; i < aLen; i++) buf[i] = a.data[i];
  buf[aLen] = '_' as u8;
  for (let j = 0; j < bLen; j++) buf[aLen + 1 + j] = b.data[j];
  buf[aLen + 1 + bLen] = 0 as u8;
  return StringView.fromBytes(buf, aLen + 1 + bLen);
}

function isTypeParamName(tpHead: AstNode?, name: StringView): bool {
  let tp = tpHead;
  while (tp != null) {
    if (tp.hasName(name)) return true;
    tp = tp.next;
  }
  return false;
}

// A specialization created earlier is named `<Base>__<arg>__<arg>`; recover simple argument types from it.
function demangleArg(prog: AstNode?, seg: StringView): AstNode? {
  let segLen = seg.len as i32;
  if (segLen <= 0) return null;
  let known = findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, seg.data as usize, segLen);
  if (known == null) {
    // Primitive names are the only other single-segment types.
    let isPrim = false;
    if (segLen >= 2) {
      let c0 = seg.data[0];
      let c1 = seg.data[1];
      if (segLen == 3 && (c0 == ('i' as u8) || c0 == ('u' as u8)) && c1 >= ('0' as u8) && c1 <= ('9' as u8)) isPrim = true;
      if (segLen == 2 && (c0 == ('i' as u8) || c0 == ('u' as u8) || c0 == ('f' as u8)) && c1 >= ('0' as u8) && c1 <= ('9' as u8)) isPrim = true;
      if (segLen == 5 && c0 == ('u' as u8) && c1 == ('s' as u8)) isPrim = true;
      if (segLen == 5 && c0 == ('i' as u8) && c1 == ('s' as u8)) isPrim = true;
      if (segLen == 4 && c0 == ('b' as u8) && c1 == ('o' as u8)) isPrim = true;
    }
    if (!isPrim && segLen != 3) return null;
  }
  return makePrimTypeNode(seg, 1, 1);
}

function findVarType(prog: AstNode?, curFn: AstNode?, node: AstNode?, name: StringView, depth: i32): AstNode? {
  if (node == null || depth > 48) return null;
  let n = node;
  if ((n.kind == NodeKind.Param || n.kind == NodeKind.Let) && n.hasName(name)) {
    let tn = n.typeNode;
    if (tn != null) return cloneAstSubst(tn, null, 0);
    let nr = n.right;
    if (n.kind == NodeKind.Let && nr != null) return inferExprTypeNode(prog, curFn, nr, depth + 8);
  }
  let r = findVarType(prog, curFn, n.right, name, depth + 1);
  if (r != null) return r;
  let ch = n.firstChild;
  while (ch != null) {
    let cr = findVarType(prog, curFn, ch, name, depth + 1);
    if (cr != null) return cr;
    ch = ch.next;
  }
  return null;
}

// Type of member `name` of `baseTy`: a field, or the return type of a method when `isMethod`.
function memberType(prog: AstNode?, baseTy: AstNode?, name: StringView, isMethod: bool): AstNode? {
  if (prog == null || baseTy == null) return null;
  let bt = baseTy;
  if (bt.kind != NodeKind.TypeNamed) return null;
  let bfc = bt.firstChild;
  if (bt.hasName(StringView.fromCString("ptr" as usize)) && bfc != null) return memberType(prog, bfc, name, isMethod);
  if (bfc != null) {
    let g = findGenericDecl(prog, NodeKind.Struct, NodeKind.Class, bt.nameView());
    if (g == null) return null;
    let bindings = buildBindings(g.left, bfc);
    let m = g.firstChild;
    while (m != null) {
      let mn = m;
      if (isMethod && mn.kind == NodeKind.Fn && mn.hasName(name)) {
        if (mn.left != null) return null;
        return cloneAstSubst(mn.extra, bindings, 0);
      }
      if (!isMethod && mn.kind == NodeKind.Field && mn.hasName(name)) return cloneAstSubst(mn.typeNode, bindings, 0);
      m = mn.next;
    }
    return null;
  }
  let d = findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, bt.namePtr, bt.nameLen);
  if (d == null) return null;
  if (isMethod) {
    let full = joinMethodNameSv(bt.nameView(), name);
    let f = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, full.data as usize, full.len as i32);
    if (f == null) return null;
    return cloneAstSubst(f.extra, null, 0);
  }
  let m = d.firstChild;
  while (m != null) {
    let mn = m;
    if (mn.kind == NodeKind.Field && mn.hasName(name)) return cloneAstSubst(mn.typeNode, null, 0);
    m = mn.next;
  }
  return null;
}

function cloneAstChainSubst(headNode: AstNode?): AstNode? {
  let head: AstNode? = null;
  let tail: AstNode? = null;
  let cur = headNode;
  while (cur != null) {
    let c = cloneAstSubst(cur, null, 0);
    if (c != null) {
      c.next = null;
      if (tail == null) head = c;
      else tail.next = c;
      tail = c;
    }
    cur = cur.next;
  }
  return head;
}

function isPrimExact(ty: AstNode?, target: StringView): bool {
  if (ty == null) return false;
  let t = ty;
  return t.kind == NodeKind.TypeNamed && t.firstChild == null && t.hasName(target);
}

function isBuiltinPrimTypeName(name: StringView): bool {
  if (name.equals(StringView.fromCString("void" as usize))) return true;
  if (name.equals(StringView.fromCString("bool" as usize))) return true;
  if (name.equals(StringView.fromCString("i8" as usize))) return true;
  if (name.equals(StringView.fromCString("u8" as usize))) return true;
  if (name.equals(StringView.fromCString("i16" as usize))) return true;
  if (name.equals(StringView.fromCString("u16" as usize))) return true;
  if (name.equals(StringView.fromCString("i32" as usize))) return true;
  if (name.equals(StringView.fromCString("u32" as usize))) return true;
  if (name.equals(StringView.fromCString("i64" as usize))) return true;
  if (name.equals(StringView.fromCString("u64" as usize))) return true;
  if (name.equals(StringView.fromCString("f32" as usize))) return true;
  if (name.equals(StringView.fromCString("f64" as usize))) return true;
  if (name.equals(StringView.fromCString("usize" as usize))) return true;
  if (name.equals(StringView.fromCString("isize" as usize))) return true;
  if (name.equals(StringView.fromCString("opt" as usize))) return true;
  return false;
}

function hasUnresolvedType(prog: AstNode, ty: AstNode?, depth: i32): bool {
  if (ty == null || depth > 24) return false;
  let t = ty;
  if (t.kind != NodeKind.TypeNamed) return false;
  let tName = t.nameView();
  if (
    tName.equals(StringView.fromCString("ptr" as usize)) ||
    tName.equals(StringView.fromCString("Slice" as usize)) ||
    tName.equals(StringView.fromCString("Tuple" as usize)) ||
    tName.equals(StringView.fromCString("Fn" as usize)) ||
    tName.equals(StringView.fromCString("opt" as usize))
  ) {
    let ch: AstNode? = t.firstChild;
    while (ch != null) {
      let cn = ch;
      if (hasUnresolvedType(prog, cn, depth + 1)) return true;
      ch = cn.next;
    }
    let tr = t.right;
    if (tr != null && hasUnresolvedType(prog, tr, depth + 1)) return true;
    return false;
  }
  if (t.firstChild != null) {
    let ch: AstNode? = t.firstChild;
    while (ch != null) {
      let cn = ch;
      if (hasUnresolvedType(prog, cn, depth + 1)) return true;
      ch = cn.next;
    }
    return false;
  }
  if (isBuiltinPrimTypeName(tName)) return false;
  if (findConcreteDecl(prog, NodeKind.Struct, NodeKind.Class, t.namePtr, t.nameLen) != null) return false;
  if (findConcreteDecl(prog, NodeKind.Enum, NodeKind.Newtype, t.namePtr, t.nameLen) != null) return false;
  if (findConcreteDecl(prog, NodeKind.Trait, NodeKind.Trait, t.namePtr, t.nameLen) != null) return false;
  return true;
}

function findResolvedReturnType(prog: AstNode, curFn: AstNode, stmt: AstNode?, depth: i32): AstNode? {
  if (stmt == null || depth > 32) return null;
  let s = stmt;
  if (s.kind == NodeKind.Return && s.left != null) {
    let rty = inferExprTypeNode(prog, curFn, s.left, 0);
    if (rty != null && !hasUnresolvedType(prog, rty, 0)) return rty;
    return null;
  }
  let r1 = findResolvedReturnType(prog, curFn, s.right, depth + 1);
  if (r1 != null) return r1;
  let r2 = findResolvedReturnType(prog, curFn, s.extra, depth + 1);
  if (r2 != null) return r2;
  let ch: AstNode? = s.firstChild;
  while (ch != null) {
    let cn = ch;
    let rc = findResolvedReturnType(prog, curFn, cn, depth + 1);
    if (rc != null) return rc;
    ch = cn.next;
  }
  return null;
}

function refineLambdaFnReturnType(prog: AstNode, fn: AstNode): void {
  if (fn.kind != NodeKind.Fn || fn.left != null) return;
  if (!fn.nameView().startsWith(StringView.fromCString("_lam_" as usize))) return;
  let fex = fn.extra;
  if (fex == null || !hasUnresolvedType(prog, fex, 0)) return;
  let resolved = findResolvedReturnType(prog, fn, fn.right, 0);
  if (resolved != null) {
    fn.extra = resolved;
  }
}

function syncClosureCastReturnType(prog: AstNode, castNode: AstNode): void {
  if (castNode.kind != NodeKind.Cast || castNode.extLen <= 0) return;
  let tn = castNode.typeNode;
  if (tn == null || tn.kind != NodeKind.TypeNamed || !tn.hasName(StringView.fromCString("Fn" as usize))) return;
  let tr = tn.right;
  if (tr == null || !hasUnresolvedType(prog, tr, 0)) return;
  let lamFn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, castNode.extPtr, castNode.extLen);
  if (lamFn != null) {
    let lfe = lamFn.extra;
    if (lfe != null && !hasUnresolvedType(prog, lfe, 0)) {
      tn.right = cloneAstSubst(lfe, null, 0);
    }
  }
}

function findCarFloatKind(cars: CarFloatBinding?, name: StringView): i32 {
  let cur = cars;
  while (cur != null) {
    if (cur.name.equals(name)) return cur.tyKind;
    cur = cur.next;
  }
  return 0;
}

function collectCarFloats(node: AstNode?, head: CarFloatBinding?, depth: i32): CarFloatBinding? {
  if (node == null || depth > 96) return head;
  let n = node;
  let acc = head;
  if (n.kind == NodeKind.Let && n.nameView().startsWith(StringView.fromCString("_car_" as usize))) {
    let tn = n.typeNode;
    if (isPrimExact(tn, StringView.fromCString("f64" as usize))) {
      acc = CarFloatBinding { name: n.nameView(), tyKind: 1, next: acc };
    } else if (isPrimExact(tn, StringView.fromCString("f32" as usize))) {
      acc = CarFloatBinding { name: n.nameView(), tyKind: 2, next: acc };
    }
  }
  acc = collectCarFloats(n.left, acc, depth + 1);
  acc = collectCarFloats(n.right, acc, depth + 1);
  acc = collectCarFloats(n.extra, acc, depth + 1);
  let ch: AstNode? = n.firstChild;
  while (ch != null) {
    let cn = ch;
    acc = collectCarFloats(cn, acc, depth + 1);
    ch = cn.next;
  }
  return acc;
}

function makeCfrF64Index(cfrIdent: AstNode, idxNode: AstNode, line: i32, col: i32): AstNode {
  let cfrCopy = makeIdentView(cfrIdent.nameView(), cfrIdent.line, cfrIdent.col);
  let toUsize = newNode(NodeKind.Cast, line, col);
  toUsize.left = cfrCopy;
  toUsize.typeNode = makePrimTypeNode(StringView.fromCString("usize" as usize), line, col);

  let ptrF64 = makePrimTypeNode(StringView.fromCString("ptr" as usize), line, col);
  appendChild(ptrF64, makePrimTypeNode(StringView.fromCString("f64" as usize), line, col));
  let toPtrF64 = newNode(NodeKind.Cast, line, col);
  toPtrF64.left = toUsize;
  toPtrF64.typeNode = ptrF64;

  let fIdx = newNode(NodeKind.Index, line, col);
  fIdx.left = toPtrF64;
  fIdx.right = idxNode;
  return fIdx;
}

function rewriteCfrFloatNodes(node: AstNode?, cars: CarFloatBinding?, depth: i32): void {
  if (node == null || depth > 96) return;
  let n = node;
  rewriteCfrFloatNodes(n.left, cars, depth + 1);
  rewriteCfrFloatNodes(n.right, cars, depth + 1);
  rewriteCfrFloatNodes(n.extra, cars, depth + 1);
  let ch: AstNode? = n.firstChild;
  while (ch != null) {
    let cn = ch;
    rewriteCfrFloatNodes(cn, cars, depth + 1);
    ch = cn.next;
  }
  let cfrPrefix = StringView.fromCString("_cfr_" as usize);
  if (n.kind == NodeKind.Assign) {
    let lhs = n.left;
    let rhs = n.right;
    if (lhs != null && lhs.kind == NodeKind.Index && rhs != null && rhs.kind == NodeKind.Cast) {
      let arr = lhs.left;
      let idx = lhs.right;
      let rLeft = rhs.left;
      let rTy = rhs.typeNode;
      if (
        arr != null &&
        arr.kind == NodeKind.Ident &&
        arr.nameView().startsWith(cfrPrefix) &&
        idx != null &&
        rLeft != null &&
        rLeft.kind == NodeKind.Ident &&
        isPrimExact(rTy, StringView.fromCString("i64" as usize))
      ) {
        let carKind = findCarFloatKind(cars, rLeft.nameView());
        if (carKind == 1) {
          n.left = makeCfrF64Index(arr, idx, n.line, n.col);
          n.right = rLeft;
        } else if (carKind == 2) {
          n.left = makeCfrF64Index(arr, idx, n.line, n.col);
          rhs.typeNode = makePrimTypeNode(StringView.fromCString("f64" as usize), rhs.line, rhs.col);
        }
      }
    }
    return;
  }
  if (n.kind == NodeKind.Cast) {
    let nl = n.left;
    let nt = n.typeNode;
    if (nl != null && nl.kind == NodeKind.Index) {
      let arr = nl.left;
      let idx = nl.right;
      if (
        arr != null &&
        arr.kind == NodeKind.Ident &&
        arr.nameView().startsWith(cfrPrefix) &&
        idx != null &&
        idx.kind == NodeKind.Int &&
        idx.intVal == 0
      ) {
        if (isPrimExact(nt, StringView.fromCString("void" as usize))) {
          n.kind = NodeKind.Block;
          n.op = 0;
          n.intVal = 0;
          n.left = null;
          n.right = null;
          n.typeNode = null;
          n.firstChild = null;
        } else if (isPrimExact(nt, StringView.fromCString("f64" as usize))) {
          let fIdx = makeCfrF64Index(arr, idx, n.line, n.col);
          n.kind = NodeKind.Index;
          n.left = fIdx.left;
          n.right = fIdx.right;
          n.typeNode = null;
        } else if (isPrimExact(nt, StringView.fromCString("f32" as usize))) {
          n.left = makeCfrF64Index(arr, idx, n.line, n.col);
        }
      }
    }
  }
}

function fixGenericClosureCalls(body: AstNode?): void {
  if (body == null) return;
  let cars = collectCarFloats(body, null, 0);
  rewriteCfrFloatNodes(body, cars, 0);
}

class MonomorphPass {
  private prog: AstNode;
  private elab: Elaborator;
  private firstMonomorphSpec: MonomorphSpec?;
  private monoCount: i32;
  private finalRound: bool;
  private bindHead: TypeBinding?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.elab = new Elaborator(prog);
    this.elab.compTempCounter = 100000;
    this.elab.withTempCounter = 100000;
    this.elab.matchTempCounter = 100000;
    this.firstMonomorphSpec = null;
    this.monoCount = 0;
    this.finalRound = false;
    this.bindHead = null;
  }

  private findSpec(name: StringView): bool {
    let cur = this.firstMonomorphSpec;
    while (cur != null) {
      if (cur.name.equals(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private addSpec(name: StringView): void {
    this.firstMonomorphSpec = MonomorphSpec { name: name, next: this.firstMonomorphSpec };
  }

  private findBinding(name: StringView): TypeBinding? {
    let cur = this.bindHead;
    while (cur != null) {
      if (cur.paramName.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private bindTypeParam(paramName: StringView, ty: AstNode?): void {
    this.bindHead = TypeBinding { paramName: paramName, typeNode: ty, next: this.bindHead };
  }

  // Binds the type parameters of `tpHead` that occur in `pattern` by matching it against `actual`.
  private unifyType(pattern: AstNode?, actual: AstNode?, tpHead: AstNode?): void {
    if (pattern == null || actual == null) return;
    let p = pattern;
    let a = actual;
    if (p.kind != NodeKind.TypeNamed || a.kind != NodeKind.TypeNamed) return;
    let pfc = p.firstChild;
    if (pfc == null && isTypeParamName(tpHead, p.nameView())) {
      if (this.findBinding(p.nameView()) == null) this.bindTypeParam(p.nameView(), cloneAstSubst(a, null, 0));
      return;
    }
    let fnName = StringView.fromCString("Fn" as usize);
    if (p.nameView().equals(fnName)) {
      if (!a.nameView().equals(fnName)) return;
      let pc: AstNode? = pfc;
      let ac: AstNode? = a.firstChild;
      while (pc != null && ac != null) {
        this.unifyType(pc, ac, tpHead);
        pc = pc.next;
        ac = ac.next;
      }
      if (p.right != null && a.right != null) {
        this.unifyType(p.right, a.right, tpHead);
      }
      return;
    }
    if (pfc == null) return;
    let afc = a.firstChild;
    if (afc != null) {
      if (!p.nameView().equals(a.nameView())) return;
      let pc: AstNode? = pfc;
      let ac: AstNode? = afc;
      while (pc != null && ac != null) {
        this.unifyType(pc, ac, tpHead);
        pc = pc.next;
        ac = ac.next;
      }
      return;
    }
    // `actual` is an already specialised name such as `Result__i32`.
    if (a.nameLen > p.nameLen + 2 && bytesSliceEqual(a.namePtr, p.nameLen, p.namePtr, p.nameLen) && (a.namePtr as u8*)[p.nameLen] == ('_' as u8) && (a.namePtr as u8*)[p.nameLen + 1] == ('_' as u8)) {
      let pos = p.nameLen + 2;
      let pc: AstNode? = pfc;
      while (pc != null) {
        let segStart = pos;
        while (pos < a.nameLen && !((a.namePtr as u8*)[pos] == ('_' as u8) && pos + 1 < a.nameLen && (a.namePtr as u8*)[pos + 1] == ('_' as u8))) pos += 1;
        let argTy = demangleArg(this.prog, a.nameView().slice(segStart as isize, pos as isize));
        if (argTy == null) return;
        this.unifyType(pc, argTy, tpHead);
        pc = pc.next;
        if (pos < a.nameLen) pos += 2;
      }
    }
  }

  // Type arguments of generic call `call` to `genFn` in declaration order, or null when some cannot be determined.
  // `expected` (optional) is the type the call result is used as.
  public inferTypeArgs(curFn: AstNode?, call: AstNode, genFn: AstNode, expected: AstNode?): AstNode? {
    let saved = this.bindHead;
    this.bindHead = null;
    let g = genFn;
    let pCur = g.firstChild;
    let argCur = call.firstChild;
    while (pCur != null && argCur != null) {
      let pn = pCur;
      let ptn = pn.typeNode;
      if (ptn != null) {
        let at = inferExprTypeNode(this.prog, curFn, argCur, 0);
        if (at != null) this.unifyType(ptn, at, g.left);
      }
      pCur = pn.next;
      argCur = argCur.next;
    }
    let gex = g.extra;
    if (expected != null && gex != null) this.unifyType(gex, expected, g.left);
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let tp = g.left;
    let complete = true;
    while (tp != null && complete) {
      let t = tp;
      let b = this.findBinding(t.nameView());
      if (b == null) {
        complete = false;
      } else {
        let node = cloneAstSubst(b.typeNode, null, 0);
        if (node != null) {
          if (tail == null) head = node;
          else tail.next = node;
          tail = node;
        }
      }
      tp = t.next;
    }
    this.bindHead = saved;
    if (!complete) return null;
    return head;
  }

  private specializeGenericStruct(genDecl: AstNode, typeArgs: AstNode?): StringView {
    let g = genDecl;
    verifyTraitBounds(this.prog, g.left, typeArgs);
    let spec = mangleSpecName(g.nameView(), typeArgs);
    if (!this.findSpec(spec)) {
      this.addSpec(spec);
      this.monoCount += 1;
      let bindings = buildBindings(g.left, typeArgs);
      let cloned = cloneAstSubst(g, bindings, 0);
      if (cloned != null) {
        let cn = cloned;
        cn.left = null;
        cn.next = null;
        cn.namePtr = spec.data as usize;
        cn.nameLen = spec.len as i32;
        let ch = cn.firstChild;
        while (ch != null) {
          let cNode = ch;
          if (cNode.kind == NodeKind.Fn) {
            rewriteReceiverType(cNode, spec);
            fixGenericClosureCalls(cNode.right);
          }
          ch = cNode.next;
        }
        appendChild(this.prog, cn);
        hoistMethods(this.prog, cn);
        let mCur: AstNode? = cn.next;
        while (mCur != null) {
          let m = mCur;
          let nxtM = m.next;
          if (
            m.kind == NodeKind.Fn &&
            m.left == null &&
            m.extLen == (spec.len as i32) &&
            bytesSliceEqual(m.extPtr, m.extLen, spec.data as usize, spec.len as i32)
          ) {
            this.elab.lowerTupleTypesInDecl(m);
            if (m.right != null) {
              this.elab.curFn = m;
              this.elab.lamHead = null;
              this.elab.localHead = null;
              let pCur: AstNode? = m.firstChild;
              while (pCur != null) {
                let pn = pCur;
                this.elab.recordElabLocal(pn.nameView(), pn.typeNode, null);
                pCur = pn.next;
              }
              this.elab.boxMutCapturedInFn(m);
              this.elab.lowerStmtNode(m.right);
              this.elab.curFn = null;
            }
          }
          mCur = nxtM;
        }
      }
    }
    return spec;
  }

  private specializeGenericFn(genDecl: AstNode, typeArgs: AstNode?): StringView {
    let g = genDecl;
    verifyTraitBounds(this.prog, g.left, typeArgs);
    let spec = mangleSpecName(g.nameView(), typeArgs);
    if (!this.findSpec(spec)) {
      this.addSpec(spec);
      this.monoCount += 1;
      let bindings = buildBindings(g.left, typeArgs);
      let cloned = cloneAstSubst(g, bindings, 0);
      if (cloned != null) {
        let cn = cloned;
        cn.left = null;
        cn.next = null;
        cn.namePtr = spec.data as usize;
        cn.nameLen = spec.len as i32;
        fixGenericClosureCalls(cn.right);
        appendChild(this.prog, cn);
        // Elaborate specialized hoisted methods (`cn.extLen > 0`) now that both class and method type params are concrete.
        if (cn.extLen > 0) {
          this.elab.lowerTupleTypesInDecl(cn);
          if (cn.right != null) {
            this.elab.curFn = cn;
            this.elab.lamHead = null;
            this.elab.localHead = null;
            let pCur: AstNode? = cn.firstChild;
            while (pCur != null) {
              let pn = pCur;
              this.elab.recordElabLocal(pn.nameView(), pn.typeNode, null);
              pCur = pn.next;
            }
            this.elab.boxMutCapturedInFn(cn);
            this.elab.lowerStmtNode(cn.right);
            this.elab.curFn = null;
          }
        }
      }
    }
    return spec;
  }

  // Specializes generic call `call` (callee already known to be generic `genFn`); returns false when the
  // type arguments cannot be determined. `expected` is the type the call result is used as, or null.
  private specializeGenericCall(curFn: AstNode?, call: AstNode, genFn: AstNode, expected: AstNode?): bool {
    let callee = call.left;
    if (callee == null) return false;
    let typeArgs = call.extra;
    if (typeArgs == null) typeArgs = this.inferTypeArgs(curFn, call, genFn, expected);
    if (typeArgs == null) return false;
    let s = this.specializeGenericFn(genFn, typeArgs);
    callee.namePtr = s.data as usize;
    callee.nameLen = s.len as i32;
    call.extra = null;
    return true;
  }

  // Expected-type inference: `let x: Box<i32> = empty()`, `return none()`, `takes(err(e))`.
  // Must run before the declaration's own type node is specialised (which would mangle it).
  private specializeWithExpected(curFn: AstNode?, expr: AstNode?, expected: AstNode?): void {
    if (expr == null || expected == null) return;
    let e = expr;
    let callee = e.left;
    if (e.kind != NodeKind.Call || callee == null || e.extra != null) return;
    if (callee.kind != NodeKind.Ident) return;
    let genFn = findGenericDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.nameView());
    if (genFn == null) return;
    this.specializeGenericCall(curFn, e, genFn, expected);
  }

  private synthesizeSliceStruct(elemType: AstNode?): StringView {
    let spec = mangleSpecName(StringView.fromCString("Slice" as usize), elemType);
    if (!this.findSpec(spec)) {
      this.addSpec(spec);
      this.monoCount += 1;
      let st = newNode(NodeKind.Struct, 1, 1);
      st.namePtr = spec.data as usize;
      st.nameLen = spec.len as i32;

      // data: T*
      let fData = newNode(NodeKind.Field, 1, 1);
      fData.namePtr = "data" as usize;
      fData.nameLen = 4;
      let ptrTy = newNode(NodeKind.TypeNamed, 1, 1);
      ptrTy.namePtr = "ptr" as usize;
      ptrTy.nameLen = 3;
      appendChild(ptrTy, cloneAstSubst(elemType, null, 0));
      fData.typeNode = ptrTy;
      appendChild(st, fData);

      // len: isize
      let fLen = newNode(NodeKind.Field, 1, 1);
      fLen.namePtr = "len" as usize;
      fLen.nameLen = 3;
      fLen.typeNode = makePrimTypeNode(StringView.fromCString("isize" as usize), 1, 1);
      appendChild(st, fLen);

      appendChild(this.prog, st);
    }
    return spec;
  }

  private visitAndSpecialize(curFn: AstNode?, node: AstNode?, depth: i32): void {
    if (node == null || depth > 96) return;
    let n = node;
    if (n.kind == NodeKind.Let) {
      let ntn = n.typeNode;
      let nr = n.right;
      if (ntn != null && nr != null) this.specializeWithExpected(curFn, nr, ntn);
    } else if (n.kind == NodeKind.Return) {
      let nl = n.left;
      if (nl != null && curFn != null) this.specializeWithExpected(curFn, nl, curFn.extra);
    } else if (n.kind == NodeKind.Assign) {
      let nl = n.left;
      let nr = n.right;
      if (nl != null && nr != null) {
        let lhsTy = inferExprTypeNode(this.prog, curFn, nl, 0);
        if (lhsTy != null) this.specializeWithExpected(curFn, nr, lhsTy);
      }
    } else if (n.kind == NodeKind.RecordLit) {
      let rid = n.left;
      if (rid != null && rid.kind == NodeKind.Ident) {
        let sd = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, rid.namePtr, rid.nameLen);
        if (sd != null) {
          let prop = n.firstChild;
          while (prop != null) {
            let pn = prop;
            let pr = pn.right;
            if (pn.kind == NodeKind.Prop && pr != null) {
              let pnName = pn.nameView();
              let f = sd.firstChild;
              while (f != null) {
                let fn2 = f;
                if (fn2.kind == NodeKind.Field && fn2.hasName(pnName)) {
                  let ftn = fn2.typeNode;
                  if (ftn != null) this.specializeWithExpected(curFn, pr, ftn);
                  break;
                }
                f = fn2.next;
              }
            }
            prop = pn.next;
          }
        }
      }
    }
    if (n.kind == NodeKind.TypeNamed) {
      let nfc = n.firstChild;
      if (nfc != null) {
        let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, n.nameView());
        if (genSt != null) {
          let s = this.specializeGenericStruct(genSt, nfc);
          n.namePtr = s.data as usize;
          n.nameLen = s.len as i32;
          n.firstChild = null;
        } else if (n.hasName(StringView.fromCString("Slice" as usize))) {
          let s = this.synthesizeSliceStruct(nfc);
          n.namePtr = s.data as usize;
          n.nameLen = s.len as i32;
          n.firstChild = null;
        }
      }
    } else if (n.kind == NodeKind.RecordLit) {
      let idNode = n.left;
      let nex = n.extra;
      if (idNode != null && nex != null && idNode.kind == NodeKind.Ident) {
        let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, idNode.nameView());
        if (genSt != null) {
          let s = this.specializeGenericStruct(genSt, nex);
          idNode.namePtr = s.data as usize;
          idNode.nameLen = s.len as i32;
          n.extra = null;
        }
      }
    } else if (n.kind == NodeKind.Call) {
      let callee = n.left;
      if (callee != null) {
        if (callee.kind == NodeKind.Ident) {
          let genFn = findGenericDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.nameView());
          if (genFn != null) {
            if (!this.specializeGenericCall(curFn, n, genFn, null)) {
              if (this.finalRound) reportCannotInfer(callee, n.line, n.col);
            }
          } else {
            // Arguments of a call to a concrete function are used as the declared parameter types.
            let calleeFn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
            if (calleeFn != null) {
              let pc = calleeFn.firstChild;
              let ac = n.firstChild;
              while (pc != null && ac != null) {
                this.specializeWithExpected(curFn, ac, pc.typeNode);
                pc = pc.next;
                ac = ac.next;
              }
            }
          }
        } else if (callee.kind == NodeKind.Member) {
          let cLeft = callee.left;
          let cExtra = callee.extra;
          if (cLeft != null && cExtra == null) {
            let baseTy = inferExprTypeNode(this.prog, curFn, cLeft, 0);
            if (baseTy != null && baseTy.kind == NodeKind.TypeNamed && baseTy.firstChild == null) {
              let full = joinMethodNameSv(baseTy.nameView(), callee.nameView());
              let genMf = findGenericDecl(this.prog, NodeKind.Fn, NodeKind.Fn, full);
              if (genMf != null) {
                callee.left = null;
                cLeft.next = n.firstChild;
                n.firstChild = cLeft;
                n.left = makeIdentView(full, callee.line, callee.col);
                if (!this.specializeGenericCall(curFn, n, genMf, null)) {
                  if (this.finalRound) reportCannotInfer(callee, n.line, n.col);
                }
              } else {
                let mf = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, full.data as usize, full.len as i32);
                if (mf != null) {
                  let pc = mf.firstChild;
                  // Skip leading `this` / `self` receiver parameter.
                  if (pc != null) {
                    let p0 = pc;
                    if (p0.hasName(StringView.fromCString("this" as usize)) || p0.hasName(StringView.fromCString("self" as usize))) {
                      pc = p0.next;
                    }
                  }
                  let ac = n.firstChild;
                  while (pc != null && ac != null) {
                    this.specializeWithExpected(curFn, ac, pc.typeNode);
                    pc = pc.next;
                    ac = ac.next;
                  }
                }
              }
            }
          } else if (cLeft != null && cExtra != null) {
            if (cLeft.kind == NodeKind.Ident) {
              let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, cLeft.nameView());
              if (genSt != null) {
                let s = this.specializeGenericStruct(genSt, cExtra);
                cLeft.namePtr = s.data as usize;
                cLeft.nameLen = s.len as i32;
                callee.extra = null;
              }
            }
          }
        }
      }
    } else if (n.kind == NodeKind.Member) {
      let baseTy = n.left;
      let nex = n.extra;
      if (baseTy != null && nex != null && baseTy.kind == NodeKind.Ident) {
        let genSt = findGenericDecl(this.prog, NodeKind.Struct, NodeKind.Class, baseTy.nameView());
        if (genSt != null) {
          let s = this.specializeGenericStruct(genSt, nex);
          baseTy.namePtr = s.data as usize;
          baseTy.nameLen = s.len as i32;
          n.extra = null;
        }
      }
    }
    if (n.kind == NodeKind.Cast && n.extLen > 0) {
      syncClosureCastReturnType(this.prog, n);
    }
    let nextFn: AstNode? = curFn;
    if (n.kind == NodeKind.Fn) nextFn = n;
    if (n.kind != NodeKind.Fn && n.kind != NodeKind.Struct && n.kind != NodeKind.Class) {
      this.visitAndSpecialize(nextFn, n.left, depth + 1);
    }
    this.visitAndSpecialize(nextFn, n.typeNode, depth + 1);
    this.visitAndSpecialize(nextFn, n.right, depth + 1);
    if (n.kind == NodeKind.Fn && n.left == null) {
      refineLambdaFnReturnType(this.prog, n);
    }
    this.visitAndSpecialize(nextFn, n.extra, depth + 1);
    this.visitAndSpecialize(nextFn, n.throwsType, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      this.visitAndSpecialize(nextFn, ch, depth + 1);
      ch = ch.next;
    }
  }

  public run(): i32 {
    // Iteratively specialize non-template nodes & newly appended specializations
    this.finalRound = false;
    let prevCount = -1;
    let rounds = 0;
    let lamPrefix = StringView.fromCString("_lam_" as usize);
    while (prevCount != this.monoCount && rounds < 16) {
      prevCount = this.monoCount;
      rounds += 1;
      let passPhase = 0;
      while (passPhase < 2) {
        let cur = this.prog.firstChild;
        while (cur != null) {
          let d = cur;
          if (!((d.kind == NodeKind.Fn || d.kind == NodeKind.Struct || d.kind == NodeKind.Class) && d.left != null)) {
            let isLam = d.kind == NodeKind.Fn && d.nameView().startsWith(lamPrefix);
            if ((passPhase == 0 && isLam) || (passPhase == 1 && !isLam)) {
              let fnCtx: AstNode? = null;
              if (d.kind == NodeKind.Fn) fnCtx = d;
              this.visitAndSpecialize(fnCtx, d, 0);
            }
          }
          cur = d.next;
        }
        passPhase += 1;
      }
    }
    // Final verification pass: report any remaining generic calls that could not be inferred.
    this.finalRound = true;
    let fcur = this.prog.firstChild;
    while (fcur != null) {
      let fd = fcur;
      if (!((fd.kind == NodeKind.Fn || fd.kind == NodeKind.Struct || fd.kind == NodeKind.Class) && fd.left != null)) {
        let fnCtx: AstNode? = null;
        if (fd.kind == NodeKind.Fn) fnCtx = fd;
        this.visitAndSpecialize(fnCtx, fd, 0);
      }
      fcur = fd.next;
    }
    this.finalRound = false;

    // Unlink generic templates so downstream checker only sees concrete decls
    let prog = this.prog;
    let prev: AstNode? = null;
    let cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let next = d.next;
      if ((d.kind == NodeKind.Fn || d.kind == NodeKind.Struct || d.kind == NodeKind.Class) && d.left != null) {
        if (prev == null) prog.firstChild = next;
        else prev.next = next;
      } else {
        prev = d;
      }
      cur = next;
    }
    return this.monoCount;
  }
}

export function inferExprTypeNode(prog: AstNode?, curFn: AstNode?, expr: AstNode?, depth: i32): AstNode? {
  if (prog == null || expr == null || depth > 40) return null;
  let e = expr;
  if (e.kind == NodeKind.Int) return makePrimTypeNode(StringView.fromCString("i32" as usize), e.line, e.col);
  if (e.kind == NodeKind.Float) {
    if (e.op == 1) return makePrimTypeNode(StringView.fromCString("f32" as usize), e.line, e.col);
    return makePrimTypeNode(StringView.fromCString("f64" as usize), e.line, e.col);
  }
  if (e.kind == NodeKind.Bool) return makePrimTypeNode(StringView.fromCString("bool" as usize), e.line, e.col);
  if (e.kind == NodeKind.Str) {
    let p = makePrimTypeNode(StringView.fromCString("ptr" as usize), e.line, e.col);
    appendChild(p, makePrimTypeNode(StringView.fromCString("u8" as usize), e.line, e.col));
    return p;
  }
  if (e.kind == NodeKind.Cast) {
    if (e.extLen > 0) syncClosureCastReturnType(prog, e);
    let tn = e.typeNode;
    if (tn != null) return cloneAstSubst(tn, null, 0);
  }
  if (e.kind == NodeKind.NewExpr) {
    let tn = e.typeNode;
    if (tn != null) return cloneAstSubst(tn, null, 0);
  }
  if (e.kind == NodeKind.Block) {
    let fc = e.firstChild;
    if (fc != null) {
      let last: AstNode = fc;
      while (true) {
        let nxt = last.next;
        if (nxt == null) break;
        last = nxt;
      }
      let resNode: AstNode = last;
      let ll = last.left;
      if (last.kind == NodeKind.ExprStmt && ll != null) resNode = ll;
      if (resNode.kind == NodeKind.Ident) {
        let bty = findVarType(prog, curFn, e, resNode.nameView(), 0);
        if (bty != null) return bty;
      }
      return inferExprTypeNode(prog, curFn, resNode, depth + 1);
    }
  }
  if (e.kind == NodeKind.Unary) {
    let el = e.left;
    if (el != null) return inferExprTypeNode(prog, curFn, el, depth + 1);
  }
  if (e.kind == NodeKind.Binary) {
    let op = e.op;
    if (op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE || op == TK_ANDAND || op == TK_OROR) {
      return makePrimTypeNode(StringView.fromCString("bool" as usize), e.line, e.col);
    }
    let lt = inferExprTypeNode(prog, curFn, e.left, depth + 1);
    if (lt != null) return lt;
    return inferExprTypeNode(prog, curFn, e.right, depth + 1);
  }
  if (e.kind == NodeKind.Ternary) {
    let tt = inferExprTypeNode(prog, curFn, e.right, depth + 1);
    if (tt != null) return tt;
    return inferExprTypeNode(prog, curFn, e.extra, depth + 1);
  }
  if (e.kind == NodeKind.Ident && curFn != null) {
    let thisName = StringView.fromCString("this" as usize);
    if (e.hasName(thisName)) {
      let first = curFn.firstChild;
      if (first != null && first.hasName(thisName)) {
        let ftn = first.typeNode;
        if (ftn != null) return cloneAstSubst(ftn, null, 0);
      }
    }
    let eName = e.nameView();
    let localTy = findVarType(prog, curFn, curFn, eName, 0);
    if (localTy != null) return localTy;
    let gc = prog.firstChild;
    while (gc != null) {
      let gd = gc;
      if (gd.kind == NodeKind.GlobalLet && gd.hasName(eName)) {
        let gtn = gd.typeNode;
        if (gtn != null) return cloneAstSubst(gtn, null, 0);
        let gr = gd.right;
        if (gr != null) return inferExprTypeNode(prog, null, gr, depth + 4);
      }
      gc = gd.next;
    }
    return null;
  }
  if (e.kind == NodeKind.RecordLit) {
    let rid = e.left;
    if (rid != null && rid.kind == NodeKind.Ident) {
      let rty = makePrimTypeNode(rid.nameView(), e.line, e.col);
      let eex = e.extra;
      if (eex != null) rty.firstChild = cloneAstChainSubst(eex);
      return rty;
    }
  }
  if (e.kind == NodeKind.Index) {
    let el = e.left;
    if (el != null) {
      let base = inferExprTypeNode(prog, curFn, el, depth + 1);
      if (base == null) return null;
      let bfc = base.firstChild;
      if (base.kind == NodeKind.TypeNamed && bfc != null && (base.hasName(StringView.fromCString("ptr" as usize)) || base.hasName(StringView.fromCString("Slice" as usize)))) {
        return cloneAstSubst(bfc, null, 0);
      }
      return null;
    }
  }
  if (e.kind == NodeKind.Member) {
    let el = e.left;
    if (el != null) {
      let base = inferExprTypeNode(prog, curFn, el, depth + 1);
      return memberType(prog, base, e.nameView(), false);
    }
  }
  if (e.kind == NodeKind.Call) {
    let callee = e.left;
    if (callee != null) {
      if (callee.kind == NodeKind.Ident) {
        let genFn = findGenericDecl(prog, NodeKind.Fn, NodeKind.Fn, callee.nameView());
        if (genFn != null) {
          let g = genFn;
          let typeArgs = e.extra;
          if (typeArgs == null) {
            let pass = new MonomorphPass(prog);
            typeArgs = pass.inferTypeArgs(curFn, e, genFn, null);
          }
          let gex = g.extra;
          if (typeArgs == null || gex == null) return null;
          return cloneAstSubst(gex, buildBindings(g.left, typeArgs), 0);
        }
        let fn = findConcreteDecl(prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
        if (fn == null) return null;
        return cloneAstSubst(fn.extra, null, 0);
      }
      let baseNode = callee.left;
      if (callee.kind == NodeKind.Member && baseNode != null) {
        // `Type.method(...)` / `Type<A>.method(...)`: the base is a type name, not a value.
        if (baseNode.kind == NodeKind.Ident && curFn != null && findVarType(prog, curFn, curFn, baseNode.nameView(), 0) == null) {
          let tyNode = makePrimTypeNode(baseNode.nameView(), 1, 1);
          let cex = callee.extra;
          if (cex != null) tyNode.firstChild = cloneAstChainSubst(cex);
          return memberType(prog, tyNode, callee.nameView(), true);
        }
        let base = inferExprTypeNode(prog, curFn, baseNode, depth + 1);
        if (base != null && base.kind == NodeKind.TypeNamed && base.firstChild == null) {
          let full = joinMethodNameSv(base.nameView(), callee.nameView());
          let genMf = findGenericDecl(prog, NodeKind.Fn, NodeKind.Fn, full);
          if (genMf != null) {
            let g = genMf;
            let typeArgs = e.extra;
            if (typeArgs == null) {
              let savedNext = baseNode.next;
              let origFc = e.firstChild;
              baseNode.next = origFc;
              e.firstChild = baseNode;
              let pass = new MonomorphPass(prog);
              typeArgs = pass.inferTypeArgs(curFn, e, genMf, null);
              e.firstChild = origFc;
              baseNode.next = savedNext;
            }
            let gex = g.extra;
            if (typeArgs != null && gex != null) {
              return cloneAstSubst(gex, buildBindings(g.left, typeArgs), 0);
            }
            return null;
          }
        } else if (base != null && base.kind == NodeKind.TypeNamed && base.firstChild != null && e.extra != null) {
          let genSt = findGenericDecl(prog, NodeKind.Struct, NodeKind.Class, base.nameView());
          if (genSt != null) {
            let mCur = genSt.firstChild;
            while (mCur != null) {
              let mn = mCur;
              if (mn.kind == NodeKind.Fn && mn.left != null && mn.hasName(callee.nameView()) && mn.extra != null) {
                let classBinds = buildBindings(genSt.left, base.firstChild);
                let combinedBinds = buildBindings(mn.left, e.extra);
                // Chain class bindings behind method bindings.
                let tail = combinedBinds;
                if (tail == null) {
                  combinedBinds = classBinds;
                } else {
                  let tb = tail;
                  while (tb.next != null) tb = tb.next;
                  tb.next = classBinds;
                }
                return cloneAstSubst(mn.extra, combinedBinds, 0);
              }
              mCur = mn.next;
            }
          }
        }
        return memberType(prog, base, callee.nameView(), true);
      }
    }
  }
  return null;
}

export function monomorphProgram(prog: AstNode): i32 {
  let pass = new MonomorphPass(prog);
  return pass.run();
}
