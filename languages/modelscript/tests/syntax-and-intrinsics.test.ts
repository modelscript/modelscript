// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { ModelScriptCompiler, ModelScriptErrorCode } from "../src/index.js";

test("Milestone 2: AssemblyScript-class Syntax, Types, Control Flow & Intrinsics", async (t) => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  await t.test("bitwise, shift, compound assignment, and hex/binary/octal literals in WASM & JS", async () => {
    const code = `
      function bitOps(a: i32, b: u32): i32 {
        let mask: i32 = 0xFF;
        let bits: i32 = 0b1010_0000;
        let oct: i32 = 0o17;
        let x: i32 = ((a & mask) | 0b1010) ^ oct;
        x <<= 2;
        x >>= 1;
        let u: u32 = b >>> 4;
        u |= 0x10;
        u &= 0xFF;
        let rem: i32 = x % 7;
        return x + (u as i32) + rem + (0xdead & 0x0f);
      }
    `;
    const cleanCode = code.replace("0b1010_0000", "0b10100000");
    assert.deepEqual(compiler.lint(cleanCode), []);
    const wasmRes = await compiler.executeWasm(cleanCode, "bitOps", [0x123, 0xf0000000 | 0]);
    const msxJsRes = compiler.executeJs(`${cleanCode}\nreturn bitOps(0x123, 0xf0000000 | 0);`);
    const refFn = new Function(`
      function bitOps(a, b) {
        let mask = 0xFF;
        let bits = 0b10100000;
        let oct = 0o17;
        let x = (((a & mask) | 0b1010) ^ oct) | 0;
        x = (x << 2) | 0;
        x = (x >> 1) | 0;
        let u = (b >>> 4) >>> 0;
        u = (u | 0x10) >>> 0;
        u = (u & 0xFF) >>> 0;
        let rem = (x % 7) | 0;
        return (x + (u | 0) + rem + (0xdead & 0x0f)) | 0;
      }
      return bitOps(0x123, 0xf0000000 | 0);
    `);
    const expected = refFn();
    assert.equal(wasmRes, expected);
    assert.equal(msxJsRes, expected);
  });

  await t.test("i8, u8, i16, u16 narrowing casts and @unmanaged struct layouts", async () => {
    const code = `
      @unmanaged
      struct PackedHeader {
        tag: u8;
        offset: i8;
        flags: u16;
        delta: i16;
        value: f64;
      }

      function testSub32(raw: i32): i32 {
        let a: i8 = (raw as i8);
        let b: u8 = (raw as u8);
        let c: i16 = (raw as i16);
        let d: u16 = (raw as u16);
        let h = new PackedHeader(b, a, d, c, 2.5);
        return (h.tag as i32) + (h.offset as i32) + (h.flags as i32) + (h.delta as i32) + (h.value as i32);
      }
    `;
    assert.deepEqual(compiler.lint(code), []);
    const res = await compiler.executeWasm(code, "testSub32", [0x1234abcd]);
    // 0xcd = 205 (u8), -51 (i8); 0xabcd = 43981 (u16), -21555 (i16); value = 2
    assert.equal(res, 205 + -51 + 43981 + -21555 + 2);
  });

  await t.test(
    "ternary ?:, prefix/postfix ++/--, break, continue in for/while, and switch with fallthrough",
    async () => {
      const code = `
      function controlFlow(limit: i32, mode: i32): i32 {
        let sum: i32 = 0;
        for (let i: i32 = 0; i < limit; i++) {
          if ((i & 1) == 0) {
            continue;
          }
          if (i > 7) {
            break;
          }
          sum += i;
        }
        let k: i32 = 10;
        let post: i32 = k++;
        let pre: i32 = ++k;
        let tern: i32 = (post == 10 && pre == 12) ? 100 : -100;

        let sw: i32 = 0;
        switch (mode) {
          case 1:
            sw += 10;
          case 2:
            sw += 20;
            break;
          case 3:
            sw += 30;
            break;
          default:
            sw += 5;
            break;
        }
        return sum + tern + sw;
      }
    `;
      assert.deepEqual(compiler.lint(code), []);
      // limit=10 -> odd i <= 7: 1+3+5+7 = 16; tern = 100; mode=1 falls through case 1 -> case 2: 10+20 = 30
      assert.equal(await compiler.executeWasm(code, "controlFlow", [10, 1]), 16 + 100 + 30);
      // mode=2 -> 20
      assert.equal(await compiler.executeWasm(code, "controlFlow", [10, 2]), 16 + 100 + 20);
      // mode=99 -> default 5
      assert.equal(await compiler.executeWasm(code, "controlFlow", [10, 99]), 16 + 100 + 5);
    },
  );

  await t.test("module-level let and const globals persist across function calls", async () => {
    const code = `
      const SCALE: i32 = 3;
      let counter: i32 = 10;

      export function bump(delta: i32): i32 {
        counter += delta * SCALE;
        return counter;
      }

      export function readCounter(): i32 {
        return counter;
      }
    `;
    assert.deepEqual(compiler.lint(code), []);
    const wasmBytes = await compiler.compileToWasm(code);
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    const bump = instance.exports["bump"] as (d: number) => number;
    const readCounter = instance.exports["readCounter"] as () => number;
    assert.equal(readCounter(), 10);
    assert.equal(bump(4), 22);
    assert.equal(bump(2), 28);
    assert.equal(readCounter(), 28);
  });

  await t.test("load<T>, store<T>, memory.fill, memory.copy, memory.size/grow, and Math.* intrinsics", async () => {
    const code = `
      export function testMemoryAndMath(ptr: usize): f64 {
        let pages: i32 = memory.size();
        if (pages < 2) {
          memory.grow(1);
        }
        memory.fill(ptr, 0, 64);
        store<f64>(ptr, -16.0);
        store<f64>(ptr, 9.0, 8);
        memory.copy(ptr + 32, ptr, 16);

        let a: f64 = Math.abs(load<f64>(ptr));
        let b: f64 = Math.sqrt(load<f64>(ptr, 40));
        let c: f64 = Math.cos(0.0) + Math.sin(Math.PI / 2.0);
        return a + b + c + (memory.size() as f64);
      }
    `;
    assert.deepEqual(compiler.lint(code), []);
    const res = await compiler.executeWasm(code, "testMemoryAndMath", [1024]);
    // | -16 | = 16, sqrt(9) = 3, cos(0) + sin(pi/2) = 2, memory.size = 2 => 23
    assert.ok(Math.abs(res - 23.0) < 1e-9, `Expected 23, got ${res}`);
  });

  await t.test("linter flags invalid break/continue and bitwise operators on floats", () => {
    const badBreak = `
      function f(): i32 {
        break;
        continue;
        return 0;
      }
    `;
    const breakDiags = compiler.lint(badBreak);
    assert.equal(breakDiags.filter((d) => d.code === ModelScriptErrorCode.INVALID_BREAK_CONTINUE.code).length, 2);

    const badBitwise = `
      function g(a: f64, b: f64): f64 {
        return a & b;
      }
    `;
    const bitDiags = compiler.lint(badBitwise);
    assert.ok(bitDiags.some((d) => d.code === ModelScriptErrorCode.INVALID_BINARY_OPERAND.code));
  });
});
