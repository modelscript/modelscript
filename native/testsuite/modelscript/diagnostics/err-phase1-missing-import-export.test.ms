// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: does not export
import { noSuchSymbolXYZ } from "@modelscript/std/core/num";

export function main(): i32 {
  return noSuchSymbolXYZ(1);
}
