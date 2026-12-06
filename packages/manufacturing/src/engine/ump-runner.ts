// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import { validateUmpBinding } from "../compatibility.js";
import { L0DaeAdapter } from "./l0-dae-adapter.js";
import { L1CosimAdapter } from "./l1-cosim-adapter.js";
import { L2ContinuumAdapter } from "./l2-continuum-adapter.js";
import { L3SurrogateAdapter } from "./l3-surrogate-adapter.js";
import type { UmpExecutionRequest, UmpExecutionResult, UmpFidelityAdapter } from "./types.js";

/**
 * Unified multi-fidelity execution engine dispatching UMP runs across
 * `L0-dae`, `L1-cosim`, `L2-continuum`, and `L3-surrogate` adapters.
 */
export class UmpExecutionEngine {
  readonly #adapters = new Map<ManufacturingFidelity, UmpFidelityAdapter>();

  constructor(adapters?: readonly UmpFidelityAdapter[]) {
    const defaults: UmpFidelityAdapter[] = [
      new L0DaeAdapter(),
      new L1CosimAdapter(),
      new L2ContinuumAdapter(),
      new L3SurrogateAdapter(),
    ];
    for (const adapter of adapters ?? defaults) {
      this.#adapters.set(adapter.fidelity, adapter);
    }
  }

  registerAdapter(adapter: UmpFidelityAdapter): void {
    this.#adapters.set(adapter.fidelity, adapter);
  }

  getAdapter(fidelity: ManufacturingFidelity): UmpFidelityAdapter | undefined {
    return this.#adapters.get(fidelity);
  }

  execute(req: UmpExecutionRequest): UmpExecutionResult {
    if (!req.skipValidation) {
      const report = validateUmpBinding(req.binding);
      if (!report.valid) {
        const summary = report.diagnostics
          .filter((d) => d.severity === "error")
          .map((d) => `[${d.code}] ${d.message}`)
          .join("; ");
        throw new Error(`UMP binding validation failed for '${req.binding.ump.name}': ${summary}`);
      }
    }

    const adapter = this.#adapters.get(req.fidelity);
    if (!adapter) {
      throw new Error(`No UMP execution adapter registered for fidelity '${req.fidelity}'.`);
    }

    return adapter.execute(req);
  }
}

const defaultEngine = new UmpExecutionEngine();

/** Executes a single Unit Manufacturing Process step using the default `UmpExecutionEngine`. */
export function executeUmp(req: UmpExecutionRequest): UmpExecutionResult {
  return defaultEngine.execute(req);
}
