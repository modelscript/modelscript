// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Linear-Memory MSX Runtime for ModelScript (SSR + Browser DOM).

@extern("env", "host_print")
declare function host_print(ptr: usize, len: i32): void;

@extern("env", "dom_query")
declare function dom_query(selPtr: usize, selLen: i32): i32;

@extern("env", "dom_create_elem")
declare function dom_create_elem(tagPtr: usize, tagLen: i32): i32;

@extern("env", "dom_create_text")
declare function dom_create_text(txtPtr: usize, txtLen: i32): i32;

@extern("env", "dom_set_attr")
declare function dom_set_attr(handle: i32, kPtr: usize, kLen: i32, vPtr: usize, vLen: i32): void;

@extern("env", "dom_append")
declare function dom_append(parentHandle: i32, childHandle: i32): void;

@extern("env", "dom_on")
declare function dom_on(handle: i32, evPtr: usize, evLen: i32, fnIdx: i32): void;

let msxCur: usize = 0;
let msxEnd: usize = 0;

@unsafe
function msxAlloc(bytes: i32): usize {
  if (msxCur == 0) {
    let prevPages: i32 = memory.grow(1);
    msxCur = (prevPages as usize) * 65536;
    msxEnd = msxCur + 65536;
  }
  let aligned: usize = (msxCur + 7) & (~7 as usize);
  if (aligned + (bytes as usize) > msxEnd) {
    let prevPages: i32 = memory.grow(1);
    if (msxEnd != (prevPages as usize) * 65536) {
      aligned = (prevPages as usize) * 65536;
    }
    msxEnd = ((prevPages + 1) as usize) * 65536;
  }
  msxCur = aligned + (bytes as usize);
  return aligned;
}

@unsafe
function cstrLen(p: usize): i32 {
  if (p == 0) return 0;
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != 0) n += 1;
  return n;
}

@unsafe
function cstrEq(a: usize, aLen: i32, b: usize, bLen: i32): bool {
  if (aLen != bLen) return false;
  for (let i: i32 = 0; i < aLen; i++) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
  }
  return true;
}

@unsafe
function isVoidTag(tag: usize, len: i32): bool {
  if (len == 2) {
    return cstrEq(tag, 2, "br" as usize, 2) || cstrEq(tag, 2, "hr" as usize, 2);
  }
  if (len == 3) {
    return cstrEq(tag, 3, "img" as usize, 3) || cstrEq(tag, 3, "col" as usize, 3) || cstrEq(tag, 3, "wbr" as usize, 3);
  }
  if (len == 4) {
    return cstrEq(tag, 4, "meta" as usize, 4) || cstrEq(tag, 4, "link" as usize, 4) || cstrEq(tag, 4, "area" as usize, 4) || cstrEq(tag, 4, "base" as usize, 4);
  }
  if (len == 5) {
    return cstrEq(tag, 5, "input" as usize, 5) || cstrEq(tag, 5, "embed" as usize, 5) || cstrEq(tag, 5, "track" as usize, 5);
  }
  if (len == 6) {
    return cstrEq(tag, 6, "source" as usize, 6);
  }
  return false;
}

struct VProp {
  key: usize;
  val: usize;
  next: usize;
}

struct VChild {
  node: usize;
  next: usize;
}

struct VNode {
  tag: usize;
  text: usize;
  isText: i32;
  props: usize;
  children: usize;
}

@unsafe
export fn msxProp(key: usize, val: usize, next: usize): usize {
  let p: usize = msxAlloc(sizeof(VProp));
  let vp: VProp = changetype<VProp>(p);
  vp.key = key;
  vp.val = val;
  vp.next = next;
  return p;
}

@unsafe
export fn msxChild(node: usize, next: usize): usize {
  let p: usize = msxAlloc(sizeof(VChild));
  let vc: VChild = changetype<VChild>(p);
  vc.node = node;
  vc.next = next;
  return p;
}

@unsafe
export fn msxText(s: usize): usize {
  let p: usize = msxAlloc(sizeof(VNode));
  let vn: VNode = changetype<VNode>(p);
  vn.tag = 0;
  vn.text = s;
  vn.isText = 1;
  vn.props = 0;
  vn.children = 0;
  return p;
}

@unsafe
export fn msx(tag: usize, props: usize, children: usize): usize {
  let p: usize = msxAlloc(sizeof(VNode));
  let vn: VNode = changetype<VNode>(p);
  vn.tag = tag;
  vn.text = 0;
  vn.isText = 0;
  vn.props = props;
  vn.children = children;
  return p;
}

@unsafe
export fn msxFragment(children: usize): usize {
  let p: usize = msxAlloc(sizeof(VNode));
  let vn: VNode = changetype<VNode>(p);
  vn.tag = 0;
  vn.text = 0;
  vn.isText = 0;
  vn.props = 0;
  vn.children = children;
  return p;
}

@unsafe
function printQuote(): void {
  let q: usize = msxAlloc(1);
  store<u8>(q, 34);
  host_print(q, 1);
}

@unsafe
function printEscaped(s: usize): void {
  if (s == 0) return;
  let i: i32 = 0;
  while (true) {
    let ch: u8 = load<u8>(s + (i as usize));
    if (ch == 0) break;
    if (ch == 38) host_print("&amp;" as usize, 5);
    else if (ch == 60) host_print("&lt;" as usize, 4);
    else if (ch == 62) host_print("&gt;" as usize, 4);
    else if (ch == 34) host_print("&quot;" as usize, 6);
    else host_print(s + (i as usize), 1);
    i += 1;
  }
}

@unsafe
export fn renderToStdout(nodePtr: usize): void {
  if (nodePtr == 0) return;
  let vn: VNode = changetype<VNode>(nodePtr);
  if (vn.isText != 0) {
    printEscaped(vn.text);
    return;
  }
  if (vn.tag == 0) {
    let c: usize = vn.children;
    while (c != 0) {
      let vc: VChild = changetype<VChild>(c);
      renderToStdout(vc.node);
      c = vc.next;
    }
    return;
  }
  let tLen: i32 = cstrLen(vn.tag);
  host_print("<" as usize, 1);
  host_print(vn.tag, tLen);
  let p: usize = vn.props;
  while (p != 0) {
    let vp: VProp = changetype<VProp>(p);
    host_print(" " as usize, 1);
    host_print(vp.key, cstrLen(vp.key));
    host_print("=" as usize, 1);
    printQuote();
    printEscaped(vp.val);
    printQuote();
    p = vp.next;
  }
  if (vn.children == 0 && isVoidTag(vn.tag, tLen)) {
    host_print(" />" as usize, 3);
    return;
  }
  host_print(">" as usize, 1);
  let c: usize = vn.children;
  while (c != 0) {
    let vc: VChild = changetype<VChild>(c);
    renderToStdout(vc.node);
    c = vc.next;
  }
  host_print("</" as usize, 2);
  host_print(vn.tag, tLen);
  host_print(">" as usize, 1);
}

@unsafe
function mountNodeToDom(nodePtr: usize, parentHandle: i32): void {
  if (nodePtr == 0 || parentHandle == 0) return;
  let vn: VNode = changetype<VNode>(nodePtr);
  if (vn.isText != 0) {
    let th: i32 = dom_create_text(vn.text, cstrLen(vn.text));
    dom_append(parentHandle, th);
    return;
  }
  if (vn.tag == 0) {
    let c: usize = vn.children;
    while (c != 0) {
      let vc: VChild = changetype<VChild>(c);
      mountNodeToDom(vc.node, parentHandle);
      c = vc.next;
    }
    return;
  }
  let el: i32 = dom_create_elem(vn.tag, cstrLen(vn.tag));
  let p: usize = vn.props;
  while (p != 0) {
    let vp: VProp = changetype<VProp>(p);
    dom_set_attr(el, vp.key, cstrLen(vp.key), vp.val, cstrLen(vp.val));
    p = vp.next;
  }
  let c: usize = vn.children;
  while (c != 0) {
    let vc: VChild = changetype<VChild>(c);
    mountNodeToDom(vc.node, el);
    c = vc.next;
  }
  dom_append(parentHandle, el);
}

@unsafe
export fn domOn(handle: i32, evPtr: usize, fnIdx: i32): void {
  dom_on(handle, evPtr, cstrLen(evPtr), fnIdx);
}

@unsafe
export fn renderToDom(nodePtr: usize, selectorPtr: usize): void {
  let root: i32 = dom_query(selectorPtr, cstrLen(selectorPtr));
  if (root != 0) {
    mountNodeToDom(nodePtr, root);
  }
}
