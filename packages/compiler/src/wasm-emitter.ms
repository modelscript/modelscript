// SPDX-License-Identifier: AGPL-3.0-or-later
// Tier-1 WASM Emitter: reuses core WASM encoding from `../src/wasm-emitter`
// and adds `ir(ssa)` CFG emission + `@symbolic`/`equation` reification (`./sym-emitter`).
import { alloc } from "../stage0/arena";
import {
  AstNode,
  NK_BOOL,
  NK_CAST,
  NK_CLASS,
  NK_ENTITY,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_GLOBAL_LET,
  NK_INT,
  NK_LABEL,
  NK_METACLASS,
  NK_PROP,
  NK_STR,
  NK_STRUCT,
  NK_UNARY,
} from "../stage0/ast";
import { CheckContext, FieldInfo, StrEntry, StructInfo, TY_F32, TY_F64, TY_I64, TY_U64, TY_VOID } from "../stage0/checker";
import { TK_MINUS } from "../stage0/lexer";
import {
  QUERY_DUR_LOW,
  queryBeginCompute,
  queryCheckMemo,
  queryEndCompute,
  queryGetInputPtr,
  queryHashLo,
  queryMemoValLen,
  queryMemoValPtr,
  querySetInput,
} from "../std/incremental/query";
import {
  ByteBuf,
  emitByte,
  emitBytes,
  emitElementSection,
  emitF32,
  emitF64,
  emitFnType,
  emitI32,
  emitI64,
  emitIndirectTableExport,
  emitIndirectTypes,
  emitName,
  emitSection,
  EmitState,
  emitStmt,
  emitTableSection,
  emitU32,
  newBuf,
  nodeInt64Val,
  scanWasmConcFlags,
  wasmValType,
} from "../stage0/wasm-emitter";
import { emitSymData, emitWasmSymGetters } from "./sym-emitter";

function emitCfgBody(st: EmitState, bodyPtr: usize, labelCount: i32): void {
  let b = st.out;
  emitByte(b, 0x41); emitI32(b, 0);
  emitByte(b, 0x21); emitU32(b, st.pcLocal);

  emitByte(b, 0x02); emitByte(b, 0x40); // block ($exit)
  st.blockDepth += 1;
  emitByte(b, 0x03); emitByte(b, 0x40); // loop ($dispatch)
  st.blockDepth += 1;
  st.cfgDispatchDepth = st.blockDepth;

  let li = 0;
  while (li < labelCount) {
    emitByte(b, 0x20); emitU32(b, st.pcLocal);
    emitByte(b, 0x41); emitI32(b, li);
    emitByte(b, 0x46); // i32.eq
    emitByte(b, 0x04); emitByte(b, 0x40); // if (void)
    st.blockDepth += 1;

    let cur = changetype<AstNode>(bodyPtr).firstChild;
    let emitting = false;
    while (cur != 0) {
      let s = changetype<AstNode>(cur);
      if (s.kind == NK_LABEL) {
        if (s.resolvedIdx == li) emitting = true;
        else if (emitting) break;
      } else if (emitting) {
        emitStmt(st, cur);
      }
      cur = s.next;
    }

    emitByte(b, 0x0b);
    st.blockDepth -= 1;
    li += 1;
  }

  emitByte(b, 0x0b);
  st.blockDepth -= 1;
  emitByte(b, 0x0b);
  st.blockDepth -= 1;
}

@unsafe
function writePaddedI32Leb5(bufPtr: usize, off: i32, val: i32): void {
  store<u8>(bufPtr + (off as usize), ((val & 0x7f) | 0x80) as u8);
  store<u8>(bufPtr + ((off + 1) as usize), (((val >> 7) & 0x7f) | 0x80) as u8);
  store<u8>(bufPtr + ((off + 2) as usize), (((val >> 14) & 0x7f) | 0x80) as u8);
  store<u8>(bufPtr + ((off + 3) as usize), (((val >> 21) & 0x7f) | 0x80) as u8);
  store<u8>(bufPtr + ((off + 4) as usize), ((val >> 28) & 0x07) as u8);
}

function collectStrNodes(nodePtr: usize, outArr: ptr<usize>, maxCnt: i32, cntPtr: ptr<i32>, depth: i32): void {
  if (nodePtr == 0 || depth > 128) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_STR) {
    let idx: i32 = cntPtr[0];
    if (idx < maxCnt) outArr[idx] = nodePtr;
    cntPtr[0] = idx + 1;
  }
  collectStrNodes(n.left, outArr, maxCnt, cntPtr, depth + 1);
  collectStrNodes(n.right, outArr, maxCnt, cntPtr, depth + 1);
  collectStrNodes(n.extra, outArr, maxCnt, cntPtr, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    collectStrNodes(ch, outArr, maxCnt, cntPtr, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
}

@unsafe
function hashAstSubtree(nodePtr: usize, h: i32, strCountOut: ptr<i32>, scratch8: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 128) return h;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_STR) store<i32>(strCountOut, load<i32>(strCountOut) + 1);
  h = (h ^ n.kind) * 16777619;
  h = (h ^ n.op) * 16777619;
  h = (h ^ n.intVal) * 16777619;
  h = (h ^ n.resolvedType) * 16777619;
  // Do not mix NK_STR.resolvedIdx (data offset) into AST hash so cross-function string shifts stay relocatable.
  if (n.kind != NK_STR) h = (h ^ n.resolvedIdx) * 16777619;
  h = (h ^ n.extLen) * 16777619;
  store<i64>(scratch8, n.intVal64);
  h = (h ^ load<i32>(scratch8)) * 16777619;
  h = (h ^ load<i32>(scratch8 + 4)) * 16777619;
  store<f64>(scratch8, n.floatVal);
  h = (h ^ load<i32>(scratch8)) * 16777619;
  h = (h ^ load<i32>(scratch8 + 4)) * 16777619;
  if (n.namePtr != 0 && n.nameLen > 0) {
    h = (h ^ queryHashLo(n.namePtr, n.nameLen)) * 16777619;
  }
  h = hashAstSubtree(n.left, h, strCountOut, scratch8, depth + 1);
  h = hashAstSubtree(n.right, h, strCountOut, scratch8, depth + 1);
  h = hashAstSubtree(n.extra, h, strCountOut, scratch8, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    h = hashAstSubtree(ch, h, strCountOut, scratch8, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
  return h;
}

function computeProgLayoutHash(progPtr: usize, symCount: i32, globalCount: i32): i32 {
  let h: i32 = ((symCount + 1) * 16777619) ^ (globalCount * 2246822519);
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    h = (h ^ d.kind ^ (d.resolvedIdx * 31) ^ (d.resolvedType * 131) ^ d.op) * 16777619;
    if (d.namePtr != 0 && d.nameLen > 0) {
      h = (h ^ queryHashLo(d.namePtr, d.nameLen)) * 16777619;
    }
    cur = d.next;
  }
  return h;
}

function isDeclManagedWasm(progPtr: usize, declPtr: usize): bool {
  let prog = changetype<AstNode>(progPtr);
  if (prog.extra != 0) {
    let sc: usize = changetype<CheckContext>(prog.extra).firstStruct;
    while (sc != 0) {
      let si = changetype<StructInfo>(sc);
      if (si.nodePtr == declPtr) return si.isManaged != 0;
      sc = si.next;
    }
  }
  return changetype<AstNode>(declPtr).kind == NK_CLASS;
}

@unsafe
function emitWasmTier1Impl(
  progPtr: usize,
  outLenPtr: usize,
  queryDb: usize,
  outHitsPtr: usize,
  outMissesPtr: usize,
  memFlags: i32,
  wasmGc: i32,
  customHeapBase: i32
): usize {
  let sharedMem: i32 = (memFlags & 1) != 0 ? 1 : 0;
  let importMem: i32 = (memFlags & 3) != 0 ? 1 : 0;
  let libMode: i32 = (memFlags & 4) != 0 ? 1 : 0;
  let omitMemExport: i32 = (importMem != 0 && libMode != 0) ? 1 : 0;
  let prog = changetype<AstNode>(progPtr);
  let outPtr = newBuf(65536);
  if (outHitsPtr != 0) store<i32>(outHitsPtr, 0);
  if (outMissesPtr != 0) store<i32>(outMissesPtr, 0);

  let symCount = 0;
  if (prog.extra != 0) {
    symCount = changetype<CheckContext>(prog.extra).symBlockCount;
  }
  let extraSymFns = symCount > 0 ? 6 : 0;

  emitByte(outPtr, 0x00); emitByte(outPtr, 0x61); emitByte(outPtr, 0x73); emitByte(outPtr, 0x6d);
  emitByte(outPtr, 0x01); emitByte(outPtr, 0x00); emitByte(outPtr, 0x00); emitByte(outPtr, 0x00);

  let concFlags: i32 = scanWasmConcFlags(progPtr, 0);
  let usesSharedThreads: i32 = (sharedMem != 0 && (concFlags & 2) != 0) ? 1 : 0;
  let emitTable: i32 = ((concFlags & 1) != 0 || usesSharedThreads != 0) ? 1 : 0;
  let threadImpCount: i32 = usesSharedThreads != 0 ? 2 : 0;

  let totalFns = extraSymFns;
  let defFns = extraSymFns;
  let importCount = 0;
  let globalCount = 0;
  let exportCount = (omitMemExport != 0 ? 0 : 1) + extraSymFns + emitTable;

  let gcStructCount: i32 = 0;
  let cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN) {
      totalFns += 1;
      if ((d.op & 2) != 0) importCount += 1;
      else defFns += 1;
      if ((d.op & 1) != 0) exportCount += 1;
    } else if (d.kind == NK_GLOBAL_LET) {
      globalCount += 1;
    } else if (wasmGc != 0 && (d.kind == NK_CLASS || d.kind == NK_STRUCT || d.kind == NK_ENTITY || d.kind == NK_METACLASS) && isDeclManagedWasm(progPtr, cur)) {
      gcStructCount += 1;
    }
    cur = d.next;
  }

  let totalWithThreads: i32 = totalFns + threadImpCount;

  // 1. Type section
  let typeSec = newBuf(1024);
  emitU32(typeSec, totalWithThreads + gcStructCount + (emitTable != 0 ? 2 : 0));
  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) != 0) emitFnType(typeSec, d);
    cur = d.next;
  }
  if (usesSharedThreads != 0) {
    // host_thread_spawn: (i32, i32) -> i32
    emitByte(typeSec, 0x60); emitU32(typeSec, 2); emitByte(typeSec, 0x7f); emitByte(typeSec, 0x7f); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
    // host_thread_id: () -> i32
    emitByte(typeSec, 0x60); emitU32(typeSec, 0); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
  }
  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) emitFnType(typeSec, d);
    cur = d.next;
  }
  if (symCount > 0) {
    emitByte(typeSec, 0x60); emitU32(typeSec, 0); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
    emitByte(typeSec, 0x60); emitU32(typeSec, 0); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
    emitByte(typeSec, 0x60); emitU32(typeSec, 0); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
    emitByte(typeSec, 0x60); emitU32(typeSec, 0); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
    emitByte(typeSec, 0x60); emitU32(typeSec, 0); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
    emitByte(typeSec, 0x60); emitU32(typeSec, 0); emitU32(typeSec, 1); emitByte(typeSec, 0x7f);
  }
  if (wasmGc != 0 && gcStructCount > 0) {
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if ((d.kind == NK_CLASS || d.kind == NK_STRUCT || d.kind == NK_ENTITY || d.kind == NK_METACLASS) && isDeclManagedWasm(progPtr, cur)) {
        emitByte(typeSec, 0x5f); // WASM-GC struct type constructor
        let fc: i32 = 0;
        let ch = d.firstChild;
        while (ch != 0) {
          let ck = changetype<AstNode>(ch).kind;
          if (ck == NK_FIELD || ck == NK_PROP) fc += 1;
          ch = changetype<AstNode>(ch).next;
        }
        emitU32(typeSec, fc);
        let stPtr: usize = 0;
        if (prog.extra != 0) {
          let sc = changetype<CheckContext>(prog.extra).firstStruct;
          while (sc != 0) {
            let si = changetype<StructInfo>(sc);
            if (si.nodePtr == cur) { stPtr = sc; break; }
            sc = si.next;
          }
        }
        if (stPtr != 0) {
          let fPtr = changetype<StructInfo>(stPtr).firstField;
          while (fPtr != 0) {
            let fi = changetype<FieldInfo>(fPtr);
            emitByte(typeSec, wasmValType(fi.typeId));
            emitByte(typeSec, 0x01); // mut: var
            fPtr = fi.next;
          }
        } else {
          for (let fi: i32 = 0; fi < fc; fi++) {
            emitByte(typeSec, 0x7f);
            emitByte(typeSec, 0x01);
          }
        }
      }
      cur = d.next;
    }
  }
  if (emitTable != 0) emitIndirectTypes(typeSec);
  emitSection(outPtr, 1, typeSec);

  // 2. Import section
  if (importCount > 0 || threadImpCount > 0 || importMem != 0) {
    let impSec = newBuf(1024);
    emitU32(impSec, importCount + threadImpCount + (importMem != 0 ? 1 : 0));
    let envPtr = alloc(4);
    store<u8>(envPtr, 101); store<u8>(envPtr + 1, 110); store<u8>(envPtr + 2, 118);
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) != 0) {
        emitName(impSec, envPtr, 3);
        let nPtr = d.extLen > 0 ? d.extPtr : d.namePtr;
        let nLen = d.extLen > 0 ? d.extLen : d.nameLen;
        emitName(impSec, nPtr, nLen);
        emitByte(impSec, 0x00);
        emitU32(impSec, d.resolvedIdx);
      }
      cur = d.next;
    }
    if (usesSharedThreads != 0) {
      let spName = alloc(20);
      store<u8>(spName, 104); store<u8>(spName+1, 111); store<u8>(spName+2, 115); store<u8>(spName+3, 116);
      store<u8>(spName+4, 95); store<u8>(spName+5, 116); store<u8>(spName+6, 104); store<u8>(spName+7, 114);
      store<u8>(spName+8, 101); store<u8>(spName+9, 97); store<u8>(spName+10, 100); store<u8>(spName+11, 95);
      store<u8>(spName+12, 115); store<u8>(spName+13, 112); store<u8>(spName+14, 97); store<u8>(spName+15, 119);
      store<u8>(spName+16, 110); // "host_thread_spawn"
      emitName(impSec, envPtr, 3);
      emitName(impSec, spName, 17);
      emitByte(impSec, 0x00);
      emitU32(impSec, importCount);

      let tidName = alloc(16);
      store<u8>(tidName, 104); store<u8>(tidName+1, 111); store<u8>(tidName+2, 115); store<u8>(tidName+3, 116);
      store<u8>(tidName+4, 95); store<u8>(tidName+5, 116); store<u8>(tidName+6, 104); store<u8>(tidName+7, 114);
      store<u8>(tidName+8, 101); store<u8>(tidName+9, 97); store<u8>(tidName+10, 100); store<u8>(tidName+11, 95);
      store<u8>(tidName+12, 105); store<u8>(tidName+13, 100); // "host_thread_id"
      emitName(impSec, envPtr, 3);
      emitName(impSec, tidName, 14);
      emitByte(impSec, 0x00);
      emitU32(impSec, importCount + 1);
    }
    if (importMem != 0) {
      let mName = alloc(8);
      store<u8>(mName, 109); store<u8>(mName + 1, 101); store<u8>(mName + 2, 109);
      store<u8>(mName + 3, 111); store<u8>(mName + 4, 114); store<u8>(mName + 5, 121);
      emitName(impSec, envPtr, 3);
      emitName(impSec, mName, 6);
      emitByte(impSec, 0x02); // memory import
      if (sharedMem != 0) {
        emitByte(impSec, 0x03); // shared + max
        emitU32(impSec, 16);
        emitU32(impSec, 1024);
      } else {
        emitByte(impSec, 0x00); // unshared min pages
        emitU32(impSec, 16);
      }
    }
    emitSection(outPtr, 2, impSec);
  }

  // 3. Function section
  if (defFns > 0) {
    let fnSec = newBuf(512);
    emitU32(fnSec, defFns);
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        emitU32(fnSec, d.resolvedIdx + threadImpCount);
      }
      cur = d.next;
    }
    if (symCount > 0) {
      emitU32(fnSec, totalWithThreads - 6);
      emitU32(fnSec, totalWithThreads - 5);
      emitU32(fnSec, totalWithThreads - 4);
      emitU32(fnSec, totalWithThreads - 3);
      emitU32(fnSec, totalWithThreads - 2);
      emitU32(fnSec, totalWithThreads - 1);
    }
    emitSection(outPtr, 3, fnSec);
  }

  // 4. Table section
  if (emitTable != 0 && totalWithThreads > 0) emitTableSection(outPtr, totalWithThreads);

  // Data segment buffer
  let dataBuf = newBuf(4096);
  if (prog.extra != 0) {
    let ctx = changetype<CheckContext>(prog.extra);
    let sPtr = ctx.firstStr;
    while (sPtr != 0) {
      let s = changetype<StrEntry>(sPtr);
      emitBytes(dataBuf, s.ptr, s.len);
      emitByte(dataBuf, 0);
      sPtr = s.next;
    }
  }

  let symPtrAddr = 0;
  let propPtrAddr = 0;
  let propCount = 0;
  let annPtrAddr = 0;
  let annCount = 0;
  if (symCount > 0) {
    let outAddrs = alloc(20);
    emitSymData(progPtr, dataBuf, symCount, outAddrs);
    symPtrAddr = load<i32>(outAddrs + 0);
    propPtrAddr = load<i32>(outAddrs + 4);
    propCount = load<i32>(outAddrs + 8);
    annPtrAddr = load<i32>(outAddrs + 12);
    annCount = load<i32>(outAddrs + 16);
  }
  let totalDataLen = changetype<ByteBuf>(dataBuf).len;
  let bumpStart = (1024 + totalDataLen + 7) & ~7;
  if (bumpStart < 65536) bumpStart = 65536;
  if (customHeapBase > bumpStart) bumpStart = (customHeapBase + 7) & ~7;

  // 5. Memory section (omitted when importing memory from env.memory)
  if (importMem == 0) {
    let memSec = newBuf(16);
    emitU32(memSec, 1);
    emitByte(memSec, 0x00);
    emitU32(memSec, 16);
    emitSection(outPtr, 5, memSec);
  }

  // 6. Global section
  let globSec = newBuf(256);
  emitU32(globSec, globalCount + 1);
  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_GLOBAL_LET) {
      let gTy = d.resolvedType;
      emitByte(globSec, wasmValType(gTy));
      emitByte(globSec, 0x01);
      if (gTy == TY_F64) {
        emitByte(globSec, 0x44);
        let fInit: f64 = 0.0;
        if (d.right != 0 && changetype<AstNode>(d.right).kind == NK_FLOAT) fInit = changetype<AstNode>(d.right).floatVal;
        emitF64(globSec, fInit);
      } else if (gTy == TY_F32) {
        emitByte(globSec, 0x43);
        let fInit32: f64 = 0.0;
        if (d.right != 0 && changetype<AstNode>(d.right).kind == NK_FLOAT) fInit32 = changetype<AstNode>(d.right).floatVal;
        emitF32(globSec, fInit32);
      } else if (gTy == TY_I64 || gTy == TY_U64) {
        emitByte(globSec, 0x42);
        let iInit64: i64 = 0 as i64;
        let gInitNode64: usize = d.right;
        while (gInitNode64 != 0 && changetype<AstNode>(gInitNode64).kind == NK_CAST) {
          gInitNode64 = changetype<AstNode>(gInitNode64).left;
        }
        if (gInitNode64 != 0) {
          let gn = changetype<AstNode>(gInitNode64);
          if (gn.kind == NK_INT) {
            iInit64 = nodeInt64Val(gn);
          } else if (gn.kind == NK_BOOL) {
            iInit64 = gn.intVal as i64;
          } else if (gn.kind == NK_UNARY && gn.op == TK_MINUS && gn.left != 0 && changetype<AstNode>(gn.left).kind == NK_INT) {
            iInit64 = (0 as i64) - nodeInt64Val(changetype<AstNode>(gn.left));
          }
        }
        emitI64(globSec, iInit64);
      } else {
        emitByte(globSec, 0x41);
        let iInit = 0;
        let gInitNode: usize = d.right;
        while (gInitNode != 0 && changetype<AstNode>(gInitNode).kind == 40) {
          gInitNode = changetype<AstNode>(gInitNode).left;
        }
        if (gInitNode != 0 && (changetype<AstNode>(gInitNode).kind == 30 || changetype<AstNode>(gInitNode).kind == 31)) {
          iInit = changetype<AstNode>(gInitNode).intVal;
        }
        emitI32(globSec, iInit);
      }
      emitByte(globSec, 0x0b);
    }
    cur = d.next;
  }
  emitByte(globSec, 0x7f); emitByte(globSec, 0x01);
  emitByte(globSec, 0x41); emitI32(globSec, bumpStart); emitByte(globSec, 0x0b);
  emitSection(outPtr, 6, globSec);

  // 7. Export section
  if (exportCount > 0) {
    let expSec = newBuf(1024);
    emitU32(expSec, exportCount);
    if (omitMemExport == 0) {
      let memName = alloc(8);
      store<u8>(memName, 109); store<u8>(memName + 1, 101); store<u8>(memName + 2, 109);
      store<u8>(memName + 3, 111); store<u8>(memName + 4, 114); store<u8>(memName + 5, 121);
      emitName(expSec, memName, 6);
      emitByte(expSec, 0x02);
      emitU32(expSec, 0);
    }

  cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 1) != 0) {
      emitName(expSec, d.namePtr, d.nameLen);
      emitByte(expSec, 0x00);
      emitU32(expSec, d.resolvedIdx + threadImpCount);
    }
    cur = d.next;
  }
  if (emitTable != 0) emitIndirectTableExport(expSec);
  if (symCount > 0) {
    let sn1 = alloc(16);
    store<u8>(sn1, 95); store<u8>(sn1+1, 95); store<u8>(sn1+2, 109); store<u8>(sn1+3, 115);
    store<u8>(sn1+4, 95); store<u8>(sn1+5, 115); store<u8>(sn1+6, 121); store<u8>(sn1+7, 109);
    store<u8>(sn1+8, 95); store<u8>(sn1+9, 112); store<u8>(sn1+10, 116); store<u8>(sn1+11, 114);
    emitName(expSec, sn1, 12); emitByte(expSec, 0x00); emitU32(expSec, totalWithThreads - 6);

    let sn2 = alloc(16);
    store<u8>(sn2, 95); store<u8>(sn2+1, 95); store<u8>(sn2+2, 109); store<u8>(sn2+3, 115);
    store<u8>(sn2+4, 95); store<u8>(sn2+5, 115); store<u8>(sn2+6, 121); store<u8>(sn2+7, 109);
    store<u8>(sn2+8, 95); store<u8>(sn2+9, 99); store<u8>(sn2+10, 111); store<u8>(sn2+11, 117);
    store<u8>(sn2+12, 110); store<u8>(sn2+13, 116);
    emitName(expSec, sn2, 14); emitByte(expSec, 0x00); emitU32(expSec, totalWithThreads - 5);

    let pn1 = alloc(16);
    store<u8>(pn1, 95); store<u8>(pn1+1, 95); store<u8>(pn1+2, 109); store<u8>(pn1+3, 115);
    store<u8>(pn1+4, 95); store<u8>(pn1+5, 112); store<u8>(pn1+6, 114); store<u8>(pn1+7, 111);
    store<u8>(pn1+8, 112); store<u8>(pn1+9, 95); store<u8>(pn1+10, 112); store<u8>(pn1+11, 116);
    store<u8>(pn1+12, 114);
    emitName(expSec, pn1, 13); emitByte(expSec, 0x00); emitU32(expSec, totalWithThreads - 4);

    let pn2 = alloc(16);
    store<u8>(pn2, 95); store<u8>(pn2+1, 95); store<u8>(pn2+2, 109); store<u8>(pn2+3, 115);
    store<u8>(pn2+4, 95); store<u8>(pn2+5, 112); store<u8>(pn2+6, 114); store<u8>(pn2+7, 111);
    store<u8>(pn2+8, 112); store<u8>(pn2+9, 95); store<u8>(pn2+10, 99); store<u8>(pn2+11, 111);
    store<u8>(pn2+12, 117); store<u8>(pn2+13, 110); store<u8>(pn2+14, 116);
    emitName(expSec, pn2, 15); emitByte(expSec, 0x00); emitU32(expSec, totalWithThreads - 3);

    let an1 = alloc(16);
    store<u8>(an1, 95); store<u8>(an1+1, 95); store<u8>(an1+2, 109); store<u8>(an1+3, 115);
    store<u8>(an1+4, 95); store<u8>(an1+5, 97); store<u8>(an1+6, 110); store<u8>(an1+7, 110);
    store<u8>(an1+8, 95); store<u8>(an1+9, 112); store<u8>(an1+10, 116); store<u8>(an1+11, 114);
    emitName(expSec, an1, 12); emitByte(expSec, 0x00); emitU32(expSec, totalWithThreads - 2);

    let an2 = alloc(16);
    store<u8>(an2, 95); store<u8>(an2+1, 95); store<u8>(an2+2, 109); store<u8>(an2+3, 115);
    store<u8>(an2+4, 95); store<u8>(an2+5, 97); store<u8>(an2+6, 110); store<u8>(an2+7, 110);
    store<u8>(an2+8, 95); store<u8>(an2+9, 99); store<u8>(an2+10, 111); store<u8>(an2+11, 117);
    store<u8>(an2+12, 110); store<u8>(an2+13, 116);
    emitName(expSec, an2, 14); emitByte(expSec, 0x00); emitU32(expSec, totalWithThreads - 1);
  }
    emitSection(outPtr, 7, expSec);
  }

  // 9. Element section
  if (emitTable != 0 && totalWithThreads > 0) emitElementSection(outPtr, totalWithThreads);

  // 10. Code section
  if (defFns > 0) {
    let codeSec = newBuf(65536);
    emitU32(codeSec, defFns);
    let sigHash: i32 = queryDb != 0 ? computeProgLayoutHash(progPtr, symCount, globalCount) : 0;
    let hashBuf: usize = queryDb != 0 ? alloc(16) : 0;
    let strCntPtr: ptr<i32> = queryDb != 0 ? (alloc(4) as ptr<i32>) : (0 as ptr<i32>);
    let strNodes: ptr<usize> = queryDb != 0 ? (alloc(64 * 8) as ptr<usize>) : (0 as ptr<usize>);
    let origOffs: ptr<i32> = queryDb != 0 ? (alloc(64 * 4) as ptr<i32>) : (0 as ptr<i32>);
    let patchOffs: ptr<i32> = queryDb != 0 ? (alloc(64 * 4) as ptr<i32>) : (0 as ptr<i32>);
    let scratch8: usize = queryDb != 0 ? alloc(8) : 0;
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        let fnKey: i32 = 0;
        let canCacheFn: bool = false;
        let fnInpKey: i32 = 0;
        let strCnt: i32 = 0;
        if (queryDb != 0 && d.nameLen > 0 && emitTable == 0 && usesSharedThreads == 0) {
          strCntPtr[0] = 0;
          let fnHash: i32 = hashAstSubtree(cur, sigHash, strCntPtr, scratch8, 0);
          strCnt = strCntPtr[0];
          if (strCnt <= 64) {
            canCacheFn = true;
            if (strCnt > 0) {
              strCntPtr[0] = 0;
              collectStrNodes(cur, strNodes, 64, strCntPtr, 0);
            }
            fnKey = ((queryHashLo(d.namePtr, d.nameLen) & 1073741823) + 1) & 2147483647;
            fnInpKey = 10000 + (fnKey & 65535);
            store<i32>(hashBuf, fnHash);
            store<i32>(hashBuf + 4, sigHash ^ (strCnt * 131));
            querySetInput(queryDb, fnInpKey, hashBuf, 8, QUERY_DUR_LOW);
            let fnHit: i32 = queryCheckMemo(queryDb, 11, fnKey);
            if (fnHit >= 0) {
              let cPtr: usize = queryMemoValPtr(queryDb, fnHit);
              let cLen: i32 = queryMemoValLen(queryDb, fnHit);
              if (cPtr != 0 && cLen >= 8) {
                let bLen: i32 = load<i32>(cPtr);
                let relCnt: i32 = load<i32>(cPtr + 4);
                let hdrBytes: i32 = 8 + relCnt * 4;
                if (relCnt == strCnt && bLen > 0 && hdrBytes + bLen == cLen) {
                  let patched: usize = alloc(bLen);
                  for (let bi: i32 = 0; bi < bLen; bi++) {
                    store<u8>(patched + (bi as usize), load<u8>(cPtr + ((hdrBytes + bi) as usize)));
                  }
                  for (let ri: i32 = 0; ri < relCnt; ri++) {
                    let pOff: i32 = load<i32>(cPtr + ((8 + ri * 4) as usize));
                    if (pOff >= 0 && pOff + 5 <= bLen) {
                      writePaddedI32Leb5(patched, pOff, changetype<AstNode>(strNodes[ri]).resolvedIdx);
                    }
                  }
                  if (outHitsPtr != 0) store<i32>(outHitsPtr, load<i32>(outHitsPtr) + 1);
                  emitU32(codeSec, bLen);
                  emitBytes(codeSec, patched, bLen);
                  cur = d.next;
                  continue;
                }
              }
            }
          }
        }

        if (canCacheFn && strCnt > 0) {
          for (let ri: i32 = 0; ri < strCnt; ri++) {
            let sn: AstNode = changetype<AstNode>(strNodes[ri]);
            origOffs[ri] = sn.resolvedIdx;
            sn.resolvedIdx = 1879048192 + ri; // 0x70000000 + ri -> exact 5-byte LEB128 sentinel
          }
        }

        let bodyBuf = newBuf(8192);
        let paramCount = 0;
        let p = d.firstChild;
        while (p != 0) {
          paramCount += 1;
          p = changetype<AstNode>(p).next;
        }
        let extraLocals = d.intVal - paramCount;
        emitU32(bodyBuf, extraLocals + 9);
        if (extraLocals > 0 && d.extPtr != 0) {
          let li = paramCount;
          while (li < d.intVal) {
            let lTy = load<i32>(d.extPtr + ((li * 4) as usize));
            emitU32(bodyBuf, 1);
            emitByte(bodyBuf, wasmValType(lTy));
            li += 1;
          }
        }
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7f); // scratch i32 (+0)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7f); // cfg pc i32 (+1)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7f); // rmw ptr i32 (+2)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7f); // rmw val32 i32 (+3)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7f); // rmw old32 i32 (+4)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7f); // rmw des32 i32 (+5)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7e); // rmw val64 i64 (+6)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7e); // rmw old64 i64 (+7)
        emitU32(bodyBuf, 1); emitByte(bodyBuf, 0x7e); // rmw des64 i64 (+8)

        let stPtr = alloc(128);
        let st = changetype<EmitState>(stPtr);
        st.out = bodyBuf;
        st.blockDepth = 0;
        st.scratchLocal = d.intVal;
        st.bumpGlobalIdx = globalCount;
        st.pcLocal = d.intVal + 1;
        st.symPtrAddr = symPtrAddr;
        st.symCount = symCount;
        st.propPtrAddr = propPtrAddr;
        st.propCount = propCount;
        st.impCount = importCount;
        st.threadShift = threadImpCount;
        st.spawnFnIdx = usesSharedThreads != 0 ? importCount : -1;
        st.tidFnIdx = usesSharedThreads != 0 ? importCount + 1 : -1;
        st.typeCall1Idx = emitTable != 0 ? totalWithThreads + gcStructCount : -1;
        st.typeCallRangeIdx = emitTable != 0 ? totalWithThreads + gcStructCount + 1 : -1;
        if (d.extLen > 0) {
          emitCfgBody(st, d.right, d.extLen);
        } else {
          emitStmt(st, d.right);
        }
        if (d.resolvedType == TY_F64) {
          emitByte(bodyBuf, 0x44); emitF64(bodyBuf, 0.0);
        } else if (d.resolvedType == TY_F32) {
          emitByte(bodyBuf, 0x43); emitF32(bodyBuf, 0.0);
        } else if (d.resolvedType == TY_I64 || d.resolvedType == TY_U64) {
          emitByte(bodyBuf, 0x42); emitI32(bodyBuf, 0);
        } else if (d.resolvedType != TY_VOID) {
          emitByte(bodyBuf, 0x41); emitI32(bodyBuf, 0);
        }
        emitByte(bodyBuf, 0x0b);

        let body = changetype<ByteBuf>(bodyBuf);
        if (canCacheFn && strCnt > 0) {
          let foundAll: bool = true;
          for (let ri: i32 = 0; ri < strCnt; ri++) {
            changetype<AstNode>(strNodes[ri]).resolvedIdx = origOffs[ri];
            let pOff: i32 = -1;
            let k: i32 = 0;
            while (k + 6 <= body.len) {
              if (
                load<u8>(body.data + (k as usize)) == 0x41 &&
                load<u8>(body.data + ((k + 1) as usize)) == ((0x80 | ri) as u8) &&
                load<u8>(body.data + ((k + 2) as usize)) == 0x80 &&
                load<u8>(body.data + ((k + 3) as usize)) == 0x80 &&
                load<u8>(body.data + ((k + 4) as usize)) == 0x80 &&
                load<u8>(body.data + ((k + 5) as usize)) == 0x07
              ) {
                pOff = k + 1;
                break;
              }
              k += 1;
            }
            if (pOff >= 0) {
              patchOffs[ri] = pOff;
              writePaddedI32Leb5(body.data, pOff, origOffs[ri]);
            } else {
              foundAll = false;
            }
          }
          if (!foundAll) canCacheFn = false;
        }
        if (canCacheFn && queryDb != 0) {
          let hdrBytes: i32 = 8 + strCnt * 4;
          let packLen: i32 = hdrBytes + body.len;
          let packBuf: usize = alloc(packLen);
          store<i32>(packBuf, body.len);
          store<i32>(packBuf + 4, strCnt);
          for (let ri: i32 = 0; ri < strCnt; ri++) {
            store<i32>(packBuf + ((8 + ri * 4) as usize), patchOffs[ri]);
          }
          for (let bi: i32 = 0; bi < body.len; bi++) {
            store<u8>(packBuf + ((hdrBytes + bi) as usize), load<u8>(body.data + (bi as usize)));
          }
          let fnM: i32 = queryBeginCompute(queryDb, 11, fnKey);
          queryGetInputPtr(queryDb, fnInpKey);
          queryEndCompute(queryDb, fnM, packBuf, packLen);
          if (outMissesPtr != 0) store<i32>(outMissesPtr, load<i32>(outMissesPtr) + 1);
        }
        emitU32(codeSec, body.len);
        emitBytes(codeSec, body.data, body.len);
      }
      cur = d.next;
    }
    if (symCount > 0) {
      emitWasmSymGetters(codeSec, symPtrAddr, symCount, propPtrAddr, propCount, annPtrAddr, annCount);
    }
    emitSection(outPtr, 10, codeSec);
  }

  // 11. Data section
  if (totalDataLen > 0) {
    let dataSec = newBuf(totalDataLen + 32);
    emitU32(dataSec, 1);
    emitByte(dataSec, 0x00);
    emitByte(dataSec, 0x41);
    emitI32(dataSec, 1024);
    emitByte(dataSec, 0x0b);
    emitU32(dataSec, totalDataLen);
    emitBytes(dataSec, changetype<ByteBuf>(dataBuf).data, totalDataLen);
    emitSection(outPtr, 11, dataSec);
  }

  // 0. Custom "name" section (subsection 1: function names for profiling & stack traces)
  if (totalWithThreads > 0) {
    let fnNamesSub = newBuf(2048);
    emitU32(fnNamesSub, totalWithThreads);
    let nIdx: i32 = 0;
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) != 0) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, d.namePtr, d.nameLen);
        nIdx += 1;
      }
      cur = d.next;
    }
    if (usesSharedThreads != 0) {
      let spN = alloc(20);
      store<u8>(spN, 104); store<u8>(spN+1, 111); store<u8>(spN+2, 115); store<u8>(spN+3, 116);
      store<u8>(spN+4, 95); store<u8>(spN+5, 116); store<u8>(spN+6, 104); store<u8>(spN+7, 114);
      store<u8>(spN+8, 101); store<u8>(spN+9, 97); store<u8>(spN+10, 100); store<u8>(spN+11, 95);
      store<u8>(spN+12, 115); store<u8>(spN+13, 112); store<u8>(spN+14, 97); store<u8>(spN+15, 119);
      store<u8>(spN+16, 110);
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, spN, 17); nIdx += 1;
      let tidN = alloc(16);
      store<u8>(tidN, 104); store<u8>(tidN+1, 111); store<u8>(tidN+2, 115); store<u8>(tidN+3, 116);
      store<u8>(tidN+4, 95); store<u8>(tidN+5, 116); store<u8>(tidN+6, 104); store<u8>(tidN+7, 114);
      store<u8>(tidN+8, 101); store<u8>(tidN+9, 97); store<u8>(tidN+10, 100); store<u8>(tidN+11, 95);
      store<u8>(tidN+12, 105); store<u8>(tidN+13, 100);
      emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, tidN, 14); nIdx += 1;
    }
    cur = prog.firstChild;
    while (cur != 0) {
      let d = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        emitU32(fnNamesSub, nIdx);
        emitName(fnNamesSub, d.namePtr, d.nameLen);
        nIdx += 1;
      }
      cur = d.next;
    }
    if (symCount > 0) {
      let symStub = alloc(8);
      store<u8>(symStub, 95); store<u8>(symStub+1, 115); store<u8>(symStub+2, 121); store<u8>(symStub+3, 109);
      for (let si: i32 = 0; si < 6; si += 1) {
        emitU32(fnNamesSub, nIdx); emitName(fnNamesSub, symStub, 4); nIdx += 1;
      }
    }
    let nameSec = newBuf(2048);
    let secTag = alloc(4);
    store<u8>(secTag, 110); store<u8>(secTag + 1, 97); store<u8>(secTag + 2, 109); store<u8>(secTag + 3, 101); // "name"
    emitName(nameSec, secTag, 4);
    emitByte(nameSec, 0x01); // subsection 1: function names
    let fnSubBuf = changetype<ByteBuf>(fnNamesSub);
    emitU32(nameSec, fnSubBuf.len);
    emitBytes(nameSec, fnSubBuf.data, fnSubBuf.len);
    emitSection(outPtr, 0, nameSec);
  }

  let out = changetype<ByteBuf>(outPtr);
  store<i32>(outLenPtr, out.len);
  return out.data;
}

export function emitWasmTier1WithOptions(
  progPtr: usize,
  outLenPtr: usize,
  queryDb: usize,
  outHitsPtr: usize,
  outMissesPtr: usize,
  memFlags: i32,
  wasmGc: i32,
  customHeapBase: i32
): usize {
  return emitWasmTier1Impl(progPtr, outLenPtr, queryDb, outHitsPtr, outMissesPtr, memFlags, wasmGc, customHeapBase);
}

export function emitWasmTier1Cached(
  progPtr: usize,
  outLenPtr: usize,
  queryDb: usize,
  outHitsPtr: usize,
  outMissesPtr: usize
): usize {
  return emitWasmTier1Impl(progPtr, outLenPtr, queryDb, outHitsPtr, outMissesPtr, 0, 0, 0);
}

export function emitWasmTier1Shared(progPtr: usize, outLenPtr: usize): usize {
  return emitWasmTier1Impl(progPtr, outLenPtr, 0, 0, 0, 1, 0, 0);
}

export function emitWasmTier1Gc(progPtr: usize, outLenPtr: usize): usize {
  return emitWasmTier1Impl(progPtr, outLenPtr, 0, 0, 0, 0, 1, 0);
}

export function emitWasmTier1(progPtr: usize, outLenPtr: usize): usize {
  return emitWasmTier1Impl(progPtr, outLenPtr, 0, 0, 0, 0, 0, 0);
}
