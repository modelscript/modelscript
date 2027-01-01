// SPDX-License-Identifier: AGPL-3.0-or-later
// Pool Provenance Verification Pass (`passes/pool-provenance.ms`).
// Reuses `MemSafetyChecker` (`verify/memory-safety.ms`) to detect compile-time:
//   - Cross-pool frees (`MS_ERR_POOL_MISMATCH`): freeing a pointer allocated from pool 'A' into pool 'B'
//   - Closed-pool use/free (`MS_ERR_DANGLING_ARENA`): allocating or freeing from a pool after `close()`
//
// Runs in `main.ms` after `monomorphProgram(prog)` and `checkThreadSafety(prog)`.
// Zero generics; explicit `unsafe`; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import {
  AstNode,
  DECL_FLAG_DECLARE,
  NodeKind,
} from "../ir/ast";
import {
  MS_ERR_DANGLING_ARENA,
  MS_ERR_POOL_MISMATCH,
  MS_POOL_NONE,
  MemSafetyChecker,
} from "../verify/memory-safety";

const PP_MAX_POOLS: i32 = 128;
const PP_MAX_VARS: i32 = 256;
const PP_MAX_SITES: i32 = 256;
const PP_MAX_DEPTH: i32 = 96;

function ppSliceEqLit(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len == litLen && bytesSliceEqual(ptr, len, lit as usize, litLen);
}

function ppStartsWithLit(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len >= litLen && bytesSliceEqual(ptr, litLen, lit as usize, litLen);
}

function isPoolTypeName(ptr: usize, len: i32): bool {
  if (len <= 0) return false;
  if (ppSliceEqLit(ptr, len, "Slab" as u8*, 4)) return true;
  if (ppStartsWithLit(ptr, len, "Slab__" as u8*, 6)) return true;
  if (ppSliceEqLit(ptr, len, "DmaPool" as u8*, 7)) return true;
  if (ppStartsWithLit(ptr, len, "DmaPool__" as u8*, 9)) return true;
  if (ppSliceEqLit(ptr, len, "Arena" as u8*, 5)) return true;
  return false;
}

function isPoolTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.hasName(String.fromCString("opt" as usize)) && ty.firstChild != null) {
    return isPoolTypeNode(ty.firstChild);
  }
  return isPoolTypeName(ty.namePtr, ty.nameLen);
}

function isPoolAllocMethod(ptr: usize, len: i32): bool {
  if (ppSliceEqLit(ptr, len, "alloc" as u8*, 5)) return true;
  if (ppSliceEqLit(ptr, len, "allocRaw" as u8*, 8)) return true;
  if (ppSliceEqLit(ptr, len, "allocPtr" as u8*, 8)) return true;
  if (ppSliceEqLit(ptr, len, "allocBytes" as u8*, 10)) return true;
  if (ppSliceEqLit(ptr, len, "allocBytesUninit" as u8*, 16)) return true;
  if (ppSliceEqLit(ptr, len, "allocBytesAligned" as u8*, 17)) return true;
  return false;
}

function isPoolFreeMethod(ptr: usize, len: i32): bool {
  if (ppSliceEqLit(ptr, len, "free" as u8*, 4)) return true;
  if (ppSliceEqLit(ptr, len, "freeRaw" as u8*, 7)) return true;
  if (ppSliceEqLit(ptr, len, "freePtr" as u8*, 7)) return true;
  return false;
}

function isPoolCloseMethod(ptr: usize, len: i32): bool {
  return ppSliceEqLit(ptr, len, "close" as u8*, 5);
}

class PpPoolBinding {
  namePtr: usize;
  nameLen: i32;
  poolId: i32;
  next: PpPoolBinding?;

  constructor(namePtr: usize, nameLen: i32, poolId: i32, next: PpPoolBinding?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.poolId = poolId;
    this.next = next;
  }
}

class PpPtrBinding {
  namePtr: usize;
  nameLen: i32;
  varId: i32;
  next: PpPtrBinding?;

  constructor(namePtr: usize, nameLen: i32, varId: i32, next: PpPtrBinding?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.varId = varId;
    this.next = next;
  }
}

class PpFieldEntry {
  ownerPtr: usize;
  ownerLen: i32;
  fieldPtr: usize;
  fieldLen: i32;
  next: PpFieldEntry?;

  constructor(ownerPtr: usize, ownerLen: i32, fieldPtr: usize, fieldLen: i32, next: PpFieldEntry?) {
    this.ownerPtr = ownerPtr;
    this.ownerLen = ownerLen;
    this.fieldPtr = fieldPtr;
    this.fieldLen = fieldLen;
    this.next = next;
  }
}

class PoolProvCtx {
  checker: MemSafetyChecker;
  pools: PpPoolBinding?;
  ptrs: PpPtrBinding?;
  poolFields: PpFieldEntry?;
  poolNamePtrs: usize*;
  poolNameLens: i32*;
  poolClosed: u8*;
  nextPoolId: i32;
  nextVarId: i32;

  constructor(poolFields: PpFieldEntry?) {
    this.checker = new MemSafetyChecker(PP_MAX_VARS, PP_MAX_SITES, 512);
    this.pools = null;
    this.ptrs = null;
    this.poolFields = poolFields;
    this.nextPoolId = 0;
    this.nextVarId = 0;
    unsafe {
      this.poolNamePtrs = alloc((PP_MAX_POOLS as usize) * 8) as usize*;
      this.poolNameLens = alloc((PP_MAX_POOLS as usize) * 4) as i32*;
      this.poolClosed = alloc(PP_MAX_POOLS as usize) as u8*;
      let i = 0;
      while (i < PP_MAX_POOLS) {
        this.poolNamePtrs[i] = 0;
        this.poolNameLens[i] = 0;
        this.poolClosed[i] = 0 as u8;
        i += 1;
      }
    }
  }

  private allocPoolId(namePtr: usize, nameLen: i32): i32 {
    if (this.nextPoolId >= PP_MAX_POOLS) return -1;
    let id = this.nextPoolId;
    this.nextPoolId += 1;
    unsafe {
      this.poolNamePtrs[id] = namePtr;
      this.poolNameLens[id] = nameLen;
      this.poolClosed[id] = 0 as u8;
    }
    return id;
  }

  private allocVarId(): i32 {
    if (this.nextVarId >= PP_MAX_VARS) return -1;
    let id = this.nextVarId;
    this.nextVarId += 1;
    return id;
  }

  private poolNameView(poolId: i32): String {
    if (poolId < 0 || poolId >= this.nextPoolId) return String.fromCString("<pool>" as usize);
    unsafe {
      return String.new(this.poolNamePtrs[poolId], this.poolNameLens[poolId] as isize);
    }
  }

  private isPoolClosed(poolId: i32): bool {
    if (poolId < 0 || poolId >= PP_MAX_POOLS) return false;
    unsafe { return this.poolClosed[poolId] != (0 as u8); }
  }

  private setPoolClosed(poolId: i32, closed: bool): void {
    if (poolId < 0 || poolId >= PP_MAX_POOLS) return;
    unsafe { this.poolClosed[poolId] = (1 as u8) if closed else (0 as u8); }
  }

  private snapshotClosed(): u8* {
    unsafe {
      let snap = alloc(PP_MAX_POOLS as usize) as u8*;
      let i = 0;
      while (i < this.nextPoolId) {
        snap[i] = this.poolClosed[i];
        i += 1;
      }
      return snap;
    }
  }

  private restoreClosed(snap: u8*): void {
    unsafe {
      let i = 0;
      while (i < this.nextPoolId) {
        this.poolClosed[i] = snap[i];
        i += 1;
      }
    }
  }

  private intersectClosed(snap: u8*): void {
    // Closed after an if/else only if closed on BOTH branches.
    unsafe {
      let i = 0;
      while (i < this.nextPoolId) {
        if (snap[i] == (0 as u8)) this.poolClosed[i] = 0 as u8;
        i += 1;
      }
    }
  }

  findPool(ptr: usize, len: i32): i32 {
    if (len <= 0) return MS_POOL_NONE;
    let cur = this.pools;
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) {
        return cur.poolId;
      }
      cur = cur.next;
    }
    return MS_POOL_NONE;
  }

  bindPool(ptr: usize, len: i32, poolId: i32): void {
    if (len <= 0 || poolId < 0) return;
    this.pools = new PpPoolBinding(ptr, len, poolId, this.pools);
  }

  findPtrVar(ptr: usize, len: i32): i32 {
    if (len <= 0) return -1;
    let cur = this.ptrs;
    while (cur != null) {
      if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) {
        return cur.varId;
      }
      cur = cur.next;
    }
    return -1;
  }

  bindPtrVar(ptr: usize, len: i32, varId: i32): void {
    if (len <= 0 || varId < 0) return;
    this.ptrs = new PpPtrBinding(ptr, len, varId, this.ptrs);
  }

  private hasPoolField(ownerPtr: usize, ownerLen: i32, fieldPtr: usize, fieldLen: i32): bool {
    let cur = this.poolFields;
    while (cur != null) {
      if (
        cur.ownerLen == ownerLen &&
        cur.fieldLen == fieldLen &&
        bytesSliceEqual(cur.ownerPtr, ownerLen, ownerPtr, ownerLen) &&
        bytesSliceEqual(cur.fieldPtr, fieldLen, fieldPtr, fieldLen)
      ) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  private reportClosedPool(node: AstNode, poolId: i32): void {
    let mb = new ByteBuffer(96);
    mb.writeString("cannot use/free from closed pool '" as u8*);
    mb.writeView(this.poolNameView(poolId));
    mb.writeString("'" as u8*);
    diagErrorAtFileId(node.fileId, node.line, node.col, mb.toView());
  }

  private reportPoolMismatch(node: AstNode, srcPoolId: i32, dstPoolId: i32): void {
    let mb = new ByteBuffer(128);
    mb.writeString("cannot free pointer allocated from pool '" as u8*);
    mb.writeView(this.poolNameView(srcPoolId));
    mb.writeString("' into pool '" as u8*);
    mb.writeView(this.poolNameView(dstPoolId));
    mb.writeString("'" as u8*);
    diagErrorAtFileId(node.fileId, node.line, node.col, mb.toView());
  }

  private resolveRecvPoolId(recv: AstNode?): i32 {
    if (recv == null) return MS_POOL_NONE;
    if (recv.kind == NodeKind.Ident && recv.nameLen > 0) {
      return this.findPool(recv.namePtr, recv.nameLen);
    }
    if (recv.kind == NodeKind.Member && recv.left != null && recv.left.kind == NodeKind.Ident) {
      let key = this.makeMemberKey(recv.left, recv);
      if (key.len > 0) {
        return this.findPool(key.data as usize, key.len as i32);
      }
    }
    return MS_POOL_NONE;
  }

  private makeMemberKey(base: AstNode, mem: AstNode): String {
    let b = new ByteBuffer(64);
    b.writeView(base.nameView());
    b.writeByte('.' as u8);
    b.writeView(mem.nameView());
    return b.toView();
  }

  private isNewPoolExpr(expr: AstNode?): bool {
    if (expr == null) return false;
    if (expr.kind == NodeKind.NewExpr && isPoolTypeNode(expr.typeNode)) return true;
    return false;
  }

  private exprAllocSourcePool(expr: AstNode?): i32 {
    if (expr == null) return MS_POOL_NONE;
    if (expr.kind == NodeKind.Call && expr.left != null && expr.left.kind == NodeKind.Member) {
      let mem = expr.left;
      if (isPoolAllocMethod(mem.namePtr, mem.nameLen)) {
        return this.resolveRecvPoolId(mem.left);
      }
    }
    return MS_POOL_NONE;
  }

  checkExpr(expr: AstNode?, depth: i32): void {
    if (expr == null || depth > PP_MAX_DEPTH) return;
    let k = expr.kind;
    if (k == NodeKind.Lambda) return;

    if (k == NodeKind.Assign && expr.left != null && expr.left.kind == NodeKind.Ident && expr.right != null) {
      let lhs = expr.left;
      let rhs = expr.right;
      this.checkExpr(rhs, depth + 1);
      if (this.isNewPoolExpr(rhs)) {
        let pid = this.allocPoolId(lhs.namePtr, lhs.nameLen);
        if (pid >= 0) this.bindPool(lhs.namePtr, lhs.nameLen, pid);
        return;
      }
      if (rhs.kind == NodeKind.Ident) {
        let rPool = this.findPool(rhs.namePtr, rhs.nameLen);
        if (rPool != MS_POOL_NONE) {
          this.bindPool(lhs.namePtr, lhs.nameLen, rPool);
          return;
        }
        let rVar = this.findPtrVar(rhs.namePtr, rhs.nameLen);
        if (rVar >= 0) {
          let dstVar = this.findPtrVar(lhs.namePtr, lhs.nameLen);
          if (dstVar < 0) {
            dstVar = this.allocVarId();
            if (dstVar >= 0) this.bindPtrVar(lhs.namePtr, lhs.nameLen, dstVar);
          }
          if (dstVar >= 0) this.checker.assignMustCopy(dstVar, rVar);
          return;
        }
      }
      let srcPool = this.exprAllocSourcePool(rhs);
      if (srcPool != MS_POOL_NONE) {
        let dstVar = this.findPtrVar(lhs.namePtr, lhs.nameLen);
        if (dstVar < 0) {
          dstVar = this.allocVarId();
          if (dstVar >= 0) this.bindPtrVar(lhs.namePtr, lhs.nameLen, dstVar);
        }
        if (dstVar >= 0) this.checker.allocInPool(dstVar, srcPool, 8 as i64, expr.line);
        return;
      }
      return;
    }

    if (k == NodeKind.Call && expr.left != null && expr.left.kind == NodeKind.Member) {
      let mem = expr.left;
      let recvPool = this.resolveRecvPoolId(mem.left);
      if (recvPool != MS_POOL_NONE) {
        if (isPoolAllocMethod(mem.namePtr, mem.nameLen)) {
          if (this.isPoolClosed(recvPool)) {
            this.reportClosedPool(expr, recvPool);
          }
        } else if (isPoolFreeMethod(mem.namePtr, mem.nameLen)) {
          if (this.isPoolClosed(recvPool)) {
            this.reportClosedPool(expr, recvPool);
          }
          let arg0 = expr.firstChild;
          if (arg0 != null && arg0.kind == NodeKind.Ident) {
            let pVar = this.findPtrVar(arg0.namePtr, arg0.nameLen);
            if (pVar >= 0) {
              let violBefore = this.checker.violCount;
              this.checker.freeInPool(pVar, recvPool, expr.line);
              let vi = violBefore;
              while (vi < this.checker.violCount) {
                let v = this.checker.violationAt(vi);
                if (v != null) {
                  if (v.code == MS_ERR_POOL_MISMATCH) {
                    let srcPid = MS_POOL_NONE;
                    if (v.siteId >= 0 && v.siteId < this.checker.heap.alias.siteCap) {
                      unsafe { srcPid = this.checker.sitePoolId[v.siteId]; }
                    }
                    if (srcPid != MS_POOL_NONE && srcPid != recvPool) {
                      this.reportPoolMismatch(expr, srcPid, recvPool);
                    }
                  } else if (v.code == MS_ERR_DANGLING_ARENA) {
                    this.reportClosedPool(expr, recvPool);
                  }
                }
                vi += 1;
              }
            }
          }
        } else if (isPoolCloseMethod(mem.namePtr, mem.nameLen)) {
          this.checker.closePool(recvPool, expr.line);
          this.setPoolClosed(recvPool, true);
        }
      }
      // Recurse into arguments (e.g. `foo(pool.allocRaw())`)
      let arg = expr.firstChild;
      while (arg != null) {
        this.checkExpr(arg, depth + 1);
        arg = arg.next;
      }
      this.checkExpr(mem.left, depth + 1);
      return;
    }

    this.checkExpr(expr.left, depth + 1);
    this.checkExpr(expr.right, depth + 1);
    this.checkExpr(expr.extra, depth + 1);
    let ch = expr.firstChild;
    while (ch != null) {
      this.checkExpr(ch, depth + 1);
      ch = ch.next;
    }
  }

  checkStmt(stmt: AstNode?, depth: i32): bool {
    if (stmt == null || depth > PP_MAX_DEPTH) return false;
    let k = stmt.kind;
    if (k == NodeKind.Lambda) return false;

    if (k == NodeKind.Block) {
      let savedPools = this.pools;
      let savedPtrs = this.ptrs;
      let terminated = false;
      let ch = stmt.firstChild;
      while (ch != null) {
        if (!terminated) {
          if (this.checkStmt(ch, depth + 1)) {
            terminated = true;
          }
        }
        ch = ch.next;
      }
      this.pools = savedPools;
      this.ptrs = savedPtrs;
      return terminated;
    }

    if (k == NodeKind.Let) {
      let rhs = stmt.right;
      if (rhs != null) this.checkExpr(rhs, depth + 1);
      if (stmt.nameLen > 0) {
        if (this.isNewPoolExpr(rhs) || isPoolTypeNode(stmt.typeNode)) {
          if (rhs != null && rhs.kind == NodeKind.Ident) {
            let aliasPool = this.findPool(rhs.namePtr, rhs.nameLen);
            if (aliasPool != MS_POOL_NONE) {
              this.bindPool(stmt.namePtr, stmt.nameLen, aliasPool);
              return false;
            }
          }
          let pid = this.allocPoolId(stmt.namePtr, stmt.nameLen);
          if (pid >= 0) this.bindPool(stmt.namePtr, stmt.nameLen, pid);
          return false;
        }
        if (rhs != null && rhs.kind == NodeKind.Ident) {
          let aliasPool = this.findPool(rhs.namePtr, rhs.nameLen);
          if (aliasPool != MS_POOL_NONE) {
            this.bindPool(stmt.namePtr, stmt.nameLen, aliasPool);
            return false;
          }
          let rVar = this.findPtrVar(rhs.namePtr, rhs.nameLen);
          if (rVar >= 0) {
            let dstVar = this.allocVarId();
            if (dstVar >= 0) {
              this.bindPtrVar(stmt.namePtr, stmt.nameLen, dstVar);
              this.checker.assignMustCopy(dstVar, rVar);
            }
            return false;
          }
        }
        let srcPool = this.exprAllocSourcePool(rhs);
        if (srcPool != MS_POOL_NONE) {
          let dstVar = this.allocVarId();
          if (dstVar >= 0) {
            this.bindPtrVar(stmt.namePtr, stmt.nameLen, dstVar);
            this.checker.allocInPool(dstVar, srcPool, 8 as i64, stmt.line);
          }
        }
      }
      return false;
    }

    if (k == NodeKind.ExprStmt) {
      this.checkExpr(stmt.left, depth + 1);
      return false;
    }

    if (k == NodeKind.Return) {
      this.checkExpr(stmt.left, depth + 1);
      return true;
    }

    if (k == NodeKind.Throw) {
      this.checkExpr(stmt.left, depth + 1);
      return true;
    }

    if (k == NodeKind.If) {
      this.checkExpr(stmt.left, depth + 1);
      let before = this.snapshotClosed();
      let thenTerm = this.checkStmt(stmt.right, depth + 1);
      let afterThen = this.snapshotClosed();
      this.restoreClosed(before);
      let elseTerm = false;
      if (stmt.extra != null) {
        elseTerm = this.checkStmt(stmt.extra, depth + 1);
      }
      if (thenTerm && !elseTerm) {
        // Keep else closed state.
      } else if (!thenTerm && elseTerm) {
        this.restoreClosed(afterThen);
      } else if (!thenTerm && !elseTerm) {
        this.intersectClosed(afterThen);
      }
      return thenTerm && elseTerm;
    }

    if (k == NodeKind.While || k == NodeKind.ForIn) {
      this.checkExpr(stmt.left, depth + 1);
      let before = this.snapshotClosed();
      this.checkStmt(stmt.right, depth + 1);
      this.restoreClosed(before);
      return false;
    }

    if (k == NodeKind.For) {
      let savedPools = this.pools;
      let savedPtrs = this.ptrs;
      if (stmt.extra != null) this.checkStmt(stmt.extra, depth + 1);
      if (stmt.left != null) this.checkExpr(stmt.left, depth + 1);
      let before = this.snapshotClosed();
      if (stmt.right != null) this.checkExpr(stmt.right, depth + 1);
      if (stmt.firstChild != null) this.checkStmt(stmt.firstChild, depth + 1);
      this.restoreClosed(before);
      this.pools = savedPools;
      this.ptrs = savedPtrs;
      return false;
    }

    if (k == NodeKind.Try) {
      let before = this.snapshotClosed();
      this.checkStmt(stmt.left, depth + 1);
      this.restoreClosed(before);
      this.checkStmt(stmt.right, depth + 1);
      this.checkStmt(stmt.extra, depth + 1);
      return false;
    }

    if (stmt.left != null) this.checkExpr(stmt.left, depth + 1);
    if (stmt.right != null) this.checkStmt(stmt.right, depth + 1);
    return false;
  }

  checkFnParams(fnNode: AstNode): void {
    let p = fnNode.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && p.nameLen > 0) {
        if (isPoolTypeNode(p.typeNode)) {
          let pid = this.allocPoolId(p.namePtr, p.nameLen);
          if (pid >= 0) this.bindPool(p.namePtr, p.nameLen, pid);
        } else if (p.typeNode != null && p.typeNode.kind == NodeKind.TypeNamed && this.poolFields != null) {
          let pf: PpFieldEntry? = this.poolFields;
          while (pf != null) {
            if (
              pf.ownerLen == p.typeNode.nameLen &&
              bytesSliceEqual(pf.ownerPtr, pf.ownerLen, p.typeNode.namePtr, p.typeNode.nameLen)
            ) {
              let mb = new ByteBuffer(64);
              mb.writeView(p.nameView());
              mb.writeByte('.' as u8);
              mb.writeView(String.new(pf.fieldPtr, pf.fieldLen as isize));
              let k = mb.toView();
              let pid = this.allocPoolId(k.data as usize, k.len as i32);
              if (pid >= 0) this.bindPool(k.data as usize, k.len as i32, pid);
            }
            pf = pf.next;
          }
        }
      }
      p = p.next;
    }
  }
}

function collectPoolFields(prog: AstNode): PpFieldEntry? {
  let head: PpFieldEntry? = null;
  let d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Class || d.kind == NodeKind.Struct) {
      let ch = d.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Field && ch.nameLen > 0 && isPoolTypeNode(ch.typeNode)) {
          head = new PpFieldEntry(d.namePtr, d.nameLen, ch.namePtr, ch.nameLen, head);
        }
        ch = ch.next;
      }
    }
    d = d.next;
  }
  return head;
}

function nodeMentionsPoolHint(node: AstNode?, poolFields: PpFieldEntry?, depth: i32): bool {
  if (node == null || depth > PP_MAX_DEPTH) return false;
  let k = node.kind;
  if (k == NodeKind.NewExpr && isPoolTypeNode(node.typeNode)) return true;
  if (k == NodeKind.Let && isPoolTypeNode(node.typeNode)) return true;
  if (k == NodeKind.Param && isPoolTypeNode(node.typeNode)) return true;
  if (poolFields != null && k == NodeKind.Param && node.typeNode != null && node.typeNode.kind == NodeKind.TypeNamed) {
    let pf: PpFieldEntry? = poolFields;
    while (pf != null) {
      if (pf.ownerLen == node.typeNode.nameLen && bytesSliceEqual(pf.ownerPtr, pf.ownerLen, node.typeNode.namePtr, node.typeNode.nameLen)) {
        return true;
      }
      pf = pf.next;
    }
  }
  if (nodeMentionsPoolHint(node.left, poolFields, depth + 1)) return true;
  if (nodeMentionsPoolHint(node.right, poolFields, depth + 1)) return true;
  if (nodeMentionsPoolHint(node.extra, poolFields, depth + 1)) return true;
  let ch = node.firstChild;
  while (ch != null) {
    if (nodeMentionsPoolHint(ch, poolFields, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

export function checkPoolProvenance(prog: AstNode): void {
  let poolFields = collectPoolFields(prog);
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
      if (nodeMentionsPoolHint(cur, poolFields, 0)) {
        let ctx = new PoolProvCtx(poolFields);
        ctx.checkFnParams(cur);
        ctx.checkStmt(cur.right, 0);
      }
    }
    cur = cur.next;
  }
}
