// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ArenaScriptInterpreter as ArenaScriptInterpreterType } from "@modelscript/modelica/arena-script-interpreter";
import type { DAEBuilder } from "@modelscript/runtime";
import type { LspContext } from "../../lsp-context.js";
import { hasModelicaClassDefPrefix } from "../../utils/lexical-utils.js";
import { flattenTargetClassOrPolyglot } from "./target-resolution.js";
import { pruneSessionMap, type SessionEntry } from "./types.js";

const notebookSessions = new Map<string, SessionEntry<ArenaScriptInterpreterType>>();

/**
 * Registers `.mos` script execution, interactive notebook cell evaluation,
 * and FMU-to-WASM C compilation endpoints on the LSP connection.
 */
export function registerScriptAndWasmHandlers(context: LspContext): void {
  context.connection.onRequest("modelscript/runScript", async (params: { uri: string }) => {
    if (!context.state.sharedContext || !context.workspaceManager.getQueryEngine("modelica")) {
      return { output: "", error: "Language server not fully initialized." };
    }
    const text = context.state.sharedContext.fs.read(params.uri);
    if (!text) {
      return { output: "", error: "File not found." };
    }

    type ScriptTreeLike = {
      rootNode?: Parameters<ArenaScriptInterpreterType["execute"]>[0];
      delete?: () => void;
    };
    const tree = context.state.sharedContext.parse(".mos", text) as ScriptTreeLike | null | undefined;
    if (!tree || !tree.rootNode) {
      tree?.delete?.();
      return { output: "", error: "Failed to parse script." };
    }

    try {
      const qe = context.workspaceManager.getQueryEngine("modelica");
      if (!qe) {
        return { output: "", error: "Script execution engine not initialized." };
      }

      const { ArenaScriptInterpreter } = await import("@modelscript/modelica/arena-script-interpreter");
      const interpreter = new ArenaScriptInterpreter(qe);
      const result = interpreter.execute(tree.rootNode);
      return result;
    } finally {
      tree.delete?.();
    }
  });

  context.connection.onRequest("modelscript/runNotebookCell", async (params: { sessionId: string; code: string }) => {
    type NotebookTreeLike = {
      rootNode?: Parameters<ArenaScriptInterpreterType["execute"]>[0];
      delete?: () => void;
    };
    type NotebookParserLike = { parse(code: string): NotebookTreeLike | null | undefined };
    const qe = context.workspaceManager.getQueryEngine("modelica");
    const sharedContext = context.state.sharedContext ?? context.parserService.sharedContext;
    const parser = context.parserService.getParser("modelica") as NotebookParserLike | null | undefined;

    if ((!sharedContext && !parser) || !qe) {
      return { output: "", error: "Language server not fully initialized." };
    }

    const trimmed = (params.code || "").trim();
    if (!trimmed) {
      return { output: "" };
    }

    // Distinguish between class declarations (model, package, record, function...) vs script statements
    const isClassDef = hasModelicaClassDefPrefix(trimmed);
    const codeToParse = isClassDef ? trimmed + "\n" : `function _script\nalgorithm\n${trimmed}\nend _script;\n`;

    const tree = (sharedContext ? sharedContext.parse(".mo", codeToParse) : parser?.parse(codeToParse)) as
      NotebookTreeLike | null | undefined;
    if (!tree || !tree.rootNode) {
      return { output: "", error: "Failed to parse cell." };
    }

    // If it's a class definition, index it into the workspace so the query engine and flattener know about it
    if (isClassDef) {
      const wsIndex = context.workspaceManager.getWorkspaceIndex("modelica");
      if (wsIndex) {
        const cellUri = `notebook://${params.sessionId}/cell_${Date.now()}.mo`;
        try {
          wsIndex.indexDocument?.(cellUri, () => tree.rootNode, undefined, undefined, false);
          if (typeof qe.updateTree === "function") {
            qe.updateTree(tree as unknown as Parameters<typeof qe.updateTree>[0]);
          }
        } catch {
          // ignore indexing errors
        }
      }
    } else if (typeof qe.updateTree === "function" && !qe.getTree?.()) {
      qe.updateTree(tree as unknown as Parameters<typeof qe.updateTree>[0]);
    }

    const now = Date.now();
    pruneSessionMap(notebookSessions, now);
    let sessionEntry = notebookSessions.get(params.sessionId);
    if (!sessionEntry) {
      const { ArenaScriptInterpreter } = await import("@modelscript/modelica/arena-script-interpreter");
      sessionEntry = { value: new ArenaScriptInterpreter(qe), lastAccessMs: now };
    } else {
      sessionEntry.lastAccessMs = now;
      notebookSessions.delete(params.sessionId);
    }
    notebookSessions.set(params.sessionId, sessionEntry);

    const result = sessionEntry.value.execute(tree.rootNode);
    return result;
  });

  context.connection.onRequest("modelscript/resetNotebookSession", async (params: { sessionId: string }) => {
    notebookSessions.delete(params.sessionId);
    return { success: true };
  });

  context.connection.onRequest("modelscript/compileWasm", async (params: { uri: string }) => {
    let doc = context.documents.get(params.uri);
    if (!doc) {
      for (const d of context.documents.all()) {
        if (d.uri === params.uri || decodeURIComponent(d.uri) === decodeURIComponent(params.uri)) {
          doc = d;
          break;
        }
      }
    }

    // Await any inflight validation
    const pending =
      context.state.activeValidationPromises?.get(params.uri) ??
      (doc ? context.state.activeValidationPromises?.get(doc.uri) : undefined);
    if (pending) {
      await pending;
    }

    let instances =
      context.workspaceManager.documentInstances.get(params.uri) ??
      context.workspaceManager.workspaceInstances.get(params.uri) ??
      (doc ? context.workspaceManager.documentInstances.get(doc.uri) : undefined) ??
      (doc ? context.workspaceManager.workspaceInstances.get(doc.uri) : undefined);

    if ((!instances || instances.length === 0) && doc) {
      await context.validationService.validateTextDocument(doc);
      const postPending =
        context.state.activeValidationPromises?.get(doc.uri) ?? context.state.activeValidationPromises?.get(params.uri);
      if (postPending) await postPending;
      instances =
        context.workspaceManager.documentInstances.get(params.uri) ??
        context.workspaceManager.workspaceInstances.get(params.uri) ??
        context.workspaceManager.documentInstances.get(doc.uri) ??
        context.workspaceManager.workspaceInstances.get(doc.uri);
    }

    if (!instances || instances.length === 0) {
      const resolved =
        context.workspaceManager.resolveModelicaClassInstance(params.uri) ??
        (doc ? context.workspaceManager.resolveModelicaClassInstance(doc.uri) : null);
      if (resolved) {
        instances = [resolved];
      }
    }

    let arena: DAEBuilder | null = null;
    let targetClass = "";

    if (instances && instances.length > 0 && instances[0]) {
      const targetInstance = instances[0];
      targetClass = targetInstance.name || targetInstance.compositeName || "";
      const ctx =
        context.workspaceManager.documentContexts.get(params.uri) ??
        (doc ? context.workspaceManager.documentContexts.get(doc.uri) : undefined) ??
        context.state.sharedContext ??
        context.parserService?.sharedContext;
      const flattenFn = context.flattenArenaFromInstance;
      if (typeof flattenFn === "function") {
        try {
          arena = flattenFn(targetInstance, ctx) as DAEBuilder | null;
        } catch {
          arena = null;
        }
      }
    }

    if (!arena) {
      try {
        const flatRes = await flattenTargetClassOrPolyglot(context, params.uri);
        if ("error" in flatRes) {
          if (!instances || instances.length === 0) {
            throw new Error(
              /\.(mo|mos|msim)($|\?|#)/i.test(params.uri)
                ? "No Modelica classes found in the active document."
                : flatRes.error,
            );
          }
          throw new Error(flatRes.error);
        }
        arena = flatRes.arena;
        targetClass = flatRes.target.className;
      } catch (e: unknown) {
        if (!instances || instances.length === 0) {
          throw new Error("No Modelica classes found in the active document.", { cause: e });
        }
        throw e;
      }
    }

    if (!targetClass) throw new Error("Could not determine model name.");
    const { ArenaSimulator } = await import("@modelscript/simulate");
    const simulator = new ArenaSimulator(arena);
    simulator.prepare();
    const stateVars = new Set<string>();
    for (const varIdx of simulator.stateVars) {
      stateVars.add(arena.getVarName(varIdx));
    }

    // Generate the FMU result for scalar variable metadata
    const { generateFmu, generateFmuWasmSource } = await import("@modelscript/exchange");
    const fmuResult = generateFmu(arena, { modelIdentifier: targetClass }, stateVars);

    // Generate WASM-targeted C source
    const wasmResult = generateFmuWasmSource(arena, fmuResult, { modelIdentifier: targetClass });

    return {
      wasmC: wasmResult.wasmC,
      emccFlags: wasmResult.emccFlags,
      exportedFunctions: wasmResult.exportedFunctions,
      scalarVariables: fmuResult.scalarVariables.map((sv) => ({
        name: sv.name,
        valueReference: sv.valueReference,
        causality: sv.causality,
      })),
    };
  });
}
