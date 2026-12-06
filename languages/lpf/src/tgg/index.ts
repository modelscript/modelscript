// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { lpfPolyglotConfig } from "./lpf-rules.js";

export * from "./lpf-rules.js";

export const lpfTggPlan: CompiledTGGPlan = planTGGRules(lpfPolyglotConfig);

export function createLpfTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: lpfTggPlan });
}
