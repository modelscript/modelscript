// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DAEBuilder } from "@modelscript/runtime";
import { readZipTextEntry } from "@modelscript/runtime/wasm_container.js";
import { LspContext } from "../lsp-context.js";
import { flattenTargetClassOrPolyglot } from "./simulationEndpoints.js";

function storeFmuArchive(context: LspContext, name: string, modelName: string | undefined, bytes: Uint8Array): void {
  const store = (context.state.fmuArchives ??= new Map<string, Uint8Array>());
  const addKeys = (raw: string | undefined) => {
    if (!raw) return;
    const clean = raw.trim().replace(/^[./\\]+/, "");
    if (!clean) return;
    const stem = clean.replace(/\.fmu$/i, "");
    const withExt = `${stem}.fmu`;
    store.set(clean, bytes);
    store.set(clean.toLowerCase(), bytes);
    store.set(stem, bytes);
    store.set(stem.toLowerCase(), bytes);
    store.set(withExt, bytes);
    store.set(withExt.toLowerCase(), bytes);
  };
  addKeys(name);
  addKeys(modelName);
}

export function registerInteropEndpoints(context: LspContext) {
  context.connection.onRequest(
    "modelscript/exportFmu",
    async (params: { uri: string; fmiVersion: "2.0" | "3.0"; includeWasm?: boolean | undefined }) => {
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
          context.state.activeValidationPromises?.get(doc.uri) ??
          context.state.activeValidationPromises?.get(params.uri);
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

      const { buildFmuArchive } = await import("@modelscript/exchange/fmu");
      const fmiVer = params.fmiVersion === "3.0" ? "3" : "2";
      const { archive } = buildFmuArchive(
        arena,
        {
          modelIdentifier: targetClass,
          fmiVersion: fmiVer,
          includeWasm: params.includeWasm,
        },
        stateVars,
      );

      // Base64 encode the Uint8Array
      const chunkSize = 0x8000;
      const chunks: string[] = [];
      for (let i = 0; i < archive.length; i += chunkSize) {
        chunks.push(String.fromCharCode.apply(null, Array.from(archive.subarray(i, i + chunkSize))));
      }
      const base64 = btoa(chunks.join(""));

      return { fmuName: targetClass, base64 };
    },
  );

  context.connection.onRequest(
    "modelscript/registerFmu",
    async (params: { name: string; data: string }): Promise<{ ok: boolean; error?: string | undefined }> => {
      try {
        const sharedCtx = context.state.sharedContext;
        if (!sharedCtx) return { ok: false, error: "Context not initialized" };
        // Decode base64 to Uint8Array
        const binaryStr = atob(params.data);
        const fmuBytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
          fmuBytes[i] = binaryStr.charCodeAt(i);
        }
        const xml = readZipTextEntry(fmuBytes, "modelDescription.xml");
        if (!xml) return { ok: false, error: "modelDescription.xml not found in FMU" };
        const { parseFmuModelDescription } = await import("@modelscript/exchange/fmu");
        const parsed = parseFmuModelDescription(xml);
        storeFmuArchive(context, params.name, parsed.modelName, fmuBytes);
        console.log(`[fmu] Registered FMU '${params.name}' (modelName: ${parsed.modelName}) via custom request`);
        // Re-validate all .mo documents to pick up the new FMU class
        for (const doc of context.documents.all()) {
          if (doc.uri.endsWith(".mo")) {
            context.validationService.validateTextDocument(doc);
          }
        }
        return { ok: true };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[fmu] Failed to register FMU '${params.name}':`, msg);
        return { ok: false, error: msg };
      }
    },
  );

  context.connection.onRequest(
    "modelscript/importFmu",
    async (params: {
      /** FMU name (without .fmu extension) */
      name: string;
      /** Base64-encoded .fmu archive data */
      data: string;
      /** Optional target URI for the generated .mo wrapper file */
      targetUri?: string | undefined;
      /** Optional enclosing Modelica package name */
      packageName?: string | undefined;
    }): Promise<{
      ok: boolean;
      /** Generated Modelica source code */
      source?: string | undefined;
      /** URI where the wrapper was written (if auto-injected) */
      uri?: string | undefined;
      /** Extracted model name */
      modelName?: string | undefined;
      /** Sanitized Modelica class name (including packageName if provided) */
      className?: string | undefined;
      /** Synthesized Modelica class kind ("model" | "block") */
      classKind?: "model" | "block" | undefined;
      /** Preferred execution backend detected inside the FMU archive */
      backend?: string | undefined;
      /** Number of input variables */
      inputCount?: number | undefined;
      /** Number of output variables */
      outputCount?: number | undefined;
      error?: string | undefined;
    }> => {
      try {
        // Dynamically import exchange for model description parsing, terminals, and wrapper generation
        const {
          detectFmuArchiveBackend,
          generateFmuWrapperModelica,
          parseModelDescription,
          parseTerminalsAndIcons,
          sanitizeModelicaName,
        } = await import("@modelscript/exchange");

        // Decode base64 to bytes
        const binaryStr = atob(params.data);
        const fmuBytes = new Uint8Array(binaryStr.length);
        for (let i = 0; i < binaryStr.length; i++) {
          fmuBytes[i] = binaryStr.charCodeAt(i);
        }

        // Extract modelDescription.xml from ZIP using container toolkit
        const xmlContent = readZipTextEntry(fmuBytes, "modelDescription.xml");
        if (!xmlContent) return { ok: false, error: "modelDescription.xml not found in FMU" };
        const desc = parseModelDescription(xmlContent);
        if (!desc.modelName || desc.modelName === "Unknown") {
          desc.modelName = params.name;
        }

        storeFmuArchive(context, params.name, desc.modelName, fmuBytes);
        const detectedBackend = detectFmuArchiveBackend(fmuBytes);

        // Extract FMI-LS-TI terminalsAndIcons.xml if present
        const terminalsXml =
          readZipTextEntry(fmuBytes, "terminalsAndIcons/terminalsAndIcons.xml") ??
          readZipTextEntry(fmuBytes, "terminalsAndIcons.xml") ??
          readZipTextEntry(fmuBytes, "fmi3TerminalsAndIcons.xml");
        const terminals = terminalsXml ? parseTerminalsAndIcons(terminalsXml) : desc.terminals;

        const source = generateFmuWrapperModelica(desc, `${params.name}.fmu`, params.packageName, terminals);
        const sanitizedName = sanitizeModelicaName(desc.modelName || params.name);
        const className = params.packageName ? `${params.packageName}.${sanitizedName}` : sanitizedName;
        const classKind: "model" | "block" = terminals && terminals.length > 0 ? "model" : "block";

        const inputs = desc.variables.filter((v) => v.causality === "input");
        const outputs = desc.variables.filter((v) => v.causality === "output");

        // Auto-inject into the workspace via LSP workspace edit
        const targetUri = params.targetUri ?? `memfs:///${sanitizedName}.mo`;
        try {
          await context.connection.workspace.applyEdit({
            documentChanges: [
              {
                kind: "create",
                uri: targetUri,
                options: { overwrite: true },
              } as import("vscode-languageserver").CreateFile,
              {
                textDocument: { uri: targetUri, version: null },
                edits: [
                  { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: source },
                ],
              },
            ],
          });
          context.connection.console.info(`[fmu-import] Wrote wrapper to ${targetUri}`);
        } catch {
          // Non-fatal: the source is still returned in the response
        }

        // Also register the FMU entity for class resolution
        const fmuEntity = {
          name: sanitizedName,
          compositeName: className,
          kind: classKind,
          classKind,
          description: desc.description ?? "",
          instantiated: true,
          instantiate() {},
          variables: desc.variables,
        };
        const fmuUri = `__fmu__:${params.name}`;
        context.workspaceManager.workspaceInstances.set(fmuUri, [fmuEntity]);
        context.connection.console.info(
          `[fmu-import] Registered FMU entity '${params.name}' (backend: ${detectedBackend.backend})`,
        );

        return {
          ok: true,
          source,
          uri: targetUri,
          modelName: desc.modelName,
          className,
          classKind,
          backend: detectedBackend.backend,
          inputCount: inputs.length,
          outputCount: outputs.length,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[fmu-import] Failed:`, msg);
        return { ok: false, error: msg };
      }
    },
  );
}
