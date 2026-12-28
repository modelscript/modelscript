// SPDX-License-Identifier: AGPL-3.0-or-later
// UI VNode, SSR HTML renderer, and binary DOM patch encoder barrel exports (`@modelscript/std/ui/index`).

export {
  VNodeKind,
  MsxProp,
  MsxChild,
  VNode,
  msxProp,
  msxChild,
  msxText,
  msxFragment,
  msx,
} from "./vnode";

export {
  escapeHtml,
  isVoidTag,
  renderToString,
} from "./ssr";

export {
  OP_CREATE_ELEM,
  OP_CREATE_TEXT,
  OP_SET_ATTR,
  OP_REMOVE_ATTR,
  OP_APPEND_CHILD,
  OP_SET_TEXT,
  OP_REMOVE_NODE,
  OP_BIND_EVENT,
  DomPatchBuffer,
  encodeVNodeMount,
} from "./dom-patch";
