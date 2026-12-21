// SPDX-License-Identifier: AGPL-3.0-or-later
// Safety & TCB Audit Report (`msc --audit-safety`).
// Summarizes statically proved proof certificates, remaining runtime contract checks,
// trusted FFI (`@external` / `declare`) declarations, `mmio` hardware blocks, and raw pointer casts.
import { print } from "@modelscript/std/sys/bootstrap/io";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, DECL_FLAG_DECLARE, NodeKind } from "../ir/ast";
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

  constructor() {
    this.fns = 0;
    this.externFns = 0;
    this.mmioBlocks = 0;
    this.rawPtrCasts = 0;
    this.contractGuards = 0;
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
  b.writeString(",\"verifiedCfgBlocks\":" as u8*);
  b.writeDecimalI32(getVerifiedMirBlocks());
  b.writeString("}\n" as u8*);
  print(b.data as usize, b.len as usize);
}
