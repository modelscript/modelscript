// SPDX-License-Identifier: AGPL-3.0-or-later

import { compressEditorPayload, decompressEditorPayload } from "@modelscript/editor/workbench/util/permalink";
import { ModelScriptEmbed } from "@modelscript/embed";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("Embed RPC & URL Parameter Contract Suite", () => {
  it("verifies EmbedModelScriptEditorPage handles ?source=, ?code=, ?theme=, SET_THEME, ?readOnly=, EmbedErrorBoundary, and strict postMessage origins", () => {
    const embedPageSrc = fs.readFileSync(
      path.resolve(import.meta.dirname, "../src/pages/EmbedModelScriptEditorPage.tsx"),
      "utf8",
    );

    assert.ok(
      embedPageSrc.includes('params.get("source") ?? params.get("code")'),
      "EmbedModelScriptEditorPage must support both ?source= and ?code= query parameters",
    );

    assert.ok(
      embedPageSrc.includes('initialSearchParams.get("theme")') &&
        embedPageSrc.includes('new URLSearchParams(location.search).get("theme")') &&
        embedPageSrc.includes('case "SET_THEME":') &&
        embedPageSrc.includes("colorMode={embedTheme}"),
      "EmbedModelScriptEditorPage must sync ?theme= and SET_THEME RPC into embedTheme / colorMode",
    );

    assert.ok(
      embedPageSrc.includes('searchParams.get("readOnly")') &&
        embedPageSrc.includes('searchParams.get("readonly")') &&
        embedPageSrc.includes('readOnlyParam === "1" || readOnlyParam === "true"') &&
        embedPageSrc.includes("readOnly={isReadOnly}"),
      "EmbedModelScriptEditorPage must parse ?readOnly=1|true and ?readonly=1|true and forward readOnly={isReadOnly} to ModelScriptEditor",
    );

    assert.ok(
      embedPageSrc.includes("protocolVersion: 1") &&
        embedPageSrc.includes('type: "EMBED_ERROR"') &&
        embedPageSrc.includes('type: "EMBED_LOADED"') &&
        embedPageSrc.includes('data-testid="embed-load-error"'),
      "EmbedModelScriptEditorPage must send protocolVersion: 1, EMBED_LOADED, EMBED_ERROR, and render an explicit load error card",
    );

    assert.ok(
      embedPageSrc.includes('params.delete("embed_token")') && embedPageSrc.includes('params.delete("parentOrigin")'),
      "EmbedModelScriptEditorPage must strip embed_token and parentOrigin from Open-in-editor launch URLs",
    );

    assert.ok(
      embedPageSrc.includes("top: 12px;") &&
        embedPageSrc.includes("right: 16px;") &&
        embedPageSrc.includes("top: 10px;") &&
        embedPageSrc.includes("right: 10px;"),
      "EmbedModelScriptEditorPage WatermarkPill must position cleanly without colliding with bottom-right diagram toolbar",
    );

    assert.ok(
      embedPageSrc.includes("class EmbedErrorBoundary extends React.Component") &&
        embedPageSrc.includes("<EmbedErrorBoundary") &&
        embedPageSrc.includes("</EmbedErrorBoundary>"),
      "EmbedModelScriptEditorPage must wrap ModelScriptEditor in EmbedErrorBoundary",
    );

    assert.ok(
      !embedPageSrc.includes("postMessage(") ||
        (!/postMessage\([^;]*,\s*["']\*["']\s*\)/.test(embedPageSrc) &&
          !/getTargetOrigin[\s\S]*return\s+["']\*["']/.test(embedPageSrc)),
      "EmbedModelScriptEditorPage must never fall back to wildcard '*' postMessage targetOrigin",
    );
    assert.ok(
      embedPageSrc.includes("if (!targetOrigin) return;") &&
        embedPageSrc.includes("if (ev.source !== window.parent) return;") &&
        embedPageSrc.includes("if (ev.origin !== targetOrigin) return;"),
      "EmbedModelScriptEditorPage must enforce strict targetOrigin, ev.source, and ev.origin checks on incoming RPC messages",
    );
  });

  it("flushes queued RPC messages once on EMBED_READY, handles setTheme/setCode/triggerSimulate, and rejects mismatched ev.origin or ev.source", () => {
    const globalRecord = globalThis as unknown as {
      document?: unknown;
      window?: unknown;
    };
    const origDocument = globalRecord.document;
    const origWindow = globalRecord.window;

    try {
      const postedMessages: Array<{ msg: Record<string, unknown>; origin: string }> = [];
      const mockContentWindow = {
        postMessage: (msg: Record<string, unknown>, origin: string) => {
          postedMessages.push({ msg, origin });
        },
      };
      const otherWindow = {
        postMessage: () => {},
      };
      const iframeAttrs = new Map<string, string>();
      let removed = false;
      const mockIframe = {
        src: "",
        title: "",
        style: {} as Record<string, string>,
        contentWindow: mockContentWindow,
        setAttribute: (name: string, value: string) => iframeAttrs.set(name, value),
        getAttribute: (name: string) => iframeAttrs.get(name) ?? null,
        remove: () => {
          removed = true;
        },
      };
      const mockContainer = {
        appendChild: (child: unknown) => child,
      } as unknown as HTMLElement;

      const messageListeners = new Set<(ev: MessageEvent) => void>();
      const dispatchWindowMessage = (ev: { origin: string; source: unknown; data: unknown }) => {
        for (const listener of messageListeners) {
          listener(ev as unknown as MessageEvent);
        }
      };

      globalRecord.document = {
        createElement: (tag: string) => {
          assert.strictEqual(tag, "iframe");
          return mockIframe;
        },
      };
      globalRecord.window = {
        location: { origin: "https://docs.example.org" },
        addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
          if (type === "message") messageListeners.add(fn);
        },
        removeEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
          if (type === "message") messageListeners.delete(fn);
        },
      };

      const embed = new ModelScriptEmbed({
        container: mockContainer,
        dialect: "modelica",
        code: "model Initial end Initial;",
        embedOrigin: "https://modelscript.net",
      });

      let readyCount = 0;
      const codeChangedEvents: unknown[] = [];
      embed.on("EMBED_READY", () => {
        readyCount += 1;
      });
      embed.on("CODE_CHANGED", (data) => {
        codeChangedEvents.push(data);
      });

      // Queue commands before EMBED_READY
      embed.setTheme("dark");
      embed.setCode("model Updated\n  Real x;\nend Updated;");
      embed.triggerSimulate({ stopTime: 5, stepSize: 0.01 });

      assert.strictEqual(
        postedMessages.length,
        0,
        "Commands before EMBED_READY must be queued, not posted immediately",
      );

      // Spoofed origin must be rejected
      dispatchWindowMessage({
        origin: "https://attacker.example.com",
        source: mockContentWindow,
        data: { type: "EMBED_READY", capabilities: [] },
      });
      assert.strictEqual(readyCount, 0, "EMBED_READY from mismatched origin must be rejected");
      assert.strictEqual(postedMessages.length, 0, "Queued messages must not flush on mismatched origin");

      // Spoofed source window must be rejected
      dispatchWindowMessage({
        origin: "https://modelscript.net",
        source: otherWindow,
        data: { type: "EMBED_READY", capabilities: [] },
      });
      assert.strictEqual(readyCount, 0, "EMBED_READY from mismatched ev.source must be rejected");
      assert.strictEqual(postedMessages.length, 0, "Queued messages must not flush on mismatched ev.source");

      // Valid EMBED_READY flushes queue exactly once
      dispatchWindowMessage({
        origin: "https://modelscript.net",
        source: mockContentWindow,
        data: { type: "EMBED_READY", capabilities: ["SET_THEME", "SET_CODE", "TRIGGER_SIMULATE"] },
      });

      assert.strictEqual(readyCount, 1);
      assert.strictEqual(postedMessages.length, 3, "Queued messages must flush once on valid EMBED_READY");
      assert.deepStrictEqual(
        postedMessages.map((entry) => entry.msg),
        [
          { type: "SET_THEME", theme: "dark" },
          { type: "SET_CODE", code: "model Updated\n  Real x;\nend Updated;" },
          { type: "TRIGGER_SIMULATE", options: { stopTime: 5, stepSize: 0.01 } },
        ],
      );
      for (const entry of postedMessages) {
        assert.strictEqual(entry.origin, "https://modelscript.net");
      }

      // Subsequent calls after EMBED_READY send immediately once each
      embed.setTheme("light");
      embed.setCode("model Final end Final;");
      embed.triggerSimulate();

      assert.strictEqual(postedMessages.length, 6);
      assert.deepStrictEqual(
        postedMessages.slice(3).map((entry) => entry.msg),
        [
          { type: "SET_THEME", theme: "light" },
          { type: "SET_CODE", code: "model Final end Final;" },
          { type: "TRIGGER_SIMULATE" },
        ],
      );

      // Incoming events also strictly validate ev.origin and ev.source
      dispatchWindowMessage({
        origin: "https://attacker.example.com",
        source: mockContentWindow,
        data: { type: "CODE_CHANGED", code: "pwned" },
      });
      dispatchWindowMessage({
        origin: "https://modelscript.net",
        source: otherWindow,
        data: { type: "CODE_CHANGED", code: "spoofed" },
      });
      assert.strictEqual(codeChangedEvents.length, 0);

      dispatchWindowMessage({
        origin: "https://modelscript.net",
        source: mockContentWindow,
        data: { type: "CODE_CHANGED", code: "model Legit end Legit;" },
      });
      assert.strictEqual(codeChangedEvents.length, 1);
      assert.deepStrictEqual(codeChangedEvents[0], { type: "CODE_CHANGED", code: "model Legit end Legit;" });

      embed.destroy();
      assert.strictEqual(removed, true);
      assert.strictEqual(messageListeners.size, 0);
    } finally {
      globalRecord.document = origDocument;
      globalRecord.window = origWindow;
    }
  });

  it("rejects decompression bombs, v > 1, and non-string files in decompressEditorPayload", () => {
    const valid = compressEditorPayload({
      v: 1,
      lang: "modelica",
      code: "model Ok end Ok;",
      files: { "Main.mo": "model Ok end Ok;" },
    });
    const decodedValid = decompressEditorPayload(`#m=${valid}`);
    assert.ok(decodedValid);
    assert.strictEqual(decodedValid.code, "model Ok end Ok;");
    assert.deepStrictEqual(decodedValid.files, { "Main.mo": "model Ok end Ok;" });

    // 1. Decompression bomb (> 5 MB inflated)
    const bombToken = compressEditorPayload({
      v: 1,
      lang: "modelica",
      code: "A".repeat(5 * 1024 * 1024 + 4096),
    });
    assert.strictEqual(decompressEditorPayload(`#m=${bombToken}`), null);

    // 2. Unsupported schema version v > 1
    const futureToken = compressEditorPayload({
      v: 2,
      lang: "modelica",
      code: "model Future end Future;",
    });
    assert.strictEqual(decompressEditorPayload(`#m=${futureToken}`), null);

    // 3. Non-string values inside files map
    const badFilesToken = compressEditorPayload({
      v: 1,
      lang: "modelica",
      code: "model BadFiles end BadFiles;",
      files: { "Main.mo": 123 as unknown as string },
    });
    assert.strictEqual(decompressEditorPayload(`#m=${badFilesToken}`), null);
  });
});
