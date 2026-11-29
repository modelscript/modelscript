// SPDX-License-Identifier: AGPL-3.0-or-later

/// <reference types="vite/client" />
/// <reference types="@webgpu/types" />

declare module "*.vue" {
  import type { DefineComponent } from "vue";
  const component: DefineComponent<{}, {}, any>;
  export default component;
}

declare module "monaco-editor/esm/vs/editor/edcore.main" {
  export * from "monaco-editor";
}

declare const __FEATURE_FLAG_HOME_WORKFLOW_PAIRS__: boolean;
declare const __FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR__: boolean;
declare const __FEATURE_FLAG_HOME_AI_AGENT__: boolean;
declare const __FEATURE_FLAG_HOME_POLYGLOT_SANDBOX__: boolean;
declare const __FEATURE_FLAG_HOME_TURBINE_SHOWCASE__: boolean;
declare const __FEATURE_FLAG_PRICING__: boolean;
declare const __FEATURE_FLAG_BENCHMARKS__: boolean;

declare module "virtual:modelscript-language-ui" {
  import type { EditorLanguageUiRegistry } from "@modelscript/editor";
  export const ANSATZ_PANEL_LOADERS: EditorLanguageUiRegistry["ansatzPanels"];
  export const ARTIFACT_PANEL_LOADERS: EditorLanguageUiRegistry["artifactPanels"];
  export const LANGUAGE_STENCILS: EditorLanguageUiRegistry["stencils"];
  export const LANGUAGE_SIMULATION_CARDS: EditorLanguageUiRegistry["simulationCards"];
  export const LANGUAGE_TOOLBAR_BUTTONS: EditorLanguageUiRegistry["toolbarButtons"];
}
