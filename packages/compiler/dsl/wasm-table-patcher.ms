// SPDX-License-Identifier: AGPL-3.0-or-later
// WebAssembly Binary Data-Section & Custom-Section Patcher for Static GLR Tables (`TBLB`)
import { alloc } from "../stage0/arena";
import { Buf, bufByte, bufBytes, bufLen, bufNew } from "../src/buf";

function readUleb(p: ptr<u8>, pos: i32, limit: i32, nextOut: ptr<i32>): i32 {
  let result: i32 = 0;
  let shift: i32 = 0;
  let cur: i32 = pos;
  while (cur < limit) {
    let b: i32 = p[cur] as i32;
    cur += 1;
    result = result | ((b & 127) << shift);
    if ((b & 128) == 0) {
      nextOut[0] = cur;
      return result;
    }
    shift += 7;
    if (shift > 35) return -1;
  }
  return -1;
}

function bufWriteUleb(outBuf: usize, val: i32): void {
  let v: i32 = val;
  let cont: bool = true;
  while (cont) {
    let b: i32 = v & 127;
    v = (v >> 7) & 33554431;
    if (v != 0) b = b | 128;
    else cont = false;
    bufByte(outBuf, b);
  }
}

function bufWriteSleb(outBuf: usize, val: i32): void {
  let v: i32 = val;
  let more: bool = true;
  while (more) {
    let b: i32 = v & 127;
    v = v >> 7;
    let sign: i32 = b & 64;
    if ((v == 0 && sign == 0) || (v == -1 && sign != 0)) {
      more = false;
    } else {
      b = b | 128;
    }
    bufByte(outBuf, b);
  }
}

function hasWasmMagic(p: ptr<u8>, len: i32): bool {
  if (len < 8) return false;
  if ((p[0] as i32) != 0 || (p[1] as i32) != 97 || (p[2] as i32) != 115 || (p[3] as i32) != 109) return false;
  if ((p[4] as i32) != 1 || (p[5] as i32) != 0 || (p[6] as i32) != 0 || (p[7] as i32) != 0) return false;
  return true;
}

function emitActiveDataSeg(outBuf: usize, baseOffset: i32, blobPtr: usize, blobLen: i32): void {
  bufByte(outBuf, 0); // flags: active memory 0
  bufByte(outBuf, 65); // 0x41 i32.const
  bufWriteSleb(outBuf, baseOffset);
  bufByte(outBuf, 11); // 0x0b end
  bufWriteUleb(outBuf, blobLen);
  if (blobLen > 0 && blobPtr != 0) {
    bufBytes(outBuf, blobPtr as ptr<u8>, blobLen);
  }
}

// Patch `wasmPtr[0..wasmLen]` by appending an active linear-memory Data segment at `baseOffset`
// containing `blobPtr[0..blobLen]`. Updates DataCount (section 12) if present, or creates Data (section 11).
// Returns total patched WASM byte length in `outBuf`, or -1 on malformed input.
export function wasmPatchDataSection(
  wasmPtr: usize,
  wasmLen: i32,
  baseOffset: i32,
  blobPtr: usize,
  blobLen: i32,
  outBuf: usize
): i32 {
  let p: ptr<u8> = wasmPtr as ptr<u8>;
  if (!hasWasmMagic(p, wasmLen) || outBuf == 0) return -1;

  bufBytes(outBuf, p, 8);
  let nextOut: ptr<i32> = alloc(8) as ptr<i32>;
  let pos: i32 = 8;
  let patchedData: bool = false;

  while (pos < wasmLen) {
    let secStart: i32 = pos;
    let secId: i32 = p[pos] as i32;
    pos += 1;
    let secLen: i32 = readUleb(p, pos, wasmLen, nextOut);
    if (secLen < 0) return -1;
    let payStart: i32 = nextOut[0];
    let payEnd: i32 = payStart + secLen;
    if (payEnd > wasmLen) return -1;

    // Insert new Data section right before trailing custom sections if none appeared yet
    if (secId == 0 && !patchedData) {
      let freshSec: usize = bufNew(blobLen + 32);
      bufWriteUleb(freshSec, 1);
      emitActiveDataSeg(freshSec, baseOffset, blobPtr, blobLen);
      let flen: i32 = bufLen(freshSec);
      bufByte(outBuf, 11);
      bufWriteUleb(outBuf, flen);
      bufBytes(outBuf, changetype<Buf>(freshSec).data as ptr<u8>, flen);
      patchedData = true;
    }

    if (secId == 5) {
      let memCnt: i32 = readUleb(p, payStart, payEnd, nextOut);
      let cur: i32 = nextOut[0];
      let neededPages: i32 = ((baseOffset + blobLen + 65535) >> 16) + 2;
      let rewroteMem: bool = false;
      if (memCnt == 1 && cur < payEnd) {
        let flags: i32 = p[cur] as i32;
        cur += 1;
        let minPages: i32 = readUleb(p, cur, payEnd, nextOut);
        cur = nextOut[0];
        let hasMax: bool = (flags & 1) != 0;
        let maxPages: i32 = hasMax && cur < payEnd ? readUleb(p, cur, payEnd, nextOut) : 0;
        if (minPages >= 0 && neededPages > minPages) {
          let memBuf: usize = bufNew(32);
          bufWriteUleb(memBuf, 1);
          bufByte(memBuf, flags);
          bufWriteUleb(memBuf, neededPages);
          if (hasMax) {
            bufWriteUleb(memBuf, maxPages < neededPages ? neededPages : maxPages);
          }
          let ml: i32 = bufLen(memBuf);
          bufByte(outBuf, 5);
          bufWriteUleb(outBuf, ml);
          bufBytes(outBuf, changetype<Buf>(memBuf).data as ptr<u8>, ml);
          rewroteMem = true;
        }
      }
      if (!rewroteMem) {
        bufBytes(outBuf, (wasmPtr + (secStart as usize)) as ptr<u8>, payEnd - secStart);
      }
    } else if (secId == 12) {
      let dc: i32 = readUleb(p, payStart, payEnd, nextOut);
      if (dc < 0) return -1;
      let dcBuf: usize = bufNew(16);
      bufWriteUleb(dcBuf, dc + 1);
      let dl: i32 = bufLen(dcBuf);
      bufByte(outBuf, 12);
      bufWriteUleb(outBuf, dl);
      bufBytes(outBuf, changetype<Buf>(dcBuf).data as ptr<u8>, dl);
    } else if (secId == 11) {
      let segCnt: i32 = readUleb(p, payStart, payEnd, nextOut);
      if (segCnt < 0) return -1;
      let restStart: i32 = nextOut[0];
      let restLen: i32 = payEnd - restStart;
      let dataBuf: usize = bufNew(restLen + blobLen + 64);
      bufWriteUleb(dataBuf, segCnt + 1);
      if (restLen > 0) {
        bufBytes(dataBuf, (wasmPtr + (restStart as usize)) as ptr<u8>, restLen);
      }
      emitActiveDataSeg(dataBuf, baseOffset, blobPtr, blobLen);
      let dlen: i32 = bufLen(dataBuf);
      bufByte(outBuf, 11);
      bufWriteUleb(outBuf, dlen);
      bufBytes(outBuf, changetype<Buf>(dataBuf).data as ptr<u8>, dlen);
      patchedData = true;
    } else {
      bufBytes(outBuf, (wasmPtr + (secStart as usize)) as ptr<u8>, payEnd - secStart);
    }
    pos = payEnd;
  }

  if (!patchedData) {
    let freshSec: usize = bufNew(blobLen + 32);
    bufWriteUleb(freshSec, 1);
    emitActiveDataSeg(freshSec, baseOffset, blobPtr, blobLen);
    let flen: i32 = bufLen(freshSec);
    bufByte(outBuf, 11);
    bufWriteUleb(outBuf, flen);
    bufBytes(outBuf, changetype<Buf>(freshSec).data as ptr<u8>, flen);
  }

  return bufLen(outBuf);
}

// Append a named Custom section (id=0) to a WASM module. Returns new byte length or -1 on invalid WASM.
export function wasmAppendCustomSection(
  wasmPtr: usize,
  wasmLen: i32,
  namePtr: usize,
  nameLen: i32,
  payloadPtr: usize,
  payloadLen: i32,
  outBuf: usize
): i32 {
  let p: ptr<u8> = wasmPtr as ptr<u8>;
  if (!hasWasmMagic(p, wasmLen) || outBuf == 0) return -1;
  bufBytes(outBuf, p, wasmLen);

  let secBody: usize = bufNew(nameLen + payloadLen + 16);
  bufWriteUleb(secBody, nameLen);
  if (nameLen > 0 && namePtr != 0) bufBytes(secBody, namePtr as ptr<u8>, nameLen);
  if (payloadLen > 0 && payloadPtr != 0) bufBytes(secBody, payloadPtr as ptr<u8>, payloadLen);

  let blen: i32 = bufLen(secBody);
  bufByte(outBuf, 0);
  bufWriteUleb(outBuf, blen);
  bufBytes(outBuf, changetype<Buf>(secBody).data as ptr<u8>, blen);
  return bufLen(outBuf);
}

// Locate a named Custom section in `wasmPtr[0..wasmLen]`. Sets payload offset/length in `outOff[0]`/`outLen[0]`.
export function wasmFindCustomSection(
  wasmPtr: usize,
  wasmLen: i32,
  namePtr: usize,
  nameLen: i32,
  outOff: ptr<i32>,
  outLen: ptr<i32>
): bool {
  let p: ptr<u8> = wasmPtr as ptr<u8>;
  if (!hasWasmMagic(p, wasmLen)) return false;
  let nextOut: ptr<i32> = alloc(8) as ptr<i32>;
  let np: ptr<u8> = namePtr as ptr<u8>;
  let pos: i32 = 8;

  while (pos < wasmLen) {
    let secId: i32 = p[pos] as i32;
    pos += 1;
    let secLen: i32 = readUleb(p, pos, wasmLen, nextOut);
    if (secLen < 0) return false;
    let payStart: i32 = nextOut[0];
    let payEnd: i32 = payStart + secLen;
    if (payEnd > wasmLen) return false;

    if (secId == 0) {
      let nl: i32 = readUleb(p, payStart, payEnd, nextOut);
      if (nl >= 0 && nl == nameLen && nextOut[0] + nl <= payEnd) {
        let ns: i32 = nextOut[0];
        let isMatch: bool = true;
        for (let k: i32 = 0; k < nl; k++) {
          if ((p[ns + k] as i32) != (np[k] as i32)) {
            isMatch = false;
            break;
          }
        }
        if (isMatch) {
          outOff[0] = ns + nl;
          outLen[0] = payEnd - (ns + nl);
          return true;
        }
      }
    }
    pos = payEnd;
  }
  return false;
}

export fn patchWasmAlloc(bytes: i32): usize {
  return alloc(bytes);
}

export fn patchWasmRun(
  wasmPtr: usize,
  wasmLen: i32,
  baseOff: i32,
  blobPtr: usize,
  blobLen: i32,
  outDataSlot: usize
): i32 {
  let outBuf: usize = bufNew(wasmLen + blobLen + 256);
  let resLen: i32 = wasmPatchDataSection(wasmPtr, wasmLen, baseOff, blobPtr, blobLen, outBuf);
  if (resLen > 0 && outDataSlot != 0) {
    store<usize>(outDataSlot, changetype<Buf>(outBuf).data as usize);
  }
  return resLen;
}
