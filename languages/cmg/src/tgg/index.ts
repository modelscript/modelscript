// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { cmgPolyglotConfig } from "./cmg-rules.js";

export * from "./cmg-rules.js";

export const cmgTggPlan: CompiledTGGPlan = planTGGRules(cmgPolyglotConfig);

export function createCmgTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: cmgTggPlan });
}
