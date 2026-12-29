// SPDX-License-Identifier: AGPL-3.0-or-later
// Reactive async resource state machine and UI error boundary (`@modelscript/std/ui/resource`).
import { Error } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";
import { Signal, batchSignals, createSignal } from "./signal";
import { VNode, msxFragment } from "./vnode";

export enum ResourceStatus {
  Idle = 0,
  Loading = 1,
  Ready = 2,
  Failed = 3,
}

export class Resource<T> {
  dataSig: Signal<T>;
  statusSig: Signal<i32>;
  errorSig: Signal<String>;

  constructor(initial: T) {
    this.dataSig = createSignal<T>(initial);
    this.statusSig = createSignal<i32>(ResourceStatus.Idle as i32);
    this.errorSig = createSignal<String>("");
  }

  data(): T {
    return this.dataSig.get();
  }

  status(): ResourceStatus {
    return this.statusSig.get() as ResourceStatus;
  }

  error(): String {
    return this.errorSig.get();
  }

  isLoading(): bool {
    return this.statusSig.get() == (ResourceStatus.Loading as i32);
  }

  isReady(): bool {
    return this.statusSig.get() == (ResourceStatus.Ready as i32);
  }

  isFailed(): bool {
    return this.statusSig.get() == (ResourceStatus.Failed as i32);
  }

  beginLoad(): void {
    batchSignals(() => {
      this.statusSig.set(ResourceStatus.Loading as i32);
      this.errorSig.set("");
    });
  }

  resolve(val: T): void {
    batchSignals(() => {
      this.dataSig.set(val);
      this.statusSig.set(ResourceStatus.Ready as i32);
      this.errorSig.set("");
    });
  }

  reject(errMsg: String): void {
    batchSignals(() => {
      this.errorSig.set(errMsg);
      this.statusSig.set(ResourceStatus.Failed as i32);
    });
  }

  // Optimistically updates `data` and returns the previous value for rollback on failure.
  mutate(optimistic: T): T {
    let prev = this.dataSig.peek();
    this.dataSig.set(optimistic);
    return prev;
  }
}

export function createResource<T>(initial: T): Resource<T> {
  return new Resource<T>(initial);
}

// ModelScript does not yet support `throws Error` inside function-type signatures,
// so throwing error-boundary bodies extend `ErrorBoundaryBody`.
// A base class (rather than an interface) ensures consumers of `@modelscript/std/ui`
// that do not subclass it still keep the type live.
export class ErrorBoundaryBody {
  render(): VNode throws Error {
    return msxFragment(null);
  }
}

export function renderErrorBoundary(
  body: ErrorBoundaryBody,
  fallbackFn: (String) => VNode
): VNode {
  try {
    return body.render();
  } catch (e) {
    return fallbackFn(e.message);
  }
}
