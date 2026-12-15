// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Tagged-Union Dynamic Value for ModelScript & JSONiq.
import { stdAlloc } from "../alloc/arena";

export const VAL_NULL: i32 = 0;
export const VAL_BOOL: i32 = 1;
export const VAL_INT: i32 = 2;
export const VAL_FLOAT: i32 = 3;
export const VAL_STR: i32 = 4;
export const VAL_ARRAY: i32 = 5;
export const VAL_OBJECT: i32 = 6;
export const VAL_ENTITY: i32 = 7;
export const VAL_FN: i32 = 8;
export const VAL_SYM: i32 = 9;

export struct MsValue {
  tag: i32;
  iVal: i64;
  fVal: f64;
  ptrVal: usize;
  len: i32;
  extra: usize;
}

struct MsObjEntry {
  keyPtr: usize;
  keyLen: i32;
  val: usize;
}

function bytesEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  if (aLen <= 0) return true;
  if (aPtr == 0 || bPtr == 0) return false;
  let ap: ptr<u8> = aPtr as ptr<u8>;
  let bp: ptr<u8> = bPtr as ptr<u8>;
  for (let i: i32 = 0; i < aLen; i++) {
    if (ap[i] != bp[i]) return false;
  }
  return true;
}

function copyBytes(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0) return;
  let dp: ptr<u8> = dst as ptr<u8>;
  let sp: ptr<u8> = src as ptr<u8>;
  for (let i: i32 = 0; i < len; i++) {
    dp[i] = sp[i];
  }
}

function allocVal(tag: i32): MsValue {
  let p: usize = stdAlloc(sizeof(MsValue));
  let v: MsValue = changetype<MsValue>(p);
  v.tag = tag;
  v.iVal = 0;
  v.fVal = 0.0;
  v.ptrVal = 0;
  v.len = 0;
  v.extra = 0;
  return v;
}

export function valNull(): MsValue {
  return allocVal(VAL_NULL);
}

export function valBool(b: bool): MsValue {
  let v: MsValue = allocVal(VAL_BOOL);
  v.iVal = b ? 1 : 0;
  return v;
}

export function valInt(v: i64): MsValue {
  let out: MsValue = allocVal(VAL_INT);
  out.iVal = v;
  return out;
}

export function valFloat(v: f64): MsValue {
  let out: MsValue = allocVal(VAL_FLOAT);
  out.fVal = v;
  return out;
}

export function valStr(ptr: usize, len: i32): MsValue {
  let out: MsValue = allocVal(VAL_STR);
  let n: i32 = len > 0 && ptr != 0 ? len : 0;
  out.ptrVal = ptr;
  out.len = n;
  return out;
}

export function valArray(): MsValue {
  let out: MsValue = allocVal(VAL_ARRAY);
  let cap: i32 = 8;
  out.ptrVal = stdAlloc(cap * 8);
  out.len = 0;
  out.iVal = cap as i64;
  return out;
}

export function valObject(): MsValue {
  let out: MsValue = allocVal(VAL_OBJECT);
  let cap: i32 = 8;
  out.ptrVal = stdAlloc(cap * sizeof(MsObjEntry));
  out.len = 0;
  out.iVal = cap as i64;
  return out;
}

export function valEntity(typeId: i32, ptr: usize): MsValue {
  let out: MsValue = allocVal(VAL_ENTITY);
  out.len = typeId;
  out.iVal = typeId as i64;
  out.ptrVal = ptr;
  return out;
}

export function valFn(fnIdx: i32, envPtr: usize): MsValue {
  let out: MsValue = allocVal(VAL_FN);
  out.len = fnIdx;
  out.iVal = fnIdx as i64;
  out.ptrVal = envPtr;
  out.extra = envPtr;
  return out;
}

export function valSym(symPtr: usize): MsValue {
  let out: MsValue = allocVal(VAL_SYM);
  out.ptrVal = symPtr;
  return out;
}

// --- Array Operations ---

export function valArrLen(v: MsValue): i32 {
  if ((v as usize) == 0 || v.tag != VAL_ARRAY) return 0;
  return v.len;
}

export function valArrGet(v: MsValue, idx: i32): MsValue {
  if ((v as usize) == 0 || v.tag != VAL_ARRAY) return valNull();
  if (idx < 0 || idx >= v.len) return valNull();
  let arr: ptr<usize> = v.ptrVal as ptr<usize>;
  let ep: usize = arr[idx];
  if (ep == 0) return valNull();
  return changetype<MsValue>(ep);
}

export function valArrPush(v: MsValue, elem: MsValue): void {
  if ((v as usize) == 0 || v.tag != VAL_ARRAY) return;
  let cap: i32 = v.iVal as i32;
  if (v.len >= cap) {
    let newCap: i32 = cap > 0 ? cap * 2 : 8;
    let newBuf: usize = stdAlloc(newCap * 8);
    let oldArr: ptr<usize> = v.ptrVal as ptr<usize>;
    let newArr: ptr<usize> = newBuf as ptr<usize>;
    for (let i: i32 = 0; i < v.len; i++) {
      newArr[i] = oldArr[i];
    }
    v.ptrVal = newBuf;
    v.iVal = newCap as i64;
  }
  let arr: ptr<usize> = v.ptrVal as ptr<usize>;
  arr[v.len] = elem as usize;
  v.len += 1;
}

// --- Object Operations ---

function objEntryAt(v: MsValue, idx: i32): MsObjEntry {
  return changetype<MsObjEntry>(v.ptrVal + ((idx * sizeof(MsObjEntry)) as usize));
}

function objFindIdx(v: MsValue, keyPtr: usize, keyLen: i32): i32 {
  if ((v as usize) == 0 || v.tag != VAL_OBJECT) return -1;
  let kl: i32 = keyLen > 0 ? keyLen : 0;
  for (let i: i32 = 0; i < v.len; i++) {
    let e: MsObjEntry = objEntryAt(v, i);
    if (bytesEq(e.keyPtr, e.keyLen, keyPtr, kl)) return i;
  }
  return -1;
}

export function valObjLen(v: MsValue): i32 {
  if ((v as usize) == 0 || v.tag != VAL_OBJECT) return 0;
  return v.len;
}

export function valObjSet(v: MsValue, keyPtr: usize, keyLen: i32, elem: MsValue): void {
  if ((v as usize) == 0 || v.tag != VAL_OBJECT) return;
  let kl: i32 = keyLen > 0 && keyPtr != 0 ? keyLen : 0;
  let idx: i32 = objFindIdx(v, keyPtr, kl);
  if (idx >= 0) {
    let e: MsObjEntry = objEntryAt(v, idx);
    e.val = elem as usize;
    return;
  }
  let cap: i32 = v.iVal as i32;
  if (v.len >= cap) {
    let newCap: i32 = cap > 0 ? cap * 2 : 8;
    let newBuf: usize = stdAlloc(newCap * sizeof(MsObjEntry));
    copyBytes(newBuf, v.ptrVal, v.len * sizeof(MsObjEntry));
    v.ptrVal = newBuf;
    v.iVal = newCap as i64;
  }
  let kp: usize = stdAlloc(kl + 1);
  if (kl > 0) copyBytes(kp, keyPtr, kl);
  store<u8>(kp + (kl as usize), 0);
  let e: MsObjEntry = objEntryAt(v, v.len);
  e.keyPtr = kp;
  e.keyLen = kl;
  e.val = elem as usize;
  v.len += 1;
}

export function valObjGet(v: MsValue, keyPtr: usize, keyLen: i32): MsValue {
  let idx: i32 = objFindIdx(v, keyPtr, keyLen);
  if (idx < 0) return valNull();
  let e: MsObjEntry = objEntryAt(v, idx);
  if (e.val == 0) return valNull();
  return changetype<MsValue>(e.val);
}

export function valObjHas(v: MsValue, keyPtr: usize, keyLen: i32): bool {
  return objFindIdx(v, keyPtr, keyLen) >= 0;
}

export function valObjKeys(v: MsValue): MsValue {
  let out: MsValue = valArray();
  if ((v as usize) == 0 || v.tag != VAL_OBJECT) return out;
  for (let i: i32 = 0; i < v.len; i++) {
    let e: MsObjEntry = objEntryAt(v, i);
    valArrPush(out, valStr(e.keyPtr, e.keyLen));
  }
  return out;
}

export function valObjValues(v: MsValue): MsValue {
  let out: MsValue = valArray();
  if ((v as usize) == 0 || v.tag != VAL_OBJECT) return out;
  for (let i: i32 = 0; i < v.len; i++) {
    let e: MsObjEntry = objEntryAt(v, i);
    let ev: MsValue = e.val != 0 ? changetype<MsValue>(e.val) : valNull();
    valArrPush(out, ev);
  }
  return out;
}

export function valObjClone(v: MsValue): MsValue {
  let out: MsValue = valObject();
  if ((v as usize) == 0 || v.tag != VAL_OBJECT) return out;
  for (let i: i32 = 0; i < v.len; i++) {
    let e: MsObjEntry = objEntryAt(v, i);
    let ev: MsValue = e.val != 0 ? changetype<MsValue>(e.val) : valNull();
    valObjSet(out, e.keyPtr, e.keyLen, ev);
  }
  return out;
}

export function valObjProject(v: MsValue, keysArr: MsValue): MsValue {
  let out: MsValue = valObject();
  if ((v as usize) == 0 || v.tag != VAL_OBJECT) return out;
  if ((keysArr as usize) == 0 || keysArr.tag != VAL_ARRAY) return out;
  let n: i32 = valArrLen(keysArr);
  for (let i: i32 = 0; i < n; i++) {
    let k: MsValue = valArrGet(keysArr, i);
    if ((k as usize) != 0 && k.tag == VAL_STR) {
      if (valObjHas(v, k.ptrVal, k.len)) {
        valObjSet(out, k.ptrVal, k.len, valObjGet(v, k.ptrVal, k.len));
      }
    }
  }
  return out;
}

// --- Utilities ---

export function valEq(a: MsValue, b: MsValue): bool {
  let ap: usize = a as usize;
  let bp: usize = b as usize;
  if (ap == bp) return true;
  if (ap == 0) return b.tag == VAL_NULL;
  if (bp == 0) return a.tag == VAL_NULL;

  if (a.tag == VAL_INT && b.tag == VAL_FLOAT) {
    return (a.iVal as f64) == b.fVal;
  }
  if (a.tag == VAL_FLOAT && b.tag == VAL_INT) {
    return a.fVal == (b.iVal as f64);
  }
  if (a.tag != b.tag) return false;

  if (a.tag == VAL_NULL) return true;
  if (a.tag == VAL_BOOL) return (a.iVal != 0) == (b.iVal != 0);
  if (a.tag == VAL_INT) return a.iVal == b.iVal;
  if (a.tag == VAL_FLOAT) return a.fVal == b.fVal;
  if (a.tag == VAL_STR) return bytesEq(a.ptrVal, a.len, b.ptrVal, b.len);

  if (a.tag == VAL_ARRAY) {
    if (a.len != b.len) return false;
    for (let i: i32 = 0; i < a.len; i++) {
      if (!valEq(valArrGet(a, i), valArrGet(b, i))) return false;
    }
    return true;
  }

  if (a.tag == VAL_OBJECT) {
    if (a.len != b.len) return false;
    for (let i: i32 = 0; i < a.len; i++) {
      let e: MsObjEntry = objEntryAt(a, i);
      if (!valObjHas(b, e.keyPtr, e.keyLen)) return false;
      let av: MsValue = e.val != 0 ? changetype<MsValue>(e.val) : valNull();
      let bv: MsValue = valObjGet(b, e.keyPtr, e.keyLen);
      if (!valEq(av, bv)) return false;
    }
    return true;
  }

  if (a.tag == VAL_ENTITY) return a.len == b.len && a.ptrVal == b.ptrVal;
  if (a.tag == VAL_FN) return a.iVal == b.iVal && a.ptrVal == b.ptrVal;
  if (a.tag == VAL_SYM) return a.ptrVal == b.ptrVal;
  return false;
}

export function valIsTruthy(v: MsValue): bool {
  if ((v as usize) == 0) return false;
  if (v.tag == VAL_NULL) return false;
  if (v.tag == VAL_BOOL) return v.iVal != 0;
  if (v.tag == VAL_INT) return v.iVal != 0;
  if (v.tag == VAL_FLOAT) return v.fVal != 0.0 && v.fVal == v.fVal;
  if (v.tag == VAL_STR) return v.len > 0;
  return true;
}
