// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FMI 2.0 C source code generator.
 *
 * Transpiles an DAEBuilder expression tree into standalone C source files
 * that implement the FMI 2.0 API for both Model Exchange and Co-Simulation.
 *
 * Generated files:
 *   - model.c    — equation evaluation, derivative computation
 *   - model.h    — variable declarations and constants
 *   - fmi2Functions.c — FMI 2.0 C API implementation
 *
 * Works in both browser and Node.js environments (pure string generation).
 */

import { DAEBuilder, foldArenaConstants, hasArrayEquations, scalarizeArena } from "@modelscript/runtime";
import { generateFmi2FunctionsC } from "./codegen/fmi2-functions.js";
import { generateFmi3FunctionsC } from "./codegen/fmi3-functions.js";
import { generateModelC } from "./codegen/model-c.js";
import { generateCMakeLists, generateModelH } from "./codegen/model-header.js";
import { generateAlgebraicLoopSolvers, generateGetJacobianSparse } from "./codegen/solvers.js";
import type { FmuOptions, FmuResult } from "./fmi.js";

export { conditionToZeroCrossingC } from "./codegen/c-expr.js";
export { generateFmi3FunctionsC } from "./codegen/fmi3-functions.js";

/** Generated C source files. */
export interface FmuCSourceFiles {
  modelH: string;
  modelC: string;
  fmi2FunctionsC: string;
  fmi3FunctionsC: string;
  cmakeLists: string;
}

/**
 * Generate FMI 2.0 C source files from a DAE and FMU result.
 */
export function generateFmuCSources(dae: DAEBuilder, fmuResult: FmuResult, options: FmuOptions): FmuCSourceFiles {
  let hasArrays = hasArrayEquations(dae);
  if (!hasArrays) {
    for (let i = 0; i < dae.varCount; i++) {
      if (dae.getVarShape(i).length > 0) {
        hasArrays = true;
        break;
      }
    }
  }
  if (hasArrays) {
    dae = scalarizeArena(dae, true);
    foldArenaConstants(dae);
  }
  const id = options.modelIdentifier;
  const vars = fmuResult.scalarVariables;
  let maxVr = 0;
  let nStringVars = 0;
  for (const v of vars) {
    maxVr = Math.max(maxVr, v.valueReference);
    if (v.type === "String" || v.name.includes("_string_")) nStringVars++;
  }
  const nVars = vars.length > 0 ? maxVr + 1 : 0;
  const nStates = fmuResult.modelStructure.derivatives.length;

  const { code: jacCode, nnz } = generateGetJacobianSparse(id, dae, fmuResult);
  const modelH = generateModelH(id, nVars, nStates, nStringVars, nnz, dae, fmuResult);
  const modelC =
    generateModelC(id, dae, fmuResult) +
    "\n\n" +
    generateAlgebraicLoopSolvers(id, dae, fmuResult, options) +
    "\n\n" +
    jacCode.join("\n");
  const fmi2FunctionsC = generateFmi2FunctionsC(id, nVars, nStates, nStringVars, dae, fmuResult);
  const fmi3FunctionsC = generateFmi3FunctionsC(id, dae, fmuResult);

  const externalIncludes = new Set<string>();
  for (const fn of dae.functions.values()) {
    for (const inc of fn.externalIncludes) externalIncludes.add(inc);
  }

  const cmakeLists = generateCMakeLists(id, Array.from(externalIncludes));

  return {
    modelH,
    modelC,
    fmi2FunctionsC,
    fmi3FunctionsC,
    cmakeLists,
  };
}
