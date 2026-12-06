// SPDX-License-Identifier: AGPL-3.0-or-later

import { planTGGRules, type CompiledTGGPlan } from "@modelscript/dsl/codegen/rewriting/compile_tgg.js";
import { PolyglotTransformer } from "@modelscript/runtime";
import { ifcPolyglotConfig } from "./ifc-rules.js";

export * from "./ifc-rules.js";

/** Pre-compiled, CPA-verified TGG execution plan for `@modelscript/ifc`. */
export const ifcTggPlan: CompiledTGGPlan = planTGGRules(ifcPolyglotConfig, {
  strictCpa: true,
  verifyLossless: true,
});

/** Creates a `PolyglotTransformer` pre-configured with the compiled IFC TGG plan. */
export function createIfcTggTransformer(): PolyglotTransformer {
  return new PolyglotTransformer({ plan: ifcTggPlan });
}
