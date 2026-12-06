// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { gedcomPolyglotConfig } from "./gedcom-rules.js";

export * from "./gedcom-rules.js";

export const gedcomTggPlan: CompiledTGGPlan = planTGGRules(gedcomPolyglotConfig);

export function createGedcomTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: gedcomTggPlan });
}
