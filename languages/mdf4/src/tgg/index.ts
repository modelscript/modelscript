// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { mdf4PolyglotConfig } from "./mdf4-rules.js";

export * from "./mdf4-rules.js";

export const mdf4TggPlan: CompiledTGGPlan = planTGGRules(mdf4PolyglotConfig);

export function createMdf4TggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: mdf4TggPlan });
}
