// SPDX-License-Identifier: AGPL-3.0-or-later
// Statement, CFG/dominator, declaration, and whole-program type checking.
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import {
  alloc,
  scratchAlloc,
  scratchAllocPool,
  scratchMark,
  scratchMarkPool,
  scratchReset,
  scratchResetPool,
} from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_ABSTRACT,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_READONLY,
  DECL_FLAG_SSA,
  DECL_FLAG_UNION_OVERLAY,
  DECL_FLAG_UNTAGGED_UNION,
  DECL_FLAG_UNSAFE,
  DECL_FLAG_VARIADIC,
  NodeKind,
  newNode,
} from "../ir/ast";
import {
  arrayElemType,
  FieldInfo,
  FunctionInfo,
  GlobalInfo,
  isArrayType,
  isFamType,
  isFnType,
  isHalfFloatType,
  isInt128Type,
  isNullableType,
  isStructId,
  LabelInfo,
  LocalInfo,
  NewtypeInfo,
  StructInfo,
  TY_BOOL,
  TY_ERROR,
  TY_F32,
  TY_F64,
  TY_I32,
  TY_I64,
  TY_I128,
  TY_NEVER,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U64,
  TY_U128,
  TY_USIZE,
  TY_VOID,
  unwrapNullable,
} from "../ir/types";
import { diagErrorAtFileId, diagNoteAtFileIdSpan, diagReset, diagWarnAtFileId } from "../diag";
import { coerceIntLiteralNode, isCoercibleIntTypeId, isUntypedIntLiteral } from "./coercions";
import { MEMORY_MODE_GC, getMemoryMode, getNativeGcTarget, getWasmGcNative } from "../passes/alloc-config";
import {
  CheckContext,
  fnvHash256,
  NarrowPathEntry,
  typeByteSize,
} from "../ir/symbols";
import { CheckError, checkError, checkErrorCode, exitOnCheckErrors, setAccumulateErrors, setCheckDiagContext } from "./diag";
import {
  borrowIsAffineType,
  borrowMergeInvalidated,
  borrowRecordView,
  borrowResetFn,
  borrowCheckFnMustCloseAndPin,
  borrowRestoreInvalidated,
  borrowSaveInvalidated,
  borrowViewCount,
} from "./borrow";
import { coerceFloatLiteralToF32, coerceFloatLiteralToType, enterUnsafeScope, exitUnsafeScope, isFloatLiteralExpr, resetUnsafeExemptCache } from "./exprs";
import { getEmitSharedMemory } from "../emit/config";
import { TK_EQ } from "../parse/tokens";

let gWarnStrict: bool = false;

export function setWarnStrict(enabled: bool): void {
  gWarnStrict = enabled;
}

class ClsMapEntry {
  namePtr: usize;
  nameLen: i32;
  node: AstNode;
  next: usize;
}

class MethodSetEntry {
  namePtr: usize;
  nameLen: i32;
  next: usize;
}

class AbsFnItem {
  node: AstNode;
  next: usize;
}

function findClsInBuckets(buckets: usize*, namePtr: usize, nameLen: i32): AstNode? {
  unsafe { let curPtr = buckets[fnvHash256(namePtr, nameLen)];
  while (curPtr != 0) {
    let e = curPtr as ClsMapEntry;
    if (e.nameLen == nameLen && bytesSliceEqual(e.namePtr, e.nameLen, namePtr, nameLen)) {
      return e.node;
    }
    curPtr = e.next;
  } }
  return null;
}

function hasMethodInBuckets(buckets: usize*, namePtr: usize, nameLen: i32): bool {
  unsafe { let curPtr = buckets[fnvHash256(namePtr, nameLen)];
  while (curPtr != 0) {
    let e = curPtr as MethodSetEntry;
    if (e.nameLen == nameLen && bytesSliceEqual(e.namePtr, e.nameLen, namePtr, nameLen)) {
      return true;
    }
    curPtr = e.next;
  } }
  return false;
}

function checkAbstractMethodOverrides(prog: AstNode): void {
  let scMark = scratchMark();
  unsafe { let clsBuckets = scratchAlloc(256 * 8) as usize*;
  let methodBuckets = scratchAlloc(256 * 8) as usize*;
  for (let bi = 0; bi < 256; bi += 1) {
    clsBuckets[bi] = 0;
    methodBuckets[bi] = 0;
  }
  let absHead: usize = 0;

  let scan = prog.firstChild;
  while (scan != null) {
    if (scan.kind == NodeKind.Class && scan.nameLen > 0) {
      let b = fnvHash256(scan.namePtr, scan.nameLen);
      let ePtr = scratchAlloc(sizeof(ClsMapEntry));
      let e = ePtr as ClsMapEntry;
      e.namePtr = scan.namePtr;
      e.nameLen = scan.nameLen;
      e.node = scan;
      e.next = clsBuckets[b];
      clsBuckets[b] = ePtr;
    } else if (scan.kind == NodeKind.Fn && scan.extLen > 0 && scan.nameLen > 0) {
      if ((scan.op & DECL_FLAG_ABSTRACT) != 0) {
        let aPtr = scratchAlloc(sizeof(AbsFnItem));
        let a = aPtr as AbsFnItem;
        a.node = scan;
        a.next = absHead;
        absHead = aPtr;
      } else {
        let mb = fnvHash256(scan.namePtr, scan.nameLen);
        let mePtr = scratchAlloc(sizeof(MethodSetEntry));
        let me = mePtr as MethodSetEntry;
        me.namePtr = scan.namePtr;
        me.nameLen = scan.nameLen;
        me.next = methodBuckets[mb];
        methodBuckets[mb] = mePtr;
      }
    }
    scan = scan.next;
  }

  // Check circular class inheritance (`extends`) in O(N * depth).
  let cycCur = prog.firstChild;
  while (cycCur != null) {
    if (cycCur.kind == NodeKind.Class && cycCur.right != null && cycCur.nameLen > 0) {
      let ownName = cycCur.nameView();
      let baseRef: AstNode? = cycCur.right;
      let hops = 0;
      while (baseRef != null && baseRef.kind == NodeKind.TypeNamed && hops < 32) {
        if (baseRef.hasName(ownName)) {
          diagErrorAtFileId(cycCur.fileId, cycCur.line, cycCur.col, "circular class inheritance detected");
          break;
        }
        let baseDecl = findClsInBuckets(clsBuckets, baseRef.namePtr, baseRef.nameLen);
        baseRef = baseDecl.right if baseDecl != null else null;
        hops += 1;
      }
    }
    cycCur = cycCur.next;
  }

  if (absHead == 0) {
    scratchReset(scMark);
    return;
  }

  let sub = prog.firstChild;
  while (sub != null) {
    if (sub.kind == NodeKind.Class && (sub.op & DECL_FLAG_ABSTRACT) == 0 && sub.right != null) {
      let baseRef: AstNode? = sub.right;
      let hops = 0;
      while (baseRef != null && baseRef.kind == NodeKind.TypeNamed && hops < 16) {
        let baseName = baseRef.nameView();
        let aPtr = absHead;
        while (aPtr != 0) {
          let fnCur = (aPtr as AbsFnItem).node;
          if (fnCur.extView().equals(baseName)) {
            let mPfxLen = baseName.len + 1;
            if (fnCur.nameLen > mPfxLen) {
              let mName = fnCur.nameView().slice(mPfxLen, fnCur.nameLen as isize);
              let implFound = false;
              let walkCls: AstNode? = sub;
              let wHops = 0;
              while (walkCls != null && wHops < 16 && !implFound) {
                let wName = walkCls.nameView();
                let kMark = scratchMark();
                let kLen = (wName.len as i32) + 1 + (mName.len as i32);
                let kPtr = scratchAlloc((kLen + 1) as usize);
                copyBytes(kPtr, wName.data as usize, wName.len as usize);
                (kPtr as u8*)[wName.len] = '_' as u8;
                copyBytes(kPtr + ((wName.len + 1) as usize), mName.data as usize, mName.len as usize);
                (kPtr as u8*)[kLen] = 0u8;
                let hasMeth = hasMethodInBuckets(methodBuckets, kPtr, kLen);
                scratchReset(kMark);
                if (hasMeth) {
                  implFound = true;
                  break;
                }
                if (wName.equals(baseName)) break;
                let wBase = walkCls.right;
                if (wBase == null || wBase.kind != NodeKind.TypeNamed) break;
                walkCls = findClsInBuckets(clsBuckets, wBase.namePtr, wBase.nameLen);
                wHops += 1;
              }
              if (!implFound) {
                diagErrorAtFileId(sub.fileId, sub.line, sub.col, "concrete class must implement abstract method");
              }
            }
          }
          aPtr = (aPtr as AbsFnItem).next;
        }
        let nextBaseDecl = findClsInBuckets(clsBuckets, baseRef.namePtr, baseRef.nameLen);
        baseRef = nextBaseDecl.right if nextBaseDecl != null else null;
        hops += 1;
      }
    }
    sub = sub.next;
  } }
  scratchReset(scMark);
}

function isTaggedVariantFieldNameRaw(ptr: usize, len: i32): bool {
  if (len < 5) return false;
  unsafe { let b = ptr as u8*;
  if (b[0] != 95u8 || b[1] != 118u8) return false; // "_v"
  let i = 2;
  let tagDigits = 0;
  while (i < len && b[i] >= 48u8 && b[i] <= 57u8) {
    tagDigits += 1;
    i += 1;
  }
  if (tagDigits == 0 || i >= len || b[i] != 95u8) return false; // "_"
  i += 1;
  let idxDigits = 0;
  while (i < len && b[i] >= 48u8 && b[i] <= 57u8) {
    idxDigits += 1;
    i += 1;
  }
  return idxDigits > 0 && i == len; }
}

function isUncompactedTaggedEnumStruct(st: StructInfo): bool {
  let fPtr = st.firstField;
  if (fPtr == 0) return false;
  unsafe { let f0 = fPtr as FieldInfo;
  if (f0.nameLen != 3 || !bytesSliceEqual(f0.namePtr, 3, "tag" as usize, 3)) return false;
  if (f0.typeId != TY_I32) return false;
  let variantFields = 0;
  let curPtr = f0.next;
  while (curPtr != 0) {
    let f = curPtr as FieldInfo;
    if (!isTaggedVariantFieldNameRaw(f.namePtr, f.nameLen)) return false;
    variantFields += 1;
    curPtr = f.next;
  }
  return variantFields > 0; }
}

function checkRecursiveValueStructDfs(
  ctx: CheckContext,
  targetId: i32,
  curId: i32,
  visited: u8*,
  depth: i32
): bool {
  if (depth > 32 || curId < 0 || curId >= ctx.structCount) return false;
  let stPtr = ctx.findStructById(curId);
  if (stPtr == 0) return false;
  unsafe { let st = stPtr as StructInfo;
  if (st.isValue == 0) return false;
  if (isUncompactedTaggedEnumStruct(st)) return false;
  if (visited[curId] != 0u8) return false;
  visited[curId] = 1u8;

  let fPtr = st.firstField;
  while (fPtr != 0) {
    let f = fPtr as FieldInfo;
    let fNom = f.nominalTypeId if f.nominalTypeId != 0 else f.typeId;
    let uF = ctx.unwrapNewtype(fNom);
    if (!isNullableType(fNom) && !isNullableType(uF)) {
      let elemTy = uF;
      while (isArrayType(elemTy)) elemTy = arrayElemType(elemTy);
      let phys = ctx.unwrapPhysicalType(elemTy);
      if (isStructId(phys)) {
        let childId = phys - TY_STRUCT_BASE;
        if (childId == targetId) return true;
        if (checkRecursiveValueStructDfs(ctx, targetId, childId, visited, depth + 1)) return true;
      }
    }
    fPtr = f.next;
  } }
  return false;
}

function checkRecursiveValueStructs(ctx: CheckContext, prog: AstNode): void {
  if (ctx.structCount <= 0) return;
  let scMark = scratchMark();
  unsafe { let visited = scratchAlloc(ctx.structCount as usize) as u8*;
  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Struct && decl.nameLen > 0) {
      let stPtr = ctx.findStruct(decl.namePtr, decl.nameLen);
      if (stPtr != 0) {
        let st = stPtr as StructInfo;
        if (st.isValue != 0 && !isUncompactedTaggedEnumStruct(st)) {
          for (let vi = 0; vi < ctx.structCount; vi += 1) visited[vi] = 0u8;
          if (checkRecursiveValueStructDfs(ctx, st.id, st.id, visited, 0)) {
            diagErrorAtFileId(decl.fileId, decl.line, decl.col, "recursive value struct has infinite size");
          }
        }
      }
    }
    decl = decl.next;
  } }
  scratchReset(scMark);
}

function checkConstraintNoAssign(node: AstNode?): void {
  if (node == null) return;
  let k = node.kind;
  if (k == NodeKind.Assign && node.op == TK_EQ) {
    diagErrorAtFileId(node.fileId, node.line, node.col, "use '==' instead of '=' for equality inside 'constraint' block");
    return;
  }
  if (k == NodeKind.ExprStmt) {
    checkConstraintNoAssign(node.left);
    return;
  }
  if (k == NodeKind.Block) {
    let c = node.firstChild;
    while (c != null) {
      checkConstraintNoAssign(c);
      c = c.next;
    }
    return;
  }
  if (k == NodeKind.If) {
    checkConstraintNoAssign(node.right);
    checkConstraintNoAssign(node.extra);
    return;
  }
  if (k == NodeKind.For) {
    checkConstraintNoAssign(node.firstChild);
    return;
  }
  if (k == NodeKind.ForIn || k == NodeKind.While) {
    checkConstraintNoAssign(node.right);
    return;
  }
}

class LoopLabelEntry {
  namePtr: usize;
  nameLen: i32;
  next: LoopLabelEntry?;
}

let gLoopLabelTop: LoopLabelEntry? = null;

function pushLoopLabel(namePtr: usize, nameLen: i32): void {
  gLoopLabelTop = LoopLabelEntry { namePtr: namePtr, nameLen: nameLen, next: gLoopLabelTop };
}

function popLoopLabel(): void {
  let top = gLoopLabelTop;
  if (top != null) gLoopLabelTop = top.next;
}

function hasActiveLoopLabel(namePtr: usize, nameLen: i32): bool {
  let cur = gLoopLabelTop;
  while (cur != null) {
    if (cur.nameLen == nameLen && nameLen > 0 && bytesSliceEqual(cur.namePtr, cur.nameLen, namePtr, nameLen)) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function setBit(arr: usize, words: i32, row: i32, bit: i32): void {
  let addr = arr + (((row * words + (bit >> 5)) * 4) as usize);
  unsafe { (addr as i32*)[0] = (addr as i32*)[0] | (1 << (bit & 31)); }
}

function hasBit(arr: usize, words: i32, row: i32, bit: i32): bool {
  let addr = arr + (((row * words + (bit >> 5)) * 4) as usize);
  unsafe { return ((addr as i32*)[0] & (1 << (bit & 31))) != 0; }
}

export extend CheckContext {
  findLabelInfo(namePtr: usize, nameLen: i32): usize {
    let cur = this.firstLabel;
    while (cur != 0) {
      unsafe { let l = (cur as LabelInfo);
      if (bytesSliceEqual(l.namePtr, l.nameLen, namePtr, nameLen)) return cur;
      cur = l.next; }
    }
    return 0;
  }

  collectLabels(stmt: AstNode?): void {
    if (stmt == null) return;
    let node = stmt;
    if (node.kind == NodeKind.Block) {
      let cur = node.firstChild;
      while (cur != null) {
        this.collectLabels(cur);
        cur = cur.next;
      }
    } else if (node.kind == NodeKind.Label) {
      let lPtr = scratchAllocPool(1, sizeof(LabelInfo)) if this.usePool1 else alloc(sizeof(LabelInfo));
      unsafe { let l = (lPtr as LabelInfo);
      l.namePtr = node.namePtr;
      l.nameLen = node.nameLen;
      l.id = this.labelCount;
      l.nodePtr = node;
      node.resolvedIdx = l.id;
      this.labelCount += 1;
      l.next = this.firstLabel;
      this.firstLabel = lPtr;

      // Register block parameters as locals defined at this label's block
      let pNode = node.firstChild;
      while (pNode != null) {
        let pTy = this.resolveTypeNode(pNode.typeNode);
        pNode.resolvedType = this.unwrapPhysicalType(pTy);
        pNode.resolvedIdx = this.addLocal(pNode.namePtr, pNode.nameLen, pTy, l.id);
        pNode = pNode.next;
      } }
    }
  }

  computeDominators(body: AstNode?): void {
    if (this.labelCount <= 0 || body == null) return;
    let n = this.labelCount;
    let w = (n + 31) >> 5;
    let preds = scratchAllocPool(1, (n * w * 4) as usize) if this.usePool1 else alloc((n * w * 4) as usize);
    let dom = scratchAllocPool(1, (n * w * 4) as usize) if this.usePool1 else alloc((n * w * 4) as usize);

    // Build CFG predecessor bitsets
    let curBlk = 0;
    let terminated = false;
    let s = body.firstChild;
    while (s != null) {
      if (s.kind == NodeKind.Label) {
        if (!terminated && s.resolvedIdx > 0 && curBlk < s.resolvedIdx) {
          setBit(preds, w, s.resolvedIdx, curBlk);
        }
        curBlk = s.resolvedIdx;
        terminated = false;
      } else if (s.kind == NodeKind.Jump) {
        let tInfo = this.findLabelInfo(s.namePtr, s.nameLen);
        unsafe { if (tInfo != 0) setBit(preds, w, (tInfo as LabelInfo).id, curBlk); }
        if (s.left != null) {
          let eInfo = this.findLabelInfo(s.extPtr, s.extLen);
          unsafe { if (eInfo != 0) setBit(preds, w, (eInfo as LabelInfo).id, curBlk); }
        }
        terminated = true;
      } else if (s.kind == NodeKind.Return) {
        terminated = true;
      }
      s = s.next;
    }

    // Iterative multi-word dominator fixed-point
    setBit(dom, w, 0, 0); // dom[0] = {0}
    let b = 1;
    while (b < n) {
      let wi = 0;
      while (wi < w) {
        unsafe { (dom as i32*)[b * w + wi] = -1; }
        wi += 1;
      }
      b += 1;
    }

    let tmp = scratchAllocPool(1, (w * 4) as usize) if this.usePool1 else alloc((w * 4) as usize);
    let changed = true;
    while (changed) {
      changed = false;
      b = 1;
      while (b < n) {
        let hasPred = false;
        let wi = 0;
        unsafe { while (wi < w) { (tmp as i32*)[wi] = -1; wi += 1; } }
        let p = 0;
        while (p < n) {
          if (hasBit(preds, w, b, p)) {
            hasPred = true;
            wi = 0;
            while (wi < w) {
              let tAddr = tmp + ((wi * 4) as usize);
              let pAddr = dom + (((p * w + wi) * 4) as usize);
              unsafe { (tAddr as i32*)[0] = (tAddr as i32*)[0] & (pAddr as i32*)[0]; }
              wi += 1;
            }
          }
          p += 1;
        }
        if (!hasPred) {
          wi = 0;
          unsafe { while (wi < w) { (tmp as i32*)[wi] = 0; wi += 1; } }
        }
        setBit(tmp, w, 0, b);
        wi = 0;
        while (wi < w) {
          unsafe { let newW = (tmp as i32*)[wi];
          let dAddr = dom + (((b * w + wi) * 4) as usize);
          if (newW != (dAddr as i32*)[0]) {
            (dAddr as i32*)[0] = newW;
            changed = true;
          } }
          wi += 1;
        }
        b += 1;
      }
    }
    this.domPtr = dom;
    this.domWords = w;
  }

  registerFunctionInfo(decl: AstNode, fnIdx: i32, isDeclare: i32): void {
    let fnPtr = alloc(sizeof(FunctionInfo));
    unsafe { let f = (fnPtr as FunctionInfo);
    f.namePtr = decl.namePtr;
    f.nameLen = decl.nameLen;
    f.isExport = decl.op & DECL_FLAG_EXPORT;
    f.isDeclare = isDeclare;
    f.isVariadic = 1 if (decl.op & DECL_FLAG_VARIADIC) != 0 else 0;
    f.vis = (decl.op >> 5) & 3;
    f.ownerStructId = -1;
    f.isConsumes = 0;
    let ann = decl.typeNode;
    while (ann != null) {
      if (ann.kind == NodeKind.Annotation &&
          (bytesSliceEqual(ann.namePtr, ann.nameLen, "consumes" as usize, 8) ||
           bytesSliceEqual(ann.namePtr, ann.nameLen, "closes" as usize, 6))) {
        f.isConsumes = 1;
        break;
      }
      ann = ann.next;
    }
    if (isDeclare != 0) {
      f.extPtr = decl.extPtr if decl.extLen > 0 else decl.namePtr;
      f.extLen = decl.extLen if decl.extLen > 0 else decl.nameLen;
      this.importCount += 1;
    } else {
      if (decl.extLen > 0) {
        let ownSt = this.findStruct(decl.extPtr, decl.extLen);
        if (ownSt != 0) f.ownerStructId = (ownSt as StructInfo).id;
      }
      if (f.isConsumes == 0) {
        let fc = decl.firstChild;
        if (fc == null || fc.next == null) {
          let fnNameSv = decl.nameView();
          let ownerPtr: usize = 0;
          let ownerLen: i32 = 0;
          if (decl.extLen > 0 &&
              (fnNameSv.equals(String.fromCString("close" as usize)) ||
               fnNameSv.equals(String.fromCString("drop" as usize)) ||
               fnNameSv.endsWith(String.fromCString("_close" as usize)) ||
               fnNameSv.endsWith(String.fromCString("_drop" as usize)))) {
            ownerPtr = decl.extPtr;
            ownerLen = decl.extLen;
          } else if (fnNameSv.len > 6 && fnNameSv.endsWith(String.fromCString("_close" as usize))) {
            ownerPtr = decl.namePtr;
            ownerLen = (fnNameSv.len as i32) - 6;
          } else if (fnNameSv.len > 5 && fnNameSv.endsWith(String.fromCString("_drop" as usize))) {
            ownerPtr = decl.namePtr;
            ownerLen = (fnNameSv.len as i32) - 5;
          }
          if (ownerLen > 0) {
            let consSt = this.findStruct(ownerPtr, ownerLen);
            if (consSt != 0) {
              let ownDecl = (consSt as StructInfo).nodePtr;
              if (ownDecl != null) {
                let tn = ownDecl.typeNode;
                while (tn != null) {
                  if (tn.kind == NodeKind.TypeNamed &&
                      (bytesSliceEqual(tn.namePtr, tn.nameLen, "Closeable" as usize, 9) ||
                       bytesSliceEqual(tn.namePtr, tn.nameLen, "MustClose" as usize, 9) ||
                       bytesSliceEqual(tn.namePtr, tn.nameLen, "ThrowingCloseable" as usize, 17) ||
                       bytesSliceEqual(tn.namePtr, tn.nameLen, "Close" as usize, 5) ||
                       bytesSliceEqual(tn.namePtr, tn.nameLen, "AutoCloseable" as usize, 13))) {
                    f.isConsumes = 1;
                    break;
                  }
                  tn = tn.next;
                }
              }
            }
          }
        }
      }
      this.defFnCount += 1;
    }
    f.retType = this.resolveTypeNode(decl.extra);
    f.wasmIdx = fnIdx;
    f.nodePtr = decl;

    let pCount = 0;
    let pNode = decl.firstChild;
    while (pNode != null) {
      pCount += 1;
      pNode = pNode.next;
    }
    f.paramCount = pCount;
    if (pCount > 0) {
      let ptPtr = alloc(pCount * 4);
      f.paramTypesPtr = ptPtr;
      let pi = 0;
      pNode = decl.firstChild;
      while (pNode != null) {
        let pNom = this.resolveTypeNode(pNode.typeNode);
        (ptPtr as i32*)[pi] = pNom;
        pNode.resolvedType = this.unwrapPhysicalType(pNom);
        pi += 1;
        pNode = pNode.next;
      }
    }
    decl.resolvedIdx = f.wasmIdx;
    let physFnRet = this.unwrapPhysicalType(f.retType);
    decl.resolvedType = physFnRet;
    let fnRetIsNullable = isNullableType(f.retType) || isNullableType(this.unwrapNewtype(f.retType));
    let isVboxFn = decl.nameLen > 6 && bytesSliceEqual(decl.namePtr + ((decl.nameLen - 6) as usize), 6, "__vbox" as usize, 6);
    if (!isVboxFn && isStructId(physFnRet)) {
      let rstPtr = this.findStructById(physFnRet - TY_STRUCT_BASE);
      if (rstPtr != 0 && (rstPtr as StructInfo).isValue != 0) {
        let sz64 = (rstPtr as StructInfo).size as i64;
        decl.intVal64 = (sz64 | ((1 as i64) << 32)) if fnRetIsNullable else sz64;
      }
    }
    f.next = this.firstFn;
    this.firstFn = fnPtr;
    if (this.fnBuckets != 0) {
      let bIdx = fnvHash256(f.namePtr, f.nameLen);
      let buckets = this.fnBuckets as usize*;
      f.hashNext = buckets[bIdx];
      buckets[bIdx] = fnPtr;
    } }
  }

  snapshotUnconsumedLocals(outCount: i32*): usize* {
    unsafe { outCount[0] = 0; }
    if (this.writeEmitMeta) return 0 as usize*;
    let nSnap = 0;
    let cur = this.firstLocal;
    while (cur != 0) {
      unsafe { let l = (cur as LocalInfo);
      if (l.consumed == 0) nSnap += 1;
      cur = l.next; }
    }
    if (nSnap <= 0) return 0 as usize*;
    unsafe { let snapPtrs = scratchAlloc((nSnap as usize) * sizeof(usize)) as usize*;
    let si = 0;
    cur = this.firstLocal;
    while (cur != 0 && si < nSnap) {
      let l = (cur as LocalInfo);
      if (l.consumed == 0) {
        let dup = false;
        for (let di = 0; di < si; di++) {
          if ((snapPtrs[di] as LocalInfo).localIdx == l.localIdx) {
            dup = true;
            break;
          }
        }
        if (!dup) {
          snapPtrs[si] = cur;
          si += 1;
        }
      }
      cur = l.next;
    }
    outCount[0] = si;
    return snapPtrs; }
  }

  checkLoopConsumedLocals(loopNode: AstNode, snapPtrs: usize*, nSnap: i32): void {
    for (let i = 0; i < nSnap; i++) {
      unsafe { let l = (snapPtrs[i] as LocalInfo);
      if (l.consumed != 0) {
        let diagNode = newNode(loopNode.kind, loopNode.line, loopNode.col);
        diagNode.endSpan = loopNode.endSpan;
        diagNode.fileId = loopNode.fileId;
        diagNode.namePtr = l.namePtr;
        diagNode.nameLen = l.nameLen;
        checkErrorCode(diagNode, CheckError.AlreadyConsumed, 0, 0);
      } }
    }
  }

  checkIfStmt(node: AstNode): void {
    let condNode = node.left;
    let condTy = this.unwrapNewtype(this.checkExpr(condNode));
    if (condNode != null && condTy != TY_ERROR && (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy))) {
      checkErrorCode(condNode, CheckError.TypeMismatch, TY_BOOL, condTy);
    } else if (gWarnStrict && condNode != null && condTy != TY_ERROR && condTy != TY_BOOL) {
      diagWarnAtFileId(condNode.fileId, condNode.line, condNode.col, "condition should have type 'bool'");
    }
    let snapMark = scratchMark();
    let nSnap = 0;
    let curLoc = this.firstLocal;
    while (curLoc != 0) {
      nSnap += 1;
      unsafe { curLoc = (curLoc as LocalInfo).next; }
    }
    let snapPtrs = 0 as usize*;
    let snapTys = 0 as i32*;
    let thenTys = 0 as i32*;
    let snapConsumed = 0 as i32*;
    let thenConsumed = 0 as i32*;
    if (nSnap > 0) {
      unsafe { snapPtrs = scratchAlloc(nSnap * (sizeof(usize) as i32)) as usize*;
      snapTys = scratchAlloc(nSnap * 4) as i32*;
      snapConsumed = scratchAlloc(nSnap * 4) as i32*; }
      let si = 0;
      curLoc = this.firstLocal;
      while (curLoc != 0 && si < nSnap) {
        unsafe { let l = (curLoc as LocalInfo);
        snapPtrs[si] = curLoc;
        snapTys[si] = l.typeId;
        snapConsumed[si] = l.consumed;
        si += 1;
        curLoc = l.next; }
      }
      nSnap = si;
    }

    let nNpSnap = 0;
    let curNp = this.firstNarrowPath;
    while (curNp != 0) {
      nNpSnap += 1;
      unsafe { curNp = (curNp as NarrowPathEntry).next; }
    }
    let snapNpPtrs = 0 as usize*;
    let snapNpActives = 0 as i32*;
    let thenNpActives = 0 as i32*;
    if (nNpSnap > 0) {
      unsafe { snapNpPtrs = scratchAlloc(nNpSnap * (sizeof(usize) as i32)) as usize*;
      snapNpActives = scratchAlloc(nNpSnap * 4) as i32*; }
      let nsi = 0;
      curNp = this.firstNarrowPath;
      while (curNp != 0 && nsi < nNpSnap) {
        unsafe { let np = (curNp as NarrowPathEntry);
        snapNpPtrs[nsi] = curNp;
        snapNpActives[nsi] = np.active;
        nsi += 1;
        curNp = np.next; }
      }
      nNpSnap = nsi;
    }

    let nViewSnap = borrowViewCount();
    let snapViewInv = 0 as i32*;
    let thenViewInv = 0 as i32*;
    if (nViewSnap > 0) {
      unsafe { snapViewInv = scratchAlloc(nViewSnap * 4) as i32*; }
      borrowSaveInvalidated(snapViewInv, nViewSnap);
    }

    this.scopeDepth += 1;
    this.pushNarrowedFromCond(condNode, 1);
    this.checkStmt(node.right);
    this.popScopeLocals(this.scopeDepth);
    this.scopeDepth -= 1;

    let thenFalls = !(stmtAlwaysReturns(node.right) || stmtAlwaysExitsLoop(node.right));
    if (nViewSnap > 0) {
      if (thenFalls) {
        unsafe { thenViewInv = scratchAlloc(nViewSnap * 4) as i32*; }
        borrowSaveInvalidated(thenViewInv, nViewSnap);
      }
      borrowRestoreInvalidated(snapViewInv, nViewSnap);
    }
    if (nSnap > 0) {
      if (thenFalls) {
        unsafe { thenTys = scratchAlloc(nSnap * 4) as i32*;
        thenConsumed = scratchAlloc(nSnap * 4) as i32*; }
      }
      for (let k2 = 0; k2 < nSnap; k2++) {
        unsafe { let lp = (snapPtrs[k2] as LocalInfo);
        if (thenFalls) {
          thenTys[k2] = lp.typeId;
          thenConsumed[k2] = lp.consumed;
        }
        lp.typeId = snapTys[k2];
        lp.consumed = snapConsumed[k2]; }
      }
    }
    if (nNpSnap > 0) {
      unsafe { if (thenFalls) thenNpActives = scratchAlloc(nNpSnap * 4) as i32*; }
      for (let k2 = 0; k2 < nNpSnap; k2++) {
        unsafe { let np = (snapNpPtrs[k2] as NarrowPathEntry);
        if (thenFalls) thenNpActives[k2] = np.active;
        np.active = snapNpActives[k2]; }
      }
    }

    let exNode = node.extra;
    if (exNode != null) {
      this.scopeDepth += 1;
      this.pushNarrowedFromCond(condNode, 0);
      if (exNode.kind == NodeKind.If) {
        this.checkIfStmt(exNode);
      } else {
        this.checkStmt(exNode);
      }
      this.popScopeLocals(this.scopeDepth);
      this.scopeDepth -= 1;
    }

    let elseFalls = true;
    if (exNode != null) {
      elseFalls = !(stmtAlwaysReturns(exNode) || stmtAlwaysExitsLoop(exNode));
    }
    if (nViewSnap > 0) {
      if (thenFalls && elseFalls) {
        borrowMergeInvalidated(thenViewInv, nViewSnap);
      } else if (thenFalls && !elseFalls) {
        borrowRestoreInvalidated(thenViewInv, nViewSnap);
      } else if (!thenFalls && !elseFalls) {
        borrowRestoreInvalidated(snapViewInv, nViewSnap);
      }
    }
    if (nSnap > 0) {
      for (let k3 = 0; k3 < nSnap; k3++) {
        unsafe { let lp = (snapPtrs[k3] as LocalInfo);
        if (thenFalls && elseFalls) {
          let thenTy = thenTys[k3];
          let elseTy = lp.typeId;
          if (thenTy == elseTy) {
            lp.typeId = thenTy;
          } else if (isNullableType(thenTy)) {
            lp.typeId = thenTy;
          } else if (isNullableType(elseTy)) {
            lp.typeId = elseTy;
          } else {
            lp.typeId = snapTys[k3];
          }
          lp.consumed = 1 if (thenConsumed[k3] != 0 || lp.consumed != 0) else 0;
        } else if (thenFalls && !elseFalls) {
          lp.typeId = thenTys[k3];
          lp.consumed = thenConsumed[k3];
        } else if (!thenFalls && !elseFalls) {
          lp.typeId = snapTys[k3];
          lp.consumed = snapConsumed[k3];
        } }
      }
    }
    if (nNpSnap > 0) {
      for (let k3 = 0; k3 < nNpSnap; k3++) {
        unsafe { let np = (snapNpPtrs[k3] as NarrowPathEntry);
        if (thenFalls && elseFalls) {
          np.active = 1 if (thenNpActives[k3] != 0 && np.active != 0) else 0;
        } else if (thenFalls && !elseFalls) {
          np.active = thenNpActives[k3];
        } else if (!thenFalls && !elseFalls) {
          np.active = snapNpActives[k3];
        } }
      }
    }
    scratchReset(snapMark);

    if (stmtAlwaysReturns(node.right) || stmtAlwaysExitsLoop(node.right)) {
      this.pushNarrowedFromCond(condNode, 0);
    } else if (exNode != null && (stmtAlwaysReturns(exNode) || stmtAlwaysExitsLoop(exNode))) {
      this.pushNarrowedFromCond(condNode, 1);
    }
  }

  checkStmt(stmt: AstNode?): void {
    if (stmt == null) return;
    let node = stmt;
    let k = node.kind;

    switch (k) {
      case NodeKind.Block: {
        let enteredUnsafe = node.isBlockUnsafe();
        if (enteredUnsafe) enterUnsafeScope();
        this.scopeDepth += 1;
        let cur = node.firstChild;
        while (cur != null) {
          this.checkStmt(cur);
          cur = cur.next;
        }
        if (gWarnStrict && !this.writeEmitMeta) {
          let curPc = this.firstLocal;
          while (curPc != 0) {
            unsafe { let lPc = (curPc as LocalInfo);
            if (lPc.depth < this.scopeDepth) break;
            if (lPc.isUserLet != 0 && lPc.isConst == 0 && lPc.isMutated == 0) {
              diagWarnAtFileId(lPc.defFileId, lPc.defLine, lPc.defCol, "prefer 'const' for local variable that is never reassigned");
            }
            curPc = lPc.next; }
          }
        }
        this.popScopeLocals(this.scopeDepth);
        this.scopeDepth -= 1;
        if (enteredUnsafe) exitUnsafeScope();
        return;
      }
      case NodeKind.Let: {
        let ty = TY_I32;
        let initNode = node.right;
        let hasInit = initNode != null;
        let initTy = TY_I32;
        if (initNode != null) {
          initTy = this.checkExpr(initNode);
          ty = initTy;
        }
        if (node.typeNode != null) {
          ty = this.resolveTypeNode(node.typeNode);
          if (initNode != null && ty != TY_ERROR && initTy != TY_ERROR && !this.isCompatibleWithExpr(ty, initTy, initNode)) {
            let uCoerceTy = this.unwrapNewtype(ty);
            if (!(isCoercibleIntTypeId(uCoerceTy) && isUntypedIntLiteral(initNode) && coerceIntLiteralNode(initNode, this.unwrapPhysicalType(uCoerceTy), false))) {
              checkErrorCode(initNode, CheckError.TypeMismatch, ty, initTy);
            }
          }
          if (initNode != null) {
            let uTy = this.unwrapNewtype(ty);
            if ((uTy == TY_I64 || uTy == TY_U64 || isInt128Type(uTy)) && initNode.kind == NodeKind.Int) initNode.resolvedType = this.unwrapPhysicalType(uTy);
            else if ((uTy == TY_F32 || isHalfFloatType(uTy)) && isFloatLiteralExpr(initNode)) coerceFloatLiteralToType(initNode, uTy);
            if (gWarnStrict && initNode.kind != NodeKind.Int) {
              let uInit = this.unwrapNewtype(initTy);
              let dstSz = typeByteSize(uTy);
              let srcSz = typeByteSize(uInit);
              let isIntTy = (uTy == TY_I32 || uTy == TY_U32 || uTy == TY_I64 || uTy == TY_U64 || isInt128Type(uTy) || uTy == TY_USIZE || dstSz == 1 || dstSz == 2);
              let isInitInt = (uInit == TY_I32 || uInit == TY_U32 || uInit == TY_I64 || uInit == TY_U64 || isInt128Type(uInit) || uInit == TY_USIZE || srcSz == 1 || srcSz == 2);
              if (isIntTy && isInitInt && uTy != uInit && (dstSz < srcSz || (uTy == TY_USIZE) != (uInit == TY_USIZE))) {
                diagWarnAtFileId(initNode.fileId, initNode.line, initNode.col, "implicit narrowing integer conversion");
              }
            }
            node.right = this.checkRefinementValue(ty, initTy, initNode, true);
          }
        }
        let idx = this.addLocal(node.namePtr, node.nameLen, ty, this.curBlock);
        if (hasInit && isTypedPtr(ty) && initNode != null) {
          let knownN: i32 = -1;
          if (initNode.kind == NodeKind.ArrayLit) {
            let cnt: i32 = 0;
            let ac = initNode.firstChild;
            while (ac != null) {
              cnt += 1;
              ac = ac.next;
            }
            if (cnt > 0) knownN = cnt;
          } else if (isArrayType(initTy) && arrayLen(initTy) > 0) {
            knownN = arrayLen(initTy);
          } else if (initNode.kind == NodeKind.Cast && initNode.left != null && initNode.left.kind == NodeKind.Call) {
            let allocCall = initNode.left;
            if (
              allocCall.left != null &&
              allocCall.left.kind == NodeKind.Ident &&
              bytesSliceEqual(allocCall.left.namePtr, allocCall.left.nameLen, "alloc" as usize, 5) &&
              allocCall.firstChild != null
            ) {
              let szArg = allocCall.firstChild;
              if (szArg != null && szArg.kind == NodeKind.Cast && szArg.left != null) szArg = szArg.left;
              let elemSz = typeByteSize(this.unwrapNewtype(ptrElemType(ty)));
              if (elemSz > 0 && szArg != null && szArg.kind == NodeKind.Int && szArg.intVal > 0) {
                knownN = szArg.intVal / elemSz;
              }
            }
          }
          if (knownN > 0) {
            let lpKnown = this.findLocal(node.namePtr, node.nameLen);
            unsafe { if (lpKnown != 0) (lpKnown as LocalInfo).knownElemCount = knownN; }
          }
        }
        if (hasInit && initNode != null && initNode.kind == NodeKind.Ident && !this.writeEmitMeta && borrowIsAffineType(this, initTy)) {
          this.markConsumedExpr(initNode);
        }
        if (hasInit && node.intVal == 1) {
          let lpConst = this.findLocal(node.namePtr, node.nameLen);
          unsafe { if (lpConst != 0) (lpConst as LocalInfo).isConst = 1; }
        } else if (hasInit && gWarnStrict && node.nameLen > 0) {
          unsafe { let isSynth = node.nameLen >= 2 && (node.namePtr as u8*)[0] == ('_' as u8) && (node.namePtr as u8*)[1] == ('_' as u8);
          if (!isSynth) {
            let lpLet = this.findLocal(node.namePtr, node.nameLen);
            if (lpLet != 0) {
              let ll = (lpLet as LocalInfo);
              ll.isUserLet = 1;
              ll.defLine = node.line;
              ll.defCol = node.col;
              ll.defFileId = node.fileId;
            }
          } }
        }
        if (hasInit && node.right != null && node.right.kind == NodeKind.Call && getMemoryMode() != MEMORY_MODE_GC) {
          let cal = node.right.left;
          let ownerExpr: AstNode? = null;
          if (cal != null && cal.kind == NodeKind.Member) {
            if (
              bytesSliceEqual(cal.namePtr, cal.nameLen, "toView" as usize, 6) ||
              bytesSliceEqual(cal.namePtr, cal.nameLen, "asView" as usize, 6) ||
              bytesSliceEqual(cal.namePtr, cal.nameLen, "view" as usize, 4) ||
              bytesSliceEqual(cal.namePtr, cal.nameLen, "asSlice" as usize, 7) ||
              bytesSliceEqual(cal.namePtr, cal.nameLen, "slice" as usize, 5)
            ) {
              ownerExpr = cal.left;
            }
          }
          if (ownerExpr != null && ownerExpr.kind == NodeKind.Ident) {
            let ownPtr = this.findLocal(ownerExpr.namePtr, ownerExpr.nameLen);
            let newLp = this.findLocal(node.namePtr, node.nameLen);
            if (ownPtr != 0 && newLp != 0) {
              unsafe { let ownIdx = (ownPtr as LocalInfo).localIdx;
              (newLp as LocalInfo).viewOwnerIdx = ownIdx;
              if (!this.writeEmitMeta) borrowRecordView(idx, ownIdx); }
            }
          }
        }
        if (!hasInit) {
          let lp = this.findLocal(node.namePtr, node.nameLen);
          unsafe { if (lp != 0) (lp as LocalInfo).initialized = 0; }
          if (isStructId(ty)) {
            let stp = this.findStructById(ty - TY_STRUCT_BASE);
            unsafe { if (stp != 0 && (stp as StructInfo).isValue != 0) {
              node.intVal = (stp as StructInfo).size;
            } }
          }
        }
        node.resolvedIdx = idx;
        node.resolvedType = this.unwrapPhysicalType(ty);
        return;
      }
      case NodeKind.Return: {
        let lNode = node.left;
        if (lNode != null) {
          let rt = this.checkExpr(lNode);
          if (rt != TY_ERROR) {
            if (this.inferRet) {
              if (this.inferredRetType == TY_VOID || this.inferredRetType == TY_NEVER) {
                this.inferredRetType = rt;
              } else if (this.inferredRetType != TY_ERROR && !this.isCompatibleWithExpr(this.inferredRetType, rt, lNode)) {
                checkErrorCode(lNode, CheckError.ReturnMismatch, this.inferredRetType, rt);
              }
            } else if (this.curRetType == TY_VOID) {
              checkErrorCode(node, CheckError.VoidReturn, 0, rt);
            } else if (this.curRetType != TY_ERROR && !this.isCompatibleWithExpr(this.curRetType, rt, lNode)) {
              checkErrorCode(lNode, CheckError.ReturnMismatch, this.curRetType, rt);
            } else {
              let uRet = this.unwrapNewtype(this.curRetType);
              if ((uRet == TY_I64 || uRet == TY_U64 || isInt128Type(uRet)) && lNode.kind == NodeKind.Int) {
                lNode.resolvedType = this.unwrapPhysicalType(uRet);
              } else if ((uRet == TY_F32 || isHalfFloatType(uRet)) && isFloatLiteralExpr(lNode)) {
                coerceFloatLiteralToType(lNode, uRet);
              }
              node.left = this.checkRefinementValue(this.curRetType, rt, lNode, true);
            }
          }
        } else if (!this.inferRet && this.curRetType != TY_VOID && this.curRetType != TY_ERROR) {
          checkErrorCode(node, CheckError.MissingReturn, this.curRetType, 0);
        }
        return;
      }
      case NodeKind.If: {
        this.checkIfStmt(node);
        return;
      }
      case NodeKind.While: {
        let loopMark = scratchMark();
        unsafe { let consSnapCountBox = scratchAlloc(4) as i32*;
        consSnapCountBox[0] = 0;
        let consSnapPtrs = this.snapshotUnconsumedLocals(consSnapCountBox) if node.op == 0 else (0 as usize*);
        let condNode = node.left;
        let condTy = this.unwrapNewtype(this.checkExpr(condNode));
        if (condNode != null && condTy != TY_ERROR && (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy))) {
          checkErrorCode(condNode, CheckError.TypeMismatch, TY_BOOL, condTy);
        } else if (gWarnStrict && condNode != null && condTy != TY_ERROR && condTy != TY_BOOL) {
          diagWarnAtFileId(condNode.fileId, condNode.line, condNode.col, "condition should have type 'bool'");
        }
        node.resolvedIdx = this.addLocal("__lsp" as usize, 5, TY_I32, this.curBlock);
        this.scopeDepth += 1;
        this.pushNarrowedFromCond(condNode, 1);
        this.loopDepth += 1;
        pushLoopLabel(node.extPtr, node.extLen);
        this.checkStmt(node.right);
        popLoopLabel();
        this.loopDepth -= 1;
        this.popScopeLocals(this.scopeDepth);
        this.scopeDepth -= 1;
        if (consSnapCountBox[0] > 0 && !(stmtAlwaysReturns(node.right) || stmtAlwaysBreaksOrReturns(node.right))) {
          this.checkLoopConsumedLocals(node, consSnapPtrs, consSnapCountBox[0]);
        } }
        scratchReset(loopMark);
        return;
      }
      case NodeKind.For: {
        this.scopeDepth += 1;
        if (node.extra != null) this.checkStmt(node.extra);
        let loopMark = scratchMark();
        unsafe { let consSnapCountBox = scratchAlloc(4) as i32*;
        let consSnapPtrs = this.snapshotUnconsumedLocals(consSnapCountBox);
        let condNode = node.left;
        if (condNode != null) {
          let condTy = this.unwrapNewtype(this.checkExpr(condNode));
          if (condTy != TY_ERROR && (condTy == TY_VOID || condTy == TY_STR || isStructId(condTy))) {
            checkErrorCode(condNode, CheckError.TypeMismatch, TY_BOOL, condTy);
          } else if (gWarnStrict && condNode != null && condTy != TY_ERROR && condTy != TY_BOOL) {
            diagWarnAtFileId(condNode.fileId, condNode.line, condNode.col, "condition should have type 'bool'");
          }
        }
        node.resolvedIdx = this.addLocal("__lsp" as usize, 5, TY_I32, this.curBlock);
        this.loopDepth += 1;
        pushLoopLabel(node.extPtr, node.extLen);
        if (node.firstChild != null) {
          this.scopeDepth += 1;
          this.pushNarrowedFromCond(condNode, 1);
          this.checkStmt(node.firstChild);
          this.popScopeLocals(this.scopeDepth);
          this.scopeDepth -= 1;
        }
        if (node.right != null) this.checkExpr(node.right);
        popLoopLabel();
        this.loopDepth -= 1;
        if (consSnapCountBox[0] > 0 && !(stmtAlwaysReturns(node.firstChild) || stmtAlwaysBreaksOrReturns(node.firstChild))) {
          this.checkLoopConsumedLocals(node, consSnapPtrs, consSnapCountBox[0]);
        } }
        scratchReset(loopMark);
        if (gWarnStrict && !this.writeEmitMeta) {
          let curPc = this.firstLocal;
          while (curPc != 0) {
            unsafe { let lPc = (curPc as LocalInfo);
            if (lPc.depth < this.scopeDepth) break;
            if (lPc.isUserLet != 0 && lPc.isConst == 0 && lPc.isMutated == 0) {
              diagWarnAtFileId(lPc.defFileId, lPc.defLine, lPc.defCol, "prefer 'const' for local variable that is never reassigned");
            }
            curPc = lPc.next; }
          }
        }
        this.popScopeLocals(this.scopeDepth);
        this.scopeDepth -= 1;
        return;
      }
      case NodeKind.ExprStmt: {
        if (node.left != null) this.checkExpr(node.left);
        return;
      }
      case NodeKind.Break:
      case NodeKind.Continue: {
        if (this.loopDepth <= 0) {
          if (node.nameLen > 0) checkErrorCode(node, CheckError.UnknownLabel, 0, 0);
          else checkError(node);
          return;
        }
        if (node.nameLen > 0 && !hasActiveLoopLabel(node.namePtr, node.nameLen)) {
          checkErrorCode(node, CheckError.UnknownLabel, 0, 0);
        }
        return;
      }
      case NodeKind.Defer: {
        if (node.left != null) this.checkStmt(node.left);
        return;
      }
      case NodeKind.InlineAsm: {
        if (!isInUnsafeScope() && !isUnsafeExemptFile(node.fileId)) {
          diagErrorAtFileId(node.fileId, node.line, node.col, "inline assembly requires an 'unsafe' block");
        }
        let ao = node.firstChild;
        while (ao != null) {
          if (ao.kind == NodeKind.AsmOperand) {
            if (ao.left != null) this.checkExpr(ao.left);
            if (ao.right != null) {
              let rn = ao.right;
              this.checkExpr(rn);
              if (rn.kind == NodeKind.Ident) {
                let lp = this.findLocal(rn.namePtr, rn.nameLen);
                if (lp != 0) {
                  unsafe {
                    let l = lp as LocalInfo;
                    l.isMutated = 1;
                    l.initialized = 1;
                  }
                }
              }
            }
          }
          ao = ao.next;
        }
        return;
      }
      case NodeKind.Label: {
        this.curBlock = node.resolvedIdx;
        return;
      }
      case NodeKind.Jump: {
        let tPtr = this.findLabelInfo(node.namePtr, node.nameLen);
        if (tPtr == 0) {
          checkErrorCode(node, CheckError.UnknownLabel, 0, 0);
          return;
        }
        unsafe { let tInfo = (tPtr as LabelInfo);
        node.resolvedIdx = tInfo.id;
        let tNode = tInfo.nodePtr;
        node.extra = tNode;
        // Check block-argument types & arity
        let argNode = node.firstChild;
        let paramNode = tNode?.firstChild;
        while (argNode != null && paramNode != null) {
          let aTy = this.checkExpr(argNode);
          let paramLocPtr = this.findLocalByIdx(paramNode.resolvedIdx);
          let pTy = (paramLocPtr as LocalInfo).typeId if paramLocPtr != 0 else paramNode.resolvedType;
          if (aTy != TY_ERROR && pTy != TY_ERROR && !this.isCompatibleType(pTy, aTy)) checkErrorCode(argNode, CheckError.ArgTypeMismatch, pTy, aTy);
          argNode = argNode.next;
          paramNode = paramNode.next;
        }
        if (argNode != null || paramNode != null) checkErrorCode(node, CheckError.BranchArity, 0, 0); }

        if (node.left != null) {
          this.checkExpr(node.left);
          let ePtr = this.findLabelInfo(node.extPtr, node.extLen);
          if (ePtr == 0) {
            checkErrorCode(node, CheckError.UnknownLabel, 0, 0);
            return;
          }
          unsafe { let eInfo = (ePtr as LabelInfo);
          node.intVal = eInfo.id;
          let eNode = eInfo.nodePtr;
          node.typeNode = eNode;
          let rNode = node.right;
          let eArgNode = rNode?.firstChild;
          let eParamNode = eNode?.firstChild;
          while (eArgNode != null && eParamNode != null) {
            let eaTy = this.checkExpr(eArgNode);
            let eParamLocPtr = this.findLocalByIdx(eParamNode.resolvedIdx);
            let epTy = (eParamLocPtr as LocalInfo).typeId if eParamLocPtr != 0 else eParamNode.resolvedType;
            if (eaTy != TY_ERROR && epTy != TY_ERROR && !this.isCompatibleType(epTy, eaTy)) checkErrorCode(eArgNode, CheckError.ArgTypeMismatch, epTy, eaTy);
            eArgNode = eArgNode.next;
            eParamNode = eParamNode.next;
          }
          if (eArgNode != null || eParamNode != null) checkErrorCode(node, CheckError.BranchArity, 0, 0); }
        }
        return;
      }
      default: return;
    }
  }
}

function resolveDeclIsManaged(decl: AstNode): i32 {
  // Under Rung 6 (`MEMORY_MODE_GC` / native GC / WasmGC), user `class` declarations are GC-managed;
  // stdlib linear-memory allocator internals (`fileId > 1`) stay linear-memory.
  let defaultManaged = getMemoryMode() == MEMORY_MODE_GC && decl.kind == NodeKind.Class;
  if (defaultManaged && (getWasmGcNative() || getNativeGcTarget()) && decl.fileId > 1) defaultManaged = false;
  let res = 1 if defaultManaged else 0;
  if ((decl.intVal & 2) != 0) res = 1;
  else if ((decl.intVal & 4) != 0) res = 0;
  return res;
}

function resolveDeclIsValue(decl: AstNode): i32 {
  if (decl.kind != NodeKind.Struct) return 0;
  if ((decl.op & DECL_FLAG_UNION_OVERLAY) != 0) return 0;
  return 1;
}

function resolveDeclIsMmio(decl: AstNode): i32 {
  let an = decl.extra;
  while (an != null) {
    if (bytesSliceEqual(an.namePtr, an.nameLen, "mmio" as usize, 4)) {
      return 1;
    }
    an = an.next;
  }
  return 0;
}

function isPowerOfTwo(v: i32): bool {
  return v > 0 && (v & (v - 1)) == 0;
}

function resolveDeclIsPacked(decl: AstNode): i32 {
  if ((decl.intVal & 1) != 0) return 1;
  let an = decl.extra;
  while (an != null) {
    if (bytesSliceEqual(an.namePtr, an.nameLen, "packed" as usize, 6)) {
      return 1;
    }
    if (bytesSliceEqual(an.namePtr, an.nameLen, "repr" as usize, 4)) {
      let arg = an.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Ident && bytesSliceEqual(arg.namePtr, arg.nameLen, "packed" as usize, 6)) {
          return 1;
        }
        arg = arg.next;
      }
    }
    an = an.next;
  }
  return 0;
}

function resolveDeclExplicitAlign(decl: AstNode): i32 {
  let raw = (decl.intVal >> 8) & 255;
  let res = 0;
  if (raw != 0) {
    if (isPowerOfTwo(raw)) res = raw;
    else checkErrorCode(decl, CheckError.InvalidAlign, 0, 0);
  }
  let an = decl.extra;
  while (an != null) {
    if (bytesSliceEqual(an.namePtr, an.nameLen, "align" as usize, 5)) {
      if (isPowerOfTwo(an.intVal)) {
        if (an.intVal > res) res = an.intVal;
      } else {
        checkErrorCode(an, CheckError.InvalidAlign, 0, 0);
      }
    } else if (bytesSliceEqual(an.namePtr, an.nameLen, "repr" as usize, 4)) {
      let arg = an.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Call) {
          let cal = arg.left;
          let a0 = arg.firstChild;
          if (
            cal != null &&
            cal.kind == NodeKind.Ident &&
            bytesSliceEqual(cal.namePtr, cal.nameLen, "align" as usize, 5)
          ) {
            if (a0 != null && a0.kind == NodeKind.Int && isPowerOfTwo(a0.intVal)) {
              if (a0.intVal > res) res = a0.intVal;
            } else {
              checkErrorCode(a0 ?? arg, CheckError.InvalidAlign, 0, 0);
            }
          }
        }
        arg = arg.next;
      }
    }
    an = an.next;
  }
  return res;
}

function stmtHasBreak(stmt: AstNode?): bool {
  if (stmt == null) return false;
  let node = stmt;
  switch (node.kind) {
    case NodeKind.Break: return true;
    case NodeKind.While:
    case NodeKind.For: return false;
    case NodeKind.Block: {
      let cur = node.firstChild;
      while (cur != null) {
        if (stmtHasBreak(cur)) return true;
        cur = cur.next;
      }
      return false;
    }
    case NodeKind.If: return stmtHasBreak(node.right) || stmtHasBreak(node.extra);
    case NodeKind.Defer: return stmtHasBreak(node.left);
    default: return false;
  }
}

function stmtHasNonErrorBreak(stmt: AstNode?): bool {
  if (stmt == null) return false;
  let node = stmt;
  switch (node.kind) {
    case NodeKind.Break: return node.op == 0;
    case NodeKind.While:
    case NodeKind.For: return false;
    case NodeKind.Block: {
      let cur = node.firstChild;
      while (cur != null) {
        if (stmtHasNonErrorBreak(cur)) return true;
        cur = cur.next;
      }
      return false;
    }
    case NodeKind.If: return stmtHasNonErrorBreak(node.right) || stmtHasNonErrorBreak(node.extra);
    case NodeKind.Defer: return stmtHasNonErrorBreak(node.left);
    default: return false;
  }
}

function stmtAlwaysReturnsImpl(stmt: AstNode?, allowErrBreak: bool): bool {
  if (stmt == null) return false;
  let node = stmt;
  let k = node.kind;
  if (k == NodeKind.Return || k == NodeKind.Throw) return true;
  if (allowErrBreak && k == NodeKind.Break && node.op == 1) return true;
  if (k == NodeKind.Block) {
    let cur = node.firstChild;
    while (cur != null) {
      if (stmtAlwaysReturnsImpl(cur, allowErrBreak)) return true;
      // Lowered `try { body } catch (e) { handler }`: synthetic `while (true)` (`op == 1`)
      // immediately followed by `if (__try_caughtN) { handler }`.
      if (cur.kind == NodeKind.While && cur.op == 1) {
        let wb = cur.right;
        let tryBody = wb?.firstChild;
        if (tryBody != null && !stmtHasNonErrorBreak(tryBody)) {
          if (!stmtHasBreak(tryBody) && stmtAlwaysReturnsImpl(tryBody, false)) {
            return true;
          }
          let nxt = cur.next;
          if (
            stmtAlwaysReturnsImpl(tryBody, true) &&
            nxt != null &&
            nxt.kind == NodeKind.If &&
            nxt.right != null &&
            stmtAlwaysReturnsImpl(nxt.right, allowErrBreak)
          ) {
            return true;
          }
        }
      }
      cur = cur.next;
    }
    return false;
  }
  if (k == NodeKind.If) {
    if (node.right != null && node.extra != null) {
      return stmtAlwaysReturnsImpl(node.right, allowErrBreak) && stmtAlwaysReturnsImpl(node.extra, allowErrBreak);
    }
    return false;
  }
  if (k == NodeKind.While) {
    if (node.op == 1) return stmtAlwaysReturnsImpl(node.right, allowErrBreak);
    let cond = node.left;
    if (cond != null) {
      if ((cond.kind == NodeKind.Bool && cond.intVal != 0) || (cond.kind == NodeKind.Int && (cond.intVal != 0 || cond.intVal64 != (0 as i64)))) {
        if (!stmtHasBreak(node.right) || stmtAlwaysReturnsImpl(node.right, allowErrBreak)) return true;
      }
    }
    return false;
  }
  if (k == NodeKind.For) {
    if (node.left == null && !stmtHasBreak(node.firstChild)) return true;
    return false;
  }
  if (k == NodeKind.Let) {
    let initNode = node.right;
    if (initNode != null && initNode.resolvedType == TY_NEVER) return true;
    return false;
  }
  let e = node.left;
  if (k == NodeKind.ExprStmt && e != null) {
    if (e.resolvedType == TY_NEVER) return true;
    let cal = e.left;
    if (e.kind == NodeKind.Call && cal != null) {
      if (cal.kind == NodeKind.Ident) {
        if (
          bytesSliceEqual(cal.namePtr, cal.nameLen, "host_exit" as usize, 9) ||
          bytesSliceEqual(cal.namePtr, cal.nameLen, "exit" as usize, 4) ||
          bytesSliceEqual(cal.namePtr, cal.nameLen, "trap" as usize, 4) ||
          bytesSliceEqual(cal.namePtr, cal.nameLen, "unreachable" as usize, 11) ||
          bytesSliceEqual(cal.namePtr, cal.nameLen, "panic" as usize, 5)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function stmtAlwaysReturns(stmt: AstNode?): bool {
  return stmtAlwaysReturnsImpl(stmt, false);
}

function stmtAlwaysExitsLoop(stmt: AstNode?): bool {
  if (stmt == null) return false;
  let node = stmt;
  switch (node.kind) {
    case NodeKind.Break:
    case NodeKind.Continue:
    case NodeKind.Return:
    case NodeKind.Throw: return true;
    case NodeKind.Block: {
      let cur = node.firstChild;
      while (cur != null) {
        if (stmtAlwaysExitsLoop(cur)) return true;
        cur = cur.next;
      }
      return false;
    }
    case NodeKind.If: {
      if (node.right != null && node.extra != null) {
        return stmtAlwaysExitsLoop(node.right) && stmtAlwaysExitsLoop(node.extra);
      }
      return false;
    }
    case NodeKind.Let: {
      let initNode = node.right;
      return initNode != null && initNode.resolvedType == TY_NEVER;
    }
    case NodeKind.ExprStmt: {
      let e = node.left;
      return e != null && e.resolvedType == TY_NEVER;
    }
    default: return false;
  }
}

function stmtHasContinue(stmt: AstNode?): bool {
  if (stmt == null) return false;
  let node = stmt;
  switch (node.kind) {
    case NodeKind.Continue: return true;
    case NodeKind.While:
    case NodeKind.For: return false;
    case NodeKind.Block: {
      let cur = node.firstChild;
      while (cur != null) {
        if (stmtHasContinue(cur)) return true;
        cur = cur.next;
      }
      return false;
    }
    case NodeKind.If: return stmtHasContinue(node.right) || stmtHasContinue(node.extra);
    case NodeKind.Defer: return stmtHasContinue(node.left);
    default: return false;
  }
}

function stmtAlwaysBreaksOrReturns(stmt: AstNode?): bool {
  if (stmt == null) return false;
  let node = stmt;
  switch (node.kind) {
    case NodeKind.Break:
    case NodeKind.Return:
    case NodeKind.Throw: return true;
    case NodeKind.Continue: return false;
    case NodeKind.Block: {
      let cur = node.firstChild;
      while (cur != null) {
        if (stmtAlwaysBreaksOrReturns(cur)) return true;
        if (stmtHasContinue(cur)) return false;
        cur = cur.next;
      }
      return false;
    }
    case NodeKind.If: {
      if (node.right != null && node.extra != null) {
        return stmtAlwaysBreaksOrReturns(node.right) && stmtAlwaysBreaksOrReturns(node.extra);
      }
      return false;
    }
    case NodeKind.Let: {
      let initNode = node.right;
      return initNode != null && initNode.resolvedType == TY_NEVER;
    }
    case NodeKind.ExprStmt: {
      let e = node.left;
      return e != null && e.resolvedType == TY_NEVER;
    }
    default: return false;
  }
}

function isAllowedEntityBlock(prog: AstNode, decl: AstNode, blkNamePtr: usize, blkNameLen: i32): bool {
  let hasExplicit = false;
  if (decl.extPtr != 0 && decl.extLen > 0) {
    let mn = prog.firstChild;
    while (mn != null) {
      if (mn.kind == NodeKind.Metaclass && mn.nameLen == decl.extLen && bytesSliceEqual(mn.namePtr, mn.nameLen, decl.extPtr, decl.extLen)) {
        let mcn = mn.firstChild;
        while (mcn != null) {
          if (mcn.kind == NodeKind.Prop && mcn.op == 9) {
            hasExplicit = true;
            let bn = mcn.firstChild;
            while (bn != null) {
              if (bn.nameLen == blkNameLen && bytesSliceEqual(bn.namePtr, bn.nameLen, blkNamePtr, blkNameLen)) return true;
              bn = bn.next;
            }
          }
          mcn = mcn.next;
        }
      }
      mn = mn.next;
    }
  }
  if (hasExplicit) return false;
  if (!(decl.extLen == 6 && bytesSliceEqual(decl.extPtr, 6, "entity" as usize, 6))) return true;
  if (blkNameLen == 8 && bytesSliceEqual(blkNamePtr, 8, "equation" as usize, 8)) return true;
  if (blkNameLen == 10 && bytesSliceEqual(blkNamePtr, 10, "constraint" as usize, 10)) return true;
  if (blkNameLen == 8 && bytesSliceEqual(blkNamePtr, 8, "minimize" as usize, 8)) return true;
  if (blkNameLen == 8 && bytesSliceEqual(blkNamePtr, 8, "maximize" as usize, 8)) return true;
  if (blkNameLen == 7 && bytesSliceEqual(blkNamePtr, 7, "require" as usize, 7)) return true;
  if (blkNameLen == 7 && bytesSliceEqual(blkNamePtr, 7, "process" as usize, 7)) return true;
  if (blkNameLen == 4 && bytesSliceEqual(blkNamePtr, 4, "rule" as usize, 4)) return true;
  if (blkNameLen == 5 && bytesSliceEqual(blkNamePtr, 5, "rules" as usize, 5)) return true;
  if (blkNameLen == 5 && bytesSliceEqual(blkNamePtr, 5, "table" as usize, 5)) return true;
  if (blkNameLen == 4 && bytesSliceEqual(blkNamePtr, 4, "when" as usize, 4)) return true;
  return false;
}

function hasReceiverParam(fnDecl: AstNode?): bool {
  if (fnDecl == null) return false;
  let p = fnDecl.firstChild;
  if (p == null) return false;
  return (p.nameLen == 4 && bytesSliceEqual(p.namePtr, 4, "this" as usize, 4)) ||
    (p.nameLen == 4 && bytesSliceEqual(p.namePtr, 4, "self" as usize, 4));
}

function isOverrideParamMatch(ctx: CheckContext, curTy: i32, baseTy: i32): bool {
  if (curTy == baseTy || curTy == TY_ERROR || baseTy == TY_ERROR) return true;
  if (isNullableType(curTy)) {
    let uCur = unwrapNullable(curTy);
    let uBase = unwrapNullable(baseTy);
    if (isOverrideParamMatch(ctx, uCur, uBase)) return true;
    if (!isNullableType(baseTy) && uCur == baseTy) return true;
  }
  if (isStructId(curTy) && isStructId(baseTy)) {
    return ctx.isSubclassOf(baseTy - TY_STRUCT_BASE, curTy - TY_STRUCT_BASE);
  }
  return false;
}

function isOverrideReturnMatch(ctx: CheckContext, curRet: i32, baseRet: i32): bool {
  if (curRet == baseRet || curRet == TY_ERROR || baseRet == TY_ERROR) return true;
  if (baseRet == TY_VOID || curRet == TY_VOID) return false;
  if (isNullableType(baseRet)) {
    let uBase = unwrapNullable(baseRet);
    let uCur = unwrapNullable(curRet);
    return isOverrideReturnMatch(ctx, uCur, uBase);
  }
  if (isNullableType(curRet)) return false;
  if (isStructId(curRet) && isStructId(baseRet)) {
    return ctx.isSubclassOf(curRet - TY_STRUCT_BASE, baseRet - TY_STRUCT_BASE);
  }
  return false;
}

function isUnionStructInfo(st: StructInfo): bool {
  return st.nameLen > 9 && bytesSliceEqual(st.namePtr, 9, "__Union__" as usize, 9);
}

function isUnionMetaField(f: FieldInfo): bool {
  if (f.nameLen == 3 && bytesSliceEqual(f.namePtr, 3, "tag" as usize, 3)) return true;
  if (f.nameLen == 4 && bytesSliceEqual(f.namePtr, 4, "_pad" as usize, 4)) return true;
  if (f.nameLen == 8 && bytesSliceEqual(f.namePtr, 8, "_payload" as usize, 8)) return true;
  return false;
}

function isCompactUnionStruct(st: StructInfo): bool {
  let fp = st.firstField;
  while (fp != 0) {
    unsafe { let f = fp as FieldInfo;
    if (f.nameLen == 8 && bytesSliceEqual(f.namePtr, 8, "_payload" as usize, 8)) return true;
    fp = f.next; }
  }
  return false;
}

function findUnionOverlayStruct(ctx: CheckContext, unionSt: StructInfo, tag: i32): usize {
  let b = new ByteBuffer(unionSt.nameLen + 16);
  unsafe { b.writeBytes(unionSt.namePtr as u8*, unionSt.nameLen as isize); }
  b.writeString("__v" as u8*);
  b.writeDecimalI32(tag);
  let name = b.toView();
  return ctx.findStruct(name.data as usize, name.len as i32);
}

function unionStructContainsErr(ctx: CheckContext, unionSt: StructInfo, errTy: i32): bool {
  if (isCompactUnionStruct(unionSt)) {
    let tag = 0;
    while (tag < 256) {
      let ovPtr = findUnionOverlayStruct(ctx, unionSt, tag);
      if (ovPtr == 0) break;
      unsafe { let ov = ovPtr as StructInfo;
      let fp = ov.firstField;
      while (fp != 0) {
        let f = fp as FieldInfo;
        if (!isUnionMetaField(f)) {
          let mTy = f.nominalTypeId;
          if (errTy == mTy || isOverrideReturnMatch(ctx, errTy, mTy)) return true;
        }
        fp = f.next;
      } }
      tag += 1;
    }
    return false;
  }
  let fp = unionSt.firstField;
  while (fp != 0) {
    unsafe { let f = fp as FieldInfo;
    if (!isUnionMetaField(f)) {
      let mTy = f.nominalTypeId;
      if (errTy == mTy || isOverrideReturnMatch(ctx, errTy, mTy)) return true;
    }
    fp = f.next; }
  }
  return false;
}

function isOverrideThrowsMatch(ctx: CheckContext, curErrTy: i32, baseErrTy: i32): bool {
  if (curErrTy == baseErrTy || isOverrideReturnMatch(ctx, curErrTy, baseErrTy)) return true;
  if (!isStructId(baseErrTy)) return false;
  let baseStPtr = ctx.findStructById(baseErrTy - TY_STRUCT_BASE);
  if (baseStPtr == 0) return false;
  unsafe { let baseSt = baseStPtr as StructInfo;
  if (!isUnionStructInfo(baseSt)) return false;
  if (isStructId(curErrTy)) {
    let curStPtr = ctx.findStructById(curErrTy - TY_STRUCT_BASE);
    if (curStPtr != 0) {
      let curSt = curStPtr as StructInfo;
      if (isUnionStructInfo(curSt)) {
        let sawMember = false;
        if (isCompactUnionStruct(curSt)) {
          let tag = 0;
          while (tag < 256) {
            let ovPtr = findUnionOverlayStruct(ctx, curSt, tag);
            if (ovPtr == 0) break;
            let ov = ovPtr as StructInfo;
            let fp = ov.firstField;
            while (fp != 0) {
              let f = fp as FieldInfo;
              if (!isUnionMetaField(f)) {
                sawMember = true;
                if (!unionStructContainsErr(ctx, baseSt, f.nominalTypeId)) return false;
              }
              fp = f.next;
            }
            tag += 1;
          }
          return sawMember;
        }
        let fp = curSt.firstField;
        while (fp != 0) {
          let f = fp as FieldInfo;
          if (!isUnionMetaField(f)) {
            sawMember = true;
            if (!unionStructContainsErr(ctx, baseSt, f.nominalTypeId)) return false;
          }
          fp = f.next;
        }
        return sawMember;
      }
    }
  }
  return unionStructContainsErr(ctx, baseSt, curErrTy); }
}

function countNonReceiverParams(fnDecl: AstNode): i32 {
  let count = 0;
  let p = fnDecl.firstChild;
  let first = true;
  while (p != null) {
    let isRecv =
      first &&
      ((p.nameLen == 4 && bytesSliceEqual(p.namePtr, 4, "this" as usize, 4)) ||
        (p.nameLen == 4 && bytesSliceEqual(p.namePtr, 4, "self" as usize, 4)));
    first = false;
    if (!isRecv) count += 1;
    p = p.next;
  }
  return count;
}

class AssignedField {
  namePtr: usize;
  nameLen: i32;
  next: AssignedField?;
}

function hasAssignedField(head: AssignedField?, namePtr: usize, nameLen: i32): bool {
  let cur = head;
  while (cur != null) {
    if (cur.nameLen == nameLen && bytesSliceEqual(cur.namePtr, nameLen as usize, namePtr, nameLen as usize)) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function addAssignedField(head: AssignedField?, namePtr: usize, nameLen: i32): AssignedField? {
  if (hasAssignedField(head, namePtr, nameLen)) return head;
  return AssignedField { namePtr: namePtr, nameLen: nameLen, next: head };
}

function isIdentThis(n: AstNode?): bool {
  return n != null && n.kind == NodeKind.Ident && n.nameLen == 4 && bytesSliceEqual(n.namePtr, 4, "this" as usize, 4);
}

function exprEscapesThis(n: AstNode?, depth: i32): bool {
  if (n == null || depth > 64) return false;
  let k = n.kind;
  if (k == NodeKind.Call) {
    let cal = n.left;
    if (cal != null && cal.kind == NodeKind.Member && isIdentThis(cal.left)) return true;
    let a = n.firstChild;
    while (a != null) {
      if (isIdentThis(a)) return true;
      if (exprEscapesThis(a, depth + 1)) return true;
      a = a.next;
    }
    if (cal != null && cal.kind != NodeKind.Ident) {
      if (exprEscapesThis(cal, depth + 1)) return true;
    }
    return false;
  }
  if (exprEscapesThis(n.left, depth + 1)) return true;
  if (exprEscapesThis(n.right, depth + 1)) return true;
  if (exprEscapesThis(n.extra, depth + 1)) return true;
  let ch = n.firstChild;
  while (ch != null) {
    if (exprEscapesThis(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function collectCtorAssigned(stmt: AstNode?, head: AssignedField?, escapesBox: i32*, depth: i32): AssignedField? {
  if (stmt == null || depth > 64) return head;
  let out = head;
  switch (stmt.kind) {
    case NodeKind.Block: {
      let c = stmt.firstChild;
      while (c != null) {
        out = collectCtorAssigned(c, out, escapesBox, depth + 1);
        c = c.next;
      }
      return out;
    }
    case NodeKind.ExprStmt: {
      let e = stmt.left;
      if (e != null) {
        if (e.kind == NodeKind.Assign) {
          let lhs = e.left;
          if (lhs != null && lhs.kind == NodeKind.Member && isIdentThis(lhs.left)) {
            unsafe { if (exprEscapesThis(e.right, 0)) escapesBox[0] = 1; }
            out = addAssignedField(out, lhs.namePtr, lhs.nameLen);
            return out;
          }
        }
        unsafe { if (exprEscapesThis(e, 0)) escapesBox[0] = 1; }
      }
      return out;
    }
    case NodeKind.Let: {
      unsafe { if (stmt.right != null && exprEscapesThis(stmt.right, 0)) escapesBox[0] = 1; }
      return out;
    }
    case NodeKind.If: {
      unsafe { if (stmt.left != null && exprEscapesThis(stmt.left, 0)) escapesBox[0] = 1; }
      let thenReturns = stmtAlwaysReturns(stmt.right) || stmtAlwaysExitsLoop(stmt.right);
      let elseNode = stmt.extra;
      let elseReturns = elseNode != null && (stmtAlwaysReturns(elseNode) || stmtAlwaysExitsLoop(elseNode));
      if (elseNode == null) {
        unsafe { if (exprEscapesThis(stmt.right, 0)) escapesBox[0] = 1; }
        return out;
      }
      let thenOut = collectCtorAssigned(stmt.right, out, escapesBox, depth + 1);
      let elseOut = collectCtorAssigned(elseNode, out, escapesBox, depth + 1);
      if (!thenReturns && elseReturns) return thenOut;
      if (thenReturns && !elseReturns) return elseOut;
      if (thenReturns && elseReturns) return out;
      // Both fall through: keep fields assigned in both branches.
      let merged = out;
      let cur = thenOut;
      while (cur != null) {
        if (hasAssignedField(elseOut, cur.namePtr, cur.nameLen)) {
          merged = addAssignedField(merged, cur.namePtr, cur.nameLen);
        }
        cur = cur.next;
      }
      return merged;
    }
    case NodeKind.While:
    case NodeKind.For: {
      unsafe { if (exprEscapesThis(stmt, 0)) escapesBox[0] = 1; }
      return out;
    }
    case NodeKind.Return: {
      unsafe { if (stmt.left != null && exprEscapesThis(stmt.left, 0)) escapesBox[0] = 1; }
      return out;
    }
    default: return out;
  }
}

function fieldHasDefaultInit(ctx: CheckContext, stPtr: usize, namePtr: usize, nameLen: i32): bool {
  let curStPtr = stPtr;
  let steps = 0;
  while (curStPtr != 0 && steps < 32) {
    unsafe { let st = (curStPtr as StructInfo);
    let sn = st.nodePtr;
    if (sn != null) {
      let fNode = sn.firstChild;
      while (fNode != null) {
        if ((fNode.kind == NodeKind.Field || fNode.kind == NodeKind.Prop) && fNode.nameLen == nameLen && bytesSliceEqual(fNode.namePtr, nameLen as usize, namePtr, nameLen as usize)) {
          return fNode.right != null;
        }
        fNode = fNode.next;
      }
    }
    if (st.baseStructId < 0) break;
    curStPtr = ctx.findStructById(st.baseStructId); }
    steps += 1;
  }
  return false;
}

function checkConstructorDefiniteInit(ctx: CheckContext, decl: AstNode, ownStPtr: usize): void {
  unsafe { let ownSt = (ownStPtr as StructInfo);
  if (ownSt.nameLen >= 2 && (ownSt.namePtr as u8*)[0] == ('_' as u8) && (ownSt.namePtr as u8*)[1] == ('_' as u8)) {
    return;
  }
  let escMark = scratchMark();
  let escapesBox = scratchAlloc(4) as i32*;
  escapesBox[0] = 0;
  let assigned = collectCtorAssigned(decl.right, null, escapesBox, 0);
  if (escapesBox[0] != 0) {
    scratchReset(escMark);
    return;
  }
  scratchReset(escMark);
  let fPtr = ownSt.firstField;
  while (fPtr != 0) {
    let f = (fPtr as FieldInfo);
    let fNom = f.nominalTypeId if f.nominalTypeId != 0 else f.typeId;
    let uF = ctx.unwrapNewtype(fNom);
    let reqInit = false;
    if (!isNullableType(fNom) && !isNullableType(uF)) {
      if (uF == TY_STR || isFnType(uF)) {
        reqInit = true;
      } else if (isStructId(uF)) {
        let fstPtr = ctx.findStructById(uF - TY_STRUCT_BASE);
        if (fstPtr != 0 && (fstPtr as StructInfo).isValue == 0) {
          reqInit = true;
        }
      }
    }
    if (reqInit && !fieldHasDefaultInit(ctx, ownStPtr, f.namePtr, f.nameLen) && !hasAssignedField(assigned, f.namePtr, f.nameLen)) {
      let msg = new ByteBuffer(96);
      msg.writeString("non-nullable field '" as u8*);
      msg.writeBytes(f.namePtr as u8*, f.nameLen as isize);
      msg.writeString("' is not initialized in constructor" as u8*);
      diagErrorAtFileId(decl.fileId, decl.line, decl.col, msg.toView());
    }
    fPtr = f.next;
  } }
}

export function checkProgram(prog: AstNode): CheckContext {
  return checkProgramInternal(prog, 0, 0, true);
}

export function checkProgramPreOpt(prog: AstNode): CheckContext {
  return checkProgramInternal(prog, 0, 0, false);
}

export function checkProgramWithSkip(prog: AstNode, skipMaskPtr: usize, skipMaskLen: i32): CheckContext {
  return checkProgramInternal(prog, skipMaskPtr, skipMaskLen, true);
}

function checkProgramInternal(prog: AstNode, skipMaskPtr: usize, skipMaskLen: i32, writeEmitMeta: bool): CheckContext {
  diagReset();
  resetUnsafeExemptCache();
  setAccumulateErrors(1);
  let ctx = new CheckContext();
  ctx.writeEmitMeta = writeEmitMeta;
  setCheckDiagContext(ctx);

  // Pass 1a: Register newtypes, structs, classes, entities, and metaclasses
  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Newtype) {
      let ntPtr = alloc(sizeof(NewtypeInfo));
      unsafe { let nt = (ntPtr as NewtypeInfo);
      nt.id = ctx.newtypeCount;
      ctx.newtypeCount += 1;
      nt.namePtr = decl.namePtr;
      nt.nameLen = decl.nameLen;
      nt.typeNode = decl.typeNode;
      nt.predicate = decl.right;
      nt.unitPtr = decl.extPtr;
      nt.unitLen = decl.extLen;
      nt.isAlias = 1 if decl.intVal == 1 else 0;
      nt.next = ctx.firstNewtype;
      ctx.firstNewtype = ntPtr;
      if (ctx.newtypeBuckets != 0) {
        let nbIdx = fnvHash256(nt.namePtr, nt.nameLen);
        let nBuckets = ctx.newtypeBuckets as usize*;
        nt.hashNext = nBuckets[nbIdx];
        nBuckets[nbIdx] = ntPtr;
      } }
    } else if (decl.kind == NodeKind.Struct || decl.kind == NodeKind.Class || decl.kind == NodeKind.Entity || decl.kind == NodeKind.Metaclass) {
      let stPtr = alloc(sizeof(StructInfo));
      unsafe { let st = (stPtr as StructInfo);
      st.id = ctx.structCount;
      ctx.structCount += 1;
      st.namePtr = decl.namePtr;
      st.nameLen = decl.nameLen;
      st.nodePtr = decl;
      st.isManaged = resolveDeclIsManaged(decl);
      st.gcTypeIdx = -1;
      st.isMmio = resolveDeclIsMmio(decl);
      st.isUnion = 1 if (decl.op & DECL_FLAG_UNTAGGED_UNION) != 0 else 0;
      st.isValue = 1 if st.isUnion != 0 else resolveDeclIsValue(decl);
      st.isPacked = resolveDeclIsPacked(decl);
      st.explicitAlign = resolveDeclExplicitAlign(decl);
      st.align = 4;
      st.baseStructId = -1;
      st.next = ctx.firstStruct;
      ctx.firstStruct = stPtr;
      if (ctx.structBuckets != 0) {
        let sbIdx = fnvHash256(st.namePtr, st.nameLen);
        let sBuckets = ctx.structBuckets as usize*;
        st.hashNext = sBuckets[sbIdx];
        sBuckets[sbIdx] = stPtr;
      }
      decl.resolvedIdx = st.id; }
    }
    decl = decl.next;
  }

  // Pass 1a-ext: Resolve single class inheritance baseStructId (supports forward-declared base classes)
  decl = prog.firstChild;
  while (decl != null) {
    let baseTypeNode = decl.right;
    if (decl.kind == NodeKind.Class && baseTypeNode != null) {
      let stPtr = ctx.findStruct(decl.namePtr, decl.nameLen);
      if (stPtr != 0) {
        let baseStPtr = ctx.findStruct(baseTypeNode.namePtr, baseTypeNode.nameLen);
        if (baseStPtr != 0) {
          unsafe { let baseSt = (baseStPtr as StructInfo);
          if (baseSt.id != (stPtr as StructInfo).id) {
            (stPtr as StructInfo).baseStructId = baseSt.id;
          } }
        } else {
          checkErrorCode(baseTypeNode, CheckError.UnknownType, 0, 0);
        }
      }
    }
    decl = decl.next;
  }

  // Pass 1b: Compute struct/class/entity field offsets & sizes (iterated so nested inline value structs & inheritance converge)
  let layoutChanged = true;
  let layoutPass = 0;
  while (layoutChanged && layoutPass < 16) {
    layoutChanged = false;
    layoutPass += 1;
    decl = prog.firstChild;
    while (decl != null) {
      if (decl.kind == NodeKind.Struct || decl.kind == NodeKind.Class || decl.kind == NodeKind.Entity || decl.kind == NodeKind.Metaclass) {
        let stPtr = ctx.findStruct(decl.namePtr, decl.nameLen);
        unsafe { let st = (stPtr as StructInfo);
        let prevSize = st.size;
        let prevAlign = st.align;
        st.firstField = 0;
        let isPacked = st.isPacked;
        let explicitAlign = st.explicitAlign;
        let offset = 0;
        let maxUnionSize = 0;
        let lastField: usize = 0;
        let maxFieldAlign = 4;
        if (st.baseStructId >= 0) {
          let baseStPtr = ctx.findStructById(st.baseStructId);
          if (baseStPtr != 0) {
            let baseSt = (baseStPtr as StructInfo);
            if (isPacked == 0 && baseSt.align > maxFieldAlign) maxFieldAlign = baseSt.align;
            let bfPtr = baseSt.firstField;
            while (bfPtr != 0) {
              let bf = (bfPtr as FieldInfo);
              let fcPtr = alloc(sizeof(FieldInfo));
              let fc = (fcPtr as FieldInfo);
              fc.namePtr = bf.namePtr;
              fc.nameLen = bf.nameLen;
              fc.typeId = bf.typeId;
              fc.nominalTypeId = bf.nominalTypeId;
              fc.offset = bf.offset;
              fc.size = bf.size;
              fc.isInline = bf.isInline;
              fc.vis = bf.vis;
              fc.ownerStructId = bf.ownerStructId;
              fc.isReadonly = bf.isReadonly;
              if (lastField == 0) st.firstField = fcPtr;
              else (lastField as FieldInfo).next = fcPtr;
              lastField = fcPtr;
              bfPtr = bf.next;
            }
            offset = baseSt.size;
          }
        }
        let fNode = decl.firstChild;
        while (fNode != null) {
          if (fNode.kind == NodeKind.Field || fNode.kind == NodeKind.Prop) {
            let fTy = TY_I32;
            let fr = fNode.right;
            if (fNode.typeNode != null) {
              fTy = ctx.resolveTypeNode(fNode.typeNode);
            } else if (fr != null) {
              let rk = fr.kind;
              if (rk == NodeKind.Float) fTy = TY_F64;
              else if (rk == NodeKind.Bool) fTy = TY_BOOL;
              else if (rk == NodeKind.Str) fTy = TY_USIZE;
            }
            let physFTy = ctx.unwrapPhysicalType(fTy);
            fNode.resolvedType = physFTy;
            let fSize = typeByteSize(ctx.unwrapNewtype(fTy));
            let fAlign = 1 if isPacked != 0 else fSize;
            let fInline = 0;
            let fIsNullable = isNullableType(fTy) || isNullableType(ctx.unwrapNewtype(fTy));
            if (!fIsNullable && isStructId(physFTy) && physFTy != TY_STRUCT_BASE + st.id) {
              let fstPtr = ctx.findStructById(physFTy - TY_STRUCT_BASE);
              if (fstPtr != 0) {
                let fst = fstPtr as StructInfo;
                if (fst.isValue != 0 && fst.size > 0) {
                  fSize = fst.size;
                  fAlign = 1 if isPacked != 0 else fst.align;
                  fInline = 1;
                }
              }
            } else if (!fIsNullable && isFamType(physFTy)) {
              let nxtCheck = fNode.next;
              while (nxtCheck != null) {
                if (nxtCheck.kind == NodeKind.Field || nxtCheck.kind == NodeKind.Prop) {
                  diagErrorAtFileId(fNode.fileId, fNode.line, fNode.col, "flexible array member must be the last field of a struct");
                  break;
                }
                nxtCheck = nxtCheck.next;
              }
              fSize = 0;
              let elemAlFam = ctx.inlineTypeAlign(physFTy);
              fAlign = 1 if isPacked != 0 else elemAlFam;
              fInline = 1;
            } else if (!fIsNullable && isArrayType(physFTy)) {
              fSize = ctx.inlineTypeSize(physFTy);
              let elemAl = ctx.inlineTypeAlign(physFTy);
              fAlign = 1 if isPacked != 0 else elemAl;
              fInline = 1;
            }
            if (isPacked == 0 && fAlign > maxFieldAlign) maxFieldAlign = fAlign;
            if (st.isUnion != 0) {
              offset = 0;
            } else if (fAlign > 1) {
              offset = (offset + fAlign - 1) & ~(fAlign - 1);
            }
            let fInfoPtr = alloc(sizeof(FieldInfo));
            let fInfo = (fInfoPtr as FieldInfo);
            fInfo.namePtr = fNode.namePtr;
            fInfo.nameLen = fNode.nameLen;
            fInfo.typeId = physFTy;
            fInfo.nominalTypeId = fTy;
            fInfo.offset = 0 if st.isUnion != 0 else offset;
            fInfo.size = fSize;
            fInfo.isInline = fInline;
            fInfo.vis = (fNode.op >> 5) & 3;
            fInfo.ownerStructId = st.id;
            fInfo.isReadonly = 1 if (fNode.op & DECL_FLAG_READONLY) != 0 else 0;
            if (lastField == 0) st.firstField = fInfoPtr;
            else (lastField as FieldInfo).next = fInfoPtr;
            lastField = fInfoPtr;
            if (st.isUnion != 0) {
              if (fSize > maxUnionSize) maxUnionSize = fSize;
            } else {
              offset += fSize;
            }
          }
          fNode = fNode.next;
        }
        if (st.isUnion != 0) offset = maxUnionSize;
        let structAlign = 1 if isPacked != 0 else maxFieldAlign;
        if (explicitAlign > structAlign) structAlign = explicitAlign;
        let newSize = offset if structAlign <= 1 else ((offset + structAlign - 1) & ~(structAlign - 1));
        st.align = structAlign;
        st.size = newSize;
        decl.resolvedType = newSize;
        if (newSize != prevSize || structAlign != prevAlign) layoutChanged = true; }
      }
      decl = decl.next;
    }
  }

  // Pass 1c: Register globals and functions (imports first, then defined)
  checkRecursiveValueStructs(ctx, prog);
  checkAbstractMethodOverrides(prog);
  let fnIdx = 0;
  // Imports
  decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Fn && (decl.op & DECL_FLAG_DECLARE) != 0) {
      ctx.registerFunctionInfo(decl, fnIdx, 1);
      fnIdx += 1;
    }
    decl = decl.next;
  }

  // Defined functions & globals
  decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.Fn && (decl.op & DECL_FLAG_DECLARE) == 0) {
      ctx.registerFunctionInfo(decl, fnIdx, 0);
      fnIdx += 1;
    } else if (decl.kind == NodeKind.GlobalLet) {
      let gPtr = alloc(sizeof(GlobalInfo));
      unsafe { let g = (gPtr as GlobalInfo);
      g.namePtr = decl.namePtr;
      g.nameLen = decl.nameLen;
      g.typeId = ctx.resolveTypeNode(decl.typeNode) if decl.typeNode != null else TY_I32;
      g.globalIdx = ctx.globalCount;
      g.isConst = 1 if decl.intVal == 1 else 0;
      g.nodePtr = decl;
      ctx.globalCount += 1;
      decl.resolvedIdx = g.globalIdx;
      decl.resolvedType = ctx.unwrapPhysicalType(g.typeId);
      g.next = ctx.firstGlobal;
      ctx.firstGlobal = gPtr;
      if (ctx.globalBuckets != 0) {
        let gbIdx = fnvHash256(g.namePtr, g.nameLen);
        let gBuckets = ctx.globalBuckets as usize*;
        g.hashNext = gBuckets[gbIdx];
        gBuckets[gbIdx] = gPtr;
      } }
    }
    decl = decl.next;
  }

  // Pass 1.5: Check global initializers before function bodies so forward references see inferred global types
  decl = prog.firstChild;
  while (decl != null) {
    let rNode = decl.right;
    if (decl.kind == NodeKind.GlobalLet && rNode != null) {
      let gInitTy = ctx.checkExpr(rNode);
      let gInfoPtr = ctx.findGlobal(decl.namePtr, decl.nameLen);
      if (decl.typeNode == null) {
        decl.resolvedType = ctx.unwrapPhysicalType(gInitTy);
        unsafe { if (gInfoPtr != 0) (gInfoPtr as GlobalInfo).typeId = gInitTy; }
      } else {
        unsafe { let gTy = (gInfoPtr as GlobalInfo).typeId if gInfoPtr != 0 else decl.resolvedType;
        if (gTy != TY_ERROR && gInitTy != TY_ERROR && !ctx.isCompatibleWithExpr(gTy, gInitTy, rNode)) {
          checkErrorCode(rNode, CheckError.TypeMismatch, gTy, gInitTy);
        } else {
          let uGTy = ctx.unwrapNewtype(gTy);
          if ((uGTy == TY_I64 || uGTy == TY_U64 || isInt128Type(uGTy)) && rNode.kind == NodeKind.Int) {
            rNode.resolvedType = ctx.unwrapPhysicalType(uGTy);
          } else if ((uGTy == TY_F32 || isHalfFloatType(uGTy)) && isFloatLiteralExpr(rNode)) {
            coerceFloatLiteralToType(rNode, uGTy);
          }
          ctx.checkRefinementValue(gTy, gInitTy, rNode, false);
        } }
      }
    }
    decl = decl.next;
  }

  // Pass 2: Check function bodies & symbolic blocks
  let defFnIdx = 0;
  decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind == NodeKind.ExprStmt) {
      let eNode = decl.left;
      if (eNode != null) ctx.checkExpr(eNode);
    } else if (decl.kind == NodeKind.RecordLit || decl.kind == NodeKind.ArrayLit) {
      ctx.checkExpr(decl);
    } else if (decl.kind == NodeKind.Entity || decl.kind == NodeKind.Metaclass) {
      let stPtr = ctx.findStruct(decl.namePtr, decl.nameLen);
      if (stPtr != 0) {
        ctx.firstLocal = 0;
        ctx.firstNarrowPath = 0;
        ctx.localCount = 0;
        ctx.localTypesPtr = 0;
        ctx.scopeDepth = 1;
        unsafe { let fPtr = (stPtr as StructInfo).firstField;
        while (fPtr != 0) {
          let f = (fPtr as FieldInfo);
          ctx.addLocal(f.namePtr, f.nameLen, f.nominalTypeId if f.nominalTypeId != 0 else f.typeId, -1);
          fPtr = f.next;
        } }
        ctx.scopeDepth = 1;
        ctx.inSymBlock = true;
        let ch = decl.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.SymBlock) {
            if (decl.kind == NodeKind.Entity && !isAllowedEntityBlock(prog, decl, ch.namePtr, ch.nameLen)) {
              checkErrorCode(ch, CheckError.Unknown, 0, 0);
            }
            ctx.symBlockCount += 1;
            unsafe { let isTableBlk = ch.nameLen == 5 && (ch.namePtr as u8*)[0] == 't' && (ch.namePtr as u8*)[1] == 'a' && (ch.namePtr as u8*)[2] == 'b' && (ch.namePtr as u8*)[3] == 'l' && (ch.namePtr as u8*)[4] == 'e';
            let isConstraintBlk = ch.nameLen == 10 && bytesSliceEqual(ch.namePtr, 10, "constraint" as usize, 10);
            let stmtExpr = ch.firstChild;
            if (isTableBlk) {
              // Skip type ident and column-name array; check row expressions
              if (stmtExpr != null) stmtExpr = stmtExpr.next;
              if (stmtExpr != null) stmtExpr = stmtExpr.next;
            }
            while (stmtExpr != null) {
              if (isConstraintBlk) {
                checkConstraintNoAssign(stmtExpr);
              }
              let sk = stmtExpr.kind;
              if (isTableBlk && sk == NodeKind.ArrayLit) {
                let cell = stmtExpr.firstChild;
                while (cell != null) {
                  ctx.checkExpr(cell);
                  cell = cell.next;
                }
              } else if (sk == NodeKind.If || sk == NodeKind.Block || sk == NodeKind.ExprStmt || sk == NodeKind.Let || sk == NodeKind.For) {
                ctx.checkStmt(stmtExpr);
              } else {
                ctx.checkExpr(stmtExpr);
              }
              stmtExpr = stmtExpr.next;
            } }
          }
          ch = ch.next;
        }
        ctx.inSymBlock = false;
        ctx.popScopeLocals(1);
        ctx.scopeDepth = 0;
        ctx.loopDepth = 0;
      }
    } else if (decl.kind == NodeKind.Fn && (decl.op & DECL_FLAG_DECLARE) == 0) {
      unsafe { let skipFn = skipMaskPtr != 0 && defFnIdx < skipMaskLen && (skipMaskPtr as u8*)[defFnIdx] != 0;
      defFnIdx += 1;
      if (skipFn) {
        decl = decl.next;
        continue;
      } }
      let fnInfoPtr = ctx.findFunction(decl.namePtr, decl.nameLen);
      if (decl.isOverride()) {
        let validOverride = false;
        let matchedBaseNode: AstNode? = null;
        if (!decl.isStatic() && fnInfoPtr != 0) {
          unsafe { let fi = fnInfoPtr as FunctionInfo;
          if (fi.ownerStructId >= 0) {
            let ownStPtr = ctx.findStructById(fi.ownerStructId);
            if (ownStPtr != 0) {
              let ownSt = ownStPtr as StructInfo;
              let prefixLen = ownSt.nameLen + 1;
              if (
                decl.nameLen > prefixLen &&
                (decl.namePtr as u8*)[ownSt.nameLen] == ('_' as u8) &&
                bytesSliceEqual(decl.namePtr, ownSt.nameLen, ownSt.namePtr, ownSt.nameLen)
              ) {
                let mPtr = decl.namePtr + (prefixLen as usize);
                let mLen = decl.nameLen - prefixLen;
                let isSpecial =
                  (mLen == 11 && bytesSliceEqual(mPtr, mLen, "constructor" as usize, 11)) ||
                  (mLen == 10 && bytesSliceEqual(mPtr, mLen, "destructor" as usize, 10)) ||
                  (mLen == 3 && bytesSliceEqual(mPtr, mLen, "new" as usize, 3));
                if (!isSpecial) {
                  let curBaseId = ownSt.baseStructId;
                  let steps = 0;
                  while (curBaseId >= 0 && steps < 32) {
                    let baseStPtr = ctx.findStructById(curBaseId);
                    if (baseStPtr == 0) break;
                    let baseSt = baseStPtr as StructInfo;
                    let candLen = baseSt.nameLen + 1 + mLen;
                    let candMark = scratchMark();
                    let candBuf = scratchAlloc((candLen + 1) as usize);
                    copyBytes(candBuf, baseSt.namePtr, baseSt.nameLen as usize);
                    (candBuf as u8*)[baseSt.nameLen] = '_' as u8;
                    copyBytes(candBuf + ((baseSt.nameLen + 1) as usize), mPtr, mLen as usize);
                    (candBuf as u8*)[candLen] = 0 as u8;
                    let baseFnPtr = ctx.findFunction(candBuf, candLen);
                    scratchReset(candMark);
                    if (baseFnPtr != 0) {
                      let baseFi = baseFnPtr as FunctionInfo;
                      let baseNode = baseFi.nodePtr;
                      if (matchedBaseNode == null) matchedBaseNode = baseNode;
                      let baseIsStatic = baseNode != null && baseNode.isStatic();
                      let curUserParams = countNonReceiverParams(decl);
                      let baseUserParams = countNonReceiverParams(baseNode) if baseNode != null else baseFi.paramCount;
                      if (!baseIsStatic && curUserParams == baseUserParams) {
                        let curThrows = decl.throwsType;
                        let baseThrows: AstNode? = baseNode?.throwsType;
                        let curOrigRet = fi.retType;
                        if (curThrows != null) curOrigRet = ctx.resolveTypeNode(curThrows.extra);
                        let baseOrigRet = baseFi.retType;
                        if (baseThrows != null) baseOrigRet = ctx.resolveTypeNode(baseThrows.extra);
                        let sigOk = isOverrideReturnMatch(ctx, curOrigRet, baseOrigRet);
                        if (sigOk) {
                          if (baseNode == null) {
                            if (curThrows != null) sigOk = false;
                          } else if (baseThrows == null) {
                            if (curThrows != null) sigOk = false;
                          } else if (curThrows != null) {
                            let baseErrTy = ctx.resolveTypeNode(baseThrows);
                            let curErrTy = ctx.resolveTypeNode(curThrows);
                            if (!isOverrideThrowsMatch(ctx, curErrTy, baseErrTy)) {
                              sigOk = false;
                            }
                          }
                        }
                        if (sigOk && curUserParams > 0) {
                          let curOff = 1 if hasReceiverParam(decl) else 0;
                          let baseOff = 1 if hasReceiverParam(baseNode) else 0;
                          let pi = 0;
                          while (pi < curUserParams) {
                            let curPTy = (fi.paramTypesPtr as i32*)[curOff + pi] if fi.paramTypesPtr != 0 && curOff + pi < fi.paramCount else TY_I32;
                            let basePTy = (baseFi.paramTypesPtr as i32*)[baseOff + pi] if baseFi.paramTypesPtr != 0 && baseOff + pi < baseFi.paramCount else TY_I32;
                            if (!isOverrideParamMatch(ctx, curPTy, basePTy)) {
                              sigOk = false;
                              break;
                            }
                            pi += 1;
                          }
                        }
                        if (sigOk) validOverride = true;
                      }
                      break;
                    }
                    curBaseId = baseSt.baseStructId;
                    steps += 1;
                  }
                }
              }
            }
          } }
        }
        if (!validOverride) {
          checkErrorCode(decl, CheckError.InvalidOverride, 0, 0);
          if (matchedBaseNode != null && matchedBaseNode.fileId >= 0 && matchedBaseNode.line > 0) {
            diagNoteAtFileIdSpan(
              matchedBaseNode.fileId,
              matchedBaseNode.line,
              matchedBaseNode.col,
              matchedBaseNode.getEndLine(),
              matchedBaseNode.getEndCol(),
              String.fromCString("defined here" as usize)
            );
          }
        }
      }
      let fnPool1Mark = scratchMarkPool(1);
      ctx.usePool1 = true;
      unsafe { ctx.curOwnerStructId = (fnInfoPtr as FunctionInfo).ownerStructId if fnInfoPtr != 0 else -1; }
      ctx.firstLocal = 0;
      ctx.firstNarrowPath = 0;
      borrowResetFn();
      ctx.localCount = 0;
      ctx.localTypesCap = 0;
      ctx.localTypesPtr = 0;
      ctx.scopeDepth = 0;
      ctx.loopDepth = 0;
      gLoopLabelTop = null;
      unsafe { ctx.curRetType = (fnInfoPtr as FunctionInfo).retType if fnInfoPtr != 0 else decl.resolvedType; }
      ctx.inferRet = decl.extra == null;
      ctx.inferredRetType = TY_VOID;
      ctx.isSsa = (decl.op & DECL_FLAG_SSA) != 0;
      ctx.inNoUnsafe = false;
      if (decl.typeNode != null) {
        let an: AstNode? = decl.typeNode;
        while (an != null) {
          if (
            bytesSliceEqual(an.namePtr, an.nameLen, "effects" as usize, 7) ||
            bytesSliceEqual(an.namePtr, an.nameLen, "module" as usize, 6)
          ) {
            let ea = an.firstChild;
            while (ea != null) {
              if (ea.kind == NodeKind.Ident && bytesSliceEqual(ea.namePtr, ea.nameLen, "no_unsafe" as usize, 9)) {
                ctx.inNoUnsafe = true;
                break;
              }
              ea = ea.next;
            }
          }
          an = an.next;
        }
      }
      ctx.firstLabel = 0;
      ctx.labelCount = 0;
      ctx.curBlock = 0;
      ctx.domPtr = 0;

      let pNode = decl.firstChild;
      let pi = 0;
      while (pNode != null) {
        let pNominalTy = pNode.resolvedType;
        if (fnInfoPtr != 0) {
          unsafe { let fi = (fnInfoPtr as FunctionInfo);
          if (fi.paramTypesPtr != 0 && pi < fi.paramCount) {
            pNominalTy = (fi.paramTypesPtr as i32*)[pi];
          } }
        }
        pNode.resolvedIdx = ctx.addLocal(pNode.namePtr, pNode.nameLen, pNominalTy, -1);
        pi += 1;
        pNode = pNode.next;
      }
      ctx.collectLabels(decl.right);
      if (ctx.isSsa) {
        ctx.computeDominators(decl.right);
      }
      ctx.inConstructor = decl.nameLen > 12 && bytesSliceEqual(decl.namePtr + ((decl.nameLen - 12) as usize), 12, "_constructor" as usize, 12);
      let fnIsUnsafe = (decl.op & DECL_FLAG_UNSAFE) != 0;
      if (fnIsUnsafe) enterUnsafeScope();
      ctx.checkStmt(decl.right);
      if (!writeEmitMeta) {
        borrowCheckFnMustCloseAndPin(ctx, decl);
      }
      if (fnIsUnsafe) exitUnsafeScope();
      ctx.inConstructor = false;
      if (fnInfoPtr != 0) {
        unsafe { let cFi = (fnInfoPtr as FunctionInfo);
        if (cFi.ownerStructId >= 0) {
          let cStPtr = ctx.findStructById(cFi.ownerStructId);
          if (cStPtr != 0) {
            let cSt = (cStPtr as StructInfo);
            let pfxLen = cSt.nameLen + 1;
            if (
              decl.nameLen == pfxLen + 11 &&
              (decl.namePtr as u8*)[cSt.nameLen] == ('_' as u8) &&
              bytesSliceEqual(decl.namePtr, cSt.nameLen as usize, cSt.namePtr, cSt.nameLen as usize) &&
              bytesSliceEqual(decl.namePtr + (pfxLen as usize), 11, "constructor" as usize, 11)
            ) {
              checkConstructorDefiniteInit(ctx, decl, cStPtr);
            }
          }
        } }
      }
      if (ctx.inferRet) {
        decl.resolvedType = ctx.unwrapPhysicalType(ctx.inferredRetType);
        unsafe { if (fnInfoPtr != 0) (fnInfoPtr as FunctionInfo).retType = ctx.inferredRetType; }
      }
      let finalRetTy = ctx.inferredRetType if ctx.inferRet else ctx.curRetType;
      if (finalRetTy != TY_VOID && finalRetTy != TY_ERROR && decl.right != null && ctx.labelCount == 0) {
        if (!stmtAlwaysReturns(decl.right)) {
          checkErrorCode(decl, CheckError.MissingReturn, finalRetTy, 0);
        }
      }
      ctx.inferRet = false;
      ctx.isSsa = false;
      ctx.inNoUnsafe = false;
      if (writeEmitMeta) {
        // Store total local count (params + body locals) in decl.intVal and labelCount in decl.extLen
        decl.intVal = ctx.localCount;
        decl.extLen = ctx.labelCount;
      }
      ctx.firstLocal = 0;
      ctx.firstNarrowPath = 0;
      borrowResetFn();
      ctx.firstLabel = 0;
      ctx.domPtr = 0;
      ctx.usePool1 = false;
      scratchResetPool(1, fnPool1Mark);
    }
    decl = decl.next;
  }

  if (getEmitSharedMemory() != 0) {
    ctx.checkThreadSpawnSend(prog);
  }

  setAccumulateErrors(0);
  exitOnCheckErrors();
  return ctx;
}
