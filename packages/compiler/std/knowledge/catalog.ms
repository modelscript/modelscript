// SPDX-License-Identifier: AGPL-3.0-or-later
// Ontology Component Catalog & Semantic Blast-Radius Analysis.

import { stdAlloc } from "../alloc/arena";
import { ontoCheckConnect } from "./ontology";

const MAX_CAT_PORTS: i32 = 256;
const MAX_DEP_EDGES: i32 = 1024;

export struct CatPort {
  compId: i32;
  slotId: i32;
  symId: i32;
}

export struct CompCatalog {
  ontoPtr: usize;
  portCount: i32;
  portsPtr: ptr<CatPort>;
  edgeCount: i32;
  edgeFromPtr: ptr<i32>;
  edgeToPtr: ptr<i32>;
}

export function catNew(ontoPtr: usize): usize {
  let cp: usize = stdAlloc(sizeof(CompCatalog));
  let cat: CompCatalog = (cp as CompCatalog);
  cat.ontoPtr = ontoPtr;
  cat.portCount = 0;
  cat.portsPtr = stdAlloc(MAX_CAT_PORTS * sizeof(CatPort)) as ptr<CatPort>;
  cat.edgeCount = 0;
  cat.edgeFromPtr = stdAlloc(MAX_DEP_EDGES * 4) as ptr<i32>;
  cat.edgeToPtr = stdAlloc(MAX_DEP_EDGES * 4) as ptr<i32>;
  return cp;
}

export function catAddPort(cp: usize, compId: i32, slotId: i32, ontoSymId: i32): void {
  let cat: CompCatalog = (cp as CompCatalog);
  if (cat.portCount >= MAX_CAT_PORTS) return;
  let p: CatPort = (((cat.portsPtr as usize) + ((cat.portCount * sizeof(CatPort)) as usize)) as CatPort);
  p.compId = compId;
  p.slotId = slotId;
  p.symId = ontoSymId;
  cat.portCount += 1;
}

export function catPortsCompatible(cp: usize, portIdxA: i32, portIdxB: i32): bool {
  let cat: CompCatalog = (cp as CompCatalog);
  if (portIdxA < 0 || portIdxB < 0 || portIdxA >= cat.portCount || portIdxB >= cat.portCount) return false;
  let pa: CatPort = (((cat.portsPtr as usize) + ((portIdxA * sizeof(CatPort)) as usize)) as CatPort);
  let pb: CatPort = (((cat.portsPtr as usize) + ((portIdxB * sizeof(CatPort)) as usize)) as CatPort);
  return ontoCheckConnect(cat.ontoPtr, pa.symId, pb.symId);
}

export function catAddDependency(cp: usize, fromComp: i32, toComp: i32): void {
  let cat: CompCatalog = (cp as CompCatalog);
  if (cat.edgeCount >= MAX_DEP_EDGES) return;
  cat.edgeFromPtr[cat.edgeCount] = fromComp;
  cat.edgeToPtr[cat.edgeCount] = toComp;
  cat.edgeCount += 1;
}

// BFS from `rootComp` over dependency edges; writes impacted component IDs to outImpacted and returns count.
export function catBlastRadius(cp: usize, rootComp: i32, maxNodes: i32, outImpacted: ptr<i32>): i32 {
  let cat: CompCatalog = (cp as CompCatalog);
  let visited: ptr<i32> = stdAlloc((maxNodes if maxNodes > 16 else 16) * 4) as ptr<i32>;
  let queue: ptr<i32> = stdAlloc((maxNodes if maxNodes > 16 else 16) * 4) as ptr<i32>;
  let qHead: i32 = 0;
  let qTail: i32 = 0;
  let outCnt: i32 = 0;
  if (rootComp >= 0 && rootComp < maxNodes) {
    visited[rootComp] = 1;
    queue[qTail] = rootComp;
    qTail += 1;
  }
  while (qHead < qTail) {
    let cur: i32 = queue[qHead];
    qHead += 1;
    for (let e: i32 = 0; e < cat.edgeCount; e += 1) {
      if (cat.edgeFromPtr[e] == cur) {
        let nxt: i32 = cat.edgeToPtr[e];
        if (nxt >= 0 && nxt < maxNodes && visited[nxt] == 0) {
          visited[nxt] = 1;
          queue[qTail] = nxt;
          qTail += 1;
          outImpacted[outCnt] = nxt;
          outCnt += 1;
        }
      }
    }
  }
  return outCnt;
}
