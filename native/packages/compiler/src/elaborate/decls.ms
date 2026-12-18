// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, DECL_FLAG_STATIC, NodeKind, appendChild, newNode } from "../ir/ast";
import {
  TK_ANDAND,
  TK_BANG,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { Elaborator } from "./util";

export class EnumVariantInfo {
  namePtr: usize;
  nameLen: i32;
  enumNamePtr: usize;
  enumNameLen: i32;
  tag: i32;
  hasPayload: i32;
  isTaggedEnum: i32;
  payloadTypeNode: AstNode?;
  next: EnumVariantInfo?;
}

export function findTypeDeclByName(prog: AstNode?, name: StringView): AstNode? {
  if (prog == null) return null;
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) &&
      cur.hasName(name)
    ) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function findDeclByName(prog: AstNode, name: StringView): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Struct) &&
      cur.hasName(name)
    ) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function findProp(listParent: AstNode, name: StringView): AstNode? {
  let cur = listParent.firstChild;
  while (cur != null) {
    if ((cur.kind == NodeKind.Prop || cur.kind == NodeKind.Field) && cur.hasName(name)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function cloneProp(src: AstNode): AstNode {
  let dst = newNode(NodeKind.Prop, src.line, src.col);
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.right = src.right;
  return dst;
}

// Deep-merges properties from `srcParent` into `dstParent` (dst wins on scalar/leaf, merges on nested NodeKind.RecordLit)
export function deepMergeProps(dstParent: AstNode?, srcParent: AstNode?): void {
  if (srcParent == null || dstParent == null) return;
  let cur = srcParent.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Prop || cur.kind == NodeKind.Field) {
      let existing = findProp(dstParent, cur.nameView());
      if (existing == null) {
        appendChild(dstParent, cloneProp(cur));
      } else {
        if (existing.typeNode == null && cur.typeNode != null) {
          existing.typeNode = cur.typeNode;
        }
        let exR = existing.right;
        let curR = cur.right;
        if (
          exR != null &&
          curR != null &&
          exR.kind == NodeKind.RecordLit &&
          curR.kind == NodeKind.RecordLit
        ) {
          // Clone existing record if needed, then merge src defaults underneath
          deepMergeProps(exR, curR);
        } else if (exR == null && curR != null) {
          existing.right = curR;
        }
      }
    } else if (cur.kind == NodeKind.SymBlock) {
      // Inherit symbolic blocks (equations, requires, rules) from base/metaclass
      let blk = newNode(NodeKind.SymBlock, cur.line, cur.col);
      blk.namePtr = cur.namePtr;
      blk.nameLen = cur.nameLen;
      blk.firstChild = cur.firstChild;
      appendChild(dstParent, blk);
    }
    cur = cur.next;
  }
}

function isManagedLit(name: StringView): bool {
  return name.equals(StringView.fromCString("managed" as usize));
}

function extractManagedSetting(ent: AstNode): void {
  let prev: AstNode? = null;
  let cur = ent.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    let handled = false;
    let cr = cur.right;
    if (cur.kind == NodeKind.Prop && cr != null && cr.kind == NodeKind.Bool) {
      let bVal = cr.intVal;
      if (isManagedLit(cur.nameView())) {
        ent.intVal = (ent.intVal & ~6) | (2 if bVal != 0 else 4);
        handled = true;
      }
    }
    if (handled) {
      if (prev == null) ent.firstChild = nxt;
      else prev.next = nxt;
    } else {
      prev = cur;
    }
    cur = nxt;
  }

  // Also check @managed annotations in ent.extra
  let ann = ent.extra;
  while (ann != null) {
    if (isManagedLit(ann.nameView())) {
      ent.intVal = (ent.intVal & ~6) | 2;
    }
    ann = ann.next;
  }
}

export function elaborateEntity(prog: AstNode, ent: AstNode?, depth: i32): void {
  if (ent == null || depth > 32) return;
  if (ent.resolvedIdx == 9999) return; // already elaborated
  ent.resolvedIdx = 9999;

  extractManagedSetting(ent);

  // 1. Inherit from base entity (`: Base`)
  let baseNode: AstNode? = null;
  let baseRef = ent.left;
  if (baseRef != null) {
    baseNode = findDeclByName(prog, baseRef.nameView());
    if (baseNode != null) {
      elaborateEntity(prog, baseNode, depth + 1);
      deepMergeProps(ent, baseNode);
    }
  }

  // 2. Inherit from metaclass (`Model Foo { ... }`)
  let metaNode: AstNode? = null;
  let metaRef = ent.typeNode;
  if (metaRef != null) {
    metaNode = findDeclByName(prog, metaRef.nameView());
    if (metaNode != null) {
      elaborateEntity(prog, metaNode, depth + 1);
      deepMergeProps(ent, metaNode);
    }
  }

  if ((ent.intVal & 6) == 0) {
    if (baseNode != null && (baseNode.intVal & 6) != 0) {
      ent.intVal = ent.intVal | (baseNode.intVal & 6);
    } else if (metaNode != null && (metaNode.intVal & 6) != 0) {
      ent.intVal = ent.intVal | (metaNode.intVal & 6);
    }
  }
}

export function joinMethodName(cls: StringView, m: StringView): StringView {
  let clsLen = cls.len as i32;
  let mLen = m.len as i32;
  let total = clsLen + 1 + mLen;
  let buf = alloc(total + 1);
  copyBytes(buf, cls.data as usize, clsLen as usize);
  (buf as u8*)[clsLen] = '_' as u8;
  copyBytes(buf + ((clsLen + 1) as usize), m.data as usize, mLen as usize);
  (buf as u8*)[total] = 0 as u8;
  return StringView.fromBytes(buf as u8*, total as isize);
}

function isThisName(name: StringView): bool {
  return name.equals(StringView.fromCString("this" as usize));
}

function isSelfName(name: StringView): bool {
  return name.equals(StringView.fromCString("self" as usize));
}

function bodyUsesThis(node: AstNode?): bool {
  if (node == null) return false;
  if (node.kind == NodeKind.Ident && isThisName(node.nameView())) return true;
  if (bodyUsesThis(node.left)) return true;
  if (bodyUsesThis(node.right)) return true;
  if (bodyUsesThis(node.extra)) return true;
  let c = node.firstChild;
  while (c != null) {
    if (bodyUsesThis(c)) return true;
    c = c.next;
  }
  return false;
}

function prependThisParam(fnNode: AstNode, tyNode: AstNode?): void {
  let p0 = fnNode.firstChild;
  if (p0 != null) {
    if (isThisName(p0.nameView()) || isSelfName(p0.nameView())) return;
  }
  let p = newNode(NodeKind.Param, fnNode.line, fnNode.col);
  let nm = alloc(5);
  copyBytes(nm, "this" as usize, 4); (nm as u8*)[4] = 0 as u8;
  p.namePtr = nm;
  p.nameLen = 4;
  p.typeNode = tyNode;
  p.next = fnNode.firstChild;
  fnNode.firstChild = p;
}

function maybePrependThisParam(fnNode: AstNode, tyNode: AstNode?): void {
  if (!bodyUsesThis(fnNode.right)) return;
  prependThisParam(fnNode, tyNode);
}

function isNewName(name: StringView): bool {
  return name.equals(StringView.fromCString("new" as usize));
}

function isConstructorName(name: StringView): bool {
  return name.equals(StringView.fromCString("constructor" as usize));
}

function isDestructorName(name: StringView): bool {
  return name.equals(StringView.fromCString("destructor" as usize));
}

function wrapAutoAllocConstructor(fnNode: AstNode, decl: AstNode, tyNode: AstNode): void {
  let body = fnNode.right;
  if (body == null) return;
  let ln = fnNode.line;
  let cl = fnNode.col;

  let szIdent = newNode(NodeKind.Ident, ln, cl);
  szIdent.namePtr = "sizeof" as usize;
  szIdent.nameLen = 6;

  let tyArg = newNode(NodeKind.Ident, ln, cl);
  tyArg.namePtr = decl.namePtr;
  tyArg.nameLen = decl.nameLen;

  let szCall = newNode(NodeKind.Call, ln, cl);
  szCall.left = szIdent;
  appendChild(szCall, tyArg);

  let alIdent = newNode(NodeKind.Ident, ln, cl);
  alIdent.namePtr = "alloc" as usize;
  alIdent.nameLen = 5;

  let alCall = newNode(NodeKind.Call, ln, cl);
  alCall.left = alIdent;
  appendChild(alCall, szCall);

  let castNode = newNode(NodeKind.Cast, ln, cl);
  castNode.left = alCall;
  castNode.typeNode = tyNode;

  let letNode = newNode(NodeKind.Let, ln, cl);
  letNode.namePtr = "this" as usize;
  letNode.nameLen = 4;
  letNode.typeNode = tyNode;
  letNode.right = castNode;

  letNode.next = body.firstChild;
  body.firstChild = letNode;

  let retIdent = newNode(NodeKind.Ident, ln, cl);
  retIdent.namePtr = "this" as usize;
  retIdent.nameLen = 4;
  let retNode = newNode(NodeKind.Return, ln, cl);
  retNode.left = retIdent;
  appendChild(body, retNode);
}

export function hoistMethods(prog: AstNode, decl: AstNode): void {
  let prev: AstNode? = null;
  let cur = decl.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Fn) {
      if (prev == null) decl.firstChild = nxt;
      else prev.next = nxt;
      cur.next = null;
      let ty = newNode(NodeKind.TypeNamed, decl.line, decl.col);
      ty.namePtr = decl.namePtr;
      ty.nameLen = decl.nameLen;
      cur.extPtr = decl.namePtr;
      cur.extLen = decl.nameLen;
      if ((cur.op & DECL_FLAG_STATIC) != 0) {
        // Explicit `static` method: never prepend `this`.
      } else if (isConstructorName(cur.nameView()) || isDestructorName(cur.nameView())) {
        prependThisParam(cur, ty);
        cur.extra = null;
      } else if (isNewName(cur.nameView()) && bodyUsesThis(cur.right)) {
        wrapAutoAllocConstructor(cur, decl, ty);
      } else {
        maybePrependThisParam(cur, ty);
      }
      let mName = joinMethodName(decl.nameView(), cur.nameView());
      cur.setNameView(mName);
      appendChild(prog, cur);
    } else {
      prev = cur;
    }
    cur = nxt;
  }
}

function joinImplMethodName(tr: StringView, ty: StringView, m: StringView): StringView {
  let trLen = tr.len as i32;
  let tyLen = ty.len as i32;
  let mLen = m.len as i32;
  let total = trLen + 2 + tyLen + 2 + mLen;
  let buf = alloc(total + 1);
  let pos = 0;
  copyBytes(buf, tr.data as usize, trLen as usize);
  pos += trLen;
  (buf as u8*)[pos] = '_' as u8; pos += 1;
  (buf as u8*)[pos] = '_' as u8; pos += 1;
  copyBytes(buf + (pos as usize), ty.data as usize, tyLen as usize);
  pos += tyLen;
  (buf as u8*)[pos] = '_' as u8; pos += 1;
  (buf as u8*)[pos] = '_' as u8; pos += 1;
  copyBytes(buf + (pos as usize), m.data as usize, mLen as usize);
  pos += mLen;
  (buf as u8*)[pos] = 0 as u8;
  return StringView.fromBytes(buf as u8*, total as isize);
}

export function hasFnByName(prog: AstNode, name: StringView): bool {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(name)) return true;
    cur = cur.next;
  }
  return false;
}

export function findFnByName(prog: AstNode, name: StringView): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function makeForwardWrapper(orig: AstNode, alias: StringView, target: StringView): AstNode {
  let w = newNode(NodeKind.Fn, orig.line, orig.col);
  w.namePtr = alias.data as usize;
  w.nameLen = alias.len as i32;
  w.op = orig.op;
  w.extra = orig.extra;

  let callNode = newNode(NodeKind.Call, orig.line, orig.col);
  let callee = newNode(NodeKind.Ident, orig.line, orig.col);
  callee.namePtr = target.data as usize;
  callee.nameLen = target.len as i32;
  callNode.left = callee;

  let pCur = orig.firstChild;
  while (pCur != null) {
    let np = newNode(NodeKind.Param, pCur.line, pCur.col);
    np.namePtr = pCur.namePtr;
    np.nameLen = pCur.nameLen;
    np.typeNode = pCur.typeNode;
    appendChild(w, np);

    let arg = newNode(NodeKind.Ident, pCur.line, pCur.col);
    arg.namePtr = pCur.namePtr;
    arg.nameLen = pCur.nameLen;
    appendChild(callNode, arg);
    pCur = pCur.next;
  }

  let blk = newNode(NodeKind.Block, orig.line, orig.col);
  let retNode = newNode(NodeKind.Return, orig.line, orig.col);
  retNode.left = callNode;
  appendChild(blk, retNode);
  w.right = blk;
  return w;
}

export function lowerImplDecl(prog: AstNode, im: AstNode): void {
  let tyNode = im.typeNode;
  if (tyNode == null) return;
  let cur = im.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Fn) {
      cur.next = null;
      maybePrependThisParam(cur, tyNode);
      let origName = cur.nameView();
      if (im.nameLen == 0) {
        let shortName = joinMethodName(tyNode.nameView(), origName);
        cur.setNameView(shortName);
        appendChild(prog, cur);
      } else {
        let mangled = joinImplMethodName(im.nameView(), tyNode.nameView(), origName);
        cur.setNameView(mangled);
        appendChild(prog, cur);

        let shortName = joinMethodName(tyNode.nameView(), origName);
        if (!hasFnByName(prog, shortName)) {
          appendChild(prog, makeForwardWrapper(cur, shortName, mangled));
        }
      }
    }
    cur = nxt;
  }
  im.firstChild = null;
}

export function isEqOrConnectName(name: StringView): bool {
  return name.equals(StringView.fromCString("equation" as usize)) || name.equals(StringView.fromCString("connect" as usize));
}

export function makeTempName(prefix0: i32, prefix1: i32, idx: i32): StringView {
  let b = alloc(16);
  (b as u8*)[0] = '_' as u8;
  (b as u8*)[1] = prefix0 as u8;
  (b as u8*)[2] = prefix1 as u8;
  let pos = 3;
  let v = idx;
  if (v == 0) {
    (b as u8*)[pos] = '0' as u8;
    pos += 1;
  } else {
    let rev = alloc(12);
    let n = 0;
    while (v > 0) {
      (rev as u8*)[n] = ('0' + (v % 10)) as u8;
      v = v / 10;
      n += 1;
    }
    while (n > 0) {
      n -= 1;
      (b as u8*)[pos] = (rev as u8*)[n];
      pos += 1;
    }
  }
  (b as u8*)[pos] = 0 as u8;
  return StringView.fromBytes(b as u8*, pos as isize);
}

export function evalComptimeExpr(expr: AstNode?): i32 {
  if (expr == null) return 0;
  if (expr.kind == NodeKind.Int || expr.kind == NodeKind.Bool) return expr.intVal;
  if (expr.kind == NodeKind.Str) return 1 if expr.nameLen > 0 else 0;
  if (expr.kind == NodeKind.Ident) {
    // WASM=1, COMPTIME=1, PTR_SIZE=4
    if (expr.nameLen == 4 && (expr.namePtr as u8*)[0] == 'W' && (expr.namePtr as u8*)[1] == 'A' && (expr.namePtr as u8*)[2] == 'S' && (expr.namePtr as u8*)[3] == 'M') return 1;
    if (expr.nameLen == 8 && (expr.namePtr as u8*)[0] == 'C' && (expr.namePtr as u8*)[1] == 'O' && (expr.namePtr as u8*)[7] == 'E') return 1;
    if (expr.nameLen == 8 && (expr.namePtr as u8*)[0] == 'P' && (expr.namePtr as u8*)[1] == 'T' && (expr.namePtr as u8*)[4] == 'S') return 4;
    return 0;
  }
  if (expr.kind == NodeKind.Unary) {
    let v = evalComptimeExpr(expr.left);
    if (expr.op == TK_BANG) return 1 if v == 0 else 0;
    if (expr.op == TK_MINUS) return -v;
    return v;
  }
  if (expr.kind == NodeKind.Binary) {
    let ln = expr.left;
    let rn = expr.right;
    if (ln != null && rn != null) {
      if (ln.kind == NodeKind.Str && rn.kind == NodeKind.Str) {
        let eq = 1 if bytesSliceEqual(ln.namePtr, ln.nameLen, rn.namePtr, rn.nameLen) else 0;
        if (expr.op == TK_EQEQ) return eq;
        if (expr.op == TK_NEQ) return 1 if eq == 0 else 0;
      }
    }
    let lv = evalComptimeExpr(ln);
    let rv = evalComptimeExpr(rn);
    if (expr.op == TK_PLUS) return lv + rv;
    if (expr.op == TK_MINUS) return lv - rv;
    if (expr.op == TK_STAR) return lv * rv;
    if (expr.op == TK_SLASH) return (lv / rv) if rv != 0 else 0;
    if (expr.op == TK_EQEQ) return 1 if lv == rv else 0;
    if (expr.op == TK_NEQ) return 1 if lv != rv else 0;
    if (expr.op == TK_LT) return 1 if lv < rv else 0;
    if (expr.op == TK_LTE) return 1 if lv <= rv else 0;
    if (expr.op == TK_GT) return 1 if lv > rv else 0;
    if (expr.op == TK_GTE) return 1 if lv >= rv else 0;
    if (expr.op == TK_ANDAND) return 1 if (lv != 0 && rv != 0) else 0;
    if (expr.op == TK_OROR) return 1 if (lv != 0 || rv != 0) else 0;
  }
  return 0;
}

export extend Elaborator {
  findEnumVar(name: StringView): EnumVariantInfo? {
    let cur = this.firstEnumVar;
    while (cur != null) {
      if (name.equals(StringView.new(cur.namePtr, cur.nameLen as isize))) return cur;
      cur = cur.next;
    }
    return null;
  }

  lowerEnumDecl(en: AstNode): void {
    let hasAnyPayload = false;
    let payloadTypeNode: AstNode? = null;
    let ch = en.firstChild;
    while (ch != null) {
      if (ch.typeNode != null) {
        hasAnyPayload = true;
        if (payloadTypeNode == null) payloadTypeNode = ch.typeNode;
      }
      ch = ch.next;
    }

    let nextTag = 0;
    if (!hasAnyPayload) {
      // Lower unit enum to NEWTYPE = i32 + global constants Enum_Var and Var
      en.kind = NodeKind.Newtype;
      let tyNode = newNode(NodeKind.TypeNamed, en.line, en.col);
      tyNode.namePtr = "i32" as usize; // "i32"
      tyNode.nameLen = 3;
      en.typeNode = tyNode;

      ch = en.firstChild;
      while (ch != null) {
        let vnRight = ch.right;
        let tagVal = evalComptimeExpr(vnRight) if vnRight != null else nextTag;
        nextTag = tagVal + 1;

        let ev = EnumVariantInfo {
          namePtr: ch.namePtr,
          nameLen: ch.nameLen,
          enumNamePtr: en.namePtr,
          enumNameLen: en.nameLen,
          tag: tagVal,
          hasPayload: 0,
          isTaggedEnum: 0,
          payloadTypeNode: null,
          next: this.firstEnumVar,
        };
        this.firstEnumVar = ev;

        let qName = joinMethodName(en.nameView(), ch.nameView());
        let g = newNode(NodeKind.GlobalLet, ch.line, ch.col);
        g.namePtr = qName.data as usize;
        g.nameLen = qName.len as i32;
        let gTy = newNode(NodeKind.TypeNamed, ch.line, ch.col);
        gTy.namePtr = en.namePtr;
        gTy.nameLen = en.nameLen;
        g.typeNode = gTy;
        let valNode = newNode(NodeKind.Int, ch.line, ch.col);
        valNode.intVal = tagVal;
        g.right = valNode;
        appendChild(this.prog, g);

        ch = ch.next;
      }
      en.firstChild = null;
      return;
    }

    // Tagged enum: lower to struct { tag: i32; val: PayloadType; } + constructor functions Enum_Variant(...)
    en.kind = NodeKind.Struct;
    let tf = newNode(NodeKind.Field, en.line, en.col);
    tf.namePtr = "tag" as usize; // "tag"
    tf.nameLen = 3;
    let tfTy = newNode(NodeKind.TypeNamed, en.line, en.col);
    tfTy.namePtr = "i32" as usize; // "i32"
    tfTy.nameLen = 3;
    tf.typeNode = tfTy;

    let vf = newNode(NodeKind.Field, en.line, en.col);
    vf.namePtr = "val" as usize; // "val"
    vf.nameLen = 3;
    vf.typeNode = payloadTypeNode;

    ch = en.firstChild;
    en.firstChild = null;
    appendChild(en, tf);
    appendChild(en, vf);

    while (ch != null) {
      let nextV = ch.next;
      let tagVal = nextTag;
      nextTag = tagVal + 1;
      let vnTy = ch.typeNode;

      let ev = EnumVariantInfo {
        namePtr: ch.namePtr,
        nameLen: ch.nameLen,
        enumNamePtr: en.namePtr,
        enumNameLen: en.nameLen,
        tag: tagVal,
        hasPayload: 1 if vnTy != null else 0,
        isTaggedEnum: 1,
        payloadTypeNode: vnTy,
        next: this.firstEnumVar,
      };
      this.firstEnumVar = ev;

      // Emit constructor Enum_Variant([v: T]): EnumName
      let cName = joinMethodName(en.nameView(), ch.nameView());
      let fnNode = newNode(NodeKind.Fn, ch.line, ch.col);
      fnNode.namePtr = cName.data as usize;
      fnNode.nameLen = cName.len as i32;
      fnNode.op = 0;
      let retTy = newNode(NodeKind.TypeNamed, ch.line, ch.col);
      retTy.namePtr = en.namePtr;
      retTy.nameLen = en.nameLen;
      fnNode.extra = retTy;

      let recNode = newNode(NodeKind.RecordLit, ch.line, ch.col);
      let recTyIdent = newNode(NodeKind.Ident, ch.line, ch.col);
      recTyIdent.namePtr = en.namePtr;
      recTyIdent.nameLen = en.nameLen;
      recNode.left = recTyIdent;

      let pTag = newNode(NodeKind.Prop, ch.line, ch.col);
      pTag.namePtr = "tag" as usize; // "tag"
      pTag.nameLen = 3;
      let pTagVal = newNode(NodeKind.Int, ch.line, ch.col);
      pTagVal.intVal = tagVal;
      pTag.right = pTagVal;
      appendChild(recNode, pTag);

      let pVal = newNode(NodeKind.Prop, ch.line, ch.col);
      pVal.namePtr = "val" as usize; // "val"
      pVal.nameLen = 3;
      if (vnTy != null) {
        let prmNode = newNode(NodeKind.Param, ch.line, ch.col);
        prmNode.namePtr = "v" as usize; // "v"
        prmNode.nameLen = 1;
        prmNode.typeNode = vnTy;
        appendChild(fnNode, prmNode);

        let argId = newNode(NodeKind.Ident, ch.line, ch.col);
        argId.namePtr = "v" as usize;
        argId.nameLen = 1;
        pVal.right = argId;
      } else {
        let zVal = newNode(NodeKind.Int, ch.line, ch.col);
        zVal.intVal = 0;
        pVal.right = zVal;
      }
      appendChild(recNode, pVal);

      let blkNode = newNode(NodeKind.Block, ch.line, ch.col);
      let retStmt = newNode(NodeKind.Return, ch.line, ch.col);
      retStmt.left = recNode;
      appendChild(blkNode, retStmt);
      fnNode.right = blkNode;
      appendChild(this.prog, fnNode);

      ch = nextV;
    }
  }
}
