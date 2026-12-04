// SPDX-License-Identifier: AGPL-3.0-or-later

import type { QueryEngine } from "@modelscript/runtime";
import type { Position } from "vscode-languageserver";
import type { ParserService } from "../services/parser-service.js";
import type { WorkspaceManager } from "../services/workspace-manager.js";
import {
  globalLanguageRegistry,
  type LanguagePlugin,
  type WasmFacadeInstance,
  type WasmParserInstance,
} from "./LanguageRegistry.js";

export interface CorePluginsOptions {
  workspaceManager: WorkspaceManager;
  parserService?: ParserService | undefined;
  connection?:
    | {
        console: {
          info: (msg: string) => void;
          warn: (msg: string) => void;
          error?: (msg: string) => void;
        };
      }
    | undefined;
}

export type DocInput = { getText?(): string; uri?: string } | string | null | undefined;

export interface FullTextDocumentLike {
  uri: string;
  lineCount: number;
  getText(): string;
  offsetAt(position: Position): number;
  positionAt(offset: number): Position;
}

export function docText(doc: DocInput): string {
  return typeof doc === "string" ? doc : typeof doc?.getText === "function" ? doc.getText() : String(doc ?? "");
}

export function docUri(doc: DocInput): string {
  return typeof doc === "object" && doc !== null && typeof doc.uri === "string" ? doc.uri : "";
}

export function fullDocReplaceEdit(doc: FullTextDocumentLike, newText: string) {
  const lastLine = doc.lineCount - 1;
  const lastChar = doc.getText().length - doc.offsetAt({ line: lastLine, character: 0 });
  return [{ range: { start: { line: 0, character: 0 }, end: { line: lastLine, character: lastChar } }, newText }];
}

export function ensureWorkspaceIndex<T>(
  workspaceManager: WorkspaceManager,
  id: string,
  factory: () => T,
  langFallback?: Parameters<typeof workspaceManager.unifiedWorkspace.registerWorkspace>[2],
): T {
  let ws = workspaceManager.getWorkspaceIndex(id);
  if (!ws) {
    ws = factory() as unknown as NonNullable<ReturnType<typeof workspaceManager.getWorkspaceIndex>>;
    workspaceManager.setWorkspaceIndex(id, ws);
  }
  workspaceManager.unifiedWorkspace.registerWorkspace(
    id,
    ws as Parameters<typeof workspaceManager.unifiedWorkspace.registerWorkspace>[1],
    langFallback ?? { priority: 2 },
  );
  return ws as unknown as T;
}

export function registerParserBackedPlugin(
  options: CorePluginsOptions,
  plugin: LanguagePlugin,
  opts?: { parserKey?: string; queryEngineKey?: string | false },
): void {
  const { workspaceManager, parserService } = options;
  const parserKey = opts?.parserKey ?? plugin.id;
  const descriptors: PropertyDescriptorMap = {
    parser: {
      enumerable: true,
      configurable: true,
      get() {
        return parserService?.getParser(parserKey);
      },
      set(val: WasmParserInstance | null | undefined) {
        if (parserService && parserService.getParser(parserKey) !== val) {
          parserService.registerParser(parserKey, val);
        }
      },
    },
    facade: {
      enumerable: true,
      configurable: true,
      get() {
        return parserService?.getFacade(parserKey);
      },
      set(val: WasmFacadeInstance | null | undefined) {
        if (parserService && parserService.getFacade(parserKey) !== val) {
          parserService.registerParser(parserKey, parserService.getParser(parserKey), val);
        }
      },
    },
  };
  if (opts?.queryEngineKey !== false && opts?.queryEngineKey !== undefined) {
    const qeKey = opts.queryEngineKey;
    descriptors["queryEngine"] = {
      enumerable: true,
      configurable: true,
      get() {
        return workspaceManager.getQueryEngine(qeKey) ?? undefined;
      },
      set(val: QueryEngine | null | undefined) {
        workspaceManager.setQueryEngine(qeKey, val ?? null);
      },
    };
  }
  Object.defineProperties(plugin, descriptors);
  globalLanguageRegistry.register(plugin);
  if (
    plugin.languageDef &&
    workspaceManager?.unifiedWorkspace &&
    typeof workspaceManager.unifiedWorkspace.registerLanguageDef === "function"
  ) {
    workspaceManager.unifiedWorkspace.registerLanguageDef(plugin.id, plugin.languageDef);
  }
}
