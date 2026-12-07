// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { setActiveEditorLspTransport, type EditorLspTransport } from "../src/transport.js";
import { DiagramMacro } from "../src/workbench/markdown/macros/DiagramMacro.js";
import { MarkdownViewer } from "../src/workbench/markdown/MarkdownViewer.js";
import { DEFAULT_SIMULATE_TIMEOUT_MS, setActiveLspTransport, simulate } from "../src/workbench/util/lsp-bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  setActiveLspTransport(null);
  setActiveEditorLspTransport(null);
});

describe("EditorModals Copy Intranet Embed snippet", () => {
  it("emits type='module', snippet-id attribute, and single /embed/editor replacement", () => {
    const editorModalsSrc = fs.readFileSync(
      path.resolve(__dirname, "../src/workbench/panels/EditorModals.tsx"),
      "utf8",
    );

    const moduleScriptMatches = editorModalsSrc.match(
      /<script type="module" src="\$\{params\.origin\}\/static\/embed\.js" defer><\/script>/g,
    );
    assert.equal(moduleScriptMatches?.length, 2, 'Both embed snippets must include type="module"');
    assert.ok(
      editorModalsSrc.includes(
        '<modelscript-editor snippet-id="${params.snippetId}" height="${height}"></modelscript-editor>',
      ),
      "Primary snippet must use snippet-id attribute",
    );
    assert.equal(
      editorModalsSrc.includes("<modelscript-editor editor="),
      false,
      "Primary snippet must not use legacy editor= attribute",
    );
    assert.ok(
      editorModalsSrc.includes('.replace("/editor", "/embed/editor")'),
      "Fallback URL must replace /editor with /embed/editor",
    );
    assert.equal(
      editorModalsSrc.includes('.replace("/editor", "/embed/editor").replace("/editor", "/embed/editor")'),
      false,
      "Fallback URL must not chain multiple /editor replacements",
    );
  });
});

describe("MarkdownViewer & DiagramMacro XSS hardening", () => {
  it("ignores unknown remark directives so arbitrary HTML tags cannot be injected", () => {
    const md = [
      ":script[alert(1)]",
      "",
      '::iframe{src="https://evil.example/payload"}',
      "",
      "::requirements{target=REQ-1}",
      "",
      "Value is {{alpha}}.",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownViewer, {
        content: md,
        context: { alpha: 42 },
        requirements: [{ id: "REQ-1", text: "Safe output", status: "pass" }],
      }),
    );

    assert.equal(/<script\b/i.test(html), false, "Unknown :script directive must not render <script>");
    assert.equal(/<iframe\b/i.test(html), false, "Unknown ::iframe directive must not render <iframe>");
    assert.ok(html.includes("requirements-macro"), "Allowed ::requirements directive should still render");
    assert.ok(html.includes("42"), "Allowed {{alpha}} interpolation should still render");
  });

  it("sanitizes SVG markup in DiagramMacro via DOMPurify before rendering", async () => {
    const { JSDOM } = (await import("jsdom")) as {
      JSDOM: new (html: string) => { window: Window & typeof globalThis };
    };
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const dom = new JSDOM("");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: dom.window,
    });

    try {
      const maliciousSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><script>alert(1)</script><rect width="50" height="50" onload="alert(2)" /><foreignObject><iframe src="https://evil.example"></iframe></foreignObject></svg>';
      const html = renderToStaticMarkup(
        React.createElement(DiagramMacro, {
          model: "SafeCircuit",
          svg: maliciousSvg,
        }),
      );

      assert.equal(/<script\b/i.test(html), false, "Sanitized SVG must strip <script>");
      assert.equal(/\bonload\s*=/i.test(html), false, "Sanitized SVG must strip onload handlers");
      assert.equal(/<iframe\b/i.test(html), false, "Sanitized SVG must strip <iframe>");
      assert.ok(html.includes("<rect"), "Valid SVG primitives must be preserved");
    } finally {
      if (prevWindow) {
        Object.defineProperty(globalThis, "window", prevWindow);
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });
});

describe("lsp-bridge simulate() timeout watchdog", () => {
  it("defaults timeout to 35000ms and rejects when simulation hangs past timeoutMs", async () => {
    assert.equal(DEFAULT_SIMULATE_TIMEOUT_MS, 35_000);

    const hangingTransport: EditorLspTransport = {
      sendRequest<R = unknown>(): Promise<R> {
        return new Promise<R>(() => {
          // Intentionally never resolves
        });
      },
      sendNotification() {
        // no-op
      },
    };
    setActiveLspTransport(hangingTransport);

    await assert.rejects(
      () => simulate("file:///hung-model.mo", { className: "HungModel", timeoutMs: 30 }),
      /Simulation timed out after 30ms/,
    );
  });
});

describe("Wave 3 Track 5 — Packaging, token transport & draft autosave", () => {
  it("exposes modelscript-editor.css in @modelscript/editor package exports", () => {
    const pkgJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../package.json"), "utf8")) as {
      exports?: Record<string, unknown>;
    };
    assert.equal(pkgJson.exports?.["./workbench/modelscript-editor.css"], "./dist/workbench/modelscript-editor.css");
  });

  it("implements debounced 512 KB capped localStorage draft autosave and restore in ModelScriptEditor", () => {
    const editorSrc = fs.readFileSync(path.resolve(__dirname, "../src/workbench/ModelScriptEditor.tsx"), "utf8");
    assert.ok(editorSrc.includes('DRAFT_STORAGE_PREFIX = "modelscript.draft.v1:"'));
    assert.ok(editorSrc.includes("MAX_DRAFT_BYTES = 512 * 1024"));
    assert.ok(editorSrc.includes("scheduleDraftAutosave"));
    assert.ok(editorSrc.includes("clearPendingDraft"));
    assert.ok(editorSrc.includes("readEditorDraft"));
    assert.ok(editorSrc.includes("writeEditorDraft"));
    assert.ok(editorSrc.includes("clearEditorDraft"));
  });

  it("reads embed_token from hash/postMessage and scrubs legacy ?embed_token= via history.replaceState", () => {
    const embedPageSrc = fs.readFileSync(
      path.resolve(__dirname, "../../../apps/web/src/pages/EmbedModelScriptEditorPage.tsx"),
      "utf8",
    );
    assert.ok(embedPageSrc.includes("parseEmbedHash"));
    assert.ok(embedPageSrc.includes('case "SET_EMBED_TOKEN":'));
    assert.ok(embedPageSrc.includes("scrubLegacyQueryEmbedToken"));
    assert.ok(embedPageSrc.includes("window.history?.replaceState"));
  });

  it("serves immutable versioned /static/embed@:version.js and /static/embed.iife.js routes in API app", () => {
    const apiAppSrc = fs.readFileSync(
      path.resolve(__dirname, "../../../apps/api/src/bootstrap/static-serving.ts"),
      "utf8",
    );
    assert.ok(apiAppSrc.includes('app.get("/static/embed.js"'));
    assert.ok(apiAppSrc.includes('app.get("/static/embed.iife.js"'));
    assert.ok(apiAppSrc.includes('app.get("/static/embed@:version.js"'));
    assert.ok(apiAppSrc.includes('app.get("/static/embed@:version.iife.js"'));
    assert.ok(apiAppSrc.includes("public, max-age=31536000, immutable"));
  });
});
