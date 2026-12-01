// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lsp
 * Multi-language Language Server Protocol server, language services,
 * and multi-file workspace indexing for ModelScript.
 */

export * from "@modelscript/diagram/protocol";
export {
  SCOPE_PATH,
  createSelfProxy,
  extractI18nConfig,
  extractIndexerHooks,
  extractIndexingConfig,
  extractQueryHooks,
  extractQueryHooksMap,
  extractRefHooks,
  extractScopePath,
  type IndexerHook,
  type QueryHookInfo,
  type QueryHooks,
  type RefHookInfo,
  type SelfAccessor,
} from "@modelscript/dsl";
export * from "./agent/index.js";
export * from "./diagramApi.js";
export * from "./diagramData.js";
export * from "./diagramEdits.js";
export * from "./handlers/edaTapeoutEndpoints.js";
export * from "./handlers/index.js";
export * from "./lsp-bridge.js";
export * from "./lsp-context.js";
export { startNodeServer } from "./nodeServerMain.js";
export * from "./providers/index.js";
export * from "./registry/index.js";
export * from "./requirements.js";
export * from "./rtm/index.js";
export * from "./services/index.js";
export { simpleHash } from "./services/server-lifecycle.js";
export { LineIndex, type TokenData } from "./utils/index.js";
export * from "./vfs/index.js";
export * from "./workers/worker-pool.js";
