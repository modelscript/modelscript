// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time static reactive dependency graph lowering for `signal`, `derived`, and `effect`.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind, makeIdent, makeInt, makeLet, newNode } from "../ir/ast";
import { cloneAstTree, copyAstNodeScalars } from "../ir/clone";
import { diagErrorAtFileId } from "../diag";
import { TK_ANDAND, TK_EQ, TK_OROR } from "../parse/tokens";

const BIND_SHADOW: i32 = 0;
const BIND_SIGNAL: i32 = 1;
const BIND_DERIVED: i32 = 2;
const MAX_PROP_DEPTH: i32 = 32;

class ReactiveDep {
  sigId: i32;
  next: ReactiveDep?;
}

class ReactiveName {
  namePtr: usize;
  nameLen: i32;
  next: ReactiveName?;
}

class ReactiveSignal {
  id: i32;
  namePtr: usize;
  nameLen: i32;
  next: ReactiveSignal?;
}

class ReactiveDerived {
  namePtr: usize;
  nameLen: i32;
  displayPtr: usize;
  displayLen: i32;
  expr: AstNode?;
  deps: ReactiveDep?;
  refs: ReactiveName?;
  next: ReactiveDerived?;
}

class ReactiveEffect {
  id: i32;
  body: AstNode?;
  deps: ReactiveDep?;
  refs: ReactiveName?;
  next: ReactiveEffect?;
}

class ReactiveBinding {
  kind: i32;
  namePtr: usize;
  nameLen: i32;
  sig: ReactiveSignal?;
  der: ReactiveDerived?;
  next: ReactiveBinding?;
}

class AstList {
  head: AstNode?;
  tail: AstNode?;

  constructor() {
    this.head = null;
    this.tail = null;
  }

  append(node: AstNode): void {
    node.next = null;
    let t = this.tail;
    if (t == null) this.head = node;
    else t.next = node;
    this.tail = node;
  }
}

class ReactiveState {
  nextSigId: i32;
  nextEffId: i32;
  nextTempId: i32;
  nextRenameId: i32;

  constructor() {
    this.nextSigId = 1;
    this.nextEffId = 1;
    this.nextTempId = 0;
    this.nextRenameId = 0;
  }
}

function namesEqual(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  return aLen == bLen && bytesSliceEqual(aPtr, aLen, bPtr, bLen);
}

function isWildcardName(namePtr: usize, nameLen: i32): bool {
  unsafe { return nameLen == 1 && ((namePtr as u8*)[0] as i32) == 95; }
}

function addDepUnique(head: ReactiveDep?, sigId: i32): ReactiveDep {
  if (head != null) {
    let cur: ReactiveDep? = head;
    while (cur != null) {
      if (cur.sigId == sigId) return head;
      cur = cur.next;
    }
  }
  return ReactiveDep { sigId: sigId, next: head };
}

function mergeDeps(dst: ReactiveDep?, src: ReactiveDep?): ReactiveDep? {
  let out = dst;
  let cur = src;
  while (cur != null) {
    out = addDepUnique(out, cur.sigId);
    cur = cur.next;
  }
  return out;
}

function depsContains(deps: ReactiveDep?, sigId: i32): bool {
  let cur = deps;
  while (cur != null) {
    if (cur.sigId == sigId) return true;
    cur = cur.next;
  }
  return false;
}

function depsOverlap(a: ReactiveDep?, b: ReactiveDep?): bool {
  let cur = a;
  while (cur != null) {
    if (depsContains(b, cur.sigId)) return true;
    cur = cur.next;
  }
  return false;
}

function subtractDeps(written: ReactiveDep?, exclude: ReactiveDep?): ReactiveDep? {
  if (written == null) return null;
  if (exclude == null) return written;
  let out: ReactiveDep? = null;
  let cur: ReactiveDep? = written;
  while (cur != null) {
    if (!depsContains(exclude, cur.sigId)) {
      out = addDepUnique(out, cur.sigId);
    }
    cur = cur.next;
  }
  return out;
}

function namesContains(list: ReactiveName?, namePtr: usize, nameLen: i32): bool {
  let cur = list;
  while (cur != null) {
    if (namesEqual(cur.namePtr, cur.nameLen, namePtr, nameLen)) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function addNameUnique(head: ReactiveName?, namePtr: usize, nameLen: i32): ReactiveName? {
  if (nameLen <= 0 || isWildcardName(namePtr, nameLen)) return head;
  if (namesContains(head, namePtr, nameLen)) return head;
  return ReactiveName { namePtr: namePtr, nameLen: nameLen, next: head };
}

function pushShadow(shadow: ReactiveName?, namePtr: usize, nameLen: i32): ReactiveName? {
  if (nameLen <= 0 || isWildcardName(namePtr, nameLen)) return shadow;
  return ReactiveName { namePtr: namePtr, nameLen: nameLen, next: shadow };
}

function pushLetBindingsToShadow(decl: AstNode, shadow: ReactiveName?): ReactiveName? {
  let out = shadow;
  if (decl.kind == NodeKind.Let && (decl.op == 1 || decl.op == 2) && decl.firstChild != null) {
    let c: AstNode? = decl.firstChild;
    while (c != null) {
      out = pushShadow(out, c.namePtr, c.nameLen);
      c = c.next;
    }
    return out;
  }
  return pushShadow(out, decl.namePtr, decl.nameLen);
}

function pushForInBindingsToShadow(stmt: AstNode, shadow: ReactiveName?): ReactiveName? {
  let out = shadow;
  if ((stmt.op == 1 || stmt.op == 2) && stmt.firstChild != null) {
    let c: AstNode? = stmt.firstChild;
    while (c != null) {
      out = pushShadow(out, c.namePtr, c.nameLen);
      c = c.next;
    }
    return out;
  }
  return pushShadow(out, stmt.namePtr, stmt.nameLen);
}

function pushMatchAtomBindingsToShadow(atom: AstNode, shadow: ReactiveName?): ReactiveName? {
  let out = shadow;
  if (atom.op != 0) return out;
  if (atom.firstChild != null) {
    let b: AstNode? = atom.firstChild;
    while (b != null) {
      if (b.kind == NodeKind.Ident) {
        out = pushShadow(out, b.namePtr, b.nameLen);
      }
      b = b.next;
    }
  } else if (atom.extPtr != 0 && atom.extLen > 0) {
    out = pushShadow(out, atom.extPtr, atom.extLen);
  }
  return out;
}

function pushMatchArmBindingsToShadow(arm: AstNode, shadow: ReactiveName?): ReactiveName? {
  if (arm.op == 0) return pushMatchAtomBindingsToShadow(arm, shadow);
  if (arm.op == 3) {
    let out = shadow;
    let alt = arm.firstChild;
    while (alt != null) {
      out = pushMatchAtomBindingsToShadow(alt, out);
      alt = alt.next;
    }
    return out;
  }
  return shadow;
}

function collectMatchAtomBindingsUnique(atom: AstNode, acc: ReactiveName?): ReactiveName? {
  let out = acc;
  if (atom.op != 0) return out;
  if (atom.firstChild != null) {
    let b: AstNode? = atom.firstChild;
    while (b != null) {
      if (b.kind == NodeKind.Ident) {
        out = addNameUnique(out, b.namePtr, b.nameLen);
      }
      b = b.next;
    }
  } else if (atom.extPtr != 0 && atom.extLen > 0) {
    out = addNameUnique(out, atom.extPtr, atom.extLen);
  }
  return out;
}

function collectMatchArmBindingsUnique(arm: AstNode): ReactiveName? {
  if (arm.op == 0) return collectMatchAtomBindingsUnique(arm, null);
  if (arm.op == 3) {
    let out: ReactiveName? = null;
    let alt = arm.firstChild;
    while (alt != null) {
      out = collectMatchAtomBindingsUnique(alt, out);
      alt = alt.next;
    }
    return out;
  }
  return null;
}

function declBindsName(decl: AstNode, namePtr: usize, nameLen: i32): bool {
  if (decl.kind == NodeKind.Let && (decl.op == 1 || decl.op == 2) && decl.firstChild != null) {
    let c: AstNode? = decl.firstChild;
    while (c != null) {
      if (c.nameLen > 0 && !isWildcardName(c.namePtr, c.nameLen) && namesEqual(c.namePtr, c.nameLen, namePtr, nameLen)) {
        return true;
      }
      c = c.next;
    }
    return false;
  }
  return decl.nameLen > 0 && !isWildcardName(decl.namePtr, decl.nameLen) && namesEqual(decl.namePtr, decl.nameLen, namePtr, nameLen);
}

function forInBindsName(stmt: AstNode, namePtr: usize, nameLen: i32): bool {
  if ((stmt.op == 1 || stmt.op == 2) && stmt.firstChild != null) {
    let c: AstNode? = stmt.firstChild;
    while (c != null) {
      if (c.nameLen > 0 && !isWildcardName(c.namePtr, c.nameLen) && namesEqual(c.namePtr, c.nameLen, namePtr, nameLen)) {
        return true;
      }
      c = c.next;
    }
    return false;
  }
  return stmt.nameLen > 0 && !isWildcardName(stmt.namePtr, stmt.nameLen) && namesEqual(stmt.namePtr, stmt.nameLen, namePtr, nameLen);
}

function matchAtomBindsName(atom: AstNode, namePtr: usize, nameLen: i32): bool {
  if (atom.op != 0) return false;
  if (atom.firstChild != null) {
    let b: AstNode? = atom.firstChild;
    while (b != null) {
      if (b.kind == NodeKind.Ident && b.nameLen > 0 && !isWildcardName(b.namePtr, b.nameLen) && namesEqual(b.namePtr, b.nameLen, namePtr, nameLen)) {
        return true;
      }
      b = b.next;
    }
  } else if (atom.extPtr != 0 && atom.extLen > 0 && !isWildcardName(atom.extPtr, atom.extLen)) {
    if (namesEqual(atom.extPtr, atom.extLen, namePtr, nameLen)) return true;
  }
  return false;
}

function matchArmBindsName(arm: AstNode, namePtr: usize, nameLen: i32): bool {
  if (arm.op == 0) return matchAtomBindsName(arm, namePtr, nameLen);
  if (arm.op == 3) {
    let alt = arm.firstChild;
    while (alt != null) {
      if (matchAtomBindsName(alt, namePtr, nameLen)) return true;
      alt = alt.next;
    }
  }
  return false;
}

function makeRwTempName(state: ReactiveState): String {
  let id = state.nextTempId;
  state.nextTempId += 1;
  let b = new ByteBuffer(24);
  b.writeString("__rw" as u8*);
  b.writeDecimalI32(id);
  return b.toView();
}

function makeHygieneName(state: ReactiveState, origPtr: usize, origLen: i32): String {
  let id = state.nextRenameId;
  state.nextRenameId += 1;
  let b = new ByteBuffer((origLen + 24) as isize);
  b.writeString("__rsh_" as u8*);
  b.writeDecimalI32(id);
  b.writeByte(95); // '_'
  unsafe { b.writeBytes(origPtr as u8*, origLen as isize); }
  return b.toView();
}

class ReactiveScope {
  parent: ReactiveScope?;
  bindHead: ReactiveBinding?;
  derHead: ReactiveDerived?;
  derTail: ReactiveDerived?;
  effHead: ReactiveEffect?;
  effTail: ReactiveEffect?;

  constructor(parent: ReactiveScope?) {
    this.parent = parent;
    this.bindHead = null;
    this.derHead = null;
    this.derTail = null;
    this.effHead = null;
    this.effTail = null;
  }

  addShadow(namePtr: usize, nameLen: i32): void {
    if (nameLen <= 0 || isWildcardName(namePtr, nameLen)) return;
    this.bindHead = ReactiveBinding {
      kind: BIND_SHADOW,
      namePtr: namePtr,
      nameLen: nameLen,
      sig: null,
      der: null,
      next: this.bindHead,
    };
  }

  addSignal(state: ReactiveState, namePtr: usize, nameLen: i32): ReactiveSignal {
    let sid = state.nextSigId;
    state.nextSigId += 1;
    let s = ReactiveSignal {
      id: sid,
      namePtr: namePtr,
      nameLen: nameLen,
      next: null,
    };
    this.bindHead = ReactiveBinding {
      kind: BIND_SIGNAL,
      namePtr: namePtr,
      nameLen: nameLen,
      sig: s,
      der: null,
      next: this.bindHead,
    };
    return s;
  }

  addDerived(
    namePtr: usize,
    nameLen: i32,
    displayPtr: usize,
    displayLen: i32,
    expr: AstNode?,
    deps: ReactiveDep?,
    refs: ReactiveName?
  ): ReactiveDerived {
    let d = ReactiveDerived {
      namePtr: namePtr,
      nameLen: nameLen,
      displayPtr: displayPtr,
      displayLen: displayLen,
      expr: expr,
      deps: deps,
      refs: refs,
      next: null,
    };
    let tail = this.derTail;
    if (tail != null) tail.next = d;
    else this.derHead = d;
    this.derTail = d;
    this.bindHead = ReactiveBinding {
      kind: BIND_DERIVED,
      namePtr: namePtr,
      nameLen: nameLen,
      sig: null,
      der: d,
      next: this.bindHead,
    };
    return d;
  }

  addEffect(effId: i32, body: AstNode?, deps: ReactiveDep?, refs: ReactiveName?): ReactiveEffect {
    let e = ReactiveEffect {
      id: effId,
      body: body,
      deps: deps,
      refs: refs,
      next: null,
    };
    let tail = this.effTail;
    if (tail != null) tail.next = e;
    else this.effHead = e;
    this.effTail = e;
    return e;
  }

  lookupBinding(namePtr: usize, nameLen: i32): ReactiveBinding? {
    let curScope: ReactiveScope? = this;
    while (curScope != null) {
      let b = curScope.bindHead;
      while (b != null) {
        if (namesEqual(b.namePtr, b.nameLen, namePtr, nameLen)) {
          return b;
        }
        b = b.next;
      }
      curScope = curScope.parent;
    }
    return null;
  }

  findSignal(namePtr: usize, nameLen: i32): ReactiveSignal? {
    let b = this.lookupBinding(namePtr, nameLen);
    if (b != null && b.kind == BIND_SIGNAL) return b.sig;
    return null;
  }

  findDerived(namePtr: usize, nameLen: i32): ReactiveDerived? {
    let b = this.lookupBinding(namePtr, nameLen);
    if (b != null && b.kind == BIND_DERIVED) return b.der;
    return null;
  }
}

function scopeNeedsHygiene(scope: ReactiveScope?, namePtr: usize, nameLen: i32): bool {
  if (nameLen <= 0 || isWildcardName(namePtr, nameLen)) return false;
  let cur = scope;
  while (cur != null) {
    let dc = cur.derHead;
    while (dc != null) {
      if (namesEqual(dc.namePtr, dc.nameLen, namePtr, nameLen) || namesContains(dc.refs, namePtr, nameLen)) {
        return true;
      }
      dc = dc.next;
    }
    let ec = cur.effHead;
    while (ec != null) {
      if (namesContains(ec.refs, namePtr, nameLen)) {
        return true;
      }
      ec = ec.next;
    }
    cur = cur.parent;
  }
  return false;
}

function collectFreeRefs(node: AstNode?, shadow: ReactiveName?, acc: ReactiveName?): ReactiveName? {
  if (node == null) return acc;
  let k = node.kind;
  if (k == NodeKind.Ident) {
    if (!namesContains(shadow, node.namePtr, node.nameLen)) {
      acc = addNameUnique(acc, node.namePtr, node.nameLen);
    }
    return acc;
  }
  if (
    k == NodeKind.Int ||
    k == NodeKind.Float ||
    k == NodeKind.Bool ||
    k == NodeKind.Str ||
    k == NodeKind.Null ||
    k == NodeKind.Fstr ||
    k == NodeKind.TypeNamed ||
    k == NodeKind.Break ||
    k == NodeKind.Continue ||
    k == NodeKind.Label
  ) {
    return acc;
  }
  if (k == NodeKind.Member || k == NodeKind.OptMember) {
    return collectFreeRefs(node.left, shadow, acc);
  }
  if (k == NodeKind.RecordLit) {
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Spread) {
        acc = collectFreeRefs(ch.left, shadow, acc);
      } else {
        acc = collectFreeRefs(ch.right, shadow, acc);
      }
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Cast || k == NodeKind.Is || k == NodeKind.DeleteStmt) {
    return collectFreeRefs(node.left, shadow, acc);
  }
  if (k == NodeKind.NewExpr) {
    acc = collectFreeRefs(node.left, shadow, acc);
    let ch = node.firstChild;
    while (ch != null) {
      acc = collectFreeRefs(ch, shadow, acc);
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Assign) {
    acc = collectFreeRefs(node.left, shadow, acc);
    acc = collectFreeRefs(node.right, shadow, acc);
    return acc;
  }
  if (k == NodeKind.Block) {
    let curShadow = shadow;
    let ch = node.firstChild;
    while (ch != null) {
      let ck = ch.kind;
      if (ck == NodeKind.Let || ck == NodeKind.Signal || ck == NodeKind.Derived) {
        acc = collectFreeRefs(ch.right, curShadow, acc);
        curShadow = pushLetBindingsToShadow(ch, curShadow);
      } else {
        acc = collectFreeRefs(ch, curShadow, acc);
      }
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Lambda) {
    let curShadow = shadow;
    let p = node.firstChild;
    while (p != null) {
      curShadow = pushShadow(curShadow, p.namePtr, p.nameLen);
      p = p.next;
    }
    return collectFreeRefs(node.right, curShadow, acc);
  }
  if (k == NodeKind.For) {
    let curShadow = shadow;
    let initNode = node.extra;
    if (initNode != null) {
      if (initNode.kind == NodeKind.Let) {
        acc = collectFreeRefs(initNode.right, curShadow, acc);
        curShadow = pushLetBindingsToShadow(initNode, curShadow);
      } else {
        acc = collectFreeRefs(initNode, curShadow, acc);
      }
    }
    acc = collectFreeRefs(node.left, curShadow, acc);
    acc = collectFreeRefs(node.right, curShadow, acc);
    acc = collectFreeRefs(node.firstChild, curShadow, acc);
    return acc;
  }
  if (k == NodeKind.ForIn) {
    acc = collectFreeRefs(node.left, shadow, acc);
    let curShadow = pushForInBindingsToShadow(node, shadow);
    return collectFreeRefs(node.right, curShadow, acc);
  }
  if (k == NodeKind.Try) {
    acc = collectFreeRefs(node.left, shadow, acc);
    let catchShadow = shadow;
    if ((node.op == 1 || node.op == 3) && node.nameLen > 0) {
      catchShadow = pushShadow(catchShadow, node.namePtr, node.nameLen);
    }
    return collectFreeRefs(node.right, catchShadow, acc);
  }
  if (k == NodeKind.Match) {
    acc = collectFreeRefs(node.left, shadow, acc);
    let arm = node.firstChild;
    while (arm != null) {
      let armShadow = pushMatchArmBindingsToShadow(arm, shadow);
      acc = collectFreeRefs(arm.extra, armShadow, acc);
      acc = collectFreeRefs(arm.right, armShadow, acc);
      arm = arm.next;
    }
    return acc;
  }
  if (k == NodeKind.Comp) {
    acc = collectFreeRefs(node.right, shadow, acc);
    let curShadow = pushShadow(shadow, node.namePtr, node.nameLen);
    acc = collectFreeRefs(node.left, curShadow, acc);
    acc = collectFreeRefs(node.extra, curShadow, acc);
    return acc;
  }
  if (k == NodeKind.Query) {
    acc = collectFreeRefs(node.left, shadow, acc);
    let curShadow = pushShadow(shadow, node.namePtr, node.nameLen);
    acc = collectFreeRefs(node.right, curShadow, acc);
    let ch = node.firstChild;
    while (ch != null) {
      acc = collectFreeRefs(ch, curShadow, acc);
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Jump) {
    acc = collectFreeRefs(node.left, shadow, acc);
    acc = collectFreeRefs(node.right, shadow, acc);
    let ch = node.firstChild;
    while (ch != null) {
      acc = collectFreeRefs(ch, shadow, acc);
      ch = ch.next;
    }
    return acc;
  }
  acc = collectFreeRefs(node.left, shadow, acc);
  acc = collectFreeRefs(node.right, shadow, acc);
  acc = collectFreeRefs(node.extra, shadow, acc);
  let ch = node.firstChild;
  while (ch != null) {
    acc = collectFreeRefs(ch, shadow, acc);
    ch = ch.next;
  }
  return acc;
}

function scanExprDeps(scope: ReactiveScope, node: AstNode?, shadow: ReactiveName?, acc: ReactiveDep?): ReactiveDep? {
  if (node == null) return acc;
  let k = node.kind;
  if (k == NodeKind.Ident) {
    if (!namesContains(shadow, node.namePtr, node.nameLen)) {
      let b = scope.lookupBinding(node.namePtr, node.nameLen);
      if (b != null) {
        if (b.kind == BIND_SIGNAL) {
          let sig = b.sig;
          if (sig != null) acc = addDepUnique(acc, sig.id);
        } else if (b.kind == BIND_DERIVED) {
          let der = b.der;
          if (der != null) acc = mergeDeps(acc, der.deps);
        }
      }
    }
    return acc;
  }
  if (
    k == NodeKind.Int ||
    k == NodeKind.Float ||
    k == NodeKind.Bool ||
    k == NodeKind.Str ||
    k == NodeKind.Null ||
    k == NodeKind.Fstr ||
    k == NodeKind.TypeNamed ||
    k == NodeKind.Break ||
    k == NodeKind.Continue ||
    k == NodeKind.Label
  ) {
    return acc;
  }
  if (k == NodeKind.Member || k == NodeKind.OptMember) {
    return scanExprDeps(scope, node.left, shadow, acc);
  }
  if (k == NodeKind.RecordLit) {
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Spread) {
        acc = scanExprDeps(scope, ch.left, shadow, acc);
      } else {
        acc = scanExprDeps(scope, ch.right, shadow, acc);
      }
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Cast || k == NodeKind.Is || k == NodeKind.DeleteStmt) {
    return scanExprDeps(scope, node.left, shadow, acc);
  }
  if (k == NodeKind.NewExpr) {
    acc = scanExprDeps(scope, node.left, shadow, acc);
    let ch = node.firstChild;
    while (ch != null) {
      acc = scanExprDeps(scope, ch, shadow, acc);
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Assign) {
    acc = scanExprDeps(scope, node.right, shadow, acc);
    let lhs = node.left;
    if (node.op != TK_EQ || (lhs != null && lhs.kind != NodeKind.Ident)) {
      acc = scanExprDeps(scope, lhs, shadow, acc);
    }
    return acc;
  }
  if (k == NodeKind.Block) {
    let curShadow = shadow;
    let ch = node.firstChild;
    while (ch != null) {
      let ck = ch.kind;
      if (ck == NodeKind.Let || ck == NodeKind.Signal || ck == NodeKind.Derived) {
        acc = scanExprDeps(scope, ch.right, curShadow, acc);
        curShadow = pushLetBindingsToShadow(ch, curShadow);
      } else {
        acc = scanExprDeps(scope, ch, curShadow, acc);
      }
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Lambda) {
    let curShadow = shadow;
    let p = node.firstChild;
    while (p != null) {
      curShadow = pushShadow(curShadow, p.namePtr, p.nameLen);
      p = p.next;
    }
    return scanExprDeps(scope, node.right, curShadow, acc);
  }
  if (k == NodeKind.For) {
    let curShadow = shadow;
    let initNode = node.extra;
    if (initNode != null) {
      if (initNode.kind == NodeKind.Let) {
        acc = scanExprDeps(scope, initNode.right, curShadow, acc);
        curShadow = pushLetBindingsToShadow(initNode, curShadow);
      } else {
        acc = scanExprDeps(scope, initNode, curShadow, acc);
      }
    }
    acc = scanExprDeps(scope, node.left, curShadow, acc);
    acc = scanExprDeps(scope, node.right, curShadow, acc);
    acc = scanExprDeps(scope, node.firstChild, curShadow, acc);
    return acc;
  }
  if (k == NodeKind.ForIn) {
    acc = scanExprDeps(scope, node.left, shadow, acc);
    let curShadow = pushForInBindingsToShadow(node, shadow);
    return scanExprDeps(scope, node.right, curShadow, acc);
  }
  if (k == NodeKind.Try) {
    acc = scanExprDeps(scope, node.left, shadow, acc);
    let catchShadow = shadow;
    if ((node.op == 1 || node.op == 3) && node.nameLen > 0) {
      catchShadow = pushShadow(catchShadow, node.namePtr, node.nameLen);
    }
    return scanExprDeps(scope, node.right, catchShadow, acc);
  }
  if (k == NodeKind.Match) {
    acc = scanExprDeps(scope, node.left, shadow, acc);
    let arm = node.firstChild;
    while (arm != null) {
      let armShadow = pushMatchArmBindingsToShadow(arm, shadow);
      acc = scanExprDeps(scope, arm.extra, armShadow, acc);
      acc = scanExprDeps(scope, arm.right, armShadow, acc);
      arm = arm.next;
    }
    return acc;
  }
  if (k == NodeKind.Comp) {
    acc = scanExprDeps(scope, node.right, shadow, acc);
    let curShadow = pushShadow(shadow, node.namePtr, node.nameLen);
    acc = scanExprDeps(scope, node.left, curShadow, acc);
    acc = scanExprDeps(scope, node.extra, curShadow, acc);
    return acc;
  }
  if (k == NodeKind.Query) {
    acc = scanExprDeps(scope, node.left, shadow, acc);
    let curShadow = pushShadow(shadow, node.namePtr, node.nameLen);
    acc = scanExprDeps(scope, node.right, curShadow, acc);
    let ch = node.firstChild;
    while (ch != null) {
      acc = scanExprDeps(scope, ch, curShadow, acc);
      ch = ch.next;
    }
    return acc;
  }
  if (k == NodeKind.Jump) {
    acc = scanExprDeps(scope, node.left, shadow, acc);
    acc = scanExprDeps(scope, node.right, shadow, acc);
    let ch = node.firstChild;
    while (ch != null) {
      acc = scanExprDeps(scope, ch, shadow, acc);
      ch = ch.next;
    }
    return acc;
  }
  acc = scanExprDeps(scope, node.left, shadow, acc);
  acc = scanExprDeps(scope, node.right, shadow, acc);
  acc = scanExprDeps(scope, node.extra, shadow, acc);
  let ch = node.firstChild;
  while (ch != null) {
    acc = scanExprDeps(scope, ch, shadow, acc);
    ch = ch.next;
  }
  return acc;
}

function renameIdentInChain(first: AstNode?, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): void {
  let ch = first;
  while (ch != null) {
    let ck = ch.kind;
    if (ck == NodeKind.Let || ck == NodeKind.Signal || ck == NodeKind.Derived) {
      renameIdentInNode(ch.right, oldPtr, oldLen, newPtr, newLen);
      if (declBindsName(ch, oldPtr, oldLen)) {
        return;
      }
    } else {
      renameIdentInNode(ch, oldPtr, oldLen, newPtr, newLen);
    }
    ch = ch.next;
  }
}

function renameIdentInNode(node: AstNode?, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): void {
  if (node == null) return;
  let k = node.kind;
  if (k == NodeKind.Ident) {
    if (namesEqual(node.namePtr, node.nameLen, oldPtr, oldLen)) {
      node.namePtr = newPtr;
      node.nameLen = newLen;
    }
    return;
  }
  if (
    k == NodeKind.Int ||
    k == NodeKind.Float ||
    k == NodeKind.Bool ||
    k == NodeKind.Str ||
    k == NodeKind.Null ||
    k == NodeKind.Fstr ||
    k == NodeKind.TypeNamed ||
    k == NodeKind.Break ||
    k == NodeKind.Continue ||
    k == NodeKind.Label
  ) {
    return;
  }
  if (k == NodeKind.Member || k == NodeKind.OptMember) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    return;
  }
  if (k == NodeKind.RecordLit) {
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Spread) {
        renameIdentInNode(ch.left, oldPtr, oldLen, newPtr, newLen);
      } else {
        renameIdentInNode(ch.right, oldPtr, oldLen, newPtr, newLen);
      }
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.Cast || k == NodeKind.Is || k == NodeKind.DeleteStmt) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    return;
  }
  if (k == NodeKind.NewExpr) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    let ch = node.firstChild;
    while (ch != null) {
      renameIdentInNode(ch, oldPtr, oldLen, newPtr, newLen);
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.Block) {
    renameIdentInChain(node.firstChild, oldPtr, oldLen, newPtr, newLen);
    return;
  }
  if (k == NodeKind.Lambda) {
    let p = node.firstChild;
    while (p != null) {
      if (p.nameLen > 0 && namesEqual(p.namePtr, p.nameLen, oldPtr, oldLen)) {
        return;
      }
      p = p.next;
    }
    renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
    return;
  }
  if (k == NodeKind.For) {
    let initNode = node.extra;
    if (initNode != null) {
      if (initNode.kind == NodeKind.Let) {
        renameIdentInNode(initNode.right, oldPtr, oldLen, newPtr, newLen);
        if (declBindsName(initNode, oldPtr, oldLen)) {
          return;
        }
      } else {
        renameIdentInNode(initNode, oldPtr, oldLen, newPtr, newLen);
      }
    }
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
    renameIdentInNode(node.firstChild, oldPtr, oldLen, newPtr, newLen);
    return;
  }
  if (k == NodeKind.ForIn) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    if (!forInBindsName(node, oldPtr, oldLen)) {
      renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
    }
    return;
  }
  if (k == NodeKind.Try) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    let shadowedByCatch = (node.op == 1 || node.op == 3) && node.nameLen > 0 && namesEqual(node.namePtr, node.nameLen, oldPtr, oldLen);
    if (!shadowedByCatch) {
      renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
    }
    return;
  }
  if (k == NodeKind.Match) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    let arm = node.firstChild;
    while (arm != null) {
      if (!matchArmBindsName(arm, oldPtr, oldLen)) {
        renameIdentInNode(arm.extra, oldPtr, oldLen, newPtr, newLen);
        renameIdentInNode(arm.right, oldPtr, oldLen, newPtr, newLen);
      }
      arm = arm.next;
    }
    return;
  }
  if (k == NodeKind.Comp) {
    renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
    if (!(node.nameLen > 0 && namesEqual(node.namePtr, node.nameLen, oldPtr, oldLen))) {
      renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
      renameIdentInNode(node.extra, oldPtr, oldLen, newPtr, newLen);
    }
    return;
  }
  if (k == NodeKind.Query) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    if (!(node.nameLen > 0 && namesEqual(node.namePtr, node.nameLen, oldPtr, oldLen))) {
      renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
      let ch = node.firstChild;
      while (ch != null) {
        renameIdentInNode(ch, oldPtr, oldLen, newPtr, newLen);
        ch = ch.next;
      }
    }
    return;
  }
  if (k == NodeKind.Effect) {
    renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
    return;
  }
  if (k == NodeKind.Jump) {
    renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
    renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
    let ch = node.firstChild;
    while (ch != null) {
      renameIdentInNode(ch, oldPtr, oldLen, newPtr, newLen);
      ch = ch.next;
    }
    return;
  }
  renameIdentInNode(node.left, oldPtr, oldLen, newPtr, newLen);
  renameIdentInNode(node.right, oldPtr, oldLen, newPtr, newLen);
  renameIdentInNode(node.extra, oldPtr, oldLen, newPtr, newLen);
  let ch = node.firstChild;
  while (ch != null) {
    renameIdentInNode(ch, oldPtr, oldLen, newPtr, newLen);
    ch = ch.next;
  }
}

function emitDerivedAssignError(assignNode: AstNode, der: ReactiveDerived): void {
  let b = new ByteBuffer(96);
  b.writeString("Cannot assign to derived value '" as u8*);
  unsafe { b.writeBytes(der.displayPtr as u8*, der.displayLen as isize); }
  b.writeByte(39); // '\''
  diagErrorAtFileId(assignNode.fileId, assignNode.line, assignNode.col, b.toView());
}

function spliceAfter(stmt: AstNode, extraHead: AstNode?): AstNode {
  if (extraHead == null) return stmt;
  let nxt = stmt.next;
  stmt.next = extraHead;
  let tail: AstNode = extraHead;
  while (true) {
    let tn = tail.next;
    if (tn == null) break;
    tail = tn;
  }
  tail.next = nxt;
  return tail;
}

function wrapStmtWithTrailing(stmt: AstNode, extraHead: AstNode?): void {
  if (extraHead == null) return;
  let cp = newNode(stmt.kind, stmt.line, stmt.col);
  copyAstNodeScalars(cp, stmt);
  cp.typeNode = stmt.typeNode;
  cp.throwsType = stmt.throwsType;
  cp.left = stmt.left;
  cp.right = stmt.right;
  cp.extra = stmt.extra;
  cp.firstChild = stmt.firstChild;
  cp.next = extraHead;

  stmt.kind = NodeKind.Block;
  stmt.op = 0;
  stmt.intVal = 0;
  stmt.intVal64 = 0;
  stmt.namePtr = 0;
  stmt.nameLen = 0;
  stmt.typeNode = null;
  stmt.throwsType = null;
  stmt.left = null;
  stmt.right = null;
  stmt.extra = null;
  stmt.firstChild = cp;
  stmt.extPtr = 0;
  stmt.extLen = 0;
}

function wrapAssignInPlace(state: ReactiveState, assignNode: AstNode, props: AstNode): void {
  let ln = assignNode.line;
  let cl = assignNode.col;
  let fid = assignNode.fileId;
  let cp = newNode(assignNode.kind, ln, cl);
  copyAstNodeScalars(cp, assignNode);
  cp.typeNode = assignNode.typeNode;
  cp.throwsType = assignNode.throwsType;
  cp.left = assignNode.left;
  cp.right = assignNode.right;
  cp.extra = assignNode.extra;
  cp.firstChild = assignNode.firstChild;
  cp.next = null;

  let tmpName = makeRwTempName(state);
  let letNode = makeLet(tmpName.data as usize, tmpName.len as i32, cp, ln, cl);
  letNode.fileId = fid;

  let retIdent = makeIdent(tmpName.data as usize, tmpName.len as i32, ln, cl);
  retIdent.fileId = fid;

  letNode.next = props;
  let tail: AstNode = props;
  while (true) {
    let tn = tail.next;
    if (tn == null) break;
    tail = tn;
  }
  tail.next = retIdent;

  // Preserve `assignNode.next` so sibling argument/array chains remain intact.
  assignNode.kind = NodeKind.Block;
  assignNode.op = 0;
  assignNode.intVal = 0;
  assignNode.intVal64 = 0;
  assignNode.namePtr = 0;
  assignNode.nameLen = 0;
  assignNode.typeNode = null;
  assignNode.throwsType = null;
  assignNode.left = null;
  assignNode.right = null;
  assignNode.extra = null;
  assignNode.firstChild = letNode;
  assignNode.extPtr = 0;
  assignNode.extLen = 0;
}

function appendDerivedPropsForChain(
  scope: ReactiveScope?,
  written: ReactiveDep?,
  line: i32,
  col: i32,
  fileId: i32,
  out: AstList
): void {
  if (scope == null) return;
  appendDerivedPropsForChain(scope.parent, written, line, col, fileId, out);
  let dc = scope.derHead;
  while (dc != null) {
    if (depsOverlap(dc.deps, written)) {
      let clonedExpr = cloneAstTree(dc.expr, 0);
      if (clonedExpr != null) {
        let assignNode = newNode(NodeKind.Assign, line, col);
        assignNode.fileId = fileId;
        assignNode.op = TK_EQ;
        assignNode.left = makeIdent(dc.namePtr, dc.nameLen, line, col);
        assignNode.right = clonedExpr;
        let es = newNode(NodeKind.ExprStmt, line, col);
        es.fileId = fileId;
        es.left = assignNode;
        out.append(es);
      }
    }
    dc = dc.next;
  }
}

function appendEffectPropsForChain(
  state: ReactiveState,
  curScope: ReactiveScope,
  walkScope: ReactiveScope?,
  effWritten: ReactiveDep?,
  nextFiring: ReactiveDep?,
  activeEffects: ReactiveDep?,
  propDepth: i32,
  out: AstList
): void {
  if (walkScope == null) return;
  appendEffectPropsForChain(state, curScope, walkScope.parent, effWritten, nextFiring, activeEffects, propDepth, out);
  let ec = walkScope.effHead;
  while (ec != null) {
    if (!depsContains(activeEffects, ec.id) && depsOverlap(ec.deps, effWritten)) {
      let clonedBody = cloneAstTree(ec.body, 0);
      if (clonedBody != null) {
        clonedBody.next = null;
        let nextEffects = addDepUnique(activeEffects, ec.id);
        lowerBlockInScope(state, clonedBody, curScope, nextFiring, nextEffects, propDepth + 1, false);
        out.append(clonedBody);
      }
    }
    ec = ec.next;
  }
}

function buildPropagationStmts(
  state: ReactiveState,
  scope: ReactiveScope,
  written: ReactiveDep?,
  activeFiring: ReactiveDep?,
  activeEffects: ReactiveDep?,
  propDepth: i32,
  line: i32,
  col: i32,
  fileId: i32
): AstNode? {
  if (written == null || propDepth > MAX_PROP_DEPTH) return null;
  let out = new AstList();

  // 1. Recompute transitively dependent deriveds from outermost to innermost scope in declaration order.
  appendDerivedPropsForChain(scope, written, line, col, fileId, out);

  // 2. Re-run transitively dependent effects for signals not already in `activeFiring`,
  //    excluding any effect currently executing on the active cascade stack.
  let effWritten = subtractDeps(written, activeFiring);
  if (effWritten != null) {
    let nextFiring = mergeDeps(activeFiring, effWritten);
    appendEffectPropsForChain(state, scope, scope, effWritten, nextFiring, activeEffects, propDepth, out);
  }

  return out.head;
}

function renameMatchAtomBinding(atom: AstNode, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): void {
  if (atom.op != 0) return;
  if (atom.firstChild != null) {
    let b: AstNode? = atom.firstChild;
    while (b != null) {
      if (b.kind == NodeKind.Ident && namesEqual(b.namePtr, b.nameLen, oldPtr, oldLen)) {
        b.namePtr = newPtr;
        b.nameLen = newLen;
      }
      b = b.next;
    }
  } else if (atom.extPtr != 0 && atom.extLen > 0 && namesEqual(atom.extPtr, atom.extLen, oldPtr, oldLen)) {
    atom.extPtr = newPtr;
    atom.extLen = newLen;
  }
}

function renameMatchArmBinding(arm: AstNode, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): void {
  if (arm.op == 0) {
    renameMatchAtomBinding(arm, oldPtr, oldLen, newPtr, newLen);
  } else if (arm.op == 3) {
    let alt = arm.firstChild;
    while (alt != null) {
      renameMatchAtomBinding(alt, oldPtr, oldLen, newPtr, newLen);
      alt = alt.next;
    }
  }
}

function bindMatchArmScope(state: ReactiveState, arm: AstNode, parentScope: ReactiveScope): ReactiveScope {
  let armScope = new ReactiveScope(parentScope);
  let binds = collectMatchArmBindingsUnique(arm);
  let cur = binds;
  while (cur != null) {
    let origPtr = cur.namePtr;
    let origLen = cur.nameLen;
    if (scopeNeedsHygiene(parentScope, origPtr, origLen)) {
      let newName = makeHygieneName(state, origPtr, origLen);
      let newPtr = newName.data as usize;
      let newLen = newName.len as i32;
      renameMatchArmBinding(arm, origPtr, origLen, newPtr, newLen);
      renameIdentInNode(arm.extra, origPtr, origLen, newPtr, newLen);
      renameIdentInNode(arm.right, origPtr, origLen, newPtr, newLen);
      armScope.addShadow(newPtr, newLen);
    } else {
      armScope.addShadow(origPtr, origLen);
    }
    cur = cur.next;
  }
  return armScope;
}

function bindLetInBlock(state: ReactiveState, decl: AstNode, rest: AstNode?, scope: ReactiveScope): void {
  if ((decl.op == 1 || decl.op == 2) && decl.firstChild != null) {
    let c: AstNode? = decl.firstChild;
    while (c != null) {
      if (c.nameLen > 0 && !isWildcardName(c.namePtr, c.nameLen)) {
        let origPtr = c.namePtr;
        let origLen = c.nameLen;
        if (scopeNeedsHygiene(scope, origPtr, origLen)) {
          let newName = makeHygieneName(state, origPtr, origLen);
          c.namePtr = newName.data as usize;
          c.nameLen = newName.len as i32;
          renameIdentInChain(rest, origPtr, origLen, c.namePtr, c.nameLen);
        }
        scope.addShadow(c.namePtr, c.nameLen);
      }
      c = c.next;
    }
    return;
  }
  if (decl.nameLen > 0 && !isWildcardName(decl.namePtr, decl.nameLen)) {
    let origPtr = decl.namePtr;
    let origLen = decl.nameLen;
    if (scopeNeedsHygiene(scope, origPtr, origLen)) {
      let newName = makeHygieneName(state, origPtr, origLen);
      decl.namePtr = newName.data as usize;
      decl.nameLen = newName.len as i32;
      renameIdentInChain(rest, origPtr, origLen, decl.namePtr, decl.nameLen);
    }
    scope.addShadow(decl.namePtr, decl.nameLen);
  }
}

function bindForInitLet(
  state: ReactiveState,
  initNode: AstNode,
  condNode: AstNode?,
  stepNode: AstNode?,
  bodyNode: AstNode?,
  forScope: ReactiveScope
): void {
  if ((initNode.op == 1 || initNode.op == 2) && initNode.firstChild != null) {
    let c: AstNode? = initNode.firstChild;
    while (c != null) {
      if (c.nameLen > 0 && !isWildcardName(c.namePtr, c.nameLen)) {
        let origPtr = c.namePtr;
        let origLen = c.nameLen;
        if (scopeNeedsHygiene(forScope.parent, origPtr, origLen)) {
          let newName = makeHygieneName(state, origPtr, origLen);
          c.namePtr = newName.data as usize;
          c.nameLen = newName.len as i32;
          renameIdentInNode(condNode, origPtr, origLen, c.namePtr, c.nameLen);
          renameIdentInNode(stepNode, origPtr, origLen, c.namePtr, c.nameLen);
          renameIdentInNode(bodyNode, origPtr, origLen, c.namePtr, c.nameLen);
        }
        forScope.addShadow(c.namePtr, c.nameLen);
      }
      c = c.next;
    }
    return;
  }
  if (initNode.nameLen > 0 && !isWildcardName(initNode.namePtr, initNode.nameLen)) {
    let origPtr = initNode.namePtr;
    let origLen = initNode.nameLen;
    if (scopeNeedsHygiene(forScope.parent, origPtr, origLen)) {
      let newName = makeHygieneName(state, origPtr, origLen);
      initNode.namePtr = newName.data as usize;
      initNode.nameLen = newName.len as i32;
      renameIdentInNode(condNode, origPtr, origLen, initNode.namePtr, initNode.nameLen);
      renameIdentInNode(stepNode, origPtr, origLen, initNode.namePtr, initNode.nameLen);
      renameIdentInNode(bodyNode, origPtr, origLen, initNode.namePtr, initNode.nameLen);
    }
    forScope.addShadow(initNode.namePtr, initNode.nameLen);
  }
}

function bindForInScope(state: ReactiveState, stmt: AstNode, parentScope: ReactiveScope): ReactiveScope {
  let forInScope = new ReactiveScope(parentScope);
  if ((stmt.op == 1 || stmt.op == 2) && stmt.firstChild != null) {
    let c: AstNode? = stmt.firstChild;
    while (c != null) {
      if (c.nameLen > 0 && !isWildcardName(c.namePtr, c.nameLen)) {
        let origPtr = c.namePtr;
        let origLen = c.nameLen;
        if (scopeNeedsHygiene(parentScope, origPtr, origLen)) {
          let newName = makeHygieneName(state, origPtr, origLen);
          c.namePtr = newName.data as usize;
          c.nameLen = newName.len as i32;
          renameIdentInNode(stmt.right, origPtr, origLen, c.namePtr, c.nameLen);
        }
        forInScope.addShadow(c.namePtr, c.nameLen);
      }
      c = c.next;
    }
    return forInScope;
  }
  if (stmt.nameLen > 0 && !isWildcardName(stmt.namePtr, stmt.nameLen)) {
    let origPtr = stmt.namePtr;
    let origLen = stmt.nameLen;
    if (scopeNeedsHygiene(parentScope, origPtr, origLen)) {
      let newName = makeHygieneName(state, origPtr, origLen);
      stmt.namePtr = newName.data as usize;
      stmt.nameLen = newName.len as i32;
      renameIdentInNode(stmt.right, origPtr, origLen, stmt.namePtr, stmt.nameLen);
    }
    forInScope.addShadow(stmt.namePtr, stmt.nameLen);
  }
  return forInScope;
}

function bindTryCatchScope(state: ReactiveState, tryNode: AstNode, parentScope: ReactiveScope): ReactiveScope {
  let catchScope = new ReactiveScope(parentScope);
  if ((tryNode.op == 1 || tryNode.op == 3) && tryNode.nameLen > 0 && !isWildcardName(tryNode.namePtr, tryNode.nameLen)) {
    let origPtr = tryNode.namePtr;
    let origLen = tryNode.nameLen;
    if (scopeNeedsHygiene(parentScope, origPtr, origLen)) {
      let newName = makeHygieneName(state, origPtr, origLen);
      tryNode.namePtr = newName.data as usize;
      tryNode.nameLen = newName.len as i32;
      renameIdentInNode(tryNode.right, origPtr, origLen, tryNode.namePtr, tryNode.nameLen);
    }
    catchScope.addShadow(tryNode.namePtr, tryNode.nameLen);
  }
  return catchScope;
}

function isStmtKindForExprBlock(k: i32): bool {
  return (
    k == NodeKind.Let ||
    k == NodeKind.Signal ||
    k == NodeKind.Derived ||
    k == NodeKind.Effect ||
    k == NodeKind.ExprStmt ||
    k == NodeKind.If ||
    k == NodeKind.ComptimeIf ||
    k == NodeKind.While ||
    k == NodeKind.For ||
    k == NodeKind.ForIn ||
    k == NodeKind.With ||
    k == NodeKind.Return ||
    k == NodeKind.Throw ||
    k == NodeKind.Defer
  );
}

function processExprBlockWrites(
  state: ReactiveState,
  parentScope: ReactiveScope,
  blk: AstNode,
  exprShadow: ReactiveName?,
  collectSignals: bool,
  activeFiring: ReactiveDep?,
  activeEffects: ReactiveDep?,
  propDepth: i32,
  emitDiags: bool
): void {
  let blkScope = new ReactiveScope(parentScope);
  let ch = blk.firstChild;
  while (ch != null) {
    let nxt = ch.next;
    let ck = ch.kind;
    if (nxt == null) {
      if (ck == NodeKind.ExprStmt) {
        processExprWrites(state, blkScope, ch.left, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
      } else if (ck == NodeKind.Block) {
        processExprBlockWrites(state, blkScope, ch, exprShadow, collectSignals, activeFiring, activeEffects, propDepth, emitDiags);
      } else if (isStmtKindForExprBlock(ck)) {
        lowerStmtInScope(state, ch, blkScope, activeFiring, activeEffects, propDepth, emitDiags);
      } else {
        processExprWrites(state, blkScope, ch, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
      }
      break;
    }
    if (ck == NodeKind.Let) {
      let written = processExprWrites(state, blkScope, ch.right, exprShadow, null, collectSignals, false, activeFiring, activeEffects, propDepth, emitDiags);
      bindLetInBlock(state, ch, nxt, blkScope);
      if (written != null) {
        let props = buildPropagationStmts(state, blkScope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
    } else if (ck == NodeKind.Signal) {
      let written = processExprWrites(state, blkScope, ch.right, exprShadow, null, collectSignals, false, activeFiring, activeEffects, propDepth, emitDiags);
      let sigPtr = ch.namePtr;
      let sigLen = ch.nameLen;
      if (sigLen > 0 && scopeNeedsHygiene(blkScope, sigPtr, sigLen)) {
        let newName = makeHygieneName(state, sigPtr, sigLen);
        ch.namePtr = newName.data as usize;
        ch.nameLen = newName.len as i32;
        renameIdentInChain(nxt, sigPtr, sigLen, ch.namePtr, ch.nameLen);
      }
      blkScope.addSignal(state, ch.namePtr, ch.nameLen);
      ch.kind = NodeKind.Let;
      if (written != null) {
        let props = buildPropagationStmts(state, blkScope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
    } else if (ck == NodeKind.Derived) {
      let written = processExprWrites(state, blkScope, ch.right, exprShadow, null, collectSignals, false, activeFiring, activeEffects, propDepth, emitDiags);
      let deps = scanExprDeps(blkScope, ch.right, exprShadow, null);
      let refs = collectFreeRefs(ch.right, null, null);
      let savedExpr = cloneAstTree(ch.right, 0);
      let origPtr = ch.namePtr;
      let origLen = ch.nameLen;
      if (origLen > 0 && scopeNeedsHygiene(blkScope, origPtr, origLen)) {
        let newName = makeHygieneName(state, origPtr, origLen);
        ch.namePtr = newName.data as usize;
        ch.nameLen = newName.len as i32;
        renameIdentInChain(nxt, origPtr, origLen, ch.namePtr, ch.nameLen);
      }
      if (written != null) {
        let props = buildPropagationStmts(state, blkScope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
      blkScope.addDerived(ch.namePtr, ch.nameLen, origPtr, origLen, savedExpr, deps, refs);
      ch.kind = NodeKind.Let;
    } else if (ck == NodeKind.Effect) {
      let body = ch.right;
      let deps = scanExprDeps(blkScope, body, exprShadow, null);
      let refs = collectFreeRefs(body, null, null);
      let savedBody = cloneAstTree(body, 0);
      let effId = state.nextEffId;
      state.nextEffId += 1;
      if (body != null) {
        let effActiveEffects = addDepUnique(activeEffects, effId);
        lowerBlockInScope(state, body, blkScope, activeFiring, effActiveEffects, propDepth, emitDiags);
      }
      blkScope.addEffect(effId, savedBody, deps, refs);
      ch.kind = NodeKind.Block;
      ch.right = null;
      if (body != null) ch.firstChild = body.firstChild;
      else ch.firstChild = null;
    } else if (ck == NodeKind.ExprStmt) {
      let written = processExprWrites(state, blkScope, ch.left, exprShadow, null, collectSignals, false, activeFiring, activeEffects, propDepth, emitDiags);
      if (written != null) {
        let props = buildPropagationStmts(state, blkScope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
    } else {
      lowerStmtInScope(state, ch, blkScope, activeFiring, activeEffects, propDepth, emitDiags);
    }
    ch = nxt;
  }
}

function processExprWrites(
  state: ReactiveState,
  scope: ReactiveScope,
  node: AstNode?,
  exprShadow: ReactiveName?,
  written: ReactiveDep?,
  collectSignals: bool,
  inConditional: bool,
  activeFiring: ReactiveDep?,
  activeEffects: ReactiveDep?,
  propDepth: i32,
  emitDiags: bool
): ReactiveDep? {
  if (node == null) return written;
  let k = node.kind;
  if (
    k == NodeKind.Ident ||
    k == NodeKind.Int ||
    k == NodeKind.Float ||
    k == NodeKind.Bool ||
    k == NodeKind.Str ||
    k == NodeKind.Null ||
    k == NodeKind.Fstr ||
    k == NodeKind.TypeNamed
  ) {
    return written;
  }
  if (k == NodeKind.Assign) {
    let lhs = node.left;
    if (lhs != null && lhs.kind == NodeKind.Ident && !namesContains(exprShadow, lhs.namePtr, lhs.nameLen)) {
      let b = scope.lookupBinding(lhs.namePtr, lhs.nameLen);
      if (b != null && b.kind == BIND_DERIVED) {
        let der = b.der;
        if (emitDiags && der != null) {
          emitDerivedAssignError(node, der);
        }
        return processExprWrites(state, scope, node.right, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
      }
      if (b != null && b.kind == BIND_SIGNAL && collectSignals) {
        let sig = b.sig;
        written = processExprWrites(state, scope, node.right, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
        if (sig != null) {
          if (inConditional) {
            let singleWritten = ReactiveDep { sigId: sig.id, next: null };
            let props = buildPropagationStmts(state, scope, singleWritten, activeFiring, activeEffects, propDepth, node.line, node.col, node.fileId);
            if (props != null) {
              wrapAssignInPlace(state, node, props);
            }
          } else {
            written = addDepUnique(written, sig.id);
          }
        }
        return written;
      }
    } else if (lhs != null) {
      written = processExprWrites(state, scope, lhs, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
    }
    return processExprWrites(state, scope, node.right, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
  }
  if (k == NodeKind.Binary && (node.op == TK_ANDAND || node.op == TK_OROR)) {
    // Rewrite signal writes in-place so short-circuited RHS never fires effects
    // and LHS writes propagate before RHS evaluates.
    processExprWrites(state, scope, node.left, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    processExprWrites(state, scope, node.right, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    return written;
  }
  if (k == NodeKind.Ternary) {
    processExprWrites(state, scope, node.left, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    processExprWrites(state, scope, node.right, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    processExprWrites(state, scope, node.extra, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    return written;
  }
  if (k == NodeKind.Coalesce) {
    processExprWrites(state, scope, node.left, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    processExprWrites(state, scope, node.right, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    return written;
  }
  if (k == NodeKind.Try) {
    processExprWrites(state, scope, node.left, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    if (node.op == 1) {
      let catchScope = bindTryCatchScope(state, node, scope);
      let tr = node.right;
      if (tr != null && tr.kind == NodeKind.Block) {
        lowerBlockInScope(state, tr, catchScope, activeFiring, activeEffects, propDepth, emitDiags);
      } else if (tr != null) {
        processExprWrites(state, catchScope, tr, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
      }
    } else if (node.op == 2) {
      processExprWrites(state, scope, node.right, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    }
    return written;
  }
  if (k == NodeKind.Match) {
    processExprWrites(state, scope, node.left, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    let arm = node.firstChild;
    while (arm != null) {
      let armScope = bindMatchArmScope(state, arm, scope);
      processExprWrites(state, armScope, arm.extra, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
      let ar = arm.right;
      if (ar != null) {
        if (ar.kind == NodeKind.ExprStmt) {
          processExprWrites(state, armScope, ar.left, exprShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
        } else if (ar.kind == NodeKind.Block) {
          processExprBlockWrites(state, armScope, ar, exprShadow, collectSignals, activeFiring, activeEffects, propDepth, emitDiags);
        } else {
          lowerStmtInScope(state, ar, armScope, activeFiring, activeEffects, propDepth, emitDiags);
        }
      }
      arm = arm.next;
    }
    return written;
  }
  if (k == NodeKind.Lambda) {
    let curShadow = exprShadow;
    let p = node.firstChild;
    while (p != null) {
      curShadow = pushShadow(curShadow, p.namePtr, p.nameLen);
      p = p.next;
    }
    // Inside a lambda, lower its own reactive declarations first, then check for illegal outer derived writes.
    let body = node.right;
    if (body != null) {
      if (body.kind == NodeKind.Block) {
        lowerBlockInScope(state, body, null, null, null, 0, emitDiags);
      }
      processExprWrites(state, scope, body, curShadow, null, false, true, activeFiring, activeEffects, propDepth, emitDiags);
    }
    return written;
  }
  if (k == NodeKind.Block) {
    processExprBlockWrites(state, scope, node, exprShadow, collectSignals, activeFiring, activeEffects, propDepth, emitDiags);
    return written;
  }
  if (k == NodeKind.Member || k == NodeKind.OptMember) {
    return processExprWrites(state, scope, node.left, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
  }
  if (k == NodeKind.RecordLit) {
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Spread) {
        written = processExprWrites(state, scope, ch.left, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
      } else {
        written = processExprWrites(state, scope, ch.right, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
      }
      ch = ch.next;
    }
    return written;
  }
  if (k == NodeKind.Cast || k == NodeKind.Is) {
    return processExprWrites(state, scope, node.left, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
  }
  if (k == NodeKind.NewExpr) {
    written = processExprWrites(state, scope, node.left, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
    let ch = node.firstChild;
    while (ch != null) {
      written = processExprWrites(state, scope, ch, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
      ch = ch.next;
    }
    return written;
  }
  if (k == NodeKind.Comp) {
    written = processExprWrites(state, scope, node.right, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
    let curShadow = pushShadow(exprShadow, node.namePtr, node.nameLen);
    processExprWrites(state, scope, node.left, curShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    processExprWrites(state, scope, node.extra, curShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    return written;
  }
  if (k == NodeKind.Query) {
    written = processExprWrites(state, scope, node.left, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
    let curShadow = pushShadow(exprShadow, node.namePtr, node.nameLen);
    processExprWrites(state, scope, node.right, curShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
    let ch = node.firstChild;
    while (ch != null) {
      processExprWrites(state, scope, ch, curShadow, null, collectSignals, true, activeFiring, activeEffects, propDepth, emitDiags);
      ch = ch.next;
    }
    return written;
  }
  written = processExprWrites(state, scope, node.left, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
  written = processExprWrites(state, scope, node.right, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
  written = processExprWrites(state, scope, node.extra, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
  let ch = node.firstChild;
  while (ch != null) {
    written = processExprWrites(state, scope, ch, exprShadow, written, collectSignals, inConditional, activeFiring, activeEffects, propDepth, emitDiags);
    ch = ch.next;
  }
  return written;
}

function lowerStmtInScope(
  state: ReactiveState,
  stmt: AstNode?,
  scope: ReactiveScope,
  activeFiring: ReactiveDep?,
  activeEffects: ReactiveDep?,
  propDepth: i32,
  emitDiags: bool
): void {
  if (stmt == null) return;
  let k = stmt.kind;
  if (k == NodeKind.Block) {
    lowerBlockInScope(state, stmt, scope, activeFiring, activeEffects, propDepth, emitDiags);
    return;
  }
  if (k == NodeKind.Effect) {
    let body = stmt.right;
    let effId = state.nextEffId;
    state.nextEffId += 1;
    if (body != null) {
      let effActiveEffects = addDepUnique(activeEffects, effId);
      lowerBlockInScope(state, body, scope, activeFiring, effActiveEffects, propDepth, emitDiags);
    }
    stmt.kind = NodeKind.Block;
    stmt.right = null;
    if (body != null) stmt.firstChild = body.firstChild;
    else stmt.firstChild = null;
    return;
  }
  if (k == NodeKind.Signal || k == NodeKind.Derived) {
    let written = processExprWrites(state, scope, stmt.right, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
    stmt.kind = NodeKind.Let;
    if (written != null) {
      let props = buildPropagationStmts(state, scope, written, activeFiring, activeEffects, propDepth, stmt.line, stmt.col, stmt.fileId);
      wrapStmtWithTrailing(stmt, props);
    }
    return;
  }
  if (k == NodeKind.ExprStmt) {
    let written = processExprWrites(state, scope, stmt.left, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
    if (written != null) {
      let props = buildPropagationStmts(state, scope, written, activeFiring, activeEffects, propDepth, stmt.line, stmt.col, stmt.fileId);
      wrapStmtWithTrailing(stmt, props);
    }
    return;
  }
  if (k == NodeKind.Let) {
    let written = processExprWrites(state, scope, stmt.right, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
    if (written != null) {
      let props = buildPropagationStmts(state, scope, written, activeFiring, activeEffects, propDepth, stmt.line, stmt.col, stmt.fileId);
      wrapStmtWithTrailing(stmt, props);
    }
    return;
  }
  if (k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
    processExprWrites(state, scope, stmt.left, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
    return;
  }
  if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
    processExprWrites(state, scope, stmt.left, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
    lowerStmtInScope(state, stmt.right, scope, activeFiring, activeEffects, propDepth, emitDiags);
    lowerStmtInScope(state, stmt.extra, scope, activeFiring, activeEffects, propDepth, emitDiags);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.With) {
    processExprWrites(state, scope, stmt.left, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
    lowerStmtInScope(state, stmt.right, scope, activeFiring, activeEffects, propDepth, emitDiags);
    return;
  }
  if (k == NodeKind.ForIn) {
    processExprWrites(state, scope, stmt.left, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
    let forInScope = bindForInScope(state, stmt, scope);
    lowerStmtInScope(state, stmt.right, forInScope, activeFiring, activeEffects, propDepth, emitDiags);
    return;
  }
  if (k == NodeKind.For) {
    let forScope = new ReactiveScope(scope);
    let initNode = stmt.extra;
    if (initNode != null) {
      if (initNode.kind == NodeKind.Let) {
        processExprWrites(state, scope, initNode.right, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
        bindForInitLet(state, initNode, stmt.left, stmt.right, stmt.firstChild, forScope);
      } else if (initNode.kind == NodeKind.ExprStmt) {
        processExprWrites(state, scope, initNode.left, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
      } else {
        processExprWrites(state, scope, initNode, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
      }
    }
    processExprWrites(state, forScope, stmt.left, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
    let stepWritten = processExprWrites(state, forScope, stmt.right, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
    lowerStmtInScope(state, stmt.firstChild, forScope, activeFiring, activeEffects, propDepth, emitDiags);
    if (stepWritten != null) {
      let props = buildPropagationStmts(state, forScope, stepWritten, activeFiring, activeEffects, propDepth, stmt.line, stmt.col, stmt.fileId);
      if (props != null) {
        let stepNode = stmt.right;
        if (stepNode != null) {
          let stepBlk = newNode(NodeKind.Block, stepNode.line, stepNode.col);
          stepBlk.fileId = stepNode.fileId;
          let stepEs = newNode(NodeKind.ExprStmt, stepNode.line, stepNode.col);
          stepEs.fileId = stepNode.fileId;
          stepEs.left = stepNode;
          stepEs.next = props;
          // Trailing dummy expression ensures checkExpr(Block) and emitExpr(Block)
          // run ALL preceding propagation ExprStmt/Block statements via checkStmt/emitStmt.
          let tail: AstNode = props;
          while (true) {
            let tn = tail.next;
            if (tn == null) break;
            tail = tn;
          }
          let dummyZero = makeInt(0, stepNode.line, stepNode.col);
          dummyZero.fileId = stepNode.fileId;
          tail.next = dummyZero;
          stepBlk.firstChild = stepEs;
          stmt.right = stepBlk;
        }
      }
    }
    return;
  }
  if (k == NodeKind.Match) {
    processExprWrites(state, scope, stmt.left, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
    let arm = stmt.firstChild;
    while (arm != null) {
      let armScope = bindMatchArmScope(state, arm, scope);
      processExprWrites(state, armScope, arm.extra, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
      lowerStmtInScope(state, arm.right, armScope, activeFiring, activeEffects, propDepth, emitDiags);
      arm = arm.next;
    }
    return;
  }
  if (k == NodeKind.Try) {
    lowerStmtInScope(state, stmt.left, scope, activeFiring, activeEffects, propDepth, emitDiags);
    let catchScope = bindTryCatchScope(state, stmt, scope);
    lowerStmtInScope(state, stmt.right, catchScope, activeFiring, activeEffects, propDepth, emitDiags);
    return;
  }
  if (k == NodeKind.Defer) {
    lowerStmtInScope(state, stmt.left, scope, activeFiring, activeEffects, propDepth, emitDiags);
    lowerStmtInScope(state, stmt.right, scope, activeFiring, activeEffects, propDepth, emitDiags);
    return;
  }
  if (k != NodeKind.Break && k != NodeKind.Continue && k != NodeKind.Label && k != NodeKind.Jump) {
    processExprWrites(state, scope, stmt, null, null, true, true, activeFiring, activeEffects, propDepth, emitDiags);
  }
}

function blockHasReactiveStmt(blk: AstNode): bool {
  let ch = blk.firstChild;
  while (ch != null) {
    let k = ch.kind;
    if (k == NodeKind.Signal || k == NodeKind.Derived || k == NodeKind.Effect) {
      return true;
    }
    ch = ch.next;
  }
  return false;
}

function lowerBlockInScope(
  state: ReactiveState,
  blk: AstNode,
  parentScope: ReactiveScope?,
  activeFiring: ReactiveDep?,
  activeEffects: ReactiveDep?,
  propDepth: i32,
  emitDiags: bool
): void {
  if (parentScope == null && !blockHasReactiveStmt(blk)) {
    let ch = blk.firstChild;
    while (ch != null) {
      lowerStmtNoScope(state, ch);
      ch = ch.next;
    }
    return;
  }

  let scope = new ReactiveScope(parentScope);
  let ch = blk.firstChild;
  while (ch != null) {
    let nxt = ch.next;
    let ck = ch.kind;
    if (ck == NodeKind.Signal) {
      let written = processExprWrites(state, scope, ch.right, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
      let sigPtr = ch.namePtr;
      let sigLen = ch.nameLen;
      if (sigLen > 0 && scopeNeedsHygiene(scope, sigPtr, sigLen)) {
        let newName = makeHygieneName(state, sigPtr, sigLen);
        ch.namePtr = newName.data as usize;
        ch.nameLen = newName.len as i32;
        renameIdentInChain(nxt, sigPtr, sigLen, ch.namePtr, ch.nameLen);
      }
      scope.addSignal(state, ch.namePtr, ch.nameLen);
      ch.kind = NodeKind.Let;
      if (written != null) {
        let props = buildPropagationStmts(state, scope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
    } else if (ck == NodeKind.Derived) {
      let written = processExprWrites(state, scope, ch.right, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
      let deps = scanExprDeps(scope, ch.right, null, null);
      let refs = collectFreeRefs(ch.right, null, null);
      let savedExpr = cloneAstTree(ch.right, 0);
      let origPtr = ch.namePtr;
      let origLen = ch.nameLen;
      if (origLen > 0 && scopeNeedsHygiene(scope, origPtr, origLen)) {
        let newName = makeHygieneName(state, origPtr, origLen);
        ch.namePtr = newName.data as usize;
        ch.nameLen = newName.len as i32;
        renameIdentInChain(nxt, origPtr, origLen, ch.namePtr, ch.nameLen);
      }
      if (written != null) {
        let props = buildPropagationStmts(state, scope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
      scope.addDerived(ch.namePtr, ch.nameLen, origPtr, origLen, savedExpr, deps, refs);
      ch.kind = NodeKind.Let;
    } else if (ck == NodeKind.Effect) {
      let body = ch.right;
      let deps = scanExprDeps(scope, body, null, null);
      let refs = collectFreeRefs(body, null, null);
      let savedBody = cloneAstTree(body, 0);
      let effId = state.nextEffId;
      state.nextEffId += 1;
      // Run the effect body once immediately at its declaration point, allowing writes to
      // other signals to cascade while preventing self-retriggering.
      if (body != null) {
        let effActiveEffects = addDepUnique(activeEffects, effId);
        lowerBlockInScope(state, body, scope, activeFiring, effActiveEffects, propDepth, emitDiags);
      }
      scope.addEffect(effId, savedBody, deps, refs);
      ch.kind = NodeKind.Block;
      ch.right = null;
      if (body != null) {
        ch.firstChild = body.firstChild;
      } else {
        ch.firstChild = null;
      }
    } else if (ck == NodeKind.ExprStmt) {
      let written = processExprWrites(state, scope, ch.left, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
      if (written != null) {
        let props = buildPropagationStmts(state, scope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
    } else if (ck == NodeKind.Let) {
      let written = processExprWrites(state, scope, ch.right, null, null, true, false, activeFiring, activeEffects, propDepth, emitDiags);
      bindLetInBlock(state, ch, nxt, scope);
      if (written != null) {
        let props = buildPropagationStmts(state, scope, written, activeFiring, activeEffects, propDepth, ch.line, ch.col, ch.fileId);
        spliceAfter(ch, props);
      }
    } else {
      lowerStmtInScope(state, ch, scope, activeFiring, activeEffects, propDepth, emitDiags);
    }
    ch = nxt;
  }
}

function lowerExprNoScope(state: ReactiveState, expr: AstNode?): void {
  if (expr == null) return;
  let k = expr.kind;
  if (
    k == NodeKind.Ident ||
    k == NodeKind.Int ||
    k == NodeKind.Float ||
    k == NodeKind.Bool ||
    k == NodeKind.Str ||
    k == NodeKind.Null ||
    k == NodeKind.Fstr ||
    k == NodeKind.TypeNamed
  ) {
    return;
  }
  if (k == NodeKind.Block) {
    lowerBlockInScope(state, expr, null, null, null, 0, true);
    return;
  }
  if (k == NodeKind.Lambda) {
    lowerExprNoScope(state, expr.right);
    return;
  }
  if (k == NodeKind.Try) {
    lowerExprNoScope(state, expr.left);
    if (expr.op == 1) lowerStmtNoScope(state, expr.right);
    else lowerExprNoScope(state, expr.right);
    return;
  }
  if (k == NodeKind.Match) {
    lowerExprNoScope(state, expr.left);
    let arm = expr.firstChild;
    while (arm != null) {
      lowerExprNoScope(state, arm.extra);
      lowerStmtNoScope(state, arm.right);
      arm = arm.next;
    }
    return;
  }
  if (k == NodeKind.RecordLit) {
    let ch = expr.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Spread) {
        lowerExprNoScope(state, ch.left);
      } else {
        lowerExprNoScope(state, ch.right);
      }
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Cast || k == NodeKind.Is) {
    lowerExprNoScope(state, expr.left);
    return;
  }
  lowerExprNoScope(state, expr.left);
  lowerExprNoScope(state, expr.right);
  lowerExprNoScope(state, expr.extra);
  let ch = expr.firstChild;
  while (ch != null) {
    lowerExprNoScope(state, ch);
    ch = ch.next;
  }
}

function lowerStmtNoScope(state: ReactiveState, stmt: AstNode?): void {
  if (stmt == null) return;
  let k = stmt.kind;
  if (k == NodeKind.Block) {
    lowerBlockInScope(state, stmt, null, null, null, 0, true);
    return;
  }
  if (k == NodeKind.Effect) {
    let body = stmt.right;
    if (body != null) {
      lowerBlockInScope(state, body, null, null, null, 0, true);
    }
    stmt.kind = NodeKind.Block;
    stmt.right = null;
    if (body != null) stmt.firstChild = body.firstChild;
    else stmt.firstChild = null;
    return;
  }
  if (k == NodeKind.Signal || k == NodeKind.Derived) {
    lowerExprNoScope(state, stmt.right);
    stmt.kind = NodeKind.Let;
    return;
  }
  if (k == NodeKind.ExprStmt || k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
    lowerExprNoScope(state, stmt.left);
    return;
  }
  if (k == NodeKind.Let) {
    lowerExprNoScope(state, stmt.right);
    return;
  }
  if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
    lowerExprNoScope(state, stmt.left);
    lowerStmtNoScope(state, stmt.right);
    lowerStmtNoScope(state, stmt.extra);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn || k == NodeKind.With) {
    lowerExprNoScope(state, stmt.left);
    lowerStmtNoScope(state, stmt.right);
    return;
  }
  if (k == NodeKind.For) {
    lowerStmtNoScope(state, stmt.extra);
    lowerExprNoScope(state, stmt.left);
    lowerExprNoScope(state, stmt.right);
    lowerStmtNoScope(state, stmt.firstChild);
    return;
  }
  if (k == NodeKind.Match) {
    lowerExprNoScope(state, stmt.left);
    let arm = stmt.firstChild;
    while (arm != null) {
      lowerExprNoScope(state, arm.extra);
      lowerStmtNoScope(state, arm.right);
      arm = arm.next;
    }
    return;
  }
  if (k == NodeKind.Try || k == NodeKind.Defer) {
    lowerStmtNoScope(state, stmt.left);
    lowerStmtNoScope(state, stmt.right);
    return;
  }
}

function astHasReactiveNode(node: AstNode?, depth: i32): bool {
  if (node == null || depth > 128) return false;
  let k = node.kind;
  if (k == NodeKind.Signal || k == NodeKind.Derived || k == NodeKind.Effect) return true;
  if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Cast || k == NodeKind.Is) {
    return astHasReactiveNode(node.left, depth + 1);
  }
  if (node.left != null && astHasReactiveNode(node.left, depth + 1)) return true;
  if (node.right != null && astHasReactiveNode(node.right, depth + 1)) return true;
  if (node.extra != null && astHasReactiveNode(node.extra, depth + 1)) return true;
  let ch = node.firstChild;
  while (ch != null) {
    if (astHasReactiveNode(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

export function lowerReactiveBlock(blk: AstNode): void {
  if (!astHasReactiveNode(blk, 0)) return;
  let state = new ReactiveState();
  lowerBlockInScope(state, blk, null, null, null, 0, true);
}

export function lowerReactiveStmt(stmt: AstNode?): void {
  if (stmt == null || !astHasReactiveNode(stmt, 0)) return;
  let state = new ReactiveState();
  lowerStmtNoScope(state, stmt);
}
