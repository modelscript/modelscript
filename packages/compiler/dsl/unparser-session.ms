// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-file CST Unparser Session Manager with Dirty Buffers, Line Maps, and Rollback/Commit.
// Ported from packages/dsl/src/unparser/session.ts using dsl/unparser.ms & dsl/unparser-tx.ms.

import { stdAlloc } from "../std/alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../std/alloc/scratch-pool";
import { Buf, bufLen, bufNew } from "../src/buf";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufLen, stdBufNew, stdBufReset, stdBufSlice } from "../std/text/buf";
import {
  stringInternerIntern,
  stringInternerLookup,
  stringInternerNew,
} from "../std/text/interner";
import { CST_ERROR, CstArena, CstNode, cstNodePtr } from "./linear-cst";
import {
  unparseCst,
  unparseSessionNew,
} from "./unparser";
import {
  unparseSessionEmit,
  unparseTxBegin,
  unparseTxCommit,
  unparseTxDeleteRange,
  unparseTxInsertAt,
  unparseTxReplaceNode,
  unparseTxReplaceRange,
  unparseTxRollback,
} from "./unparser-tx";

export newtype DocSessionId = i32;

export enum SessionState {
  Clean = 0,
  Dirty = 1,
  InTransaction = 2,
  Committed = 3,
  RolledBack = 4,
  Disposed = 5,
}

export enum EolKind {
  Lf = 0,
  Crlf = 1,
  CrCrlf = 2,
}

export struct UnparsePosition {
  line: i32;
  character: i32;
}

export struct DocBuffer {
  id: DocSessionId;
  uriSym: i32;
  textPtr: usize;
  textLen: i32;
  committedPtr: usize;
  committedLen: i32;
  version: i32;
  state: SessionState;
  eol: EolKind;
  arenaPtr: usize;
  rootId: i32;
  editSessPtr: usize;
  activeTxPtr: usize;
  lineStartsPtr: ptr<i32>;
  lineCount: i32;
  lineCap: i32;
  lastTick: i32;
  lastCommitOps: i32;
}

@no_gc
function detectEol(p: usize, len: i32): EolKind {
  if (p == 0 || len <= 0) return EolKind.Lf;
  let bytes: ptr<u8> = p as ptr<u8>;
  let hasCrlf: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    if ((bytes[i] as i32) == 13) {
      if (i + 2 < len && (bytes[i + 1] as i32) == 13 && (bytes[i + 2] as i32) == 10) {
        return EolKind.CrCrlf;
      }
      if (i + 1 < len && (bytes[i + 1] as i32) == 10) {
        hasCrlf = true;
      }
    }
  }
  return hasCrlf ? EolKind.Crlf : EolKind.Lf;
}

function copyBytesOwned(srcPtr: usize, len: i32): usize {
  let allocLen: i32 = len > 0 ? len + 1 : 1;
  let dst: usize = stdAlloc(allocLen);
  if (srcPtr != 0 && len > 0) {
    let s: ptr<u8> = srcPtr as ptr<u8>;
    let d: ptr<u8> = dst as ptr<u8>;
    for (let i: i32 = 0; i < len; i += 1) {
      d[i] = s[i];
    }
  }
  store<u8>(dst + (len > 0 ? len : 0) as usize, 0 as u8);
  return dst;
}

function recomputeDocLines(doc: ptr<DocBuffer>): void {
  let len: i32 = doc.textLen;
  let linesNeeded: i32 = 1;
  if (doc.textPtr != 0 && len > 0) {
    let p: ptr<u8> = doc.textPtr as ptr<u8>;
    for (let i: i32 = 0; i < len; i += 1) {
      if ((p[i] as i32) == 10) linesNeeded += 1;
    }
  }
  if (linesNeeded > doc.lineCap || (doc.lineStartsPtr as usize) == 0) {
    let nc: i32 = linesNeeded > 32 ? linesNeeded * 2 : 32;
    doc.lineStartsPtr = stdAlloc(nc * 4) as ptr<i32>;
    doc.lineCap = nc;
  }
  doc.lineStartsPtr[0] = 0;
  let count: i32 = 1;
  if (doc.textPtr != 0 && len > 0) {
    let p: ptr<u8> = doc.textPtr as ptr<u8>;
    for (let i: i32 = 0; i < len; i += 1) {
      if ((p[i] as i32) == 10) {
        doc.lineStartsPtr[count] = i + 1;
        count += 1;
      }
    }
  }
  doc.lineCount = count;
  doc.eol = detectEol(doc.textPtr, doc.textLen);
}

@no_gc
function isSessionDirtyOrTx(st: SessionState): bool {
  let dirty: bool = false;
  match (st) {
    Dirty => { dirty = true; },
    InTransaction => { dirty = true; },
    _ => { dirty = false; }
  }
  return dirty;
}

export struct UnparserSession {
  docsPtr: ptr<DocBuffer>;
  docCount: i32;
  docCap: i32;
  maxDocs: i32;
  uriInternerPtr: usize;
  docByUriSym: ptr<i32>;
  symCap: i32;
  tick: i32;
  state: SessionState;
  scratch: ptr<ScratchPool>;

  fn create(maxDocs: i32): ptr<UnparserSession> {
    let cap: i32 = maxDocs > 0 && maxDocs < 64 ? maxDocs : 32;
    let symCap: i32 = cap * 4;
    let sess: ptr<UnparserSession> = stdAlloc(sizeof(UnparserSession) as i32) as ptr<UnparserSession>;
    sess.docsPtr = stdAlloc(cap * (sizeof(DocBuffer) as i32)) as ptr<DocBuffer>;
    sess.docCount = 0;
    sess.docCap = cap;
    sess.maxDocs = maxDocs > 0 ? maxDocs : 0;
    sess.uriInternerPtr = stringInternerNew(0, symCap, 4096);
    sess.docByUriSym = stdAlloc(symCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < symCap; i += 1) sess.docByUriSym[i] = -1;
    sess.symCap = symCap;
    sess.tick = 1;
    sess.state = SessionState.Clean;
    sess.scratch = scratchPoolNew(8192);
    return sess;
  }

  fn docPtr(self: ptr<UnparserSession>, docId: DocSessionId): ptr<DocBuffer> {
    let idx: i32 = docId as i32;
    if ((self as usize) == 0 || idx < 0 || idx >= self.docCount) return 0 as ptr<DocBuffer>;
    return (((self.docsPtr as usize) + ((idx * (sizeof(DocBuffer) as i32)) as usize)) as ptr<DocBuffer>);
  }

  fn findDoc(self: ptr<UnparserSession>, uriPtr: usize, uriLen: i32): DocSessionId {
    if ((self as usize) == 0 || uriPtr == 0 || uriLen <= 0) return -1 as DocSessionId;
    let sym: i32 = stringInternerLookup(self.uriInternerPtr, uriPtr, uriLen);
    if (sym < 0 || sym >= self.symCap) return -1 as DocSessionId;
    let idx: i32 = self.docByUriSym[sym];
    if (idx < 0 || idx >= self.docCount) return -1 as DocSessionId;
    let d: ptr<DocBuffer> = self.docPtr(idx as DocSessionId);
    match (d.state) {
      Disposed => { return -1 as DocSessionId; },
      _ => {}
    }
    self.tick = self.tick + 1;
    d.lastTick = self.tick;
    return idx as DocSessionId;
  }

  fn ensureSymCap(self: ptr<UnparserSession>, sym: i32): void {
    if (sym < self.symCap) return;
    let nc: i32 = self.symCap * 2;
    while (nc <= sym) nc *= 2;
    let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < self.symCap; i += 1) na[i] = self.docByUriSym[i];
    for (let i: i32 = self.symCap; i < nc; i += 1) na[i] = -1;
    self.docByUriSym = na;
    self.symCap = nc;
  }

  fn findLruEvictSlot(self: ptr<UnparserSession>): i32 {
    let bestIdx: i32 = -1;
    let bestTick: i32 = 0x7FFFFFFF;
    for (let i: i32 = 0; i < self.docCount; i += 1) {
      let d: ptr<DocBuffer> = self.docPtr(i as DocSessionId);
      if (!isSessionDirtyOrTx(d.state) && d.lastTick < bestTick) {
        bestTick = d.lastTick;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) return bestIdx;
    // Fallback: evict oldest slot even if dirty if all are dirty
    for (let i: i32 = 0; i < self.docCount; i += 1) {
      let d: ptr<DocBuffer> = self.docPtr(i as DocSessionId);
      if (d.lastTick < bestTick) {
        bestTick = d.lastTick;
        bestIdx = i;
      }
    }
    return bestIdx >= 0 ? bestIdx : 0;
  }

  fn openDoc(
    self: ptr<UnparserSession>,
    uriPtr: usize,
    uriLen: i32,
    textPtr: usize,
    textLen: i32,
    version: i32
  ): DocSessionId {
    if ((self as usize) == 0 || uriPtr == 0 || uriLen <= 0) return -1 as DocSessionId;
    let existing: DocSessionId = self.findDoc(uriPtr, uriLen);
    if ((existing as i32) >= 0) {
      let ed: ptr<DocBuffer> = self.docPtr(existing);
      let owned: usize = copyBytesOwned(textPtr, textLen);
      ed.textPtr = owned;
      ed.textLen = textLen;
      ed.committedPtr = owned;
      ed.committedLen = textLen;
      ed.version = version > 0 ? version : ed.version + 1;
      ed.state = SessionState.Clean;
      ed.editSessPtr = 0;
      ed.activeTxPtr = 0;
      recomputeDocLines(ed);
      return existing;
    }

    let sym: i32 = stringInternerIntern(self.uriInternerPtr, uriPtr, uriLen);
    self.ensureSymCap(sym);

    let slot: i32 = -1;
    if (self.maxDocs > 0 && self.docCount >= self.maxDocs) {
      slot = self.findLruEvictSlot();
      let oldDoc: ptr<DocBuffer> = self.docPtr(slot as DocSessionId);
      if (oldDoc.uriSym >= 0 && oldDoc.uriSym < self.symCap) {
        self.docByUriSym[oldDoc.uriSym] = -1;
      }
    } else {
      if (self.docCount >= self.docCap) {
        let nc: i32 = self.docCap * 2;
        let nd: ptr<DocBuffer> = stdAlloc(nc * (sizeof(DocBuffer) as i32)) as ptr<DocBuffer>;
        for (let i: i32 = 0; i < self.docCount; i += 1) nd[i] = self.docsPtr[i];
        self.docsPtr = nd;
        self.docCap = nc;
      }
      slot = self.docCount;
      self.docCount = slot + 1;
    }

    self.tick = self.tick + 1;
    let owned: usize = copyBytesOwned(textPtr, textLen);
    let d: ptr<DocBuffer> = self.docPtr(slot as DocSessionId);
    d.id = slot as DocSessionId;
    d.uriSym = sym;
    d.textPtr = owned;
    d.textLen = textLen;
    d.committedPtr = owned;
    d.committedLen = textLen;
    d.version = version > 0 ? version : 1;
    d.state = SessionState.Clean;
    d.eol = EolKind.Lf;
    d.arenaPtr = 0;
    d.rootId = -1;
    d.editSessPtr = 0;
    d.activeTxPtr = 0;
    d.lineStartsPtr = 0 as ptr<i32>;
    d.lineCount = 0;
    d.lineCap = 0;
    d.lastTick = self.tick;
    d.lastCommitOps = 0;
    recomputeDocLines(d);
    self.docByUriSym[sym] = slot;
    return slot as DocSessionId;
  }

  fn attachCst(self: ptr<UnparserSession>, docId: DocSessionId, arenaPtr: usize, rootId: i32): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0 || arenaPtr == 0 || rootId < 0) return false;
    d.arenaPtr = arenaPtr;
    d.rootId = rootId;
    return true;
  }

  fn beginTx(self: ptr<UnparserSession>, docId: DocSessionId): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return false;
    match (d.state) {
      Disposed => { return false; },
      _ => {}
    }
    if (d.activeTxPtr != 0) return false;
    let es: usize = unparseSessionNew(d.textPtr, d.textLen);
    let tx: usize = unparseTxBegin(es);
    if (es == 0 || tx == 0) return false;
    d.editSessPtr = es;
    d.activeTxPtr = tx;
    d.state = SessionState.InTransaction;
    self.state = SessionState.InTransaction;
    return true;
  }

  fn replaceRange(
    self: ptr<UnparserSession>,
    docId: DocSessionId,
    startOff: i32,
    endOff: i32,
    replPtr: usize,
    replLen: i32
  ): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return false;
    if (d.activeTxPtr == 0) {
      if (!self.beginTx(docId)) return false;
    }
    let ok: bool = unparseTxReplaceRange(d.activeTxPtr, startOff, endOff, replPtr, replLen);
    if (ok) {
      self.tick = self.tick + 1;
      d.lastTick = self.tick;
    }
    return ok;
  }

  fn insertAt(
    self: ptr<UnparserSession>,
    docId: DocSessionId,
    offset: i32,
    textPtr: usize,
    textLen: i32
  ): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return false;
    if (d.activeTxPtr == 0) {
      if (!self.beginTx(docId)) return false;
    }
    let ok: bool = unparseTxInsertAt(d.activeTxPtr, offset, textPtr, textLen);
    if (ok) {
      self.tick = self.tick + 1;
      d.lastTick = self.tick;
    }
    return ok;
  }

  fn deleteRange(
    self: ptr<UnparserSession>,
    docId: DocSessionId,
    startOff: i32,
    endOff: i32
  ): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return false;
    if (d.activeTxPtr == 0) {
      if (!self.beginTx(docId)) return false;
    }
    let ok: bool = unparseTxDeleteRange(d.activeTxPtr, startOff, endOff);
    if (ok) {
      self.tick = self.tick + 1;
      d.lastTick = self.tick;
    }
    return ok;
  }

  fn replaceNode(
    self: ptr<UnparserSession>,
    docId: DocSessionId,
    nodeId: i32,
    replPtr: usize,
    replLen: i32
  ): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0 || d.arenaPtr == 0 || nodeId < 0) return false;
    let n: CstNode = changetype<CstNode>(cstNodePtr(d.arenaPtr, nodeId));
    if (n.kind == CST_ERROR) return false;
    if (d.activeTxPtr == 0) {
      if (!self.beginTx(docId)) return false;
    }
    return unparseTxReplaceNode(d.activeTxPtr, d.arenaPtr, nodeId, replPtr, replLen);
  }

  fn setDirtyText(self: ptr<UnparserSession>, docId: DocSessionId, nextPtr: usize, nextLen: i32): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return false;
    let owned: usize = copyBytesOwned(nextPtr, nextLen);
    d.textPtr = owned;
    d.textLen = nextLen;
    d.state = SessionState.Dirty;
    d.activeTxPtr = 0;
    d.editSessPtr = 0;
    recomputeDocLines(d);
    self.state = SessionState.Dirty;
    return true;
  }

  fn unparseAttachedCst(self: ptr<UnparserSession>, docId: DocSessionId, outStdBuf: usize): i32 {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0 || d.arenaPtr == 0 || d.rootId < 0 || outStdBuf == 0) return 0;
    let tmpBuf: usize = bufNew(d.textLen > 64 ? d.textLen + 64 : 256);
    let len: i32 = unparseCst(d.arenaPtr, d.rootId, tmpBuf);
    let b: Buf = changetype<Buf>(tmpBuf);
    stdBufReset(outStdBuf);
    if (len > 0) stdBufSlice(outStdBuf, b.data as usize, len);
    return stdBufLen(outStdBuf);
  }

  fn commitDoc(self: ptr<UnparserSession>, docId: DocSessionId): i32 {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return -1;
    let ops: i32 = 0;
    if (d.activeTxPtr != 0) {
      ops = unparseTxCommit(d.activeTxPtr);
      if (ops < 0) return -1;
      let outBuf: usize = bufNew(d.textLen + 128);
      let outLen: i32 = unparseSessionEmit(d.editSessPtr, outBuf);
      let b: Buf = changetype<Buf>(outBuf);
      let nextOwned: usize = copyBytesOwned(b.data as usize, outLen);
      d.textPtr = nextOwned;
      d.textLen = outLen;
      d.committedPtr = nextOwned;
      d.committedLen = outLen;
      d.activeTxPtr = 0;
      d.editSessPtr = 0;
    } else {
      d.committedPtr = d.textPtr;
      d.committedLen = d.textLen;
    }
    d.version = d.version + 1;
    d.lastCommitOps = ops;
    d.state = SessionState.Committed;
    recomputeDocLines(d);
    if (self.dirtyCount() == 0) self.state = SessionState.Committed;
    return ops;
  }

  fn rollbackDoc(self: ptr<UnparserSession>, docId: DocSessionId): bool {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return false;
    if (d.activeTxPtr != 0) {
      unparseTxRollback(d.activeTxPtr);
      d.activeTxPtr = 0;
      d.editSessPtr = 0;
    }
    d.textPtr = d.committedPtr;
    d.textLen = d.committedLen;
    d.state = SessionState.RolledBack;
    recomputeDocLines(d);
    if (self.dirtyCount() == 0) self.state = SessionState.RolledBack;
    return true;
  }

  fn commitAll(self: ptr<UnparserSession>): i32 {
    if ((self as usize) == 0) return 0;
    let committedDocs: i32 = 0;
    for (let i: i32 = 0; i < self.docCount; i += 1) {
      let d: ptr<DocBuffer> = self.docPtr(i as DocSessionId);
      if (isSessionDirtyOrTx(d.state)) {
        if (self.commitDoc(i as DocSessionId) >= 0) committedDocs += 1;
      }
    }
    if (self.dirtyCount() == 0) self.state = SessionState.Committed;
    return committedDocs;
  }

  fn rollbackAll(self: ptr<UnparserSession>): i32 {
    if ((self as usize) == 0) return 0;
    let rolledDocs: i32 = 0;
    for (let i: i32 = 0; i < self.docCount; i += 1) {
      let d: ptr<DocBuffer> = self.docPtr(i as DocSessionId);
      if (isSessionDirtyOrTx(d.state)) {
        if (self.rollbackDoc(i as DocSessionId)) rolledDocs += 1;
      }
    }
    if (self.dirtyCount() == 0) self.state = SessionState.RolledBack;
    return rolledDocs;
  }

  fn dirtyCount(self: ptr<UnparserSession>): i32 {
    if ((self as usize) == 0) return 0;
    let c: i32 = 0;
    for (let i: i32 = 0; i < self.docCount; i += 1) {
      let d: ptr<DocBuffer> = self.docPtr(i as DocSessionId);
      if (isSessionDirtyOrTx(d.state)) c += 1;
    }
    return c;
  }

  fn offsetToPosition(self: ptr<UnparserSession>, docId: DocSessionId, offset: i32): UnparsePosition {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0 || d.lineCount <= 0) {
      return UnparsePosition { line: 0, character: 0 };
    }
    let clamped: i32 = offset < 0 ? 0 : (offset > d.textLen ? d.textLen : offset);
    let low: i32 = 0;
    let high: i32 = d.lineCount - 1;
    while (low <= high) {
      let mid: i32 = (low + high) >> 1;
      if (d.lineStartsPtr[mid] <= clamped) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    let line: i32 = low > 1 ? low - 1 : 0;
    return UnparsePosition {
      line: line,
      character: clamped - d.lineStartsPtr[line],
    };
  }

  fn positionToOffset(self: ptr<UnparserSession>, docId: DocSessionId, pos: UnparsePosition): i32 {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return 0;
    if (pos.line < 0) return 0;
    if (pos.line >= d.lineCount) return d.textLen;
    let lineStart: i32 = d.lineStartsPtr[pos.line];
    let maxOff: i32 = pos.line + 1 < d.lineCount ? d.lineStartsPtr[pos.line + 1] : d.textLen;
    let ch: i32 = pos.character > 0 ? pos.character : 0;
    let target: i32 = lineStart + ch;
    return target < maxOff ? target : maxOff;
  }

  fn docState(self: ptr<UnparserSession>, docId: DocSessionId): SessionState {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    if ((d as usize) == 0) return SessionState.Disposed;
    return d.state;
  }

  fn docTextPtr(self: ptr<UnparserSession>, docId: DocSessionId): usize {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    return (d as usize) != 0 ? d.textPtr : 0;
  }

  fn docTextLen(self: ptr<UnparserSession>, docId: DocSessionId): i32 {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    return (d as usize) != 0 ? d.textLen : 0;
  }

  fn docVersion(self: ptr<UnparserSession>, docId: DocSessionId): i32 {
    let d: ptr<DocBuffer> = self.docPtr(docId);
    return (d as usize) != 0 ? d.version : 0;
  }

  fn docCountActive(self: ptr<UnparserSession>): i32 {
    return (self as usize) != 0 ? self.docCount : 0;
  }

  fn dispose(self: ptr<UnparserSession>): void {
    if ((self as usize) == 0) return;
    for (let i: i32 = 0; i < self.docCount; i += 1) {
      let d: ptr<DocBuffer> = self.docPtr(i as DocSessionId);
      if (d.activeTxPtr != 0) {
        unparseTxRollback(d.activeTxPtr);
        d.activeTxPtr = 0;
      }
      d.editSessPtr = 0;
      d.state = SessionState.Disposed;
    }
    self.state = SessionState.Disposed;
    if ((self.scratch as usize) != 0) self.scratch.dispose();
  }
}
