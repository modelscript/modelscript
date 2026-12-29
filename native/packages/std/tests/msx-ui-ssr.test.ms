// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end tests for `.msx` JSX lowering, `@modelscript/std/ui` VNodes, SSR HTML rendering, and DOM patch encoding.
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import {
  DomPatchBuffer,
  MsxChild,
  MsxProp,
  OP_APPEND_CHILD,
  OP_BIND_EVENT,
  OP_CREATE_ELEM,
  OP_CREATE_TEXT,
  OP_REMOVE_ATTR,
  OP_REMOVE_NODE,
  OP_SET_ATTR,
  OP_SET_TEXT,
  VNode,
  VNodeKind,
  encodeVNodeMount,
  escapeHtml,
  isVoidTag,
  msx,
  msxChild,
  msxFragment,
  msxProp,
  msxText,
  renderToString,
} from "../src/ui/index";

function unwrapOr(opt: String?, fallback: String): String {
  return opt if opt != null else fallback;
}

function Badge(props: MsxProp?, children: MsxChild?): VNode {
  let wrapper = msx("span", props, children);
  let label = unwrapOr(wrapper.getProp("label"), "default");
  let badgeProps = msxProp("class", "badge", null);
  let badgeChildren = msxChild(msxText(label), children);
  return msx("span", badgeProps, badgeChildren);
}

export function test_msx_rtl_card_and_ssr(): i32 {
  arenaInit(4);
  let card = (
    <div dir="rtl" class="card">
      <h1>"Title & <Sub>"</h1>
      <Badge label="New" />
      <br />
      <input disabled />
    </div>
  );
  if (assertTrue(card.kind == VNodeKind.Element) != 0) return 1;
  if (assertTrue(card.tag == "div") != 0) return 2;
  let dir = unwrapOr(card.getProp("dir"), "");
  if (assertTrue(dir == "rtl") != 0) return 3;
  let cls = unwrapOr(card.getProp("class"), "");
  if (assertTrue(cls == "card") != 0) return 4;
  if (assertTrue(card.getProp("missing") == null) != 0) return 5;

  let html = renderToString(card);
  let expected = "<div dir=\"rtl\" class=\"card\"><h1>Title &amp; &lt;Sub&gt;</h1><span class=\"badge\">New</span><br><input disabled></div>";
  if (assertTrue(html == expected) != 0) return 6;
  return 0;
}

export function test_msx_fragment_and_escaping(): i32 {
  arenaInit(4);
  let escaped = escapeHtml("<a href=\"x\">'&'</a>");
  if (assertTrue(escaped == "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;") != 0) return 1;

  if (assertTrue(isVoidTag("br")) != 0) return 2;
  if (assertTrue(isVoidTag("hr")) != 0) return 3;
  if (assertTrue(isVoidTag("img")) != 0) return 4;
  if (assertTrue(isVoidTag("input")) != 0) return 5;
  if (assertTrue(isVoidTag("meta")) != 0) return 6;
  if (assertTrue(isVoidTag("link")) != 0) return 7;
  if (assertFalse(isVoidTag("div")) != 0) return 8;
  if (assertFalse(isVoidTag("span")) != 0) return 9;

  let frag = (
    <>
      <p>"one"</p>
      <p>"two"</p>
    </>
  );
  if (assertTrue(frag.kind == VNodeKind.Fragment) != 0) return 10;
  let fragHtml = renderToString(frag);
  if (assertTrue(fragHtml == "<p>one</p><p>two</p>") != 0) return 11;
  return 0;
}

export function test_msx_dom_patch_encode(): i32 {
  arenaInit(4);
  let tree = (
    <div id="root">
      <span>"hi"</span>
    </div>
  );
  let patch = encodeVNodeMount(tree, 0);
  // Ops:
  // 1: CREATE_ELEM(1, "div")
  // 2: SET_ATTR(1, "id", "root")
  // 3: APPEND_CHILD(0, 1)
  // 4: CREATE_ELEM(2, "span")
  // 5: APPEND_CHILD(1, 2)
  // 6: CREATE_TEXT(3, "hi")
  // 7: APPEND_CHILD(2, 3)
  if (assertEqual(patch.opCount, 7) != 0) return 1;
  let bytes = patch.toBytes();
  if (assertTrue(bytes.len > 0) != 0) return 2;
  unsafe {
    if (assertEqual(bytes.data[0] as i32, OP_CREATE_ELEM) != 0) return 3;
  }

  let extra = new DomPatchBuffer(64);
  extra.setText(3, "bye");
  extra.removeAttr(1, "id");
  extra.bindEvent(1, "click", 42);
  extra.removeNode(2);
  if (assertEqual(extra.opCount, 4) != 0) return 4;
  if (assertEqual(OP_CREATE_TEXT, 2) != 0) return 5;
  if (assertEqual(OP_SET_ATTR, 3) != 0) return 6;
  if (assertEqual(OP_REMOVE_ATTR, 4) != 0) return 7;
  if (assertEqual(OP_APPEND_CHILD, 5) != 0) return 8;
  if (assertEqual(OP_SET_TEXT, 6) != 0) return 9;
  if (assertEqual(OP_REMOVE_NODE, 7) != 0) return 10;
  if (assertEqual(OP_BIND_EVENT, 8) != 0) return 11;
  return 0;
}
