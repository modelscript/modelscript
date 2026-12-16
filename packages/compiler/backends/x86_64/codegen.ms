import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_read_file,
  host_write_file,
  scratchMark,
  scratchReset,
  sliceEq,
} from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CONTINUE,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STR,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import { isPtrType, ptrElemType, TY_F32, TY_F64, TY_I32, TY_I64, TY_STRUCT_BASE, TY_U32, TY_U64, TY_U8, TY_USIZE } from "../../stage0/checker";
import { prepareProgram, prepareProgramMode, prepareProgramStrict } from "../../src/pipeline";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../../stage0/lexer";
import { Buf, bufByte, bufNew } from "../../src/buf";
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
} from "../../std/incremental/query";
import {
  IF_DEAD,
  OP_CALL,
  SsaBlock,
  SsaFunc,
  SsaInst,
  ssaBlockPtr,
  ssaComputeDomTree,
  ssaComputeLoops,
  ssaComputeRpoAndPreds,
  ssaInstPtr,
} from "../../src/ir/ssa-ir";
import { ssaLowerAstFn } from "../../src/ir/ssa-lower";
import {
  ssaConstFoldAndSimplify,
  ssaDce,
  ssaEgraphOpt,
  ssaFoldAddressing,
  ssaGvnAndMemOpt,
  ssaInlineCallees,
  ssaInvertLoops,
  ssaLicm,
  ssaSelfInline,
  ssaSetTargetVecLanes,
  ssaSinkConstants,
  ssaTailRecToLoop,
  ssaVectorizeLoops,
} from "../../src/ir/ssa-opt";
import { IF_NOCLOBBER, ssaRegAlloc } from "../../src/ir/ssa-regalloc";
import { emitSsaFnX64Ex } from "./ssa-emit";

export struct Fixup {
  patchOffset: i32;
  targetId: i32;
  ptr: usize;
  len: i32;
  next: usize;
}

export const ABI_SYSV: i32 = 0;
export const ABI_WIN64: i32 = 1;

export struct XState {
  buf: usize;
  progPtr: usize;
  fnOffsets: usize;
  labelOffsets: usize;
  callFixups: usize;
  fnAddrFixups: usize;
  labelFixups: usize;
  bumpFixups: usize;
  argcFixups: usize;
  argvFixups: usize;
  strFixups: usize;
  globalFixups: usize;
  loopBreakFixups: usize;
  loopContinueTarget: i32;
  loopContinueFixups: usize;
  useLabelContinue: i32;
  abi: i32;
  curFnNaked: i32;
  curFnInterrupt: i32;
  curFnIrqReturnsFrame: i32;
  curFnIrqHasErrCode: i32;
  curFnIsSyscall: i32;
  targetMode: i32;
  noSsa: i32;
}

export function newXBuf(cap: i32): usize { return bufNew(cap); }
export function xByte(bPtr: usize, v: i32): void { bufByte(bPtr, v); }

export function xU16(bPtr: usize, v: i32): void {
  xByte(bPtr, v & 255);
  xByte(bPtr, (v >> 8) & 255);
}

export function xU32(bPtr: usize, v: i32): void {
  xByte(bPtr, v & 255);
  xByte(bPtr, (v >> 8) & 255);
  xByte(bPtr, (v >> 16) & 255);
  xByte(bPtr, (v >> 24) & 255);
}

export function xU64(bPtr: usize, lo: i32, hi: i32): void {
  xU32(bPtr, lo);
  xU32(bPtr, hi);
}

export function xPatch32(bPtr: usize, off: i32, val: i32): void {
  let b: Buf = changetype<Buf>(bPtr);
  b.data[off + 0] = val as u8;
  b.data[off + 1] = (val >> 8) as u8;
  b.data[off + 2] = (val >> 16) as u8;
  b.data[off + 3] = (val >> 24) as u8;
}

export function xLen(bPtr: usize): i32 {
  return changetype<Buf>(bPtr).len;
}

export function addFixup(head: usize, patchOff: i32, targetId: i32): usize {
  let fPtr: usize = alloc(sizeof(Fixup));
  let f: Fixup = changetype<Fixup>(fPtr);
  f.patchOffset = patchOff;
  f.targetId = targetId;
  f.next = head;
  return fPtr;
}

export function addStrFixup(head: usize, patchOff: i32, ptr: usize, len: i32): usize {
  let fPtr: usize = alloc(sizeof(Fixup));
  let f: Fixup = changetype<Fixup>(fPtr);
  f.patchOffset = patchOff;
  f.ptr = ptr;
  f.len = len;
  f.next = head;
  return fPtr;
}

function localOffset(idx: i32): i32 {
  return -((idx - 4) * 8 + 40);
}

function emitLoadLocal(b: usize, idx: i32): void {
  if (idx == 0) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xe0); return; } // mov rax, r12
  if (idx == 1) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xe8); return; } // mov rax, r13
  if (idx == 2) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xf0); return; } // mov rax, r14
  if (idx == 3) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xf8); return; } // mov rax, r15
  if (idx == 4) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xd8); return; } // mov rax, rbx
  xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x85);
  xU32(b, localOffset(idx));
}

function emitStoreLocal(b: usize, idx: i32): void {
  if (idx == 0) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc4); return; } // mov r12, rax
  if (idx == 1) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc5); return; } // mov r13, rax
  if (idx == 2) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc6); return; } // mov r14, rax
  if (idx == 3) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc7); return; } // mov r15, rax
  if (idx == 4) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc3); return; } // mov rbx, rax
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x85);
  xU32(b, localOffset(idx));
}

function emitLoadSlot(st: XState, idx: i32): void {
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    let b: usize = st.buf;
    xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x05); // mov rax, [rip + rel32]
    let pOff: i32 = xLen(b);
    xU32(b, 0);
    st.globalFixups = addFixup(st.globalFixups, pOff, gIdx);
    return;
  }
  emitLoadLocal(st.buf, idx);
}

function emitStoreSlot(st: XState, idx: i32): void {
  if (idx < 0) {
    let gIdx: i32 = -(idx + 1);
    let b: usize = st.buf;
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x05); // mov [rip + rel32], rax
    let pOff: i32 = xLen(b);
    xU32(b, 0);
    st.globalFixups = addFixup(st.globalFixups, pOff, gIdx);
    return;
  }
  emitStoreLocal(st.buf, idx);
}

function emitXEpilogue(b: usize): void {
  xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x65); xByte(b, 0xd8); // lea rsp, [rbp - 40]
  xByte(b, 0x5b); // pop rbx
  xByte(b, 0x41); xByte(b, 0x5f); // pop r15
  xByte(b, 0x41); xByte(b, 0x5e); // pop r14
  xByte(b, 0x41); xByte(b, 0x5d); // pop r13
  xByte(b, 0x41); xByte(b, 0x5c); // pop r12
  xByte(b, 0x5d); // pop rbp
  xByte(b, 0xc3); // ret
}

function emitXIrqPrologue(b: usize, frameBytes: i32): void {
  xByte(b, 0x50); // push rax
  xByte(b, 0x51); // push rcx
  xByte(b, 0x52); // push rdx
  xByte(b, 0x56); // push rsi
  xByte(b, 0x57); // push rdi
  xByte(b, 0x41); xByte(b, 0x50); // push r8
  xByte(b, 0x41); xByte(b, 0x51); // push r9
  xByte(b, 0x41); xByte(b, 0x52); // push r10
  xByte(b, 0x41); xByte(b, 0x53); // push r11
  xByte(b, 0x55); // push rbp
  xByte(b, 0x41); xByte(b, 0x54); // push r12
  xByte(b, 0x41); xByte(b, 0x55); // push r13
  xByte(b, 0x41); xByte(b, 0x56); // push r14
  xByte(b, 0x41); xByte(b, 0x57); // push r15
  xByte(b, 0x53); // push rbx
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe5); // mov rbp, rsp
  xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, frameBytes); // sub rsp, frameBytes
}

function emitXIrqEpilogue(b: usize, hasErrCode: i32): void {
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xec); // mov rsp, rbp
  xByte(b, 0x5b); // pop rbx
  xByte(b, 0x41); xByte(b, 0x5f); // pop r15
  xByte(b, 0x41); xByte(b, 0x5e); // pop r14
  xByte(b, 0x41); xByte(b, 0x5d); // pop r13
  xByte(b, 0x41); xByte(b, 0x5c); // pop r12
  xByte(b, 0x5d); // pop rbp
  xByte(b, 0x41); xByte(b, 0x5b); // pop r11
  xByte(b, 0x41); xByte(b, 0x5a); // pop r10
  xByte(b, 0x41); xByte(b, 0x59); // pop r9
  xByte(b, 0x41); xByte(b, 0x58); // pop r8
  xByte(b, 0x5f); // pop rdi
  xByte(b, 0x5e); // pop rsi
  xByte(b, 0x5a); // pop rdx
  xByte(b, 0x59); // pop rcx
  xByte(b, 0x58); // pop rax
  if (hasErrCode != 0) {
    xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, 0x08); // add rsp, 8
  }
  xByte(b, 0x48); xByte(b, 0xcf); // iretq
}

function emitXIrqEpilogueSwitch(b: usize, hasErrCode: i32): void {
  xByte(b, 0x48); xByte(b, 0x85); xByte(b, 0xc0); // test rax, rax
  xByte(b, 0x74); xByte(b, 0x03);                 // jz +3
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc5); // mov rbp, rax
  emitXIrqEpilogue(b, hasErrCode);
}

function emitXSyscallEpilogue(b: usize): void {
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xec); // mov rsp, rbp
  xByte(b, 0x41); xByte(b, 0x59); // pop r9
  xByte(b, 0x41); xByte(b, 0x58); // pop r8
  xByte(b, 0x41); xByte(b, 0x5a); // pop r10
  xByte(b, 0x5a); // pop rdx
  xByte(b, 0x5e); // pop rsi
  xByte(b, 0x5f); // pop rdi
  xByte(b, 0x41); xByte(b, 0x5f); // pop r15
  xByte(b, 0x41); xByte(b, 0x5e); // pop r14
  xByte(b, 0x41); xByte(b, 0x5d); // pop r13
  xByte(b, 0x41); xByte(b, 0x5c); // pop r12
  xByte(b, 0x5d); // pop rbp
  xByte(b, 0x5b); // pop rbx
  xByte(b, 0x41); xByte(b, 0x5b); // pop r11
  xByte(b, 0x59); // pop rcx
  xByte(b, 0x65); xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x24); xByte(b, 0x25); xU32(b, 8); // mov rsp, [gs:8]
  xByte(b, 0x0f); xByte(b, 0x01); xByte(b, 0xf8); // swapgs
  xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x07); // sysretq
}

function matchBuiltin(ptr: usize, len: i32, s: usize): bool {
  let sl: i32 = 0;
  while (load<u8>(s + (sl as usize)) != 0) sl += 1;
  if (len != sl) return false;
  let i: i32 = 0;
  while (i < sl) {
    if (load<u8>(ptr + (i as usize)) != load<u8>(s + (i as usize))) return false;
    i += 1;
  }
  return true;
}

function emitStackNullPathAndOpen(b: usize, flags: i32, mode: i32): void {
  // Inputs: rdi=pathPtr, rsi=pathLen, rdx=bufPtr, rcx=bufLen
  // Preserves rdx, rcx on stack; returns fd in rax
  xByte(b, 0x52); // push rdx
  xByte(b, 0x51); // push rcx
  xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, 512); // sub rsp, 512
  // r9 = min(rsi, 511)
  xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xf1); // mov r9, rsi
  xByte(b, 0x49); xByte(b, 0x81); xByte(b, 0xf9); xU32(b, 511); // cmp r9, 511
  xByte(b, 0x7e); xByte(b, 0x07); // jle +7
  xByte(b, 0x49); xByte(b, 0xc7); xByte(b, 0xc1); xU32(b, 511); // mov r9, 511
  // xor eax, eax; loop copy [rdi+rax] -> [rsp+rax]
  xByte(b, 0x31); xByte(b, 0xc0);
  let copyTop: i32 = xLen(b);
  xByte(b, 0x4c); xByte(b, 0x39); xByte(b, 0xc8); // cmp rax, r9
  xByte(b, 0x0f); xByte(b, 0x8d); // jge done
  let pCopyDone: i32 = xLen(b); xU32(b, 0);
  xByte(b, 0x44); xByte(b, 0x8a); xByte(b, 0x14); xByte(b, 0x07); // mov r10b, [rdi+rax]
  xByte(b, 0x44); xByte(b, 0x88); xByte(b, 0x14); xByte(b, 0x04); // mov [rsp+rax], r10b
  xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc0); // inc rax
  xByte(b, 0xe9); xU32(b, copyTop - (xLen(b) + 4)); // jmp copyTop
  xPatch32(b, pCopyDone, xLen(b) - (pCopyDone + 4));
  xByte(b, 0xc6); xByte(b, 0x04); xByte(b, 0x04); xByte(b, 0x00); // mov byte [rsp+rax], 0
  // sys_openat(AT_FDCWD=-100, rsp, flags, mode)
  xByte(b, 0xbf); xU32(b, -100);
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe6); // mov rsi, rsp
  xByte(b, 0xba); xU32(b, flags);
  xByte(b, 0x41); xByte(b, 0xba); xU32(b, mode);
  xByte(b, 0xb8); xU32(b, 257); // SYS_openat
  xByte(b, 0x0f); xByte(b, 0x05);
  xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, 512); // add rsp, 512
}

function atomicElemTypeX(node: AstNode, ptrArg: usize, valArg: usize): i32 {
  if (node.extra != 0) return changetype<AstNode>(node.extra).resolvedType;
  if (node.resolvedIdx != -21 && node.resolvedType != 0) return node.resolvedType;
  if (ptrArg != 0) {
    let pTy: i32 = changetype<AstNode>(ptrArg).resolvedType;
    if (isPtrType(pTy)) return ptrElemType(pTy);
  }
  if (valArg != 0) return changetype<AstNode>(valArg).resolvedType;
  return TY_I32;
}

function isAtomic64X(ty: i32): bool {
  return ty == TY_I64 || ty == TY_U64 || ty == TY_F64 || isPtrType(ty);
}

function emitXFutexWaitBody(b: usize): void {
  // Expects [rsp] = expected (u32 for futex), [rsp+8] = ptr, rax = timeoutNs (i64)
  xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, 16); // sub rsp, 16 (timespec)
  xByte(b, 0x48); xByte(b, 0x85); xByte(b, 0xc0); // test rax, rax
  xByte(b, 0x78); xByte(b, 26); // js +26 (infinite wait -> r10=0)
  xByte(b, 0x48); xByte(b, 0x99); // cqo
  xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc1); xU32(b, 1000000000); // mov rcx, 1e9
  xByte(b, 0x48); xByte(b, 0xf7); xByte(b, 0xf9); // idiv rcx
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x04); xByte(b, 0x24); // mov [rsp], rax
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x54); xByte(b, 0x24); xByte(b, 0x08); // mov [rsp+8], rdx
  xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xe2); // mov r10, rsp
  xByte(b, 0xeb); xByte(b, 3); // jmp +3
  xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xd2); // xor r10d, r10d
  xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x54); xByte(b, 0x24); xByte(b, 0x10); // mov rdx, [rsp+16] (expected)
  xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x7c); xByte(b, 0x24); xByte(b, 0x18); // mov rdi, [rsp+24] (ptr)
  xByte(b, 0xbe); xU32(b, 128); // mov esi, 128 (FUTEX_WAIT_PRIVATE)
  xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xc0); // xor r8d, r8d
  xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xc9); // xor r9d, r9d
  xByte(b, 0xb8); xU32(b, 202); // mov eax, 202 (SYS_futex)
  xByte(b, 0x0f); xByte(b, 0x05); // syscall
  xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, 32); // add rsp, 32
  xByte(b, 0x31); xByte(b, 0xc9); // xor ecx, ecx
  xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0xf5); // cmp eax, -11 (EAGAIN -> 1)
  xByte(b, 0x75); xByte(b, 2); // jne +2
  xByte(b, 0xb1); xByte(b, 1); // mov cl, 1
  xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x92); // cmp eax, -110 (ETIMEDOUT -> 2)
  xByte(b, 0x75); xByte(b, 2); // jne +2
  xByte(b, 0xb1); xByte(b, 2); // mov cl, 2
  xByte(b, 0x89); xByte(b, 0xc8); // mov eax, ecx
}

function emitXExpr(st: XState, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let b: usize = st.buf;
  let node: AstNode = changetype<AstNode>(exprPtr);
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    if (k == NK_BOOL) {
      xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0);
      xU32(b, node.intVal != 0 ? 1 : 0);
      return;
    }
    let maxU32: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
    let minI32: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
    let maxI32: i64 = ((1 as i64) << (31 as i64)) - (1 as i64);
    let v64: i64 = node.intVal as i64;
    if ((node.intVal64 as i32) == node.intVal) {
      if (
        node.resolvedType == TY_I64 ||
        node.resolvedType == TY_U64 ||
        node.resolvedType == TY_U32 ||
        node.resolvedType == TY_USIZE ||
        isPtrType(node.resolvedType) ||
        node.intVal64 > maxU32 ||
        node.intVal64 < minI32
      ) {
        v64 = node.intVal64;
      }
    }
    if (v64 >= minI32 && v64 <= maxI32) {
      xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0);
      xU32(b, v64 as i32);
    } else {
      xByte(b, 0x48); xByte(b, 0xb8);
      xU32(b, v64 as i32);
      xU32(b, (v64 >> (32 as i64)) as i32);
    }
    return;
  }

  if (k == NK_FLOAT) {
    // mov rax, imm64 (IEEE-754 bits)
    let scratch: usize = alloc(8);
    store<f64>(scratch, node.floatVal);
    xByte(b, 0x48); xByte(b, 0xb8);
    xU32(b, load<i32>(scratch));
    xU32(b, load<i32>(scratch + 4));
    return;
  }

  if (k == NK_STR) {
    // lea rax, [rip + rel32]
    xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x05);
    let patchOff: i32 = xLen(b);
    xU32(b, 0);
    st.strFixups = addStrFixup(st.strFixups, patchOff, node.namePtr, node.nameLen);
    return;
  }

  if (k == NK_IDENT) {
    emitLoadSlot(st, node.resolvedIdx);
    return;
  }

  if (k == NK_CAST) {
    emitXExpr(st, node.left);
    let srcIsF: bool = node.intVal == TY_F64 || node.intVal == TY_F32;
    let dstIsF: bool = node.resolvedType == TY_F64 || node.resolvedType == TY_F32;
    if (!srcIsF && dstIsF) {
      // cvtsi2sd xmm0, eax; movq rax, xmm0
      xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x2a); xByte(b, 0xc0);
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
    } else if (srcIsF && !dstIsF) {
      // movq xmm0, rax; cvttsd2si eax, xmm0
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0);
      xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x2c); xByte(b, 0xc0);
      if (node.resolvedType == TY_I32 || node.resolvedType == TY_I64) {
        xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc0); // movsxd rax, eax
      }
    } else if (!srcIsF && !dstIsF && node.resolvedType == TY_I64 && node.intVal != TY_I64 && node.intVal != TY_U64 && node.intVal != TY_U32 && node.intVal != TY_USIZE) {
      xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc0); // movsxd rax, eax
    }
    return;
  }

  if (k == NK_UNARY) {
    emitXExpr(st, node.left);
    if (node.op == TK_MINUS) {
      if (node.resolvedType == TY_F64 || node.resolvedType == TY_F32) {
        // movq xmm1, rax; xorpd xmm0, xmm0; subsd xmm0, xmm1; movq rax, xmm0
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc8);
        xByte(b, 0x66); xByte(b, 0x0f); xByte(b, 0x57); xByte(b, 0xc0);
        xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5c); xByte(b, 0xc1);
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
      } else {
        xByte(b, 0x48); xByte(b, 0xf7); xByte(b, 0xd8); // neg rax
      }
    } else if (node.op == TK_BANG) {
      xByte(b, 0x85); xByte(b, 0xc0);
      xByte(b, 0x0f); xByte(b, 0x94); xByte(b, 0xc0);
      xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0xc0);
    } else if (node.op == TK_TILDE) {
      xByte(b, 0x48); xByte(b, 0xf7); xByte(b, 0xd0);
    } else if (node.op == TK_STAR) {
      if (node.resolvedType == TY_U8) { xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0x00); }
      else if (node.resolvedType == TY_F64 || node.resolvedType == TY_I64 || node.resolvedType == TY_U64 || isPtrType(node.resolvedType)) { xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x00); }
      else if (node.resolvedType == TY_F32) {
        // movss xmm0, [rax]; cvtss2sd xmm0, xmm0; movq rax, xmm0
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x00);
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0);
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
      }
      else if (node.resolvedType == TY_USIZE || node.resolvedType == TY_U32 || node.resolvedType >= TY_STRUCT_BASE) { xByte(b, 0x8b); xByte(b, 0x00); }
      else { xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0x00); }
    }
    return;
  }

  if (k == NK_BINARY) {
    let op: i32 = node.op;
    // Short-circuit && and ||
    if (op == TK_ANDAND) {
      emitXExpr(st, node.left);
      xByte(b, 0x85); xByte(b, 0xc0);
      xByte(b, 0x0f); xByte(b, 0x84); // jz false
      let pFalse: i32 = xLen(b);
      xU32(b, 0);
      emitXExpr(st, node.right);
      xByte(b, 0x85); xByte(b, 0xc0);
      xByte(b, 0x0f); xByte(b, 0x95); xByte(b, 0xc0); // setne al
      xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0xc0);
      xByte(b, 0xe9); // jmp end
      let pEnd: i32 = xLen(b);
      xU32(b, 0);
      xPatch32(b, pFalse, xLen(b) - (pFalse + 4));
      xByte(b, 0x48); xByte(b, 0x31); xByte(b, 0xc0); // xor rax, rax
      xPatch32(b, pEnd, xLen(b) - (pEnd + 4));
      return;
    }
    if (op == TK_OROR) {
      emitXExpr(st, node.left);
      xByte(b, 0x85); xByte(b, 0xc0);
      xByte(b, 0x0f); xByte(b, 0x85); // jnz true
      let pTrue: i32 = xLen(b);
      xU32(b, 0);
      emitXExpr(st, node.right);
      xByte(b, 0x85); xByte(b, 0xc0);
      xByte(b, 0x0f); xByte(b, 0x95); xByte(b, 0xc0);
      xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0xc0);
      xByte(b, 0xe9);
      let pEnd: i32 = xLen(b);
      xU32(b, 0);
      xPatch32(b, pTrue, xLen(b) - (pTrue + 4));
      xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, 1);
      xPatch32(b, pEnd, xLen(b) - (pEnd + 4));
      return;
    }

    emitXExpr(st, node.left);
    let lt: i32 = changetype<AstNode>(node.left).resolvedType;
    let isF: bool = node.intVal == TY_F64 || node.intVal == TY_F32;
    if (isF && lt != TY_F64 && lt != TY_F32) {
      xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x2a); xByte(b, 0xc0);
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
    }
    xByte(b, 0x50); // push rax
    emitXExpr(st, node.right);
    let rt: i32 = changetype<AstNode>(node.right).resolvedType;
    if (isF && rt != TY_F64 && rt != TY_F32) {
      xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x2a); xByte(b, 0xc0);
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
    }

    if (isF) {
      // movq xmm1, rax; pop rax; movq xmm0, rax
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc8);
      xByte(b, 0x58);
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0);
      if (op == TK_PLUS) { xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x58); xByte(b, 0xc1); }
      else if (op == TK_MINUS) { xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5c); xByte(b, 0xc1); }
      else if (op == TK_STAR) { xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x59); xByte(b, 0xc1); }
      else if (op == TK_SLASH) { xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5e); xByte(b, 0xc1); }
      else {
        // comisd xmm0, xmm1
        xByte(b, 0x66); xByte(b, 0x0f); xByte(b, 0x2f); xByte(b, 0xc1);
        let cc: i32 = 0x94;
        if (op == TK_EQEQ) cc = 0x94;
        else if (op == TK_NEQ) cc = 0x95;
        else if (op == TK_LT) cc = 0x92;   // setb
        else if (op == TK_LTE) cc = 0x96;  // setbe
        else if (op == TK_GT) cc = 0x97;   // seta
        else if (op == TK_GTE) cc = 0x93;  // setae
        xByte(b, 0x0f); xByte(b, cc); xByte(b, 0xc0);
        xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0xc0);
        return;
      }
      // movq rax, xmm0
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
      return;
    }

    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc1); // mov rcx, rax
    xByte(b, 0x58); // pop rax
    if (op == TK_PLUS) { xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xc8); }
    else if (op == TK_MINUS) { xByte(b, 0x48); xByte(b, 0x29); xByte(b, 0xc8); }
    else if (op == TK_STAR) { xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xaf); xByte(b, 0xc1); }
    else if (op == TK_SLASH || op == TK_PERCENT) {
      xByte(b, 0x48); xByte(b, 0x99);
      xByte(b, 0x48); xByte(b, 0xf7); xByte(b, 0xf9);
      if (op == TK_PERCENT) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xd0); }
    }
    else if (op == TK_AMP) { xByte(b, 0x48); xByte(b, 0x21); xByte(b, 0xc8); }
    else if (op == TK_PIPE) { xByte(b, 0x48); xByte(b, 0x09); xByte(b, 0xc8); }
    else if (op == TK_CARET) { xByte(b, 0x48); xByte(b, 0x31); xByte(b, 0xc8); }
    else if (op == TK_SHL) { xByte(b, 0x48); xByte(b, 0xd3); xByte(b, 0xe0); }
    else if (op == TK_SHR) { xByte(b, 0x48); xByte(b, 0xd3); xByte(b, 0xf8); }
    else {
      let rt: i32 = changetype<AstNode>(node.right).resolvedType;
      if (lt == TY_I64 || rt == TY_I64 || lt == TY_U64 || rt == TY_U64 || lt == TY_USIZE || rt == TY_USIZE || isPtrType(lt) || isPtrType(rt)) {
        xByte(b, 0x48);
      }
      xByte(b, 0x39); xByte(b, 0xc8);
      let cc: i32 = 0x94;
      switch (op) {
        case TK_EQEQ: cc = 0x94; break;
        case TK_NEQ: cc = 0x95; break;
        case TK_LT: cc = 0x9c; break;
        case TK_GTE: cc = 0x9d; break;
        case TK_LTE: cc = 0x9e; break;
        case TK_GT: cc = 0x9f; break;
        default: cc = 0x94; break;
      }
      xByte(b, 0x0f); xByte(b, cc); xByte(b, 0xc0);
      xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0xc0);
    }
    return;
  }

  if (k == NK_TERNARY) {
    emitXExpr(st, node.left);
    xByte(b, 0x85); xByte(b, 0xc0);
    xByte(b, 0x0f); xByte(b, 0x84);
    let pElse: i32 = xLen(b);
    xU32(b, 0);
    emitXExpr(st, node.right);
    xByte(b, 0xe9);
    let pEnd: i32 = xLen(b);
    xU32(b, 0);
    xPatch32(b, pElse, xLen(b) - (pElse + 4));
    emitXExpr(st, node.extra);
    xPatch32(b, pEnd, xLen(b) - (pEnd + 4));
    return;
  }

  if (k == NK_RECORD_LIT) {
    let size: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 8;
    // mov rcx, [rip + rel32(__elf_bump)]
    xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0d);
    let pLoad: i32 = xLen(b);
    xU32(b, 0);
    st.bumpFixups = addFixup(st.bumpFixups, pLoad, 0);

    // lea rdx, [rcx + size]
    xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x91); xU32(b, size);
    // mov [rip + rel32(__elf_bump)], rdx
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x15);
    let pStore: i32 = xLen(b);
    xU32(b, 0);
    st.bumpFixups = addFixup(st.bumpFixups, pStore, 0);

    // push rcx (record ptr)
    xByte(b, 0x51);
    let pPtr: usize = node.firstChild;
    while (pPtr != 0) {
      let prop: AstNode = changetype<AstNode>(pPtr);
      if (prop.kind == NK_PROP && prop.right != 0) {
        emitXExpr(st, prop.right);
        // mov rcx, [rsp]
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0c); xByte(b, 0x24);
        if (prop.resolvedType == TY_U8) {
          xByte(b, 0x88); xByte(b, 0x81); xU32(b, prop.resolvedIdx); // mov [rcx + off], al
        } else if (prop.resolvedType == TY_F64 || prop.resolvedType == TY_I64 || prop.resolvedType == TY_U64) {
          xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x81); xU32(b, prop.resolvedIdx); // mov [rcx + off], rax
        } else if (prop.resolvedType == TY_F32) {
          // movq xmm0, rax; cvtsd2ss xmm0, xmm0; movss [rcx + off], xmm0
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0);
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0);
          xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x11); xByte(b, 0x81); xU32(b, prop.resolvedIdx);
        } else {
          xByte(b, 0x89); xByte(b, 0x81); xU32(b, prop.resolvedIdx); // mov [rcx + off], eax
        }
      }
      pPtr = prop.next;
    }
    xByte(b, 0x58); // pop rax (record ptr)
    return;
  }

  if (k == NK_ARRAY_LIT) {
    let firstElem: usize = node.firstChild;
    let isWide: bool = firstElem != 0 && (
      changetype<AstNode>(firstElem).resolvedType == TY_F64 ||
      changetype<AstNode>(firstElem).resolvedType == TY_I64 ||
      changetype<AstNode>(firstElem).resolvedType == TY_U64 ||
      isPtrType(changetype<AstNode>(firstElem).resolvedType)
    );
    let size: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    if (isWide && node.intVal > 0 && size < node.intVal * 8) size = node.intVal * 8;
    xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0d);
    let pLoad: i32 = xLen(b);
    xU32(b, 0);
    st.bumpFixups = addFixup(st.bumpFixups, pLoad, 0);

    xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x91); xU32(b, size);
    xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x15);
    let pStore: i32 = xLen(b);
    xU32(b, 0);
    st.bumpFixups = addFixup(st.bumpFixups, pStore, 0);

    xByte(b, 0x51); // push rcx (array ptr)
    let elemPtr: usize = node.firstChild;
    let off: i32 = 0;
    while (elemPtr != 0) {
      let elem: AstNode = changetype<AstNode>(elemPtr);
      emitXExpr(st, elemPtr);
      xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0c); xByte(b, 0x24); // mov rcx, [rsp]
      if (elem.resolvedType == TY_F64 || elem.resolvedType == TY_I64 || elem.resolvedType == TY_U64 || isPtrType(elem.resolvedType)) {
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x81); xU32(b, off);
        off += 8;
      } else {
        xByte(b, 0x89); xByte(b, 0x81); xU32(b, off);
        off += 4;
      }
      elemPtr = elem.next;
    }
    xByte(b, 0x58); // pop rax (array ptr)
    return;
  }

  if (k == NK_MEMBER) {
    emitXExpr(st, node.left);
    if (node.extLen == 1) {
      xByte(b, 0x0f); xByte(b, 0xae); xByte(b, 0xf0); // mfence before MMIO load
    }
    if (node.resolvedType == TY_U8) {
      xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0x80); xU32(b, node.resolvedIdx); // movzx eax, byte [rax + off]
    } else if (node.resolvedType == TY_F64 || node.resolvedType == TY_I64 || node.resolvedType == TY_U64) {
      xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x80); xU32(b, node.resolvedIdx); // mov rax, [rax + off]
    } else if (node.resolvedType == TY_F32) {
      // movss xmm0, [rax + off]; cvtss2sd xmm0, xmm0; movq rax, xmm0
      xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x80); xU32(b, node.resolvedIdx);
      xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0);
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
    } else if (node.resolvedType == TY_USIZE || node.resolvedType == TY_U32 || isPtrType(node.resolvedType) || node.resolvedType >= TY_STRUCT_BASE) {
      xByte(b, 0x8b); xByte(b, 0x80); xU32(b, node.resolvedIdx); // mov eax, dword [rax + off] (zero-extend)
    } else {
      xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0x80); xU32(b, node.resolvedIdx); // movsxd rax, dword [rax + off]
    }
    return;
  }

  if (k == NK_INDEX) {
    let elemSize: i32 = node.resolvedIdx > 0 ? node.resolvedIdx : 4;
    emitXExpr(st, node.left);
    xByte(b, 0x50); // push base
    emitXExpr(st, node.right);
    if (elemSize > 1) {
      xByte(b, 0x48); xByte(b, 0x69); xByte(b, 0xc0); xU32(b, elemSize); // imul rax, rax, elemSize
    }
    xByte(b, 0x59); // pop rcx (base)
    xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xc8); // add rax, rcx
    if (node.resolvedType == TY_U8) { xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0x00); } // movzx eax, byte [rax]
    else if (node.resolvedType == TY_F64 || node.resolvedType == TY_I64 || node.resolvedType == TY_U64) { xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x00); } // mov rax, [rax]
    else if (node.resolvedType == TY_F32) {
      xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x00); // movss xmm0, [rax]
      xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0); // cvtss2sd xmm0, xmm0
      xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0); // movq rax, xmm0
    }
    else if (node.resolvedType == TY_USIZE || node.resolvedType == TY_U32 || isPtrType(node.resolvedType) || node.resolvedType >= TY_STRUCT_BASE) { xByte(b, 0x8b); xByte(b, 0x00); } // mov eax, dword [rax]
    else { xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0x00); } // movsxd rax, dword [rax]
    return;
  }

  if (k == NK_ASSIGN) {
    let lhs: AstNode = changetype<AstNode>(node.left);
    if (lhs.kind == NK_IDENT) {
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        emitLoadSlot(st, lhs.resolvedIdx);
        xByte(b, 0x50);
        emitXExpr(st, node.right);
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc1);
        xByte(b, 0x58);
        if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_F32) {
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc9); // movq xmm1, rcx
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0); // movq xmm0, rax
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, node.op == TK_PLUSEQ ? 0x58 : 0x5c); xByte(b, 0xc1); // addsd/subsd xmm0, xmm1
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0); // movq rax, xmm0
        } else {
          if (node.op == TK_PLUSEQ) { xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xc8); }
          else { xByte(b, 0x48); xByte(b, 0x29); xByte(b, 0xc8); }
        }
      } else {
        emitXExpr(st, node.right);
      }
      emitStoreSlot(st, lhs.resolvedIdx);
    } else if (lhs.kind == NK_MEMBER) {
      emitXExpr(st, lhs.left);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, node.right);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0c); xByte(b, 0x24); // mov rcx, [rsp]
        if (lhs.resolvedType == TY_F64) {
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc8); // movq xmm1, rax
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x81); xU32(b, lhs.resolvedIdx); // movsd xmm0, [rcx + disp32]
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, node.op == TK_PLUSEQ ? 0x58 : 0x5c); xByte(b, 0xc1); // addsd/subsd xmm0, xmm1
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0); // movq rax, xmm0
        } else if (lhs.resolvedType == TY_F32) {
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc8); // movq xmm1, rax
          xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x81); xU32(b, lhs.resolvedIdx); // movss xmm0, [rcx + disp32]
          xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0); // cvtss2sd xmm0, xmm0
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, node.op == TK_PLUSEQ ? 0x58 : 0x5c); xByte(b, 0xc1); // addsd/subsd xmm0, xmm1
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0); // movq rax, xmm0
        } else {
          xByte(b, 0x8b); xByte(b, 0x91); xU32(b, lhs.resolvedIdx); // mov edx, [rcx + disp32]
          if (node.op == TK_PLUSEQ) { xByte(b, 0x01); xByte(b, 0xc2); } // add edx, eax
          else { xByte(b, 0x29); xByte(b, 0xc2); } // sub edx, eax
          xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc2); // movsxd rax, edx
        }
      }
      xByte(b, 0x59); // pop rcx (ptr)
      if (lhs.resolvedType == TY_U8) { xByte(b, 0x88); xByte(b, 0x81); xU32(b, lhs.resolvedIdx); }
      else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x81); xU32(b, lhs.resolvedIdx); }
      else if (lhs.resolvedType == TY_F32) {
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0); // movq xmm0, rax
        xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0); // cvtsd2ss xmm0, xmm0
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x11); xByte(b, 0x81); xU32(b, lhs.resolvedIdx); // movss [rcx + disp32], xmm0
      }
      else { xByte(b, 0x89); xByte(b, 0x81); xU32(b, lhs.resolvedIdx); }
      if (lhs.extLen == 1) {
        xByte(b, 0x0f); xByte(b, 0xae); xByte(b, 0xf0); // mfence after MMIO store
      }
    } else if (lhs.kind == NK_INDEX) {
      let elemSize: i32 = lhs.resolvedIdx > 0 ? lhs.resolvedIdx : 4;
      emitXExpr(st, lhs.left);
      xByte(b, 0x50);
      emitXExpr(st, lhs.right);
      if (elemSize > 1) { xByte(b, 0x48); xByte(b, 0x69); xByte(b, 0xc0); xU32(b, elemSize); }
      xByte(b, 0x59); // pop rcx (base)
      xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xc1); // add rcx, rax
      xByte(b, 0x51); // push addr
      emitXExpr(st, node.right);
      if (node.op == TK_PLUSEQ || node.op == TK_MINUSEQ) {
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0c); xByte(b, 0x24); // mov rcx, [rsp]
        if (lhs.resolvedType == TY_F64) {
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc8); // movq xmm1, rax
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x01); // movsd xmm0, [rcx]
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, node.op == TK_PLUSEQ ? 0x58 : 0x5c); xByte(b, 0xc1); // addsd/subsd xmm0, xmm1
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0); // movq rax, xmm0
        } else if (lhs.resolvedType == TY_F32) {
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc8); // movq xmm1, rax
          xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x01); // movss xmm0, [rcx]
          xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0); // cvtss2sd xmm0, xmm0
          xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, node.op == TK_PLUSEQ ? 0x58 : 0x5c); xByte(b, 0xc1); // addsd/subsd xmm0, xmm1
          xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0); // movq rax, xmm0
        } else if (lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) {
          xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x11); // mov rdx, [rcx]
          if (node.op == TK_PLUSEQ) { xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xc2); }
          else { xByte(b, 0x48); xByte(b, 0x29); xByte(b, 0xc2); }
          xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xd0); // mov rax, rdx
        } else {
          if (lhs.resolvedType == TY_U8) { xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0x11); }
          else { xByte(b, 0x8b); xByte(b, 0x11); } // mov edx, [rcx]
          if (node.op == TK_PLUSEQ) { xByte(b, 0x01); xByte(b, 0xc2); }
          else { xByte(b, 0x29); xByte(b, 0xc2); }
          xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc2); // movsxd rax, edx
        }
      }
      xByte(b, 0x59); // pop rcx (addr)
      if (lhs.resolvedType == TY_U8) { xByte(b, 0x88); xByte(b, 0x01); }
      else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x01); }
      else if (lhs.resolvedType == TY_F32) {
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0); // movq xmm0, rax
        xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0); // cvtsd2ss xmm0, xmm0
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x11); xByte(b, 0x01); // movss [rcx], xmm0
      }
      else { xByte(b, 0x89); xByte(b, 0x01); }
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitXExpr(st, lhs.left);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, node.right);
      xByte(b, 0x59); // pop rcx
      if (lhs.resolvedType == TY_U8) { xByte(b, 0x88); xByte(b, 0x01); }
      else if (lhs.resolvedType == TY_F64 || lhs.resolvedType == TY_I64 || lhs.resolvedType == TY_U64 || isPtrType(lhs.resolvedType)) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x01); }
      else if (lhs.resolvedType == TY_F32) {
        // movq xmm0, rax; cvtsd2ss xmm0, xmm0; movss [rcx], xmm0
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0);
        xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0);
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x11); xByte(b, 0x01);
      }
      else { xByte(b, 0x89); xByte(b, 0x01); }
    }
    return;
  }

  if (k == NK_CALL) {
    if (node.resolvedIdx == -2) {
      // load<T>(ptr)
      emitXExpr(st, node.firstChild);
      if (node.resolvedType == TY_U8) { xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0x00); } // movzx eax, byte [rax]
      else if (node.resolvedType == TY_F64 || node.resolvedType == TY_I64 || node.resolvedType == TY_U64) { xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x00); }
      else if (node.resolvedType == TY_F32) {
        // movss xmm0, [rax]; cvtss2sd xmm0, xmm0; movq rax, xmm0
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x10); xByte(b, 0x00);
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0);
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x7e); xByte(b, 0xc0);
      }
      else if (node.resolvedType == TY_USIZE || node.resolvedType == TY_U32 || isPtrType(node.resolvedType) || node.resolvedType >= TY_STRUCT_BASE) { xByte(b, 0x8b); xByte(b, 0x00); }
      else { xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0x00); }
      return;
    }
    if (node.resolvedIdx == -3) {
      // store<T>(ptr, val)
      let arg0: usize = node.firstChild;
      let arg1: usize = changetype<AstNode>(arg0).next;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, arg1);
      xByte(b, 0x59); // pop rcx
      let storeTy: i32 = node.extra != 0 ? changetype<AstNode>(node.extra).resolvedType : 1;
      if (storeTy == TY_U8) { xByte(b, 0x88); xByte(b, 0x01); }
      else if (storeTy == TY_F64 || storeTy == TY_I64 || storeTy == TY_U64) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x01); }
      else if (storeTy == TY_F32) {
        // movq xmm0, rax; cvtsd2ss xmm0, xmm0; movss [rcx], xmm0
        xByte(b, 0x66); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0x6e); xByte(b, 0xc0);
        xByte(b, 0xf2); xByte(b, 0x0f); xByte(b, 0x5a); xByte(b, 0xc0);
        xByte(b, 0xf3); xByte(b, 0x0f); xByte(b, 0x11); xByte(b, 0x01);
      }
      else { xByte(b, 0x89); xByte(b, 0x01); }
      return;
    }
    if (node.resolvedIdx == -4) {
      // changetype
      emitXExpr(st, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -5) {
      // memory.grow(pages): align __elf_bump to 64KB, advance by (pages << 16), return prevPages
      emitXExpr(st, node.firstChild);
      xByte(b, 0x48); xByte(b, 0xc1); xByte(b, 0xe0); xByte(b, 0x10); // shl rax, 16
      xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0d);
      let pLoad: i32 = xLen(b);
      xU32(b, 0);
      st.bumpFixups = addFixup(st.bumpFixups, pLoad, 0);
      xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc1); xU32(b, 65535); // add rcx, 65535
      xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xe1); xU32(b, -65536); // and rcx, -65536
      xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x14); xByte(b, 0x01); // lea rdx, [rcx + rax]
      xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x15);
      let pStore: i32 = xLen(b);
      xU32(b, 0);
      st.bumpFixups = addFixup(st.bumpFixups, pStore, 0);
      xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc8); // mov rax, rcx
      xByte(b, 0x48); xByte(b, 0xc1); xByte(b, 0xe8); xByte(b, 0x10); // shr rax, 16
      return;
    }
    if (node.resolvedIdx == -30) {
      // memory.copy(dst, src, len)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push dst
      emitXExpr(st, arg1);
      xByte(b, 0x50); // push src
      emitXExpr(st, arg2);
      xByte(b, 0x89); xByte(b, 0xc1); // mov ecx, eax
      xByte(b, 0x5e); // pop rsi (src)
      xByte(b, 0x5f); // pop rdi (dst)
      xByte(b, 0x85); xByte(b, 0xc9); // test ecx, ecx
      xByte(b, 0x7e); xByte(b, 0x03); // jle +3
      xByte(b, 0xfc); // cld
      xByte(b, 0xf3); xByte(b, 0xa4); // rep movsb
      return;
    }
    if (node.resolvedIdx == -31) {
      // memory.fill(dst, val, len)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push dst
      emitXExpr(st, arg1);
      xByte(b, 0x50); // push val
      emitXExpr(st, arg2);
      xByte(b, 0x89); xByte(b, 0xc1); // mov ecx, eax
      xByte(b, 0x58); // pop rax (val)
      xByte(b, 0x5f); // pop rdi (dst)
      xByte(b, 0x85); xByte(b, 0xc9); // test ecx, ecx
      xByte(b, 0x7e); xByte(b, 0x03); // jle +3
      xByte(b, 0xfc); // cld
      xByte(b, 0xf3); xByte(b, 0xaa); // rep stosb
      return;
    }
    if (node.resolvedIdx == -20) {
      // atomicLoad<T>(ptr, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let elemTy: i32 = atomicElemTypeX(node, arg0, 0);
      emitXExpr(st, arg0);
      if (isAtomic64X(elemTy)) {
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x00); // mov rax, [rax]
      } else if (elemTy == TY_U32) {
        xByte(b, 0x8b); xByte(b, 0x00); // mov eax, [rax]
      } else {
        xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0x00); // movsxd rax, dword [rax]
      }
      if (arg1 != 0) {
        let ordNode: AstNode = changetype<AstNode>(arg1);
        if (ordNode.kind == NK_INT) {
          if (ordNode.intVal != 0) {
            xByte(b, 0x0f); xByte(b, 0xae); xByte(b, 0xf0); // mfence
          }
        } else {
          xByte(b, 0x50); // push rax
          emitXExpr(st, arg1);
          xByte(b, 0x48); xByte(b, 0x85); xByte(b, 0xc0); // test rax, rax
          xByte(b, 0x58); // pop rax (preserves ZF)
          xByte(b, 0x74); xByte(b, 0x03); // jz +3
          xByte(b, 0x0f); xByte(b, 0xae); xByte(b, 0xf0); // mfence
        }
      }
      return;
    }
    if (node.resolvedIdx == -21) {
      // atomicStore<T>(ptr, val, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeX(node, arg0, arg1);
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        xByte(b, 0x50); // push val
        emitXExpr(st, arg2);
        xByte(b, 0x58); // pop val
      }
      xByte(b, 0x59); // pop rcx (ptr)
      if (isAtomic64X(elemTy)) {
        xByte(b, 0x48); xByte(b, 0x87); xByte(b, 0x01); // xchg [rcx], rax
      } else {
        xByte(b, 0x87); xByte(b, 0x01); // xchg [rcx], eax
      }
      return;
    }
    if (node.resolvedIdx == -22) {
      // atomicCas<T>(ptr, expected, desired, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let arg3: usize = arg2 != 0 ? changetype<AstNode>(arg2).next : 0;
      let elemTy: i32 = atomicElemTypeX(node, arg0, arg1);
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, arg1);
      xByte(b, 0x50); // push expected
      emitXExpr(st, arg2);
      xByte(b, 0x50); // push desired
      if (arg3 != 0 && changetype<AstNode>(arg3).kind != NK_INT) {
        emitXExpr(st, arg3);
      }
      xByte(b, 0x5a); // pop rdx (desired)
      xByte(b, 0x58); // pop rax (expected)
      xByte(b, 0x59); // pop rcx (ptr)
      if (isAtomic64X(elemTy)) {
        xByte(b, 0xf0); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xb1); xByte(b, 0x11); // lock cmpxchg [rcx], rdx
      } else {
        xByte(b, 0xf0); xByte(b, 0x0f); xByte(b, 0xb1); xByte(b, 0x11); // lock cmpxchg [rcx], edx
        if (elemTy == TY_U32) {
          xByte(b, 0x89); xByte(b, 0xc0); // mov eax, eax (zero-extend)
        } else {
          xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc0); // movsxd rax, eax
        }
      }
      return;
    }
    if ((node.resolvedIdx == -23 || node.resolvedIdx == -49) && node.firstChild != 0) {
      // atomicAdd (-23) / atomicSub (-49)<T>(ptr, delta, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeX(node, arg0, arg1);
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        xByte(b, 0x50); // push delta
        emitXExpr(st, arg2);
        xByte(b, 0x58); // pop delta
      }
      xByte(b, 0x59); // pop rcx (ptr)
      if (isAtomic64X(elemTy)) {
        if (node.resolvedIdx == -49) {
          xByte(b, 0x48); xByte(b, 0xf7); xByte(b, 0xd8); // neg rax
        }
        xByte(b, 0xf0); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xc1); xByte(b, 0x01); // lock xadd [rcx], rax
      } else {
        if (node.resolvedIdx == -49) {
          xByte(b, 0xf7); xByte(b, 0xd8); // neg eax
        }
        xByte(b, 0xf0); xByte(b, 0x0f); xByte(b, 0xc1); xByte(b, 0x01); // lock xadd [rcx], eax
        if (elemTy == TY_U32) {
          xByte(b, 0x89); xByte(b, 0xc0); // mov eax, eax (zero-extend)
        } else {
          xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc0); // movsxd rax, eax
        }
      }
      return;
    }
    if (node.resolvedIdx == -24) {
      // fence(order)
      if (node.firstChild != 0 && changetype<AstNode>(node.firstChild).kind != NK_INT) {
        emitXExpr(st, node.firstChild);
      }
      xByte(b, 0x0f); xByte(b, 0xae); xByte(b, 0xf0); // mfence
      return;
    }
    if (node.resolvedIdx == -45 && node.firstChild != 0) {
      // atomicExchange<T>(ptr, val, order)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeX(node, arg0, arg1);
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, arg1);
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        xByte(b, 0x50); // push val
        emitXExpr(st, arg2);
        xByte(b, 0x58); // pop val
      }
      xByte(b, 0x59); // pop rcx (ptr)
      if (isAtomic64X(elemTy)) {
        xByte(b, 0x48); xByte(b, 0x87); xByte(b, 0x01); // xchg [rcx], rax
      } else {
        xByte(b, 0x87); xByte(b, 0x01); // xchg [rcx], eax
        if (elemTy == TY_U32) {
          xByte(b, 0x89); xByte(b, 0xc0); // mov eax, eax (zero-extend)
        } else {
          xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc0); // movsxd rax, eax
        }
      }
      return;
    }
    if ((node.resolvedIdx <= -46 && node.resolvedIdx >= -48 || node.resolvedIdx == -50 || node.resolvedIdx == -51) && node.firstChild != 0) {
      // atomicAnd (-46), atomicOr (-47), atomicXor (-48), atomicMin (-50), atomicMax (-51)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let elemTy: i32 = atomicElemTypeX(node, arg0, arg1);
      let is64: bool = isAtomic64X(elemTy);
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, arg1);
      xByte(b, 0x50); // push val
      if (arg2 != 0 && changetype<AstNode>(arg2).kind != NK_INT) {
        emitXExpr(st, arg2);
      }
      xByte(b, 0x41); xByte(b, 0x58); // pop r8 (val)
      xByte(b, 0x59); // pop rcx (ptr)
      if (is64) {
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x01); // mov rax, [rcx]
      } else {
        xByte(b, 0x8b); xByte(b, 0x01); // mov eax, [rcx]
      }
      let loopOff: i32 = xLen(b);
      if (is64) {
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc2); // mov rdx, rax
      } else {
        xByte(b, 0x89); xByte(b, 0xc2); // mov edx, eax
      }
      if (node.resolvedIdx == -46) {
        xByte(b, 0x4c); xByte(b, 0x21); xByte(b, 0xc2); // and rdx, r8
      } else if (node.resolvedIdx == -47) {
        xByte(b, 0x4c); xByte(b, 0x09); xByte(b, 0xc2); // or rdx, r8
      } else if (node.resolvedIdx == -48) {
        xByte(b, 0x4c); xByte(b, 0x31); xByte(b, 0xc2); // xor rdx, r8
      } else {
        // atomicMin (-50) / atomicMax (-51)
        let isMax: bool = node.resolvedIdx == -51;
        if (is64) {
          xByte(b, 0x49); xByte(b, 0x39); xByte(b, 0xc0); // cmp r8, rax
          xByte(b, 0x49); xByte(b, 0x0f); xByte(b, isMax ? 0x4f : 0x4c); xByte(b, 0xd0); // cmovg/cmovl rdx, r8
        } else {
          xByte(b, 0x41); xByte(b, 0x39); xByte(b, 0xc0); // cmp r8d, eax
          let ccOp: i32 = elemTy == TY_U32 ? (isMax ? 0x47 : 0x42) : (isMax ? 0x4f : 0x4c);
          xByte(b, 0x41); xByte(b, 0x0f); xByte(b, ccOp); xByte(b, 0xd0); // cmovcc edx, r8d
        }
      }
      if (is64) {
        xByte(b, 0xf0); xByte(b, 0x48); xByte(b, 0x0f); xByte(b, 0xb1); xByte(b, 0x11); // lock cmpxchg [rcx], rdx
      } else {
        xByte(b, 0xf0); xByte(b, 0x0f); xByte(b, 0xb1); xByte(b, 0x11); // lock cmpxchg [rcx], edx
      }
      let rel: i32 = loopOff - (xLen(b) + 2);
      xByte(b, 0x75); xByte(b, rel & 255); // jne loopOff
      if (!is64) {
        if (elemTy == TY_U32) {
          xByte(b, 0x89); xByte(b, 0xc0); // mov eax, eax (zero-extend)
        } else {
          xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc0); // movsxd rax, eax
        }
      }
      return;
    }
    if (node.resolvedIdx == -25 || node.resolvedIdx == -52) {
      // atomicWait32 (-25) / atomicWait64 (-52)(ptr, expected, timeoutNs) -> Linux SYS_futex(FUTEX_WAIT_PRIVATE)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      if (arg1 != 0) emitXExpr(st, arg1);
      else { xByte(b, 0x31); xByte(b, 0xc0); } // xor eax, eax
      xByte(b, 0x50); // push expected
      if (arg2 != 0) {
        emitXExpr(st, arg2);
        if (changetype<AstNode>(arg2).resolvedType != TY_I64) {
          xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xc0); // movsxd rax, eax
        }
      } else {
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, -1); // mov rax, -1
      }
      if (node.resolvedIdx == -52) {
        // Check 64-bit [ptr] == expected64 before futex_wait on low 32 bits
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x7c); xByte(b, 0x24); xByte(b, 0x08); // mov rdi, [rsp+8] (ptr)
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x14); xByte(b, 0x24); // mov rdx, [rsp] (expected64)
        xByte(b, 0x48); xByte(b, 0x39); xByte(b, 0x17); // cmp [rdi], rdx
        let jEqOff: i32 = xLen(b);
        xByte(b, 0x0f); xByte(b, 0x84); xU32(b, 0); // je futex_wait
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, 16); // add rsp, 16
        xByte(b, 0xb8); xU32(b, 1); // mov eax, 1 (not-equal)
        let jDoneOff: i32 = xLen(b);
        xByte(b, 0xe9); xU32(b, 0); // jmp done
        xPatch32(b, jEqOff + 2, xLen(b) - (jEqOff + 6));
        emitXFutexWaitBody(b);
        xPatch32(b, jDoneOff + 1, xLen(b) - (jDoneOff + 5));
      } else {
        emitXFutexWaitBody(b);
      }
      return;
    }
    if (node.resolvedIdx == -54) {
      // threadId() -> Linux SYS_gettid (186)
      xByte(b, 0xb8); xU32(b, 186); // mov eax, 186
      xByte(b, 0x0f); xByte(b, 0x05); // syscall
      return;
    }
    if (node.resolvedIdx == -55) {
      // callIndirect1(fnPtr, arg0) -> r11 = fnPtr, arg0 -> rdi (SysV) / rcx (Win64), call r11
      let a0: usize = node.firstChild;
      let a1: usize = a0 != 0 ? changetype<AstNode>(a0).next : 0;
      if (a0 != 0) emitXExpr(st, a0);
      else { xByte(b, 0x31); xByte(b, 0xc0); } // xor eax, eax
      xByte(b, 0x50); // push rax (fnPtr)
      if (a1 != 0) emitXExpr(st, a1);
      else { xByte(b, 0x31); xByte(b, 0xc0); } // xor eax, eax
      if (st.abi == ABI_WIN64) {
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc1); // mov rcx, rax
      } else {
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, rax
      }
      xByte(b, 0x41); xByte(b, 0x5b); // pop r11 (fnPtr)
      if (st.abi == ABI_WIN64) {
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, 0x20); // sub rsp, 32
      }
      xByte(b, 0x41); xByte(b, 0xff); xByte(b, 0xd3); // call r11
      if (st.abi == ABI_WIN64) {
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, 0x20); // add rsp, 32
      }
      return;
    }
    if (node.resolvedIdx == -56) {
      // callIndirectRange(fnPtr, lo, hi, ctx) -> r11 = fnPtr, rdi/rsi/rdx (SysV) or rcx/rdx/r8 (Win64), call r11
      let a0: usize = node.firstChild;
      let a1: usize = a0 != 0 ? changetype<AstNode>(a0).next : 0;
      let a2: usize = a1 != 0 ? changetype<AstNode>(a1).next : 0;
      let a3: usize = a2 != 0 ? changetype<AstNode>(a2).next : 0;
      if (a0 != 0) emitXExpr(st, a0);
      else { xByte(b, 0x31); xByte(b, 0xc0); }
      xByte(b, 0x50); // push rax (fnPtr)
      if (a1 != 0) emitXExpr(st, a1);
      else { xByte(b, 0x31); xByte(b, 0xc0); }
      xByte(b, 0x50); // push rax (lo)
      if (a2 != 0) emitXExpr(st, a2);
      else { xByte(b, 0x31); xByte(b, 0xc0); }
      xByte(b, 0x50); // push rax (hi)
      if (a3 != 0) emitXExpr(st, a3);
      else { xByte(b, 0x31); xByte(b, 0xc0); }
      if (st.abi == ABI_WIN64) {
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc0); // mov r8, rax (ctx)
        xByte(b, 0x5a); // pop rdx (hi)
        xByte(b, 0x59); // pop rcx (lo)
        xByte(b, 0x41); xByte(b, 0x5b); // pop r11 (fnPtr)
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, 0x20); // sub rsp, 32
        xByte(b, 0x41); xByte(b, 0xff); xByte(b, 0xd3); // call r11
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, 0x20); // add rsp, 32
      } else {
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc2); // mov rdx, rax (ctx)
        xByte(b, 0x5e); // pop rsi (hi)
        xByte(b, 0x5f); // pop rdi (lo)
        xByte(b, 0x41); xByte(b, 0x5b); // pop r11 (fnPtr)
        xByte(b, 0x41); xByte(b, 0xff); xByte(b, 0xd3); // call r11
      }
      return;
    }
    if (node.resolvedIdx == -26) {
      // atomicNotify(ptr, count) -> Linux SYS_futex(FUTEX_WAKE_PRIVATE); negative count (-1) wakes INT_MAX
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      if (arg1 != 0) emitXExpr(st, arg1);
      else { xByte(b, 0xb8); xU32(b, 1); } // mov eax, 1
      xByte(b, 0x50); // push count
      xByte(b, 0x5a); // pop rdx (count)
      xByte(b, 0x85); xByte(b, 0xd2); // test edx, edx
      xByte(b, 0x79); xByte(b, 5); // jns +5
      xByte(b, 0xba); xU32(b, 0x7fffffff); // mov edx, INT_MAX
      xByte(b, 0x5f); // pop rdi (ptr)
      xByte(b, 0xbe); xU32(b, 129); // mov esi, 129 (FUTEX_WAKE_PRIVATE)
      xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xd2); // xor r10d, r10d
      xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xc0); // xor r8d, r8d
      xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xc9); // xor r9d, r9d
      xByte(b, 0xb8); xU32(b, 202); // mov eax, 202 (SYS_futex)
      xByte(b, 0x0f); xByte(b, 0x05); // syscall
      return;
    }
    if (node.resolvedIdx == -27) {
      // threadYield() -> pause
      xByte(b, 0xf3); xByte(b, 0x90);
      return;
    }
    if (node.resolvedIdx == -28) {
      // threadSpawn(workerFn, stackTop, argPtr) -> Linux SYS_clone
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      let arg2: usize = arg1 != 0 ? changetype<AstNode>(arg1).next : 0;
      let fnWasmIdx: i32 = arg0 != 0 ? changetype<AstNode>(arg0).resolvedIdx : 0;
      if (arg1 != 0) emitXExpr(st, arg1);
      else { xByte(b, 0x31); xByte(b, 0xc0); }
      xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xe0); xByte(b, 0xf0); // and rax, -16
      xByte(b, 0x50); // push rax (stackTop)
      if (arg2 != 0) emitXExpr(st, arg2);
      else { xByte(b, 0x31); xByte(b, 0xc0); } // xor eax, eax (argPtr)
      xByte(b, 0x5e); // pop rsi (stackTop)

      // lea rdx, [rip + rel32] (workerFn address)
      xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x15);
      let fnPatchOff: i32 = xLen(b);
      xU32(b, 0);
      st.fnAddrFixups = addFixup(st.fnAddrFixups, fnPatchOff, fnWasmIdx);

      // Push workerFnAddr and argPtr onto child stack
      xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x56); xByte(b, 0xf8); // mov [rsi - 8], rdx
      xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x46); xByte(b, 0xf0); // mov [rsi - 16], rax
      xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xee); xByte(b, 0x10); // sub rsi, 16

      // SYS_clone(CLONE_VM|CLONE_FS|CLONE_FILES|CLONE_SIGHAND|CLONE_THREAD, newsp, 0, 0, 0)
      xByte(b, 0xb8); xU32(b, 56); // mov eax, 56 (SYS_clone)
      xByte(b, 0xbf); xU32(b, 0x10f00); // mov edi, 0x10f00
      xByte(b, 0x31); xByte(b, 0xd2); // xor edx, edx
      xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xd2); // xor r10d, r10d
      xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xc0); // xor r8d, r8d
      xByte(b, 0x0f); xByte(b, 0x05); // syscall

      xByte(b, 0x48); xByte(b, 0x85); xByte(b, 0xc0); // test rax, rax
      xByte(b, 0x75); xByte(b, 13); // jnz +13 (parent skips child stub)
      // Child stub (13 bytes):
      xByte(b, 0x5f); // pop rdi (argPtr, 1B)
      xByte(b, 0x58); // pop rax (workerFnAddr, 1B)
      xByte(b, 0xff); xByte(b, 0xd0); // call rax (2B)
      xByte(b, 0xb8); xU32(b, 60); // mov eax, 60 (SYS_exit, 5B)
      xByte(b, 0x31); xByte(b, 0xff); // xor edi, edi (2B)
      xByte(b, 0x0f); xByte(b, 0x05); // syscall (2B)
      return;
    }
    if (node.resolvedIdx == -39) {
      // workgroupLoadF32(idx) -> 0.0 fallback on CPU
      if (node.firstChild != 0) emitXExpr(st, node.firstChild);
      xByte(b, 0x48); xByte(b, 0x31); xByte(b, 0xc0); // xor rax, rax (0.0)
      return;
    }
    if (node.resolvedIdx == -40) {
      // workgroupStoreF32(idx, val) -> no-op fallback on CPU
      let a: usize = node.firstChild;
      while (a != 0) {
        emitXExpr(st, a);
        a = changetype<AstNode>(a).next;
      }
      return;
    }
    if (node.resolvedIdx == -60) {
      // volatileLoad<T>(ptr)
      emitXExpr(st, node.firstChild);
      let loadTy: i32 = node.resolvedType;
      if (loadTy == TY_U8) { xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0x00); }
      else if (loadTy == TY_F64 || loadTy == TY_I64 || loadTy == TY_U64 || loadTy == TY_USIZE || isPtrType(loadTy)) { xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x00); }
      else if (loadTy == TY_U32) { xByte(b, 0x8b); xByte(b, 0x00); }
      else if (node.resolvedType == TY_USIZE || node.resolvedType == TY_U32 || node.resolvedType >= TY_STRUCT_BASE) { xByte(b, 0x8b); xByte(b, 0x00); }
      else { xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0x00); }
      return;
    }
    if (node.resolvedIdx == -61) {
      // volatileStore<T>(ptr, val)
      let arg0: usize = node.firstChild;
      let arg1: usize = arg0 != 0 ? changetype<AstNode>(arg0).next : 0;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push ptr
      emitXExpr(st, arg1);
      xByte(b, 0x59); // pop rcx
      let storeTy: i32 = TY_I32;
      if (node.extra != 0) storeTy = changetype<AstNode>(node.extra).resolvedType;
      else if (arg0 != 0 && isPtrType(changetype<AstNode>(arg0).resolvedType)) storeTy = ptrElemType(changetype<AstNode>(arg0).resolvedType);
      else if (arg1 != 0) storeTy = changetype<AstNode>(arg1).resolvedType;
      if (storeTy == TY_U8) { xByte(b, 0x88); xByte(b, 0x01); }
      else if (storeTy == TY_F64 || storeTy == TY_I64 || storeTy == TY_U64 || storeTy == TY_USIZE || isPtrType(storeTy)) { xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x01); }
      else { xByte(b, 0x89); xByte(b, 0x01); }
      return;
    }
    if (node.resolvedIdx == -62) {
      // ioBarrier() -> mfence
      xByte(b, 0x0f); xByte(b, 0xae); xByte(b, 0xf0);
      return;
    }
    if (node.resolvedIdx == -63) {
      // inb(port) -> mov dx, ax; xor eax, eax; in al, dx
      emitXExpr(st, node.firstChild);
      xByte(b, 0x66); xByte(b, 0x89); xByte(b, 0xc2);
      xByte(b, 0x31); xByte(b, 0xc0);
      xByte(b, 0xec);
      return;
    }
    if (node.resolvedIdx == -64) {
      // outb(port, val) -> out dx, al
      let arg0: usize = node.firstChild;
      let arg1: usize = changetype<AstNode>(arg0).next;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push port
      emitXExpr(st, arg1);
      xByte(b, 0x5a); // pop rdx
      xByte(b, 0xee); // out dx, al
      return;
    }
    if (node.resolvedIdx == -65) {
      // cli()
      xByte(b, 0xfa);
      return;
    }
    if (node.resolvedIdx == -66) {
      // sti()
      xByte(b, 0xfb);
      return;
    }
    if (node.resolvedIdx == -67) {
      // hlt()
      xByte(b, 0xf4);
      return;
    }
    if (node.resolvedIdx == -68) {
      // readCr3() -> mov rax, cr3
      xByte(b, 0x0f); xByte(b, 0x20); xByte(b, 0xd8);
      return;
    }
    if (node.resolvedIdx == -69) {
      // writeCr3(val) -> mov cr3, rax
      emitXExpr(st, node.firstChild);
      xByte(b, 0x0f); xByte(b, 0x22); xByte(b, 0xd8);
      return;
    }
    if (node.resolvedIdx == -70) {
      // invlpg(addr) -> invlpg [rax]
      emitXExpr(st, node.firstChild);
      xByte(b, 0x0f); xByte(b, 0x01); xByte(b, 0x38);
      return;
    }
    if (node.resolvedIdx == -71) {
      // rdmsr(msr) -> mov ecx, eax; rdmsr; shl rdx, 32; or rax, rdx
      emitXExpr(st, node.firstChild);
      xByte(b, 0x89); xByte(b, 0xc1);
      xByte(b, 0x0f); xByte(b, 0x32);
      xByte(b, 0x48); xByte(b, 0xc1); xByte(b, 0xe2); xByte(b, 0x20);
      xByte(b, 0x48); xByte(b, 0x09); xByte(b, 0xd0);
      return;
    }
    if (node.resolvedIdx == -72) {
      // wrmsr(msr, val) -> pop rcx; mov rdx, rax; shr rdx, 32; wrmsr
      let arg0: usize = node.firstChild;
      let arg1: usize = changetype<AstNode>(arg0).next;
      emitXExpr(st, arg0);
      xByte(b, 0x50); // push msr
      emitXExpr(st, arg1);
      xByte(b, 0x59); // pop rcx
      xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc2); // mov rdx, rax
      xByte(b, 0x48); xByte(b, 0xc1); xByte(b, 0xea); xByte(b, 0x20); // shr rdx, 32
      xByte(b, 0x0f); xByte(b, 0x30); // wrmsr
      return;
    }
    if (node.resolvedIdx == -73) {
      // rdtsc() -> rdtsc; shl rdx, 32; or rax, rdx
      xByte(b, 0x0f); xByte(b, 0x31);
      xByte(b, 0x48); xByte(b, 0xc1); xByte(b, 0xe2); xByte(b, 0x20);
      xByte(b, 0x48); xByte(b, 0x09); xByte(b, 0xd0);
      return;
    }
    if (node.resolvedIdx == -74) {
      // lidt(ptr) -> lidt [rax]
      emitXExpr(st, node.firstChild);
      xByte(b, 0x0f); xByte(b, 0x01); xByte(b, 0x18);
      return;
    }
    if (node.resolvedIdx == -75) {
      // lgdt(ptr) -> lgdt [rax]
      emitXExpr(st, node.firstChild);
      xByte(b, 0x0f); xByte(b, 0x01); xByte(b, 0x10);
      return;
    }
    if (node.resolvedIdx == -76) {
      // fnAddr(fnIdent) -> lea rax, [rip + rel32]
      xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x05);
      let pOff: i32 = xLen(b);
      xU32(b, 0);
      st.fnAddrFixups = addFixup(st.fnAddrFixups, pOff, node.intVal);
      return;
    }
    if (node.resolvedIdx == -77) {
      // setBasepri(prio) -> no-op on x86-64
      if (node.firstChild != 0) emitXExpr(st, node.firstChild);
      return;
    }
    if (node.resolvedIdx == -78) {
      // intTrigger(vec) -> int imm8
      let vec: i32 = node.firstChild != 0 ? changetype<AstNode>(node.firstChild).intVal : 0x20;
      xByte(b, 0xcd); xByte(b, vec & 255);
      return;
    }
    if (node.resolvedIdx == -79) {
      // ltr(sel) -> ltr ax
      emitXExpr(st, node.firstChild);
      xByte(b, 0x0f); xByte(b, 0x00); xByte(b, 0xd8);
      return;
    }
    if (node.resolvedIdx == -80) {
      // inl(port) -> mov dx, ax; in eax, dx
      emitXExpr(st, node.firstChild);
      xByte(b, 0x66); xByte(b, 0x89); xByte(b, 0xc2);
      xByte(b, 0xed);
      return;
    }
    if (node.resolvedIdx == -81) {
      // outl(port, val) -> pop rdx; out dx, eax
      let a0: usize = node.firstChild;
      let a1: usize = changetype<AstNode>(a0).next;
      emitXExpr(st, a0);
      xByte(b, 0x50);
      emitXExpr(st, a1);
      xByte(b, 0x5a);
      xByte(b, 0xef);
      return;
    }
    if (node.resolvedIdx == -82) {
      // readCr2() -> mov rax, cr2
      xByte(b, 0x0f); xByte(b, 0x20); xByte(b, 0xd0);
      return;
    }
    if (node.resolvedIdx == -83) {
      // inw(port) -> mov dx, ax; xor eax, eax; in ax, dx
      emitXExpr(st, node.firstChild);
      xByte(b, 0x66); xByte(b, 0x89); xByte(b, 0xc2);
      xByte(b, 0x31); xByte(b, 0xc0);
      xByte(b, 0x66); xByte(b, 0xed);
      return;
    }
    if (node.resolvedIdx == -84) {
      // outw(port, val) -> pop rdx; out dx, ax
      let a0: usize = node.firstChild;
      let a1: usize = changetype<AstNode>(a0).next;
      emitXExpr(st, a0);
      xByte(b, 0x50);
      emitXExpr(st, a1);
      xByte(b, 0x5a);
      xByte(b, 0x66); xByte(b, 0xef);
      return;
    }
    if (node.resolvedIdx == -85) {
      // syscall(nr, a1..a6) -> x86-64 ABI: rax=nr, rdi=a1, rsi=a2, rdx=a3, r10=a4, r8=a5, r9=a6
      let scArgc: i32 = 0;
      let sa: usize = node.firstChild;
      while (sa != 0 && scArgc < 7) {
        emitXExpr(st, sa);
        xByte(b, 0x50); // push rax
        scArgc += 1;
        sa = changetype<AstNode>(sa).next;
      }
      if (scArgc >= 7) { xByte(b, 0x41); xByte(b, 0x59); } // pop r9
      if (scArgc >= 6) { xByte(b, 0x41); xByte(b, 0x58); } // pop r8
      if (scArgc >= 5) { xByte(b, 0x41); xByte(b, 0x5a); } // pop r10
      if (scArgc >= 4) { xByte(b, 0x5a); }                 // pop rdx
      if (scArgc >= 3) { xByte(b, 0x5e); }                 // pop rsi
      if (scArgc >= 2) { xByte(b, 0x5f); }                 // pop rdi
      if (scArgc >= 1) { xByte(b, 0x58); }                 // pop rax
      xByte(b, 0x0f); xByte(b, 0x05); // syscall
      return;
    }
    if (node.resolvedIdx == -86) {
      // targetMode() -> mov eax, st.targetMode
      xByte(b, 0xb8); xU32(b, st.targetMode);
      return;
    }
    if (node.resolvedIdx == -87) {
      // callPtr(fnPtr, a0..a13) -> System V ABI indirect call (up to 14 args + fnPtr, 16B stack aligned)
      let cpArgc: i32 = 0;
      let ca: usize = node.firstChild;
      while (ca != 0 && cpArgc < 15) {
        emitXExpr(st, ca);
        xByte(b, 0x50); // push rax
        cpArgc += 1;
        ca = changetype<AstNode>(ca).next;
      }
      if (cpArgc == 0) {
        xByte(b, 0x48); xByte(b, 0x31); xByte(b, 0xc0); // xor rax, rax
        return;
      }
      let nArgs: i32 = cpArgc - 1;
      let nStack: i32 = nArgs > 6 ? nArgs - 6 : 0;
      xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xe2); // mov r10, rsp
      xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xe4); xByte(b, 0xf0); // and rsp, -16
      if ((nStack & 1) == 0) {
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, 0x08); // sub rsp, 8
      }
      xByte(b, 0x41); xByte(b, 0x52); // push r10
      let si: i32 = nStack - 1;
      while (si >= 0) {
        let sOff: i32 = (cpArgc - 1 - (7 + si)) * 8;
        xByte(b, 0x49); xByte(b, 0x8b); xByte(b, 0x42); xByte(b, sOff); // mov rax, [r10 + sOff]
        xByte(b, 0x50); // push rax
        si -= 1;
      }
      if (nArgs >= 6) {
        let o6: i32 = (cpArgc - 1 - 6) * 8;
        xByte(b, 0x4d); xByte(b, 0x8b); xByte(b, 0x4a); xByte(b, o6); // mov r9, [r10 + o6]
      }
      if (nArgs >= 5) {
        let o5: i32 = (cpArgc - 1 - 5) * 8;
        xByte(b, 0x4d); xByte(b, 0x8b); xByte(b, 0x42); xByte(b, o5); // mov r8, [r10 + o5]
      }
      if (nArgs >= 4) {
        let o4: i32 = (cpArgc - 1 - 4) * 8;
        xByte(b, 0x49); xByte(b, 0x8b); xByte(b, 0x4a); xByte(b, o4); // mov rcx, [r10 + o4]
      }
      if (nArgs >= 3) {
        let o3: i32 = (cpArgc - 1 - 3) * 8;
        xByte(b, 0x49); xByte(b, 0x8b); xByte(b, 0x52); xByte(b, o3); // mov rdx, [r10 + o3]
      }
      if (nArgs >= 2) {
        let o2: i32 = (cpArgc - 1 - 2) * 8;
        xByte(b, 0x49); xByte(b, 0x8b); xByte(b, 0x72); xByte(b, o2); // mov rsi, [r10 + o2]
      }
      if (nArgs >= 1) {
        let o1: i32 = (cpArgc - 1 - 1) * 8;
        xByte(b, 0x49); xByte(b, 0x8b); xByte(b, 0x7a); xByte(b, o1); // mov rdi, [r10 + o1]
      }
      let o0: i32 = (cpArgc - 1) * 8;
      xByte(b, 0x49); xByte(b, 0x8b); xByte(b, 0x42); xByte(b, o0); // mov rax, [r10 + o0] (fnPtr)
      xByte(b, 0xff); xByte(b, 0xd0); // call rax
      xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x64); xByte(b, 0x24); xByte(b, nStack * 8); // mov rsp, [rsp + nStack*8]
      xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, cpArgc * 8); // add rsp, cpArgc*8
      return;
    }
    if (node.resolvedIdx == -88) {
      // embedBytes("path") -> embed file bytes at compile time into .rodata
      let arg0: usize = node.firstChild;
      if (arg0 != 0 && changetype<AstNode>(arg0).kind == NK_STR) {
        let sn: AstNode = changetype<AstNode>(arg0);
        let eBuf: usize = alloc(65536);
        let eLen: i32 = host_read_file(sn.namePtr, sn.nameLen, eBuf, 65536);
        if (eLen > 0) {
          xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x05); // lea rax, [rip + rel32]
          let patchOff: i32 = xLen(b);
          xU32(b, 0);
          st.strFixups = addStrFixup(st.strFixups, patchOff, eBuf, eLen);
          return;
        }
      }
      xByte(b, 0x48); xByte(b, 0x31); xByte(b, 0xc0); // xor rax, rax
      return;
    }
    let callee: AstNode = changetype<AstNode>(node.left);
    let argc: i32 = 0;
    let arg: usize = node.firstChild;
    while (arg != 0) {
      argc += 1;
      arg = changetype<AstNode>(arg).next;
    }
    let maxReg: i32 = st.abi == ABI_WIN64 ? 4 : 6;
    let stackArgs: i32 = argc > maxReg ? argc - maxReg : 0;
    if (stackArgs > 0) {
      let argPtrs: usize = alloc(argc * 4);
      let ai: i32 = 0;
      arg = node.firstChild;
      while (arg != 0) {
        store<i32>(argPtrs + ((ai * 4) as usize), arg as i32);
        ai += 1;
        arg = changetype<AstNode>(arg).next;
      }
      // Push stack args (argc-1 .. maxReg) in reverse order
      let si: i32 = argc - 1;
      while (si >= maxReg) {
        emitXExpr(st, load<i32>(argPtrs + ((si * 4) as usize)) as usize);
        xByte(b, 0x50); // push rax
        si -= 1;
      }
      // Push reg args (0 .. maxReg - 1)
      let ri: i32 = 0;
      while (ri < maxReg) {
        emitXExpr(st, load<i32>(argPtrs + ((ri * 4) as usize)) as usize);
        xByte(b, 0x50); // push rax
        ri += 1;
      }
      let idx: i32 = maxReg - 1;
      while (idx >= 0) {
        if (st.abi == ABI_WIN64) {
          if (idx == 0) xByte(b, 0x59);
          else if (idx == 1) xByte(b, 0x5a);
          else if (idx == 2) { xByte(b, 0x41); xByte(b, 0x58); }
          else if (idx == 3) { xByte(b, 0x41); xByte(b, 0x59); }
        } else {
          if (idx == 0) xByte(b, 0x5f);
          else if (idx == 1) xByte(b, 0x5e);
          else if (idx == 2) xByte(b, 0x5a);
          else if (idx == 3) xByte(b, 0x59);
          else if (idx == 4) { xByte(b, 0x41); xByte(b, 0x58); }
          else if (idx == 5) { xByte(b, 0x41); xByte(b, 0x59); }
        }
        idx -= 1;
      }
    } else {
      arg = node.firstChild;
      while (arg != 0) {
        emitXExpr(st, arg);
        xByte(b, 0x50);
        arg = changetype<AstNode>(arg).next;
      }
      let idx: i32 = argc - 1;
      while (idx >= 0) {
        if (st.abi == ABI_WIN64) {
          if (idx == 0) xByte(b, 0x59);
          else if (idx == 1) xByte(b, 0x5a);
          else if (idx == 2) { xByte(b, 0x41); xByte(b, 0x58); }
          else if (idx == 3) { xByte(b, 0x41); xByte(b, 0x59); }
        } else {
          if (idx == 0) xByte(b, 0x5f);
          else if (idx == 1) xByte(b, 0x5e);
          else if (idx == 2) xByte(b, 0x5a);
          else if (idx == 3) xByte(b, 0x59);
          else if (idx == 4) { xByte(b, 0x41); xByte(b, 0x58); }
          else if (idx == 5) { xByte(b, 0x41); xByte(b, 0x59); }
        }
        idx -= 1;
      }
    }
    if (callee.kind == NK_IDENT) {
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_print")) {
        // sys_write(1, rdi, rsi)
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xf2);
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xfe);
        xByte(b, 0xbf); xU32(b, 1);
        xByte(b, 0xb8); xU32(b, 1);
        xByte(b, 0x0f); xByte(b, 0x05);
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_eprint")) {
        // sys_write(2, rdi, rsi)
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xf2);
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xfe);
        xByte(b, 0xbf); xU32(b, 2);
        xByte(b, 0xb8); xU32(b, 1);
        xByte(b, 0x0f); xByte(b, 0x05);
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_exit")) {
        xByte(b, 0xb8); xU32(b, 60);
        xByte(b, 0x0f); xByte(b, 0x05);
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_arg_count")) {
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x05);
        let pArgc: i32 = xLen(b); xU32(b, 0);
        st.argcFixups = addFixup(st.argcFixups, pArgc, 0);
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc8); // dec rax (skip argv[0])
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_arg_get")) {
        // rdi=idx, rsi=buf, rdx=maxLen
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0d);
        let pArgc2: i32 = xLen(b); xU32(b, 0);
        st.argcFixups = addFixup(st.argcFixups, pArgc2, 0);
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc7); // inc rdi (skip argv[0])
        xByte(b, 0x48); xByte(b, 0x39); xByte(b, 0xcf); // cmp rdi, rcx
        xByte(b, 0x0f); xByte(b, 0x82); // jb ok
        let pOk: i32 = xLen(b); xU32(b, 0);
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax
        xByte(b, 0xe9); let pDone1: i32 = xLen(b); xU32(b, 0);
        xPatch32(b, pOk, xLen(b) - (pOk + 4));
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x0d);
        let pArgv: i32 = xLen(b); xU32(b, 0);
        st.argvFixups = addFixup(st.argvFixups, pArgv, 0);
        xByte(b, 0x4c); xByte(b, 0x8b); xByte(b, 0x04); xByte(b, 0xf9); // mov r8, [rcx + rdi*8]
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax
        let argTop: i32 = xLen(b);
        xByte(b, 0x48); xByte(b, 0x39); xByte(b, 0xd0); // cmp rax, rdx
        xByte(b, 0x0f); xByte(b, 0x8d); let pDone2: i32 = xLen(b); xU32(b, 0);
        xByte(b, 0x45); xByte(b, 0x8a); xByte(b, 0x0c); xByte(b, 0x00); // mov r9b, [r8 + rax]
        xByte(b, 0x45); xByte(b, 0x84); xByte(b, 0xc9); // test r9b, r9b
        xByte(b, 0x0f); xByte(b, 0x84); let pDone3: i32 = xLen(b); xU32(b, 0);
        xByte(b, 0x44); xByte(b, 0x88); xByte(b, 0x0c); xByte(b, 0x06); // mov [rsi + rax], r9b
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc0); // inc rax
        xByte(b, 0xe9); xU32(b, argTop - (xLen(b) + 4));
        let endArg: i32 = xLen(b);
        xPatch32(b, pDone1, endArg - (pDone1 + 4));
        xPatch32(b, pDone2, endArg - (pDone2 + 4));
        xPatch32(b, pDone3, endArg - (pDone3 + 4));
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_read_file")) {
        emitStackNullPathAndOpen(b, 0, 0);
        xByte(b, 0x41); xByte(b, 0x5a); // pop r10 (maxLen)
        xByte(b, 0x5e); // pop rsi (outPtr)
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8d); let pOpenOk: i32 = xLen(b); xU32(b, 0);
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, -1); // mov rax, -1
        xByte(b, 0xe9); let pReadEnd: i32 = xLen(b); xU32(b, 0);
        xPatch32(b, pOpenOk, xLen(b) - (pOpenOk + 4));

        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc0); // mov r8, rax (fd)
        xByte(b, 0x4d); xByte(b, 0x63); xByte(b, 0xd2); // movsxd r10, r10d (maxLen)
        // fstat(fd, rsp) on 144-byte stack struct stat; st_size is at offset 48
        xByte(b, 0x56); // push rsi (save outPtr)
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, 144); // sub rsp, 144
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, r8
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe6); // mov rsi, rsp
        xByte(b, 0xb8); xU32(b, 5); // mov eax, 5 (SYS_fstat)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x4c); xByte(b, 0x8b); xByte(b, 0x4c); xByte(b, 0x24); xByte(b, 0x30); // mov r9, [rsp+48] (st_size)
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, 144); // add rsp, 144
        xByte(b, 0x5e); // pop rsi (restore outPtr)

        // If fstat failed (rax < 0) or st_size <= 0, fall back to single read(fd, outPtr, maxLen)
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pReadFallback1: i32 = xLen(b); xU32(b, 0); // jl
        xByte(b, 0x49); xByte(b, 0x83); xByte(b, 0xf9); xByte(b, 0x00); // cmp r9, 0
        xByte(b, 0x0f); xByte(b, 0x8e); let pReadFallback2: i32 = xLen(b); xU32(b, 0); // jle

        // If st_size > maxLen: close fd and return -2
        xByte(b, 0x4d); xByte(b, 0x39); xByte(b, 0xd1); // cmp r9, r10
        xByte(b, 0x0f); xByte(b, 0x8f); let pReadTooBig: i32 = xLen(b); xU32(b, 0); // jg

        // Exact-size read loop: r10 = total = 0, rsi = outPtr + total, r9 = st_size
        xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xd2); // xor r10d, r10d
        let readLoopTop: i32 = xLen(b);
        xByte(b, 0x4d); xByte(b, 0x39); xByte(b, 0xca); // cmp r10, r9
        xByte(b, 0x0f); xByte(b, 0x8d); let pReadLoopDone1: i32 = xLen(b); xU32(b, 0); // jge
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, r8
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xca); // mov rdx, r9
        xByte(b, 0x4c); xByte(b, 0x29); xByte(b, 0xd2); // sub rdx, r10
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax (SYS_read = 0)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8e); let pReadLoopDone2: i32 = xLen(b); xU32(b, 0); // jle
        xByte(b, 0x49); xByte(b, 0x01); xByte(b, 0xc2); // add r10, rax
        xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xc6); // add rsi, rax
        xByte(b, 0xe9); xU32(b, readLoopTop - (xLen(b) + 4)); // jmp readLoopTop
        xByte(b, 0xe9); let pReadCloseJump: i32 = xLen(b); xU32(b, 0);

        // Fallback single read(fd, outPtr, maxLen)
        xPatch32(b, pReadFallback1, xLen(b) - (pReadFallback1 + 4));
        xPatch32(b, pReadFallback2, xLen(b) - (pReadFallback2 + 4));
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, r8
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xd2); // mov rdx, r10
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax (SYS_read = 0)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc2); // mov r10, rax

        // Close fd and return r10
        xPatch32(b, pReadLoopDone1, xLen(b) - (pReadLoopDone1 + 4));
        xPatch32(b, pReadLoopDone2, xLen(b) - (pReadLoopDone2 + 4));
        xPatch32(b, pReadCloseJump, xLen(b) - (pReadCloseJump + 4));
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, r8
        xByte(b, 0xb8); xU32(b, 3); // SYS_close
        xByte(b, 0x0f); xByte(b, 0x05);
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xd0); // mov rax, r10
        xByte(b, 0xe9); let pReadEnd2: i32 = xLen(b); xU32(b, 0);

        // Too big: close fd and return -2
        xPatch32(b, pReadTooBig, xLen(b) - (pReadTooBig + 4));
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, r8
        xByte(b, 0xb8); xU32(b, 3); // SYS_close
        xByte(b, 0x0f); xByte(b, 0x05);
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, -2); // mov rax, -2

        xPatch32(b, pReadEnd, xLen(b) - (pReadEnd + 4));
        xPatch32(b, pReadEnd2, xLen(b) - (pReadEnd2 + 4));
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_write_file")) {
        emitStackNullPathAndOpen(b, 0x241, 0x1a4);
        xByte(b, 0x41); xByte(b, 0x5a); // pop r10 (dataLen)
        xByte(b, 0x5e); // pop rsi (dataPtr)
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8d); let pOpenWOk: i32 = xLen(b); xU32(b, 0);
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, -1); // mov rax, -1
        xByte(b, 0xe9); let pWriteEnd: i32 = xLen(b); xU32(b, 0);
        xPatch32(b, pOpenWOk, xLen(b) - (pOpenWOk + 4));
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc0); // mov r8, rax
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, rax
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xd2); // mov rdx, r10
        xByte(b, 0xb8); xU32(b, 1); // SYS_write (1)
        xByte(b, 0x0f); xByte(b, 0x05);
        xByte(b, 0x50); // push rax
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xc7); // mov rdi, r8
        xByte(b, 0xb8); xU32(b, 3); // SYS_close
        xByte(b, 0x0f); xByte(b, 0x05);
        xByte(b, 0x58); // pop rax
        xPatch32(b, pWriteEnd, xLen(b) - (pWriteEnd + 4));
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_list_dir")) {
        // rdi=dirPtr, rsi=dirLen, rdx=outPtr, rcx=maxLen
        xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xf6); // movsxd rsi, esi
        xByte(b, 0x4c); xByte(b, 0x63); xByte(b, 0xd1); // movsxd r10, ecx (maxLen)
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xd1); // mov r9, rdx (outPtr)
        // Check 0 <= dirLen < 4096 and maxLen >= 0
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xfe); xByte(b, 0x00); // cmp rsi, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pLdBad1: i32 = xLen(b); xU32(b, 0); // jl
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xfe); xU32(b, 4096); // cmp rsi, 4096
        xByte(b, 0x0f); xByte(b, 0x8d); let pLdBad2: i32 = xLen(b); xU32(b, 0); // jge
        xByte(b, 0x49); xByte(b, 0x83); xByte(b, 0xfa); xByte(b, 0x00); // cmp r10, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pLdBad3: i32 = xLen(b); xU32(b, 0); // jl

        // Stack frame (32800 bytes, 16-byte aligned):
        // [rsp+0..32767]: temp null-terminated dir path, then getdents64 scratchBuf
        // [rsp+32768]: off (i64)
        // [rsp+32776]: outPtr
        // [rsp+32784]: maxLen
        // [rsp+32792]: fd
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, 32800); // sub rsp, 32800
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0x8c); xByte(b, 0x24); xU32(b, 32776); // mov [rsp+32776], r9
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0x94); xByte(b, 0x24); xU32(b, 32784); // mov [rsp+32784], r10

        // Copy dirPtr[0..dirLen] -> [rsp..rsp+dirLen], null-terminate
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax
        let ldCopyTop: i32 = xLen(b);
        xByte(b, 0x48); xByte(b, 0x39); xByte(b, 0xf0); // cmp rax, rsi
        xByte(b, 0x0f); xByte(b, 0x8d); let pLdCopyDone: i32 = xLen(b); xU32(b, 0); // jge
        xByte(b, 0x8a); xByte(b, 0x0c); xByte(b, 0x07); // mov cl, [rdi+rax]
        xByte(b, 0x88); xByte(b, 0x0c); xByte(b, 0x04); // mov [rsp+rax], cl
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc0); // inc rax
        xByte(b, 0xe9); xU32(b, ldCopyTop - (xLen(b) + 4)); // jmp ldCopyTop
        xPatch32(b, pLdCopyDone, xLen(b) - (pLdCopyDone + 4));
        xByte(b, 0xc6); xByte(b, 0x04); xByte(b, 0x04); xByte(b, 0x00); // mov byte [rsp+rax], 0

        // openat(AT_FDCWD=-100, rsp, O_RDONLY|O_DIRECTORY=0x10000, 0) -> syscall 257
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc7); xU32(b, -100); // mov rdi, -100
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe6); // mov rsi, rsp
        xByte(b, 0xba); xU32(b, 0x10000); // mov edx, 0x10000
        xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xd2); // xor r10d, r10d
        xByte(b, 0xb8); xU32(b, 257); // mov eax, 257 (SYS_openat)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pLdOpenFail: i32 = xLen(b); xU32(b, 0); // jl

        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 32792); // mov [rsp+32792], rax (fd)
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 32768); xU32(b, 0); // mov qword [rsp+32768], 0 (off)
        xByte(b, 0x4c); xByte(b, 0x8b); xByte(b, 0x8c); xByte(b, 0x24); xU32(b, 32776); // mov r9, [rsp+32776] (outPtr)
        xByte(b, 0x4c); xByte(b, 0x8b); xByte(b, 0x94); xByte(b, 0x24); xU32(b, 32784); // mov r10, [rsp+32784] (maxLen)

        // Outer loop: getdents64(fd, rsp, 32768) -> syscall 217
        let ldDentsTop: i32 = xLen(b);
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 32792); // mov rdi, [rsp+32792]
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe6); // mov rsi, rsp
        xByte(b, 0xba); xU32(b, 32768); // mov edx, 32768
        xByte(b, 0xb8); xU32(b, 217); // mov eax, 217 (SYS_getdents64)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8e); let pLdDentsDone1: i32 = xLen(b); xU32(b, 0); // jle

        xByte(b, 0x31); xByte(b, 0xc9); // xor ecx, ecx (bpos = 0)
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc3); // mov r11, rax (nread)

        // Inner loop over dirents in [rsp .. rsp+r11)
        let ldEntTop: i32 = xLen(b);
        xByte(b, 0x4c); xByte(b, 0x39); xByte(b, 0xd9); // cmp rcx, r11
        xByte(b, 0x0f); xByte(b, 0x8d); let pLdBatchDone: i32 = xLen(b); xU32(b, 0); // jge
        xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x34); xByte(b, 0x0c); // lea rsi, [rsp+rcx]

        // Skip "." and ".."
        xByte(b, 0x8a); xByte(b, 0x46); xByte(b, 0x13); // mov al, [rsi+19]
        xByte(b, 0x3c); xByte(b, 0x2e); // cmp al, '.'
        xByte(b, 0x0f); xByte(b, 0x85); let pLdNotDot1: i32 = xLen(b); xU32(b, 0); // jne
        xByte(b, 0x8a); xByte(b, 0x46); xByte(b, 0x14); // mov al, [rsi+20]
        xByte(b, 0x84); xByte(b, 0xc0); // test al, al
        xByte(b, 0x0f); xByte(b, 0x84); let pLdSkipDot1: i32 = xLen(b); xU32(b, 0); // je
        xByte(b, 0x3c); xByte(b, 0x2e); // cmp al, '.'
        xByte(b, 0x0f); xByte(b, 0x85); let pLdNotDot2: i32 = xLen(b); xU32(b, 0); // jne
        xByte(b, 0x8a); xByte(b, 0x46); xByte(b, 0x15); // mov al, [rsi+21]
        xByte(b, 0x84); xByte(b, 0xc0); // test al, al
        xByte(b, 0x0f); xByte(b, 0x84); let pLdSkipDot2: i32 = xLen(b); xU32(b, 0); // je

        xPatch32(b, pLdNotDot1, xLen(b) - (pLdNotDot1 + 4));
        xPatch32(b, pLdNotDot2, xLen(b) - (pLdNotDot2 + 4));

        // rdi = strlen(d_name at [rsi+19])
        xByte(b, 0x31); xByte(b, 0xff); // xor edi, edi
        let ldStrTop: i32 = xLen(b);
        xByte(b, 0x80); xByte(b, 0x7c); xByte(b, 0x3e); xByte(b, 0x13); xByte(b, 0x00); // cmp byte [rsi+rdi+19], 0
        xByte(b, 0x0f); xByte(b, 0x84); let pLdStrDone: i32 = xLen(b); xU32(b, 0); // je
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc7); // inc rdi
        xByte(b, 0xe9); xU32(b, ldStrTop - (xLen(b) + 4)); // jmp ldStrTop
        xPatch32(b, pLdStrDone, xLen(b) - (pLdStrDone + 4));

        // Check off + nameLen + 2 <= maxLen (r10)
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 32768); // mov rax, [rsp+32768]
        xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x54); xByte(b, 0x38); xByte(b, 0x02); // lea rdx, [rax+rdi+2]
        xByte(b, 0x4c); xByte(b, 0x39); xByte(b, 0xd2); // cmp rdx, r10
        xByte(b, 0x0f); xByte(b, 0x8f); let pLdDentsDone2: i32 = xLen(b); xU32(b, 0); // jg

        // Copy d_name into outPtr + off (r8)
        xByte(b, 0x4d); xByte(b, 0x8d); xByte(b, 0x04); xByte(b, 0x01); // lea r8, [r9+rax]
        xByte(b, 0x31); xByte(b, 0xd2); // xor edx, edx
        let ldNameCopyTop: i32 = xLen(b);
        xByte(b, 0x48); xByte(b, 0x39); xByte(b, 0xfa); // cmp rdx, rdi
        xByte(b, 0x0f); xByte(b, 0x8d); let pLdNameCopyDone: i32 = xLen(b); xU32(b, 0); // jge
        xByte(b, 0x8a); xByte(b, 0x44); xByte(b, 0x16); xByte(b, 0x13); // mov al, [rsi+rdx+19]
        xByte(b, 0x41); xByte(b, 0x88); xByte(b, 0x04); xByte(b, 0x10); // mov [r8+rdx], al
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc2); // inc rdx
        xByte(b, 0xe9); xU32(b, ldNameCopyTop - (xLen(b) + 4)); // jmp ldNameCopyTop
        xPatch32(b, pLdNameCopyDone, xLen(b) - (pLdNameCopyDone + 4));

        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 32768); // mov rax, [rsp+32768]
        xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xf8); // add rax, rdi
        xByte(b, 0x80); xByte(b, 0x7e); xByte(b, 0x12); xByte(b, 0x04); // cmp byte [rsi+18], 4 (DT_DIR)
        xByte(b, 0x0f); xByte(b, 0x85); let pLdNotDir: i32 = xLen(b); xU32(b, 0); // jne
        xByte(b, 0x41); xByte(b, 0xc6); xByte(b, 0x04); xByte(b, 0x01); xByte(b, 0x2f); // mov byte [r9+rax], '/'
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc0); // inc rax
        xPatch32(b, pLdNotDir, xLen(b) - (pLdNotDir + 4));
        xByte(b, 0x41); xByte(b, 0xc6); xByte(b, 0x04); xByte(b, 0x01); xByte(b, 0x0a); // mov byte [r9+rax], '\n'
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc0); // inc rax
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 32768); // mov [rsp+32768], rax

        // Advance bpos += d_reclen
        xPatch32(b, pLdSkipDot1, xLen(b) - (pLdSkipDot1 + 4));
        xPatch32(b, pLdSkipDot2, xLen(b) - (pLdSkipDot2 + 4));
        xByte(b, 0x0f); xByte(b, 0xb7); xByte(b, 0x56); xByte(b, 0x10); // movzx edx, word [rsi+16]
        xByte(b, 0x48); xByte(b, 0x85); xByte(b, 0xd2); // test rdx, rdx
        xByte(b, 0x0f); xByte(b, 0x84); let pLdDentsDone3: i32 = xLen(b); xU32(b, 0); // jz
        xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xd1); // add rcx, rdx
        xByte(b, 0xe9); xU32(b, ldEntTop - (xLen(b) + 4)); // jmp ldEntTop

        xPatch32(b, pLdBatchDone, xLen(b) - (pLdBatchDone + 4));
        xByte(b, 0xe9); xU32(b, ldDentsTop - (xLen(b) + 4)); // jmp ldDentsTop

        // Close fd and return off
        xPatch32(b, pLdDentsDone1, xLen(b) - (pLdDentsDone1 + 4));
        xPatch32(b, pLdDentsDone2, xLen(b) - (pLdDentsDone2 + 4));
        xPatch32(b, pLdDentsDone3, xLen(b) - (pLdDentsDone3 + 4));
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 32792); // mov rdi, [rsp+32792]
        xByte(b, 0xb8); xU32(b, 3); // mov eax, 3 (SYS_close)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 32768); // mov rax, [rsp+32768]
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, 32800); // add rsp, 32800
        xByte(b, 0xe9); let pLdEnd1: i32 = xLen(b); xU32(b, 0);

        xPatch32(b, pLdOpenFail, xLen(b) - (pLdOpenFail + 4));
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, 32800); // add rsp, 32800

        xPatch32(b, pLdBad1, xLen(b) - (pLdBad1 + 4));
        xPatch32(b, pLdBad2, xLen(b) - (pLdBad2 + 4));
        xPatch32(b, pLdBad3, xLen(b) - (pLdBad3 + 4));
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, -1); // mov rax, -1
        xPatch32(b, pLdEnd1, xLen(b) - (pLdEnd1 + 4));
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_exec")) {
        // rdi=cmdPtr, rsi=cmdLen, rdx=outPtr, rcx=maxLen
        xByte(b, 0x48); xByte(b, 0x63); xByte(b, 0xf6); // movsxd rsi, esi
        xByte(b, 0x4c); xByte(b, 0x63); xByte(b, 0xd1); // movsxd r10, ecx (maxLen)
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xd1); // mov r9, rdx (outPtr)
        // Check 0 <= cmdLen < 4096 and maxLen >= 0
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xfe); xByte(b, 0x00); // cmp rsi, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pExBad1: i32 = xLen(b); xU32(b, 0); // jl
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xfe); xU32(b, 4096); // cmp rsi, 4096
        xByte(b, 0x0f); xByte(b, 0x8d); let pExBad2: i32 = xLen(b); xU32(b, 0); // jge
        xByte(b, 0x49); xByte(b, 0x83); xByte(b, 0xfa); xByte(b, 0x00); // cmp r10, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pExBad3: i32 = xLen(b); xU32(b, 0); // jl

        // Stack frame (4144 bytes, 16-byte aligned):
        // [rsp+0..4095]: null-terminated cmdStr
        // [rsp+4096]: fds[0] (i32), [rsp+4100]: fds[1] (i32)
        // [rsp+4104]: outPtr
        // [rsp+4112]: maxLen
        // [rsp+4120]: pid
        // [rsp+4128]: status
        // [rsp+4136]: off
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, 4144); // sub rsp, 4144
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0x8c); xByte(b, 0x24); xU32(b, 4104); // mov [rsp+4104], r9
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0x94); xByte(b, 0x24); xU32(b, 4112); // mov [rsp+4112], r10

        // Copy cmdPtr[0..cmdLen] -> [rsp..rsp+cmdLen], null-terminate
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax
        let exCopyTop: i32 = xLen(b);
        xByte(b, 0x48); xByte(b, 0x39); xByte(b, 0xf0); // cmp rax, rsi
        xByte(b, 0x0f); xByte(b, 0x8d); let pExCopyDone: i32 = xLen(b); xU32(b, 0); // jge
        xByte(b, 0x8a); xByte(b, 0x0c); xByte(b, 0x07); // mov cl, [rdi+rax]
        xByte(b, 0x88); xByte(b, 0x0c); xByte(b, 0x04); // mov [rsp+rax], cl
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc0); // inc rax
        xByte(b, 0xe9); xU32(b, exCopyTop - (xLen(b) + 4)); // jmp exCopyTop
        xPatch32(b, pExCopyDone, xLen(b) - (pExCopyDone + 4));
        xByte(b, 0xc6); xByte(b, 0x04); xByte(b, 0x04); xByte(b, 0x00); // mov byte [rsp+rax], 0

        // pipe2(&fds[0], 0) -> syscall 293
        xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4096); // lea rdi, [rsp+4096]
        xByte(b, 0x31); xByte(b, 0xf6); // xor esi, esi
        xByte(b, 0xb8); xU32(b, 293); // mov eax, 293 (SYS_pipe2)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pExPipeFail: i32 = xLen(b); xU32(b, 0); // jl

        // fork() -> syscall 57
        xByte(b, 0xb8); xU32(b, 57); // mov eax, 57 (SYS_fork)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8c); let pExForkFail: i32 = xLen(b); xU32(b, 0); // jl
        xByte(b, 0x0f); xByte(b, 0x84); let pExChild: i32 = xLen(b); xU32(b, 0); // je (pid == 0)

        // Parent (pid > 0 in rax):
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 4120); // mov [rsp+4120], rax (pid)
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 4136); xU32(b, 0); // mov qword [rsp+4136], 0 (off)
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4100); // mov edi, [rsp+4100] (fds[1])
        xByte(b, 0xb8); xU32(b, 3); // mov eax, 3 (SYS_close)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall

        let exReadTop: i32 = xLen(b);
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 4136); // mov rax, [rsp+4136] (off)
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x94); xByte(b, 0x24); xU32(b, 4112); // mov rdx, [rsp+4112] (maxLen)
        xByte(b, 0x48); xByte(b, 0x29); xByte(b, 0xc2); // sub rdx, rax
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xfa); xByte(b, 0x00); // cmp rdx, 0
        xByte(b, 0x0f); xByte(b, 0x8e); let pExReadDone1: i32 = xLen(b); xU32(b, 0); // jle
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4096); // mov edi, [rsp+4096] (fds[0])
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0xb4); xByte(b, 0x24); xU32(b, 4104); // mov rsi, [rsp+4104] (outPtr)
        xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0xc6); // add rsi, rax
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax (SYS_read = 0)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0x00); // cmp rax, 0
        xByte(b, 0x0f); xByte(b, 0x8f); let pExGotBytes: i32 = xLen(b); xU32(b, 0); // jg
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0xfc); // cmp rax, -4 (-EINTR)
        xByte(b, 0x0f); xByte(b, 0x84); xU32(b, exReadTop - (xLen(b) + 4)); // je exReadTop
        xByte(b, 0xe9); let pExReadDone2: i32 = xLen(b); xU32(b, 0); // jmp

        xPatch32(b, pExGotBytes, xLen(b) - (pExGotBytes + 4));
        xByte(b, 0x48); xByte(b, 0x01); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 4136); // add [rsp+4136], rax
        xByte(b, 0xe9); xU32(b, exReadTop - (xLen(b) + 4)); // jmp exReadTop

        xPatch32(b, pExReadDone1, xLen(b) - (pExReadDone1 + 4));
        xPatch32(b, pExReadDone2, xLen(b) - (pExReadDone2 + 4));
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4096); // mov edi, [rsp+4096] (fds[0])
        xByte(b, 0xb8); xU32(b, 3); // mov eax, 3 (SYS_close)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall

        let exWaitTop: i32 = xLen(b);
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4120); // mov rdi, [rsp+4120] (pid)
        xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0xb4); xByte(b, 0x24); xU32(b, 4128); // lea rsi, [rsp+4128] (&status)
        xByte(b, 0x31); xByte(b, 0xd2); // xor edx, edx
        xByte(b, 0x45); xByte(b, 0x31); xByte(b, 0xd2); // xor r10d, r10d
        xByte(b, 0xb8); xU32(b, 61); // mov eax, 61 (SYS_wait4)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xf8); xByte(b, 0xfc); // cmp rax, -4 (-EINTR)
        xByte(b, 0x0f); xByte(b, 0x84); xU32(b, exWaitTop - (xLen(b) + 4)); // je exWaitTop

        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x84); xByte(b, 0x24); xU32(b, 4136); // mov rax, [rsp+4136] (off)
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, 4144); // add rsp, 4144
        xByte(b, 0xe9); let pExEnd1: i32 = xLen(b); xU32(b, 0);

        // Child (pid == 0):
        xPatch32(b, pExChild, xLen(b) - (pExChild + 4));
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xe0); // mov r8, rsp (cmdStr)
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4096); // mov edi, [rsp+4096] (fds[0])
        xByte(b, 0xb8); xU32(b, 3); // mov eax, 3 (SYS_close)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4100); // mov edi, [rsp+4100] (fds[1])
        xByte(b, 0xbe); xU32(b, 1); // mov esi, 1
        xByte(b, 0xb8); xU32(b, 33); // mov eax, 33 (SYS_dup2)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4100); // mov edi, [rsp+4100] (fds[1])
        xByte(b, 0x83); xByte(b, 0xff); xByte(b, 0x01); // cmp edi, 1
        xByte(b, 0x0f); xByte(b, 0x84); let pExSkipCloseW: i32 = xLen(b); xU32(b, 0); // je
        xByte(b, 0xb8); xU32(b, 3); // mov eax, 3 (SYS_close)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xPatch32(b, pExSkipCloseW, xLen(b) - (pExSkipCloseW + 4));

        // Push "/bin/sh\0" and "-c\0", build argv = ["/bin/sh", "-c", cmdStr, NULL]
        xByte(b, 0x48); xByte(b, 0xb8); xU32(b, 0x6e69622f); xU32(b, 0x0068732f); // movabs rax, "/bin/sh\0"
        xByte(b, 0x50); // push rax
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xe1); // mov r9, rsp
        xByte(b, 0xb8); xU32(b, 0x0000632d); // mov eax, "-c\0\0"
        xByte(b, 0x50); // push rax
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xe2); // mov r10, rsp
        xByte(b, 0x6a); xByte(b, 0x00); // push 0 (NULL)
        xByte(b, 0x41); xByte(b, 0x50); // push r8 (cmdStr)
        xByte(b, 0x41); xByte(b, 0x52); // push r10 ("-c")
        xByte(b, 0x41); xByte(b, 0x51); // push r9 ("/bin/sh")
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xcf); // mov rdi, r9
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe6); // mov rsi, rsp
        xByte(b, 0x31); xByte(b, 0xd2); // xor edx, edx
        xByte(b, 0xb8); xU32(b, 59); // mov eax, 59 (SYS_execve)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0xbf); xU32(b, 127); // mov edi, 127
        xByte(b, 0xb8); xU32(b, 60); // mov eax, 60 (SYS_exit)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall

        // fork failure cleanup: close fds[0] and fds[1]
        xPatch32(b, pExForkFail, xLen(b) - (pExForkFail + 4));
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4096); // mov edi, [rsp+4096]
        xByte(b, 0xb8); xU32(b, 3); // mov eax, 3 (SYS_close)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x8b); xByte(b, 0xbc); xByte(b, 0x24); xU32(b, 4100); // mov edi, [rsp+4100]
        xByte(b, 0xb8); xU32(b, 3); // mov eax, 3 (SYS_close)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall

        xPatch32(b, pExPipeFail, xLen(b) - (pExPipeFail + 4));
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, 4144); // add rsp, 4144

        xPatch32(b, pExBad1, xLen(b) - (pExBad1 + 4));
        xPatch32(b, pExBad2, xLen(b) - (pExBad2 + 4));
        xPatch32(b, pExBad3, xLen(b) - (pExBad3 + 4));
        xByte(b, 0x48); xByte(b, 0xc7); xByte(b, 0xc0); xU32(b, -1); // mov rax, -1
        xPatch32(b, pExEnd1, xLen(b) - (pExEnd1 + 4));
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "host_time_ns")) {
        // Linux x86-64 SYS_clock_gettime(CLOCK_MONOTONIC=1, rsp - 16)
        xByte(b, 0xbf); xU32(b, 1); // mov edi, 1 (CLOCK_MONOTONIC)
        xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x74); xByte(b, 0x24); xByte(b, 0xf0); // lea rsi, [rsp - 16]
        xByte(b, 0xb8); xU32(b, 228); // mov eax, 228 (SYS_clock_gettime)
        xByte(b, 0x0f); xByte(b, 0x05); // syscall
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0xf0); // mov rax, [rsp - 16] (tv_sec)
        xByte(b, 0x48); xByte(b, 0x69); xByte(b, 0xc0); xU32(b, 1000000000); // imul rax, rax, 1000000000
        xByte(b, 0x48); xByte(b, 0x03); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0xf8); // add rax, [rsp - 8] (tv_nsec)
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "uefi_print")) {
        // Win64 args: rcx = SystemTable, rdx = strPtr, r8 = strLen
        xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xd2); // mov r10, rdx
        xByte(b, 0x4d); xByte(b, 0x89); xByte(b, 0xc1); // mov r9, r8
        xByte(b, 0x49); xByte(b, 0x81); xByte(b, 0xf9); xU32(b, 250); // cmp r9, 250
        xByte(b, 0x7e); xByte(b, 0x07); // jle +7
        xByte(b, 0x49); xByte(b, 0xc7); xByte(b, 0xc1); xU32(b, 250); // mov r9, 250
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, 544); // sub rsp, 544
        xByte(b, 0x4c); xByte(b, 0x8d); xByte(b, 0x5c); xByte(b, 0x24); xByte(b, 0x20); // lea r11, [rsp+32]
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax
        let uTop: i32 = xLen(b);
        xByte(b, 0x4c); xByte(b, 0x39); xByte(b, 0xc8); // cmp rax, r9
        xByte(b, 0x0f); xByte(b, 0x8d); let pUDone: i32 = xLen(b); xU32(b, 0);
        xByte(b, 0x41); xByte(b, 0x0f); xByte(b, 0xb6); xByte(b, 0x14); xByte(b, 0x02); // movzx edx, byte [r10+rax]
        xByte(b, 0x66); xByte(b, 0x41); xByte(b, 0x89); xByte(b, 0x14); xByte(b, 0x43); // mov [r11+rax*2], dx
        xByte(b, 0x48); xByte(b, 0xff); xByte(b, 0xc0); // inc rax
        xByte(b, 0xe9); xU32(b, uTop - (xLen(b) + 4));
        xPatch32(b, pUDone, xLen(b) - (pUDone + 4));
        xByte(b, 0x66); xByte(b, 0x41); xByte(b, 0xc7); xByte(b, 0x04); xByte(b, 0x43); xByte(b, 0x00); xByte(b, 0x00); // mov word [r11+rax*2], 0
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x49); xByte(b, 0x40); // mov rcx, [rcx+0x40] (ConOut)
        xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xda); // mov rdx, r11
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x41); xByte(b, 0x08); // mov rax, [rcx+0x08] (OutputString)
        xByte(b, 0xff); xByte(b, 0xd0); // call rax
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, 544); // add rsp, 544
        return;
      }
      if (matchBuiltin(callee.namePtr, callee.nameLen, "uefi_gop_init")) {
        // Win64 args: rcx = SystemTable, rdx = outInfoPtr (4 x i64: fb, w, h, stride)
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, 0x40); // sub rsp, 64
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x54); xByte(b, 0x24); xByte(b, 0x20); // mov [rsp+32], rdx
        // Store EFI_GRAPHICS_OUTPUT_PROTOCOL_GUID at [rsp+48..63]
        // Low 8 bytes: de a9 42 90 dc 23 38 4a -> lo32=0x9042a9de, hi32=0x4a3823dc
        xByte(b, 0x48); xByte(b, 0xb8); xU32(b, 0x9042a9de); xU32(b, 0x4a3823dc);
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0x30);
        // High 8 bytes: 96 fb 7a de d0 80 51 6a -> lo32=0xde7afb96, hi32=0x6a5180d0
        xByte(b, 0x48); xByte(b, 0xb8); xU32(b, 0xde7afb96); xU32(b, 0x6a5180d0);
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0x38);
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x41); xByte(b, 0x60); // mov rax, [rcx+0x60] (BootServices)
        xByte(b, 0x48); xByte(b, 0x8d); xByte(b, 0x4c); xByte(b, 0x24); xByte(b, 0x30); // lea rcx, [rsp+48]
        xByte(b, 0x31); xByte(b, 0xd2); // xor edx, edx
        xByte(b, 0x4c); xByte(b, 0x8d); xByte(b, 0x44); xByte(b, 0x24); xByte(b, 0x28); // lea r8, [rsp+40]
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x80); xU32(b, 0x140); // mov rax, [rax+0x140] (LocateProtocol)
        xByte(b, 0xff); xByte(b, 0xd0); // call rax
        xByte(b, 0x48); xByte(b, 0x85); xByte(b, 0xc0); // test rax, rax
        xByte(b, 0x0f); xByte(b, 0x85); let pGopFail: i32 = xLen(b); xU32(b, 0); // jnz fail
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x54); xByte(b, 0x24); xByte(b, 0x20); // mov rdx, [rsp+32]
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x4c); xByte(b, 0x24); xByte(b, 0x28); // mov rcx, [rsp+40] (gop)
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x49); xByte(b, 0x18); // mov rcx, [rcx+0x18] (Mode)
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x41); xByte(b, 0x18); // mov rax, [rcx+0x18] (FrameBufferBase)
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x02); // mov [rdx+0], rax
        xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x49); xByte(b, 0x08); // mov rcx, [rcx+0x08] (Info)
        xByte(b, 0x8b); xByte(b, 0x41); xByte(b, 0x04); // mov eax, [rcx+0x04] (HorizontalResolution)
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x42); xByte(b, 0x08); // mov [rdx+8], rax
        xByte(b, 0x8b); xByte(b, 0x41); xByte(b, 0x08); // mov eax, [rcx+0x08] (VerticalResolution)
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x42); xByte(b, 0x10); // mov [rdx+16], rax
        xByte(b, 0x8b); xByte(b, 0x41); xByte(b, 0x20); // mov eax, [rcx+0x20] (PixelsPerScanLine)
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x42); xByte(b, 0x18); // mov [rdx+24], rax
        xByte(b, 0x31); xByte(b, 0xc0); // xor eax, eax
        xByte(b, 0xeb); xByte(b, 5); // jmp +5
        xPatch32(b, pGopFail, xLen(b) - (pGopFail + 4));
        xByte(b, 0xb8); xU32(b, -1); // mov eax, -1
        xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xc4); xByte(b, 0x40); // add rsp, 64
        return;
      }
    }
    if (st.abi == ABI_WIN64) {
      xByte(b, 0x48); xByte(b, 0x83); xByte(b, 0xec); xByte(b, 0x20); // sub rsp, 32 (shadow space)
    }
    xByte(b, 0xe8);
    let patchOff: i32 = xLen(b);
    xU32(b, 0);
    st.callFixups = addFixup(st.callFixups, patchOff, node.resolvedIdx);
    let cleanBytes: i32 = stackArgs * 8 + (st.abi == ABI_WIN64 ? 32 : 0);
    if (cleanBytes > 0) {
      xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xc4); xU32(b, cleanBytes);
    }
    return;
  }
}

function emitXStmt(st: XState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let b: usize = st.buf;
  let node: AstNode = changetype<AstNode>(stmtPtr);
  let k: i32 = node.kind;

  if (k == NK_BLOCK) {
    let cur: usize = node.firstChild;
    while (cur != 0) {
      emitXStmt(st, cur);
      cur = changetype<AstNode>(cur).next;
    }
    return;
  }
  if (k == NK_LET) {
    if (node.right != 0) {
      emitXExpr(st, node.right);
      emitStoreLocal(b, node.resolvedIdx);
    }
    return;
  }
  if (k == NK_EXPR_STMT) {
    if (node.left != 0) emitXExpr(st, node.left);
    return;
  }
  if (k == NK_RETURN) {
    if (node.left != 0) emitXExpr(st, node.left);
    if (st.curFnInterrupt != 0) {
      if (st.curFnIrqReturnsFrame != 0) emitXIrqEpilogueSwitch(b, st.curFnIrqHasErrCode);
      else emitXIrqEpilogue(b, st.curFnIrqHasErrCode);
    }
    else if (st.curFnIsSyscall != 0) emitXSyscallEpilogue(b);
    else if (st.curFnNaked != 0) xByte(b, 0xc3);
    else emitXEpilogue(b);
    return;
  }
  if (k == NK_LABEL) {
    store<i32>(st.labelOffsets + ((node.resolvedIdx * 4) as usize), xLen(b));
    return;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) {
      emitXExpr(st, node.left);
      xByte(b, 0x85); xByte(b, 0xc0);
      xByte(b, 0x0f); xByte(b, 0x84);
      let pElseJump: i32 = xLen(b);
      xU32(b, 0);

      if (node.firstChild != 0 && node.extra != 0) {
        let argPtr: usize = node.firstChild;
        let cnt: i32 = 0;
        while (argPtr != 0) {
          emitXExpr(st, argPtr); xByte(b, 0x50); cnt += 1;
          argPtr = changetype<AstNode>(argPtr).next;
        }
        let idx: i32 = cnt - 1;
        while (idx >= 0) {
          let pPtr: usize = changetype<AstNode>(node.extra).firstChild;
          let k2: i32 = 0;
          while (k2 < idx && pPtr != 0) { pPtr = changetype<AstNode>(pPtr).next; k2 += 1; }
          xByte(b, 0x58);
          if (pPtr != 0) emitStoreLocal(b, changetype<AstNode>(pPtr).resolvedIdx);
          idx -= 1;
        }
      }
      xByte(b, 0xe9);
      let pThen: i32 = xLen(b);
      xU32(b, 0);
      st.labelFixups = addFixup(st.labelFixups, pThen, node.resolvedIdx);

      xPatch32(b, pElseJump, xLen(b) - (pElseJump + 4));
      if (node.right != 0 && node.typeNode != 0) {
        let eArgPtr: usize = changetype<AstNode>(node.right).firstChild;
        let cnt: i32 = 0;
        while (eArgPtr != 0) {
          emitXExpr(st, eArgPtr); xByte(b, 0x50); cnt += 1;
          eArgPtr = changetype<AstNode>(eArgPtr).next;
        }
        let idx: i32 = cnt - 1;
        while (idx >= 0) {
          let pPtr: usize = changetype<AstNode>(node.typeNode).firstChild;
          let k2: i32 = 0;
          while (k2 < idx && pPtr != 0) { pPtr = changetype<AstNode>(pPtr).next; k2 += 1; }
          xByte(b, 0x58);
          if (pPtr != 0) emitStoreLocal(b, changetype<AstNode>(pPtr).resolvedIdx);
          idx -= 1;
        }
      }
      xByte(b, 0xe9);
      let pElse: i32 = xLen(b);
      xU32(b, 0);
      st.labelFixups = addFixup(st.labelFixups, pElse, node.intVal);
    } else {
      if (node.firstChild != 0 && node.extra != 0) {
        let argPtr: usize = node.firstChild;
        let cnt: i32 = 0;
        while (argPtr != 0) {
          emitXExpr(st, argPtr); xByte(b, 0x50); cnt += 1;
          argPtr = changetype<AstNode>(argPtr).next;
        }
        let idx: i32 = cnt - 1;
        while (idx >= 0) {
          let pPtr: usize = changetype<AstNode>(node.extra).firstChild;
          let k2: i32 = 0;
          while (k2 < idx && pPtr != 0) { pPtr = changetype<AstNode>(pPtr).next; k2 += 1; }
          xByte(b, 0x58);
          if (pPtr != 0) emitStoreLocal(b, changetype<AstNode>(pPtr).resolvedIdx);
          idx -= 1;
        }
      }
      xByte(b, 0xe9);
      let pTgt: i32 = xLen(b);
      xU32(b, 0);
      st.labelFixups = addFixup(st.labelFixups, pTgt, node.resolvedIdx);
    }
    return;
  }
  if (k == NK_BREAK) {
    xByte(b, 0xe9);
    let pBrk: i32 = xLen(b);
    xU32(b, 0);
    st.loopBreakFixups = addFixup(st.loopBreakFixups, pBrk, 0);
    return;
  }
  if (k == NK_CONTINUE) {
    xByte(b, 0xe9);
    let pCont: i32 = xLen(b);
    xU32(b, 0);
    if (st.useLabelContinue != 0) {
      st.loopContinueFixups = addFixup(st.loopContinueFixups, pCont, 0);
    } else {
      xPatch32(b, pCont, st.loopContinueTarget - (pCont + 4));
    }
    return;
  }
  if (k == NK_IF) {
    let ct: i32 = evalConstTargetCond(st, node.left);
    if (ct == 1) {
      emitXStmt(st, node.right);
      return;
    }
    if (ct == 0) {
      if (node.extra != 0) emitXStmt(st, node.extra);
      return;
    }
    emitXExpr(st, node.left);
    xByte(b, 0x85); xByte(b, 0xc0);
    xByte(b, 0x0f); xByte(b, 0x84);
    let pElse: i32 = xLen(b);
    xU32(b, 0);
    emitXStmt(st, node.right);
    if (node.extra != 0) {
      xByte(b, 0xe9);
      let pEnd: i32 = xLen(b);
      xU32(b, 0);
      xPatch32(b, pElse, xLen(b) - (pElse + 4));
      emitXStmt(st, node.extra);
      xPatch32(b, pEnd, xLen(b) - (pEnd + 4));
    } else {
      xPatch32(b, pElse, xLen(b) - (pElse + 4));
    }
    return;
  }
  if (k == NK_WHILE) {
    let savedBreaks: usize = st.loopBreakFixups;
    let savedCont: i32 = st.loopContinueTarget;
    let savedUse: i32 = st.useLabelContinue;
    st.loopBreakFixups = 0;
    st.useLabelContinue = 0;

    let topOff: i32 = xLen(b);
    st.loopContinueTarget = topOff;
    emitXExpr(st, node.left);
    xByte(b, 0x85); xByte(b, 0xc0);
    xByte(b, 0x0f); xByte(b, 0x84);
    let pExit: i32 = xLen(b);
    xU32(b, 0);
    emitXStmt(st, node.right);
    xByte(b, 0xe9);
    xU32(b, topOff - (xLen(b) + 4));

    let endOff: i32 = xLen(b);
    xPatch32(b, pExit, endOff - (pExit + 4));
    let bf: usize = st.loopBreakFixups;
    while (bf != 0) {
      let fx: Fixup = changetype<Fixup>(bf);
      xPatch32(b, fx.patchOffset, endOff - (fx.patchOffset + 4));
      bf = fx.next;
    }
    st.loopBreakFixups = savedBreaks;
    st.loopContinueTarget = savedCont;
    st.useLabelContinue = savedUse;
    return;
  }
  if (k == NK_FOR) {
    let savedBreaks: usize = st.loopBreakFixups;
    let savedContFix: usize = st.loopContinueFixups;
    let savedUse: i32 = st.useLabelContinue;
    st.loopBreakFixups = 0;
    st.loopContinueFixups = 0;
    st.useLabelContinue = 1;

    if (node.extra != 0) emitXStmt(st, node.extra);
    let topOff: i32 = xLen(b);
    let pExit: i32 = -1;
    if (node.left != 0) {
      emitXExpr(st, node.left);
      xByte(b, 0x85); xByte(b, 0xc0);
      xByte(b, 0x0f); xByte(b, 0x84);
      pExit = xLen(b);
      xU32(b, 0);
    }
    if (node.firstChild != 0) emitXStmt(st, node.firstChild);

    let stepOff: i32 = xLen(b);
    let cf: usize = st.loopContinueFixups;
    while (cf != 0) {
      let fx: Fixup = changetype<Fixup>(cf);
      xPatch32(b, fx.patchOffset, stepOff - (fx.patchOffset + 4));
      cf = fx.next;
    }
    if (node.right != 0) emitXExpr(st, node.right);
    xByte(b, 0xe9);
    xU32(b, topOff - (xLen(b) + 4));

    let endOff: i32 = xLen(b);
    if (pExit >= 0) xPatch32(b, pExit, endOff - (pExit + 4));
    let bf: usize = st.loopBreakFixups;
    while (bf != 0) {
      let fx: Fixup = changetype<Fixup>(bf);
      xPatch32(b, fx.patchOffset, endOff - (fx.patchOffset + 4));
      bf = fx.next;
    }
    st.loopBreakFixups = savedBreaks;
    st.loopContinueFixups = savedContFix;
    st.useLabelContinue = savedUse;
    return;
  }
}

function isMainFnName(ptr: usize, len: i32): bool {
  return len == 4 && load<u8>(ptr) == 109 && load<u8>(ptr + 1) == 97 && load<u8>(ptr + 2) == 105 && load<u8>(ptr + 3) == 110;
}

function countMaxLabelId(nodePtr: usize): i32 {
  let mx: i32 = 0;
  let cur: usize = nodePtr;
  while (cur != 0) {
    let n: AstNode = changetype<AstNode>(cur);
    if (n.kind == NK_LABEL && n.resolvedIdx > mx) mx = n.resolvedIdx;
    if (n.kind == NK_BLOCK || n.kind == NK_IF || n.kind == NK_WHILE || n.kind == NK_FOR) {
      let c: i32 = countMaxLabelId(n.firstChild);
      if (c > mx) mx = c;
      if (n.kind == NK_IF) {
        let e: i32 = countMaxLabelId(n.right);
        if (e > mx) mx = e;
      }
    }
    cur = n.next;
  }
  return mx;
}

export fn prepareX64Program(inPath: usize, inLen: i32): usize {
  return prepareProgram(inPath, inLen);
}

export fn prepareX64ProgramStrict(inPath: usize, inLen: i32, strictMem: bool): usize {
  return prepareProgramStrict(inPath, inLen, strictMem);
}

export fn prepareX64ProgramMode(inPath: usize, inLen: i32, strictMem: bool, safeMem: bool): usize {
  return prepareProgramMode(inPath, inLen, strictMem, safeMem);
}

export fn createX64State(progPtr: usize, b: usize): usize {
  let maxFnIdx: i32 = 16;
  let maxLabelIdx: i32 = 64;
  let scanCur: usize = changetype<AstNode>(progPtr).firstChild;
  while (scanCur != 0) {
    let sd: AstNode = changetype<AstNode>(scanCur);
    if (sd.kind == NK_FN) {
      if (sd.resolvedIdx > maxFnIdx) maxFnIdx = sd.resolvedIdx;
      let ml: i32 = countMaxLabelId(sd.right);
      if (ml > maxLabelIdx) maxLabelIdx = ml;
    }
    scanCur = sd.next;
  }
  let stPtr: usize = alloc(sizeof(XState));
  let st: XState = changetype<XState>(stPtr);
  st.buf = b;
  st.progPtr = progPtr;
  st.fnOffsets = alloc((maxFnIdx + 1) * 4);
  st.labelOffsets = alloc((maxLabelIdx + 1) * 4);
  st.fnAddrFixups = 0;
  st.curFnNaked = 0;
  st.curFnInterrupt = 0;
  st.curFnIrqReturnsFrame = 0;
  st.curFnIrqHasErrCode = 0;
  st.curFnIsSyscall = 0;
  st.targetMode = 1;
  return stPtr;
}

function evalConstTargetCond(st: XState, condPtr: usize): i32 {
  if (condPtr == 0) return -1;
  let c: AstNode = changetype<AstNode>(condPtr);
  if (c.kind == NK_BINARY && (c.op == TK_EQEQ || c.op == TK_NEQ) && c.left != 0 && c.right != 0) {
    let l: AstNode = changetype<AstNode>(c.left);
    let r: AstNode = changetype<AstNode>(c.right);
    let lhsIsTarget: bool = l.kind == NK_CALL && l.resolvedIdx == -86;
    let rhsIsInt: bool = r.kind == NK_INT;
    if (lhsIsTarget && rhsIsInt) {
      if (c.op == TK_EQEQ) return st.targetMode == r.intVal ? 1 : 0;
      return st.targetMode != r.intVal ? 1 : 0;
    }
    let rhsIsTarget: bool = r.kind == NK_CALL && r.resolvedIdx == -86;
    let lhsIsInt: bool = l.kind == NK_INT;
    if (rhsIsTarget && lhsIsInt) {
      if (c.op == TK_EQEQ) return st.targetMode == l.intVal ? 1 : 0;
      return st.targetMode != l.intVal ? 1 : 0;
    }
  }
  return -1;
}

function isNakedFn(d: AstNode): i32 {
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (ann.kind == NK_ANNOTATION && ann.nameLen == 5 && sliceEq(ann.namePtr, ann.nameLen, "naked", 5)) {
      return 1;
    }
    annPtr = ann.next;
  }
  return 0;
}

function interruptVector(d: AstNode): i32 {
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (ann.kind == NK_ANNOTATION && ann.nameLen == 9 && sliceEq(ann.namePtr, ann.nameLen, "interrupt", 9)) {
      return ann.intVal;
    }
    if (ann.kind == NK_ANNOTATION && ann.nameLen == 3 && sliceEq(ann.namePtr, ann.nameLen, "Irq", 3)) {
      return ann.intVal;
    }
    annPtr = ann.next;
  }
  return -1;
}

function isSyscallFn(d: AstNode): i32 {
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = changetype<AstNode>(annPtr);
    if (ann.kind == NK_ANNOTATION && ann.nameLen == 13 && sliceEq(ann.namePtr, ann.nameLen, "syscall_entry", 13)) {
      return 1;
    }
    annPtr = ann.next;
  }
  return 0;
}

function hashX64AstSubtree(nodePtr: usize, h: i32, scratch8: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 128) return h;
  let n: AstNode = changetype<AstNode>(nodePtr);
  h = (h ^ n.kind) * 16777619;
  h = (h ^ n.op) * 16777619;
  h = (h ^ n.intVal) * 16777619;
  h = (h ^ n.resolvedType) * 16777619;
  if (n.kind != NK_STR) h = (h ^ n.resolvedIdx) * 16777619;
  h = (h ^ n.extLen) * 16777619;
  store<f64>(scratch8, n.floatVal);
  h = (h ^ load<i32>(scratch8)) * 16777619;
  h = (h ^ load<i32>(scratch8 + 4)) * 16777619;
  if (n.namePtr != 0 && n.nameLen > 0) {
    h = (h ^ queryHashLo(n.namePtr, n.nameLen)) * 16777619;
  }
  h = hashX64AstSubtree(n.left, h, scratch8, depth + 1);
  h = hashX64AstSubtree(n.right, h, scratch8, depth + 1);
  h = hashX64AstSubtree(n.extra, h, scratch8, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    h = hashX64AstSubtree(ch, h, scratch8, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
  return h;
}

function computeX64LayoutHash(progPtr: usize): i32 {
  let h: i32 = 216613626;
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

function countNewFixups(head: usize, stopHead: usize): i32 {
  let cnt: i32 = 0;
  let cur: usize = head;
  while (cur != stopHead && cur != 0) {
    cnt += 1;
    cur = changetype<Fixup>(cur).next;
  }
  return cnt;
}

export fn emitX64Functions(progPtr: usize, st: XState): i32 {
  return emitX64FunctionsCached(progPtr, st, 0, 0, 0);
}

function astSubtreeSmall(nodePtr: usize, budget: ptr<i32>): bool {
  if (nodePtr == 0) return true;
  let rem: i32 = budget[0] - 1;
  budget[0] = rem;
  if (rem < 0) return false;
  let n: AstNode = changetype<AstNode>(nodePtr);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    if (!astSubtreeSmall(ch, budget)) return false;
    ch = changetype<AstNode>(ch).next;
  }
  return true;
}

export fn emitX64FunctionsCached(
  progPtr: usize,
  st: XState,
  queryDb: usize,
  outHitsPtr: usize,
  outMissesPtr: usize
): i32 {
  let b: usize = st.buf;
  if (outHitsPtr != 0) store<i32>(outHitsPtr, 0);
  if (outMissesPtr != 0) store<i32>(outMissesPtr, 0);
  let mainWasmIdx: i32 = -1;
  let sigHash: i32 = queryDb != 0 ? computeX64LayoutHash(progPtr) : 0;
  let hashBuf: usize = queryDb != 0 ? alloc(16) : 0;
  let scratch8: usize = queryDb != 0 ? alloc(8) : 0;

  let ssaTemplates: ptr<usize> = 0 as ptr<usize>;
  let maxFnIdx: i32 = -1;
  let allocSlowIdx: i32 = -1;
  if (st.noSsa == 0) {
    let scanCur: usize = changetype<AstNode>(progPtr).firstChild;
    while (scanCur != 0) {
      let sd: AstNode = changetype<AstNode>(scanCur);
      if (sd.kind == NK_FN && (sd.op & 2) == 0) {
        if (sd.resolvedIdx > maxFnIdx) {
          maxFnIdx = sd.resolvedIdx;
        }
        if (sd.nameLen == 9 && sliceEq(sd.namePtr, 9, "allocSlow" as usize, 9)) {
          allocSlowIdx = sd.resolvedIdx;
        }
      }
      scanCur = sd.next;
    }
    if (maxFnIdx >= 0) {
      ssaTemplates = alloc((maxFnIdx + 1) * 8) as ptr<usize>;
      for (let ti: i32 = 0; ti <= maxFnIdx; ti++) {
        ssaTemplates[ti] = 0;
      }
      let p1Cur: usize = changetype<AstNode>(progPtr).firstChild;
      while (p1Cur != 0) {
        let p1d: AstNode = changetype<AstNode>(p1Cur);
        if (p1d.kind == NK_FN && (p1d.op & 2) == 0 && p1d.resolvedIdx >= 0 && p1d.resolvedIdx <= maxFnIdx) {
          let p1IsNaked: i32 = isNakedFn(p1d);
          let p1IsInterrupt: i32 = interruptVector(p1d) >= 0 ? 1 : 0;
          let p1IsSyscall: i32 = isSyscallFn(p1d);
          if (p1IsNaked == 0 && p1IsInterrupt == 0 && p1IsSyscall == 0) {
            let bBox: ptr<i32> = alloc(4) as ptr<i32>;
            bBox[0] = 120;
            if (astSubtreeSmall(p1d.firstChild, bBox)) {
              let tMark: usize = scratchMark();
              let tFn: usize = ssaLowerAstFn(progPtr, p1Cur, p1d.resolvedIdx);
            if (tFn != 0) {
              let tf: SsaFunc = changetype<SsaFunc>(tFn);
              if (tf.blockCount > 0 && tf.blockCount <= 6 && tf.instCount <= 40) {
                ssaComputeRpoAndPreds(tFn);
                ssaTemplates[p1d.resolvedIdx] = tFn;
              }
            }
              if (ssaTemplates[p1d.resolvedIdx] == 0) {
                scratchReset(tMark);
              }
            }
          }
        }
        p1Cur = p1d.next;
      }
    }
  }

  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      let fnStartOff: i32 = xLen(b);
      store<i32>(st.fnOffsets + ((d.resolvedIdx * 4) as usize), fnStartOff);
      if (isMainFnName(d.namePtr, d.nameLen)) mainWasmIdx = d.resolvedIdx;

      let isNaked: i32 = isNakedFn(d);
      let irqVec: i32 = interruptVector(d);
      let isInterrupt: i32 = irqVec >= 0 ? 1 : 0;
      let irqHasErr: i32 = (irqVec == 8 || irqVec == 10 || irqVec == 11 || irqVec == 12 || irqVec == 13 || irqVec == 14) ? 1 : 0;
      let isSyscall: i32 = isSyscallFn(d);
      st.curFnNaked = isNaked;
      st.curFnInterrupt = isInterrupt;
      st.curFnIrqReturnsFrame = isInterrupt != 0 && d.resolvedType != 0 ? 1 : 0;
      st.curFnIrqHasErrCode = isInterrupt != 0 ? irqHasErr : 0;
      st.curFnIsSyscall = isSyscall;
      let fnKey: i32 = 0;
      let fnInpKey: i32 = 0;
      let canCacheFn: bool = false;
      if (queryDb != 0 && st.noSsa == 0 && d.nameLen > 0 && isNaked == 0 && isInterrupt == 0 && isSyscall == 0) {
        canCacheFn = true;
        fnKey = ((queryHashLo(d.namePtr, d.nameLen) & 1073741823) + 1) & 2147483647;
        fnInpKey = 20000 + (fnKey & 65535);
        let fnHash: i32 = hashX64AstSubtree(cur, sigHash, scratch8, 0);
        store<i32>(hashBuf, fnHash);
        store<i32>(hashBuf + 4, sigHash);
        querySetInput(queryDb, fnInpKey, hashBuf, 8, QUERY_DUR_LOW);
        let hitIdx: i32 = queryCheckMemo(queryDb, 12, fnKey);
        if (hitIdx >= 0) {
          let mPtr: usize = queryMemoValPtr(queryDb, hitIdx);
          let mLen: i32 = queryMemoValLen(queryDb, hitIdx);
          if (mPtr != 0 && mLen >= 8) {
            let codeBytesLen: i32 = load<i32>(mPtr);
            let nRelocs: i32 = load<i32>(mPtr + 4);
            let off: i32 = 8;
            let valid: bool = codeBytesLen > 0 && nRelocs >= 0 && off + codeBytesLen <= mLen;
            if (valid) {
              for (let ri: i32 = 0; ri < nRelocs; ri++) {
                if (off + 12 > mLen) { valid = false; break; }
                let rk: i32 = load<i32>(mPtr + (off as usize));
                let rOff: i32 = load<i32>(mPtr + ((off + 4) as usize));
                let rTgt: i32 = load<i32>(mPtr + ((off + 8) as usize));
                let strLen: i32 = load<i32>(mPtr + ((off + 12) as usize));
                off += 16;
                if (strLen > 0) {
                  let sp: usize = alloc(strLen + 1);
                  for (let si: i32 = 0; si < strLen; si++) {
                    store<u8>(sp + (si as usize), load<u8>(mPtr + ((off + si) as usize)));
                  }
                  store<u8>(sp + (strLen as usize), 0);
                  off += strLen;
                  if (rk == 6) st.strFixups = addStrFixup(st.strFixups, fnStartOff + rOff, sp, strLen);
                } else if (rk == 1) {
                  st.callFixups = addFixup(st.callFixups, fnStartOff + rOff, rTgt);
                } else if (rk == 2) {
                  st.bumpFixups = addFixup(st.bumpFixups, fnStartOff + rOff, rTgt);
                } else if (rk == 3) {
                  st.argcFixups = addFixup(st.argcFixups, fnStartOff + rOff, rTgt);
                } else if (rk == 4) {
                  st.argvFixups = addFixup(st.argvFixups, fnStartOff + rOff, rTgt);
                } else if (rk == 5) {
                  st.globalFixups = addFixup(st.globalFixups, fnStartOff + rOff, rTgt);
                } else if (rk == 7) {
                  st.fnAddrFixups = addFixup(st.fnAddrFixups, fnStartOff + rOff, rTgt);
                }
              }
              if (valid && off + codeBytesLen == mLen) {
                for (let ci: i32 = 0; ci < codeBytesLen; ci++) {
                  xByte(b, load<u8>(mPtr + ((off + ci) as usize)) as i32);
                }
                if (outHitsPtr != 0) store<i32>(outHitsPtr, load<i32>(outHitsPtr) + 1);
                cur = d.next;
                continue;
              }
            }
          }
        }
      }

      let oldCall: usize = st.callFixups;
      let oldBump: usize = st.bumpFixups;
      let oldArgc: usize = st.argcFixups;
      let oldArgv: usize = st.argvFixups;
      let oldGlobal: usize = st.globalFixups;
      let oldStr: usize = st.strFixups;
      let oldFnAddr: usize = st.fnAddrFixups;

      let ssaHandled: bool = false;
      if (st.noSsa == 0 && isNaked == 0 && isInterrupt == 0 && isSyscall == 0) {
        let ssaMark: usize = scratchMark();
        let ssaFn: usize = ssaLowerAstFn(progPtr, cur, d.resolvedIdx);
        if (ssaFn != 0) {
          ssaSetTargetVecLanes(4);
          let fObj: SsaFunc = changetype<SsaFunc>(ssaFn);
          if (fObj.blockCount > 0) {
            if (ssaTemplates != (0 as ptr<usize>)) {
              ssaInlineCallees(ssaFn, ssaTemplates as usize, maxFnIdx + 1, 16);
            }
            if (allocSlowIdx >= 0) {
              for (let bi: i32 = 0; bi < fObj.blockCount; bi++) {
                let blk: SsaBlock = changetype<SsaBlock>(ssaBlockPtr(fObj, bi));
                let ii: i32 = blk.firstInst;
                while (ii >= 0) {
                  let inst: SsaInst = changetype<SsaInst>(ssaInstPtr(fObj, ii));
                  if ((inst.flags & IF_DEAD) == 0 && inst.op == OP_CALL && inst.aux == allocSlowIdx) {
                    inst.flags = inst.flags | IF_NOCLOBBER;
                  }
                  ii = inst.nextInst;
                }
              }
            }
            ssaTailRecToLoop(ssaFn);
            if (fObj.fnIdx >= 0 && fObj.instCount <= 48 && fObj.blockCount <= 10) {
              ssaSelfInline(ssaFn);
            }
            ssaComputeRpoAndPreds(ssaFn);
            ssaComputeDomTree(ssaFn);
            ssaComputeLoops(ssaFn);
            ssaConstFoldAndSimplify(ssaFn);
            ssaGvnAndMemOpt(ssaFn);
            ssaEgraphOpt(ssaFn);
            ssaConstFoldAndSimplify(ssaFn);
            ssaFoldAddressing(ssaFn);
            ssaLicm(ssaFn);
            ssaDce(ssaFn);
            ssaFoldAddressing(ssaFn);
            ssaVectorizeLoops(ssaFn);
            ssaInvertLoops(ssaFn);
            ssaDce(ssaFn);
            ssaSinkConstants(ssaFn);
          }
          let ra: usize = ssaRegAlloc(ssaFn, st.abi);
          emitSsaFnX64Ex(st, ssaFn, ra, (allocSlowIdx >= 0 && d.resolvedIdx == allocSlowIdx) ? 1 : 0);
          ssaHandled = true;
        }
        scratchReset(ssaMark);
      }

      if (!ssaHandled) {
      let frameBytes: i32 = (((d.intVal * 8 + 8 + 15) & ~15) - 8);
      if (frameBytes < 8) frameBytes = 8;
      if (isInterrupt != 0) {
        let irqFrameBytes: i32 = (d.intVal * 8 + 64 + 15) & ~15;
        emitXIrqPrologue(b, irqFrameBytes);
        if (d.firstChild != 0) {
          if (irqHasErr != 0) {
            xByte(b, 0x4c); xByte(b, 0x8b); xByte(b, 0x65); xByte(b, 0x78); // mov r12, [rbp+120]
            if (changetype<AstNode>(d.firstChild).next != 0) {
              xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xed); // mov r13, rbp
            }
          } else {
            xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xec); // mov r12, rbp
          }
        }
      } else if (isSyscall != 0) {
        let sysFrameBytes: i32 = (d.intVal * 8 + 64 + 15) & ~15;
        xByte(b, 0x0f); xByte(b, 0x01); xByte(b, 0xf8); // swapgs
        xByte(b, 0x65); xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x24); xByte(b, 0x25); xU32(b, 8); // mov [gs:8], rsp
        xByte(b, 0x65); xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x24); xByte(b, 0x25); xU32(b, 0); // mov rsp, [gs:0]
        xByte(b, 0x51); // push rcx
        xByte(b, 0x41); xByte(b, 0x53); // push r11
        xByte(b, 0x53); // push rbx
        xByte(b, 0x55); // push rbp
        xByte(b, 0x41); xByte(b, 0x54); // push r12
        xByte(b, 0x41); xByte(b, 0x55); // push r13
        xByte(b, 0x41); xByte(b, 0x56); // push r14
        xByte(b, 0x41); xByte(b, 0x57); // push r15
        xByte(b, 0x57); // push rdi
        xByte(b, 0x56); // push rsi
        xByte(b, 0x52); // push rdx
        xByte(b, 0x41); xByte(b, 0x52); // push r10
        xByte(b, 0x41); xByte(b, 0x50); // push r8
        xByte(b, 0x41); xByte(b, 0x51); // push r9
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe5); // mov rbp, rsp
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, sysFrameBytes); // sub rsp, sysFrameBytes
        let spIdx: i32 = 0;
        let spNode: usize = d.firstChild;
        while (spNode != 0) {
          if (spIdx == 0) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xc4); } // mov r12, rax
          else if (spIdx == 1) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xfd); } // mov r13, rdi
          else if (spIdx == 2) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xf6); } // mov r14, rsi
          else if (spIdx == 3) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xd7); } // mov r15, rdx
          else if (spIdx == 4) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xd3); } // mov rbx, r10
          else if (spIdx == 5) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0x85); xU32(b, localOffset(5)); }
          spIdx += 1;
          spNode = changetype<AstNode>(spNode).next;
        }
      } else if (isNaked == 0) {
        xByte(b, 0x55);
        xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0xe5);
        xByte(b, 0x41); xByte(b, 0x54); // push r12
        xByte(b, 0x41); xByte(b, 0x55); // push r13
        xByte(b, 0x41); xByte(b, 0x56); // push r14
        xByte(b, 0x41); xByte(b, 0x57); // push r15
        xByte(b, 0x53); // push rbx
        xByte(b, 0x48); xByte(b, 0x81); xByte(b, 0xec); xU32(b, frameBytes);

        let pi: i32 = 0;
        let p: usize = d.firstChild;
        while (p != 0) {
          if (st.abi == ABI_WIN64) {
            if (pi == 0) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xcc); } // mov r12, rcx
            else if (pi == 1) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xd5); } // mov r13, rdx
            else if (pi == 2) { xByte(b, 0x4d); xByte(b, 0x89); xByte(b, 0xc6); } // mov r14, r8
            else if (pi == 3) { xByte(b, 0x4d); xByte(b, 0x89); xByte(b, 0xcf); } // mov r15, r9
            else if (pi == 4) { xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x9d); xU32(b, 48); } // mov rbx, [rbp+48]
            else {
              xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x85); xU32(b, 48 + (pi - 4) * 8);
              xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x85); xU32(b, localOffset(pi));
            }
          } else {
            if (pi == 0) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xfc); }
            else if (pi == 1) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xf5); }
            else if (pi == 2) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xd6); }
            else if (pi == 3) { xByte(b, 0x49); xByte(b, 0x89); xByte(b, 0xcf); }
            else if (pi == 4) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0xc3); } // mov rbx, r8
            else if (pi == 5) { xByte(b, 0x4c); xByte(b, 0x89); xByte(b, 0x8d); xU32(b, localOffset(5)); }
            else {
              xByte(b, 0x48); xByte(b, 0x8b); xByte(b, 0x85); xU32(b, 16 + (pi - 6) * 8);
              xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x85); xU32(b, localOffset(pi));
            }
          }
          pi += 1;
          p = changetype<AstNode>(p).next;
        }
      }

      st.labelFixups = 0;
      emitXStmt(st, d.right);

      let lf: usize = st.labelFixups;
      while (lf != 0) {
        let fx: Fixup = changetype<Fixup>(lf);
        let targetOff: i32 = load<i32>(st.labelOffsets + ((fx.targetId * 4) as usize));
        xPatch32(b, fx.patchOffset, targetOff - (fx.patchOffset + 4));
        lf = fx.next;
      }

      if (isInterrupt != 0) {
        if (st.curFnIrqReturnsFrame != 0) emitXIrqEpilogueSwitch(b, st.curFnIrqHasErrCode);
        else emitXIrqEpilogue(b, st.curFnIrqHasErrCode);
      } else if (isSyscall != 0) {
        xByte(b, 0x48); xByte(b, 0x31); xByte(b, 0xc0);
        emitXSyscallEpilogue(b);
      } else if (isNaked != 0) {
        xByte(b, 0xc3);
      } else {
        xByte(b, 0x48); xByte(b, 0x31); xByte(b, 0xc0);
        emitXEpilogue(b);
      }
      }
      st.curFnNaked = 0;
      st.curFnInterrupt = 0;
      st.curFnIrqReturnsFrame = 0;
      st.curFnIrqHasErrCode = 0;
      st.curFnIsSyscall = 0;

      if (canCacheFn && queryDb != 0) {
        let codeBytesLen: i32 = xLen(b) - fnStartOff;
        let nRel: i32 =
          countNewFixups(st.callFixups, oldCall) +
          countNewFixups(st.bumpFixups, oldBump) +
          countNewFixups(st.argcFixups, oldArgc) +
          countNewFixups(st.argvFixups, oldArgv) +
          countNewFixups(st.globalFixups, oldGlobal) +
          countNewFixups(st.strFixups, oldStr) +
          countNewFixups(st.fnAddrFixups, oldFnAddr);
        let strExtra: i32 = 0;
        let sc: usize = st.strFixups;
        while (sc != oldStr && sc != 0) {
          strExtra += changetype<Fixup>(sc).len;
          sc = changetype<Fixup>(sc).next;
        }
        let packLen: i32 = 8 + nRel * 16 + strExtra + codeBytesLen;
        let packBuf: usize = alloc(packLen);
        store<i32>(packBuf, codeBytesLen);
        store<i32>(packBuf + 4, nRel);
        let pOff: i32 = 8;

        let heads: ptr<usize> = alloc(7 * 8) as ptr<usize>;
        let stops: ptr<usize> = alloc(7 * 8) as ptr<usize>;
        let kinds: ptr<i32> = alloc(7 * 4) as ptr<i32>;
        heads[0] = st.callFixups; stops[0] = oldCall; kinds[0] = 1;
        heads[1] = st.bumpFixups; stops[1] = oldBump; kinds[1] = 2;
        heads[2] = st.argcFixups; stops[2] = oldArgc; kinds[2] = 3;
        heads[3] = st.argvFixups; stops[3] = oldArgv; kinds[3] = 4;
        heads[4] = st.globalFixups; stops[4] = oldGlobal; kinds[4] = 5;
        heads[5] = st.strFixups; stops[5] = oldStr; kinds[5] = 6;
        heads[6] = st.fnAddrFixups; stops[6] = oldFnAddr; kinds[6] = 7;
        for (let hi: i32 = 0; hi < 7; hi++) {
          let fCur: usize = heads[hi];
          while (fCur != stops[hi] && fCur != 0) {
            let fx: Fixup = changetype<Fixup>(fCur);
            store<i32>(packBuf + (pOff as usize), kinds[hi]);
            store<i32>(packBuf + ((pOff + 4) as usize), fx.patchOffset - fnStartOff);
            store<i32>(packBuf + ((pOff + 8) as usize), fx.targetId);
            let sLen: i32 = kinds[hi] == 6 ? fx.len : 0;
            store<i32>(packBuf + ((pOff + 12) as usize), sLen);
            pOff += 16;
            for (let si: i32 = 0; si < sLen; si++) {
              store<u8>(packBuf + ((pOff + si) as usize), load<u8>(fx.ptr + (si as usize)));
            }
            pOff += sLen;
            fCur = fx.next;
          }
        }
        let bData: usize = changetype<Buf>(b).data as usize;
        for (let ci: i32 = 0; ci < codeBytesLen; ci++) {
          store<u8>(packBuf + ((pOff + ci) as usize), load<u8>(bData + ((fnStartOff + ci) as usize)));
        }
        let fnM: i32 = queryBeginCompute(queryDb, 12, fnKey);
        queryGetInputPtr(queryDb, fnInpKey);
        queryEndCompute(queryDb, fnM, packBuf, packLen);
        if (outMissesPtr != 0) store<i32>(outMissesPtr, load<i32>(outMissesPtr) + 1);
      }
    }
    cur = d.next;
  }
  return mainWasmIdx;
}

@unsafe
function emitEscapedStrBytes(b: usize, ptr: usize, len: i32): i32 {
  let strOff: i32 = xLen(b);
  let si: i32 = 0;
  while (si < len) {
    let ch: i32 = load<u8>(ptr + (si as usize)) as i32;
    if (ch == 92 && si + 1 < len) {
      let nx: i32 = load<u8>(ptr + ((si + 1) as usize)) as i32;
      if (nx == 110) { xByte(b, 10); si += 2; continue; }      // \n
      if (nx == 114) { xByte(b, 13); si += 2; continue; }      // \r
      if (nx == 116) { xByte(b, 9);  si += 2; continue; }      // \t
      if (nx == 48)  { xByte(b, 0);  si += 2; continue; }      // \0
      if (nx == 92)  { xByte(b, 92); si += 2; continue; }      // \\
      if (nx == 34)  { xByte(b, 34); si += 2; continue; }      // \"
      if (nx == 39)  { xByte(b, 39); si += 2; continue; }      // \'
      if (nx == 120 && si + 3 < len) {                      // \xHH
        let h1: i32 = load<u8>(ptr + ((si + 2) as usize)) as i32;
        let h2: i32 = load<u8>(ptr + ((si + 3) as usize)) as i32;
        let v1: i32 = h1 >= 97 ? (h1 - 87) : (h1 >= 65 ? (h1 - 55) : (h1 - 48));
        let v2: i32 = h2 >= 97 ? (h2 - 87) : (h2 >= 65 ? (h2 - 55) : (h2 - 48));
        xByte(b, ((v1 & 15) << 4) | (v2 & 15));
        si += 4;
        continue;
      }
    }
    xByte(b, ch);
    si += 1;
  }
  xByte(b, 0);
  return strOff;
}

export fn patchX64CallsAndStrings(b: usize, st: XState, startCallPatch: i32, mainWasmIdx: i32): void {
  if (mainWasmIdx >= 0) {
    let mainOff: i32 = load<i32>(st.fnOffsets + ((mainWasmIdx * 4) as usize));
    xPatch32(b, startCallPatch, mainOff - (startCallPatch + 4));
  }
  let cf: usize = st.callFixups;
  while (cf != 0) {
    let fx: Fixup = changetype<Fixup>(cf);
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetId * 4) as usize));
    xPatch32(b, fx.patchOffset, targetOff - (fx.patchOffset + 4));
    cf = fx.next;
  }
  let faf: usize = st.fnAddrFixups;
  while (faf != 0) {
    let fx: Fixup = changetype<Fixup>(faf);
    let targetOff: i32 = load<i32>(st.fnOffsets + ((fx.targetId * 4) as usize));
    xPatch32(b, fx.patchOffset, targetOff - (fx.patchOffset + 4));
    faf = fx.next;
  }
  let sf: usize = st.strFixups;
  while (sf != 0) {
    let fx: Fixup = changetype<Fixup>(sf);
    let strOff: i32 = emitEscapedStrBytes(b, fx.ptr, fx.len);
    xPatch32(b, fx.patchOffset, strOff - (fx.patchOffset + 4));
    sf = fx.next;
  }
  if (st.globalFixups != 0) {
    let maxG: i32 = 0;
    let gfScan: usize = st.globalFixups;
    while (gfScan != 0) {
      let fx: Fixup = changetype<Fixup>(gfScan);
      if (fx.targetId > maxG) maxG = fx.targetId;
      gfScan = fx.next;
    }
    while ((xLen(b) & 7) != 0) xByte(b, 0);
    let globalsBase: i32 = xLen(b);
    for (let gi: i32 = 0; gi <= maxG; gi++) xU64(b, 0, 0);
    if (st.progPtr != 0) {
      let gCur: usize = changetype<AstNode>(st.progPtr).firstChild;
      let fScratch: usize = alloc(8);
      while (gCur != 0) {
        let gd: AstNode = changetype<AstNode>(gCur);
        if (gd.kind == NK_GLOBAL_LET && gd.resolvedIdx >= 0 && gd.resolvedIdx <= maxG && gd.right != 0) {
          let slotOff: i32 = globalsBase + gd.resolvedIdx * 8;
          let rNode: AstNode = changetype<AstNode>(gd.right);
          if (gd.resolvedType == TY_F64 || gd.resolvedType == TY_F32) {
            let fVal: f64 = 0.0;
            if (rNode.kind == NK_FLOAT) fVal = rNode.floatVal;
            else if (rNode.kind == NK_UNARY && rNode.op == TK_MINUS && rNode.left != 0 && changetype<AstNode>(rNode.left).kind == NK_FLOAT) {
              fVal = 0.0 - changetype<AstNode>(rNode.left).floatVal;
            } else if (rNode.kind == NK_INT) fVal = rNode.intVal as f64;
            store<f64>(fScratch, fVal);
            xPatch32(b, slotOff, load<i32>(fScratch));
            xPatch32(b, slotOff + 4, load<i32>(fScratch + 4));
          } else {
            let initNode: AstNode = rNode;
            while (initNode.kind == NK_CAST && initNode.left != 0) {
              initNode = changetype<AstNode>(initNode.left);
            }
            let maxU32G: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
            let minI32G: i64 = (0 as i64) - ((1 as i64) << (31 as i64));
            let initVal64: i64 = 0 as i64;
            if (initNode.kind == NK_BOOL) {
              initVal64 = (initNode.intVal != 0 ? 1 : 0) as i64;
            } else if (initNode.kind == NK_INT) {
              if (
                (initNode.intVal64 as i32) == initNode.intVal &&
                (gd.resolvedType == TY_I64 ||
                  gd.resolvedType == TY_U64 ||
                  gd.resolvedType == TY_U32 ||
                  gd.resolvedType == TY_USIZE ||
                  isPtrType(gd.resolvedType) ||
                  initNode.intVal64 > maxU32G ||
                  initNode.intVal64 < minI32G)
              ) {
                initVal64 = initNode.intVal64;
              } else {
                initVal64 = initNode.intVal as i64;
              }
            } else if (initNode.kind == NK_UNARY && initNode.op == TK_MINUS && initNode.left != 0 && changetype<AstNode>(initNode.left).kind == NK_INT) {
              let inner: AstNode = changetype<AstNode>(initNode.left);
              let inner64: i64 = (inner.intVal64 as i32) == inner.intVal ? inner.intVal64 : (inner.intVal as i64);
              initVal64 = (0 as i64) - inner64;
            } else if (initNode.kind == NK_STR) {
              let gStrOff: i32 = emitEscapedStrBytes(b, initNode.namePtr, initNode.nameLen);
              initVal64 = (0x401000 as i64) + (gStrOff as i64);
            }
            xPatch32(b, slotOff, initVal64 as i32);
            xPatch32(b, slotOff + 4, (initVal64 >> (32 as i64)) as i32);
          }
        }
        gCur = gd.next;
      }
    }
    let gf: usize = st.globalFixups;
    while (gf != 0) {
      let fx: Fixup = changetype<Fixup>(gf);
      xPatch32(b, fx.patchOffset, (globalsBase + fx.targetId * 8) - (fx.patchOffset + 4));
      gf = fx.next;
    }
  }
}
