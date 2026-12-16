// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation Option<T> and Result<T, E> value types (plus OptI32/OptF64/ResI32/ResF64 compatibility).

export struct Option<T> {
  hasVal: bool;
  val: T;

  fn isSome(self: Option<T>): bool {
    return self.hasVal;
  }

  fn isNone(self: Option<T>): bool {
    return !self.hasVal;
  }

  fn unwrapOr(self: Option<T>, fallback: T): T {
    return self.hasVal ? self.val : fallback;
  }

  fn unwrap(self: Option<T>): T {
    return self.val;
  }

  fn expect(self: Option<T>): T {
    if (!self.hasVal) {
      callIndirect1(0x7FFFFFFF as usize, 0);
    }
    return self.val;
  }

  fn unwrapOrTrap(self: Option<T>): T {
    return self.expect();
  }
}

export struct Result<T> {
  ok: bool;
  val: T;
  err: i32;

  fn isOk(self: Result<T>): bool {
    return self.ok;
  }

  fn isErr(self: Result<T>): bool {
    return !self.ok;
  }

  fn unwrapOr(self: Result<T>, fallback: T): T {
    return self.ok ? self.val : fallback;
  }

  fn unwrap(self: Result<T>): T {
    return self.val;
  }

  fn unwrapErr(self: Result<T>): i32 {
    return self.err;
  }

  fn expect(self: Result<T>): T {
    if (!self.ok) {
      callIndirect1(0x7FFFFFFF as usize, 0);
    }
    return self.val;
  }

  fn unwrapOrTrap(self: Result<T>): T {
    return self.expect();
  }
}

export fn optSome<T>(v: T): Option<T> {
  return Option<T> { hasVal: true, val: v };
}

export fn optNone<T>(defaultVal: T): Option<T> {
  return Option<T> { hasVal: false, val: defaultVal };
}

export fn resOk<T>(v: T): Result<T> {
  return Result<T> { ok: true, val: v, err: 0 };
}

export fn resErr<T>(zeroVal: T, code: i32): Result<T> {
  return Result<T> { ok: false, val: zeroVal, err: code };
}

// --- Backward-compatible concrete Option/Result types & helpers ---

export struct OptI32 {
  isSome: bool;
  val: i32;
}

export struct OptF64 {
  isSome: bool;
  val: f64;
}

export struct ResI32 {
  isOk: bool;
  val: i32;
  errCode: i32;
}

export struct ResF64 {
  isOk: bool;
  val: f64;
  errCode: i32;
}

export fn optI32Some(v: i32): OptI32 {
  return OptI32 { isSome: true, val: v };
}

export fn optI32None(): OptI32 {
  return OptI32 { isSome: false, val: 0 };
}

export fn optI32Or(o: OptI32, fallback: i32): i32 {
  return o.isSome ? o.val : fallback;
}

export fn optF64Some(v: f64): OptF64 {
  return OptF64 { isSome: true, val: v };
}

export fn optF64None(): OptF64 {
  return OptF64 { isSome: false, val: 0.0 };
}

export fn optF64Or(o: OptF64, fallback: f64): f64 {
  return o.isSome ? o.val : fallback;
}

export fn resI32Ok(v: i32): ResI32 {
  return ResI32 { isOk: true, val: v, errCode: 0 };
}

export fn resI32Err(code: i32): ResI32 {
  return ResI32 { isOk: false, val: 0, errCode: code };
}

export fn resI32UnwrapOr(r: ResI32, fallback: i32): i32 {
  return r.isOk ? r.val : fallback;
}

export fn resF64Ok(v: f64): ResF64 {
  return ResF64 { isOk: true, val: v, errCode: 0 };
}

export fn resF64Err(code: i32): ResF64 {
  return ResF64 { isOk: false, val: 0.0, errCode: code };
}

export fn resF64UnwrapOr(r: ResF64, fallback: f64): f64 {
  return r.isOk ? r.val : fallback;
}
