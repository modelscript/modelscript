// SPDX-License-Identifier: AGPL-3.0-or-later
// Lowering for `new Type(args...)`, `new<Allocator> Type(args...)`, and `delete` / `delete<Allocator>`.
//
// `new T(a, b)` allocates `sizeof(T)` from the default target allocator (`alloc` or `DefaultAllocator.allocate`),
// casts to `T`, and invokes `T_constructor(obj, a, b)` when `T` defines a `constructor`.
// `new<Alloc> T(a, b)` allocates via `Alloc_allocate(sizeof(T))`, supporting zero-overhead static allocator
// policies (`Arena`, `Scratch`, `Heap`, kernel slabs/pages, etc.).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { exit } from "@modelscript/std/sys";
import { printError } from "@modelscript/std/io";
import {
  AstNode,
  NodeKind,
  appendChild,
  makeBlock,
  makeCall,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { diagErrorAt } from "../diag";
import { TK_NEQ } from "../parse/tokens";
import { getPkgTarget } from "../module/package";
import {
  ALLOC_TIER_HEAP,
  ALLOC_TIER_RC,
  ALLOC_TIER_SCRATCH,
  ALLOC_TIER_SCRATCH_B,
  ALLOC_TIER_STACK,
  ALLOC_TIER_STACK_BUF_A,
  ALLOC_TIER_STACK_BUF_B,
} from "./alloc-analysis";
import { findConcreteDecl, inferExprTypeNode } from "./monomorph";

function joinName(base: StringView, suffix: StringView): StringView {
  let b = new ByteBuffer(base.len + suffix.len + 1);
  b.writeView(base);
  b.writeView(suffix);
  return b.toView();
}

class BaseClassEntry {
  subName: StringView;
  baseName: StringView;
  next: BaseClassEntry?;
}

class NewExprPass {
  private prog: AstNode;
  private counter: i32;
  private baseClasses: BaseClassEntry?;
  private curBaseCtor: StringView;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.counter = 0;
    this.baseClasses = null;
    this.curBaseCtor = StringView.new(0, 0);
  }

  private collectBaseClasses(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let baseTy = d.right;
      if (d.kind == NodeKind.Class && baseTy != null) {
        if (baseTy.kind == NodeKind.TypeNamed && baseTy.nameLen > 0) {
          this.baseClasses = BaseClassEntry {
            subName: d.nameView(),
            baseName: baseTy.nameView(),
            next: this.baseClasses,
          };
        }
      }
      cur = d.next;
    }
  }

  private findBaseClass(subName: StringView): StringView {
    let cur = this.baseClasses;
    while (cur != null) {
      let e = cur;
      if (e.subName.equals(subName)) return e.baseName;
      cur = e.next;
    }
    return StringView.new(0, 0);
  }

  private resolveBaseCtorForFn(fnNode: AstNode): StringView {
    let ctorSuffix = StringView.fromCString("_constructor" as usize);
    let fnName = fnNode.nameView();
    if (fnName.len <= ctorSuffix.len || !fnName.endsWith(ctorSuffix)) {
      return StringView.new(0, 0);
    }
    let subName = fnName.slice(0, fnName.len - ctorSuffix.len);
    let baseName = this.findBaseClass(subName);
    if (baseName.len <= 0) return StringView.new(0, 0);
    let immediateCtor = joinName(baseName, ctorSuffix);
    let walkName = baseName;
    let depth = 0;
    while (walkName.len > 0 && depth < 16) {
      let candCtor = joinName(walkName, ctorSuffix);
      if (findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, candCtor.data as usize, candCtor.len as i32) != null) {
        return candCtor;
      }
      walkName = this.findBaseClass(walkName);
      depth += 1;
    }
    return immediateCtor;
  }

  private rewriteSuperCall(n: AstNode): void {
    let callee = n.left;
    if (this.curBaseCtor.len <= 0 || callee == null) return;
    if (callee.kind != NodeKind.Ident || !callee.hasName(StringView.fromCString("super" as usize))) return;
    n.left = makeIdentView(this.curBaseCtor, callee.line, callee.col);
    let thisArg = makeIdent("this" as usize, 4, n.line, n.col);
    thisArg.next = n.firstChild;
    n.firstChild = thisArg;
  }

  private freshTmpName(): StringView {
    let b = new ByteBuffer(20);
    b.writeString("__new" as u8*);
    b.writeDecimalI32(this.counter);
    this.counter += 1;
    return b.toView();
  }

  private lowerNewNode(n: AstNode): void {
    let ty = n.typeNode;
    if (ty == null) return;
    let line = n.line;
    let col = n.col;

    let szCall = makeCall(makeIdent("sizeof" as usize, 6, line, col), line, col);
    appendChild(szCall, makeIdentView(ty.nameView(), line, col));

    let allocCall: AstNode? = null;
    let allocTy = n.extra;
    let inferredTier = n.op;
    let byteBufPoolArg = 0;
    if (allocTy != null) {
      let allocFn = joinName(allocTy.nameView(), StringView.fromCString("_allocate" as usize));
      allocCall = makeCall(makeIdentView(allocFn, line, col), line, col);
      appendChild(allocCall, szCall);
    } else if (inferredTier == ALLOC_TIER_STACK || inferredTier == ALLOC_TIER_STACK_BUF_A || inferredTier == ALLOC_TIER_STACK_BUF_B) {
      allocCall = makeCall(makeIdent("__stackAlloc" as usize, 12, line, col), line, col);
      appendChild(allocCall, szCall);
      if (inferredTier == ALLOC_TIER_STACK_BUF_A) byteBufPoolArg = 1;
      else if (inferredTier == ALLOC_TIER_STACK_BUF_B) byteBufPoolArg = 2;
    } else if (inferredTier == ALLOC_TIER_SCRATCH) {
      allocCall = makeCall(makeIdent("scratchAllocPool" as usize, 16, line, col), line, col);
      appendChild(allocCall, makeInt(0, line, col));
      appendChild(allocCall, szCall);
    } else if (inferredTier == ALLOC_TIER_SCRATCH_B) {
      allocCall = makeCall(makeIdent("scratchAllocPool" as usize, 16, line, col), line, col);
      appendChild(allocCall, makeInt(1, line, col));
      appendChild(allocCall, szCall);
    } else if (inferredTier == ALLOC_TIER_HEAP) {
      allocCall = makeCall(makeIdent("Heap_allocate" as usize, 13, line, col), line, col);
      appendChild(allocCall, szCall);
    } else if (inferredTier == ALLOC_TIER_RC) {
      allocCall = makeCall(makeIdent("rcAlloc" as usize, 7, line, col), line, col);
      appendChild(allocCall, szCall);
    } else if (findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, "DefaultAllocator_allocate" as usize, 25) != null) {
      allocCall = makeCall(makeIdent("DefaultAllocator_allocate" as usize, 25, line, col), line, col);
      appendChild(allocCall, szCall);
    } else {
      let target = getPkgTarget();
      let isFreestanding = target.equals(StringView.fromCString("freestanding" as usize)) || target.equals(StringView.fromCString("kernel" as usize));
      if (isFreestanding) {
        let b = new ByteBuffer(128);
        b.writeDecimalI32(line);
        b.writeByte(':');
        b.writeDecimalI32(col);
        b.writeString(": error: plain 'new' is disabled on freestanding/kernel targets; use 'new<Allocator> Type(...)'\n" as u8*);
        let msg = b.toView();
        printError(msg.data as usize, msg.len);
        exit(1);
      }
      allocCall = makeCall(makeIdent("alloc" as usize, 5, line, col), line, col);
      appendChild(allocCall, szCall);
    }

    let castNode = newNode(NodeKind.Cast, line, col);
    castNode.left = allocCall;
    castNode.typeNode = makeTypeView(ty.nameView(), line, col);

    let ctorName = joinName(ty.nameView(), StringView.fromCString("_constructor" as usize));
    let ctorFn = findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, ctorName.data as usize, ctorName.len as i32);

    if (ctorFn == null) {
      if (n.firstChild != null) {
        let b = new ByteBuffer(128);
        b.writeString("class '" as u8*);
        b.writeBytes(ty.namePtr as u8*, ty.nameLen);
        b.writeString("' has no constructor, cannot pass arguments to 'new'" as u8*);
        diagErrorAt(StringView.new(0, 0), line, col, b.toView());
      }
      n.kind = NodeKind.Cast;
      n.op = 0;
      n.left = allocCall;
      n.right = null;
      n.extra = null;
      n.firstChild = null;
      n.typeNode = makeTypeView(ty.nameView(), line, col);
      return;
    }

    let tmp = this.freshTmpName();
    let letNode = makeLetView(tmp, castNode, line, col);
    letNode.typeNode = makeTypeView(ty.nameView(), line, col);

    let ctorCall = makeCall(makeIdentView(ctorName, line, col), line, col);
    if (byteBufPoolArg > 0) {
      let initPoolName = StringView.fromCString("ByteBuffer_initWithPool" as usize);
      if (findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, initPoolName.data as usize, initPoolName.len as i32) != null) {
        ctorCall = makeCall(makeIdentView(initPoolName, line, col), line, col);
      } else {
        byteBufPoolArg = 0;
      }
    }
    appendChild(ctorCall, makeIdentView(tmp, line, col));
    let arg = n.firstChild;
    while (arg != null) {
      let nextArg = arg.next;
      arg.next = null;
      appendChild(ctorCall, arg);
      arg = nextArg;
    }
    if (byteBufPoolArg > 0) {
      appendChild(ctorCall, makeInt(byteBufPoolArg, line, col));
    }
    let ctorStmt = newNode(NodeKind.ExprStmt, line, col);
    ctorStmt.left = ctorCall;

    let resExpr = makeIdentView(tmp, line, col);

    n.kind = NodeKind.Block;
    n.op = 0;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    appendChild(n, letNode);
    appendChild(n, ctorStmt);
    appendChild(n, resExpr);
  }

  private lowerDeleteNode(curFn: AstNode?, n: AstNode): void {
    let objExpr = n.left;
    if (objExpr == null) return;
    let line = n.line;
    let col = n.col;
    let allocTy = n.extra;
    let objTy = inferExprTypeNode(this.prog, curFn, objExpr, 0);

    let tmp = this.freshTmpName();
    let letNode = makeLetView(tmp, objExpr, line, col);

    n.kind = NodeKind.Block;
    n.op = 1;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    appendChild(n, letNode);

    if (objTy != null && objTy.kind == NodeKind.TypeNamed) {
      let unwrapOwn = objTy.hasName(StringView.fromCString("__own" as usize)) && objTy.firstChild != null;
      let baseObjTy: AstNode? = objTy.firstChild if unwrapOwn else objTy;
      let isOpt = baseObjTy != null && baseObjTy.hasName(StringView.fromCString("opt" as usize)) && baseObjTy.firstChild != null;
      let innerTy: AstNode? = baseObjTy.firstChild if (isOpt && baseObjTy != null) else baseObjTy;
      if (innerTy != null && innerTy.kind == NodeKind.TypeNamed && innerTy.firstChild == null) {
        let dtorName = joinName(innerTy.nameView(), StringView.fromCString("_destructor" as usize));
        if (findConcreteDecl(this.prog, NodeKind.Fn, NodeKind.Fn, dtorName.data as usize, dtorName.len as i32) != null) {
          let dtorCall = makeCall(makeIdentView(dtorName, line, col), line, col);
          if (isOpt) {
            let castObj = newNode(NodeKind.Cast, line, col);
            castObj.left = makeIdentView(tmp, line, col);
            castObj.typeNode = makeTypeView(innerTy.nameView(), line, col);
            appendChild(dtorCall, castObj);
            let ds = newNode(NodeKind.ExprStmt, line, col);
            ds.left = dtorCall;
            let thenBlk = makeBlock(line, col);
            appendChild(thenBlk, ds);
            let nonNull = newNode(NodeKind.Binary, line, col);
            nonNull.op = TK_NEQ;
            nonNull.left = makeIdentView(tmp, line, col);
            nonNull.right = newNode(NodeKind.Null, line, col);
            let guardIf = newNode(NodeKind.If, line, col);
            guardIf.left = nonNull;
            guardIf.right = thenBlk;
            appendChild(n, guardIf);
          } else {
            appendChild(dtorCall, makeIdentView(tmp, line, col));
            let ds = newNode(NodeKind.ExprStmt, line, col);
            ds.left = dtorCall;
            appendChild(n, ds);
          }
        }
      }
    }

    if (allocTy != null && allocTy.kind == NodeKind.TypeNamed) {
      let at = allocTy;
      let deallocName = joinName(at.nameView(), StringView.fromCString("_deallocate" as usize));
      let deallocCall = makeCall(makeIdentView(deallocName, line, col), line, col);
      let castPtr = newNode(NodeKind.Cast, line, col);
      castPtr.left = makeIdentView(tmp, line, col);
      castPtr.typeNode = makeType("usize" as usize, 5, line, col);
      appendChild(deallocCall, castPtr);
      let es = newNode(NodeKind.ExprStmt, line, col);
      es.left = deallocCall;
      appendChild(n, es);
    }
  }

  private walkNode(curFn: AstNode?, node: AstNode?, depth: i32): void {
    let p = node;
    while (p != null && depth < 200) {
      let n = p;
      let l = n.left;
      if (l != null) this.walkNode(curFn, l, depth + 1);
      let r = n.right;
      if (r != null) this.walkNode(curFn, r, depth + 1);
      let fc = n.firstChild;
      if (fc != null) this.walkNode(curFn, fc, depth + 1);
      let ex = n.extra;
      if (ex != null && (n.kind == NodeKind.If || n.kind == NodeKind.For || n.kind == NodeKind.Ternary)) {
        this.walkNode(curFn, ex, depth + 1);
      }
      if (n.kind == NodeKind.NewExpr) {
        this.lowerNewNode(n);
      } else if (n.kind == NodeKind.DeleteStmt) {
        this.lowerDeleteNode(curFn, n);
      } else if (n.kind == NodeKind.Call) {
        this.rewriteSuperCall(n);
      }
      p = n.next;
    }
  }

  public run(): void {
    this.collectBaseClasses();
    let cur = this.prog.firstChild;
    while (cur != null) {
      let d = cur;
      let body = d.right;
      if (d.kind == NodeKind.Fn && body != null) {
        this.curBaseCtor = this.resolveBaseCtorForFn(d);
        this.walkNode(d, body, 0);
      } else if (d.kind == NodeKind.GlobalLet && body != null) {
        this.curBaseCtor = StringView.new(0, 0);
        this.walkNode(null, body, 0);
      }
      cur = d.next;
    }
  }
}

export function lowerNewExprs(prog: AstNode): void {
  let pass = new NewExprPass(prog);
  pass.run();
}
