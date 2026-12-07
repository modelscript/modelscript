// SPDX-License-Identifier: AGPL-3.0-or-later

declare const __FEATURE_FLAG_HOME_WORKFLOW_PAIRS__: boolean;
declare const __FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR__: boolean;
declare const __FEATURE_FLAG_HOME_AI_AGENT__: boolean;
declare const __FEATURE_FLAG_HOME_POLYGLOT_SANDBOX__: boolean;
declare const __FEATURE_FLAG_HOME_TURBINE_SHOWCASE__: boolean;
declare const __FEATURE_FLAG_HOME_THREAD__: boolean;
declare const __FEATURE_FLAG_HOME_EDITOR_INSTALL__: boolean;
declare const __FEATURE_FLAG_SANDBOX_RLVR_SLM__: boolean;
declare const __FEATURE_FLAG_HPC_MODE__: boolean;
declare const __FEATURE_FLAG_SANDBOX_AGENT_CHAT__: boolean;
declare const __FEATURE_FLAG_SANDBOX_AGENT_JSON__: boolean;
declare const __FEATURE_FLAG_CAD_VARIABLE_BINDINGS__: boolean;
declare const __FEATURE_FLAG_PRICING__: boolean;
declare const __FEATURE_FLAG_ENTERPRISE__: boolean;
declare const __FEATURE_FLAG_BENCHMARKS__: boolean;

function readEnvFlag(...keys: string[]): boolean | undefined {
  if (typeof process !== "undefined" && process.env) {
    for (const key of keys) {
      const val = process.env[key];
      if (val !== undefined) {
        const normalized = val.trim().toLowerCase();
        return normalized === "true" || normalized === "1";
      }
    }
  }
  return undefined;
}

function resolveDefinedFlag(
  definedValue: boolean | undefined,
  defaultValue: boolean,
  ...envKeys: string[]
): boolean {
  if (typeof definedValue === "boolean") {
    return definedValue;
  }
  return readEnvFlag(...envKeys) ?? defaultValue;
}

/**
 * Landing page section feature flags (hidden by default on flagship).
 * Enable individually via FEATURE_FLAG_HOME_<SECTION>=true or all together via
 * FEATURE_FLAG_HOME_SHOWCASE=true.
 */
export const isHomeWorkflowPairsEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HOME_WORKFLOW_PAIRS__ !== "undefined" ? __FEATURE_FLAG_HOME_WORKFLOW_PAIRS__ : undefined,
  false,
  "FEATURE_FLAG_HOME_WORKFLOW_PAIRS",
  "VITE_FEATURE_FLAG_HOME_WORKFLOW_PAIRS",
  "FEATURE_FLAG_HOME_SHOWCASE",
  "VITE_FEATURE_FLAG_HOME_SHOWCASE",
);

export const isHomeSemanticCoordinatorEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR__ !== "undefined"
    ? __FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR__
    : undefined,
  false,
  "FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR",
  "VITE_FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR",
  "FEATURE_FLAG_HOME_SHOWCASE",
  "VITE_FEATURE_FLAG_HOME_SHOWCASE",
);

export const isHomeAiAgentEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HOME_AI_AGENT__ !== "undefined" ? __FEATURE_FLAG_HOME_AI_AGENT__ : undefined,
  false,
  "FEATURE_FLAG_HOME_AI_AGENT",
  "VITE_FEATURE_FLAG_HOME_AI_AGENT",
  "FEATURE_FLAG_HOME_SHOWCASE",
  "VITE_FEATURE_FLAG_HOME_SHOWCASE",
);

export const isHomePolyglotSandboxEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HOME_POLYGLOT_SANDBOX__ !== "undefined"
    ? __FEATURE_FLAG_HOME_POLYGLOT_SANDBOX__
    : undefined,
  true,
  "FEATURE_FLAG_HOME_POLYGLOT_SANDBOX",
  "VITE_FEATURE_FLAG_HOME_POLYGLOT_SANDBOX",
);

export const isHomeTurbineShowcaseEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HOME_TURBINE_SHOWCASE__ !== "undefined"
    ? __FEATURE_FLAG_HOME_TURBINE_SHOWCASE__
    : undefined,
  false,
  "FEATURE_FLAG_HOME_TURBINE_SHOWCASE",
  "VITE_FEATURE_FLAG_HOME_TURBINE_SHOWCASE",
  "FEATURE_FLAG_HOME_SHOWCASE",
  "VITE_FEATURE_FLAG_HOME_SHOWCASE",
);

export const isHomeThreadEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HOME_THREAD__ !== "undefined" ? __FEATURE_FLAG_HOME_THREAD__ : undefined,
  false,
  "FEATURE_FLAG_HOME_THREAD",
  "VITE_FEATURE_FLAG_HOME_THREAD",
  "FEATURE_FLAG_HOME_SHOWCASE",
  "VITE_FEATURE_FLAG_HOME_SHOWCASE",
);

export const isHomeEditorInstallEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HOME_EDITOR_INSTALL__ !== "undefined" ? __FEATURE_FLAG_HOME_EDITOR_INSTALL__ : undefined,
  false,
  "FEATURE_FLAG_HOME_EDITOR_INSTALL",
  "VITE_FEATURE_FLAG_HOME_EDITOR_INSTALL",
  "FEATURE_FLAG_HOME_SHOWCASE",
  "VITE_FEATURE_FLAG_HOME_SHOWCASE",
);

export const isPricingEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_PRICING__ !== "undefined" ? __FEATURE_FLAG_PRICING__ : undefined,
  true,
  "FEATURE_FLAG_PRICING",
  "VITE_FEATURE_FLAG_PRICING",
);

export const isEnterpriseEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_ENTERPRISE__ !== "undefined" ? __FEATURE_FLAG_ENTERPRISE__ : undefined,
  false,
  "FEATURE_FLAG_ENTERPRISE",
  "VITE_FEATURE_FLAG_ENTERPRISE",
);

export const isBenchmarksEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_BENCHMARKS__ !== "undefined" ? __FEATURE_FLAG_BENCHMARKS__ : undefined,
  false,
  "FEATURE_FLAG_BENCHMARKS",
  "VITE_FEATURE_FLAG_BENCHMARKS",
);

/**
 * Polyglot Sandbox AI/RLVR feature flags (hidden by default on flagship).
 * Enable individually via FEATURE_FLAG_SANDBOX_<FEATURE>=true or all together via
 * FEATURE_FLAG_SANDBOX_AI=true.
 */
export const isSandboxRlvrSlmEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_SANDBOX_RLVR_SLM__ !== "undefined" ? __FEATURE_FLAG_SANDBOX_RLVR_SLM__ : undefined,
  false,
  "FEATURE_FLAG_SANDBOX_RLVR_SLM",
  "VITE_FEATURE_FLAG_SANDBOX_RLVR_SLM",
  "FEATURE_FLAG_SANDBOX_AI",
  "VITE_FEATURE_FLAG_SANDBOX_AI",
);

export const isSandboxAgentChatEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_SANDBOX_AGENT_CHAT__ !== "undefined" ? __FEATURE_FLAG_SANDBOX_AGENT_CHAT__ : undefined,
  false,
  "FEATURE_FLAG_SANDBOX_AGENT_CHAT",
  "VITE_FEATURE_FLAG_SANDBOX_AGENT_CHAT",
  "FEATURE_FLAG_SANDBOX_AI",
  "VITE_FEATURE_FLAG_SANDBOX_AI",
);

export const isSandboxAgentJsonEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_SANDBOX_AGENT_JSON__ !== "undefined" ? __FEATURE_FLAG_SANDBOX_AGENT_JSON__ : undefined,
  false,
  "FEATURE_FLAG_SANDBOX_AGENT_JSON",
  "VITE_FEATURE_FLAG_SANDBOX_AGENT_JSON",
  "FEATURE_FLAG_SANDBOX_AI",
  "VITE_FEATURE_FLAG_SANDBOX_AI",
);

export const isCadVariableBindingsEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_CAD_VARIABLE_BINDINGS__ !== "undefined"
    ? __FEATURE_FLAG_CAD_VARIABLE_BINDINGS__
    : undefined,
  false,
  "FEATURE_FLAG_CAD_VARIABLE_BINDINGS",
  "VITE_FEATURE_FLAG_CAD_VARIABLE_BINDINGS",
);

export const isHpcModeEnabled: boolean = resolveDefinedFlag(
  typeof __FEATURE_FLAG_HPC_MODE__ !== "undefined" ? __FEATURE_FLAG_HPC_MODE__ : undefined,
  false,
  "FEATURE_FLAG_HPC_MODE",
  "VITE_FEATURE_FLAG_HPC_MODE",
);
