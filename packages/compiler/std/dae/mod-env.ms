// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic Parent-Linked Copy-on-Write ModificationEnvironment & Hierarchical PathPool.
// Shared between Modelica flattening and native ModelScript hierarchical modeling.

import { stdAlloc } from "../alloc/arena";
import { stdBufByte, stdBufSlice } from "../text/buf";
import { stringInternerLen, stringInternerPtr } from "../text/interner";

export const MOD_FLAG_NONE: i32 = 0;
export const MOD_FLAG_FINAL: i32 = 1;
export const MOD_FLAG_EACH: i32 = 2;
export const MOD_FLAG_REDECLARE: i32 = 4;
export const MOD_FLAG_REPLACEABLE: i32 = 8;

export struct ModEntry {
  nameId: i32;
  flags: i32;
  hasVal: i32;
  valF64: f64;
  valExprId: i32;
  redeclareClassId: i32;
  nestedEnvPtr: usize;
  nextPtr: usize;
}

export struct ModEnv {
  parentPtr: usize;
  headPtr: usize;
  hash: i32;
}

export function modEnvNew(parentPtr: usize): usize {
  let ep: usize = stdAlloc(sizeof(ModEnv));
  let env: ModEnv = ep as ModEnv;
  env.parentPtr = parentPtr;
  env.headPtr = 0;
  env.hash = (parentPtr as ModEnv).hash if parentPtr != 0 else 216613626;
  return ep;
}

export function modEnvSet(
  envPtr: usize,
  nameId: i32,
  flags: i32,
  hasVal: i32,
  valF64: f64,
  valExprId: i32,
  redeclareClassId: i32,
  nestedEnvPtr: usize
): void {
  let env: ModEnv = envPtr as ModEnv;
  let nodePtr: usize = stdAlloc(sizeof(ModEntry));
  let node: ModEntry = nodePtr as ModEntry;
  node.nameId = nameId;
  node.flags = flags;
  node.hasVal = hasVal;
  node.valF64 = valF64;
  node.valExprId = valExprId;
  node.redeclareClassId = redeclareClassId;
  node.nestedEnvPtr = nestedEnvPtr;
  node.nextPtr = env.headPtr;
  env.headPtr = nodePtr;
  env.hash = ((env.hash * 16777619) ^ nameId ^ (valExprId * 31) ^ (redeclareClassId * 131)) & 0x7FFFFFFF;
}

// Walks parent-linked frames (innermost wins unless an outer frame is marked FINAL).
export function modEnvLookup(envPtr: usize, nameId: i32): usize {
  let found: usize = 0;
  let curEnv: usize = envPtr;
  while (curEnv != 0) {
    let env: ModEnv = curEnv as ModEnv;
    let ePtr: usize = env.headPtr;
    while (ePtr != 0) {
      let e: ModEntry = ePtr as ModEntry;
      if (e.nameId == nameId) {
        if (found == 0 || (e.flags & MOD_FLAG_FINAL) != 0) found = ePtr;
        break;
      }
      ePtr = e.nextPtr;
    }
    curEnv = env.parentPtr;
  }
  return found;
}

export function modEnvHash(envPtr: usize): i32 {
  return (envPtr as ModEnv).hash if envPtr != 0 else 0;
}

// Hierarchical PathPool: interns (parentPathId, localNameId) -> pathId without string concat.
export struct PathNode {
  parentId: i32;
  nameId: i32;
}

export struct PathPool {
  count: i32;
  cap: i32;
  nodesPtr: ptr<PathNode>;
}

export function pathPoolNew(initCap: i32): usize {
  let c: i32 = initCap if initCap > 32 else 64;
  let pp: usize = stdAlloc(sizeof(PathPool));
  let pool: PathPool = pp as PathPool;
  pool.count = 0;
  pool.cap = c;
  pool.nodesPtr = stdAlloc(c * sizeof(PathNode)) as ptr<PathNode>;
  return pp;
}

export function pathIntern(poolPtr: usize, parentId: i32, nameId: i32): i32 {
  let pool: PathPool = poolPtr as PathPool;
  if (pool.count >= pool.cap) {
    let nc: i32 = pool.cap * 2;
    let nn: ptr<PathNode> = stdAlloc(nc * sizeof(PathNode)) as ptr<PathNode>;
    memory.copy(nn as usize, pool.nodesPtr as usize, pool.count * sizeof(PathNode));
    pool.nodesPtr = nn;
    pool.cap = nc;
  }
  let id: i32 = pool.count;
  let n: PathNode = ((pool.nodesPtr as usize) + ((id * sizeof(PathNode)) as usize)) as PathNode;
  n.parentId = parentId;
  n.nameId = nameId;
  pool.count = id + 1;
  return id;
}

export function pathMaterialize(poolPtr: usize, pathId: i32, internerPtr: usize, outBuf: usize): void {
  if (poolPtr == 0 || pathId < 0) return;
  let pool: PathPool = poolPtr as PathPool;
  if (pathId >= pool.count) return;
  let n: PathNode = ((pool.nodesPtr as usize) + ((pathId * sizeof(PathNode)) as usize)) as PathNode;
  if (n.parentId >= 0) {
    pathMaterialize(poolPtr, n.parentId, internerPtr, outBuf);
    stdBufByte(outBuf, 46); // '.'
  }
  stdBufSlice(outBuf, stringInternerPtr(internerPtr, n.nameId), stringInternerLen(internerPtr, n.nameId));
}
