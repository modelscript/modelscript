// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 6B: Enum / newtype pointer address-of (`&arr[i]`, `&rec.enumField`) and slice ranges (`ptr[0..n]`).
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { assertEqual } from "@modelscript/std/test/assert";

enum ColumnKind {
  Int64 = 0,
  Float64 = 1,
  Str = 2,
  Bool = 3,
}

newtype TagId = i32;

struct ColumnMeta {
  id: i32;
  kind: ColumnKind;
  tag: TagId;
}

function readKindSlice(kinds: ColumnKind[]): i32 {
  let acc = 0;
  for (let i: isize = 0; i < kinds.len; i += 1) {
    acc = acc * 10 + (kinds[i] as i32);
  }
  return acc;
}

function readTagSlice(tags: TagId[]): i32 {
  let sum = 0;
  for (let i: isize = 0; i < tags.len; i += 1) {
    sum += (tags[i] as i32);
  }
  return sum;
}

export function test_enum_vector_as_slice_and_range(): i32 {
  arenaInit(8);
  let v = new Vector<ColumnKind>(4);
  v.push(ColumnKind.Int64);
  v.push(ColumnKind.Float64);
  v.push(ColumnKind.Str);
  v.push(ColumnKind.Bool);

  let s: ColumnKind[] = v.asSlice();
  if (assertEqual(s.len, 4 as isize) != 0) return 1;
  if (s[0] != ColumnKind.Int64) return 2;
  if (s[1] != ColumnKind.Float64) return 3;
  if (s[2] != ColumnKind.Str) return 4;
  if (s[3] != ColumnKind.Bool) return 5;
  if (assertEqual(readKindSlice(s), 123) != 0) return 6;

  let p: ColumnKind* = v.data;
  let sub: ColumnKind[] = p[1..3];
  if (assertEqual(sub.len, 2 as isize) != 0) return 7;
  if (sub[0] != ColumnKind.Float64) return 8;
  if (sub[1] != ColumnKind.Str) return 9;

  return 0;
}

export function test_enum_and_newtype_address_of_and_slice(): i32 {
  arenaInit(8);
  let v = new Vector<ColumnKind>(4);
  v.push(ColumnKind.Bool);
  v.push(ColumnKind.Str);
  v.push(ColumnKind.Int64);

  let arr: ColumnKind* = v.data;
  let pElem: ColumnKind* = &arr[1];
  unsafe {
    if (*pElem != ColumnKind.Str) return 1;
    *pElem = ColumnKind.Float64;
  }
  if (v.get(1) != ColumnKind.Float64) return 2;

  let rec = ColumnMeta { id: 7, kind: ColumnKind.Str, tag: 42 as TagId };
  let pField: ColumnKind* = &rec.kind;
  unsafe {
    if (*pField != ColumnKind.Str) return 3;
    *pField = ColumnKind.Bool;
  }
  if (rec.kind != ColumnKind.Bool) return 4;

  let pTagField: TagId* = &rec.tag;
  unsafe {
    if (((*pTagField) as i32) != 42) return 5;
    *pTagField = 99 as TagId;
  }
  if ((rec.tag as i32) != 99) return 6;

  let tags = new Vector<TagId>(3);
  tags.push(10 as TagId);
  tags.push(20 as TagId);
  tags.push(30 as TagId);
  let tp: TagId* = tags.data;
  let ts: TagId[] = tp[0..3];
  if (assertEqual(readTagSlice(ts), 60) != 0) return 7;
  let ts2: TagId[] = tags.asSlice();
  if (assertEqual(readTagSlice(ts2), 60) != 0) return 8;

  let pTagElem: TagId* = &tp[2];
  unsafe {
    if (((*pTagElem) as i32) != 30) return 9;
  }

  return 0;
}
