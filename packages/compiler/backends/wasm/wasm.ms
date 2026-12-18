// SPDX-License-Identifier: AGPL-3.0-or-later
// WebAssembly target entrypoint — delegates to the canonical Tier-1 compiler driver.
import { compileWasmCli } from "../../src/cli";

export function main(): i32 {
  return compileWasmCli();
}
