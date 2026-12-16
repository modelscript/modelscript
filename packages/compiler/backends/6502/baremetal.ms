// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal / Retro 6502 target driver (6502-sim, C64 .prg, NES .nes, 6502-rom).
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import { Buf } from "../../src/buf";
import {
  mByte,
  mCld,
  mJmpAbs,
  mJsrAbs,
  mLdxImm,
  mLen,
  mMovImm16,
  mPatchByte,
  mPatchU16,
  mRts,
  mSei,
  mTxs,
  mU16,
  newMBuf,
  ZP_OFF_FP,
  ZP_OFF_HP,
  ZP_OFF_SP,
} from "./asm";
import {
  create6502State,
  emit6502Functions,
  MosState,
  patch6502Image,
  prepare6502ProgramMode,
} from "./codegen";
import { emitMosRuntime, MosRuntime } from "./runtime";
import {
  MOS_PRESET_C64,
  MOS_PRESET_NES,
  MOS_PRESET_ROM,
  MOS_PRESET_SIM,
  Mos6502Target,
  mos6502TargetNewDefault,
  mos6502TargetParseFlag,
} from "./target";

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  // Default: "out.6502" (8 bytes)
  store<u8>(outPath + 0, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46);  store<u8>(outPath + 4, 54);  store<u8>(outPath + 5, 53);
  store<u8>(outPath + 6, 48);  store<u8>(outPath + 7, 50);
  let outLen: i32 = 8;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let tPtr: usize = mos6502TargetNewDefault();
  let argBuf: usize = alloc(512);
  let ai: i32 = 1;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (al == 15 && sliceEq(argBuf, al, "--strict-memory" as usize, 15)) {
      strictMem = true;
    } else if (al == 13 && sliceEq(argBuf, al, "--safe-memory" as usize, 13)) {
      safeMem = true;
      strictMem = true;
    } else if (al == 21 && sliceEq(argBuf, al, "--strict-memory=sound" as usize, 21)) {
      safeMem = true;
      strictMem = true;
    } else {
      mos6502TargetParseFlag(tPtr, argBuf, al);
    }
    ai += 1;
  }

  let tgt: Mos6502Target = changetype<Mos6502Target>(tPtr);
  let progPtr: usize = prepare6502ProgramMode(inPath, inLen, strictMem, safeMem);
  if (progPtr == 0) return 2;

  let b: usize = newMBuf(65536);

  // For C64 .prg: emit 12-byte BASIC stub `10 SYS 2061` at $0801..$080C so _start is at $080D (2061)
  if (tgt.preset == MOS_PRESET_C64) {
    // Next line ptr $080B, line# 10, token SYS ($9E), "2061", $00, $00, $00
    mU16(b, 0x080B);
    mU16(b, 10);
    mByte(b, 0x9E);
    mByte(b, 0x32); mByte(b, 0x30); mByte(b, 0x36); mByte(b, 0x31);
    mByte(b, 0x00);
    mByte(b, 0x00); mByte(b, 0x00);
  }

  // _start
  let startOff: i32 = mLen(b);
  if (tgt.preset == MOS_PRESET_NES || tgt.preset == MOS_PRESET_ROM) {
    mSei(b);
    mCld(b);
    mLdxImm(b, 0xFF);
    mTxs(b);
  } else if (tgt.preset == MOS_PRESET_SIM) {
    mCld(b);
    mLdxImm(b, 0xFF);
    mTxs(b);
  }

  // Initialize ZP ABI pointers: SP, FP, HP
  mMovImm16(b, tgt.zpBase + ZP_OFF_SP, tgt.stackTop);
  mMovImm16(b, tgt.zpBase + ZP_OFF_FP, tgt.stackTop);
  let hpImmOff: i32 = mLen(b);
  mMovImm16(b, tgt.zpBase + ZP_OFF_HP, tgt.heapBase != 0 ? tgt.heapBase : 0);

  let startMainPatch: i32 = mJsrAbs(b, 0);
  let rtPtr: usize = alloc(sizeof(MosRuntime));
  let rt: MosRuntime = changetype<MosRuntime>(rtPtr);
  if (tgt.preset == MOS_PRESET_C64) {
    mRts(b);
  } else {
    // Write R0.b0 (main return value) to ioExitAddr and halt
    let exitJmp: i32 = mJmpAbs(b, 0);
    // We'll patch exitJmp after emitMosRuntime
    emitMosRuntime(b, tgt, rt);
    mPatchU16(b, exitJmp, tgt.org + rt.offExit);
  }
  if (tgt.preset == MOS_PRESET_C64) {
    emitMosRuntime(b, tgt, rt);
  }

  let stPtr: usize = create6502State(progPtr, b, tPtr, rtPtr);
  let st: MosState = changetype<MosState>(stPtr);
  let mainIdx: i32 = emit6502Functions(progPtr, st);
  patch6502Image(b, st, startMainPatch, mainIdx);

  // Patch auto heapBase immediately after code+data if heapBase == 0
  if (tgt.heapBase == 0) {
    let autoHeap: i32 = tgt.org + mLen(b);
    // mMovImm16 emits: LDA #lo (off+1), STA zp (off+2..3), LDA #hi (off+5), STA zp+1
    mPatchByte(b, hpImmOff + 1, autoHeap & 0xFF);
    mPatchByte(b, hpImmOff + 5, (autoHeap >> 8) & 0xFF);
  }

  // Package final container
  let outBuf: usize = b;
  if (tgt.preset == MOS_PRESET_C64) {
    // Prepend 2-byte PRG load address ($0801)
    let raw: Buf = changetype<Buf>(b);
    let c64Buf: usize = newMBuf(raw.len + 2);
    mU16(c64Buf, tgt.org);
    for (let i: i32 = 0; i < raw.len; i++) mByte(c64Buf, load<u8>(raw.data + (i as usize)) as i32);
    outBuf = c64Buf;
  } else if (tgt.preset == MOS_PRESET_NES || tgt.preset == MOS_PRESET_ROM) {
    let raw: Buf = changetype<Buf>(b);
    let romSize: i32 = tgt.romSize > 0 ? tgt.romSize : 32768;
    let romBuf: usize = newMBuf(romSize + 16);
    if (tgt.preset == MOS_PRESET_NES) {
      // 16-byte iNES header: "NES\x1A", 2x16KB PRG, 0 CHR, mapper 0, mirroring
      mByte(romBuf, 0x4E); mByte(romBuf, 0x45); mByte(romBuf, 0x53); mByte(romBuf, 0x1A);
      mByte(romBuf, 2); mByte(romBuf, 0); mByte(romBuf, tgt.mirrorV & 1); mByte(romBuf, 0);
      for (let zi: i32 = 0; zi < 8; zi++) mByte(romBuf, 0);
    }
    let copyLen: i32 = raw.len < (romSize - 6) ? raw.len : (romSize - 6);
    for (let i: i32 = 0; i < copyLen; i++) mByte(romBuf, load<u8>(raw.data + (i as usize)) as i32);
    for (let p: i32 = copyLen; p < romSize - 6; p++) mByte(romBuf, 0xFF);
    let nmiAddr: i32 = st.nmiFnIdx >= 0 ? (tgt.org + load<i32>(st.fnOffsets + ((st.nmiFnIdx * 4) as usize))) : (tgt.org + startOff);
    let rstAddr: i32 = tgt.org + startOff;
    let irqAddr: i32 = st.irqFnIdx >= 0 ? (tgt.org + load<i32>(st.fnOffsets + ((st.irqFnIdx * 4) as usize))) : (tgt.org + startOff);
    mU16(romBuf, nmiAddr);
    mU16(romBuf, rstAddr);
    mU16(romBuf, irqAddr);
    outBuf = romBuf;
  }

  let out: Buf = changetype<Buf>(outBuf);
  host_write_file(outPath, outLen, out.data, out.len);
  return 0;
}
