// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear CST Unparser, Trivia-Preserving Printer & Surgical Edit Session.
// Integrates directly with native relative-span `CstArena` (`../parse/cst`).
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CstArena, CstNode } from "../parse/cst";

class UnparseFmtState {
  outBuf: ByteBuffer;
  srcPtr: usize;
  absStarts: i32*;
  indent: i32;
  atLineStart: i32;
  prevByte: i32;
}

function unpEmitIndent(st: UnparseFmtState): void {
  for (let i: i32 = 0; i < st.indent; i += 1) {
    st.outBuf.writeByte(32);
    st.outBuf.writeByte(32);
  }
  st.atLineStart = 0;
}

function unpIsWordByte(c: i32): i32 {
  if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95) return 1;
  return 0;
}

function unpWalk(st: UnparseFmtState, arena: CstArena, nodeId: i32, depth: i32): void {
  if (depth > 64 || nodeId < 0 || nodeId >= arena.nodeCount) return;
  unsafe {
    let n = arena.nodePtr(nodeId) as CstNode;
    let firstChild: i32 = n.firstChild;
    let byteLen: i32 = n.byteLen;
    if (firstChild < 0 && byteLen > 0) {
      let start: i32 = st.absStarts[nodeId];
      if (start < 0 || start + byteLen > arena.srcLen) return;
      let firstCh: i32 = (st.srcPtr as u8*)[start] as i32;
      let lastCh: i32 = (st.srcPtr as u8*)[start + byteLen - 1] as i32;

      if (byteLen == 1 && firstCh == 125) { // '}'
        if (st.indent > 0) st.indent -= 1;
        if (st.atLineStart == 0) st.outBuf.writeByte(10);
        unpEmitIndent(st);
        st.outBuf.writeByte(125);
        st.outBuf.writeByte(10);
        st.atLineStart = 1;
        st.prevByte = 125;
        return;
      }

      if (st.atLineStart != 0) {
        unpEmitIndent(st);
      } else {
        let needSpace: i32 = 1;
        if (firstCh == 59 || firstCh == 44 || firstCh == 41 || firstCh == 93 || firstCh == 58 || firstCh == 46) {
          needSpace = 0;
        }
        if (firstCh == 40 && unpIsWordByte(st.prevByte) != 0) needSpace = 0;
        if (st.prevByte == 40 || st.prevByte == 91 || st.prevByte == 46 || st.prevByte == 38 || st.prevByte == 33) {
          needSpace = 0;
        }
        if (needSpace != 0) st.outBuf.writeByte(32);
      }

      st.outBuf.writeBytes((st.srcPtr + (start as usize)) as u8*, byteLen as isize);
      st.prevByte = lastCh;

      if (byteLen == 1 && firstCh == 123) { // '{'
        st.indent += 1;
        st.outBuf.writeByte(10);
        st.atLineStart = 1;
      } else if (byteLen == 1 && firstCh == 59) { // ';'
        st.outBuf.writeByte(10);
        st.atLineStart = 1;
      }
      return;
    }

    let ch: i32 = firstChild;
    while (ch >= 0 && ch < arena.nodeCount) {
      unpWalk(st, arena, ch, depth + 1);
      ch = (arena.nodePtr(ch) as CstNode).nextSibling;
    }
  }
}

// Formatted reprint of a CstArena subtree.
export function unparseCst(arena: CstArena, rootId: i32, outBuf: ByteBuffer): i32 {
  if (rootId < 0 || rootId >= arena.nodeCount) return 0;
  let startLen: isize = outBuf.len;
  let st = new UnparseFmtState();
  st.outBuf = outBuf;
  st.srcPtr = arena.srcPtr;
  st.indent = 0;
  st.atLineStart = 1;
  st.prevByte = 0;
  unsafe {
    let cnt: i32 = arena.nodeCount;
    let absStarts = alloc((cnt as usize) * 4usize) as i32*;
    arena.fillAbsStarts(rootId, absStarts);
    st.absStarts = absStarts;
  }
  unpWalk(st, arena, rootId, 0);
  if (st.atLineStart == 0) outBuf.writeByte(10);
  return (outBuf.len - startLen) as i32;
}

// Verbatim trivia-preserving reprint (GetPut identity lens: comments, whitespace, formatting preserved).
export function unparseCstPreserveTrivia(arena: CstArena, rootId: i32, outBuf: ByteBuffer): i32 {
  if (rootId < 0 || rootId >= arena.nodeCount) return 0;
  let startLen: isize = outBuf.len;
  unsafe {
    if (arena.srcPtr != 0 && arena.srcLen > 0) {
      outBuf.writeBytes(arena.srcPtr as u8*, arena.srcLen as isize);
    }
  }
  return (outBuf.len - startLen) as i32;
}

// Surgical single-span splice preserving all surrounding comments and whitespace.
export function unparseSplice(
  srcPtr: usize,
  srcLen: i32,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32,
  outBuf: ByteBuffer
): i32 {
  let startLen: isize = outBuf.len;
  let s: i32 = startOff if startOff > 0 else 0;
  if (s > srcLen) s = srcLen;
  let e: i32 = endOff if endOff >= s else s;
  if (e > srcLen) e = srcLen;
  unsafe {
    if (s > 0 && srcPtr != 0) outBuf.writeBytes(srcPtr as u8*, s as isize);
    if (replLen > 0 && replPtr != 0) outBuf.writeBytes(replPtr as u8*, replLen as isize);
    if (e < srcLen && srcPtr != 0) outBuf.writeBytes((srcPtr + (e as usize)) as u8*, (srcLen - e) as isize);
  }
  return (outBuf.len - startLen) as i32;
}

export class EditSession {
  srcPtr: usize;
  srcLen: i32;
  startOffs: i32*;
  endOffs: i32*;
  replPtrs: usize*;
  replLens: i32*;
  count: i32;
  cap: i32;
}

export function unparseSessionNew(srcPtr: usize, srcLen: i32): EditSession {
  let s = new EditSession();
  s.srcPtr = srcPtr;
  s.srcLen = srcLen if srcLen > 0 else 0;
  s.cap = 64;
  s.count = 0;
  unsafe {
    s.startOffs = alloc(64usize * 4usize) as i32*;
    s.endOffs = alloc(64usize * 4usize) as i32*;
    s.replPtrs = alloc(64usize * 8usize) as usize*;
    s.replLens = alloc(64usize * 4usize) as i32*;
  }
  return s;
}

export function unparseSessionAdd(
  s: EditSession,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32
): bool {
  unsafe {
    if (s.count >= s.cap) {
      let newCap: i32 = s.cap * 2;
      let ns = alloc((newCap as usize) * 4usize) as i32*;
      let ne = alloc((newCap as usize) * 4usize) as i32*;
      let np = alloc((newCap as usize) * 8usize) as usize*;
      let nl = alloc((newCap as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < s.count; i += 1) {
        ns[i] = s.startOffs[i];
        ne[i] = s.endOffs[i];
        np[i] = s.replPtrs[i];
        nl[i] = s.replLens[i];
      }
      s.startOffs = ns;
      s.endOffs = ne;
      s.replPtrs = np;
      s.replLens = nl;
      s.cap = newCap;
    }
    let st: i32 = startOff if startOff > 0 else 0;
    if (st > s.srcLen) st = s.srcLen;
    let en: i32 = endOff if endOff >= st else st;
    if (en > s.srcLen) en = s.srcLen;
    let idx: i32 = s.count;
    s.startOffs[idx] = st;
    s.endOffs[idx] = en;
    s.replPtrs[idx] = replPtr;
    s.replLens[idx] = replLen if replLen > 0 else 0;
    s.count = idx + 1;
  }
  return true;
}

// Apply all queued edits in sorted ascending order, skipping overlapping tails.
// Untouched regions (comments, whitespace, indentation) are copied byte-for-byte.
export function unparseSessionApply(s: EditSession, outBuf: ByteBuffer): i32 {
  let startLen: isize = outBuf.len;
  let n: i32 = s.count;
  unsafe {
    let order = alloc(((n if n > 0 else 1) as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) {
      order[i] = i;
    }

    for (let i: i32 = 1; i < n; i += 1) {
      let keyIdx: i32 = order[i];
      let keyS: i32 = s.startOffs[keyIdx];
      let keyE: i32 = s.endOffs[keyIdx];
      let j: i32 = i - 1;
      while (j >= 0) {
        let curIdx: i32 = order[j];
        let curS: i32 = s.startOffs[curIdx];
        let curE: i32 = s.endOffs[curIdx];
        if (curS < keyS || (curS == keyS && curE <= keyE)) break;
        order[j + 1] = order[j];
        j -= 1;
      }
      order[j + 1] = keyIdx;
    }

    let cursor: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let idx: i32 = order[i];
      let st: i32 = s.startOffs[idx];
      let en: i32 = s.endOffs[idx];
      let rp: usize = s.replPtrs[idx];
      let rl: i32 = s.replLens[idx];
      if (st < cursor) continue;
      if (st > cursor && s.srcPtr != 0) {
        outBuf.writeBytes((s.srcPtr + (cursor as usize)) as u8*, (st - cursor) as isize);
      }
      if (rl > 0 && rp != 0) {
        outBuf.writeBytes(rp as u8*, rl as isize);
      }
      cursor = en;
    }
    if (cursor < s.srcLen && s.srcPtr != 0) {
      outBuf.writeBytes((s.srcPtr + (cursor as usize)) as u8*, (s.srcLen - cursor) as isize);
    }
  }
  return (outBuf.len - startLen) as i32;
}
