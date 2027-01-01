// SPDX-License-Identifier: AGPL-3.0-or-later
// CLI argument helpers, allocation phase profiling, cache-key hashing, and
// MIR backend output dispatch extracted from `main.ms`.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { alloc, arenaAllocatedBytes, scratchAllocatedBytes, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagError, diagFlushStructured } from "../diag";
import { getC23EmitDebugLines, getC23StaticMemPages } from "../emit/c23-header";
import { emitC23Mir, emitC23MirShared, emitC23MirSplit } from "../emit/c23-mir";
import { emitElfX64, emitElfX64Bytes, emitObjX64 } from "../emit/x64-mir";
import { emitAArch64Mir } from "../emit/aarch64-mir";
import { emitRiscvMir } from "../emit/riscv-mir";
import { emitThumbMir } from "../emit/thumb-mir";
import { emitPe64Mir } from "../emit/pe64";
import { emitAmdgpuMir } from "../emit/amdgpu-mir";
import { emitIntelXeMir } from "../emit/intel-xe-mir";
import { CODEGEN_VAL_MISMATCH, validateX64ElfBytes } from "../emit/x64-validate";
import { validateWasmCodegen } from "../emit/wasm-validate";
import {
  getAddrModel,
  getEmitBoundsCheck,
  getEmitSharedMemory,
  getEmitWasmNames,
  getSanitizeOverflow,
  getWasmTailCall,
  getX64CpuLevel,
} from "../emit/config";
import {
  clearWasmBodyCache,
  emitWasmMir,
  getWasmBodyCacheMisses,
  getWasmBodyCacheOutputLen,
  getWasmBodyCacheOutputPtr,
  getWasmRelaxedSimd,
  setWasmBodyCacheConfig,
} from "../emit/wasm-mir";
import { emitWgslMir } from "../emit/wgsl-mir";
import { emitSpirvMir, getSpirvEnableF64, getSpirvEnableI64 } from "../emit/spirv-mir";
import { astPoolAllocatedBytes } from "../ir/ast";
import { MirModule } from "../ir/mir";
import {
  getCompilerCacheFingerprint,
  hashMixI32,
  hashMixU64,
  saveCachedWasmBodies,
  tryLoadCachedWasmBodiesScratch,
} from "../module/query-driver";
import { getAllocFallback, getAllocStats, getMemoryMode, getNativeGcTarget, getWasmGcNative } from "../passes/alloc-config";
import { getVerifyMode } from "../passes/contracts";
import { getEmitErrorTrace } from "../passes/throws";
import { isEgraphOpt, isFastMath } from "../passes/mir-opt/mir-opt";
import { getSimdWidth } from "../passes/mir-opt/mir-vectorize";

export function readArgStr(idx: i32, maxLen: i32): String {
  let buf = alloc(maxLen);
  let len = getArgument(idx, buf, maxLen);
  return String.new(buf, len);
}

export function parsePositiveI32(sv: String): i32 {
  if (sv.len <= 0) return -1;
  let acc: i32 = 0;
  let i: isize = 0;
  while (i < sv.len) {
    let c = 0;
    unsafe { c = sv.data[i] as i32; }
    if (c < 48 || c > 57) return -1;
    acc = acc * 10 + (c - 48);
    i += 1;
  }
  return acc;
}

let gAllocPhasesEnabled: bool = false;
let gEmitSharedMode: bool = false;
let gLastPhaseArena: u64 = 0 as u64;
let gLastPhaseScratch: u64 = 0 as u64;

export function setEmitSharedMode(enabled: bool): void {
  gEmitSharedMode = enabled;
}

export function getEmitSharedMode(): bool {
  return gEmitSharedMode;
}

export function isSharedEmitModeName(em: String): bool {
  return em.equals(String.fromCString("shared" as usize)) || em.equals(String.fromCString("c23-shared" as usize));
}

export function setAllocPhasesEnabled(enabled: bool): void {
  gAllocPhasesEnabled = enabled;
}

export function resetAllocPhaseBaseline(): void {
  gLastPhaseArena = (arenaAllocatedBytes() as u32) as u64;
  gLastPhaseScratch = (scratchAllocatedBytes() as u32) as u64;
}

export function recordAllocPhase(label: u8*): void {
  if (!gAllocPhasesEnabled) return;
  let curA = (arenaAllocatedBytes() as u32) as u64;
  let curS = (scratchAllocatedBytes() as u32) as u64;
  let dA = (curA - gLastPhaseArena) if curA >= gLastPhaseArena else (0 as u64);
  let dS = (curS - gLastPhaseScratch) if curS >= gLastPhaseScratch else (0 as u64);
  gLastPhaseArena = curA;
  gLastPhaseScratch = curS;
  let b = new ByteBuffer(128);
  b.writeString("phase " as u8*);
  b.writeString(label);
  b.writeString(": +arena=" as u8*);
  b.writeDecimalU64(dA);
  b.writeString("B (tot=" as u8*);
  b.writeDecimalU64(curA);
  b.writeString("B) +scratch=" as u8*);
  b.writeDecimalU64(dS);
  b.writeString("B\n" as u8*);
  printError(b.data as usize, b.len);
}

export function printAllocStatsSummary(): void {
  let b = new ByteBuffer(128);
  b.writeString("alloc-stats: arena=" as u8*);
  b.writeDecimalU64((arenaAllocatedBytes() as u32) as u64);
  b.writeString("B astPool=" as u8*);
  b.writeDecimalU64((astPoolAllocatedBytes() as u32) as u64);
  b.writeString("B scratch=" as u8*);
  b.writeDecimalU64((scratchAllocatedBytes() as u32) as u64);
  b.writeString("B\n" as u8*);
  printError(b.data as usize, b.len);
}

export function computeCompileFlagHash(
  optMirLevel: i32,
  emitC23Mode: bool,
  emitC23SplitMode: bool,
  emitWgslMode: bool,
  emitSpirvMode: bool,
  emitElfX64Mode: bool,
  emitObjX64Mode: bool,
  emitExtraTarget: i32,
  emitMirLocs: bool
): u64 {
  let h: u64 = 0xcbf29ce484222325 as u64;
  // Cache format version + embedded grammar/ABI fingerprint (auto-invalidates across compiler rebuilds).
  h = hashMixU64(h, getCompilerCacheFingerprint());
  h = hashMixI32(h, optMirLevel);
  h = hashMixI32(h, 1 if emitC23Mode else 0);
  h = hashMixI32(h, 1 if emitC23SplitMode else 0);
  h = hashMixI32(h, 1 if gEmitSharedMode else 0);
  h = hashMixI32(h, 1 if emitWgslMode else 0);
  h = hashMixI32(h, 1 if emitSpirvMode else 0);
  h = hashMixI32(h, 1 if emitElfX64Mode else 0);
  h = hashMixI32(h, 1 if emitObjX64Mode else 0);
  h = hashMixI32(h, emitExtraTarget);
  h = hashMixI32(h, getX64CpuLevel());
  h = hashMixI32(h, getAddrModel());
  h = hashMixI32(h, 1 if emitMirLocs else 0);
  h = hashMixI32(h, getEmitBoundsCheck());
  h = hashMixI32(h, getEmitSharedMemory());
  h = hashMixI32(h, 1 if getEmitWasmNames() else 0);
  h = hashMixI32(h, getSanitizeOverflow());
  h = hashMixI32(h, 1 if getWasmTailCall() else 0);
  h = hashMixI32(h, 1 if getWasmGcNative() else 0);
  h = hashMixI32(h, 1 if getNativeGcTarget() else 0);
  h = hashMixI32(h, 1 if getWasmRelaxedSimd() else 0);
  h = hashMixI32(h, getMemoryMode());
  h = hashMixI32(h, getAllocFallback());
  h = hashMixI32(h, getC23StaticMemPages());
  h = hashMixI32(h, 1 if getC23EmitDebugLines() else 0);
  h = hashMixI32(h, 1 if isFastMath() else 0);
  h = hashMixI32(h, 1 if isEgraphOpt() else 0);
  h = hashMixI32(h, getSimdWidth());
  h = hashMixI32(h, 1 if getSpirvEnableF64() else 0);
  h = hashMixI32(h, 1 if getSpirvEnableI64() else 0);
  h = hashMixI32(h, 1 if getEmitErrorTrace() else 0);
  h = hashMixI32(h, getVerifyMode());
  return h;
}

export function writeMirBackendOutput(
  mirMod: MirModule,
  outPath: String,
  emitWgslMode: bool,
  emitSpirvMode: bool,
  emitC23Mode: bool,
  emitC23SplitMode: bool,
  emitElfX64Mode: bool,
  emitObjX64Mode: bool,
  emitExtraTarget: i32,
  verifyCodegenMode: bool,
  cacheDir: String,
  prevWbcKey: String,
  saveWbcKey: String,
  wbcEnabled: bool
): i32 {
  if (emitExtraTarget != 0) {
    let extBuf = emitAArch64Mir(mirMod) if emitExtraTarget == 1 else (
      emitRiscvMir(mirMod) if emitExtraTarget == 2 else (
        emitThumbMir(mirMod) if emitExtraTarget == 3 else (
          emitPe64Mir(mirMod) if emitExtraTarget == 4 else (
            emitAmdgpuMir(mirMod) if emitExtraTarget == 5 else emitIntelXeMir(mirMod)
          )
        )
      )
    );
    recordAllocPhase("emitExtraTarget" as u8*);
    let wrExt = writeFile(outPath.data as usize, outPath.len, extBuf.data as usize, extBuf.len);
    if (wrExt < 0) {
      diagError("failed to write multi-target backend output file");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (emitElfX64Mode) {
    if (verifyCodegenMode) {
      let elfBuf = emitElfX64Bytes(mirMod);
      recordAllocPhase("emitElfX64Bytes" as u8*);
      if (elfBuf.len <= 0) {
        diagError("failed to emit x86-64 ELF64 executable");
        diagFlushStructured();
        return 3;
      }
      let cvRes = validateX64ElfBytes(mirMod, elfBuf);
      if (cvRes.status == CODEGEN_VAL_MISMATCH) {
        diagError("post-codegen x86-64 translation validation mismatch");
        diagFlushStructured();
        return 2;
      }
      let wrElf = writeFile(outPath.data as usize, outPath.len, elfBuf.data as usize, elfBuf.len);
      if (wrElf < 0) {
        diagError("failed to write x86-64 ELF64 executable");
        diagFlushStructured();
        return 3;
      }
      diagFlushStructured();
      if (getAllocStats()) printAllocStatsSummary();
      return 0;
    }
    let xRc = emitElfX64(mirMod, outPath);
    recordAllocPhase("emitElfX64" as u8*);
    if (xRc != 0) {
      diagError("failed to emit x86-64 ELF64 executable");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (emitObjX64Mode) {
    let oRc = emitObjX64(mirMod, outPath);
    recordAllocPhase("emitObjX64" as u8*);
    if (oRc != 0) {
      diagError("failed to emit x86-64 ELF64 object file");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (emitC23SplitMode) {
    let splitRc = emitC23MirSplit(mirMod, outPath);
    recordAllocPhase("emitC23MirSplit" as u8*);
    if (splitRc < 0) {
      diagError("failed to write split C23 output directory");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  let useWbc =
    wbcEnabled &&
    !emitWgslMode &&
    !emitSpirvMode &&
    !emitC23Mode &&
    !gEmitSharedMode &&
    !getEmitWasmNames() &&
    getEmitSharedMemory() == 0;
  let wbcInPtr: usize = 0;
  let wbcInLen: i32 = 0;
  let wbcForceOut = false;
  let wbcScMark = scratchMark();
  if (useWbc) {
    if (prevWbcKey.len == 16) {
      unsafe { let lenBox = alloc(4) as i32*;
      wbcInPtr = tryLoadCachedWasmBodiesScratch(cacheDir, prevWbcKey, lenBox);
      wbcInLen = lenBox[0]; }
    }
    wbcForceOut = saveWbcKey.len == 16 && (wbcInPtr == 0 || !prevWbcKey.equals(saveWbcKey));
    setWasmBodyCacheConfig(wbcInPtr, wbcInLen, getCompilerCacheFingerprint(), saveWbcKey.len == 16, wbcForceOut);
  }
  let mirOutBuf = emitWgslMir(mirMod) if emitWgslMode else (
    emitSpirvMir(mirMod) if emitSpirvMode else (
      emitC23MirShared(mirMod) if gEmitSharedMode else (
        emitC23Mir(mirMod) if emitC23Mode else emitWasmMir(mirMod)
      )
    )
  );
  if (useWbc) {
    let wbcOutPtr = getWasmBodyCacheOutputPtr();
    let wbcOutLen = getWasmBodyCacheOutputLen();
    let wbcMisses = getWasmBodyCacheMisses();
    clearWasmBodyCache();
    if (saveWbcKey.len == 16 && wbcOutPtr != 0 && wbcOutLen > 0 && (wbcMisses > 0 || wbcForceOut)) {
      saveCachedWasmBodies(cacheDir, saveWbcKey, wbcOutPtr, wbcOutLen);
    }
    scratchReset(wbcScMark);
  }
  recordAllocPhase("emitWasmMir" as u8*);
  if (verifyCodegenMode && !emitWgslMode && !emitSpirvMode && !emitC23Mode && !gEmitSharedMode) {
    let cvRes = validateWasmCodegen(mirMod, mirOutBuf);
    if (cvRes.status == CODEGEN_VAL_MISMATCH) {
      diagError("post-codegen wasm translation validation mismatch");
      diagFlushStructured();
      return 2;
    }
  }
  let wrMirOut = writeFile(outPath.data as usize, outPath.len, mirOutBuf.data as usize, mirOutBuf.len);
  if (wrMirOut < 0) {
    diagError("failed to write MIR backend output file");
    diagFlushStructured();
    return 3;
  }
  diagFlushStructured();
  if (getAllocStats()) printAllocStatsSummary();
  return 0;
}
