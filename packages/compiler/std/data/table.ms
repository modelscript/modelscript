// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Static (unboxed @no_gc) & Dynamic (MsValue) Tabular Dataset Runtime.
import { stdAlloc } from "../alloc/arena";

export struct DataTable {
  cap: i32;
  len: i32;
  rowSize: i32;
  dataPtr: usize;
  isDyn: i32;
}

export function tableNew(cap: i32, rowSize: i32): usize {
  let c: i32 = cap > 4 ? cap : 16;
  let rs: i32 = rowSize > 0 ? rowSize : 4;
  let tp: usize = stdAlloc(sizeof(DataTable));
  let t: DataTable = changetype<DataTable>(tp);
  t.cap = c;
  t.len = 0;
  t.rowSize = rs;
  t.dataPtr = stdAlloc(c * rs);
  t.isDyn = 0;
  return tp;
}

export function dynTableNew(cap: i32): usize {
  let tp: usize = tableNew(cap, 8);
  changetype<DataTable>(tp).isDyn = 1;
  return tp;
}

export function tableLen(tp: usize): i32 {
  return tp != 0 ? changetype<DataTable>(tp).len : 0;
}

export function tableRowsPtr(tp: usize): usize {
  return tp != 0 ? changetype<DataTable>(tp).dataPtr : 0;
}

export function tablePushI32(tp: usize, v: i32): void {
  if (tp == 0) return;
  let t: DataTable = changetype<DataTable>(tp);
  if (t.len >= t.cap) return;
  store<i32>(t.dataPtr + ((t.len * t.rowSize) as usize), v);
  t.len += 1;
}

export function tablePushF64(tp: usize, v: f64): void {
  if (tp == 0) return;
  let t: DataTable = changetype<DataTable>(tp);
  if (t.len >= t.cap) return;
  store<f64>(t.dataPtr + ((t.len * t.rowSize) as usize), v);
  t.len += 1;
}

export function tablePushPtr(tp: usize, p: usize): void {
  if (tp == 0) return;
  let t: DataTable = changetype<DataTable>(tp);
  if (t.len >= t.cap) return;
  store<i64>(t.dataPtr + ((t.len * t.rowSize) as usize), p as i64);
  t.len += 1;
}

export function tableGetI32(tp: usize, idx: i32): i32 {
  if (tp == 0) return 0;
  let t: DataTable = changetype<DataTable>(tp);
  if (idx < 0 || idx >= t.len) return 0;
  return load<i32>(t.dataPtr + ((idx * t.rowSize) as usize));
}

export function tableGetF64(tp: usize, idx: i32): f64 {
  if (tp == 0) return 0.0;
  let t: DataTable = changetype<DataTable>(tp);
  if (idx < 0 || idx >= t.len) return 0.0;
  return load<f64>(t.dataPtr + ((idx * t.rowSize) as usize));
}

export function tableGetPtr(tp: usize, idx: i32): usize {
  if (tp == 0) return 0;
  let t: DataTable = changetype<DataTable>(tp);
  if (idx < 0 || idx >= t.len) return 0;
  return load<i64>(t.dataPtr + ((idx * t.rowSize) as usize)) as usize;
}
