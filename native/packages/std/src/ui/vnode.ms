// SPDX-License-Identifier: AGPL-3.0-or-later
// Virtual DOM node representation, event closure registry, and `.msx` JSX lowering runtime helpers.
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export enum VNodeKind {
  Element = 0,
  Text = 1,
  Fragment = 2,
  Portal = 3,
}

// Wrapped callback entries so `Vector<...>` holds concrete structs rather than bare closures.
export struct UiActionEntry {
  id: i32;
  active: bool;
  cb: () => void;
}

export struct UiInputEntry {
  id: i32;
  active: bool;
  cb: (String) => void;
}

export class UiEventRegistry {
  nextId: i32;
  actions: Vector<UiActionEntry>;
  inputs: Vector<UiInputEntry>;

  constructor() {
    this.nextId = 1;
    this.actions = new Vector<UiActionEntry>(16);
    this.inputs = new Vector<UiInputEntry>(16);
  }

  registerAction(cb: () => void): i32 {
    let id = this.nextId;
    this.nextId += 1;
    let entry: UiActionEntry = UiActionEntry {
      id: id,
      active: true,
      cb: cb,
    };
    this.actions.push(entry);
    return id;
  }

  registerInput(cb: (String) => void): i32 {
    let id = this.nextId;
    this.nextId += 1;
    let entry: UiInputEntry = UiInputEntry {
      id: id,
      active: true,
      cb: cb,
    };
    this.inputs.push(entry);
    return id;
  }

  dispatch(handlerId: i32, payload: String): bool {
    let i: isize = 0;
    while (i < this.actions.len) {
      let entry = this.actions.getUnchecked(i);
      if (entry.active && entry.id == handlerId) {
        let _ = payload;
        let f = entry.cb;
        f();
        return true;
      }
      i += 1;
    }
    i = 0;
    while (i < this.inputs.len) {
      let entry = this.inputs.getUnchecked(i);
      if (entry.active && entry.id == handlerId) {
        let f = entry.cb;
        f(payload);
        return true;
      }
      i += 1;
    }
    return false;
  }

  unregister(handlerId: i32): void {
    let i: isize = 0;
    while (i < this.actions.len) {
      let entry = this.actions.getUnchecked(i);
      if (entry.active && entry.id == handlerId) {
        entry.active = false;
        this.actions.setUnchecked(i, entry);
        return;
      }
      i += 1;
    }
    i = 0;
    while (i < this.inputs.len) {
      let entry = this.inputs.getUnchecked(i);
      if (entry.active && entry.id == handlerId) {
        entry.active = false;
        this.inputs.setUnchecked(i, entry);
        return;
      }
      i += 1;
    }
  }

  clear(): void {
    this.nextId = 1;
    this.actions = new Vector<UiActionEntry>(16);
    this.inputs = new Vector<UiInputEntry>(16);
  }

  activeCount(): i32 {
    let count: i32 = 0;
    let i: isize = 0;
    while (i < this.actions.len) {
      if (this.actions.getUnchecked(i).active) {
        count += 1;
      }
      i += 1;
    }
    i = 0;
    while (i < this.inputs.len) {
      if (this.inputs.getUnchecked(i).active) {
        count += 1;
      }
      i += 1;
    }
    return count;
  }
}

let gUiEventReg: UiEventRegistry? = null;

function defaultUiEventRegistry(): UiEventRegistry {
  let reg = gUiEventReg;
  if (reg == null) {
    let created = new UiEventRegistry();
    gUiEventReg = created;
    return created;
  }
  return reg;
}

export function registerUiAction(cb: () => void): i32 {
  return defaultUiEventRegistry().registerAction(cb);
}

export function registerUiInput(cb: (String) => void): i32 {
  return defaultUiEventRegistry().registerInput(cb);
}

export function dispatchUiEvent(handlerId: i32, payload: String): bool {
  let reg = gUiEventReg;
  if (reg == null) return false;
  return reg.dispatch(handlerId, payload);
}

export function unregisterUiEvent(handlerId: i32): void {
  let reg = gUiEventReg;
  if (reg == null) return;
  reg.unregister(handlerId);
}

export function clearUiEvents(): void {
  let reg = gUiEventReg;
  if (reg != null) {
    reg.clear();
  }
}

export function activeUiEventCount(): i32 {
  let reg = gUiEventReg;
  if (reg == null) return 0;
  return reg.activeCount();
}

export class MsxProp {
  key: String;
  value: String;
  next: MsxProp?;
  isProp: bool;
  handlerId: i32;
  reactiveVal: (() => String)?;

  constructor(key: String, value: String, next: MsxProp?) {
    this.key = key;
    this.value = value;
    this.next = next;
    this.isProp = false;
    this.handlerId = 0;
    this.reactiveVal = null;
  }
}

function makeMsxProp(
  key: String,
  value: String,
  next: MsxProp?,
  isProp: bool,
  handlerId: i32
): MsxProp {
  let p = new MsxProp(key, value, next);
  p.isProp = isProp;
  p.handlerId = handlerId;
  return p;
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
  reactiveText: (() => String)?;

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
    this.reactiveText = null;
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

function i32ToString(v: i32): String {
  let buf = new ByteBuffer(16);
  buf.writeDecimalI32(v);
  return buf.toView();
}

function i64ToString(v: i64): String {
  let buf = new ByteBuffer(24);
  buf.writeDecimalI64(v);
  return buf.toView();
}

function normalizeEventName(key: String): String {
  if (key.len > 2 && key.startsWith("on")) {
    let rest = key.slice(2, key.len);
    let firstByte: i32 = 0;
    unsafe {
      firstByte = rest.data[0] as i32;
    }
    if (firstByte >= 65 && firstByte <= 90) {
      let buf = new ByteBuffer(rest.len);
      buf.writeByte(firstByte + 32);
      if (rest.len > 1) {
        buf.writeView(rest.slice(1, rest.len));
      }
      return buf.toView();
    }
    return rest;
  }
  return key;
}

function cstrToString(s: u8*): String {
  return String.fromCString(s as usize);
}

// Typed `.msx` JSX runtime helpers (`lowerMsxElemCst` emits `NodeKind.Null`
// as the empty sentinel for `propsList` and `childrenList`).
// Includes `u8*` overloads so string literals (`ptr<u8>`) resolve unambiguously in overload resolution.
export function msxProp(key: String, val: String, next: MsxProp?): MsxProp {
  if (key.startsWith("prop:")) {
    return makeMsxProp(key.slice(5, key.len), val, next, true, 0);
  }
  return makeMsxProp(key, val, next, false, 0);
}

export function msxProp(key: u8*, val: u8*, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), cstrToString(val), next);
}

export function msxProp(key: u8*, val: String, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), val, next);
}

export function msxProp(key: String, val: u8*, next: MsxProp?): MsxProp {
  return msxProp(key, cstrToString(val), next);
}

export function msxProp(key: String, val: bool, next: MsxProp?): MsxProp {
  let valStr: String = "true" if val else "false";
  if (key.startsWith("prop:")) {
    return makeMsxProp(key.slice(5, key.len), valStr, next, true, 0);
  }
  if (key == "checked") {
    return makeMsxProp(key, valStr, next, true, 0);
  }
  return makeMsxProp(key, valStr, next, false, 0);
}

export function msxProp(key: u8*, val: bool, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), val, next);
}

export function msxProp(key: String, val: i32, next: MsxProp?): MsxProp {
  if (key.startsWith("prop:")) {
    return makeMsxProp(key.slice(5, key.len), i32ToString(val), next, true, 0);
  }
  return makeMsxProp(key, i32ToString(val), next, false, 0);
}

export function msxProp(key: u8*, val: i32, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), val, next);
}

export function msxProp(key: String, val: i64, next: MsxProp?): MsxProp {
  if (key.startsWith("prop:")) {
    return makeMsxProp(key.slice(5, key.len), i64ToString(val), next, true, 0);
  }
  return makeMsxProp(key, i64ToString(val), next, false, 0);
}

export function msxProp(key: u8*, val: i64, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), val, next);
}

export function msxProp(key: String, handler: () => void, next: MsxProp?): MsxProp {
  let id = registerUiAction(handler);
  return makeMsxProp(normalizeEventName(key), "", next, false, id);
}

export function msxProp(key: u8*, handler: () => void, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), handler, next);
}

export function msxProp(key: String, handler: (String) => void, next: MsxProp?): MsxProp {
  let id = registerUiInput(handler);
  return makeMsxProp(normalizeEventName(key), "", next, false, id);
}

export function msxProp(key: u8*, handler: (String) => void, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), handler, next);
}

export function msxProp(key: String, getter: () => String, next: MsxProp?): MsxProp {
  let initial = getter();
  let p: MsxProp;
  if (key.startsWith("prop:")) {
    p = makeMsxProp(key.slice(5, key.len), initial, next, true, 0);
  } else {
    p = makeMsxProp(key, initial, next, false, 0);
  }
  p.reactiveVal = getter;
  return p;
}

export function msxProp(key: u8*, getter: () => String, next: MsxProp?): MsxProp {
  return msxProp(cstrToString(key), getter, next);
}

export function msxChild(node: VNode, next: MsxChild?): MsxChild {
  return new MsxChild(node, next);
}

export function msxChild(items: Vector<VNode>, next: MsxChild?): MsxChild {
  let list: MsxChild? = null;
  let i: isize = items.len;
  while (i > 0) {
    i -= 1;
    list = new MsxChild(items.getUnchecked(i), list);
  }
  return new MsxChild(msxFragment(list), next);
}

export function msxChild(getter: () => String, next: MsxChild?): MsxChild {
  return new MsxChild(msxDynamicText(getter), next);
}

export function msxChild(text: String, next: MsxChild?): MsxChild {
  return new MsxChild(msxText(text), next);
}

export function msxChild(text: u8*, next: MsxChild?): MsxChild {
  return new MsxChild(msxText(cstrToString(text)), next);
}

export function msxChild(num: i32, next: MsxChild?): MsxChild {
  return new MsxChild(msxText(i32ToString(num)), next);
}

export function msxChild(num: i64, next: MsxChild?): MsxChild {
  return new MsxChild(msxText(i64ToString(num)), next);
}

export function msxChild(show: bool, next: MsxChild?): MsxChild {
  if (!show && next != null) {
    return next;
  }
  if (next != null) {
    return next;
  }
  return new MsxChild(msxFragment(null), null);
}

export function msxText(text: String): VNode {
  return new VNode(VNodeKind.Text, "", null, null, text);
}

export function msxDynamicText(getter: () => String): VNode {
  let initial = getter();
  let node = new VNode(VNodeKind.Text, "", null, null, initial);
  node.reactiveText = getter;
  return node;
}

export function msxFragment(children: MsxChild?): VNode {
  return new VNode(VNodeKind.Fragment, "", null, children, "");
}

export function msxPortal(selector: String, children: MsxChild?): VNode {
  return new VNode(VNodeKind.Portal, selector, null, children, "");
}

export function msx(tag: String, props: MsxProp?, children: MsxChild?): VNode {
  return new VNode(VNodeKind.Element, tag, props, children, "");
}
