// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Artleys Knitro Native C API In-Memory Solver Adapter.
 */

import type { AmplSolverOptions, AmplSolverResult, InstantiatedProblem } from "../../types.js";
import { buildNativeCscMatrix, findNativeLibrary } from "./native-bridge.js";
import type { NativeLibraryProbe, NativeSolverAdapter } from "./types.js";

export class KnitroNativeAdapter implements NativeSolverAdapter {
  public readonly solver = "knitro";

  public probe(): NativeLibraryProbe {
    const { found, libraryPath, details } = findNativeLibrary("knitro");
    return {
      solver: "knitro",
      available: found,
      libraryPath,
      error: details,
    };
  }

  public async solve(problem: InstantiatedProblem, _options?: AmplSolverOptions): Promise<AmplSolverResult> {
    const probe = this.probe();
    if (!probe.available || !probe.libraryPath) {
      throw new Error(
        `Native Artleys Knitro shared library (libknitro.so/dylib/knitro.dll) was not found on system paths or KNITRODIR.\n${probe.error ?? ""}`,
      );
    }

    buildNativeCscMatrix(problem);
    throw new Error(
      `Native Knitro FFI dynamic binding (${probe.libraryPath}) is not implemented in this runtime; use the built-in solver or external CLI driver instead.`,
    );
  }
}
