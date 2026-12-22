// SPDX-License-Identifier: AGPL-3.0-or-later
// Ontology Component Catalog & Semantic Blast-Radius Analysis.
// Stage-0 compatible (no generics, class records, strictly unsafe-audited).
import { knAllocI32 } from "./support";
import { ontoCheckConnect } from "./ontology";

const MAX_CAT_PORTS: i32 = 256;
const MAX_DEP_EDGES: i32 = 1024;

export class CatPort {
  compId: i32;
  slotId: i32;
  symId: i32;
}

export class CompCatalog {
  ontoPtr: usize;
  portCount: i32;
  portCompPtr: i32*;
  portSlotPtr: i32*;
  portSymPtr: i32*;
  edgeCount: i32;
  edgeFromPtr: i32*;
  edgeToPtr: i32*;
}

export function catNew(ontoPtr: usize): usize {
  let cat = new CompCatalog();
  cat.ontoPtr = ontoPtr;
  cat.portCount = 0;
  cat.portCompPtr = knAllocI32(MAX_CAT_PORTS);
  cat.portSlotPtr = knAllocI32(MAX_CAT_PORTS);
  cat.portSymPtr = knAllocI32(MAX_CAT_PORTS);
  cat.edgeCount = 0;
  cat.edgeFromPtr = knAllocI32(MAX_DEP_EDGES);
  cat.edgeToPtr = knAllocI32(MAX_DEP_EDGES);
  unsafe {
    return cat as usize;
  }
}

export function catAddPort(cp: usize, compId: i32, slotId: i32, ontoSymId: i32): void {
  if (cp == 0) return;
  unsafe {
    let cat = cp as CompCatalog;
    if (cat.portCount >= MAX_CAT_PORTS) return;
    let idx: i32 = cat.portCount;
    cat.portCompPtr[idx] = compId;
    cat.portSlotPtr[idx] = slotId;
    cat.portSymPtr[idx] = ontoSymId;
    cat.portCount = idx + 1;
  }
}

export function catPortsCompatible(cp: usize, portIdxA: i32, portIdxB: i32): bool {
  if (cp == 0) return false;
  unsafe {
    let cat = cp as CompCatalog;
    if (portIdxA < 0 || portIdxB < 0 || portIdxA >= cat.portCount || portIdxB >= cat.portCount) return false;
    return ontoCheckConnect(cat.ontoPtr, cat.portSymPtr[portIdxA], cat.portSymPtr[portIdxB]);
  }
}

export function catAddDependency(cp: usize, fromComp: i32, toComp: i32): void {
  if (cp == 0) return;
  unsafe {
    let cat = cp as CompCatalog;
    if (cat.edgeCount >= MAX_DEP_EDGES) return;
    cat.edgeFromPtr[cat.edgeCount] = fromComp;
    cat.edgeToPtr[cat.edgeCount] = toComp;
    cat.edgeCount += 1;
  }
}

// BFS from `rootComp` over dependency edges; writes impacted component IDs to outImpacted and returns count.
export function catBlastRadius(cp: usize, rootComp: i32, maxNodes: i32, outImpacted: i32*): i32 {
  if (cp == 0 || maxNodes <= 0) return 0;
  unsafe {
    let cat = cp as CompCatalog;
    let cap: i32 = maxNodes if maxNodes > 16 else 16;
    let visited: i32* = knAllocI32(cap);
    let queue: i32* = knAllocI32(cap);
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
}
