// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation Option<T> and Result<T> value types.

export struct Option<T> {
  hasVal: bool;
  val: T;

  isSome(): bool {
    return this.hasVal;
  }

  isNone(): bool {
    return !this.hasVal;
  }

  unwrapOr(fallback: T): T {
    return this.val if this.hasVal else fallback;
  }

  unwrap(): T {
    return this.val;
  }

  expect(): T {
    if (!this.hasVal) {
      callIndirect1(0x7FFFFFFF as usize, 0);
    }
    return this.val;
  }

  unwrapOrTrap(): T {
    return this.expect();
  }
}

export struct Result<T> {
  ok: bool;
  val: T;
  err: i32;

  isOk(): bool {
    return this.ok;
  }

  isErr(): bool {
    return !this.ok;
  }

  unwrapOr(fallback: T): T {
    return this.val if this.ok else fallback;
  }

  unwrap(): T {
    return this.val;
  }

  unwrapErr(): i32 {
    return this.err;
  }

  expect(): T {
    if (!this.ok) {
      callIndirect1(0x7FFFFFFF as usize, 0);
    }
    return this.val;
  }

  unwrapOrTrap(): T {
    return this.expect();
  }
}

export function optSome<T>(v: T): Option<T> {
  return Option<T> { hasVal: true, val: v };
}

export function optNone<T>(defaultVal: T): Option<T> {
  return Option<T> { hasVal: false, val: defaultVal };
}

export function resOk<T>(v: T): Result<T> {
  return Result<T> { ok: true, val: v, err: 0 };
}

export function resErr<T>(zeroVal: T, code: i32): Result<T> {
  return Result<T> { ok: false, val: zeroVal, err: code };
}
