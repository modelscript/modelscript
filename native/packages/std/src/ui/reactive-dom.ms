// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct O(1) Signal->DOM reactive bindings and fine-grained mount/hydrate root (`@modelscript/std/ui/reactive-dom`).
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DomPatchBuffer } from "./dom-patch";
import {
  Computed,
  Owner,
  Signal,
  createEffect,
  createRoot,
  disposeOwner,
  getCurrentOwner,
} from "./signal";
import {
  MsxChild,
  MsxProp,
  VNode,
  VNodeKind,
  msxDynamicText,
  msxFragment,
} from "./vnode";

function reactiveI32ToString(v: i32): String {
  let buf = new ByteBuffer(16);
  buf.writeDecimalI32(v);
  return buf.toView();
}

export function msxSignalText(sig: Signal<String>): VNode {
  return msxDynamicText(() => sig.get());
}

export function msxSignalInt(sig: Signal<i32>): VNode {
  return msxDynamicText(() => reactiveI32ToString(sig.get()));
}

export function msxMemoText(memo: Computed<String>): VNode {
  return msxDynamicText(() => memo.get());
}

export function msxMemoInt(memo: Computed<i32>): VNode {
  return msxDynamicText(() => reactiveI32ToString(memo.get()));
}

export function msxShow(cond: () => bool, render: () => VNode): VNode {
  if (cond()) {
    return render();
  }
  return msxFragment(null);
}

export function msxFor<T>(items: Vector<T>, renderRow: (T, i32) => VNode): VNode {
  let rendered = new Vector<VNode>(items.len if items.len > 0 else 4);
  let i: isize = 0;
  while (i < items.len) {
    rendered.push(renderRow(items.getUnchecked(i), i as i32));
    i += 1;
  }
  let list: MsxChild? = null;
  let j: isize = rendered.len;
  while (j > 0) {
    j -= 1;
    list = new MsxChild(rendered.getUnchecked(j), list);
  }
  return msxFragment(list);
}

export class ReactiveDomRoot {
  rootOwner: Owner?;
  patchBuf: DomPatchBuffer;
  nextNodeId: i32;
  disposed: bool;
  effectCount: i32;

  constructor(startId: i32) {
    this.rootOwner = null;
    this.patchBuf = new DomPatchBuffer(256);
    this.nextNodeId = startId;
    this.disposed = false;
    this.effectCount = 0;
  }

  bindReactiveText(targetId: i32, getter: () => String): void {
    let isFirst: bool = true;
    this.effectCount += 1;
    createEffect(() => {
      let nextText = getter();
      if (isFirst) {
        isFirst = false;
        return;
      }
      if (!this.disposed) {
        this.patchBuf.setText(targetId, nextText);
      }
    });
  }

  bindReactiveProp(targetId: i32, propKey: String, isProp: bool, getter: () => String): void {
    let isFirst: bool = true;
    this.effectCount += 1;
    createEffect(() => {
      let nextVal = getter();
      if (isFirst) {
        isFirst = false;
        return;
      }
      if (!this.disposed) {
        if (isProp) {
          this.patchBuf.setProp(targetId, propKey, nextVal);
        } else {
          this.patchBuf.setAttr(targetId, propKey, nextVal);
        }
      }
    });
  }

  mountNode(node: VNode, parentId: i32): void {
    if (node.kind == VNodeKind.Fragment) {
      let ch: MsxChild? = node.children;
      while (ch != null) {
        this.mountNode(ch.node, parentId);
        ch = ch.next;
      }
      return;
    }

    let myId = this.nextNodeId;
    this.nextNodeId += 1;

    if (node.kind == VNodeKind.Text) {
      this.patchBuf.createText(myId, node.text);
      this.patchBuf.appendChild(parentId, myId);
      let getter = node.reactiveText;
      if (getter != null) {
        this.bindReactiveText(myId, getter);
      }
      return;
    }

    if (node.kind == VNodeKind.Portal) {
      this.patchBuf.mountPortal(myId, node.tag);
      let ch: MsxChild? = node.children;
      while (ch != null) {
        this.mountNode(ch.node, myId);
        ch = ch.next;
      }
      return;
    }

    this.patchBuf.createElement(myId, node.tag);
    let prop: MsxProp? = node.props;
    while (prop != null) {
      if (prop.handlerId > 0) {
        this.patchBuf.bindEvent(myId, prop.key, prop.handlerId);
      } else if (prop.isProp) {
        this.patchBuf.setProp(myId, prop.key, prop.value);
      } else {
        this.patchBuf.setAttr(myId, prop.key, prop.value);
      }
      let pGetter = prop.reactiveVal;
      if (pGetter != null) {
        this.bindReactiveProp(myId, prop.key, prop.isProp, pGetter);
      }
      prop = prop.next;
    }
    this.patchBuf.appendChild(parentId, myId);

    let ch: MsxChild? = node.children;
    while (ch != null) {
      this.mountNode(ch.node, myId);
      ch = ch.next;
    }
  }

  hydrateNode(node: VNode, parentId: i32): void {
    if (node.kind == VNodeKind.Fragment) {
      let ch: MsxChild? = node.children;
      while (ch != null) {
        this.hydrateNode(ch.node, parentId);
        ch = ch.next;
      }
      return;
    }

    let myId = this.nextNodeId;
    this.nextNodeId += 1;

    if (node.kind == VNodeKind.Text) {
      let getter = node.reactiveText;
      if (getter != null) {
        let targetId: i32 = parentId if parentId > 0 else myId;
        this.bindReactiveText(targetId, getter);
      }
      return;
    }

    if (node.kind == VNodeKind.Portal) {
      this.patchBuf.mountPortal(myId, node.tag);
      let ch: MsxChild? = node.children;
      while (ch != null) {
        this.hydrateNode(ch.node, myId);
        ch = ch.next;
      }
      return;
    }

    this.patchBuf.hydrateBind(myId);
    let prop: MsxProp? = node.props;
    while (prop != null) {
      if (prop.handlerId > 0) {
        this.patchBuf.bindEvent(myId, prop.key, prop.handlerId);
      } else if (prop.isProp) {
        this.patchBuf.setProp(myId, prop.key, prop.value);
      }
      let pGetter = prop.reactiveVal;
      if (pGetter != null) {
        this.bindReactiveProp(myId, prop.key, prop.isProp, pGetter);
      }
      prop = prop.next;
    }

    let ch: MsxChild? = node.children;
    while (ch != null) {
      this.hydrateNode(ch.node, myId);
      ch = ch.next;
    }
  }

  static mount(tree: VNode, parentId: i32): ReactiveDomRoot {
    let root = new ReactiveDomRoot(parentId + 1);
    createRoot<i32>((_dispose: () => void) => {
      root.rootOwner = getCurrentOwner();
      root.mountNode(tree, parentId);
      return 0;
    });
    return root;
  }

  static hydrate(tree: VNode, startId: i32): ReactiveDomRoot {
    let root = new ReactiveDomRoot(startId + 1);
    createRoot<i32>((_dispose: () => void) => {
      root.rootOwner = getCurrentOwner();
      root.hydrateNode(tree, startId);
      return 0;
    });
    return root;
  }

  takePatches(): String {
    let bytes = this.patchBuf.toBytes();
    this.patchBuf = new DomPatchBuffer(128);
    return bytes;
  }

  pendingOpCount(): i32 {
    return this.patchBuf.opCount;
  }

  activeEffectCount(): i32 {
    if (this.disposed) return 0;
    return this.effectCount;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    let owner = this.rootOwner;
    if (owner != null) {
      this.rootOwner = null;
      disposeOwner(owner);
    }
  }
}
