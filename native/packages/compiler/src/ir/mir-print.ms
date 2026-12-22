// SPDX-License-Identifier: AGPL-3.0-or-later
// Lossless human-readable `ir(mir)` text printer.
// Every SoA field, IEEE-754 float bit pattern, byte string, region, ValMeta,
// VerifyMeta, UncertMeta, LocEntry, Cert, and canonical SHA-256 round-trips 1:1.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "./mir";
import { computeFuncCanonicalHash } from "./mir-builder";
import {
  MIR_PRIM_TYPE_COUNT,
  mirOpName,
  mirRegionKindName,
  mirTypeKindName,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  TERM_YIELD,
} from "./mir-types";

function writeHexNibble(b: ByteBuffer, n: i32): void {
  let d = n & 15;
  b.writeByte((48 + d) if d < 10 else (87 + d));
}

function writeHexU32(b: ByteBuffer, v: i32): void {
  b.writeString("0x" as u8*);
  let started = false;
  let shift = 28;
  while (shift >= 0) {
    let nib = (v >> shift) & 15;
    if (nib != 0 || started || shift == 0) {
      writeHexNibble(b, nib);
      started = true;
    }
    shift -= 4;
  }
}

function writeHex64Fixed(b: ByteBuffer, v: i64): void {
  b.writeString("0x" as u8*);
  let shift = 60;
  while (shift >= 0) {
    let nib = ((v >> (shift as i64)) & (15 as i64)) as i32;
    writeHexNibble(b, nib);
    shift -= 4;
  }
}

function writeEscapedBytes(b: ByteBuffer, ptr: usize, len: i32): void {
  b.writeByte(34); // '"'
  if (len > 0 && ptr != 0) {
    unsafe { let raw = ptr as u8*;
    for (let i = 0; i < len; i += 1) {
      let c = raw[i] as i32;
      if (c == 34 || c == 92) {
        b.writeByte(92); // '\\'
        b.writeByte(c);
      } else if (c == 10) {
        b.writeByte(92);
        b.writeByte(110); // 'n'
      } else if (c == 13) {
        b.writeByte(92);
        b.writeByte(114); // 'r'
      } else if (c == 9) {
        b.writeByte(92);
        b.writeByte(116); // 't'
      } else if (c < 32 || c >= 127) {
        b.writeByte(92);
        b.writeByte(120); // 'x'
        writeHexNibble(b, (c >> 4) & 15);
        writeHexNibble(b, c & 15);
      } else {
        b.writeByte(c);
      }
    } }
  }
  b.writeByte(34); // '"'
}

function writeTypeRef(b: ByteBuffer, ty: i32): void {
  b.writeString("%t" as u8*);
  b.writeDecimalI32(ty);
}

function writeValRef(b: ByteBuffer, v: i32): void {
  b.writeString("%v" as u8*);
  b.writeDecimalI32(v);
}

function writeBlkArgs(b: ByteBuffer, fn: MirFunc, start: i32, count: i32): void {
  b.writeByte(40); // '('
  for (let i = 0; i < count; i += 1) {
    if (i > 0) b.writeString(", " as u8*);
    unsafe { writeValRef(b, fn.argPool[start + i]); }
  }
  b.writeByte(41); // ')'
}

function printFunc(b: ByteBuffer, mod: MirModule, fn: MirFunc): void {
  b.writeString("  fn @" as u8*);
  writeEscapedBytes(b, fn.namePtr, fn.nameLen);
  b.writeString(" sig=" as u8*);
  writeTypeRef(b, fn.sigTy);
  b.writeString(" ret=" as u8*);
  writeTypeRef(b, fn.retTy);
  b.writeString(" link=" as u8*);
  b.writeDecimalI32(fn.linkage);
  b.writeString(" cc=" as u8*);
  b.writeDecimalI32(fn.cc);
  b.writeString(" eff=" as u8*);
  writeHexU32(b, fn.effectMask);
  b.writeString(" root=" as u8*);
  b.writeDecimalI32(fn.rootRegion);
  b.writeString(" pstart=" as u8*);
  b.writeDecimalI32(fn.paramValStart);
  b.writeString(" params=[" as u8*);
  for (let p = 0; p < fn.paramCount; p += 1) {
    if (p > 0) b.writeString(", " as u8*);
    unsafe { writeTypeRef(b, fn.valTy[fn.paramValStart + p]); }
  }
  b.writeString("] sha256=" as u8*);
  let sv = fn.canonicalSha256;
  if (sv.len == 0 && fn.blkCount > 0) {
    sv = computeFuncCanonicalHash(mod, fn);
  }
  writeEscapedBytes(b, sv.data as usize, sv.len as i32);
  if (fn.wgSizeX > 0 || fn.wgSizeY > 0 || fn.wgSizeZ > 0) {
    b.writeString(" wg=" as u8*);
    b.writeDecimalI32(fn.wgSizeX);
    b.writeByte(44);
    b.writeDecimalI32(fn.wgSizeY);
    b.writeByte(44);
    b.writeDecimalI32(fn.wgSizeZ);
  }
  if (fn.impModLen > 0 || fn.impSymLen > 0) {
    b.writeString(" impmod=" as u8*);
    writeEscapedBytes(b, fn.impModPtr, fn.impModLen);
    b.writeString(" impsym=" as u8*);
    writeEscapedBytes(b, fn.impSymPtr, fn.impSymLen);
  }
  b.writeString(" {\n" as u8*);

  for (let r = 0; r < fn.regCount; r += 1) {
    b.writeString("    region #" as u8*);
    b.writeDecimalI32(r);
    b.writeByte(32);
    unsafe { b.writeString(mirRegionKindName(fn.regKind[r])); }
    b.writeString(" kind=" as u8*);
    unsafe { b.writeDecimalI32(fn.regKind[r]); }
    b.writeString(" parent=" as u8*);
    unsafe { b.writeDecimalI32(fn.regParent[r]); }
    b.writeString(" eff=" as u8*);
    unsafe { writeHexU32(b, fn.regEffectMask[r]); }
    b.writeString(" unif=" as u8*);
    unsafe { b.writeDecimalI32(fn.regUniformity[r]); }
    b.writeString(" meta=" as u8*);
    unsafe { b.writeDecimalI32(fn.regMetaIdx[r]); }
    b.writeString(" dialect=" as u8*);
    unsafe { b.writeDecimalI32(fn.regDialectId[r]); }
    b.writeString(";\n" as u8*);
  }

  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    b.writeString("    bb" as u8*);
    b.writeDecimalI32(bi);
    b.writeString(" region=" as u8*);
    unsafe { b.writeDecimalI32(fn.blkRegionId[bi]); }
    b.writeString(" (" as u8*);
    unsafe { let bpc = fn.blkParamCount[bi];
    let bps = fn.blkParamStart[bi];
    for (let pi = 0; pi < bpc; pi += 1) {
      if (pi > 0) b.writeString(", " as u8*);
      let pv = fn.argPool[bps + pi];
      writeValRef(b, pv);
      b.writeString(": " as u8*);
      writeTypeRef(b, fn.valTy[pv]);
    }
    b.writeString(") {\n" as u8*);

    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      let ty = fn.instTy[ii];
      let dst = fn.instDstVal[ii];
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      let extra = fn.instExtra[ii];
      let locId = fn.getInstLocId(ii);
      let imm = fn.instImm64[ii];

      b.writeString("      " as u8*);
      if (dst >= 0) {
        writeValRef(b, dst);
        b.writeString(": " as u8*);
        writeTypeRef(b, ty);
        b.writeString(" = " as u8*);
      } else {
        b.writeString("void: " as u8*);
        writeTypeRef(b, ty);
        b.writeString(" = " as u8*);
      }
      b.writeString(mirOpName(op));
      b.writeString(" flags=" as u8*);
      writeHexU32(b, flags);
      b.writeString(" extra=" as u8*);
      b.writeDecimalI32(extra);
      b.writeString(" imm=" as u8*);
      writeHex64Fixed(b, imm);
      b.writeString(" loc=#" as u8*);
      b.writeDecimalI32(locId);
      b.writeByte(32);
      writeBlkArgs(b, fn, as0, ac);

      if (dst >= 0 && dst < fn.valCount) {
        if (fn.hasValMeta != 0) {
          let ar = fn.getValAliasRegion(dst);
          let asp = fn.getValAddrSpace(dst) as i32;
          let un = fn.getValUniformity(dst) as i32;
          let sl = fn.getValSecLabel(dst) as i32;
          let vf = fn.getValFlags(dst);
          if (ar != 0 || asp != 0 || un != 0 || sl != 0 || vf != 0) {
            b.writeString(" m(" as u8*);
            b.writeDecimalI32(ar);
            b.writeByte(44);
            b.writeDecimalI32(asp);
            b.writeByte(44);
            b.writeDecimalI32(un);
            b.writeByte(44);
            b.writeDecimalI32(sl);
            b.writeByte(44);
            writeHexU32(b, vf);
            b.writeByte(41);
          }
        }
        if (fn.hasVerifyMeta != 0 && dst < fn.vmCap) {
          let u0 = fn.vmUnitDimId[dst];
          let u1 = fn.vmIntervalId[dst];
          let u2 = fn.vmZonoId[dst];
          let u3 = fn.vmDistId[dst];
          let u4 = fn.vmCertId[dst];
          let u5 = fn.vmGhostPredId[dst];
          if (u0 != 0 || u1 != 0 || u2 != 0 || u3 != 0 || u4 != 0 || u5 != 0) {
            b.writeString(" vm(" as u8*);
            b.writeDecimalI32(u0);
            b.writeByte(44);
            b.writeDecimalI32(u1);
            b.writeByte(44);
            b.writeDecimalI32(u2);
            b.writeByte(44);
            b.writeDecimalI32(u3);
            b.writeByte(44);
            b.writeDecimalI32(u4);
            b.writeByte(44);
            b.writeDecimalI32(u5);
            b.writeByte(41);
          }
        }
        if (fn.hasUncertMeta != 0 && dst < fn.umCap) {
          let dk = fn.umDistKind[dst] as i32;
          let lo = fn.umLoBits[dst];
          let hi = fn.umHiBits[dst];
          if (dk != 0 || lo != (0 as i64) || hi != (0 as i64)) {
            b.writeString(" um(" as u8*);
            b.writeDecimalI32(dk);
            b.writeByte(44);
            writeHex64Fixed(b, lo);
            b.writeByte(44);
            writeHex64Fixed(b, hi);
            b.writeByte(41);
          }
        }
      }

      b.writeString(";\n" as u8*);
      ii = fn.instNext[ii];
    }

    // Print metadata for function/block params if non-default.
    if (fn.hasValMeta != 0) {
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = fn.argPool[bps + pi];
        if (pv >= 0 && pv < fn.valCount) {
          let ar = fn.getValAliasRegion(pv);
          let asp = fn.getValAddrSpace(pv) as i32;
          let un = fn.getValUniformity(pv) as i32;
          let sl = fn.getValSecLabel(pv) as i32;
          let vf = fn.getValFlags(pv);
          if (ar != 0 || asp != 0 || un != 0 || sl != 0 || vf != 0) {
            b.writeString("      pmeta " as u8*);
            writeValRef(b, pv);
            b.writeString(" (" as u8*);
            b.writeDecimalI32(ar);
            b.writeByte(44);
            b.writeDecimalI32(asp);
            b.writeByte(44);
            b.writeDecimalI32(un);
            b.writeByte(44);
            b.writeDecimalI32(sl);
            b.writeByte(44);
            writeHexU32(b, vf);
            b.writeString(");\n" as u8*);
          }
        }
      }
    } }
    if (bi == 0 && fn.hasValMeta != 0) {
      for (let fp = 0; fp < fn.paramCount; fp += 1) {
        let pv = fn.paramValStart + fp;
        let ar = fn.getValAliasRegion(pv);
        let asp = fn.getValAddrSpace(pv) as i32;
        let un = fn.getValUniformity(pv) as i32;
        let sl = fn.getValSecLabel(pv) as i32;
        let vf = fn.getValFlags(pv);
        if (ar != 0 || asp != 0 || un != 0 || sl != 0 || vf != 0) {
          b.writeString("      pmeta " as u8*);
          writeValRef(b, pv);
          b.writeString(" (" as u8*);
          b.writeDecimalI32(ar);
          b.writeByte(44);
          b.writeDecimalI32(asp);
          b.writeByte(44);
          b.writeDecimalI32(un);
          b.writeByte(44);
          b.writeDecimalI32(sl);
          b.writeByte(44);
          writeHexU32(b, vf);
          b.writeString(");\n" as u8*);
        }
      }
    }

    unsafe { let term = fn.blkTermOp[bi];
    b.writeString("      " as u8*);
    if (term == TERM_JMP) {
      b.writeString("jmp bb" as u8*);
      b.writeDecimalI32(fn.blkSucc0[bi]);
      writeBlkArgs(b, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
      b.writeString(";\n" as u8*);
    } else if (term == TERM_BR) {
      b.writeString("br " as u8*);
      writeValRef(b, fn.blkCondVal[bi]);
      b.writeString(", bb" as u8*);
      b.writeDecimalI32(fn.blkSucc0[bi]);
      writeBlkArgs(b, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi]);
      b.writeString(", bb" as u8*);
      b.writeDecimalI32(fn.blkSucc1[bi]);
      writeBlkArgs(b, fn, fn.blkArg1Start[bi], fn.blkArg1Count[bi]);
      b.writeString(";\n" as u8*);
    } else if (term == TERM_SWITCH) {
      b.writeString("switch " as u8*);
      writeValRef(b, fn.blkCondVal[bi]);
      b.writeString(", bb" as u8*);
      b.writeDecimalI32(fn.blkSucc0[bi]);
      b.writeString(" [" as u8*);
      let ss = fn.blkSwitchStart[bi];
      let sc = fn.blkSwitchCount[bi];
      for (let ci = 0; ci < sc; ci += 1) {
        if (ci > 0) b.writeString(", " as u8*);
        writeHex64Fixed(b, fn.switchVals[ss + ci]);
        b.writeString(" => bb" as u8*);
        b.writeDecimalI32(fn.switchTargets[ss + ci]);
      }
      b.writeString("];\n" as u8*);
    } else if (term == TERM_RET) {
      b.writeString("ret" as u8*);
      if (fn.blkRetVal[bi] >= 0) {
        b.writeByte(32);
        writeValRef(b, fn.blkRetVal[bi]);
      }
      b.writeString(";\n" as u8*);
    } else if (term == TERM_YIELD) {
      b.writeString("yield" as u8*);
      if (fn.blkRetVal[bi] >= 0) {
        b.writeByte(32);
        writeValRef(b, fn.blkRetVal[bi]);
      }
      b.writeString(";\n" as u8*);
    } else if (term == TERM_UNREACHABLE) {
      b.writeString("unreachable;\n" as u8*);
    } else {
      b.writeString("none;\n" as u8*);
    } }
    b.writeString("    }\n" as u8*);
  }

  b.writeString("  }\n" as u8*);
}

export function printMir(mod: MirModule): ByteBuffer {
  let b = new ByteBuffer(1024);
  b.writeString("ir(mir) module {\n" as u8*);
  if (mod.dataLen > 0) {
    b.writeString("  data " as u8*);
    b.writeDecimalI32(mod.dataLen);
    b.writeString(";\n" as u8*);
  }

  for (let ti = MIR_PRIM_TYPE_COUNT; ti < mod.tyCount; ti += 1) {
    b.writeString("  type " as u8*);
    writeTypeRef(b, ti);
    b.writeString(" = " as u8*);
    unsafe { b.writeString(mirTypeKindName(mod.tyKind[ti])); }
    b.writeByte(32);
    unsafe { b.writeDecimalI32(mod.tyKind[ti]); }
    b.writeByte(32);
    unsafe { b.writeDecimalI32(mod.tyBits[ti]); }
    b.writeByte(32);
    unsafe { b.writeDecimalI32(mod.tyElem[ti]); }
    b.writeByte(32);
    unsafe { b.writeDecimalI32(mod.tyLenOrRank[ti]); }
    b.writeByte(32);
    unsafe { b.writeDecimalI32(mod.tyAddrSpace[ti]); }
    b.writeByte(32);
    unsafe { b.writeDecimalI32(mod.tyExtraStart[ti]); }
    b.writeString(" [" as u8*);
    unsafe { let es = mod.tyExtraStart[ti];
    let ec = mod.tyExtraCount[ti];
    for (let j = 0; j < ec; j += 1) {
      if (j > 0) b.writeString(", " as u8*);
      b.writeDecimalI32(mod.tyExtra[es + j]);
    } }
    b.writeString("];\n" as u8*);
  }

  for (let si = 0; si < mod.structCount; si += 1) {
    b.writeString("  struct @" as u8*);
    unsafe { writeEscapedBytes(b, mod.structNamePtr[si], mod.structNameLen[si]); }
    b.writeString(" size=" as u8*);
    unsafe { b.writeDecimalI32(mod.structSize[si]); }
    b.writeString(" align=" as u8*);
    unsafe { b.writeDecimalI32(mod.structAlign[si]); }
    b.writeString(" repr=" as u8*);
    unsafe { b.writeDecimalI32(mod.structRepr[si]); }
    b.writeString(" value=" as u8*);
    unsafe { b.writeDecimalI32(mod.structIsValue[si] as i32); }
    b.writeString(" managed=" as u8*);
    unsafe { b.writeDecimalI32(mod.structIsManaged[si] as i32); }
    b.writeString(" {\n" as u8*);
    unsafe { let fs = mod.structFieldStart[si];
    let fc = mod.structFieldCount[si];
    for (let j = 0; j < fc; j += 1) {
      let fi = fs + j;
      b.writeString("    field @" as u8*);
      writeEscapedBytes(b, mod.fieldNamePtr[fi], mod.fieldNameLen[fi]);
      b.writeString(" ty=" as u8*);
      writeTypeRef(b, mod.fieldTy[fi]);
      b.writeString(" off=" as u8*);
      b.writeDecimalI32(mod.fieldOffset[fi]);
      b.writeString(" size=" as u8*);
      b.writeDecimalI32(mod.fieldSize[fi]);
      b.writeString(";\n" as u8*);
    } }
    b.writeString("  }\n" as u8*);
  }

  for (let gi = 0; gi < mod.globalCount; gi += 1) {
    b.writeString("  global @" as u8*);
    unsafe { writeEscapedBytes(b, mod.globalNamePtr[gi], mod.globalNameLen[gi]); }
    b.writeString(" ty=" as u8*);
    unsafe { writeTypeRef(b, mod.globalTy[gi]); }
    b.writeString(" init=" as u8*);
    unsafe { b.writeDecimalI32(mod.globalInitKind[gi] as i32); }
    b.writeString(" bits=" as u8*);
    unsafe { writeHex64Fixed(b, mod.globalInitBits[gi]); }
    b.writeString(" space=" as u8*);
    unsafe { b.writeDecimalI32(mod.globalAddrSpace[gi] as i32); }
    b.writeString(" link=" as u8*);
    unsafe { b.writeDecimalI32(mod.globalLinkage[gi] as i32); }
    b.writeString(" const=" as u8*);
    unsafe { b.writeDecimalI32(mod.globalIsConst[gi] as i32); }
    b.writeString(";\n" as u8*);
  }

  for (let sti = 0; sti < mod.strCount; sti += 1) {
    b.writeString("  str #" as u8*);
    b.writeDecimalI32(sti);
    b.writeString(" off=" as u8*);
    unsafe { b.writeDecimalI32(mod.strOffset[sti]); }
    b.writeByte(32);
    unsafe { writeEscapedBytes(b, mod.strPtr[sti], mod.strLen[sti]); }
    b.writeString(";\n" as u8*);
  }

  for (let ci = 0; ci < mod.certCount; ci += 1) {
    b.writeString("  cert #" as u8*);
    b.writeDecimalI32(ci + 1);
    b.writeString(" kind=" as u8*);
    unsafe { b.writeDecimalI32(mod.certKind[ci] as i32); }
    b.writeString(" valid=" as u8*);
    unsafe { b.writeDecimalI32(mod.certValid[ci] as i32); }
    b.writeString(" loc=#" as u8*);
    unsafe { b.writeDecimalI32(mod.certLocId[ci]); }
    b.writeString(";\n" as u8*);
  }

  for (let li = 1; li < mod.locCount; li += 1) {
    b.writeString("  loc #" as u8*);
    b.writeDecimalI32(li);
    b.writeString(" file=" as u8*);
    unsafe { b.writeDecimalI32(mod.locFileId[li]); }
    b.writeString(" line=" as u8*);
    unsafe { b.writeDecimalI32(mod.locLine[li]); }
    b.writeString(" col=" as u8*);
    unsafe { b.writeDecimalI32(mod.locCol[li]); }
    b.writeString(" inlined=" as u8*);
    unsafe { b.writeDecimalI32(mod.locInlinedFrom[li]); }
    b.writeString(";\n" as u8*);
  }

  for (let fi = 0; fi < mod.fnCount; fi += 1) {
    printFunc(b, mod, mod.getFunc(fi));
  }

  b.writeString("}\n" as u8*);
  return b;
}
