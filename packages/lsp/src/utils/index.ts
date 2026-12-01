// SPDX-License-Identifier: AGPL-3.0-or-later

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
export type { Dirent, FileSystem, Stats } from "@modelscript/dsl/utils";
export * from "./arena-utils.js";
export * from "./ast-utils.js";
export * from "./hierarchy-utils.js";
export * from "./lexical-utils.js";
export * from "./line-index.js";
export * from "./lsp-utils.js";
