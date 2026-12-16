// SPDX-License-Identifier: AGPL-3.0-or-later
// Incremental Salsa-Backed Control-Plane Service, Mount & Device-Route Registry.
// Backed by std/incremental/query.ms for O(1) demand-driven memoization and selective invalidation.
import { stdAlloc } from "../../alloc/arena";
import {
  QUERY_DUR_LOW,
  queryBeginCompute,
  queryBumpStructureRevision,
  queryCheckMemo,
  queryDbRevision,
  queryDependOnName,
  queryEndCompute,
  queryGetInputPtr,
  queryHashHi,
  queryHashLo,
  queryInvalidateByName,
  queryMemoValPtr,
  queryNew,
  querySetInput,
} from "../../incremental/query";
import {
  CAP_HANDLE_INVALID,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_OK,
  memCopy,
  memZero,
} from "../core/types";

export const REG_STATUS_EMPTY: i32 = 0;
export const REG_STATUS_ACTIVE: i32 = 1;
export const REG_STATUS_UNREGISTERED: i32 = 2;

export const REG_MAX_NAME_LEN: i32 = 64;
export const REG_DEFAULT_CAP: i32 = 128;
const REG_QUERY_KIND_RESOLVE: i32 = 1;
const REG_DEFAULT_SLAB_BYTES: i32 = 16384;

export struct ServiceEndpointEntry {
  endpointObjId: i32;
  capHandle: i32;
  generation: i32;
  status: i32;
}

export struct RegistrySlot {
  used: i32;
  nameHashLo: i32;
  nameHashHi: i32;
  nameLen: i32;
  endpointObjId: i32;
  capHandle: i32;
  generation: i32;
  status: i32;
}

export struct ServiceRegistry {
  dbPtr: usize;
  slotsPtr: usize;
  namesBufPtr: usize;
  tmpEntryBufPtr: usize;
  maxEntries: i32;
  slotCount: i32;
  activeCount: i32;
  cacheHits: i32;
  recomputes: i32;
}

function align8I32(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return a < 8 ? 8 : a;
}

@unsafe
function regNamesEqual(aPtr: usize, bPtr: usize, len: i32): bool {
  if (aPtr == 0 || bPtr == 0 || len <= 0) return false;
  if (aPtr == bPtr) return true;
  for (let i: i32 = 0; i < len; i++) {
    if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) {
      return false;
    }
  }
  return true;
}

function slotAt(reg: ServiceRegistry, idx: i32): RegistrySlot {
  return changetype<RegistrySlot>(reg.slotsPtr + ((idx * sizeof(RegistrySlot)) as usize));
}

function slotNamePtr(reg: ServiceRegistry, idx: i32): usize {
  return reg.namesBufPtr + ((idx * REG_MAX_NAME_LEN) as usize);
}

@unsafe
function findSlot(reg: ServiceRegistry, namePtr: usize, nameLen: i32, hLo: i32, hHi: i32): i32 {
  for (let i: i32 = 0; i < reg.slotCount; i++) {
    let sl: RegistrySlot = slotAt(reg, i);
    if (
      sl.used != 0 &&
      sl.nameLen == nameLen &&
      sl.nameHashLo == hLo &&
      sl.nameHashHi == hHi &&
      regNamesEqual(slotNamePtr(reg, i), namePtr, nameLen)
    ) {
      return i;
    }
  }
  return -1;
}

@unsafe
function writeEntryBuf(
  bufPtr: usize,
  endpointObjId: i32,
  capHandle: i32,
  generation: i32,
  status: i32
): void {
  let e: ServiceEndpointEntry = changetype<ServiceEndpointEntry>(bufPtr);
  e.endpointObjId = endpointObjId;
  e.capHandle = capHandle;
  e.generation = generation;
  e.status = status;
}

export fn registryRequiredBytes(maxEntries: i32): i32 {
  let cap: i32 = maxEntries > 0 ? maxEntries : REG_DEFAULT_CAP;
  return align8I32(sizeof(ServiceRegistry)) +
    align8I32(cap * sizeof(RegistrySlot)) +
    align8I32(cap * REG_MAX_NAME_LEN) +
    align8I32(sizeof(ServiceEndpointEntry));
}

@unsafe
export fn registryInitAt(regPtr: usize, maxEntries: i32): usize {
  if (regPtr == 0) return 0;
  let cap: i32 = maxEntries > 0 ? maxEntries : REG_DEFAULT_CAP;
  let totalBytes: i32 = registryRequiredBytes(cap);
  memZero(regPtr, totalBytes);

  let offSlots: i32 = align8I32(sizeof(ServiceRegistry));
  let offNames: i32 = offSlots + align8I32(cap * sizeof(RegistrySlot));
  let offTmp: i32 = offNames + align8I32(cap * REG_MAX_NAME_LEN);

  let reg: ServiceRegistry = changetype<ServiceRegistry>(regPtr);
  reg.dbPtr = queryNew(REG_DEFAULT_SLAB_BYTES);
  reg.slotsPtr = regPtr + (offSlots as usize);
  reg.namesBufPtr = regPtr + (offNames as usize);
  reg.tmpEntryBufPtr = regPtr + (offTmp as usize);
  reg.maxEntries = cap;
  reg.slotCount = 0;
  reg.activeCount = 0;
  reg.cacheHits = 0;
  reg.recomputes = 0;
  return regPtr;
}

@unsafe
export fn registryNew(maxEntries: i32): usize {
  let cap: i32 = maxEntries > 0 ? maxEntries : REG_DEFAULT_CAP;
  let memPtr: usize = stdAlloc(registryRequiredBytes(cap));
  return registryInitAt(memPtr, cap);
}

@unsafe
export fn registryRegister(
  regPtr: usize,
  namePtr: usize,
  nameLen: i32,
  endpointObjId: i32,
  capHandle: i32
): i32 {
  if (regPtr == 0 || namePtr == 0 || nameLen <= 0 || nameLen > REG_MAX_NAME_LEN) {
    return KERR_INVAL;
  }
  let reg: ServiceRegistry = changetype<ServiceRegistry>(regPtr);
  if (reg.dbPtr == 0) return KERR_INVAL;

  let hLo: i32 = queryHashLo(namePtr, nameLen);
  let hHi: i32 = queryHashHi(namePtr, nameLen);
  let slotIdx: i32 = findSlot(reg, namePtr, nameLen, hLo, hHi);

  if (slotIdx < 0) {
    if (reg.slotCount >= reg.maxEntries) return KERR_NOSPC;
    slotIdx = reg.slotCount;
    reg.slotCount = slotIdx + 1;
    let dstName: usize = slotNamePtr(reg, slotIdx);
    memCopy(dstName, namePtr, nameLen);
  }

  let sl: RegistrySlot = slotAt(reg, slotIdx);
  let wasActive: bool = sl.used != 0 && sl.status == REG_STATUS_ACTIVE;
  sl.used = 1;
  sl.nameHashLo = hLo;
  sl.nameHashHi = hHi;
  sl.nameLen = nameLen;
  sl.endpointObjId = endpointObjId;
  sl.capHandle = capHandle;
  sl.generation += 1;
  sl.status = REG_STATUS_ACTIVE;
  if (!wasActive) {
    reg.activeCount += 1;
  }

  writeEntryBuf(
    reg.tmpEntryBufPtr,
    sl.endpointObjId,
    sl.capHandle,
    sl.generation,
    sl.status
  );
  querySetInput(
    reg.dbPtr,
    slotIdx,
    reg.tmpEntryBufPtr,
    sizeof(ServiceEndpointEntry),
    QUERY_DUR_LOW
  );
  queryInvalidateByName(reg.dbPtr, namePtr, nameLen);
  return sl.generation;
}

@unsafe
export fn registryUnregister(regPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (regPtr == 0 || namePtr == 0 || nameLen <= 0 || nameLen > REG_MAX_NAME_LEN) {
    return KERR_INVAL;
  }
  let reg: ServiceRegistry = changetype<ServiceRegistry>(regPtr);
  if (reg.dbPtr == 0) return KERR_INVAL;

  let hLo: i32 = queryHashLo(namePtr, nameLen);
  let hHi: i32 = queryHashHi(namePtr, nameLen);
  let slotIdx: i32 = findSlot(reg, namePtr, nameLen, hLo, hHi);
  if (slotIdx < 0) return KERR_NOENT;

  let sl: RegistrySlot = slotAt(reg, slotIdx);
  if (sl.status != REG_STATUS_ACTIVE) return KERR_NOENT;

  sl.endpointObjId = -1;
  sl.capHandle = CAP_HANDLE_INVALID;
  sl.generation += 1;
  sl.status = REG_STATUS_UNREGISTERED;
  if (reg.activeCount > 0) {
    reg.activeCount -= 1;
  }

  writeEntryBuf(
    reg.tmpEntryBufPtr,
    sl.endpointObjId,
    sl.capHandle,
    sl.generation,
    sl.status
  );
  querySetInput(
    reg.dbPtr,
    slotIdx,
    reg.tmpEntryBufPtr,
    sizeof(ServiceEndpointEntry),
    QUERY_DUR_LOW
  );
  queryInvalidateByName(reg.dbPtr, namePtr, nameLen);
  return KERR_OK;
}

@unsafe
export fn registryResolve(regPtr: usize, namePtr: usize, nameLen: i32): usize {
  if (regPtr == 0 || namePtr == 0 || nameLen <= 0 || nameLen > REG_MAX_NAME_LEN) {
    return 0;
  }
  let reg: ServiceRegistry = changetype<ServiceRegistry>(regPtr);
  if (reg.dbPtr == 0) return 0;

  let hLo: i32 = queryHashLo(namePtr, nameLen);
  let hHi: i32 = queryHashHi(namePtr, nameLen);
  let slotIdx: i32 = findSlot(reg, namePtr, nameLen, hLo, hHi);
  if (slotIdx < 0) return 0;

  let memoIdx: i32 = queryCheckMemo(reg.dbPtr, REG_QUERY_KIND_RESOLVE, slotIdx);
  if (memoIdx >= 0) {
    reg.cacheHits += 1;
    let cachedPtr: usize = queryMemoValPtr(reg.dbPtr, memoIdx);
    if (cachedPtr == 0) return 0;
    let cached: ServiceEndpointEntry = changetype<ServiceEndpointEntry>(cachedPtr);
    return cached.status == REG_STATUS_ACTIVE ? cachedPtr : 0;
  }

  reg.recomputes += 1;
  let compIdx: i32 = queryBeginCompute(reg.dbPtr, REG_QUERY_KIND_RESOLVE, slotIdx);
  if (compIdx < 0) return 0;

  let inPtr: usize = queryGetInputPtr(reg.dbPtr, slotIdx);
  queryDependOnName(reg.dbPtr, namePtr, nameLen);

  if (inPtr != 0) {
    memCopy(reg.tmpEntryBufPtr, inPtr, sizeof(ServiceEndpointEntry));
  } else {
    writeEntryBuf(
      reg.tmpEntryBufPtr,
      -1,
      CAP_HANDLE_INVALID,
      0,
      REG_STATUS_EMPTY
    );
  }

  let doneIdx: i32 = queryEndCompute(
    reg.dbPtr,
    compIdx,
    reg.tmpEntryBufPtr,
    sizeof(ServiceEndpointEntry)
  );
  if (doneIdx < 0) return 0;
  let outPtr: usize = queryMemoValPtr(reg.dbPtr, doneIdx);
  if (outPtr == 0) return 0;
  let out: ServiceEndpointEntry = changetype<ServiceEndpointEntry>(outPtr);
  return out.status == REG_STATUS_ACTIVE ? outPtr : 0;
}

@unsafe
export fn registryResolveInto(
  regPtr: usize,
  namePtr: usize,
  nameLen: i32,
  outEntryPtr: usize
): i32 {
  if (outEntryPtr == 0) return KERR_INVAL;
  let ptr: usize = registryResolve(regPtr, namePtr, nameLen);
  if (ptr == 0) return KERR_NOENT;
  memCopy(outEntryPtr, ptr, sizeof(ServiceEndpointEntry));
  return KERR_OK;
}

export fn registryBumpRevision(regPtr: usize): i32 {
  if (regPtr == 0) return 0;
  let reg: ServiceRegistry = changetype<ServiceRegistry>(regPtr);
  if (reg.dbPtr == 0) return 0;
  return queryBumpStructureRevision(reg.dbPtr);
}

export fn registryInvalidateName(regPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (regPtr == 0 || namePtr == 0 || nameLen <= 0) return 0;
  let reg: ServiceRegistry = changetype<ServiceRegistry>(regPtr);
  if (reg.dbPtr == 0) return 0;
  return queryInvalidateByName(reg.dbPtr, namePtr, nameLen);
}

export fn registryRevision(regPtr: usize): i32 {
  if (regPtr == 0) return 0;
  let reg: ServiceRegistry = changetype<ServiceRegistry>(regPtr);
  if (reg.dbPtr == 0) return 0;
  return queryDbRevision(reg.dbPtr);
}

export fn registryCacheHits(regPtr: usize): i32 {
  if (regPtr == 0) return 0;
  return changetype<ServiceRegistry>(regPtr).cacheHits;
}

export fn registryRecomputes(regPtr: usize): i32 {
  if (regPtr == 0) return 0;
  return changetype<ServiceRegistry>(regPtr).recomputes;
}

export fn registryActiveCount(regPtr: usize): i32 {
  if (regPtr == 0) return 0;
  return changetype<ServiceRegistry>(regPtr).activeCount;
}
