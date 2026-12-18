// SPDX-License-Identifier: AGPL-3.0-or-later
// WebAssembly module emitter (`ir(ssa)` CFG emission + `@symbolic`/`equation` reification).
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import { BUILTIN_STACK_ALLOC, TY_F32, TY_F64, TY_I64, TY_NEVER, TY_U64, TY_VOID } from "../ir/types";
import { emitI32, emitI64, emitName, emitSection, emitStackAllocBody, EmitState, emitU32, nodeInt64Val, wasmValType } from "./encode";
import { getEmitBoundsCheck, scanWasmConcFlags } from "./exprs";

let emitWasmNames: i32 = 0;

export function setEmitWasmNames(enabled: bool): void {
  emitWasmNames = 1 if enabled else 0;
}
import {
  emitElementSection,
  emitFnType,
  emitIndirectTableExport,
  emitTableSection,
} from "./stmts";
import { CheckContext, FieldInfo, StructInfo } from "../ir/symbols";
import { getStackAlignment, getStackAllocLimit } from "../passes/alloc-config";
import { emitSymData, emitWasmSymGetters, SymbolicDataOutput } from "./symbolic";

class TypeInterner {
  sigBuf: ByteBuffer;
  tmpBuf: ByteBuffer;
  offs: i32*;
  lens: i32*;
  hashes: i32*;
  buckets: i32*;
  hashMask: i32;
  count: i32;

  constructor(maxTypes: i32) {
    let cap = maxTypes if maxTypes > 4 else 4;
    let hashCap = 16;
    while (hashCap < cap * 2) hashCap = hashCap * 2;
    this.sigBuf = new ByteBuffer(4096);
    this.tmpBuf = new ByteBuffer(64);
    this.offs = alloc(cap * 4) as i32*;
    this.lens = alloc(cap * 4) as i32*;
    this.hashes = alloc(cap * 4) as i32*;
    this.buckets = alloc(hashCap * 4) as i32*;
    for (let i = 0; i < hashCap; i += 1) {
      this.buckets[i] = -1;
    }
    this.hashMask = hashCap - 1;
    this.count = 0;
  }

  internTmp(): i32 {
    let len = this.tmpBuf.len as i32;
    let data = this.tmpBuf.data;
    let h: u32 = 2166136261 as u32;
    for (let i = 0; i < len; i += 1) {
      h = (h ^ (data[i] as u32)) * (16777619 as u32);
    }
    let h32 = h as i32;
    let sigData = this.sigBuf.data;
    let slot = h32 & this.hashMask;
    while (true) {
      let existing = this.buckets[slot];
      if (existing < 0) break;
      if (this.hashes[existing] == h32 && this.lens[existing] == len) {
        let aOff = this.offs[existing];
        let eq = true;
        for (let bi = 0; bi < len; bi += 1) {
          if (sigData[aOff + bi] != data[bi]) {
            eq = false;
            break;
          }
        }
        if (eq) return existing;
      }
      slot = (slot + 1) & this.hashMask;
    }
    let idx = this.count;
    this.offs[idx] = this.sigBuf.len as i32;
    this.lens[idx] = len;
    this.hashes[idx] = h32;
    this.sigBuf.writeBytes(data, len);
    this.buckets[slot] = idx;
    this.count = idx + 1;
    return idx;
  }

  internFn(fnNode: AstNode): i32 {
    this.tmpBuf.clear();
    emitFnType(this.tmpBuf, fnNode);
    return this.internTmp();
  }

  internI32Sig(paramCount: i32): i32 {
    this.tmpBuf.clear();
    this.tmpBuf.writeByte(0x60);
    emitU32(this.tmpBuf, paramCount);
    for (let i = 0; i < paramCount; i += 1) {
      this.tmpBuf.writeByte(0x7f);
    }
    emitU32(this.tmpBuf, 1);
    this.tmpBuf.writeByte(0x7f);
    return this.internTmp();
  }
}

function fnUsesStackAlloc(
  node: AstNode?,
  fnRetValFlags: u8*,
  totalFns: i32,
  depth: i32
): bool {
  if (node == null) return false;
  if (depth > 512) return true;
  let k = node.kind;
  if (k == NodeKind.Call) {
    let idx = node.resolvedIdx;
    if (idx == BUILTIN_STACK_ALLOC || idx == -55 || idx == -56) return true;
    if (idx >= 0 && idx < totalFns && (fnRetValFlags[idx] as i32) != 0) return true;
  } else if (k == NodeKind.RecordLit && node.op == 1) {
    return true;
  } else if (k == NodeKind.Let && node.right == null && node.intVal > 0) {
    return true;
  }
  if (fnUsesStackAlloc(node.left, fnRetValFlags, totalFns, depth + 1)) return true;
  if (fnUsesStackAlloc(node.right, fnRetValFlags, totalFns, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnUsesStackAlloc(node.extra, fnRetValFlags, totalFns, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnUsesStackAlloc(c, fnRetValFlags, totalFns, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

function fnUsesBuiltinStackAlloc(node: AstNode?, depth: i32): bool {
  if (node == null) return false;
  if (depth > 512) return true;
  let k = node.kind;
  if (k == NodeKind.Call && node.resolvedIdx == BUILTIN_STACK_ALLOC) return true;
  if (fnUsesBuiltinStackAlloc(node.left, depth + 1)) return true;
  if (fnUsesBuiltinStackAlloc(node.right, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnUsesBuiltinStackAlloc(node.extra, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnUsesBuiltinStackAlloc(c, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

function isPoolInternalFn(d: AstNode, allocFnNode: AstNode?): bool {
  let dName = d.nameView();
  return d == allocFnNode ||
    d.hasName(StringView.fromCString("scratchAlloc" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocPool" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocPoolUninit" as usize)) ||
    d.hasName(StringView.fromCString("scratchAllocUninit" as usize)) ||
    d.hasName(StringView.fromCString("allocUninit" as usize)) ||
    dName.endsWith(StringView.fromCString("poolAllocSlow" as usize)) ||
    dName.endsWith(StringView.fromCString("poolCreate" as usize)) ||
    dName.endsWith(StringView.fromCString("getScratchPool" as usize));
}

function fnUsesRmw(node: AstNode?, checkBounds: i32, depth: i32): bool {
  if (node == null) return false;
  if (depth > 512) return true;
  let k = node.kind;
  if (k == NodeKind.Call && (node.resolvedIdx == -50 || node.resolvedIdx == -51)) return true;
  if (checkBounds != 0 && k == NodeKind.Index && node.op == 1) return true;
  if (fnUsesRmw(node.left, checkBounds, depth + 1)) return true;
  if (fnUsesRmw(node.right, checkBounds, depth + 1)) return true;
  if (k != NodeKind.Jump && k != NodeKind.Program && k != NodeKind.Fn) {
    if (fnUsesRmw(node.extra, checkBounds, depth + 1)) return true;
  }
  let c = node.firstChild;
  while (c != null) {
    if (fnUsesRmw(c, checkBounds, depth + 1)) return true;
    c = c.next;
  }
  return false;
}

extend EmitState {
  emitCfgBody(body: AstNode?, labelCount: i32): void {
    let b = this.out;
    b.writeByte(0x41); emitI32(b, 0);
    b.writeByte(0x21); emitU32(b, this.pcLocal);

    b.writeByte(0x02); b.writeByte(0x40); // block ($exit)
    this.blockDepth += 1;
    b.writeByte(0x03); b.writeByte(0x40); // loop ($dispatch)
    this.blockDepth += 1;
    this.cfgDispatchDepth = this.blockDepth;

    let li = 0;
    while (li < labelCount) {
      b.writeByte(0x20); emitU32(b, this.pcLocal);
      b.writeByte(0x41); emitI32(b, li);
      b.writeByte(0x46); // i32.eq
      b.writeByte(0x04); b.writeByte(0x40); // if (void)
      this.blockDepth += 1;

      let s = body.firstChild if body != null else null;
      let emitting = false;
      while (s != null) {
        if (s.kind == NodeKind.Label) {
          if (s.resolvedIdx == li) emitting = true;
          else if (emitting) break;
        } else if (emitting) {
          this.emitStmt(s);
        }
        s = s.next;
      }

      b.writeByte(0x0b);
      this.blockDepth -= 1;
      li += 1;
    }

    b.writeByte(0x0b);
    this.blockDepth -= 1;
    b.writeByte(0x0b);
    this.blockDepth -= 1;
  }
}

function isDeclManagedWasm(checkCtx: CheckContext?, decl: AstNode): bool {
  if (checkCtx != null) {
    let sc = checkCtx.firstStruct;
    while (sc != 0) {
      let si = sc as StructInfo;
      if (si.nodePtr == decl) return si.isManaged != 0;
      sc = si.next;
    }
  }
  return decl.kind == NodeKind.Class;
}

// memFlags: bit0 = shared memory (threads), bit1 = import memory, bit2 = library mode.
function emitWasmModule(
  prog: AstNode,
  checkCtx: CheckContext?,
  memFlags: i32,
  wasmGc: i32,
  customHeapBase: i32
): ByteBuffer {
  let sharedMem = 1 if (memFlags & 1) != 0 else 0;
  let importMem = 1 if (memFlags & 3) != 0 else 0;
  let libMode = 1 if (memFlags & 4) != 0 else 0;
  let omitMemExport = 1 if (importMem != 0 && libMode != 0) else 0;
  let outPtr = new ByteBuffer(65536);

  let symCount = 0;
  if (checkCtx != null) {
    symCount = checkCtx.symBlockCount;
  }
  let extraSymFns = 6 if symCount > 0 else 0;

  outPtr.writeByte(0x00); outPtr.writeByte(0x61); outPtr.writeByte(0x73); outPtr.writeByte(0x6d);
  outPtr.writeByte(0x01); outPtr.writeByte(0x00); outPtr.writeByte(0x00); outPtr.writeByte(0x00);

  let concFlags = scanWasmConcFlags(prog, 0);
  let usesSharedThreads = 1 if (sharedMem != 0 && (concFlags & 2) != 0) else 0;
  let emitTable = 1 if ((concFlags & 1) != 0 || usesSharedThreads != 0) else 0;
  let threadImpCount = 2 if usesSharedThreads != 0 else 0;

  let totalFns = extraSymFns;
  let defFns = extraSymFns;
  let importCount = 0;
  let globalCount = 0;
  let exportCount = (0 if omitMemExport != 0 else 1) + extraSymFns + emitTable;

  let gcStructCount = 0;
  let d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn) {
      totalFns += 1;
      if ((d.op & 2) != 0) importCount += 1;
      else defFns += 1;
      if ((d.op & 1) != 0) exportCount += 1;
    } else if (d.kind == NodeKind.GlobalLet) {
      globalCount += 1;
    } else if (wasmGc != 0 && (d.kind == NodeKind.Class || d.kind == NodeKind.Struct || d.kind == NodeKind.Entity || d.kind == NodeKind.Metaclass) && isDeclManagedWasm(checkCtx, d)) {
      gcStructCount += 1;
    }
    d = d.next;
  }

  let totalWithThreads = totalFns + threadImpCount;
  let fnRetValFlagsCount = totalFns;
  let fnRetValFlags = alloc((fnRetValFlagsCount if fnRetValFlagsCount > 0 else 1) as usize) as u8*;
  for (let fi = 0; fi < fnRetValFlagsCount; fi += 1) {
    fnRetValFlags[fi] = 0 as u8;
  }
  let fnTypeIndices = alloc(((totalWithThreads if totalWithThreads > 0 else 1) * 4) as usize) as i32*;
  let interner = new TypeInterner(totalWithThreads + 5);

  // 1. Type section (deduplicated function signatures, followed by optional WASM-GC struct types)
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && (d.op & 2) != 0) {
      fnTypeIndices[d.resolvedIdx] = interner.internFn(d);
    }
    d = d.next;
  }
  if (usesSharedThreads != 0) {
    // host_thread_spawn: (i32, i32) -> i32; host_thread_id: () -> i32
    fnTypeIndices[importCount] = interner.internI32Sig(2);
    fnTypeIndices[importCount + 1] = interner.internI32Sig(0);
  }
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && (d.op & 2) == 0) {
      fnTypeIndices[d.resolvedIdx + threadImpCount] = interner.internFn(d);
      if ((d.intVal64 as i32) > 0 && d.resolvedIdx >= 0 && d.resolvedIdx < fnRetValFlagsCount) {
        fnRetValFlags[d.resolvedIdx] = 1 as u8;
      }
    }
    d = d.next;
  }

  // Locate 1-arg `alloc(n): usize` and `scratchAlloc(n): usize` so heap/stack-spill share the program's pools.
  let allocFnNode: AstNode? = null;
  let allocFnIdx: i32 = -1;
  let scratchAllocFnIdx: i32 = -1;
  if (defFns > extraSymFns) {
    let scanDefIdx: i32 = 0;
    let sd = prog.firstChild;
    while (sd != null) {
      if (sd.kind == NodeKind.Fn && (sd.op & 2) == 0) {
        let sfc = sd.firstChild;
        if (sfc != null && sfc.next == null) {
          if (allocFnIdx < 0 && sd.hasName(StringView.fromCString("alloc" as usize))) {
            allocFnNode = sd;
            allocFnIdx = importCount + threadImpCount + scanDefIdx;
          } else if (scratchAllocFnIdx < 0 && sd.hasName(StringView.fromCString("scratchAlloc" as usize))) {
            scratchAllocFnIdx = importCount + threadImpCount + scanDefIdx;
          }
        }
        scanDefIdx += 1;
      }
      sd = sd.next;
    }
  }

  let anyNonPoolUsesBuiltinStackAlloc = false;
  if (defFns > extraSymFns) {
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && (d.op & 2) == 0) {
        if (!isPoolInternalFn(d, allocFnNode) && fnUsesBuiltinStackAlloc(d.right, 0)) {
          anyNonPoolUsesBuiltinStackAlloc = true;
          break;
        }
      }
      d = d.next;
    }
  }

  let hasStackAllocHelper = 1 if (defFns > extraSymFns && anyNonPoolUsesBuiltinStackAlloc) else 0;
  let stackAllocHelperIdx = (totalWithThreads - extraSymFns) if hasStackAllocHelper != 0 else -1;
  if (hasStackAllocHelper != 0) {
    totalFns += 1;
    defFns += 1;
    totalWithThreads += 1;
  }

  let symGetterTypeIdx = 0;
  if (symCount > 0) {
    symGetterTypeIdx = interner.internI32Sig(0);
  }
  let stackAllocHelperTypeIdx = 0;
  if (hasStackAllocHelper != 0) {
    stackAllocHelperTypeIdx = interner.internI32Sig(1);
  }
  let typeCall1Idx = -1;
  let typeCallRangeIdx = -1;
  if (emitTable != 0) {
    typeCall1Idx = interner.internI32Sig(1);
    typeCallRangeIdx = interner.internI32Sig(3);
  }

  let typeSec = new ByteBuffer(1024);
  emitU32(typeSec, interner.count + gcStructCount);
  if (interner.sigBuf.len > 0) {
    typeSec.writeBytes(interner.sigBuf.data, interner.sigBuf.len);
  }
  if (wasmGc != 0 && gcStructCount > 0) {
    d = prog.firstChild;
    while (d != null) {
      if ((d.kind == NodeKind.Class || d.kind == NodeKind.Struct || d.kind == NodeKind.Entity || d.kind == NodeKind.Metaclass) && isDeclManagedWasm(checkCtx, d)) {
        typeSec.writeByte(0x5f); // WASM-GC struct type constructor
        let fc = 0;
        let ch = d.firstChild;
        while (ch != null) {
          let ck = ch.kind;
          if (ck == NodeKind.Field || ck == NodeKind.Prop) fc += 1;
          ch = ch.next;
        }
        emitU32(typeSec, fc);
        let stPtr: usize = 0;
        if (checkCtx != null) {
          let sc = checkCtx.firstStruct;
          while (sc != 0) {
            let si = sc as StructInfo;
            if (si.nodePtr == d) { stPtr = sc; break; }
            sc = si.next;
          }
        }
        if (stPtr != 0) {
          let fPtr = (stPtr as StructInfo).firstField;
          while (fPtr != 0) {
            let fi = fPtr as FieldInfo;
            typeSec.writeByte(wasmValType(fi.typeId));
            typeSec.writeByte(0x01); // mut: var
            fPtr = fi.next;
          }
        } else {
          for (let fi = 0; fi < fc; fi++) {
            typeSec.writeByte(0x7f);
            typeSec.writeByte(0x01);
          }
        }
      }
      d = d.next;
    }
  }
  emitSection(outPtr, 1, typeSec);

  // 2. Import section
  if (importCount > 0 || threadImpCount > 0 || importMem != 0) {
    let impSec = new ByteBuffer(1024);
    emitU32(impSec, importCount + threadImpCount + (1 if importMem != 0 else 0));
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && (d.op & 2) != 0) {
        let mPtr = "env" as usize;
        let mLen = 3;
        let an = d.typeNode;
        while (an != null) {
          if (an.extLen > 0 && (an.extPtr != d.extPtr || an.extLen != d.extLen)) {
            mPtr = an.extPtr;
            mLen = an.extLen;
            break;
          }
          an = an.next;
        }
        emitName(impSec, mPtr as u8*, mLen);
        let nPtr = d.extPtr if d.extLen > 0 else d.namePtr;
        let nLen = d.extLen if d.extLen > 0 else d.nameLen;
        emitName(impSec, nPtr as u8*, nLen);
        impSec.writeByte(0x00);
        emitU32(impSec, fnTypeIndices[d.resolvedIdx]);
      }
      d = d.next;
    }
    if (usesSharedThreads != 0) {
      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_spawn" as u8*, 17);
      impSec.writeByte(0x00);
      emitU32(impSec, fnTypeIndices[importCount]);

      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "host_thread_id" as u8*, 14);
      impSec.writeByte(0x00);
      emitU32(impSec, fnTypeIndices[importCount + 1]);
    }
    if (importMem != 0) {
      emitName(impSec, "env" as u8*, 3);
      emitName(impSec, "memory" as u8*, 6);
      impSec.writeByte(0x02); // memory import
      if (sharedMem != 0) {
        impSec.writeByte(0x03); // shared + max
        emitU32(impSec, 16);
        emitU32(impSec, 1024);
      } else {
        impSec.writeByte(0x00); // unshared min pages
        emitU32(impSec, 16);
      }
    }
    emitSection(outPtr, 2, impSec);
  }

  // 3. Function section
  if (defFns > 0) {
    let fnSec = new ByteBuffer(512);
    emitU32(fnSec, defFns);
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && (d.op & 2) == 0) {
        emitU32(fnSec, fnTypeIndices[d.resolvedIdx + threadImpCount]);
      }
      d = d.next;
    }
    if (hasStackAllocHelper != 0) {
      emitU32(fnSec, stackAllocHelperTypeIdx);
    }
    if (symCount > 0) {
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
      emitU32(fnSec, symGetterTypeIdx);
    }
    emitSection(outPtr, 3, fnSec);
  }

  // 4. Table section
  if (emitTable != 0 && totalWithThreads > 0) emitTableSection(outPtr, totalWithThreads);

  // Data segment buffer
  let dataBuf = new ByteBuffer(4096);
  if (checkCtx != null) {
    let sPtr = checkCtx.firstStr;
    while (sPtr != 0) {
      let s = sPtr as StringLiteralEntry;
      dataBuf.writeBytes(s.ptr as u8*, s.len);
      dataBuf.writeByte(0);
      sPtr = s.next;
    }
  }

  let symPtrAddr: usize = 0;
  let propPtrAddr: usize = 0;
  let propCount = 0;
  let annPtrAddr: usize = 0;
  let annCount = 0;
  if (symCount > 0) {
    let symOut = SymbolicDataOutput { symPtrAddr: 0, propPtrAddr: 0, propCount: 0, annPtrAddr: 0, annCount: 0 };
    emitSymData(prog, dataBuf, symCount, symOut);
    symPtrAddr = symOut.symPtrAddr;
    propPtrAddr = symOut.propPtrAddr;
    propCount = symOut.propCount;
    annPtrAddr = symOut.annPtrAddr;
    annCount = symOut.annCount;
  }
  let totalDataLen = dataBuf.len;
  let stackBase = (1024 + totalDataLen + 7) & ~7;
  if (stackBase < 65536) stackBase = 65536;
  let stackLimit = stackBase + 262144; // 256 KiB shadow stack for value structs & error returns
  let bumpStart = stackLimit;
  if (customHeapBase > bumpStart) bumpStart = (customHeapBase + 7) & ~7;

  // 5. Memory section (omitted when importing memory from env.memory)
  if (importMem == 0) {
    let memSec = new ByteBuffer(16);
    emitU32(memSec, 1);
    memSec.writeByte(0x00);
    let minPages = (stackLimit + 65535) / 65536;
    if (minPages < 16) minPages = 16;
    emitU32(memSec, minPages);
    emitSection(outPtr, 5, memSec);
  }

  // 6. Global section
  let globSec = new ByteBuffer(256);
  emitU32(globSec, globalCount + 2);
  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.GlobalLet) {
      let gTy = d.resolvedType;
      globSec.writeByte(wasmValType(gTy));
      globSec.writeByte(0x01);
      if (gTy == TY_F64) {
        globSec.writeByte(0x44);
        let fInit = 0.0;
        let dr = d.right;
        if (dr != null && dr.kind == NodeKind.Float) fInit = dr.floatVal;
        globSec.writeF64(fInit);
      } else if (gTy == TY_F32) {
        globSec.writeByte(0x43);
        let fInit32 = 0.0;
        let dr = d.right;
        if (dr != null && dr.kind == NodeKind.Float) fInit32 = dr.floatVal;
        globSec.writeF32(fInit32);
      } else if (gTy == TY_I64 || gTy == TY_U64) {
        globSec.writeByte(0x42);
        let iInit64 = 0i64;
        let gInitNode64 = d.right;
        while (gInitNode64 != null && gInitNode64.kind == NodeKind.Cast) {
          gInitNode64 = gInitNode64.left;
        }
        if (gInitNode64 != null) {
          if (gInitNode64.kind == NodeKind.Int) {
            iInit64 = nodeInt64Val(gInitNode64);
          } else if (gInitNode64.kind == NodeKind.Bool) {
            iInit64 = gInitNode64.intVal as i64;
          } else {
            let gl = gInitNode64.left;
            if (gInitNode64.kind == NodeKind.Unary && gInitNode64.op == TK_MINUS && gl != null && gl.kind == NodeKind.Int) {
              iInit64 = (0i64) - nodeInt64Val(gl);
            }
          }
        }
        emitI64(globSec, iInit64);
      } else {
        globSec.writeByte(0x41);
        let iInit = 0;
        let gInitNode = d.right;
        while (gInitNode != null && gInitNode.kind == 40) {
          gInitNode = gInitNode.left;
        }
        if (gInitNode != null && (gInitNode.kind == 30 || gInitNode.kind == 31)) {
          iInit = gInitNode.intVal;
        }
        emitI32(globSec, iInit);
      }
      globSec.writeByte(0x0b);
    }
    d = d.next;
  }
  globSec.writeByte(0x7f); globSec.writeByte(0x01);
  globSec.writeByte(0x41); emitI32(globSec, bumpStart); globSec.writeByte(0x0b);
  globSec.writeByte(0x7f); globSec.writeByte(0x01);
  globSec.writeByte(0x41); emitI32(globSec, stackBase); globSec.writeByte(0x0b);
  emitSection(outPtr, 6, globSec);

  // 7. Export section
  if (exportCount > 0) {
    let expSec = new ByteBuffer(1024);
    emitU32(expSec, exportCount);
    if (omitMemExport == 0) {
      emitName(expSec, "memory" as u8*, 6);
      expSec.writeByte(0x02);
      emitU32(expSec, 0);
    }

  d = prog.firstChild;
  while (d != null) {
    if (d.kind == NodeKind.Fn && (d.op & 1) != 0) {
      emitName(expSec, d.namePtr as u8*, d.nameLen);
      expSec.writeByte(0x00);
      emitU32(expSec, d.resolvedIdx + threadImpCount);
    }
    d = d.next;
  }
  if (emitTable != 0) emitIndirectTableExport(expSec);
  if (symCount > 0) {
    emitName(expSec, "__ms_sym_ptr" as u8*, 12); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 6);
    emitName(expSec, "__ms_sym_count" as u8*, 14); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 5);
    emitName(expSec, "__ms_prop_ptr" as u8*, 13); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 4);
    emitName(expSec, "__ms_prop_count" as u8*, 15); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 3);
    emitName(expSec, "__ms_ann_ptr" as u8*, 12); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 2);
    emitName(expSec, "__ms_ann_count" as u8*, 14); expSec.writeByte(0x00); emitU32(expSec, totalWithThreads - 1);
  }
    emitSection(outPtr, 7, expSec);
  }

  // 9. Element section
  if (emitTable != 0 && totalWithThreads > 0) emitElementSection(outPtr, totalWithThreads);

  // 10. Code section
  if (defFns > 0) {
    let stackAllocLimit = getStackAllocLimit();
    let stackAlign = getStackAlignment();
    let checkBounds = getEmitBoundsCheck();
    let localTypes = new ByteBuffer(64);
    let codeSec = new ByteBuffer(65536);
    emitU32(codeSec, defFns);
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && (d.op & 2) == 0) {
        let bodyBuf = new ByteBuffer(8192);
        let dName = d.nameView();
        let isClosureBox = dName.startsWith(StringView.fromCString("_lmb_" as usize));
        let isPoolInternal = isPoolInternalFn(d, allocFnNode);
        let useHelper = hasStackAllocHelper != 0 && !isPoolInternal;
        let usesPcFlag = d.extLen > 0;
        let usesRmwFlag = fnUsesRmw(d.right, checkBounds, 0);
        let usesStackSzFlag = false if useHelper else fnUsesBuiltinStackAlloc(d.right, 0);
        let retValSz = d.intVal64 as i32;
        let needsSpSaveFlag = 1 if (retValSz > 0 || (!isClosureBox && fnUsesStackAlloc(d.right, fnRetValFlags, fnRetValFlagsCount, 0))) else 0;

        let paramCount = 0;
        let p = d.firstChild;
        while (p != null) {
          paramCount += 1;
          p = p.next;
        }
        let extraLocals = d.intVal - paramCount;
        localTypes.clear();
        if (extraLocals > 0 && d.extPtr != 0) {
          let li = paramCount;
          while (li < d.intVal) {
            let lTy = (d.extPtr as i32*)[li];
            localTypes.writeByte(wasmValType(lTy));
            li += 1;
          }
        }
        let nextLoc = d.intVal;
        let scLoc = nextLoc;
        localTypes.writeByte(0x7f); // scratch i32
        nextLoc += 1;
        let pcLoc = -1;
        if (usesPcFlag) {
          pcLoc = nextLoc;
          localTypes.writeByte(0x7f); // cfg pc i32
          nextLoc += 1;
        }
        let rmwPtrLoc = -1;
        let rmw32Loc = -1;
        let rmw64Loc = -1;
        if (usesRmwFlag) {
          rmwPtrLoc = nextLoc;
          rmw32Loc = nextLoc + 1;
          rmw64Loc = nextLoc + 4;
          localTypes.writeByte(0x7f); // rmw ptr i32
          localTypes.writeByte(0x7f); // rmw val32 i32
          localTypes.writeByte(0x7f); // rmw old32 i32
          localTypes.writeByte(0x7f); // rmw des32 i32
          localTypes.writeByte(0x7e); // rmw val64 i64
          localTypes.writeByte(0x7e); // rmw old64 i64
          localTypes.writeByte(0x7e); // rmw des64 i64
          nextLoc += 7;
        }
        let savedSpLoc = -1;
        if (needsSpSaveFlag != 0) {
          savedSpLoc = nextLoc;
          localTypes.writeByte(0x7f); // savedSp i32
          nextLoc += 1;
        }
        let stackSzLoc = -1;
        if (usesStackSzFlag) {
          stackSzLoc = nextLoc;
          localTypes.writeByte(0x7f); // stackSz i32
          nextLoc += 1;
        }

        let ltLen = localTypes.len as i32;
        let ltData = localTypes.data;
        let runPairCount = 0;
        let rIdx = 0;
        while (rIdx < ltLen) {
          let curTy = ltData[rIdx];
          runPairCount += 1;
          rIdx += 1;
          while (rIdx < ltLen && ltData[rIdx] == curTy) {
            rIdx += 1;
          }
        }
        emitU32(bodyBuf, runPairCount);
        rIdx = 0;
        while (rIdx < ltLen) {
          let curTy = ltData[rIdx];
          let runCount = 1;
          rIdx += 1;
          while (rIdx < ltLen && ltData[rIdx] == curTy) {
            runCount += 1;
            rIdx += 1;
          }
          emitU32(bodyBuf, runCount);
          bodyBuf.writeByte(curTy as i32);
        }

        let stPtr = alloc(sizeof(EmitState));
        let st = stPtr as EmitState;
        st.out = bodyBuf;
        st.blockDepth = 0;
        st.scratchLocal = scLoc;
        st.bumpGlobalIdx = globalCount;
        st.allocFnIdx = -1 if d == allocFnNode else allocFnIdx;
        st.scratchAllocFnIdx = -1 if isPoolInternal else scratchAllocFnIdx;
        st.spGlobalIdx = globalCount + 1;
        st.stackLimit = stackLimit;
        st.stackAllocLimit = stackAllocLimit;
        st.stackAlign = stackAlign;
        st.savedSpLocal = savedSpLoc;
        st.stackSzLocal = stackSzLoc;
        st.stackAllocHelperIdx = stackAllocHelperIdx if useHelper else -1;
        st.retValueSize = d.intVal64 as i32;
        st.needsSpSave = needsSpSaveFlag;
        if (usesRmwFlag) {
          st.hasExplicitRmwLocals = 1;
          st.rmwPtrLocal = rmwPtrLoc;
          st.rmw32BaseLocal = rmw32Loc;
          st.rmw64BaseLocal = rmw64Loc;
        } else {
          st.hasExplicitRmwLocals = 0;
        }
        if (st.needsSpSave != 0) {
          bodyBuf.writeByte(0x23); emitU32(bodyBuf, st.spGlobalIdx);
          bodyBuf.writeByte(0x21); emitU32(bodyBuf, st.savedSpLocal);
        }
        st.pcLocal = pcLoc;
        st.symPtrAddr = symPtrAddr as i32;
        st.symCount = symCount;
        st.propPtrAddr = propPtrAddr as i32;
        st.propCount = propCount;
        st.impCount = importCount;
        st.threadShift = threadImpCount;
        st.spawnFnIdx = importCount if usesSharedThreads != 0 else -1;
        st.tidFnIdx = importCount + 1 if usesSharedThreads != 0 else -1;
        st.typeCall1Idx = typeCall1Idx;
        st.typeCallRangeIdx = typeCallRangeIdx;
        if (d.extLen > 0) {
          st.emitCfgBody(d.right, d.extLen);
        } else {
          st.emitStmt(d.right);
        }
        if (st.needsSpSave != 0) {
          bodyBuf.writeByte(0x20); emitU32(bodyBuf, st.savedSpLocal);
          bodyBuf.writeByte(0x24); emitU32(bodyBuf, st.spGlobalIdx);
        }
        if (d.resolvedType == TY_F64) {
          bodyBuf.writeByte(0x44); bodyBuf.writeF64(0.0);
        } else if (d.resolvedType == TY_F32) {
          bodyBuf.writeByte(0x43); bodyBuf.writeF32(0.0);
        } else if (d.resolvedType == TY_I64 || d.resolvedType == TY_U64) {
          bodyBuf.writeByte(0x42); emitI32(bodyBuf, 0);
        } else if (d.resolvedType == TY_NEVER) {
          bodyBuf.writeByte(0x00);
        } else if (d.resolvedType != TY_VOID) {
          bodyBuf.writeByte(0x41); emitI32(bodyBuf, 0);
        }
        bodyBuf.writeByte(0x0b);

        emitU32(codeSec, bodyBuf.len);
        codeSec.writeBytes(bodyBuf.data, bodyBuf.len);
      }
      d = d.next;
    }
    if (hasStackAllocHelper != 0) {
      let helperBuf = new ByteBuffer(256);
      emitU32(helperBuf, 1); // 1 local run
      emitU32(helperBuf, 1);
      helperBuf.writeByte(0x7f); // local 1: scratch i32
      let helperSpillFn = scratchAllocFnIdx if scratchAllocFnIdx >= 0 else allocFnIdx;
      emitStackAllocBody(
        helperBuf,
        0,
        1,
        globalCount + 1,
        globalCount,
        stackLimit,
        stackAllocLimit,
        stackAlign,
        helperSpillFn,
        true
      );
      helperBuf.writeByte(0x0b);
      emitU32(codeSec, helperBuf.len);
      codeSec.writeBytes(helperBuf.data, helperBuf.len);
    }
    if (symCount > 0) {
      emitWasmSymGetters(codeSec, symPtrAddr, symCount, propPtrAddr, propCount, annPtrAddr, annCount);
    }
    emitSection(outPtr, 10, codeSec);
  }

  // 11. Data section
  if (totalDataLen > 0) {
    let dataSec = new ByteBuffer(totalDataLen + 32);
    emitU32(dataSec, 1);
    dataSec.writeByte(0x00);
    dataSec.writeByte(0x41);
    emitI32(dataSec, 1024);
    dataSec.writeByte(0x0b);
    emitU32(dataSec, totalDataLen);
    dataSec.writeBytes(dataBuf.data, totalDataLen);
    emitSection(outPtr, 11, dataSec);
  }

  // 0. Custom "name" section (subsection 1: function names for profiling & stack traces, gated on --emit-names / --debug)
  if (emitWasmNames != 0 && totalWithThreads > 0) {
    let fnNamesSub = new ByteBuffer(2048);
    emitU32(fnNamesSub, totalWithThreads);
    let nIdx = 0;
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && (d.op & 2) != 0) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, d.namePtr as u8*, d.nameLen);
        nIdx += 1;
      }
      d = d.next;
    }
    if (usesSharedThreads != 0) {
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_spawn" as u8*, 17); nIdx += 1;
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "host_thread_id" as u8*, 14); nIdx += 1;
    }
    d = prog.firstChild;
    while (d != null) {
      if (d.kind == NodeKind.Fn && (d.op & 2) == 0) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, d.namePtr as u8*, d.nameLen);
        nIdx += 1;
      }
      d = d.next;
    }
    if (hasStackAllocHelper != 0) {
      emitU32(fnNamesSub, nIdx);
      emitName(fnNamesSub, "__ms_stack_alloc" as u8*, 16);
      nIdx += 1;
    }
    if (symCount > 0) {
      for (let si = 0; si < 6; si += 1) {
        emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, "_sym" as u8*, 4); nIdx += 1;
      }
    }
    let nameSec = new ByteBuffer(2048);
    emitName(nameSec, "name" as u8*, 4);
    nameSec.writeByte(0x01); // subsection 1: function names
    emitU32(nameSec, fnNamesSub.len);
    nameSec.writeBytes(fnNamesSub.data, fnNamesSub.len);
    emitSection(outPtr, 0, nameSec);
  }

  return outPtr;
}

export function emitWasmTier1(prog: AstNode, checkCtx: CheckContext?): ByteBuffer {
  return emitWasmModule(prog, checkCtx, 0, 0, 0);
}
