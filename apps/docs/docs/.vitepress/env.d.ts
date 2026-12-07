// SPDX-License-Identifier: AGPL-3.0-or-later

/// <reference types="vite/client" />
/// <reference types="@webgpu/types" />

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

declare module "monaco-editor/editor" {
  export * from "monaco-editor";
}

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

declare module "virtual:modelscript-language-ui" {
  import type { EditorLanguageUiRegistry } from "@modelscript/editor";
  export const EDITOR_PANEL_LOADERS: EditorLanguageUiRegistry["editorPanels"];
  export const ARTIFACT_PANEL_LOADERS: EditorLanguageUiRegistry["artifactPanels"];
  export const LANGUAGE_STENCILS: EditorLanguageUiRegistry["stencils"];
  export const LANGUAGE_SIMULATION_CARDS: EditorLanguageUiRegistry["simulationCards"];
  export const LANGUAGE_TOOLBAR_BUTTONS: EditorLanguageUiRegistry["toolbarButtons"];
}
