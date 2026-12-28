// SPDX-License-Identifier: AGPL-3.0-or-later
// Virtual DOM node representation and `.msx` JSX lowering runtime helpers.
import { String } from "@modelscript/std/text/string";

export enum VNodeKind {
  Element = 0,
  Text = 1,
  Fragment = 2,
}

export class MsxProp {
  key: String;
  value: String;
  next: MsxProp?;

  constructor(key: String, value: String, next: MsxProp?) {
    this.key = key;
    this.value = value;
    this.next = next;
  }
}

export class MsxChild {
  node: VNode;
  next: MsxChild?;

  constructor(node: VNode, next: MsxChild?) {
    this.node = node;
    this.next = next;
  }
}

export class VNode {
  kind: VNodeKind;
  tag: String;
  props: MsxProp?;
  children: MsxChild?;
  text: String;

  constructor(
    kind: VNodeKind,
    tag: String,
    props: MsxProp?,
    children: MsxChild?,
    text: String
  ) {
    this.kind = kind;
    this.tag = tag;
    this.props = props;
    this.children = children;
    this.text = text;
  }

  getProp(name: String): String? {
    let cur = this.props;
    while (cur != null) {
      if (cur.key == name) {
        return cur.value;
      }
      cur = cur.next;
    }
    return null;
  }
}

// Note: `lowerMsxElemCst` in `syntax/queries.ms` emits integer `0` as the empty
// list sentinel for `propsList` and `childrenList`. Using `usize` handles keeps
// `.msx` lowering non-overloaded (so `ptr<u8>` string literals coerce to `String`)
// and accepts `0` directly in both runtime helpers and PascalCase components.
// If `queries.ms` is updated to emit `NodeKind.Null`, these parameters can be
// tightened to `MsxProp?` / `MsxChild?`.
function propFromHandle(h: usize): MsxProp? {
  if (h == 0) return null;
  unsafe {
    return h as MsxProp?;
  }
}

function childFromHandle(h: usize): MsxChild? {
  if (h == 0) return null;
  unsafe {
    return h as MsxChild?;
  }
}

export function msxProp(key: String, val: String, next: usize): usize {
  let node = new MsxProp(key, val, propFromHandle(next));
  unsafe {
    return node as usize;
  }
}

export function msxChild(node: VNode, next: usize): usize {
  let item = new MsxChild(node, childFromHandle(next));
  unsafe {
    return item as usize;
  }
}

export function msxText(text: String): VNode {
  return new VNode(VNodeKind.Text, "", null, null, text);
}

export function msxFragment(children: usize): VNode {
  return new VNode(VNodeKind.Fragment, "", null, childFromHandle(children), "");
}

export function msx(tag: String, props: usize, children: usize): VNode {
  return new VNode(
    VNodeKind.Element,
    tag,
    propFromHandle(props),
    childFromHandle(children),
    ""
  );
}
