// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared PE32+ EFI Application container emitter (x86-64 Machine=0x8664 & ARM64 Machine=0xAA64).
import { Buf, bufByte, bufLen, bufNew, bufU16, bufU32, bufU64 } from "../../src/buf";

export function alignUp(val: i32, align: i32): i32 {
  return (val + align - 1) & ~(align - 1);
}

export function emitPeDosAndCoff(pe: usize, machine: i32, numSections: i32, chars: i32): void {
  // DOS Header (64 bytes)
  bufByte(pe, 0x4d); bufByte(pe, 0x5a);
  for (let i: i32 = 2; i < 60; i++) bufByte(pe, 0);
  bufU32(pe, 64);

  // PE Signature + COFF Header (24 bytes)
  bufByte(pe, 0x50); bufByte(pe, 0x45); bufByte(pe, 0); bufByte(pe, 0);
  bufU16(pe, machine);
  bufU16(pe, numSections);
  bufU32(pe, 0); bufU32(pe, 0); bufU32(pe, 0);
  bufU16(pe, 240);
  bufU16(pe, chars);
}

export function emitUefiPe32Plus(textBuf: usize, machine: i32): usize {
  let textLen: i32 = bufLen(textBuf);
  let textRawSize: i32 = alignUp(textLen, 0x200);
  let textVirtSize: i32 = textLen + 0x100000;
  let textRva: i32 = 0x1000;
  let sizeOfImage: i32 = textRva + alignUp(textVirtSize, 0x1000);
  let textFileOff: i32 = 0x200;

  let pe: usize = bufNew(65536);
  emitPeDosAndCoff(pe, machine, 1, 0x0206);

  // Optional Header PE32+ (240 bytes)
  bufU16(pe, 0x020b);
  bufByte(pe, 1); bufByte(pe, 0);
  bufU32(pe, textRawSize);
  bufU32(pe, 0); bufU32(pe, 0);
  bufU32(pe, textRva);
  bufU32(pe, textRva);
  bufU64(pe, 0x00400000, 0);
  bufU32(pe, 0x1000);
  bufU32(pe, 0x200);
  bufU16(pe, 0); bufU16(pe, 0); bufU16(pe, 0); bufU16(pe, 0); bufU16(pe, 0); bufU16(pe, 0);
  bufU32(pe, 0);
  bufU32(pe, sizeOfImage);
  bufU32(pe, 0x200);
  bufU32(pe, 0);
  bufU16(pe, 10); // IMAGE_SUBSYSTEM_EFI_APPLICATION
  bufU16(pe, 0);
  bufU64(pe, 0x100000, 0); bufU64(pe, 0x1000, 0);
  bufU64(pe, 0x100000, 0); bufU64(pe, 0x1000, 0);
  bufU32(pe, 0);
  bufU32(pe, 16);
  for (let i: i32 = 0; i < 16; i++) bufU64(pe, 0, 0);

  // .text Section Header (40 bytes)
  bufByte(pe, 0x2e); bufByte(pe, 0x74); bufByte(pe, 0x65); bufByte(pe, 0x78); bufByte(pe, 0x74);
  bufByte(pe, 0); bufByte(pe, 0); bufByte(pe, 0);
  bufU32(pe, textVirtSize);
  bufU32(pe, textRva);
  bufU32(pe, textRawSize);
  bufU32(pe, textFileOff);
  bufU32(pe, 0); bufU32(pe, 0); bufU16(pe, 0); bufU16(pe, 0);
  bufU32(pe, 0xE0000020);

  while (bufLen(pe) < textFileOff) bufByte(pe, 0);
  let tData: ptr<u8> = (textBuf as Buf).data;
  for (let i: i32 = 0; i < textLen; i++) bufByte(pe, tData[i] as i32);
  while (bufLen(pe) < textFileOff + textRawSize) bufByte(pe, 0);
  return pe;
}
