// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Copy Streaming XML Parser & Surgical CST Splice Engine.
import { stdAlloc } from "../alloc/arena";
import { cstAddChild, CstNode, cstNewArena, cstNewNode, cstNodePtr } from "../../dsl/linear-cst";
import { unparseSplice } from "../../dsl/unparser";

export const XML_DOC: i32 = 1;
export const XML_ELEM: i32 = 2;
export const XML_ATTR: i32 = 3;
export const XML_TEXT: i32 = 4;
export const XML_COMMENT: i32 = 5;

function isWs(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

function isNameChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95 || c == 45 || c == 58 || c == 46;
}

function spanEq(p: ptr<u8>, s1: i32, l1: i32, s2: i32, l2: i32): bool {
  if (l1 != l2) return false;
  for (let i: i32 = 0; i < l1; i++) {
    if (p[s1 + i] != p[s2 + i]) return false;
  }
  return true;
}

// Parse XML into a CstArena (pointer written to `outArenaSlot` if non-zero).
// Returns root XML_DOC node ID on success, or -1 on malformed/mismatched tags.
export function xmlParse(srcPtr: usize, srcLen: i32, outArenaSlot: usize): i32 {
  if (srcPtr == 0 || srcLen < 0) return -1;
  let arenaPtr: usize = cstNewArena(srcPtr, srcLen, 512);
  if (outArenaSlot != 0) store<usize>(outArenaSlot, arenaPtr);
  let docId: i32 = cstNewNode(arenaPtr, XML_DOC, 0, srcLen);

  let maxDepth: i32 = 128;
  let tagStart: ptr<i32> = stdAlloc(maxDepth * 4) as ptr<i32>;
  let tagLen: ptr<i32> = stdAlloc(maxDepth * 4) as ptr<i32>;
  let nodeStk: ptr<i32> = stdAlloc(maxDepth * 4) as ptr<i32>;
  nodeStk[0] = docId;
  let depth: i32 = 0;

  let p: ptr<u8> = srcPtr as ptr<u8>;
  let pos: i32 = 0;

  while (pos < srcLen) {
    let ch: i32 = p[pos] as i32;
    if (ch == 60) {
      // Comment <!-- ... -->
      if (pos + 3 < srcLen && (p[pos + 1] as i32) == 33 && (p[pos + 2] as i32) == 45 && (p[pos + 3] as i32) == 45) {
        let cs: i32 = pos;
        pos += 4;
        while (pos + 2 < srcLen) {
          if ((p[pos] as i32) == 45 && (p[pos + 1] as i32) == 45 && (p[pos + 2] as i32) == 62) {
            pos += 3;
            break;
          }
          pos += 1;
        }
        let cid: i32 = cstNewNode(arenaPtr, XML_COMMENT, cs, pos);
        cstAddChild(arenaPtr, nodeStk[depth], cid);
        continue;
      }

      // Closing tag </name>
      if (pos + 1 < srcLen && (p[pos + 1] as i32) == 47) {
        pos += 2;
        while (pos < srcLen && isWs(p[pos] as i32)) pos += 1;
        let ns: i32 = pos;
        while (pos < srcLen && isNameChar(p[pos] as i32)) pos += 1;
        let nl: i32 = pos - ns;
        while (pos < srcLen && (p[pos] as i32) != 62) pos += 1;
        if (pos >= srcLen) return -1;
        pos += 1;
        if (depth <= 0) return -1;
        if (!spanEq(p, tagStart[depth], tagLen[depth], ns, nl)) return -1;
        changetype<CstNode>(cstNodePtr(arenaPtr, nodeStk[depth])).end = pos;
        depth -= 1;
        continue;
      }

      // Opening or self-closing tag <name ...>
      let elemStart: i32 = pos;
      pos += 1;
      while (pos < srcLen && isWs(p[pos] as i32)) pos += 1;
      let ns: i32 = pos;
      while (pos < srcLen && isNameChar(p[pos] as i32)) pos += 1;
      let nl: i32 = pos - ns;
      if (nl <= 0) return -1;

      let eid: i32 = cstNewNode(arenaPtr, XML_ELEM, elemStart, elemStart);
      cstAddChild(arenaPtr, nodeStk[depth], eid);

      let selfClose: bool = false;
      while (pos < srcLen) {
        while (pos < srcLen && isWs(p[pos] as i32)) pos += 1;
        if (pos >= srcLen) return -1;
        let c: i32 = p[pos] as i32;
        if (c == 62) {
          pos += 1;
          break;
        }
        if (c == 47 && pos + 1 < srcLen && (p[pos + 1] as i32) == 62) {
          selfClose = true;
          pos += 2;
          break;
        }
        let as_: i32 = pos;
        while (pos < srcLen && isNameChar(p[pos] as i32)) pos += 1;
        while (pos < srcLen && isWs(p[pos] as i32)) pos += 1;
        if (pos < srcLen && (p[pos] as i32) == 61) {
          pos += 1;
          while (pos < srcLen && isWs(p[pos] as i32)) pos += 1;
          if (pos < srcLen && ((p[pos] as i32) == 34 || (p[pos] as i32) == 39)) {
            let q: i32 = p[pos] as i32;
            pos += 1;
            while (pos < srcLen && (p[pos] as i32) != q) pos += 1;
            if (pos < srcLen) pos += 1;
          }
          let aid: i32 = cstNewNode(arenaPtr, XML_ATTR, as_, pos);
          cstAddChild(arenaPtr, eid, aid);
        } else {
          pos += 1;
        }
      }

      if (selfClose) {
        changetype<CstNode>(cstNodePtr(arenaPtr, eid)).end = pos;
      } else {
        if (depth + 1 >= maxDepth) return -1;
        depth += 1;
        tagStart[depth] = ns;
        tagLen[depth] = nl;
        nodeStk[depth] = eid;
      }
    } else {
      let ts: i32 = pos;
      let hasNonWs: bool = false;
      while (pos < srcLen && (p[pos] as i32) != 60) {
        if (!isWs(p[pos] as i32)) hasNonWs = true;
        pos += 1;
      }
      if (hasNonWs) {
        let tid: i32 = cstNewNode(arenaPtr, XML_TEXT, ts, pos);
        cstAddChild(arenaPtr, nodeStk[depth], tid);
      }
    }
  }

  if (depth != 0) return -1;
  return docId;
}

export function xmlCountByKind(arenaPtr: usize, nodeId: i32, kind: i32): i32 {
  if (arenaPtr == 0 || nodeId < 0) return 0;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  let cnt: i32 = n.kind == kind ? 1 : 0;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    cnt += xmlCountByKind(arenaPtr, ch, kind);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return cnt;
}

export function xmlSpliceElement(
  srcPtr: usize,
  srcLen: i32,
  arenaPtr: usize,
  nodeId: i32,
  replPtr: usize,
  replLen: i32,
  outBuf: usize
): i32 {
  if (arenaPtr == 0 || nodeId < 0) return -1;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  return unparseSplice(srcPtr, srcLen, n.start, n.end, replPtr, replLen, outBuf);
}
