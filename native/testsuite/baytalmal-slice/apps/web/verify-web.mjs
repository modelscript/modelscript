#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end bundle & headless DOM verification for the Bayt al-Mal `.msx` web app.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const nativeRoot = path.resolve(__dirname, "..", "..", "..", "..");
const mscBin = path.join(nativeRoot, "packages", "compiler", "bin", "msc");
const appRel = "testsuite/baytalmal-slice/apps/web/app.msx";
const outDirRel = "testsuite/baytalmal-slice/apps/web/.dist-web";
const outDirAbs = path.join(__dirname, ".dist-web");

function createWasiFallback() {
  const noop = () => 0;
  return {
    args_get: noop,
    args_sizes_get: noop,
    environ_get: noop,
    environ_sizes_get: noop,
    clock_time_get: noop,
    fd_close: noop,
    fd_fdstat_get: noop,
    fd_prestat_get: () => 8,
    fd_prestat_dir_name: () => 8,
    fd_read: () => 8,
    fd_seek: noop,
    fd_write: () => 0,
    path_open: () => 44,
    proc_exit: (code) => {
      if (code !== 0) {
        throw new Error(`WASM proc_exit(${code})`);
      }
    },
  };
}

class MockTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeValue = String(text);
    this.parentNode = null;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v) {
    this.nodeValue = String(v);
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
}

class MockElement {
  constructor(tagName) {
    this.nodeType = 1;
    this.tagName = String(tagName).toLowerCase();
    this.attributes = new Map();
    this.childNodes = [];
    this.parentNode = null;
    this.listeners = new Map();
  }
  get textContent() {
    let out = "";
    for (const ch of this.childNodes) {
      out += ch.textContent;
    }
    return out;
  }
  set textContent(v) {
    this.childNodes = [new MockTextNode(v)];
    this.childNodes[0].parentNode = this;
  }
  setAttribute(k, v) {
    this.attributes.set(String(k), String(v));
  }
  getAttribute(k) {
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(newChild, refChild) {
    if (newChild.parentNode) newChild.parentNode.removeChild(newChild);
    if (!refChild) return this.appendChild(newChild);
    const idx = this.childNodes.indexOf(refChild);
    if (idx === -1) throw new Error("insertBefore: refChild not found");
    newChild.parentNode = this;
    this.childNodes.splice(idx, 0, newChild);
    return newChild;
  }
  removeChild(child) {
    const idx = this.childNodes.indexOf(child);
    if (idx === -1) throw new Error("removeChild: child not found");
    this.childNodes.splice(idx, 1);
    child.parentNode = null;
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  addEventListener(eventName, listener) {
    let list = this.listeners.get(eventName);
    if (!list) {
      list = [];
      this.listeners.set(eventName, list);
    }
    list.push(listener);
  }
  dispatchEvent(eventName, event = {}) {
    const list = this.listeners.get(eventName) || [];
    for (const listener of list) {
      listener(event);
    }
  }
}

function createMockDocument() {
  const doc = {
    body: new MockElement("body"),
    createElement: (tag) => new MockElement(tag),
    createTextNode: (text) => new MockTextNode(text),
  };
  return doc;
}

function findById(node, id) {
  if (!node || node.nodeType !== 1) return null;
  if (node.getAttribute("id") === id) return node;
  for (const ch of node.childNodes) {
    const found = findById(ch, id);
    if (found) return found;
  }
  return null;
}

function countElements(node) {
  if (!node || node.nodeType !== 1) return 0;
  let total = 1;
  for (const ch of node.childNodes) {
    total += countElements(ch);
  }
  return total;
}

function countClass(node, cls) {
  if (!node || node.nodeType !== 1) return 0;
  const val = node.getAttribute("class") || "";
  let total = val.split(/\s+/).includes(cls) ? 1 : 0;
  for (const ch of node.childNodes) {
    total += countClass(ch, cls);
  }
  return total;
}

function decodeOpCodes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ops = [];
  let pos = 0;
  while (pos < bytes.byteLength) {
    const op = bytes[pos++];
    ops.push(op);
    if (op === 1 || op === 2 || op === 6 || op === 12) {
      pos += 4;
      const len = view.getUint32(pos, true);
      pos += 4 + len;
    } else if (op === 3 || op === 11) {
      pos += 4;
      const klen = view.getUint32(pos, true);
      pos += 4 + klen;
      const vlen = view.getUint32(pos, true);
      pos += 4 + vlen;
    } else if (op === 4) {
      pos += 4;
      const klen = view.getUint32(pos, true);
      pos += 4 + klen;
    } else if (op === 5) {
      pos += 8;
    } else if (op === 7 || op === 9) {
      pos += 4;
    } else if (op === 8) {
      pos += 4;
      const elen = view.getUint32(pos, true);
      pos += 4 + elen + 4;
    } else if (op === 10) {
      pos += 12;
    } else {
      throw new Error(`Unknown patch opcode ${op}`);
    }
  }
  return ops;
}

function parseVoidTag(tag) {
  return tag === "br" || tag === "hr" || tag === "img" || tag === "input" || tag === "meta" || tag === "link";
}

function decodeHtmlEntities(s) {
  return s
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function parseSsrHtmlInto(html, rootElem, doc) {
  const stack = [rootElem];
  const tokenRe = /<\/([a-zA-Z0-9-]+)>|<([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
  const attrRe = /([a-zA-Z0-9:_-]+)(?:="([^"]*)")?/g;
  let m;
  while ((m = tokenRe.exec(html)) !== null) {
    if (m[1]) {
      if (stack.length > 1) stack.pop();
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const el = doc.createElement(tag);
      const rawAttrs = m[3] || "";
      let am;
      attrRe.lastIndex = 0;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        const key = am[1];
        const val = am[2] !== undefined ? decodeHtmlEntities(am[2]) : "true";
        el.setAttribute(key, val);
      }
      stack[stack.length - 1].appendChild(el);
      if (!parseVoidTag(tag)) stack.push(el);
    } else if (m[4]) {
      stack[stack.length - 1].appendChild(doc.createTextNode(decodeHtmlEntities(m[4])));
    }
  }
}

function assertNonEmpty(filePath, label) {
  assert.ok(fs.existsSync(filePath), `missing ${label}: ${filePath}`);
  assert.ok(fs.statSync(filePath).size > 0, `empty ${label}: ${filePath}`);
}

async function main() {
  fs.rmSync(outDirAbs, { recursive: true, force: true });
  try {
    // 1. Run `msc web build`
    const buildRes = spawnSync(
      mscBin,
      ["web", "build", appRel, `--out-dir=${outDirRel}`, "--title=Bayt al-Mal Treasury"],
      { cwd: nativeRoot, encoding: "utf8", timeout: 120000 },
    );
    assert.equal(
      buildRes.status,
      0,
      `msc web build failed (status ${buildRes.status}):\nstdout: ${buildRes.stdout}\nstderr: ${buildRes.stderr}`,
    );

    const wasmPath = path.join(outDirAbs, "app.wasm");
    const bridgePath = path.join(outDirAbs, "dom-bridge.mjs");
    const mainPath = path.join(outDirAbs, "main.mjs");
    const htmlPath = path.join(outDirAbs, "index.html");

    assertNonEmpty(wasmPath, "app.wasm");
    assertNonEmpty(bridgePath, "dom-bridge.mjs");
    assertNonEmpty(mainPath, "main.mjs");
    assertNonEmpty(htmlPath, "index.html");

    const mainCheck = spawnSync(process.execPath, ["--check", mainPath], {
      cwd: nativeRoot,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(mainCheck.status, 0, `generated main.mjs syntax error:\n${mainCheck.stderr}`);

    const htmlText = fs.readFileSync(htmlPath, "utf8");
    assert.match(htmlText, /id="app"/);
    assert.match(htmlText, /<title>Bayt al-Mal Treasury<\/title>/);
    console.log(
      `ok: msc web build emitted bundle (app.wasm=${fs.statSync(wasmPath).size} bytes, dom-bridge.mjs, main.mjs, index.html)`,
    );

    // 2. Load emitted dom-bridge.mjs & instantiate emitted app.wasm
    const bridge = await import(pathToFileURL(bridgePath).href);
    const wasmBytes = fs.readFileSync(wasmPath);
    const utf8 = new TextDecoder("utf-8");

    // 2a. Headless MOUNT verification
    const { instance: mountInst } = await WebAssembly.instantiate(wasmBytes, {
      wasi_snapshot_preview1: createWasiFallback(),
    });
    const mountDoc = createMockDocument();
    const mountRoot = mountDoc.createElement("div");
    mountRoot.setAttribute("id", "app");
    const mountRuntime = bridge.createWasmDomRuntime(mountInst, mountDoc, mountRoot, {
      hydrate: false,
      history: false,
    });

    const mountLen = mountInst.exports.ms_ui_mount();
    assert.ok(mountLen > 0, "ms_ui_mount should emit binary patch stream");
    const mountRes = mountRuntime.flushPendingPatches();
    assert.ok(mountRes && mountRes.opCount > 0, "flushPendingPatches should apply mount ops");

    const appEl = findById(mountRoot, "baytalmal-app");
    assert.ok(appEl, "mounted DOM missing #baytalmal-app");
    assert.equal(appEl.getAttribute("dir"), "ltr");
    assert.equal(appEl.getAttribute("lang"), "en-US");
    assert.equal(findById(mountRoot, "app-title").textContent, "Bayt al-Mal Treasury");
    assert.equal(findById(mountRoot, "total-value").textContent, "1,150.00 SAR");
    assert.equal(findById(mountRoot, "vat-value").textContent, "150.00 SAR");
    assert.equal(findById(mountRoot, "validation-detail").textContent, "OK");
    assert.match(findById(mountRoot, "qr-svg-preview").textContent, /^<svg .*<\/svg>$/);
    assert.equal(findById(mountRoot, "ledger-summary").textContent, "total=50000 rendered=12 slice=0..12");
    assert.equal(countClass(mountRoot, "gl-row"), 12, "virtual list should render only 12 rows out of 50,000");

    // Verify clicking the Arabic RTL button triggers OP_BIND_EVENT -> ms_ui_dispatch_event -> O(1) patches
    const elemCountBefore = countElements(mountRoot);
    findById(mountRoot, "btn-ar").dispatchEvent("click", {});
    const arPatchBytes = new Uint8Array(
      mountInst.exports.memory.buffer,
      mountInst.exports.ms_ui_patch_ptr(),
      mountInst.exports.ms_ui_patch_len(),
    );
    const arOps = decodeOpCodes(arPatchBytes);
    assert.ok(!arOps.includes(bridge.OP_CREATE_ELEM), "locale switch must not emit OP_CREATE_ELEM");
    assert.ok(arOps.includes(bridge.OP_SET_ATTR), "locale switch must emit OP_SET_ATTR for dir/lang");
    assert.ok(arOps.includes(bridge.OP_SET_TEXT), "locale switch must emit OP_SET_TEXT for translated copy");
    assert.equal(appEl.getAttribute("dir"), "rtl");
    assert.equal(appEl.getAttribute("lang"), "ar-SA");
    assert.equal(findById(mountRoot, "app-title").textContent, "خزينة بيت المال");
    assert.match(findById(mountRoot, "tafqeet-value").textContent, /فقط/);
    assert.equal(countElements(mountRoot), elemCountBefore, "DOM element count must remain unchanged");

    // Verify Turkish switch via exported setter
    mountInst.exports.ms_ui_set_locale(2);
    const trOps = decodeOpCodes(
      new Uint8Array(
        mountInst.exports.memory.buffer,
        mountInst.exports.ms_ui_patch_ptr(),
        mountInst.exports.ms_ui_patch_len(),
      ),
    );
    assert.ok(!trOps.includes(bridge.OP_CREATE_ELEM));
    mountRuntime.flushPendingPatches();
    assert.equal(appEl.getAttribute("dir"), "ltr");
    assert.equal(appEl.getAttribute("lang"), "tr-TR");
    assert.equal(findById(mountRoot, "app-title").textContent, "Beytülmal Hazine");
    assert.equal(findById(mountRoot, "total-value").textContent, "1.150,00 SAR");

    // Verify scroll signal emits exactly 1 OP_SET_TEXT
    const scrollOpCount = mountInst.exports.ms_ui_set_scroll(16000);
    assert.equal(scrollOpCount, 1, "scroll update should emit exactly 1 patch op");
    const scrollOps = decodeOpCodes(
      new Uint8Array(
        mountInst.exports.memory.buffer,
        mountInst.exports.ms_ui_patch_ptr(),
        mountInst.exports.ms_ui_patch_len(),
      ),
    );
    assert.deepEqual(scrollOps, [bridge.OP_SET_TEXT]);
    mountRuntime.flushPendingPatches();
    assert.equal(findById(mountRoot, "ledger-summary").textContent, "total=50000 rendered=14 slice=498..512");

    // Verify live validation error emits OP_SET_ATTR + OP_SET_TEXT with zero element creation
    mountInst.exports.ms_ui_set_email_valid(0);
    const valOps = decodeOpCodes(
      new Uint8Array(
        mountInst.exports.memory.buffer,
        mountInst.exports.ms_ui_patch_ptr(),
        mountInst.exports.ms_ui_patch_len(),
      ),
    );
    assert.ok(!valOps.includes(bridge.OP_CREATE_ELEM));
    assert.ok(valOps.includes(bridge.OP_SET_ATTR));
    mountRuntime.flushPendingPatches();
    assert.equal(findById(mountRoot, "validation-banner").getAttribute("class"), "validation invalid");
    assert.match(findById(mountRoot, "validation-detail").textContent, /customerEmail: invalid email/);

    mountRuntime.dispose();
    console.log("ok: headless mount + click event + O(1) OP_SET_TEXT/OP_SET_ATTR patches verified");

    // 2b. Headless SSR + HYDRATE verification
    const { instance: hydInst } = await WebAssembly.instantiate(wasmBytes, {
      wasi_snapshot_preview1: createWasiFallback(),
    });
    const ssrLen = hydInst.exports.ms_ui_render_ssr();
    assert.ok(ssrLen > 0, "ms_ui_render_ssr should produce HTML");
    const ssrHtml = utf8.decode(new Uint8Array(hydInst.exports.memory.buffer, hydInst.exports.ms_ui_ssr_ptr(), ssrLen));
    assert.match(ssrHtml, /<input[^>]*id="customer-name"/);
    assert.match(ssrHtml, /<input[^>]*id="customer-email"/);
    assert.match(ssrHtml, /<input[^>]*id="supplier-iban"/);
    assert.match(ssrHtml, /data-ms-id="1"/);
    assert.match(ssrHtml, /Bayt al-Mal Treasury/);
    assert.match(ssrHtml, /data-total-rows="50000"/);

    const hydDoc = createMockDocument();
    const hydRootElem = hydDoc.createElement("div");
    hydRootElem.setAttribute("id", "app");
    hydRootElem.setAttribute("data-ms-ssr", "1");
    parseSsrHtmlInto(ssrHtml, hydRootElem, hydDoc);

    const hydRuntime = bridge.createWasmDomRuntime(hydInst, hydDoc, hydRootElem, {
      hydrate: true,
      history: false,
    });
    const hydPatchLen = hydInst.exports.ms_ui_hydrate();
    assert.ok(hydPatchLen > 0, "ms_ui_hydrate should emit hydrate bind patches");
    const hydOps = decodeOpCodes(
      new Uint8Array(hydInst.exports.memory.buffer, hydInst.exports.ms_ui_patch_ptr(), hydPatchLen),
    );
    assert.ok(hydOps.includes(bridge.OP_HYDRATE_BIND), "hydrate stream must include OP_HYDRATE_BIND");
    assert.ok(!hydOps.includes(bridge.OP_CREATE_ELEM), "hydrate stream must not create elements");
    hydRuntime.flushPendingPatches();

    // Update subtotal after hydration -> verify O(1) OP_SET_TEXT patches update SSR nodes in place
    hydInst.exports.ms_ui_set_subtotal(200000n);
    const subOps = decodeOpCodes(
      new Uint8Array(
        hydInst.exports.memory.buffer,
        hydInst.exports.ms_ui_patch_ptr(),
        hydInst.exports.ms_ui_patch_len(),
      ),
    );
    assert.ok(!subOps.includes(bridge.OP_CREATE_ELEM), "post-hydrate update must not create elements");
    assert.ok(subOps.includes(bridge.OP_SET_TEXT));
    hydRuntime.flushPendingPatches();
    assert.equal(findById(hydRootElem, "total-value").textContent, "2,300.00 SAR");
    assert.equal(findById(hydRootElem, "vat-value").textContent, "300.00 SAR");
    assert.match(findById(hydRootElem, "tafqeet-value").textContent, /two thousand three hundred/);

    hydRuntime.dispose();
    console.log("ok: headless SSR + hydrate + post-hydrate O(1) signal patches verified");

    // 3. Execute all exported WASM test_* functions and main()
    const { instance: testInst } = await WebAssembly.instantiate(wasmBytes, {
      wasi_snapshot_preview1: createWasiFallback(),
    });
    const testExports = [
      "test_invoice_validation_and_money_signals",
      "test_locale_switcher_and_zatca_qr",
      "test_virtual_ledger_50000_rows",
      "test_ssr_and_o1_reactive_mount_and_hydrate",
      "main",
    ];
    for (const name of testExports) {
      assert.equal(typeof testInst.exports[name], "function", `missing WASM export ${name}`);
      const rc = testInst.exports[name]();
      assert.equal(rc, 0, `WASM export ${name}() returned ${rc}`);
    }
    console.log(`ok: ${testExports.length} exported WASM test/main functions returned 0`);
  } finally {
    fs.rmSync(outDirAbs, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
