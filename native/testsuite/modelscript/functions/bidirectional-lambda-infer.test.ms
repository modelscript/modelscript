// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S14 Track 2C: Bidirectional lambda parameter inference and empty collection inference.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { StringView } from "@modelscript/std/text/string-view";

function applyPair(a: i32, b: i32, f: (i32, i32) => i32): i32 {
  return f(a, b);
}

function emptyVecRet(): Vector<i32> {
  return [];
}

function emptySliceRet(): Slice<i32> {
  return [];
}

function emptyMapRet(): HashMap<StringView, i32> {
  return {};
}

class Sink {
  tag: i32;

  constructor(tag: i32) {
    this.tag = tag;
  }

  takeVec(v: Vector<i32>): i32 {
    return v.len as i32;
  }

  takeSlice(s: Slice<i32>): i32 {
    return s.len as i32;
  }

  takeMap(m: HashMap<StringView, i32>): i32 {
    return m.len as i32;
  }
}

export function test_bidirectional_lambda_infer(): i32 {
  arenaInit(4);
  let v = new Vector<i32>(8);
  v.push(-2);
  v.push(3);
  v.push(0);
  v.push(5);
  v.push(-1);

  // Unannotated lambda on generic Vector<i32>.filter / map / forEach
  let pos = v.filter(x => x > 0);
  if (pos.len != 2) return 1;
  if (pos[0] != 3 || pos[1] != 5) return 2;

  let doubled = pos.map(x => x * 2);
  if (doubled.len != 2) return 3;
  if (doubled[0] != 6 || doubled[1] != 10) return 4;

  let sum = 0;
  doubled.forEach(x => {
    sum += x;
  });
  if (sum != 16) return 5;

  // Higher-order function with two unannotated lambda params
  let combined = applyPair(14, 28, (a, b) => a + b);
  if (combined != 42) return 6;

  // Also test f64 Vector<f64> to prove T is substituted (not defaulting to i32)
  let vf = new Vector<f64>(4);
  vf.push(1.5);
  vf.push(2.5);
  vf.push(0.5);
  let bigF = vf.filter(x => x > 1.0);
  if (bigF.len != 2) return 7;
  if (bigF[0] != 1.5 || bigF[1] != 2.5) return 8;

  return 0;
}

export function test_empty_collection_infer(): i32 {
  arenaInit(4);
  let rv = emptyVecRet();
  if (rv.len != 0) return 1;
  rv.push(7);
  if (rv.len != 1 || rv[0] != 7) return 2;

  let rs = emptySliceRet();
  if (rs.len != 0) return 3;

  let rm = emptyMapRet();
  if (rm.len != 0) return 4;
  rm.put("k", 9);
  if (rm.getOr("k", -1) != 9) return 5;

  // Method call arguments with empty [] and {}
  let sink = new Sink(1);
  if (sink.takeVec([]) != 0) return 6;
  if (sink.takeSlice([]) != 0) return 7;
  if (sink.takeMap({}) != 0) return 8;

  return 0;
}
