// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { osiPolyglotConfig } from "./osi-rules.js";

export * from "./osi-rules.js";

export const osiTggPlan: CompiledTGGPlan = planTGGRules(osiPolyglotConfig);

export function createOsiTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: osiTggPlan });
}
