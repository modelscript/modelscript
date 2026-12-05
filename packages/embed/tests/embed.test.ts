// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import {
  CanvasContextPool,
  DEFAULT_EMBED_ORIGIN,
  DEFAULT_IFRAME_SANDBOX,
  ModelScriptEditorElement,
  ModelScriptEmbed,
  ModelScriptViewerElement,
  PackageRehydrationCache,
  compressEmbedPayload,
  decompressEmbedPayload,
  embedModelScript,
  getLaunchUrl,
  rehydrateEmbeds,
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
    });

    assert.strictEqual(DEFAULT_EMBED_ORIGIN, "https://modelscript.net");
    assert.strictEqual(appended.length, 1);
    assert.strictEqual(appended[0], mockIframe);
    assert.ok(
      mockIframe.src.startsWith("https://modelscript.net/embed/editor?parentOrigin=https%3A%2F%2Fdocs.example.org#m="),
      `Expected default embedOrigin and parentOrigin in iframe src, got: ${mockIframe.src}`,
    );
    assert.strictEqual(mockIframe.getAttribute("loading"), "lazy", "iframe must set loading='lazy'");
    const allowAttr = mockIframe.getAttribute("allow");
    assert.strictEqual(allowAttr, "clipboard-write; xr-spatial-tracking; fullscreen");
    assert.ok(!allowAttr.includes("clipboard-read"), "iframe allow attribute must not include clipboard-read");
    assert.ok(allowAttr.includes("xr-spatial-tracking"), "iframe allow attribute must include xr-spatial-tracking");
    assert.ok(allowAttr.includes("fullscreen"), "iframe allow attribute must include fullscreen");
    assert.strictEqual(
      mockIframe.getAttribute("sandbox"),
      DEFAULT_IFRAME_SANDBOX,
      "iframe must set safe default sandbox when options.sandbox is omitted",
    );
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

  // 11. Test ModelScriptEditorElement observed attributes, Shadow DOM styles, title forwarding, and part="iframe"
  try {
    const observed = ModelScriptEditorElement.observedAttributes;
    for (const attr of [
      "dialect",
      "origin",
      "artifact-id",
      "snippet-id",
      "embed-token",
      "multi-file",
      "src",
      "height",
      "title",
      "controls",
      "read-only",
    ]) {
      assert.ok(observed.includes(attr), `observedAttributes must include '${attr}'`);
    }

    const createdStyles: Array<{ textContent: string }> = [];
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
        if (tag === "style") {
          const styleEl = { textContent: "" };
          createdStyles.push(styleEl);
          return styleEl;
        }
        if (tag === "div") {
          const children: unknown[] = [];
          return {
            className: "",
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
      ["title", "Spring Damper Diagram"],
      ["controls", "none"],
      ["read-only", ""],
    ]);
    let shadowContainer: { style: Record<string, string>; firstElementChild?: unknown } | null = null;
    class TestElement extends ModelScriptEditorElement {
      public isConnected = true;
      public textContent = "";
      public attachShadow() {
        const children: unknown[] = [];
        return {
          appendChild: (node: unknown) => {
            children.push(node);
            if ((node as { className?: string }).className === "ms-embed-container") {
              shadowContainer = node as { style: Record<string, string>; firstElementChild?: unknown };
            }
            return node;
          },
          get firstElementChild() {
            return children[0] ?? null;
          },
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
    assert.strictEqual(createdStyles.length, 1);
    assert.ok(createdStyles[0]!.textContent.includes(":host {"));
    assert.ok(createdStyles[0]!.textContent.includes("display: block;"));
    assert.strictEqual(createdIframes.length, 1);
    const iframe = createdIframes[0]!;
    assert.strictEqual(iframe.title, "Spring Damper Diagram");
    assert.strictEqual(iframe.getAttribute("part"), "iframe");
    assert.strictEqual(iframe.style.height, "520px");
    assert.strictEqual((shadowContainer as unknown as { style: Record<string, string> }).style.height, "520px");
    assert.ok(iframe.src.startsWith("https://modelscript.net/embed/editor?"));
    assert.ok(iframe.src.includes("controls=none"));
    assert.ok(iframe.src.includes("readOnly=1"));
    assert.ok(iframe.src.endsWith("#m=testtoken"));

    el.attributeChangedCallback("title", "Spring Damper Diagram", "Updated Diagram Title");
    assert.strictEqual(iframe.title, "Updated Diagram Title");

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

  // 12. Test ready Promise, readyTimeoutMs, EMBED_ERROR, setParam, and strongly typed .on()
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
      setAttribute: (k: string, v: string) => iframeAttrs.set(k, v),
      getAttribute: (k: string) => iframeAttrs.get(k) ?? null,
      remove: () => {},
    };
    const mockContainer = {
      appendChild: (child: unknown) => child,
    } as unknown as HTMLElement;
    const messageListeners = new Set<(ev: MessageEvent) => void>();

    globalRecord.document = { createElement: () => mockIframe };
    globalRecord.window = {
      location: { origin: "https://docs.example.org" },
      addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.add(fn),
      removeEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.delete(fn),
    };

    const embedOk = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "model R end R;",
      readyTimeoutMs: 5000,
    });
    let readyProtocolVersion: number | undefined;
    embedOk.on("EMBED_READY", (msg) => {
      readyProtocolVersion = msg.protocolVersion;
    });
    embedOk.setParam("R", 42);

    for (const listener of messageListeners) {
      listener({
        origin: "https://modelscript.net",
        source: mockContentWindow,
        data: { namespace: "modelscript-embed", protocolVersion: 1, type: "EMBED_READY", capabilities: [] },
      } as unknown as MessageEvent);
    }
    await embedOk.ready;
    assert.strictEqual(readyProtocolVersion, 1);
    assert.deepStrictEqual(postedMessages[0]?.msg, { type: "SET_PARAM", name: "R", value: 42 });
    embedOk.destroy();

    const errors: Array<{ code?: string | undefined; message: string }> = [];
    const embedTimeout = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "model T end T;",
      readyTimeoutMs: 25,
      onError: (err) => errors.push(err),
    });
    let caughtTimeout: Error | null = null;
    try {
      await embedTimeout.ready;
    } catch (err) {
      caughtTimeout = err as Error;
    }
    assert.ok(caughtTimeout?.message.includes("25ms"), "embed.ready must reject on readyTimeoutMs");
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0]?.code, "EMBED_READY_TIMEOUT");
    embedTimeout.destroy();
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 13. Test rehydrateEmbeds with IntersectionObserver lazy upgrade and fallback
  const origIntersectionObserver = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
  try {
    const createMockElement = (tag: string, attrs: Record<string, string> = {}, text = "") => {
      const attrMap = new Map<string, string>(Object.entries(attrs));
      const clickHandlers = new Set<() => void>();
      let replacedWith: unknown = null;
      return {
        tagName: tag.toUpperCase(),
        textContent: text,
        parentElement: null as unknown,
        get replacedWith() {
          return replacedWith;
        },
        getAttribute: (k: string) => attrMap.get(k) ?? null,
        setAttribute: (k: string, v: string) => {
          attrMap.set(k, v);
        },
        hasAttribute: (k: string) => attrMap.has(k),
        addEventListener: (ev: string, fn: () => void) => {
          if (ev === "click") clickHandlers.add(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => {
          if (ev === "click") clickHandlers.delete(fn);
        },
        triggerClick: () => {
          for (const fn of Array.from(clickHandlers)) fn();
        },
        replaceWith: (node: unknown) => {
          replacedWith = node;
        },
      };
    };

    const createdViewers: unknown[] = [];
    globalRecord.document = {
      createElement: (tag: string) => {
        const el = createMockElement(tag);
        createdViewers.push(el);
        return el;
      },
    };

    const svg1 = createMockElement("svg", { "data-modelscript-embed": "", "data-code": "model S1 end S1;" });
    const svg2 = createMockElement("svg", { "data-modelscript-embed": "", "data-code": "model S2 end S2;" });
    const mockRoot = {
      querySelectorAll: (sel: string) => (sel.includes("svg") ? [svg1, svg2] : []),
    } as unknown as ParentNode;

    let observedTargets: unknown[] = [];
    let disconnected = false;
    let observerCallback: ((entries: Array<{ target: unknown; isIntersecting: boolean }>) => void) | null = null;
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = class {
      constructor(cb: (entries: Array<{ target: unknown; isIntersecting: boolean }>) => void) {
        observerCallback = cb;
      }
      observe(target: unknown) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {
        disconnected = true;
      }
    };

    const scheduledCount = rehydrateEmbeds(mockRoot, { embedOrigin: "https://modelscript.net" });
    assert.strictEqual(scheduledCount, 2);
    assert.strictEqual(observedTargets.length, 2);
    assert.strictEqual(createdViewers.length, 0, "Lazy rehydration must wait for intersection or click");

    // First placeholder intersects
    observerCallback!([{ target: svg1, isIntersecting: true }]);
    assert.strictEqual(createdViewers.length, 1);
    assert.strictEqual(disconnected, false);

    // Second placeholder is clicked before intersection
    svg2.triggerClick();
    assert.strictEqual(createdViewers.length, 2);
    assert.strictEqual(disconnected, true, "Observer should disconnect once all embeds are upgraded");

    // Fallback when IntersectionObserver is undefined
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = undefined;
    const svg3 = createMockElement("svg", { "data-modelscript-embed": "", "data-code": "model S3 end S3;" });
    const immediateRoot = {
      querySelectorAll: (sel: string) => (sel.includes("svg") ? [svg3] : []),
    } as unknown as ParentNode;
    const immediateCount = rehydrateEmbeds(immediateRoot);
    assert.strictEqual(immediateCount, 1);
    assert.strictEqual(createdViewers.length, 3, "Without IntersectionObserver, rehydrateEmbeds upgrades immediately");
  } finally {
    (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver = origIntersectionObserver;
    globalRecord.document = origDocument;
  }

  // 14. Test RESIZE auto-height handling (autoResize=1 query param & 200px..2400px clamping)
  try {
    const mockContentWindow = { postMessage: () => {} };
    const iframeAttrs = new Map<string, string>();
    const mockIframe = {
      src: "",
      title: "",
      style: {} as Record<string, string>,
      contentWindow: mockContentWindow,
      setAttribute: (k: string, v: string) => iframeAttrs.set(k, v),
      getAttribute: (k: string) => iframeAttrs.get(k) ?? null,
      remove: () => {},
    };
    const mockContainer = { appendChild: (child: unknown) => child } as unknown as HTMLElement;
    const messageListeners = new Set<(ev: MessageEvent) => void>();

    globalRecord.document = { createElement: () => mockIframe };
    globalRecord.window = {
      location: { origin: "https://docs.example.org" },
      addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.add(fn),
      removeEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.delete(fn),
    };

    const embedAuto = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "model R end R;",
      autoResize: true,
      readyTimeoutMs: 0,
    });
    assert.ok(mockIframe.src.includes("autoResize=1"), "autoResize option must append autoResize=1 to URL");

    const dispatchResize = (height: number) => {
      for (const listener of messageListeners) {
        listener({
          origin: "https://modelscript.net",
          source: mockContentWindow,
          data: { namespace: "modelscript-embed", type: "RESIZE", height },
        } as unknown as MessageEvent);
      }
    };

    dispatchResize(640);
    assert.strictEqual(mockIframe.style.height, "640px");

    dispatchResize(40);
    assert.strictEqual(mockIframe.style.height, "200px", "RESIZE below 200px must clamp to 200px");

    dispatchResize(5000);
    assert.strictEqual(mockIframe.style.height, "2400px", "RESIZE above 2400px must clamp to 2400px");

    embedAuto.destroy();
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 15. Test StackBlitz-style embedModelScript VM SDK
  try {
    const postedMessages: Array<{ msg: unknown; origin: string }> = [];
    const mockContentWindow = {
      postMessage: (msg: unknown, origin: string) => postedMessages.push({ msg, origin }),
    };
    const iframeAttrs = new Map<string, string>();
    const mockIframe = {
      src: "",
      title: "",
      style: {} as Record<string, string>,
      contentWindow: mockContentWindow,
      setAttribute: (k: string, v: string) => iframeAttrs.set(k, v),
      getAttribute: (k: string) => iframeAttrs.get(k) ?? null,
      remove: () => {},
    };
    const mockContainer = { appendChild: (child: unknown) => child } as unknown as HTMLElement;
    const messageListeners = new Set<(ev: MessageEvent) => void>();

    globalRecord.document = { createElement: () => mockIframe };
    globalRecord.window = {
      location: { origin: "https://docs.example.org" },
      addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.add(fn),
      removeEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.delete(fn),
    };

    const emitFromIframe = (data: unknown) => {
      for (const listener of messageListeners) {
        listener({
          origin: "https://modelscript.net",
          source: mockContentWindow,
          data,
        } as unknown as MessageEvent);
      }
    };

    const vmPromise = embedModelScript(
      mockContainer,
      { dialect: "modelica", code: "model VmTest\n Real x;\nequation\n der(x) = -x;\nend VmTest;", view: "simulation" },
      { theme: "auto", autoResize: true },
    );

    assert.ok(mockIframe.src.includes("theme=auto"));
    assert.ok(mockIframe.src.includes("autoResize=1"));

    emitFromIframe({ namespace: "modelscript-embed", protocolVersion: 1, type: "EMBED_READY", capabilities: [] });
    const vm = await vmPromise;

    vm.setCode("model VmUpdated end VmUpdated;");
    vm.setParameters({ k: 2.5 });
    vm.setTheme("dark");
    assert.deepStrictEqual(
      postedMessages.map((p) => (p.msg as { type: string }).type),
      ["SET_CODE", "SET_PARAMETERS", "SET_THEME"],
    );

    // Simulate resolving on SIMULATION_RESULTS
    const simPromise = vm.simulate({ stopTime: 2 });
    assert.deepStrictEqual(postedMessages[3]?.msg, {
      type: "TRIGGER_SIMULATE",
      options: { stopTime: 2 },
    });
    emitFromIframe({
      namespace: "modelscript-embed",
      type: "SIMULATION_RESULTS",
      results: { time: [0, 1, 2], x: [1, 0.36, 0.13] },
    });
    const simData = await simPromise;
    assert.deepStrictEqual(simData, { time: [0, 1, 2], x: [1, 0.36, 0.13] });

    // Simulate rejecting on SIMULATION_STATUS error
    const simErrPromise = vm.simulate();
    emitFromIframe({
      namespace: "modelscript-embed",
      type: "SIMULATION_STATUS",
      status: "error",
      error: "Solver failed to converge",
    });
    let caughtSimErr: Error | null = null;
    try {
      await simErrPromise;
    } catch (err) {
      caughtSimErr = err as Error;
    }
    assert.ok(caughtSimErr?.message.includes("Solver failed to converge"));

    // Simulate timeout rejection
    const simTimeoutPromise = vm.simulate({ timeoutMs: 25 });
    let caughtSimTimeout: Error | null = null;
    try {
      await simTimeoutPromise;
    } catch (err) {
      caughtSimTimeout = err as Error;
    }
    assert.ok(caughtSimTimeout?.message.includes("timed out"));

    vm.destroy();
    assert.strictEqual(messageListeners.size, 0);
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 16. Test poster-first click-to-activate mode in ModelScriptViewerElement and rehydrateEmbeds
  try {
    interface MockDomNode {
      tagName: string;
      className: string;
      textContent: string;
      src: string;
      title: string;
      type: string;
      alt: string;
      style: Record<string, string>;
      children: MockDomNode[];
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      hasAttribute: (k: string) => boolean;
      appendChild: (c: MockDomNode) => MockDomNode;
      addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
      triggerClick: () => void;
      remove: () => void;
      replaceWith: (n: unknown) => void;
      replacedWith: unknown;
      parentElement: unknown;
    }
    const createdNodes: MockDomNode[] = [];
    const createdIframes: MockDomNode[] = [];

    const makeNode = (tag: string, initialAttrs: Record<string, string> = {}, text = ""): MockDomNode => {
      const nodeAttrs = new Map<string, string>(Object.entries(initialAttrs));
      const clickHandlers = new Set<(e?: unknown) => void>();
      const node: MockDomNode = {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: text,
        src: "",
        title: "",
        type: "",
        alt: "",
        style: {},
        children: [],
        replacedWith: null,
        parentElement: null,
        setAttribute: (k, v) => nodeAttrs.set(k, v),
        getAttribute: (k) => nodeAttrs.get(k) ?? null,
        hasAttribute: (k) => nodeAttrs.has(k),
        appendChild: (c) => {
          node.children.push(c);
          return c;
        },
        addEventListener: (ev, fn) => {
          if (ev === "click") clickHandlers.add(fn);
        },
        triggerClick: () => {
          for (const fn of Array.from(clickHandlers)) fn({ stopPropagation: () => {} });
        },
        remove: () => {
          const idx = createdNodes.indexOf(node);
          if (idx >= 0) createdNodes.splice(idx, 1);
        },
        replaceWith: (n) => {
          node.replacedWith = n;
        },
      };
      return node;
    };

    globalRecord.document = {
      createElement: (tag: string) => {
        const node = makeNode(tag);
        createdNodes.push(node);
        if (tag === "iframe") createdIframes.push(node);
        return node;
      },
    };
    globalRecord.window = {
      location: { origin: "https://wiki.example.org" },
      addEventListener: () => {},
      removeEventListener: () => {},
    };

    const viewerAttrs = new Map<string, string>([
      ["dialect", "modelica"],
      ["title", "Double Pendulum"],
      ["code", "model DoublePendulum end DoublePendulum;"],
      ["poster", ""],
    ]);

    class PosterViewer extends ModelScriptViewerElement {
      public isConnected = true;
      public textContent = "";
      public attachShadow() {
        const children: unknown[] = [];
        return {
          appendChild: (node: unknown) => {
            children.push(node);
            return node;
          },
          get firstElementChild() {
            return children[0] ?? null;
          },
        } as unknown as ShadowRoot;
      }
      public getAttribute(name: string) {
        return viewerAttrs.get(name) ?? null;
      }
      public hasAttribute(name: string) {
        return viewerAttrs.has(name);
      }
    }

    const posterViewer = new PosterViewer();
    posterViewer.connectedCallback();

    // Zero iframes mounted while in poster state
    assert.strictEqual(createdIframes.length, 0, "Poster mode must not mount an iframe before click");
    const posterBtn = createdNodes.find((n) => n.tagName === "BUTTON");
    assert.ok(posterBtn, "Poster card must render activation button");
    assert.strictEqual(posterBtn.textContent, "▶ Run Interactive Model");
    const posterTitle = createdNodes.find((n) => n.className === "ms-embed-poster-title");
    assert.strictEqual(posterTitle?.textContent, "Double Pendulum");
    const posterBadge = createdNodes.find((n) => n.className === "ms-embed-poster-badge");
    assert.strictEqual(posterBadge?.textContent, "MODELICA");

    // Clicking the button mounts the iframe
    posterBtn.triggerClick();
    assert.strictEqual(createdIframes.length, 1, "Clicking poster button must mount the iframe");
    posterViewer.disconnectedCallback();

    // Also verify rehydrateEmbeds({ clickToActivate: true }) attaches poster attribute & zero iframes
    const preCode = makeNode("code", { class: "language-modelica", "data-title": "RLC Circuit" }, "model RLC end RLC;");
    const mockRoot = {
      querySelectorAll: (sel: string) => (sel.includes("language-") ? [preCode] : []),
    } as unknown as ParentNode;
    const count = rehydrateEmbeds(mockRoot, { clickToActivate: true });
    assert.strictEqual(count, 1);
    assert.strictEqual(createdIframes.length, 1, "clickToActivate rehydration must not mount new iframes");
    const upgraded = preCode.replacedWith as MockDomNode;
    assert.ok(upgraded, "Placeholder should be upgraded to <modelscript-editor poster>");
    assert.strictEqual(upgraded.hasAttribute("poster"), true);
    assert.strictEqual(upgraded.getAttribute("title"), "RLC Circuit");

    // Verify rehydrateEmbeds({ clickToActivate: true }) preserves static <svg> under overlay button
    const staticSvg = makeNode("svg", {
      "data-modelscript-embed": "",
      "data-code": "model SvgModel end SvgModel;",
      "data-title": "Static SVG Oscillator",
    });
    const svgRoot = {
      querySelectorAll: (sel: string) => (sel.includes("svg") ? [staticSvg] : []),
    } as unknown as ParentNode;
    const svgCount = rehydrateEmbeds(svgRoot, { clickToActivate: true });
    assert.strictEqual(svgCount, 1);
    const svgWrapper = staticSvg.replacedWith as MockDomNode;
    assert.ok(svgWrapper, "Static SVG should be wrapped in overlay poster container");
    assert.strictEqual(svgWrapper.className, "ms-embed-svg-poster");
    assert.strictEqual(
      svgWrapper.children[0],
      staticSvg,
      "Existing <svg> diagram must remain preserved inside wrapper",
    );
    const overlayBtn = svgWrapper.children[1];
    assert.ok(overlayBtn && overlayBtn.tagName === "BUTTON");
    assert.strictEqual(overlayBtn.textContent, "▶ Run Interactive Model");
    assert.ok(
      overlayBtn.getAttribute("aria-label")?.includes("Static SVG Oscillator"),
      "Overlay button aria-label must include model title",
    );
    overlayBtn.triggerClick();
    const activatedViewer = svgWrapper.replacedWith as MockDomNode;
    assert.ok(activatedViewer, "Clicking SVG overlay button should upgrade to interactive <modelscript-editor>");
    assert.strictEqual(
      activatedViewer.hasAttribute("poster"),
      false,
      "Activated viewer should mount without redundant poster",
    );
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 17. Test URL backslash rejection, strict ev.source check, vm.simulate() failed status + concurrency, and poster contrast/focus + auto-resize 480px
  try {
    const postedMessages: Array<{ msg: unknown; origin: string }> = [];
    const mockContentWindow = {
      postMessage: (msg: unknown, origin: string) => postedMessages.push({ msg, origin }),
    };
    const createdStyles: Array<{ textContent: string }> = [];
    const createdIframes: Array<{
      src: string;
      title: string;
      style: Record<string, string>;
      contentWindow: unknown;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      remove: () => void;
    }> = [];
    const createdButtons: Array<{
      tagName: string;
      className: string;
      textContent: string;
      type: string;
      setAttribute: (k: string, v: string) => void;
      getAttribute: (k: string) => string | null;
      addEventListener: (ev: string, fn: () => void) => void;
    }> = [];
    const createdImgs: Array<{ src: string }> = [];
    const messageListeners = new Set<(ev: MessageEvent) => void>();

    const makeElement = (tag: string): unknown => {
      if (tag === "style") {
        const s = { textContent: "" };
        createdStyles.push(s);
        return s;
      }
      if (tag === "iframe") {
        const attrs = new Map<string, string>();
        const iframe = {
          src: "",
          title: "",
          style: {} as Record<string, string>,
          contentWindow: mockContentWindow,
          setAttribute: (k: string, v: string) => attrs.set(k, v),
          getAttribute: (k: string) => attrs.get(k) ?? null,
          remove: () => {},
        };
        createdIframes.push(iframe);
        return iframe;
      }
      const attrs = new Map<string, string>();
      const node = {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        src: "",
        alt: "",
        type: "",
        style: {} as Record<string, string>,
        children: [] as unknown[],
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        appendChild: (c: unknown) => {
          node.children.push(c);
          return c;
        },
        addEventListener: () => {},
        remove: () => {},
      };
      if (tag === "button") createdButtons.push(node);
      if (tag === "img") createdImgs.push(node);
      return node;
    };

    globalRecord.document = { createElement: makeElement };
    globalRecord.window = {
      location: { origin: "https://docs.example.org" },
      addEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.add(fn),
      removeEventListener: (_type: string, fn: (ev: MessageEvent) => void) => messageListeners.delete(fn),
    };

    const mockContainer = { appendChild: (c: unknown) => c } as unknown as HTMLElement;

    // 17a. Reject // and /\ backslash URL bypasses in client.ts
    assert.throws(
      () =>
        new ModelScriptEmbed({
          container: mockContainer,
          dialect: "modelica",
          code: "model X end X;",
          src: "/\\evil.example/embed",
          readyTimeoutMs: 0,
        }),
      /Invalid embed src URL/,
    );
    assert.throws(
      () =>
        new ModelScriptEmbed({
          container: mockContainer,
          dialect: "modelica",
          code: "model X end X;",
          src: "//evil.example/embed",
          readyTimeoutMs: 0,
        }),
      /Invalid embed src URL/,
    );
    assert.throws(
      () =>
        new ModelScriptEmbed({
          container: mockContainer,
          dialect: "modelica",
          code: "model X end X;",
          embedOrigin: "/\\evil.example",
          readyTimeoutMs: 0,
        }),
      /Invalid embedOrigin URL/,
    );

    // 17b. Ignore postMessage when iframe.contentWindow is null or ev.source mismatches
    let readyCalls = 0;
    const strictEmbed = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "model Strict end Strict;",
      readyTimeoutMs: 0,
      onReady: () => {
        readyCalls += 1;
      },
    });
    const strictIframe = createdIframes[createdIframes.length - 1]!;
    strictIframe.contentWindow = null;
    for (const listener of messageListeners) {
      listener({
        origin: "https://modelscript.net",
        source: mockContentWindow,
        data: { type: "EMBED_READY", capabilities: [] },
      } as unknown as MessageEvent);
    }
    assert.strictEqual(readyCalls, 0, "Must ignore messages when iframe.contentWindow is null");
    strictIframe.contentWindow = mockContentWindow;
    for (const listener of messageListeners) {
      listener({
        origin: "https://modelscript.net",
        source: {},
        data: { type: "EMBED_READY", capabilities: [] },
      } as unknown as MessageEvent);
    }
    assert.strictEqual(readyCalls, 0, "Must ignore messages when ev.source !== iframe.contentWindow");
    strictEmbed.destroy();

    // 17c. vm.simulate() rejects on status: "failed" and serializes concurrent calls
    const emitFromIframe = (data: unknown) => {
      for (const listener of messageListeners) {
        listener({
          origin: "https://modelscript.net",
          source: mockContentWindow,
          data,
        } as unknown as MessageEvent);
      }
    };
    const vmPromise = embedModelScript(
      mockContainer,
      { dialect: "modelica", code: "model VmConc end VmConc;" },
      { readyTimeoutMs: 5000 },
    );
    emitFromIframe({ namespace: "modelscript-embed", type: "EMBED_READY", capabilities: [] });
    const vm = await vmPromise;

    const failedSim = vm.simulate();
    emitFromIframe({
      namespace: "modelscript-embed",
      type: "SIMULATION_STATUS",
      status: "failed",
      error: "Integrator diverged",
    });
    await assert.rejects(failedSim, /Integrator diverged/);

    postedMessages.length = 0;
    const sim1 = vm.simulate({ stopTime: 1 });
    const sim2 = vm.simulate({ stopTime: 2 });
    assert.strictEqual(
      postedMessages.length,
      1,
      "Concurrent vm.simulate() calls must serialize rather than overlapping",
    );
    assert.deepStrictEqual(postedMessages[0]?.msg, { type: "TRIGGER_SIMULATE", options: { stopTime: 1 } });

    emitFromIframe({ namespace: "modelscript-embed", type: "SIMULATION_RESULTS", results: { run: 1 } });
    assert.deepStrictEqual(await sim1, { run: 1 });

    // Allow microtask queue to flush sim2 trigger
    await new Promise((r) => setTimeout(r, 0));
    assert.strictEqual(postedMessages.length, 2, "Second queued vm.simulate() should trigger after first resolves");
    assert.deepStrictEqual(postedMessages[1]?.msg, { type: "TRIGGER_SIMULATE", options: { stopTime: 2 } });

    emitFromIframe({ namespace: "modelscript-embed", type: "SIMULATION_RESULTS", results: { run: 2 } });
    assert.deepStrictEqual(await sim2, { run: 2 });
    vm.destroy();

    // 17d. Poster contrast (#0e7490), :focus-visible outline, title in aria-label, backslash poster URL rejection, and auto-resize 480px
    const elemAttrs = new Map<string, string>([
      ["dialect", "modelica"],
      ["title", "Chua Circuit"],
      ["code", "model Chua end Chua;"],
      ["poster", "/\\evil.png"],
      ["auto-resize", ""],
    ]);
    class HardenedElement extends ModelScriptEditorElement {
      public isConnected = true;
      public textContent = "";
      public attachShadow() {
        const children: unknown[] = [];
        return {
          appendChild: (n: unknown) => {
            children.push(n);
            return n;
          },
          get firstElementChild() {
            return children[0] ?? null;
          },
        } as unknown as ShadowRoot;
      }
      public getAttribute(name: string) {
        return elemAttrs.get(name) ?? null;
      }
      public hasAttribute(name: string) {
        return elemAttrs.has(name);
      }
    }
    const hardenedEl = new HardenedElement();
    hardenedEl.connectedCallback();
    const latestStyle = createdStyles[createdStyles.length - 1]!;
    assert.ok(
      latestStyle.textContent.includes("background: #0e7490;"),
      "Poster button must use #0e7490 for WCAG AA contrast",
    );
    assert.ok(
      latestStyle.textContent.includes(".ms-embed-poster-btn:focus-visible"),
      "Poster button must define :focus-visible outline",
    );
    assert.strictEqual(createdImgs.length, 0, "Backslash poster URL /\\\\evil.png must be rejected");
    const hardenedBtn = createdButtons[createdButtons.length - 1]!;
    assert.ok(
      hardenedBtn.getAttribute("aria-label")?.includes("Chua Circuit"),
      "Poster button aria-label must include model title",
    );
    hardenedEl.disconnectedCallback();

    elemAttrs.delete("poster");
    elemAttrs.set("sandbox", "allow-scripts");
    assert.ok(
      ModelScriptEditorElement.observedAttributes.includes("sandbox"),
      "ModelScriptEditorElement must observe sandbox attribute",
    );
    hardenedEl.connectedCallback();
    const autoResizeIframe = createdIframes[createdIframes.length - 1]!;
    assert.strictEqual(autoResizeIframe.style.height, "480px", "auto-resize iframe must have 480px initial height");
    assert.strictEqual(
      autoResizeIframe.getAttribute("sandbox"),
      "allow-scripts",
      "ModelScriptEditorElement must forward sandbox attribute to ModelScriptEmbed",
    );
    hardenedEl.disconnectedCallback();
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  // 17b. Verify PackageRehydrator.loadOrFetch encodes pkgName and version in fetch URL
  {
    const origFetch = globalRecord.fetch;
    const fetchedUrls: string[] = [];
    globalRecord.fetch = async (url: string) => {
      fetchedUrls.push(url);
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      };
    };
    try {
      await PackageRehydrationCache.loadOrFetch(
        "@scope/pkg name",
        "1.0.0+meta/1",
        "https://cdn.example.org/api/v1/packages/",
      );
      assert.strictEqual(
        fetchedUrls[0],
        "https://cdn.example.org/api/v1/packages/%40scope%2Fpkg%20name/1.0.0%2Bmeta%2F1/symbols.bin",
      );
    } finally {
      globalRecord.fetch = origFetch;
    }
  }

  // 18. Verify standalone browser bundle (ESM) and IIFE bundle exist and bundle pako inline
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

  const iifeBundlePath = path.resolve(import.meta.dirname, "../dist/modelscript-embed.iife.js");
  assert.ok(fs.existsSync(iifeBundlePath), `Expected IIFE bundle at ${iifeBundlePath} (run build first)`);
  const iifeBundleContent = fs.readFileSync(iifeBundlePath, "utf8");
  assert.ok(iifeBundleContent.length > 1000, "IIFE bundle should be non-empty");
  assert.ok(
    !/from\s*["']pako["']/.test(iifeBundleContent),
    "IIFE bundle must inline pako rather than leaving a bare module import",
  );
  assert.ok(iifeBundleContent.includes("ModelScriptEmbedSDK"), "IIFE bundle must expose ModelScriptEmbedSDK global");

  // 19. Verify embedToken is transported in # hash fragment (never query string) & homepage matches DEFAULT_EMBED_ORIGIN
  const embedPkgJson = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")) as {
    homepage?: string;
    exports?: Record<string, unknown>;
  };
  assert.strictEqual(embedPkgJson.homepage, DEFAULT_EMBED_ORIGIN);
  assert.strictEqual(DEFAULT_EMBED_ORIGIN, "https://modelscript.net");
  assert.strictEqual(embedPkgJson.exports?.["./iife"], "./dist/modelscript-embed.iife.js");

  try {
    const iframes: Array<{ src: string }> = [];
    globalRecord.document = {
      createElement: () => {
        const iframe = {
          src: "",
          title: "",
          style: {} as Record<string, string>,
          contentWindow: null,
          setAttribute: () => {},
          getAttribute: () => null,
          remove: () => {},
        };
        iframes.push(iframe);
        return iframe;
      },
    };
    globalRecord.window = {
      location: { origin: "https://docs.example.org" },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const mockContainer = { appendChild: (c: unknown) => c } as unknown as HTMLElement;

    // 19a. Artifact + code + embedToken -> #m=...&embed_token=... (not in query string)
    const embedWithCode = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "model SecretModel end SecretModel;",
      artifactId: 99,
      embedToken: "tok.abc/123+xyz",
      readyTimeoutMs: 0,
    });
    const urlWithCode = new URL(iframes[0]!.src);
    assert.strictEqual(urlWithCode.searchParams.has("embed_token"), false, "embed_token must NOT be in query string");
    assert.strictEqual(urlWithCode.searchParams.get("fromArtifact"), "99");
    assert.ok(urlWithCode.hash.startsWith("#m="), `Expected #m= in hash, got: ${urlWithCode.hash}`);
    assert.ok(
      urlWithCode.hash.includes("&embed_token=tok.abc%2F123%2Bxyz"),
      `Expected encoded embed_token in hash fragment, got: ${urlWithCode.hash}`,
    );
    const mSeg = urlWithCode.hash
      .slice(1)
      .split("&")
      .find((s) => s.startsWith("m="))!;
    const decodedPayload = decompressEmbedPayload(mSeg);
    assert.strictEqual(decodedPayload?.embedToken, undefined, "embedToken must not be duplicated inside #m payload");
    embedWithCode.destroy();

    // 19b. SnippetId without code + embedToken -> #embed_token=...
    const embedSnippetOnly = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "",
      snippetId: "snip-77",
      embedToken: "tok.only.hash",
      readyTimeoutMs: 0,
    });
    const urlSnippetOnly = new URL(iframes[1]!.src);
    assert.strictEqual(urlSnippetOnly.searchParams.has("embed_token"), false);
    assert.strictEqual(urlSnippetOnly.hash, "#embed_token=tok.only.hash");
    embedSnippetOnly.destroy();

    // 19c. Explicit src containing ?embed_token= scrubs query param into # hash fragment
    const embedExplicitSrc = new ModelScriptEmbed({
      container: mockContainer,
      dialect: "modelica",
      code: "",
      src: "https://modelscript.net/embed/editor?fromArtifact=5&embed_token=legacyTok#m=abc",
      readyTimeoutMs: 0,
    });
    const urlExplicitSrc = new URL(iframes[2]!.src);
    assert.strictEqual(urlExplicitSrc.searchParams.has("embed_token"), false);
    assert.strictEqual(urlExplicitSrc.hash, "#m=abc&embed_token=legacyTok");
    embedExplicitSrc.destroy();
  } finally {
    globalRecord.document = origDocument;
    globalRecord.window = origWindow;
  }

  console.log("✓ All @modelscript/embed unit tests passed successfully!");
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
