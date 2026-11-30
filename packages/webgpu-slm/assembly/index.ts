// SPDX-License-Identifier: AGPL-3.0-or-later

export {
  arena_init,
  arena_alloc,
  arena_reset,
  arena_used,
  arena_base,
} from "./arena";

export {
  bpe_init,
  bpe_train,
  bpe_encode,
  bpe_decode,
  bpe_get_token_bytes,
  bpe_get_vocab_size,
} from "./bpe_tokenizer";

export {
  rng_seed,
  rng_next_f32,
  pack_ntp_sequences,
  pack_sft_example,
} from "./shard_packer";

export {
  slm_plan_activation_buffers,
} from "./memory_planner";

export {
  sample_logits,
} from "./sampler";

export {
  grpo_compute_advantages,
  grpo_clipped_surrogate_loss,
} from "./grpo_math";

export {
  f32_to_f16_bits,
  f16_bits_to_f32,
  quantize_f32_to_f16,
  dequantize_f16_to_f32,
  quantize_f32_to_q8_0,
  dequantize_q8_0_to_f32,
  quantize_f32_to_q4_0,
  dequantize_q4_0_to_f32,
  lora_merge_f32,
} from "./quantizer";

export {
  gguf_begin,
  gguf_write_kv_string,
  gguf_write_kv_u32,
  gguf_write_kv_f32,
  gguf_write_kv_string_array_begin,
  gguf_write_kv_string_array_item,
  gguf_write_tensor_info,
  gguf_align_data_section,
  gguf_write_tensor_bytes,
  gguf_finish,
  gguf_read_header,
} from "./gguf_codec";

export {
  nano_init,
  nano_forward_loss,
  nano_backward_adamw,
  nano_policy_logprobs,
  nano_rlvr_step,
  nano_forward_logits,
  nano_get_tensor_count,
  nano_get_tensor_info,
} from "./cpu_fallback";
