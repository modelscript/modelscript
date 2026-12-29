// SPDX-License-Identifier: AGPL-3.0-or-later
// Fine-grained auto-tracking reactive signals, memos, effects, owners, and context (`@modelscript/std/ui/signal`).
import { Vector } from "@modelscript/std/coll/vector";

// Reactive node kind constants.
const NODE_SIGNAL: i32 = 0;
const NODE_COMPUTED: i32 = 1;
const NODE_EFFECT: i32 = 2;

// Push-pull glitch-free node state constants.
const STATE_CLEAN: i32 = 0;
const STATE_CHECK: i32 = 1;
const STATE_DIRTY: i32 = 2;

// Wrapped callback entry so `Vector<...>` holds a concrete struct rather than a bare closure.
export struct CleanupEntry {
  active: bool;
  fn: () => void;
}

export struct ContextEntry {
  id: i32;
  boxPtr: usize;
}

export struct OwnerEntry {
  owner: Owner;
}

export struct DepLink {
  node: ReactiveNode;
  version: i32;
}

export struct SubLink {
  node: ReactiveNode;
  active: bool;
}

export struct EffectEntry {
  node: ReactiveNode;
}

// Module-level ambient reactive runtime state (lazily initialized, zero static constructors).
let gNextNodeId: i32 = 1;
let gNextContextId: i32 = 1;
let gBatchDepth: i32 = 0;
let gFlushing: bool = false;
let gCurrentObserver: usize = 0;
let gCurrentOwner: usize = 0;
let gEffectQueue: usize = 0;

function nextNodeId(): i32 {
  let id = gNextNodeId;
  gNextNodeId += 1;
  return id;
}

function getOrCreateEffectQueue(): Vector<EffectEntry> {
  if (gEffectQueue == 0) {
    let q = new Vector<EffectEntry>(8);
    gEffectQueue = q as usize;
    return q;
  }
  unsafe {
    return gEffectQueue as Vector<EffectEntry>;
  }
}

function enqueueEffect(node: ReactiveNode): void {
  if (node.disposed || node.inQueue) return;
  node.inQueue = true;
  let q = getOrCreateEffectQueue();
  q.push(EffectEntry { node: node });
}

function flushEffects(): void {
  if (gFlushing || gBatchDepth > 0 || gEffectQueue == 0) return;
  gFlushing = true;
  while (gEffectQueue != 0) {
    let pending: Vector<EffectEntry>;
    unsafe {
      pending = gEffectQueue as Vector<EffectEntry>;
    }
    gEffectQueue = 0;
    let i: isize = 0;
    while (i < pending.len) {
      let entry = pending.getUnchecked(i);
      let eff = entry.node;
      eff.inQueue = false;
      if (!eff.disposed) {
        eff.runEffect();
      }
      i += 1;
    }
  }
  gFlushing = false;
}

// Hierarchical ownership node for scoped disposal and context lookup.
export class Owner {
  parent: Owner?;
  children: Vector<OwnerEntry>;
  cleanups: Vector<CleanupEntry>;
  contextEntries: Vector<ContextEntry>;
  disposed: bool;

  constructor(parent: Owner?) {
    this.parent = parent;
    this.children = new Vector<OwnerEntry>(4);
    this.cleanups = new Vector<CleanupEntry>(4);
    this.contextEntries = new Vector<ContextEntry>(4);
    this.disposed = false;
  }
}

export function getCurrentOwner(): Owner? {
  if (gCurrentOwner == 0) return null;
  unsafe {
    return gCurrentOwner as Owner;
  }
}

export function onCleanup(fn: () => void): void {
  if (gCurrentOwner == 0) return;
  let owner: Owner;
  unsafe {
    owner = gCurrentOwner as Owner;
  }
  if (owner.disposed) {
    fn();
    return;
  }
  owner.cleanups.push(CleanupEntry { active: true, fn: fn });
}

export function disposeOwner(owner: Owner): void {
  if (owner.disposed) return;
  owner.disposed = true;

  // Dispose child owners in reverse LIFO order.
  let ci: isize = owner.children.len;
  while (ci > 0) {
    ci -= 1;
    let childEntry = owner.children.getUnchecked(ci);
    disposeOwner(childEntry.owner);
  }
  owner.children.clear();

  // Execute registered cleanups in reverse LIFO order.
  let li: isize = owner.cleanups.len;
  while (li > 0) {
    li -= 1;
    let entry = owner.cleanups.getUnchecked(li);
    if (entry.active) {
      let fn = entry.fn;
      fn();
    }
  }
  owner.cleanups.clear();
  owner.contextEntries.clear();
}

export function runWithOwner<T>(owner: Owner?, fn: () => T): T {
  let prevOwner = gCurrentOwner;
  if (owner != null) {
    gCurrentOwner = owner as usize;
  } else {
    gCurrentOwner = 0;
  }
  let res = fn();
  gCurrentOwner = prevOwner;
  return res;
}

export function createRoot<T>(fn: (() => void) => T): T {
  let root = new Owner(null);
  let prevOwner = gCurrentOwner;
  let prevObserver = gCurrentObserver;
  gCurrentOwner = root as usize;
  gCurrentObserver = 0;
  let res = fn(() => {
    disposeOwner(root);
  });
  gCurrentOwner = prevOwner;
  gCurrentObserver = prevObserver;
  return res;
}

function noopEval(): bool {
  return false;
}

// Non-generic reactive graph node so heterogeneous `Signal<T>` -> `Computed<U>` -> `Effect`
// graphs share a single lightweight dependency structure without wrapper boxing.
export class ReactiveNode {
  id: i32;
  kind: i32;
  state: i32;
  version: i32;
  evalCount: i32;
  disposed: bool;
  inQueue: bool;
  deps: Vector<DepLink>;
  subs: Vector<SubLink>;
  owner: Owner?;
  localOwner: Owner?;
  evalFn: () => bool;

  constructor(kind: i32, evalFn: () => bool) {
    this.id = nextNodeId();
    this.kind = kind;
    this.state = STATE_CLEAN if kind == NODE_SIGNAL else STATE_DIRTY;
    this.version = 0;
    this.evalCount = 0;
    this.disposed = false;
    this.inQueue = false;
    this.deps = new Vector<DepLink>(4);
    this.subs = new Vector<SubLink>(4);
    this.owner = getCurrentOwner();
    this.localOwner = null;
    this.evalFn = evalFn;
  }

  subscriberCount(): i32 {
    let count: i32 = 0;
    let i: isize = 0;
    while (i < this.subs.len) {
      let s = this.subs.getUnchecked(i);
      if (s.active) {
        count += 1;
      }
      i += 1;
    }
    return count;
  }

  addSubscriber(sub: ReactiveNode): void {
    let i: isize = 0;
    while (i < this.subs.len) {
      let existing = this.subs.getUnchecked(i);
      if (existing.active && existing.node.id == sub.id) {
        return;
      }
      i += 1;
    }
    this.subs.push(SubLink { node: sub, active: true });
  }

  removeSubscriber(subId: i32): void {
    let i: isize = 0;
    while (i < this.subs.len) {
      let entry = this.subs.getUnchecked(i);
      if (entry.node.id == subId) {
        let lastIdx = this.subs.len - 1;
        if (i < lastIdx) {
          this.subs.setUnchecked(i, this.subs.getUnchecked(lastIdx));
        }
        this.subs.pop();
        return;
      }
      i += 1;
    }
  }

  clearDeps(): void {
    let i: isize = 0;
    while (i < this.deps.len) {
      let dep = this.deps.getUnchecked(i);
      dep.node.removeSubscriber(this.id);
      i += 1;
    }
    this.deps.clear();
  }

  notifySubscribers(): void {
    let i: isize = 0;
    while (i < this.subs.len) {
      let entry = this.subs.getUnchecked(i);
      if (entry.active && !entry.node.disposed) {
        entry.node.markDirty();
      }
      i += 1;
    }
  }

  markDirty(): void {
    if (this.disposed) return;
    if (this.state < STATE_DIRTY) {
      this.state = STATE_DIRTY;
      if (this.kind == NODE_EFFECT) {
        enqueueEffect(this);
      } else if (this.kind == NODE_COMPUTED) {
        let i: isize = 0;
        while (i < this.subs.len) {
          let entry = this.subs.getUnchecked(i);
          if (entry.active && !entry.node.disposed) {
            entry.node.markCheck();
          }
          i += 1;
        }
      }
    }
  }

  markCheck(): void {
    if (this.disposed) return;
    if (this.state == STATE_CLEAN) {
      this.state = STATE_CHECK;
      if (this.kind == NODE_EFFECT) {
        enqueueEffect(this);
      } else if (this.kind == NODE_COMPUTED) {
        let i: isize = 0;
        while (i < this.subs.len) {
          let entry = this.subs.getUnchecked(i);
          if (entry.active && !entry.node.disposed) {
            entry.node.markCheck();
          }
          i += 1;
        }
      }
    }
  }

  updateIfNeeded(): bool {
    if (this.disposed || this.kind == NODE_SIGNAL) return false;
    if (this.state == STATE_CLEAN) return false;

    if (this.state == STATE_CHECK) {
      let prevObs = gCurrentObserver;
      let prevOwn = gCurrentOwner;
      gCurrentObserver = 0;
      let i: isize = 0;
      while (i < this.deps.len) {
        let dep = this.deps.getUnchecked(i);
        dep.node.updateIfNeeded();
        if (dep.node.version != dep.version) {
          this.state = STATE_DIRTY;
          break;
        }
        i += 1;
      }
      gCurrentObserver = prevObs;
      gCurrentOwner = prevOwn;
      if (this.state == STATE_CHECK) {
        this.state = STATE_CLEAN;
        return false;
      }
    }

    // Re-evaluate node with fresh dependency tracking and scoped local owner.
    let oldVer = this.version;
    this.clearDeps();
    let oldLocal = this.localOwner;
    if (oldLocal != null) {
      this.localOwner = null;
      disposeOwner(oldLocal);
    }
    let nextLocal = new Owner(this.owner);
    this.localOwner = nextLocal;

    let prevObserver = gCurrentObserver;
    let prevOwner = gCurrentOwner;
    gCurrentObserver = this as usize;
    gCurrentOwner = nextLocal as usize;
    this.state = STATE_CLEAN;
    this.evalCount += 1;
    let fn = this.evalFn;
    let changed = fn();
    gCurrentObserver = prevObserver;
    gCurrentOwner = prevOwner;

    if (changed) {
      this.version += 1;
    }
    return this.version != oldVer;
  }

  runEffect(): void {
    if (this.disposed || this.kind != NODE_EFFECT) return;
    this.updateIfNeeded();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDeps();
    this.subs.clear();
    let lo = this.localOwner;
    if (lo != null) {
      this.localOwner = null;
      disposeOwner(lo);
    }
  }
}

function trackRead(source: ReactiveNode): void {
  if (gCurrentObserver == 0) return;
  let observer: ReactiveNode;
  unsafe {
    observer = gCurrentObserver as ReactiveNode;
  }
  if (observer.disposed || observer.id == source.id) return;

  // Deduplicate repeated reads of the same source within a single computation run.
  let i: isize = 0;
  while (i < observer.deps.len) {
    let existing = observer.deps.getUnchecked(i);
    if (existing.node.id == source.id) {
      return;
    }
    i += 1;
  }
  observer.deps.push(DepLink { node: source, version: source.version });
  source.addSubscriber(observer);
}

export function untrack<T>(fn: () => T): T {
  let prevObserver = gCurrentObserver;
  gCurrentObserver = 0;
  let res = fn();
  gCurrentObserver = prevObserver;
  return res;
}

export function batchSignals(fn: () => void): void {
  gBatchDepth += 1;
  fn();
  if (gBatchDepth > 0) {
    gBatchDepth -= 1;
  }
  if (gBatchDepth == 0) {
    flushEffects();
  }
}

// Fine-grained reactive state cell with automatic dependency tracking.
export class Signal<T> {
  value: T;
  node: ReactiveNode;

  constructor(initial: T) {
    this.value = initial;
    this.node = new ReactiveNode(NODE_SIGNAL, noopEval);
  }

  get(): T {
    trackRead(this.node);
    return this.value;
  }

  peek(): T {
    return this.value;
  }

  set(val: T): void {
    this.value = val;
    this.node.version += 1;
    this.node.notifySubscribers();
    flushEffects();
  }

  update(fn: (T) => T): void {
    let next = fn(this.value);
    this.set(next);
  }

  version(): i32 {
    return this.node.version;
  }

  subscriberCount(): i32 {
    return this.node.subscriberCount();
  }
}

export function createSignal<T>(initial: T): Signal<T> {
  return new Signal<T>(initial);
}

// Lazy, cached derived computation with glitch-free diamond evaluation.
export class Computed<T> {
  valueBox: Vector<T>;
  node: ReactiveNode;
  computeFn: () => T;

  constructor(fn: () => T) {
    this.valueBox = new Vector<T>(1);
    this.computeFn = fn;
    this.node = new ReactiveNode(NODE_COMPUTED, noopEval);
    this.node.evalFn = () => {
      let cfn = this.computeFn;
      let nextVal = cfn();
      if (this.valueBox.len == 0) {
        this.valueBox.push(nextVal);
      } else {
        this.valueBox.setUnchecked(0, nextVal);
      }
      return true;
    };
  }

  get(): T {
    this.node.updateIfNeeded();
    trackRead(this.node);
    return this.valueBox.getUnchecked(0);
  }

  peek(): T {
    let prevObserver = gCurrentObserver;
    gCurrentObserver = 0;
    this.node.updateIfNeeded();
    gCurrentObserver = prevObserver;
    return this.valueBox.getUnchecked(0);
  }

  version(): i32 {
    return this.node.version;
  }

  subscriberCount(): i32 {
    return this.node.subscriberCount();
  }

  evalCount(): i32 {
    return this.node.evalCount;
  }
}

export function createMemo<T>(fn: () => T): Computed<T> {
  return new Computed<T>(fn);
}

// Side-effecting reactive computation that runs immediately and re-runs when tracked deps change.
export class Effect {
  node: ReactiveNode;
  effectFn: () => void;

  constructor(fn: () => void) {
    this.effectFn = fn;
    this.node = new ReactiveNode(NODE_EFFECT, noopEval);
    this.node.evalFn = () => {
      let efn = this.effectFn;
      efn();
      return false;
    };
    let curOwner = getCurrentOwner();
    if (curOwner != null) {
      curOwner.cleanups.push(CleanupEntry {
        active: true,
        fn: () => {
          this.dispose();
        },
      });
    }
    this.node.runEffect();
  }

  dispose(): void {
    this.node.dispose();
  }

  runCount(): i32 {
    return this.node.evalCount;
  }
}

export function createEffect(fn: () => void): Effect {
  return new Effect(fn);
}

// Scoped dependency injection context attached to the `Owner` hierarchy.
export class UiContext<T> {
  id: i32;
  defaultValue: T;

  constructor(defaultValue: T) {
    this.id = gNextContextId;
    gNextContextId += 1;
    this.defaultValue = defaultValue;
  }
}

export function createContext<T>(defaultVal: T): UiContext<T> {
  return new UiContext<T>(defaultVal);
}

export function provideContext<T, R>(ctx: UiContext<T>, val: T, fn: () => R): R {
  let prevOwnerPtr = gCurrentOwner;
  let parent: Owner? = null;
  if (prevOwnerPtr != 0) {
    unsafe {
      parent = prevOwnerPtr as Owner;
    }
  }
  let child = new Owner(parent);
  if (parent != null) {
    parent.children.push(OwnerEntry { owner: child });
  }
  let box = new Vector<T>(1);
  box.push(val);
  child.contextEntries.push(ContextEntry { id: ctx.id, boxPtr: box as usize });

  gCurrentOwner = child as usize;
  let res = fn();
  gCurrentOwner = prevOwnerPtr;
  return res;
}

export function useContext<T>(ctx: UiContext<T>): T {
  let cur: Owner? = getCurrentOwner();
  while (cur != null) {
    let i: isize = cur.contextEntries.len;
    while (i > 0) {
      i -= 1;
      let entry = cur.contextEntries.getUnchecked(i);
      if (entry.id == ctx.id) {
        unsafe {
          let box = entry.boxPtr as Vector<T>;
          return box.getUnchecked(0);
        }
      }
    }
    cur = cur.parent;
  }
  return ctx.defaultValue;
}
