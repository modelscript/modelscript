// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation Option<T> (TS `T | null` + `??` coalescing) and Result<T, E> value types.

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
