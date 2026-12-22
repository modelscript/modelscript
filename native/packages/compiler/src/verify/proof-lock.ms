// SPDX-License-Identifier: AGPL-3.0-or-later
// Content-Hashed Proof Lockfile Emitter & Verifier (`--emit-proof-lock`, `--check-proof-lock=<path>`).
// Computes deterministic SHA-256 digests over each `@verified` function's canonical AST,
// types, exact IEEE-754 float bits, contracts, and transitive local callees so CI can
// cache Lean 4 / formal verification results reliably.
import { sha256Hex } from "@modelscript/std/crypto";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagError } from "../diag";
import { AstNode, DECL_FLAG_DECLARE, NodeKind } from "../ir/ast";
import { f64ToBits } from "../ir/mir-builder";
import {
  ProofCert,
  certKindName,
  countVerifiedCerts,
  getProofCertsHead,
  writeCertPayloadJson,
} from "./cert";

let gEmitProofLock: bool = false;

export function setEmitProofLock(on: bool): void {
  gEmitProofLock = on;
}

export function getEmitProofLock(): bool {
  return gEmitProofLock;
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

class VisitedFn {
  name: String;
  next: VisitedFn?;
  constructor(name: String, next: VisitedFn?) {
    this.name = name;
    this.next = next;
  }
}

function isVisitedFn(head: VisitedFn?, name: String): bool {
  let cur = head;
  while (cur != null) {
    if (cur.name.equals(name)) return true;
    cur = cur.next;
  }
  return false;
}

function findLocalFnByName(prog: AstNode, name: String): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && (cur.op & DECL_FLAG_DECLARE) == 0 && cur.right != null) {
      if (cur.nameView().equals(name)) return cur;
    }
    cur = cur.next;
  }
  return null;
}

function serializeAstNode(b: ByteBuffer, n: AstNode?, depth: i32): void {
  if (n == null || depth > 48) {
    b.writeString("N;" as u8*);
    return;
  }
  b.writeByte('(' as u8);
  b.writeDecimalI32(n.kind);
  b.writeByte(',' as u8);
  b.writeDecimalI32(n.op);
  b.writeByte(',' as u8);
  b.writeDecimalI32(n.intVal);
  if (n.kind == NodeKind.Float) {
    b.writeString(",f" as u8*);
    writeHexU64(b, n.intVal64 as u64);
  }
  if (n.nameLen > 0) {
    b.writeByte(':' as u8);
    b.writeDecimalI32(n.nameLen as i32);
    b.writeByte('=' as u8);
    b.writeView(n.nameView());
  }
  b.writeByte('[' as u8);
  serializeAstNode(b, n.typeNode, depth + 1);
  serializeAstNode(b, n.left, depth + 1);
  serializeAstNode(b, n.right, depth + 1);
  serializeAstNode(b, n.extra, depth + 1);
  let ch = n.firstChild;
  while (ch != null) {
    serializeAstNode(b, ch, depth + 1);
    ch = ch.next;
  }
  b.writeString("])" as u8*);
}

function collectTransitiveCallees(
  b: ByteBuffer,
  prog: AstNode,
  n: AstNode?,
  visited: VisitedFn?,
  depth: i32,
  callDepth: i32
): VisitedFn? {
  if (n == null || depth > 48 || callDepth > 8) return visited;
  let vis = visited;
  if (n.kind == NodeKind.Call && n.left != null && n.left.kind == NodeKind.Ident) {
    let cname = n.left.nameView();
    if (!isVisitedFn(vis, cname)) {
      let callee = findLocalFnByName(prog, cname);
      if (callee != null) {
        vis = new VisitedFn(cname, vis);
        b.writeString("|callee:" as u8*);
        b.writeView(cname);
        b.writeByte('=' as u8);
        serializeAstNode(b, callee, 0);
        vis = collectTransitiveCallees(b, prog, callee.right, vis, 0, callDepth + 1);
      }
    }
  }
  vis = collectTransitiveCallees(b, prog, n.left, vis, depth + 1, callDepth);
  vis = collectTransitiveCallees(b, prog, n.right, vis, depth + 1, callDepth);
  vis = collectTransitiveCallees(b, prog, n.extra, vis, depth + 1, callDepth);
  let ch = n.firstChild;
  while (ch != null) {
    vis = collectTransitiveCallees(b, prog, ch, vis, depth + 1, callDepth);
    ch = ch.next;
  }
  return vis;
}

function computeVerifiedFnHash(prog: AstNode, fn: AstNode): String {
  let b = new ByteBuffer(1024);
  b.writeString("ms-proof-lock-v2:" as u8*);
  b.writeView(fn.nameView());
  b.writeByte(':' as u8);
  serializeAstNode(b, fn, 0);
  let vis = new VisitedFn(fn.nameView(), null);
  collectTransitiveCallees(b, prog, fn.right, vis, 0, 0);
  return sha256Hex(b.toView());
}

function isVerifiedNode(fn: AstNode): bool {
  let cur = fn.typeNode;
  let target = String.fromCString("verified" as usize);
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(target)) return true;
    cur = cur.next;
  }
  return false;
}

// Compute deterministic SHA-256 digest over any ProofCert payload (all kinds:
// farkas, interval, lra, euf, horn, lrat, sos, egraph, direct).
export function computeCertDigest(c: ProofCert): String {
  let b = new ByteBuffer(256);
  b.writeString("ms-proof-cert-v2:" as u8*);
  b.writeView(certKindName(c.kind));
  b.writeByte(':' as u8);
  writeCertPayloadJson(b, c);
  return sha256Hex(b.toView());
}

export function emitProofLockJson(prog: AstNode): void {
  let b = new ByteBuffer(512);
  b.writeString("{\"version\":2,\"verifiedCerts\":" as u8*);
  b.writeDecimalI32(countVerifiedCerts());
  b.writeString(",\"entries\":[" as u8*);
  let cur = prog.firstChild;
  let first = true;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0 && isVerifiedNode(cur)) {
      let hex = computeVerifiedFnHash(prog, cur);
      if (!first) b.writeByte(',' as u8);
      b.writeString("{\"fn\":\"" as u8*);
      b.writeView(cur.nameView());
      b.writeString("\",\"hash\":\"" as u8*);
      b.writeView(hex);
      b.writeString("\"}" as u8*);
      first = false;
    }
    cur = cur.next;
  }
  b.writeString("],\"certDigests\":[" as u8*);
  let pc = getProofCertsHead();
  let cFirst = true;
  while (pc != null) {
    if (pc.verified) {
      let dig = computeCertDigest(pc);
      if (!cFirst) b.writeByte(',' as u8);
      b.writeString("{\"fn\":\"" as u8*);
      b.writeView(pc.fnName);
      b.writeString("\",\"kind\":\"" as u8*);
      b.writeView(certKindName(pc.kind));
      b.writeString("\",\"digest\":\"" as u8*);
      b.writeView(dig);
      b.writeString("\"}" as u8*);
      cFirst = false;
    }
    pc = pc.next;
  }
  b.writeString("]}\n" as u8*);
  print(b.data as usize, b.len as usize);
}

function textContainsView(haystack: String, needle: String): bool {
  if (needle.len > haystack.len) return false;
  let i: isize = 0;
  let lim = haystack.len - needle.len;
  while (i <= lim) {
    let ok = true;
    let j: isize = 0;
    while (j < needle.len) {
      unsafe { if (haystack.data[i + j] != needle.data[j]) {
        ok = false;
        break;
      } }
      j += 1;
    }
    if (ok) return true;
    i += 1;
  }
  return false;
}

function lockContainsEntry(lockText: String, fnName: String, expectedHex: String): bool {
  let pat = new ByteBuffer(128);
  pat.writeString("{\"fn\":\"" as u8*);
  pat.writeView(fnName);
  pat.writeString("\",\"hash\":\"" as u8*);
  pat.writeView(expectedHex);
  pat.writeString("\"}" as u8*);
  return textContainsView(lockText, pat.toView());
}

function lockContainsCertDigest(lockText: String, fnName: String, kindName: String, expectedDigest: String): bool {
  let pat = new ByteBuffer(192);
  pat.writeString("{\"fn\":\"" as u8*);
  pat.writeView(fnName);
  pat.writeString("\",\"kind\":\"" as u8*);
  pat.writeView(kindName);
  pat.writeString("\",\"digest\":\"" as u8*);
  pat.writeView(expectedDigest);
  pat.writeString("\"}" as u8*);
  return textContainsView(lockText, pat.toView());
}

export function verifyProofLockCertDigests(lockText: String): bool {
  let marker = String.fromCString("\"certDigests\":[" as usize);
  if (!textContainsView(lockText, marker)) return true;
  let allOk = true;
  let pc = getProofCertsHead();
  while (pc != null) {
    if (pc.verified) {
      let kn = certKindName(pc.kind);
      let dig = computeCertDigest(pc);
      if (!lockContainsCertDigest(lockText, pc.fnName, kn, dig)) {
        let mb = new ByteBuffer(192);
        mb.writeString("check-proof-lock: certificate digest mismatch for '" as u8*);
        mb.writeView(pc.fnName);
        mb.writeString("' (" as u8*);
        mb.writeView(kn);
        mb.writeByte(')' as u8);
        mb.writeByte(0);
        diagError(mb.data as u8*);
        allOk = false;
      }
    }
    pc = pc.next;
  }
  return allOk;
}

export function verifyProofLockFile(prog: AstNode, lockPath: String): bool {
  let content = readFileToStringView(lockPath);
  if (content.len <= 0) {
    diagError("check-proof-lock: failed to read lockfile");
    return false;
  }
  let allOk = true;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0 && isVerifiedNode(cur)) {
      let nm = cur.nameView();
      let hex = computeVerifiedFnHash(prog, cur);
      if (!lockContainsEntry(content, nm, hex)) {
        let mb = new ByteBuffer(192);
        mb.writeString("check-proof-lock: hash mismatch or missing entry for '" as u8*);
        mb.writeView(nm);
        mb.writeByte('\'' as u8);
        mb.writeByte(0);
        diagError(mb.data as u8*);
        allOk = false;
      }
    }
    cur = cur.next;
  }
  if (!verifyProofLockCertDigests(content)) {
    allOk = false;
  }
  return allOk;
}
