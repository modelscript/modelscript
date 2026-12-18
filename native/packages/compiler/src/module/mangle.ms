// SPDX-License-Identifier: AGPL-3.0-or-later
// Private and shadowed symbol name mangling for multi-file module linking.
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, NodeKind } from "../ir/ast";
import { TK_IN } from "../parse/tokens";

export class PrivateSymbol {
  oldPtr: usize;
  oldLen: i32;
  newPtr: usize;
  newLen: i32;
  next: usize;
}

export class ShadowedSymbol {
  ptr: usize;
  len: i32;
  next: usize;
}

export function makeMangledName(modId: i32, name: StringView): StringView {
  let buf = alloc(name.len + 16) as u8*;
  buf[0] = '_' as u8;
  buf[1] = 'm' as u8;
  let pos: isize = 2;
  if (modId == 0) {
    buf[2] = '0' as u8;
    pos = 3;
  } else {
    let tmp = alloc(12) as u8*;
    let ti = 0;
    let v = modId;
    while (v > 0) {
      tmp[ti] = ('0' + (v % 10)) as u8;
      ti += 1;
      v = v / 10;
    }
    while (ti > 0) {
      ti -= 1;
      buf[pos] = tmp[ti];
      pos += 1;
    }
  }
  buf[pos] = '_' as u8;
  pos += 1;
  if (name.len > 0) copyBytes((buf as usize) + (pos as usize), name.data as usize, name.len);
  return StringView.fromBytes(buf, pos + name.len);
}

export function findPrivateSymbol(head: usize, name: StringView): usize {
  let cur = head;
  while (cur != 0) {
    let ps = cur as PrivateSymbol;
    if (bytesSliceEqual(ps.oldPtr, ps.oldLen, name.data as usize, name.len)) return cur;
    cur = ps.next;
  }
  return 0;
}

export function isShadowed(shadowHead: usize, name: StringView): bool {
  let cur = shadowHead;
  while (cur != 0) {
    let ss = cur as ShadowedSymbol;
    if (bytesSliceEqual(ss.ptr, ss.len, name.data as usize, name.len)) return true;
    cur = ss.next;
  }
  return false;
}

function pushShadow(shadowHead: usize, name: StringView): usize {
  if (name.len <= 0 || (name.data as usize) == 0) return shadowHead;
  let ssPtr = scratchAlloc(sizeof(ShadowedSymbol));
  let ss = ssPtr as ShadowedSymbol;
  ss.ptr = name.data as usize;
  ss.len = name.len as i32;
  ss.next = shadowHead;
  return ssPtr;
}

function rewriteNodeSymbol(node: AstNode, privHead: usize, shadowHead: usize): void {
  if (node.nameLen <= 0) return;
  let name = node.nameView();
  if (isShadowed(shadowHead, name)) return;
  let psPtr = findPrivateSymbol(privHead, name);
  if (psPtr != 0) {
    let ps = psPtr as PrivateSymbol;
    node.namePtr = ps.newPtr;
    node.nameLen = ps.newLen;
  }
}

function mangleChildren(firstChild: AstNode?, privHead: usize, shadowHead: usize): void {
  let c = firstChild;
  while (c != null) {
    let nxt = c.next;
    mangleNodeRefs(c, privHead, shadowHead);
    c = nxt;
  }
}

function mangleParamsWithShadow(firstParam: AstNode?, privHead: usize, shadowHead: usize): usize {
  let shadow = shadowHead;
  let p = firstParam;
  while (p != null) {
    let nxt = p.next;
    mangleNodeRefs(p, privHead, shadowHead);
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      shadow = pushShadow(shadow, p.nameView());
    }
    p = nxt;
  }
  return shadow;
}

function mangleNodeRefs(node: AstNode, privHead: usize, shadowHead: usize): void {
  let k = node.kind;
  if (k == NodeKind.Ident) {
    rewriteNodeSymbol(node, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.TypeNamed) {
    if (node.op == 0) rewriteNodeSymbol(node, privHead, shadowHead);
    mangleChildren(node.firstChild, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Param || k == NodeKind.MmioField) {
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Newtype) {
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    mangleAstRefs(node.right, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Fn || k == NodeKind.MacroFn) {
    mangleAstRefs(node.extra, privHead, shadowHead);
    mangleAstRefs(node.throwsType, privHead, shadowHead);
    let mark = scratchMark();
    defer scratchReset(mark);
    let fnShadow = mangleParamsWithShadow(node.firstChild, privHead, shadowHead);
    mangleChildren(node.typeNode, privHead, fnShadow);
    mangleAstRefs(node.right, privHead, fnShadow);
    return;
  }
  if (k == NodeKind.Lambda) {
    let mark = scratchMark();
    defer scratchReset(mark);
    let lamShadow = mangleParamsWithShadow(node.firstChild, privHead, shadowHead);
    mangleAstRefs(node.right, privHead, lamShadow);
    return;
  }
  if (k == NodeKind.Block) {
    let mark = scratchMark();
    defer scratchReset(mark);
    let blkShadow = shadowHead;
    let c = node.firstChild;
    while (c != null) {
      let nxt = c.next;
      mangleNodeRefs(c, privHead, blkShadow);
      if ((c.kind == NodeKind.Let || c.kind == NodeKind.Signal || c.kind == NodeKind.Derived) && c.nameLen > 0) {
        blkShadow = pushShadow(blkShadow, c.nameView());
      }
      c = nxt;
    }
    return;
  }
  if (k == NodeKind.RecordLit) {
    rewriteNodeSymbol(node, privHead, shadowHead);
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleAstRefs(node.extra, privHead, shadowHead);
    mangleChildren(node.firstChild, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Struct || k == NodeKind.Class) {
    mangleAstRefs(node.right, privHead, shadowHead);
    mangleChildren(node.firstChild, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.ArrayLit || k == NodeKind.Template || k == NodeKind.SymBlock || k == NodeKind.Trait || k == NodeKind.Enum || k == NodeKind.Mmio) {
    mangleChildren(node.firstChild, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Impl || k == NodeKind.MmioReg) {
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    mangleChildren(node.firstChild, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Metaclass || k == NodeKind.Entity) {
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleChildren(node.firstChild, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Match) {
    mangleAstRefs(node.left, privHead, shadowHead);
    let c = node.firstChild;
    while (c != null) {
      let nxt = c.next;
      if (c.kind == NodeKind.Prop && c.extLen > 0) {
        let mark = scratchMark();
        defer scratchReset(mark);
        let armShadow = pushShadow(shadowHead, StringView.new(c.extPtr, c.extLen));
        mangleAstRefs(c.typeNode, privHead, armShadow);
        mangleAstRefs(c.left, privHead, armShadow);
        mangleAstRefs(c.right, privHead, armShadow);
      } else {
        mangleNodeRefs(c, privHead, shadowHead);
      }
      c = nxt;
    }
    return;
  }
  if (k == NodeKind.Prop) {
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleAstRefs(node.right, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.GlobalLet || k == NodeKind.Let || k == NodeKind.Field || k == NodeKind.Signal || k == NodeKind.Derived) {
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    mangleAstRefs(node.right, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Effect) {
    mangleAstRefs(node.right, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.NewExpr) {
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    mangleAstRefs(node.extra, privHead, shadowHead);
    mangleChildren(node.firstChild, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.DeleteStmt) {
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleAstRefs(node.extra, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Cast || k == NodeKind.Is) {
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleAstRefs(node.typeNode, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Return || k == NodeKind.ExprStmt || k == NodeKind.Unary || k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Defer || k == NodeKind.Spread || k == NodeKind.PathRec || k == NodeKind.PathInv || k == NodeKind.Contract) {
    mangleAstRefs(node.left, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.If || k == NodeKind.Ternary || k == NodeKind.ComptimeIf || k == NodeKind.Slice) {
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleAstRefs(node.right, privHead, shadowHead);
    mangleAstRefs(node.extra, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Comp) {
    mangleAstRefs(node.right, privHead, shadowHead);
    let mark = scratchMark();
    defer scratchReset(mark);
    let cShadow = shadowHead;
    if (node.nameLen > 0) cShadow = pushShadow(cShadow, node.nameView());
    mangleAstRefs(node.left, privHead, cShadow);
    mangleAstRefs(node.extra, privHead, cShadow);
    return;
  }
  if (k == NodeKind.Query) {
    mangleAstRefs(node.left, privHead, shadowHead);
    let mark = scratchMark();
    defer scratchReset(mark);
    let qShadow = shadowHead;
    if (node.nameLen > 0) qShadow = pushShadow(qShadow, node.nameView());
    let qc = node.firstChild;
    while (qc != null) {
      let nxt = qc.next;
      mangleAstRefs(qc.typeNode, privHead, qShadow);
      if (qc.op == 6 && qc.nameLen == 0) {
        let e6 = qc.left;
        if (e6 != null && e6.kind == NodeKind.Binary && e6.op == TK_IN) {
          let vId = e6.left;
          if (vId != null && vId.kind == NodeKind.Ident) {
            mangleAstRefs(e6.right, privHead, qShadow);
            if (vId.nameLen > 0) qShadow = pushShadow(qShadow, vId.nameView());
            qc = nxt;
            continue;
          }
        }
      }
      mangleAstRefs(qc.left, privHead, qShadow);
      if ((qc.op == 2 || qc.op == 8) && qc.nameLen > 0) {
        qShadow = pushShadow(qShadow, qc.nameView());
      }
      mangleAstRefs(qc.right, privHead, qShadow);
      if (qc.nameLen > 0 && (qc.op == 6 || qc.op == 7)) {
        qShadow = pushShadow(qShadow, qc.nameView());
      }
      qc = nxt;
    }
    mangleAstRefs(node.right, privHead, qShadow);
    return;
  }
  if (k == NodeKind.Throw || k == NodeKind.Await) {
    mangleAstRefs(node.left, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.Try) {
    mangleAstRefs(node.left, privHead, shadowHead);
    let r = node.right;
    if ((node.op == 1 || node.op == 3) && node.nameLen > 0) {
      let mark = scratchMark();
      defer scratchReset(mark);
      let tryShadow = pushShadow(shadowHead, node.nameView());
      mangleAstRefs(r, privHead, tryShadow);
    } else if (r != null) {
      mangleAstRefs(r, privHead, shadowHead);
    }
    return;
  }
  if (k == NodeKind.ForIn) {
    mangleAstRefs(node.left, privHead, shadowHead);
    let mark = scratchMark();
    defer scratchReset(mark);
    let fiShadow = shadowHead;
    if (node.nameLen > 0) fiShadow = pushShadow(fiShadow, node.nameView());
    mangleAstRefs(node.right, privHead, fiShadow);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.Binary || k == NodeKind.Assign || k == NodeKind.Index || k == NodeKind.With || k == NodeKind.Coalesce || k == NodeKind.Range) {
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleAstRefs(node.right, privHead, shadowHead);
    return;
  }
  if (k == NodeKind.For) {
    let mark = scratchMark();
    defer scratchReset(mark);
    let forShadow = shadowHead;
    let ex = node.extra;
    mangleAstRefs(ex, privHead, forShadow);
    if (ex != null && ex.kind == NodeKind.Let && ex.nameLen > 0) {
      forShadow = pushShadow(forShadow, ex.nameView());
    }
    mangleAstRefs(node.left, privHead, forShadow);
    mangleAstRefs(node.right, privHead, forShadow);
    mangleAstRefs(node.firstChild, privHead, forShadow);
    return;
  }
  if (k == NodeKind.Call || k == NodeKind.Jump) {
    mangleAstRefs(node.left, privHead, shadowHead);
    mangleAstRefs(node.extra, privHead, shadowHead);
    mangleChildren(node.firstChild, privHead, shadowHead);
    if (k == NodeKind.Jump) mangleAstRefs(node.right, privHead, shadowHead);
  }
}

export function mangleAstRefs(node: AstNode?, privHead: usize, shadowHead: usize): void {
  if (node == null || privHead == 0) return;
  mangleNodeRefs(node, privHead, shadowHead);
}
