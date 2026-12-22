// SPDX-License-Identifier: AGPL-3.0-or-later
// Transactional CST editing, unparser sessions, and XML CST adapters.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CstArena } from "../parse/cst";
import { EditSession, unparseSessionAdd, unparseSessionApply } from "./unparser";
import { XmlDoc, xmlAttrGet, xmlEncodeAttr } from "./xml";

export class UnparseTx {
  sess: EditSession;
  startOffs: i32*;
  endOffs: i32*;
  replPtrs: usize*;
  replLens: i32*;
  orders: i32*;
  opCount: i32;
  opCap: i32;
  nextOrder: i32;
  skippedCount: i32;
  state: i32; // 0 = active, 1 = committed, 2 = rolled back
}

export function unparseTxBegin(sess: EditSession): UnparseTx {
  let tx = new UnparseTx();
  tx.sess = sess;
  tx.opCap = 32;
  tx.opCount = 0;
  tx.nextOrder = 0;
  tx.skippedCount = 0;
  tx.state = 0;
  unsafe {
    tx.startOffs = alloc(32usize * 4usize) as i32*;
    tx.endOffs = alloc(32usize * 4usize) as i32*;
    tx.replPtrs = alloc(32usize * 8usize) as usize*;
    tx.replLens = alloc(32usize * 4usize) as i32*;
    tx.orders = alloc(32usize * 4usize) as i32*;
  }
  return tx;
}

export function unparseTxReplaceRange(
  tx: UnparseTx,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32
): bool {
  if (tx.state != 0) return false;
  let srcLen: i32 = tx.sess.srcLen;
  let st: i32 = startOff if startOff > 0 else 0;
  if (st > srcLen) st = srcLen;
  let en: i32 = endOff if endOff >= st else st;
  if (en > srcLen) en = srcLen;

  unsafe {
    if (tx.opCount >= tx.opCap) {
      let nc: i32 = tx.opCap * 2;
      let ns = alloc((nc as usize) * 4usize) as i32*;
      let ne = alloc((nc as usize) * 4usize) as i32*;
      let np = alloc((nc as usize) * 8usize) as usize*;
      let nl = alloc((nc as usize) * 4usize) as i32*;
      let no = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < tx.opCount; i += 1) {
        ns[i] = tx.startOffs[i];
        ne[i] = tx.endOffs[i];
        np[i] = tx.replPtrs[i];
        nl[i] = tx.replLens[i];
        no[i] = tx.orders[i];
      }
      tx.startOffs = ns;
      tx.endOffs = ne;
      tx.replPtrs = np;
      tx.replLens = nl;
      tx.orders = no;
      tx.opCap = nc;
    }

    let idx: i32 = tx.opCount;
    tx.startOffs[idx] = st;
    tx.endOffs[idx] = en;
    tx.replPtrs[idx] = replPtr;
    tx.replLens[idx] = replLen if replLen > 0 else 0;
    tx.orders[idx] = tx.nextOrder;
    tx.nextOrder += 1;
    tx.opCount = idx + 1;
  }
  return true;
}

export function unparseTxInsertAt(
  tx: UnparseTx,
  offset: i32,
  textPtr: usize,
  textLen: i32
): bool {
  return unparseTxReplaceRange(tx, offset, offset, textPtr, textLen);
}

export function unparseTxDeleteRange(tx: UnparseTx, startOff: i32, endOff: i32): bool {
  return unparseTxReplaceRange(tx, startOff, endOff, 0, 0);
}

export function unparseTxReplaceNode(
  tx: UnparseTx,
  arena: CstArena,
  rootId: i32,
  nodeId: i32,
  replPtr: usize,
  replLen: i32
): bool {
  if (nodeId < 0 || nodeId >= arena.nodeCount) return false;
  unsafe {
    let sp = alloc(8usize) as i32*;
    let ep: i32* = ((sp as usize) + 4usize) as i32*;
    if (!arena.computeNodeAbsSpan(rootId, nodeId, sp, ep)) return false;
    return unparseTxReplaceRange(tx, sp[0], ep[0], replPtr, replLen);
  }
}

export function unparseTxRollback(tx: UnparseTx): bool {
  if (tx.state != 0) return false;
  tx.opCount = 0;
  tx.state = 2;
  return true;
}

export function unparseTxCommit(tx: UnparseTx): i32 {
  if (tx.state != 0) return -1;
  tx.state = 1;

  let n: i32 = tx.opCount;
  if (n == 0) return 0;

  let committed: i32 = 0;
  unsafe {
    let order = alloc((n as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) order[i] = i;

    for (let i: i32 = 1; i < n; i += 1) {
      let keyIdx: i32 = order[i];
      let kS: i32 = tx.startOffs[keyIdx];
      let kE: i32 = tx.endOffs[keyIdx];
      let kO: i32 = tx.orders[keyIdx];
      let j: i32 = i - 1;
      while (j >= 0) {
        let curIdx: i32 = order[j];
        let cS: i32 = tx.startOffs[curIdx];
        let cE: i32 = tx.endOffs[curIdx];
        let cO: i32 = tx.orders[curIdx];
        let cmp: i32 = 0;
        if (cS < kS) cmp = -1;
        else if (cS > kS) cmp = 1;
        else if (cE < kE) cmp = -1;
        else if (cE > kE) cmp = 1;
        else if (cO <= kO) cmp = -1;
        else cmp = 1;
        if (cmp <= 0) break;
        order[j + 1] = order[j];
        j -= 1;
      }
      order[j + 1] = keyIdx;
    }

    let mS = alloc((n as usize) * 4usize) as i32*;
    let mE = alloc((n as usize) * 4usize) as i32*;
    let mP = alloc((n as usize) * 8usize) as usize*;
    let mL = alloc((n as usize) * 4usize) as i32*;
    let mO = alloc((n as usize) * 4usize) as i32*;
    let mCnt: i32 = 0;

    for (let i: i32 = 0; i < n; i += 1) {
      let idx: i32 = order[i];
      let opS: i32 = tx.startOffs[idx];
      let opE: i32 = tx.endOffs[idx];
      let opP: usize = tx.replPtrs[idx];
      let opL: i32 = tx.replLens[idx];
      let opO: i32 = tx.orders[idx];

      if (mCnt == 0) {
        mS[0] = opS;
        mE[0] = opE;
        mP[0] = opP;
        mL[0] = opL;
        mO[0] = opO;
        mCnt = 1;
        continue;
      }

      let pIdx: i32 = mCnt - 1;
      // Coincident zero-width inserts: concatenate in deterministic insertion order
      if (mS[pIdx] == mE[pIdx] && opS == opE && mS[pIdx] == opS) {
        let comb = new ByteBuffer((mL[pIdx] + opL + 1) as isize);
        if (mL[pIdx] > 0 && mP[pIdx] != 0) comb.writeBytes(mP[pIdx] as u8*, mL[pIdx] as isize);
        if (opL > 0 && opP != 0) comb.writeBytes(opP as u8*, opL as isize);
        mP[pIdx] = comb.data as usize;
        mL[pIdx] = comb.len as i32;
        continue;
      }

      // Exact same replacement range: later edit wins
      if (mS[pIdx] == opS && mE[pIdx] == opE) {
        mP[pIdx] = opP;
        mL[pIdx] = opL;
        mO[pIdx] = opO;
        continue;
      }

      // Disjoint: append cleanly
      if (mE[pIdx] <= opS) {
        mS[mCnt] = opS;
        mE[mCnt] = opE;
        mP[mCnt] = opP;
        mL[mCnt] = opL;
        mO[mCnt] = opO;
        mCnt += 1;
        continue;
      }

      // Inner edit inside an earlier deletion: skip silently
      if (mL[pIdx] == 0 && opS >= mS[pIdx] && opE <= mE[pIdx]) {
        continue;
      }

      // Conflicting overlap: record skipped
      tx.skippedCount += 1;
    }

    for (let i: i32 = 0; i < mCnt; i += 1) {
      if (unparseSessionAdd(tx.sess, mS[i], mE[i], mP[i], mL[i])) {
        committed += 1;
      }
    }
  }
  return committed;
}

export function unparseSessionEmit(sess: EditSession, outBuf: ByteBuffer): i32 {
  return unparseSessionApply(sess, outBuf);
}

export function xmlAdaptAttrEdit(
  tx: UnparseTx,
  d: XmlDoc,
  elemId: i32,
  namePtr: usize,
  nameLen: i32,
  valPtr: usize,
  valLen: i32
): bool {
  if (elemId < 0 || elemId >= d.elemCount) return false;
  unsafe {
    let attrId: i32 = xmlAttrGet(d, elemId, namePtr, nameLen);
    if (attrId >= 0) {
      let enc = new ByteBuffer((valLen * 2 + 8) as isize);
      xmlEncodeAttr(valPtr, valLen, d.atQuoteCh[attrId], enc);
      return unparseTxReplaceRange(
        tx,
        d.atValOff[attrId],
        d.atValOff[attrId] + d.atValLen[attrId],
        enc.data as usize,
        enc.len as i32
      );
    }

    let insertAt: i32 = 0;
    let elStart: i32 = d.elStart[elemId];
    if (d.elLastAttr[elemId] >= 0) {
      insertAt = d.atEnd[d.elLastAttr[elemId]];
    } else {
      let closeLen: i32 = 2 if d.elSelfClosing[elemId] != 0 else 1;
      let pos: i32 = d.elOpenEnd[elemId];
      let sp = d.srcPtr as u8*;
      while (pos > elStart) {
        let c: i32 = sp[pos - 1] as i32;
        if (c != 32 && c != 9 && c != 10 && c != 13) break;
        pos -= 1;
      }
      insertAt = pos - closeLen;
      if (insertAt < elStart) insertAt = elStart;
    }

    let frag = new ByteBuffer((nameLen + valLen * 2 + 16) as isize);
    frag.writeByte(32); // ' '
    if (namePtr != 0 && nameLen > 0) frag.writeBytes(namePtr as u8*, nameLen as isize);
    frag.writeString("=\"" as u8*);
    if (valPtr != 0 && valLen > 0) xmlEncodeAttr(valPtr, valLen, 34, frag);
    frag.writeByte(34); // '"'
    return unparseTxReplaceRange(tx, insertAt, insertAt, frag.data as usize, frag.len as i32);
  }
}

export function xmlAdaptTagRename(
  tx: UnparseTx,
  d: XmlDoc,
  elemId: i32,
  newNamePtr: usize,
  newNameLen: i32
): bool {
  if (elemId < 0 || elemId >= d.elemCount || newNamePtr == 0 || newNameLen <= 0) return false;
  unsafe {
    if (d.elNameLen[elemId] <= 0) return false;
    if (
      !unparseTxReplaceRange(
        tx,
        d.elNameOff[elemId],
        d.elNameOff[elemId] + d.elNameLen[elemId],
        newNamePtr,
        newNameLen
      )
    ) {
      return false;
    }

    if (d.elSelfClosing[elemId] == 0 && d.elCloseStart[elemId] < d.elEnd[elemId]) {
      let sp = d.srcPtr as u8*;
      let p: i32 = d.elCloseStart[elemId] + 2;
      let end: i32 = d.elEnd[elemId];
      while (p < end) {
        let c: i32 = sp[p] as i32;
        if (c != 32 && c != 9 && c != 10 && c != 13) break;
        p += 1;
      }
      let cNameStart: i32 = p;
      while (p < end) {
        let c: i32 = sp[p] as i32;
        if (c == 32 || c == 9 || c == 10 || c == 13 || c == 62) break;
        p += 1;
      }
      if (p > cNameStart) {
        unparseTxReplaceRange(tx, cNameStart, p, newNamePtr, newNameLen);
      }
    }
  }
  return true;
}
