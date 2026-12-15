// SPDX-License-Identifier: AGPL-3.0-or-later
// Transactional CST editing, unparser sessions, and XML CST adapters.
// Ported from packages/dsl/src/unparser/{session.ts,transaction.ts,adapters/xml-adapter.ts}.
import { alloc } from "../stage0/arena";
import { Buf, bufByte, bufBytes, bufLen, bufNew, bufStr } from "../src/buf";
import { CstNode, cstNodePtr } from "./linear-cst";
import { EditOp, EditSession, unparseSessionAdd, unparseSessionApply, unparseSessionNew } from "./unparser";
import { XmlAttr, XmlDoc, XmlElem, xmlAttrGet, xmlAttrPtr, xmlElemPtr, xmlEncodeAttr } from "./xml";

export struct TxEditOp {
  startOff: i32;
  endOff: i32;
  replPtr: usize;
  replLen: i32;
  order: i32;
}

export struct UnparseTx {
  sessPtr: usize;
  opsPtr: usize;
  opCount: i32;
  opCap: i32;
  nextOrder: i32;
  skippedCount: i32;
  state: i32; // 0 = active, 1 = committed, 2 = rolled back
}

@unsafe
export fn unparseTxBegin(sessPtr: usize): usize {
  if (sessPtr == 0) return 0;
  let tp: usize = alloc(sizeof(UnparseTx));
  let tx: UnparseTx = changetype<UnparseTx>(tp);
  tx.sessPtr = sessPtr;
  tx.opCap = 32;
  tx.opsPtr = alloc(tx.opCap * sizeof(TxEditOp));
  tx.opCount = 0;
  tx.nextOrder = 0;
  tx.skippedCount = 0;
  tx.state = 0;
  return tp;
}

@unsafe
export fn unparseTxReplaceRange(
  txPtr: usize,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32
): bool {
  if (txPtr == 0) return false;
  let tx: UnparseTx = changetype<UnparseTx>(txPtr);
  if (tx.state != 0 || tx.sessPtr == 0) return false;
  let s: EditSession = changetype<EditSession>(tx.sessPtr);

  let st: i32 = startOff > 0 ? startOff : 0;
  if (st > s.srcLen) st = s.srcLen;
  let en: i32 = endOff >= st ? endOff : st;
  if (en > s.srcLen) en = s.srcLen;

  if (tx.opCount >= tx.opCap) {
    let newCap: i32 = tx.opCap * 2;
    let newArr: usize = alloc(newCap * sizeof(TxEditOp));
    let oldBytes: ptr<u8> = tx.opsPtr as ptr<u8>;
    let newBytes: ptr<u8> = newArr as ptr<u8>;
    let totalB: i32 = tx.opCount * sizeof(TxEditOp);
    for (let i: i32 = 0; i < totalB; i++) newBytes[i] = oldBytes[i];
    tx.opsPtr = newArr;
    tx.opCap = newCap;
  }

  let op: TxEditOp = changetype<TxEditOp>(tx.opsPtr + ((tx.opCount * sizeof(TxEditOp)) as usize));
  op.startOff = st;
  op.endOff = en;
  op.replPtr = replPtr;
  op.replLen = replLen > 0 ? replLen : 0;
  op.order = tx.nextOrder;
  tx.nextOrder += 1;
  tx.opCount += 1;
  return true;
}

@unsafe
export fn unparseTxInsertAt(txPtr: usize, offset: i32, textPtr: usize, textLen: i32): bool {
  return unparseTxReplaceRange(txPtr, offset, offset, textPtr, textLen);
}

@unsafe
export fn unparseTxDeleteRange(txPtr: usize, startOff: i32, endOff: i32): bool {
  return unparseTxReplaceRange(txPtr, startOff, endOff, 0, 0);
}

@unsafe
export fn unparseTxReplaceNode(
  txPtr: usize,
  arenaPtr: usize,
  nodeId: i32,
  replPtr: usize,
  replLen: i32
): bool {
  if (arenaPtr == 0 || nodeId < 0) return false;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  return unparseTxReplaceRange(txPtr, n.start, n.end, replPtr, replLen);
}

@unsafe
export fn unparseTxRollback(txPtr: usize): bool {
  if (txPtr == 0) return false;
  let tx: UnparseTx = changetype<UnparseTx>(txPtr);
  if (tx.state != 0) return false;
  tx.opCount = 0;
  tx.state = 2;
  return true;
}

@unsafe
export fn unparseTxCommit(txPtr: usize): i32 {
  if (txPtr == 0) return -1;
  let tx: UnparseTx = changetype<UnparseTx>(txPtr);
  if (tx.state != 0) return -1;
  tx.state = 1;

  let n: i32 = tx.opCount;
  if (n == 0) return 0;

  let order: ptr<i32> = alloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i++) order[i] = i;

  for (let i: i32 = 1; i < n; i++) {
    let keyIdx: i32 = order[i];
    let keyOp: TxEditOp = changetype<TxEditOp>(tx.opsPtr + ((keyIdx * sizeof(TxEditOp)) as usize));
    let j: i32 = i - 1;
    while (j >= 0) {
      let curOp: TxEditOp = changetype<TxEditOp>(tx.opsPtr + ((order[j] * sizeof(TxEditOp)) as usize));
      let cmp: i32 = 0;
      if (curOp.startOff < keyOp.startOff) cmp = -1;
      else if (curOp.startOff > keyOp.startOff) cmp = 1;
      else if (curOp.endOff < keyOp.endOff) cmp = -1;
      else if (curOp.endOff > keyOp.endOff) cmp = 1;
      else if (curOp.order <= keyOp.order) cmp = -1;
      else cmp = 1;
      if (cmp <= 0) break;
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = keyIdx;
  }

  let mergedPtr: usize = alloc(n * sizeof(TxEditOp));
  let mergedCount: i32 = 0;

  for (let i: i32 = 0; i < n; i++) {
    let op: TxEditOp = changetype<TxEditOp>(tx.opsPtr + ((order[i] * sizeof(TxEditOp)) as usize));
    if (mergedCount == 0) {
      let dst: TxEditOp = changetype<TxEditOp>(mergedPtr);
      dst.startOff = op.startOff;
      dst.endOff = op.endOff;
      dst.replPtr = op.replPtr;
      dst.replLen = op.replLen;
      dst.order = op.order;
      mergedCount = 1;
      continue;
    }

    let prev: TxEditOp = changetype<TxEditOp>(mergedPtr + (((mergedCount - 1) * sizeof(TxEditOp)) as usize));

    // Coincident zero-width inserts: concatenate in deterministic insertion order
    if (prev.startOff == prev.endOff && op.startOff == op.endOff && prev.startOff == op.startOff) {
      let combBuf: usize = bufNew(prev.replLen + op.replLen + 1);
      if (prev.replLen > 0 && prev.replPtr != 0) bufBytes(combBuf, prev.replPtr as ptr<u8>, prev.replLen);
      if (op.replLen > 0 && op.replPtr != 0) bufBytes(combBuf, op.replPtr as ptr<u8>, op.replLen);
      let cb: Buf = changetype<Buf>(combBuf);
      prev.replPtr = cb.data as usize;
      prev.replLen = cb.len;
      continue;
    }

    // Exact same replacement range: later edit wins
    if (prev.startOff == op.startOff && prev.endOff == op.endOff) {
      prev.replPtr = op.replPtr;
      prev.replLen = op.replLen;
      prev.order = op.order;
      continue;
    }

    // Disjoint: append cleanly
    if (prev.endOff <= op.startOff) {
      let dst: TxEditOp = changetype<TxEditOp>(mergedPtr + ((mergedCount * sizeof(TxEditOp)) as usize));
      dst.startOff = op.startOff;
      dst.endOff = op.endOff;
      dst.replPtr = op.replPtr;
      dst.replLen = op.replLen;
      dst.order = op.order;
      mergedCount += 1;
      continue;
    }

    // Inner edit inside an earlier deletion: skip silently
    if (prev.replLen == 0 && op.startOff >= prev.startOff && op.endOff <= prev.endOff) {
      continue;
    }

    // Conflicting overlap: record skipped
    tx.skippedCount += 1;
  }

  let committed: i32 = 0;
  for (let i: i32 = 0; i < mergedCount; i++) {
    let m: TxEditOp = changetype<TxEditOp>(mergedPtr + ((i * sizeof(TxEditOp)) as usize));
    if (unparseSessionAdd(tx.sessPtr, m.startOff, m.endOff, m.replPtr, m.replLen)) {
      committed += 1;
    }
  }
  return committed;
}

@unsafe
export fn unparseSessionEmit(sessPtr: usize, outBuf: usize): i32 {
  return unparseSessionApply(sessPtr, outBuf);
}

@unsafe
export fn xmlAdaptAttrEdit(
  txPtr: usize,
  docPtr: usize,
  elemId: i32,
  namePtr: usize,
  nameLen: i32,
  valPtr: usize,
  valLen: i32
): bool {
  if (txPtr == 0 || docPtr == 0 || elemId < 0) return false;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (elemId >= d.elemCount) return false;

  let attrId: i32 = xmlAttrGet(docPtr, elemId, namePtr, nameLen);
  if (attrId >= 0) {
    let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, attrId));
    let encBuf: usize = bufNew(valLen * 2 + 8);
    xmlEncodeAttr(valPtr, valLen, a.quoteCh, encBuf);
    let eb: Buf = changetype<Buf>(encBuf);
    return unparseTxReplaceRange(txPtr, a.valOff, a.valOff + a.valLen, eb.data as usize, eb.len);
  }

  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  let insertAt: i32 = 0;
  if (el.lastAttr >= 0) {
    let lastA: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, el.lastAttr));
    insertAt = lastA.end;
  } else {
    let closeLen: i32 = el.selfClosing != 0 ? 2 : 1;
    let pos: i32 = el.openEnd;
    while (pos > el.start) {
      let c: i32 = load<u8>(d.srcPtr + ((pos - 1) as usize)) as i32;
      if (c != 32 && c != 9 && c != 10 && c != 13) break;
      pos -= 1;
    }
    insertAt = pos - closeLen;
    if (insertAt < el.start) insertAt = el.start;
  }

  let fragBuf: usize = bufNew(nameLen + valLen * 2 + 16);
  bufByte(fragBuf, 32); // ' '
  if (namePtr != 0 && nameLen > 0) bufBytes(fragBuf, namePtr as ptr<u8>, nameLen);
  bufStr(fragBuf, "=\"");
  if (valPtr != 0 && valLen > 0) xmlEncodeAttr(valPtr, valLen, 34, fragBuf);
  bufByte(fragBuf, 34); // '"'
  let fb: Buf = changetype<Buf>(fragBuf);
  return unparseTxReplaceRange(txPtr, insertAt, insertAt, fb.data as usize, fb.len);
}

@unsafe
export fn xmlAdaptTagRename(
  txPtr: usize,
  docPtr: usize,
  elemId: i32,
  newNamePtr: usize,
  newNameLen: i32
): bool {
  if (txPtr == 0 || docPtr == 0 || elemId < 0 || newNamePtr == 0 || newNameLen <= 0) return false;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (elemId >= d.elemCount) return false;
  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  if (el.nameLen <= 0) return false;

  if (!unparseTxReplaceRange(txPtr, el.nameOff, el.nameOff + el.nameLen, newNamePtr, newNameLen)) {
    return false;
  }

  if (el.selfClosing == 0 && el.closeStart < el.end) {
    let p: i32 = el.closeStart + 2;
    while (p < el.end) {
      let c: i32 = load<u8>(d.srcPtr + (p as usize)) as i32;
      if (c != 32 && c != 9 && c != 10 && c != 13) break;
      p += 1;
    }
    let cNameStart: i32 = p;
    while (p < el.end) {
      let c: i32 = load<u8>(d.srcPtr + (p as usize)) as i32;
      if (c == 32 || c == 9 || c == 10 || c == 13 || c == 62) break;
      p += 1;
    }
    if (p > cNameStart) {
      unparseTxReplaceRange(txPtr, cNameStart, p, newNamePtr, newNameLen);
    }
  }
  return true;
}
