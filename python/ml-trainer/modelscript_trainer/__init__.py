# SPDX-License-Identifier: AGPL-3.0-or-later

"""
ModelScript Tier 2 GPU Training Kernels (`modelscript_trainer`).

Provides formally sound, differentiable Dynamic-m Relational Zonotope Transformer layers
for PyTorch (+ optional Triton CUDA kernels, with seamless NumPy autograd fallback).
"""

from ._backend import HAS_TORCH, HAS_TRITON
from .zonotope_ops import (
    DiskAnnMemoryClient,
    DynamicMBucketSampler,
    DynamicMConfig,
    DynamicMLoraLinear,
    DynamicMRMSNorm,
    DynamicMReasoningModel,
    DynamicMSelfAttention,
    DynamicMSwiGLU,
    DynamicMTransformerBlock,
    GeneratorLifecycleEvent,
    QueryProjectionHead,
    RelationalHypergraphDataset,
    RelationalHypergraphExample,
    RelationalZonotopeEmbedder,
    ZonotopeTensor,
    collate_hypergraph_batch,
    contract_generators,
    parse_hypergraph_row,
    sound_zonotope_hadamard,
    sound_zonotope_silu,
    worst_case_logit_loss,
)
from .hf_backbone import (
    DEFAULT_TARGET_MODULES,
    HFAdapterSummary,
    HFDynamicMLoraLinear,
    RECOMMENDED_HF_BACKBONES,
    count_parameters,
    extract_lora_and_projection_state_dict,
    freeze_base_parameters,
    load_and_wrap_hf_model,
    wrap_hf_causal_lm_with_dynamic_m_lora,
)
from .train_dynamic_m import (
    build_arg_parser,
    load_safetensors,
    run_training,
    save_safetensors,
)
from .slm_recipe_runner import (
    generate_slurm_script,
    run_slm_recipe,
    validate_slm_recipe,
)
from .rlvr_grpo import (
    SUPPORTED_RLVR_ALGORITHMS,
    build_completion_loss_mask,
    compute_advantages,
    compute_policy_surrogate_loss,
    filter_zero_variance_groups,
    run_rlvr_grpo_stage,
)
from .export_recipes import (
    generate_prime_rl_config,
    generate_trl_grpo_script,
    generate_verl_config,
)
from .btx_trainer import (
    BtxCompositeArtifact,
    BtxExpertArtifact,
    BtxRunnableModelArtifact,
    align_btx_runnable_model,
    bmma_bitplane_matmul,
    compute_quantization_zonotope_slack,
    dequantize_bipolar_1bit,
    dequantize_expert_weight,
    dequantize_int4_g128,
    dequantize_ternary_158bit,
    load_btx_safetensors,
    quantize_pack_bipolar_1bit,
    quantize_pack_expert_weight,
    quantize_pack_int4_g128,
    quantize_pack_ternary_158bit,
    save_btx_safetensors,
    train_btx_composite_l1_router,
    train_btx_expert,
)

__all__ = [
    "DEFAULT_TARGET_MODULES",
    "HAS_TORCH",
    "HAS_TRITON",
    "HFAdapterSummary",
    "HFDynamicMLoraLinear",
    "RECOMMENDED_HF_BACKBONES",
    "SUPPORTED_RLVR_ALGORITHMS",
    "DiskAnnMemoryClient",
    "DynamicMBucketSampler",
    "DynamicMConfig",
    "DynamicMLoraLinear",
    "DynamicMRMSNorm",
    "DynamicMReasoningModel",
    "DynamicMSelfAttention",
    "DynamicMSwiGLU",
    "DynamicMTransformerBlock",
    "GeneratorLifecycleEvent",
    "QueryProjectionHead",
    "RelationalHypergraphDataset",
    "RelationalHypergraphExample",
    "RelationalZonotopeEmbedder",
    "ZonotopeTensor",
    "build_arg_parser",
    "build_completion_loss_mask",
    "compute_advantages",
    "compute_policy_surrogate_loss",
    "filter_zero_variance_groups",
    "generate_prime_rl_config",
    "generate_slurm_script",
    "generate_trl_grpo_script",
    "generate_verl_config",
    "collate_hypergraph_batch",
    "contract_generators",
    "count_parameters",
    "extract_lora_and_projection_state_dict",
    "freeze_base_parameters",
    "load_and_wrap_hf_model",
    "load_safetensors",
    "parse_hypergraph_row",
    "run_rlvr_grpo_stage",
    "run_slm_recipe",
    "run_training",
    "save_safetensors",
    "sound_zonotope_hadamard",
    "sound_zonotope_silu",
    "validate_slm_recipe",
    "worst_case_logit_loss",
    "wrap_hf_causal_lm_with_dynamic_m_lora",
]
