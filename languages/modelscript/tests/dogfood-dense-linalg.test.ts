// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { ModelScriptCompiler } from "../src/index.js";

test("Dogfooding: Dense Linear Algebra & Radix-2 FFT Kernels in ModelScript WASM", async () => {
  const compiler = new ModelScriptCompiler();
  await compiler.init();

  // Ported directly from packages/runtime/assembly/dense_linalg.ts into ModelScript
  const kernelSource = `
    export function dense_matMul(aPtr: usize, bPtr: usize, outPtr: usize, m: i32, k: i32, n: i32): void {
      for (let i: i32 = 0; i < m; i++) {
        for (let j: i32 = 0; j < n; j++) {
          let sum: f64 = 0.0;
          for (let p: i32 = 0; p < k; p++) {
            let aVal: f64 = load<f64>(aPtr + (((i * k + p) as usize) << 3));
            let bVal: f64 = load<f64>(bPtr + (((p * n + j) as usize) << 3));
            sum += aVal * bVal;
          }
          store<f64>(outPtr + (((i * n + j) as usize) << 3), sum);
        }
      }
    }

    export function dense_fftRadix2InPlace(rePtr: usize, imPtr: usize, n: i32, inverse: i32): void {
      if (n <= 1) return;
      let j: i32 = 0;
      for (let i: i32 = 1; i < n; i++) {
        let bit: i32 = n >> 1;
        while ((j & bit) != 0) {
          j ^= bit;
          bit >>= 1;
        }
        j ^= bit;
        if (i < j) {
          let iOff: usize = (i as usize) << 3;
          let jOff: usize = (j as usize) << 3;
          let tr: f64 = load<f64>(rePtr + iOff);
          store<f64>(rePtr + iOff, load<f64>(rePtr + jOff));
          store<f64>(rePtr + jOff, tr);
          let ti: f64 = load<f64>(imPtr + iOff);
          store<f64>(imPtr + iOff, load<f64>(imPtr + jOff));
          store<f64>(imPtr + jOff, ti);
        }
      }

      let sign: f64 = inverse != 0 ? 1.0 : -1.0;
      for (let len: i32 = 2; len <= n; len <<= 1) {
        let half: i32 = len >> 1;
        let angle: f64 = (sign * 2.0 * Math.PI) / (len as f64);
        let wLenRe: f64 = Math.cos(angle);
        let wLenIm: f64 = Math.sin(angle);
        for (let i: i32 = 0; i < n; i += len) {
          let wRe: f64 = 1.0;
          let wIm: f64 = 0.0;
          for (let k: i32 = 0; k < half; k++) {
            let uOff: usize = ((i + k) as usize) << 3;
            let vOff: usize = ((i + k + half) as usize) << 3;
            let vr: f64 = load<f64>(rePtr + vOff);
            let vi: f64 = load<f64>(imPtr + vOff);
            let tRe: f64 = vr * wRe - vi * wIm;
            let tIm: f64 = vr * wIm + vi * wRe;
            let ur: f64 = load<f64>(rePtr + uOff);
            let ui: f64 = load<f64>(imPtr + uOff);
            store<f64>(rePtr + uOff, ur + tRe);
            store<f64>(imPtr + uOff, ui + tIm);
            store<f64>(rePtr + vOff, ur - tRe);
            store<f64>(imPtr + vOff, ui - tIm);
            let nextWRe: f64 = wRe * wLenRe - wIm * wLenIm;
            wIm = wRe * wLenIm + wIm * wLenRe;
            wRe = nextWRe;
          }
        }
      }

      if (inverse != 0) {
        let invN: f64 = 1.0 / (n as f64);
        for (let i: i32 = 0; i < n; i++) {
          let off: usize = (i as usize) << 3;
          store<f64>(rePtr + off, load<f64>(rePtr + off) * invN);
          store<f64>(imPtr + off, load<f64>(imPtr + off) * invN);
        }
      }
    }
  `;

  assert.deepEqual(compiler.lint(kernelSource), []);

  const wasmBytes = await compiler.compileToWasm(kernelSource);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    Math: { sin: Math.sin, cos: Math.cos },
  });
  const memory = instance.exports["memory"] as WebAssembly.Memory;
  const matMul = instance.exports["dense_matMul"] as (
    a: number,
    b: number,
    out: number,
    m: number,
    k: number,
    n: number,
  ) => void;
  const fft = instance.exports["dense_fftRadix2InPlace"] as (
    re: number,
    im: number,
    n: number,
    inverse: number,
  ) => void;

  // 1. Verify dense_matMul: A (2x3) * B (3x2) = C (2x2)
  const f64 = new Float64Array(memory.buffer);
  const aBase = 1024;
  const bBase = 2048;
  const outBase = 3072;
  f64.set([1, 2, 3, 4, 5, 6], aBase / 8);
  f64.set([7, 8, 9, 10, 11, 12], bBase / 8);
  matMul(aBase, bBase, outBase, 2, 3, 2);
  assert.deepEqual(Array.from(f64.subarray(outBase / 8, outBase / 8 + 4)), [58, 64, 139, 154]);

  // 2. Verify dense_fftRadix2InPlace forward + inverse roundtrip
  const reBase = 4096;
  const imBase = 5120;
  const signal = [1.0, 2.0, -1.0, 0.5];
  f64.set(signal, reBase / 8);
  f64.set([0, 0, 0, 0], imBase / 8);

  fft(reBase, imBase, 4, 0);
  // DC bin = sum = 2.5, bin 2 = 1 - 2 - 1 - 0.5 = -2.5
  assert.ok(Math.abs(f64[reBase / 8]! - 2.5) < 1e-12);
  assert.ok(Math.abs(f64[reBase / 8 + 2]! - -2.5) < 1e-12);

  fft(reBase, imBase, 4, 1);
  for (let i = 0; i < 4; i++) {
    assert.ok(Math.abs(f64[reBase / 8 + i]! - signal[i]!) < 1e-12);
    assert.ok(Math.abs(f64[imBase / 8 + i]!) < 1e-12);
  }
});
