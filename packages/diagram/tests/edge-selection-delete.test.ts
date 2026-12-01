// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initGraph } from "../src/canvas-init.js";
import { getSelectedNodeIdForGraph, setDiagramOptions } from "../src/canvas-state.js";

class FakeClassList {
  private set = new Set<string>();
  add(...tokens: string[]) {
    for (const t of tokens) this.set.add(t);
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t);
  }
  contains(token: string) {
    return this.set.has(token);
  }
}

class FakeEl {
  public tagName: string;
  public id = "";
  public tabIndex = -1;
  public children: FakeEl[] = [];
  public parentNode: FakeEl | null = null;
  public parentElement: FakeEl | null = null;
  public style: Record<string, string> = {};
  public attrs = new Map<string, string>();
  public classList = new FakeClassList();
  public clientWidth = 800;
  public clientHeight = 600;
  public textContent: string | null = "";
  public innerHTML = "";
  public listeners = new Map<string, Set<(e: unknown) => void>>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  set className(v: string) {
    this.attrs.set("class", v);
    for (const part of v.split(/\s+/).filter(Boolean)) {
      this.classList.add(part);
    }
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === "id") this.id = String(v);
    if (k === "class") this.className = String(v);
  }
  getAttribute(k: string): string | null {
    return this.attrs.get(k) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.attrs.has(k);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  appendChild(child: FakeEl) {
    child.parentNode = this;
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  insertBefore(child: FakeEl, ref: FakeEl | null) {
    child.parentNode = this;
    child.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  removeChild(child: FakeEl) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentNode = null;
    child.parentElement = null;
    return child;
  }
  remove() {
    this.parentNode?.removeChild(this);
  }
  contains(other: unknown): boolean {
    if (other === this) return true;
    for (const c of this.children) {
      if (c.contains(other)) return true;
    }
    return false;
  }
  matches(_sel: string): boolean {
    return false;
  }
  closest(sel: string): FakeEl | null {
    if (sel.startsWith("[") && sel.endsWith("]")) {
      const attr = sel.slice(1, -1);
      if (this.attrs.has(attr)) return this;
      return this.parentNode?.closest(sel) ?? null;
    }
    return null;
  }
  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): FakeEl[] {
    const hits: FakeEl[] = [];
    const walk = (node: FakeEl) => {
      for (const c of node.children) {
        if (sel.startsWith(".") && c.classList.contains(sel.slice(1))) {
          hits.push(c);
        } else if (sel.startsWith("#") && c.id === sel.slice(1)) {
          hits.push(c);
        } else if (sel.startsWith("[data-edge-tools-id=")) {
          const wanted = sel.slice('[data-edge-tools-id="'.length, -2);
          if (c.getAttribute("data-edge-tools-id") === wanted) hits.push(c);
        } else if (sel.startsWith("[data-cell-id=")) {
          const wanted = sel.slice('[data-cell-id="'.length, -2);
          if (c.getAttribute("data-cell-id") === wanted) hits.push(c);
        } else if (sel.startsWith("[data-port=")) {
          const wanted = sel.slice('[data-port="'.length, -2);
          if (c.getAttribute("data-port") === wanted) hits.push(c);
        }
        walk(c);
      }
    };
    walk(this);
    return hits;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
  }
  focus() {
    /* noop */
  }
}

describe("Edge Selection and Delete Behavior", () => {
  it("clears stale node selection when clicking an edge and deletes only the edge on Delete", () => {
    const gObj = globalThis as Record<string, unknown>;
    const prevDoc = gObj["document"];
    const prevWin = gObj["window"];
    const prevRaf = gObj["requestAnimationFrame"];

    const docListeners = new Map<string, Set<(e: unknown) => void>>();
    const winListeners = new Map<string, Set<(e: unknown) => void>>();
    const head = new FakeEl("head");
    const body = new FakeEl("body");
    const container = new FakeEl("div");
    body.appendChild(container);

    const mockDoc = {
      head,
      body,
      activeElement: container,
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
      getElementById: (id: string) => (id === container.id ? container : null),
      querySelector: () => null,
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = docListeners.get(type);
        if (!set) {
          set = new Set();
          docListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const mockWin = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = winListeners.get(type);
        if (!set) {
          set = new Set();
          winListeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };

    gObj["document"] = mockDoc;
    gObj["window"] = mockWin;
    gObj["requestAnimationFrame"] = () => 1;

    try {
      const actions: Record<string, unknown>[] = [];
      const selectCalls: Array<string | null> = [];

      setDiagramOptions({
        container: container as unknown as HTMLElement,
        isDark: false,
        onAction: (action) => actions.push(action),
        onSelect: (id) => selectCalls.push(id),
      });

      const g = initGraph(false, container as unknown as HTMLElement);
      assert.ok(g, "initGraph should return a graph instance");

      const n1 = g.addNode({
        id: "R1",
        x: 50,
        y: 80,
        width: 40,
        height: 40,
        data: { name: "R1" },
        ports: { items: [{ id: "p", args: { x: 40, y: 20 } }] },
      });
      const n2 = g.addNode({
        id: "R2",
        x: 250,
        y: 80,
        width: 40,
        height: 40,
        data: { name: "R2" },
        ports: { items: [{ id: "n", args: { x: 0, y: 20 } }] },
      });
      const edge = g.addEdge({
        id: "conn_1",
        source: { cell: "R1", port: "p" },
        target: { cell: "R2", port: "n" },
        vertices: [{ x: 170, y: 100 }],
      });

      assert.ok(n1 && n2 && edge);

      // 1. Click component R1
      const fsm = (g as unknown as { fsm: { handleEvent: (ev: Record<string, unknown>) => void } }).fsm;
      fsm.handleEvent({ planeId: "primary", u: 70, v: 100, button: 0, phase: "down" });
      fsm.handleEvent({ planeId: "primary", u: 70, v: 100, button: 0, phase: "up" });

      assert.equal(getSelectedNodeIdForGraph(g), "R1");
      assert.deepEqual(
        g.getSelectedCells().map((c) => c.id),
        ["R1"],
      );

      // 2. Click connection line conn_1 (midpoint at (170, 100))
      fsm.handleEvent({ planeId: "primary", u: 170, v: 100, button: 0, phase: "down" });
      fsm.handleEvent({ planeId: "primary", u: 170, v: 100, button: 0, phase: "up" });

      // Node selection must be cleared and host notified with onSelect(null)
      assert.equal(getSelectedNodeIdForGraph(g), null);
      assert.equal(selectCalls[selectCalls.length - 1], null);
      assert.deepEqual(
        g.getSelectedCells().map((c) => c.id),
        ["conn_1"],
      );

      // 3. Press Delete — only the connection should be deleted (and defaultPrevented set)
      let defaultPrevented = false;
      const deleteEvent = {
        key: "Delete",
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        get defaultPrevented() {
          return defaultPrevented;
        },
        preventDefault: () => {
          defaultPrevented = true;
        },
      };
      for (const listener of docListeners.get("keydown") ?? []) {
        listener(deleteEvent);
      }

      assert.equal(defaultPrevented, true, "diagram Delete handler must call preventDefault()");
      assert.equal(actions.length, 1);
      assert.equal(actions[0]?.["type"], "disconnect");
      assert.equal(actions[0]?.["source"], "R1.p");
      assert.equal(actions[0]?.["target"], "R2.n");
      assert.ok(g.getCellById("R1"), "unselected component R1 must remain in the graph");
      assert.ok(g.getCellById("R2"), "component R2 must remain in the graph");
      assert.equal(g.getCellById("conn_1"), null, "selected edge conn_1 should be removed");

      // 4. Select R1 again and press Delete — only R1 should be deleted
      actions.length = 0;
      defaultPrevented = false;
      fsm.handleEvent({ planeId: "primary", u: 70, v: 100, button: 0, phase: "down" });
      fsm.handleEvent({ planeId: "primary", u: 70, v: 100, button: 0, phase: "up" });
      assert.equal(getSelectedNodeIdForGraph(g), "R1");

      for (const listener of docListeners.get("keydown") ?? []) {
        listener(deleteEvent);
      }

      assert.equal(defaultPrevented, true);
      assert.equal(actions.length, 1);
      assert.equal(actions[0]?.["type"], "deleteComponents");
      assert.deepEqual(actions[0]?.["names"], ["R1"]);
      assert.equal(g.getCellById("R1"), null, "selected component R1 should be removed");

      g.dispose();
    } finally {
      gObj["document"] = prevDoc;
      gObj["window"] = prevWin;
      gObj["requestAnimationFrame"] = prevRaf;
    }
  });
});
