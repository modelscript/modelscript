// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM statement codegen and indirect-call table/element section helpers.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import { TY_NEVER, TY_VOID } from "../ir/types";
import { emitI32, emitName, emitNumericCoercion, emitSection, EmitState, emitTypedZero, emitU32, wasmValType } from "./encode";
import {} from "./exprs";

const MAX_LOOP_FRAMES: i32 = 64;
let loopFrameLabelPtr: usize = 0;
let loopFrameLabelLen: usize = 0;
let loopFrameBreakDepth: usize = 0;
let loopFrameContDepth: usize = 0;
let loopFrameCount: i32 = 0;

function pushLoopFrame(labelPtr: usize, labelLen: i32, breakDepth: i32, contDepth: i32): void {
  if (loopFrameLabelPtr == 0) {
    loopFrameLabelPtr = alloc((MAX_LOOP_FRAMES as usize) * sizeof(usize));
    loopFrameLabelLen = alloc((MAX_LOOP_FRAMES * 4) as usize);
    loopFrameBreakDepth = alloc((MAX_LOOP_FRAMES * 4) as usize);
    loopFrameContDepth = alloc((MAX_LOOP_FRAMES * 4) as usize);
  }
  if (loopFrameCount < MAX_LOOP_FRAMES) {
    let idx = loopFrameCount;
    (loopFrameLabelPtr as usize*)[idx] = labelPtr;
    (loopFrameLabelLen as i32*)[idx] = labelLen;
    (loopFrameBreakDepth as i32*)[idx] = breakDepth;
    (loopFrameContDepth as i32*)[idx] = contDepth;
  }
  loopFrameCount += 1;
}

function popLoopFrame(): void {
  if (loopFrameCount > 0) loopFrameCount -= 1;
}

function findLoopFrameDepth(labelPtr: usize, labelLen: i32, isContinue: bool, fallback: i32): i32 {
  let top = loopFrameCount if loopFrameCount < MAX_LOOP_FRAMES else MAX_LOOP_FRAMES;
  if (labelLen > 0) {
    let i = top - 1;
    while (i >= 0) {
      let fLen = (loopFrameLabelLen as i32*)[i];
      let fPtr = (loopFrameLabelPtr as usize*)[i];
      if (fLen == labelLen && fPtr != 0 && bytesSliceEqual(fPtr, fLen, labelPtr, labelLen)) {
        return (loopFrameContDepth as i32*)[i] if isContinue else (loopFrameBreakDepth as i32*)[i];
      }
      i -= 1;
    }
  }
  if (top > 0) {
    return (loopFrameContDepth as i32*)[top - 1] if isContinue else (loopFrameBreakDepth as i32*)[top - 1];
  }
  return fallback;
}

export extend EmitState {
  tryEmitSroaLet(node: AstNode): bool {
    let idx = node.resolvedIdx;
    if (idx < 0 || idx >= this.sroaMaxLoc) return false;
    let loc0 = (this.sroaLoc0 as i32*)[idx];
    if (loc0 < 0) return false;
    let loc1 = (this.sroaLoc1 as i32*)[idx];
    let off0 = (this.sroaOff0 as i32*)[idx];
    let off1 = (this.sroaOff1 as i32*)[idx];
    let ty0 = (this.sroaTy0 as i32*)[idx];
    let ty1 = (this.sroaTy1 as i32*)[idx];
    let r = node.right;
    if (r == null) return false;
    let b = this.out;
    let init0 = false;
    let init1 = false;
    let prop = r.firstChild;
    while (prop != null) {
      let pr = prop.right;
      if (prop.kind == NodeKind.Prop && pr != null) {
        if (prop.resolvedIdx == off0) {
          this.emitExpr(pr);
          emitNumericCoercion(b, pr.resolvedType, prop.resolvedType);
          this.localSet(loc0);
          init0 = true;
        } else if (loc1 >= 0 && prop.resolvedIdx == off1) {
          this.emitExpr(pr);
          emitNumericCoercion(b, pr.resolvedType, prop.resolvedType);
          this.localSet(loc1);
          init1 = true;
        }
      }
      prop = prop.next;
    }
    if (!init0) {
      emitTypedZero(b, ty0);
      this.localSet(loc0);
    }
    if (loc1 >= 0 && !init1) {
      emitTypedZero(b, ty1);
      this.localSet(loc1);
    }
    return true;
  }

  emitStmt(stmt: AstNode?): void {
    if (stmt == null) return;
    let b = this.out;
    let node = stmt;
    let k = node.kind;
    let lmBuf = this.lineMapBuf;
    if (lmBuf != null && k != NodeKind.Block && k != NodeKind.Label && node.line > 0 && node.line != this.lastLine) {
      emitU32(lmBuf, b.len as i32);
      emitU32(lmBuf, node.line);
      emitU32(lmBuf, node.col if node.col > 0 else 0);
      this.lastLine = node.line;
      this.lastCol = node.col;
      this.lineMapCount += 1;
    }

    switch (k) {
      case NodeKind.Block: {
        let cur = node.firstChild;
        while (cur != null) {
          this.emitStmt(cur);
          cur = cur.next;
        }
        return;
      }

      case NodeKind.Let: {
        let r = node.right;
        if (r != null) {
          if (this.sroaCount > 0 && this.tryEmitSroaLet(node)) {
            return;
          }
          this.emitExpr(r);
          emitNumericCoercion(b, r.resolvedType, node.resolvedType);
          this.localSet(node.resolvedIdx);
        } else if (node.intVal > 0) {
          let aligned = (node.intVal + 7) & ~7;
          this.emitStackOrSpillAllocZero(aligned, node.resolvedIdx);
        }
        return;
      }

      case NodeKind.Return: {
      let l = node.left;
      if (l != null && l.kind == NodeKind.Ident && l.resolvedType == TY_NEVER) {
        b.writeByte(0x00); // unreachable
        return;
      }
      if (this.retMultiVal != 0 && l != null) {
        if (l.kind == NodeKind.Call && this.multiValFlags != 0) {
          let retCallIdx = l.resolvedIdx;
          if (this.threadShift > 0 && retCallIdx >= this.impCount) retCallIdx += this.threadShift;
          if (retCallIdx >= 0 && retCallIdx < this.totalFns && ((this.multiValFlags as u8*)[retCallIdx] as i32) != 0) {
            // Direct tail-forward of a multi-value call: keep both fields in Wasm registers with zero copy.
            let rArg = l.firstChild;
            while (rArg != null) {
              this.emitExpr(rArg);
              rArg = rArg.next;
            }
            b.writeByte(0x10); emitU32(b, retCallIdx);
            if (this.needsSpSave != 0) {
              this.localGet(this.savedSpLocal);
              this.globalSet(this.spGlobalIdx);
            }
            this.ret();
            return;
          }
        }
        this.emitExpr(l);
        this.localTee(this.scratchLocal);
        b.writeByte(0x28); emitU32(b, 2); emitU32(b, 0); // i32.load align=2 offset=0
        this.localGet(this.scratchLocal);
        b.writeByte(0x28); emitU32(b, 2); emitU32(b, 4); // i32.load align=2 offset=4
        if (this.needsSpSave != 0) {
          this.localGet(this.savedSpLocal);
          this.globalSet(this.spGlobalIdx);
        }
        this.ret();
        return;
      }
      if (this.retValueSize > 0 && l != null) {
        if (l.kind == NodeKind.Null) {
          this.localGet(this.savedSpLocal);
          this.globalSet(this.spGlobalIdx);
          this.i32Const(0);
          this.ret();
          return;
        }
        // check/exprs.ms checkRefinementValue marks nullable value-struct RecordLits with op=2 (heap-box);
        // direct returns are copied onto the caller's shadow stack right below, so stack-allocate instead.
        if (l.kind == NodeKind.RecordLit && l.op == 2) {
          l.op = 1;
        }
        let alignedRet = (this.retValueSize + 7) & ~7;
        this.emitExpr(l);
        this.localTee(this.scratchLocal);
        b.writeByte(0x04); b.writeByte(0x7f); // if (result i32): retPtr != 0
        let spillFn = this.scratchAllocFnIdx if this.scratchAllocFnIdx >= 0 else this.allocFnIdx;
        let maxRetStack = 65536 if this.spLimitGlobalIdx >= 0 else this.stackLimit;
        if (alignedRet <= maxRetStack) {
          this.localGet(this.savedSpLocal);
          this.i32Const(alignedRet);
          this.i32Add();
          if (this.spLimitGlobalIdx >= 0) this.globalGet(this.spLimitGlobalIdx);
          else this.i32Const(this.stackLimit);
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
        b.writeByte(0x05); // else: retPtr == 0
        this.localGet(this.savedSpLocal);
        this.globalSet(this.spGlobalIdx);
        this.i32Const(0);
        b.writeByte(0x0b); // end outer if (result i32)
        this.ret();
        return;
      }
      if (l != null) {
        this.emitExpr(l);
        if (this.retType != TY_VOID && this.retType != TY_NEVER) {
          emitNumericCoercion(b, l.resolvedType, this.retType);
        }
      }
      if (this.needsSpSave != 0) {
        this.localGet(this.savedSpLocal);
        this.globalSet(this.spGlobalIdx);
      }
      this.ret();
      return;
    }

      case NodeKind.ExprStmt: {
      let l = node.left;
      if (l != null) {
        this.emitExpr(l);
        if (l.resolvedType != TY_VOID && l.resolvedType != TY_NEVER) this.drop();
      }
      return;
    }

      case NodeKind.If: {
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

      case NodeKind.While: {
      if (node.op == 1) {
        // Synthetic switch break-block: `break` targets this block; `continue` targets enclosing loop.
        let savedBreak = this.loopBreakDepth;
        let contDepth = findLoopFrameDepth(0, 0, true, this.loopContinueDepth);
        this.blockVoid();
        let breakDepth = this.blockDepth;
        this.loopBreakDepth = breakDepth;
        pushLoopFrame(0, 0, breakDepth, contDepth);
        this.emitStmt(node.right);
        popLoopFrame();
        this.endBlock();
        this.loopBreakDepth = savedBreak;
        return;
      }
      let savedBreak = this.loopBreakDepth;
      let savedCont = this.loopContinueDepth;
      let lsp = node.resolvedIdx;
      let hasLsp = lsp >= 0 && lsp < this.scratchLocal;
      if (hasLsp) {
        this.globalGet(this.spGlobalIdx);
        this.localSet(lsp);
      }

      this.blockVoid(); // break target
      let breakDepth = this.blockDepth;
      this.loopBreakDepth = breakDepth;

      this.loopVoid(); // continue target
      let contDepth = this.blockDepth;
      this.loopContinueDepth = contDepth;

      pushLoopFrame(node.extPtr, node.extLen, breakDepth, contDepth);

      if (hasLsp) {
        this.localGet(lsp);
        this.globalSet(this.spGlobalIdx);
      }

      this.emitExpr(node.left);
      this.i32Eqz();
      this.brIf(1); // exit block

      this.emitStmt(node.right);

      popLoopFrame();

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

      case NodeKind.For: {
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
      let breakDepth = this.blockDepth;
      this.loopBreakDepth = breakDepth;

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
      let contDepth = this.blockDepth;
      this.loopContinueDepth = contDepth;

      pushLoopFrame(node.extPtr, node.extLen, breakDepth, contDepth);

      if (node.firstChild != null) this.emitStmt(node.firstChild);

      popLoopFrame();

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

      case NodeKind.Break: {
        let target = findLoopFrameDepth(node.namePtr, node.nameLen, false, this.loopBreakDepth);
        this.br(this.blockDepth - target);
        return;
      }

      case NodeKind.Continue: {
        let target = findLoopFrameDepth(node.namePtr, node.nameLen, true, this.loopContinueDepth);
        this.br(this.blockDepth - target);
        return;
      }

      case NodeKind.Label: {
        return;
      }

      case NodeKind.Jump: {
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
      default: {}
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

export function emitFnTypeMultiVal2I32(b: ByteBuffer, fnNode: AstNode): void {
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
  emitU32(b, 2);
  b.writeByte(0x7f);
  b.writeByte(0x7f);
}

export function emitFnTypeSkippingFirstParam(b: ByteBuffer, fnNode: AstNode): void {
  let paramCount = 0;
  let p = fnNode.firstChild;
  if (p != null) p = p.next;
  while (p != null) {
    paramCount += 1;
    p = p.next;
  }
  b.writeByte(0x60); // func
  emitU32(b, paramCount);
  p = fnNode.firstChild;
  if (p != null) p = p.next;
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
