// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for `@modelscript/std/ui/signal` and `@modelscript/std/ui/resource`.
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { String } from "@modelscript/std/text/string";
import {
  ErrorBoundaryBody,
  Resource,
  ResourceStatus,
  createResource,
  renderErrorBoundary,
} from "../src/ui/resource";
import {
  Computed,
  Owner,
  Signal,
  UiContext,
  batchSignals,
  createContext,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  getCurrentOwner,
  onCleanup,
  provideContext,
  runWithOwner,
  untrack,
  useContext,
} from "../src/ui/signal";
import { VNode, VNodeKind, msx, msxChild, msxText } from "../src/ui/vnode";

export function test_signal_and_effect_basic(): i32 {
  arenaInit(4);
  let count: Signal<i32> = createSignal<i32>(10);
  if (assertEqual(count.get(), 10) != 0) return 1;
  if (assertEqual(count.peek(), 10) != 0) return 2;
  if (assertEqual(count.version(), 0) != 0) return 3;
  if (assertEqual(count.subscriberCount(), 0) != 0) return 4;

  let observed: i32 = -1;
  let runs: i32 = 0;
  let eff = createEffect(() => {
    observed = count.get();
    runs += 1;
  });

  if (assertEqual(observed, 10) != 0) return 5;
  if (assertEqual(runs, 1) != 0) return 6;
  if (assertEqual(count.subscriberCount(), 1) != 0) return 7;
  if (assertEqual(eff.runCount(), 1) != 0) return 8;

  count.set(20);
  if (assertEqual(observed, 20) != 0) return 9;
  if (assertEqual(runs, 2) != 0) return 10;
  if (assertEqual(count.version(), 1) != 0) return 11;

  count.update((v: i32) => v + 5);
  if (assertEqual(count.peek(), 25) != 0) return 12;
  if (assertEqual(observed, 25) != 0) return 13;
  if (assertEqual(runs, 3) != 0) return 14;
  if (assertEqual(count.version(), 2) != 0) return 15;

  // Reading the same signal twice inside an effect should still register only 1 subscriber.
  eff.dispose();
  if (assertEqual(count.subscriberCount(), 0) != 0) return 16;

  let sum: i32 = 0;
  let eff2 = createEffect(() => {
    sum = count.get() + count.get();
  });
  if (assertEqual(sum, 50) != 0) return 17;
  if (assertEqual(count.subscriberCount(), 1) != 0) return 18;

  eff2.dispose();
  count.set(100);
  if (assertEqual(sum, 50) != 0) return 19;
  if (assertEqual(observed, 25) != 0) return 20;
  return 0;
}

export function test_diamond_memo_glitch_freedom(): i32 {
  arenaInit(4);
  let a: Signal<i32> = createSignal<i32>(1);
  let b: Computed<i32> = createMemo<i32>(() => a.get() * 2);
  let c: Computed<i32> = createMemo<i32>(() => a.get() * 3);
  let d: Computed<i32> = createMemo<i32>(() => b.get() + c.get());

  let log = new Vector<i32>(8);
  let eff = createEffect(() => {
    log.push(d.get());
  });

  if (assertEqual(d.peek(), 5) != 0) return 1;
  if (assertEqual(b.evalCount(), 1) != 0) return 2;
  if (assertEqual(c.evalCount(), 1) != 0) return 3;
  if (assertEqual(d.evalCount(), 1) != 0) return 4;
  if (assertEqual(log.len, 1 as isize) != 0) return 5;
  if (assertEqual(log.get(0), 5) != 0) return 6;

  // Updating `a` to 2 must evaluate `b`, `c`, and `d` exactly once and observe 10 (never 7 or 8).
  a.set(2);
  if (assertEqual(d.peek(), 10) != 0) return 7;
  if (assertEqual(b.evalCount(), 2) != 0) return 8;
  if (assertEqual(c.evalCount(), 2) != 0) return 9;
  if (assertEqual(d.evalCount(), 2) != 0) return 10;
  if (assertEqual(log.len, 2 as isize) != 0) return 11;
  if (assertEqual(log.get(1), 10) != 0) return 12;

  eff.dispose();

  // Direct pull on diamond without an effect also evaluates `d` exactly once.
  a.set(4);
  if (assertEqual(d.get(), 20) != 0) return 13;
  if (assertEqual(b.evalCount(), 3) != 0) return 14;
  if (assertEqual(c.evalCount(), 3) != 0) return 15;
  if (assertEqual(d.evalCount(), 3) != 0) return 16;
  return 0;
}

export function test_dynamic_branch_unsubscription(): i32 {
  arenaInit(4);
  let flag: Signal<bool> = createSignal<bool>(true);
  let a: Signal<i32> = createSignal<i32>(1);
  let b: Signal<i32> = createSignal<i32>(100);

  let seen: i32 = -1;
  let runs: i32 = 0;
  let eff = createEffect(() => {
    runs += 1;
    if (flag.get()) {
      seen = a.get();
    } else {
      seen = b.get();
    }
  });

  if (assertEqual(seen, 1) != 0) return 1;
  if (assertEqual(runs, 1) != 0) return 2;
  if (assertEqual(a.subscriberCount(), 1) != 0) return 3;
  if (assertEqual(b.subscriberCount(), 0) != 0) return 4;

  a.set(2);
  if (assertEqual(seen, 2) != 0) return 5;
  if (assertEqual(runs, 2) != 0) return 6;

  // Switch branch to `b`; `a` must be unsubscribed.
  flag.set(false);
  if (assertEqual(seen, 100) != 0) return 7;
  if (assertEqual(runs, 3) != 0) return 8;
  if (assertEqual(a.subscriberCount(), 0) != 0) return 9;
  if (assertEqual(b.subscriberCount(), 1) != 0) return 10;

  // Updating inactive `a` must NOT trigger the effect.
  a.set(999);
  if (assertEqual(seen, 100) != 0) return 11;
  if (assertEqual(runs, 3) != 0) return 12;

  // Updating active `b` MUST trigger the effect.
  b.set(200);
  if (assertEqual(seen, 200) != 0) return 13;
  if (assertEqual(runs, 4) != 0) return 14;

  eff.dispose();
  return 0;
}

export function test_nested_root_cleanup_lifo_and_disposal(): i32 {
  arenaInit(4);
  let src: Signal<i32> = createSignal<i32>(1);
  let order = new Vector<i32>(8);
  let effectRuns: i32 = 0;

  let outerDispose: () => void = () => {};
  let capturedOwner: i32 = 0;

  let rootResult = createRoot<i32>((dispose: () => void) => {
    outerDispose = dispose;
    onCleanup(() => {
      order.push(1);
    });

    let outerOwnerOpt = getCurrentOwner();
    if (outerOwnerOpt != null) {
      capturedOwner = 1;
      let outerOwner: Owner = outerOwnerOpt;

      createEffect(() => {
        let v = src.get();
        effectRuns += 1;
        onCleanup(() => {
          order.push(100 + v);
        });
      });

      createRoot<i32>((innerDispose: () => void) => {
        onCleanup(() => {
          order.push(20);
        });
        onCleanup(() => {
          order.push(21);
        });
        runWithOwner<i32>(outerOwner, () => {
          onCleanup(() => {
            order.push(2);
          });
          return 0;
        });
        innerDispose();
        // Idempotent second call must not duplicate cleanups.
        innerDispose();
        return 0;
      });
    }

    return 77;
  });

  if (assertEqual(rootResult, 77) != 0) return 1;
  if (assertEqual(capturedOwner, 1) != 0) return 2;
  if (assertEqual(effectRuns, 1) != 0) return 3;
  // Inner root disposed LIFO: 21 then 20.
  if (assertEqual(order.len, 2 as isize) != 0) return 4;
  if (assertEqual(order.get(0), 21) != 0) return 5;
  if (assertEqual(order.get(1), 20) != 0) return 6;

  // Effect re-run should execute previous effect cleanup (101).
  src.set(2);
  if (assertEqual(effectRuns, 2) != 0) return 7;
  if (assertEqual(order.len, 3 as isize) != 0) return 8;
  if (assertEqual(order.get(2), 101) != 0) return 9;

  // Disposing outer root runs LIFO: owner cleanup 2, effect dispose cleanup 102, owner cleanup 1.
  outerDispose();
  outerDispose();
  if (assertEqual(order.len, 6 as isize) != 0) return 10;
  if (assertEqual(order.get(3), 2) != 0) return 11;
  if (assertEqual(order.get(4), 102) != 0) return 12;
  if (assertEqual(order.get(5), 1) != 0) return 13;
  if (assertEqual(src.subscriberCount(), 0) != 0) return 14;

  // Updates after disposal do nothing.
  src.set(3);
  if (assertEqual(effectRuns, 2) != 0) return 15;
  return 0;
}

export function test_batch_signals_and_untrack(): i32 {
  arenaInit(4);
  let x: Signal<i32> = createSignal<i32>(1);
  let y: Signal<i32> = createSignal<i32>(2);
  let z: Signal<i32> = createSignal<i32>(100);

  let total: i32 = 0;
  let runs: i32 = 0;
  let eff = createEffect(() => {
    let untrackedZ = untrack<i32>(() => z.get());
    total = x.get() + y.get() + untrackedZ;
    runs += 1;
  });

  if (assertEqual(total, 103) != 0) return 1;
  if (assertEqual(runs, 1) != 0) return 2;
  if (assertEqual(z.subscriberCount(), 0) != 0) return 3;

  // Nested batches coalesce into exactly 1 effect run.
  batchSignals(() => {
    x.set(10);
    batchSignals(() => {
      y.set(20);
      x.set(15);
    });
    y.set(25);
  });

  if (assertEqual(total, 140) != 0) return 4;
  if (assertEqual(runs, 2) != 0) return 5;

  // Updating untracked signal does not re-run effect.
  z.set(200);
  if (assertEqual(runs, 2) != 0) return 6;
  if (assertEqual(total, 140) != 0) return 7;

  // Triggering a tracked signal observes the latest untracked value.
  x.set(5);
  if (assertEqual(runs, 3) != 0) return 8;
  if (assertEqual(total, 230) != 0) return 9;

  eff.dispose();
  return 0;
}

export function test_ui_context_provide_override_and_restore(): i32 {
  arenaInit(4);
  let themeCtx: UiContext<String> = createContext<String>("light");
  let levelCtx: UiContext<i32> = createContext<i32>(0);

  if (assertTrue(useContext<String>(themeCtx) == "light") != 0) return 1;
  if (assertEqual(useContext<i32>(levelCtx), 0) != 0) return 2;

  let outerTheme: String = "";
  let innerTheme: String = "";
  let afterInnerTheme: String = "";
  let outerLevel: i32 = -1;
  let innerLevel: i32 = -1;
  let afterInnerLevel: i32 = -1;

  createRoot<i32>((dispose: () => void) => {
    provideContext<String, i32>(themeCtx, "dark", () => {
      provideContext<i32, i32>(levelCtx, 1, () => {
        outerTheme = useContext<String>(themeCtx);
        outerLevel = useContext<i32>(levelCtx);

        provideContext<String, i32>(themeCtx, "contrast", () => {
          provideContext<i32, i32>(levelCtx, 2, () => {
            innerTheme = useContext<String>(themeCtx);
            innerLevel = useContext<i32>(levelCtx);
            return 0;
          });
          return 0;
        });

        afterInnerTheme = useContext<String>(themeCtx);
        afterInnerLevel = useContext<i32>(levelCtx);
        return 0;
      });
      return 0;
    });
    dispose();
    return 0;
  });

  if (assertTrue(outerTheme == "dark") != 0) return 3;
  if (assertEqual(outerLevel, 1) != 0) return 4;
  if (assertTrue(innerTheme == "contrast") != 0) return 5;
  if (assertEqual(innerLevel, 2) != 0) return 6;
  if (assertTrue(afterInnerTheme == "dark") != 0) return 7;
  if (assertEqual(afterInnerLevel, 1) != 0) return 8;

  // Back at root outside provider, defaults are restored.
  if (assertTrue(useContext<String>(themeCtx) == "light") != 0) return 9;
  if (assertEqual(useContext<i32>(levelCtx), 0) != 0) return 10;
  return 0;
}

class OkBoundary extends ErrorBoundaryBody {
  render(): VNode throws Error {
    return msx("div", null, msxChild(msxText("loaded"), null));
  }
}

class BoomBoundary extends ErrorBoundaryBody {
  render(): VNode throws Error {
    throw Error.withMessage(ErrorKind.Other as i32, 0, "boom failure");
  }
}

export function test_resource_and_error_boundary(): i32 {
  arenaInit(4);
  let res: Resource<String> = createResource<String>("initial");

  if (assertEqual(res.status() as i32, ResourceStatus.Idle as i32) != 0) return 1;
  if (assertTrue(res.data() == "initial") != 0) return 2;
  if (assertFalse(res.isLoading()) != 0) return 3;
  if (assertFalse(res.isReady()) != 0) return 4;
  if (assertFalse(res.isFailed()) != 0) return 5;

  let statusLog = new Vector<i32>(8);
  let eff = createEffect(() => {
    statusLog.push(res.status() as i32);
  });
  if (assertEqual(statusLog.len, 1 as isize) != 0) return 6;

  res.beginLoad();
  if (assertTrue(res.isLoading()) != 0) return 7;
  if (assertEqual(statusLog.len, 2 as isize) != 0) return 8;
  if (assertEqual(statusLog.get(1), ResourceStatus.Loading as i32) != 0) return 9;

  res.resolve("server-data");
  if (assertTrue(res.isReady()) != 0) return 10;
  if (assertTrue(res.data() == "server-data") != 0) return 11;
  if (assertTrue(res.error() == "") != 0) return 12;
  if (assertEqual(statusLog.len, 3 as isize) != 0) return 13;
  if (assertEqual(statusLog.get(2), ResourceStatus.Ready as i32) != 0) return 14;

  // Optimistic mutate and rollback.
  let prev = res.mutate("optimistic-data");
  if (assertTrue(prev == "server-data") != 0) return 15;
  if (assertTrue(res.data() == "optimistic-data") != 0) return 16;
  res.mutate(prev);
  if (assertTrue(res.data() == "server-data") != 0) return 17;

  res.reject("network down");
  if (assertTrue(res.isFailed()) != 0) return 18;
  if (assertTrue(res.error() == "network down") != 0) return 19;
  if (assertEqual(statusLog.len, 4 as isize) != 0) return 20;
  if (assertEqual(statusLog.get(3), ResourceStatus.Failed as i32) != 0) return 21;

  eff.dispose();

  // Error boundary success path.
  let okNode = renderErrorBoundary(new OkBoundary(), (msg: String) => {
    return msx("p", null, msxChild(msxText(msg), null));
  });
  if (assertEqual(okNode.kind as i32, VNodeKind.Element as i32) != 0) return 22;
  if (assertTrue(okNode.tag == "div") != 0) return 23;

  // Error boundary caught Error fallback path.
  let fbNode = renderErrorBoundary(new BoomBoundary(), (msg: String) => {
    return msx("span", null, msxChild(msxText(msg), null));
  });
  if (assertEqual(fbNode.kind as i32, VNodeKind.Element as i32) != 0) return 24;
  if (assertTrue(fbNode.tag == "span") != 0) return 25;
  let fbChildren = fbNode.children;
  if (fbChildren == null) return 26;
  if (assertTrue(fbChildren.node.text == "boom failure") != 0) return 27;
  return 0;
}
