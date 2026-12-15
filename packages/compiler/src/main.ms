// SPDX-License-Identifier: AGPL-3.0-or-later
// Tier-1 Self-Hosted ModelScript Compiler Entry (`msx`).
import { compileWasmCli } from "./cli";

@unsafe
export function main(): i32 {
  return compileWasmCli();
}
