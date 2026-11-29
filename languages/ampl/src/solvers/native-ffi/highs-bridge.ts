// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — HiGHS Native C API In-Memory Solver Adapter.
 */

import type { AmplSolverOptions, AmplSolverResult, InstantiatedProblem } from "../../types.js";
import { buildNativeCscMatrix, findNativeLibrary } from "./native-bridge.js";
import type { NativeLibraryProbe, NativeSolverAdapter } from "./types.js";

export class HighsNativeAdapter implements NativeSolverAdapter {
  public readonly solver = "highs";

  public probe(): NativeLibraryProbe {
    const { found, libraryPath, details } = findNativeLibrary("highs");
    return {
      solver: "highs",
      available: found,
      libraryPath,
      error: details,
    };
  }

  public async solve(problem: InstantiatedProblem, _options?: AmplSolverOptions): Promise<AmplSolverResult> {
    const probe = this.probe();
    if (!probe.available || !probe.libraryPath) {
      throw new Error(
        `Native HiGHS shared library (libhighs.so/dylib/dll) was not found on system paths or HIGHS_PATH.\n${probe.error ?? ""}`,
      );
    }

    buildNativeCscMatrix(problem);
    throw new Error(
      `Native HiGHS FFI dynamic binding (${probe.libraryPath}) is not implemented in this runtime; use the built-in solver or external CLI driver instead.`,
    );
  }
}
