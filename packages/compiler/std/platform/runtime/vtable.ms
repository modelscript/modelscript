// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Linear-Memory Vtable + O(1) Interval Taxonomy Dynamic Dispatch (C++ / Java / KerML)
import { stdAlloc } from "../../alloc/arena";
import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "../../knowledge/taxonomy";
import { mutexLock, mutexNew, mutexUnlock } from "../../sync/lock";

const VT_MAX_TYPES: i32 = 128;
const VT_MAX_SLOTS: i32 = 32;
const VT_MAX_MULTI: i32 = 128;

export struct VtableHeader {
  typeId: i32;
  monitorPtr: usize;
  dataPtr: usize;
}

struct MultiMethodEntry {
  fnId: i32;
  nArgs: i32;
  t0: i32;
  t1: i32;
  t2: i32;
  t3: i32;
  implId: i32;
}

export struct VtableRegistry {
  taxPtr: usize;
  maxTypes: i32;
  maxSlots: i32;
  // table[typeId * maxSlots + slotId] = methodImplId (0 = unimplemented)
  tablePtr: usize;
  multiCount: i32;
  multiPtr: usize;
}

export function vtNew(): usize {
  let vp: usize = stdAlloc(sizeof(VtableRegistry));
  let v: VtableRegistry = (vp as VtableRegistry);
  v.taxPtr = taxNew(VT_MAX_TYPES);
  v.maxTypes = VT_MAX_TYPES;
  v.maxSlots = VT_MAX_SLOTS;
  v.tablePtr = stdAlloc(VT_MAX_TYPES * VT_MAX_SLOTS * 4);
  for (let i: i32 = 0; i < VT_MAX_TYPES * VT_MAX_SLOTS; i++) {
    store<i32>(v.tablePtr + ((i * 4) as usize), 0);
  }
  v.multiCount = 0;
  v.multiPtr = stdAlloc(VT_MAX_MULTI * sizeof(MultiMethodEntry));
  return vp;
}

export function vtAddSubtype(vPtr: usize, parentType: i32, childType: i32): bool {
  if (vPtr == 0) return false;
  return taxAddSubtype((vPtr as VtableRegistry).taxPtr, parentType, childType);
}

export function vtFinalize(vPtr: usize): void {
  if (vPtr == 0) return;
  taxComputeIntervals((vPtr as VtableRegistry).taxPtr);
}

export function vtBindMethod(vPtr: usize, typeId: i32, slotId: i32, implId: i32): bool {
  if (vPtr == 0 || typeId < 0 || slotId < 0) return false;
  let v: VtableRegistry = (vPtr as VtableRegistry);
  if (typeId >= v.maxTypes || slotId >= v.maxSlots) return false;
  store<i32>(v.tablePtr + (((typeId * v.maxSlots + slotId) * 4) as usize), implId);
  return true;
}

export function vtResolveMethod(vPtr: usize, objPtr: usize, slotId: i32): i32 {
  if (vPtr == 0 || objPtr == 0 || slotId < 0) return 0;
  let v: VtableRegistry = (vPtr as VtableRegistry);
  let hdr: VtableHeader = (objPtr as VtableHeader);
  if (hdr.typeId < 0 || hdr.typeId >= v.maxTypes || slotId >= v.maxSlots) return 0;
  return load<i32>(v.tablePtr + (((hdr.typeId * v.maxSlots + slotId) * 4) as usize));
}

// O(1) Java `instanceof` / C++ `dynamic_cast` backed by pre-order interval taxonomy
export function vtInstanceOf(vPtr: usize, objPtr: usize, targetType: i32): bool {
  if (vPtr == 0 || objPtr == 0) return false;
  let hdr: VtableHeader = (objPtr as VtableHeader);
  if (hdr.typeId == targetType) return true;
  return taxIsSubtype((vPtr as VtableRegistry).taxPtr, hdr.typeId, targetType);
}

// TypeScript `x is Target` / C++ `dynamic_cast<Target*>(x)` narrowing helper
export function vtNarrow(vPtr: usize, objPtr: usize, targetType: i32): usize {
  return objPtr if vtInstanceOf(vPtr, objPtr, targetType) else 0;
}

export function vtAllocObject(typeId: i32, payloadBytes: i32): usize {
  let p: usize = stdAlloc(sizeof(VtableHeader) + payloadBytes);
  let hdr: VtableHeader = (p as VtableHeader);
  hdr.typeId = typeId;
  hdr.monitorPtr = mutexNew();
  hdr.dataPtr = p + (sizeof(VtableHeader) as usize);
  return p;
}

export function vtPayload(objPtr: usize): usize {
  if (objPtr == 0) return 0;
  return (objPtr as VtableHeader).dataPtr;
}

// Java `synchronized (obj)` monitor enter/exit backed by std/sync/lock futex mutex
export function vtMonitorEnter(objPtr: usize): void {
  if (objPtr == 0) return;
  let hdr: VtableHeader = (objPtr as VtableHeader);
  if (hdr.monitorPtr != 0) mutexLock(hdr.monitorPtr);
}

export function vtMonitorExit(objPtr: usize): void {
  if (objPtr == 0) return;
  let hdr: VtableHeader = (objPtr as VtableHeader);
  if (hdr.monitorPtr != 0) mutexUnlock(hdr.monitorPtr);
}

// Julia Multiple Dispatch: register & resolve most-specific method across (T0, ..., Tk)
function mmGetArg(m: MultiMethodEntry, k: i32): i32 {
  if (k == 0) return m.t0;
  if (k == 1) return m.t1;
  if (k == 2) return m.t2;
  return m.t3;
}

function isSubtypeOrEq(taxPtr: usize, subT: i32, supT: i32): bool {
  if (subT == supT) return true;
  return taxIsSubtype(taxPtr, subT, supT);
}

// Returns true if m1 is strictly more specific than m2 across all args
function isMoreSpecific(taxPtr: usize, m1: MultiMethodEntry, m2: MultiMethodEntry): bool {
  let strictlyBetter: bool = false;
  for (let k: i32 = 0; k < m1.nArgs; k++) {
    let a1: i32 = mmGetArg(m1, k);
    let a2: i32 = mmGetArg(m2, k);
    if (!isSubtypeOrEq(taxPtr, a1, a2)) return false;
    if (a1 != a2) strictlyBetter = true;
  }
  return strictlyBetter;
}

export function vtRegisterMulti(vPtr: usize, fnId: i32, nArgs: i32, argTypesPtr: ptr<i32>, implId: i32): bool {
  if (vPtr == 0 || nArgs <= 0 || nArgs > 4) return false;
  let v: VtableRegistry = (vPtr as VtableRegistry);
  if (v.multiCount >= VT_MAX_MULTI) return false;
  let m: MultiMethodEntry = ((v.multiPtr + ((v.multiCount * sizeof(MultiMethodEntry)) as usize)) as MultiMethodEntry);
  m.fnId = fnId;
  m.nArgs = nArgs;
  m.t0 = argTypesPtr[0];
  m.t1 = argTypesPtr[1] if nArgs > 1 else 0;
  m.t2 = argTypesPtr[2] if nArgs > 2 else 0;
  m.t3 = argTypesPtr[3] if nArgs > 3 else 0;
  m.implId = implId;
  v.multiCount += 1;
  return true;
}

export function vtResolveMulti(vPtr: usize, fnId: i32, nArgs: i32, argTypesPtr: ptr<i32>): i32 {
  if (vPtr == 0 || nArgs <= 0 || nArgs > 4) return 0;
  let v: VtableRegistry = (vPtr as VtableRegistry);
  let bestIdx: i32 = -1;
  let ambiguous: bool = false;

  for (let i: i32 = 0; i < v.multiCount; i++) {
    let m: MultiMethodEntry = ((v.multiPtr + ((i * sizeof(MultiMethodEntry)) as usize)) as MultiMethodEntry);
    if (m.fnId != fnId || m.nArgs != nArgs) continue;
    let applicable: bool = true;
    for (let k: i32 = 0; k < nArgs; k++) {
      if (!isSubtypeOrEq(v.taxPtr, argTypesPtr[k], mmGetArg(m, k))) {
        applicable = false;
        break;
      }
    }
    if (!applicable) continue;
    if (bestIdx < 0) {
      bestIdx = i;
      ambiguous = false;
    } else {
      let best: MultiMethodEntry = ((v.multiPtr + ((bestIdx * sizeof(MultiMethodEntry)) as usize)) as MultiMethodEntry);
      if (isMoreSpecific(v.taxPtr, m, best)) {
        bestIdx = i;
        ambiguous = false;
      } else if (!isMoreSpecific(v.taxPtr, best, m)) {
        ambiguous = true;
      }
    }
  }
  if (bestIdx < 0) return 0;
  if (ambiguous) return -1;
  let win: MultiMethodEntry = ((v.multiPtr + ((bestIdx * sizeof(MultiMethodEntry)) as usize)) as MultiMethodEntry);
  return win.implId;
}

// 64-entry direct-mapped inline cache for O(1) binary Julia multiple dispatch
struct MultiCacheSlot {
  keyHash: i32;
  fnId: i32;
  t0: i32;
  t1: i32;
  implId: i32;
}

export function vtNewMultiCache(): usize {
  let cp: usize = stdAlloc(64 * sizeof(MultiCacheSlot));
  for (let i: i32 = 0; i < 64; i++) {
    let s: MultiCacheSlot = ((cp + ((i * sizeof(MultiCacheSlot)) as usize)) as MultiCacheSlot);
    s.keyHash = -1;
    s.fnId = 0;
    s.implId = 0;
  }
  return cp;
}

export function vtResolveMultiCached(vPtr: usize, cachePtr: usize, fnId: i32, t0: i32, t1: i32): i32 {
  if (cachePtr == 0) {
    let args: ptr<i32> = stdAlloc(8) as ptr<i32>;
    args[0] = t0; args[1] = t1;
    return vtResolveMulti(vPtr, fnId, 2, args);
  }
  let idx: i32 = ((fnId * 73856093) ^ (t0 * 19349663) ^ (t1 * 83492791)) & 63;
  let slot: MultiCacheSlot = ((cachePtr + ((idx * sizeof(MultiCacheSlot)) as usize)) as MultiCacheSlot);
  if (slot.keyHash == idx && slot.fnId == fnId && slot.t0 == t0 && slot.t1 == t1) {
    return slot.implId;
  }
  let args: ptr<i32> = stdAlloc(8) as ptr<i32>;
  args[0] = t0; args[1] = t1;
  let res: i32 = vtResolveMulti(vPtr, fnId, 2, args);
  slot.keyHash = idx;
  slot.fnId = fnId;
  slot.t0 = t0;
  slot.t1 = t1;
  slot.implId = res;
  return res;
}
