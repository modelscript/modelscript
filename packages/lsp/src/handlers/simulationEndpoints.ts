// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Orchestrator } from "@modelscript/exchange/cosim";
import type { LspContext } from "../lsp-context.js";
import { executeSimulateRequest } from "./simulation/arena-sim-runner.js";
import { registerCosimAndDebugHandlers } from "./simulation/cosim-debug-handlers.js";
import { computeModelReachability } from "./simulation/reachability.js";
import { registerScriptAndWasmHandlers } from "./simulation/script-wasm-handlers.js";
import {
  flattenTargetClass,
  flattenTargetClassOrPolyglot,
  resolveTargetClass,
} from "./simulation/target-resolution.js";
import {
  _formatDebugValue,
  type ReachabilityRequestParams,
  type SimulateRequestParams,
  type SimulateResponse,
} from "./simulation/types.js";

export {
  _formatDebugValue,
  computeModelReachability,
  flattenTargetClass,
  flattenTargetClassOrPolyglot,
  resolveTargetClass,
};

const activeCosimSessions = new Map<string, Orchestrator>();

/**
 * Registers all simulation, co-simulation, debugging, script/notebook, WASM compilation,
 * and reachability endpoints on the LSP connection.
 */
export function registerSimulationEndpoints(context: LspContext): void {
  context.connection.onRequest(
    "modelscript/simulate",
    async (params: SimulateRequestParams): Promise<SimulateResponse> => {
      context.connection.console.info(
        `[simulate] Requested simulation for URI: ${params.uri} class: ${params.className}`,
      );
      const doc = context.documents.get(params.uri);
      await context.parserService.ensureLanguageParserLoaded(doc?.languageId || params.uri);
      if (doc && doc.uri.endsWith(".mo") && doc.getText().includes("uses")) {
        await context.parserService.syncDocumentLibraryVersions?.(doc.uri, doc.getText());
      }
      if (doc && !params.skipValidation) {
        await context.validationService.flushValidation(params.uri);
        await context.validationService.validateTextDocument(doc);
        const inflight = context.state.activeValidationPromises.get(params.uri);
        if (inflight) await inflight;
      }

      return await executeSimulateRequest(context, params, doc, activeCosimSessions);
    },
  );

  registerCosimAndDebugHandlers(context, activeCosimSessions);
  registerScriptAndWasmHandlers(context);

  context.connection.onRequest("modelscript/computeReachability", async (params: ReachabilityRequestParams) => {
    return await computeModelReachability(context, params);
  });
}
