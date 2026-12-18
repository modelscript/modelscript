// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic Option<T> with constructors `some<T>` / `none<T>` and struct methods.
import { exitProcess, writeStderr } from "@modelscript/std/sys/pal";

export struct Option<T> {
  hasVal: bool;
  val: T;

  isSome(): bool {
    return this.hasVal;
  }

  isNone(): bool {
    return !this.isSome();
  }

  unwrapOr(fallback: T): T {
    if (!this.isSome()) return fallback;
    return this.val;
  }

  unwrapOrElse(f: () => T): T {
    if (this.isSome()) return this.val;
    return f();
  }

  // Aborts the process when this is `none`.
  unwrap(): T {
    if (!this.isSome()) {
      writeStderr("error: unwrap on none\n" as usize, 22);
      exitProcess(101);
    }
    return this.val;
  }

  // Maps a contained value using `f`, preserving `none`.
  map<U>(f: (T) => U): Option<U> {
    if (!this.isSome()) return none<U>();
    return some<U>(f(this.val));
  }

  // Flat-maps a contained value using `f`, preserving `none`.
  andThen<U>(f: (T) => Option<U>): Option<U> {
    if (!this.isSome()) return none<U>();
    return f(this.val);
  }
}

export function some<T>(v: T): Option<T> {
  return Option<T> { hasVal: true, val: v };
}

export function none<T>(): Option<T> {
  return Option<T> { hasVal: false };
}

export function mapOption<T, U>(opt: Option<T>, f: (T) => U): Option<U> {
  if (!opt.isSome()) return none<U>();
  return some<U>(f(opt.val));
}

export function andThenOption<T, U>(opt: Option<T>, f: (T) => Option<U>): Option<U> {
  if (!opt.isSome()) return none<U>();
  return f(opt.val);
}
