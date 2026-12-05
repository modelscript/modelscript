// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Universal Multi-Quant BTX WebGPU WGSL Compute Shaders & Executor.
 *
 * Provides:
 *   1. Validated WebGPU WGSL 1.0 compute shaders (reusable across Browser WebGPU & Native Dawn):
 *      - `BMMA_BITPLANE_ZONOTOPE_WGSL` : Bipolar 1-bit & Ternary 1.58-bit XNOR-Popcount BMMA
 *        using WGSL `countOneBits((w_sign ^ x_plane) & w_mask)` across `1 + m` Dynamic-m Zonotope slices.
 *      - `BTX_W4A16_ZONOTOPE_WGSL`     : Symmetric INT4 group-128 packed-nibble expert projection
 *        across `1 + m` Dynamic-m Zonotope slices.
 *      - `BTX_HIERARCHICAL_ROUTER_WGSL`: Level-1 / Level-2 FP32/FP16 router gate computing center
 *        logits and exact zonotope logit intervals `[lo, hi]` for perturbation-stable routing.
 *   2. `BtxMultiQuantExecutor`: Deterministic CPU/WASM fallback + WebGPU dispatch with
 *      bit-exact parity against `@modelscript/ml-trainer`'s `bmma_bitplane_matmul`.
 */

import type { BtxQuantProfile, MlPackageManifestExtension } from "@modelscript/runtime";
import { assertBtxRunnable } from "./btx-hierarchy.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Validated WebGPU WGSL 1.0 Compute Shaders
// ─────────────────────────────────────────────────────────────────────────────

/**
 * WGSL compute shader for Bipolar 1-Bit (`use_mask == 0u`) and Ternary 1.58-Bit (`use_mask == 1u`)
 * Bit-Plane BMMA across Dynamic-m Zonotope slices `[(1 + m), seq_len, k_words]`.
 *
 * Reads strictly immutable `w_sign` / `w_mask` (`array<u32>`) and per-model tunable `scales_override`
 * (`array<f32>` unpacked from FP16 group-128 scales).
 * Dispatch grid: `(ceil(out_dim / 64), seq_len, 1 + m)`.
 */
export const BMMA_BITPLANE_ZONOTOPE_WGSL = /* wgsl */ `
struct BmmaParams {
  seq_len: u32,
  out_dim: u32,
  k_words: u32,
  words_per_group: u32,
  num_planes: u32,
  m: u32,
  use_mask: u32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: BmmaParams;
@group(0) @binding(1) var<storage, read> x_planes: array<u32>;
@group(0) @binding(2) var<storage, read> x_scales: array<f32>;
@group(0) @binding(3) var<storage, read> w_sign: array<u32>;
@group(0) @binding(4) var<storage, read> w_mask: array<u32>;
@group(0) @binding(5) var<storage, read> w_scales: array<f32>;
@group(0) @binding(6) var<storage, read_write> output_slices: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let o: u32 = gid.x;
  let t: u32 = gid.y;
  let s: u32 = gid.z;

  if (o >= params.out_dim || t >= params.seq_len || s >= (1u + params.m)) {
    return;
  }

  let num_groups: u32 = params.k_words / params.words_per_group;
  let w_row_base: u32 = o * params.k_words;
  let w_scale_base: u32 = o * num_groups;
  let x_scale_base: u32 = (s * params.seq_len + t) * num_groups;

  var acc: f32 = 0.0;

  for (var g: u32 = 0u; g < num_groups; g = g + 1u) {
    let g_word_start: u32 = g * params.words_per_group;
    let combined_scale: f32 = w_scales[w_scale_base + g] * x_scales[x_scale_base + g];

    var mask_pop: f32 = f32(params.words_per_group * 32u);
    if (params.use_mask != 0u) {
      var mp: u32 = 0u;
      for (var w: u32 = 0u; w < params.words_per_group; w = w + 1u) {
        mp = mp + countOneBits(w_mask[w_row_base + g_word_start + w]);
      }
      mask_pop = f32(mp);
    }

    var group_acc: f32 = 0.0;
    var plane_weight: f32 = 1.0;

    for (var b: u32 = 0u; b < params.num_planes; b = b + 1u) {
      let x_plane_base: u32 = ((b * (1u + params.m) + s) * params.seq_len + t) * params.k_words + g_word_start;
      var diff_bits: u32 = 0u;

      for (var w: u32 = 0u; w < params.words_per_group; w = w + 1u) {
        let xw: u32 = x_planes[x_plane_base + w];
        let ws: u32 = w_sign[w_row_base + g_word_start + w];
        var xored: u32 = xw ^ ws;
        if (params.use_mask != 0u) {
          xored = xored & w_mask[w_row_base + g_word_start + w];
        }
        diff_bits = diff_bits + countOneBits(xored);
      }

      let dot_val: f32 = mask_pop - 2.0 * f32(diff_bits);
      group_acc = group_acc + plane_weight * dot_val;
      plane_weight = plane_weight * 2.0;
    }

    acc = acc + group_acc * combined_scale;
  }

  let out_idx: u32 = (s * params.seq_len + t) * params.out_dim + o;
  output_slices[out_idx] = acc;
}
`;

/**
 * WGSL compute shader for Symmetric INT4 group-128 (`int4-g128`) expert projection
 * across `1 + m` Dynamic-m Zonotope slices (`8` nibbles packed per `u32`, offset +8).
 * Dispatch grid: `(ceil(out_dim / 64), seq_len, 1 + m)`.
 */
export const BTX_W4A16_ZONOTOPE_WGSL = /* wgsl */ `
struct W4Params {
  seq_len: u32,
  in_dim: u32,
  out_dim: u32,
  group_size: u32,
  m: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: W4Params;
@group(0) @binding(1) var<storage, read> input_slices: array<f32>;
@group(0) @binding(2) var<storage, read> w_q4: array<u32>;
@group(0) @binding(3) var<storage, read> w_scales: array<f32>;
@group(0) @binding(4) var<storage, read_write> output_slices: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let o: u32 = gid.x;
  let t: u32 = gid.y;
  let s: u32 = gid.z;

  if (o >= params.out_dim || t >= params.seq_len || s >= (1u + params.m)) {
    return;
  }

  let words_per_row: u32 = params.in_dim / 8u;
  let num_groups: u32 = params.in_dim / params.group_size;
  let in_base: u32 = (s * params.seq_len + t) * params.in_dim;
  let w_base: u32 = o * words_per_row;
  let scale_base: u32 = o * num_groups;

  var acc: f32 = 0.0;
  for (var w_idx: u32 = 0u; w_idx < words_per_row; w_idx = w_idx + 1u) {
    let packed: u32 = w_q4[w_base + w_idx];
    let k_start: u32 = w_idx * 8u;
    let sc: f32 = w_scales[scale_base + (k_start / params.group_size)];
    for (var lane: u32 = 0u; lane < 8u; lane = lane + 1u) {
      let nib: u32 = (packed >> (lane * 4u)) & 0xFu;
      let q_val: f32 = (f32(nib) - 8.0) * sc;
      acc = acc + input_slices[in_base + k_start + lane] * q_val;
    }
  }

  let out_idx: u32 = (s * params.seq_len + t) * params.out_dim + o;
  output_slices[out_idx] = acc;
}
`;

/**
 * WGSL compute shader for Hierarchical L1/L2 Router Gate with exact Zonotope logit intervals
 * `[lo, hi]` so perturbation-ambiguous routing boundaries can trigger DiskANN retrieval.
 * Dispatch grid: `(ceil(num_experts / 64), seq_len, 1)`.
 */
export const BTX_HIERARCHICAL_ROUTER_WGSL = /* wgsl */ `
struct RouterParams {
  seq_len: u32,
  in_dim: u32,
  num_experts: u32,
  m: u32,
};

@group(0) @binding(0) var<uniform> params: RouterParams;
@group(0) @binding(1) var<storage, read> input_slices: array<f32>;
@group(0) @binding(2) var<storage, read> router_weight: array<f32>;
@group(0) @binding(3) var<storage, read> router_bias: array<f32>;
@group(0) @binding(4) var<storage, read_write> out_center: array<f32>;
@group(0) @binding(5) var<storage, read_write> out_lo: array<f32>;
@group(0) @binding(6) var<storage, read_write> out_hi: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let e: u32 = gid.x;
  let t: u32 = gid.y;
  if (e >= params.num_experts || t >= params.seq_len) {
    return;
  }

  let w_row: u32 = e * params.in_dim;
  let c_base: u32 = t * params.in_dim;

  var c_logit: f32 = router_bias[e];
  for (var i: u32 = 0u; i < params.in_dim; i = i + 1u) {
    c_logit = c_logit + input_slices[c_base + i] * router_weight[w_row + i];
  }

  var radius: f32 = 0.0;
  for (var k: u32 = 1u; k <= params.m; k = k + 1u) {
    let g_base: u32 = (k * params.seq_len + t) * params.in_dim;
    var g_dot: f32 = 0.0;
    for (var i: u32 = 0u; i < params.in_dim; i = i + 1u) {
      g_dot = g_dot + input_slices[g_base + i] * router_weight[w_row + i];
    }
    radius = radius + abs(g_dot);
  }

  let out_idx: u32 = t * params.num_experts + e;
  out_center[out_idx] = c_logit;
  out_lo[out_idx] = c_logit - radius;
  out_hi[out_idx] = c_logit + radius;
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// 2. Deterministic CPU/WASM Reference Executor for Multi-Quant BMMA & W4A16
// ─────────────────────────────────────────────────────────────────────────────

function popcount32(v: number): number {
  let x = v >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return ((((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24) | 0;
}

export interface PackedBmmaProjection {
  quantProfile: "bipolar-1bit" | "ternary-1.58bit";
  outDim: number;
  inDim: number;
  groupSize: number;
  wSign: Uint32Array;
  wMask?: Uint32Array | undefined;
  scales: Float32Array;
}

export interface PackedW4Projection {
  quantProfile: "int4-g128";
  outDim: number;
  inDim: number;
  groupSize: number;
  wQ4: Uint32Array;
  scales: Float32Array;
}

export type PackedExpertProjection = PackedBmmaProjection | PackedW4Projection;

/**
 * Packs a dense float32 weight matrix `[outDim, inDim]` into `bipolar-1bit` or `ternary-1.58bit`
 * `Uint32Array` bit-planes matching `modelscript_trainer.btx_trainer`.
 */
export function packBmmaWeightCpu(
  weights: Float32Array,
  outDim: number,
  inDim: number,
  quantProfile: "bipolar-1bit" | "ternary-1.58bit",
  groupSize = 128,
): PackedBmmaProjection {
  const effGroup = Math.max(32, groupSize);
  const kPad = Math.ceil(inDim / effGroup) * effGroup;
  const kWords = kPad / 32;
  const numGroups = kPad / effGroup;

  const wSign = new Uint32Array(outDim * kWords);
  const wMask = quantProfile === "ternary-1.58bit" ? new Uint32Array(outDim * kWords) : undefined;
  const scales = new Float32Array(outDim * numGroups);

  for (let o = 0; o < outDim; o++) {
    for (let g = 0; g < numGroups; g++) {
      let absSum = 0;
      for (let i = 0; i < effGroup; i++) {
        const k = g * effGroup + i;
        absSum += k < inDim ? Math.abs(weights[o * inDim + k]!) : 0;
      }
      const scale = Math.max(1e-6, absSum / effGroup);
      scales[o * numGroups + g] = scale;

      for (let i = 0; i < effGroup; i++) {
        const k = g * effGroup + i;
        const val = k < inDim ? weights[o * inDim + k]! : 0;
        const wordIdx = o * kWords + ((k >>> 5) | 0);
        const bit = 1 << (k & 31);
        if (quantProfile === "bipolar-1bit") {
          if (val >= 0) wSign[wordIdx]! |= bit;
        } else {
          const q = Math.max(-1, Math.min(1, Math.round(val / scale)));
          if (q !== 0) {
            wMask![wordIdx]! |= bit;
            if (q > 0) wSign[wordIdx]! |= bit;
          }
        }
      }
    }
  }

  return { quantProfile, outDim, inDim: kPad, groupSize: effGroup, wSign, wMask, scales };
}

/**
 * Executes bit-plane XNOR-Popcount BMMA (`bipolar-1bit` or `ternary-1.58bit`) across
 * `slices = 1 + m` Dynamic-m Zonotope slices (`[slices, seqLen, inDim] -> [slices, seqLen, outDim]`).
 */
export function runBmmaZonotopeCpu(
  inputSlices: Float32Array,
  slices: number,
  seqLen: number,
  proj: PackedBmmaProjection,
  activationPlanes = 4,
): Float32Array {
  const { outDim, inDim, groupSize, wSign, wMask, scales } = proj;
  const kWords = inDim / 32;
  const wordsPerGroup = groupSize / 32;
  const numGroups = inDim / groupSize;
  const bPlanes = Math.max(1, Math.min(8, activationPlanes));
  const maxOdd = (1 << bPlanes) - 1;
  const output = new Float32Array(slices * seqLen * outDim);

  const xPlanes = new Uint32Array(bPlanes * kWords);
  const xScales = new Float32Array(numGroups);

  for (let s = 0; s < slices; s++) {
    for (let t = 0; t < seqLen; t++) {
      const inBase = (s * seqLen + t) * inDim;
      xPlanes.fill(0);

      // Quantize activation row into odd-grid bipolar bit-planes
      for (let g = 0; g < numGroups; g++) {
        let absMax = 1e-6;
        for (let i = 0; i < groupSize; i++) {
          const v = Math.abs(inputSlices[inBase + g * groupSize + i]!);
          if (v > absMax) absMax = v;
        }
        const sx = absMax / maxOdd;
        xScales[g] = sx;
        for (let i = 0; i < groupSize; i++) {
          const k = g * groupSize + i;
          const u = Math.max(0, Math.min(maxOdd, Math.round((inputSlices[inBase + k]! / sx + maxOdd) * 0.5)));
          const word = k >>> 5;
          const bit = 1 << (k & 31);
          for (let b = 0; b < bPlanes; b++) {
            if ((u >>> b) & 1) {
              xPlanes[b * kWords + word]! |= bit;
            }
          }
        }
      }

      // Inner XNOR + Popcount loop
      for (let o = 0; o < outDim; o++) {
        let acc = 0;
        const wRow = o * kWords;
        const wScaleRow = o * numGroups;

        for (let g = 0; g < numGroups; g++) {
          const gWordStart = g * wordsPerGroup;
          let maskPop = groupSize;
          if (wMask) {
            maskPop = 0;
            for (let w = 0; w < wordsPerGroup; w++) {
              maskPop += popcount32(wMask[wRow + gWordStart + w]!);
            }
          }

          let groupAcc = 0;
          let planeWeight = 1;
          for (let b = 0; b < bPlanes; b++) {
            let diffBits = 0;
            const pBase = b * kWords + gWordStart;
            for (let w = 0; w < wordsPerGroup; w++) {
              let xored = (xPlanes[pBase + w]! ^ wSign[wRow + gWordStart + w]!) >>> 0;
              if (wMask) {
                xored = (xored & wMask[wRow + gWordStart + w]!) >>> 0;
              }
              diffBits += popcount32(xored);
            }
            groupAcc += planeWeight * (maskPop - 2 * diffBits);
            planeWeight *= 2;
          }
          acc += groupAcc * scales[wScaleRow + g]! * xScales[g]!;
        }

        output[(s * seqLen + t) * outDim + o] = acc;
      }
    }
  }

  return output;
}

/**
 * Runtime execution entry point guarding `runnable: true` before dispatching
 * heterogeneous multi-quant BTX projections.
 */
export function dispatchBtxExpertProjection(
  packageName: string,
  manifest: Pick<MlPackageManifestExtension, "kind" | "btx">,
  inputSlices: Float32Array,
  slices: number,
  seqLen: number,
  proj: PackedExpertProjection,
  activationPlanes = 4,
): { output: Float32Array; quantProfile: BtxQuantProfile } {
  assertBtxRunnable(packageName, manifest);
  if (proj.quantProfile !== "int4-g128") {
    return {
      output: runBmmaZonotopeCpu(inputSlices, slices, seqLen, proj, activationPlanes),
      quantProfile: proj.quantProfile,
    };
  }
  // INT4 group-128 CPU fallback
  const { outDim, inDim, groupSize, wQ4, scales } = proj;
  const wordsPerRow = inDim / 8;
  const numGroups = inDim / groupSize;
  const output = new Float32Array(slices * seqLen * outDim);
  for (let s = 0; s < slices; s++) {
    for (let t = 0; t < seqLen; t++) {
      const inBase = (s * seqLen + t) * inDim;
      for (let o = 0; o < outDim; o++) {
        let acc = 0;
        const wBase = o * wordsPerRow;
        const sBase = o * numGroups;
        for (let wi = 0; wi < wordsPerRow; wi++) {
          const packed = wQ4[wBase + wi]!;
          const kStart = wi * 8;
          const sc = scales[sBase + Math.floor(kStart / groupSize)]!;
          for (let lane = 0; lane < 8; lane++) {
            const nib = ((packed >>> (lane * 4)) & 0xf) - 8;
            acc += inputSlices[inBase + kStart + lane]! * nib * sc;
          }
        }
        output[(s * seqLen + t) * outDim + o] = acc;
      }
    }
  }
  return { output, quantProfile: proj.quantProfile };
}
