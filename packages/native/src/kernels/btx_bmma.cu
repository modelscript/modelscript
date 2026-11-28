// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Self-contained NVRTC / hipRTC CUDA/HIP Multi-Quant BTX Kernels:
//   1. btx_bmma_bitplane_zonotope_kernel - Bipolar 1-bit & Ternary 1.58-bit bit-plane
//      XNOR-Popcount BMMA across Dynamic-m Zonotope slices [(1 + m), seq_len, k_words].
//      Reads strictly immutable uint32 weight planes + tunable FP16/FP32 group scales.
//   2. btx_w4a16_zonotope_kernel         - Symmetric INT4 group-128 packed-nibble kernel
//      across Dynamic-m Zonotope slices.

#include <stdint.h>

#if defined(__HIP_PLATFORM_AMD__) || defined(__HIPCC__)
#define MS_BMMA_POPC(x) __popc(x)
#else
#define MS_BMMA_POPC(x) __popc(x)
#endif

extern "C" __global__ void btx_bmma_bitplane_zonotope_kernel(
    const uint32_t* __restrict__ x_planes,
    const float* __restrict__ x_scales,
    const uint32_t* __restrict__ w_sign,
    const uint32_t* __restrict__ w_mask,
    const float* __restrict__ w_scales,
    float* __restrict__ output_slices,
    uint32_t seq_len,
    uint32_t out_dim,
    uint32_t k_words,
    uint32_t words_per_group,
    uint32_t num_planes,
    uint32_t m,
    uint32_t use_mask) {
  const uint32_t o = blockIdx.x * blockDim.x + threadIdx.x;
  const uint32_t t = blockIdx.y;
  const uint32_t s = blockIdx.z;

  if (o >= out_dim || t >= seq_len || s >= (1u + m)) {
    return;
  }

  const uint32_t num_groups = k_words / words_per_group;
  const uint32_t w_row_base = o * k_words;
  const uint32_t w_scale_base = o * num_groups;
  const uint32_t x_scale_base = (s * seq_len + t) * num_groups;

  float acc = 0.0f;

  for (uint32_t g = 0u; g < num_groups; ++g) {
    const uint32_t g_word_start = g * words_per_group;
    const float combined_scale = w_scales[w_scale_base + g] * x_scales[x_scale_base + g];

    float mask_pop = static_cast<float>(words_per_group * 32u);
    if (use_mask != 0u && w_mask != nullptr) {
      uint32_t mp = 0u;
      for (uint32_t w = 0u; w < words_per_group; ++w) {
        mp += static_cast<uint32_t>(MS_BMMA_POPC(w_mask[w_row_base + g_word_start + w]));
      }
      mask_pop = static_cast<float>(mp);
    }

    float group_acc = 0.0f;
    float plane_weight = 1.0f;

    for (uint32_t b = 0u; b < num_planes; ++b) {
      const uint32_t x_plane_base = ((b * (1u + m) + s) * seq_len + t) * k_words + g_word_start;
      uint32_t diff_bits = 0u;

      for (uint32_t w = 0u; w < words_per_group; ++w) {
        uint32_t xored = x_planes[x_plane_base + w] ^ w_sign[w_row_base + g_word_start + w];
        if (use_mask != 0u && w_mask != nullptr) {
          xored &= w_mask[w_row_base + g_word_start + w];
        }
        diff_bits += static_cast<uint32_t>(MS_BMMA_POPC(xored));
      }

      group_acc += plane_weight * (mask_pop - 2.0f * static_cast<float>(diff_bits));
      plane_weight *= 2.0f;
    }

    acc += group_acc * combined_scale;
  }

  output_slices[(s * seq_len + t) * out_dim + o] = acc;
}

extern "C" __global__ void btx_w4a16_zonotope_kernel(
    const float* __restrict__ input_slices,
    const uint32_t* __restrict__ w_q4,
    const float* __restrict__ w_scales,
    float* __restrict__ output_slices,
    uint32_t seq_len,
    uint32_t in_dim,
    uint32_t out_dim,
    uint32_t group_size,
    uint32_t m) {
  const uint32_t o = blockIdx.x * blockDim.x + threadIdx.x;
  const uint32_t t = blockIdx.y;
  const uint32_t s = blockIdx.z;

  if (o >= out_dim || t >= seq_len || s >= (1u + m)) {
    return;
  }

  const uint32_t words_per_row = in_dim / 8u;
  const uint32_t num_groups = in_dim / group_size;
  const uint32_t in_base = (s * seq_len + t) * in_dim;
  const uint32_t w_base = o * words_per_row;
  const uint32_t scale_base = o * num_groups;

  float acc = 0.0f;
  for (uint32_t wi = 0u; wi < words_per_row; ++wi) {
    const uint32_t packed = w_q4[w_base + wi];
    const uint32_t k_start = wi * 8u;
    const float sc = w_scales[scale_base + (k_start / group_size)];
    for (uint32_t lane = 0u; lane < 8u; ++lane) {
      const int32_t nib = static_cast<int32_t>((packed >> (lane * 4u)) & 0xFu) - 8;
      acc += input_slices[in_base + k_start + lane] * static_cast<float>(nib) * sc;
    }
  }

  output_slices[(s * seq_len + t) * out_dim + o] = acc;
}
