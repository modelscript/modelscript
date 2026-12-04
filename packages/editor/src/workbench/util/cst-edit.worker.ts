// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CstIncrementalParser } from "@modelscript/dsl/unparser";
import { getXmlWasmParser, initXmlParserFromBytes } from "@modelscript/dsl/xml";
import { CstEditWorkerCore, type CstEditWorkerRequest } from "./cst-edit-worker-core";

const core = new CstEditWorkerCore();
let psseLoaderStarted = false;
let sysml2LoaderStarted = false;
let modelicaLoaderStarted = false;

/**
 * Fetches a WebAssembly binary and returns its bytes only when the response is OK *and* starts with
 * the `\0asm` magic word. Dev servers and SPA hosts often answer unknown asset paths with `index.html`
 * (HTTP 200), which would otherwise surface as `WebAssembly.instantiate(): expected magic word 00 61 73 6d`.
 */
async function fetchWasmBytes(url: string): Promise<Uint8Array | null> {
  const resp = await fetch(url);
  if (!resp.ok) return null;
  const bytes = new Uint8Array(await resp.arrayBuffer());
  if (bytes.length < 4 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    return null;
  }
  return bytes;
}

function ensurePsseParserLoaded(): void {
  if (psseLoaderStarted) return;
  psseLoaderStarted = true;
  void (async () => {
    try {
      const origin =
        typeof self !== "undefined" && self.location?.origin && self.location.origin !== "null"
          ? self.location.origin
          : "";
      if (!origin) return;
      const [bytes, { createWasmParser }, { registerPreloadedWasmParser }] = await Promise.all([
        fetchWasmBytes(`${origin}/lsp/server/dist/psse.wasm`),
        import("@modelscript/psse/wasm"),
        import("@modelscript/dsl/bindings"),
      ]);
      if (!bytes) return;
      const { parser, facade } = await createWasmParser(bytes);
      registerPreloadedWasmParser("psse", parser as never, facade as never);
      core.setLanguageParser("psse", parser as unknown as CstIncrementalParser);
    } catch {
      // Fallback to LSP backend if psse.wasm cannot be fetched
    }
  })();
}

function ensureSysml2ParserLoaded(): void {
  if (sysml2LoaderStarted) return;
  sysml2LoaderStarted = true;
  void (async () => {
    try {
      const origin =
        typeof self !== "undefined" && self.location?.origin && self.location.origin !== "null"
          ? self.location.origin
          : "";
      if (!origin) return;
      const [bytes, { createWasmParser }, { registerPreloadedWasmParser }, { registerSysmlWasmParser }] =
        await Promise.all([
          fetchWasmBytes(`${origin}/lsp/server/dist/sysml2.wasm`),
          import("@modelscript/sysml2/parser"),
          import("@modelscript/dsl/bindings"),
          import("@modelscript/sysml2/cst-utils"),
        ]);
      if (!bytes) return;
      const { parser, facade } = await createWasmParser(bytes);
      registerPreloadedWasmParser("sysml2", parser as never, facade as never);
      registerSysmlWasmParser(parser as never);
      core.setLanguageParser("sysml2", parser as unknown as CstIncrementalParser);
    } catch {
      // Fallback to LSP backend if sysml2.wasm cannot be fetched
    }
  })();
}

function ensureModelicaParserLoaded(): void {
  if (modelicaLoaderStarted) return;
  modelicaLoaderStarted = true;
  void (async () => {
    try {
      const origin =
        typeof self !== "undefined" && self.location?.origin && self.location.origin !== "null"
          ? self.location.origin
          : "";
      if (!origin) return;
      const [bytes, { createWasmParser }, { registerPreloadedWasmParser }] = await Promise.all([
        fetchWasmBytes(`${origin}/lsp/server/dist/modelica.wasm`),
        import("@modelscript/modelica/parser"),
        import("@modelscript/dsl/bindings"),
      ]);
      if (!bytes) return;
      const { parser, facade } = await createWasmParser(bytes);
      registerPreloadedWasmParser("modelica", parser as never, facade as never);
      core.setLanguageParser("modelica", parser as unknown as CstIncrementalParser);
    } catch {
      // Fallback to LSP backend if modelica.wasm cannot be fetched
    }
  })();
}

// Lazily load the single shared xml/parser.wasm (~850KB, ~250KB gzipped) for all XML-family languages.
// While initializing, CstDocumentSession transparently uses the streaming XML CST fallback and
// seamlessly upgrades live sessions to the incremental WASM GLR tree once ready.
void (async () => {
  try {
    const origin =
      typeof self !== "undefined" && self.location?.origin && self.location.origin !== "null"
        ? self.location.origin
        : "";
    if (!origin) return;
    const candidates = [
      `${origin}/lsp/server/dist/xml.wasm`,
      `${origin}/lsp/server/dist/pscad.wasm`,
      `${origin}/lsp/xml/parser.wasm`,
      `${origin}/wasm/xml-parser.wasm`,
    ];
    for (const url of candidates) {
      try {
        const bytes = await fetchWasmBytes(url);
        if (!bytes) continue;
        initXmlParserFromBytes(bytes);
        const parser = getXmlWasmParser() as unknown as CstIncrementalParser | null;
        if (parser) {
          core.setXmlParser(parser);
          return;
        }
      } catch {
        // Try next candidate URL
      }
    }
  } catch {
    // Streaming XML CST fallback remains active
  }
})();

self.onmessage = async (event: MessageEvent<CstEditWorkerRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;
  if ("langId" in msg && typeof msg.langId === "string") {
    const langLower = msg.langId.toLowerCase();
    if (langLower === "psse") {
      ensurePsseParserLoaded();
    } else if (langLower === "sysml2" && msg.type === "applyActions") {
      ensureSysml2ParserLoaded();
    } else if (langLower === "modelica") {
      ensureModelicaParserLoaded();
    }
  }
  const response = await core.handleMessageAsync(msg);
  if (response) {
    self.postMessage(response);
  }
};
