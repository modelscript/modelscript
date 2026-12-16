// SPDX-License-Identifier: AGPL-3.0-or-later
// Bit-Packed Binary Schema Codec (CAN-DBC, ARINC-429, CCSDS, ASN.1, FITS, BUFR, GRIB, MDF4).
import { stdAlloc } from "../alloc/arena";

export struct BitStream {
  bufPtr: usize;
  byteLen: i32;
  bitPos: i32;
}

@unsafe
export fn bitStreamNew(bufPtr: usize, byteLen: i32): usize {
  let sPtr: usize = stdAlloc(sizeof(BitStream) as i32);
  let s: BitStream = changetype<BitStream>(sPtr);
  s.bufPtr = bufPtr;
  s.byteLen = byteLen;
  s.bitPos = 0;
  return sPtr;
}

@unsafe
export fn bitWriteBe(sPtr: usize, val: u32, nBits: i32): void {
  let s: BitStream = changetype<BitStream>(sPtr);
  let i: i32 = nBits - 1;
  while (i >= 0) {
    let byteIdx: i32 = s.bitPos >> 3;
    let bitInByte: i32 = 7 - (s.bitPos & 7);
    if (byteIdx < s.byteLen) {
      let cur: u8 = load<u8>(s.bufPtr + (byteIdx as usize));
      let bit: u8 = (((val >> (i as u32)) & 1) as u8);
      if (bit != 0) cur |= (1 << (bitInByte as u8));
      else cur &= ~(1 << (bitInByte as u8));
      store<u8>(s.bufPtr + (byteIdx as usize), cur);
    }
    s.bitPos += 1;
    i -= 1;
  }
}

@unsafe
export fn bitReadBe(sPtr: usize, nBits: i32): u32 {
  let s: BitStream = changetype<BitStream>(sPtr);
  let acc: u32 = 0;
  let i: i32 = 0;
  while (i < nBits) {
    let byteIdx: i32 = s.bitPos >> 3;
    let bitInByte: i32 = 7 - (s.bitPos & 7);
    let bit: u32 = 0;
    if (byteIdx < s.byteLen) {
      let cur: u8 = load<u8>(s.bufPtr + (byteIdx as usize));
      bit = ((cur >> (bitInByte as u8)) & 1) as u32;
    }
    acc = (acc << 1) | bit;
    s.bitPos += 1;
    i += 1;
  }
  return acc;
}

@unsafe
export fn crc16Ccitt(bufPtr: usize, len: i32): u32 {
  let crc: u32 = 0xFFFF;
  for (let i: i32 = 0; i < len; i++) {
    crc ^= ((load<u8>(bufPtr + (i as usize)) as u32) << 8);
    for (let b: i32 = 0; b < 8; b++) {
      if ((crc & 0x8000) != 0) crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
      else crc = (crc << 1) & 0xFFFF;
    }
  }
  return crc;
}
