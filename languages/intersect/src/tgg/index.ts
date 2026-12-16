// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { intersectPolyglotConfig } from "./intersect-rules.js";

export * from "./intersect-rules.js";

export const intersectTggPlan: CompiledTGGPlan = planTGGRules(intersectPolyglotConfig);

export function createIntersectTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: intersectTggPlan });
}
