// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LanguageRequestContext } from "@modelscript/dsl";
import type { LspContext } from "../lsp-context.js";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import { ensureLazyLanguagePluginLoaded } from "../registry/lazy-clusters.js";

/**
 * Dispatches a custom JSON-RPC request to the language-specific handler registered for the document URI.
 */
export async function dispatchLanguageRequest<T = unknown>(
  context: LspContext,
  method: string,
  uri: string,
  params: unknown,
  fallback?: T,
): Promise<T> {
  let handler = globalLanguageRegistry.getHandlerForUri(uri, method);
  if (!handler && uri) {
    if (typeof context.parserService?.ensureLanguageParserLoaded === "function") {
      try {
        await context.parserService.ensureLanguageParserLoaded(uri);
      } catch {
        // Fall through to direct lazy plugin registration below
      }
    }
    if (!globalLanguageRegistry.getPluginForUri(uri)) {
      await ensureLazyLanguagePluginLoaded(uri, {
        workspaceManager: context.workspaceManager,
        parserService: context.parserService,
        connection: context.connection,
      });
    }
    handler = globalLanguageRegistry.getHandlerForUri(uri, method);
  }
  if (!handler) {
    if (fallback !== undefined) return fallback;
    throw new Error(`[lsp] Method '${method}' is not supported for URI '${uri}'`);
  }

  const reqContext: LanguageRequestContext = {
    uri,
    connection: context.connection,
    workspaceManager: context.workspaceManager,
    documentManager: context.documentManager,
    documents: context.documentManager.documents,
    validationService: context.validationService,
    parserService: context.parserService,
    diagramService: context.diagramService,
    sharedContext: context.parserService.sharedContext ?? context.state.sharedContext,
    plugin: globalLanguageRegistry.getPluginForUri(uri),
  };

  try {
    return (await handler(reqContext, params)) as T;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    context.connection.console.error(`[lsp] Error executing '${method}' for '${uri}': ${msg}`);
    throw e;
  }
}
