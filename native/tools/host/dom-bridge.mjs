// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-dependency binary DOM patch decoder matching `@modelscript/std/ui/dom-patch`.
//
// Binary layout (little-endian):
//   1 OP_CREATE_ELEM:  u8(1) u32(nodeId) str(tag)
//   2 OP_CREATE_TEXT:  u8(2) u32(nodeId) str(text)
//   3 OP_SET_ATTR:     u8(3) u32(nodeId) str(key) str(val)
//   4 OP_REMOVE_ATTR:  u8(4) u32(nodeId) str(key)
//   5 OP_APPEND_CHILD: u8(5) u32(parentId) u32(childId)
//   6 OP_SET_TEXT:     u8(6) u32(nodeId) str(text)
//   7 OP_REMOVE_NODE:  u8(7) u32(nodeId)
//   8 OP_BIND_EVENT:   u8(8) u32(nodeId) str(eventName) u32(handlerId)
//   9 OP_HYDRATE_BIND: u8(9) u32(nodeId)
//  10 OP_INSERT_BEFORE: u8(10) u32(parentId) u32(childId) u32(refNodeId)
//  11 OP_SET_PROP:     u8(11) u32(nodeId) str(propName) str(val)
//  12 OP_MOUNT_PORTAL: u8(12) u32(nodeId) str(selector)
// where str(s) is u32(byteLen) followed by byteLen UTF-8 bytes.
//
// Node ID 0 maps to `rootElem` (matching `encodeVNodeMount(vnode, 0)`).

export const OP_CREATE_ELEM = 1;
export const OP_CREATE_TEXT = 2;
export const OP_SET_ATTR = 3;
export const OP_REMOVE_ATTR = 4;
export const OP_APPEND_CHILD = 5;
export const OP_SET_TEXT = 6;
export const OP_REMOVE_NODE = 7;
export const OP_BIND_EVENT = 8;
export const OP_HYDRATE_BIND = 9;
export const OP_INSERT_BEFORE = 10;
export const OP_SET_PROP = 11;
export const OP_MOUNT_PORTAL = 12;

const BOOL_DOM_PROPS = new Set(["checked", "disabled", "readOnly", "selected", "multiple"]);
const NUM_DOM_PROPS = new Set(["selectedIndex", "tabIndex"]);
const nodeEventSlots = new WeakMap();

const utf8Decoder = new TextDecoder("utf-8");
const utf8Encoder = new TextEncoder();

function toUint8Array(bytes) {
  if (bytes instanceof Uint8Array) {
    return bytes;
  }
  if (bytes instanceof ArrayBuffer) {
    return new Uint8Array(bytes);
  }
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError("applyDomPatches: expected Uint8Array, ArrayBuffer, or ArrayBufferView");
}

function requireNode(nodes, id, opName) {
  const node = nodes.get(id);
  if (!node) {
    throw new Error(`applyDomPatches: unknown nodeId ${id} for ${opName}`);
  }
  return node;
}

function childElementsOf(node) {
  if (node && Array.isArray(node.children)) {
    return node.children;
  }
  if (node && node.childNodes) {
    return node.childNodes;
  }
  return [];
}

function matchesSimpleSelector(elem, selector) {
  if (!elem || elem.nodeType !== 1) {
    return false;
  }
  if (selector.startsWith("#")) {
    return typeof elem.getAttribute === "function" && elem.getAttribute("id") === selector.slice(1);
  }
  if (selector.startsWith(".")) {
    const cls = typeof elem.getAttribute === "function" ? elem.getAttribute("class") : null;
    if (!cls) {
      return false;
    }
    const target = selector.slice(1);
    return cls.split(/\s+/).includes(target);
  }
  const exactMatch = /^\[data-ms-id="([^"]+)"\]$/.exec(selector);
  if (exactMatch) {
    return typeof elem.getAttribute === "function" && elem.getAttribute("data-ms-id") === exactMatch[1];
  }
  if (selector === "[data-ms-id]") {
    return typeof elem.getAttribute === "function" && elem.getAttribute("data-ms-id") !== null;
  }
  return typeof elem.tagName === "string" && elem.tagName.toLowerCase() === selector.toLowerCase();
}

function findBySelectorWalk(node, selector) {
  const list = childElementsOf(node);
  for (let i = 0; i < list.length; i += 1) {
    const child = list[i];
    if (!child || child.nodeType !== 1) {
      continue;
    }
    if (matchesSimpleSelector(child, selector)) {
      return child;
    }
    const nested = findBySelectorWalk(child, selector);
    if (nested) {
      return nested;
    }
  }
  return null;
}

function findByMsIdWalk(node, targetId) {
  return findBySelectorWalk(node, `[data-ms-id="${targetId}"]`);
}

function findByMsId(rootElem, nodeId) {
  const targetId = String(nodeId);
  if (rootElem && typeof rootElem.querySelector === "function") {
    return rootElem.querySelector(`[data-ms-id="${targetId}"]`);
  }
  return findByMsIdWalk(rootElem, targetId);
}

function collectMsIdsWalk(node, map) {
  const list = childElementsOf(node);
  for (let i = 0; i < list.length; i += 1) {
    const child = list[i];
    if (!child || child.nodeType !== 1) {
      continue;
    }
    if (typeof child.getAttribute === "function") {
      const raw = child.getAttribute("data-ms-id");
      if (raw !== null && raw !== undefined && raw !== "") {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed >= 0) {
          map.set(parsed, child);
        }
      }
    }
    collectMsIdsWalk(child, map);
  }
}

/**
 * Scans `[data-ms-id]` descendants of `rootElem` into a `Map<number, Node>` with `0 -> rootElem`.
 *
 * @param {Node} rootElem - Root container element mapped to node ID 0.
 * @returns {Map<number, Node>}
 */
export function hydrateRoot(rootElem) {
  const nodes = new Map();
  nodes.set(0, rootElem);
  if (!rootElem) {
    return nodes;
  }
  if (typeof rootElem.querySelectorAll === "function") {
    const elems = rootElem.querySelectorAll("[data-ms-id]");
    for (let i = 0; i < elems.length; i += 1) {
      const elem = elems[i];
      if (!elem || typeof elem.getAttribute !== "function") {
        continue;
      }
      const raw = elem.getAttribute("data-ms-id");
      if (raw !== null && raw !== undefined && raw !== "") {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed >= 0) {
          nodes.set(parsed, elem);
        }
      }
    }
    return nodes;
  }
  collectMsIdsWalk(rootElem, nodes);
  return nodes;
}

/**
 * Decodes and applies a binary DOM patch stream produced by `DomPatchBuffer`.
 *
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} bytes - Encoded patch bytes.
 * @param {Document} doc - DOM document providing `createElement` and `createTextNode`.
 * @param {Node} rootElem - Root container element mapped to node ID 0.
 * @param {(handlerId: number, event: unknown, nodeId: number, eventName: string) => void} [onEvent]
 *   Callback invoked when an event bound via OP_BIND_EVENT fires.
 * @param {Map<number, Node>} [existingNodes]
 *   Optional persistent node table to reuse across incremental patch streams.
 * @returns {{ opCount: number, nodes: Map<number, Node> }}
 */
export function applyDomPatches(bytes, doc, rootElem, onEvent, existingNodes) {
  const buf = toUint8Array(bytes);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const nodes = existingNodes instanceof Map ? existingNodes : new Map();
  if (!nodes.has(0)) {
    nodes.set(0, rootElem);
  }

  let pos = 0;
  let opCount = 0;

  function ensureAvailable(need, label) {
    if (pos + need > buf.byteLength) {
      throw new RangeError(
        `applyDomPatches: truncated buffer reading ${label} at offset ${pos} (need ${need}, have ${buf.byteLength - pos})`,
      );
    }
  }

  function readU32(label) {
    ensureAvailable(4, label);
    const val = view.getUint32(pos, true);
    pos += 4;
    return val;
  }

  function readStr(label) {
    const len = readU32(`${label}.len`);
    ensureAvailable(len, `${label}.bytes`);
    const str = utf8Decoder.decode(buf.subarray(pos, pos + len));
    pos += len;
    return str;
  }

  while (pos < buf.byteLength) {
    const op = buf[pos];
    pos += 1;

    switch (op) {
      case OP_CREATE_ELEM: {
        const nodeId = readU32("createElement.nodeId");
        const tag = readStr("createElement.tag");
        const elem = doc.createElement(tag);
        nodes.set(nodeId, elem);
        break;
      }
      case OP_CREATE_TEXT: {
        const nodeId = readU32("createText.nodeId");
        const text = readStr("createText.text");
        const textNode = doc.createTextNode(text);
        nodes.set(nodeId, textNode);
        break;
      }
      case OP_SET_ATTR: {
        const nodeId = readU32("setAttr.nodeId");
        const key = readStr("setAttr.key");
        const val = readStr("setAttr.val");
        const node = requireNode(nodes, nodeId, "OP_SET_ATTR");
        node.setAttribute(key, val);
        break;
      }
      case OP_REMOVE_ATTR: {
        const nodeId = readU32("removeAttr.nodeId");
        const key = readStr("removeAttr.key");
        const node = requireNode(nodes, nodeId, "OP_REMOVE_ATTR");
        node.removeAttribute(key);
        break;
      }
      case OP_APPEND_CHILD: {
        const parentId = readU32("appendChild.parentId");
        const childId = readU32("appendChild.childId");
        const parent = requireNode(nodes, parentId, "OP_APPEND_CHILD(parent)");
        const child = requireNode(nodes, childId, "OP_APPEND_CHILD(child)");
        parent.appendChild(child);
        break;
      }
      case OP_SET_TEXT: {
        const nodeId = readU32("setText.nodeId");
        const text = readStr("setText.text");
        const node = requireNode(nodes, nodeId, "OP_SET_TEXT");
        if (node.nodeType === 3) {
          node.nodeValue = text;
        } else {
          node.textContent = text;
        }
        break;
      }
      case OP_REMOVE_NODE: {
        const nodeId = readU32("removeNode.nodeId");
        const node = requireNode(nodes, nodeId, "OP_REMOVE_NODE");
        if (node.parentNode) {
          node.parentNode.removeChild(node);
        } else if (typeof node.remove === "function") {
          node.remove();
        }
        nodes.delete(nodeId);
        break;
      }
      case OP_BIND_EVENT: {
        const nodeId = readU32("bindEvent.nodeId");
        const eventName = readStr("bindEvent.eventName");
        const handlerId = readU32("bindEvent.handlerId");
        const node = requireNode(nodes, nodeId, "OP_BIND_EVENT");
        let perNode = nodeEventSlots.get(node);
        if (!perNode) {
          perNode = new Map();
          nodeEventSlots.set(node, perNode);
        }
        let slot = perNode.get(eventName);
        if (slot) {
          slot.handlerId = handlerId;
          slot.nodeId = nodeId;
          slot.onEvent = onEvent;
        } else {
          slot = { handlerId, nodeId, onEvent };
          perNode.set(eventName, slot);
          node.addEventListener(eventName, (event) => {
            if (typeof slot.onEvent === "function") {
              slot.onEvent(slot.handlerId, event, slot.nodeId, eventName);
            }
          });
        }
        break;
      }
      case OP_HYDRATE_BIND: {
        const nodeId = readU32("hydrateBind.nodeId");
        const found = findByMsId(rootElem, nodeId);
        if (!found) {
          throw new Error(`applyDomPatches: element with data-ms-id="${nodeId}" not found for OP_HYDRATE_BIND`);
        }
        nodes.set(nodeId, found);
        break;
      }
      case OP_INSERT_BEFORE: {
        const parentId = readU32("insertBefore.parentId");
        const childId = readU32("insertBefore.childId");
        const refNodeId = readU32("insertBefore.refNodeId");
        const parent = requireNode(nodes, parentId, "OP_INSERT_BEFORE(parent)");
        const child = requireNode(nodes, childId, "OP_INSERT_BEFORE(child)");
        if (refNodeId === 0) {
          parent.appendChild(child);
        } else {
          const refNode = requireNode(nodes, refNodeId, "OP_INSERT_BEFORE(refNode)");
          parent.insertBefore(child, refNode);
        }
        break;
      }
      case OP_SET_PROP: {
        const nodeId = readU32("setProp.nodeId");
        const propName = readStr("setProp.propName");
        const val = readStr("setProp.val");
        const node = requireNode(nodes, nodeId, "OP_SET_PROP");
        if (BOOL_DOM_PROPS.has(propName)) {
          node[propName] = val === "true" || val === "1";
        } else if (NUM_DOM_PROPS.has(propName)) {
          node[propName] = Number(val);
        } else {
          node[propName] = val;
        }
        break;
      }
      case OP_MOUNT_PORTAL: {
        const nodeId = readU32("mountPortal.nodeId");
        const selector = readStr("mountPortal.selector");
        let target = null;
        if (doc && typeof doc.querySelector === "function") {
          target = doc.querySelector(selector);
        }
        if (!target) {
          const fallbackRoot = (doc && doc.body) || rootElem;
          target = findBySelectorWalk(fallbackRoot, selector);
        }
        if (!target) {
          throw new Error(`applyDomPatches: portal target "${selector}" not found for OP_MOUNT_PORTAL`);
        }
        nodes.set(nodeId, target);
        break;
      }
      default:
        throw new Error(`applyDomPatches: unknown opcode ${op} at offset ${pos - 1}`);
    }

    opCount += 1;
  }

  return { opCount, nodes };
}

/**
 * Decodes and applies a binary DOM patch stream residing inside WebAssembly linear memory.
 *
 * @param {{ buffer: ArrayBufferLike }} wasmMemory - WebAssembly.Memory (or buffer holder).
 * @param {number} ptr - Byte offset into `wasmMemory.buffer`.
 * @param {number} len - Byte length of the patch stream.
 * @param {Document} doc - DOM document providing `createElement` and `createTextNode`.
 * @param {Node} rootElem - Root container element mapped to node ID 0.
 * @param {(handlerId: number, event: unknown, nodeId: number, eventName: string) => void} [onEvent]
 *   Callback invoked when an event bound via OP_BIND_EVENT fires.
 * @returns {{ opCount: number, nodes: Map<number, Node> }}
 */
export function applyDomPatchesFromWasm(wasmMemory, ptr, len, doc, rootElem, onEvent, existingNodes) {
  const slice = new Uint8Array(wasmMemory.buffer, ptr, len);
  return applyDomPatches(slice, doc, rootElem, onEvent, existingNodes);
}

/**
 * Creates a persistent DOM runtime bound to a WebAssembly instance with reverse
 * event dispatch, SSR hydration, and SPA navigation support.
 *
 * Expected optional WASM exports:
 *   - `memory`: WebAssembly.Memory
 *   - `ms_ui_alloc(len: i32): i32`
 *   - `ms_ui_dispatch_event(handlerId: i32, nodeId: i32, ptr: i32, len: i32): void`
 *   - `ms_ui_on_route(ptr: i32, len: i32): void`
 *   - `ms_ui_on_fetch_done(reqId: i32, status: i32, ptr: i32, len: i32): void`
 *   - `ms_ui_patch_ptr(): i32`
 *   - `ms_ui_patch_len(): i32`
 *
 * @param {{ exports: Record<string, any> }} wasmInstance
 * @param {Document} doc
 * @param {Node} rootElem
 * @param {{ hydrate?: boolean, history?: History | false, onEvent?: Function, storage?: any, fetch?: Function, setTimeout?: Function, clearTimeout?: Function }} [options]
 */
export function createWasmDomRuntime(wasmInstance, doc, rootElem, options = {}) {
  const exports = (wasmInstance && wasmInstance.exports) || {};
  const nodes = options && options.hydrate ? hydrateRoot(rootElem) : new Map([[0, rootElem]]);
  let disposed = false;

  const memStorage = new Map();
  const rawStorage = options && options.storage ? options.storage : null;
  const storage = {
    get(key) {
      const k = String(key);
      if (rawStorage) {
        if (typeof rawStorage.getItem === "function") {
          const v = rawStorage.getItem(k);
          return v === undefined ? null : v;
        }
        if (typeof rawStorage.get === "function") {
          const v = rawStorage.get(k);
          return v === undefined ? null : v;
        }
      }
      return memStorage.has(k) ? memStorage.get(k) : null;
    },
    set(key, val) {
      const k = String(key);
      const v = String(val);
      if (rawStorage) {
        if (typeof rawStorage.setItem === "function") {
          rawStorage.setItem(k, v);
          return;
        }
        if (typeof rawStorage.set === "function") {
          rawStorage.set(k, v);
          return;
        }
      }
      memStorage.set(k, v);
    },
    remove(key) {
      const k = String(key);
      if (rawStorage) {
        if (typeof rawStorage.removeItem === "function") {
          rawStorage.removeItem(k);
          return;
        }
        if (typeof rawStorage.delete === "function") {
          rawStorage.delete(k);
          return;
        }
        if (typeof rawStorage.remove === "function") {
          rawStorage.remove(k);
          return;
        }
      }
      memStorage.delete(k);
    },
  };

  const activeTimers = new Map();
  let nextTimerId = 1;
  const setTimerImpl = (options && options.setTimeout) || globalThis.setTimeout;
  const clearTimerImpl = (options && options.clearTimeout) || globalThis.clearTimeout;
  const timers = {
    setTimeout(cb, delayMs = 0) {
      if (disposed) {
        return 0;
      }
      const id = nextTimerId;
      nextTimerId += 1;
      const handle = setTimerImpl(() => {
        activeTimers.delete(id);
        if (disposed) {
          return;
        }
        if (typeof cb === "function") {
          cb();
        }
      }, delayMs);
      activeTimers.set(id, handle);
      return id;
    },
    clearTimeout(timerId) {
      const handle = activeTimers.get(timerId);
      if (handle !== undefined) {
        activeTimers.delete(timerId);
        clearTimerImpl(handle);
      }
    },
    activeCount() {
      return activeTimers.size;
    },
  };

  let nextFetchId = 1;

  function writeUtf8ToWasm(str) {
    if (typeof exports.ms_ui_alloc !== "function" || !exports.memory) {
      return { ptr: 0, len: 0 };
    }
    const encoded = utf8Encoder.encode(str);
    if (encoded.byteLength === 0) {
      return { ptr: 0, len: 0 };
    }
    const ptr = exports.ms_ui_alloc(encoded.byteLength);
    new Uint8Array(exports.memory.buffer, ptr, encoded.byteLength).set(encoded);
    return { ptr, len: encoded.byteLength };
  }

  function applyPatches(ptr, len) {
    if (!exports.memory || len <= 0) {
      return { opCount: 0, nodes };
    }
    const slice = new Uint8Array(exports.memory.buffer, ptr, len);
    return applyDomPatches(slice, doc, rootElem, handleEvent, nodes);
  }

  function flushPendingPatches() {
    if (typeof exports.ms_ui_patch_ptr === "function" && typeof exports.ms_ui_patch_len === "function") {
      const patchLen = exports.ms_ui_patch_len();
      if (patchLen > 0) {
        const patchPtr = exports.ms_ui_patch_ptr();
        return applyPatches(patchPtr, patchLen);
      }
    }
    return null;
  }

  function handleEvent(handlerId, event, nodeId, eventName) {
    const raw =
      event && event.target && event.target.value !== undefined && event.target.value !== null
        ? event.target.value
        : event && event.key !== undefined && event.key !== null
          ? event.key
          : "";
    const payload = typeof raw === "string" ? raw : String(raw);
    if (typeof exports.ms_ui_dispatch_event === "function") {
      const { ptr, len } = writeUtf8ToWasm(payload);
      exports.ms_ui_dispatch_event(handlerId, nodeId, ptr, len);
      flushPendingPatches();
    }
    if (options && typeof options.onEvent === "function") {
      options.onEvent(handlerId, event, nodeId, eventName);
    }
  }

  function navigate(path) {
    const targetPath = typeof path === "string" ? path : String(path);
    if (!options || options.history !== false) {
      const hist = options && options.history ? options.history : globalThis.history;
      if (hist && typeof hist.pushState === "function") {
        hist.pushState(null, "", targetPath);
      }
    }
    if (typeof exports.ms_ui_on_route === "function") {
      const { ptr, len } = writeUtf8ToWasm(targetPath);
      exports.ms_ui_on_route(ptr, len);
      return flushPendingPatches();
    }
    return null;
  }

  async function fetchBridge(method, url, body = "") {
    const reqId = nextFetchId;
    nextFetchId += 1;
    const fetchImpl = (options && options.fetch) || globalThis.fetch;
    if (typeof fetchImpl !== "function") {
      throw new Error("createWasmDomRuntime.fetchBridge: no fetch implementation available");
    }
    const upperMethod = String(method || "GET").toUpperCase();
    const init = { method: upperMethod };
    if (upperMethod !== "GET" && upperMethod !== "HEAD" && body !== undefined && body !== null && body !== "") {
      init.body = String(body);
    }
    const resp = await fetchImpl(String(url), init);
    const status = resp && typeof resp.status === "number" ? resp.status : 200;
    const text =
      resp && typeof resp.text === "function"
        ? await resp.text()
        : resp && resp.body !== undefined
          ? String(resp.body)
          : "";
    let patchResult = null;
    if (!disposed && typeof exports.ms_ui_on_fetch_done === "function") {
      const { ptr, len } = writeUtf8ToWasm(text);
      exports.ms_ui_on_fetch_done(reqId, status, ptr, len);
      patchResult = flushPendingPatches();
    }
    return {
      reqId,
      status,
      ok: status >= 200 && status < 300,
      body: text,
      patchResult,
    };
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const handle of activeTimers.values()) {
      clearTimerImpl(handle);
    }
    activeTimers.clear();
    nodes.clear();
  }

  return {
    nodes,
    applyPatches,
    flushPendingPatches,
    navigate,
    storage,
    timers,
    fetchBridge,
    dispose,
  };
}

function createSelfTestEncoder() {
  const encoder = new TextEncoder();
  const chunks = [];
  const pushU8 = (v) => chunks.push(v & 0xff);
  const pushU32 = (v) => {
    const u = v >>> 0;
    chunks.push(u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff);
  };
  const pushStr = (s) => {
    const raw = encoder.encode(s);
    pushU32(raw.byteLength);
    for (let i = 0; i < raw.byteLength; i += 1) {
      chunks.push(raw[i]);
    }
  };
  return {
    createElement(id, tag) {
      pushU8(OP_CREATE_ELEM);
      pushU32(id);
      pushStr(tag);
    },
    createText(id, text) {
      pushU8(OP_CREATE_TEXT);
      pushU32(id);
      pushStr(text);
    },
    setAttr(id, key, val) {
      pushU8(OP_SET_ATTR);
      pushU32(id);
      pushStr(key);
      pushStr(val);
    },
    removeAttr(id, key) {
      pushU8(OP_REMOVE_ATTR);
      pushU32(id);
      pushStr(key);
    },
    appendChild(parentId, childId) {
      pushU8(OP_APPEND_CHILD);
      pushU32(parentId);
      pushU32(childId);
    },
    setText(id, text) {
      pushU8(OP_SET_TEXT);
      pushU32(id);
      pushStr(text);
    },
    removeNode(id) {
      pushU8(OP_REMOVE_NODE);
      pushU32(id);
    },
    bindEvent(id, eventName, handlerId) {
      pushU8(OP_BIND_EVENT);
      pushU32(id);
      pushStr(eventName);
      pushU32(handlerId);
    },
    hydrateBind(id) {
      pushU8(OP_HYDRATE_BIND);
      pushU32(id);
    },
    insertBefore(parentId, childId, refNodeId) {
      pushU8(OP_INSERT_BEFORE);
      pushU32(parentId);
      pushU32(childId);
      pushU32(refNodeId);
    },
    setProp(id, propName, val) {
      pushU8(OP_SET_PROP);
      pushU32(id);
      pushStr(propName);
      pushStr(val);
    },
    mountPortal(id, selector) {
      pushU8(OP_MOUNT_PORTAL);
      pushU32(id);
      pushStr(selector);
    },
    toBytes() {
      return new Uint8Array(chunks);
    },
  };
}

function createMockDocument() {
  class MockTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = text;
      this.parentNode = null;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }
  }

  class MockElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = tagName;
      this.attributes = new Map();
      this.childNodes = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.textContent = "";
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    appendChild(child) {
      if (child.parentNode) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(newChild, refChild) {
      if (newChild.parentNode) {
        newChild.parentNode.removeChild(newChild);
      }
      if (!refChild) {
        return this.appendChild(newChild);
      }
      const idx = this.childNodes.indexOf(refChild);
      if (idx === -1) {
        throw new Error("MockElement.insertBefore: reference child not found");
      }
      newChild.parentNode = this;
      this.childNodes.splice(idx, 0, newChild);
      return newChild;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx === -1) {
        throw new Error("MockElement.removeChild: child not found");
      }
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }
    addEventListener(eventName, listener) {
      let list = this.listeners.get(eventName);
      if (!list) {
        list = [];
        this.listeners.set(eventName, list);
      }
      list.push(listener);
    }
    dispatchEvent(eventName, event) {
      const list = this.listeners.get(eventName) || [];
      for (const listener of list) {
        listener(event);
      }
    }
    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType !== 1) {
            continue;
          }
          if (matchesSimpleSelector(child, selector)) {
            results.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      const all = this.querySelectorAll(selector);
      return all.length > 0 ? all[0] : null;
    }
  }

  const body = new MockElement("body");
  return {
    body,
    createElement: (tag) => new MockElement(tag),
    createTextNode: (text) => new MockTextNode(text),
    querySelector: (selector) => {
      if (selector === "body") return body;
      return body.querySelector(selector);
    },
    querySelectorAll: (selector) => {
      if (selector === "body") return [body];
      return body.querySelectorAll(selector);
    },
  };
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`dom-bridge self-test failed: ${msg}`);
  }
}

async function runSelfTest() {
  const doc = createMockDocument();
  const root = doc.createElement("main");
  const enc = createSelfTestEncoder();

  // Build: <div dir="rtl" class="card"><h1>"مرحبا"</h1><span>"stale"</span><button>"go"</button></div>
  // Then update h1 text, remove stale attr on div, bind click handler 42 on button, and remove span.
  enc.createElement(1, "div");
  enc.setAttr(1, "dir", "rtl");
  enc.setAttr(1, "class", "card");
  enc.setAttr(1, "data-temp", "drop");
  enc.appendChild(0, 1);

  enc.createElement(2, "h1");
  enc.appendChild(1, 2);
  enc.createText(3, "initial");
  enc.appendChild(2, 3);

  enc.createElement(4, "span");
  enc.appendChild(1, 4);
  enc.createText(5, "stale");
  enc.appendChild(4, 5);

  enc.createElement(6, "button");
  enc.appendChild(1, 6);
  enc.createText(7, "Go");
  enc.appendChild(6, 7);

  // Mutations covering remaining opcodes:
  enc.setText(3, "مرحبا");
  enc.removeAttr(1, "data-temp");
  enc.bindEvent(6, "click", 42);
  enc.removeNode(4);

  const receivedEvents = [];
  const res = applyDomPatches(enc.toBytes(), doc, root, (handlerId, event, nodeId, eventName) => {
    receivedEvents.push({ handlerId, event, nodeId, eventName });
  });

  assert(res.opCount === 21, `expected 21 ops, got ${res.opCount}`);
  assert(root.childNodes.length === 1, `expected 1 root child, got ${root.childNodes.length}`);

  const card = root.childNodes[0];
  assert(card.tagName === "div", `expected <div>, got <${card.tagName}>`);
  assert(card.parentNode === root, "div.parentNode should be root");
  assert(card.getAttribute("dir") === "rtl", `expected dir="rtl", got ${card.getAttribute("dir")}`);
  assert(card.getAttribute("class") === "card", `expected class="card", got ${card.getAttribute("class")}`);
  assert(card.getAttribute("data-temp") === null, "data-temp attribute should have been removed");

  // span (nodeId 4) was removed; only h1 and button remain.
  assert(card.childNodes.length === 2, `expected 2 card children after removal, got ${card.childNodes.length}`);
  assert(!res.nodes.has(4), "removed nodeId 4 should be deleted from nodes map");

  const h1 = card.childNodes[0];
  assert(h1.tagName === "h1", `expected <h1>, got <${h1.tagName}>`);
  assert(h1.parentNode === card, "h1.parentNode should be div");
  assert(h1.childNodes.length === 1, `expected 1 h1 child, got ${h1.childNodes.length}`);
  assert(h1.childNodes[0].nodeType === 3, "h1 child should be a text node");
  assert(h1.childNodes[0].nodeValue === "مرحبا", `expected UTF-8 text "مرحبا", got ${h1.childNodes[0].nodeValue}`);

  const btn = card.childNodes[1];
  assert(btn.tagName === "button", `expected <button>, got <${btn.tagName}>`);
  assert(btn.parentNode === card, "button.parentNode should be div");
  assert(btn.childNodes.length === 1 && btn.childNodes[0].nodeValue === "Go", "button text should be 'Go'");

  // Verify event dispatch binding
  const fakeEvent = { type: "click" };
  btn.dispatchEvent("click", fakeEvent);
  assert(receivedEvents.length === 1, `expected 1 dispatched event, got ${receivedEvents.length}`);
  assert(receivedEvents[0].handlerId === 42, `expected handlerId 42, got ${receivedEvents[0].handlerId}`);
  assert(receivedEvents[0].nodeId === 6, `expected nodeId 6, got ${receivedEvents[0].nodeId}`);
  assert(receivedEvents[0].eventName === "click", `expected eventName click, got ${receivedEvents[0].eventName}`);
  assert(receivedEvents[0].event === fakeEvent, "event object should be forwarded unchanged");

  // Verify error handling on truncated input and unknown opcode
  let threwTruncated = false;
  try {
    applyDomPatches(new Uint8Array([OP_CREATE_ELEM, 1, 0]), doc, doc.createElement("div"));
  } catch {
    threwTruncated = true;
  }
  assert(threwTruncated, "expected truncated buffer to throw");

  let threwUnknown = false;
  try {
    applyDomPatches(new Uint8Array([99]), doc, doc.createElement("div"));
  } catch {
    threwUnknown = true;
  }
  assert(threwUnknown, "expected unknown opcode to throw");

  // Verify applyDomPatchesFromWasm slicing inside a larger ArrayBuffer (simulating WASM linear memory)
  const wasmEnc = createSelfTestEncoder();
  wasmEnc.createElement(1, "section");
  wasmEnc.setAttr(1, "data-source", "wasm");
  wasmEnc.appendChild(0, 1);
  wasmEnc.createText(2, "patched");
  wasmEnc.appendChild(1, 2);
  wasmEnc.bindEvent(1, "input", 77);
  const wasmPayload = wasmEnc.toBytes();
  const offset = 37;
  const backingBuffer = new ArrayBuffer(offset + wasmPayload.byteLength + 19);
  const backingView = new Uint8Array(backingBuffer);
  backingView.fill(0xee);
  backingView.set(wasmPayload, offset);
  const fakeWasmMemory = { buffer: backingBuffer };
  const wasmRoot = doc.createElement("div");
  const wasmEvents = [];
  const wasmRes = applyDomPatchesFromWasm(
    fakeWasmMemory,
    offset,
    wasmPayload.byteLength,
    doc,
    wasmRoot,
    (handlerId, event, nodeId, eventName) => {
      wasmEvents.push({ handlerId, event, nodeId, eventName });
    },
  );
  assert(wasmRes.opCount === 6, `expected 6 wasm ops, got ${wasmRes.opCount}`);
  assert(wasmRoot.childNodes.length === 1, "expected 1 wasm root child");
  const section = wasmRoot.childNodes[0];
  assert(section.tagName === "section", `expected <section>, got <${section.tagName}>`);
  assert(section.getAttribute("data-source") === "wasm", "expected data-source='wasm'");
  assert(section.childNodes.length === 1 && section.childNodes[0].nodeValue === "patched", "expected text 'patched'");
  section.dispatchEvent("input", { type: "input" });
  assert(wasmEvents.length === 1 && wasmEvents[0].handlerId === 77, "expected wasm event handlerId 77");

  // Verify OP_HYDRATE_BIND (both querySelector and fallback tree walk)
  const hydRoot = doc.createElement("div");
  const hydWrap = doc.createElement("section");
  hydWrap.setAttribute("data-ms-id", "1");
  const hydTitle = doc.createElement("h2");
  hydTitle.setAttribute("data-ms-id", "2");
  hydTitle.textContent = "SSR";
  const hydBtn = doc.createElement("button");
  hydBtn.setAttribute("data-ms-id", "4");
  hydWrap.appendChild(hydTitle);
  hydWrap.appendChild(hydBtn);
  hydRoot.appendChild(hydWrap);

  const hydEnc = createSelfTestEncoder();
  hydEnc.hydrateBind(1);
  hydEnc.hydrateBind(2);
  hydEnc.hydrateBind(4);
  hydEnc.setText(2, "Hydrated");
  const hydRes = applyDomPatches(hydEnc.toBytes(), doc, hydRoot);
  assert(hydRes.opCount === 4, `expected 4 hydrate ops, got ${hydRes.opCount}`);
  assert(hydRes.nodes.get(1) === hydWrap, "hydrateBind should map nodeId 1 to section");
  assert(hydRes.nodes.get(2) === hydTitle, "hydrateBind should map nodeId 2 to h2");
  assert(hydRes.nodes.get(4) === hydBtn, "hydrateBind should map nodeId 4 to button");
  assert(hydTitle.textContent === "Hydrated", `expected Hydrated text, got ${hydTitle.textContent}`);

  // Fallback walk when rootElem has no querySelector
  const bareRoot = {
    nodeType: 1,
    childNodes: [hydWrap],
  };
  const bareEnc = createSelfTestEncoder();
  bareEnc.hydrateBind(4);
  const bareRes = applyDomPatches(bareEnc.toBytes(), doc, bareRoot);
  assert(bareRes.nodes.get(4) === hydBtn, "fallback walk should resolve data-ms-id=4");

  // Missing data-ms-id throws
  let threwMissingHydrate = false;
  try {
    const missEnc = createSelfTestEncoder();
    missEnc.hydrateBind(999);
    applyDomPatches(missEnc.toBytes(), doc, hydRoot);
  } catch {
    threwMissingHydrate = true;
  }
  assert(threwMissingHydrate, "expected missing data-ms-id to throw");

  // Verify hydrateRoot (with querySelectorAll and fallback walk)
  const scanned = hydrateRoot(hydRoot);
  assert(scanned.get(0) === hydRoot, "hydrateRoot should map 0 to rootElem");
  assert(scanned.get(1) === hydWrap, "hydrateRoot should map 1 to section");
  assert(scanned.get(2) === hydTitle, "hydrateRoot should map 2 to h2");
  assert(scanned.get(4) === hydBtn, "hydrateRoot should map 4 to button");
  const bareScanned = hydrateRoot(bareRoot);
  assert(bareScanned.get(0) === bareRoot && bareScanned.get(4) === hydBtn, "hydrateRoot fallback walk");

  // Verify persistent incremental patches across multiple applyDomPatches calls
  const incRoot = doc.createElement("div");
  const inc1 = createSelfTestEncoder();
  inc1.createElement(1, "p");
  inc1.appendChild(0, 1);
  const incRes1 = applyDomPatches(inc1.toBytes(), doc, incRoot);
  const inc2 = createSelfTestEncoder();
  inc2.setAttr(1, "data-step", "2");
  inc2.setText(1, "second");
  const incRes2 = applyDomPatches(inc2.toBytes(), doc, incRoot, null, incRes1.nodes);
  assert(incRes2.nodes === incRes1.nodes, "existingNodes Map should be reused");
  assert(incRoot.childNodes[0].getAttribute("data-step") === "2", "incremental patch should update attr");
  assert(incRoot.childNodes[0].textContent === "second", "incremental patch should update text");

  // Verify createWasmDomRuntime: hydrate + reverse WASM event dispatch + navigate + auto-flush
  const memBuf = new ArrayBuffer(4096);
  const memBytes = new Uint8Array(memBuf);
  let bumpPtr = 64;
  let pendingPtr = 0;
  let pendingLen = 0;
  const dispatched = [];
  const routed = [];
  const forwardedEvents = [];

  const mockWasm = {
    exports: {
      memory: { buffer: memBuf },
      ms_ui_alloc(len) {
        const p = bumpPtr;
        bumpPtr += len;
        return p;
      },
      ms_ui_dispatch_event(handlerId, nodeId, ptr, len) {
        const payload = utf8Decoder.decode(memBytes.subarray(ptr, ptr + len));
        dispatched.push({ handlerId, nodeId, payload });
        const replyEnc = createSelfTestEncoder();
        replyEnc.setText(2, `event:${payload}`);
        const replyBytes = replyEnc.toBytes();
        pendingPtr = bumpPtr;
        pendingLen = replyBytes.byteLength;
        memBytes.set(replyBytes, pendingPtr);
        bumpPtr += pendingLen;
      },
      ms_ui_on_route(ptr, len) {
        const routePath = utf8Decoder.decode(memBytes.subarray(ptr, ptr + len));
        routed.push(routePath);
        const replyEnc = createSelfTestEncoder();
        replyEnc.setText(2, `route:${routePath}`);
        const replyBytes = replyEnc.toBytes();
        pendingPtr = bumpPtr;
        pendingLen = replyBytes.byteLength;
        memBytes.set(replyBytes, pendingPtr);
        bumpPtr += pendingLen;
      },
      ms_ui_patch_ptr() {
        return pendingPtr;
      },
      ms_ui_patch_len() {
        const len = pendingLen;
        pendingLen = 0;
        return len;
      },
    },
  };

  const historyCalls = [];
  const mockHistory = {
    pushState(state, title, url) {
      historyCalls.push({ state, title, url });
    },
  };

  const rt = createWasmDomRuntime(mockWasm, doc, hydRoot, {
    hydrate: true,
    history: mockHistory,
    onEvent: (handlerId, event, nodeId, eventName) => {
      forwardedEvents.push({ handlerId, nodeId, eventName });
    },
  });

  // Bind click & input events via applyPatches into persistent nodes
  const bindEnc = createSelfTestEncoder();
  bindEnc.bindEvent(4, "input", 101);
  bindEnc.bindEvent(4, "keydown", 102);
  const bindBytes = bindEnc.toBytes();
  const bindPtr = mockWasm.exports.ms_ui_alloc(bindBytes.byteLength);
  memBytes.set(bindBytes, bindPtr);
  rt.applyPatches(bindPtr, bindBytes.byteLength);

  hydBtn.dispatchEvent("input", { target: { value: "مرحبا" } });
  assert(dispatched.length === 1, "expected 1 wasm dispatched event");
  assert(dispatched[0].handlerId === 101 && dispatched[0].nodeId === 4, "event ids mismatch");
  assert(dispatched[0].payload === "مرحبا", `expected UTF-8 payload, got ${dispatched[0].payload}`);
  assert(hydTitle.textContent === "event:مرحبا", `expected auto-flushed event patch, got ${hydTitle.textContent}`);
  assert(forwardedEvents.length === 1 && forwardedEvents[0].eventName === "input", "options.onEvent should run");

  hydBtn.dispatchEvent("keydown", { key: "Enter" });
  assert(dispatched.length === 2 && dispatched[1].payload === "Enter", "expected keydown event.key payload");
  assert(hydTitle.textContent === "event:Enter", `expected Enter patch, got ${hydTitle.textContent}`);

  // Navigate calls pushState + ms_ui_on_route + auto-flush patches
  rt.navigate("/invoices/42?tab=lines");
  assert(historyCalls.length === 1 && historyCalls[0].url === "/invoices/42?tab=lines", "pushState url mismatch");
  assert(routed.length === 1 && routed[0] === "/invoices/42?tab=lines", "ms_ui_on_route path mismatch");
  assert(hydTitle.textContent === "route:/invoices/42?tab=lines", `expected route patch, got ${hydTitle.textContent}`);

  // Verify DOM Bridge v2 opcodes: OP_INSERT_BEFORE (10), OP_SET_PROP (11), OP_MOUNT_PORTAL (12),
  // and OP_BIND_EVENT deduplication across incremental patch streams.
  const v2Root = doc.createElement("div");
  const modalRoot = doc.createElement("div");
  modalRoot.setAttribute("id", "modal-root");
  modalRoot.setAttribute("class", "overlay layer");
  doc.body.appendChild(modalRoot);

  const v2Enc = createSelfTestEncoder();
  v2Enc.createElement(1, "li");
  v2Enc.appendChild(0, 1);
  v2Enc.createElement(2, "li");
  v2Enc.insertBefore(0, 2, 1); // prepend 2 before 1
  v2Enc.createElement(3, "li");
  v2Enc.insertBefore(0, 3, 0); // refNodeId=0 -> append 3
  v2Enc.createElement(4, "input");
  v2Enc.setProp(4, "value", "hello");
  v2Enc.setProp(4, "disabled", "true");
  v2Enc.setProp(4, "tabIndex", "3");
  v2Enc.appendChild(0, 4);
  v2Enc.createElement(5, "input");
  v2Enc.setProp(5, "checked", "true");
  v2Enc.setProp(5, "readOnly", "false");
  v2Enc.setProp(5, "selectedIndex", "2");
  v2Enc.appendChild(0, 5);
  v2Enc.mountPortal(6, "#modal-root");
  v2Enc.createElement(7, "div");
  v2Enc.setAttr(7, "class", "dialog");
  v2Enc.appendChild(6, 7);
  v2Enc.bindEvent(4, "click", 10);

  const v2Events = [];
  const v2OnEvent = (handlerId, event, nodeId, eventName) => {
    v2Events.push({ handlerId, nodeId, eventName, value: event && event.value });
  };
  const v2Res1 = applyDomPatches(v2Enc.toBytes(), doc, v2Root, v2OnEvent);
  assert(v2Root.childNodes.length === 5, `expected 5 v2Root children, got ${v2Root.childNodes.length}`);
  assert(v2Root.childNodes[0] === v2Res1.nodes.get(2), "insertBefore should prepend node 2 before node 1");
  assert(v2Root.childNodes[1] === v2Res1.nodes.get(1), "node 1 should follow prepended node 2");
  assert(v2Root.childNodes[2] === v2Res1.nodes.get(3), "insertBefore with refNodeId=0 should append node 3");

  const textInput = v2Res1.nodes.get(4);
  assert(textInput.value === "hello", `expected input.value === "hello", got ${textInput.value}`);
  assert(textInput.disabled === true, `expected input.disabled === true, got ${textInput.disabled}`);
  assert(textInput.tabIndex === 3, `expected input.tabIndex === 3, got ${textInput.tabIndex}`);

  const checkbox = v2Res1.nodes.get(5);
  assert(checkbox.checked === true, `expected checkbox.checked === true, got ${checkbox.checked}`);
  assert(checkbox.readOnly === false, `expected checkbox.readOnly === false, got ${checkbox.readOnly}`);
  assert(checkbox.selectedIndex === 2, `expected checkbox.selectedIndex === 2, got ${checkbox.selectedIndex}`);

  assert(v2Res1.nodes.get(6) === modalRoot, "OP_MOUNT_PORTAL should resolve #modal-root");
  assert(
    modalRoot.childNodes.length === 1 && modalRoot.childNodes[0].getAttribute("class") === "dialog",
    "portal child should mount into #modal-root",
  );
  assert(doc.querySelector(".layer") === modalRoot, "querySelector should support .class");
  assert(doc.querySelector("div") === modalRoot, "querySelector should support tag name");

  // Incremental re-bind on node 4 replaces handlerId 10 -> 20 without duplicating listener!
  const v2Enc2 = createSelfTestEncoder();
  v2Enc2.setProp(4, "value", "updated");
  v2Enc2.setProp(5, "checked", "false");
  v2Enc2.bindEvent(4, "click", 20);
  applyDomPatches(v2Enc2.toBytes(), doc, v2Root, v2OnEvent, v2Res1.nodes);
  assert(textInput.value === "updated", "incremental OP_SET_PROP should update value");
  assert(checkbox.checked === false, "incremental OP_SET_PROP should uncheck checkbox");
  assert(
    (textInput.listeners.get("click") || []).length === 1,
    "OP_BIND_EVENT should keep exactly 1 listener per (node, eventName)",
  );

  textInput.dispatchEvent("click", { value: "tap" });
  assert(v2Events.length === 1, `expected 1 click event after rebind, got ${v2Events.length}`);
  assert(v2Events[0].handlerId === 20, `expected updated handlerId 20, got ${v2Events[0].handlerId}`);

  // Missing portal target throws clearly
  let threwMissingPortal = false;
  try {
    const badPortal = createSelfTestEncoder();
    badPortal.mountPortal(99, "#does-not-exist");
    applyDomPatches(badPortal.toBytes(), doc, v2Root);
  } catch {
    threwMissingPortal = true;
  }
  assert(threwMissingPortal, "expected missing portal target to throw");

  // Verify createWasmDomRuntime browser capability helpers: storage, timers + dispose, and fetchBridge -> ms_ui_on_fetch_done + auto-flush
  const fetchCalls = [];
  const fetchDoneLog = [];
  mockWasm.exports.ms_ui_on_fetch_done = (reqId, status, ptr, len) => {
    const body = utf8Decoder.decode(memBytes.subarray(ptr, ptr + len));
    fetchDoneLog.push({ reqId, status, body });
    const replyEnc = createSelfTestEncoder();
    replyEnc.setText(2, `fetch:${status}:${body}`);
    const replyBytes = replyEnc.toBytes();
    pendingPtr = bumpPtr;
    pendingLen = replyBytes.byteLength;
    memBytes.set(replyBytes, pendingPtr);
    bumpPtr += pendingLen;
  };

  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, method: init && init.method, body: init && init.body });
    return {
      status: 200,
      async text() {
        return '{"ok":true}';
      },
    };
  };

  const clearedHandles = [];
  const scheduledCbs = [];
  const capRt = createWasmDomRuntime(mockWasm, doc, hydRoot, {
    hydrate: true,
    history: false,
    fetch: mockFetch,
    setTimeout: (cb, delay) => {
      const handle = { cb, delay, cancelled: false };
      scheduledCbs.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      handle.cancelled = true;
      clearedHandles.push(handle);
    },
  });

  // Storage bridge (in-memory fallback)
  assert(capRt.storage.get("theme") === null, "missing storage key should return null");
  capRt.storage.set("theme", "dark");
  assert(capRt.storage.get("theme") === "dark", "storage.get should return set value");
  capRt.storage.remove("theme");
  assert(capRt.storage.get("theme") === null, "storage.remove should delete key");

  // Async fetchBridge -> ms_ui_on_fetch_done -> auto-flush patch to DOM
  const fetchRes = await capRt.fetchBridge("POST", "/api/ping", "hello");
  assert(fetchRes.status === 200 && fetchRes.ok === true, "fetchBridge should return status 200 ok");
  assert(
    fetchCalls.length === 1 && fetchCalls[0].method === "POST" && fetchCalls[0].body === "hello",
    "mockFetch args mismatch",
  );
  assert(
    fetchDoneLog.length === 1 && fetchDoneLog[0].reqId === 1 && fetchDoneLog[0].body === '{"ok":true}',
    "ms_ui_on_fetch_done mismatch",
  );
  assert(
    hydTitle.textContent === 'fetch:200:{"ok":true}',
    `expected auto-flushed fetch patch, got ${hydTitle.textContent}`,
  );

  // Timers + dispose auto-cancels pending timers and clears node map
  let timerFired = 0;
  const tid1 = capRt.timers.setTimeout(() => {
    timerFired += 1;
  }, 50);
  const tid2 = capRt.timers.setTimeout(() => {
    timerFired += 10;
  }, 100);
  assert(capRt.timers.activeCount() === 2, `expected 2 active timers, got ${capRt.timers.activeCount()}`);
  capRt.timers.clearTimeout(tid1);
  assert(capRt.timers.activeCount() === 1, "clearTimeout should decrement activeCount");
  assert(clearedHandles.length === 1 && scheduledCbs[0].cancelled === true, "tid1 should be cancelled");

  capRt.dispose();
  assert(capRt.timers.activeCount() === 0, "dispose should clear remaining timers");
  assert(clearedHandles.length === 2 && scheduledCbs[1].cancelled === true, "dispose should cancel tid2");
  assert(capRt.nodes.size === 0, "dispose should clear nodes map");
  // Even if a stale callback fires after dispose, it must not execute
  scheduledCbs[1].cb();
  assert(timerFired === 0, `expected 0 timer callbacks after dispose, got ${timerFired}`);
  assert(tid2 > 0, "tid2 should be positive");

  console.log(
    `dom-bridge self-test PASSED (${res.opCount} ops, all 12 opcodes verified, dir="rtl", UTF-8="مرحبا", event handlerId=42, node removal, tree structure, error checks, applyDomPatchesFromWasm slice, hydrateRoot, OP_HYDRATE_BIND, incremental patches, OP_INSERT_BEFORE, OP_SET_PROP, OP_MOUNT_PORTAL, listener dedup, reverse WASM dispatch, navigate, storage, timers+dispose, fetchBridge verified)`,
  );
}

const isNodeSelfTest =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv.includes("--self-test") &&
  typeof process.argv[1] === "string" &&
  decodeURIComponent(import.meta.url).endsWith(process.argv[1].replace(/\\/g, "/"));

if (isNodeSelfTest) {
  runSelfTest().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
