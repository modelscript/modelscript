// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — GPU-Resident Batched From-Scratch Nano Transformer Trainer.
 *
 * Keeps all Nano-SLM FP32 weights, gradients, AdamW `(m, v)` moments, batched
 * `[B * T, dim]` activations, and loss buffers resident in WebGPU VRAM (`GPUBuffer`s),
 * targeting integrated GPUs such as Intel Arc 140T (Core Ultra 9 285H) or discrete GPUs.
 * Executes a single batched forward + backward + optimizer pass over `M = B * (seqLen - 1)`
 * rows per step (saturating all Xe2/SM execution units) and reads back only 4 bytes/step.
 */

import { type SlmTrainingRecipeV1 } from "@modelscript/runtime";
import {
  computeCosineLr,
  type DataParallelCpuConfig,
  type DataParallelProgress,
  type DataParallelRunResult,
} from "./data-parallel-cpu.js";
import {
  exportNanoSlmToGguf,
  generateOllamaModelfile,
  type GgufQuantFormat,
  type NanoSlmModelConfig,
  validateGgufBinary,
} from "./gguf-ollama.js";
import { GPU_BUFFER_USAGE, GPU_MAP_MODE_READ } from "./ml/webgpu-zonotope-wgsl.js";
import { loadSlmWasm, type SlmWasmHandle } from "./wasm-bridge.js";
import {
  type ActivationBufferPlanSpec,
  type WebGpuBufferLike,
  WebGpuComputeExecutor,
  type WebGpuDeviceLike,
} from "./webgpu-executor.js";
import type { SlmExportArtifacts } from "./webgpu-trainer.js";

/**
 * WGSL 1.0 token embedding forward gather across `[B * T]`:
 * `x_out[t, d] = emb[min(token_ids[t], vocab_size - 1u), d]`.
 * Dispatch grid: `(ceil(dim / 64), total_rows, 1)`.
 */
export const NANO_EMBED_FWD_WGSL = /* wgsl */ `
struct NanoEmbedFwdParams {
  seq_len: u32,
  dim: u32,
  vocab_size: u32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: NanoEmbedFwdParams;
@group(0) @binding(1) var<storage, read> token_ids: array<u32>;
@group(0) @binding(2) var<storage, read> emb_table: array<f32>;
@group(0) @binding(3) var<storage, read_write> x_out: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  let t: u32 = gid.y;
  if (d >= params.dim || t >= params.seq_len) {
    return;
  }
  let tok: u32 = min(token_ids[t], max(params.vocab_size, 1u) - 1u);
  x_out[t * params.dim + d] = emb_table[tok * params.dim + d];
}
`;

/**
 * Race-free embedding gradient scatter-accumulate across `[B * T]`:
 * `grad_emb[v, d] = beta * grad_emb[v, d] + alpha * sum_{t: token_ids[t] == v} grad_x[t, d]`.
 * Dispatch grid: `(ceil(dim / 64), vocab_size, 1)`.
 */
export const NANO_EMBED_BWD_WGSL = /* wgsl */ `
struct NanoEmbedBwdParams {
  seq_len: u32,
  dim: u32,
  vocab_size: u32,
  _pad0: u32,
  alpha: f32,
  beta: f32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: NanoEmbedBwdParams;
@group(0) @binding(1) var<storage, read> token_ids: array<u32>;
@group(0) @binding(2) var<storage, read> grad_x: array<f32>;
@group(0) @binding(3) var<storage, read_write> grad_emb: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  let v: u32 = gid.y;
  if (d >= params.dim || v >= params.vocab_size) {
    return;
  }
  var acc: f32 = 0.0;
  for (var t: u32 = 0u; t < params.seq_len; t = t + 1u) {
    if (token_ids[t] == v) {
      acc = acc + grad_x[t * params.dim + d];
    }
  }
  let idx: u32 = v * params.dim + d;
  grad_emb[idx] = params.alpha * acc + params.beta * grad_emb[idx];
}
`;

/**
 * Element-wise vector add: `out[i] = alpha * a[i] + beta * b[i]`.
 * Dispatch grid: `(ceil(count / 64), 1, 1)`.
 */
export const NANO_VEC_ADD_WGSL = /* wgsl */ `
struct NanoVecAddParams {
  count: u32,
  alpha: f32,
  beta: f32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: NanoVecAddParams;
@group(0) @binding(1) var<storage, read> a: array<f32>;
@group(0) @binding(2) var<storage, read> b: array<f32>;
@group(0) @binding(3) var<storage, read_write> out_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx: u32 = gid.x;
  if (idx >= params.count) {
    return;
  }
  out_buf[idx] = params.alpha * a[idx] + params.beta * b[idx];
}
`;

/**
 * Alias-safe in-place residual accumulation: `dst[i] = alpha * src[i] + beta * dst[i]`.
 * Dispatch grid: `(ceil(count / 64), 1, 1)`.
 */
export const NANO_VEC_ADD_INPLACE_WGSL = /* wgsl */ `
struct NanoVecAddInplaceParams {
  count: u32,
  alpha: f32,
  beta: f32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: NanoVecAddInplaceParams;
@group(0) @binding(1) var<storage, read> src_buf: array<f32>;
@group(0) @binding(2) var<storage, read_write> dst_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx: u32 = gid.x;
  if (idx >= params.count) {
    return;
  }
  dst_buf[idx] = params.alpha * src_buf[idx] + params.beta * dst_buf[idx];
}
`;

/**
 * Batched Rotary Position Embedding (RoPE) forward pass on `[B, seq_len, n_heads, head_dim]`.
 * Uses `pos = (gid.z % seq_len) + pos_offset`.
 * Dispatch grid: `(ceil((head_dim / 2) / 64), n_heads, B * seq_len)`.
 */
export const NANO_ROPE_BATCHED_FWD_WGSL = /* wgsl */ `
struct BatchedRopeParams {
  seq_len: u32,
  n_heads: u32,
  head_dim: u32,
  total_rows: u32,
  rope_base: f32,
  pos_offset: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: BatchedRopeParams;
@group(0) @binding(1) var<storage, read> x_in: array<f32>;
@group(0) @binding(2) var<storage, read_write> y_out: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx: u32 = gid.x;
  let head_idx: u32 = gid.y;
  let row_idx: u32 = gid.z;

  let half_dim: u32 = params.head_dim / 2u;
  if (pair_idx >= half_dim || head_idx >= params.n_heads || row_idx >= params.total_rows) {
    return;
  }

  let local_pos: u32 = row_idx % max(params.seq_len, 1u);
  let pos: f32 = f32(local_pos + params.pos_offset);
  let exponent: f32 = -2.0 * f32(pair_idx) / f32(params.head_dim);
  let inv_freq: f32 = pow(params.rope_base, exponent);
  let angle: f32 = pos * inv_freq;
  let c: f32 = cos(angle);
  let s: f32 = sin(angle);

  let base_idx: u32 = ((row_idx * params.n_heads + head_idx) * params.head_dim) + pair_idx * 2u;
  let x0: f32 = x_in[base_idx];
  let x1: f32 = x_in[base_idx + 1u];

  y_out[base_idx] = x0 * c - x1 * s;
  y_out[base_idx + 1u] = x0 * s + x1 * c;
}
`;

/**
 * Batched Rotary Position Embedding (RoPE) backward pass on `[B, seq_len, n_heads, head_dim]`.
 * Dispatch grid: `(ceil((head_dim / 2) / 64), n_heads, B * seq_len)`.
 */
export const NANO_ROPE_BATCHED_BWD_WGSL = /* wgsl */ `
struct BatchedRopeBwdParams {
  seq_len: u32,
  n_heads: u32,
  head_dim: u32,
  total_rows: u32,
  rope_base: f32,
  pos_offset: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: BatchedRopeBwdParams;
@group(0) @binding(1) var<storage, read> grad_y: array<f32>;
@group(0) @binding(2) var<storage, read_write> grad_x: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx: u32 = gid.x;
  let head_idx: u32 = gid.y;
  let row_idx: u32 = gid.z;

  let half_dim: u32 = params.head_dim / 2u;
  if (pair_idx >= half_dim || head_idx >= params.n_heads || row_idx >= params.total_rows) {
    return;
  }

  let local_pos: u32 = row_idx % max(params.seq_len, 1u);
  let pos: f32 = f32(local_pos + params.pos_offset);
  let exponent: f32 = -2.0 * f32(pair_idx) / f32(params.head_dim);
  let inv_freq: f32 = pow(params.rope_base, exponent);
  let angle: f32 = pos * inv_freq;
  let c: f32 = cos(angle);
  let s: f32 = sin(angle);

  let base_idx: u32 = ((row_idx * params.n_heads + head_idx) * params.head_dim) + pair_idx * 2u;
  let dy0: f32 = grad_y[base_idx];
  let dy1: f32 = grad_y[base_idx + 1u];

  grad_x[base_idx] = dy0 * c + dy1 * s;
  grad_x[base_idx + 1u] = -dy0 * s + dy1 * c;
}
`;

/**
 * Batched Causal Attention forward pass across `[B, seq_len, n_heads, head_dim]`.
 * Saves per-(row, head) log-sum-exp (`m_i + log(l_i)`) into `lse_delta_buf[idx * 2u]`
 * so backward runs in O(T^2) without recomputing softmax normalizers.
 * Dispatch grid: `(ceil(head_dim / 64), n_heads, B * seq_len)`.
 */
export const NANO_CAUSAL_ATTN_BATCHED_FWD_WGSL = /* wgsl */ `
struct BatchedAttnParams {
  seq_len: u32,
  n_heads: u32,
  n_kv_heads: u32,
  head_dim: u32,
  scale: f32,
  total_rows: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: BatchedAttnParams;
@group(0) @binding(1) var<storage, read> q_buf: array<f32>;
@group(0) @binding(2) var<storage, read> k_buf: array<f32>;
@group(0) @binding(3) var<storage, read> v_buf: array<f32>;
@group(0) @binding(4) var<storage, read_write> out_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> lse_delta_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  let q_head: u32 = gid.y;
  let row_idx: u32 = gid.z;

  if (d >= params.head_dim || q_head >= params.n_heads || row_idx >= params.total_rows) {
    return;
  }

  let s_len: u32 = max(params.seq_len, 1u);
  let batch_idx: u32 = row_idx / s_len;
  let q_pos: u32 = row_idx % s_len;
  let batch_base: u32 = batch_idx * s_len;

  let kv_group_size: u32 = max(params.n_heads / max(params.n_kv_heads, 1u), 1u);
  let kv_head: u32 = min(q_head / kv_group_size, params.n_kv_heads - 1u);
  let q_base: u32 = (row_idx * params.n_heads + q_head) * params.head_dim;

  var m_i: f32 = -1.0e30;
  var l_i: f32 = 0.0;
  var acc_v: f32 = 0.0;

  for (var k_pos: u32 = 0u; k_pos <= q_pos; k_pos = k_pos + 1u) {
    let k_row: u32 = batch_base + k_pos;
    let kv_base: u32 = (k_row * params.n_kv_heads + kv_head) * params.head_dim;
    var dot: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot = dot + q_buf[q_base + i] * k_buf[kv_base + i];
    }
    let score: f32 = dot * params.scale;

    let m_new: f32 = max(m_i, score);
    let alpha: f32 = exp(clamp(m_i - m_new, -80.0, 0.0));
    let p: f32 = exp(clamp(score - m_new, -80.0, 0.0));
    l_i = l_i * alpha + p;
    acc_v = acc_v * alpha + p * v_buf[kv_base + d];
    m_i = m_new;
  }

  out_buf[q_base + d] = acc_v / max(l_i, 1.0e-12);
  if (d == 0u) {
    let stat_idx: u32 = (row_idx * params.n_heads + q_head) * 2u;
    lse_delta_buf[stat_idx] = m_i + log(max(l_i, 1.0e-12));
  }
}
`;

/**
 * FlashAttention-2 backward prep kernel: computes per-(row, head) scalar
 * `delta = dot(grad_out, attn_out)` into `lse_delta_buf[pair_idx * 2u + 1u]`.
 * Dispatch grid: `(ceil(total_pairs / 64), 1, 1)` where `total_pairs = B * seq_len * n_heads`.
 */
export const NANO_ATTN_BWD_PREP_WGSL = /* wgsl */ `
struct AttnBwdPrepParams {
  total_pairs: u32,
  head_dim: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: AttnBwdPrepParams;
@group(0) @binding(1) var<storage, read> attn_out: array<f32>;
@group(0) @binding(2) var<storage, read> grad_out: array<f32>;
@group(0) @binding(3) var<storage, read_write> lse_delta_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx: u32 = gid.x;
  if (pair_idx >= params.total_pairs) {
    return;
  }
  let base_off: u32 = pair_idx * params.head_dim;
  var acc: f32 = 0.0;
  for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
    acc = acc + grad_out[base_off + i] * attn_out[base_off + i];
  }
  lse_delta_buf[pair_idx * 2u + 1u] = acc;
}
`;

/**
 * Batched Causal Attention O(T^2) backward pass across `[B, seq_len, n_heads, head_dim]`.
 * Reads precomputed `lse` and `delta` from `lse_delta_buf` (`@binding(5)`) to avoid
 * inner softmax recomputation loops. Uses 8 storage buffers (WebGPU 1.0 baseline compliant).
 * Dispatch grid: `(ceil(head_dim / 64), n_heads, B * seq_len)`.
 */
export const NANO_CAUSAL_ATTN_BATCHED_BWD_WGSL = /* wgsl */ `
struct BatchedAttnBwdParams {
  seq_len: u32,
  n_heads: u32,
  n_kv_heads: u32,
  head_dim: u32,
  scale: f32,
  total_rows: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: BatchedAttnBwdParams;
@group(0) @binding(1) var<storage, read> q_buf: array<f32>;
@group(0) @binding(2) var<storage, read> k_buf: array<f32>;
@group(0) @binding(3) var<storage, read> v_buf: array<f32>;
@group(0) @binding(4) var<storage, read> grad_out_buf: array<f32>;
@group(0) @binding(5) var<storage, read> lse_delta_buf: array<f32>;
@group(0) @binding(6) var<storage, read_write> grad_q_buf: array<f32>;
@group(0) @binding(7) var<storage, read_write> grad_k_buf: array<f32>;
@group(0) @binding(8) var<storage, read_write> grad_v_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  let q_head: u32 = gid.y;
  let row_idx: u32 = gid.z;

  if (d >= params.head_dim || q_head >= params.n_heads || row_idx >= params.total_rows) {
    return;
  }

  let s_len: u32 = max(params.seq_len, 1u);
  let batch_idx: u32 = row_idx / s_len;
  let pos: u32 = row_idx % s_len;
  let batch_base: u32 = batch_idx * s_len;

  let kv_group_size: u32 = max(params.n_heads / max(params.n_kv_heads, 1u), 1u);
  let kv_head: u32 = min(q_head / kv_group_size, params.n_kv_heads - 1u);
  let out_idx: u32 = (row_idx * params.n_heads + q_head) * params.head_dim + d;

  // 1. dQ[batch_idx, pos, q_head, d] in O(pos)
  let q_base: u32 = (row_idx * params.n_heads + q_head) * params.head_dim;
  let q_stat_idx: u32 = (row_idx * params.n_heads + q_head) * 2u;
  let lse_q: f32 = lse_delta_buf[q_stat_idx];
  let d_val_q: f32 = lse_delta_buf[q_stat_idx + 1u];

  var dq_acc: f32 = 0.0;
  for (var kp: u32 = 0u; kp <= pos; kp = kp + 1u) {
    let kv_base: u32 = ((batch_base + kp) * params.n_kv_heads + kv_head) * params.head_dim;
    var dot_qk: f32 = 0.0;
    var dot_ov: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot_qk = dot_qk + q_buf[q_base + i] * k_buf[kv_base + i];
      dot_ov = dot_ov + grad_out_buf[q_base + i] * v_buf[kv_base + i];
    }
    let prob: f32 = exp(clamp(dot_qk * params.scale - lse_q, -80.0, 0.0));
    let ds: f32 = prob * (dot_ov - d_val_q);
    dq_acc = dq_acc + params.scale * ds * k_buf[kv_base + d];
  }
  grad_q_buf[out_idx] = dq_acc;

  // 2. dK and dV at [batch_idx, pos, kv_head, d] in O(s_len - pos) using saved (lse, delta)
  let kv_pos_base: u32 = (row_idx * params.n_kv_heads + kv_head) * params.head_dim;
  var dk_acc: f32 = 0.0;
  var dv_acc: f32 = 0.0;

  for (var qp: u32 = pos; qp < s_len; qp = qp + 1u) {
    let qp_row: u32 = batch_base + qp;
    let qp_base: u32 = (qp_row * params.n_heads + q_head) * params.head_dim;
    let qp_stat_idx: u32 = (qp_row * params.n_heads + q_head) * 2u;
    let lse_qp: f32 = lse_delta_buf[qp_stat_idx];
    let d_row: f32 = lse_delta_buf[qp_stat_idx + 1u];

    var dot_qk_cur: f32 = 0.0;
    var dot_ov_cur: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot_qk_cur = dot_qk_cur + q_buf[qp_base + i] * k_buf[kv_pos_base + i];
      dot_ov_cur = dot_ov_cur + grad_out_buf[qp_base + i] * v_buf[kv_pos_base + i];
    }
    let prob_cur: f32 = exp(clamp(dot_qk_cur * params.scale - lse_qp, -80.0, 0.0));
    let ds_cur: f32 = prob_cur * (dot_ov_cur - d_row);

    dv_acc = dv_acc + prob_cur * grad_out_buf[qp_base + d];
    dk_acc = dk_acc + params.scale * ds_cur * q_buf[qp_base + d];
  }

  grad_k_buf[out_idx] = dk_acc;
  grad_v_buf[out_idx] = dv_acc;
}
`;

/**
 * Reduces per-row RMSNorm gamma gradients into `grad_gamma[d]`:
 * `grad_gamma[d] = alpha * sum_{r=0..rows-1} grad_gamma_rows[r * dim + d] + beta * grad_gamma[d]`.
 * Dispatch grid: `(ceil(dim / 64), 1, 1)`.
 */
export const NANO_REDUCE_GAMMA_WGSL = /* wgsl */ `
struct NanoReduceGammaParams {
  rows: u32,
  dim: u32,
  alpha: f32,
  beta: f32,
};

@group(0) @binding(0) var<uniform> params: NanoReduceGammaParams;
@group(0) @binding(1) var<storage, read> grad_gamma_rows: array<f32>;
@group(0) @binding(2) var<storage, read_write> grad_gamma: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  if (d >= params.dim) {
    return;
  }
  var acc: f32 = 0.0;
  for (var r: u32 = 0u; r < params.rows; r = r + 1u) {
    acc = acc + grad_gamma_rows[r * params.dim + d];
  }
  grad_gamma[d] = params.alpha * acc + params.beta * grad_gamma[d];
}
`;

/**
 * Reduces per-token losses into a single 4-byte scalar accumulator:
 * `scalar_out[0] = alpha * sum_{i=0..count-1} src[i] + beta * scalar_out[0]`.
 * Dispatch grid: `(1, 1, 1)`.
 */
export const NANO_SCALAR_SUM_WGSL = /* wgsl */ `
struct NanoScalarSumParams {
  count: u32,
  alpha: f32,
  beta: f32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: NanoScalarSumParams;
@group(0) @binding(1) var<storage, read> src: array<f32>;
@group(0) @binding(2) var<storage, read_write> scalar_out: array<f32>;

@compute @workgroup_size(1, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x > 0u) {
    return;
  }
  var acc: f32 = 0.0;
  for (var i: u32 = 0u; i < params.count; i = i + 1u) {
    acc = acc + src[i];
  }
  scalar_out[0] = params.alpha * acc + params.beta * scalar_out[0];
}
`;

export interface GpuNanoTrainerOptions extends DataParallelCpuConfig {
  gpuDevice?: WebGpuDeviceLike | undefined;
  maxChunkMs?: number | undefined;
}

export interface GpuNanoVramStats {
  vramWeightBytes: number;
  vramGradBytes: number;
  vramOptimizerBytes: number;
  vramActivationBytes: number;
  totalVramBytes: number;
  gpuDispatches: number;
  gpuSubmissions: number;
  cpuHeapReadbackBytes: number;
  maxBatchSize: number;
}

interface VramTensorState {
  elemCount: number;
  byteLength: number;
  offsetBytes: number;
  w: WebGpuBufferLike;
  g: WebGpuBufferLike;
  m: WebGpuBufferLike;
  v: WebGpuBufferLike;
}

interface LayerActivationBuffers {
  xIn: WebGpuBufferLike;
  xNorm1: WebGpuBufferLike;
  qRaw: WebGpuBufferLike;
  kRaw: WebGpuBufferLike;
  qRope: WebGpuBufferLike;
  kRope: WebGpuBufferLike;
  vBuf: WebGpuBufferLike;
  attnOut: WebGpuBufferLike;
  lseDeltaBuf: WebGpuBufferLike;
  oProj: WebGpuBufferLike;
  xMid: WebGpuBufferLike;
  xNorm2: WebGpuBufferLike;
  gateBuf: WebGpuBufferLike;
  upBuf: WebGpuBufferLike;
  ffnAct: WebGpuBufferLike;
  downProj: WebGpuBufferLike;
}

interface ScratchActivationBuffers {
  tokenIds: WebGpuBufferLike;
  targetIds: WebGpuBufferLike;
  lossMask: WebGpuBufferLike;
  xCur: WebGpuBufferLike;
  xFinalNorm: WebGpuBufferLike;
  logits: WebGpuBufferLike;
  lossesOut: WebGpuBufferLike;
  scalarLoss: WebGpuBufferLike;
  scalarReadback: WebGpuBufferLike;
  gradLogits: WebGpuBufferLike;
  dX: WebGpuBufferLike;
  dXAlt: WebGpuBufferLike;
  dXResid: WebGpuBufferLike;
  dGammaRows: WebGpuBufferLike;
  dAttnOut: WebGpuBufferLike;
  dQRope: WebGpuBufferLike;
  dKRope: WebGpuBufferLike;
  dQ: WebGpuBufferLike;
  dK: WebGpuBufferLike;
  dV: WebGpuBufferLike;
  dGate: WebGpuBufferLike;
  dUp: WebGpuBufferLike;
  dFfnAct: WebGpuBufferLike;
}

interface LayerTensorGroup {
  attnNorm: VramTensorState;
  attnQ: VramTensorState;
  attnK: VramTensorState;
  attnV: VramTensorState;
  attnOutput: VramTensorState;
  ffnNorm: VramTensorState;
  ffnGate: VramTensorState;
  ffnUp: VramTensorState;
  ffnDown: VramTensorState;
}

function makeU32x4(a: number, b: number, c: number, d: number): Uint8Array {
  const buf = new ArrayBuffer(16);
  const u32 = new Uint32Array(buf);
  u32[0] = a >>> 0;
  u32[1] = b >>> 0;
  u32[2] = c >>> 0;
  u32[3] = d >>> 0;
  return new Uint8Array(buf);
}

function makeGemmUniform(m: number, n: number, k: number, flag: number, alpha: number, beta: number): Uint8Array {
  const buf = new ArrayBuffer(32);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = m >>> 0;
  u32[1] = n >>> 0;
  u32[2] = k >>> 0;
  u32[3] = flag >>> 0;
  f32[4] = alpha;
  f32[5] = beta;
  u32[6] = 0;
  u32[7] = 0;
  return new Uint8Array(buf);
}

function makeU32F32x2U32(u0: number, f1: number, f2: number, u3: number): Uint8Array {
  const buf = new ArrayBuffer(16);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = u0 >>> 0;
  f32[1] = f1;
  f32[2] = f2;
  u32[3] = u3 >>> 0;
  return new Uint8Array(buf);
}

function makeTwoU32TwoF32(u0: number, u1: number, f2: number, f3: number): Uint8Array {
  const buf = new ArrayBuffer(16);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = u0 >>> 0;
  u32[1] = u1 >>> 0;
  f32[2] = f2;
  f32[3] = f3;
  return new Uint8Array(buf);
}

function makeBatchedRopeUniform(
  seqLen: number,
  nHeads: number,
  headDim: number,
  totalRows: number,
  ropeBase: number,
): Uint8Array {
  const buf = new ArrayBuffer(32);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = seqLen >>> 0;
  u32[1] = nHeads >>> 0;
  u32[2] = headDim >>> 0;
  u32[3] = totalRows >>> 0;
  f32[4] = ropeBase;
  u32[5] = 0;
  u32[6] = 0;
  u32[7] = 0;
  return new Uint8Array(buf);
}

function makeBatchedAttnUniform(
  seqLen: number,
  nHeads: number,
  nKvHeads: number,
  headDim: number,
  scale: number,
  totalRows: number,
): Uint8Array {
  const buf = new ArrayBuffer(32);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = seqLen >>> 0;
  u32[1] = nHeads >>> 0;
  u32[2] = nKvHeads >>> 0;
  u32[3] = headDim >>> 0;
  f32[4] = scale;
  u32[5] = totalRows >>> 0;
  u32[6] = 0;
  u32[7] = 0;
  return new Uint8Array(buf);
}

function makeEmbedBwdUniform(seqLen: number, dim: number, vocabSize: number, alpha: number, beta: number): Uint8Array {
  const buf = new ArrayBuffer(32);
  const u32 = new Uint32Array(buf);
  const f32 = new Float32Array(buf);
  u32[0] = seqLen >>> 0;
  u32[1] = dim >>> 0;
  u32[2] = vocabSize >>> 0;
  u32[3] = 0;
  f32[4] = alpha;
  f32[5] = beta;
  u32[6] = 0;
  u32[7] = 0;
  return new Uint8Array(buf);
}

function buildNanoActivationPlan(cfg: NanoSlmModelConfig, maxBatchSize: number): ActivationBufferPlanSpec {
  const totalRows = Math.max(1, maxBatchSize * cfg.seqLen);
  const sd = Math.max(256, totalRows * cfg.dim * 4);
  const sf = Math.max(256, totalRows * cfg.ffnDim * 4);
  const sv = Math.max(256, totalRows * cfg.vocabSize * 4);
  return {
    birth: [0, 1, 2, 3, 4],
    death: [4, 3, 4, 4, 4],
    sizes: [sd, sd, sf, sv, sv],
    align: 256,
  };
}

/**
 * Checks whether WebGPU `navigator.gpu` is present in the runtime.
 */
export function isWebGpuAvailable(): boolean {
  const nav =
    typeof globalThis !== "undefined"
      ? (globalThis.navigator as { gpu?: { requestAdapter?: () => Promise<unknown> } } | undefined)
      : undefined;
  return Boolean(nav?.gpu && typeof nav.gpu.requestAdapter === "function");
}

/**
 * Full WebGPU VRAM-resident batched from-scratch Nano-SLM trainer.
 */
export class GpuResidentNanoTrainer {
  public readonly recipe: SlmTrainingRecipeV1;
  public readonly config: NanoSlmModelConfig;
  public readonly maxBatchSize: number;

  private readonly device: WebGpuDeviceLike;
  private readonly coordinator: SlmWasmHandle;
  private readonly executor: WebGpuComputeExecutor;

  private readonly tokEmbd: VramTensorState;
  private readonly layers: LayerTensorGroup[];
  private readonly outputNorm: VramTensorState;
  private readonly outputHead: VramTensorState;
  private readonly allTensors: VramTensorState[];
  private readonly layerActs: LayerActivationBuffers[];
  private readonly acts: ScratchActivationBuffers;
  private readonly paramCount: number;

  private weightReadbackBuf: WebGpuBufferLike | null = null;
  private bpeTrained = false;
  private adamStep = 0;
  private vramWeightBytes = 0;
  private vramGradBytes = 0;
  private vramOptimizerBytes = 0;
  private vramActivationBytes = 0;
  private cpuHeapReadbackBytes = 0;
  private disposed = false;

  private constructor(
    recipe: SlmTrainingRecipeV1,
    config: NanoSlmModelConfig,
    maxBatchSize: number,
    device: WebGpuDeviceLike,
    coordinator: SlmWasmHandle,
    executor: WebGpuComputeExecutor,
  ) {
    this.recipe = recipe;
    this.config = config;
    this.maxBatchSize = maxBatchSize;
    this.device = device;
    this.coordinator = coordinator;
    this.executor = executor;

    const initialWeights = coordinator.copyWeightsOut();
    this.paramCount = initialWeights.length;
    const allTensors: VramTensorState[] = [];
    let floatOffset = 0;

    const allocTensor = (label: string, elemCount: number): VramTensorState => {
      const initSlice = initialWeights.subarray(floatOffset, floatOffset + elemCount);
      const offsetBytes = floatOffset * 4;
      floatOffset += elemCount;
      const byteLength = Math.max(4, elemCount * 4);
      const w = executor.createStorageBuffer(`nano-w-${label}`, initSlice);
      const g = executor.createStorageBuffer(`nano-g-${label}`, byteLength);
      const m = executor.createStorageBuffer(`nano-m-${label}`, byteLength);
      const v = executor.createStorageBuffer(`nano-v-${label}`, byteLength);
      this.vramWeightBytes += byteLength;
      this.vramGradBytes += byteLength;
      this.vramOptimizerBytes += byteLength * 2;
      const t: VramTensorState = { elemCount, byteLength, offsetBytes, w, g, m, v };
      allTensors.push(t);
      return t;
    };

    const { vocabSize, dim, nLayers, nHeads, ffnDim, seqLen } = config;
    this.tokEmbd = allocTensor("tok_embd", vocabSize * dim);

    const layerGroups: LayerTensorGroup[] = [];
    for (let l = 0; l < nLayers; l++) {
      layerGroups.push({
        attnNorm: allocTensor(`l${l}-attn_norm`, dim),
        attnQ: allocTensor(`l${l}-attn_q`, dim * dim),
        attnK: allocTensor(`l${l}-attn_k`, dim * dim),
        attnV: allocTensor(`l${l}-attn_v`, dim * dim),
        attnOutput: allocTensor(`l${l}-attn_output`, dim * dim),
        ffnNorm: allocTensor(`l${l}-ffn_norm`, dim),
        ffnGate: allocTensor(`l${l}-ffn_gate`, ffnDim * dim),
        ffnUp: allocTensor(`l${l}-ffn_up`, ffnDim * dim),
        ffnDown: allocTensor(`l${l}-ffn_down`, dim * ffnDim),
      });
    }
    this.layers = layerGroups;
    this.outputNorm = allocTensor("output_norm", dim);
    this.outputHead = allocTensor("output", vocabSize * dim);
    this.allTensors = allTensors;

    const allocAct = (label: string, bytes: number): WebGpuBufferLike => {
      const sz = Math.max(4, bytes);
      this.vramActivationBytes += sz;
      return executor.createStorageBuffer(`nano-act-${label}`, sz);
    };

    const maxTotalRows = Math.max(1, maxBatchSize * seqLen);
    const sdBytes = maxTotalRows * dim * 4;
    const sfBytes = maxTotalRows * ffnDim * 4;
    const svBytes = maxTotalRows * vocabSize * 4;
    const sBytes = maxTotalRows * 4;
    const lseDeltaBytes = maxTotalRows * nHeads * 2 * 4;

    const layerActs: LayerActivationBuffers[] = [];
    for (let l = 0; l < nLayers; l++) {
      layerActs.push({
        xIn: allocAct(`l${l}-xIn`, sdBytes),
        xNorm1: allocAct(`l${l}-xNorm1`, sdBytes),
        qRaw: allocAct(`l${l}-qRaw`, sdBytes),
        kRaw: allocAct(`l${l}-kRaw`, sdBytes),
        qRope: allocAct(`l${l}-qRope`, sdBytes),
        kRope: allocAct(`l${l}-kRope`, sdBytes),
        vBuf: allocAct(`l${l}-vBuf`, sdBytes),
        attnOut: allocAct(`l${l}-attnOut`, sdBytes),
        lseDeltaBuf: allocAct(`l${l}-lseDeltaBuf`, lseDeltaBytes),
        oProj: allocAct(`l${l}-oProj`, sdBytes),
        xMid: allocAct(`l${l}-xMid`, sdBytes),
        xNorm2: allocAct(`l${l}-xNorm2`, sdBytes),
        gateBuf: allocAct(`l${l}-gateBuf`, sfBytes),
        upBuf: allocAct(`l${l}-upBuf`, sfBytes),
        ffnAct: allocAct(`l${l}-ffnAct`, sfBytes),
        downProj: allocAct(`l${l}-downProj`, sdBytes),
      });
    }
    this.layerActs = layerActs;

    this.acts = {
      tokenIds: allocAct("tokenIds", sBytes),
      targetIds: allocAct("targetIds", sBytes),
      lossMask: allocAct("lossMask", sBytes),
      xCur: allocAct("xCur", sdBytes),
      xFinalNorm: allocAct("xFinalNorm", sdBytes),
      logits: allocAct("logits", svBytes),
      lossesOut: allocAct("lossesOut", sBytes),
      scalarLoss: allocAct("scalarLoss", 4),
      scalarReadback: executor.createReadbackBuffer("nano-scalar-readback", 4),
      gradLogits: allocAct("gradLogits", svBytes),
      dX: allocAct("dX", sdBytes),
      dXAlt: allocAct("dXAlt", sdBytes),
      dXResid: allocAct("dXResid", sdBytes),
      dGammaRows: allocAct("dGammaRows", sdBytes),
      dAttnOut: allocAct("dAttnOut", sdBytes),
      dQRope: allocAct("dQRope", sdBytes),
      dKRope: allocAct("dKRope", sdBytes),
      dQ: allocAct("dQ", sdBytes),
      dK: allocAct("dK", sdBytes),
      dV: allocAct("dV", sdBytes),
      dGate: allocAct("dGate", sfBytes),
      dUp: allocAct("dUp", sfBytes),
      dFfnAct: allocAct("dFfnAct", sfBytes),
    };
  }

  /**
   * Probes WebGPU (or uses injected `options.gpuDevice`), compiles all batched WGSL
   * forward/backward/optimizer kernels, and uploads initial WASM weights to VRAM.
   */
  public static async create(
    recipe: SlmTrainingRecipeV1,
    options: GpuNanoTrainerOptions = {},
    coordinatorWasm?: SlmWasmHandle,
  ): Promise<GpuResidentNanoTrainer> {
    if (recipe.model.mode !== "nano-scratch") {
      throw new Error("GpuResidentNanoTrainer requires a 'nano-scratch' model configuration.");
    }
    const m = recipe.model;
    const config: NanoSlmModelConfig = {
      vocabSize: m.vocabSize,
      dim: m.dim,
      nLayers: m.nLayers,
      nHeads: m.nHeads,
      // `nano_init` uses full [dim, dim] projections for Q, K, V
      nKvHeads: m.nHeads,
      ffnDim: m.ffnDim,
      seqLen: m.seqLen,
      ropeFreqBase: 10000.0,
      rmsNormEps: 1e-5,
    };
    const maxBatchSize = Math.max(
      1,
      Math.min(16, Math.floor(options.microBatchSize ?? recipe.pretrain?.microBatchSize ?? 8)),
    );

    let device = options.gpuDevice;
    if (!device) {
      const nav =
        typeof globalThis !== "undefined"
          ? (globalThis.navigator as { gpu?: { requestAdapter?: (opts?: unknown) => Promise<unknown> } } | undefined)
          : undefined;
      if (!nav?.gpu || typeof nav.gpu.requestAdapter !== "function") {
        throw new Error("WebGPU navigator.gpu is unavailable in this environment.");
      }
      const adapter = (await nav.gpu.requestAdapter({ powerPreference: "high-performance" })) as {
        requestDevice?: () => Promise<WebGpuDeviceLike>;
      } | null;
      if (!adapter || typeof adapter.requestDevice !== "function") {
        throw new Error("No WebGPU adapter available.");
      }
      device = await adapter.requestDevice();
    }

    const coordinator = coordinatorWasm ?? (await loadSlmWasm(options.wasmUrl));
    const seed = (options.seed ?? 1337) >>> 0;
    coordinator.seedRng(seed || 1, (seed ^ 0x9e3779b9) >>> 0, (seed ^ 0x85ebca6b) >>> 0, (seed ^ 0xc2b2ae35) >>> 0);
    coordinator.bpeInit(config.vocabSize);
    const rc = coordinator.exports.nano_init(
      config.vocabSize,
      config.dim,
      config.nLayers,
      config.nHeads,
      config.ffnDim,
      config.seqLen,
    );
    if (rc < 0) {
      throw new Error(`Coordinator nano_init failed (${rc})`);
    }

    const executor = await WebGpuComputeExecutor.create(device, coordinator, {
      maxChunkMs: options.maxChunkMs ?? 40,
      activationPlan: buildNanoActivationPlan(config, maxBatchSize),
    });
    if (executor.isDeviceLost()) {
      executor.dispose();
      throw new Error("WebGPU device was lost during compute pipeline compilation.");
    }

    await executor.compileExtraPipeline("NANO_EMBED_FWD_WGSL", NANO_EMBED_FWD_WGSL);
    await executor.compileExtraPipeline("NANO_EMBED_BWD_WGSL", NANO_EMBED_BWD_WGSL);
    await executor.compileExtraPipeline("NANO_VEC_ADD_WGSL", NANO_VEC_ADD_WGSL);
    await executor.compileExtraPipeline("NANO_VEC_ADD_INPLACE_WGSL", NANO_VEC_ADD_INPLACE_WGSL);
    await executor.compileExtraPipeline("NANO_ROPE_BATCHED_FWD_WGSL", NANO_ROPE_BATCHED_FWD_WGSL);
    await executor.compileExtraPipeline("NANO_ROPE_BATCHED_BWD_WGSL", NANO_ROPE_BATCHED_BWD_WGSL);
    await executor.compileExtraPipeline("NANO_CAUSAL_ATTN_BATCHED_FWD_WGSL", NANO_CAUSAL_ATTN_BATCHED_FWD_WGSL);
    await executor.compileExtraPipeline("NANO_ATTN_BWD_PREP_WGSL", NANO_ATTN_BWD_PREP_WGSL);
    await executor.compileExtraPipeline("NANO_CAUSAL_ATTN_BATCHED_BWD_WGSL", NANO_CAUSAL_ATTN_BATCHED_BWD_WGSL);
    await executor.compileExtraPipeline("NANO_REDUCE_GAMMA_WGSL", NANO_REDUCE_GAMMA_WGSL);
    await executor.compileExtraPipeline("NANO_SCALAR_SUM_WGSL", NANO_SCALAR_SUM_WGSL);

    return new GpuResidentNanoTrainer(recipe, config, maxBatchSize, device, coordinator, executor);
  }

  public getParamCount(): number {
    return this.paramCount;
  }

  public getWeights(): Float32Array {
    return this.coordinator.copyWeightsOut();
  }

  public getVramStats(): GpuNanoVramStats {
    const execStats = this.executor.getStats();
    return {
      vramWeightBytes: this.vramWeightBytes,
      vramGradBytes: this.vramGradBytes,
      vramOptimizerBytes: this.vramOptimizerBytes,
      vramActivationBytes: this.vramActivationBytes,
      totalVramBytes: this.vramWeightBytes + this.vramGradBytes + this.vramOptimizerBytes + this.vramActivationBytes,
      gpuDispatches: execStats.dispatchCount,
      gpuSubmissions: execStats.chunkSubmitCount,
      cpuHeapReadbackBytes: this.cpuHeapReadbackBytes,
      maxBatchSize: this.maxBatchSize,
    };
  }

  public loadPretrainedBpeMerges(merges: Int32Array | readonly number[]): number {
    const vocabSize = this.coordinator.loadBpeMerges(merges);
    this.bpeTrained = true;
    return vocabSize;
  }

  public ensureTokenizerTrained(texts: readonly string[]): void {
    if (this.bpeTrained) return;
    const corpus = texts.join("\n");
    if (corpus.length > 0) {
      this.coordinator.trainBpe(corpus, this.config.vocabSize);
    }
    this.bpeTrained = true;
  }

  /**
   * Executes one full GPU-resident batched `[batchSize * (seqLen - 1), dim]`
   * forward + backward + AdamW step in a single pass without per-sequence loops.
   * Reads back strictly the 4-byte scalar loss to the CPU heap.
   */
  public async trainStep(
    batchSeqs: Int32Array,
    batchSize: number,
    lr: number,
    weightDecay = 0.01,
  ): Promise<{ loss: number; tokensProcessed: number }> {
    if (this.disposed || this.executor.isDeviceLost()) {
      throw new Error("GpuResidentNanoTrainer device lost or disposed.");
    }

    const effBatch = Math.max(1, Math.min(this.maxBatchSize, Math.floor(batchSize)));
    const { seqLen, vocabSize, dim, nLayers, nHeads, ffnDim } = this.config;
    const ropeFreqBase = this.config.ropeFreqBase ?? 10000.0;
    const rmsNormEps = this.config.rmsNormEps ?? 1e-5;
    const stepLen = Math.max(1, seqLen - 1);
    const totalRows = effBatch * stepLen;
    const headDim = Math.max(2, Math.floor(dim / nHeads));
    const ropeGridX = Math.max(1, Math.ceil(Math.floor(headDim / 2) / 64));
    const attnGridX = Math.max(1, Math.ceil(headDim / 64));
    const attnScale = 1.0 / Math.sqrt(Math.max(1, headDim));
    const invTotalTokens = 1.0 / Math.max(1, totalRows);

    const tokU32 = new Uint32Array(totalRows);
    const tgtU32 = new Uint32Array(totalRows);
    const maskU32 = new Uint32Array(totalRows);
    for (let b = 0; b < effBatch; b++) {
      const seqBase = b * seqLen;
      const rowBase = b * stepLen;
      for (let t = 0; t < stepLen; t++) {
        tokU32[rowBase + t] = (batchSeqs[seqBase + t] ?? 0) >>> 0;
        tgtU32[rowBase + t] = (batchSeqs[seqBase + t + 1] ?? 0) >>> 0;
        maskU32[rowBase + t] = 1;
      }
    }
    this.device.queue.writeBuffer(this.acts.tokenIds, 0, tokU32);
    this.device.queue.writeBuffer(this.acts.targetIds, 0, tgtU32);
    this.device.queue.writeBuffer(this.acts.lossMask, 0, maskU32);

    this.adamStep += 1;

    await this.executor.runChunkedBatch(async () => {
      // ── 1. Batched Embedding Gather [B * T, dim] ──────────────────────────
      this.executor.dispatchCompute(
        "NANO_EMBED_FWD_WGSL",
        "nano-embed-fwd",
        makeU32x4(totalRows, dim, vocabSize, 0),
        [this.acts.tokenIds, this.tokEmbd.w, this.acts.xCur],
        [Math.max(1, Math.ceil(dim / 64)), totalRows, 1],
        true,
      );

      // ── 2. Batched Transformer Layers ─────────────────────────────────────
      let curInBuf = this.acts.xCur;
      for (let l = 0; l < nLayers; l++) {
        const lt = this.layers[l]!;
        const la = this.layerActs[l]!;
        this.executor.copyBufferToBuffer(curInBuf, 0, la.xIn, 0, totalRows * dim * 4);

        await this.executor.dispatchRmsNorm({
          rows: totalRows,
          dim,
          eps: rmsNormEps,
          xIn: la.xIn,
          gamma: lt.attnNorm.w,
          yOut: la.xNorm1,
          deferSubmit: true,
        });

        await this.executor.dispatchMatmulF32({
          m: totalRows,
          n: dim,
          k: dim,
          matA: la.xNorm1,
          matB: lt.attnQ.w,
          matC: la.qRaw,
          transB: true,
          deferSubmit: true,
        });
        await this.executor.dispatchMatmulF32({
          m: totalRows,
          n: dim,
          k: dim,
          matA: la.xNorm1,
          matB: lt.attnK.w,
          matC: la.kRaw,
          transB: true,
          deferSubmit: true,
        });
        await this.executor.dispatchMatmulF32({
          m: totalRows,
          n: dim,
          k: dim,
          matA: la.xNorm1,
          matB: lt.attnV.w,
          matC: la.vBuf,
          transB: true,
          deferSubmit: true,
        });

        this.executor.dispatchCompute(
          "NANO_ROPE_BATCHED_FWD_WGSL",
          `nano-rope-q-l${l}`,
          makeBatchedRopeUniform(stepLen, nHeads, headDim, totalRows, ropeFreqBase),
          [la.qRaw, la.qRope],
          [ropeGridX, nHeads, totalRows],
          true,
        );
        this.executor.dispatchCompute(
          "NANO_ROPE_BATCHED_FWD_WGSL",
          `nano-rope-k-l${l}`,
          makeBatchedRopeUniform(stepLen, nHeads, headDim, totalRows, ropeFreqBase),
          [la.kRaw, la.kRope],
          [ropeGridX, nHeads, totalRows],
          true,
        );

        this.executor.dispatchCompute(
          "NANO_CAUSAL_ATTN_BATCHED_FWD_WGSL",
          `nano-attn-l${l}`,
          makeBatchedAttnUniform(stepLen, nHeads, nHeads, headDim, attnScale, totalRows),
          [la.qRope, la.kRope, la.vBuf, la.attnOut, la.lseDeltaBuf],
          [attnGridX, nHeads, totalRows],
          true,
        );

        await this.executor.dispatchMatmulF32({
          m: totalRows,
          n: dim,
          k: dim,
          matA: la.attnOut,
          matB: lt.attnOutput.w,
          matC: la.oProj,
          transB: true,
          deferSubmit: true,
        });
        this.executor.dispatchCompute(
          "NANO_VEC_ADD_WGSL",
          `nano-res1-l${l}`,
          makeU32F32x2U32(totalRows * dim, 1.0, 1.0, 0),
          [la.xIn, la.oProj, la.xMid],
          [Math.ceil((totalRows * dim) / 64), 1, 1],
          true,
        );

        await this.executor.dispatchRmsNorm({
          rows: totalRows,
          dim,
          eps: rmsNormEps,
          xIn: la.xMid,
          gamma: lt.ffnNorm.w,
          yOut: la.xNorm2,
          deferSubmit: true,
        });

        await this.executor.dispatchMatmulF32({
          m: totalRows,
          n: ffnDim,
          k: dim,
          matA: la.xNorm2,
          matB: lt.ffnGate.w,
          matC: la.gateBuf,
          transB: true,
          deferSubmit: true,
        });
        await this.executor.dispatchMatmulF32({
          m: totalRows,
          n: ffnDim,
          k: dim,
          matA: la.xNorm2,
          matB: lt.ffnUp.w,
          matC: la.upBuf,
          transB: true,
          deferSubmit: true,
        });
        this.executor.dispatchCompute(
          "SWIGLU_FWD_WGSL",
          `nano-swiglu-l${l}`,
          makeU32x4(totalRows * ffnDim, 0, 0, 0),
          [la.gateBuf, la.upBuf, la.ffnAct],
          [Math.ceil((totalRows * ffnDim) / 64), 1, 1],
          true,
        );
        await this.executor.dispatchMatmulF32({
          m: totalRows,
          n: dim,
          k: ffnDim,
          matA: la.ffnAct,
          matB: lt.ffnDown.w,
          matC: la.downProj,
          transB: true,
          deferSubmit: true,
        });
        this.executor.dispatchCompute(
          "NANO_VEC_ADD_WGSL",
          `nano-res2-l${l}`,
          makeU32F32x2U32(totalRows * dim, 1.0, 1.0, 0),
          [la.xMid, la.downProj, this.acts.xCur],
          [Math.ceil((totalRows * dim) / 64), 1, 1],
          true,
        );
        curInBuf = this.acts.xCur;
      }

      // ── 3. Final RMSNorm + LM Head + Mean Cross-Entropy ───────────────────
      await this.executor.dispatchRmsNorm({
        rows: totalRows,
        dim,
        eps: rmsNormEps,
        xIn: curInBuf,
        gamma: this.outputNorm.w,
        yOut: this.acts.xFinalNorm,
        deferSubmit: true,
      });

      await this.executor.dispatchMatmulF32({
        m: totalRows,
        n: vocabSize,
        k: dim,
        matA: this.acts.xFinalNorm,
        matB: this.outputHead.w,
        matC: this.acts.logits,
        transB: true,
        deferSubmit: true,
      });

      const xentUniform = new ArrayBuffer(16);
      new Uint32Array(xentUniform, 0, 2).set([totalRows, vocabSize]);
      new Float32Array(xentUniform, 8, 1).set([invTotalTokens]);
      this.executor.dispatchCompute(
        "MASKED_XENT_LOSS_WGSL",
        "nano-xent",
        new Uint8Array(xentUniform),
        [this.acts.logits, this.acts.targetIds, this.acts.lossMask, this.acts.lossesOut, this.acts.gradLogits],
        [Math.max(1, Math.ceil(totalRows / 64)), 1, 1],
        true,
      );

      this.executor.dispatchCompute(
        "NANO_SCALAR_SUM_WGSL",
        "nano-loss-sum",
        makeU32F32x2U32(totalRows, 1.0, 0.0, 0),
        [this.acts.lossesOut, this.acts.scalarLoss],
        [1, 1, 1],
        true,
      );

      // ── 4. Single-Pass Batched Backward ───────────────────────────────────
      this.executor.dispatchCompute(
        "GEMM_BWD_W_WGSL",
        "nano-bwd-head-w",
        makeGemmUniform(totalRows, vocabSize, dim, 0, 1.0, 0.0),
        [this.acts.gradLogits, this.acts.xFinalNorm, this.outputHead.g],
        [Math.ceil(dim / 16), Math.ceil(vocabSize / 16), 1],
        true,
      );
      this.executor.dispatchCompute(
        "GEMM_BWD_X_WGSL",
        "nano-bwd-head-x",
        makeGemmUniform(totalRows, vocabSize, dim, 0, 1.0, 0.0),
        [this.acts.gradLogits, this.outputHead.w, this.acts.dXAlt],
        [Math.ceil(dim / 16), Math.ceil(totalRows / 16), 1],
        true,
      );

      const normBwdUniform = new ArrayBuffer(16);
      new Uint32Array(normBwdUniform, 0, 2).set([totalRows, dim]);
      new Float32Array(normBwdUniform, 8, 1).set([rmsNormEps]);
      this.executor.dispatchCompute(
        "RMSNORM_BWD_WGSL",
        "nano-bwd-out-norm",
        new Uint8Array(normBwdUniform),
        [curInBuf, this.outputNorm.w, this.acts.dXAlt, this.acts.dX, this.acts.dGammaRows],
        [totalRows, 1, 1],
        true,
      );
      this.executor.dispatchCompute(
        "NANO_REDUCE_GAMMA_WGSL",
        "nano-red-out-norm",
        makeTwoU32TwoF32(totalRows, dim, 1.0, 0.0),
        [this.acts.dGammaRows, this.outputNorm.g],
        [Math.ceil(dim / 64), 1, 1],
        true,
      );

      for (let l = nLayers - 1; l >= 0; l--) {
        const lt = this.layers[l]!;
        const la = this.layerActs[l]!;
        this.executor.copyBufferToBuffer(this.acts.dX, 0, this.acts.dXResid, 0, totalRows * dim * 4);

        this.executor.dispatchCompute(
          "GEMM_BWD_W_WGSL",
          `nano-bwd-down-w-l${l}`,
          makeGemmUniform(totalRows, dim, ffnDim, 0, 1.0, 0.0),
          [this.acts.dX, la.ffnAct, lt.ffnDown.g],
          [Math.ceil(ffnDim / 16), Math.ceil(dim / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          `nano-bwd-down-x-l${l}`,
          makeGemmUniform(totalRows, dim, ffnDim, 0, 1.0, 0.0),
          [this.acts.dX, lt.ffnDown.w, this.acts.dFfnAct],
          [Math.ceil(ffnDim / 16), Math.ceil(totalRows / 16), 1],
          true,
        );

        this.executor.dispatchCompute(
          "SWIGLU_BWD_WGSL",
          `nano-bwd-swiglu-l${l}`,
          makeU32x4(totalRows * ffnDim, 0, 0, 0),
          [la.gateBuf, la.upBuf, this.acts.dFfnAct, this.acts.dGate, this.acts.dUp],
          [Math.ceil((totalRows * ffnDim) / 64), 1, 1],
          true,
        );

        this.executor.dispatchCompute(
          "GEMM_BWD_W_WGSL",
          `nano-bwd-gate-w-l${l}`,
          makeGemmUniform(totalRows, ffnDim, dim, 0, 1.0, 0.0),
          [this.acts.dGate, la.xNorm2, lt.ffnGate.g],
          [Math.ceil(dim / 16), Math.ceil(ffnDim / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_W_WGSL",
          `nano-bwd-up-w-l${l}`,
          makeGemmUniform(totalRows, ffnDim, dim, 0, 1.0, 0.0),
          [this.acts.dUp, la.xNorm2, lt.ffnUp.g],
          [Math.ceil(dim / 16), Math.ceil(ffnDim / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          `nano-bwd-gate-x-l${l}`,
          makeGemmUniform(totalRows, ffnDim, dim, 0, 1.0, 0.0),
          [this.acts.dGate, lt.ffnGate.w, this.acts.dXAlt],
          [Math.ceil(dim / 16), Math.ceil(totalRows / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          `nano-bwd-up-x-l${l}`,
          makeGemmUniform(totalRows, ffnDim, dim, 0, 1.0, 1.0),
          [this.acts.dUp, lt.ffnUp.w, this.acts.dXAlt],
          [Math.ceil(dim / 16), Math.ceil(totalRows / 16), 1],
          true,
        );

        this.executor.dispatchCompute(
          "RMSNORM_BWD_WGSL",
          `nano-bwd-ffn-norm-l${l}`,
          new Uint8Array(normBwdUniform),
          [la.xMid, lt.ffnNorm.w, this.acts.dXAlt, this.acts.dX, this.acts.dGammaRows],
          [totalRows, 1, 1],
          true,
        );
        this.executor.dispatchCompute(
          "NANO_REDUCE_GAMMA_WGSL",
          `nano-red-ffn-norm-l${l}`,
          makeTwoU32TwoF32(totalRows, dim, 1.0, 0.0),
          [this.acts.dGammaRows, lt.ffnNorm.g],
          [Math.ceil(dim / 64), 1, 1],
          true,
        );
        this.executor.dispatchCompute(
          "NANO_VEC_ADD_INPLACE_WGSL",
          `nano-bwd-res2-l${l}`,
          makeU32F32x2U32(totalRows * dim, 1.0, 1.0, 0),
          [this.acts.dXResid, this.acts.dX],
          [Math.ceil((totalRows * dim) / 64), 1, 1],
          true,
        );

        // Attention backward
        this.executor.copyBufferToBuffer(this.acts.dX, 0, this.acts.dXResid, 0, totalRows * dim * 4);
        this.executor.dispatchCompute(
          "GEMM_BWD_W_WGSL",
          `nano-bwd-o-w-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 0.0),
          [this.acts.dX, la.attnOut, lt.attnOutput.g],
          [Math.ceil(dim / 16), Math.ceil(dim / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          `nano-bwd-o-x-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 0.0),
          [this.acts.dX, lt.attnOutput.w, this.acts.dAttnOut],
          [Math.ceil(dim / 16), Math.ceil(totalRows / 16), 1],
          true,
        );

        const totalPairs = totalRows * nHeads;
        this.executor.dispatchCompute(
          "NANO_ATTN_BWD_PREP_WGSL",
          `nano-bwd-attn-prep-l${l}`,
          makeU32x4(totalPairs, headDim, 0, 0),
          [la.attnOut, this.acts.dAttnOut, la.lseDeltaBuf],
          [Math.max(1, Math.ceil(totalPairs / 64)), 1, 1],
          true,
        );

        this.executor.dispatchCompute(
          "NANO_CAUSAL_ATTN_BATCHED_BWD_WGSL",
          `nano-bwd-attn-l${l}`,
          makeBatchedAttnUniform(stepLen, nHeads, nHeads, headDim, attnScale, totalRows),
          [
            la.qRope,
            la.kRope,
            la.vBuf,
            this.acts.dAttnOut,
            la.lseDeltaBuf,
            this.acts.dQRope,
            this.acts.dKRope,
            this.acts.dV,
          ],
          [attnGridX, nHeads, totalRows],
          true,
        );
        this.executor.dispatchCompute(
          "NANO_ROPE_BATCHED_BWD_WGSL",
          `nano-bwd-rope-q-l${l}`,
          makeBatchedRopeUniform(stepLen, nHeads, headDim, totalRows, ropeFreqBase),
          [this.acts.dQRope, this.acts.dQ],
          [ropeGridX, nHeads, totalRows],
          true,
        );
        this.executor.dispatchCompute(
          "NANO_ROPE_BATCHED_BWD_WGSL",
          `nano-bwd-rope-k-l${l}`,
          makeBatchedRopeUniform(stepLen, nHeads, headDim, totalRows, ropeFreqBase),
          [this.acts.dKRope, this.acts.dK],
          [ropeGridX, nHeads, totalRows],
          true,
        );

        this.executor.dispatchCompute(
          "GEMM_BWD_W_WGSL",
          `nano-bwd-q-w-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 0.0),
          [this.acts.dQ, la.xNorm1, lt.attnQ.g],
          [Math.ceil(dim / 16), Math.ceil(dim / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_W_WGSL",
          `nano-bwd-k-w-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 0.0),
          [this.acts.dK, la.xNorm1, lt.attnK.g],
          [Math.ceil(dim / 16), Math.ceil(dim / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_W_WGSL",
          `nano-bwd-v-w-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 0.0),
          [this.acts.dV, la.xNorm1, lt.attnV.g],
          [Math.ceil(dim / 16), Math.ceil(dim / 16), 1],
          true,
        );

        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          `nano-bwd-q-x-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 0.0),
          [this.acts.dQ, lt.attnQ.w, this.acts.dXAlt],
          [Math.ceil(dim / 16), Math.ceil(totalRows / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          `nano-bwd-k-x-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 1.0),
          [this.acts.dK, lt.attnK.w, this.acts.dXAlt],
          [Math.ceil(dim / 16), Math.ceil(totalRows / 16), 1],
          true,
        );
        this.executor.dispatchCompute(
          "GEMM_BWD_X_WGSL",
          `nano-bwd-v-x-l${l}`,
          makeGemmUniform(totalRows, dim, dim, 0, 1.0, 1.0),
          [this.acts.dV, lt.attnV.w, this.acts.dXAlt],
          [Math.ceil(dim / 16), Math.ceil(totalRows / 16), 1],
          true,
        );

        this.executor.dispatchCompute(
          "RMSNORM_BWD_WGSL",
          `nano-bwd-attn-norm-l${l}`,
          new Uint8Array(normBwdUniform),
          [la.xIn, lt.attnNorm.w, this.acts.dXAlt, this.acts.dX, this.acts.dGammaRows],
          [totalRows, 1, 1],
          true,
        );
        this.executor.dispatchCompute(
          "NANO_REDUCE_GAMMA_WGSL",
          `nano-red-attn-norm-l${l}`,
          makeTwoU32TwoF32(totalRows, dim, 1.0, 0.0),
          [this.acts.dGammaRows, lt.attnNorm.g],
          [Math.ceil(dim / 64), 1, 1],
          true,
        );
        this.executor.dispatchCompute(
          "NANO_VEC_ADD_INPLACE_WGSL",
          `nano-bwd-res1-l${l}`,
          makeU32F32x2U32(totalRows * dim, 1.0, 1.0, 0),
          [this.acts.dXResid, this.acts.dX],
          [Math.ceil((totalRows * dim) / 64), 1, 1],
          true,
        );
      }

      this.executor.dispatchCompute(
        "NANO_EMBED_BWD_WGSL",
        "nano-bwd-embed",
        makeEmbedBwdUniform(totalRows, dim, vocabSize, 1.0, 0.0),
        [this.acts.tokenIds, this.acts.dX, this.tokEmbd.g],
        [Math.max(1, Math.ceil(dim / 64)), vocabSize, 1],
        true,
      );

      // ── 5. AdamW Optimizer Step in VRAM ───────────────────────────────────
      for (let i = 0; i < this.allTensors.length; i++) {
        const t = this.allTensors[i]!;
        await this.executor.dispatchAdamW({
          count: t.elemCount,
          lr,
          beta1: 0.9,
          beta2: 0.999,
          eps: 1e-8,
          weightDecay,
          step: this.adamStep,
          weights: t.w,
          grads: t.g,
          moment1: t.m,
          moment2: t.v,
          deferSubmit: true,
        });
      }

      // Read back strictly 4 bytes (single scalar loss) per step
      this.executor.copyBufferToBuffer(this.acts.scalarLoss, 0, this.acts.scalarReadback, 0, 4);
    });

    let loss = 0;
    if (
      typeof this.acts.scalarReadback.mapAsync === "function" &&
      typeof this.acts.scalarReadback.getMappedRange === "function"
    ) {
      await this.acts.scalarReadback.mapAsync(GPU_MAP_MODE_READ, 0, 4);
      const range = this.acts.scalarReadback.getMappedRange(0, 4);
      const val = new Float32Array(range, 0, 1)[0] ?? 0;
      loss = Number.isFinite(val) ? val : 0;
      this.acts.scalarReadback.unmap?.();
    }
    this.cpuHeapReadbackBytes += 4;
    return { loss, tokensProcessed: totalRows };
  }

  /**
   * Copies all trained FP32 tensor weights from GPU VRAM back into `coordinator` WASM memory
   * so CPU sampling and GGUF export see the latest GPU-trained weights.
   */
  public async syncWeightsToWasm(): Promise<Float32Array> {
    const totalBytes = this.paramCount * 4;
    if (totalBytes <= 0) return new Float32Array(0);

    if (!this.weightReadbackBuf) {
      this.weightReadbackBuf = this.device.createBuffer({
        label: "nano-weights-readback",
        size: totalBytes,
        usage: GPU_BUFFER_USAGE.MAP_READ | GPU_BUFFER_USAGE.COPY_DST,
      });
    }
    const readback = this.weightReadbackBuf;

    await this.executor.runChunkedBatch(() => {
      for (let i = 0; i < this.allTensors.length; i++) {
        const t = this.allTensors[i]!;
        this.executor.copyBufferToBuffer(t.w, 0, readback, t.offsetBytes, t.byteLength);
      }
    });

    const target = this.coordinator.getWeightsView();
    if (typeof readback.mapAsync === "function" && typeof readback.getMappedRange === "function") {
      await readback.mapAsync(GPU_MAP_MODE_READ, 0, totalBytes);
      const range = readback.getMappedRange(0, totalBytes);
      const view = new Float32Array(range, 0, this.paramCount);
      let nonZero = false;
      for (let i = 0; i < Math.min(64, view.length); i++) {
        if (view[i] !== 0) {
          nonZero = true;
          break;
        }
      }
      if (nonZero) {
        target.set(view);
      }
      readback.unmap?.();
    }
    return this.coordinator.copyWeightsOut();
  }

  public async runPretrain(
    corpusTexts: readonly string[],
    options: GpuNanoTrainerOptions = {},
    onProgress?: ((ev: DataParallelProgress) => void) | undefined,
  ): Promise<DataParallelRunResult> {
    this.ensureTokenizerTrained(corpusTexts);
    const seqLen = this.config.seqLen;
    const docs = corpusTexts.filter((t) => t.length > 0).map((t) => this.coordinator.encodeBpe(t));
    const packed = this.coordinator.packNtp(docs, seqLen, 1, 2);
    return this.runPretrainPackedSequences(packed.sequences, packed.seqCount, options, onProgress);
  }

  public async runPretrainFromTokens(
    tokenIds: Uint16Array | Int32Array,
    options: GpuNanoTrainerOptions = {},
    onProgress?: ((ev: DataParallelProgress) => void) | undefined,
  ): Promise<DataParallelRunResult> {
    const seqCount = Math.floor(tokenIds.length / this.config.seqLen);
    return this.runPretrainPackedSequences(tokenIds, seqCount, options, onProgress);
  }

  private async runPretrainPackedSequences(
    flatTokens: Uint16Array | Int32Array,
    seqCount: number,
    options: GpuNanoTrainerOptions,
    onProgress?: ((ev: DataParallelProgress) => void) | undefined,
  ): Promise<DataParallelRunResult> {
    const startMs = Date.now();
    const seqLen = this.config.seqLen;
    const durationBudgetMs =
      typeof options.durationBudgetMs === "number" && options.durationBudgetMs > 0
        ? options.durationBudgetMs
        : undefined;
    const totalSteps = Math.max(1, options.steps ?? (durationBudgetMs ? 100000 : (this.recipe.pretrain?.steps ?? 16)));
    const batchSize = Math.max(1, Math.min(this.maxBatchSize, Math.floor(options.microBatchSize ?? this.maxBatchSize)));
    const peakLr = Math.max(1e-6, options.lr ?? this.recipe.pretrain?.lr ?? 3e-3);
    const minLr = Math.max(1e-7, options.minLr ?? peakLr * 0.1);
    const warmupSteps = Math.max(
      0,
      options.warmupSteps ??
        this.recipe.pretrain?.warmupSteps ??
        Math.min(12, Math.max(2, Math.floor((durationBudgetMs ? 80 : totalSteps) / 4))),
    );
    const weightDecay = Math.max(0, options.weightDecay ?? this.recipe.pretrain?.weightDecay ?? 0.01);

    if (seqCount === 0) {
      return {
        metrics: { steps: 0, finalLoss: 0, meanLoss: 0, tokensProcessed: 0, elapsedMs: Date.now() - startMs },
        workerCount: 1,
        paramCount: this.paramCount,
        sampleOutput: "",
      };
    }

    const probePrompt = options.probePrompt ?? "<|user|> Hello! Who are you?\n<|assistant|> ";
    const probeInterval =
      typeof options.probeIntervalSteps === "number" && options.probeIntervalSteps > 0
        ? Math.floor(options.probeIntervalSteps)
        : 0;

    let sumLoss = 0;
    let finalLoss = 0;
    let tokensProcessed = 0;
    let seqCursor = 0;
    let stepsCompleted = 0;
    const batchSeqs = new Int32Array(batchSize * seqLen);

    for (let step = 1; step <= totalSteps; step++) {
      if (options.shouldStop?.()) break;
      if (durationBudgetMs !== undefined && step > 1 && Date.now() - startMs >= durationBudgetMs) break;

      for (let b = 0; b < batchSize; b++) {
        const idx = seqCursor % seqCount;
        seqCursor++;
        const srcBase = idx * seqLen;
        const dstBase = b * seqLen;
        for (let t = 0; t < seqLen; t++) {
          batchSeqs[dstBase + t] = flatTokens[srcBase + t]!;
        }
      }

      const stepLr = computeCosineLr(step, totalSteps, warmupSteps, peakLr, minLr);
      const stepRes = await this.trainStep(batchSeqs, batchSize, stepLr, weightDecay);

      stepsCompleted = step;
      finalLoss = stepRes.loss;
      sumLoss += finalLoss;
      tokensProcessed += stepRes.tokensProcessed;

      const elapsedMs = Date.now() - startMs;
      const elapsedSec = Math.max(1e-4, elapsedMs / 1000);
      const remainingMs = durationBudgetMs !== undefined ? Math.max(0, durationBudgetMs - elapsedMs) : undefined;
      let sampleOutput: string | undefined;
      if (probeInterval > 0 && step % probeInterval === 0) {
        await this.syncWeightsToWasm();
        sampleOutput = this.sampleText(probePrompt, 36);
      }

      onProgress?.({
        step,
        totalSteps,
        loss: finalLoss,
        lr: stepLr,
        tokensPerSec: tokensProcessed / elapsedSec,
        workerCount: 1,
        paramCount: this.paramCount,
        tokensProcessed,
        elapsedMs,
        remainingMs,
        sampleOutput,
      });

      if (options.shouldStop?.()) break;
      if (durationBudgetMs !== undefined && elapsedMs >= durationBudgetMs) break;
    }

    await this.syncWeightsToWasm();
    const finalSample = this.sampleText(probePrompt, 36);
    return {
      metrics: {
        steps: stepsCompleted,
        finalLoss,
        meanLoss: stepsCompleted > 0 ? sumLoss / stepsCompleted : 0,
        tokensProcessed,
        elapsedMs: Date.now() - startMs,
      },
      workerCount: 1,
      paramCount: this.paramCount,
      sampleOutput: finalSample,
    };
  }

  public sampleText(prompt: string, maxGenTokens = 32): string {
    this.ensureTokenizerTrained([prompt]);
    const promptToks = this.coordinator.encodeBpe(prompt);
    const outTokens: number[] = Array.from(promptToks.subarray(0, Math.max(1, this.config.seqLen - 1)));
    const genStart = outTokens.length;
    const maxSteps = Math.min(maxGenTokens, Math.max(1, this.config.seqLen - genStart));
    const logitsPtr = this.coordinator.arenaAlloc(this.config.seqLen * this.config.vocabSize * 4, 16);

    for (let g = 0; g < maxSteps; g++) {
      const ctxLen = Math.min(outTokens.length, this.config.seqLen);
      const tokPtr = this.coordinator.ensureScratch(Math.max(4, ctxLen * 4));
      new Int32Array(this.coordinator.memory.buffer, tokPtr, ctxLen).set(outTokens.slice(-ctxLen));
      this.coordinator.exports.nano_forward_logits(tokPtr, ctxLen, logitsPtr);
      const lastRowOffset = (ctxLen - 1) * this.config.vocabSize;
      const rowLogits = new Float32Array(
        this.coordinator.memory.buffer,
        logitsPtr + lastRowOffset * 4,
        this.config.vocabSize,
      ).slice();
      const nextTok = this.coordinator.sampleLogits(rowLogits, {
        temperature: 0.7,
        topK: 32,
        topP: 0.95,
        minP: 0.05,
        repPenalty: 1.05,
        prevTokens: outTokens,
      });
      outTokens.push(nextTok);
      if (nextTok === 2) break;
    }

    return this.coordinator.decodeBpe(outTokens.slice(genStart));
  }

  public async exportArtifacts(quantFormat: GgufQuantFormat = "q4_0"): Promise<SlmExportArtifacts> {
    await this.syncWeightsToWasm();
    const vocabTokens = this.coordinator.getVocabTokens();
    const ggufBytes = exportNanoSlmToGguf(this.coordinator, {
      modelName: this.recipe.name,
      config: this.config,
      vocabTokens,
      quantFormat,
    });
    const validation = validateGgufBinary(this.coordinator, ggufBytes);
    const safeFileName = `${this.recipe.name.replace(/[^A-Za-z0-9._-]+/g, "-")}-${quantFormat}.gguf`;
    const ollamaModelfile = generateOllamaModelfile({
      modelName: this.recipe.name,
      ggufFilename: safeFileName,
      systemPrompt: "You are a concise ModelScript engineering assistant.",
      temperature: 0.7,
    });
    return { ggufBytes, ollamaModelfile, validation, vocabTokens };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.weightReadbackBuf?.destroy?.();
    this.weightReadbackBuf = null;
    this.executor.dispose();
  }
}
