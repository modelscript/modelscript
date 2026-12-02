// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { canDbcPolyglotConfig } from "./dbc-rules.js";

export * from "./dbc-rules.js";

export const canDbcTggPlan: CompiledTGGPlan = planTGGRules(canDbcPolyglotConfig);

export function createCanDbcTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: canDbcTggPlan });
}
