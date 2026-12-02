// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { mcapPolyglotConfig } from "./mcap-rules.js";

export * from "./mcap-rules.js";

export const mcapTggPlan: CompiledTGGPlan = planTGGRules(mcapPolyglotConfig);

export function createMcapTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: mcapTggPlan });
}
