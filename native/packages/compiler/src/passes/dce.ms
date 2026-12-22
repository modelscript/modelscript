// SPDX-License-Identifier: AGPL-3.0-or-later
// Whole-program reachability dead-code elimination (DCE) for both `declare` host imports and defined functions.
//
// Starts from exported functions (`export`, `main`, `_start`) and global initializers, then transitively marks
// functions referenced by `Ident` (exact name) or `Member` (hoisted method suffix `_<name>`). Runs before
// checking (so wasm function indices are assigned densely with zero remapping).
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import {
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_PERCENT,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";

function isRootFn(d: AstNode): bool {
  if (d.isExport() && d.fileId <= 1) return true; // exported from entry or single-file AST
  if (d.hasName(String.fromCString("main" as usize))) return true;
  if (d.hasName(String.fromCString("_start" as usize))) return true;
  return false;
}

class DceTypeEntry {
  node: AstNode;
  used: bool;
  next: DceTypeEntry?;
  qNext: DceTypeEntry?;
}

class DceFnEntry {
  node: AstNode;
  used: bool;
  ownerType: DceTypeEntry?;
  next: DceFnEntry?;
  qNext: DceFnEntry?;
}

class DceMethodNameEntry {
  name: String;
  next: DceMethodNameEntry?;
}

class DcePass {
  private prog: AstNode;
  private typesHead: DceTypeEntry?;
  private typesTail: DceTypeEntry?;
  private typeQHead: DceTypeEntry?;
  private typeQTail: DceTypeEntry?;
  private fnsHead: DceFnEntry?;
  private fnsTail: DceFnEntry?;
  private qHead: DceFnEntry?;
  private qTail: DceFnEntry?;
  private seenMethods: DceMethodNameEntry?;
  private seenAlloc: bool;
  private seenOpAdd: bool;
  private seenOpSub: bool;
  private seenOpMul: bool;
  private seenOpDiv: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.typesHead = null;
    this.typesTail = null;
    this.typeQHead = null;
    this.typeQTail = null;
    this.fnsHead = null;
    this.fnsTail = null;
    this.qHead = null;
    this.qTail = null;
    this.seenMethods = null;
    this.seenAlloc = false;
    this.seenOpAdd = false;
    this.seenOpSub = false;
    this.seenOpMul = false;
    this.seenOpDiv = false;
  }

  private findType(name: String): DceTypeEntry? {
    let t = this.typesHead;
    while (t != null) {
      if (t.node.hasName(name)) return t;
      t = t.next;
    }
    return null;
  }

  private markTypeEntryUsed(t: DceTypeEntry): void {
    if (t.used) return;
    t.used = true;
    t.qNext = null;
    let qt = this.typeQTail;
    if (qt == null) {
      this.typeQHead = t;
      this.typeQTail = t;
    } else {
      qt.qNext = t;
      this.typeQTail = t;
    }
  }

  private markTypeUsed(name: String): void {
    if (name.len <= 0) return;
    let t = this.findType(name);
    if (t != null) this.markTypeEntryUsed(t);
  }

  private hasSeenMethod(name: String): bool {
    let cur = this.seenMethods;
    while (cur != null) {
      if (cur.name.equals(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  private markFn(e: DceFnEntry): void {
    if (e.used) return;
    e.used = true;
    e.qNext = null;
    let qt = this.qTail;
    if (qt == null) {
      this.qHead = e;
      this.qTail = e;
    } else {
      qt.qNext = e;
      this.qTail = e;
    }
  }

  private markAlloc(): void {
    if (this.seenAlloc) return;
    this.seenAlloc = true;
    this.markByExactName(String.fromCString("alloc" as usize));
  }

  private markByExactName(name: String): void {
    let e = this.fnsHead;
    while (e != null) {
      if (!e.used) {
        if (e.node.hasName(name)) {
          this.markFn(e);
        }
      }
      e = e.next;
    }
  }

  // Type-aware match for hoisted methods `<Type>_<member>` (only when `<Type>` is used) and
  // conservative match for unowned/impl methods (`extLen == 0`, `<Trait>__<Type>__<member>`).
  private markByMethodSuffix(name: String): void {
    if (this.hasSeenMethod(name)) return;
    this.seenMethods = DceMethodNameEntry { name: name, next: this.seenMethods };

    let nameLen = name.len as i32;
    let e = this.fnsHead;
    while (e != null) {
      if (!e.used) {
        let d = e.node;
        let owner = e.ownerType;
        if (owner != null) {
          if (owner.used) {
            let tLen = owner.node.nameLen;
            unsafe { if (
              d.nameLen == tLen + 1 + nameLen &&
              (d.namePtr as u8*)[tLen] == ('_' as u8) &&
              d.nameView().startsWith(owner.node.nameView()) &&
              d.nameView().endsWith(name)
            ) {
              this.markFn(e);
            } else if (
              d.nameLen > tLen + 1 + nameLen + 6 &&
              (d.namePtr as u8*)[tLen] == ('_' as u8) &&
              bytesSliceEqual(d.namePtr, tLen, owner.node.namePtr, tLen) &&
              bytesSliceEqual(d.namePtr + ((tLen + 1) as usize), nameLen, name.data as usize, nameLen) &&
              bytesSliceEqual(d.namePtr + ((tLen + 1 + nameLen) as usize), 6, "__ov__" as usize, 6)
            ) {
              // Keep overloaded operator methods (`<Owner>_<op>__ov__<Rhs>`) alive.
              this.markFn(e);
            } }
          }
        } else if (d.nameLen > nameLen + 1) {
          let sepPos = d.nameLen - nameLen - 1;
          unsafe { if ((d.namePtr as u8*)[sepPos] == ('_' as u8) && d.nameView().endsWith(name)) {
            this.markFn(e);
          } else {
            let ovNeed = nameLen + 7; // `_<name>__ov__`
            let i = 0;
            while (i + ovNeed < d.nameLen) {
              if (
                (d.namePtr as u8*)[i] == ('_' as u8) &&
                bytesSliceEqual(d.namePtr + ((i + 1) as usize), nameLen, name.data as usize, nameLen) &&
                bytesSliceEqual(d.namePtr + ((i + 1 + nameLen) as usize), 6, "__ov__" as usize, 6)
              ) {
                this.markFn(e);
                break;
              }
              i += 1;
            }
          } }
        }
      }
      e = e.next;
    }
  }

  private markByOpKind(opKind: i32): void {
    switch (opKind) {
      case 0: {
        if (this.seenOpAdd) return;
        this.seenOpAdd = true;
        this.markByMethodSuffix(String.fromCString("add" as usize));
        break;
      }
      case 1: {
        if (this.seenOpSub) return;
        this.seenOpSub = true;
        this.markByMethodSuffix(String.fromCString("sub" as usize));
        break;
      }
      case 2: {
        if (this.seenOpMul) return;
        this.seenOpMul = true;
        this.markByMethodSuffix(String.fromCString("mul" as usize));
        break;
      }
      case 3: {
        if (this.seenOpDiv) return;
        this.seenOpDiv = true;
        this.markByMethodSuffix(String.fromCString("div" as usize));
        break;
      }
    }
  }

  // `check/index.ms` verifies `override` methods against their nearest overridden ancestor method.
  // Keep that ancestor method alive if a subclass override is kept (e.g. via virtual dispatch).
  private markOverriddenBaseMethod(e: DceFnEntry): void {
    let owner = e.ownerType;
    if (owner == null) return;
    let d = e.node;
    let tLen = owner.node.nameLen;
    unsafe { if (d.nameLen <= tLen + 1 || (d.namePtr as u8*)[tLen] != ('_' as u8) || !d.nameView().startsWith(owner.node.nameView())) {
      return;
    } }
    let mName = d.nameView().slice(tLen + 1, d.nameLen);
    let mLen = mName.len as i32;
    let curType: DceTypeEntry = owner;
    let steps = 0;
    while (steps < 32) {
      let baseTy = curType.node.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      let anc = this.findType(baseTy.nameView());
      if (anc == null || anc == curType) break;
      let ancName = anc.node.nameView();
      let ancLen = anc.node.nameLen;
      let needLen = ancLen + 1 + mLen;
      let f = this.fnsHead;
      while (f != null) {
        let fd = f.node;
        unsafe { if (
          fd.nameLen == needLen &&
          (fd.namePtr as u8*)[ancLen] == ('_' as u8) &&
          fd.nameView().startsWith(ancName) &&
          fd.nameView().endsWith(mName)
        ) {
          this.markFn(f);
          return;
        } }
        f = f.next;
      }
      curType = anc;
      steps += 1;
    }
  }

  private processUsedType(t: DceTypeEntry): void {
    let td = t.node;
    let tk = td.kind;
    switch (tk) {
      case NodeKind.Class: {
        let r = td.right;
        if (r != null) this.scanRefs(r, 0);
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let fc = td.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
        break;
      }
      case NodeKind.Struct: {
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let fc = td.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
        break;
      }
      case NodeKind.Entity:
      case NodeKind.Metaclass: {
        let l = td.left;
        if (l != null) this.scanRefs(l, 0);
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let fc = td.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
        break;
      }
      case NodeKind.Newtype: {
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let r = td.right;
        if (r != null) this.scanRefs(r, 0);
        break;
      }
      default: {}
    }

    let tName = td.nameView();
    let tLen = td.nameLen;
    let e = this.fnsHead;
    while (e != null) {
      if (!e.used && e.ownerType == t) {
        let d = e.node;
        unsafe { if (d.nameLen > tLen + 1 && (d.namePtr as u8*)[tLen] == ('_' as u8) && d.nameView().startsWith(tName)) {
          let suffix = d.nameView().slice(tLen + 1, d.nameLen);
          if (this.hasSeenMethod(suffix)) {
            this.markFn(e);
          }
        } }
      }
      e = e.next;
    }
  }

  private scanRefs(startNode: AstNode?, depth: i32): void {
    if (depth > 256) return;
    let p = startNode;
    while (p != null) {
      let n = p;
      let k = n.kind;
      if (k == NodeKind.Ident && n.nameLen > 0) {
        let nm = n.nameView();
        this.markByExactName(nm);
        let nt = this.findType(nm);
        if (nt != null && nt.node.kind == NodeKind.Newtype) {
          this.markTypeEntryUsed(nt);
        }
      } else if ((k == NodeKind.Member || k == NodeKind.OptMember) && n.nameLen > 0) {
        this.markByMethodSuffix(n.nameView());
        let nl = n.left;
        if (nl != null && nl.kind == NodeKind.Ident && nl.nameLen > 0) {
          this.markTypeUsed(nl.nameView());
        }
      } else if (k == NodeKind.TypeNamed && n.nameLen > 0) {
        this.markTypeUsed(n.nameView());
      } else if (k == NodeKind.RecordLit) {
        this.markAlloc();
        let rl = n.left;
        if (rl != null && rl.kind == NodeKind.Ident && rl.nameLen > 0) {
          this.markTypeUsed(rl.nameView());
        }
      } else if (k == NodeKind.ArrayLit) {
        this.markAlloc();
      } else if (k == NodeKind.Binary) {
        switch (n.op) {
          case TK_PLUS: { this.markByOpKind(0); break; }
          case TK_MINUS: { this.markByOpKind(1); break; }
          case TK_STAR: { this.markByOpKind(2); break; }
          case TK_SLASH: { this.markByOpKind(3); break; }
          case TK_PERCENT: { this.markByMethodSuffix(String.fromCString("rem" as usize)); break; }
          case TK_LT:
          case TK_LTE:
          case TK_GT:
          case TK_GTE: {
            this.markByMethodSuffix(String.fromCString("compare" as usize));
            break;
          }
          case TK_EQEQ:
          case TK_NEQ: {
            this.markByMethodSuffix(String.fromCString("equals" as usize));
            break;
          }
        }
      } else if (k == NodeKind.Unary && n.op == TK_MINUS) {
        this.markByMethodSuffix(String.fromCString("neg" as usize));
      } else if (k == NodeKind.Assign) {
        if (n.op == TK_PLUSEQ) this.markByOpKind(0);
        else if (n.op == TK_MINUSEQ) this.markByOpKind(1);
      }

      if (k == NodeKind.NewExpr || k == NodeKind.Cast || k == NodeKind.Is) {
        let tn0 = n.typeNode;
        if (tn0 != null && tn0.nameLen > 0) {
          this.markTypeUsed(tn0.nameView());
        }
      }
      if (k != NodeKind.Fn && k != NodeKind.Annotation) {
        let tn = n.typeNode;
        if (tn != null) this.scanRefs(tn, depth + 1);
      }
      let l = n.left;
      if (l != null) this.scanRefs(l, depth + 1);
      let r = n.right;
      if (r != null) this.scanRefs(r, depth + 1);
      let ex = n.extra;
      if (
        ex != null &&
        (k == NodeKind.If ||
          k == NodeKind.Ternary ||
          k == NodeKind.For ||
          k == NodeKind.Call ||
          k == NodeKind.Member ||
          k == NodeKind.OptMember ||
          k == NodeKind.RecordLit ||
          k == NodeKind.NewExpr ||
          k == NodeKind.DeleteStmt ||
          k == NodeKind.Slice ||
          k == NodeKind.Comp ||
          k == NodeKind.TypeNamed)
      ) {
        this.scanRefs(ex, depth + 1);
      }
      if (!(k == NodeKind.Prop && n.op == 9)) {
        let fc = n.firstChild;
        if (fc != null) this.scanRefs(fc, depth + 1);
      }
      p = n.next;
    }
  }

  public run(): void {
    let prog = this.prog;
    this.typesHead = null;
    this.typesTail = null;
    this.typeQHead = null;
    this.typeQTail = null;
    this.fnsHead = null;
    this.fnsTail = null;
    this.qHead = null;
    this.qTail = null;
    this.seenMethods = null;
    this.seenAlloc = false;
    this.seenOpAdd = false;
    this.seenOpSub = false;
    this.seenOpMul = false;
    this.seenOpDiv = false;

    // Pass 1a: Register concrete types (`Struct`, `Class`, `Entity`, `Metaclass`, `Newtype`).
    let cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let dk = d.kind;
      if (
        d.nameLen > 0 &&
        (dk == NodeKind.Struct || dk == NodeKind.Class || dk == NodeKind.Entity || dk == NodeKind.Metaclass || dk == NodeKind.Newtype)
      ) {
        if (dk == NodeKind.Entity || dk == NodeKind.Metaclass || dk == NodeKind.Newtype || d.left == null) {
          let te = DceTypeEntry { node: d, used: false, next: null, qNext: null };
          let tt = this.typesTail;
          if (tt == null) {
            this.typesHead = te;
            this.typesTail = te;
          } else {
            tt.next = te;
            this.typesTail = te;
          }
        }
      }
      cur = d.next;
    }

    // Pass 1b: Register all top-level functions and seed root entrypoints.
    cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn) {
        let ownerTy: DceTypeEntry? = null;
        if (!d.isDeclare() && d.extLen > 0) {
          ownerTy = this.findType(d.extView());
        }
        let e = DceFnEntry { node: d, used: false, ownerType: ownerTy, next: null, qNext: null };
        let ft = this.fnsTail;
        if (ft == null) {
          this.fnsHead = e;
          this.fnsTail = e;
        } else {
          ft.next = e;
          this.fnsTail = e;
        }
        if (isRootFn(d)) this.markFn(e);
      }
      cur = d.next;
    }
    if (this.fnsHead == null) return;

    // Pass 2: Scan top-level non-function declarations (GlobalLet initializers, entity symbolic blocks, etc.).
    cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let dk = d.kind;
      if (
        dk == NodeKind.Fn ||
        dk == NodeKind.Struct ||
        dk == NodeKind.Class ||
        dk == NodeKind.Newtype ||
        dk == NodeKind.Trait ||
        dk == NodeKind.Impl ||
        dk == NodeKind.Import
      ) {
        // Functions and types are expanded on demand; traits/impls/imports emit no runtime code.
      } else if (dk == NodeKind.Entity || dk == NodeKind.Metaclass) {
        let hasSym = false;
        let ch = d.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.SymBlock) {
            hasSym = true;
            this.scanRefs(ch.firstChild, 0);
          }
          ch = ch.next;
        }
        if (hasSym && d.nameLen > 0) {
          this.markTypeUsed(d.nameView());
        }
      } else if (dk == NodeKind.GlobalLet) {
        let tn = d.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let r = d.right;
        if (r != null) this.scanRefs(r, 0);
      } else {
        if (dk == NodeKind.RecordLit || dk == NodeKind.ArrayLit) {
          this.markAlloc();
          if (dk == NodeKind.RecordLit) {
            let dl = d.left;
            if (dl != null && dl.kind == NodeKind.Ident && dl.nameLen > 0) {
              this.markTypeUsed(dl.nameView());
            }
          }
        }
        if (dk != NodeKind.Annotation) {
          let tn = d.typeNode;
          if (tn != null) this.scanRefs(tn, 0);
        }
        let l = d.left;
        if (l != null) this.scanRefs(l, 0);
        let r = d.right;
        if (r != null) this.scanRefs(r, 0);
        let ex = d.extra;
        if (ex != null && (dk == NodeKind.If || dk == NodeKind.Ternary || dk == NodeKind.For)) {
          this.scanRefs(ex, 0);
        }
        let fc = d.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
      }
      cur = d.next;
    }

    // Pass 3: Transitive reachability fixed-point over functions and types.
    while (this.qHead != null || this.typeQHead != null) {
      while (this.qHead != null) {
        let e = this.qHead;
        if (e == null) break;
        this.qHead = e.qNext;
        if (this.qHead == null) this.qTail = null;
        let fnNode = e.node;
        if (fnNode.isOverride() && !fnNode.isStatic()) {
          this.markOverriddenBaseMethod(e);
        }
        let fnParams = fnNode.firstChild;
        if (fnParams != null) this.scanRefs(fnParams, 0);
        let fnRet = fnNode.extra;
        if (fnRet != null) this.scanRefs(fnRet, 0);
        let fnThrows = fnNode.throwsType;
        if (fnThrows != null) this.scanRefs(fnThrows, 0);
        let fnBody = fnNode.right;
        if (fnBody != null) this.scanRefs(fnBody, 0);
      }
      while (this.typeQHead != null) {
        let t = this.typeQHead;
        if (t == null) break;
        this.typeQHead = t.qNext;
        if (this.typeQHead == null) this.typeQTail = null;
        this.processUsedType(t);
      }
    }

    // Pass 4: Unlink unreachable functions (both defined and `declare` externs).
    let prev: AstNode? = null;
    let fnCursor: DceFnEntry? = this.fnsHead;
    cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let nextNode = d.next;
      let drop = false;
      if (d.kind == NodeKind.Fn && fnCursor != null) {
        if (!fnCursor.used) drop = true;
        fnCursor = fnCursor.next;
      }
      if (drop) {
        if (prev == null) prog.firstChild = nextNode;
        else prev.next = nextNode;
      } else {
        prev = cur;
      }
      cur = nextNode;
    }
  }
}

export function pruneUnusedExterns(prog: AstNode): void {
  let pass = new DcePass(prog);
  pass.run();
}
