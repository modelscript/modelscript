// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { conlluPolyglotConfig } from "./conllu-rules.js";

export * from "./conllu-rules.js";

export const conlluTggPlan: CompiledTGGPlan = planTGGRules(conlluPolyglotConfig);

export function createConlluTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: conlluTggPlan });
}
