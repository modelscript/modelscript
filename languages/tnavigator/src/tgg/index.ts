// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { tnavigatorPolyglotConfig } from "./tnavigator-rules.js";

export * from "./tnavigator-rules.js";

export const tnavigatorTggPlan: CompiledTGGPlan = planTGGRules(tnavigatorPolyglotConfig);

export function createTNavigatorTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: tnavigatorTggPlan });
}
