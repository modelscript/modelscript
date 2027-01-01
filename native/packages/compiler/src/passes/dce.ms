// SPDX-License-Identifier: AGPL-3.0-or-later
// Whole-program reachability dead-code elimination (DCE) for both `declare` host imports and defined functions.
//
// Starts from exported functions (`export`, `main`, `_start`) and global initializers, then transitively marks
// functions referenced by `Ident` (exact name) or `Member` (hoisted method suffix `_<name>`). Runs before
// checking (so wasm function indices are assigned densely with zero remapping).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind, invalidateAppendChildCache } from "../ir/ast";
import {
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_PERCENT,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";

function isRootFn(d: AstNode): bool {
  if (d.isExport() && d.fileId <= 1) return true; // exported from entry or single-file AST
  if (d.hasName(String.fromCString("main" as usize))) return true;
  if (d.hasName(String.fromCString("_start" as usize))) return true;
  let an = d.typeNode;
  while (an != null) {
    if (an.kind == NodeKind.Annotation && an.hasName(String.fromCString("used" as usize))) return true;
    an = an.next;
  }
  return false;
}

function dceNextPow2(n: i32, minCap: i32): i32 {
  let cap = minCap;
  while (cap < n) {
    cap = cap * 2;
  }
  return cap;
}

function fnv1a32Dce(ptr: usize, len: i32): u32 {
  unsafe { let b = ptr as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (b[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  return h; }
}

function fnv1a32DceJoined(p1: usize, l1: i32, p2: usize, l2: i32): u32 {
  unsafe { let b1 = p1 as u8*;
  let b2 = p2 as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < l1) {
    h = (h ^ (b1[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  h = (h ^ (95 as u32)) * (16777619 as u32);
  let j = 0;
  while (j < l2) {
    h = (h ^ (b2[j] as u32)) * (16777619 as u32);
    j += 1;
  }
  return h; }
}

function dceZeroBuckets(cap: i32): usize {
  let mem = alloc((cap * 8) as usize);
  unsafe { let arr = mem as usize*;
  let i = 0;
  while (i < cap) {
    arr[i] = 0;
    i += 1;
  } }
  return mem;
}

class DceTypeEntry {
  node: AstNode;
  used: bool;
  next: DceTypeEntry?;
  qNext: DceTypeEntry?;
  hashNext: DceTypeEntry?;
  ownedFnsHead: DceFnEntry?;
  ownedFnsTail: DceFnEntry?;
}

class DceFnEntry {
  node: AstNode;
  used: bool;
  ownerType: DceTypeEntry?;
  next: DceFnEntry?;
  qNext: DceFnEntry?;
  exactHashNext: DceFnEntry?;
  ownerFnNext: DceFnEntry?;
}

class DceSuffixEntry {
  entry: DceFnEntry;
  ptr: usize;
  len: i32;
  hashNext: DceSuffixEntry?;
}

class DceMethodNameEntry {
  name: String;
  hash: u32;
  hashNext: DceMethodNameEntry?;
}

class DcePass {
  private prog: AstNode;
  private typesHead: DceTypeEntry?;
  private typesTail: DceTypeEntry?;
  private typeQHead: DceTypeEntry?;
  private typeQTail: DceTypeEntry?;
  private typeBuckets: usize;
  private typeMask: i32;
  private fnsHead: DceFnEntry?;
  private fnsTail: DceFnEntry?;
  private qHead: DceFnEntry?;
  private qTail: DceFnEntry?;
  private fnExactBuckets: usize;
  private fnExactMask: i32;
  private suffixBuckets: usize;
  private suffixCap: i32;
  private suffixMask: i32;
  private suffixCount: i32;
  private seenMethodBuckets: usize;
  private seenMethodCap: i32;
  private seenMethodMask: i32;
  private seenMethodCount: i32;
  private seenAlloc: bool;
  private seenOpAdd: bool;
  private seenOpSub: bool;
  private seenOpMul: bool;
  private seenOpDiv: bool;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.typesHead = null;
    this.typesTail = null;
    this.typeQHead = null;
    this.typeQTail = null;
    this.typeBuckets = 0;
    this.typeMask = 0;
    this.fnsHead = null;
    this.fnsTail = null;
    this.qHead = null;
    this.qTail = null;
    this.fnExactBuckets = 0;
    this.fnExactMask = 0;
    this.suffixBuckets = 0;
    this.suffixCap = 0;
    this.suffixMask = 0;
    this.suffixCount = 0;
    this.seenMethodBuckets = 0;
    this.seenMethodCap = 0;
    this.seenMethodMask = 0;
    this.seenMethodCount = 0;
    this.seenAlloc = false;
    this.seenOpAdd = false;
    this.seenOpSub = false;
    this.seenOpMul = false;
    this.seenOpDiv = false;
  }

  private findType(name: String): DceTypeEntry? {
    let nLen = name.len as i32;
    if (nLen <= 0 || this.typeBuckets == 0) return null;
    let nPtr = name.data as usize;
    let bucket = (fnv1a32Dce(nPtr, nLen) as i32) & this.typeMask;
    unsafe { let slot = (this.typeBuckets as usize*)[bucket];
    if (slot == 0) return null;
    let t: DceTypeEntry? = slot as DceTypeEntry;
    while (t != null) {
      let d = t.node;
      if (d.nameLen == nLen && bytesSliceEqual(d.namePtr, nLen, nPtr, nLen)) return t;
      t = t.hashNext;
    } }
    return null;
  }

  private insertTypeIndex(te: DceTypeEntry): void {
    let d = te.node;
    let nLen = d.nameLen;
    if (nLen <= 0) return;
    let nPtr = d.namePtr;
    let bucket = (fnv1a32Dce(nPtr, nLen) as i32) & this.typeMask;
    unsafe { let arr = this.typeBuckets as usize*;
    let slot = arr[bucket];
    if (slot != 0) {
      let cur: DceTypeEntry? = slot as DceTypeEntry;
      while (cur != null) {
        let cd = cur.node;
        if (cd.nameLen == nLen && bytesSliceEqual(cd.namePtr, nLen, nPtr, nLen)) {
          return; // preserve first-match semantics
        }
        cur = cur.hashNext;
      }
      te.hashNext = slot as DceTypeEntry;
    } else {
      te.hashNext = null;
    }
    arr[bucket] = te as usize; }
  }

  private insertFnExactIndex(e: DceFnEntry): void {
    let d = e.node;
    let nLen = d.nameLen;
    if (nLen <= 0) return;
    let bucket = (fnv1a32Dce(d.namePtr, nLen) as i32) & this.fnExactMask;
    unsafe { let arr = this.fnExactBuckets as usize*;
    let slot = arr[bucket];
    if (slot != 0) {
      e.exactHashNext = slot as DceFnEntry;
    } else {
      e.exactHashNext = null;
    }
    arr[bucket] = e as usize; }
  }

  private rehashSuffixBuckets(newCap: i32): void {
    let newMem = dceZeroBuckets(newCap);
    let newMask = newCap - 1;
    unsafe { let arr = newMem as usize*;
    let oldCap = this.suffixCap;
    let oldArr = this.suffixBuckets as usize*;
    let bi = 0;
    while (bi < oldCap) {
      let slot = oldArr[bi];
      if (slot != 0) {
        let lk: DceSuffixEntry? = slot as DceSuffixEntry;
        while (lk != null) {
          let nxt = lk.hashNext;
          let nb = (fnv1a32Dce(lk.ptr, lk.len) as i32) & newMask;
          let dst = arr[nb];
          if (dst != 0) lk.hashNext = dst as DceSuffixEntry;
          else lk.hashNext = null;
          arr[nb] = lk as usize;
          lk = nxt;
        }
      }
      bi += 1;
    } }
    this.suffixBuckets = newMem;
    this.suffixCap = newCap;
    this.suffixMask = newMask;
  }

  private addSuffixIndex(e: DceFnEntry, ptr: usize, len: i32): void {
    if (len <= 0) return;
    if (this.suffixCount * 4 >= this.suffixCap * 3) {
      this.rehashSuffixBuckets(this.suffixCap * 2);
    }
    let lk = DceSuffixEntry { entry: e, ptr: ptr, len: len, hashNext: null };
    let bucket = (fnv1a32Dce(ptr, len) as i32) & this.suffixMask;
    unsafe { let arr = this.suffixBuckets as usize*;
    let slot = arr[bucket];
    if (slot != 0) lk.hashNext = slot as DceSuffixEntry;
    arr[bucket] = lk as usize; }
    this.suffixCount += 1;
  }

  private indexFnSuffixes(e: DceFnEntry): void {
    let d = e.node;
    let dPtr = d.namePtr;
    let dLen = d.nameLen;
    let owner = e.ownerType;
    if (owner != null) {
      let tLen = owner.node.nameLen;
      unsafe { if (dLen > tLen + 1 && (dPtr as u8*)[tLen] == ('_' as u8) && bytesSliceEqual(dPtr, tLen, owner.node.namePtr, tLen)) {
        if (owner.ownedFnsTail == null) {
          owner.ownedFnsHead = e;
          owner.ownedFnsTail = e;
        } else {
          let ot = owner.ownedFnsTail;
          if (ot != null) ot.ownerFnNext = e;
          owner.ownedFnsTail = e;
        }
        let rawPtr = dPtr + ((tLen + 1) as usize);
        let rawLen = dLen - (tLen + 1);
        this.addSuffixIndex(e, rawPtr, rawLen);
        let rawBytes = rawPtr as u8*;
        let ov = 1;
        while (ov + 6 < rawLen) {
          if (
            rawBytes[ov] == ('_' as u8) &&
            rawBytes[ov + 1] == ('_' as u8) &&
            rawBytes[ov + 2] == ('o' as u8) &&
            rawBytes[ov + 3] == ('v' as u8) &&
            rawBytes[ov + 4] == ('_' as u8) &&
            rawBytes[ov + 5] == ('_' as u8)
          ) {
            this.addSuffixIndex(e, rawPtr, ov);
          }
          ov += 1;
        }
      } }
    } else if (dLen > 2) {
      unsafe { let b = dPtr as u8*;
      let i = 1;
      while (i < dLen - 1) {
        if (b[i] == ('_' as u8)) {
          this.addSuffixIndex(e, dPtr + ((i + 1) as usize), dLen - i - 1);
        }
        i += 1;
      }
      let ov = 2;
      while (ov + 6 < dLen) {
        if (
          b[ov] == ('_' as u8) &&
          b[ov + 1] == ('_' as u8) &&
          b[ov + 2] == ('o' as u8) &&
          b[ov + 3] == ('v' as u8) &&
          b[ov + 4] == ('_' as u8) &&
          b[ov + 5] == ('_' as u8)
        ) {
          let j = 0;
          while (j < ov - 1) {
            if (b[j] == ('_' as u8)) {
              this.addSuffixIndex(e, dPtr + ((j + 1) as usize), ov - j - 1);
            }
            j += 1;
          }
        }
        ov += 1;
      } }
    }
  }

  private markTypeEntryUsed(t: DceTypeEntry): void {
    if (t.used) return;
    t.used = true;
    t.qNext = null;
    let qt = this.typeQTail;
    if (qt == null) {
      this.typeQHead = t;
      this.typeQTail = t;
    } else {
      qt.qNext = t;
      this.typeQTail = t;
    }
  }

  private markTypeUsed(name: String): void {
    if (name.len <= 0) return;
    let t = this.findType(name);
    if (t != null) this.markTypeEntryUsed(t);
  }

  private rehashSeenMethods(newCap: i32): void {
    let newMem = dceZeroBuckets(newCap);
    let newMask = newCap - 1;
    unsafe { let arr = newMem as usize*;
    let oldCap = this.seenMethodCap;
    let oldArr = this.seenMethodBuckets as usize*;
    let bi = 0;
    while (bi < oldCap) {
      let slot = oldArr[bi];
      if (slot != 0) {
        let cur: DceMethodNameEntry? = slot as DceMethodNameEntry;
        while (cur != null) {
          let nxt = cur.hashNext;
          let nb = (cur.hash as i32) & newMask;
          let dst = arr[nb];
          if (dst != 0) cur.hashNext = dst as DceMethodNameEntry;
          else cur.hashNext = null;
          arr[nb] = cur as usize;
          cur = nxt;
        }
      }
      bi += 1;
    } }
    this.seenMethodBuckets = newMem;
    this.seenMethodCap = newCap;
    this.seenMethodMask = newMask;
  }

  private hasSeenMethod(name: String): bool {
    if (this.seenMethodBuckets == 0) return false;
    let nLen = name.len as i32;
    let nPtr = name.data as usize;
    let h = fnv1a32Dce(nPtr, nLen);
    let bucket = (h as i32) & this.seenMethodMask;
    unsafe { let slot = (this.seenMethodBuckets as usize*)[bucket];
    if (slot == 0) return false;
    let cur: DceMethodNameEntry? = slot as DceMethodNameEntry;
    while (cur != null) {
      if (cur.hash == h && cur.name.len as i32 == nLen && bytesSliceEqual(cur.name.data as usize, nLen, nPtr, nLen)) {
        return true;
      }
      cur = cur.hashNext;
    } }
    return false;
  }

  private addSeenMethod(name: String): bool {
    let nLen = name.len as i32;
    let nPtr = name.data as usize;
    let h = fnv1a32Dce(nPtr, nLen);
    let bucket = (h as i32) & this.seenMethodMask;
    unsafe { let arr = this.seenMethodBuckets as usize*;
    let slot = arr[bucket];
    if (slot != 0) {
      let cur: DceMethodNameEntry? = slot as DceMethodNameEntry;
      while (cur != null) {
        if (cur.hash == h && cur.name.len as i32 == nLen && bytesSliceEqual(cur.name.data as usize, nLen, nPtr, nLen)) {
          return false;
        }
        cur = cur.hashNext;
      }
    }
    if (this.seenMethodCount * 4 >= this.seenMethodCap * 3) {
      this.rehashSeenMethods(this.seenMethodCap * 2);
      arr = this.seenMethodBuckets as usize*;
      bucket = (h as i32) & this.seenMethodMask;
      slot = arr[bucket];
    }
    let entry = DceMethodNameEntry { name: name, hash: h, hashNext: null };
    if (slot != 0) entry.hashNext = slot as DceMethodNameEntry;
    arr[bucket] = entry as usize;
    this.seenMethodCount += 1;
    return true; }
  }

  private markFn(e: DceFnEntry): void {
    if (e.used) return;
    e.used = true;
    e.qNext = null;
    let qt = this.qTail;
    if (qt == null) {
      this.qHead = e;
      this.qTail = e;
    } else {
      qt.qNext = e;
      this.qTail = e;
    }
  }

  private markAlloc(): void {
    if (this.seenAlloc) return;
    this.seenAlloc = true;
    this.markByExactName(String.fromCString("alloc" as usize));
  }

  private markByExactName(name: String): void {
    let nLen = name.len as i32;
    if (nLen <= 0 || this.fnExactBuckets == 0) return;
    let nPtr = name.data as usize;
    let bucket = (fnv1a32Dce(nPtr, nLen) as i32) & this.fnExactMask;
    unsafe { let slot = (this.fnExactBuckets as usize*)[bucket];
    if (slot == 0) return;
    let e: DceFnEntry? = slot as DceFnEntry;
    while (e != null) {
      if (!e.used) {
        let d = e.node;
        if (d.nameLen == nLen && bytesSliceEqual(d.namePtr, nLen, nPtr, nLen)) {
          this.markFn(e);
        }
      }
      e = e.exactHashNext;
    } }
  }

  // Type-aware match for hoisted methods `<Type>_<member>` (only when `<Type>` is used) and
  // conservative match for unowned/impl methods (`extLen == 0`, `<Trait>__<Type>__<member>`).
  private markByMethodSuffix(name: String): void {
    let nameLen = name.len as i32;
    if (nameLen <= 0 || !this.addSeenMethod(name)) return;
    if (this.suffixBuckets == 0) return;

    let namePtr = name.data as usize;
    let bucket = (fnv1a32Dce(namePtr, nameLen) as i32) & this.suffixMask;
    unsafe { let slot = (this.suffixBuckets as usize*)[bucket];
    if (slot == 0) return;
    let lk: DceSuffixEntry? = slot as DceSuffixEntry;
    while (lk != null) {
      let e = lk.entry;
      if (!e.used && lk.len == nameLen && bytesSliceEqual(lk.ptr, nameLen, namePtr, nameLen)) {
        let owner = e.ownerType;
        if (owner == null || owner.used) {
          this.markFn(e);
        }
      }
      lk = lk.hashNext;
    } }
  }

  private markByOpKind(opKind: i32): void {
    switch (opKind) {
      case 0: {
        if (this.seenOpAdd) return;
        this.seenOpAdd = true;
        this.markByMethodSuffix(String.fromCString("add" as usize));
        break;
      }
      case 1: {
        if (this.seenOpSub) return;
        this.seenOpSub = true;
        this.markByMethodSuffix(String.fromCString("sub" as usize));
        break;
      }
      case 2: {
        if (this.seenOpMul) return;
        this.seenOpMul = true;
        this.markByMethodSuffix(String.fromCString("mul" as usize));
        break;
      }
      case 3: {
        if (this.seenOpDiv) return;
        this.seenOpDiv = true;
        this.markByMethodSuffix(String.fromCString("div" as usize));
        break;
      }
    }
  }

  // `check/index.ms` verifies `override` methods against their nearest overridden ancestor method.
  // Keep that ancestor method alive if a subclass override is kept (e.g. via virtual dispatch).
  private markOverriddenBaseMethod(e: DceFnEntry): void {
    let owner = e.ownerType;
    if (owner == null) return;
    let d = e.node;
    let tLen = owner.node.nameLen;
    unsafe { if (d.nameLen <= tLen + 1 || (d.namePtr as u8*)[tLen] != ('_' as u8) || !d.nameView().startsWith(owner.node.nameView())) {
      return;
    } }
    let mName = d.nameView().slice(tLen + 1, d.nameLen);
    let mLen = mName.len as i32;
    let curType: DceTypeEntry = owner;
    let steps = 0;
    while (steps < 32) {
      let baseTy = curType.node.right;
      if (baseTy == null || baseTy.kind != NodeKind.TypeNamed || baseTy.nameLen <= 0) break;
      let anc = this.findType(baseTy.nameView());
      if (anc == null || anc == curType) break;
      let ancPtr = anc.node.namePtr;
      let ancLen = anc.node.nameLen;
      let mPtr = mName.data as usize;
      let needLen = ancLen + 1 + mLen;
      let bucket = (fnv1a32DceJoined(ancPtr, ancLen, mPtr, mLen) as i32) & this.fnExactMask;
      unsafe { let slot = (this.fnExactBuckets as usize*)[bucket];
      if (slot != 0) {
        let f: DceFnEntry? = slot as DceFnEntry;
        while (f != null) {
          let fd = f.node;
          if (
            fd.nameLen == needLen &&
            (fd.namePtr as u8*)[ancLen] == ('_' as u8) &&
            bytesSliceEqual(fd.namePtr, ancLen, ancPtr, ancLen) &&
            bytesSliceEqual(fd.namePtr + ((ancLen + 1) as usize), mLen, mPtr, mLen)
          ) {
            this.markFn(f);
            return;
          }
          f = f.exactHashNext;
        }
      } }
      curType = anc;
      steps += 1;
    }
  }

  private processUsedType(t: DceTypeEntry): void {
    let td = t.node;
    let tk = td.kind;
    switch (tk) {
      case NodeKind.Class: {
        let r = td.right;
        if (r != null) this.scanRefs(r, 0);
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let fc = td.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
        break;
      }
      case NodeKind.Struct: {
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let fc = td.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
        break;
      }
      case NodeKind.Entity:
      case NodeKind.Metaclass: {
        let l = td.left;
        if (l != null) this.scanRefs(l, 0);
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let fc = td.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
        break;
      }
      case NodeKind.Newtype: {
        let tn = td.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let r = td.right;
        if (r != null) this.scanRefs(r, 0);
        break;
      }
      default: {}
    }

    let tLen = td.nameLen;
    let e = t.ownedFnsHead;
    while (e != null) {
      if (!e.used) {
        let d = e.node;
        let suffix = d.nameView().slice(tLen + 1, d.nameLen);
        if (this.hasSeenMethod(suffix)) {
          this.markFn(e);
        }
      }
      e = e.ownerFnNext;
    }
  }

  private scanRefs(startNode: AstNode?, depth: i32): void {
    if (depth > 256) return;
    let p = startNode;
    while (p != null) {
      let n = p;
      let k = n.kind;
      if (k == NodeKind.Ident && n.nameLen > 0) {
        let nm = n.nameView();
        this.markByExactName(nm);
        let nt = this.findType(nm);
        if (nt != null && nt.node.kind == NodeKind.Newtype) {
          this.markTypeEntryUsed(nt);
        }
      } else if ((k == NodeKind.Member || k == NodeKind.OptMember) && n.nameLen > 0) {
        this.markByMethodSuffix(n.nameView());
        let nl = n.left;
        if (nl != null && nl.kind == NodeKind.Ident && nl.nameLen > 0) {
          this.markTypeUsed(nl.nameView());
        }
      } else if (k == NodeKind.TypeNamed && n.nameLen > 0) {
        this.markTypeUsed(n.nameView());
      } else if (k == NodeKind.RecordLit) {
        this.markAlloc();
        let rl = n.left;
        if (rl != null && rl.kind == NodeKind.Ident && rl.nameLen > 0) {
          this.markTypeUsed(rl.nameView());
        }
      } else if (k == NodeKind.ArrayLit) {
        this.markAlloc();
      } else if (k == NodeKind.Binary) {
        switch (n.op) {
          case TK_PLUS: { this.markByOpKind(0); break; }
          case TK_MINUS: { this.markByOpKind(1); break; }
          case TK_STAR: { this.markByOpKind(2); break; }
          case TK_SLASH: { this.markByOpKind(3); break; }
          case TK_PERCENT: { this.markByMethodSuffix(String.fromCString("rem" as usize)); break; }
          case TK_LT:
          case TK_LTE:
          case TK_GT:
          case TK_GTE: {
            this.markByMethodSuffix(String.fromCString("compare" as usize));
            break;
          }
          case TK_EQEQ:
          case TK_NEQ: {
            this.markByMethodSuffix(String.fromCString("equals" as usize));
            break;
          }
        }
      } else if (k == NodeKind.Unary && n.op == TK_MINUS) {
        this.markByMethodSuffix(String.fromCString("neg" as usize));
      } else if (k == NodeKind.Assign) {
        if (n.op == TK_PLUSEQ) this.markByOpKind(0);
        else if (n.op == TK_MINUSEQ) this.markByOpKind(1);
      }

      if (k == NodeKind.NewExpr || k == NodeKind.Cast || k == NodeKind.Is) {
        let tn0 = n.typeNode;
        if (tn0 != null && tn0.nameLen > 0) {
          this.markTypeUsed(tn0.nameView());
        }
      }
      if (k != NodeKind.Fn && k != NodeKind.Annotation) {
        let tn = n.typeNode;
        if (tn != null) this.scanRefs(tn, depth + 1);
      }
      let l = n.left;
      if (l != null) this.scanRefs(l, depth + 1);
      let r = n.right;
      if (r != null) this.scanRefs(r, depth + 1);
      let ex = n.extra;
      if (
        ex != null &&
        (k == NodeKind.If ||
          k == NodeKind.Ternary ||
          k == NodeKind.For ||
          k == NodeKind.Call ||
          k == NodeKind.Member ||
          k == NodeKind.OptMember ||
          k == NodeKind.RecordLit ||
          k == NodeKind.NewExpr ||
          k == NodeKind.DeleteStmt ||
          k == NodeKind.Slice ||
          k == NodeKind.Comp ||
          k == NodeKind.TypeNamed)
      ) {
        this.scanRefs(ex, depth + 1);
      }
      if (!(k == NodeKind.Prop && n.op == 9)) {
        let fc = n.firstChild;
        if (fc != null) this.scanRefs(fc, depth + 1);
      }
      p = n.next;
    }
  }

  public run(): void {
    let prog = this.prog;
    this.typesHead = null;
    this.typesTail = null;
    this.typeQHead = null;
    this.typeQTail = null;
    this.fnsHead = null;
    this.fnsTail = null;
    this.qHead = null;
    this.qTail = null;
    this.seenAlloc = false;
    this.seenOpAdd = false;
    this.seenOpSub = false;
    this.seenOpMul = false;
    this.seenOpDiv = false;

    // Pass 1a: Count types and functions for exact power-of-2 bucket sizing, and register concrete types.
    let typeCount = 0;
    let fnCount = 0;
    let cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let dk = d.kind;
      if (dk == NodeKind.Fn) {
        fnCount += 1;
      } else if (
        d.nameLen > 0 &&
        (dk == NodeKind.Struct || dk == NodeKind.Class || dk == NodeKind.Entity || dk == NodeKind.Metaclass || dk == NodeKind.Newtype)
      ) {
        if (dk == NodeKind.Entity || dk == NodeKind.Metaclass || dk == NodeKind.Newtype || d.left == null) {
          typeCount += 1;
          let te = DceTypeEntry {
            node: d,
            used: false,
            next: null,
            qNext: null,
            hashNext: null,
            ownedFnsHead: null,
            ownedFnsTail: null,
          };
          let tt = this.typesTail;
          if (tt == null) {
            this.typesHead = te;
            this.typesTail = te;
          } else {
            tt.next = te;
            this.typesTail = te;
          }
        }
      }
      cur = d.next;
    }
    if (fnCount == 0) return;

    let typeCap = dceNextPow2(typeCount * 2, 16);
    this.typeBuckets = dceZeroBuckets(typeCap);
    this.typeMask = typeCap - 1;
    let teCur = this.typesHead;
    while (teCur != null) {
      this.insertTypeIndex(teCur);
      teCur = teCur.next;
    }

    let fnExactCap = dceNextPow2(fnCount * 2, 16);
    this.fnExactBuckets = dceZeroBuckets(fnExactCap);
    this.fnExactMask = fnExactCap - 1;

    this.suffixCap = dceNextPow2(fnCount * 4, 32);
    this.suffixBuckets = dceZeroBuckets(this.suffixCap);
    this.suffixMask = this.suffixCap - 1;
    this.suffixCount = 0;

    this.seenMethodCap = 256;
    this.seenMethodBuckets = dceZeroBuckets(this.seenMethodCap);
    this.seenMethodMask = this.seenMethodCap - 1;
    this.seenMethodCount = 0;

    // Pass 1b: Register all top-level functions, index exact/suffix tables, and seed root entrypoints.
    cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      if (d.kind == NodeKind.Fn) {
        let ownerTy: DceTypeEntry? = null;
        if (!d.isDeclare() && d.extLen > 0) {
          ownerTy = this.findType(d.extView());
        }
        let e = DceFnEntry {
          node: d,
          used: false,
          ownerType: ownerTy,
          next: null,
          qNext: null,
          exactHashNext: null,
          ownerFnNext: null,
        };
        let ft = this.fnsTail;
        if (ft == null) {
          this.fnsHead = e;
          this.fnsTail = e;
        } else {
          ft.next = e;
          this.fnsTail = e;
        }
        this.insertFnExactIndex(e);
        this.indexFnSuffixes(e);
        if (isRootFn(d)) this.markFn(e);
      }
      cur = d.next;
    }
    if (this.fnsHead == null) return;

    // Pass 2: Scan top-level non-function declarations (GlobalLet initializers, entity symbolic blocks, etc.).
    cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let dk = d.kind;
      if (
        dk == NodeKind.Fn ||
        dk == NodeKind.Struct ||
        dk == NodeKind.Class ||
        dk == NodeKind.Newtype ||
        dk == NodeKind.Trait ||
        dk == NodeKind.Impl ||
        dk == NodeKind.Import
      ) {
        // Functions and types are expanded on demand; traits/impls/imports emit no runtime code.
      } else if (dk == NodeKind.Entity || dk == NodeKind.Metaclass) {
        let hasSym = false;
        let ch = d.firstChild;
        while (ch != null) {
          if (ch.kind == NodeKind.SymBlock) {
            hasSym = true;
            this.scanRefs(ch.firstChild, 0);
          }
          ch = ch.next;
        }
        if (hasSym && d.nameLen > 0) {
          this.markTypeUsed(d.nameView());
        }
      } else if (dk == NodeKind.GlobalLet) {
        let tn = d.typeNode;
        if (tn != null) this.scanRefs(tn, 0);
        let r = d.right;
        if (r != null) this.scanRefs(r, 0);
      } else {
        if (dk == NodeKind.RecordLit || dk == NodeKind.ArrayLit) {
          this.markAlloc();
          if (dk == NodeKind.RecordLit) {
            let dl = d.left;
            if (dl != null && dl.kind == NodeKind.Ident && dl.nameLen > 0) {
              this.markTypeUsed(dl.nameView());
            }
          }
        }
        if (dk != NodeKind.Annotation) {
          let tn = d.typeNode;
          if (tn != null) this.scanRefs(tn, 0);
        }
        let l = d.left;
        if (l != null) this.scanRefs(l, 0);
        let r = d.right;
        if (r != null) this.scanRefs(r, 0);
        let ex = d.extra;
        if (ex != null && (dk == NodeKind.If || dk == NodeKind.Ternary || dk == NodeKind.For)) {
          this.scanRefs(ex, 0);
        }
        let fc = d.firstChild;
        if (fc != null) this.scanRefs(fc, 0);
      }
      cur = d.next;
    }

    // Pass 3: Transitive reachability fixed-point over functions and types.
    while (this.qHead != null || this.typeQHead != null) {
      while (this.qHead != null) {
        let e = this.qHead;
        if (e == null) break;
        this.qHead = e.qNext;
        if (this.qHead == null) this.qTail = null;
        let fnNode = e.node;
        if (fnNode.isOverride() && !fnNode.isStatic()) {
          this.markOverriddenBaseMethod(e);
        }
        let fnParams = fnNode.firstChild;
        if (fnParams != null) this.scanRefs(fnParams, 0);
        let fnRet = fnNode.extra;
        if (fnRet != null) this.scanRefs(fnRet, 0);
        let fnThrows = fnNode.throwsType;
        if (fnThrows != null) this.scanRefs(fnThrows, 0);
        let fnBody = fnNode.right;
        if (fnBody != null) this.scanRefs(fnBody, 0);
      }
      while (this.typeQHead != null) {
        let t = this.typeQHead;
        if (t == null) break;
        this.typeQHead = t.qNext;
        if (this.typeQHead == null) this.typeQTail = null;
        this.processUsedType(t);
      }
    }

    // Pass 4: Unlink unreachable functions (both defined and `declare` externs).
    let prev: AstNode? = null;
    let fnCursor: DceFnEntry? = this.fnsHead;
    cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let nextNode = d.next;
      let drop = false;
      if (d.kind == NodeKind.Fn && fnCursor != null) {
        if (!fnCursor.used) drop = true;
        fnCursor = fnCursor.next;
      }
      if (drop) {
        d.next = null;
        if (prev == null) prog.firstChild = nextNode;
        else prev.next = nextNode;
      } else {
        prev = cur;
      }
      cur = nextNode;
    }
    invalidateAppendChildCache();
  }
}

export function pruneUnusedExterns(prog: AstNode): void {
  let pass = new DcePass(prog);
  pass.run();
}
