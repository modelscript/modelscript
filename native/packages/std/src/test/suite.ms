// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight test suite runner (`@modelscript/std/test/suite`).
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";

function invokeTestFn(fn: () => i32): i32 {
  return fn();
}

export struct TestCase {
  name: String;
  fn: () => i32;
}

export class TestSuite {
  private cases: Vector<TestCase>;
  private passedCount: i32;
  private failedCount: i32;

  constructor() {
    this.cases = new Vector<TestCase>(8);
    this.passedCount = 0;
    this.failedCount = 0;
  }

  add(name: String, fn: () => i32): void {
    this.cases.push(TestCase { name: name, fn: fn });
  }

  // Runs all registered test cases in order and returns the number of failures.
  run(): i32 {
    this.passedCount = 0;
    this.failedCount = 0;
    for (let i: isize = 0; i < this.cases.len; i += 1) {
      let tc = this.cases.get(i);
      if (invokeTestFn(tc.fn) == 0) {
        this.passedCount += 1;
      } else {
        this.failedCount += 1;
      }
    }
    return this.failedCount;
  }

  passed(): i32 {
    return this.passedCount;
  }

  failed(): i32 {
    return this.failedCount;
  }

  total(): i32 {
    return this.cases.len as i32;
  }
}
