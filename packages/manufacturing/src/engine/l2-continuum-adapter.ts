// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity } from "@modelscript/runtime";
import { classifyUmpFamily } from "./l0-dae-adapter.js";
import { L1CosimAdapter } from "./l1-cosim-adapter.js";
import type { UmpExecutionRequest, UmpExecutionResult, UmpFidelityAdapter } from "./types.js";

function buildContinuumSolverDeck(req: UmpExecutionRequest, family: string): string {
  const matName = Object.values(req.binding.materials)[0]?.name ?? "unknown-material";
  const toolName = Object.values(req.binding.tools)[0]?.name ?? "unknown-tool";
  const paramLines = Object.entries(req.parameters)
    .map(([k, v]) => `  PARAM ${k} = ${String(v)}`)
    .join("\n");

  return [
    `*HEADING ModelScript L2 Continuum Deck (${family})`,
    `*STEP_ID ${req.stepId}`,
    `*UMP ${req.binding.ump.name}@${req.binding.ump.version}`,
    `*MATERIAL ${matName}`,
    `*RESOURCE ${toolName}`,
    `*WORKPIECE ${req.workpiece.partNumber} REV=${req.workpiece.revision}`,
    `*BOUNDARY_CONDITIONS`,
    paramLines || "  PARAM default = true",
    `*OUTPUT FIELD=TEMP,STRESS,DISPLACEMENT`,
    `*END STEP`,
  ].join("\n");
}

/**
 * Continuum FEA / CFD / thermomechanical L2 adapter:
 * synthesizes an executable continuum solver deck alongside coupled state updates.
 */
export class L2ContinuumAdapter implements UmpFidelityAdapter {
  readonly fidelity: ManufacturingFidelity = "L2-continuum";
  readonly #l1 = new L1CosimAdapter();

  execute(req: UmpExecutionRequest): UmpExecutionResult {
    const base = this.#l1.execute(req);
    const family = classifyUmpFamily(req.binding.ump);
    const continuumDeck = buildContinuumSolverDeck(req, family);

    const hookResult = req.continuumRunnerHook?.(continuumDeck, req);

    const updatedGenealogy = base.workpieceOut.genealogy.map((g, idx, arr) =>
      idx === arr.length - 1 ? { ...g, fidelity: this.fidelity } : g,
    );

    const nextMaterialState = {
      ...base.workpieceOut.materialState,
      ...(hookResult?.residualStressMpa !== undefined ? { residualStressMpa: hookResult.residualStressMpa } : {}),
      ...(hookResult?.maxTemperatureK !== undefined ? { temperatureK: hookResult.maxTemperatureK } : {}),
    };

    const stress = nextMaterialState.residualStressMpa;
    const fieldNote =
      stress !== undefined
        ? `L2 continuum field: peak von Mises residual stress=${stress.toFixed(1)} MPa.`
        : `L2 continuum field: thermomechanical mesh deck generated (${family}).`;

    return {
      ...base,
      workpieceOut: {
        ...base.workpieceOut,
        materialState: nextMaterialState,
        genealogy: updatedGenealogy,
      },
      fidelityUsed: this.fidelity,
      continuumDeck,
      solverNotes: [...base.solverNotes, fieldNote, ...(hookResult?.notes ?? [])],
    };
  }
}
