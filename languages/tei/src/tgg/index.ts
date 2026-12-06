// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { teiPolyglotConfig } from "./tei-rules.js";

export * from "./tei-rules.js";

export const teiTggPlan: CompiledTGGPlan = planTGGRules(teiPolyglotConfig);

export function createTeiTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: teiTggPlan });
}
