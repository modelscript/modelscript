// SPDX-License-Identifier: AGPL-3.0-or-later
// Interface-typed values (dynamic dispatch) by whole-program lowering.
//
// An `interface Sink { put(v: i32): i32; }` used as a *type* (parameter, field, local, return type) becomes a
// fat interface class `Sink__dyn { data: usize; vtable: usize }`:
//   * for each `(Impl, Trait)` pair, a thunk `<Trait>__vfn_<Impl>_<method>(__data: usize, args...)` normalizes
//     the receiver ABI (and unboxes/casts `data`) so every implementor of `<Trait>.<method>` shares the exact
//     same Wasm function signature,
//   * converting a value of an implementing type `X` (`struct X implements Sink` or `extend X implements Sink`)
//     to `Sink` calls the generated `Sink__dyn_from_X(v)`, which packs `data` (heap-boxing value structs so
//     the pointer never dangles) and a static vtable pointer lowered by `emit/wasm.ms` into the Wasm Data
//     section (`i32[]` of function-table indices — zero heap allocation for vtables!),
//   * a method call on a `Sink` calls `Sink__dyn_<method>(self, args...)`, which loads the function-table
//     slot `load<i32>(self.vtable + slot * 4)` and dispatches in O(1) via `Sink__vdisp_<method>`, lowered by
//     `emit/wasm.ms` directly to a Wasm `call_indirect` with the exact thunk signature (no linear `if`-chains).
// Generic bounds (`<T: Sink>`) keep using the trait directly.
// Runs after monomorphization and before value-struct lowering; type information comes from monomorph.ms.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { TK_AMP, TK_ANDAND, TK_EQ, TK_OROR, TK_PLUS } from "../parse/tokens";
import {
  AstNode,
  DECL_FLAG_CALLABLE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_GETTER,
  DECL_FLAG_SETTER,
  DECL_FLAG_STATIC,
  NodeKind,
  appendChild,
  makeBlock,
  makeCall,
  makeIdent,
  makeIdentView,
  makeInt,
  makeMember,
  makeParam,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import {
  MAX_AST_VISIT_DEPTH,
  nodeHasExprExtraChild,
  nodeHasExprLeftChild,
  nodeHasExprRightChild,
  nodeHasFirstChildList,
} from "../ir/visit";
import { findConcreteDecl, findConcreteMethodDecl, fnScopePrewarm, inferExprTypeNodeRef, monoIdxAdd, monoIdxBuild, monoIdxClear } from "./monomorph";

function concat3(a: String, mid: String, b: String): String {
  let alen = a.len as i32;
  let mlen = mid.len as i32;
  let blen = b.len as i32;
  let total = alen + mlen + blen;
  unsafe { let buf = alloc((total + 1) as usize) as u8*;
  for (let i = 0; i < alen; i += 1) buf[i] = a.data[i];
  for (let j = 0; j < mlen; j += 1) buf[alen + j] = mid.data[j];
  for (let k = 0; k < blen; k += 1) buf[alen + mlen + k] = b.data[k];
  buf[total] = 0 as u8;
  return String.fromBytes(buf, total as isize); }
}

function dynName(t: AstNode): String {
  return concat3(t.nameView(), String.fromCString("__dyn" as usize), String.new(0, 0));
}

function fromName(t: AstNode, implName: String): String {
  return concat3(t.nameView(), String.fromCString("__dyn_from_" as usize), implName);
}

function dispatchName(t: AstNode, methodName: String): String {
  return concat3(t.nameView(), String.fromCString("__dyn_" as usize), methodName);
}

function boxName(t: AstNode, implName: String): String {
  return concat3(t.nameView(), String.fromCString("__box_" as usize), implName);
}

function vtabName(t: AstNode, implName: String): String {
  return concat3(t.nameView(), String.fromCString("__vtab_" as usize), implName);
}

function vfnName(t: AstNode, implName: String, methodName: String): String {
  let prefix = concat3(t.nameView(), String.fromCString("__vfn_" as usize), implName);
  return concat3(prefix, String.fromCString("_" as usize), methodName);
}

function vdispName(t: AstNode, methodName: String): String {
  return concat3(t.nameView(), String.fromCString("__vdisp_" as usize), methodName);
}

function cloneType(ty: AstNode?): AstNode? {
  if (ty == null) return null;
  if (ty.kind == NodeKind.Int) {
    let c = makeInt(ty.intVal, ty.line, ty.col);
    c.intVal64 = ty.intVal64;
    return c;
  }
  let c = makeTypeView(ty.nameView(), ty.line, ty.col);
  c.op = ty.op;
  c.extPtr = ty.extPtr;
  c.extLen = ty.extLen;
  let ch = ty.firstChild;
  while (ch != null) {
    appendChild(c, cloneType(ch));
    ch = ch.next;
  }
  if (ty.right != null) c.right = cloneType(ty.right);
  return c;
}

function isReceiverParam(p: AstNode): bool {
  return p.hasName(String.fromCString("this" as usize)) || p.hasName(String.fromCString("self" as usize));
}

function isValueStructDecl(decl: AstNode): bool {
  if (decl.kind != NodeKind.Struct) return false;
  let refName = String.fromCString("reference" as usize);
  let a = decl.extra;
  while (a != null) {
    if (a.hasName(refName)) return false;
    a = a.next;
  }
  return true;
}

// `X1_m((__data as X1), args...)`, omitting the receiver when the implementation does not take `this`.
function makeImplCall(fnNode: AstNode, implDecl: AstNode, sigFn: AstNode, line: i32, col: i32): AstNode {
  let call = makeCall(makeIdentView(fnNode.nameView(), line, col), line, col);
  let first = fnNode.firstChild;
  if (first != null && isReceiverParam(first)) {
    let cast = newNode(NodeKind.Cast, line, col);
    cast.left = makeIdent("__data" as usize, 6, line, col);
    cast.typeNode = makeTypeView(implDecl.nameView(), line, col);
    appendChild(call, cast);
  }
  let p = sigFn.firstChild;
  if (p != null && isReceiverParam(p)) p = p.next;
  while (p != null) {
    appendChild(call, makeIdentView(p.nameView(), line, col));
    p = p.next;
  }
  return call;
}

class TraitImpl {
  decl: AstNode;
  tag: i32;
  next: TraitImpl?;
}

class SlotEntry {
  sig: AstNode;
  isCloseAlias: bool;
  next: SlotEntry?;
}

class TraitEntry {
  decl: AstNode;
  used: bool;
  isExported: bool;
  isCloseable: bool;
  slotsHead: SlotEntry?;
  slotsTail: SlotEntry?;
  implsHead: TraitImpl?;
  implsTail: TraitImpl?;
  implCount: i32;
  next: TraitEntry?;
}

class InterfaceFnSnap {
  node: AstNode;
  next: InterfaceFnSnap?;
}

class LocalImplEntry {
  name: String;
  tr: TraitEntry?;
  implDecl: AstNode?;
  depth: i32;
  next: LocalImplEntry?;
}

class SavedLocalImpl {
  entry: LocalImplEntry;
  implDecl: AstNode?;
  next: SavedLocalImpl?;
}

class InterfacePass {
  private prog: AstNode;
  private traitsHead: TraitEntry?;
  private traitsTail: TraitEntry?;
  private hasImpls: bool;
  private localImpls: LocalImplEntry?;
  private freeLocalImpls: LocalImplEntry?;
  private freeSavedImpls: SavedLocalImpl?;
  private scopeDepth: i32;
  private devirtCount: i32;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.traitsHead = null;
    this.traitsTail = null;
    this.hasImpls = false;
    this.localImpls = null;
    this.freeLocalImpls = null;
    this.freeSavedImpls = null;
    this.scopeDepth = 0;
    this.devirtCount = 0;
  }

  private findTrait(name: String): TraitEntry? {
    let tr = this.traitsHead;
    while (tr != null) {
      if (tr.decl.hasName(name)) return tr;
      tr = tr.next;
    }
    return null;
  }

  private addImpl(tr: TraitEntry, decl: AstNode): void {
    let im = tr.implsHead;
    while (im != null) {
      if (im.decl == decl) return;
      im = im.next;
    }
    let tag = tr.implCount + 1;
    let entry = TraitImpl { decl: decl, tag: tag, next: null };
    let it = tr.implsTail;
    if (it == null) {
      tr.implsHead = entry;
      tr.implsTail = entry;
    } else {
      it.next = entry;
      tr.implsTail = entry;
    }
    tr.implCount = tag;
    this.hasImpls = true;
  }

  private implTagOf(tr: TraitEntry, name: String): i32 {
    let im = tr.implsHead;
    while (im != null) {
      if (im.decl.hasName(name)) return im.tag;
      im = im.next;
    }
    return 0;
  }

  // ---------------------------------------------------------------------------------------------
  // Collection
  // ---------------------------------------------------------------------------------------------

  private collectTraitsAndImpls(): void {
    this.traitsHead = null;
    this.traitsTail = null;
    this.hasImpls = false;
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Trait && d.left == null && (d.op & DECL_FLAG_CALLABLE) == 0) {
        let tm = d.firstChild;
        while (tm != null) {
          if (tm.kind == NodeKind.Fn && ((tm.op & DECL_FLAG_GETTER) != 0 || (tm.op & DECL_FLAG_SETTER) != 0)) {
            let isSet = (tm.op & DECL_FLAG_SETTER) != 0;
            let pfx: String = String.fromCString("_set_" as usize) if isSet else String.fromCString("_get_" as usize);
            if (!tm.nameView().startsWith(pfx)) {
              let nb = new ByteBuffer(tm.nameLen + 6);
              nb.writeView(pfx);
              nb.writeView(tm.nameView());
              tm.setNameView(nb.toView());
            }
          }
          tm = tm.next;
        }
        let entry = TraitEntry {
          decl: d,
          used: false,
          isExported: (d.op & DECL_FLAG_EXPORT) != 0,
          isCloseable: false,
          slotsHead: null,
          slotsTail: null,
          implsHead: null,
          implsTail: null,
          implCount: 0,
          next: null,
        };
        let tt = this.traitsTail;
        if (tt == null) {
          this.traitsHead = entry;
          this.traitsTail = entry;
        } else {
          tt.next = entry;
          this.traitsTail = entry;
        }
      }
      cur = d.next;
    }
    if (this.traitsHead == null) return;
    cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if ((d.kind == NodeKind.Struct || d.kind == NodeKind.Class) && d.left == null) {
        let t = d.typeNode;
        while (t != null) {
          if (t.kind == NodeKind.TypeNamed) {
            let tr = this.findTrait(t.nameView());
            if (tr != null) this.addImpl(tr, d);
          }
          t = t.next;
        }
      } else if (d.kind == NodeKind.Impl && d.nameLen > 0) {
        let tyNode = d.typeNode;
        if (tyNode != null) {
          let tr = this.findTrait(d.nameView());
          if (tr != null && tyNode.kind == NodeKind.TypeNamed) {
            let target = findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, tyNode.namePtr, tyNode.nameLen);
            if (target != null) this.addImpl(tr, target);
          }
        }
      }
      cur = d.next;
    }
  }

  // Trait entry a plain type node names (only traits that are used as types and have implementors).
  private activeTraitOfType(ty: AstNode?): TraitEntry? {
    if (ty == null) return null;
    if (ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return null;
    let tr = this.findTrait(ty.nameView());
    if (tr == null || !tr.used) return null;
    return tr;
  }

  // ---------------------------------------------------------------------------------------------
  // Type positions: usage scan and renaming
  // ---------------------------------------------------------------------------------------------

  private visitTypeTree(ty: AstNode?, rename: bool): void {
    let t = ty;
    while (t != null) {
      let tn = t;
      if (tn.kind == NodeKind.TypeNamed) {
        let fc = tn.firstChild;
        if (fc == null) {
          let tr = this.findTrait(tn.nameView());
          if (tr != null) {
            if (!rename) {
              tr.used = true;
            } else if (tr.used) {
              let dn = dynName(tr.decl);
              tn.namePtr = dn.data as usize;
              tn.nameLen = dn.len as i32;
            }
          }
        } else {
          this.visitTypeTree(fc, rename);
        }
        let r = tn.right;
        if (r != null) this.visitTypeTree(r, rename);
      }
      // Only the node itself, not its `next` siblings in a statement list: type chains are walked by callers.
      t = null;
    }
  }

  private walkTypePositions(node: AstNode?, rename: bool, depth: i32): void {
    let p = node;
    while (p != null && depth < 200) {
      let n = p;
      if (n.kind == NodeKind.Param || n.kind == NodeKind.Let || n.kind == NodeKind.Field || n.kind == NodeKind.GlobalLet || n.kind == NodeKind.Cast) {
        let tn = n.typeNode;
        if (tn != null) this.visitTypeTree(tn, rename);
      }
      if (n.kind == NodeKind.Fn) {
        let ex = n.extra;
        if (ex != null) this.visitTypeTree(ex, rename);
      }
      if (n.kind != NodeKind.Trait) {
        let l = n.left;
        if (l != null) this.walkTypePositions(l, rename, depth + 1);
        let r = n.right;
        if (r != null) this.walkTypePositions(r, rename, depth + 1);
        let ex = n.extra;
        if (ex != null && (n.kind == NodeKind.If || n.kind == NodeKind.Ternary || n.kind == NodeKind.For)) {
          this.walkTypePositions(ex, rename, depth + 1);
        }
        let fc = n.firstChild;
        if (fc != null) this.walkTypePositions(fc, rename, depth + 1);
      }
      p = n.next;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Generation of `T__dyn`, `T__vfn_X_<m>`, `T__vtab_X`, `T__dyn_from_X`, `T__vdisp_<m>`, `T__dyn_<m>`
  // ---------------------------------------------------------------------------------------------

  // Hoisted function implementing `method` for implementor `impl` (struct method or `extend` method), or null.
  private findImplMethod(traitDecl: AstNode, implDecl: AstNode, methodName: String): AstNode? {
    let sep1 = String.fromCString("_" as usize);
    let sep2 = String.fromCString("__" as usize);
    let structFn = concat3(implDecl.nameView(), sep1, methodName);
    let f = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, structFn.data as usize, structFn.len as i32);
    if (f != null) return f;
    let prefix = concat3(traitDecl.nameView(), sep2, implDecl.nameView());
    let full = concat3(prefix, sep2, methodName);
    return findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, full.data as usize, full.len as i32);
  }

  private substituteTypeNameInChain(head: AstNode?, targetName: String, toName: String, depth: i32): void {
    let cur = head;
    while (cur != null && depth < MAX_AST_VISIT_DEPTH) {
      this.substituteTypeNameInNode(cur, targetName, toName, depth);
      cur = cur.next;
    }
  }

  private substituteTypeNameInNode(node: AstNode?, targetName: String, toName: String, depth: i32): void {
    if (node == null || depth >= MAX_AST_VISIT_DEPTH) return;
    let k = node.kind;
    if ((k == NodeKind.TypeNamed && node.firstChild == null) || k == NodeKind.Ident) {
      if (node.hasName(targetName)) {
        node.namePtr = toName.data as usize;
        node.nameLen = toName.len as i32;
      }
    }
    this.substituteTypeNameInChain(node.typeNode, targetName, toName, depth + 1);
    this.substituteTypeNameInChain(node.throwsType, targetName, toName, depth + 1);
    this.substituteTypeNameInChain(node.left, targetName, toName, depth + 1);
    this.substituteTypeNameInChain(node.right, targetName, toName, depth + 1);
    this.substituteTypeNameInChain(node.extra, targetName, toName, depth + 1);
    this.substituteTypeNameInChain(node.firstChild, targetName, toName, depth + 1);
  }

  private synthesizeDefaultMethods(): void {
    let selfView = String.fromCString("Self" as usize);
    let sep1 = String.fromCString("_" as usize);
    let tr = this.traitsHead;
    while (tr != null) {
      let im = tr.implsHead;
      while (im != null) {
        let implDecl = im.decl;
        let implName = implDecl.nameView();
        let m = tr.decl.firstChild;
        while (m != null) {
          if (m.kind == NodeKind.Fn && m.right != null && m.left == null) {
            let existing = this.findImplMethod(tr.decl, implDecl, m.nameView());
            if (existing == null) {
              let cloned = cloneAstTree(m, 0);
              if (cloned != null) {
                cloned.next = null;
                let shortName = concat3(implName, sep1, m.nameView());
                cloned.namePtr = shortName.data as usize;
                cloned.nameLen = shortName.len as i32;
                cloned.extPtr = implDecl.namePtr;
                cloned.extLen = implDecl.nameLen;
                // Replace `Self` references with the concrete implementing type name.
                this.substituteTypeNameInChain(cloned.firstChild, selfView, implName, 0);
                this.substituteTypeNameInChain(cloned.extra, selfView, implName, 0);
                this.substituteTypeNameInChain(cloned.throwsType, selfView, implName, 0);
                this.substituteTypeNameInChain(cloned.right, selfView, implName, 0);
                // Ensure `this` parameter exists and is typed as `Impl`.
                let firstParam = cloned.firstChild;
                if (firstParam != null && isReceiverParam(firstParam)) {
                  firstParam.typeNode = makeTypeView(implName, firstParam.line, firstParam.col);
                } else if ((cloned.op & DECL_FLAG_STATIC) == 0) {
                  let tp = makeParam("this" as usize, 4, makeTypeView(implName, m.line, m.col), m.line, m.col);
                  tp.next = cloned.firstChild;
                  cloned.firstChild = tp;
                }
                appendChild(this.prog, cloned);
                monoIdxAdd(cloned);
              }
            }
          }
          m = m.next;
        }
        im = im.next;
      }
      tr = tr.next;
    }
  }

  private findImplMethodForSlot(traitDecl: AstNode, implDecl: AstNode, methodName: String, isCloseAlias: bool): AstNode? {
    let f = this.findImplMethod(traitDecl, implDecl, methodName);
    if (f != null || !isCloseAlias) return f;
    let closeName = String.fromCString("close" as usize);
    let destroyName = String.fromCString("destroy" as usize);
    if (methodName.equals(closeName)) return this.findImplMethod(traitDecl, implDecl, destroyName);
    if (methodName.equals(destroyName)) return this.findImplMethod(traitDecl, implDecl, closeName);
    return null;
  }

  private traitExtendsCloseable(tr: TraitEntry, depth: i32): bool {
    if (depth >= MAX_AST_VISIT_DEPTH) return false;
    let mustCloseName = String.fromCString("MustClose" as usize);
    let closeableName = String.fromCString("Closeable" as usize);
    let tn = tr.decl.typeNode;
    while (tn != null) {
      if (tn.kind == NodeKind.TypeNamed) {
        if (tn.hasName(mustCloseName) || tn.hasName(closeableName)) return true;
        let parent = this.findTrait(tn.nameView());
        if (parent != null && this.traitExtendsCloseable(parent, depth + 1)) return true;
      }
      tn = tn.next;
    }
    return false;
  }

  private appendSlot(tr: TraitEntry, sig: AstNode, isCloseAlias: bool): void {
    let entry = SlotEntry { sig: sig, isCloseAlias: isCloseAlias, next: null };
    let st = tr.slotsTail;
    if (st == null) {
      tr.slotsHead = entry;
      tr.slotsTail = entry;
    } else {
      st.next = entry;
      tr.slotsTail = entry;
    }
  }

  // Builds deterministic declaration-ordered vtable slots for exported interfaces.
  // If extending `MustClose`/`Closeable`, slot 0 is guaranteed to be `close` (or `destroy`).
  private buildExportedTraitSlots(): void {
    let closeName = String.fromCString("close" as usize);
    let destroyName = String.fromCString("destroy" as usize);
    let tr = this.traitsHead;
    while (tr != null) {
      if (tr.isExported) {
        tr.slotsHead = null;
        tr.slotsTail = null;
        tr.isCloseable = this.traitExtendsCloseable(tr, 0);
        let slotZeroNode: AstNode? = null;
        if (tr.isCloseable) {
          let m = tr.decl.firstChild;
          while (m != null) {
            if (m.kind == NodeKind.Fn && m.hasName(closeName)) {
              slotZeroNode = m;
              break;
            }
            m = m.next;
          }
          if (slotZeroNode == null) {
            m = tr.decl.firstChild;
            while (m != null) {
              if (m.kind == NodeKind.Fn && m.hasName(destroyName)) {
                slotZeroNode = m;
                break;
              }
              m = m.next;
            }
          }
          if (slotZeroNode == null) {
            let synth = newNode(NodeKind.Fn, tr.decl.line, tr.decl.col);
            synth.namePtr = "close" as usize;
            synth.nameLen = 5;
            appendChild(synth, makeParam("this" as usize, 4, makeTypeView(tr.decl.nameView(), tr.decl.line, tr.decl.col), tr.decl.line, tr.decl.col));
            this.appendSlot(tr, synth, true);
          } else {
            this.appendSlot(tr, slotZeroNode, true);
          }
        }
        let m = tr.decl.firstChild;
        while (m != null) {
          if (m.kind == NodeKind.Fn && m != slotZeroNode) {
            this.appendSlot(tr, m, false);
          }
          m = m.next;
        }
      }
      tr = tr.next;
    }
  }

  private emitDynClass(t: AstNode, isExported: bool): void {
    let line = t.line;
    let col = t.col;
    let dn = dynName(t);
    let cls = newNode(NodeKind.Class, line, col);
    cls.namePtr = dn.data as usize;
    cls.nameLen = dn.len as i32;
    if (isExported) cls.op = DECL_FLAG_EXPORT;
    let dataField = newNode(NodeKind.Field, line, col);
    dataField.namePtr = "data" as usize;
    dataField.nameLen = 4;
    dataField.typeNode = makeType("usize" as usize, 5, line, col);
    appendChild(cls, dataField);
    let vtableField = newNode(NodeKind.Field, line, col);
    vtableField.namePtr = "vtable" as usize;
    vtableField.nameLen = 6;
    vtableField.typeNode = makeType("usize" as usize, 5, line, col);
    appendChild(cls, vtableField);
    appendChild(this.prog, cls);
    monoIdxAdd(cls);
  }

  private emitBoxClass(t: AstNode, implDecl: AstNode): String {
    let line = t.line;
    let col = t.col;
    let bn = boxName(t, implDecl.nameView());
    let cls = newNode(NodeKind.Class, line, col);
    cls.namePtr = bn.data as usize;
    cls.nameLen = bn.len as i32;
    let valField = newNode(NodeKind.Field, line, col);
    valField.namePtr = "v" as usize;
    valField.nameLen = 1;
    valField.typeNode = makeTypeView(implDecl.nameView(), line, col);
    appendChild(cls, valField);
    appendChild(this.prog, cls);
    monoIdxAdd(cls);
    return bn;
  }

  private emitThunk(t: AstNode, implDecl: AstNode, sig: AstNode, isExported: bool, isCloseAlias: bool): String {
    let line = sig.line;
    let col = sig.col;
    let name = vfnName(t, implDecl.nameView(), sig.nameView());
    let fn = newNode(NodeKind.Fn, line, col);
    fn.namePtr = name.data as usize;
    fn.nameLen = name.len as i32;
    if (isExported) fn.op = DECL_FLAG_EXPORT;
    appendChild(fn, makeParam("__data" as usize, 6, makeType("usize" as usize, 5, line, col), line, col));
    let p = sig.firstChild;
    if (p != null && isReceiverParam(p)) p = p.next;
    while (p != null) {
      appendChild(fn, makeParam(p.namePtr, p.nameLen, cloneType(p.typeNode), line, col));
      p = p.next;
    }
    let sigExtra = sig.extra;
    fn.extra = cloneType(sigExtra);
    let isVoid = sigExtra == null || sigExtra.hasName(String.fromCString("void" as usize));
    if (isVoid) fn.extra = null;
    let blk = makeBlock(line, col);
    let implFn = this.findImplMethodForSlot(t, implDecl, sig.nameView(), isCloseAlias);
    if (implFn != null) {
      let call = makeImplCall(implFn, implDecl, sig, line, col);
      if (isVoid) {
        let es = newNode(NodeKind.ExprStmt, line, col);
        es.left = call;
        appendChild(blk, es);
      } else {
        let ret = newNode(NodeKind.Return, line, col);
        ret.left = call;
        appendChild(blk, ret);
      }
    } else if (!isVoid) {
      let ret = newNode(NodeKind.Return, line, col);
      ret.left = makeCall(makeIdent("__trap" as usize, 6, line, col), line, col);
      appendChild(blk, ret);
    }
    fn.right = blk;
    appendChild(this.prog, fn);
    monoIdxAdd(fn);
    return name;
  }

  private emitVtabFn(tr: TraitEntry, implDecl: AstNode): String {
    let t = tr.decl;
    let line = t.line;
    let col = t.col;
    let name = vtabName(t, implDecl.nameView());
    let fn = newNode(NodeKind.Fn, line, col);
    fn.namePtr = name.data as usize;
    fn.nameLen = name.len as i32;
    if (tr.isExported) fn.op = DECL_FLAG_EXPORT;
    let mCount = 0;
    let firstParamName: String = String.new(0, 0);
    if (tr.isExported) {
      let sl = tr.slotsHead;
      while (sl != null) {
        let pName = concat3(String.fromCString("f" as usize), String.fromCString("_" as usize), sl.sig.nameView());
        if (mCount == 0) firstParamName = pName;
        appendChild(fn, makeParam(pName.data as usize, pName.len as i32, makeType("usize" as usize, 5, line, col), line, col));
        mCount += 1;
        sl = sl.next;
      }
    } else {
      let m = t.firstChild;
      while (m != null) {
        if (m.kind == NodeKind.Fn) {
          let pName = concat3(String.fromCString("f" as usize), String.fromCString("_" as usize), m.nameView());
          if (mCount == 0) firstParamName = pName;
          appendChild(fn, makeParam(pName.data as usize, pName.len as i32, makeType("usize" as usize, 5, line, col), line, col));
          mCount += 1;
        }
        m = m.next;
      }
    }
    fn.extra = makeType("usize" as usize, 5, line, col);
    let ret = newNode(NodeKind.Return, line, col);
    if (mCount > 0) ret.left = makeIdentView(firstParamName, line, col);
    else ret.left = makeInt(0, line, col);
    let blk = makeBlock(line, col);
    appendChild(blk, ret);
    fn.right = blk;
    appendChild(this.prog, fn);
    monoIdxAdd(fn);
    return name;
  }

  private emitFromFn(tr: TraitEntry, implDecl: AstNode): void {
    let t = tr.decl;
    let line = t.line;
    let col = t.col;
    let dn = dynName(t);
    let fnName = fromName(t, implDecl.nameView());
    let vtName = this.emitVtabFn(tr, implDecl);
    let fn = newNode(NodeKind.Fn, line, col);
    fn.namePtr = fnName.data as usize;
    fn.nameLen = fnName.len as i32;
    if (tr.isExported) fn.op = DECL_FLAG_EXPORT;
    appendChild(fn, makeParam("v" as usize, 1, makeTypeView(implDecl.nameView(), line, col), line, col));
    fn.extra = makeTypeView(dn, line, col);
    let rec = newNode(NodeKind.RecordLit, line, col);
    rec.left = makeIdentView(dn, line, col);
    let dataProp = newNode(NodeKind.Prop, line, col);
    dataProp.namePtr = "data" as usize;
    dataProp.nameLen = 4;
    let cast = newNode(NodeKind.Cast, line, col);
    if (isValueStructDecl(implDecl)) {
      // Heap-box value structs so the interface value never holds a dangling shadow-stack pointer.
      let bn = this.emitBoxClass(t, implDecl);
      let boxLit = newNode(NodeKind.RecordLit, line, col);
      boxLit.left = makeIdentView(bn, line, col);
      let vProp = newNode(NodeKind.Prop, line, col);
      vProp.namePtr = "v" as usize;
      vProp.nameLen = 1;
      vProp.right = makeIdent("v" as usize, 1, line, col);
      appendChild(boxLit, vProp);
      cast.left = boxLit;
    } else {
      cast.left = makeIdent("v" as usize, 1, line, col);
    }
    cast.typeNode = makeType("usize" as usize, 5, line, col);
    dataProp.right = cast;
    appendChild(rec, dataProp);
    let vtabCall = makeCall(makeIdentView(vtName, line, col), line, col);
    if (tr.isExported) {
      let sl = tr.slotsHead;
      while (sl != null) {
        let thunkName = this.emitThunk(t, implDecl, sl.sig, true, sl.isCloseAlias);
        let fa = makeCall(makeIdent("fnAddr" as usize, 6, line, col), line, col);
        appendChild(fa, makeIdentView(thunkName, line, col));
        appendChild(vtabCall, fa);
        sl = sl.next;
      }
    } else {
      let m = t.firstChild;
      while (m != null) {
        if (m.kind == NodeKind.Fn) {
          let thunkName = this.emitThunk(t, implDecl, m, false, false);
          let fa = makeCall(makeIdent("fnAddr" as usize, 6, line, col), line, col);
          appendChild(fa, makeIdentView(thunkName, line, col));
          appendChild(vtabCall, fa);
        }
        m = m.next;
      }
    }
    let vtabProp = newNode(NodeKind.Prop, line, col);
    vtabProp.namePtr = "vtable" as usize;
    vtabProp.nameLen = 6;
    vtabProp.right = vtabCall;
    appendChild(rec, vtabProp);
    let ret = newNode(NodeKind.Return, line, col);
    ret.left = rec;
    let blk = makeBlock(line, col);
    appendChild(blk, ret);
    fn.right = blk;
    appendChild(this.prog, fn);
    monoIdxAdd(fn);
  }

  private emitVdispFn(tr: TraitEntry, sig: AstNode): String {
    let t = tr.decl;
    let line = sig.line;
    let col = sig.col;
    let name = vdispName(t, sig.nameView());
    let fn = newNode(NodeKind.Fn, line, col);
    fn.namePtr = name.data as usize;
    fn.nameLen = name.len as i32;
    if (tr.isExported) fn.op = DECL_FLAG_EXPORT;
    appendChild(fn, makeParam("__fp" as usize, 4, makeType("i32" as usize, 3, line, col), line, col));
    appendChild(fn, makeParam("__data" as usize, 6, makeType("usize" as usize, 5, line, col), line, col));
    let p = sig.firstChild;
    if (p != null && isReceiverParam(p)) p = p.next;
    while (p != null) {
      appendChild(fn, makeParam(p.namePtr, p.nameLen, cloneType(p.typeNode), line, col));
      p = p.next;
    }
    let sigExtra = sig.extra;
    fn.extra = cloneType(sigExtra);
    let isVoid = sigExtra == null || sigExtra.hasName(String.fromCString("void" as usize));
    if (isVoid) fn.extra = null;
    let blk = makeBlock(line, col);
    if (!isVoid) {
      let ret = newNode(NodeKind.Return, line, col);
      ret.left = makeCall(makeIdent("__trap" as usize, 6, line, col), line, col);
      appendChild(blk, ret);
    }
    fn.right = blk;
    appendChild(this.prog, fn);
    monoIdxAdd(fn);
    return name;
  }

  private emitDispatcher(tr: TraitEntry, sig: AstNode, slotIdx: i32): void {
    let t = tr.decl;
    let line = sig.line;
    let col = sig.col;
    let dn = dynName(t);
    let name = dispatchName(t, sig.nameView());
    let fn = newNode(NodeKind.Fn, line, col);
    fn.namePtr = name.data as usize;
    fn.nameLen = name.len as i32;
    if (tr.isExported) fn.op = DECL_FLAG_EXPORT;
    let ann = sig.typeNode;
    let consumesName = String.fromCString("consumes" as usize);
    let closesName = String.fromCString("closes" as usize);
    while (ann != null) {
      if (ann.kind == NodeKind.Annotation && (ann.hasName(consumesName) || ann.hasName(closesName))) {
        let copy = newNode(NodeKind.Annotation, ann.line, ann.col);
        copy.namePtr = ann.namePtr;
        copy.nameLen = ann.nameLen;
        copy.next = fn.typeNode;
        fn.typeNode = copy;
        break;
      }
      ann = ann.next;
    }
    appendChild(fn, makeParam("self" as usize, 4, makeTypeView(dn, line, col), line, col));
    let p = sig.firstChild;
    if (p != null && isReceiverParam(p)) p = p.next;
    while (p != null) {
      appendChild(fn, makeParam(p.namePtr, p.nameLen, cloneType(p.typeNode), line, col));
      p = p.next;
    }
    let sigExtra = sig.extra;
    fn.extra = cloneType(sigExtra);
    let isVoid = sigExtra == null || sigExtra.hasName(String.fromCString("void" as usize));
    if (isVoid) fn.extra = null;
    let blk = makeBlock(line, col);
    if (tr.implCount == 0 && !tr.isExported) {
      if (!isVoid) {
        let ret = newNode(NodeKind.Return, line, col);
        ret.left = makeCall(makeIdent("__trap" as usize, 6, line, col), line, col);
        appendChild(blk, ret);
      }
      fn.right = blk;
      appendChild(this.prog, fn);
      monoIdxAdd(fn);
      return;
    }
    let vdName = this.emitVdispFn(tr, sig);
    // Call `T__vdisp_m(load<i32>(self.vtable + slotIdx * 4), self.data, args...)` -> lowered to `call_indirect`.
    let loadCall = makeCall(makeIdent("load" as usize, 4, line, col), line, col);
    loadCall.extra = makeType("i32" as usize, 3, line, col);
    let vtAddrExpr: AstNode = makeMember(makeIdent("self" as usize, 4, line, col), "vtable" as usize, 6, line, col);
    if (slotIdx > 0) {
      let addNode = newNode(NodeKind.Binary, line, col);
      addNode.op = TK_PLUS;
      addNode.left = vtAddrExpr;
      addNode.right = makeInt(slotIdx * 4, line, col);
      vtAddrExpr = addNode;
    }
    appendChild(loadCall, vtAddrExpr);
    let vdCall = makeCall(makeIdentView(vdName, line, col), line, col);
    appendChild(vdCall, loadCall);
    appendChild(vdCall, makeMember(makeIdent("self" as usize, 4, line, col), "data" as usize, 4, line, col));
    p = sig.firstChild;
    if (p != null && isReceiverParam(p)) p = p.next;
    while (p != null) {
      appendChild(vdCall, makeIdentView(p.nameView(), line, col));
      p = p.next;
    }
    if (isVoid) {
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = vdCall;
      appendChild(blk, es);
    } else {
      let ret = newNode(NodeKind.Return, line, col);
      ret.left = vdCall;
      appendChild(blk, ret);
    }
    fn.right = blk;
    appendChild(this.prog, fn);
    monoIdxAdd(fn);
  }

  private generate(): void {
    let tr = this.traitsHead;
    while (tr != null) {
      if (tr.used) {
        let t = tr.decl;
        this.emitDynClass(t, tr.isExported);
        let im = tr.implsHead;
        while (im != null) {
          this.emitFromFn(tr, im.decl);
          im = im.next;
        }
        let slotIdx = 0;
        if (tr.isExported) {
          let sl = tr.slotsHead;
          while (sl != null) {
            this.emitDispatcher(tr, sl.sig, slotIdx);
            slotIdx += 1;
            sl = sl.next;
          }
        } else {
          let m = t.firstChild;
          while (m != null) {
            if (m.kind == NodeKind.Fn) {
              this.emitDispatcher(tr, m, slotIdx);
              slotIdx += 1;
            }
            m = m.next;
          }
        }
      }
      tr = tr.next;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Rewriting of conversions and method calls
  // ---------------------------------------------------------------------------------------------

  // Wraps `expr` in `T__dyn_from_X(...)` when `expectedTy` names an active trait and the expression has an
  // implementing type `X`. Returns the (possibly new) expression; `next` is preserved.
  private convertTo(curFn: AstNode, expr: AstNode, expectedTy: AstNode?): AstNode {
    let tr = this.activeTraitOfType(expectedTy);
    if (tr == null) return expr;
    let actual = inferExprTypeNodeRef(this.prog, curFn, expr, 0);
    if (actual == null) return expr;
    if (actual.kind != NodeKind.TypeNamed || actual.firstChild != null) return expr;
    let atName = actual.nameView();
    if (this.implTagOf(tr, atName) == 0) return expr;
    let next = expr.next;
    expr.next = null;
    let fname = fromName(tr.decl, atName);
    let call = makeCall(makeIdentView(fname, expr.line, expr.col), expr.line, expr.col);
    appendChild(call, expr);
    call.next = next;
    return call;
  }

  // Converts each argument of `call` to the matching parameter type (skipping a leading receiver parameter).
  private convertArgs(curFn: AstNode, call: AstNode, paramHead: AstNode?, skipReceiver: bool): void {
    let p = paramHead;
    if (skipReceiver && p != null && isReceiverParam(p)) p = p.next;
    let prev: AstNode? = null;
    let cur = call.firstChild;
    while (cur != null && p != null) {
      let next = cur.next;
      let repl = this.convertTo(curFn, cur, p.typeNode);
      if (repl != cur) {
        if (prev == null) call.firstChild = repl;
        else prev.next = repl;
      }
      prev = repl;
      cur = next;
      p = p.next;
    }
  }

  private findSignature(tr: TraitEntry, methodName: String): AstNode? {
    if (tr.isExported && tr.slotsHead != null) {
      let sl: SlotEntry? = tr.slotsHead;
      while (sl != null) {
        if (sl.sig.hasName(methodName)) return sl.sig;
        sl = sl.next;
      }
    }
    let m = tr.decl.firstChild;
    while (m != null) {
      if (m.kind == NodeKind.Fn && m.hasName(methodName)) return m;
      m = m.next;
    }
    return null;
  }

  private pushLocalImpl(name: String, tr: TraitEntry?, implDecl: AstNode?, depth: i32): void {
    if (name.len <= 0) return;
    if (tr == null && this.localImpls == null) return;
    let node = this.freeLocalImpls;
    if (node != null) {
      this.freeLocalImpls = node.next;
      node.name = name;
      node.tr = tr;
      node.implDecl = implDecl;
      node.depth = depth;
      node.next = this.localImpls;
      this.localImpls = node;
      return;
    }
    this.localImpls = LocalImplEntry {
      name: name,
      tr: tr,
      implDecl: implDecl,
      depth: depth,
      next: this.localImpls,
    };
  }

  private popLocalImplsAt(depth: i32): void {
    while (this.localImpls != null) {
      let top = this.localImpls;
      if (top == null || top.depth < depth) break;
      this.localImpls = top.next;
      top.tr = null;
      top.implDecl = null;
      top.next = this.freeLocalImpls;
      this.freeLocalImpls = top;
    }
  }

  private findLocalImpl(name: String, tr: TraitEntry): AstNode? {
    let cur = this.localImpls;
    while (cur != null) {
      if (cur.name.equals(name)) {
        if (cur.tr == tr) return cur.implDecl;
        return null;
      }
      cur = cur.next;
    }
    return null;
  }

  private setLocalImpl(name: String, tr: TraitEntry?, implDecl: AstNode?): void {
    let cur = this.localImpls;
    while (cur != null) {
      if (cur.name.equals(name)) {
        if (cur.tr == tr) cur.implDecl = implDecl;
        else cur.implDecl = null;
        return;
      }
      cur = cur.next;
    }
  }

  private invalidateLocalImpl(name: String): void {
    let cur = this.localImpls;
    while (cur != null) {
      if (cur.name.equals(name)) {
        cur.implDecl = null;
        return;
      }
      cur = cur.next;
    }
  }

  private saveLocalImpls(): SavedLocalImpl? {
    let head: SavedLocalImpl? = null;
    let cur = this.localImpls;
    while (cur != null) {
      let node = this.freeSavedImpls;
      if (node != null) {
        this.freeSavedImpls = node.next;
        node.entry = cur;
        node.implDecl = cur.implDecl;
        node.next = head;
        head = node;
      } else {
        head = SavedLocalImpl { entry: cur, implDecl: cur.implDecl, next: head };
      }
      cur = cur.next;
    }
    return head;
  }

  private restoreLocalImpls(saved: SavedLocalImpl?): void {
    let cur = saved;
    while (cur != null) {
      cur.entry.implDecl = cur.implDecl;
      cur = cur.next;
    }
  }

  private releaseSavedImpls(saved: SavedLocalImpl?): void {
    let cur = saved;
    while (cur != null) {
      let nxt = cur.next;
      cur.implDecl = null;
      cur.next = this.freeSavedImpls;
      this.freeSavedImpls = cur;
      cur = nxt;
    }
  }

  private hasLabelInNode(node: AstNode?, depth: i32): bool {
    if (node == null || depth >= MAX_AST_VISIT_DEPTH) return false;
    let k = node.kind;
    if (k == NodeKind.Label) return true;
    if (nodeHasExprLeftChild(k) && this.hasLabelInNode(node.left, depth + 1)) return true;
    if (nodeHasExprRightChild(k) && this.hasLabelInNode(node.right, depth + 1)) return true;
    if (nodeHasExprExtraChild(k) && this.hasLabelInNode(node.extra, depth + 1)) return true;
    if (nodeHasFirstChildList(k)) {
      let ch = node.firstChild;
      while (ch != null) {
        if (this.hasLabelInNode(ch, depth + 1)) return true;
        ch = ch.next;
      }
    }
    return false;
  }

  private invalidateAssignedIn(node: AstNode?, depth: i32): void {
    if (node == null || depth >= MAX_AST_VISIT_DEPTH) return;
    let k = node.kind;
    if (k == NodeKind.Assign) {
      let lhs = node.left;
      if (lhs != null && lhs.kind == NodeKind.Ident) {
        this.invalidateLocalImpl(lhs.nameView());
      }
    } else if (k == NodeKind.Unary && node.op == TK_AMP) {
      let operand = node.left;
      if (operand != null && operand.kind == NodeKind.Ident) {
        this.invalidateLocalImpl(operand.nameView());
      }
    }
    if (nodeHasExprLeftChild(k) && node.left != null) this.invalidateAssignedIn(node.left, depth + 1);
    if (nodeHasExprRightChild(k) && node.right != null) this.invalidateAssignedIn(node.right, depth + 1);
    if (nodeHasExprExtraChild(k) && node.extra != null) this.invalidateAssignedIn(node.extra, depth + 1);
    if (nodeHasFirstChildList(k)) {
      let ch = node.firstChild;
      while (ch != null) {
        this.invalidateAssignedIn(ch, depth + 1);
        ch = ch.next;
      }
    }
  }

  private knownImplOfExpr(curFn: AstNode, tr: TraitEntry, expr: AstNode): AstNode? {
    if (expr.kind == NodeKind.Ident) {
      let prop = this.findLocalImpl(expr.nameView(), tr);
      if (prop != null) return prop;
    }
    let actual = inferExprTypeNodeRef(this.prog, curFn, expr, 0);
    if (actual == null) return null;
    if (actual.kind != NodeKind.TypeNamed || actual.firstChild != null) return null;
    let atName = actual.nameView();
    let im = tr.implsHead;
    while (im != null) {
      if (im.decl.hasName(atName)) return im.decl;
      im = im.next;
    }
    return null;
  }

  private rewriteCall(curFn: AstNode, n: AstNode): void {
    let callee = n.left;
    if (callee == null) return;
    if (callee.kind == NodeKind.Ident) {
      let f = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, callee.namePtr, callee.nameLen);
      if (f != null) this.convertArgs(curFn, n, f.firstChild, false);
      return;
    }
    let calleeLeft = callee.left;
    if (callee.kind != NodeKind.Member || calleeLeft == null) return;
    let baseTy = inferExprTypeNodeRef(this.prog, curFn, calleeLeft, 0);
    let sep1 = String.fromCString("_" as usize);
    if (baseTy == null && calleeLeft.kind == NodeKind.Ident) {
      // `Type.method(...)`: the base names a type, not a value.
      if (findConcreteDecl(this.prog, NodeKind.Struct, NodeKind.Class, calleeLeft.namePtr, calleeLeft.nameLen) != null) {
        let sf = findConcreteMethodDecl(this.prog, calleeLeft.nameView(), callee.nameView());
        if (sf != null) this.convertArgs(curFn, n, sf.firstChild, false);
      }
      return;
    }
    if (baseTy == null) return;
    let bt = baseTy;
    if (bt.kind != NodeKind.TypeNamed || bt.firstChild != null) return;
    let tr = this.findTrait(bt.nameView());
    if (tr != null && tr.used) {
      let sig = this.findSignature(tr, callee.nameView());
      if (sig == null) return;
      this.convertArgs(curFn, n, sig.firstChild, true);
      if (calleeLeft.kind == NodeKind.Ident && !tr.isExported) {
        let knownImpl = this.findLocalImpl(calleeLeft.nameView(), tr);
        if (knownImpl != null) {
          let implFn = this.findImplMethod(tr.decl, knownImpl, callee.nameView());
          if (implFn != null) {
            let firstParam = implFn.firstChild;
            if (firstParam != null && isReceiverParam(firstParam)) {
              let dataMember = makeMember(calleeLeft, "data" as usize, 4, callee.line, callee.col);
              let castNode = newNode(NodeKind.Cast, callee.line, callee.col);
              castNode.left = dataMember;
              castNode.typeNode = makeTypeView(knownImpl.nameView(), callee.line, callee.col);
              castNode.next = n.firstChild;
              n.firstChild = castNode;
            }
            n.left = makeIdentView(implFn.nameView(), callee.line, callee.col);
            this.devirtCount += 1;
            return;
          }
        }
      }
      let dname = dispatchName(tr.decl, callee.nameView());
      calleeLeft.next = n.firstChild;
      n.firstChild = calleeLeft;
      n.left = makeIdentView(dname, callee.line, callee.col);
      return;
    }
    // Method of a concrete type: convert arguments to the declared parameter types.
    let full = concat3(bt.nameView(), sep1, callee.nameView());
    let mf = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, full.data as usize, full.len as i32);
    if (mf != null) this.convertArgs(curFn, n, mf.firstChild, true);
  }

  private walkExprs(curFn: AstNode, node: AstNode?, depth: i32): void {
    let p = node;
    while (p != null && depth < 200) {
      let n = p;
      let k = n.kind;
      if (k == NodeKind.Block) {
        this.scopeDepth += 1;
        if (this.hasLabelInNode(n, 0)) {
          this.invalidateAssignedIn(n, 0);
        }
        this.walkExprs(curFn, n.firstChild, depth + 1);
        this.popLocalImplsAt(this.scopeDepth);
        this.scopeDepth -= 1;
        p = n.next;
        continue;
      }
      if (k == NodeKind.Lambda) {
        this.invalidateAssignedIn(n.right, 0);
        this.scopeDepth += 1;
        let lp = n.firstChild;
        while (lp != null) {
          if (lp.kind == NodeKind.Param) this.pushLocalImpl(lp.nameView(), null, null, this.scopeDepth);
          lp = lp.next;
        }
        this.walkExprs(curFn, n.right, depth + 1);
        this.popLocalImplsAt(this.scopeDepth);
        this.scopeDepth -= 1;
        p = n.next;
        continue;
      }
      if (k == NodeKind.While || k == NodeKind.ForIn) {
        this.invalidateAssignedIn(n, 0);
        if (n.left != null) this.walkExprs(curFn, n.left, depth + 1);
        if (n.right != null) this.walkExprs(curFn, n.right, depth + 1);
        if (n.firstChild != null) this.walkExprs(curFn, n.firstChild, depth + 1);
        p = n.next;
        continue;
      }
      if (k == NodeKind.For) {
        this.scopeDepth += 1;
        if (n.extra != null) this.walkExprs(curFn, n.extra, depth + 1);
        this.invalidateAssignedIn(n.left, 0);
        this.invalidateAssignedIn(n.right, 0);
        this.invalidateAssignedIn(n.firstChild, 0);
        if (n.left != null) this.walkExprs(curFn, n.left, depth + 1);
        if (n.right != null) this.walkExprs(curFn, n.right, depth + 1);
        if (n.firstChild != null) this.walkExprs(curFn, n.firstChild, depth + 1);
        this.popLocalImplsAt(this.scopeDepth);
        this.scopeDepth -= 1;
        p = n.next;
        continue;
      }
      if (k == NodeKind.If || k == NodeKind.Ternary) {
        if (n.left != null) this.walkExprs(curFn, n.left, depth + 1);
        let saved = this.saveLocalImpls();
        if (n.right != null) this.walkExprs(curFn, n.right, depth + 1);
        this.restoreLocalImpls(saved);
        if (n.extra != null) this.walkExprs(curFn, n.extra, depth + 1);
        this.restoreLocalImpls(saved);
        this.releaseSavedImpls(saved);
        this.invalidateAssignedIn(n.right, 0);
        this.invalidateAssignedIn(n.extra, 0);
        p = n.next;
        continue;
      }
      if (k == NodeKind.Match) {
        if (n.left != null) this.walkExprs(curFn, n.left, depth + 1);
        let saved = this.saveLocalImpls();
        let ch = n.firstChild;
        while (ch != null) {
          this.restoreLocalImpls(saved);
          let nextCh = ch.next;
          ch.next = null;
          this.walkExprs(curFn, ch, depth + 1);
          ch.next = nextCh;
          ch = nextCh;
        }
        this.restoreLocalImpls(saved);
        this.releaseSavedImpls(saved);
        this.invalidateAssignedIn(n.firstChild, 0);
        p = n.next;
        continue;
      }
      if (k == NodeKind.Try) {
        let saved = this.saveLocalImpls();
        if (n.left != null) this.walkExprs(curFn, n.left, depth + 1);
        this.restoreLocalImpls(saved);
        this.invalidateAssignedIn(n.left, 0);
        if (n.right != null) this.walkExprs(curFn, n.right, depth + 1);
        if (n.extra != null) this.walkExprs(curFn, n.extra, depth + 1);
        this.restoreLocalImpls(saved);
        this.releaseSavedImpls(saved);
        this.invalidateAssignedIn(n.left, 0);
        this.invalidateAssignedIn(n.right, 0);
        this.invalidateAssignedIn(n.extra, 0);
        p = n.next;
        continue;
      }
      if (k == NodeKind.Binary && (n.op == TK_ANDAND || n.op == TK_OROR)) {
        if (n.left != null) this.walkExprs(curFn, n.left, depth + 1);
        let saved = this.saveLocalImpls();
        if (n.right != null) this.walkExprs(curFn, n.right, depth + 1);
        this.restoreLocalImpls(saved);
        this.releaseSavedImpls(saved);
        this.invalidateAssignedIn(n.right, 0);
        p = n.next;
        continue;
      }
      let l = n.left;
      if (l != null) this.walkExprs(curFn, l, depth + 1);
      let r = n.right;
      if (r != null) this.walkExprs(curFn, r, depth + 1);
      let ex = n.extra;
      if (ex != null && (k == NodeKind.Slice || k == NodeKind.Comp || k == NodeKind.Prop)) {
        this.walkExprs(curFn, ex, depth + 1);
      }
      let fc = n.firstChild;
      if (fc != null) this.walkExprs(curFn, fc, depth + 1);
      if (k == NodeKind.Let) {
        let nt = n.typeNode;
        let nr = n.right;
        let tr: TraitEntry? = null;
        let knownImpl: AstNode? = null;
        if (nt != null && nr != null) {
          tr = this.activeTraitOfType(nt);
          if (tr != null) knownImpl = this.knownImplOfExpr(curFn, tr, nr);
          n.right = this.convertTo(curFn, nr, nt);
        }
        this.pushLocalImpl(n.nameView(), tr, knownImpl, this.scopeDepth);
      } else if (k == NodeKind.Return) {
        let nl = n.left;
        if (nl != null) n.left = this.convertTo(curFn, nl, curFn.extra);
      } else if (k == NodeKind.Assign) {
        let nl = n.left;
        let nr = n.right;
        if (n.op == TK_EQ && nl != null && nr != null) {
          let lhsTy = inferExprTypeNodeRef(this.prog, curFn, nl, 0);
          let tr = this.activeTraitOfType(lhsTy);
          let newImpl: AstNode? = this.knownImplOfExpr(curFn, tr, nr) if (tr != null && nl.kind == NodeKind.Ident) else null;
          n.right = this.convertTo(curFn, nr, lhsTy);
          if (nl.kind == NodeKind.Ident) {
            this.setLocalImpl(nl.nameView(), tr, newImpl);
          }
        } else if (nl != null && nl.kind == NodeKind.Ident) {
          this.invalidateLocalImpl(nl.nameView());
        }
      } else if (k == NodeKind.Unary && n.op == TK_AMP) {
        let operand = n.left;
        if (operand != null && operand.kind == NodeKind.Ident) {
          this.invalidateLocalImpl(operand.nameView());
        }
      } else if (k == NodeKind.RecordLit) {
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
                  let fnode = f;
                  if (fnode.kind == NodeKind.Field && fnode.hasName(pnName)) {
                    pn.right = this.convertTo(curFn, pr, fnode.typeNode);
                  }
                  f = fnode.next;
                }
              }
              prop = pn.next;
            }
          }
        }
      } else if (k == NodeKind.Call) {
        this.rewriteCall(curFn, n);
      }
      p = n.next;
    }
  }

  public run(): void {
    this.collectTraitsAndImpls();
    if (this.traitsHead == null) return;
    // Synthesize any omitted interface default methods before checking dynamic usage so both
    // direct `implVal.m()` and dynamic `dynIface.m()` calls resolve to the synthesized function.
    if (this.hasImpls) {
      this.synthesizeDefaultMethods();
    }
    this.buildExportedTraitSlots();
    this.walkTypePositions(this.prog.firstChild, false, 0);
    let anyUsed = false;
    let tr: TraitEntry? = this.traitsHead;
    while (tr != null) {
      if (tr.used) {
        anyUsed = true;
        break;
      }
      tr = tr.next;
    }
    if (!anyUsed) return;
    // Rewrite bodies first (types are still the original names), using a snapshot of the existing functions.
    let fnsHead: InterfaceFnSnap? = null;
    let fnsTail: InterfaceFnSnap? = null;
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn && d.right != null) {
        let entry = InterfaceFnSnap { node: d, next: null };
        if (fnsTail == null) {
          fnsHead = entry;
          fnsTail = entry;
        } else {
          fnsTail.next = entry;
          fnsTail = entry;
        }
      }
      cur = d.next;
    }
    let fnItem = fnsHead;
    while (fnItem != null) {
      let fnNode = fnItem.node;
      this.scopeDepth += 1;
      let fp = fnNode.firstChild;
      while (fp != null) {
        if (fp.kind == NodeKind.Param) this.pushLocalImpl(fp.nameView(), null, null, this.scopeDepth);
        fp = fp.next;
      }
      this.walkExprs(fnNode, fnNode.right, 0);
      this.popLocalImplsAt(this.scopeDepth);
      this.scopeDepth -= 1;
      fnItem = fnItem.next;
    }
    this.generate();
    this.walkTypePositions(this.prog.firstChild, true, 0);
  }
}

export function lowerInterfaceValues(prog: AstNode): void {
  monoIdxBuild(prog);
  let pass = new InterfacePass(prog);
  pass.run();
  monoIdxClear();
}
