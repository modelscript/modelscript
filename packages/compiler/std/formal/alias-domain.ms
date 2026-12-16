// SPDX-License-Identifier: AGPL-3.0-or-later
// Steensgaard Points-To Alias Analysis (Union-Find Disjoint Set in Linear Memory)
// Ported from packages/dsl/src/codegen/runtime/analysis/alias_domain.ts
import { alloc } from "../../stage0/arena";

export struct AliasEnv {
  parentsPtr: ptr<u32>;
  ranksPtr: ptr<u32>;
  capacity: i32;
}

export function aliasEnvNew(maxVars: i32): usize {
  let cap: i32 = maxVars > 0 ? maxVars : 64;
  let ptr: usize = alloc(sizeof(AliasEnv));
  let env: AliasEnv = changetype<AliasEnv>(ptr);
  env.parentsPtr = alloc(cap * 4) as ptr<u32>;
  env.ranksPtr = alloc(cap * 4) as ptr<u32>;
  env.capacity = cap;
  for (let i: i32 = 0; i < cap; i++) {
    env.parentsPtr[i] = i as u32;
    env.ranksPtr[i] = 0;
  }
  return ptr;
}

export function aliasFindRoot(envPtr: usize, varId: u32): u32 {
  if (envPtr == 0) return varId;
  let env: AliasEnv = changetype<AliasEnv>(envPtr);
  let id: i32 = varId as i32;
  if (id < 0 || id >= env.capacity) return varId;

  // Iterative find with path halving
  let curr: i32 = id;
  while ((env.parentsPtr[curr] as i32) != curr) {
    let p: i32 = env.parentsPtr[curr] as i32;
    let gp: i32 = env.parentsPtr[p] as i32;
    env.parentsPtr[curr] = gp as u32;
    curr = p;
  }
  return curr as u32;
}

export function aliasUnify(envPtr: usize, var1: u32, var2: u32): void {
  if (envPtr == 0) return;
  let env: AliasEnv = changetype<AliasEnv>(envPtr);
  let r1: i32 = aliasFindRoot(envPtr, var1) as i32;
  let r2: i32 = aliasFindRoot(envPtr, var2) as i32;
  if (r1 == r2 || r1 >= env.capacity || r2 >= env.capacity) return;

  let rank1: u32 = env.ranksPtr[r1];
  let rank2: u32 = env.ranksPtr[r2];
  if (rank1 < rank2) {
    env.parentsPtr[r1] = r2 as u32;
  } else if (rank1 > rank2) {
    env.parentsPtr[r2] = r1 as u32;
  } else {
    env.parentsPtr[r2] = r1 as u32;
    env.ranksPtr[r1] = rank1 + 1;
  }
}

export function aliasAreAliased(envPtr: usize, var1: u32, var2: u32): i32 {
  return aliasFindRoot(envPtr, var1) == aliasFindRoot(envPtr, var2) ? 1 : 0;
}

export function aliasEnvReset(envPtr: usize): void {
  if (envPtr == 0) return;
  let env: AliasEnv = changetype<AliasEnv>(envPtr);
  for (let i: i32 = 0; i < env.capacity; i++) {
    env.parentsPtr[i] = i as u32;
    env.ranksPtr[i] = 0;
  }
}
