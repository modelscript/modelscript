// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Gurobi Native C API In-Memory Solver Adapter.
 */

import type { AmplSolverOptions, AmplSolverResult, InstantiatedProblem } from "../../types.js";
import { buildNativeCscMatrix, findNativeLibrary } from "./native-bridge.js";
import type { NativeLibraryProbe, NativeSolverAdapter } from "./types.js";

export class GurobiNativeAdapter implements NativeSolverAdapter {
  public readonly solver = "gurobi";

  public probe(): NativeLibraryProbe {
    const { found, libraryPath, details } = findNativeLibrary("gurobi");
    return {
      solver: "gurobi",
      available: found,
      libraryPath,
      error: details,
    };
  }

  public async solve(problem: InstantiatedProblem, _options?: AmplSolverOptions): Promise<AmplSolverResult> {
    const probe = this.probe();
    if (!probe.available || !probe.libraryPath) {
      throw new Error(
        `Native Gurobi shared library (libgurobi.so/dylib/dll) was not found on system paths or GUROBI_HOME.\n${probe.error ?? ""}`,
      );
    }

    buildNativeCscMatrix(problem);
    throw new Error(
      `Native Gurobi FFI dynamic binding (${probe.libraryPath}) is not implemented in this runtime; use the built-in solver or external CLI driver instead.`,
    );
  }
}
