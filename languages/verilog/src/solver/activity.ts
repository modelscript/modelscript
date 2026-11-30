// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RTL Switching / Toggle Activity Measurement for IEEE 1364 Verilog.
 *
 * Runs `CompiledVerilogSimulator` over stimulus steps, counts per-bit transitions
 * on every signal across consecutive steps, and outputs `toggleRate`, `transitions`,
 * and `switchingFreqHz` directly compatible with `@modelscript/gdsii`'s closed-loop
 * power/IR-drop/back-annotation solver.
 */

import type { VerilogDesign } from "../types.js";
import { CompiledVerilogSimulator, type CompiledSimulationOptions } from "./compiled-simulator.js";
import type { SimulationStepStimulus } from "./simulator.js";

export interface ToggleActivityOptions extends CompiledSimulationOptions {
  /** Nominal clock / step frequency in Hz (default: `1e9` = 1 GHz). */
  clockFreqHz?: number | undefined;
}

export interface SignalToggleActivity {
  /** Average per-bit toggle probability across consecutive steps in `[0, 1]`. */
  toggleRate: number;
  /** Effective switching frequency `toggleRate * clockFreqHz` in Hz. */
  switchingFreqHz: number;
  /** Total per-bit transitions observed across consecutive steps. */
  transitions: number;
}

export interface VerilogToggleActivityResult {
  topModule: string;
  stepCount: number;
  clockFreqHz: number;
  totalTransitions: number;
  netActivity: Record<string, SignalToggleActivity>;
}

function countBitStringTransitions(prevBits: string, currBits: string): number {
  const len = Math.min(prevBits.length, currBits.length);
  let count = 0;
  for (let i = 0; i < len; i++) {
    const a = prevBits[i];
    const b = currBits[i];
    if ((a === "0" && b === "1") || (a === "1" && b === "0")) {
      count += 1;
    }
  }
  return count;
}

/**
 * Simulates a `VerilogDesign` using `CompiledVerilogSimulator` over `steps` and measures
 * per-signal switching activity (`toggleRate`, `switchingFreqHz`, `transitions`).
 */
export function measureVerilogToggleActivity(
  design: VerilogDesign,
  steps: SimulationStepStimulus[],
  options?: ToggleActivityOptions,
): VerilogToggleActivityResult {
  const clockFreqHz = Math.max(0, options?.clockFreqHz ?? 1e9);
  const sim = new CompiledVerilogSimulator(design, options);
  const topModule = sim.kernel.topModuleName;

  if (steps.length === 0) {
    const netActivity: Record<string, SignalToggleActivity> = {};
    for (const sigName of sim.getSignalNames()) {
      netActivity[sigName] = { toggleRate: 0, switchingFreqHz: 0, transitions: 0 };
    }
    return {
      topModule,
      stepCount: 0,
      clockFreqHz,
      totalTransitions: 0,
      netActivity,
    };
  }

  const snaps = sim.run(steps);
  const firstSnap = snaps[0]!;
  const signalNames = Object.keys(firstSnap.signals);
  const transitionCounts = new Map<string, number>();
  const signalWidths = new Map<string, number>();

  for (const name of signalNames) {
    transitionCounts.set(name, 0);
    signalWidths.set(name, Math.max(1, firstSnap.signals[name]?.length ?? 1));
  }

  let totalTransitions = 0;
  for (let s = 1; s < snaps.length; s++) {
    const prev = snaps[s - 1]!;
    const curr = snaps[s]!;
    for (const name of signalNames) {
      const prevBits = prev.signals[name];
      const currBits = curr.signals[name];
      if (prevBits === undefined || currBits === undefined) continue;
      const delta = countBitStringTransitions(prevBits, currBits);
      if (delta > 0) {
        transitionCounts.set(name, (transitionCounts.get(name) ?? 0) + delta);
        totalTransitions += delta;
      }
    }
  }

  const pairCount = Math.max(0, snaps.length - 1);
  const netActivity: Record<string, SignalToggleActivity> = {};
  for (const name of signalNames) {
    const transitions = transitionCounts.get(name) ?? 0;
    const width = signalWidths.get(name) ?? 1;
    const denom = width * pairCount;
    const rawAlpha = denom > 0 ? transitions / denom : 0;
    const toggleRate = rawAlpha < 0 ? 0 : rawAlpha > 1 ? 1 : rawAlpha;
    netActivity[name] = {
      toggleRate,
      switchingFreqHz: toggleRate * clockFreqHz,
      transitions,
    };
  }

  return {
    topModule,
    stepCount: snaps.length,
    clockFreqHz,
    totalTransitions,
    netActivity,
  };
}
