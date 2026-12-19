// SPDX-License-Identifier: AGPL-3.0-or-later
// Content-Hashed Proof Lockfile Emitter (`--emit-proof-lock`).
// Computes deterministic FNV-1a 64-bit hashes over each `@verified` function's
// AST + contracts so CI can cache Lean 4 / formal verification results.
import { print } from "@modelscript/std/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, DECL_FLAG_DECLARE, NodeKind } from "../ir/ast";
import { countVerifiedCerts } from "./cert";

let gEmitProofLock: bool = false;

export function setEmitProofLock(on: bool): void {
  gEmitProofLock = on;
}

export function getEmitProofLock(): bool {
  return gEmitProofLock;
}

function fnvMixByte(h: u64, b: u64): u64 {
  return (h ^ b) * (1099511628211 as u64);
}

function fnvMixI32(h: u64, v: i32): u64 {
  let u = v as u64;
  let r = fnvMixByte(h, u & (255 as u64));
  r = fnvMixByte(r, (u >> (8 as u64)) & (255 as u64));
  r = fnvMixByte(r, (u >> (16 as u64)) & (255 as u64));
  return fnvMixByte(r, (u >> (24 as u64)) & (255 as u64));
}

function fnvMixView(h: u64, sv: StringView): u64 {
  let r = h;
  let i: isize = 0;
  while (i < sv.len) {
    r = fnvMixByte(r, sv.data[i] as u64);
    i += 1;
  }
  return r;
}

function hashAstNode(h: u64, n: AstNode?, depth: i32): u64 {
  if (n == null || depth > 48) return fnvMixByte(h, 0 as u64);
  let r = fnvMixI32(h, n.kind);
  r = fnvMixI32(r, n.op);
  r = fnvMixI32(r, n.intVal);
  if (n.nameLen > 0) r = fnvMixView(r, n.nameView());
  r = hashAstNode(r, n.left, depth + 1);
  r = hashAstNode(r, n.right, depth + 1);
  r = hashAstNode(r, n.extra, depth + 1);
  let ch = n.firstChild;
  while (ch != null) {
    r = hashAstNode(r, ch, depth + 1);
    ch = ch.next;
  }
  return r;
}

function writeHexU64(b: ByteBuffer, v: u64): void {
  let shift: i32 = 60;
  while (shift >= 0) {
    let nib = ((v >> (shift as u64)) & (15 as u64)) as i32;
    let ch: u8 = (48 + nib) as u8 if nib < 10 else (87 + nib) as u8;
    b.writeByte(ch);
    shift -= 4;
  }
}

function isVerifiedNode(fn: AstNode): bool {
  let cur = fn.typeNode;
  let target = StringView.fromCString("verified" as usize);
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(target)) return true;
    cur = cur.next;
  }
  return false;
}

export function emitProofLockJson(prog: AstNode): void {
  let b = new ByteBuffer(512);
  b.writeString("{\"version\":1,\"verifiedCerts\":" as u8*);
  b.writeDecimalI32(countVerifiedCerts());
  b.writeString(",\"entries\":[" as u8*);
  let cur = prog.firstChild;
  let first = true;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0 && isVerifiedNode(cur)) {
      let h: u64 = 14695981039346656037 as u64;
      h = hashAstNode(h, cur, 0);
      if (!first) b.writeByte(',' as u8);
      b.writeString("{\"fn\":\"" as u8*);
      b.writeView(cur.nameView());
      b.writeString("\",\"hash\":\"" as u8*);
      writeHexU64(b, h);
      b.writeString("\"}" as u8*);
      first = false;
    }
    cur = cur.next;
  }
  b.writeString("]}\n" as u8*);
  print(b.data as usize, b.len as usize);
}
