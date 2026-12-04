// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CstIncrementalParser } from "@modelscript/dsl/unparser";
import { getXmlWasmParser, initXmlParserFromBytes } from "@modelscript/dsl/xml";
import { CstEditWorkerCore, type CstEditWorkerRequest } from "./cst-edit-worker-core";

const core = new CstEditWorkerCore();
let psseLoaderStarted = false;
let sysml2LoaderStarted = false;
let modelicaLoaderStarted = false;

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
      const [resp, { createWasmParser }, { registerPreloadedWasmParser }] = await Promise.all([
        fetch(`${origin}/lsp/server/dist/psse.wasm`),
        import("@modelscript/psse/wasm"),
        import("@modelscript/dsl/bindings"),
      ]);
      if (!resp.ok) return;
      const buf = await resp.arrayBuffer();
      const { parser, facade } = await createWasmParser(new Uint8Array(buf));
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
      const [resp, { createWasmParser }, { registerPreloadedWasmParser }, { registerSysmlWasmParser }] =
        await Promise.all([
          fetch(`${origin}/lsp/server/dist/sysml2.wasm`),
          import("@modelscript/sysml2/parser"),
          import("@modelscript/dsl/bindings"),
          import("@modelscript/sysml2/cst-utils"),
        ]);
      if (!resp.ok) return;
      const buf = await resp.arrayBuffer();
      const { parser, facade } = await createWasmParser(new Uint8Array(buf));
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
      const [resp, { createWasmParser }, { registerPreloadedWasmParser }] = await Promise.all([
        fetch(`${origin}/lsp/server/dist/modelica.wasm`),
        import("@modelscript/modelica/parser"),
        import("@modelscript/dsl/bindings"),
      ]);
      if (!resp.ok) return;
      const buf = await resp.arrayBuffer();
      const { parser, facade } = await createWasmParser(new Uint8Array(buf));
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
        const resp = await fetch(url);
        if (!resp.ok) continue;
        const buf = await resp.arrayBuffer();
        initXmlParserFromBytes(new Uint8Array(buf));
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
