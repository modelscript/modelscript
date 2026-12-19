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

@alloc(ManualScratch)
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

function mangleTypeParamsWithShadow(tpHead: AstNode?, privHead: usize, shadowHead: usize): usize {
  let shadow = shadowHead;
  let tp = tpHead;
  while (tp != null) {
    let nxt = tp.next;
    mangleChildren(tp.typeNode, privHead, shadowHead);
    if (tp.nameLen > 0) {
      shadow = pushShadow(shadow, tp.nameView());
    }
    tp = nxt;
  }
  return shadow;
}

function pushDestructureShadows(firstChild: AstNode?, shadowHead: usize): usize {
  let shadow = shadowHead;
  let ch = firstChild;
  while (ch != null) {
    let nxt = ch.next;
    if ((ch.kind == NodeKind.Ident || ch.kind == NodeKind.Prop) && ch.nameLen > 0) {
      shadow = pushShadow(shadow, ch.nameView());
    }
    ch = nxt;
  }
  return shadow;
}

function mangleParamsWithShadow(firstParam: AstNode?, privHead: usize, shadowHead: usize): usize {
  let shadow = shadowHead;
  let p = firstParam;
  while (p != null) {
    let nxt = p.next;
    mangleNodeRefs(p, privHead, shadow);
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      shadow = pushShadow(shadow, p.nameView());
    }
    p = nxt;
  }
  return shadow;
}

@alloc(ManualScratch)
function mangleNodeRefs(node: AstNode, privHead: usize, shadowHead: usize): void {
  let k = node.kind;
  switch (k) {
    case NodeKind.Ident: {
      rewriteNodeSymbol(node, privHead, shadowHead);
      return;
    }
    case NodeKind.TypeNamed: {
      if (node.op == 0) rewriteNodeSymbol(node, privHead, shadowHead);
      mangleAstRefs(node.right, privHead, shadowHead);
      mangleChildren(node.firstChild, privHead, shadowHead);
      return;
    }
    case NodeKind.Param:
    case NodeKind.MmioField: {
      mangleChildren(node.typeNode, privHead, shadowHead);
      if (k == NodeKind.Param) mangleAstRefs(node.right, privHead, shadowHead);
      return;
    }
    case NodeKind.Newtype: {
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      mangleAstRefs(node.right, privHead, shadowHead);
      return;
    }
    case NodeKind.Fn:
    case NodeKind.MacroFn: {
      let mark = scratchMark();
      try {
        let tpShadow = mangleTypeParamsWithShadow(node.left, privHead, shadowHead);
        mangleAstRefs(node.extra, privHead, tpShadow);
        mangleAstRefs(node.throwsType, privHead, tpShadow);
        let fnShadow = mangleParamsWithShadow(node.firstChild, privHead, tpShadow);
        mangleChildren(node.typeNode, privHead, fnShadow);
        mangleAstRefs(node.right, privHead, fnShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Lambda: {
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      let mark = scratchMark();
      try {
        let lamShadow = mangleParamsWithShadow(node.firstChild, privHead, shadowHead);
        mangleAstRefs(node.right, privHead, lamShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Block: {
      let mark = scratchMark();
      try {
        let blkShadow = shadowHead;
        let c = node.firstChild;
        while (c != null) {
          let nxt = c.next;
          mangleNodeRefs(c, privHead, blkShadow);
          if (c.kind == NodeKind.Let || c.kind == NodeKind.Signal || c.kind == NodeKind.Derived) {
            if (c.nameLen > 0) blkShadow = pushShadow(blkShadow, c.nameView());
            if (c.firstChild != null) blkShadow = pushDestructureShadows(c.firstChild, blkShadow);
          }
          c = nxt;
        }
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.RecordLit: {
      rewriteNodeSymbol(node, privHead, shadowHead);
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleChildren(node.extra, privHead, shadowHead);
      mangleChildren(node.firstChild, privHead, shadowHead);
      return;
    }
    case NodeKind.Struct:
    case NodeKind.Class: {
      let mark = scratchMark();
      try {
        let scShadow = mangleTypeParamsWithShadow(node.left, privHead, shadowHead);
        mangleAstRefs(node.right, privHead, scShadow);
        mangleChildren(node.typeNode, privHead, scShadow);
        mangleChildren(node.firstChild, privHead, scShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Trait: {
      let mark = scratchMark();
      try {
        let trShadow = mangleTypeParamsWithShadow(node.left, privHead, shadowHead);
        mangleChildren(node.typeNode, privHead, trShadow);
        mangleChildren(node.firstChild, privHead, trShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Enum: {
      let mark = scratchMark();
      try {
        let enShadow = mangleTypeParamsWithShadow(node.left, privHead, shadowHead);
        mangleChildren(node.firstChild, privHead, enShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.ArrayLit:
    case NodeKind.Template:
    case NodeKind.SymBlock:
    case NodeKind.Mmio: {
      mangleChildren(node.firstChild, privHead, shadowHead);
      return;
    }
    case NodeKind.Impl: {
      let mark = scratchMark();
      try {
        let imShadow = mangleTypeParamsWithShadow(node.left, privHead, shadowHead);
        rewriteNodeSymbol(node, privHead, imShadow);
        mangleAstRefs(node.typeNode, privHead, imShadow);
        mangleChildren(node.firstChild, privHead, imShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.MmioReg: {
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      mangleChildren(node.firstChild, privHead, shadowHead);
      return;
    }
    case NodeKind.Metaclass:
    case NodeKind.Entity: {
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleChildren(node.firstChild, privHead, shadowHead);
      return;
    }
    case NodeKind.Match: {
      mangleAstRefs(node.left, privHead, shadowHead);
      let mark = scratchMark();
      try {
        let c = node.firstChild;
        while (c != null) {
          let nxt = c.next;
          if (c.kind == NodeKind.Prop) {
            let armMark = scratchMark();
            let armShadow = shadowHead;
            if (c.op == 3) {
              let alt = c.firstChild;
              while (alt != null) {
                let altNxt = alt.next;
                mangleAstRefs(alt.typeNode, privHead, shadowHead);
                mangleAstRefs(alt.left, privHead, shadowHead);
                if (alt.extLen > 0) {
                  armShadow = pushShadow(armShadow, StringView.new(alt.extPtr, alt.extLen));
                }
                if (alt.firstChild != null) {
                  armShadow = pushDestructureShadows(alt.firstChild, armShadow);
                }
                alt = altNxt;
              }
            } else {
              mangleAstRefs(c.typeNode, privHead, shadowHead);
              mangleAstRefs(c.left, privHead, shadowHead);
              if (c.extLen > 0) {
                armShadow = pushShadow(armShadow, StringView.new(c.extPtr, c.extLen));
              }
              if (c.firstChild != null) {
                armShadow = pushDestructureShadows(c.firstChild, armShadow);
              }
            }
            mangleAstRefs(c.extra, privHead, armShadow);
            mangleAstRefs(c.right, privHead, armShadow);
            scratchReset(armMark);
          } else {
            mangleNodeRefs(c, privHead, shadowHead);
          }
          c = nxt;
        }
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Prop: {
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleAstRefs(node.right, privHead, shadowHead);
      return;
    }
    case NodeKind.GlobalLet:
    case NodeKind.Let:
    case NodeKind.Field:
    case NodeKind.Signal:
    case NodeKind.Derived: {
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      mangleAstRefs(node.right, privHead, shadowHead);
      return;
    }
    case NodeKind.Effect: {
      mangleAstRefs(node.right, privHead, shadowHead);
      return;
    }
    case NodeKind.NewExpr: {
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      mangleAstRefs(node.extra, privHead, shadowHead);
      mangleChildren(node.firstChild, privHead, shadowHead);
      return;
    }
    case NodeKind.DeleteStmt: {
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleAstRefs(node.extra, privHead, shadowHead);
      return;
    }
    case NodeKind.Cast:
    case NodeKind.Is: {
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleAstRefs(node.typeNode, privHead, shadowHead);
      return;
    }
    case NodeKind.Member: {
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleChildren(node.extra, privHead, shadowHead);
      return;
    }
    case NodeKind.Return:
    case NodeKind.ExprStmt:
    case NodeKind.Unary:
    case NodeKind.OptMember:
    case NodeKind.Defer:
    case NodeKind.Spread:
    case NodeKind.PathRec:
    case NodeKind.PathInv:
    case NodeKind.Contract:
    case NodeKind.Throw:
    case NodeKind.Await: {
      mangleAstRefs(node.left, privHead, shadowHead);
      return;
    }
    case NodeKind.If:
    case NodeKind.Ternary:
    case NodeKind.ComptimeIf:
    case NodeKind.Slice: {
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleAstRefs(node.right, privHead, shadowHead);
      mangleAstRefs(node.extra, privHead, shadowHead);
      if (k == NodeKind.Slice) mangleChildren(node.firstChild, privHead, shadowHead);
      return;
    }
    case NodeKind.Comp: {
      mangleAstRefs(node.right, privHead, shadowHead);
      let mark = scratchMark();
      try {
        let cShadow = shadowHead;
        if (node.nameLen > 0) cShadow = pushShadow(cShadow, node.nameView());
        mangleAstRefs(node.left, privHead, cShadow);
        mangleAstRefs(node.extra, privHead, cShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Query: {
      mangleAstRefs(node.left, privHead, shadowHead);
      let mark = scratchMark();
      try {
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
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Try: {
      mangleAstRefs(node.left, privHead, shadowHead);
      let r = node.right;
      if ((node.op == 1 || node.op == 3) && node.nameLen > 0) {
        let mark = scratchMark();
        try {
          let tryShadow = pushShadow(shadowHead, node.nameView());
          mangleAstRefs(r, privHead, tryShadow);
        } finally {
          scratchReset(mark);
        }
      } else if (r != null) {
        mangleAstRefs(r, privHead, shadowHead);
      }
      return;
    }
    case NodeKind.ForIn: {
      mangleAstRefs(node.left, privHead, shadowHead);
      let mark = scratchMark();
      try {
        let fiShadow = shadowHead;
        if (node.nameLen > 0) fiShadow = pushShadow(fiShadow, node.nameView());
        if (node.firstChild != null) fiShadow = pushDestructureShadows(node.firstChild, fiShadow);
        mangleAstRefs(node.right, privHead, fiShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.While:
    case NodeKind.Binary:
    case NodeKind.Assign:
    case NodeKind.Index:
    case NodeKind.With:
    case NodeKind.Coalesce:
    case NodeKind.Range: {
      mangleAstRefs(node.left, privHead, shadowHead);
      mangleAstRefs(node.right, privHead, shadowHead);
      return;
    }
    case NodeKind.For: {
      let mark = scratchMark();
      try {
        let forShadow = shadowHead;
        let ex = node.extra;
        mangleAstRefs(ex, privHead, forShadow);
        if (ex != null && ex.kind == NodeKind.Let) {
          if (ex.nameLen > 0) forShadow = pushShadow(forShadow, ex.nameView());
          if (ex.firstChild != null) forShadow = pushDestructureShadows(ex.firstChild, forShadow);
        }
        mangleAstRefs(node.left, privHead, forShadow);
        mangleAstRefs(node.right, privHead, forShadow);
        mangleAstRefs(node.firstChild, privHead, forShadow);
        return;
      } finally {
        scratchReset(mark);
      }
    }
    case NodeKind.Call:
    case NodeKind.Jump: {
      mangleAstRefs(node.left, privHead, shadowHead);
      if (k == NodeKind.Call) mangleChildren(node.extra, privHead, shadowHead);
      else mangleAstRefs(node.extra, privHead, shadowHead);
      mangleChildren(node.firstChild, privHead, shadowHead);
      if (k == NodeKind.Jump) mangleAstRefs(node.right, privHead, shadowHead);
      return;
    }
    default:
      break;
  }
}

export function mangleAstRefs(node: AstNode?, privHead: usize, shadowHead: usize): void {
  if (node == null || privHead == 0) return;
  mangleNodeRefs(node, privHead, shadowHead);
}
