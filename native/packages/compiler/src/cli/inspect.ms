// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc inspect <file.ms> [--fn=<name>] [--json] [--mir] [--x64] [--wgsl] [--lean]`
// Unified introspection for 6-rung memory placement, loop/fusion/SIMD remarks,
// SI units & contract proofs, and optional lowered dumps (--mir/--x64/--wgsl/--lean).
// Stage-0 safe: zero generics, no `Class*` pointer arrays, explicit break/return in switch.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { checkErrorCount } from "../check/diag";
import { checkProgram, checkProgramPreOpt } from "../check/index";
import { diagError, diagErrorCount, diagFlushStructured } from "../diag";
import { elaborateProgram } from "../elaborate/index";
import { emitLean, getCapturedLeanOutput, setEmitLeanMode, setLeanEntryPath } from "../emit/lean";
import { emitWgslMir } from "../emit/wgsl-mir";
import { emitElfX64Bytes, emitX64FnReloc } from "../emit/x64-mir";
import {
  AstNode,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  LET_FLAG_ESCAPES,
  LET_FLAG_HEAP_OWNED,
  LET_FLAG_RC_OWNED,
  NodeKind,
  astPoolInit,
} from "../ir/ast";
import { MirModule } from "../ir/mir";
import { mirAnalyzeFunc } from "../ir/mir-cfg";
import { printMir } from "../ir/mir-print";
import {
  CC_KERNEL,
  LINK_IMPORT,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_FMA,
  MIR_OP_GC_NEW,
  MIR_OP_STACK_SLOT,
  MIR_OP_VEC_OP,
  REG_PAR_FOR,
  VEC_LOAD_256,
  VEC_STORE_256,
  mirVecTyIs256,
} from "../ir/mir-types";
import { canonicalizeUnionTypesInProgram } from "../ir/visit";
import { loadEntryProgram } from "../module/loader";
import { analyzeAndLowerAllocations, LET_FLAG_RC_LOCAL } from "../passes/alloc-analysis";
import {
  MEMORY_MODE_GC,
  MEMORY_MODE_RC,
  MEMORY_MODE_STATIC,
  getMemoryMode,
} from "../passes/alloc-config";
import { lowerBroadcastAndMatrix } from "../passes/broadcast-lower";
import { comptimeEvalProgram } from "../passes/comptime-eval";
import {
  VERIFY_MODE_OFF,
  VERIFY_MODE_RUNTIME,
  formatContractsJsonToBuffer,
  getVerifyMode,
} from "../passes/contracts";
import { rewriteAdPrimesAst } from "../passes/ad-intrinsics";
import { deferLowerProgram } from "../passes/defer";
import { checkEffects } from "../passes/effects";
import { lowerHirToMir } from "../passes/hir-to-mir";
import { inferOmittedParams } from "../passes/infer-params";
import { lowerInterfaceValues } from "../passes/interfaces";
import { expandMacros } from "../passes/macros";
import { optimizeMir } from "../passes/mir-opt/mir-opt";
import {
  clearMirRemarks,
  collectStaticLoopRemarks,
  formatMirRemarksJson,
  formatMirRemarksText,
  remarkFnMatchesFilter,
  setMirRemarksEnabled,
} from "../passes/mir-opt/mir-remarks";
import { monomorphProgram } from "../passes/monomorph";
import { lowerNewExprs } from "../passes/new-expr";
import { optimizeProgram } from "../passes/opt";
import { resolveOverloadsPhase2 } from "../passes/overloads";
import { lowerRaii } from "../passes/raii";
import { lowerScalarOptionals } from "../passes/scalar-opt";
import { checkParForBeforeLowering } from "../passes/thread-safety";
import { lowerThrows } from "../passes/throws";
import { lowerUnions } from "../passes/unions";
import { lowerValueStructs } from "../passes/value-structs";
import { verifyAllocPlacement } from "../passes/verify-alloc";
import { lowerVirtualDispatch } from "../passes/virtual-dispatch";
import { hasVerifiedCertForFn } from "../verify/cert";

// Spill reason bitmask per function
const SPILL_ESCAPES: i32 = 1;
const SPILL_HEAP_RAII: i32 = 2;
const SPILL_RC_LOCAL: i32 = 4;
const SPILL_RC_ATOMIC: i32 = 8;
const SPILL_ARENA: i32 = 16;
const SPILL_REGION: i32 = 32;
const SPILL_GC: i32 = 64;
const SPILL_SCRATCH: i32 = 128;

// SoA snapshot tables (Stage-0 safe: zero `Class*` pointer arrays).
const MAX_FN_RECS: i32 = 512;
const MAX_UNIT_RECS: i32 = 512;

let gFnCount: i32 = 0;
let gFnNamePtr: usize* = 0 as usize*;
let gFnNameLen: i32* = 0 as i32*;
let gFnStack: i32* = 0 as i32*;
let gFnScratch: i32* = 0 as i32*;
let gFnArena: i32* = 0 as i32*;
let gFnHeapRaii: i32* = 0 as i32*;
let gFnRc: i32* = 0 as i32*;
let gFnGc: i32* = 0 as i32*;
let gFnSpillMask: i32* = 0 as i32*;
let gFnReqCount: i32* = 0 as i32*;
let gFnEnsCount: i32* = 0 as i32*;
let gFnInvCount: i32* = 0 as i32*;
let gFnDecCount: i32* = 0 as i32*;
let gFnProved: i32* = 0 as i32*; // 0=UNVERIFIED, 1=PROVED, 2=RUNTIME_CHECK
let gFnMirStackSlots: i32* = 0 as i32*;
let gFnMirGcNew: i32* = 0 as i32*;

let gUnitCount: i32 = 0;
let gUnitNamePtr: usize* = 0 as usize*;
let gUnitNameLen: i32* = 0 as i32*;
let gUnitStrPtr: usize* = 0 as usize*;
let gUnitStrLen: i32* = 0 as i32*;
let gUnitKind: i32* = 0 as i32*; // 1=newtype, 2=fn, 3=param, 4=field, 5=global

function initInspectTables(): void {
  if ((gFnNamePtr as usize) == 0) {
    unsafe {
      gFnNamePtr = alloc((MAX_FN_RECS * 8) as usize) as usize*;
      gFnNameLen = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnStack = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnScratch = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnArena = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnHeapRaii = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnRc = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnGc = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnSpillMask = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnReqCount = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnEnsCount = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnInvCount = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnDecCount = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnProved = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnMirStackSlots = alloc((MAX_FN_RECS * 4) as usize) as i32*;
      gFnMirGcNew = alloc((MAX_FN_RECS * 4) as usize) as i32*;

      gUnitNamePtr = alloc((MAX_UNIT_RECS * 8) as usize) as usize*;
      gUnitNameLen = alloc((MAX_UNIT_RECS * 4) as usize) as i32*;
      gUnitStrPtr = alloc((MAX_UNIT_RECS * 8) as usize) as usize*;
      gUnitStrLen = alloc((MAX_UNIT_RECS * 4) as usize) as i32*;
      gUnitKind = alloc((MAX_UNIT_RECS * 4) as usize) as i32*;
    }
  }
  gFnCount = 0;
  gUnitCount = 0;
}

function writeHexNibble(b: ByteBuffer, n: i32): void {
  let d = n & 15;
  if (d < 10) {
    b.writeByte(48 + d);
  } else {
    b.writeByte(87 + d);
  }
}

function writeJsonEscBytes(b: ByteBuffer, ptr: usize, len: i32): void {
  b.writeByte('"' as i32);
  if (ptr != 0 && len > 0) {
    unsafe {
      let raw = ptr as u8*;
      let i: i32 = 0;
      while (i < len) {
        let c = raw[i] as i32;
        if (c == ('"' as i32)) {
          b.writeString("\\\"" as u8*);
        } else if (c == ('\\' as i32)) {
          b.writeString("\\\\" as u8*);
        } else if (c == 10) {
          b.writeString("\\n" as u8*);
        } else if (c == 13) {
          b.writeString("\\r" as u8*);
        } else if (c == 9) {
          b.writeString("\\t" as u8*);
        } else if (c < 32) {
          b.writeString("\\u00" as u8*);
          writeHexNibble(b, (c >> 4) & 15);
          writeHexNibble(b, c & 15);
        } else {
          b.writeByte(c);
        }
        i += 1;
      }
    }
  }
  b.writeByte('"' as i32);
}

function writeJsonEscView(b: ByteBuffer, sv: String): void {
  writeJsonEscBytes(b, sv.data as usize, sv.len as i32);
}

function memoryModeName(): u8* {
  let m = getMemoryMode();
  if (m == MEMORY_MODE_GC) return "gc" as u8*;
  if (m == MEMORY_MODE_STATIC) return "static" as u8*;
  if (m == MEMORY_MODE_RC) return "rc" as u8*;
  return "auto" as u8*;
}

function unitKindName(kind: i32): u8* {
  switch (kind) {
    case 1: { return "newtype" as u8*; }
    case 2: { return "fn" as u8*; }
    case 3: { return "param" as u8*; }
    case 4: { return "field" as u8*; }
    case 5: { return "global" as u8*; }
    default: { return "decl" as u8*; }
  }
}

function proofStatusName(code: i32): u8* {
  if (code == 1) return "PROVED" as u8*;
  if (code == 2) return "RUNTIME_CHECK" as u8*;
  return "UNVERIFIED" as u8*;
}

function highestRungLabel(stackC: i32, scratchC: i32, arenaC: i32, heapC: i32, rcC: i32, gcC: i32): u8* {
  if (gcC > 0) return "Rung 6: GC" as u8*;
  if (rcC > 0) return "Rung 5: RC" as u8*;
  if (heapC > 0) return "Rung 4: Heap/RAII" as u8*;
  if (arenaC > 0) return "Rung 3: Arena/Region" as u8*;
  if (scratchC > 0) return "Rung 2: Scratch" as u8*;
  return "Rung 1: SROA/Reg/Stack" as u8*;
}

function identEqLit(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  return len == litLen && bytesSliceEqual(ptr, len, lit as usize, litLen);
}

function stripModPrefix(ptr: usize, len: i32): String {
  if (len >= 4 && ptr != 0) {
    unsafe {
      let raw = ptr as u8*;
      if (raw[0] == ('_' as u8) && raw[1] == ('m' as u8)) {
        let i: i32 = 2;
        let sawDigit = false;
        while (i < len && raw[i] >= ('0' as u8) && raw[i] <= ('9' as u8)) {
          sawDigit = true;
          i += 1;
        }
        if (sawDigit && i < len - 1 && raw[i] == ('_' as u8)) {
          return String.new(ptr + ((i + 1) as usize), (len - i - 1) as isize);
        }
      }
    }
  }
  return String.new(ptr, len as isize);
}

function recordUnitRec(namePtr: usize, nameLen: i32, unitPtr: usize, unitLen: i32, kind: i32): void {
  if (gUnitCount >= MAX_UNIT_RECS || unitLen <= 0 || unitPtr == 0) return;
  let idx = gUnitCount;
  unsafe {
    gUnitNamePtr[idx] = namePtr;
    gUnitNameLen[idx] = nameLen;
    gUnitStrPtr[idx] = unitPtr;
    gUnitStrLen[idx] = unitLen;
    gUnitKind[idx] = kind;
  }
  gUnitCount = idx + 1;
}

function collectUnitAnnotations(annHead: AstNode?, ownerNamePtr: usize, ownerNameLen: i32, kind: i32): void {
  let ann = annHead;
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && identEqLit(ann.namePtr, ann.nameLen, "unit" as u8*, 4)) {
      if (ann.extLen > 0) {
        recordUnitRec(ownerNamePtr, ownerNameLen, ann.extPtr, ann.extLen, kind);
      } else if (ann.firstChild != null && ann.firstChild.nameLen > 0) {
        recordUnitRec(ownerNamePtr, ownerNameLen, ann.firstChild.namePtr, ann.firstChild.nameLen, kind);
      }
    }
    ann = ann.next;
  }
}

function collectHeaderContracts(annHead: AstNode?, idx: i32): void {
  let cur = annHead;
  while (cur != null) {
    if (cur.kind == NodeKind.Contract) {
      unsafe {
        if (cur.op == CONTRACT_REQUIRE) gFnReqCount[idx] = gFnReqCount[idx] + 1;
        else if (cur.op == CONTRACT_ENSURE) gFnEnsCount[idx] = gFnEnsCount[idx] + 1;
        else if (cur.op == CONTRACT_INVARIANT) gFnInvCount[idx] = gFnInvCount[idx] + 1;
        else if (cur.op == CONTRACT_DECREASES) gFnDecCount[idx] = gFnDecCount[idx] + 1;
      }
    }
    cur = cur.next;
  }
}

function scanFnAllocAndContracts(node: AstNode?, idx: i32, depth: i32): void {
  if (node == null || depth > 96) return;
  let k = node.kind;
  if (k == NodeKind.Let) {
    let opFlags = node.op;
    unsafe {
      if ((opFlags & LET_FLAG_ESCAPES) != 0) {
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_ESCAPES;
      }
      if ((opFlags & LET_FLAG_HEAP_OWNED) != 0) {
        gFnHeapRaii[idx] = gFnHeapRaii[idx] + 1;
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_HEAP_RAII;
      }
      if ((opFlags & LET_FLAG_RC_OWNED) != 0) {
        gFnRc[idx] = gFnRc[idx] + 1;
        if ((opFlags & LET_FLAG_RC_LOCAL) != 0) {
          gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_RC_LOCAL;
        } else {
          gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_RC_ATOMIC;
        }
      }
    }
  } else if (k == NodeKind.Contract) {
    unsafe {
      if (node.op == CONTRACT_REQUIRE) gFnReqCount[idx] = gFnReqCount[idx] + 1;
      else if (node.op == CONTRACT_ENSURE) gFnEnsCount[idx] = gFnEnsCount[idx] + 1;
      else if (node.op == CONTRACT_INVARIANT) gFnInvCount[idx] = gFnInvCount[idx] + 1;
      else if (node.op == CONTRACT_DECREASES) gFnDecCount[idx] = gFnDecCount[idx] + 1;
    }
  } else if (k == NodeKind.Call && node.left != null && node.left.kind == NodeKind.Ident) {
    let cp = node.left.namePtr;
    let cl = node.left.nameLen;
    unsafe {
      if (identEqLit(cp, cl, "__stackAlloc" as u8*, 12) || identEqLit(cp, cl, "stackAlloc" as u8*, 10)) {
        gFnStack[idx] = gFnStack[idx] + 1;
      } else if (
        identEqLit(cp, cl, "scratchAlloc" as u8*, 12) ||
        identEqLit(cp, cl, "scratchAllocUninit" as u8*, 18) ||
        identEqLit(cp, cl, "scratchAllocPool" as u8*, 16) ||
        identEqLit(cp, cl, "scratchAllocPoolUninit" as u8*, 22)
      ) {
        gFnScratch[idx] = gFnScratch[idx] + 1;
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_SCRATCH;
      } else if (
        identEqLit(cp, cl, "regionAlloc" as u8*, 11) ||
        identEqLit(cp, cl, "regionAllocUninit" as u8*, 17)
      ) {
        gFnArena[idx] = gFnArena[idx] + 1;
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_REGION;
      } else if (
        identEqLit(cp, cl, "alloc" as u8*, 5) ||
        identEqLit(cp, cl, "allocUninit" as u8*, 11)
      ) {
        gFnArena[idx] = gFnArena[idx] + 1;
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_ARENA;
      } else if (identEqLit(cp, cl, "Heap_allocate" as u8*, 13)) {
        gFnHeapRaii[idx] = gFnHeapRaii[idx] + 1;
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_HEAP_RAII;
      } else if (
        identEqLit(cp, cl, "rcAllocLocal" as u8*, 12) ||
        identEqLit(cp, cl, "rcAllocLocalDtor" as u8*, 16)
      ) {
        gFnRc[idx] = gFnRc[idx] + 1;
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_RC_LOCAL;
      } else if (
        identEqLit(cp, cl, "rcAlloc" as u8*, 7) ||
        identEqLit(cp, cl, "rcAllocDtor" as u8*, 11)
      ) {
        gFnRc[idx] = gFnRc[idx] + 1;
        gFnSpillMask[idx] = gFnSpillMask[idx] | SPILL_RC_ATOMIC;
      }
    }
  }

  scanFnAllocAndContracts(node.left, idx, depth + 1);
  scanFnAllocAndContracts(node.right, idx, depth + 1);
  scanFnAllocAndContracts(node.extra, idx, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    scanFnAllocAndContracts(ch, idx, depth + 1);
    ch = ch.next;
  }
}

function findOrAddFnRec(namePtr: usize, nameLen: i32): i32 {
  for (let i = 0; i < gFnCount; i += 1) {
    unsafe {
      if (gFnNameLen[i] == nameLen && bytesSliceEqual(gFnNamePtr[i], nameLen, namePtr, nameLen)) {
        return i;
      }
    }
  }
  if (gFnCount >= MAX_FN_RECS) return -1;
  let idx = gFnCount;
  unsafe {
    gFnNamePtr[idx] = namePtr;
    gFnNameLen[idx] = nameLen;
    gFnStack[idx] = 0;
    gFnScratch[idx] = 0;
    gFnArena[idx] = 0;
    gFnHeapRaii[idx] = 0;
    gFnRc[idx] = 0;
    gFnGc[idx] = 0;
    gFnSpillMask[idx] = 0;
    gFnReqCount[idx] = 0;
    gFnEnsCount[idx] = 0;
    gFnInvCount[idx] = 0;
    gFnDecCount[idx] = 0;
    gFnProved[idx] = 0;
    gFnMirStackSlots[idx] = 0;
    gFnMirGcNew[idx] = 0;
  }
  gFnCount = idx + 1;
  return idx;
}

function scanPreElabContractsNode(node: AstNode?, idx: i32, depth: i32): void {
  if (node == null || depth > 96) return;
  if (node.kind == NodeKind.Contract) {
    unsafe {
      if (node.op == CONTRACT_REQUIRE) gFnReqCount[idx] = gFnReqCount[idx] + 1;
      else if (node.op == CONTRACT_ENSURE) gFnEnsCount[idx] = gFnEnsCount[idx] + 1;
      else if (node.op == CONTRACT_INVARIANT) gFnInvCount[idx] = gFnInvCount[idx] + 1;
      else if (node.op == CONTRACT_DECREASES) gFnDecCount[idx] = gFnDecCount[idx] + 1;
    }
    return;
  }
  scanPreElabContractsNode(node.left, idx, depth + 1);
  scanPreElabContractsNode(node.right, idx, depth + 1);
  scanPreElabContractsNode(node.extra, idx, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    scanPreElabContractsNode(ch, idx, depth + 1);
    ch = ch.next;
  }
}

function snapshotPreElabContracts(prog: AstNode, fnFilter: String): void {
  let cur = prog.firstChild;
  while (cur != null) {
    let k = cur.kind;
    if (k == NodeKind.Fn && !cur.isDeclare() && remarkFnMatchesFilter(cur.namePtr, cur.nameLen, fnFilter)) {
      let idx = findOrAddFnRec(cur.namePtr, cur.nameLen);
      if (idx >= 0) {
        collectHeaderContracts(cur.typeNode, idx);
        scanPreElabContractsNode(cur.right, idx, 0);
      }
    } else if (k == NodeKind.Struct || k == NodeKind.Class) {
      let mem = cur.firstChild;
      while (mem != null) {
        if (mem.kind == NodeKind.Fn && !mem.isDeclare() && remarkFnMatchesFilter(mem.namePtr, mem.nameLen, fnFilter)) {
          let idx = findOrAddFnRec(mem.namePtr, mem.nameLen);
          if (idx >= 0) {
            collectHeaderContracts(mem.typeNode, idx);
            scanPreElabContractsNode(mem.right, idx, 0);
          }
        }
        mem = mem.next;
      }
    }
    cur = cur.next;
  }
}

function snapshotFn(decl: AstNode, fnFilter: String): void {
  if (decl.isDeclare()) return;
  if (!remarkFnMatchesFilter(decl.namePtr, decl.nameLen, fnFilter)) return;
  let idx = findOrAddFnRec(decl.namePtr, decl.nameLen);
  if (idx < 0) return;
  let prevReq = 0;
  let prevEns = 0;
  let prevInv = 0;
  let prevDec = 0;
  unsafe {
    prevReq = gFnReqCount[idx];
    prevEns = gFnEnsCount[idx];
    prevInv = gFnInvCount[idx];
    prevDec = gFnDecCount[idx];
    gFnStack[idx] = 0;
    gFnScratch[idx] = 0;
    gFnArena[idx] = 0;
    gFnHeapRaii[idx] = 0;
    gFnRc[idx] = 0;
    gFnGc[idx] = 0;
    gFnSpillMask[idx] = 0;
    gFnReqCount[idx] = 0;
    gFnEnsCount[idx] = 0;
    gFnInvCount[idx] = 0;
    gFnDecCount[idx] = 0;
  }

  collectUnitAnnotations(decl.typeNode, decl.namePtr, decl.nameLen, 2);
  collectHeaderContracts(decl.typeNode, idx);
  let param = decl.firstChild;
  while (param != null) {
    if (param.kind == NodeKind.Param) {
      collectUnitAnnotations(param.extra, param.namePtr, param.nameLen, 3);
    }
    param = param.next;
  }
  scanFnAllocAndContracts(decl.right, idx, 0);
  unsafe {
    if (gFnReqCount[idx] < prevReq) gFnReqCount[idx] = prevReq;
    if (gFnEnsCount[idx] < prevEns) gFnEnsCount[idx] = prevEns;
    if (gFnInvCount[idx] < prevInv) gFnInvCount[idx] = prevInv;
    if (gFnDecCount[idx] < prevDec) gFnDecCount[idx] = prevDec;
  }

  let mode = getVerifyMode();
  let nv = String.new(decl.namePtr, decl.nameLen as isize);
  let stripped = stripModPrefix(decl.namePtr, decl.nameLen);
  let hasCert = hasVerifiedCertForFn(nv) || hasVerifiedCertForFn(stripped);
  let totalContracts = 0;
  unsafe {
    totalContracts = gFnReqCount[idx] + gFnEnsCount[idx] + gFnInvCount[idx] + gFnDecCount[idx];
  }
  let statusCode = 0; // UNVERIFIED
  if (hasCert) {
    statusCode = 1; // PROVED
  } else if (mode == VERIFY_MODE_RUNTIME && totalContracts > 0) {
    statusCode = 2; // RUNTIME_CHECK
  } else if (mode == VERIFY_MODE_OFF) {
    statusCode = 0; // UNVERIFIED
  } else if (totalContracts > 0) {
    statusCode = 2; // RUNTIME_CHECK (fallback when no TCB cert recorded)
  }
  unsafe { gFnProved[idx] = statusCode; }
}

function snapshotProgramMetadata(prog: AstNode, fnFilter: String): void {
  let cur = prog.firstChild;
  while (cur != null) {
    let k = cur.kind;
    if (k == NodeKind.Newtype) {
      if (cur.extLen > 0) {
        recordUnitRec(cur.namePtr, cur.nameLen, cur.extPtr, cur.extLen, 1);
      }
      collectUnitAnnotations(cur.extra, cur.namePtr, cur.nameLen, 1);
    } else if (k == NodeKind.GlobalLet) {
      collectUnitAnnotations(cur.extra, cur.namePtr, cur.nameLen, 5);
    } else if (k == NodeKind.Struct || k == NodeKind.Class) {
      let mem = cur.firstChild;
      while (mem != null) {
        if (mem.kind == NodeKind.Field) {
          collectUnitAnnotations(mem.extra, mem.namePtr, mem.nameLen, 4);
        } else if (mem.kind == NodeKind.Fn) {
          snapshotFn(mem, fnFilter);
        }
        mem = mem.next;
      }
    } else if (k == NodeKind.Fn) {
      snapshotFn(cur, fnFilter);
    }
    cur = cur.next;
  }
}

function findFnRecIndex(namePtr: usize, nameLen: i32): i32 {
  for (let i = 0; i < gFnCount; i += 1) {
    unsafe {
      let rp = gFnNamePtr[i];
      let rl = gFnNameLen[i];
      if (rl == nameLen && bytesSliceEqual(rp, rl, namePtr, nameLen)) {
        return i;
      }
    }
  }
  return -1;
}

function enrichFromMir(mirMod: MirModule, fnFilter: String): void {
  for (let fi = 0; fi < mirMod.fnCount; fi += 1) {
    let fn = mirMod.getFunc(fi);
    if (fn.linkage == LINK_IMPORT || fn.blkCount <= 0) continue;
    if (!remarkFnMatchesFilter(fn.namePtr, fn.nameLen, fnFilter)) continue;

    let stackSlots: i32 = 0;
    let gcNews: i32 = 0;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let ii: i32 = 0;
      unsafe { ii = fn.blkFirstInst[bi]; }
      while (ii >= 0) {
        let op: i32 = 0;
        unsafe {
          op = fn.instOp[ii] as i32;
          ii = fn.instNext[ii];
        }
        if (op == MIR_OP_STACK_SLOT) stackSlots += 1;
        else if (op == MIR_OP_GC_NEW) gcNews += 1;
      }
    }

    let rIdx = findFnRecIndex(fn.namePtr, fn.nameLen);
    if (rIdx < 0 && gFnCount < MAX_FN_RECS) {
      rIdx = gFnCount;
      unsafe {
        gFnNamePtr[rIdx] = fn.namePtr;
        gFnNameLen[rIdx] = fn.nameLen;
        gFnStack[rIdx] = 0;
        gFnScratch[rIdx] = 0;
        gFnArena[rIdx] = 0;
        gFnHeapRaii[rIdx] = 0;
        gFnRc[rIdx] = 0;
        gFnGc[rIdx] = 0;
        gFnSpillMask[rIdx] = 0;
        gFnReqCount[rIdx] = 0;
        gFnEnsCount[rIdx] = 0;
        gFnInvCount[rIdx] = 0;
        gFnDecCount[rIdx] = 0;
        gFnProved[rIdx] = 0;
        gFnMirStackSlots[rIdx] = 0;
        gFnMirGcNew[rIdx] = 0;
      }
      gFnCount = rIdx + 1;
    }
    if (rIdx >= 0) {
      unsafe {
        gFnMirStackSlots[rIdx] = stackSlots;
        gFnMirGcNew[rIdx] = gcNews;
        if (gcNews > 0) {
          gFnGc[rIdx] = gFnGc[rIdx] + gcNews;
          gFnSpillMask[rIdx] = gFnSpillMask[rIdx] | SPILL_GC;
        }
      }
    }
  }
}

function writeSpillReasonsText(b: ByteBuffer, mask: i32): void {
  if (mask == 0) {
    b.writeString("register/stack only (zero heap spill)" as u8*);
    return;
  }
  let first = true;
  if ((mask & SPILL_ESCAPES) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("escapes binding" as u8*);
    first = false;
  }
  if ((mask & SPILL_SCRATCH) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("scratch pool" as u8*);
    first = false;
  }
  if ((mask & SPILL_REGION) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("scoped region" as u8*);
    first = false;
  }
  if ((mask & SPILL_ARENA) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("arena fallback" as u8*);
    first = false;
  }
  if ((mask & SPILL_HEAP_RAII) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("owned heap/RAII" as u8*);
    first = false;
  }
  if ((mask & SPILL_RC_LOCAL) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("local acyclic RC" as u8*);
    first = false;
  }
  if ((mask & SPILL_RC_ATOMIC) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("atomic RC" as u8*);
    first = false;
  }
  if ((mask & SPILL_GC) != 0) {
    if (!first) b.writeString(", " as u8*);
    b.writeString("tracing GC" as u8*);
    first = false;
  }
}

function writeSpillReasonsJson(b: ByteBuffer, mask: i32): void {
  b.writeByte('[' as i32);
  let first = true;
  if ((mask & SPILL_ESCAPES) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"escapes binding\"" as u8*);
    first = false;
  }
  if ((mask & SPILL_SCRATCH) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"scratch pool\"" as u8*);
    first = false;
  }
  if ((mask & SPILL_REGION) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"scoped region\"" as u8*);
    first = false;
  }
  if ((mask & SPILL_ARENA) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"arena fallback\"" as u8*);
    first = false;
  }
  if ((mask & SPILL_HEAP_RAII) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"owned heap/RAII\"" as u8*);
    first = false;
  }
  if ((mask & SPILL_RC_LOCAL) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"local acyclic RC\"" as u8*);
    first = false;
  }
  if ((mask & SPILL_RC_ATOMIC) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"atomic RC\"" as u8*);
    first = false;
  }
  if ((mask & SPILL_GC) != 0) {
    if (!first) b.writeByte(',' as i32);
    b.writeString("\"tracing GC\"" as u8*);
    first = false;
  }
  b.writeByte(']' as i32);
}

function extractMirFuncDump(fullMir: ByteBuffer, fnFilter: String): ByteBuffer {
  if (fnFilter.len == 0) return fullMir;
  let out = new ByteBuffer(1024);
  let ptr = fullMir.data as usize;
  let total = fullMir.len as i32;
  let pos: i32 = 0;
  let prefix = String.fromCString("  fn @\"" as usize);
  let matchedAny = false;

  while (pos < total) {
    let lineStart = pos;
    let lineEnd = pos;
    unsafe {
      let raw = ptr as u8*;
      while (lineEnd < total && raw[lineEnd] != (10 as u8)) {
        lineEnd += 1;
      }
    }
    let nextPos = lineEnd + 1 if lineEnd < total else total;
    let lineLen = lineEnd - lineStart;
    if (lineLen > (prefix.len as i32) && bytesSliceEqual(ptr + (lineStart as usize), prefix.len as i32, prefix.data as usize, prefix.len as i32)) {
      let nameStart = lineStart + (prefix.len as i32);
      let nameEnd = nameStart;
      unsafe {
        let raw = ptr as u8*;
        while (nameEnd < lineEnd && raw[nameEnd] != ('"' as u8)) {
          nameEnd += 1;
        }
      }
      if (remarkFnMatchesFilter(ptr + (nameStart as usize), nameEnd - nameStart, fnFilter)) {
        matchedAny = true;
        // Copy lines through the closing `  }` line.
        let copyPos = lineStart;
        while (copyPos < total) {
          let ce = copyPos;
          unsafe {
            let raw = ptr as u8*;
            while (ce < total && raw[ce] != (10 as u8)) {
              ce += 1;
            }
          }
          let cn = ce + 1 if ce < total else total;
          unsafe { out.writeBytes((ptr + (copyPos as usize)) as u8*, (cn - copyPos) as isize); }
          if (ce - copyPos == 3) {
            unsafe {
              let raw = ptr as u8*;
              if (raw[copyPos] == (32 as u8) && raw[copyPos + 1] == (32 as u8) && raw[copyPos + 2] == (125 as u8)) {
                pos = cn;
                break;
              }
            }
          }
          copyPos = cn;
          pos = cn;
        }
        continue;
      }
    }
    pos = nextPos;
  }
  if (!matchedAny) {
    out.writeString("// No MIR function matched --fn=" as u8*);
    out.writeView(fnFilter);
    out.writeByte(10);
  }
  return out;
}

function buildWgslDump(mirMod: MirModule): ByteBuffer {
  let hasKernel = false;
  for (let i = 0; i < mirMod.fnCount; i += 1) {
    if (mirMod.getFunc(i).cc == CC_KERNEL) {
      hasKernel = true;
      break;
    }
  }
  if (!hasKernel) {
    let empty = new ByteBuffer(64);
    empty.writeString("// No GPU kernel function found.\n" as u8*);
    return empty;
  }
  return emitWgslMir(mirMod);
}

function computeX64DumpBytes(mirMod: MirModule, fnFilter: String, previewBuf: ByteBuffer): i32 {
  if (fnFilter.len == 0) {
    let elf = emitElfX64Bytes(mirMod);
    let total = elf.len as i32;
    let lim = total if total < 32 else 32;
    unsafe {
      let raw = elf.data as u8*;
      for (let i = 0; i < lim; i += 1) {
        if (i > 0) previewBuf.writeByte(32);
        let v = raw[i] as i32;
        writeHexNibble(previewBuf, (v >> 4) & 15);
        writeHexNibble(previewBuf, v & 15);
      }
    }
    return total;
  }
  let totalBytes: i32 = 0;
  let wrotePreview = false;
  for (let i = 0; i < mirMod.fnCount; i += 1) {
    let fn = mirMod.getFunc(i);
    if (fn.linkage == LINK_IMPORT || fn.blkCount <= 0) continue;
    if (!remarkFnMatchesFilter(fn.namePtr, fn.nameLen, fnFilter)) continue;
    let obj = emitX64FnReloc(mirMod, i);
    let sz = obj.len as i32;
    totalBytes += sz;
    if (!wrotePreview && sz > 0) {
      wrotePreview = true;
      let lim = sz if sz < 32 else 32;
      unsafe {
        let raw = obj.data as u8*;
        for (let bi = 0; bi < lim; bi += 1) {
          if (bi > 0) previewBuf.writeByte(32);
          let v = raw[bi] as i32;
          writeHexNibble(previewBuf, (v >> 4) & 15);
          writeHexNibble(previewBuf, v & 15);
        }
      }
    }
  }
  return totalBytes;
}

function writeLoopStatsJson(b: ByteBuffer, mirMod: MirModule, fnFilter: String): void {
  b.writeByte('[' as i32);
  let first = true;
  for (let fi = 0; fi < mirMod.fnCount; fi += 1) {
    let fn = mirMod.getFunc(fi);
    if (fn.linkage == LINK_IMPORT || fn.blkCount <= 0) continue;
    if (!remarkFnMatchesFilter(fn.namePtr, fn.nameLen, fnFilter)) continue;
    mirAnalyzeFunc(fn);
    let parForCount: i32 = 0;
    for (let ri = 0; ri < fn.regCount; ri += 1) {
      unsafe {
        if (fn.regKind[ri] == REG_PAR_FOR) parForCount += 1;
      }
    }
    let instTotal: i32 = 0;
    let loopBlocks: i32 = 0;
    let maxLoopDepth: i32 = 0;
    let vec128Count: i32 = 0;
    let vec256Count: i32 = 0;
    let fmaCount: i32 = 0;
    let callCount: i32 = 0;
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      let depth: i32 = 0;
      unsafe {
        if ((fn.blkLoopDepth as usize) != 0) depth = fn.blkLoopDepth[bi];
      }
      if (depth > 0) loopBlocks += 1;
      if (depth > maxLoopDepth) maxLoopDepth = depth;
      let ii: i32 = 0;
      unsafe { ii = fn.blkFirstInst[bi]; }
      while (ii >= 0) {
        instTotal += 1;
        let op: i32 = 0;
        let extra: i32 = 0;
        let ty: i32 = 0;
        unsafe {
          op = fn.instOp[ii] as i32;
          extra = fn.instExtra[ii];
          ty = fn.instTy[ii];
          ii = fn.instNext[ii];
        }
        if (op == MIR_OP_VEC_OP) {
          if (extra == VEC_LOAD_256 || extra == VEC_STORE_256 || mirVecTyIs256(ty)) vec256Count += 1;
          else vec128Count += 1;
        } else if (op == MIR_OP_FMA) {
          fmaCount += 1;
        } else if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
          callCount += 1;
        }
      }
    }
    if (!first) b.writeByte(',' as i32);
    first = false;
    b.writeString("{\"fn\":" as u8*);
    writeJsonEscBytes(b, fn.namePtr, fn.nameLen);
    b.writeString(",\"blocks\":" as u8*);
    b.writeDecimalI32(fn.blkCount);
    b.writeString(",\"insts\":" as u8*);
    b.writeDecimalI32(instTotal);
    b.writeString(",\"loopBlocks\":" as u8*);
    b.writeDecimalI32(loopBlocks);
    b.writeString(",\"maxLoopDepth\":" as u8*);
    b.writeDecimalI32(maxLoopDepth);
    b.writeString(",\"vec128\":" as u8*);
    b.writeDecimalI32(vec128Count);
    b.writeString(",\"vec256\":" as u8*);
    b.writeDecimalI32(vec256Count);
    b.writeString(",\"fma\":" as u8*);
    b.writeDecimalI32(fmaCount);
    b.writeString(",\"calls\":" as u8*);
    b.writeDecimalI32(callCount);
    b.writeString(",\"parForRegions\":" as u8*);
    b.writeDecimalI32(parForCount);
    b.writeByte('}' as i32);
  }
  b.writeByte(']' as i32);
}

export function runCliInspect(
  filePath: String,
  fnFilter: String,
  jsonMode: bool,
  showMir: bool,
  showX64: bool,
  showWgsl: bool,
  showLean: bool
): i32 {
  if (filePath.len == 0) {
    let ub = new ByteBuffer(128);
    ub.writeString("usage: msc inspect <file.ms> [--fn=<name>] [--json] [--mir] [--x64] [--wgsl] [--lean]\n" as u8*);
    print(ub.data as usize, ub.len as usize);
    return 1;
  }

  initInspectTables();
  astPoolInit();
  let prog = loadEntryProgram(filePath);
  if (prog == null) {
    diagFlushStructured();
    return 2;
  }

  if (showLean) {
    setLeanEntryPath(filePath.data as usize, filePath.len);
    setEmitLeanMode(true);
  } else {
    setEmitLeanMode(false);
  }

  expandMacros(prog);
  checkParForBeforeLowering(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  comptimeEvalProgram(prog);
  lowerBroadcastAndMatrix(prog);
  rewriteAdPrimesAst(prog);
  snapshotPreElabContracts(prog, fnFilter);
  elaborateProgram(prog);
  canonicalizeUnionTypesInProgram(prog);
  inferOmittedParams(prog);
  monomorphProgram(prog);
  canonicalizeUnionTypesInProgram(prog);
  resolveOverloadsPhase2(prog);
  comptimeEvalProgram(prog);
  lowerScalarOptionals(prog);
  checkEffects(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  analyzeAndLowerAllocations(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  verifyAllocPlacement(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }

  // Capture pre-lowering 6-rung memory placement, SI units, and contract proof metadata.
  snapshotProgramMetadata(prog, fnFilter);

  lowerNewExprs(prog);
  lowerVirtualDispatch(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  lowerThrows(prog);
  lowerUnions(prog);
  lowerInterfaceValues(prog);
  lowerValueStructs(prog);
  lowerRaii(prog);
  deferLowerProgram(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  checkProgramPreOpt(prog);
  if (checkErrorCount() > 0 || diagErrorCount() > 0) { diagFlushStructured(); return 2; }

  let leanDump = new ByteBuffer(0);
  if (showLean) {
    let cap = getCapturedLeanOutput();
    if (cap != null) {
      leanDump = cap;
    } else {
      leanDump = emitLean(prog);
    }
  }

  optimizeProgram(prog);
  let checkCtx = checkProgram(prog);
  if (checkErrorCount() > 0 || diagErrorCount() > 0) { diagFlushStructured(); return 2; }

  let mirMod = lowerHirToMir(prog, checkCtx);
  clearMirRemarks();
  setMirRemarksEnabled(true);
  let optErr = new ByteBuffer(256);
  let optRc = optimizeMir(mirMod, 2, false, optErr);
  if (optRc != 0) {
    optErr.writeByte(0);
    diagError(optErr.data as u8*);
    diagFlushStructured();
    return 2;
  }

  enrichFromMir(mirMod, fnFilter);
  collectStaticLoopRemarks(mirMod, fnFilter);

  let mirDump = new ByteBuffer(0);
  if (showMir) {
    mirDump = extractMirFuncDump(printMir(mirMod), fnFilter);
  }
  let wgslDump = new ByteBuffer(0);
  if (showWgsl) {
    wgslDump = buildWgslDump(mirMod);
  }
  let x64Preview = new ByteBuffer(128);
  let x64Bytes: i32 = 0;
  if (showX64) {
    x64Bytes = computeX64DumpBytes(mirMod, fnFilter, x64Preview);
  }

  // Compute aggregate rung totals
  let totStack: i32 = 0;
  let totScratch: i32 = 0;
  let totArena: i32 = 0;
  let totHeap: i32 = 0;
  let totRc: i32 = 0;
  let totGc: i32 = 0;
  for (let i = 0; i < gFnCount; i += 1) {
    unsafe {
      totStack = totStack + gFnStack[i] + gFnMirStackSlots[i];
      totScratch = totScratch + gFnScratch[i];
      totArena = totArena + gFnArena[i];
      totHeap = totHeap + gFnHeapRaii[i];
      totRc = totRc + gFnRc[i];
      totGc = totGc + gFnGc[i];
    }
  }

  let out = new ByteBuffer(4096);
  if (jsonMode) {
    out.writeString("{\"file\":" as u8*);
    writeJsonEscView(out, filePath);
    out.writeString(",\"fn\":" as u8*);
    writeJsonEscView(out, fnFilter);

    // 1. Memory placement
    out.writeString(",\"memory\":{\"mode\":\"" as u8*);
    out.writeString(memoryModeName());
    out.writeString("\",\"rungs\":{\"rung1_sroa_stack\":" as u8*);
    out.writeDecimalI32(totStack);
    out.writeString(",\"rung2_scratch\":" as u8*);
    out.writeDecimalI32(totScratch);
    out.writeString(",\"rung3_arena_region\":" as u8*);
    out.writeDecimalI32(totArena);
    out.writeString(",\"rung4_heap_raii\":" as u8*);
    out.writeDecimalI32(totHeap);
    out.writeString(",\"rung5_rc\":" as u8*);
    out.writeDecimalI32(totRc);
    out.writeString(",\"rung6_gc\":" as u8*);
    out.writeDecimalI32(totGc);
    out.writeString("},\"functions\":[" as u8*);
    for (let i = 0; i < gFnCount; i += 1) {
      if (i > 0) out.writeByte(',' as i32);
      unsafe {
        let sC = gFnStack[i];
        let scC = gFnScratch[i];
        let aC = gFnArena[i];
        let hC = gFnHeapRaii[i];
        let rC = gFnRc[i];
        let gC = gFnGc[i];
        out.writeString("{\"name\":" as u8*);
        writeJsonEscBytes(out, gFnNamePtr[i], gFnNameLen[i]);
        out.writeString(",\"highestRung\":\"" as u8*);
        out.writeString(highestRungLabel(sC, scC, aC, hC, rC, gC));
        out.writeString("\",\"stack\":" as u8*);
        out.writeDecimalI32(sC);
        out.writeString(",\"scratch\":" as u8*);
        out.writeDecimalI32(scC);
        out.writeString(",\"arena\":" as u8*);
        out.writeDecimalI32(aC);
        out.writeString(",\"heapRaii\":" as u8*);
        out.writeDecimalI32(hC);
        out.writeString(",\"rc\":" as u8*);
        out.writeDecimalI32(rC);
        out.writeString(",\"gc\":" as u8*);
        out.writeDecimalI32(gC);
        out.writeString(",\"mirStackSlots\":" as u8*);
        out.writeDecimalI32(gFnMirStackSlots[i]);
        out.writeString(",\"mirGcNew\":" as u8*);
        out.writeDecimalI32(gFnMirGcNew[i]);
        out.writeString(",\"spillReasons\":" as u8*);
        writeSpillReasonsJson(out, gFnSpillMask[i]);
        out.writeByte('}' as i32);
      }
    }
    out.writeString("]}" as u8*);

    // 2. Remarks & loop stats
    out.writeString(",\"remarks\":" as u8*);
    formatMirRemarksJson(out, fnFilter);
    out.writeString(",\"loops\":" as u8*);
    writeLoopStatsJson(out, mirMod, fnFilter);

    // 3. Units, contracts & proofs
    out.writeString(",\"units\":[" as u8*);
    for (let i = 0; i < gUnitCount; i += 1) {
      if (i > 0) out.writeByte(',' as i32);
      unsafe {
        out.writeString("{\"name\":" as u8*);
        writeJsonEscBytes(out, gUnitNamePtr[i], gUnitNameLen[i]);
        out.writeString(",\"unit\":" as u8*);
        writeJsonEscBytes(out, gUnitStrPtr[i], gUnitStrLen[i]);
        out.writeString(",\"kind\":\"" as u8*);
        out.writeString(unitKindName(gUnitKind[i]));
        out.writeString("\"}" as u8*);
      }
    }
    out.writeString("],\"contracts\":" as u8*);
    let cJson = new ByteBuffer(512);
    formatContractsJsonToBuffer(cJson);
    // Strip trailing newline if present for tidy single-line JSON.
    let cLen = cJson.len as i32;
    while (cLen > 0) {
      let lastCh: i32 = 0;
      unsafe { lastCh = (cJson.data as u8*)[cLen - 1] as i32; }
      if (lastCh == 10 || lastCh == 13) cLen -= 1;
      else break;
    }
    out.writeBytes(cJson.data as u8*, cLen as isize);

    out.writeString(",\"proofs\":[" as u8*);
    for (let i = 0; i < gFnCount; i += 1) {
      if (i > 0) out.writeByte(',' as i32);
      unsafe {
        out.writeString("{\"name\":" as u8*);
        writeJsonEscBytes(out, gFnNamePtr[i], gFnNameLen[i]);
        out.writeString(",\"status\":\"" as u8*);
        out.writeString(proofStatusName(gFnProved[i]));
        out.writeString("\",\"requires\":" as u8*);
        out.writeDecimalI32(gFnReqCount[i]);
        out.writeString(",\"ensures\":" as u8*);
        out.writeDecimalI32(gFnEnsCount[i]);
        out.writeString(",\"invariants\":" as u8*);
        out.writeDecimalI32(gFnInvCount[i]);
        out.writeString(",\"decreases\":" as u8*);
        out.writeDecimalI32(gFnDecCount[i]);
        out.writeByte('}' as i32);
      }
    }
    out.writeByte(']' as i32);

    // 4. Optional dumps
    out.writeString(",\"dumps\":{" as u8*);
    let firstDump = true;
    if (showMir) {
      out.writeString("\"mir\":" as u8*);
      writeJsonEscBytes(out, mirDump.data as usize, mirDump.len as i32);
      firstDump = false;
    }
    if (showX64) {
      if (!firstDump) out.writeByte(',' as i32);
      out.writeString("\"x64Bytes\":" as u8*);
      out.writeDecimalI32(x64Bytes);
      out.writeString(",\"x64Preview\":" as u8*);
      writeJsonEscBytes(out, x64Preview.data as usize, x64Preview.len as i32);
      firstDump = false;
    }
    if (showWgsl) {
      if (!firstDump) out.writeByte(',' as i32);
      out.writeString("\"wgsl\":" as u8*);
      writeJsonEscBytes(out, wgslDump.data as usize, wgslDump.len as i32);
      firstDump = false;
    }
    if (showLean) {
      if (!firstDump) out.writeByte(',' as i32);
      out.writeString("\"lean\":" as u8*);
      writeJsonEscBytes(out, leanDump.data as usize, leanDump.len as i32);
    }
    out.writeString("}}\n" as u8*);
  } else {
    out.writeString("=== msc inspect: " as u8*);
    out.writeView(filePath);
    if (fnFilter.len > 0) {
      out.writeString(" (fn=" as u8*);
      out.writeView(fnFilter);
      out.writeByte(')' as i32);
    }
    out.writeString(" ===\n" as u8*);

    // [1] 6-Rung Memory Placement
    out.writeString("\n[1] 6-Rung Memory Placement (mode=" as u8*);
    out.writeString(memoryModeName());
    out.writeString(")\n" as u8*);
    out.writeString("  Totals: Rung1(SROA/Stack)=" as u8*);
    out.writeDecimalI32(totStack);
    out.writeString(" Rung2(Scratch)=" as u8*);
    out.writeDecimalI32(totScratch);
    out.writeString(" Rung3(Arena/Region)=" as u8*);
    out.writeDecimalI32(totArena);
    out.writeString(" Rung4(Heap/RAII)=" as u8*);
    out.writeDecimalI32(totHeap);
    out.writeString(" Rung5(RC)=" as u8*);
    out.writeDecimalI32(totRc);
    out.writeString(" Rung6(GC)=" as u8*);
    out.writeDecimalI32(totGc);
    out.writeByte(10);
    if (gFnCount == 0) {
      out.writeString("  (no matching functions)\n" as u8*);
    } else {
      for (let i = 0; i < gFnCount; i += 1) {
        unsafe {
          out.writeString("  - " as u8*);
          out.writeBytes(gFnNamePtr[i] as u8*, gFnNameLen[i] as isize);
          out.writeString(": " as u8*);
          out.writeString(highestRungLabel(gFnStack[i], gFnScratch[i], gFnArena[i], gFnHeapRaii[i], gFnRc[i], gFnGc[i]));
          out.writeString(" [stack=" as u8*);
          out.writeDecimalI32(gFnStack[i] + gFnMirStackSlots[i]);
          out.writeString(", scratch=" as u8*);
          out.writeDecimalI32(gFnScratch[i]);
          out.writeString(", arena=" as u8*);
          out.writeDecimalI32(gFnArena[i]);
          out.writeString(", heap=" as u8*);
          out.writeDecimalI32(gFnHeapRaii[i]);
          out.writeString(", rc=" as u8*);
          out.writeDecimalI32(gFnRc[i]);
          out.writeString(", gc=" as u8*);
          out.writeDecimalI32(gFnGc[i]);
          out.writeString("] reason=" as u8*);
          writeSpillReasonsText(out, gFnSpillMask[i]);
          out.writeByte(10);
        }
      }
    }

    // [2] Loop, Fusion & SIMD Remarks
    out.writeString("\n[2] Loop, Fusion & SIMD Remarks\n" as u8*);
    formatMirRemarksText(out, fnFilter);

    // [3] Units & Contract Proofs
    out.writeString("\n[3] Units & Contract Proofs\n" as u8*);
    if (gUnitCount > 0) {
      out.writeString("  Units:\n" as u8*);
      for (let i = 0; i < gUnitCount; i += 1) {
        unsafe {
          out.writeString("    - " as u8*);
          out.writeString(unitKindName(gUnitKind[i]));
          out.writeByte(32);
          out.writeBytes(gUnitNamePtr[i] as u8*, gUnitNameLen[i] as isize);
          out.writeString(": @unit(\"" as u8*);
          out.writeBytes(gUnitStrPtr[i] as u8*, gUnitStrLen[i] as isize);
          out.writeString("\")\n" as u8*);
        }
      }
    } else {
      out.writeString("  Units: (none declared)\n" as u8*);
    }
    if (gFnCount > 0) {
      out.writeString("  Proofs:\n" as u8*);
      for (let i = 0; i < gFnCount; i += 1) {
        unsafe {
          out.writeString("    - " as u8*);
          out.writeBytes(gFnNamePtr[i] as u8*, gFnNameLen[i] as isize);
          out.writeString(": " as u8*);
          out.writeString(proofStatusName(gFnProved[i]));
          out.writeString(" (req=" as u8*);
          out.writeDecimalI32(gFnReqCount[i]);
          out.writeString(", ens=" as u8*);
          out.writeDecimalI32(gFnEnsCount[i]);
          out.writeString(", inv=" as u8*);
          out.writeDecimalI32(gFnInvCount[i]);
          out.writeString(", dec=" as u8*);
          out.writeDecimalI32(gFnDecCount[i]);
          out.writeString(")\n" as u8*);
        }
      }
    }

    // [4] Optional Lowered Dumps
    if (showMir) {
      out.writeString("\n[4] Lowered MIR (--mir)\n" as u8*);
      out.writeBytes(mirDump.data as u8*, mirDump.len as isize);
    }
    if (showX64) {
      out.writeString("\n[4] x86-64 Codegen Summary (--x64)\n" as u8*);
      out.writeString("  Emitted bytes: " as u8*);
      out.writeDecimalI32(x64Bytes);
      out.writeByte(10);
      if (x64Preview.len > 0) {
        out.writeString("  Preview (hex): " as u8*);
        out.writeBytes(x64Preview.data as u8*, x64Preview.len as isize);
        out.writeByte(10);
      }
    }
    if (showWgsl) {
      out.writeString("\n[4] WGSL Output (--wgsl)\n" as u8*);
      out.writeBytes(wgslDump.data as u8*, wgslDump.len as isize);
    }
    if (showLean) {
      out.writeString("\n[4] Lean 4 Output (--lean)\n" as u8*);
      out.writeBytes(leanDump.data as u8*, leanDump.len as isize);
    }
  }

  print(out.data as usize, out.len as usize);
  return 0;
}
