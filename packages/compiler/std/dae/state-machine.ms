// SPDX-License-Identifier: AGPL-3.0-or-later
// Synchronous Clock & State-Machine Lowering for Modelica 3.3+ & ModelScript Hybrid Models.

import { stdAlloc } from "../alloc/arena";
import { DAE_TYPE_INT, DAE_VAR_DISCRETE } from "./dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DB_EQ_WHEN,
  DaeBuilder,
  ExprId,
  VarId,
  dbAddEq,
  dbAddVar,
  dbExprInt,
  dbExprVar,
} from "./dae-builder";

export newtype SmStateId = i32;

export enum SmResetKind {
  NoReset = 0,
  ResetOnTransition = 1,
}

export enum SmTimingKind {
  Weak = 0,
  Immediate = 1,
}

export struct SmTransition {
  fromState: i32;
  toState: i32;
  condExpr: i32;
  priority: i32;
  immediate: i32;
  reset: i32;
}

export struct StateMachine {
  modeVarId: i32;
  initialState: i32;
  activeState: i32;
  transCount: i32;
  transCap: i32;
  transPtr: ptr<SmTransition>;

  createRaw(bp: usize, modeNamePtr: usize, modeNameLen: i32, initialState: SmStateId): ptr<StateMachine> {
    return smNew(bp, modeNamePtr, modeNameLen, initialState as i32) as ptr<StateMachine>;
  }

  create(b: ptr<DaeBuilder>, modeNamePtr: usize, modeNameLen: i32, initialState: SmStateId): ptr<StateMachine> {
    return smNew(b as usize, modeNamePtr, modeNameLen, initialState as i32) as ptr<StateMachine>;
  }

  addTransition(
    fromState: SmStateId,
    toState: SmStateId,
    condExpr: ExprId,
    priority: i32,
    timing: SmTimingKind,
    resetKind: SmResetKind
  ): void {
    smAddTransition(
      this as usize,
      fromState as i32,
      toState as i32,
      condExpr as i32,
      priority,
      timing as i32,
      resetKind as i32
    );
  }

  step(condFlags: ptr<i32>): SmStateId {
    return smStep(this as usize, condFlags) as SmStateId;
  }

  emitWhenEqs(b: ptr<DaeBuilder>): i32 {
    return smEmitWhenEqs(this as usize, b as usize);
  }

  currentState(): SmStateId {
    if ((this as usize) == 0) return (-1) as SmStateId;
    return this.activeState as SmStateId;
  }

  modeVar(): VarId {
    if ((this as usize) == 0) return (-1) as VarId;
    return this.modeVarId as VarId;
  }

  transitionCount(): i32 {
    if ((this as usize) == 0) return 0;
    return this.transCount;
  }
}

export function smNew(bp: usize, modeNamePtr: usize, modeNameLen: i32, initialState: i32): usize {
  let sp: usize = stdAlloc(sizeof(StateMachine));
  let sm: StateMachine = sp as StateMachine;
  sm.modeVarId = dbAddVar(
    bp,
    modeNamePtr,
    modeNameLen,
    DAE_TYPE_INT,
    DAE_VAR_DISCRETE,
    DAE_CAUS_LOCAL,
    DAE_VFLAG_NONE,
    initialState as f64
  );
  sm.initialState = initialState;
  sm.activeState = initialState;
  sm.transCount = 0;
  sm.transCap = 32;
  sm.transPtr = stdAlloc(sm.transCap * sizeof(SmTransition)) as ptr<SmTransition>;
  return sp;
}

export function smAddTransition(
  sp: usize,
  fromState: i32,
  toState: i32,
  condExpr: i32,
  priority: i32,
  immediate: i32,
  reset: i32
): void {
  let sm: StateMachine = sp as StateMachine;
  if (sm.transCount >= sm.transCap) {
    let nc: i32 = sm.transCap * 2;
    let nt: ptr<SmTransition> = stdAlloc(nc * sizeof(SmTransition)) as ptr<SmTransition>;
    memory.copy(nt as usize, sm.transPtr as usize, sm.transCount * sizeof(SmTransition));
    sm.transPtr = nt;
    sm.transCap = nc;
  }
  let t: SmTransition = ((sm.transPtr as usize) + ((sm.transCount * sizeof(SmTransition)) as usize)) as SmTransition;
  t.fromState = fromState;
  t.toState = toState;
  t.condExpr = condExpr;
  t.priority = priority;
  t.immediate = immediate;
  t.reset = reset;
  sm.transCount += 1;
}

// Steps runtime state machine given caller-evaluated condition flags condFlags[0..transCount-1].
// Returns new activeState.
export function smStep(sp: usize, condFlags: ptr<i32>): i32 {
  let sm: StateMachine = sp as StateMachine;
  let bestIdx: i32 = -1;
  let bestPrio: i32 = 2147483647;
  for (let i: i32 = 0; i < sm.transCount; i += 1) {
    let t: SmTransition = ((sm.transPtr as usize) + ((i * sizeof(SmTransition)) as usize)) as SmTransition;
    if (t.fromState == sm.activeState && condFlags[i] != 0 && t.priority < bestPrio) {
      bestPrio = t.priority;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) {
    let chosen: SmTransition = ((sm.transPtr as usize) + ((bestIdx * sizeof(SmTransition)) as usize)) as SmTransition;
    sm.activeState = chosen.toState;
  }
  return sm.activeState;
}

// Lowers transitions into DB_EQ_WHEN equations on `modeVarId`.
export function smEmitWhenEqs(sp: usize, bp: usize): i32 {
  let sm: StateMachine = sp as StateMachine;
  for (let i: i32 = 0; i < sm.transCount; i += 1) {
    let t: SmTransition = ((sm.transPtr as usize) + ((i * sizeof(SmTransition)) as usize)) as SmTransition;
    dbAddEq(bp, DB_EQ_WHEN, dbExprVar(bp, sm.modeVarId), dbExprInt(bp, t.toState), 0);
  }
  return sm.transCount;
}
