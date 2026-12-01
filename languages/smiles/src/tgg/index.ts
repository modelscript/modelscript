// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { smilesPolyglotConfig } from "./smiles-rules.js";

export * from "./smiles-rules.js";

export const smilesTggPlan: CompiledTGGPlan = planTGGRules(smilesPolyglotConfig);

export function createSmilesTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: smilesTggPlan });
}
