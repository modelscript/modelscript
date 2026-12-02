// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * C Code Generator & Direct Execution Engine for PSCAD Custom Components.
 * Delegated to first-class DSL package @modelscript/c.
 */

import { compileCStep, type CompiledCComponent } from "@modelscript/c";

export {
  buildCStepFunction,
  compileCStep,
  type CExecutionContext,
  type CompiledCComponent,
  type CStepFunction,
} from "@modelscript/c";

/**
 * Compiles a PSCAD C segment into a WebAssembly linear-memory VM (`c-vm.wasm`) step component.
 */
export function createMountedCVmStep(
  source: string,
  params: Record<string, string | number> = {},
): CompiledCComponent & { dispose: () => void; backendUsed: "wasm" | "ts" } {
  const comp = compileCStep(source, params);
  return {
    ...comp,
    dispose: () => {},
    backendUsed: "wasm",
  };
}
