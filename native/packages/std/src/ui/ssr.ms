// SPDX-License-Identifier: AGPL-3.0-or-later
// Server-side HTML string renderer for VNode trees (`@modelscript/std/ui/ssr`).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MsxChild, MsxProp, VNode, VNodeKind } from "./vnode";

function writeEscapedHtml(out: ByteBuffer, s: String): void {
  unsafe {
    for (let i: isize = 0; i < s.len; i += 1) {
      let c = s.data[i] as i32;
      if (c == 38) {
        out.writeString("&amp;" as u8*);
      } else if (c == 60) {
        out.writeString("&lt;" as u8*);
      } else if (c == 62) {
        out.writeString("&gt;" as u8*);
      } else if (c == 34) {
        out.writeString("&quot;" as u8*);
      } else if (c == 39) {
        out.writeString("&#39;" as u8*);
      } else {
        out.writeByte(c);
      }
    }
  }
}

export function escapeHtml(s: String): String {
  let out = new ByteBuffer(s.len + 16);
  writeEscapedHtml(out, s);
  return out.toView();
}

export function isVoidTag(tag: String): bool {
  return (
    tag == "br" ||
    tag == "hr" ||
    tag == "img" ||
    tag == "input" ||
    tag == "meta" ||
    tag == "link"
  );
}

function renderProps(out: ByteBuffer, props: MsxProp?): void {
  let cur = props;
  while (cur != null) {
    if (cur.handlerId > 0) {
      cur = cur.next;
      continue;
    }
    let k = cur.key;
    let v = cur.value;
    if (v == "true") {
      // Render `dir="rtl"` / `dir="ltr"` normally; treat standalone boolean attributes (`v == "true"`) as valueless HTML flags.
      out.writeByte(32);
      out.writeView(k);
    } else if (v == "false") {
      // Omit false boolean attributes.
    } else {
      out.writeByte(32);
      out.writeView(k);
      out.writeByte(61);
      out.writeByte(34);
      writeEscapedHtml(out, v);
      out.writeByte(34);
    }
    cur = cur.next;
  }
}

function renderNodeInto(out: ByteBuffer, node: VNode): void {
  if (node.kind == VNodeKind.Text) {
    writeEscapedHtml(out, node.text);
    return;
  }
  if (node.kind == VNodeKind.Fragment) {
    let ch: MsxChild? = node.children;
    while (ch != null) {
      renderNodeInto(out, ch.node);
      ch = ch.next;
    }
    return;
  }
  out.writeByte(60);
  out.writeView(node.tag);
  renderProps(out, node.props);
  if (isVoidTag(node.tag)) {
    out.writeByte(62);
    return;
  }
  out.writeByte(62);
  let ch: MsxChild? = node.children;
  while (ch != null) {
    renderNodeInto(out, ch.node);
    ch = ch.next;
  }
  out.writeString("</" as u8*);
  out.writeView(node.tag);
  out.writeByte(62);
}

export function renderToString(node: VNode): String {
  let out = new ByteBuffer(256);
  renderNodeInto(out, node);
  return out.toView();
}

function renderNodeHydratableInto(out: ByteBuffer, node: VNode, nextId: i32): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = nextId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = renderNodeHydratableInto(out, ch.node, curId);
      ch = ch.next;
    }
    return curId;
  }
  let myId = nextId;
  let curId = nextId + 1;
  if (node.kind == VNodeKind.Text) {
    writeEscapedHtml(out, node.text);
    return curId;
  }
  out.writeByte(60);
  out.writeView(node.tag);
  out.writeString(" data-ms-id=\"" as u8*);
  out.writeDecimalI32(myId);
  out.writeByte(34);
  renderProps(out, node.props);
  if (isVoidTag(node.tag)) {
    out.writeByte(62);
    return curId;
  }
  out.writeByte(62);
  let ch: MsxChild? = node.children;
  while (ch != null) {
    curId = renderNodeHydratableInto(out, ch.node, curId);
    ch = ch.next;
  }
  out.writeString("</" as u8*);
  out.writeView(node.tag);
  out.writeByte(62);
  return curId;
}

export function renderToStringHydratable(node: VNode): String {
  let out = new ByteBuffer(256);
  renderNodeHydratableInto(out, node, 1);
  return out.toView();
}
