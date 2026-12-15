// SPDX-License-Identifier: AGPL-3.0-or-later
// CLI entrypoint for `msx fmt` (`dist/dsl_unparser.wasm`).
import { unparserMain } from "./unparser";

export fn main(): i32 {
  return unparserMain();
}
