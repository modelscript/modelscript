// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ModelScriptCompiler } from "../src/index.js";

test("Milestone 1: Multi-File Modules, Exports, Re-exports & WASM Host Imports", async (t) => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  await t.test(
    "links multi-file virtual project with aliases, re-exports, structs, and private helper isolation",
    async () => {
      const files: Record<string, string> = {
        "math/vec.msx": `
        export @unmanaged struct Vec2 {
          x: f64;
          y: f64;
        }

        function helper(v: f64): f64 {
          return v * 2.0;
        }

        export function dot(a: Vec2, b: Vec2): f64 {
          return a.x * b.x + a.y * b.y;
        }

        export function doubledX(a: Vec2): f64 {
          return helper(a.x);
        }
      `,
        "math/index.msx": `
        export { Vec2, dot as dotProduct, doubledX } from "./vec.msx";
      `,
        "main.msx": `
        import { Vec2, dotProduct, doubledX } from "./math/index.msx";

        function helper(v: f64): f64 {
          return v + 100.0;
        }

        export function run(): f64 {
          let a = new Vec2(3.0, 4.0);
          let b = new Vec2(5.0, 6.0);
          return dotProduct(a, b) + doubledX(a) + helper(1.0);
        }
      `,
      };

      const diags = compiler.lintProject("main.msx", { files });
      assert.deepEqual(diags, [], `Expected zero lint errors, got: ${JSON.stringify(diags)}`);

      // dot(3,4 . 5,6) = 15 + 24 = 39; doubledX(a) = 6; main.helper(1) = 101 => 146
      const wasmRes = await compiler.executeProjectWasm("main.msx", "run", [], { files });
      assert.equal(wasmRes, 146);

      // JS bundle parity
      const { js } = compiler.compileProjectToJs("main.msx", { files });
      const cleanJs = js.replace(/^export\s+/gm, "");
      const fn = new Function(`${cleanJs}\nreturn run();`);
      assert.equal(fn(), 146);
    },
  );

  await t.test("emits WASM host imports from @external declare function and invokes host callback", async () => {
    const logged: number[] = [];
    const code = `
      @external("env", "logValue")
      declare function logValue(v: i32): void;

      export function computeAndLog(x: i32): i32 {
        let y: i32 = x * 7;
        logValue(y);
        return y + 1;
      }
    `;

    assert.deepEqual(compiler.lint(code), []);
    const wat = compiler.compileToWat(code);
    assert.ok(wat.includes('(import "env" "logValue" (func $logValue (param i32)))'));

    const res = await compiler.executeWasm(code, "computeAndLog", [6], {
      env: {
        logValue: (v: number) => logged.push(v),
      },
    });
    assert.equal(res, 43);
    assert.deepEqual(logged, [42]);
  });

  await t.test("compiles real multi-file example 05-cyber-physical-quadrotor/controller.msx to WASM", async () => {
    const controllerPath = fileURLToPath(
      new URL("../examples/05-cyber-physical-quadrotor/controller.msx", import.meta.url),
    );
    const diags = compiler.lintProject(controllerPath);
    assert.deepEqual(diags, []);

    const wasmBytes = await compiler.compileProjectToWasm(controllerPath);
    const { instance } = await WebAssembly.instantiate(wasmBytes);
    assert.equal(typeof instance.exports["computeRotorRpmCommand"], "function");

    // Populate QuadParams (40 bytes) at ptr=1024 and AltitudeGains (16 bytes) at ptr=1088 in linear memory
    const memory = instance.exports["memory"] as WebAssembly.Memory;
    const view = new DataView(memory.buffer);
    // QuadParams: massKg=1.5, gravity=9.81, thrustCoeff=0.0001, dragCoeff=0.01, maxRotorRpm=8000
    view.setFloat64(1024, 1.5, true);
    view.setFloat64(1032, 9.81, true);
    view.setFloat64(1040, 0.0001, true);
    view.setFloat64(1048, 0.01, true);
    view.setFloat64(1056, 8000, true);
    // AltitudeGains: kp=12.0, kd=4.0
    view.setFloat64(1088, 12.0, true);
    view.setFloat64(1096, 4.0, true);

    const fn = instance.exports["computeRotorRpmCommand"] as (
      pPtr: number,
      gPtr: number,
      targetZ: number,
      z: number,
      vz: number,
    ) => number;
    const rpm = fn(1024, 1088, 10.0, 8.0, 0.5);
    // hover = 14.715, thrustCmd = 14.715 + 24 - 2 = 36.715, rpmSq = 36.715 / 0.0004 = 91787.5, estRpm = 22.946875
    assert.ok(Math.abs(rpm - 22.946875) < 1e-6, `Expected 22.946875, got ${rpm}`);
  });
});
