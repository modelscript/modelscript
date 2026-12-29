// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for `@modelscript/std/ui/store` and `@modelscript/std/ui/reconcile`.
import { Vector } from "@modelscript/std/coll/vector";
import { arenaInit } from "@modelscript/std/mem/arena";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { String } from "@modelscript/std/text/string";
import {
  DomPatchBuffer,
  KeyedItem,
  OP_APPEND_CHILD,
  OP_CREATE_ELEM,
  OP_CREATE_TEXT,
  OP_INSERT_BEFORE,
  OP_REMOVE_ATTR,
  OP_REMOVE_NODE,
  OP_SET_ATTR,
  OP_SET_TEXT,
  ReactiveSignal,
  ReactiveStore,
  VNodeKind,
  diffVNode,
  msx,
  msxChild,
  msxProp,
  msxText,
  reconcileKeyedList,
  renderToString,
  showWhen,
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
    if (op == OP_CREATE_ELEM || op == OP_CREATE_TEXT || op == OP_SET_TEXT) {
      pos += 4;
      let slen = readU32LE(bytes, pos);
      pos += 4 + (slen as isize);
    } else if (op == OP_SET_ATTR) {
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
    } else if (op == OP_REMOVE_NODE) {
      pos += 4;
    } else {
      break;
    }
  }
  return ops;
}

export function test_reactive_signal_i32_and_string(): i32 {
  arenaInit(4);
  let count = new ReactiveSignal<i32>(10);
  if (assertEqual(count.get(), 10) != 0) return 1;
  if (assertEqual(count.version(), 0) != 0) return 2;
  if (assertEqual(count.subscriberCount(), 0) != 0) return 3;

  let lastVal: i32 = -1;
  let calls: i32 = 0;
  let sub1 = count.subscribe((v: i32) => {
    lastVal = v;
    calls += 1;
  });

  let secondVal: i32 = -1;
  let sub2 = count.subscribe((v: i32) => {
    secondVal = v;
  });

  if (assertEqual(count.subscriberCount(), 2) != 0) return 4;

  count.set(42);
  if (assertEqual(count.get(), 42) != 0) return 5;
  if (assertEqual(count.version(), 1) != 0) return 6;
  if (assertEqual(lastVal, 42) != 0) return 7;
  if (assertEqual(secondVal, 42) != 0) return 8;
  if (assertEqual(calls, 1) != 0) return 9;

  count.unsubscribe(sub1);
  if (assertEqual(count.subscriberCount(), 1) != 0) return 10;

  count.set(99);
  if (assertEqual(lastVal, 42) != 0) return 11;
  if (assertEqual(calls, 1) != 0) return 12;
  if (assertEqual(secondVal, 99) != 0) return 13;
  if (assertEqual(count.version(), 2) != 0) return 14;

  count.unsubscribe(sub2);
  if (assertEqual(count.subscriberCount(), 0) != 0) return 15;

  // String signal
  let name = new ReactiveSignal<String>("alpha");
  if (assertTrue(name.get() == "alpha") != 0) return 16;
  let seenName: String = "";
  let nameCalls: i32 = 0;
  let nameSub = name.subscribe((s: String) => {
    seenName = s;
    nameCalls += 1;
  });
  name.set("beta");
  if (assertTrue(name.get() == "beta") != 0) return 17;
  if (assertTrue(seenName == "beta") != 0) return 18;
  if (assertEqual(nameCalls, 1) != 0) return 19;
  if (assertEqual(name.version(), 1) != 0) return 20;
  name.unsubscribe(nameSub);
  name.set("gamma");
  if (assertTrue(seenName == "beta") != 0) return 21;
  if (assertEqual(nameCalls, 1) != 0) return 22;
  return 0;
}

export function test_reactive_store_batch_coalescing(): i32 {
  arenaInit(4);
  let store = new ReactiveStore();
  let sig = new ReactiveSignal<i32>(0);
  sig.attachStore(store);

  let notifyCount: i32 = 0;
  let observed: i32 = -1;
  sig.subscribe((v: i32) => {
    notifyCount += 1;
    observed = v;
  });

  store.batch(() => {
    sig.set(1);
    sig.set(2);
    sig.set(3);
  });

  if (assertEqual(sig.get(), 3) != 0) return 1;
  if (assertEqual(sig.version(), 3) != 0) return 2;
  if (assertEqual(notifyCount, 1) != 0) return 3;
  if (assertEqual(observed, 3) != 0) return 4;

  // Nested beginBatch / endBatch coalesces until outermost exit.
  store.beginBatch();
  sig.set(10);
  store.beginBatch();
  sig.set(20);
  store.endBatch();
  if (assertEqual(notifyCount, 1) != 0) return 5;
  sig.set(30);
  store.endBatch();

  if (assertEqual(sig.get(), 30) != 0) return 6;
  if (assertEqual(sig.version(), 6) != 0) return 7;
  if (assertEqual(notifyCount, 2) != 0) return 8;
  if (assertEqual(observed, 30) != 0) return 9;
  return 0;
}

export function test_diff_vnode_identical_and_minimal(): i32 {
  arenaInit(4);
  let treeA = msx(
    "div",
    msxProp("id", "box", msxProp("class", "card", null)),
    msxChild(
      msx("span", null, msxChild(msxText("hello"), null)),
      null
    )
  );
  let treeB = msx(
    "div",
    msxProp("id", "box", msxProp("class", "card", null)),
    msxChild(
      msx("span", null, msxChild(msxText("hello"), null)),
      null
    )
  );

  let samePatch = new DomPatchBuffer(64);
  let sameNext = diffVNode(treeA, treeB, 1, samePatch);
  if (assertEqual(samePatch.opCount, 0) != 0) return 1;
  if (assertEqual(sameNext, 4) != 0) return 2;

  // Minimal text diff only emits OP_SET_TEXT.
  let treeTextChanged = msx(
    "div",
    msxProp("id", "box", msxProp("class", "card", null)),
    msxChild(
      msx("span", null, msxChild(msxText("world"), null)),
      null
    )
  );
  let textPatch = new DomPatchBuffer(64);
  diffVNode(treeA, treeTextChanged, 1, textPatch);
  if (assertEqual(textPatch.opCount, 1) != 0) return 3;
  let textOps = collectOps(textPatch);
  if (assertEqual(textOps.get(0), OP_SET_TEXT) != 0) return 4;

  // Attribute diff: remove "class", update "id", add "data-ok".
  let treeAttrChanged = msx(
    "div",
    msxProp("id", "box2", msxProp("data-ok", "1", null)),
    msxChild(
      msx("span", null, msxChild(msxText("hello"), null)),
      null
    )
  );
  let attrPatch = new DomPatchBuffer(64);
  diffVNode(treeA, treeAttrChanged, 1, attrPatch);
  // 1 removeAttr("class") + 2 setAttr("id", "data-ok") = 3 ops
  if (assertEqual(attrPatch.opCount, 3) != 0) return 5;
  let attrOps = collectOps(attrPatch);
  if (assertEqual(attrOps.get(0), OP_REMOVE_ATTR) != 0) return 6;
  if (assertEqual(attrOps.get(1), OP_SET_ATTR) != 0) return 7;
  if (assertEqual(attrOps.get(2), OP_SET_ATTR) != 0) return 8;

  // Append extra child with fresh ID > nodeId.
  let treeExtraChild = msx(
    "div",
    msxProp("id", "box", msxProp("class", "card", null)),
    msxChild(
      msx("span", null, msxChild(msxText("hello"), null)),
      msxChild(msxText("tail"), null)
    )
  );
  let appendPatch = new DomPatchBuffer(64);
  let appendNext = diffVNode(treeA, treeExtraChild, 1, appendPatch);
  if (assertEqual(appendPatch.opCount, 2) != 0) return 9;
  if (assertEqual(appendNext, 5) != 0) return 10;
  let appendOps = collectOps(appendPatch);
  if (assertEqual(appendOps.get(0), OP_CREATE_TEXT) != 0) return 11;
  if (assertEqual(appendOps.get(1), OP_APPEND_CHILD) != 0) return 12;

  // Remove extra old child.
  let removeChildPatch = new DomPatchBuffer(64);
  diffVNode(treeExtraChild, treeA, 1, removeChildPatch);
  if (assertEqual(removeChildPatch.opCount, 1) != 0) return 13;
  let remOps = collectOps(removeChildPatch);
  if (assertEqual(remOps.get(0), OP_REMOVE_NODE) != 0) return 14;

  // Replace node on tag mismatch: <h1>"a"</h1> -> <p>"b"</p>
  let oldTag = msx("h1", null, msxChild(msxText("a"), null));
  let newTag = msx("p", null, msxChild(msxText("b"), null));
  let repPatch = new DomPatchBuffer(64);
  let repNext = diffVNode(oldTag, newTag, 1, repPatch);
  // removeNode(1), createElem(3,"p"), appendChild(0,3), createText(4,"b"), appendChild(3,4)
  if (assertEqual(repPatch.opCount, 5) != 0) return 15;
  if (assertEqual(repNext, 5) != 0) return 16;
  let repOps = collectOps(repPatch);
  if (assertEqual(repOps.get(0), OP_REMOVE_NODE) != 0) return 17;
  if (assertEqual(repOps.get(1), OP_CREATE_ELEM) != 0) return 18;
  return 0;
}

export function test_reconcile_keyed_list(): i32 {
  arenaInit(4);
  let oldList = new Vector<KeyedItem>(4);
  oldList.push(KeyedItem { key: "a", node: msx("li", null, msxChild(msxText("A"), null)) });
  oldList.push(KeyedItem { key: "b", node: msx("li", null, msxChild(msxText("B"), null)) });
  oldList.push(KeyedItem { key: "c", node: msx("li", null, msxChild(msxText("C"), null)) });

  // Identical keyed list emits 0 ops.
  let sameList = new Vector<KeyedItem>(4);
  sameList.push(KeyedItem { key: "a", node: msx("li", null, msxChild(msxText("A"), null)) });
  sameList.push(KeyedItem { key: "b", node: msx("li", null, msxChild(msxText("B"), null)) });
  sameList.push(KeyedItem { key: "c", node: msx("li", null, msxChild(msxText("C"), null)) });

  let samePatch = new DomPatchBuffer(64);
  let sameNext = reconcileKeyedList(oldList, sameList, 0, samePatch);
  if (assertEqual(samePatch.opCount, 0) != 0) return 1;
  if (assertEqual(sameNext, 7) != 0) return 2;

  // Delete "b", update "a" text to "A2", reorder "c" before "a", insert "d".
  let newList = new Vector<KeyedItem>(4);
  newList.push(KeyedItem { key: "c", node: msx("li", null, msxChild(msxText("C"), null)) });
  newList.push(KeyedItem { key: "a", node: msx("li", null, msxChild(msxText("A2"), null)) });
  newList.push(KeyedItem { key: "d", node: msx("li", null, msxChild(msxText("D"), null)) });

  let patch = new DomPatchBuffer(128);
  let nextId = reconcileKeyedList(oldList, newList, 0, patch);
  // 1 removeNode("b") + 1 setText("A2") + 4 mount("d": elem, append, text, append) + 1 insertBefore(move "c" before "a") = 7 ops
  if (assertEqual(patch.opCount, 7) != 0) return 3;
  if (assertEqual(nextId, 9) != 0) return 4;
  let ops = collectOps(patch);
  if (assertEqual(ops.get(0), OP_REMOVE_NODE) != 0) return 5;
  if (assertEqual(ops.get(1), OP_SET_TEXT) != 0) return 6;
  if (assertEqual(ops.get(2), OP_CREATE_ELEM) != 0) return 7;
  if (assertEqual(ops.get(6), OP_INSERT_BEFORE) != 0) return 8;
  return 0;
}

export function test_show_when(): i32 {
  arenaInit(4);
  let rendered = false;
  let hidden = showWhen(false, () => {
    rendered = true;
    return msx("p", null, msxChild(msxText("secret"), null));
  });
  if (assertFalse(rendered) != 0) return 1;
  if (assertTrue(hidden.kind == VNodeKind.Fragment) != 0) return 2;
  if (assertTrue(renderToString(hidden) == "") != 0) return 3;

  let shown = showWhen(true, () => {
    rendered = true;
    return msx("p", null, msxChild(msxText("visible"), null));
  });
  if (assertTrue(rendered) != 0) return 4;
  if (assertTrue(shown.kind == VNodeKind.Element) != 0) return 5;
  if (assertTrue(renderToString(shown) == "<p>visible</p>") != 0) return 6;
  return 0;
}
