// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import {
  CanvasContextPool,
  ModelScriptEditorElement,
  ModelScriptEmbed,
  compressEmbedPayload,
  decompressEmbedPayload,
  getLaunchUrl,
  validateSymbolBinaryHeader,
  wrapWithSymbolBinaryHeader,
  type UniversalEmbedPayload,
} from "../src/index.js";

async function runTests() {
  console.log("Running @modelscript/embed unit tests...");

  // 1. Test single-file payload compression & decompression
  const singleFilePayload: UniversalEmbedPayload = {
    v: 1,
    lang: "modelica",
    code: "model Test\n  Real x;\nequation\n  der(x) = -x;\nend Test;",
    view: "diagram",
    anchor: {
      elementId: "x",
      kind: "component",
      line: 2,
    },
  };

  const token = compressEmbedPayload(singleFilePayload);
  assert.ok(typeof token === "string" && token.length > 0, "Token should be non-empty string");

  const decompressed = decompressEmbedPayload(`m=${token}`);
  assert.ok(decompressed !== null, "Decompressed payload should not be null");
  assert.strictEqual(decompressed.code, singleFilePayload.code);
  assert.strictEqual(decompressed.lang, "modelica");
  assert.strictEqual(decompressed.anchor?.elementId, "x");
  assert.strictEqual(decompressed.anchor?.line, 2);

  // 2. Test routing: single-file -> ModelScript Editor
  const launch1 = getLaunchUrl(singleFilePayload);
  assert.strictEqual(launch1.target, "modelscript");
  assert.ok(launch1.url.startsWith("/editor#m="));

  // 3. Test routing: multi-file -> Full IDE
  const multiFilePayload: UniversalEmbedPayload = {
    v: 1,
    lang: "modelica",
    code: "package MyPkg ... end MyPkg;",
    isMultiFile: true,
    artifactId: "42",
    anchor: {
      elementId: "SubComponentA",
    },
  };

  const launch2 = getLaunchUrl(multiFilePayload);
  assert.strictEqual(launch2.target, "ide");
  assert.strictEqual(launch2.url, "/vscode/workbench/#memfs:42&anchor=SubComponentA");

  // 4. Test polyglot dialect support
  const stepPayload: UniversalEmbedPayload = {
    v: 1,
    lang: "step",
    code: "ISO-10303-21; ... END-ISO-10303-21;",
    view: "cad",
    anchor: {
      elementId: "SOLID_BODY_1",
      kind: "cad-node",
    },
  };
  const stepToken = compressEmbedPayload(stepPayload);
  const decompressedStep = decompressEmbedPayload(stepToken);
  assert.strictEqual(decompressedStep?.lang, "step");
  assert.strictEqual(decompressedStep?.view, "cad");
  // 5. Test MSYM Binary Header validation & wrapping
  const dummyPayload = new TextEncoder().encode("DUMMY_SYMBOL_DATA");
  const wrapped = wrapWithSymbolBinaryHeader(dummyPayload, 1);
  const validResult = validateSymbolBinaryHeader(wrapped);
  assert.strictEqual(validResult.valid, true, "Valid MSYM header should pass");
  assert.strictEqual(validResult.schemaVersion, 1);
  assert.strictEqual(validResult.dialect, 1);

  // Corrupted magic bytes test
  const corrupted = wrapped.slice(0);
  new Uint8Array(corrupted)[0] = 0x58; // 'X' instead of 'M'
  const invalidResult = validateSymbolBinaryHeader(corrupted);
  assert.strictEqual(invalidResult.valid, false, "Corrupted magic bytes should fail");

  // Server-wrapped Big-Endian buffer test
  const serverHeader = Buffer.alloc(16);
  serverHeader.write("MSYM", 0, 4, "ascii");
  serverHeader.writeUInt16BE(1, 4);
  serverHeader.writeUInt16BE(1, 6);
  serverHeader.writeUInt32BE(0, 8);
  serverHeader.writeUInt32BE(dummyPayload.length, 12);
  const serverBuffer = Buffer.concat([serverHeader, Buffer.from(dummyPayload)]);
  const serverSlice = serverBuffer.buffer.slice(
    serverBuffer.byteOffset,
    serverBuffer.byteOffset + serverBuffer.byteLength,
  );
  const serverResult = validateSymbolBinaryHeader(serverSlice);
  assert.strictEqual(serverResult.valid, true, "Server-wrapped MSYM header should pass validation");
  assert.strictEqual(serverResult.schemaVersion, 1);
  assert.strictEqual(serverResult.dialect, 1);

  // 6. Test CanvasContextPool LRU eviction and sleep transitions
  const pool = new CanvasContextPool(3); // limit of 3
  const sleepLog: string[] = [];
  const wakeLog: string[] = [];

  const sub1 = {
    id: "viewer-1",
    onSleep: () => sleepLog.push("viewer-1"),
    onWake: () => wakeLog.push("viewer-1"),
    captureSnapshot: () => "data:image/webp;base64,SNAP1",
  };
  const sub2 = {
    id: "viewer-2",
    onSleep: () => sleepLog.push("viewer-2"),
    onWake: () => wakeLog.push("viewer-2"),
    captureSnapshot: () => "data:image/webp;base64,SNAP2",
  };
  const sub3 = {
    id: "viewer-3",
    onSleep: () => sleepLog.push("viewer-3"),
    onWake: () => wakeLog.push("viewer-3"),
  };
  const sub4 = {
    id: "viewer-4",
    onSleep: () => sleepLog.push("viewer-4"),
    onWake: () => wakeLog.push("viewer-4"),
  };

  pool.requestActive(sub1);
  pool.requestActive(sub2);
  pool.requestActive(sub3);
  assert.strictEqual(pool.getActiveCount(), 3);
  assert.strictEqual(pool.isActive("viewer-1"), true);
  assert.strictEqual(pool.isActive("viewer-2"), true);
  assert.strictEqual(pool.isActive("viewer-3"), true);

  // Re-requesting active viewer-1 marks it MRU: order is now [viewer-2, viewer-3, viewer-1]
  pool.requestActive(sub1);

  // Request 4th viewer: viewer-2 should be evicted (put to sleep)
  pool.requestActive(sub4);
  assert.strictEqual(pool.getActiveCount(), 3);
  assert.strictEqual(pool.isActive("viewer-2"), false);
  assert.strictEqual(pool.isActive("viewer-4"), true);
  assert.deepStrictEqual(sleepLog, ["viewer-2"]);
  assert.strictEqual(pool.getSnapshot("viewer-2"), "data:image/webp;base64,SNAP2");

  // Release viewer-3: count drops to 2
  pool.release("viewer-3");
  assert.strictEqual(pool.getActiveCount(), 2);
  assert.strictEqual(pool.isActive("viewer-3"), false);

  // 7. Test expanded polyglot dialects & snippetId / embedToken payload fields
  const gensysPayload: UniversalEmbedPayload = {
    v: 1,
    lang: "gensys",
    code: "## GENSYS Vehicle Model",
    view: "diagram",
    snippetId: "modelscript-abc123def456",
    embedToken: "signed.token.123",
  };
  const gensysToken = compressEmbedPayload(gensysPayload);
  const decompressedGensys = decompressEmbedPayload(gensysToken);
  assert.strictEqual(decompressedGensys?.lang, "gensys");
  assert.strictEqual(decompressedGensys?.snippetId, "modelscript-abc123def456");
  assert.strictEqual(decompressedGensys?.embedToken, "signed.token.123");

  // 8. Test ModelScriptEmbed iframe grants WebXR & fullscreen permissions
  const globalRecord = globalThis as unknown as {
    document?: unknown;
    window?: unknown;
  };
  const origDocument = globalRecord.document;
  const origWindow = globalRecord.window;
  try {
    const iframeAttrs = new Map<string, string>();
    let removed = false;
    const mockIframe = {
      src: "",
      style: {} as Record<string, string>,
      contentWindow: null,
      setAttribute: (name: string, value: string) => {
        iframeAttrs.set(name, value);
      },
      getAttribute: (name: string) => iframeAttrs.get(name) ?? null,
      remove: () => {
        removed = true;
      },
    };
    const appended: unknown[] = [];
    const mockContainer = {
      appendChild: (child: unknown) => {
        appended.push(child);
        return child;
      },
    } as unknown as HTMLElement;
    const messageListeners = new Set<unknown>();

    globalRecord.document = {
      createElement: (tag: string) => {
        assert.strictEqual(tag, "iframe");
        return mockIframe;
      },
    };
    globalRecord.window = {
      location: { origin: "https://docs.example.org" },
      addEventListener: (_type: string, fn: unknown) => {
        messageListeners.add(fn);
      },
      removeEventListener: (_type: string, fn: unknown) => {
        messageListeners.delete(fn);
      },
    };

    const embed = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "step",
      code: "ISO-10303-21; END-ISO-10303-21;",
      view: "cad",
      embedOrigin: "https://modelscript.net",
    });

    assert.strictEqual(appended.length, 1);
    assert.strictEqual(appended[0], mockIframe);
    assert.ok(mockIframe.src.startsWith("https://modelscript.net/embed/editor#m="));
    const allowAttr = mockIframe.getAttribute("allow");
    assert.strictEqual(allowAttr, "clipboard-read; clipboard-write; xr-spatial-tracking; fullscreen");
    assert.ok(allowAttr.includes("xr-spatial-tracking"), "iframe allow attribute must include xr-spatial-tracking");
    assert.ok(allowAttr.includes("fullscreen"), "iframe allow attribute must include fullscreen");
    assert.strictEqual(messageListeners.size, 1);

    embed.destroy();
    assert.strictEqual(removed, true);
    assert.strictEqual(messageListeners.size, 0);
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 9. Test decompression bomb rejection (> 5 MB inflated payload from small compressed token)
  const bombPayload: UniversalEmbedPayload = {
    v: 1,
    lang: "modelica",
    code: "A".repeat(5 * 1024 * 1024 + 4096),
  };
  const bombToken = compressEmbedPayload(bombPayload);
  assert.ok(bombToken.length < 100_000, "Compressed bomb token should be well below 2 MB input bound");
  const bombResult = decompressEmbedPayload(`#m=${bombToken}`);
  assert.strictEqual(bombResult, null, "Decompression bomb (> 5 MB inflated) must be rejected and return null");

  // 10. Test pendingMessages single-send-on-ready (no duplicate postMessage before EMBED_READY)
  try {
    const postedMessages: Array<{ msg: unknown; origin: string }> = [];
    const mockContentWindow = {
      postMessage: (msg: unknown, origin: string) => {
        postedMessages.push({ msg, origin });
      },
    };
    const iframeAttrs = new Map<string, string>();
    const mockIframe = {
      src: "",
      title: "",
      style: {} as Record<string, string>,
      contentWindow: mockContentWindow,
      setAttribute: (name: string, value: string) => iframeAttrs.set(name, value),
      getAttribute: (name: string) => iframeAttrs.get(name) ?? null,
      remove: () => {},
    };
    const mockContainer = {
      appendChild: (child: unknown) => child,
    } as unknown as HTMLElement;
    const messageListeners = new Set<(ev: MessageEvent) => void>();

    globalRecord.document = {
      createElement: () => mockIframe,
    };
    globalRecord.window = {
      location: { origin: "https://docs.example.org" },
      addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.add(fn),
      removeEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.delete(fn),
    };

    const embed = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "model A end A;",
      embedOrigin: "https://modelscript.net",
      title: "Custom Title",
      readOnly: true,
      sandbox: "allow-scripts allow-same-origin",
    });

    assert.strictEqual(mockIframe.title, "Custom Title");
    assert.strictEqual(mockIframe.getAttribute("sandbox"), "allow-scripts allow-same-origin");
    assert.ok(mockIframe.src.includes("readOnly=1"), "readOnly option should add readOnly=1 query param");

    // Send before EMBED_READY — should queue ONLY, not post immediately
    embed.setCode("model B end B;");
    embed.setTheme("light");
    assert.strictEqual(postedMessages.length, 0, "Messages before EMBED_READY must be queued, not posted");

    // Simulate EMBED_READY from iframe
    for (const listener of messageListeners) {
      listener({
        origin: "https://modelscript.net",
        source: mockContentWindow,
        data: { type: "EMBED_READY", capabilities: [] },
      } as unknown as MessageEvent);
    }

    assert.strictEqual(postedMessages.length, 2, "Queued messages should flush exactly once on EMBED_READY");
    assert.deepStrictEqual(
      postedMessages.map((p) => (p.msg as { type: string }).type),
      ["SET_CODE", "SET_THEME"],
    );

    // Send after EMBED_READY — should post immediately once
    embed.setView("code");
    assert.strictEqual(postedMessages.length, 3);
    assert.strictEqual((postedMessages[2]!.msg as { type: string }).type, "SET_VIEW");

    embed.destroy();
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 11. Test ModelScriptEditorElement observed attributes (src, height, controls, read-only)
  try {
    const observed = ModelScriptEditorElement.observedAttributes;
    for (const attr of ["src", "height", "controls", "read-only"]) {
      assert.ok(observed.includes(attr), `observedAttributes must include '${attr}'`);
    }

    const createdIframes: Array<{
      src: string;
      title: string;
      style: Record<string, string>;
      contentWindow: unknown;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      remove: () => void;
    }> = [];

    globalRecord.document = {
      createElement: (tag: string) => {
        if (tag === "div") {
          const children: unknown[] = [];
          return {
            style: {} as Record<string, string>,
            appendChild: (c: unknown) => {
              children.push(c);
              return c;
            },
            querySelector: () => createdIframes[createdIframes.length - 1] ?? null,
          };
        }
        const attrs = new Map<string, string>();
        const iframe = {
          src: "",
          title: "",
          style: {} as Record<string, string>,
          contentWindow: null,
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          getAttribute: (k: string) => attrs.get(k) ?? null,
          remove: () => {},
        };
        createdIframes.push(iframe);
        return iframe;
      },
    };
    globalRecord.window = {
      location: { origin: "https://wiki.example.org" },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const attrs = new Map<string, string>([
      ["src", "https://modelscript.net/embed/editor#m=testtoken"],
      ["height", "520px"],
      ["controls", "none"],
      ["read-only", ""],
    ]);
    let shadowContainer: { style: Record<string, string>; firstElementChild?: unknown } | null = null;
    class TestElement extends ModelScriptEditorElement {
      public isConnected = true;
      public textContent = "";
      public attachShadow() {
        const div = globalThis.document.createElement("div") as unknown as {
          style: Record<string, string>;
          firstElementChild?: unknown;
        };
        shadowContainer = div;
        return {
          appendChild: () => div,
          firstElementChild: div,
        } as unknown as ShadowRoot;
      }
      public getAttribute(name: string) {
        return attrs.get(name) ?? null;
      }
      public hasAttribute(name: string) {
        return attrs.has(name);
      }
    }

    const el = new TestElement();
    el.connectedCallback();
    assert.strictEqual(createdIframes.length, 1);
    const iframe = createdIframes[0]!;
    assert.strictEqual(iframe.title, "ModelScript Embedded Editor");
    assert.strictEqual(iframe.style.height, "520px");
    assert.strictEqual((shadowContainer as unknown as { style: Record<string, string> }).style.height, "520px");
    assert.ok(iframe.src.startsWith("https://modelscript.net/embed/editor?"));
    assert.ok(iframe.src.includes("controls=none"));
    assert.ok(iframe.src.includes("readOnly=1"));
    assert.ok(iframe.src.endsWith("#m=testtoken"));

    el.attributeChangedCallback("height", "520px", "640px");
    assert.strictEqual(iframe.style.height, "640px");
    assert.strictEqual((shadowContainer as unknown as { style: Record<string, string> }).style.height, "640px");

    attrs.set("controls", "all");
    el.attributeChangedCallback("controls", "none", "all");
    assert.strictEqual(createdIframes.length, 2);
    assert.ok(createdIframes[1]!.src.includes("controls=all"));

    el.disconnectedCallback();
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 12. Verify standalone browser bundle exists and bundles pako inline
  const browserBundlePath = path.resolve(import.meta.dirname, "../dist/modelscript-embed.browser.js");
  assert.ok(
    fs.existsSync(browserBundlePath),
    `Expected standalone browser bundle at ${browserBundlePath} (run build first)`,
  );
  const browserBundleContent = fs.readFileSync(browserBundlePath, "utf8");
  assert.ok(browserBundleContent.length > 1000, "Standalone browser bundle should be non-empty");
  assert.ok(
    !/from\s*["']pako["']/.test(browserBundleContent),
    "Standalone browser bundle must inline pako rather than leaving a bare module import",
  );

  console.log("✓ All @modelscript/embed unit tests passed successfully!");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
