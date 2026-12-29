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

// Typed `.msx` JSX runtime helpers (`lowerMsxElemCst` emits `NodeKind.Null`
// as the empty sentinel for `propsList` and `childrenList`).
export function msxProp(key: String, val: String, next: MsxProp?): MsxProp {
  return new MsxProp(key, val, next);
}

export function msxChild(node: VNode, next: MsxChild?): MsxChild {
  return new MsxChild(node, next);
}

export function msxText(text: String): VNode {
  return new VNode(VNodeKind.Text, "", null, null, text);
}

export function msxFragment(children: MsxChild?): VNode {
  return new VNode(VNodeKind.Fragment, "", null, children, "");
}

export function msx(tag: String, props: MsxProp?, children: MsxChild?): VNode {
  return new VNode(VNodeKind.Element, tag, props, children, "");
}
