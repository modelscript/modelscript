// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Validated WebGPU WGSL 1.0 Compute Shaders.
 *
 * All shaders target baseline WebGPU WGSL 1.0 without optional `f16` extension
 * requirements, ensuring portability across browser WebGPU and native Dawn.
 * Every shader uses `@group(0)` with unique `@binding(n)` indices, uniform-safe
 * `workgroupBarrier()` placement, and `@builtin(global_invocation_id)`.
 */

/**
 * Tiled FP32 matrix multiplication: `C[M, N] = A[M, K] * B[K, N]` (or `B^T` when `trans_b != 0u`).
 *
 * Uses 16x16 shared workgroup tiles with uniform barrier execution.
 * Dispatch grid: `(ceil(N / 16), ceil(M / 16), 1)`.
 */
export const GEMM_F32_WGSL = /* wgsl */ `
struct GemmParams {
  m: u32,
  n: u32,
  k: u32,
  trans_b: u32,
  alpha: f32,
  beta: f32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: GemmParams;
@group(0) @binding(1) var<storage, read> mat_a: array<f32>;
@group(0) @binding(2) var<storage, read> mat_b: array<f32>;
@group(0) @binding(3) var<storage, read_write> mat_c: array<f32>;

var<workgroup> tile_a: array<f32, 256>;
var<workgroup> tile_b: array<f32, 256>;

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let row: u32 = gid.y;
  let col: u32 = gid.x;
  let local_idx: u32 = lid.y * 16u + lid.x;

  var acc: f32 = 0.0;
  let num_tiles: u32 = (params.k + 15u) / 16u;

  for (var t: u32 = 0u; t < num_tiles; t = t + 1u) {
    let a_col: u32 = t * 16u + lid.x;
    if (row < params.m && a_col < params.k) {
      tile_a[local_idx] = mat_a[row * params.k + a_col];
    } else {
      tile_a[local_idx] = 0.0;
    }

    let b_row: u32 = t * 16u + lid.y;
    if (col < params.n && b_row < params.k) {
      if (params.trans_b != 0u) {
        tile_b[local_idx] = mat_b[col * params.k + b_row];
      } else {
        tile_b[local_idx] = mat_b[b_row * params.n + col];
      }
    } else {
      tile_b[local_idx] = 0.0;
    }

    workgroupBarrier();

    for (var i: u32 = 0u; i < 16u; i = i + 1u) {
      acc = acc + tile_a[lid.y * 16u + i] * tile_b[i * 16u + lid.x];
    }

    workgroupBarrier();
  }

  if (row < params.m && col < params.n) {
    let out_idx: u32 = row * params.n + col;
    let prev: f32 = mat_c[out_idx];
    mat_c[out_idx] = params.alpha * acc + params.beta * prev;
  }
}
`;

/**
 * Fused Q4_0 Dequantize-GEMM + Low-Rank Adapter (LoRA) delta:
 * `Y[M, N] = X[M, K] * dequant(W_q4[N, K])^T + (alpha / rank) * (X[M, K] * A[rank, K]^T) * B[N, rank]^T`.
 *
 * `W_q4` stores blocks of 32 weights: `w_scales[n * blocks_per_row + b]` (f32) and
 * `w_nibbles` (4 packed u32 words per 32-weight block, 8 unsigned 4-bit values [0..15] minus 8).
 * Dispatch grid: `(ceil(N / 64), M, 1)`.
 */
export const GEMM_Q4_LORA_WGSL = /* wgsl */ `
struct Q4LoraParams {
  m: u32,
  n: u32,
  k: u32,
  rank: u32,
  lora_scale: f32,
  blocks_per_row: u32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: Q4LoraParams;
@group(0) @binding(1) var<storage, read> x_in: array<f32>;
@group(0) @binding(2) var<storage, read> w_nibbles: array<u32>;
@group(0) @binding(3) var<storage, read> w_scales: array<f32>;
@group(0) @binding(4) var<storage, read> lora_a: array<f32>;
@group(0) @binding(5) var<storage, read> lora_b: array<f32>;
@group(0) @binding(6) var<storage, read_write> y_out: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let col: u32 = gid.x;
  let row: u32 = gid.y;
  if (col >= params.n || row >= params.m) {
    return;
  }

  let x_row_base: u32 = row * params.k;
  let scale_row_base: u32 = col * params.blocks_per_row;
  let nib_row_base: u32 = scale_row_base * 4u;

  var base_acc: f32 = 0.0;
  for (var b: u32 = 0u; b < params.blocks_per_row; b = b + 1u) {
    let sc: f32 = w_scales[scale_row_base + b];
    let nib_base: u32 = nib_row_base + b * 4u;
    let k_base: u32 = b * 32u;
    var blk_sum: f32 = 0.0;

    for (var w: u32 = 0u; w < 4u; w = w + 1u) {
      let packed: u32 = w_nibbles[nib_base + w];
      let kw_base: u32 = k_base + w * 8u;
      for (var j: u32 = 0u; j < 8u; j = j + 1u) {
        let k_idx: u32 = kw_base + j;
        if (k_idx < params.k) {
          let nib: u32 = (packed >> (j * 4u)) & 0xFu;
          let qval: f32 = f32(i32(nib) - 8);
          blk_sum = blk_sum + x_in[x_row_base + k_idx] * qval;
        }
      }
    }
    base_acc = base_acc + blk_sum * sc;
  }

  var lora_acc: f32 = 0.0;
  if (params.rank > 0u) {
    let b_row_base: u32 = col * params.rank;
    for (var r: u32 = 0u; r < params.rank; r = r + 1u) {
      let a_row_base: u32 = r * params.k;
      var xa: f32 = 0.0;
      for (var k_idx: u32 = 0u; k_idx < params.k; k_idx = k_idx + 1u) {
        xa = xa + x_in[x_row_base + k_idx] * lora_a[a_row_base + k_idx];
      }
      lora_acc = lora_acc + xa * lora_b[b_row_base + r];
    }
  }

  y_out[row * params.n + col] = base_acc + params.lora_scale * lora_acc;
}
`;

/**
 * RMSNorm forward pass: `y[r, d] = (x[r, d] / sqrt(mean(x[r, :]^2) + eps)) * weight[d]`.
 *
 * One workgroup of 256 threads processes one row `gid_wg.x`.
 * Dispatch grid: `(rows, 1, 1)`.
 */
export const RMSNORM_FWD_WGSL = /* wgsl */ `
struct RmsNormParams {
  rows: u32,
  dim: u32,
  eps: f32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: RmsNormParams;
@group(0) @binding(1) var<storage, read> x_in: array<f32>;
@group(0) @binding(2) var<storage, read> gamma: array<f32>;
@group(0) @binding(3) var<storage, read_write> y_out: array<f32>;

var<workgroup> smem: array<f32, 256>;

@compute @workgroup_size(256, 1, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let _unused_gid: u32 = gid.x;
  let row: u32 = wid.x;
  let tid: u32 = lid.x;

  var local_sq: f32 = 0.0;
  if (row < params.rows) {
    let row_base: u32 = row * params.dim;
    for (var d: u32 = tid; d < params.dim; d = d + 256u) {
      let v: f32 = x_in[row_base + d];
      local_sq = local_sq + v * v;
    }
  }

  smem[tid] = local_sq;
  workgroupBarrier();

  var stride: u32 = 128u;
  loop {
    if (stride == 0u) {
      break;
    }
    if (tid < stride) {
      smem[tid] = smem[tid] + smem[tid + stride];
    }
    workgroupBarrier();
    stride = stride >> 1u;
  }

  let inv_rms: f32 = inverseSqrt(smem[0] / f32(max(params.dim, 1u)) + params.eps);

  if (row < params.rows) {
    let row_base: u32 = row * params.dim;
    for (var d: u32 = tid; d < params.dim; d = d + 256u) {
      y_out[row_base + d] = x_in[row_base + d] * inv_rms * gamma[d];
    }
  }
}
`;

/**
 * Rotary Position Embedding (RoPE) forward pass in-place/out-of-place on `[seq_len, n_heads, head_dim]`.
 *
 * Rotates adjacent pairs `(2i, 2i+1)` per head dimension.
 * Dispatch grid: `(ceil((head_dim / 2) / 64), n_heads, seq_len)`.
 */
export const ROPE_FWD_WGSL = /* wgsl */ `
struct RopeParams {
  seq_len: u32,
  n_heads: u32,
  head_dim: u32,
  pos_offset: u32,
  rope_base: f32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: RopeParams;
@group(0) @binding(1) var<storage, read> x_in: array<f32>;
@group(0) @binding(2) var<storage, read_write> y_out: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx: u32 = gid.x;
  let head_idx: u32 = gid.y;
  let seq_idx: u32 = gid.z;

  let half_dim: u32 = params.head_dim / 2u;
  if (pair_idx >= half_dim || head_idx >= params.n_heads || seq_idx >= params.seq_len) {
    return;
  }

  let pos: f32 = f32(seq_idx + params.pos_offset);
  let exponent: f32 = -2.0 * f32(pair_idx) / f32(params.head_dim);
  let inv_freq: f32 = pow(params.rope_base, exponent);
  let angle: f32 = pos * inv_freq;
  let c: f32 = cos(angle);
  let s: f32 = sin(angle);

  let base_idx: u32 = ((seq_idx * params.n_heads + head_idx) * params.head_dim) + pair_idx * 2u;
  let x0: f32 = x_in[base_idx];
  let x1: f32 = x_in[base_idx + 1u];

  y_out[base_idx] = x0 * c - x1 * s;
  y_out[base_idx + 1u] = x0 * s + x1 * c;
}
`;

/**
 * Causal Grouped-Query Attention (GQA) forward pass using numerically stable online softmax.
 *
 * Q shape: `[seq_len, n_heads, head_dim]`
 * K, V shape: `[seq_len, n_kv_heads, head_dim]`
 * Output shape: `[seq_len, n_heads, head_dim]`
 * Dispatch grid: `(ceil(head_dim / 64), n_heads, seq_len)`.
 */
export const CAUSAL_GQA_ATTN_WGSL = /* wgsl */ `
struct AttnParams {
  seq_len: u32,
  n_heads: u32,
  n_kv_heads: u32,
  head_dim: u32,
  scale: f32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: AttnParams;
@group(0) @binding(1) var<storage, read> q_buf: array<f32>;
@group(0) @binding(2) var<storage, read> k_buf: array<f32>;
@group(0) @binding(3) var<storage, read> v_buf: array<f32>;
@group(0) @binding(4) var<storage, read_write> out_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  let q_head: u32 = gid.y;
  let q_pos: u32 = gid.z;

  if (d >= params.head_dim || q_head >= params.n_heads || q_pos >= params.seq_len) {
    return;
  }

  let kv_group_size: u32 = max(params.n_heads / max(params.n_kv_heads, 1u), 1u);
  let kv_head: u32 = min(q_head / kv_group_size, params.n_kv_heads - 1u);
  let q_base: u32 = (q_pos * params.n_heads + q_head) * params.head_dim;

  var m_i: f32 = -1.0e30;
  var l_i: f32 = 0.0;
  var acc_v: f32 = 0.0;

  for (var k_pos: u32 = 0u; k_pos <= q_pos; k_pos = k_pos + 1u) {
    let kv_base: u32 = (k_pos * params.n_kv_heads + kv_head) * params.head_dim;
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

  let out_idx: u32 = q_base + d;
  out_buf[out_idx] = acc_v / max(l_i, 1.0e-12);
}
`;

/**
 * SwiGLU gated activation forward pass: `out[i] = silu(gate[i]) * up[i]`.
 *
 * Dispatch grid: `(ceil(count / 64), 1, 1)`.
 */
export const SWIGLU_FWD_WGSL = /* wgsl */ `
struct SwiGluParams {
  count: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: SwiGluParams;
@group(0) @binding(1) var<storage, read> gate_buf: array<f32>;
@group(0) @binding(2) var<storage, read> up_buf: array<f32>;
@group(0) @binding(3) var<storage, read_write> out_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx: u32 = gid.x;
  if (idx >= params.count) {
    return;
  }

  let g: f32 = gate_buf[idx];
  let neg_g: f32 = clamp(-g, -80.0, 80.0);
  let sig: f32 = 1.0 / (1.0 + exp(neg_g));
  let silu_g: f32 = g * sig;
  out_buf[idx] = silu_g * up_buf[idx];
}
`;

/**
 * Prompt-masked cross-entropy loss and softmax gradient over `[seq_len, vocab_size]`.
 *
 * Positions with `loss_mask[t] == 0u` emit zero loss and zero gradient (prompt tokens).
 * Dispatch grid: `(ceil(seq_len / 64), 1, 1)`.
 */
export const MASKED_XENT_LOSS_WGSL = /* wgsl */ `
struct XentParams {
  seq_len: u32,
  vocab_size: u32,
  inv_active_tokens: f32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: XentParams;
@group(0) @binding(1) var<storage, read> logits_buf: array<f32>;
@group(0) @binding(2) var<storage, read> target_ids: array<u32>;
@group(0) @binding(3) var<storage, read> loss_mask: array<u32>;
@group(0) @binding(4) var<storage, read_write> losses_out: array<f32>;
@group(0) @binding(5) var<storage, read_write> grad_logits: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t: u32 = gid.x;
  if (t >= params.seq_len) {
    return;
  }

  let row_base: u32 = t * params.vocab_size;
  if (loss_mask[t] == 0u) {
    losses_out[t] = 0.0;
    for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
      grad_logits[row_base + v] = 0.0;
    }
    return;
  }

  let tgt: u32 = min(target_ids[t], params.vocab_size - 1u);

  var max_logit: f32 = -1.0e30;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    max_logit = max(max_logit, logits_buf[row_base + v]);
  }

  var sum_exp: f32 = 0.0;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    sum_exp = sum_exp + exp(clamp(logits_buf[row_base + v] - max_logit, -80.0, 0.0));
  }

  let lse: f32 = max_logit + log(max(sum_exp, 1.0e-12));
  let nll: f32 = lse - logits_buf[row_base + tgt];
  losses_out[t] = nll * params.inv_active_tokens;

  let inv_sum: f32 = 1.0 / max(sum_exp, 1.0e-12);
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    let prob: f32 = exp(clamp(logits_buf[row_base + v] - max_logit, -80.0, 0.0)) * inv_sum;
    let one_hot: f32 = select(0.0, 1.0, v == tgt);
    grad_logits[row_base + v] = (prob - one_hot) * params.inv_active_tokens;
  }
}
`;

/**
 * GRPO clipped surrogate objective + Schulman k3 KL penalty kernel.
 *
 * Computes per-element loss and `grad_logp_new` for policy gradient updates.
 * Dispatch grid: `(ceil(count / 64), 1, 1)`.
 */
export const GRPO_LOSS_WGSL = /* wgsl */ `
struct GrpoParams {
  count: u32,
  clip_eps: f32,
  kl_beta: f32,
  inv_count: f32,
};

@group(0) @binding(0) var<uniform> params: GrpoParams;
@group(0) @binding(1) var<storage, read> logp_new: array<f32>;
@group(0) @binding(2) var<storage, read> logp_old: array<f32>;
@group(0) @binding(3) var<storage, read> logp_ref: array<f32>;
@group(0) @binding(4) var<storage, read> advantages: array<f32>;
@group(0) @binding(5) var<storage, read_write> loss_out: array<f32>;
@group(0) @binding(6) var<storage, read_write> grad_logp_out: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i: u32 = gid.x;
  if (i >= params.count) {
    return;
  }

  let l_new: f32 = logp_new[i];
  let l_old: f32 = logp_old[i];
  let l_ref: f32 = logp_ref[i];
  let adv: f32 = advantages[i];

  let log_ratio: f32 = clamp(l_new - l_old, -20.0, 20.0);
  let ratio: f32 = exp(log_ratio);
  let low: f32 = 1.0 - params.clip_eps;
  let high: f32 = 1.0 + params.clip_eps;
  let clipped_ratio: f32 = clamp(ratio, low, high);

  let surr1: f32 = ratio * adv;
  let surr2: f32 = clipped_ratio * adv;

  let ref_diff: f32 = clamp(l_ref - l_new, -20.0, 20.0);
  let exp_ref_diff: f32 = exp(ref_diff);
  let kl: f32 = exp_ref_diff - ref_diff - 1.0;

  let elem_loss: f32 = -min(surr1, surr2) + params.kl_beta * kl;
  loss_out[i] = elem_loss * params.inv_count;

  let is_unclipped: bool = (surr1 <= surr2);
  let d_surr: f32 = select(0.0, -ratio * adv, is_unclipped);
  let d_kl: f32 = params.kl_beta * (1.0 - exp_ref_diff);
  grad_logp_out[i] = (d_surr + d_kl) * params.inv_count;
}
`;

/**
 * Prompt-masked fused log-softmax + asymmetric DAPO clipped GRPO surrogate + Schulman k3 KL
 * loss and logits gradient over `[seq_len, vocab_size]`.
 *
 * Positions with `loss_mask[t] == 0u` emit zero loss and zero logit gradients.
 * Dispatch grid: `(ceil(seq_len / 64), 1, 1)`.
 */
export const MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL = /* wgsl */ `
struct GrpoLogitsParams {
  seq_len: u32,
  vocab_size: u32,
  inv_active_tokens: f32,
  clip_low: f32,
  clip_high: f32,
  kl_beta: f32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: GrpoLogitsParams;
@group(0) @binding(1) var<storage, read> logits_buf: array<f32>;
@group(0) @binding(2) var<storage, read> target_ids: array<u32>;
@group(0) @binding(3) var<storage, read> loss_mask: array<u32>;
@group(0) @binding(4) var<storage, read> logp_old: array<f32>;
@group(0) @binding(5) var<storage, read> logp_ref: array<f32>;
@group(0) @binding(6) var<storage, read> advantages: array<f32>;
@group(0) @binding(7) var<storage, read_write> losses_out: array<f32>;
@group(0) @binding(8) var<storage, read_write> grad_logits: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let t: u32 = gid.x;
  if (t >= params.seq_len) {
    return;
  }

  let row_base: u32 = t * params.vocab_size;
  if (loss_mask[t] == 0u) {
    losses_out[t] = 0.0;
    for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
      grad_logits[row_base + v] = 0.0;
    }
    return;
  }

  let tgt: u32 = min(target_ids[t], params.vocab_size - 1u);

  var max_logit: f32 = -1.0e30;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    max_logit = max(max_logit, logits_buf[row_base + v]);
  }

  var sum_exp: f32 = 0.0;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    sum_exp = sum_exp + exp(clamp(logits_buf[row_base + v] - max_logit, -80.0, 0.0));
  }

  let lse: f32 = max_logit + log(max(sum_exp, 1.0e-12));
  let l_new: f32 = logits_buf[row_base + tgt] - lse;
  let l_old: f32 = logp_old[t];
  let l_ref: f32 = logp_ref[t];
  let adv: f32 = advantages[t];

  let log_ratio: f32 = clamp(l_new - l_old, -20.0, 20.0);
  let ratio: f32 = exp(log_ratio);
  let low: f32 = 1.0 - params.clip_low;
  let high: f32 = 1.0 + params.clip_high;
  let clipped_ratio: f32 = clamp(ratio, low, high);

  let surr1: f32 = ratio * adv;
  let surr2: f32 = clipped_ratio * adv;

  let ref_diff: f32 = clamp(l_ref - l_new, -20.0, 20.0);
  let exp_ref_diff: f32 = exp(ref_diff);
  let kl: f32 = exp_ref_diff - ref_diff - 1.0;

  let elem_loss: f32 = -min(surr1, surr2) + params.kl_beta * kl;
  losses_out[t] = elem_loss * params.inv_active_tokens;

  let is_unclipped: bool = (surr1 <= surr2);
  let d_surr: f32 = select(0.0, -ratio * adv, is_unclipped);
  let d_kl: f32 = params.kl_beta * (1.0 - exp_ref_diff);
  let d_logp: f32 = (d_surr + d_kl) * params.inv_active_tokens;

  let inv_sum: f32 = 1.0 / max(sum_exp, 1.0e-12);
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    let prob: f32 = exp(clamp(logits_buf[row_base + v] - max_logit, -80.0, 0.0)) * inv_sum;
    let one_hot: f32 = select(0.0, 1.0, v == tgt);
    grad_logits[row_base + v] = d_logp * (one_hot - prob);
  }
}
`;

/**
 * Decoupled AdamW optimizer step over FP32 parameter & moment buffers.
 *
 * Dispatch grid: `(ceil(count / 64), 1, 1)`.
 */
export const ADAMW_STEP_WGSL = /* wgsl */ `
struct AdamWParams {
  count: u32,
  lr: f32,
  beta1: f32,
  beta2: f32,
  eps: f32,
  weight_decay: f32,
  bc1: f32,
  bc2: f32,
};

@group(0) @binding(0) var<uniform> params: AdamWParams;
@group(0) @binding(1) var<storage, read_write> weights: array<f32>;
@group(0) @binding(2) var<storage, read> grads: array<f32>;
@group(0) @binding(3) var<storage, read_write> moment1: array<f32>;
@group(0) @binding(4) var<storage, read_write> moment2: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let i: u32 = gid.x;
  if (i >= params.count) {
    return;
  }

  let g: f32 = grads[i];
  let m: f32 = params.beta1 * moment1[i] + (1.0 - params.beta1) * g;
  let v: f32 = params.beta2 * moment2[i] + (1.0 - params.beta2) * g * g;
  moment1[i] = m;
  moment2[i] = v;

  let m_hat: f32 = m / max(params.bc1, 1.0e-12);
  let v_hat: f32 = v / max(params.bc2, 1.0e-12);

  let w: f32 = weights[i];
  let decayed: f32 = w * (1.0 - params.lr * params.weight_decay);
  weights[i] = decayed - params.lr * (m_hat / (sqrt(v_hat) + params.eps));
}
`;

/**
 * Tiled FP32 matrix multiplication backward w.r.t. input `X`:
 * Given `Y[M, N] = X[M, K] * W[N, K]^T` (when `trans_w == 0u`) or `X[M, K] * W[K, N]` (when `trans_w != 0u`),
 * computes `dX[M, K] = alpha * (dY[M, N] * W) + beta * dX[M, K]`.
 *
 * Uses 16x16 shared workgroup tiles with uniform barrier execution.
 * Dispatch grid: `(ceil(K / 16), ceil(M / 16), 1)`.
 */
export const GEMM_BWD_X_WGSL = /* wgsl */ `
struct GemmBwdXParams {
  m: u32,
  n: u32,
  k: u32,
  trans_w: u32,
  alpha: f32,
  beta: f32,
  _pad0: u32,
  _pad1: u32,
};

@group(0) @binding(0) var<uniform> params: GemmBwdXParams;
@group(0) @binding(1) var<storage, read> grad_y: array<f32>;
@group(0) @binding(2) var<storage, read> mat_w: array<f32>;
@group(0) @binding(3) var<storage, read_write> grad_x: array<f32>;

var<workgroup> tile_dy: array<f32, 256>;
var<workgroup> tile_w: array<f32, 256>;

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let row: u32 = gid.y;
  let col: u32 = gid.x;
  let local_idx: u32 = lid.y * 16u + lid.x;

  var acc: f32 = 0.0;
  let num_tiles: u32 = (params.n + 15u) / 16u;

  for (var t: u32 = 0u; t < num_tiles; t = t + 1u) {
    let dy_col: u32 = t * 16u + lid.x;
    if (row < params.m && dy_col < params.n) {
      tile_dy[local_idx] = grad_y[row * params.n + dy_col];
    } else {
      tile_dy[local_idx] = 0.0;
    }

    let w_n: u32 = t * 16u + lid.y;
    if (w_n < params.n && col < params.k) {
      if (params.trans_w != 0u) {
        tile_w[local_idx] = mat_w[col * params.n + w_n];
      } else {
        tile_w[local_idx] = mat_w[w_n * params.k + col];
      }
    } else {
      tile_w[local_idx] = 0.0;
    }

    workgroupBarrier();

    for (var i: u32 = 0u; i < 16u; i = i + 1u) {
      acc = acc + tile_dy[lid.y * 16u + i] * tile_w[i * 16u + lid.x];
    }

    workgroupBarrier();
  }

  if (row < params.m && col < params.k) {
    let out_idx: u32 = row * params.k + col;
    let prev: f32 = grad_x[out_idx];
    grad_x[out_idx] = params.alpha * acc + params.beta * prev;
  }
}
`;

/**
 * Tiled FP32 matrix multiplication backward w.r.t. weight `W`:
 * Given `Y[M, N] = X[M, K] * W[N, K]^T`, computes
 * `dW[N, K] = alpha * (dY[M, N]^T * X[M, K]) + beta * dW[N, K]`.
 *
 * Dispatch grid: `(ceil(K / 16), ceil(N / 16), 1)`.
 */
export const GEMM_BWD_W_WGSL = /* wgsl */ `
struct GemmBwdWParams {
  m: u32,
  n: u32,
  k: u32,
  _pad0: u32,
  alpha: f32,
  beta: f32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: GemmBwdWParams;
@group(0) @binding(1) var<storage, read> grad_y: array<f32>;
@group(0) @binding(2) var<storage, read> mat_x: array<f32>;
@group(0) @binding(3) var<storage, read_write> grad_w: array<f32>;

var<workgroup> tile_dy: array<f32, 256>;
var<workgroup> tile_x: array<f32, 256>;

@compute @workgroup_size(16, 16, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
) {
  let out_row: u32 = gid.y;
  let out_col: u32 = gid.x;
  let local_idx: u32 = lid.y * 16u + lid.x;

  var acc: f32 = 0.0;
  let num_tiles: u32 = (params.m + 15u) / 16u;

  for (var t: u32 = 0u; t < num_tiles; t = t + 1u) {
    let m_dy: u32 = t * 16u + lid.x;
    if (out_row < params.n && m_dy < params.m) {
      tile_dy[local_idx] = grad_y[m_dy * params.n + out_row];
    } else {
      tile_dy[local_idx] = 0.0;
    }

    let m_x: u32 = t * 16u + lid.y;
    if (m_x < params.m && out_col < params.k) {
      tile_x[local_idx] = mat_x[m_x * params.k + out_col];
    } else {
      tile_x[local_idx] = 0.0;
    }

    workgroupBarrier();

    for (var i: u32 = 0u; i < 16u; i = i + 1u) {
      acc = acc + tile_dy[lid.y * 16u + i] * tile_x[i * 16u + lid.x];
    }

    workgroupBarrier();
  }

  if (out_row < params.n && out_col < params.k) {
    let out_idx: u32 = out_row * params.k + out_col;
    let prev: f32 = grad_w[out_idx];
    grad_w[out_idx] = params.alpha * acc + params.beta * prev;
  }
}
`;

/**
 * RMSNorm backward pass:
 * Computes `grad_x[r, d]` and per-row `grad_gamma[r, d] = grad_y[r, d] * x[r, d] * inv_rms`.
 *
 * One workgroup of 256 threads processes one row `wid.x`.
 * Dispatch grid: `(rows, 1, 1)`.
 */
export const RMSNORM_BWD_WGSL = /* wgsl */ `
struct RmsNormBwdParams {
  rows: u32,
  dim: u32,
  eps: f32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: RmsNormBwdParams;
@group(0) @binding(1) var<storage, read> x_in: array<f32>;
@group(0) @binding(2) var<storage, read> gamma: array<f32>;
@group(0) @binding(3) var<storage, read> grad_y: array<f32>;
@group(0) @binding(4) var<storage, read_write> grad_x: array<f32>;
@group(0) @binding(5) var<storage, read_write> grad_gamma_rows: array<f32>;

var<workgroup> smem_sq: array<f32, 256>;
var<workgroup> smem_dot: array<f32, 256>;

@compute @workgroup_size(256, 1, 1)
fn main(
  @builtin(global_invocation_id) gid: vec3<u32>,
  @builtin(local_invocation_id) lid: vec3<u32>,
  @builtin(workgroup_id) wid: vec3<u32>,
) {
  let _unused_gid: u32 = gid.x;
  let row: u32 = wid.x;
  let tid: u32 = lid.x;

  var local_sq: f32 = 0.0;
  var local_dot: f32 = 0.0;
  if (row < params.rows) {
    let row_base: u32 = row * params.dim;
    for (var d: u32 = tid; d < params.dim; d = d + 256u) {
      let x_val: f32 = x_in[row_base + d];
      let dy_val: f32 = grad_y[row_base + d];
      local_sq = local_sq + x_val * x_val;
      local_dot = local_dot + dy_val * gamma[d] * x_val;
    }
  }

  smem_sq[tid] = local_sq;
  smem_dot[tid] = local_dot;
  workgroupBarrier();

  var stride: u32 = 128u;
  loop {
    if (stride == 0u) {
      break;
    }
    if (tid < stride) {
      smem_sq[tid] = smem_sq[tid] + smem_sq[tid + stride];
      smem_dot[tid] = smem_dot[tid] + smem_dot[tid + stride];
    }
    workgroupBarrier();
    stride = stride >> 1u;
  }

  let dim_f: f32 = f32(max(params.dim, 1u));
  let inv_rms: f32 = inverseSqrt(smem_sq[0] / dim_f + params.eps);
  let mean_dot: f32 = smem_dot[0] * (inv_rms * inv_rms / dim_f);

  if (row < params.rows) {
    let row_base: u32 = row * params.dim;
    for (var d: u32 = tid; d < params.dim; d = d + 256u) {
      let x_val: f32 = x_in[row_base + d];
      let dy_val: f32 = grad_y[row_base + d];
      grad_x[row_base + d] = inv_rms * (dy_val * gamma[d] - x_val * mean_dot);
      grad_gamma_rows[row_base + d] = dy_val * x_val * inv_rms;
    }
  }
}
`;

/**
 * Rotary Position Embedding (RoPE) backward pass on `[seq_len, n_heads, head_dim]`.
 *
 * Applies the inverse 2D rotation `(dx0, dx1) = (dy0 * cos + dy1 * sin, -dy0 * sin + dy1 * cos)`.
 * Dispatch grid: `(ceil((head_dim / 2) / 64), n_heads, seq_len)`.
 */
export const ROPE_BWD_WGSL = /* wgsl */ `
struct RopeBwdParams {
  seq_len: u32,
  n_heads: u32,
  head_dim: u32,
  pos_offset: u32,
  rope_base: f32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: RopeBwdParams;
@group(0) @binding(1) var<storage, read> grad_y: array<f32>;
@group(0) @binding(2) var<storage, read_write> grad_x: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pair_idx: u32 = gid.x;
  let head_idx: u32 = gid.y;
  let seq_idx: u32 = gid.z;

  let half_dim: u32 = params.head_dim / 2u;
  if (pair_idx >= half_dim || head_idx >= params.n_heads || seq_idx >= params.seq_len) {
    return;
  }

  let pos: f32 = f32(seq_idx + params.pos_offset);
  let exponent: f32 = -2.0 * f32(pair_idx) / f32(params.head_dim);
  let inv_freq: f32 = pow(params.rope_base, exponent);
  let angle: f32 = pos * inv_freq;
  let c: f32 = cos(angle);
  let s: f32 = sin(angle);

  let base_idx: u32 = ((seq_idx * params.n_heads + head_idx) * params.head_dim) + pair_idx * 2u;
  let dy0: f32 = grad_y[base_idx];
  let dy1: f32 = grad_y[base_idx + 1u];

  grad_x[base_idx] = dy0 * c + dy1 * s;
  grad_x[base_idx + 1u] = -dy0 * s + dy1 * c;
}
`;

/**
 * Causal Grouped-Query Attention (GQA) backward pass via recomputation.
 *
 * Computes `grad_q[seq_len, n_heads, head_dim]` and per-query-head
 * `grad_k[seq_len, n_heads, head_dim]`, `grad_v[seq_len, n_heads, head_dim]`
 * without atomic float contention.
 * Dispatch grid: `(ceil(head_dim / 64), n_heads, seq_len)`.
 */
export const CAUSAL_GQA_ATTN_BWD_WGSL = /* wgsl */ `
struct AttnBwdParams {
  seq_len: u32,
  n_heads: u32,
  n_kv_heads: u32,
  head_dim: u32,
  scale: f32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: AttnBwdParams;
@group(0) @binding(1) var<storage, read> q_buf: array<f32>;
@group(0) @binding(2) var<storage, read> k_buf: array<f32>;
@group(0) @binding(3) var<storage, read> v_buf: array<f32>;
@group(0) @binding(4) var<storage, read> grad_out_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> grad_q_buf: array<f32>;
@group(0) @binding(6) var<storage, read_write> grad_k_buf: array<f32>;
@group(0) @binding(7) var<storage, read_write> grad_v_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  let q_head: u32 = gid.y;
  let pos: u32 = gid.z;

  if (d >= params.head_dim || q_head >= params.n_heads || pos >= params.seq_len) {
    return;
  }

  let kv_group_size: u32 = max(params.n_heads / max(params.n_kv_heads, 1u), 1u);
  let kv_head: u32 = min(q_head / kv_group_size, params.n_kv_heads - 1u);
  let out_idx: u32 = (pos * params.n_heads + q_head) * params.head_dim + d;

  // 1. Compute dQ[pos, q_head, d] where q_pos == pos
  let q_base: u32 = (pos * params.n_heads + q_head) * params.head_dim;
  var m_q: f32 = -1.0e30;
  for (var kp: u32 = 0u; kp <= pos; kp = kp + 1u) {
    let kv_base: u32 = (kp * params.n_kv_heads + kv_head) * params.head_dim;
    var dot: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot = dot + q_buf[q_base + i] * k_buf[kv_base + i];
    }
    m_q = max(m_q, dot * params.scale);
  }

  var l_q: f32 = 0.0;
  var d_q_sum: f32 = 0.0;
  for (var kp: u32 = 0u; kp <= pos; kp = kp + 1u) {
    let kv_base: u32 = (kp * params.n_kv_heads + kv_head) * params.head_dim;
    var dot_qk: f32 = 0.0;
    var dot_ov: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot_qk = dot_qk + q_buf[q_base + i] * k_buf[kv_base + i];
      dot_ov = dot_ov + grad_out_buf[q_base + i] * v_buf[kv_base + i];
    }
    let w_raw: f32 = exp(clamp(dot_qk * params.scale - m_q, -80.0, 0.0));
    l_q = l_q + w_raw;
    d_q_sum = d_q_sum + w_raw * dot_ov;
  }

  let inv_l_q: f32 = 1.0 / max(l_q, 1.0e-12);
  let d_val_q: f32 = d_q_sum * inv_l_q;
  var dq_acc: f32 = 0.0;
  for (var kp: u32 = 0u; kp <= pos; kp = kp + 1u) {
    let kv_base: u32 = (kp * params.n_kv_heads + kv_head) * params.head_dim;
    var dot_qk: f32 = 0.0;
    var dot_ov: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot_qk = dot_qk + q_buf[q_base + i] * k_buf[kv_base + i];
      dot_ov = dot_ov + grad_out_buf[q_base + i] * v_buf[kv_base + i];
    }
    let prob: f32 = exp(clamp(dot_qk * params.scale - m_q, -80.0, 0.0)) * inv_l_q;
    let ds: f32 = prob * (dot_ov - d_val_q);
    dq_acc = dq_acc + params.scale * ds * k_buf[kv_base + d];
  }
  grad_q_buf[out_idx] = dq_acc;

  // 2. Compute dK[pos, q_head, d] and dV[pos, q_head, d] where k_pos == pos
  let kv_pos_base: u32 = (pos * params.n_kv_heads + kv_head) * params.head_dim;
  var dk_acc: f32 = 0.0;
  var dv_acc: f32 = 0.0;

  for (var qp: u32 = pos; qp < params.seq_len; qp = qp + 1u) {
    let qp_base: u32 = (qp * params.n_heads + q_head) * params.head_dim;
    var m_row: f32 = -1.0e30;
    for (var kp: u32 = 0u; kp <= qp; kp = kp + 1u) {
      let kv_b: u32 = (kp * params.n_kv_heads + kv_head) * params.head_dim;
      var dot: f32 = 0.0;
      for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
        dot = dot + q_buf[qp_base + i] * k_buf[kv_b + i];
      }
      m_row = max(m_row, dot * params.scale);
    }

    var l_row: f32 = 0.0;
    var d_row_sum: f32 = 0.0;
    for (var kp: u32 = 0u; kp <= qp; kp = kp + 1u) {
      let kv_b: u32 = (kp * params.n_kv_heads + kv_head) * params.head_dim;
      var dot_qk: f32 = 0.0;
      var dot_ov: f32 = 0.0;
      for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
        dot_qk = dot_qk + q_buf[qp_base + i] * k_buf[kv_b + i];
        dot_ov = dot_ov + grad_out_buf[qp_base + i] * v_buf[kv_b + i];
      }
      let w_raw: f32 = exp(clamp(dot_qk * params.scale - m_row, -80.0, 0.0));
      l_row = l_row + w_raw;
      d_row_sum = d_row_sum + w_raw * dot_ov;
    }

    let inv_l_row: f32 = 1.0 / max(l_row, 1.0e-12);
    let d_row: f32 = d_row_sum * inv_l_row;

    var dot_qk_cur: f32 = 0.0;
    var dot_ov_cur: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot_qk_cur = dot_qk_cur + q_buf[qp_base + i] * k_buf[kv_pos_base + i];
      dot_ov_cur = dot_ov_cur + grad_out_buf[qp_base + i] * v_buf[kv_pos_base + i];
    }
    let prob_cur: f32 = exp(clamp(dot_qk_cur * params.scale - m_row, -80.0, 0.0)) * inv_l_row;
    let ds_cur: f32 = prob_cur * (dot_ov_cur - d_row);

    dv_acc = dv_acc + prob_cur * grad_out_buf[qp_base + d];
    dk_acc = dk_acc + params.scale * ds_cur * q_buf[qp_base + d];
  }

  grad_k_buf[out_idx] = dk_acc;
  grad_v_buf[out_idx] = dv_acc;
}
`;

/**
 * SwiGLU gated activation backward pass:
 * `grad_gate[i] = grad_out[i] * up[i] * silu'(gate[i])`,
 * `grad_up[i] = grad_out[i] * silu(gate[i])`.
 *
 * Dispatch grid: `(ceil(count / 64), 1, 1)`.
 */
export const SWIGLU_BWD_WGSL = /* wgsl */ `
struct SwiGluBwdParams {
  count: u32,
  _pad0: u32,
  _pad1: u32,
  _pad2: u32,
};

@group(0) @binding(0) var<uniform> params: SwiGluBwdParams;
@group(0) @binding(1) var<storage, read> gate_buf: array<f32>;
@group(0) @binding(2) var<storage, read> up_buf: array<f32>;
@group(0) @binding(3) var<storage, read> grad_out_buf: array<f32>;
@group(0) @binding(4) var<storage, read_write> grad_gate_buf: array<f32>;
@group(0) @binding(5) var<storage, read_write> grad_up_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx: u32 = gid.x;
  if (idx >= params.count) {
    return;
  }

  let g: f32 = gate_buf[idx];
  let u: f32 = up_buf[idx];
  let dy: f32 = grad_out_buf[idx];

  let neg_g: f32 = clamp(-g, -80.0, 80.0);
  let sig: f32 = 1.0 / (1.0 + exp(neg_g));
  let silu_g: f32 = g * sig;
  let d_silu: f32 = sig * (1.0 + g * (1.0 - sig));

  grad_gate_buf[idx] = dy * u * d_silu;
  grad_up_buf[idx] = dy * silu_g;
}
`;

/**
 * Single-token causal Grouped-Query Attention (GQA) decode kernel reading a shared
 * prefix KV cache (`k_cache`, `v_cache`) plus per-branch local KV tails (`k_branch`, `v_branch`).
 *
 * `q_buf` shape: `[n_branches, n_heads, head_dim]`
 * `k_cache`, `v_cache` shape: `[prefix_len, n_kv_heads, head_dim]`
 * `k_branch`, `v_branch` shape: `[n_branches, branch_stride, n_kv_heads, head_dim]`
 * Output shape: `[n_branches, n_heads, head_dim]`
 * Dispatch grid: `(ceil(head_dim / 64), n_heads, n_branches)`.
 */
export const KV_CACHE_ATTN_DECODE_WGSL = /* wgsl */ `
struct KvDecodeParams {
  prefix_len: u32,
  branch_pos: u32,
  n_heads: u32,
  n_kv_heads: u32,
  head_dim: u32,
  scale: f32,
  branch_stride: u32,
  _pad0: u32,
};

@group(0) @binding(0) var<uniform> params: KvDecodeParams;
@group(0) @binding(1) var<storage, read> q_buf: array<f32>;
@group(0) @binding(2) var<storage, read> k_cache: array<f32>;
@group(0) @binding(3) var<storage, read> v_cache: array<f32>;
@group(0) @binding(4) var<storage, read> k_branch: array<f32>;
@group(0) @binding(5) var<storage, read> v_branch: array<f32>;
@group(0) @binding(6) var<storage, read_write> out_buf: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let d: u32 = gid.x;
  let q_head: u32 = gid.y;
  let branch_idx: u32 = gid.z;

  if (d >= params.head_dim || q_head >= params.n_heads) {
    return;
  }

  let kv_group_size: u32 = max(params.n_heads / max(params.n_kv_heads, 1u), 1u);
  let kv_head: u32 = min(q_head / kv_group_size, params.n_kv_heads - 1u);
  let q_base: u32 = (branch_idx * params.n_heads + q_head) * params.head_dim;

  var m_i: f32 = -1.0e30;
  var l_i: f32 = 0.0;
  var acc_v: f32 = 0.0;

  for (var p_pos: u32 = 0u; p_pos < params.prefix_len; p_pos = p_pos + 1u) {
    let kv_base: u32 = (p_pos * params.n_kv_heads + kv_head) * params.head_dim;
    var dot: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot = dot + q_buf[q_base + i] * k_cache[kv_base + i];
    }
    let score: f32 = dot * params.scale;
    let m_new: f32 = max(m_i, score);
    let alpha: f32 = exp(clamp(m_i - m_new, -80.0, 0.0));
    let p: f32 = exp(clamp(score - m_new, -80.0, 0.0));
    l_i = l_i * alpha + p;
    acc_v = acc_v * alpha + p * v_cache[kv_base + d];
    m_i = m_new;
  }

  let b_stride: u32 = max(params.branch_stride, params.branch_pos + 1u);
  for (var b_pos: u32 = 0u; b_pos <= params.branch_pos; b_pos = b_pos + 1u) {
    let kv_base: u32 = ((branch_idx * b_stride + b_pos) * params.n_kv_heads + kv_head) * params.head_dim;
    var dot: f32 = 0.0;
    for (var i: u32 = 0u; i < params.head_dim; i = i + 1u) {
      dot = dot + q_buf[q_base + i] * k_branch[kv_base + i];
    }
    let score: f32 = dot * params.scale;
    let m_new: f32 = max(m_i, score);
    let alpha: f32 = exp(clamp(m_i - m_new, -80.0, 0.0));
    let p: f32 = exp(clamp(score - m_new, -80.0, 0.0));
    l_i = l_i * alpha + p;
    acc_v = acc_v * alpha + p * v_branch[kv_base + d];
    m_i = m_new;
  }

  out_buf[q_base + d] = acc_v / max(l_i, 1.0e-12);
}
`;

/**
 * Stable log-softmax and temperature / greedy token sampling kernel over `[batch_size, vocab_size]`.
 *
 * Writes sampled `out_token_ids[row]` and exact log-probability `out_logprobs[row]`.
 * Dispatch grid: `(ceil(batch_size / 64), 1, 1)`.
 */
export const LOGITS_SAMPLE_LOGPROB_WGSL = /* wgsl */ `
struct SampleLogitsParams {
  batch_size: u32,
  vocab_size: u32,
  temperature: f32,
  seed: u32,
};

@group(0) @binding(0) var<uniform> params: SampleLogitsParams;
@group(0) @binding(1) var<storage, read> logits_buf: array<f32>;
@group(0) @binding(2) var<storage, read> rand_u32: array<u32>;
@group(0) @binding(3) var<storage, read_write> out_token_ids: array<u32>;
@group(0) @binding(4) var<storage, read_write> out_logprobs: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let row: u32 = gid.x;
  if (row >= params.batch_size || params.vocab_size == 0u) {
    return;
  }

  let row_base: u32 = row * params.vocab_size;

  var max_raw: f32 = -1.0e30;
  var best_tok: u32 = 0u;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    let val: f32 = logits_buf[row_base + v];
    if (val > max_raw) {
      max_raw = val;
      best_tok = v;
    }
  }

  var sum_exp_raw: f32 = 0.0;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    sum_exp_raw = sum_exp_raw + exp(clamp(logits_buf[row_base + v] - max_raw, -80.0, 0.0));
  }
  let lse_raw: f32 = max_raw + log(max(sum_exp_raw, 1.0e-12));

  if (params.temperature <= 1.0e-5) {
    out_token_ids[row] = best_tok;
    out_logprobs[row] = logits_buf[row_base + best_tok] - lse_raw;
    return;
  }

  let inv_temp: f32 = 1.0 / max(params.temperature, 1.0e-5);
  let max_scaled: f32 = max_raw * inv_temp;
  var sum_exp_scaled: f32 = 0.0;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    let scaled: f32 = logits_buf[row_base + v] * inv_temp;
    sum_exp_scaled = sum_exp_scaled + exp(clamp(scaled - max_scaled, -80.0, 0.0));
  }
  let inv_sum_scaled: f32 = 1.0 / max(sum_exp_scaled, 1.0e-12);

  var rng: u32 = params.seed ^ rand_u32[row] ^ (row * 2654435761u + 1u);
  rng = rng ^ (rng << 13u);
  rng = rng ^ (rng >> 17u);
  rng = rng ^ (rng << 5u);
  let u: f32 = f32(rng & 0x00FFFFFFu) / 16777216.0;

  var cdf: f32 = 0.0;
  var chosen: u32 = params.vocab_size - 1u;
  for (var v: u32 = 0u; v < params.vocab_size; v = v + 1u) {
    let scaled: f32 = logits_buf[row_base + v] * inv_temp;
    let p: f32 = exp(clamp(scaled - max_scaled, -80.0, 0.0)) * inv_sum_scaled;
    cdf = cdf + p;
    if (cdf >= u) {
      chosen = v;
      break;
    }
  }

  out_token_ids[row] = chosen;
  out_logprobs[row] = logits_buf[row_base + chosen] - lse_raw;
}
`;

/**
 * Canonical registry mapping WGSL kernel identifiers to their validated WGSL 1.0 source strings.
 */
export const ALL_SLM_WGSL_SHADERS: Record<string, string> = {
  GEMM_F32_WGSL,
  GEMM_Q4_LORA_WGSL,
  RMSNORM_FWD_WGSL,
  ROPE_FWD_WGSL,
  CAUSAL_GQA_ATTN_WGSL,
  SWIGLU_FWD_WGSL,
  MASKED_XENT_LOSS_WGSL,
  MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL,
  GRPO_LOSS_WGSL,
  ADAMW_STEP_WGSL,
  GEMM_BWD_X_WGSL,
  GEMM_BWD_W_WGSL,
  RMSNORM_BWD_WGSL,
  ROPE_BWD_WGSL,
  CAUSAL_GQA_ATTN_BWD_WGSL,
  SWIGLU_BWD_WGSL,
  KV_CACHE_ATTN_DECODE_WGSL,
  LOGITS_SAMPLE_LOGPROB_WGSL,
};
