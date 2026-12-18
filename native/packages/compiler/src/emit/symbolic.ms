// SPDX-License-Identifier: AGPL-3.0-or-later
// Symbolic AST, equation, property, and annotation data-section emitter.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import { TK_MINUS } from "../parse/tokens";
import { emitI32, emitU32 } from "./encode";

const DATA_BASE: usize = 1024;

struct SymbolicNodeRecord {
  kind: i32;
  op: i32;
  resolvedType: i32;
  intVal: i32;
  floatVal: f64;
  nameAddr: usize;
  nameLen: isize;
  leftAddr: usize;
  rightAddr: usize;
  nextAddr: usize;
}

struct SymbolicBlockHeaderRecord {
  entAddr: usize;
  entLen: isize;
  blkAddr: usize;
  blkLen: isize;
  firstExprAddr: usize;
  exprCount: i32;
}

struct SymbolicPropertyRecord {
  entAddr: usize;
  entLen: isize;
  nameAddr: usize;
  nameLen: isize;
  typeAddr: usize;
  typeLen: isize;
  val: f64;
}

struct SymbolicAnnotationRecord {
  targetKind: i32;
  targetIdx: i32;
  entAddr: usize;
  entLen: isize;
  targetAddr: usize;
  targetLen: isize;
  annAddr: usize;
  annLen: isize;
  argAddr: usize;
  argLen: isize;
  intVal: i32;
  hasInt: i32;
}

export class SymbolicDataOutput {
  symPtrAddr: usize;
  propPtrAddr: usize;
  propCount: i32;
  annPtrAddr: usize;
  annCount: i32;
}

function alignBuf8(buf: ByteBuffer): void {
  while ((buf.len & 7) != 0) buf.writeByte(0);
}

function reserveZeros(buf: ByteBuffer, n: isize): isize {
  let start = buf.len;
  for (let i: isize = 0; i < n; i++) buf.writeByte(0);
  return start;
}

function emitStrToData(buf: ByteBuffer, baseAddr: usize, ptr: u8*, len: isize): usize {
  if ((ptr as usize) == 0 || len <= 0) return 0;
  let addr = baseAddr + (buf.len as usize);
  buf.writeBytes(ptr, len);
  buf.writeByte(0);
  return addr;
}

function evalConstNumber(val: AstNode?): f64 {
  if (val == null) return 0.0;
  if (val.kind == NodeKind.Float) return val.floatVal;
  if (val.kind == NodeKind.Int) return val.intVal as f64;
  let inner = val.left;
  if (val.kind == NodeKind.Unary && val.op == TK_MINUS && inner != null) {
    if (inner.kind == NodeKind.Float) return -inner.floatVal;
    if (inner.kind == NodeKind.Int) return -(inner.intVal as f64);
  }
  return 0.0;
}

function emitSymNode(buf: ByteBuffer, baseAddr: usize, node: AstNode?): usize {
  if (node == null) return 0;
  alignBuf8(buf);
  let myAddr = baseAddr + (buf.len as usize);
  let startLen = reserveZeros(buf, sizeof(SymbolicNodeRecord));

  let nameAddr = emitStrToData(buf, baseAddr, node.namePtr as u8*, node.nameLen);
  let nameLen = node.nameLen;
  let leftNode = node.left;
  switch (node.kind) {
    case NodeKind.Call: {
      if (leftNode != null && leftNode.namePtr != 0 && leftNode.nameLen > 0) {
        nameAddr = emitStrToData(buf, baseAddr, leftNode.namePtr as u8*, leftNode.nameLen);
        nameLen = leftNode.nameLen;
      }
      leftNode = node.firstChild;
      break;
    }
    case NodeKind.Block:
    case NodeKind.ArrayLit: {
      leftNode = node.firstChild;
      break;
    }
    default: {}
  }

  let leftAddr = emitSymNode(buf, baseAddr, leftNode);
  let rightAddr = emitSymNode(buf, baseAddr, node.right);
  let nextAddr = emitSymNode(buf, baseAddr, node.next);

  let rec = ((buf.data as usize) + (startLen as usize)) as SymbolicNodeRecord;
  rec.kind = node.kind;
  rec.op = node.op;
  rec.resolvedType = node.resolvedType;
  rec.intVal = node.intVal;
  rec.floatVal = node.floatVal;
  rec.nameAddr = nameAddr;
  rec.nameLen = nameLen;
  rec.leftAddr = leftAddr;
  rec.rightAddr = rightAddr;
  rec.nextAddr = nextAddr;
  return myAddr;
}

function countPropOverrides(recNode: AstNode?): i32 {
  if (recNode == null) return 0;
  let c = 0;
  let ovNode = recNode.firstChild;
  while (ovNode != null) {
    if (ovNode.kind == NodeKind.Prop) {
      c += 1;
      let ovr = ovNode.right;
      if (ovr != null && ovr.kind == NodeKind.RecordLit) {
        c += countPropOverrides(ovr);
      }
    }
    ovNode = ovNode.next;
  }
  return c;
}

function joinDottedName(aPtr: u8*, aLen: isize, bPtr: u8*, bLen: isize): u8* {
  let out = scratchAlloc(aLen + 1 + bLen) as u8*;
  copyBytes(out as usize, aPtr as usize, aLen);
  out[aLen] = 46u8; // '.'
  copyBytes((out as usize) + ((aLen + 1) as usize), bPtr as usize, bLen);
  return out;
}

function emitPropOverrides(
  buf: ByteBuffer,
  propStart: isize,
  propIdxPtr: i32*,
  prefixPtr: u8*,
  prefixLen: isize,
  recNode: AstNode?
): void {
  if (recNode == null) return;
  let mark = scratchMark();
  defer scratchReset(mark);
  let ovNode = recNode.firstChild;
  while (ovNode != null) {
    if (ovNode.kind == NodeKind.Prop) {
      let ovEntAddr = emitStrToData(buf, DATA_BASE, prefixPtr, prefixLen);
      let ovNameAddr = emitStrToData(buf, DATA_BASE, ovNode.namePtr as u8*, ovNode.nameLen);
      let ovVal = evalConstNumber(ovNode.right);
      let pIdx = propIdxPtr[0];
      let rec = ((buf.data as usize) + ((propStart + pIdx * sizeof(SymbolicPropertyRecord)) as usize)) as SymbolicPropertyRecord;
      rec.entAddr = ovEntAddr;
      rec.entLen = prefixLen;
      rec.nameAddr = ovNameAddr;
      rec.nameLen = ovNode.nameLen;
      rec.typeAddr = 0;
      rec.typeLen = 0;
      rec.val = ovVal;
      propIdxPtr[0] = pIdx + 1;

      let ovr = ovNode.right;
      if (ovr != null && ovr.kind == NodeKind.RecordLit) {
        let subLen = prefixLen + 1 + ovNode.nameLen;
        let subBuf = joinDottedName(prefixPtr, prefixLen, ovNode.namePtr as u8*, ovNode.nameLen);
        emitPropOverrides(buf, propStart, propIdxPtr, subBuf, subLen, ovr);
      }
    }
    ovNode = ovNode.next;
  }
}

function countAnnList(annList: AstNode?): i32 {
  let c = 0;
  let an = annList;
  while (an != null) {
    if (an.kind == NodeKind.Annotation) c += 1;
    an = an.next;
  }
  return c;
}

function emitAnnRecords(
  buf: ByteBuffer,
  annStart: isize,
  annIdxPtr: i32*,
  targetKind: i32,
  targetIdx: i32,
  entPtr: u8*,
  entLen: isize,
  targetPtr: u8*,
  targetLen: isize,
  annList: AstNode?
): void {
  let an = annList;
  while (an != null) {
    if (an.kind == NodeKind.Annotation) {
      let entAddr = emitStrToData(buf, DATA_BASE, entPtr, entLen);
      let tAddr = emitStrToData(buf, DATA_BASE, targetPtr, targetLen);
      let aAddr = emitStrToData(buf, DATA_BASE, an.namePtr as u8*, an.nameLen);
      let argAddr: usize = emitStrToData(buf, DATA_BASE, an.extPtr as u8*, an.extLen) if an.extLen > 0 else 0;
      let aIdx = annIdxPtr[0];
      let rec = ((buf.data as usize) + ((annStart + aIdx * sizeof(SymbolicAnnotationRecord)) as usize)) as SymbolicAnnotationRecord;
      rec.targetKind = targetKind;
      rec.targetIdx = targetIdx;
      rec.entAddr = entAddr;
      rec.entLen = entLen;
      rec.targetAddr = tAddr;
      rec.targetLen = targetLen;
      rec.annAddr = aAddr;
      rec.annLen = an.nameLen;
      rec.argAddr = argAddr;
      rec.argLen = an.extLen;
      rec.intVal = an.intVal;
      let hasIntFlag = an.op != 0 || an.intVal != 0;
      if (!hasIntFlag) {
        let ac = an.firstChild;
        while (ac != null) {
          if (ac.kind == NodeKind.Int) { hasIntFlag = true; break; }
          ac = ac.next;
        }
      }
      rec.hasInt = 1 if hasIntFlag else 0;
      annIdxPtr[0] = aIdx + 1;
    }
    an = an.next;
  }
}

export function emitSymData(
  prog: AstNode,
  buf: ByteBuffer,
  symCount: i32,
  out: SymbolicDataOutput
): void {
  alignBuf8(buf);
  let symPtrAddr = DATA_BASE + (buf.len as usize);
  let hdrStart = reserveZeros(buf, symCount * sizeof(SymbolicBlockHeaderRecord));

  let propCount = 0;
  let propPtrAddr: usize = 0;
  let annCount = 0;
  let annPtrAddr: usize = 0;
  let symIdx = 0;
  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Entity || decl.kind == NodeKind.Metaclass) {
      annCount += countAnnList(decl.extra);
      let dl = decl.left;
      if (dl != null && dl.kind == NodeKind.TypeNamed) {
        annCount += 1; // extends entry
      }
      let blk = decl.firstChild;
      while (blk != null) {
        if (blk.kind == NodeKind.SymBlock) {
          annCount += countAnnList(blk.extra);
          let entAddr = emitStrToData(buf, DATA_BASE, decl.namePtr as u8*, decl.nameLen);
          let blkAddr = emitStrToData(buf, DATA_BASE, blk.namePtr as u8*, blk.nameLen);
          let firstExprAddr = emitSymNode(buf, DATA_BASE, blk.firstChild);
          let exprCount = 0;
          let ex = blk.firstChild;
          while (ex != null) { exprCount += 1; ex = ex.next; }

          let hdr = ((buf.data as usize) + ((hdrStart + symIdx * sizeof(SymbolicBlockHeaderRecord)) as usize)) as SymbolicBlockHeaderRecord;
          hdr.entAddr = entAddr;
          hdr.entLen = decl.nameLen;
          hdr.blkAddr = blkAddr;
          hdr.blkLen = blk.nameLen;
          hdr.firstExprAddr = firstExprAddr;
          hdr.exprCount = exprCount;
          symIdx += 1;
        } else if (blk.kind == NodeKind.Prop) {
          annCount += countAnnList(blk.extra);
          propCount += 1;
          let br = blk.right;
          if (br != null && br.kind == NodeKind.RecordLit) {
            propCount += countPropOverrides(br);
          }
        }
        blk = blk.next;
      }
    }
    decl = decl.next;
  }

  if (propCount > 0) {
    alignBuf8(buf);
    propPtrAddr = DATA_BASE + (buf.len as usize);
    let propStart = reserveZeros(buf, propCount * sizeof(SymbolicPropertyRecord));

    let propIdxBox = alloc(4) as i32*;
    propIdxBox[0] = 0;
    decl = prog.firstChild;
    while (decl != null) {
      if (decl.kind == NodeKind.Entity || decl.kind == NodeKind.Metaclass) {
        let prop = decl.firstChild;
        while (prop != null) {
          if (prop.kind == NodeKind.Prop) {
            let entAddr = emitStrToData(buf, DATA_BASE, decl.namePtr as u8*, decl.nameLen);
            let pNameAddr = emitStrToData(buf, DATA_BASE, prop.namePtr as u8*, prop.nameLen);
            let tNameAddr: usize = 0;
            let tNameLen: isize = 0;
            let tn = prop.typeNode;
            if (tn != null) {
              if (tn.kind == NodeKind.TypeNamed || tn.kind == NodeKind.Ident) {
                tNameAddr = emitStrToData(buf, DATA_BASE, tn.namePtr as u8*, tn.nameLen);
                tNameLen = tn.nameLen;
              }
            }
            let defVal = evalConstNumber(prop.right);
            let propIdx = propIdxBox[0];
            let rec = ((buf.data as usize) + ((propStart + propIdx * sizeof(SymbolicPropertyRecord)) as usize)) as SymbolicPropertyRecord;
            rec.entAddr = entAddr;
            rec.entLen = decl.nameLen;
            rec.nameAddr = pNameAddr;
            rec.nameLen = prop.nameLen;
            rec.typeAddr = tNameAddr;
            rec.typeLen = tNameLen;
            rec.val = defVal;
            propIdxBox[0] = propIdx + 1;

            let pr = prop.right;
            if (pr != null && pr.kind == NodeKind.RecordLit) {
              let mark = scratchMark();
              defer scratchReset(mark);
              let ovEntLen = decl.nameLen + 1 + prop.nameLen;
              let ovEntBuf = joinDottedName(decl.namePtr as u8*, decl.nameLen, prop.namePtr as u8*, prop.nameLen);
              emitPropOverrides(buf, propStart, propIdxBox, ovEntBuf, ovEntLen, pr);
            }
          }
          prop = prop.next;
        }
      }
      decl = decl.next;
    }
  }

  if (annCount > 0) {
    alignBuf8(buf);
    annPtrAddr = DATA_BASE + (buf.len as usize);
    let annStart = reserveZeros(buf, annCount * sizeof(SymbolicAnnotationRecord));

    let annIdxBox = alloc(4) as i32*;
    annIdxBox[0] = 0;
    let sIdx = 0;
    let pIdx = 0;
    decl = prog.firstChild;
    while (decl != null) {
      if (decl.kind == NodeKind.Entity || decl.kind == NodeKind.Metaclass) {
        emitAnnRecords(buf, annStart, annIdxBox, 1, -1, decl.namePtr as u8*, decl.nameLen, decl.namePtr as u8*, decl.nameLen, decl.extra);
        let baseTy = decl.left;
        if (baseTy != null && baseTy.kind == NodeKind.TypeNamed) {
          let entAddr = emitStrToData(buf, DATA_BASE, decl.namePtr as u8*, decl.nameLen);
          let bAddr = emitStrToData(buf, DATA_BASE, baseTy.namePtr as u8*, baseTy.nameLen);
          let eStrAddr = emitStrToData(buf, DATA_BASE, "extends" as u8*, 7);
          let aIdx = annIdxBox[0];
          let rec = ((buf.data as usize) + ((annStart + aIdx * sizeof(SymbolicAnnotationRecord)) as usize)) as SymbolicAnnotationRecord;
          rec.targetKind = 4;
          rec.targetIdx = -1;
          rec.entAddr = entAddr;
          rec.entLen = decl.nameLen;
          rec.targetAddr = bAddr;
          rec.targetLen = baseTy.nameLen;
          rec.annAddr = eStrAddr;
          rec.annLen = 7;
          rec.argAddr = 0;
          rec.argLen = 0;
          rec.intVal = 0;
          rec.hasInt = 0;
          annIdxBox[0] = aIdx + 1;
        }
        let mem = decl.firstChild;
        while (mem != null) {
          if (mem.kind == NodeKind.SymBlock) {
            emitAnnRecords(buf, annStart, annIdxBox, 3, sIdx, decl.namePtr as u8*, decl.nameLen, mem.namePtr as u8*, mem.nameLen, mem.extra);
            sIdx += 1;
          } else if (mem.kind == NodeKind.Prop) {
            emitAnnRecords(buf, annStart, annIdxBox, 2, pIdx, decl.namePtr as u8*, decl.nameLen, mem.namePtr as u8*, mem.nameLen, mem.extra);
            pIdx += 1;
            let mr = mem.right;
            if (mr != null && mr.kind == NodeKind.RecordLit) {
              pIdx += countPropOverrides(mr);
            }
          }
          mem = mem.next;
        }
      }
      decl = decl.next;
    }
  }

  out.symPtrAddr = symPtrAddr;
  out.propPtrAddr = propPtrAddr;
  out.propCount = propCount;
  out.annPtrAddr = annPtrAddr;
  out.annCount = annCount;
}

function emitConstGetter(codeSec: ByteBuffer, val: i32): void {
  let b = new ByteBuffer(32);
  emitU32(b, 0);
  b.writeByte(0x41); emitI32(b, val);
  b.writeByte(0x0b);
  emitU32(codeSec, b.len);
  codeSec.writeBytes(b.data, b.len);
}

export function emitWasmSymGetters(
  codeSec: ByteBuffer,
  symPtrAddr: usize,
  symCount: i32,
  propPtrAddr: usize,
  propCount: i32,
  annPtrAddr: usize,
  annCount: i32
): void {
  emitConstGetter(codeSec, symPtrAddr as i32);
  emitConstGetter(codeSec, symCount);
  emitConstGetter(codeSec, propPtrAddr as i32);
  emitConstGetter(codeSec, propCount);
  emitConstGetter(codeSec, annPtrAddr as i32);
  emitConstGetter(codeSec, annCount);
}
