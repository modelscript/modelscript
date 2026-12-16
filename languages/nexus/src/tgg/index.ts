// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { nexusPolyglotConfig } from "./nexus-rules.js";

export * from "./nexus-rules.js";

export const nexusTggPlan: CompiledTGGPlan = planTGGRules(nexusPolyglotConfig);

export function createNexusTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: nexusTggPlan });
}
