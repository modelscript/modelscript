// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM statement codegen and indirect-call table/element section helpers.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import { TY_I64, TY_NEVER, TY_U16, TY_U32, TY_U64, TY_U8, TY_USIZE, TY_VOID } from "../ir/types";
import { emitI32, emitName, emitSection, EmitState, emitU32, wasmValType } from "./encode";
import {} from "./exprs";

export extend EmitState {
  emitStmt(stmt: AstNode?): void {
    if (stmt == null) return;
    let b = this.out;
    let node = stmt;
    let k = node.kind;

    if (k == NodeKind.Block) {
      let cur = node.firstChild;
      while (cur != null) {
        this.emitStmt(cur);
        cur = cur.next;
      }
      return;
    }

    if (k == NodeKind.Let) {
      let r = node.right;
      if (r != null) {
        this.emitExpr(r);
        let rTy = r.resolvedType;
        if ((node.resolvedType == TY_I64 || node.resolvedType == TY_U64) && rTy != TY_I64 && rTy != TY_U64) {
          let rUnsigned = rTy == TY_U32 || rTy == TY_USIZE || rTy == TY_U8 || rTy == TY_U16;
          b.writeByte(0xad if rUnsigned else 0xac);
        }
        this.localSet(node.resolvedIdx);
      } else if (node.intVal > 0) {
        let aligned = (node.intVal + 7) & ~7;
        this.globalGet(this.spGlobalIdx);
        this.localTee(node.resolvedIdx);
        this.i32Const(aligned);
        this.i32Add();
        this.globalSet(this.spGlobalIdx);
      }
      return;
    }

    if (k == NodeKind.Return) {
      let l = node.left;
      if (l != null && l.kind == NodeKind.Ident && l.resolvedType == TY_NEVER) {
        b.writeByte(0x00); // unreachable
        return;
      }
      if (this.retValueSize > 0 && l != null) {
        let alignedRet = (this.retValueSize + 7) & ~7;
        this.emitExpr(l);
        this.localSet(this.scratchLocal);
        let spillFn = this.scratchAllocFnIdx if this.scratchAllocFnIdx >= 0 else this.allocFnIdx;
        if (alignedRet <= this.stackLimit) {
          this.localGet(this.savedSpLocal);
          this.i32Const(alignedRet);
          this.i32Add();
          this.i32Const(this.stackLimit);
          b.writeByte(0x4d); // i32.le_u
        } else {
          this.i32Const(0);
        }
        b.writeByte(0x04); b.writeByte(0x7f); // if (result i32)
        this.localGet(this.savedSpLocal);
        this.localGet(this.scratchLocal);
        this.i32Const(this.retValueSize);
        this.memCopy();
        this.localGet(this.savedSpLocal);
        this.i32Const(alignedRet);
        this.i32Add();
        this.globalSet(this.spGlobalIdx);
        this.localGet(this.savedSpLocal);
        b.writeByte(0x05); // else
        if (spillFn >= 0) {
          this.i32Const(alignedRet);
          b.writeByte(0x10); emitU32(b, spillFn);
          this.localGet(this.savedSpLocal);
          this.globalSet(this.spGlobalIdx);
          this.localTee(this.savedSpLocal);
          this.localGet(this.scratchLocal);
          this.i32Const(this.retValueSize);
          this.memCopy();
          this.localGet(this.savedSpLocal);
        } else {
          this.localGet(this.savedSpLocal);
          this.globalSet(this.spGlobalIdx);
          let growPages = (alignedRet + 65535) >> 16;
          if (growPages < 16) growPages = 16;
          this.globalGet(this.bumpGlobalIdx);
          this.i32Const(alignedRet);
          this.i32Add();
          b.writeByte(0x3f); b.writeByte(0x00); // memory.size
          this.i32Const(16);
          b.writeByte(0x74); // i32.shl
          b.writeByte(0x4b); // i32.gt_u
          b.writeByte(0x04); b.writeByte(0x40); // if (void)
          this.i32Const(growPages);
          b.writeByte(0x40); b.writeByte(0x00); // memory.grow
          this.drop();
          b.writeByte(0x0b); // end if
          this.globalGet(this.bumpGlobalIdx);
          this.localTee(this.savedSpLocal);
          this.i32Const(alignedRet);
          this.i32Add();
          this.globalSet(this.bumpGlobalIdx);
          this.localGet(this.savedSpLocal);
          this.localGet(this.scratchLocal);
          this.i32Const(this.retValueSize);
          this.memCopy();
          this.localGet(this.savedSpLocal);
        }
        b.writeByte(0x0b); // end if (result i32)
        this.ret();
        return;
      }
      if (l != null) {
        this.emitExpr(l);
      }
      if (this.needsSpSave != 0) {
        this.localGet(this.savedSpLocal);
        this.globalSet(this.spGlobalIdx);
      }
      this.ret();
      return;
    }

    if (k == NodeKind.ExprStmt) {
      let l = node.left;
      if (l != null) {
        this.emitExpr(l);
        if (l.resolvedType != TY_VOID && l.resolvedType != TY_NEVER) this.drop();
      }
      return;
    }

    if (k == NodeKind.If) {
      this.emitExpr(node.left);
      this.ifVoid();
      this.emitStmt(node.right);
      if (node.extra != null) {
        this.elseOp();
        this.emitStmt(node.extra);
      }
      this.endBlock();
      return;
    }

    if (k == NodeKind.While) {
      let savedBreak = this.loopBreakDepth;
      let savedCont = this.loopContinueDepth;
      let lsp = node.resolvedIdx;
      let hasLsp = lsp >= 0 && lsp < this.scratchLocal;
      if (hasLsp) {
        this.globalGet(this.spGlobalIdx);
        this.localSet(lsp);
      }

      this.blockVoid(); // break target
      this.loopBreakDepth = this.blockDepth;

      this.loopVoid(); // continue target
      this.loopContinueDepth = this.blockDepth;

      if (hasLsp) {
        this.localGet(lsp);
        this.globalSet(this.spGlobalIdx);
      }

      this.emitExpr(node.left);
      this.i32Eqz();
      this.brIf(1); // exit block

      this.emitStmt(node.right);

      this.br(0); // loop
      this.endBlock();
      this.endBlock();

      if (hasLsp) {
        this.localGet(lsp);
        this.globalSet(this.spGlobalIdx);
      }

      this.loopBreakDepth = savedBreak;
      this.loopContinueDepth = savedCont;
      return;
    }

    if (k == NodeKind.For) {
      let savedBreak = this.loopBreakDepth;
      let savedCont = this.loopContinueDepth;
      let lsp = node.resolvedIdx;
      let hasLsp = lsp >= 0 && lsp < this.scratchLocal;

      if (node.extra != null) this.emitStmt(node.extra);

      if (hasLsp) {
        this.globalGet(this.spGlobalIdx);
        this.localSet(lsp);
      }

      this.blockVoid(); // $break
      this.loopBreakDepth = this.blockDepth;

      this.loopVoid(); // $top
      let topDepth = this.blockDepth;

      if (hasLsp) {
        this.localGet(lsp);
        this.globalSet(this.spGlobalIdx);
      }

      if (node.left != null) {
        this.emitExpr(node.left);
        this.i32Eqz();
        this.brIf(1); // br_if $break
      }

      this.blockVoid(); // $continue -> step
      this.loopContinueDepth = this.blockDepth;

      if (node.firstChild != null) this.emitStmt(node.firstChild);

      this.endBlock(); // end $continue

      let r = node.right;
      if (r != null) {
        this.emitExpr(r);
        if (r.resolvedType != TY_VOID && r.resolvedType != TY_NEVER) this.drop();
      }

      this.br(this.blockDepth - topDepth); // br $top
      this.endBlock(); // end loop
      this.endBlock(); // end $break

      if (hasLsp) {
        this.localGet(lsp);
        this.globalSet(this.spGlobalIdx);
      }

      this.loopBreakDepth = savedBreak;
      this.loopContinueDepth = savedCont;
      return;
    }

    if (k == NodeKind.Break) {
      this.br(this.blockDepth - this.loopBreakDepth);
      return;
    }

    if (k == NodeKind.Continue) {
      this.br(this.blockDepth - this.loopContinueDepth);
      return;
    }

    if (k == NodeKind.Label) {
      return;
    }

    if (k == NodeKind.Jump) {
      let ex = node.extra;
      if (node.left != null) {
        this.emitExpr(node.left);
        b.writeByte(0x04); b.writeByte(0x40); // if (void)
        this.blockDepth += 1;
        // Then-branch block args
        if (node.firstChild != null && ex != null) {
          let arg: AstNode? = node.firstChild;
          let paramCount = 0;
          while (arg != null) {
            this.emitExpr(arg);
            paramCount += 1;
            arg = arg.next;
          }
          let idx = paramCount - 1;
          while (idx >= 0) {
            let p = ex.firstChild;
            let k2 = 0;
            while (k2 < idx && p != null) { p = p.next; k2 += 1; }
            if (p != null) { b.writeByte(0x21); emitU32(b, p.resolvedIdx); }
            idx -= 1;
          }
        }
        b.writeByte(0x41); emitI32(b, node.resolvedIdx);
        b.writeByte(0x21); emitU32(b, this.pcLocal);
        b.writeByte(0x05); // else
        // Else-branch block args
        let r = node.right;
        let tn = node.typeNode;
        if (r != null && tn != null) {
          let eArg = r.firstChild;
          let eParamCount = 0;
          while (eArg != null) {
            this.emitExpr(eArg);
            eParamCount += 1;
            eArg = eArg.next;
          }
          let idx = eParamCount - 1;
          while (idx >= 0) {
            let p = tn.firstChild;
            let k2 = 0;
            while (k2 < idx && p != null) { p = p.next; k2 += 1; }
            if (p != null) { b.writeByte(0x21); emitU32(b, p.resolvedIdx); }
            idx -= 1;
          }
        }
        b.writeByte(0x41); emitI32(b, node.intVal);
        b.writeByte(0x21); emitU32(b, this.pcLocal);
        b.writeByte(0x0b); // end
        this.blockDepth -= 1;
      } else {
        if (node.firstChild != null && ex != null) {
          let arg: AstNode? = node.firstChild;
          let paramCount = 0;
          while (arg != null) {
            this.emitExpr(arg);
            paramCount += 1;
            arg = arg.next;
          }
          let idx = paramCount - 1;
          while (idx >= 0) {
            let p = ex.firstChild;
            let k2 = 0;
            while (k2 < idx && p != null) { p = p.next; k2 += 1; }
            if (p != null) { b.writeByte(0x21); emitU32(b, p.resolvedIdx); }
            idx -= 1;
          }
        }
        b.writeByte(0x41); emitI32(b, node.resolvedIdx);
        b.writeByte(0x21); emitU32(b, this.pcLocal);
      }
      b.writeByte(0x0c);
      emitU32(b, this.blockDepth - this.cfgDispatchDepth);
      return;
    }
  }
}

export function emitFnType(b: ByteBuffer, fnNode: AstNode): void {
  let paramCount = 0;
  let p = fnNode.firstChild;
  while (p != null) {
    paramCount += 1;
    p = p.next;
  }
  b.writeByte(0x60); // func
  emitU32(b, paramCount);
  p = fnNode.firstChild;
  while (p != null) {
    b.writeByte(wasmValType(p.resolvedType));
    p = p.next;
  }
  if (fnNode.resolvedType == TY_VOID || fnNode.resolvedType == TY_NEVER) {
    emitU32(b, 0);
  } else {
    emitU32(b, 1);
    b.writeByte(wasmValType(fnNode.resolvedType));
  }
}

export function emitIndirectTypes(typeSec: ByteBuffer): void {
  // typeCall1: (i32) -> i32
  typeSec.writeByte(0x60); emitU32(typeSec, 1); typeSec.writeByte(0x7f); emitU32(typeSec, 1); typeSec.writeByte(0x7f);
  // typeCallRange: (i32, i32, i32) -> i32
  typeSec.writeByte(0x60); emitU32(typeSec, 3); typeSec.writeByte(0x7f); typeSec.writeByte(0x7f); typeSec.writeByte(0x7f); emitU32(typeSec, 1); typeSec.writeByte(0x7f);
}

export function emitTableSection(out: ByteBuffer, fnTotal: i32): void {
  let tblSec = new ByteBuffer(16);
  emitU32(tblSec, 1);
  tblSec.writeByte(0x70); // funcref
  tblSec.writeByte(0x00); // min only
  emitU32(tblSec, fnTotal);
  emitSection(out, 4, tblSec);
}

export function emitIndirectTableExport(expSec: ByteBuffer): void {
  emitName(expSec, "__indirect_function_table" as u8*, 25);
  expSec.writeByte(0x01); // table
  emitU32(expSec, 0);
}

export function emitElementSection(out: ByteBuffer, fnTotal: i32): void {
  let elemSec = new ByteBuffer(256);
  emitU32(elemSec, 1);
  elemSec.writeByte(0x00); // active table 0
  elemSec.writeByte(0x41); emitI32(elemSec, 0); elemSec.writeByte(0x0b); // i32.const 0; end
  emitU32(elemSec, fnTotal);
  let i = 0;
  while (i < fnTotal) {
    emitU32(elemSec, i);
    i += 1;
  }
  emitSection(out, 9, elemSec);
}
