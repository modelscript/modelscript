// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for direct O(1) Signal->DOM reactive bindings (`ReactiveDomRoot`) and browser web capabilities (`web.ms`).
import { Vector } from "@modelscript/std/coll/vector";
import { arenaInit } from "@modelscript/std/mem/arena";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { String } from "@modelscript/std/text/string";
import {
  Computed,
  OP_APPEND_CHILD,
  OP_BIND_EVENT,
  OP_CREATE_ELEM,
  OP_CREATE_TEXT,
  OP_HYDRATE_BIND,
  OP_INSERT_BEFORE,
  OP_MOUNT_PORTAL,
  OP_REMOVE_ATTR,
  OP_REMOVE_NODE,
  OP_SET_ATTR,
  OP_SET_PROP,
  OP_SET_TEXT,
  ReactiveDomRoot,
  Resource,
  ResourceStatus,
  Signal,
  VNode,
  VNodeKind,
  WebFetchResponse,
  batchSignals,
  clearUiEvents,
  createMemo,
  createResource,
  createRoot,
  createSignal,
  defaultWebHost,
  msx,
  msxChild,
  msxFor,
  msxMemoInt,
  msxMemoText,
  msxProp,
  msxShow,
  msxSignalInt,
  msxSignalText,
  msxText,
  renderToString,
  useTimeout,
  webClearTimeout,
  webClipboardLast,
  webClipboardWrite,
  webDownloadBlob,
  webFetchIntoResource,
  webFlushTimers,
  webLastDownloadName,
  webRegisterMockFetch,
  webSetTimeout,
  webStorageClear,
  webStorageGet,
  webStorageRemove,
  webStorageSet,
} from "../src/ui/index";

function readU32LE(bytes: String, offset: isize): i32 {
  unsafe {
    let b0 = bytes.data[offset] as i32;
    let b1 = bytes.data[offset + 1] as i32;
    let b2 = bytes.data[offset + 2] as i32;
    let b3 = bytes.data[offset + 3] as i32;
    return (b0 & 255) | ((b1 & 255) << 8) | ((b2 & 255) << 16) | ((b3 & 255) << 24);
  }
}

function collectOpsFromBytes(bytes: String): Vector<i32> {
  let ops = new Vector<i32>(16);
  let pos: isize = 0;
  while (pos < bytes.len) {
    let op: i32 = 0;
    unsafe {
      op = (bytes.data[pos] as i32) & 255;
    }
    pos += 1;
    ops.push(op);
    if (op == OP_CREATE_ELEM || op == OP_CREATE_TEXT || op == OP_SET_TEXT || op == OP_MOUNT_PORTAL) {
      pos += 4;
      let slen = readU32LE(bytes, pos);
      pos += 4 + (slen as isize);
    } else if (op == OP_SET_ATTR || op == OP_SET_PROP) {
      pos += 4;
      let klen = readU32LE(bytes, pos);
      pos += 4 + (klen as isize);
      let vlen = readU32LE(bytes, pos);
      pos += 4 + (vlen as isize);
    } else if (op == OP_REMOVE_ATTR) {
      pos += 4;
      let klen = readU32LE(bytes, pos);
      pos += 4 + (klen as isize);
    } else if (op == OP_APPEND_CHILD) {
      pos += 8;
    } else if (op == OP_REMOVE_NODE || op == OP_HYDRATE_BIND) {
      pos += 4;
    } else if (op == OP_BIND_EVENT) {
      pos += 4;
      let elen = readU32LE(bytes, pos);
      pos += 4 + (elen as isize);
      pos += 4;
    } else if (op == OP_INSERT_BEFORE) {
      pos += 12;
    } else {
      break;
    }
  }
  return ops;
}

function countOp(ops: Vector<i32>, target: i32): i32 {
  let n: i32 = 0;
  let i: isize = 0;
  while (i < ops.len) {
    if (ops.getUnchecked(i) == target) {
      n += 1;
    }
    i += 1;
  }
  return n;
}

export function test_reactive_dom_mount_o1_patches_and_batch_and_dispose(): i32 {
  arenaInit(4);
  clearUiEvents();

  let titleSig: Signal<String> = createSignal<String>("Hello");
  let countSig: Signal<i32> = createSignal<i32>(1);
  let inputValSig: Signal<String> = createSignal<String>("abc");
  let clsSig: Signal<String> = createSignal<String>("card");
  let firstSig: Signal<String> = createSignal<String>("A");
  let secondSig: Signal<String> = createSignal<String>("B");
  let combinedMemo: Computed<String> = createMemo<String>(() => {
    return firstSig.get() + "-" + secondSig.get();
  });

  let clsGetter: () => String = () => clsSig.get();
  let inputValGetter: () => String = () => inputValSig.get();
  let tree = msx(
    "div",
    msxProp("class", clsGetter, null),
    msxChild(
      msx("h1", null, msxChild(msxSignalText(titleSig), null)),
      msxChild(
        msx("span", null, msxChild(msxSignalInt(countSig), null)),
        msxChild(
          msx("p", null, msxChild(msxMemoText(combinedMemo), null)),
          msxChild(
            msx("input", msxProp("prop:value", inputValGetter, null), null),
            null
          )
        )
      )
    )
  );

  let root = ReactiveDomRoot.mount(tree, 0);
  if (assertEqual(root.activeEffectCount(), 5) != 0) return 1;
  if (assertTrue(root.pendingOpCount() > 0) != 0) return 2;

  let mountBytes = root.takePatches();
  let mountOps = collectOpsFromBytes(mountBytes);
  if (assertEqual(countOp(mountOps, OP_CREATE_ELEM), 5) != 0) return 3;
  if (assertEqual(countOp(mountOps, OP_CREATE_TEXT), 3) != 0) return 4;
  if (assertEqual(countOp(mountOps, OP_SET_ATTR), 1) != 0) return 5;
  if (assertEqual(countOp(mountOps, OP_SET_PROP), 1) != 0) return 6;
  if (assertEqual(root.pendingOpCount(), 0) != 0) return 7;

  // Updating titleSig emits EXACTLY 1 OP_SET_TEXT (zero OP_CREATE_ELEM).
  titleSig.set("World");
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 8;
  let titleOps = collectOpsFromBytes(root.takePatches());
  if (assertEqual(titleOps.len, 1 as isize) != 0) return 9;
  if (assertEqual(titleOps.get(0), OP_SET_TEXT) != 0) return 10;
  if (assertEqual(countOp(titleOps, OP_CREATE_ELEM), 0) != 0) return 11;

  // Updating countSig emits EXACTLY 1 OP_SET_TEXT.
  countSig.set(42);
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 12;
  let countOps = collectOpsFromBytes(root.takePatches());
  if (assertEqual(countOps.len, 1 as isize) != 0) return 13;
  if (assertEqual(countOps.get(0), OP_SET_TEXT) != 0) return 14;

  // Updating reactive prop:value emits EXACTLY 1 OP_SET_PROP.
  inputValSig.set("xyz");
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 15;
  let propOps = collectOpsFromBytes(root.takePatches());
  if (assertEqual(propOps.len, 1 as isize) != 0) return 16;
  if (assertEqual(propOps.get(0), OP_SET_PROP) != 0) return 17;
  if (assertEqual(countOp(propOps, OP_CREATE_ELEM), 0) != 0) return 18;

  // Updating reactive class attr emits EXACTLY 1 OP_SET_ATTR.
  clsSig.set("card active");
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 19;
  let attrOps = collectOpsFromBytes(root.takePatches());
  if (assertEqual(attrOps.len, 1 as isize) != 0) return 20;
  if (assertEqual(attrOps.get(0), OP_SET_ATTR) != 0) return 21;

  // batchSignals coalesces 2 signal writes feeding combinedMemo into 1 OP_SET_TEXT!
  batchSignals(() => {
    firstSig.set("X");
    secondSig.set("Y");
  });
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 22;
  let batchOps = collectOpsFromBytes(root.takePatches());
  if (assertEqual(batchOps.len, 1 as isize) != 0) return 23;
  if (assertEqual(batchOps.get(0), OP_SET_TEXT) != 0) return 24;

  // Dispose stops all further reactive patch emissions.
  root.dispose();
  if (assertEqual(root.activeEffectCount(), 0) != 0) return 25;
  titleSig.set("Ignored");
  countSig.set(999);
  inputValSig.set("ignored");
  clsSig.set("ignored");
  firstSig.set("Z");
  if (assertEqual(root.pendingOpCount(), 0) != 0) return 26;
  return 0;
}

export function test_reactive_dom_hydrate(): i32 {
  arenaInit(4);
  clearUiEvents();

  let statusSig: Signal<String> = createSignal<String>("ready");
  let badgeSig: Signal<String> = createSignal<String>("badge-ok");
  let clicked: i32 = 0;

  let badgeGetter: () => String = () => badgeSig.get();
  let tree = msx(
    "section",
    msxProp("class", badgeGetter, msxProp("onClick", () => {
      clicked += 1;
    }, null)),
    msxChild(
      msx("span", null, msxChild(msxSignalText(statusSig), null)),
      null
    )
  );

  let root = ReactiveDomRoot.hydrate(tree, 0);
  if (assertEqual(root.activeEffectCount(), 2) != 0) return 1;

  let hydBytes = root.takePatches();
  let hydOps = collectOpsFromBytes(hydBytes);
  if (assertEqual(countOp(hydOps, OP_HYDRATE_BIND), 2) != 0) return 2;
  if (assertEqual(countOp(hydOps, OP_BIND_EVENT), 1) != 0) return 3;
  if (assertEqual(countOp(hydOps, OP_CREATE_ELEM), 0) != 0) return 4;
  if (assertEqual(countOp(hydOps, OP_CREATE_TEXT), 0) != 0) return 5;

  // Subsequent signal updates emit O(1) patches directly without recreating SSR nodes.
  statusSig.set("running");
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 6;
  let textOps = collectOpsFromBytes(root.takePatches());
  if (assertEqual(textOps.get(0), OP_SET_TEXT) != 0) return 7;

  badgeSig.set("badge-busy");
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 8;
  let clsOps = collectOpsFromBytes(root.takePatches());
  if (assertEqual(clsOps.get(0), OP_SET_ATTR) != 0) return 9;

  root.dispose();
  statusSig.set("done");
  if (assertEqual(root.pendingOpCount(), 0) != 0) return 10;
  let _ = clicked;
  return 0;
}

export function test_msx_show_for_and_vector_child(): i32 {
  arenaInit(4);

  let shown = msxShow(() => true, () => msx("b", null, msxChild(msxText("yes"), null)));
  if (assertTrue(renderToString(shown) == "<b>yes</b>") != 0) return 1;

  let hidden = msxShow(() => false, () => msx("b", null, msxChild(msxText("no"), null)));
  if (assertEqual(hidden.kind as i32, VNodeKind.Fragment as i32) != 0) return 2;
  if (assertTrue(renderToString(hidden) == "") != 0) return 3;

  let items = new Vector<String>(4);
  items.push("alpha");
  items.push("beta");
  items.push("gamma");

  let listFrag = msxFor<String>(items, (item: String, idx: i32) => {
    return msx("li", msxProp("data-idx", idx, null), msxChild(item, null));
  });
  let ul = msx("ul", null, msxChild(listFrag, null));
  let ulHtml = renderToString(ul);
  if (assertTrue(ulHtml == "<ul><li data-idx=\"0\">alpha</li><li data-idx=\"1\">beta</li><li data-idx=\"2\">gamma</li></ul>") != 0) {
    return 4;
  }

  // msxChild(Vector<VNode>, next) wraps vector items in a Fragment.
  let vecNodes = new Vector<VNode>(4);
  vecNodes.push(msx("em", null, msxChild("one", null)));
  vecNodes.push(msx("em", null, msxChild("two", null)));
  let container = msx("div", null, msxChild(vecNodes, msxChild(msxText("!"), null)));
  if (assertTrue(renderToString(container) == "<div><em>one</em><em>two</em>!</div>") != 0) return 5;

  // msxChild(() => String, next) + msxMemoInt reactive update.
  let numSig: Signal<i32> = createSignal<i32>(3);
  let doubled: Computed<i32> = createMemo<i32>(() => numSig.get() * 2);
  let prefixGetter: () => String = () => "val=";
  let dynNode = msx(
    "p",
    null,
    msxChild(prefixGetter, msxChild(msxMemoInt(doubled), null))
  );
  if (assertTrue(renderToString(dynNode) == "<p>val=6</p>") != 0) return 6;

  let root = ReactiveDomRoot.mount(dynNode, 0);
  root.takePatches();
  numSig.set(10);
  if (assertEqual(root.pendingOpCount(), 1) != 0) return 7;
  let ops = collectOpsFromBytes(root.takePatches());
  if (assertEqual(ops.get(0), OP_SET_TEXT) != 0) return 8;
  root.dispose();
  return 0;
}

export function test_web_capabilities_bridge(): i32 {
  arenaInit(4);
  defaultWebHost().reset();

  // Storage set / get / overwrite / remove / clear
  if (assertTrue(webStorageGet("token") == null) != 0) return 1;
  webStorageSet("token", "abc123");
  let got1 = webStorageGet("token");
  if (got1 == null || assertTrue(got1 == "abc123") != 0) return 2;
  webStorageSet("token", "xyz789");
  let got2 = webStorageGet("token");
  if (got2 == null || assertTrue(got2 == "xyz789") != 0) return 3;
  webStorageRemove("token");
  if (assertTrue(webStorageGet("token") == null) != 0) return 4;
  webStorageSet("k1", "v1");
  webStorageSet("k2", "v2");
  webStorageClear();
  if (assertTrue(webStorageGet("k1") == null) != 0) return 5;
  if (assertTrue(webStorageGet("k2") == null) != 0) return 6;

  // Timers: webSetTimeout / webClearTimeout / webFlushTimers
  let ticks: i32 = 0;
  let t1 = webSetTimeout(100, () => {
    ticks += 1;
  });
  let t2 = webSetTimeout(200, () => {
    ticks += 10;
  });
  let t3 = webSetTimeout(150, () => {
    ticks += 100;
  });
  webClearTimeout(t3);
  if (assertEqual(webFlushTimers(50 as i64), 0) != 0) return 7;
  if (assertEqual(ticks, 0) != 0) return 8;
  if (assertEqual(webFlushTimers(100 as i64), 1) != 0) return 9;
  if (assertEqual(ticks, 1) != 0) return 10;
  if (assertEqual(webFlushTimers(250 as i64), 1) != 0) return 11;
  if (assertEqual(ticks, 11) != 0) return 12;
  let _ = t1;
  let _ = t2;

  // useTimeout auto-cancels when createRoot owner is disposed!
  let autoCanceledTicks: i32 = 0;
  createRoot<i32>((dispose: () => void) => {
    useTimeout(50, () => {
      autoCanceledTicks += 1;
    });
    dispose();
    return 0;
  });
  if (assertEqual(webFlushTimers(500 as i64), 0) != 0) return 13;
  if (assertEqual(autoCanceledTicks, 0) != 0) return 14;

  // webRegisterMockFetch + webFetchIntoResource (HTTP 200 success & HTTP 500 error)
  webRegisterMockFetch((method: String, url: String, _body: String) => {
    if (method == "GET" && url == "/api/count") {
      return WebFetchResponse {
        status: 200,
        ok: true,
        body: "42",
        error: "",
      };
    }
    return WebFetchResponse {
      status: 500,
      ok: false,
      body: "",
      error: "Internal Server Error",
    };
  });

  let okRes: Resource<i32> = createResource<i32>(0);
  webFetchIntoResource<i32>("GET", "/api/count", "", okRes, (body: String) => {
    if (body == "42") return 42;
    return -1;
  });
  if (assertTrue(okRes.isReady()) != 0) return 15;
  if (assertEqual(okRes.data(), 42) != 0) return 16;
  if (assertTrue(okRes.error() == "") != 0) return 17;

  let errRes: Resource<i32> = createResource<i32>(0);
  webFetchIntoResource<i32>("GET", "/api/boom", "", errRes, (_body: String) => {
    return 1;
  });
  if (assertTrue(errRes.isFailed()) != 0) return 18;
  if (assertEqual(errRes.status() as i32, ResourceStatus.Failed as i32) != 0) return 19;
  if (assertTrue(errRes.error() == "Internal Server Error") != 0) return 20;

  // Clipboard & blob download
  webClipboardWrite("copied-text");
  if (assertTrue(webClipboardLast() == "copied-text") != 0) return 21;

  webDownloadBlob("report.csv", "text/csv", "a,b\n1,2\n");
  if (assertTrue(webLastDownloadName() == "report.csv") != 0) return 22;

  defaultWebHost().reset();
  return 0;
}
