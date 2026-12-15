// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-Time & Runtime Dependency Injection Container:
// Supports @Managed, @Module, @Provide(initMethod, destroyMethod), @Inject,
// @Singleton / @Transient, @Default, and @Named("...") with TaxonomyIndex + Tarjan SCC.

import { stdAlloc } from "../alloc/arena";
import { symStrEq } from "../../dsl/sym";
import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "../formal/taxonomy";
import { topoAddEdge, topoNew, topoTarjanScc } from "../graph/topology";

export const DI_SCOPE_SINGLETON: i32 = 0;
export const DI_SCOPE_TRANSIENT: i32 = 1;

const DI_MAX_PROVIDERS: i32 = 128;
const DI_MAX_DEPS: i32 = 256;

export struct DiProvider {
  typeId: i32;
  namePtr: usize;
  nameLen: i32;
  scope: i32;
  isDefault: i32;
  factoryId: i32;
  initId: i32;
  destroyId: i32;
  hasCached: i32;
  cachedInstance: usize;
}

struct DiDepEdge {
  consumerProvId: i32;
  reqTypeId: i32;
  reqNamePtr: usize;
  reqNameLen: i32;
}

export struct DiContainer {
  taxPtr: usize;
  providerCount: i32;
  providersPtr: usize;
  depCount: i32;
  depsPtr: usize;
  destroyCount: i32;
  destroyOrderPtr: usize;
}

export fn diNew(): usize {
  let cp: usize = stdAlloc(sizeof(DiContainer));
  let c: DiContainer = changetype<DiContainer>(cp);
  c.taxPtr = taxNew(DI_MAX_PROVIDERS);
  c.providerCount = 0;
  c.providersPtr = stdAlloc(DI_MAX_PROVIDERS * sizeof(DiProvider));
  c.depCount = 0;
  c.depsPtr = stdAlloc(DI_MAX_DEPS * sizeof(DiDepEdge));
  c.destroyCount = 0;
  c.destroyOrderPtr = stdAlloc(DI_MAX_PROVIDERS * 4);
  return cp;
}

export fn diAddSubtype(diPtr: usize, parentType: i32, childType: i32): bool {
  if (diPtr == 0) return false;
  return taxAddSubtype(changetype<DiContainer>(diPtr).taxPtr, parentType, childType);
}

export fn diFinalize(diPtr: usize): void {
  if (diPtr == 0) return;
  taxComputeIntervals(changetype<DiContainer>(diPtr).taxPtr);
}

export fn diRegister(
  diPtr: usize,
  typeId: i32,
  namePtr: usize,
  nameLen: i32,
  scope: i32,
  isDefault: i32,
  factoryId: i32,
  initId: i32,
  destroyId: i32
): i32 {
  if (diPtr == 0) return -1;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  if (c.providerCount >= DI_MAX_PROVIDERS) return -1;
  let id: i32 = c.providerCount;
  c.providerCount += 1;
  let p: DiProvider = changetype<DiProvider>(c.providersPtr + ((id * sizeof(DiProvider)) as usize));
  p.typeId = typeId;
  p.namePtr = namePtr;
  p.nameLen = nameLen;
  p.scope = scope;
  p.isDefault = isDefault;
  p.factoryId = factoryId;
  p.initId = initId;
  p.destroyId = destroyId;
  p.hasCached = 0;
  p.cachedInstance = 0;
  return id;
}

export fn diAddDependency(
  diPtr: usize,
  consumerProvId: i32,
  reqTypeId: i32,
  reqNamePtr: usize,
  reqNameLen: i32
): bool {
  if (diPtr == 0 || consumerProvId < 0) return false;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  if (c.depCount >= DI_MAX_DEPS) return false;
  let e: DiDepEdge = changetype<DiDepEdge>(c.depsPtr + ((c.depCount * sizeof(DiDepEdge)) as usize));
  e.consumerProvId = consumerProvId;
  e.reqTypeId = reqTypeId;
  e.reqNamePtr = reqNamePtr;
  e.reqNameLen = reqNameLen;
  c.depCount += 1;
  return true;
}

// Resolve provider by type (+ subtype via TaxonomyIndex) and optional @Named qualifier.
// Returns providerId >= 0, -1 if missing, or -2 if ambiguous.
export fn diResolve(diPtr: usize, reqTypeId: i32, reqNamePtr: usize, reqNameLen: i32): i32 {
  if (diPtr == 0) return -1;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  let matchCount: i32 = 0;
  let lastMatch: i32 = -1;
  let defaultCount: i32 = 0;
  let defaultMatch: i32 = -1;

  for (let i: i32 = 0; i < c.providerCount; i++) {
    let p: DiProvider = changetype<DiProvider>(c.providersPtr + ((i * sizeof(DiProvider)) as usize));
    let tyOk: bool = p.typeId == reqTypeId || taxIsSubtype(c.taxPtr, p.typeId, reqTypeId);
    if (!tyOk) continue;
    if (reqNameLen > 0) {
      if (p.nameLen <= 0 || !symStrEq(p.namePtr, p.nameLen, reqNamePtr, reqNameLen)) continue;
    }
    matchCount += 1;
    lastMatch = i;
    if (p.isDefault != 0) {
      defaultCount += 1;
      defaultMatch = i;
    }
  }

  if (matchCount == 0) return -1;
  if (matchCount == 1) return lastMatch;
  if (defaultCount == 1) return defaultMatch;
  return -2; // Ambiguous
}

// Collection / Multi-Bean Injection: gather all matching subtype providers into outProvIds[0..maxOut-1].
export fn diResolveAll(diPtr: usize, reqTypeId: i32, outProvIds: ptr<i32>, maxOut: i32): i32 {
  if (diPtr == 0 || maxOut <= 0) return 0;
  diFinalize(diPtr);
  let c: DiContainer = changetype<DiContainer>(diPtr);
  let found: i32 = 0;
  for (let i: i32 = 0; i < c.providerCount; i++) {
    let p: DiProvider = changetype<DiProvider>(c.providersPtr + ((i * sizeof(DiProvider)) as usize));
    if (p.typeId == reqTypeId || taxIsSubtype(c.taxPtr, p.typeId, reqTypeId)) {
      if (found < maxOut) {
        outProvIds[found] = i;
        found += 1;
      }
    }
  }
  return found;
}

// Verify all dependencies resolve unambiguously and graph is acyclic (Tarjan SCC).
export fn diVerifyGraph(diPtr: usize): bool {
  if (diPtr == 0) return false;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  diFinalize(diPtr);
  if (c.providerCount <= 0) return true;

  let topo: usize = topoNew(c.providerCount, c.depCount + 4);
  for (let i: i32 = 0; i < c.depCount; i++) {
    let e: DiDepEdge = changetype<DiDepEdge>(c.depsPtr + ((i * sizeof(DiDepEdge)) as usize));
    let targetProv: i32 = diResolve(diPtr, e.reqTypeId, e.reqNamePtr, e.reqNameLen);
    if (targetProv < 0) return false;
    if (targetProv == e.consumerProvId) return false; // Self-cycle
    topoAddEdge(topo, e.consumerProvId, targetProv);
  }
  let scc: ptr<i32> = stdAlloc(c.providerCount * 4) as ptr<i32>;
  let sccCount: i32 = topoTarjanScc(topo, scc);
  // In a DAG with N nodes, Tarjan SCC produces exactly N singleton SCCs
  return sccCount == c.providerCount;
}

export fn diHasCached(diPtr: usize, provId: i32): bool {
  if (diPtr == 0 || provId < 0) return false;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  if (provId >= c.providerCount) return false;
  let p: DiProvider = changetype<DiProvider>(c.providersPtr + ((provId * sizeof(DiProvider)) as usize));
  return p.scope == DI_SCOPE_SINGLETON && p.hasCached != 0;
}

export fn diGetCached(diPtr: usize, provId: i32): usize {
  if (diPtr == 0 || provId < 0) return 0;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  if (provId >= c.providerCount) return 0;
  let p: DiProvider = changetype<DiProvider>(c.providersPtr + ((provId * sizeof(DiProvider)) as usize));
  return p.cachedInstance;
}

@unsafe
export fn diSetCached(diPtr: usize, provId: i32, instPtr: usize): void {
  if (diPtr == 0 || provId < 0) return;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  if (provId >= c.providerCount) return;
  let p: DiProvider = changetype<DiProvider>(c.providersPtr + ((provId * sizeof(DiProvider)) as usize));
  if (p.scope == DI_SCOPE_SINGLETON) {
    if (p.hasCached == 0 && p.destroyId > 0 && c.destroyCount < DI_MAX_PROVIDERS) {
      store<i32>(c.destroyOrderPtr + ((c.destroyCount * 4) as usize), p.destroyId);
      c.destroyCount += 1;
    }
    p.hasCached = 1;
    p.cachedInstance = instPtr;
  }
}

export fn diDestroyCount(diPtr: usize): i32 {
  if (diPtr == 0) return 0;
  return changetype<DiContainer>(diPtr).destroyCount;
}

// Returns destroyId in LIFO order (idx = 0..destroyCount-1)
@unsafe
export fn diGetDestroyLifo(diPtr: usize, idx: i32): i32 {
  if (diPtr == 0 || idx < 0) return 0;
  let c: DiContainer = changetype<DiContainer>(diPtr);
  if (idx >= c.destroyCount) return 0;
  let revIdx: i32 = (c.destroyCount - 1) - idx;
  return load<i32>(c.destroyOrderPtr + ((revIdx * 4) as usize));
}
