// SPDX-License-Identifier: AGPL-3.0-or-later

import type { WorkspaceManager } from "../services/workspace-manager.js";
import type { CorePluginsOptions } from "./core-plugin-helpers.js";
import { globalLanguageRegistry } from "./LanguageRegistry.js";
import { registerModelicaCorePlugin } from "./modelica-core-plugin.js";
import { registerCsvCorePlugin } from "./subplugins/csv.js";
import { registerLasCorePlugin } from "./subplugins/las.js";
import { registerModelscriptCorePlugin } from "./subplugins/modelscript.js";
import { registerOwl2CorePlugin } from "./subplugins/owl2.js";
import { registerScadCorePlugin } from "./subplugins/scad.js";
import { registerStepCorePlugin } from "./subplugins/step.js";
import { registerSysml2CorePlugin } from "./subplugins/sysml2.js";

export {
  ALL_LOADABLE_CLUSTERS,
  AMBIGUOUS_EXTENSION_CLUSTERS,
  AMBIGUOUS_SHARED_EXTENSIONS,
  CORE_EXTENSIONS,
  CORE_LANGUAGE_IDS,
  DOMAIN_CLUSTER_EXTENSIONS,
  DOMAIN_CLUSTER_LANGUAGE_IDS,
  ensureCoreSubPluginLoaded,
  ensureLazyLanguagePluginLoaded,
  HERITAGE_EXTENSIONS,
  HERITAGE_LANGUAGE_IDS,
  resetLazyPluginLoaderStateForTest,
  resolveLazyPluginCluster,
  resolveLazyPluginClusters,
  setLazyClusterLoadersForTest,
  type CorePluginsOptions,
  type DomainPluginCluster,
  type LazyClusterLoaders,
  type LazyPluginCluster,
  type LoadablePluginCluster,
} from "./lazy-clusters.js";

const registeredCoreWorkspaces = new WeakSet<WorkspaceManager>();

/**
 * Registers all 9 core parser-backed language plugins (`modelica`, `sysml2`, `sysml`,
 * `step`, `owl2`, `csv`, `las`, `scad`, `modelscript`) synchronously.
 * Browser workers use `registerModelicaCorePlugin()` + `ensureLazyLanguagePluginLoaded()`
 * to load the remaining 8 core plugins on demand.
 */
export function registerCoreLanguagePlugins(options: CorePluginsOptions): void {
  const { workspaceManager, connection } = options;

  if (registeredCoreWorkspaces.has(workspaceManager)) {
    for (const [id, wsKey] of [
      ["modelica", "modelica"],
      ["sysml2", "sysml2"],
      ["sysml", "sysml2"],
      ["owl2", "owl2"],
    ] as const) {
      const ws = workspaceManager.getWorkspaceIndex(wsKey);
      const plugin = globalLanguageRegistry.getPluginById(id);
      if (ws && plugin && !plugin.workspaceIndex) {
        plugin.workspaceIndex = ws;
      }
    }
    return;
  }
  registeredCoreWorkspaces.add(workspaceManager);

  registerModelicaCorePlugin(options);
  registerSysml2CorePlugin(options);
  registerStepCorePlugin(options);
  registerOwl2CorePlugin(options);
  registerCsvCorePlugin(options);
  registerLasCorePlugin(options);
  registerScadCorePlugin(options);
  registerModelscriptCorePlugin(options);

  if (connection) {
    connection.console.info("[lsp] Core language plugins registered.");
  }
}
