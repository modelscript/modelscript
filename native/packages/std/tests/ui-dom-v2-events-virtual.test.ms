// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for reactive HTML element overloads, UiEventRegistry, DOM Bridge v2 opcodes,
// LIS keyed reconciliation, portals, and integer-only virtual lists.
import { Vector } from "@modelscript/std/coll/vector";
import { arenaInit } from "@modelscript/std/mem/arena";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { String } from "@modelscript/std/text/string";
import {
  DomPatchBuffer,
  KeyedItem,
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
  VNodeKind,
  activeUiEventCount,
  clearUiEvents,
  computeVirtualRange,
  diffVNode,
  dispatchUiEvent,
  encodeVNodeHydrate,
  encodeVNodeMount,
  msx,
  msxChild,
  msxPortal,
  msxProp,
  msxText,
  reconcileKeyedList,
  registerUiAction,
  registerUiInput,
  renderToString,
  renderVirtualContainer,
  unregisterUiEvent,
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

function collectOps(patch: DomPatchBuffer): Vector<i32> {
  let ops = new Vector<i32>(16);
  let bytes = patch.toBytes();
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

export function test_msx_child_and_prop_overloads(): i32 {
  arenaInit(4);
  clearUiEvents();

  let n64: i64 = 9876543210 as i64;
  let node = msx(
    "div",
    msxProp(
      "data-count",
      42,
      msxProp(
        "data-big",
        n64,
        msxProp(
          "disabled",
          true,
          msxProp(
            "prop:value",
            "hello",
            msxProp("checked", false, null)
          )
        )
      )
    ),
    msxChild(
      "label:",
      msxChild(
        123,
        msxChild(
          ":",
          msxChild(
            n64,
            msxChild(false, msxChild(true, null))
          )
        )
      )
    )
  );

  // Verify prop metadata (`prop:` prefix stripped & isProp=true; `checked` sets isProp=true).
  let p0 = node.props;
  if (p0 == null) return 1;
  if (assertTrue(p0.key == "data-count") != 0) return 2;
  if (assertTrue(p0.value == "42") != 0) return 3;
  if (assertFalse(p0.isProp) != 0) return 4;

  let p1 = p0.next;
  if (p1 == null) return 5;
  if (assertTrue(p1.key == "data-big") != 0) return 6;
  if (assertTrue(p1.value == "9876543210") != 0) return 7;

  let p2 = p1.next;
  if (p2 == null) return 8;
  if (assertTrue(p2.key == "disabled") != 0) return 9;
  if (assertTrue(p2.value == "true") != 0) return 10;
  if (assertFalse(p2.isProp) != 0) return 11;

  let p3 = p2.next;
  if (p3 == null) return 12;
  if (assertTrue(p3.key == "value") != 0) return 13;
  if (assertTrue(p3.value == "hello") != 0) return 14;
  if (assertTrue(p3.isProp) != 0) return 15;

  let p4 = p3.next;
  if (p4 == null) return 16;
  if (assertTrue(p4.key == "checked") != 0) return 17;
  if (assertTrue(p4.value == "false") != 0) return 18;
  if (assertTrue(p4.isProp) != 0) return 19;

  // Verify rendered HTML text children (bool children render nothing).
  let html = renderToString(node);
  if (assertTrue(html.contains("label:123:9876543210")) != 0) return 20;

  // Verify encoding emits OP_SET_PROP for `value` and `checked`, OP_SET_ATTR for others.
  let patch = encodeVNodeMount(node, 0);
  let ops = collectOps(patch);
  if (assertEqual(countOp(ops, OP_SET_ATTR), 3) != 0) return 21;
  if (assertEqual(countOp(ops, OP_SET_PROP), 2) != 0) return 22;
  return 0;
}

export function test_ui_event_registry_and_handler_props(): i32 {
  arenaInit(4);
  clearUiEvents();
  if (assertEqual(activeUiEventCount(), 0) != 0) return 1;

  let clicks: i32 = 0;
  let lastText: String = "";

  let actionId = registerUiAction(() => {
    clicks += 1;
  });
  let inputId = registerUiInput((val: String) => {
    lastText = val;
  });

  if (assertEqual(activeUiEventCount(), 2) != 0) return 2;
  if (assertTrue(dispatchUiEvent(actionId, "")) != 0) return 3;
  if (assertEqual(clicks, 1) != 0) return 4;
  if (assertTrue(dispatchUiEvent(inputId, "مرحبا")) != 0) return 5;
  if (assertTrue(lastText == "مرحبا") != 0) return 6;
  if (assertFalse(dispatchUiEvent(9999, "none")) != 0) return 7;

  unregisterUiEvent(actionId);
  if (assertEqual(activeUiEventCount(), 1) != 0) return 8;
  if (assertFalse(dispatchUiEvent(actionId, "")) != 0) return 9;
  if (assertEqual(clicks, 1) != 0) return 10;

  // Event handler overloads on msxProp normalize onClick -> click, onInput -> input.
  let btnClicks: i32 = 0;
  let typedVal: String = "";
  let btn = msx(
    "button",
    msxProp("onClick", () => {
      btnClicks += 1;
    }, msxProp("onInput", (s: String) => {
      typedVal = s;
    }, null)),
    msxChild("Save", null)
  );

  let clickProp = btn.props;
  if (clickProp == null) return 11;
  if (assertTrue(clickProp.key == "click") != 0) return 12;
  if (assertTrue(clickProp.handlerId > 0) != 0) return 13;
  if (assertTrue(dispatchUiEvent(clickProp.handlerId, "")) != 0) return 14;
  if (assertEqual(btnClicks, 1) != 0) return 15;

  let inpProp = clickProp.next;
  if (inpProp == null) return 16;
  if (assertTrue(inpProp.key == "input") != 0) return 17;
  if (assertTrue(inpProp.handlerId > 0) != 0) return 18;
  if (assertTrue(dispatchUiEvent(inpProp.handlerId, "hello")) != 0) return 19;
  if (assertTrue(typedVal == "hello") != 0) return 20;

  let patch = encodeVNodeMount(btn, 0);
  let ops = collectOps(patch);
  if (assertEqual(countOp(ops, OP_BIND_EVENT), 2) != 0) return 21;

  // Handler change during diff emits a single OP_BIND_EVENT.
  let btn2 = msx(
    "button",
    msxProp("onClick", () => {
      btnClicks += 10;
    }, msxProp("onInput", (s: String) => {
      typedVal = s;
    }, null)),
    msxChild("Save", null)
  );
  let diffPatch = new DomPatchBuffer(64);
  diffVNode(btn, btn2, 1, diffPatch);
  let diffOps = collectOps(diffPatch);
  if (assertEqual(countOp(diffOps, OP_BIND_EVENT), 2) != 0) return 22;

  clearUiEvents();
  if (assertEqual(activeUiEventCount(), 0) != 0) return 23;
  return 0;
}

export function test_portal_mount_and_hydrate(): i32 {
  arenaInit(4);
  clearUiEvents();

  let portal = msxPortal(
    "#modal-root",
    msxChild(
      msx("div", msxProp("class", "modal", null), msxChild(msxText("Dialog"), null)),
      null
    )
  );
  if (assertTrue(portal.kind == VNodeKind.Portal) != 0) return 1;
  if (assertTrue(portal.tag == "#modal-root") != 0) return 2;

  let mountPatch = encodeVNodeMount(portal, 0);
  let mountOps = collectOps(mountPatch);
  if (assertEqual(mountOps.get(0), OP_MOUNT_PORTAL) != 0) return 3;
  if (assertEqual(countOp(mountOps, OP_MOUNT_PORTAL), 1) != 0) return 4;
  if (assertEqual(countOp(mountOps, OP_CREATE_ELEM), 1) != 0) return 5;
  if (assertEqual(countOp(mountOps, OP_CREATE_TEXT), 1) != 0) return 6;

  let hydPatch = encodeVNodeHydrate(portal, 0);
  let hydOps = collectOps(hydPatch);
  if (assertEqual(hydOps.get(0), OP_MOUNT_PORTAL) != 0) return 7;
  if (assertEqual(hydOps.get(1), OP_HYDRATE_BIND) != 0) return 8;
  if (assertEqual(hydPatch.opCount, 2) != 0) return 9;
  return 0;
}

export function test_lis_keyed_reconcile_prepend_and_reorder(): i32 {
  arenaInit(4);

  // Prepending 1 item to a 5-row list must emit 1 OP_INSERT_BEFORE and 0 moves for existing 5 rows.
  let old5 = new Vector<KeyedItem>(8);
  old5.push(KeyedItem { key: "k1", node: msx("li", null, msxChild(msxText("1"), null)) });
  old5.push(KeyedItem { key: "k2", node: msx("li", null, msxChild(msxText("2"), null)) });
  old5.push(KeyedItem { key: "k3", node: msx("li", null, msxChild(msxText("3"), null)) });
  old5.push(KeyedItem { key: "k4", node: msx("li", null, msxChild(msxText("4"), null)) });
  old5.push(KeyedItem { key: "k5", node: msx("li", null, msxChild(msxText("5"), null)) });

  let new6 = new Vector<KeyedItem>(8);
  new6.push(KeyedItem { key: "k0", node: msx("li", null, msxChild(msxText("0"), null)) });
  new6.push(KeyedItem { key: "k1", node: msx("li", null, msxChild(msxText("1"), null)) });
  new6.push(KeyedItem { key: "k2", node: msx("li", null, msxChild(msxText("2"), null)) });
  new6.push(KeyedItem { key: "k3", node: msx("li", null, msxChild(msxText("3"), null)) });
  new6.push(KeyedItem { key: "k4", node: msx("li", null, msxChild(msxText("4"), null)) });
  new6.push(KeyedItem { key: "k5", node: msx("li", null, msxChild(msxText("5"), null)) });

  let prependPatch = new DomPatchBuffer(128);
  let nextId = reconcileKeyedList(old5, new6, 0, prependPatch);
  let prependOps = collectOps(prependPatch);
  if (assertEqual(nextId, 13) != 0) return 1;
  // Mount k0: createElem(11,"li"), insertBefore(0,11,1), createText(12,"0"), appendChild(11,12) = 4 ops.
  if (assertEqual(prependPatch.opCount, 4) != 0) return 2;
  if (assertEqual(countOp(prependOps, OP_INSERT_BEFORE), 1) != 0) return 3;
  if (assertEqual(countOp(prependOps, OP_REMOVE_NODE), 0) != 0) return 4;
  // Only 1 appendChild (attaching text node 12 inside new li 11) — zero moves of existing 5 items.
  if (assertEqual(countOp(prependOps, OP_APPEND_CHILD), 1) != 0) return 5;

  // Middle reorder: [k1, k2, k3, k4, k5] -> [k1, k4, k2, k3, k5].
  // LIS is [k1, k2, k3, k5] (length 4); only k4 needs 1 OP_INSERT_BEFORE!
  let midNew = new Vector<KeyedItem>(8);
  midNew.push(KeyedItem { key: "k1", node: msx("li", null, msxChild(msxText("1"), null)) });
  midNew.push(KeyedItem { key: "k4", node: msx("li", null, msxChild(msxText("4"), null)) });
  midNew.push(KeyedItem { key: "k2", node: msx("li", null, msxChild(msxText("2"), null)) });
  midNew.push(KeyedItem { key: "k3", node: msx("li", null, msxChild(msxText("3"), null)) });
  midNew.push(KeyedItem { key: "k5", node: msx("li", null, msxChild(msxText("5"), null)) });

  let midPatch = new DomPatchBuffer(128);
  reconcileKeyedList(old5, midNew, 0, midPatch);
  let midOps = collectOps(midPatch);
  if (assertEqual(midPatch.opCount, 1) != 0) return 6;
  if (assertEqual(midOps.get(0), OP_INSERT_BEFORE) != 0) return 7;
  return 0;
}

export function test_virtual_list_50k_rows(): i32 {
  arenaInit(4);

  let empty = computeVirtualRange(0, 32, 640, 0, 4);
  if (assertEqual(empty.startIndex, 0) != 0) return 1;
  if (assertEqual(empty.endIndex, 0) != 0) return 2;
  if (assertEqual(empty.totalHeightPx, 0) != 0) return 3;
  if (assertEqual(empty.visibleCount, 0) != 0) return 4;

  // Negative scrollTop clamps cleanly to 0.
  let top = computeVirtualRange(50000, 32, 640, -250, 4);
  if (assertEqual(top.startIndex, 0) != 0) return 5;
  if (assertEqual(top.endIndex, 24) != 0) return 6;
  if (assertEqual(top.offsetTopPx, 0) != 0) return 7;
  if (assertEqual(top.totalHeightPx, 1600000) != 0) return 8;
  if (assertEqual(top.visibleCount, 24) != 0) return 9;

  // Mid-scroll at 16000px (row 500) with overscan 5.
  let mid = computeVirtualRange(50000, 32, 640, 16000, 5);
  if (assertEqual(mid.startIndex, 495) != 0) return 10;
  if (assertEqual(mid.endIndex, 525) != 0) return 11;
  if (assertEqual(mid.offsetTopPx, 15840) != 0) return 12;
  if (assertEqual(mid.totalHeightPx, 1600000) != 0) return 13;
  if (assertEqual(mid.visibleCount, 30) != 0) return 14;

  // Overscrolled past bottom clamps cleanly to end of list.
  let bot = computeVirtualRange(50000, 32, 640, 9999999, 5);
  if (assertEqual(bot.endIndex, 50000) != 0) return 15;
  if (assertEqual(bot.startIndex, 49975) != 0) return 16;
  if (assertEqual(bot.visibleCount, 25) != 0) return 17;

  let container = renderVirtualContainer(
    mid,
    msxChild(msx("div", null, msxChild("row", null)), null)
  );
  let html = renderToString(container);
  if (assertTrue(html.contains("height:1600000px;")) != 0) return 18;
  if (assertTrue(html.contains("top:15840px;")) != 0) return 19;
  if (assertTrue(html.contains("<div>row</div>")) != 0) return 20;
  return 0;
}
