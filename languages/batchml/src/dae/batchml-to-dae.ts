// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/batchml — Direct Linear-Memory DAE Arena Lowering for ISA-88 Master Recipes.
 *
 * Compiles BatchML MasterRecipe phases, steps, transitions, and formula parameters into
 * ModelScript's zero-GC DAEBuilder discrete state-machine variables and ArenaStateMachine:
 *   1. Discrete state selector variable: recipe_<id>_state (Integer, Discrete)
 *   2. Continuous step dwell timer: recipe_<id>_phase_time (Real, Continuous)
 *   3. Per-step active flags (step_<id>_active, Boolean, Discrete) & durations (step_<id>_duration, Parameter)
 *   4. Per-transition firing guards (trans_<id>_fired, Boolean, Discrete)
 *   5. Next-state multiplexer equation & synchronous ArenaStateMachine registration
 */

import {
  type ArenaStateMachine,
  type ArenaStateMachineState,
  type ArenaStateMachineTransition,
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  Variability,
  VarType,
} from "@modelscript/runtime";
import type { BatchmlDocument } from "../types.js";

export interface BatchmlDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "unnamed";
}

export function lowerBatchmlToDae(doc: BatchmlDocument, options?: BatchmlDaeOptions): DAEBuilder {
  const firstRecipe = doc.recipes[0];
  const rawName = options?.modelName ?? (firstRecipe?.id || "BatchmlMasterRecipe");
  const modelName = sanitizeId(rawName);
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const usedNames = new Set<string>();
  const uniqueVarName = (base: string): string => {
    let candidate = base;
    let idx = 1;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${idx++}`;
    }
    usedNames.add(candidate);
    return candidate;
  };

  for (const recipe of doc.recipes) {
    const rLabel = sanitizeId(recipe.id || "Recipe");

    // 1. Formula / Recipe numeric parameters
    for (const p of recipe.parameters) {
      if (typeof p.value === "number" && Number.isFinite(p.value)) {
        const pVar = dae.addVariable(
          uniqueVarName(`param_${rLabel}_${sanitizeId(p.id)}`),
          VarType.Real,
          Variability.Parameter,
          Causality.Local,
          p.value,
        );
        dae.addEquation(EqKind.Simple, dae.addName(pVar), dae.addRealLiteral(p.value));
      }
    }

    // 2. Step index mapping (1-based discrete state encoding)
    const stepIndexMap = new Map<string, number>();
    recipe.steps.forEach((s, idx) => {
      if (s.id && !stepIndexMap.has(s.id)) {
        stepIndexMap.set(s.id, idx + 1);
      }
    });

    const explicitInit = recipe.steps.find(
      (s) =>
        s.recipeElementType?.toLowerCase() === "begin" ||
        s.id.toLowerCase() === "begin" ||
        s.id.toLowerCase() === "start" ||
        s.id.toLowerCase() === "init",
    );
    const initStepId = explicitInit?.id ?? recipe.steps[0]?.id ?? "Init";
    const initCode = stepIndexMap.get(initStepId) ?? 1;

    // 3. Discrete state selector & continuous phase dwell timer
    const stateVar = dae.addVariable(
      uniqueVarName(`recipe_${rLabel}_state`),
      VarType.Integer,
      Variability.Discrete,
      Causality.Local,
      initCode,
    );
    const timerVar = dae.addVariable(
      uniqueVarName(`recipe_${rLabel}_phase_time`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      0.0,
    );
    dae.addEquation(EqKind.Simple, dae.addDer(timerVar), dae.addRealLiteral(1.0));

    // 4. Per-step active boolean indicators & duration parameters
    const stepActiveVar = new Map<string, number>();
    const stepDurationVar = new Map<string, number>();
    const smStates: ArenaStateMachineState[] = [];

    const smNameId = dae.interner.intern(rLabel);
    const initNameId = dae.interner.intern(initStepId);
    const smId = dae.addStateMachine(smNameId, initNameId);
    const stateIdMap = new Map<string, number>();

    for (const step of recipe.steps) {
      const sLabel = sanitizeId(step.id || "Step");
      const code = stepIndexMap.get(step.id) ?? 1;
      const isInit = step.id === initStepId;

      const activeVar = dae.addVariable(
        uniqueVarName(`step_${sLabel}_active`),
        VarType.Boolean,
        Variability.Discrete,
        Causality.Local,
        isInit ? 1 : 0,
      );
      stepActiveVar.set(step.id, activeVar);
      const isActiveEq = dae.addBinaryExpr(BinOp.Eq, dae.addName(stateVar), dae.addIntLiteral(code));
      dae.addEquation(EqKind.Simple, dae.addName(activeVar), isActiveEq);

      const durVal = step.durationSeconds && step.durationSeconds > 0 ? step.durationSeconds : 10.0;
      const durVar = dae.addVariable(
        uniqueVarName(`step_${sLabel}_duration`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        durVal,
      );
      stepDurationVar.set(step.id, durVar);
      dae.addEquation(EqKind.Simple, dae.addName(durVar), dae.addRealLiteral(durVal));

      const stNameId = dae.interner.intern(step.id);
      const stId = dae.addState(smId, stNameId);
      stateIdMap.set(step.id, stId);

      smStates.push({
        name: step.id,
        equations: [],
        variables: [],
        stateMachines: [],
        varIndices: [activeVar, durVar],
      });
    }

    // 5. Transitions: discrete firing guards + ArenaStateMachine transitions
    const smTransitions: ArenaStateMachineTransition[] = [];
    const transitionBranches: { guardVar: number; toCode: number }[] = [];

    for (let tIdx = 0; tIdx < recipe.transitions.length; tIdx++) {
      const trans = recipe.transitions[tIdx]!;
      const tLabel = sanitizeId(trans.id || `T_${tIdx + 1}`);
      const guardVar = dae.addVariable(
        uniqueVarName(`trans_${tLabel}_fired`),
        VarType.Boolean,
        Variability.Discrete,
        Causality.Local,
        0,
      );

      // Build guard expression from FromID step active status & phase timer threshold
      let fromActiveExpr: number | null = null;
      let firstDurVar: number | undefined;
      for (const fId of trans.fromIds) {
        const aVar = stepActiveVar.get(fId);
        if (aVar !== undefined) {
          const term = dae.addName(aVar);
          fromActiveExpr = fromActiveExpr === null ? term : dae.addBinaryExpr(BinOp.And, fromActiveExpr, term);
          if (firstDurVar === undefined) firstDurVar = stepDurationVar.get(fId);
        }
      }

      let condExpr: number;
      if (fromActiveExpr !== null && firstDurVar !== undefined) {
        const timerReady = dae.addBinaryExpr(BinOp.Gte, dae.addName(timerVar), dae.addName(firstDurVar));
        condExpr = dae.addBinaryExpr(BinOp.And, fromActiveExpr, timerReady);
      } else if (fromActiveExpr !== null) {
        condExpr = fromActiveExpr;
      } else {
        condExpr = dae.addBoolLiteral(false);
      }

      dae.addEquation(EqKind.Simple, dae.addName(guardVar), condExpr);

      const primaryTo = trans.toIds[0];
      const toCode = primaryTo ? stepIndexMap.get(primaryTo) : undefined;
      if (toCode !== undefined) {
        transitionBranches.push({ guardVar, toCode });
      }

      for (const fId of trans.fromIds) {
        for (const toId of trans.toIds) {
          const fStId = stateIdMap.get(fId);
          const tStId = stateIdMap.get(toId);
          if (fStId !== undefined && tStId !== undefined) {
            dae.addTransition(smId, fStId, tStId, condExpr, 0, tIdx);
          }
          smTransitions.push({
            fromState: fId,
            toState: toId,
            conditionExprId: condExpr,
            immediate: false,
            reset: true,
            synchronize: false,
            priority: tIdx,
          });
        }
      }
    }

    // 6. Governing discrete next-state multiplexer equation for recipe_<id>_state
    let nextStateExpr = dae.addPreExpr(dae.addName(stateVar));
    for (let i = transitionBranches.length - 1; i >= 0; i--) {
      const br = transitionBranches[i]!;
      nextStateExpr = dae.addIfElse(dae.addName(br.guardVar), dae.addIntLiteral(br.toCode), nextStateExpr);
    }
    dae.addEquation(EqKind.Simple, dae.addName(stateVar), nextStateExpr);

    const sm: ArenaStateMachine = {
      name: rLabel,
      states: smStates,
      transitions: smTransitions,
      initialState: initStepId,
    };
    dae.stateMachines.push(sm);
  }

  return dae;
}
