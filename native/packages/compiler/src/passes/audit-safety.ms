// SPDX-License-Identifier: AGPL-3.0-or-later
// Safety & TCB Audit Report (`msc --audit-safety`).
// Summarizes statically proved proof certificates, remaining runtime contract checks,
// trusted FFI (`@external` / `declare`) declarations, `mmio` hardware blocks, and raw pointer casts.
import { print } from "@modelscript/std/sys/bootstrap/io";
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, BLOCK_FLAG_UNSAFE, CAST_FLAG_USER, DECL_FLAG_DECLARE, DECL_FLAG_UNSAFE, NodeKind } from "../ir/ast";
import { isTypedPtr } from "../ir/types";
import { TK_STAR } from "../parse/tokens";
import { diagFilePathForId } from "../diag";
import { getRuntimeContractGuardCount } from "../elaborate/index";
import { countVerifiedCerts } from "../verify/cert";
import { getVerifiedMirBlocks } from "./verify-post-opt";

let gAuditSafety: bool = false;

export function setAuditSafety(on: bool): void {
  gAuditSafety = on;
}

export function getAuditSafety(): bool {
  return gAuditSafety;
}

class AuditCounters {
  fns: i32;
  externFns: i32;
  mmioBlocks: i32;
  rawPtrCasts: i32;
  contractGuards: i32;
  unsafeBlocks: i32;
  unsafeFns: i32;

  constructor() {
    this.fns = 0;
    this.externFns = 0;
    this.mmioBlocks = 0;
    this.rawPtrCasts = 0;
    this.contractGuards = 0;
    this.unsafeBlocks = 0;
    this.unsafeFns = 0;
  }
}

function isPtrTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  if (ty.op > 0) return true;
  return ty.nameLen == 3 && bytesSliceEqual(ty.namePtr, 3, "ptr" as usize, 3);
}

function scanAuditNode(node: AstNode?, c: AuditCounters, depth: i32): void {
  if (node == null || depth > 64) return;
  let k = node.kind;
  if (k == NodeKind.Cast && isPtrTypeNode(node.typeNode)) {
    c.rawPtrCasts = c.rawPtrCasts + 1;
  } else if (k == NodeKind.Block && (node.op & BLOCK_FLAG_UNSAFE) != 0) {
    c.unsafeBlocks = c.unsafeBlocks + 1;
  } else if (k == NodeKind.Contract) {
    c.contractGuards = c.contractGuards + 1;
  }
  scanAuditNode(node.left, c, depth + 1);
  scanAuditNode(node.right, c, depth + 1);
  scanAuditNode(node.extra, c, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    scanAuditNode(ch, c, depth + 1);
    ch = ch.next;
  }
}

export function emitSafetyAuditReport(prog: AstNode): void {
  let c = new AuditCounters();
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn) {
      if ((cur.op & DECL_FLAG_DECLARE) != 0 || cur.right == null) {
        c.externFns = c.externFns + 1;
      } else {
        c.fns = c.fns + 1;
        if ((cur.op & DECL_FLAG_UNSAFE) != 0) {
          c.unsafeFns = c.unsafeFns + 1;
        }
        scanAuditNode(cur.right, c, 0);
      }
    } else if (cur.kind == NodeKind.Mmio) {
      c.mmioBlocks = c.mmioBlocks + 1;
    }
    cur = cur.next;
  }
  let proved = countVerifiedCerts();
  let runtimeGuards = c.contractGuards + getRuntimeContractGuardCount();
  let b = new ByteBuffer(256);
  b.writeString("{\"functions\":" as u8*);
  b.writeDecimalI32(c.fns);
  b.writeString(",\"provedCerts\":" as u8*);
  b.writeDecimalI32(proved);
  b.writeString(",\"runtimeContractGuards\":" as u8*);
  b.writeDecimalI32(runtimeGuards);
  b.writeString(",\"externFfiDecls\":" as u8*);
  b.writeDecimalI32(c.externFns);
  b.writeString(",\"mmioBlocks\":" as u8*);
  b.writeDecimalI32(c.mmioBlocks);
  b.writeString(",\"rawPtrCasts\":" as u8*);
  b.writeDecimalI32(c.rawPtrCasts);
  b.writeString(",\"unsafeBlocks\":" as u8*);
  b.writeDecimalI32(c.unsafeBlocks);
  b.writeString(",\"unsafeFns\":" as u8*);
  b.writeDecimalI32(c.unsafeFns);
  b.writeString(",\"verifiedCfgBlocks\":" as u8*);
  b.writeDecimalI32(getVerifiedMirBlocks());
  b.writeString("}\n" as u8*);
  print(b.data as usize, b.len as usize);
}

class StdPkgCounters {
  pkgPtr: usize;
  pkgLen: i32;
  unsafeBlocks: i32;
  unsafeFns: i32;
  rawCasts: i32;
  rawDerefs: i32;
  ffiCalls: i32;
  next: usize;
}

class FfiNameEntry {
  namePtr: usize;
  nameLen: i32;
  next: usize;
}

function nodeHasExternalAnn(fnNode: AstNode): bool {
  let ann = fnNode.typeNode;
  while (ann != null) {
    if (
      ann.kind == NodeKind.Annotation &&
      (bytesSliceEqual(ann.namePtr, ann.nameLen, "external" as usize, 8) ||
        bytesSliceEqual(ann.namePtr, ann.nameLen, "extern" as usize, 6))
    ) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function isFfiName(head: usize, namePtr: usize, nameLen: i32): bool {
  if (namePtr == 0 || nameLen <= 0) return false;
  let cur = head;
  while (cur != 0) {
    unsafe { let e = cur as FfiNameEntry;
    if (e.nameLen == nameLen && bytesSliceEqual(e.namePtr, nameLen, namePtr, nameLen)) {
      return true;
    }
    cur = e.next; }
  }
  return false;
}

function extractStdPkg(fileId: i32, outPtr: usize*, outLen: i32*): bool {
  if (fileId <= 0) return false;
  let p = diagFilePathForId(fileId);
  if (!p.isValid() || p.len < 17) return false;
  let needle = "packages/std/src/" as u8*;
  let nLen = 17;
  let pLen = p.len as i32;
  let limit = pLen - nLen;
  let base = p.data as usize;
  let i = 0;
  while (i <= limit) {
    if (bytesSliceEqual(base + (i as usize), nLen, needle as usize, nLen)) {
      let start = i + nLen;
      let end = start;
      unsafe { let bytes = base as u8*;
      while (end < pLen && bytes[end] != ('/' as u8)) {
        end += 1;
      } }
      if (end > start) {
        unsafe { outPtr[0] = base + (start as usize);
        outLen[0] = end - start; }
      } else {
        unsafe { outPtr[0] = "(root)" as usize;
        outLen[0] = 6; }
      }
      return true;
    }
    i += 1;
  }
  return false;
}

function findOrCreateStdPkg(headPtr: usize*, pkgPtr: usize, pkgLen: i32): StdPkgCounters {
  unsafe { let cur = headPtr[0];
  let tail: usize = 0;
  while (cur != 0) {
    let e = cur as StdPkgCounters;
    if (e.pkgLen == pkgLen && bytesSliceEqual(e.pkgPtr, pkgLen, pkgPtr, pkgLen)) {
      return e;
    }
    tail = cur;
    cur = e.next;
  }
  let nPtr = alloc(sizeof(StdPkgCounters) as usize);
  let n = nPtr as StdPkgCounters;
  n.pkgPtr = pkgPtr;
  n.pkgLen = pkgLen;
  n.unsafeBlocks = 0;
  n.unsafeFns = 0;
  n.rawCasts = 0;
  n.rawDerefs = 0;
  n.ffiCalls = 0;
  n.next = 0;
  if (tail == 0) headPtr[0] = nPtr;
  else (tail as StdPkgCounters).next = nPtr;
  return n; }
}

function scanStdAuditNode(node: AstNode?, pkg: StdPkgCounters, ffiHead: usize, depth: i32): void {
  if (node == null || depth > 64) return;
  let k = node.kind;
  if (k == NodeKind.Block && (node.op & BLOCK_FLAG_UNSAFE) != 0) {
    pkg.unsafeBlocks = pkg.unsafeBlocks + 1;
  } else if (k == NodeKind.Cast && (node.op & CAST_FLAG_USER) != 0 && isPtrTypeNode(node.typeNode)) {
    pkg.rawCasts = pkg.rawCasts + 1;
  } else if (k == NodeKind.Unary && node.op == TK_STAR) {
    pkg.rawDerefs = pkg.rawDerefs + 1;
  } else if (k == NodeKind.Index && node.fileId > 0) {
    let lNode = node.left;
    if (lNode != null && (isTypedPtr(lNode.resolvedType) || (lNode.kind == NodeKind.Cast && isPtrTypeNode(lNode.typeNode)))) {
      pkg.rawDerefs = pkg.rawDerefs + 1;
    }
  } else if (k == NodeKind.Call && node.left != null && node.left.kind == NodeKind.Ident) {
    if (isFfiName(ffiHead, node.left.namePtr, node.left.nameLen)) {
      pkg.ffiCalls = pkg.ffiCalls + 1;
    }
  }
  scanStdAuditNode(node.left, pkg, ffiHead, depth + 1);
  scanStdAuditNode(node.right, pkg, ffiHead, depth + 1);
  scanStdAuditNode(node.extra, pkg, ffiHead, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    scanStdAuditNode(ch, pkg, ffiHead, depth + 1);
    ch = ch.next;
  }
}

export function auditSafetyStdReport(prog: AstNode?): void {
  let b = new ByteBuffer(512);
  if (prog == null) {
    b.writeString("{\"packages\":[]}\n" as u8*);
    print(b.data as usize, b.len as usize);
    return;
  }
  let ffiHead: usize = 0;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_DECLARE) != 0 && nodeHasExternalAnn(cur)) {
      let ePtr = alloc(sizeof(FfiNameEntry) as usize);
      unsafe { let e = ePtr as FfiNameEntry;
      e.namePtr = cur.namePtr;
      e.nameLen = cur.nameLen;
      e.next = ffiHead; }
      ffiHead = ePtr;
    }
    cur = cur.next;
  }

  unsafe { let headPtr = alloc(8) as usize*;
  headPtr[0] = 0;
  let outPtr = alloc(8) as usize*;
  let outLen = alloc(4) as i32*;
  cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_DECLARE) == 0 && cur.right != null) {
      if (extractStdPkg(cur.fileId, outPtr, outLen)) {
        let pkg = findOrCreateStdPkg(headPtr, outPtr[0], outLen[0]);
        if ((cur.op & DECL_FLAG_UNSAFE) != 0) {
          pkg.unsafeFns = pkg.unsafeFns + 1;
        }
        scanStdAuditNode(cur.right, pkg, ffiHead, 0);
      }
    }
    cur = cur.next;
  }

  b.writeString("{\"packages\":[" as u8*);
  let pCur = headPtr[0];
  let first = true;
  while (pCur != 0) {
    let e = pCur as StdPkgCounters;
    if (!first) b.writeByte(44); // ','
    first = false;
    b.writeString("{\"pkg\":\"" as u8*);
    b.writeBytes(e.pkgPtr as u8*, e.pkgLen as isize);
    b.writeString("\",\"unsafeBlocks\":" as u8*);
    b.writeDecimalI32(e.unsafeBlocks);
    b.writeString(",\"unsafeFns\":" as u8*);
    b.writeDecimalI32(e.unsafeFns);
    b.writeString(",\"rawCasts\":" as u8*);
    b.writeDecimalI32(e.rawCasts);
    b.writeString(",\"rawDerefs\":" as u8*);
    b.writeDecimalI32(e.rawDerefs);
    b.writeString(",\"ffiCalls\":" as u8*);
    b.writeDecimalI32(e.ffiCalls);
    b.writeByte(125); // '}'
    pCur = e.next;
  } }
  b.writeString("]}\n" as u8*);
  print(b.data as usize, b.len as usize);
}
