// SPDX-License-Identifier: AGPL-3.0-or-later

import { IC3Engine, type LitId, type TransitionSystem, type VarId } from "@modelscript/runtime";
import type { DigitalFsm, DigitalWaveform } from "../ir/types.js";

export interface FsmIc3VerificationResult {
  fsmName: string;
  unsafeStates: string[];
  isProvenInvariant: boolean;
  depthReached: number;
  summary: string;
  counterexampleStates?: string[] | undefined;
  counterexampleWaveform?: DigitalWaveform | undefined;
}

/**
 * Encodes a `DigitalFsm` using one-hot boolean state variables into an IC3/PDR
 * `TransitionSystem` and formally verifies whether any state in `unsafeStates`
 * is reachable from `resetState`.
 */
export function verifyFsmSafetyIc3(
  fsm: DigitalFsm,
  unsafeStates: readonly string[],
  options?: { maxDepth?: number | undefined },
): FsmIc3VerificationResult {
  const states = fsm.states;
  const n = states.length;
  if (n === 0) {
    return {
      fsmName: fsm.name,
      unsafeStates: [...unsafeStates],
      isProvenInvariant: true,
      depthReached: 0,
      summary: "Empty FSM trivially satisfies safety property.",
    };
  }

  const stateIndexByName = new Map<string, number>();
  states.forEach((s, idx) => stateIndexByName.set(s.name, idx));

  const stateVars: VarId[] = [];
  const nextStateVars: VarId[] = [];
  for (let i = 0; i < n; i++) {
    stateVars.push(i + 1);
    nextStateVars.push(n + i + 1);
  }

  const initClauses: LitId[][] = [];
  const transClauses: LitId[][] = [];
  const propClauses: LitId[][] = [];

  // 1. One-hot invariant constraints on both V and V'
  initClauses.push([...stateVars]);
  transClauses.push([...stateVars]);
  transClauses.push([...nextStateVars]);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      initClauses.push([-stateVars[i]!, -stateVars[j]!]);
      transClauses.push([-stateVars[i]!, -stateVars[j]!]);
      transClauses.push([-nextStateVars[i]!, -nextStateVars[j]!]);
    }
  }

  // 2. Initial state encoding
  const resetName = fsm.resetState ?? states[0]!.name;
  const resetIdx = stateIndexByName.get(resetName) ?? 0;
  for (let i = 0; i < n; i++) {
    initClauses.push([i === resetIdx ? stateVars[i]! : -stateVars[i]!]);
  }

  // 3. Transition relation: v_i => OR_{j in next(i)} v'_j
  for (let i = 0; i < n; i++) {
    const sName = states[i]!.name;
    const targetIndices = new Set<number>();
    for (const tr of fsm.transitions) {
      if (tr.from === sName) {
        const tIdx = stateIndexByName.get(tr.to);
        if (tIdx !== undefined) targetIndices.add(tIdx);
      }
    }
    if (targetIndices.size === 0) {
      // Stutter self-loop if sink state has no outgoing edge
      targetIndices.add(i);
    }
    transClauses.push([-stateVars[i]!, ...[...targetIndices].map((j) => nextStateVars[j]!)]);
  }

  // 4. Safety property: never enter any unsafe state
  for (const badName of unsafeStates) {
    const badIdx = stateIndexByName.get(badName);
    if (badIdx !== undefined) {
      propClauses.push([-stateVars[badIdx]!]);
    }
  }

  if (propClauses.length === 0) {
    return {
      fsmName: fsm.name,
      unsafeStates: [...unsafeStates],
      isProvenInvariant: true,
      depthReached: 0,
      summary: "None of the specified unsafe states exist in the FSM.",
    };
  }

  const ts: TransitionSystem = {
    stateVars,
    nextStateVars,
    initClauses,
    transClauses,
    propClauses,
  };

  const engine = new IC3Engine(ts);
  const res = engine.verify(options?.maxDepth ?? 32);

  let counterexampleStates: string[] | undefined;
  let counterexampleWaveform: DigitalWaveform | undefined;

  if (!res.isProvenInvariant && res.counterexampleTrace && res.counterexampleTrace.length > 0) {
    counterexampleStates = res.counterexampleTrace.map((model) => {
      for (let i = 0; i < n; i++) {
        if (model.get(stateVars[i]!) === true) return states[i]!.name;
      }
      return states[0]!.name;
    });

    const bitWidth = Math.max(1, Math.ceil(Math.log2(Math.max(2, n))));
    const times: number[] = [];
    const clkValues: string[] = [];
    const stateValues: string[] = [];

    counterexampleStates.forEach((stName, step) => {
      times.push(step * 10);
      clkValues.push(step % 2 === 0 ? "0" : "1");
      const idx = stateIndexByName.get(stName) ?? 0;
      stateValues.push(idx.toString(2).padStart(bitWidth, "0"));
    });

    counterexampleWaveform = {
      timescale: "1ns",
      times,
      signals: [
        { name: fsm.clockSignal ?? "clk", width: 1, values: clkValues },
        { name: fsm.stateSignal, width: bitWidth, values: stateValues },
      ],
    };
  }

  return {
    fsmName: fsm.name,
    unsafeStates: [...unsafeStates],
    isProvenInvariant: res.isProvenInvariant,
    depthReached: res.depthReached,
    summary: res.summary,
    counterexampleStates,
    counterexampleWaveform,
  };
}
