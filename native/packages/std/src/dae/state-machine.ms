// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronous Hybrid State Machine & Mode-Transition Lowering (SoA layout).
import { allocUninit } from "../mem/arena";
import { copyBytes } from "../mem/bytes";
import { String } from "../text/string";
import {
  DAE_EFLAG_NONE,
  DAE_EQ_WHEN,
  DAE_TYPE_INT,
  DAE_VAR_DISCRETE,
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DaeModel,
  daeEvalExpr,
} from "./dae-model";
import { daeAddVar, daeAddWhenEq, daeExprInt, daeExprVar } from "./dae-builder";

export const SM_TIMING_WEAK: i32 = 0;
export const SM_TIMING_IMMEDIATE: i32 = 1;
export const SM_RESET_NONE: i32 = 0;
export const SM_RESET_ON_TRANSITION: i32 = 1;

export class StateMachine {
  modeVarId: i32;
  initialState: i32;
  activeState: i32;
  transitionCount: i32;
  cap: i32;
  // SoA transition arrays
  trFrom: i32*;
  trTo: i32*;
  trCond: i32*;
  trPriority: i32*;
  trImmediate: i32*;
  trReset: i32*;
}

function smGrowI32(oldP: i32*, oldN: i32, newCap: i32): i32* {
  let np: i32* = 0 as i32*;
  unsafe { np = allocUninit((newCap as usize) * 4usize) as i32*; }
  if (oldN > 0) copyBytes(np as usize, oldP as usize, (oldN as usize) * 4usize);
  return np;
}

export function smNew(m: DaeModel, modeName: String, initialState: i32): StateMachine {
  let sm: StateMachine = new StateMachine();
  sm.modeVarId = daeAddVar(
    m,
    modeName,
    DAE_TYPE_INT,
    DAE_VAR_DISCRETE,
    DAE_CAUS_LOCAL,
    DAE_VFLAG_NONE,
    initialState as f64
  );
  sm.initialState = initialState;
  sm.activeState = initialState;
  sm.transitionCount = 0;
  let cap: i32 = 32;
  sm.cap = cap;
  unsafe {
    sm.trFrom = allocUninit((cap as usize) * 4usize) as i32*;
    sm.trTo = allocUninit((cap as usize) * 4usize) as i32*;
    sm.trCond = allocUninit((cap as usize) * 4usize) as i32*;
    sm.trPriority = allocUninit((cap as usize) * 4usize) as i32*;
    sm.trImmediate = allocUninit((cap as usize) * 4usize) as i32*;
    sm.trReset = allocUninit((cap as usize) * 4usize) as i32*;
  }
  return sm;
}

export function smAddTransition(
  sm: StateMachine,
  fromState: i32,
  toState: i32,
  condExpr: i32,
  priority: i32,
  immediate: i32,
  reset: i32
): i32 {
  if (sm.transitionCount >= sm.cap) {
    let nc: i32 = sm.cap * 2;
    let c: i32 = sm.transitionCount;
    sm.trFrom = smGrowI32(sm.trFrom, c, nc);
    sm.trTo = smGrowI32(sm.trTo, c, nc);
    sm.trCond = smGrowI32(sm.trCond, c, nc);
    sm.trPriority = smGrowI32(sm.trPriority, c, nc);
    sm.trImmediate = smGrowI32(sm.trImmediate, c, nc);
    sm.trReset = smGrowI32(sm.trReset, c, nc);
    sm.cap = nc;
  }
  let idx: i32 = sm.transitionCount;
  unsafe {
    sm.trFrom[idx] = fromState;
    sm.trTo[idx] = toState;
    sm.trCond[idx] = condExpr;
    sm.trPriority[idx] = priority;
    sm.trImmediate[idx] = immediate;
    sm.trReset[idx] = reset;
  }
  sm.transitionCount = idx + 1;
  return idx;
}

// Steps the state machine given boolean condition flags (condFlags[i] != 0 means transition i fires).
// Picks the highest-priority enabled transition from `activeState` (lowest priority integer wins).
export function smStep(sm: StateMachine, condFlags: i32*): i32 {
  let bestIdx: i32 = -1;
  let bestPri: i32 = 2147483647;
  for (let i: i32 = 0; i < sm.transitionCount; i += 1) {
    unsafe {
      if (sm.trFrom[i] == sm.activeState && condFlags[i] != 0) {
        let pri: i32 = sm.trPriority[i];
        if (pri < bestPri) {
          bestPri = pri;
          bestIdx = i;
        }
      }
    }
  }
  if (bestIdx >= 0) {
    unsafe { sm.activeState = sm.trTo[bestIdx]; }
  }
  return sm.activeState;
}

// Evaluates transition guard expressions directly from `m` and steps `sm`.
export function smStepEval(
  sm: StateMachine,
  m: DaeModel,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*
): i32 {
  let bestIdx: i32 = -1;
  let bestPri: i32 = 2147483647;
  for (let i: i32 = 0; i < sm.transitionCount; i += 1) {
    let fromS: i32 = -1;
    let condE: i32 = -1;
    let pri: i32 = 0;
    unsafe {
      fromS = sm.trFrom[i];
      condE = sm.trCond[i];
      pri = sm.trPriority[i];
    }
    if (fromS != sm.activeState || pri >= bestPri) continue;
    let gv: f64 = daeEvalExpr(m, condE, x, dx, t, prevX);
    if (gv != 0.0) {
      bestPri = pri;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) {
    unsafe {
      sm.activeState = sm.trTo[bestIdx];
      if ((x as usize) != 0 && sm.modeVarId >= 0 && sm.modeVarId < m.varCount) {
        x[sm.modeVarId] = sm.activeState as f64;
      }
    }
  }
  return sm.activeState;
}

// Lowers all transitions into `when cond then modeVar = toState` equations inside `m`.
export function smEmitWhenEqs(sm: StateMachine, m: DaeModel): i32 {
  for (let i: i32 = 0; i < sm.transitionCount; i += 1) {
    let condE: i32 = -1;
    let toS: i32 = 0;
    unsafe {
      condE = sm.trCond[i];
      toS = sm.trTo[i];
    }
    daeAddWhenEq(m, condE, daeExprVar(m, sm.modeVarId), daeExprInt(m, toS), DAE_EFLAG_NONE);
  }
  return sm.transitionCount;
}
