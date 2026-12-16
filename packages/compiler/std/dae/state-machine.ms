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

  fn createRaw(bp: usize, modeNamePtr: usize, modeNameLen: i32, initialState: SmStateId): ptr<StateMachine> {
    return smNew(bp, modeNamePtr, modeNameLen, initialState as i32) as ptr<StateMachine>;
  }

  fn create(b: ptr<DaeBuilder>, modeNamePtr: usize, modeNameLen: i32, initialState: SmStateId): ptr<StateMachine> {
    return smNew(b as usize, modeNamePtr, modeNameLen, initialState as i32) as ptr<StateMachine>;
  }

  fn addTransition(
    self: ptr<StateMachine>,
    fromState: SmStateId,
    toState: SmStateId,
    condExpr: ExprId,
    priority: i32,
    timing: SmTimingKind,
    resetKind: SmResetKind
  ): void {
    smAddTransition(
      self as usize,
      fromState as i32,
      toState as i32,
      condExpr as i32,
      priority,
      timing as i32,
      resetKind as i32
    );
  }

  fn step(self: ptr<StateMachine>, condFlags: ptr<i32>): SmStateId {
    return smStep(self as usize, condFlags) as SmStateId;
  }

  fn emitWhenEqs(self: ptr<StateMachine>, b: ptr<DaeBuilder>): i32 {
    return smEmitWhenEqs(self as usize, b as usize);
  }

  fn currentState(self: ptr<StateMachine>): SmStateId {
    if ((self as usize) == 0) return (-1) as SmStateId;
    return self.activeState as SmStateId;
  }

  fn modeVar(self: ptr<StateMachine>): VarId {
    if ((self as usize) == 0) return (-1) as VarId;
    return self.modeVarId as VarId;
  }

  fn transitionCount(self: ptr<StateMachine>): i32 {
    if ((self as usize) == 0) return 0;
    return self.transCount;
  }
}

export fn smNew(bp: usize, modeNamePtr: usize, modeNameLen: i32, initialState: i32): usize {
  let sp: usize = stdAlloc(sizeof(StateMachine));
  let sm: StateMachine = changetype<StateMachine>(sp);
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

export fn smAddTransition(
  sp: usize,
  fromState: i32,
  toState: i32,
  condExpr: i32,
  priority: i32,
  immediate: i32,
  reset: i32
): void {
  let sm: StateMachine = changetype<StateMachine>(sp);
  if (sm.transCount >= sm.transCap) {
    let nc: i32 = sm.transCap * 2;
    let nt: ptr<SmTransition> = stdAlloc(nc * sizeof(SmTransition)) as ptr<SmTransition>;
    memory.copy(nt as usize, sm.transPtr as usize, sm.transCount * sizeof(SmTransition));
    sm.transPtr = nt;
    sm.transCap = nc;
  }
  let t: SmTransition = changetype<SmTransition>((sm.transPtr as usize) + ((sm.transCount * sizeof(SmTransition)) as usize));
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
export fn smStep(sp: usize, condFlags: ptr<i32>): i32 {
  let sm: StateMachine = changetype<StateMachine>(sp);
  let bestIdx: i32 = -1;
  let bestPrio: i32 = 2147483647;
  for (let i: i32 = 0; i < sm.transCount; i += 1) {
    let t: SmTransition = changetype<SmTransition>((sm.transPtr as usize) + ((i * sizeof(SmTransition)) as usize));
    if (t.fromState == sm.activeState && condFlags[i] != 0 && t.priority < bestPrio) {
      bestPrio = t.priority;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0) {
    let chosen: SmTransition = changetype<SmTransition>((sm.transPtr as usize) + ((bestIdx * sizeof(SmTransition)) as usize));
    sm.activeState = chosen.toState;
  }
  return sm.activeState;
}

// Lowers transitions into DB_EQ_WHEN equations on `modeVarId`.
export fn smEmitWhenEqs(sp: usize, bp: usize): i32 {
  let sm: StateMachine = changetype<StateMachine>(sp);
  for (let i: i32 = 0; i < sm.transCount; i += 1) {
    let t: SmTransition = changetype<SmTransition>((sm.transPtr as usize) + ((i * sizeof(SmTransition)) as usize));
    dbAddEq(bp, DB_EQ_WHEN, dbExprVar(bp, sm.modeVarId), dbExprInt(bp, t.toState), 0);
  }
  return sm.transCount;
}
