// SPDX-License-Identifier: AGPL-3.0-or-later
// Lossless recursive-descent `ir(mir)` parser and structural equality checker.
// Zero generics; preserves every ID, float bit pattern, byte string, ValMeta,
// VerifyMeta, UncertMeta, LocEntry, Cert, and canonical SHA-256 identically.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "./mir";
import { MirBuilder } from "./mir-builder";
import {
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_DIALECT_OP,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FN_ADDR,
  MIR_OP_FNEG,
  MIR_OP_FREM,
  MIR_OP_FSUB,
  MIR_OP_GHOST_ASSERT,
  MIR_OP_GLOBAL_ADDR,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_VEC_OP,
  MIR_OP_XOR,
  mirOpName,
  TERM_NONE,
} from "./mir-types";

function cstrLen(p: u8*): i32 {
  let n = 0;
  while (p[n] != 0u8) n += 1;
  return n;
}

function opFromName(ptr: usize, len: i32): i32 {
  // Check exact match against canonical opcode mnemonics
  for (let op = 0; op <= MIR_OP_DIALECT_OP; op += 1) {
    let nm = mirOpName(op);
    if (op != MIR_OP_NOP || (len == 3 && bytesSliceEqual(ptr, len, "nop" as usize, 3))) {
      let nl = cstrLen(nm);
      if (nl == len && bytesSliceEqual(ptr, len, nm as usize, nl)) {
        // Avoid returning NOP for unknown strings whose default name is "nop"
        if (op == MIR_OP_NOP) return MIR_OP_NOP;
        return op;
      }
    }
  }
  return -1;
}

function hexNibVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return 10 + (c - 97);
  if (c >= 65 && c <= 70) return 10 + (c - 65);
  return -1;
}

class MirParser {
  data: u8*;
  len: i32;
  pos: i32;
  errOut: ByteBuffer?;
  errCount: i32;

  constructor(ptr: usize, len: i32, errOut: ByteBuffer?) {
    this.data = ptr as u8*;
    this.len = len;
    this.pos = 0;
    this.errOut = errOut;
    this.errCount = 0;
  }

  fail(msg: u8*): void {
    this.errCount += 1;
    let b = new ByteBuffer(128);
    b.writeString("mir-parse @" as u8*);
    b.writeDecimalI32(this.pos);
    b.writeString(": " as u8*);
    b.writeString(msg);
    if (this.errOut != null) {
      let eo = this.errOut;
      eo.writeBytes(b.data, b.len);
      eo.writeByte(10);
    }
  }

  skipWs(): void {
    while (this.pos < this.len) {
      let c = this.data[this.pos] as i32;
      if (c == 32 || c == 9 || c == 10 || c == 13) {
        this.pos += 1;
      } else if (c == 47 && this.pos + 1 < this.len && (this.data[this.pos + 1] as i32) == 47) {
        while (this.pos < this.len && (this.data[this.pos] as i32) != 10) this.pos += 1;
      } else {
        break;
      }
    }
  }

  peekByte(): i32 {
    this.skipWs();
    if (this.pos >= this.len) return -1;
    return this.data[this.pos] as i32;
  }

  matchLit(lit: u8*): bool {
    this.skipWs();
    let ll = cstrLen(lit);
    if (this.pos + ll > this.len) return false;
    if (bytesSliceEqual((this.data as usize) + (this.pos as usize), ll, lit as usize, ll)) {
      this.pos += ll;
      return true;
    }
    return false;
  }

  expectLit(lit: u8*): bool {
    if (!this.matchLit(lit)) {
      this.fail("unexpected token" as u8*);
      return false;
    }
    return true;
  }

  parseIdentLen(): i32 {
    this.skipWs();
    let start = this.pos;
    while (this.pos < this.len) {
      let c = this.data[this.pos] as i32;
      let ok = (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95 || c == 46;
      if (!ok) break;
      this.pos += 1;
    }
    return this.pos - start;
  }

  parseI32(): i32 {
    this.skipWs();
    let neg = false;
    if (this.pos < this.len && (this.data[this.pos] as i32) == 45) {
      neg = true;
      this.pos += 1;
    }
    if (this.pos + 1 < this.len && (this.data[this.pos] as i32) == 48 && (this.data[this.pos + 1] as i32) == 120) {
      this.pos += 2;
      let v: u32 = 0 as u32;
      while (this.pos < this.len) {
        let d = hexNibVal(this.data[this.pos] as i32);
        if (d < 0) break;
        v = (v << (4 as u32)) | (d as u32);
        this.pos += 1;
      }
      return (v as i32) if !neg else -(v as i32);
    }
    let val = 0;
    while (this.pos < this.len) {
      let c = this.data[this.pos] as i32;
      if (c < 48 || c > 57) break;
      val = val * 10 + (c - 48);
      this.pos += 1;
    }
    return -val if neg else val;
  }

  parseHex64(): i64 {
    this.skipWs();
    if (!this.matchLit("0x" as u8*)) {
      return this.parseI32() as i64;
    }
    let v: u64 = 0 as u64;
    while (this.pos < this.len) {
      let d = hexNibVal(this.data[this.pos] as i32);
      if (d < 0) break;
      v = (v << (4 as u64)) | (d as u64);
      this.pos += 1;
    }
    return v as i64;
  }

  parseEscapedString(): String {
    this.skipWs();
    if (!this.matchLit("\"" as u8*)) {
      this.fail("expected quoted string" as u8*);
      return "";
    }
    let b = new ByteBuffer(64);
    while (this.pos < this.len) {
      let c = this.data[this.pos] as i32;
      this.pos += 1;
      if (c == 34) break;
      if (c == 92 && this.pos < this.len) {
        let e = this.data[this.pos] as i32;
        this.pos += 1;
        if (e == 110) b.writeByte(10);
        else if (e == 114) b.writeByte(13);
        else if (e == 116) b.writeByte(9);
        else if (e == 120 && this.pos + 1 < this.len) {
          let h0 = hexNibVal(this.data[this.pos] as i32);
          let h1 = hexNibVal(this.data[this.pos + 1] as i32);
          this.pos += 2;
          b.writeByte(((h0 << 4) | h1) & 0xff);
        } else {
          b.writeByte(e);
        }
      } else {
        b.writeByte(c);
      }
    }
    return b.toView();
  }

  parseTypeRef(): i32 {
    this.expectLit("%t" as u8*);
    return this.parseI32();
  }

  parseValRef(): i32 {
    this.expectLit("%v" as u8*);
    return this.parseI32();
  }

  parseBlockRef(): i32 {
    this.expectLit("bb" as u8*);
    return this.parseI32();
  }

  parseArgList(fn: MirFunc, outStart: i32*): i32 {
    this.expectLit("(" as u8*);
    let start = fn.argCount;
    let count = 0;
    while (this.peekByte() != 41 && this.pos < this.len) {
      if (count > 0) this.expectLit("," as u8*);
      let v = this.parseValRef();
      fn.pushArg(v);
      count += 1;
    }
    this.expectLit(")" as u8*);
    outStart[0] = start;
    return count;
  }

  parseFunc(mod: MirModule): void {
    this.expectLit("@" as u8*);
    let nameSv = this.parseEscapedString();
    this.expectLit("sig=" as u8*);
    let sigTy = this.parseTypeRef();
    this.expectLit("ret=" as u8*);
    let retTy = this.parseTypeRef();
    this.expectLit("link=" as u8*);
    let link = this.parseI32();
    this.expectLit("cc=" as u8*);
    let cc = this.parseI32();
    this.expectLit("eff=" as u8*);
    let eff = this.parseI32();
    this.expectLit("root=" as u8*);
    let rootReg = this.parseI32();
    this.expectLit("pstart=" as u8*);
    let pstart = this.parseI32();
    this.expectLit("params=[" as u8*);
    let pTypes = alloc(64 * 4) as i32*;
    let pCap = 64;
    let pCount = 0;
    while (this.peekByte() != 93 && this.pos < this.len) {
      if (pCount > 0) this.expectLit("," as u8*);
      let pt = this.parseTypeRef();
      if (pCount >= pCap) {
        let nc = pCap * 2;
        let np = alloc((nc as usize) * 4) as i32*;
        for (let k = 0; k < pCount; k += 1) np[k] = pTypes[k];
        pTypes = np;
        pCap = nc;
      }
      pTypes[pCount] = pt;
      pCount += 1;
    }
    this.expectLit("]" as u8*);
    this.expectLit("sha256=" as u8*);
    let sha = this.parseEscapedString();
    let wgX = 0;
    let wgY = 0;
    let wgZ = 0;
    if (this.matchLit("wg=" as u8*)) {
      wgX = this.parseI32();
      this.expectLit("," as u8*);
      wgY = this.parseI32();
      this.expectLit("," as u8*);
      wgZ = this.parseI32();
    }
    let impModSv: String = "";
    let impSymSv: String = "";
    if (this.matchLit("impmod=" as u8*)) {
      impModSv = this.parseEscapedString();
      this.expectLit("impsym=" as u8*);
      impSymSv = this.parseEscapedString();
    }
    this.expectLit("{" as u8*);

    let fn = new MirFunc(0, nameSv.data as usize, nameSv.len as i32, sigTy, retTy, link, cc, eff);
    fn.rootRegion = rootReg;
    fn.paramValStart = pstart;
    fn.canonicalSha256 = sha;
    fn.wgSizeX = wgX;
    fn.wgSizeY = wgY;
    fn.wgSizeZ = wgZ;
    if (impModSv.len > 0) {
      fn.impModPtr = impModSv.data as usize;
      fn.impModLen = impModSv.len as i32;
    }
    if (impSymSv.len > 0) {
      fn.impSymPtr = impSymSv.data as usize;
      fn.impSymLen = impSymSv.len as i32;
    }
    mod.addFunc(fn);

    let bld = new MirBuilder(mod, fn);
    // Pre-allocate function params so IDs match 0..pCount-1.
    for (let p = 0; p < pCount; p += 1) {
      bld.addFuncParam(pTypes[p]);
    }

    // Parse regions first.
    while (this.matchLit("region" as u8*)) {
      this.expectLit("#" as u8*);
      let _rid = this.parseI32();
      let _kLen = this.parseIdentLen();
      this.expectLit("kind=" as u8*);
      let rkind = this.parseI32();
      this.expectLit("parent=" as u8*);
      let rpar = this.parseI32();
      this.expectLit("eff=" as u8*);
      let reff = this.parseI32();
      this.expectLit("unif=" as u8*);
      let run = this.parseI32();
      this.expectLit("meta=" as u8*);
      let rmeta = this.parseI32();
      this.expectLit("dialect=" as u8*);
      let rdial = this.parseI32();
      this.expectLit(";" as u8*);
      let nid = bld.addRegion(rkind, rpar, reff, run, rdial);
      fn.regMetaIdx[nid] = rmeta;
      if (rootReg >= 0 && nid == rootReg) fn.rootRegion = rootReg;
      if (_rid < 0 || _kLen < 0) return;
    }

    // Parse blocks and instructions.
    let tmpStart = alloc(4) as i32*;
    while (this.matchLit("bb" as u8*)) {
      let bid = this.parseI32();
      this.expectLit("region=" as u8*);
      let regId = this.parseI32();
      let newBid = bld.addBlock(regId);
      if (newBid != bid) {
        this.fail("block ID sequence mismatch" as u8*);
      }
      this.expectLit("(" as u8*);
      while (this.peekByte() != 41 && this.pos < this.len) {
        if (fn.blkParamCount[newBid] > 0) this.expectLit("," as u8*);
        let pv = this.parseValRef();
        this.expectLit(":" as u8*);
        let pt = this.parseTypeRef();
        bld.addBlockParamAt(newBid, pv, pt);
      }
      this.expectLit(")" as u8*);
      this.expectLit("{" as u8*);

      while (this.peekByte() != 125 && this.pos < this.len) {
        if (this.matchLit("jmp" as u8*)) {
          let tgt = this.parseBlockRef();
          let ac = this.parseArgList(fn, tmpStart);
          this.expectLit(";" as u8*);
          bld.setTermJmp(newBid, tgt, tmpStart[0], ac);
        } else if (this.matchLit("br" as u8*)) {
          let cv = this.parseValRef();
          this.expectLit("," as u8*);
          let tBlk = this.parseBlockRef();
          let tCnt = this.parseArgList(fn, tmpStart);
          let tStart = tmpStart[0];
          this.expectLit("," as u8*);
          let eBlk = this.parseBlockRef();
          let eCnt = this.parseArgList(fn, tmpStart);
          let eStart = tmpStart[0];
          this.expectLit(";" as u8*);
          bld.setTermBr(newBid, cv, tBlk, tStart, tCnt, eBlk, eStart, eCnt);
        } else if (this.matchLit("switch" as u8*)) {
          let cv = this.parseValRef();
          this.expectLit("," as u8*);
          let defBlk = this.parseBlockRef();
          this.expectLit("[" as u8*);
          let swStart = fn.switchCount;
          let swCnt = 0;
          while (this.peekByte() != 93 && this.pos < this.len) {
            if (swCnt > 0) this.expectLit("," as u8*);
            let caseVal = this.parseHex64();
            this.expectLit("=>" as u8*);
            let tgtBlk = this.parseBlockRef();
            fn.pushSwitchCase(caseVal, tgtBlk);
            swCnt += 1;
          }
          this.expectLit("]" as u8*);
          this.expectLit(";" as u8*);
          bld.setTermSwitch(newBid, cv, defBlk, swStart, swCnt);
        } else if (this.matchLit("ret" as u8*)) {
          let rv = -1;
          if (this.peekByte() != 59) rv = this.parseValRef();
          this.expectLit(";" as u8*);
          bld.setTermRet(newBid, rv);
        } else if (this.matchLit("yield" as u8*)) {
          let yv = -1;
          if (this.peekByte() != 59) yv = this.parseValRef();
          this.expectLit(";" as u8*);
          bld.setTermYield(newBid, yv);
        } else if (this.matchLit("unreachable" as u8*)) {
          this.expectLit(";" as u8*);
          bld.setTermUnreachable(newBid);
        } else if (this.matchLit("none" as u8*)) {
          this.expectLit(";" as u8*);
          fn.blkTermOp[newBid] = TERM_NONE;
        } else if (this.matchLit("pmeta" as u8*)) {
          let pv = this.parseValRef();
          this.expectLit("(" as u8*);
          let ar = this.parseI32();
          this.expectLit("," as u8*);
          let asp = this.parseI32();
          this.expectLit("," as u8*);
          let un = this.parseI32();
          this.expectLit("," as u8*);
          let sl = this.parseI32();
          this.expectLit("," as u8*);
          let vf = this.parseI32();
          this.expectLit(")" as u8*);
          this.expectLit(";" as u8*);
          bld.setValMeta(pv, ar, asp, un, sl, vf);
        } else {
          let expectedDst = -1;
          if (this.matchLit("void" as u8*)) {
            expectedDst = -1;
          } else {
            expectedDst = this.parseValRef();
          }
          this.expectLit(":" as u8*);
          let ty = this.parseTypeRef();
          this.expectLit("=" as u8*);
          this.skipWs();
          let opStart = (this.data as usize) + (this.pos as usize);
          let opLen = this.parseIdentLen();
          let op = opFromName(opStart, opLen);
          if (op < 0) {
            this.fail("unknown MIR opcode" as u8*);
            return;
          }
          this.expectLit("flags=" as u8*);
          let flags = this.parseI32();
          this.expectLit("extra=" as u8*);
          let extra = this.parseI32();
          this.expectLit("imm=" as u8*);
          let imm = this.parseHex64();
          this.expectLit("loc=#" as u8*);
          let locId = this.parseI32();
          let ac = this.parseArgList(fn, tmpStart);
          let dst = bld.emitInstRawAt(expectedDst, op, ty, flags, extra, imm, locId, tmpStart[0], ac);
          while (this.peekByte() != 59 && this.pos < this.len) {
            if (this.matchLit("m(" as u8*)) {
              let ar = this.parseI32();
              this.expectLit("," as u8*);
              let asp = this.parseI32();
              this.expectLit("," as u8*);
              let un = this.parseI32();
              this.expectLit("," as u8*);
              let sl = this.parseI32();
              this.expectLit("," as u8*);
              let vf = this.parseI32();
              this.expectLit(")" as u8*);
              if (dst >= 0) bld.setValMeta(dst, ar, asp, un, sl, vf);
            } else if (this.matchLit("vm(" as u8*)) {
              let u0 = this.parseI32();
              this.expectLit("," as u8*);
              let u1 = this.parseI32();
              this.expectLit("," as u8*);
              let u2 = this.parseI32();
              this.expectLit("," as u8*);
              let u3 = this.parseI32();
              this.expectLit("," as u8*);
              let u4 = this.parseI32();
              this.expectLit("," as u8*);
              let u5 = this.parseI32();
              this.expectLit(")" as u8*);
              if (dst >= 0) {
                fn.ensureVerifyMeta();
                fn.vmUnitDimId[dst] = u0;
                fn.vmIntervalId[dst] = u1;
                fn.vmZonoId[dst] = u2;
                fn.vmDistId[dst] = u3;
                fn.vmCertId[dst] = u4;
                fn.vmGhostPredId[dst] = u5;
              }
            } else if (this.matchLit("um(" as u8*)) {
              let dk = this.parseI32();
              this.expectLit("," as u8*);
              let lo = this.parseHex64();
              this.expectLit("," as u8*);
              let hi = this.parseHex64();
              this.expectLit(")" as u8*);
              if (dst >= 0) {
                fn.ensureUncertMeta();
                fn.umDistKind[dst] = dk as u8;
                fn.umLoBits[dst] = lo;
                fn.umHiBits[dst] = hi;
              }
            } else {
              this.fail("unexpected instruction annotation" as u8*);
              break;
            }
          }
          this.expectLit(";" as u8*);
        }
      }
      this.expectLit("}" as u8*);
    }
    this.expectLit("}" as u8*);
  }

  parseModule(): MirModule? {
    if (!this.expectLit("ir(mir)" as u8*)) return null;
    if (!this.expectLit("module" as u8*)) return null;
    if (!this.expectLit("{" as u8*)) return null;
    let mod = new MirModule();

    while (this.peekByte() != 125 && this.pos < this.len && this.errCount == 0) {
      if (this.matchLit("type" as u8*)) {
        let _tid = this.parseTypeRef();
        this.expectLit("=" as u8*);
        let _klen = this.parseIdentLen();
        let kind = this.parseI32();
        let bits = this.parseI32();
        let elem = this.parseI32();
        let lor = this.parseI32();
        let asp = this.parseI32();
        let es = this.parseI32();
        this.expectLit("[" as u8*);
        let ec = 0;
        let firstEs = mod.tyExtraUsed;
        while (this.peekByte() != 93 && this.pos < this.len) {
          if (ec > 0) this.expectLit("," as u8*);
          let ev = this.parseI32();
          mod.pushTypeExtra(ev);
          ec += 1;
        }
        this.expectLit("]" as u8*);
        this.expectLit(";" as u8*);
        let useEs = firstEs if ec > 0 else es;
        let actualTid = mod.addRawTypeExact(kind, bits, elem, lor, asp, useEs, ec);
        if (actualTid != _tid || _klen < 0) {
          this.fail("type ID mismatch" as u8*);
        }
      } else if (this.matchLit("struct" as u8*)) {
        this.expectLit("@" as u8*);
        let nm = this.parseEscapedString();
        this.expectLit("size=" as u8*);
        let sz = this.parseI32();
        this.expectLit("align=" as u8*);
        let al = this.parseI32();
        this.expectLit("repr=" as u8*);
        let rp = this.parseI32();
        this.expectLit("value=" as u8*);
        let isv = this.parseI32();
        let ism = 0;
        if (this.matchLit("managed=" as u8*)) ism = this.parseI32();
        this.expectLit("{" as u8*);
        let sid = mod.addStruct(nm.data as usize, nm.len as i32, sz, al, rp, isv);
        mod.structIsManaged[sid] = (1 if ism != 0 else 0) as u8;
        while (this.matchLit("field" as u8*)) {
          this.expectLit("@" as u8*);
          let fnm = this.parseEscapedString();
          this.expectLit("ty=" as u8*);
          let fty = this.parseTypeRef();
          this.expectLit("off=" as u8*);
          let foff = this.parseI32();
          this.expectLit("size=" as u8*);
          let fsz = this.parseI32();
          this.expectLit(";" as u8*);
          mod.addStructField(sid, fnm.data as usize, fnm.len as i32, fty, foff, fsz);
        }
        this.expectLit("}" as u8*);
      } else if (this.matchLit("global" as u8*)) {
        this.expectLit("@" as u8*);
        let gnm = this.parseEscapedString();
        this.expectLit("ty=" as u8*);
        let gty = this.parseTypeRef();
        this.expectLit("init=" as u8*);
        let ginit = this.parseI32();
        this.expectLit("bits=" as u8*);
        let gbits = this.parseHex64();
        this.expectLit("space=" as u8*);
        let gsp = this.parseI32();
        this.expectLit("link=" as u8*);
        let glink = this.parseI32();
        this.expectLit("const=" as u8*);
        let gconst = this.parseI32();
        this.expectLit(";" as u8*);
        mod.addGlobal(gnm.data as usize, gnm.len as i32, gty, ginit, gbits, gsp, glink, gconst);
      } else if (this.matchLit("data" as u8*)) {
        mod.dataLen = this.parseI32();
        this.expectLit(";" as u8*);
      } else if (this.matchLit("str" as u8*)) {
        this.expectLit("#" as u8*);
        let _sid = this.parseI32();
        let soff = 0;
        if (this.matchLit("off=" as u8*)) soff = this.parseI32();
        let sv = this.parseEscapedString();
        this.expectLit(";" as u8*);
        let actual = mod.addStringWithOffset(sv.data as usize, sv.len as i32, soff);
        if (actual != _sid) this.fail("string ID mismatch" as u8*);
      } else if (this.matchLit("cert" as u8*)) {
        this.expectLit("#" as u8*);
        let _cid = this.parseI32();
        this.expectLit("kind=" as u8*);
        let ck = this.parseI32();
        this.expectLit("valid=" as u8*);
        let cv = this.parseI32();
        this.expectLit("loc=#" as u8*);
        let cloc = this.parseI32();
        this.expectLit(";" as u8*);
        let actual = mod.addCert(ck, cv, cloc);
        if (actual != _cid) this.fail("cert ID mismatch" as u8*);
      } else if (this.matchLit("loc" as u8*)) {
        this.expectLit("#" as u8*);
        let _lid = this.parseI32();
        this.expectLit("file=" as u8*);
        let lf = this.parseI32();
        this.expectLit("line=" as u8*);
        let ll = this.parseI32();
        this.expectLit("col=" as u8*);
        let lc = this.parseI32();
        this.expectLit("inlined=" as u8*);
        let li = this.parseI32();
        this.expectLit(";" as u8*);
        let actual = mod.addLoc(lf, ll, lc, li);
        if (actual != _lid) this.fail("loc ID mismatch" as u8*);
      } else if (this.matchLit("fn" as u8*)) {
        this.parseFunc(mod);
      } else {
        this.fail("unexpected top-level MIR item" as u8*);
        break;
      }
    }
    this.expectLit("}" as u8*);
    if (this.errCount > 0) return null;
    return mod;
  }
}

export function parseMir(srcPtr: usize, srcLen: i32, errOut: ByteBuffer?): MirModule? {
  let p = new MirParser(srcPtr, srcLen, errOut);
  return p.parseModule();
}

function eqErr(errOut: ByteBuffer?, msg: u8*): bool {
  if (errOut != null) {
    let eo = errOut;
    eo.writeString("mir-eq mismatch: " as u8*);
    eo.writeString(msg);
    eo.writeByte(10);
  }
  return false;
}

export function mirStructuralEqual(a: MirModule, b: MirModule, errOut: ByteBuffer?): bool {
  if (a.tyCount != b.tyCount) return eqErr(errOut, "tyCount" as u8*);
  for (let i = 0; i < a.tyCount; i += 1) {
    if (!a.typeEquals(i, i) || a.tyKind[i] != b.tyKind[i] || a.tyBits[i] != b.tyBits[i] || a.tyElem[i] != b.tyElem[i] || a.tyLenOrRank[i] != b.tyLenOrRank[i] || a.tyAddrSpace[i] != b.tyAddrSpace[i] || a.tyExtraCount[i] != b.tyExtraCount[i]) {
      return eqErr(errOut, "type entry" as u8*);
    }
    let ec = a.tyExtraCount[i];
    if (ec == 0) {
      if (a.tyExtraStart[i] != b.tyExtraStart[i]) return eqErr(errOut, "type extraStart" as u8*);
    } else {
      for (let j = 0; j < ec; j += 1) {
        if (a.tyExtra[a.tyExtraStart[i] + j] != b.tyExtra[b.tyExtraStart[i] + j]) return eqErr(errOut, "type extra" as u8*);
      }
    }
  }
  if (a.structCount != b.structCount) return eqErr(errOut, "structCount" as u8*);
  for (let i = 0; i < a.structCount; i += 1) {
    if (a.structNameLen[i] != b.structNameLen[i] || !bytesSliceEqual(a.structNamePtr[i], a.structNameLen[i], b.structNamePtr[i], b.structNameLen[i])) {
      return eqErr(errOut, "struct name" as u8*);
    }
    if (a.structSize[i] != b.structSize[i] || a.structAlign[i] != b.structAlign[i] || a.structRepr[i] != b.structRepr[i] || a.structIsValue[i] != b.structIsValue[i] || a.structIsManaged[i] != b.structIsManaged[i] || a.structFieldCount[i] != b.structFieldCount[i]) {
      return eqErr(errOut, "struct metadata" as u8*);
    }
    for (let j = 0; j < a.structFieldCount[i]; j += 1) {
      let fa = a.structFieldStart[i] + j;
      let fb = b.structFieldStart[i] + j;
      if (a.fieldNameLen[fa] != b.fieldNameLen[fb] || !bytesSliceEqual(a.fieldNamePtr[fa], a.fieldNameLen[fa], b.fieldNamePtr[fb], b.fieldNameLen[fb])) {
        return eqErr(errOut, "field name" as u8*);
      }
      if (a.fieldTy[fa] != b.fieldTy[fb] || a.fieldOffset[fa] != b.fieldOffset[fb] || a.fieldSize[fa] != b.fieldSize[fb]) {
        return eqErr(errOut, "field metadata" as u8*);
      }
    }
  }
  if (a.globalCount != b.globalCount) return eqErr(errOut, "globalCount" as u8*);
  for (let i = 0; i < a.globalCount; i += 1) {
    if (a.globalNameLen[i] != b.globalNameLen[i] || !bytesSliceEqual(a.globalNamePtr[i], a.globalNameLen[i], b.globalNamePtr[i], b.globalNameLen[i])) {
      return eqErr(errOut, "global name" as u8*);
    }
    if (a.globalTy[i] != b.globalTy[i] || a.globalInitKind[i] != b.globalInitKind[i] || a.globalInitBits[i] != b.globalInitBits[i] || a.globalAddrSpace[i] != b.globalAddrSpace[i] || a.globalLinkage[i] != b.globalLinkage[i] || a.globalIsConst[i] != b.globalIsConst[i]) {
      return eqErr(errOut, "global metadata" as u8*);
    }
  }
  if (a.dataLen != b.dataLen) return eqErr(errOut, "dataLen" as u8*);
  if (a.strCount != b.strCount) return eqErr(errOut, "strCount" as u8*);
  for (let i = 0; i < a.strCount; i += 1) {
    if (a.strOffset[i] != b.strOffset[i] || a.strLen[i] != b.strLen[i] || !bytesSliceEqual(a.strPtr[i], a.strLen[i], b.strPtr[i], b.strLen[i])) {
      return eqErr(errOut, "string bytes" as u8*);
    }
  }
  if (a.certCount != b.certCount) return eqErr(errOut, "certCount" as u8*);
  for (let i = 0; i < a.certCount; i += 1) {
    if (a.certKind[i] != b.certKind[i] || a.certValid[i] != b.certValid[i] || a.certLocId[i] != b.certLocId[i]) {
      return eqErr(errOut, "cert entry" as u8*);
    }
  }
  if (a.locCount != b.locCount) return eqErr(errOut, "locCount" as u8*);
  for (let i = 0; i < a.locCount; i += 1) {
    if (a.locFileId[i] != b.locFileId[i] || a.locLine[i] != b.locLine[i] || a.locCol[i] != b.locCol[i] || a.locInlinedFrom[i] != b.locInlinedFrom[i]) {
      return eqErr(errOut, "loc entry" as u8*);
    }
  }
  if (a.fnCount != b.fnCount) return eqErr(errOut, "fnCount" as u8*);
  for (let fi = 0; fi < a.fnCount; fi += 1) {
    let fa = a.getFunc(fi);
    let fb = b.getFunc(fi);
    if (fa.nameLen != fb.nameLen || !bytesSliceEqual(fa.namePtr, fa.nameLen, fb.namePtr, fb.nameLen)) return eqErr(errOut, "fn name" as u8*);
    if (fa.sigTy != fb.sigTy || fa.retTy != fb.retTy || fa.linkage != fb.linkage || fa.cc != fb.cc || fa.effectMask != fb.effectMask || fa.rootRegion != fb.rootRegion || fa.paramCount != fb.paramCount) {
      return eqErr(errOut, "fn header" as u8*);
    }
    if (fa.canonicalSha256 != fb.canonicalSha256) return eqErr(errOut, "fn sha256" as u8*);
    if (fa.wgSizeX != fb.wgSizeX || fa.wgSizeY != fb.wgSizeY || fa.wgSizeZ != fb.wgSizeZ) return eqErr(errOut, "fn wgSize" as u8*);
    if (fa.impModLen != fb.impModLen || (fa.impModLen > 0 && !bytesSliceEqual(fa.impModPtr, fa.impModLen, fb.impModPtr, fb.impModLen))) return eqErr(errOut, "fn impMod" as u8*);
    if (fa.impSymLen != fb.impSymLen || (fa.impSymLen > 0 && !bytesSliceEqual(fa.impSymPtr, fa.impSymLen, fb.impSymPtr, fb.impSymLen))) return eqErr(errOut, "fn impSym" as u8*);
    if (fa.regCount != fb.regCount) return eqErr(errOut, "regCount" as u8*);
    for (let r = 0; r < fa.regCount; r += 1) {
      if (fa.regKind[r] != fb.regKind[r] || fa.regParent[r] != fb.regParent[r] || fa.regEffectMask[r] != fb.regEffectMask[r] || fa.regUniformity[r] != fb.regUniformity[r] || fa.regMetaIdx[r] != fb.regMetaIdx[r] || fa.regDialectId[r] != fb.regDialectId[r]) {
        return eqErr(errOut, "region entry" as u8*);
      }
    }
    if (fa.blkCount != fb.blkCount) return eqErr(errOut, "blkCount" as u8*);
    for (let bi = 0; bi < fa.blkCount; bi += 1) {
      if (fa.blkRegionId[bi] != fb.blkRegionId[bi] || fa.blkParamCount[bi] != fb.blkParamCount[bi] || fa.blkInstCount[bi] != fb.blkInstCount[bi]) {
        return eqErr(errOut, "block header" as u8*);
      }
      for (let pi = 0; pi < fa.blkParamCount[bi]; pi += 1) {
        let pva = fa.argPool[fa.blkParamStart[bi] + pi];
        let pvb = fb.argPool[fb.blkParamStart[bi] + pi];
        if (pva != pvb || fa.valTy[pva] != fb.valTy[pvb]) return eqErr(errOut, "block param" as u8*);
      }
      let ia = fa.blkFirstInst[bi];
      let ib = fb.blkFirstInst[bi];
      while (ia >= 0 && ib >= 0) {
        if (fa.instOp[ia] != fb.instOp[ib] || fa.instFlags[ia] != fb.instFlags[ib] || fa.instTy[ia] != fb.instTy[ib] || fa.instDstVal[ia] != fb.instDstVal[ib] || fa.instExtra[ia] != fb.instExtra[ib] || fa.getInstLocId(ia) != fb.getInstLocId(ib) || fa.instImm64[ia] != fb.instImm64[ib] || fa.instArgCount[ia] != fb.instArgCount[ib]) {
          return eqErr(errOut, "inst entry" as u8*);
        }
        let ac = fa.instArgCount[ia] as i32;
        for (let ai = 0; ai < ac; ai += 1) {
          if (fa.argPool[fa.instArgStart[ia] + ai] != fb.argPool[fb.instArgStart[ib] + ai]) return eqErr(errOut, "inst arg" as u8*);
        }
        ia = fa.instNext[ia];
        ib = fb.instNext[ib];
      }
      if (ia >= 0 || ib >= 0) return eqErr(errOut, "inst list length" as u8*);
      if (fa.blkTermOp[bi] != fb.blkTermOp[bi] || fa.blkCondVal[bi] != fb.blkCondVal[bi] || fa.blkRetVal[bi] != fb.blkRetVal[bi] || fa.blkSucc0[bi] != fb.blkSucc0[bi] || fa.blkSucc1[bi] != fb.blkSucc1[bi] || fa.blkArg0Count[bi] != fb.blkArg0Count[bi] || fa.blkArg1Count[bi] != fb.blkArg1Count[bi] || fa.blkSwitchCount[bi] != fb.blkSwitchCount[bi]) {
        return eqErr(errOut, "block terminator" as u8*);
      }
      for (let i = 0; i < fa.blkArg0Count[bi]; i += 1) {
        if (fa.argPool[fa.blkArg0Start[bi] + i] != fb.argPool[fb.blkArg0Start[bi] + i]) return eqErr(errOut, "term arg0" as u8*);
      }
      for (let i = 0; i < fa.blkArg1Count[bi]; i += 1) {
        if (fa.argPool[fa.blkArg1Start[bi] + i] != fb.argPool[fb.blkArg1Start[bi] + i]) return eqErr(errOut, "term arg1" as u8*);
      }
      for (let i = 0; i < fa.blkSwitchCount[bi]; i += 1) {
        if (fa.switchVals[fa.blkSwitchStart[bi] + i] != fb.switchVals[fb.blkSwitchStart[bi] + i] || fa.switchTargets[fa.blkSwitchStart[bi] + i] != fb.switchTargets[fb.blkSwitchStart[bi] + i]) {
          return eqErr(errOut, "switch case" as u8*);
        }
      }
    }
    // Compare ValMeta only for live values (params + block params + dsts of linked instructions)
    // so unlinked dead gap ValIds left by DCE/SCCP/GVN don't cause false mismatches.
    for (let p = 0; p < fa.paramCount; p += 1) {
      let v = fa.paramValStart + p;
      if (fa.valTy[v] != fb.valTy[v] || fa.getValAliasRegion(v) != fb.getValAliasRegion(v) || fa.getValAddrSpace(v) != fb.getValAddrSpace(v) || fa.getValUniformity(v) != fb.getValUniformity(v) || fa.getValSecLabel(v) != fb.getValSecLabel(v) || fa.getValFlags(v) != fb.getValFlags(v)) {
        return eqErr(errOut, "param val meta" as u8*);
      }
    }
    for (let bi = 0; bi < fa.blkCount; bi += 1) {
      for (let pi = 0; pi < fa.blkParamCount[bi]; pi += 1) {
        let v = fa.argPool[fa.blkParamStart[bi] + pi];
        if (fa.valTy[v] != fb.valTy[v] || fa.getValAliasRegion(v) != fb.getValAliasRegion(v) || fa.getValAddrSpace(v) != fb.getValAddrSpace(v) || fa.getValUniformity(v) != fb.getValUniformity(v) || fa.getValSecLabel(v) != fb.getValSecLabel(v) || fa.getValFlags(v) != fb.getValFlags(v)) {
          return eqErr(errOut, "block param val meta" as u8*);
        }
      }
      let ii = fa.blkFirstInst[bi];
      while (ii >= 0) {
        let v = fa.instDstVal[ii];
        if (v >= 0) {
          if (fa.valTy[v] != fb.valTy[v] || fa.getValAliasRegion(v) != fb.getValAliasRegion(v) || fa.getValAddrSpace(v) != fb.getValAddrSpace(v) || fa.getValUniformity(v) != fb.getValUniformity(v) || fa.getValSecLabel(v) != fb.getValSecLabel(v) || fa.getValFlags(v) != fb.getValFlags(v)) {
            return eqErr(errOut, "inst val meta" as u8*);
          }
        }
        ii = fa.instNext[ii];
      }
    }
  }
  return true;
}
