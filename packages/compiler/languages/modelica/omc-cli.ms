// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone entrypoint for `msx mo test-omc` and `msx mo test-msl`.

import { omcRunnerMain } from "./omc-runner";

@unsafe
export function main(): i32 {
  return omcRunnerMain();
}
