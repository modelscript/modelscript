// SPDX-License-Identifier: AGPL-3.0-or-later
// Compact binary DOM patch opcode encoder for WASM/client hydration (`@modelscript/std/ui/dom-patch`).
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MsxChild, MsxProp, VNode, VNodeKind } from "./vnode";

export const OP_CREATE_ELEM: i32 = 1;
export const OP_CREATE_TEXT: i32 = 2;
export const OP_SET_ATTR: i32 = 3;
export const OP_REMOVE_ATTR: i32 = 4;
export const OP_APPEND_CHILD: i32 = 5;
export const OP_SET_TEXT: i32 = 6;
export const OP_REMOVE_NODE: i32 = 7;
export const OP_BIND_EVENT: i32 = 8;
export const OP_HYDRATE_BIND: i32 = 9;

export class DomPatchBuffer {
  buf: ByteBuffer;
  opCount: i32;

  constructor(initialCap: isize) {
    let cap: isize = initialCap if initialCap > 0 else 256;
    this.buf = new ByteBuffer(cap);
    this.opCount = 0;
  }

  private writeStr(s: String): void {
    this.buf.writeU32(s.len as i32);
    this.buf.writeView(s);
  }

  createElement(nodeId: i32, tag: String): void {
    this.buf.writeByte(OP_CREATE_ELEM);
    this.buf.writeU32(nodeId);
    this.writeStr(tag);
    this.opCount += 1;
  }

  createText(nodeId: i32, text: String): void {
    this.buf.writeByte(OP_CREATE_TEXT);
    this.buf.writeU32(nodeId);
    this.writeStr(text);
    this.opCount += 1;
  }

  setAttr(nodeId: i32, key: String, val: String): void {
    this.buf.writeByte(OP_SET_ATTR);
    this.buf.writeU32(nodeId);
    this.writeStr(key);
    this.writeStr(val);
    this.opCount += 1;
  }

  removeAttr(nodeId: i32, key: String): void {
    this.buf.writeByte(OP_REMOVE_ATTR);
    this.buf.writeU32(nodeId);
    this.writeStr(key);
    this.opCount += 1;
  }

  appendChild(parentId: i32, childId: i32): void {
    this.buf.writeByte(OP_APPEND_CHILD);
    this.buf.writeU32(parentId);
    this.buf.writeU32(childId);
    this.opCount += 1;
  }

  setText(nodeId: i32, text: String): void {
    this.buf.writeByte(OP_SET_TEXT);
    this.buf.writeU32(nodeId);
    this.writeStr(text);
    this.opCount += 1;
  }

  removeNode(nodeId: i32): void {
    this.buf.writeByte(OP_REMOVE_NODE);
    this.buf.writeU32(nodeId);
    this.opCount += 1;
  }

  bindEvent(nodeId: i32, eventName: String, handlerId: i32): void {
    this.buf.writeByte(OP_BIND_EVENT);
    this.buf.writeU32(nodeId);
    this.writeStr(eventName);
    this.buf.writeU32(handlerId);
    this.opCount += 1;
  }

  hydrateBind(nodeId: i32): void {
    this.buf.writeByte(OP_HYDRATE_BIND);
    this.buf.writeU32(nodeId);
    this.opCount += 1;
  }

  toBytes(): String {
    return this.buf.toView();
  }
}

function mountNodeRecursive(
  patch: DomPatchBuffer,
  node: VNode,
  parentId: i32,
  nextId: i32
): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = nextId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = mountNodeRecursive(patch, ch.node, parentId, curId);
      ch = ch.next;
    }
    return curId;
  }
  let myId = nextId;
  let curId = nextId + 1;
  if (node.kind == VNodeKind.Text) {
    patch.createText(myId, node.text);
    patch.appendChild(parentId, myId);
    return curId;
  }
  patch.createElement(myId, node.tag);
  let prop: MsxProp? = node.props;
  while (prop != null) {
    patch.setAttr(myId, prop.key, prop.value);
    prop = prop.next;
  }
  patch.appendChild(parentId, myId);
  let ch: MsxChild? = node.children;
  while (ch != null) {
    curId = mountNodeRecursive(patch, ch.node, myId, curId);
    ch = ch.next;
  }
  return curId;
}

export function encodeVNodeMount(node: VNode, parentId: i32): DomPatchBuffer {
  let patch = new DomPatchBuffer(256);
  mountNodeRecursive(patch, node, parentId, parentId + 1);
  return patch;
}

function hydrateNodeRecursive(
  patch: DomPatchBuffer,
  node: VNode,
  nextId: i32
): i32 {
  if (node.kind == VNodeKind.Fragment) {
    let curId = nextId;
    let ch: MsxChild? = node.children;
    while (ch != null) {
      curId = hydrateNodeRecursive(patch, ch.node, curId);
      ch = ch.next;
    }
    return curId;
  }
  let myId = nextId;
  let curId = nextId + 1;
  if (node.kind == VNodeKind.Text) {
    return curId;
  }
  patch.hydrateBind(myId);
  let ch: MsxChild? = node.children;
  while (ch != null) {
    curId = hydrateNodeRecursive(patch, ch.node, curId);
    ch = ch.next;
  }
  return curId;
}

export function encodeVNodeHydrate(node: VNode, startId: i32): DomPatchBuffer {
  let patch = new DomPatchBuffer(128);
  hydrateNodeRecursive(patch, node, startId + 1);
  return patch;
}
