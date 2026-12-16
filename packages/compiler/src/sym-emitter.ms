// SPDX-License-Identifier: AGPL-3.0-or-later
// Tier-1 Symbolic / Equation / Property Reifier for `compiler/wasm-emitter.ms`.
import { alloc } from "../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ARRAY_LIT,
  NK_BLOCK,
  NK_CALL,
  NK_ENTITY,
  NK_FLOAT,
  NK_IDENT,
  NK_INT,
  NK_METACLASS,
  NK_PROP,
  NK_RECORD_LIT,
  NK_SYM_BLOCK,
  NK_TYPE_NAMED,
  NK_UNARY,
} from "../stage0/ast";
import { TK_MINUS } from "../stage0/lexer";
import { ByteBuf, emitByte, emitBytes, emitI32, emitU32, newBuf } from "../stage0/wasm-emitter";

function emitStrToData(dataBuf: usize, baseAddr: i32, ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return 0;
  let b = changetype<ByteBuf>(dataBuf);
  let addr = baseAddr + b.len;
  emitBytes(dataBuf, ptr, len);
  emitByte(dataBuf, 0);
  return addr;
}

@unsafe
function emitSymNode(dataBuf: usize, baseAddr: i32, nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let node = changetype<AstNode>(nodePtr);
  let b = changetype<ByteBuf>(dataBuf);
  while ((b.len & 7) != 0) emitByte(dataBuf, 0);
  let myAddr = baseAddr + b.len;
  let startLen = b.len;
  let i = 0;
  while (i < 48) { emitByte(dataBuf, 0); i += 1; }

  let nameAddr = 0;
  if (node.namePtr != 0 && node.nameLen > 0) {
    nameAddr = emitStrToData(dataBuf, baseAddr, node.namePtr, node.nameLen);
  }

  let leftNodePtr = node.left;
  if (node.kind == NK_CALL) {
    if (node.left != 0) {
      let callee = changetype<AstNode>(node.left);
      if (callee.namePtr != 0 && callee.nameLen > 0) {
        nameAddr = emitStrToData(dataBuf, baseAddr, callee.namePtr, callee.nameLen);
        node.nameLen = callee.nameLen;
      }
    }
    leftNodePtr = node.firstChild;
  } else if (node.kind == NK_BLOCK || node.kind == NK_ARRAY_LIT) {
    leftNodePtr = node.firstChild;
  }

  let leftAddr = emitSymNode(dataBuf, baseAddr, leftNodePtr);
  let rightAddr = emitSymNode(dataBuf, baseAddr, node.right);
  let nextAddr = emitSymNode(dataBuf, baseAddr, node.next);

  let p = changetype<ByteBuf>(dataBuf).data + (startLen as usize);
  store<i32>(p + 0, node.kind);
  store<i32>(p + 4, node.op);
  store<i32>(p + 8, node.resolvedType);
  store<i32>(p + 12, node.intVal);
  store<f64>(p + 16, node.floatVal);
  store<i32>(p + 24, nameAddr);
  store<i32>(p + 28, node.nameLen);
  store<i32>(p + 32, leftAddr);
  store<i32>(p + 36, rightAddr);
  store<i32>(p + 40, nextAddr);
  return myAddr;
}

function countPropOverrides(recNode: usize): i32 {
  if (recNode == 0) return 0;
  let c = 0;
  let ov = changetype<AstNode>(recNode).firstChild;
  while (ov != 0) {
    let ovNode = changetype<AstNode>(ov);
    if (ovNode.kind == NK_PROP) {
      c += 1;
      if (ovNode.right != 0 && changetype<AstNode>(ovNode.right).kind == NK_RECORD_LIT) {
        c += countPropOverrides(ovNode.right);
      }
    }
    ov = ovNode.next;
  }
  return c;
}

@unsafe
function emitPropOverrides(
  dataBuf: usize,
  propStart: i32,
  propIdxPtr: usize,
  prefixPtr: usize,
  prefixLen: i32,
  recNode: usize
): void {
  if (recNode == 0) return;
  let ov = changetype<AstNode>(recNode).firstChild;
  while (ov != 0) {
    let ovNode = changetype<AstNode>(ov);
    if (ovNode.kind == NK_PROP) {
      let ovEntAddr = emitStrToData(dataBuf, 1024, prefixPtr, prefixLen);
      let ovNameAddr = emitStrToData(dataBuf, 1024, ovNode.namePtr, ovNode.nameLen);
      let ovVal: f64 = 0.0;
      if (ovNode.right != 0) {
        let orv = changetype<AstNode>(ovNode.right);
        if (orv.kind == NK_FLOAT) ovVal = orv.floatVal;
        else if (orv.kind == NK_INT) ovVal = orv.intVal as f64;
        else if (orv.kind == NK_UNARY && orv.op == TK_MINUS && orv.left != 0) {
          let oinner = changetype<AstNode>(orv.left);
          if (oinner.kind == NK_FLOAT) ovVal = -oinner.floatVal;
          else if (oinner.kind == NK_INT) ovVal = -(oinner.intVal as f64);
        }
      }
      let pIdx = load<i32>(propIdxPtr);
      let opPtr = changetype<ByteBuf>(dataBuf).data + ((propStart + pIdx * 32) as usize);
      store<i32>(opPtr + 0, ovEntAddr);
      store<i32>(opPtr + 4, prefixLen);
      store<i32>(opPtr + 8, ovNameAddr);
      store<i32>(opPtr + 12, ovNode.nameLen);
      store<i32>(opPtr + 16, 0);
      store<i32>(opPtr + 20, 0);
      store<f64>(opPtr + 24, ovVal);
      store<i32>(propIdxPtr, pIdx + 1);

      if (ovNode.right != 0 && changetype<AstNode>(ovNode.right).kind == NK_RECORD_LIT) {
        let subLen = prefixLen + 1 + ovNode.nameLen;
        let subBuf = alloc(subLen);
        let i = 0;
        while (i < prefixLen) { store<u8>(subBuf + (i as usize), load<u8>(prefixPtr + (i as usize))); i += 1; }
        store<u8>(subBuf + (prefixLen as usize), 46);
        i = 0;
        while (i < ovNode.nameLen) { store<u8>(subBuf + ((prefixLen + 1 + i) as usize), load<u8>(ovNode.namePtr + (i as usize))); i += 1; }
        emitPropOverrides(dataBuf, propStart, propIdxPtr, subBuf, subLen, ovNode.right);
      }
    }
    ov = ovNode.next;
  }
}

function countAnnList(annPtr: usize): i32 {
  let c = 0;
  let cur = annPtr;
  while (cur != 0) {
    let an = changetype<AstNode>(cur);
    if (an.kind == NK_ANNOTATION) c += 1;
    cur = an.next;
  }
  return c;
}

@unsafe
function emitAnnRecords(
  dataBuf: usize,
  annStart: i32,
  annIdxPtr: usize,
  targetKind: i32,
  targetIdx: i32,
  entPtr: usize,
  entLen: i32,
  targetPtr: usize,
  targetLen: i32,
  annList: usize
): void {
  let cur = annList;
  while (cur != 0) {
    let an = changetype<AstNode>(cur);
    if (an.kind == NK_ANNOTATION) {
      let entAddr = emitStrToData(dataBuf, 1024, entPtr, entLen);
      let tAddr = emitStrToData(dataBuf, 1024, targetPtr, targetLen);
      let aAddr = emitStrToData(dataBuf, 1024, an.namePtr, an.nameLen);
      let argAddr = an.extLen > 0 ? emitStrToData(dataBuf, 1024, an.extPtr, an.extLen) : 0;
      let aIdx = load<i32>(annIdxPtr);
      let ap = changetype<ByteBuf>(dataBuf).data + ((annStart + aIdx * 48) as usize);
      store<i32>(ap + 0, targetKind);
      store<i32>(ap + 4, targetIdx);
      store<i32>(ap + 8, entAddr);
      store<i32>(ap + 12, entLen);
      store<i32>(ap + 16, tAddr);
      store<i32>(ap + 20, targetLen);
      store<i32>(ap + 24, aAddr);
      store<i32>(ap + 28, an.nameLen);
      store<i32>(ap + 32, argAddr);
      store<i32>(ap + 36, an.extLen);
      store<i32>(ap + 40, an.intVal);
      store<i32>(ap + 44, an.intVal != 0 ? 1 : 0);
      store<i32>(annIdxPtr, aIdx + 1);
    }
    cur = an.next;
  }
}

@unsafe
export function emitSymData(
  progPtr: usize,
  dataBuf: usize,
  symCount: i32,
  outAddrs: usize
): void {
  let prog = changetype<AstNode>(progPtr);
  let db = changetype<ByteBuf>(dataBuf);
  while ((db.len & 7) != 0) emitByte(dataBuf, 0);
  let symPtrAddr = 1024 + db.len;
  let hdrStart = db.len;
  let hi = 0;
  while (hi < symCount * 24) { emitByte(dataBuf, 0); hi += 1; }

  let propCount = 0;
  let propPtrAddr = 0;
  let annCount = 0;
  let annPtrAddr = 0;
  let symIdx = 0;
  let cur = prog.firstChild;
  while (cur != 0) {
    let decl = changetype<AstNode>(cur);
    if (decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      annCount += countAnnList(decl.extra);
      if (decl.left != 0 && changetype<AstNode>(decl.left).kind == NK_TYPE_NAMED) {
        annCount += 1; // extends entry
      }
      let ch = decl.firstChild;
      while (ch != 0) {
        let blk = changetype<AstNode>(ch);
        if (blk.kind == NK_SYM_BLOCK) {
          annCount += countAnnList(blk.extra);
          let entAddr = emitStrToData(dataBuf, 1024, decl.namePtr, decl.nameLen);
          let blkAddr = emitStrToData(dataBuf, 1024, blk.namePtr, blk.nameLen);
          let firstExprAddr = emitSymNode(dataBuf, 1024, blk.firstChild);
          let exprCount = 0;
          let ex = blk.firstChild;
          while (ex != 0) { exprCount += 1; ex = changetype<AstNode>(ex).next; }

          let hp = changetype<ByteBuf>(dataBuf).data + ((hdrStart + symIdx * 24) as usize);
          store<i32>(hp + 0, entAddr);
          store<i32>(hp + 4, decl.nameLen);
          store<i32>(hp + 8, blkAddr);
          store<i32>(hp + 12, blk.nameLen);
          store<i32>(hp + 16, firstExprAddr);
          store<i32>(hp + 20, exprCount);
          symIdx += 1;
        } else if (blk.kind == NK_PROP) {
          annCount += countAnnList(blk.extra);
          propCount += 1;
          if (blk.right != 0 && changetype<AstNode>(blk.right).kind == NK_RECORD_LIT) {
            propCount += countPropOverrides(blk.right);
          }
        }
        ch = blk.next;
      }
    }
    cur = decl.next;
  }

  if (propCount > 0) {
    while ((changetype<ByteBuf>(dataBuf).len & 7) != 0) emitByte(dataBuf, 0);
    propPtrAddr = 1024 + changetype<ByteBuf>(dataBuf).len;
    let propStart = changetype<ByteBuf>(dataBuf).len;
    let pi = 0;
    while (pi < propCount * 32) { emitByte(dataBuf, 0); pi += 1; }

    let propIdxBox = alloc(4);
    store<i32>(propIdxBox, 0);
    cur = prog.firstChild;
    while (cur != 0) {
      let decl = changetype<AstNode>(cur);
      if (decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
        let ch = decl.firstChild;
        while (ch != 0) {
          let prop = changetype<AstNode>(ch);
          if (prop.kind == NK_PROP) {
            let entAddr = emitStrToData(dataBuf, 1024, decl.namePtr, decl.nameLen);
            let pNameAddr = emitStrToData(dataBuf, 1024, prop.namePtr, prop.nameLen);
            let tNameAddr = 0;
            let tNameLen = 0;
            if (prop.typeNode != 0) {
              let tn = changetype<AstNode>(prop.typeNode);
              if (tn.kind == NK_TYPE_NAMED || tn.kind == NK_IDENT) {
                tNameAddr = emitStrToData(dataBuf, 1024, tn.namePtr, tn.nameLen);
                tNameLen = tn.nameLen;
              }
            }
            let defVal: f64 = 0.0;
            if (prop.right != 0) {
              let rv = changetype<AstNode>(prop.right);
              if (rv.kind == NK_FLOAT) defVal = rv.floatVal;
              else if (rv.kind == NK_INT) defVal = rv.intVal as f64;
              else if (rv.kind == NK_UNARY && rv.op == TK_MINUS && rv.left != 0) {
                let inner = changetype<AstNode>(rv.left);
                if (inner.kind == NK_FLOAT) defVal = -inner.floatVal;
                else if (inner.kind == NK_INT) defVal = -(inner.intVal as f64);
              }
            }
            let propIdx = load<i32>(propIdxBox);
            let pp = changetype<ByteBuf>(dataBuf).data + ((propStart + propIdx * 32) as usize);
            store<i32>(pp + 0, entAddr);
            store<i32>(pp + 4, decl.nameLen);
            store<i32>(pp + 8, pNameAddr);
            store<i32>(pp + 12, prop.nameLen);
            store<i32>(pp + 16, tNameAddr);
            store<i32>(pp + 20, tNameLen);
            store<f64>(pp + 24, defVal);
            store<i32>(propIdxBox, propIdx + 1);

            if (prop.right != 0 && changetype<AstNode>(prop.right).kind == NK_RECORD_LIT) {
              let ovEntLen = decl.nameLen + 1 + prop.nameLen;
              let ovEntBuf = alloc(ovEntLen);
              let oi = 0;
              while (oi < decl.nameLen) {
                store<u8>(ovEntBuf + (oi as usize), load<u8>(decl.namePtr + (oi as usize)));
                oi += 1;
              }
              store<u8>(ovEntBuf + (decl.nameLen as usize), 46); // '.'
              oi = 0;
              while (oi < prop.nameLen) {
                store<u8>(ovEntBuf + ((decl.nameLen + 1 + oi) as usize), load<u8>(prop.namePtr + (oi as usize)));
                oi += 1;
              }
              emitPropOverrides(dataBuf, propStart, propIdxBox, ovEntBuf, ovEntLen, prop.right);
            }
          }
          ch = prop.next;
        }
      }
      cur = decl.next;
    }
  }

  if (annCount > 0) {
    while ((changetype<ByteBuf>(dataBuf).len & 7) != 0) emitByte(dataBuf, 0);
    annPtrAddr = 1024 + changetype<ByteBuf>(dataBuf).len;
    let annStart = changetype<ByteBuf>(dataBuf).len;
    let ai = 0;
    while (ai < annCount * 48) { emitByte(dataBuf, 0); ai += 1; }

    let annIdxBox = alloc(4);
    store<i32>(annIdxBox, 0);
    let sIdx = 0;
    let pIdx = 0;
    cur = prog.firstChild;
    while (cur != 0) {
      let decl = changetype<AstNode>(cur);
      if (decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
        emitAnnRecords(dataBuf, annStart, annIdxBox, 1, -1, decl.namePtr, decl.nameLen, decl.namePtr, decl.nameLen, decl.extra);
        if (decl.left != 0 && changetype<AstNode>(decl.left).kind == NK_TYPE_NAMED) {
          let baseTy = changetype<AstNode>(decl.left);
          let entAddr = emitStrToData(dataBuf, 1024, decl.namePtr, decl.nameLen);
          let bAddr = emitStrToData(dataBuf, 1024, baseTy.namePtr, baseTy.nameLen);
          let extStr = "extends" as usize;
          let eStrAddr = emitStrToData(dataBuf, 1024, extStr, 7);
          let aIdx = load<i32>(annIdxBox);
          let ap = changetype<ByteBuf>(dataBuf).data + ((annStart + aIdx * 48) as usize);
          store<i32>(ap + 0, 4);
          store<i32>(ap + 4, -1);
          store<i32>(ap + 8, entAddr);
          store<i32>(ap + 12, decl.nameLen);
          store<i32>(ap + 16, bAddr);
          store<i32>(ap + 20, baseTy.nameLen);
          store<i32>(ap + 24, eStrAddr);
          store<i32>(ap + 28, 7);
          store<i32>(ap + 32, 0);
          store<i32>(ap + 36, 0);
          store<i32>(ap + 40, 0);
          store<i32>(ap + 44, 0);
          store<i32>(annIdxBox, aIdx + 1);
        }
        let ch = decl.firstChild;
        while (ch != 0) {
          let mem = changetype<AstNode>(ch);
          if (mem.kind == NK_SYM_BLOCK) {
            emitAnnRecords(dataBuf, annStart, annIdxBox, 3, sIdx, decl.namePtr, decl.nameLen, mem.namePtr, mem.nameLen, mem.extra);
            sIdx += 1;
          } else if (mem.kind == NK_PROP) {
            emitAnnRecords(dataBuf, annStart, annIdxBox, 2, pIdx, decl.namePtr, decl.nameLen, mem.namePtr, mem.nameLen, mem.extra);
            pIdx += 1;
            if (mem.right != 0 && changetype<AstNode>(mem.right).kind == NK_RECORD_LIT) {
              pIdx += countPropOverrides(mem.right);
            }
          }
          ch = mem.next;
        }
      }
      cur = decl.next;
    }
  }

  store<i32>(outAddrs + 0, symPtrAddr);
  store<i32>(outAddrs + 4, propPtrAddr);
  store<i32>(outAddrs + 8, propCount);
  store<i32>(outAddrs + 12, annPtrAddr);
  store<i32>(outAddrs + 16, annCount);
}

export function emitWasmSymGetters(
  codeSec: usize,
  symPtrAddr: i32,
  symCount: i32,
  propPtrAddr: i32,
  propCount: i32,
  annPtrAddr: i32,
  annCount: i32
): void {
  let b1 = newBuf(32);
  emitU32(b1, 0);
  emitByte(b1, 0x41); emitI32(b1, symPtrAddr);
  emitByte(b1, 0x0b);
  let buf1 = changetype<ByteBuf>(b1);
  emitU32(codeSec, buf1.len);
  emitBytes(codeSec, buf1.data, buf1.len);

  let b2 = newBuf(32);
  emitU32(b2, 0);
  emitByte(b2, 0x41); emitI32(b2, symCount);
  emitByte(b2, 0x0b);
  let buf2 = changetype<ByteBuf>(b2);
  emitU32(codeSec, buf2.len);
  emitBytes(codeSec, buf2.data, buf2.len);

  let b3 = newBuf(32);
  emitU32(b3, 0);
  emitByte(b3, 0x41); emitI32(b3, propPtrAddr);
  emitByte(b3, 0x0b);
  let buf3 = changetype<ByteBuf>(b3);
  emitU32(codeSec, buf3.len);
  emitBytes(codeSec, buf3.data, buf3.len);

  let b4 = newBuf(32);
  emitU32(b4, 0);
  emitByte(b4, 0x41); emitI32(b4, propCount);
  emitByte(b4, 0x0b);
  let buf4 = changetype<ByteBuf>(b4);
  emitU32(codeSec, buf4.len);
  emitBytes(codeSec, buf4.data, buf4.len);

  let b5 = newBuf(32);
  emitU32(b5, 0);
  emitByte(b5, 0x41); emitI32(b5, annPtrAddr);
  emitByte(b5, 0x0b);
  let buf5 = changetype<ByteBuf>(b5);
  emitU32(codeSec, buf5.len);
  emitBytes(codeSec, buf5.data, buf5.len);

  let b6 = newBuf(32);
  emitU32(b6, 0);
  emitByte(b6, 0x41); emitI32(b6, annCount);
  emitByte(b6, 0x0b);
  let buf6 = changetype<ByteBuf>(b6);
  emitU32(codeSec, buf6.len);
  emitBytes(codeSec, buf6.data, buf6.len);
}
