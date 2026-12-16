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

export fn modEnvNew(parentPtr: usize): usize {
  let ep: usize = stdAlloc(sizeof(ModEnv));
  let env: ModEnv = changetype<ModEnv>(ep);
  env.parentPtr = parentPtr;
  env.headPtr = 0;
  env.hash = parentPtr != 0 ? changetype<ModEnv>(parentPtr).hash : 216613626;
  return ep;
}

export fn modEnvSet(
  envPtr: usize,
  nameId: i32,
  flags: i32,
  hasVal: i32,
  valF64: f64,
  valExprId: i32,
  redeclareClassId: i32,
  nestedEnvPtr: usize
): void {
  let env: ModEnv = changetype<ModEnv>(envPtr);
  let nodePtr: usize = stdAlloc(sizeof(ModEntry));
  let node: ModEntry = changetype<ModEntry>(nodePtr);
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
export fn modEnvLookup(envPtr: usize, nameId: i32): usize {
  let found: usize = 0;
  let curEnv: usize = envPtr;
  while (curEnv != 0) {
    let env: ModEnv = changetype<ModEnv>(curEnv);
    let ePtr: usize = env.headPtr;
    while (ePtr != 0) {
      let e: ModEntry = changetype<ModEntry>(ePtr);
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

export fn modEnvHash(envPtr: usize): i32 {
  return envPtr != 0 ? changetype<ModEnv>(envPtr).hash : 0;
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

export fn pathPoolNew(initCap: i32): usize {
  let c: i32 = initCap > 32 ? initCap : 64;
  let pp: usize = stdAlloc(sizeof(PathPool));
  let pool: PathPool = changetype<PathPool>(pp);
  pool.count = 0;
  pool.cap = c;
  pool.nodesPtr = stdAlloc(c * sizeof(PathNode)) as ptr<PathNode>;
  return pp;
}

export fn pathIntern(poolPtr: usize, parentId: i32, nameId: i32): i32 {
  let pool: PathPool = changetype<PathPool>(poolPtr);
  if (pool.count >= pool.cap) {
    let nc: i32 = pool.cap * 2;
    let nn: ptr<PathNode> = stdAlloc(nc * sizeof(PathNode)) as ptr<PathNode>;
    memory.copy(nn as usize, pool.nodesPtr as usize, pool.count * sizeof(PathNode));
    pool.nodesPtr = nn;
    pool.cap = nc;
  }
  let id: i32 = pool.count;
  let n: PathNode = changetype<PathNode>((pool.nodesPtr as usize) + ((id * sizeof(PathNode)) as usize));
  n.parentId = parentId;
  n.nameId = nameId;
  pool.count = id + 1;
  return id;
}

export fn pathMaterialize(poolPtr: usize, pathId: i32, internerPtr: usize, outBuf: usize): void {
  if (poolPtr == 0 || pathId < 0) return;
  let pool: PathPool = changetype<PathPool>(poolPtr);
  if (pathId >= pool.count) return;
  let n: PathNode = changetype<PathNode>((pool.nodesPtr as usize) + ((pathId * sizeof(PathNode)) as usize));
  if (n.parentId >= 0) {
    pathMaterialize(poolPtr, n.parentId, internerPtr, outBuf);
    stdBufByte(outBuf, 46); // '.'
  }
  stdBufSlice(outBuf, stringInternerPtr(internerPtr, n.nameId), stringInternerLen(internerPtr, n.nameId));
}
