# SPDX-License-Identifier: AGPL-3.0-or-later

"""
Unit & end-to-end tests for `modelscript_trainer.slm_recipe_runner` and
`train_dynamic_m --slm-recipe` CLI integration.
"""

from __future__ import annotations

from contextlib import redirect_stdout
from dataclasses import dataclass
import io
import json
import math
from pathlib import Path
import sys
import tempfile
from typing import Any, Optional, Tuple
import unittest
import numpy as np

# Allow discovery directly from repo root without requiring editable pip install
_PKG_ROOT = Path(__file__).resolve().parents[1]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

from modelscript_trainer._backend import (
    Module,
    ModuleList,
    Parameter,
    cat,
    gather_embedding,
    ones,
    randn_init,
    silu_t,
    softmax_t,
    sqrt_t,
    to_numpy,
)
from modelscript_trainer.hf_backbone import HFDynamicMLoraLinear
from modelscript_trainer.slm_recipe_runner import (
    generate_slurm_script,
    run_slm_recipe,
    validate_slm_recipe,
)
from modelscript_trainer.train_dynamic_m import (
    load_safetensors,
    main as train_main,
)
from modelscript_trainer.zonotope_ops import DynamicMLoraLinear


@dataclass
class _MockQwen2Config:
    vocab_size: int = 64
    hidden_size: int = 16
    intermediate_size: int = 32
    num_hidden_layers: int = 2
    num_attention_heads: int = 4
    num_key_value_heads: int = 2
    rms_norm_eps: float = 1e-6


class _MockLinear(Module):
    def __init__(self, in_features: int, out_features: int, bias: bool = False, seed: int = 0) -> None:
        super().__init__()
        self.in_features = in_features
        self.out_features = out_features
        rng = np.random.default_rng(seed)
        self.weight = Parameter(randn_init((out_features, in_features), 1.0 / math.sqrt(in_features), rng))
        self.bias: Optional[Any] = Parameter(randn_init((out_features,), 0.02, rng)) if bias else None

    def forward(self, x: Any) -> Any:
        out = x @ self.weight.transpose(-1, -2)
        if self.bias is not None:
            out = out + self.bias
        return out


class _MockEmbedding(Module):
    def __init__(self, num_embeddings: int, embedding_dim: int, seed: int = 0) -> None:
        super().__init__()
        self.num_embeddings = num_embeddings
        self.embedding_dim = embedding_dim
        rng = np.random.default_rng(seed)
        self.weight = Parameter(randn_init((num_embeddings, embedding_dim), 1.0 / math.sqrt(embedding_dim), rng))

    def forward(self, input_ids: Any) -> Any:
        idx_np = np.abs(np.asarray(to_numpy(input_ids), dtype=np.int64)) % self.num_embeddings
        return gather_embedding(self.weight, idx_np)


class _MockRMSNorm(Module):
    def __init__(self, hidden_size: int, eps: float = 1e-6) -> None:
        super().__init__()
        self.eps = eps
        self.weight = Parameter(ones((hidden_size,)))

    def forward(self, x: Any) -> Any:
        mean_sq = (x * x).mean(dim=-1, keepdim=True)
        return x * (1.0 / sqrt_t(mean_sq + self.eps)) * self.weight


class _MockQwen2Attention(Module):
    def __init__(self, cfg: _MockQwen2Config, layer_idx: int) -> None:
        super().__init__()
        self.hidden_size = cfg.hidden_size
        self.num_heads = cfg.num_attention_heads
        self.num_kv_heads = cfg.num_key_value_heads
        self.head_dim = cfg.hidden_size // cfg.num_attention_heads
        self.kv_dim = self.num_kv_heads * self.head_dim
        base_seed = 1000 + layer_idx * 50
        self.q_proj = _MockLinear(self.hidden_size, self.hidden_size, bias=True, seed=base_seed + 1)
        self.k_proj = _MockLinear(self.hidden_size, self.kv_dim, bias=True, seed=base_seed + 2)
        self.v_proj = _MockLinear(self.hidden_size, self.kv_dim, bias=True, seed=base_seed + 3)
        self.o_proj = _MockLinear(self.hidden_size, self.hidden_size, bias=False, seed=base_seed + 4)

    def forward(self, hidden_states: Any) -> Any:
        bsz, seq_len, _ = hidden_states.shape
        q = self.q_proj(hidden_states).reshape(bsz, seq_len, self.num_heads, self.head_dim).transpose(1, 2)
        k = self.k_proj(hidden_states).reshape(bsz, seq_len, self.num_kv_heads, self.head_dim).transpose(1, 2)
        v = self.v_proj(hidden_states).reshape(bsz, seq_len, self.num_kv_heads, self.head_dim).transpose(1, 2)
        repeats = self.num_heads // self.num_kv_heads
        if repeats > 1:
            k_list, v_list = [], []
            for h in range(self.num_kv_heads):
                for _ in range(repeats):
                    k_list.append(k[:, h : h + 1, :, :])
                    v_list.append(v[:, h : h + 1, :, :])
            k = cat(k_list, dim=1)
            v = cat(v_list, dim=1)
        scores = (q @ k.transpose(-1, -2)) * (1.0 / math.sqrt(self.head_dim))
        probs = softmax_t(scores, dim=-1)
        ctx = (probs @ v).transpose(1, 2).reshape(bsz, seq_len, self.hidden_size)
        return self.o_proj(ctx)


class _MockQwen2MLP(Module):
    def __init__(self, cfg: _MockQwen2Config, layer_idx: int) -> None:
        super().__init__()
        base_seed = 2000 + layer_idx * 50
        self.gate_proj = _MockLinear(cfg.hidden_size, cfg.intermediate_size, bias=False, seed=base_seed + 1)
        self.up_proj = _MockLinear(cfg.hidden_size, cfg.intermediate_size, bias=False, seed=base_seed + 2)
        self.down_proj = _MockLinear(cfg.intermediate_size, cfg.hidden_size, bias=False, seed=base_seed + 3)

    def forward(self, x: Any) -> Any:
        return self.down_proj(silu_t(self.gate_proj(x)) * self.up_proj(x))


class _MockQwen2DecoderLayer(Module):
    def __init__(self, cfg: _MockQwen2Config, layer_idx: int) -> None:
        super().__init__()
        self.input_layernorm = _MockRMSNorm(cfg.hidden_size, eps=cfg.rms_norm_eps)
        self.self_attn = _MockQwen2Attention(cfg, layer_idx)
        self.post_attention_layernorm = _MockRMSNorm(cfg.hidden_size, eps=cfg.rms_norm_eps)
        self.mlp = _MockQwen2MLP(cfg, layer_idx)

    def forward(self, hidden_states: Any) -> Tuple[Any]:
        h = hidden_states + self.self_attn(self.input_layernorm(hidden_states))
        out = h + self.mlp(self.post_attention_layernorm(h))
        return (out,)


class _MockQwen2Model(Module):
    def __init__(self, cfg: _MockQwen2Config) -> None:
        super().__init__()
        self.embed_tokens = _MockEmbedding(cfg.vocab_size, cfg.hidden_size, seed=7)
        self.layers = ModuleList([_MockQwen2DecoderLayer(cfg, i) for i in range(cfg.num_hidden_layers)])
        self.norm = _MockRMSNorm(cfg.hidden_size, eps=cfg.rms_norm_eps)

    def forward(self, input_ids: Any) -> Any:
        h = self.embed_tokens(input_ids)
        for layer in self.layers:
            layer_out = layer(h)
            h = layer_out[0] if isinstance(layer_out, tuple) else layer_out
        return self.norm(h)


class _MockQwen2ForCausalLM(Module):
    def __init__(self, cfg: Optional[_MockQwen2Config] = None) -> None:
        super().__init__()
        self.config = cfg or _MockQwen2Config()
        self.model = _MockQwen2Model(self.config)
        self.lm_head = _MockLinear(self.config.hidden_size, self.config.vocab_size, bias=False, seed=999)

    def forward(self, input_ids: Any) -> Any:
        return self.lm_head(self.model(input_ids))


def _make_valid_nano_recipe() -> dict:
    return {
        "schema": "modelscript.slm-recipe.v1",
        "id": "msx-nano-modelica-v1",
        "name": "ModelScript Nano Modelica",
        "target": "hpc-slurm",
        "model": {
            "mode": "nano-scratch",
            "arch": "llama",
            "vocabSize": 256,
            "dim": 32,
            "nLayers": 2,
            "nHeads": 4,
            "nKvHeads": 2,
            "ffnDim": 64,
            "seqLen": 32,
        },
        "pretrain": {
            "datasetRefs": ["hf://modelscript/modelica-corpus-v1"],
            "steps": 12,
            "microBatchSize": 4,
            "gradAccumSteps": 1,
            "lr": 0.02,
            "warmupSteps": 2,
            "weightDecay": 0.01,
        },
        "sft": {
            "qaPackRefs": ["pack://modelscript/qa-verified-v1"],
            "requireCompilerVerified": True,
            "minUpvotes": 2,
            "epochs": 4,
            "lr": 0.02,
        },
        "rlvr": {
            "algorithm": "grpo",
            "envRefs": [
                {
                    "envId": "modelica-compile-sim",
                    "version": "1.0.0",
                    "seedRange": [100, 120],
                }
            ],
            "groupSize": 4,
            "maxCompletionTokens": 64,
            "klBeta": 0.02,
            "steps": 8,
            "lr": 0.02,
        },
        "export": {
            "format": "gguf-q4_0",
            "generateOllamaModelfile": True,
            "registerInEditorChat": True,
        },
    }


def _make_valid_qlora_recipe() -> dict:
    return {
        "schema": "modelscript.slm-recipe.v1",
        "id": "msx-qlora-qwen-v1",
        "name": "ModelScript QLoRA Qwen",
        "target": "hpc-slurm",
        "model": {
            "mode": "qlora-base",
            "baseModelUri": "Qwen/Qwen2.5-Coder-1.5B",
            "quantFormat": "q4_0",
            "loraRank": 8,
            "loraAlpha": 16,
            "targetModules": ["q", "k", "v", "o"],
        },
        "sft": {
            "qaPackRefs": ["pack://modelscript/qa-verified-v1"],
            "requireCompilerVerified": True,
            "epochs": 3,
            "lr": 0.02,
        },
        "export": {
            "format": "gguf-lora",
            "generateOllamaModelfile": False,
            "registerInEditorChat": True,
        },
    }


class TestSlmRecipeRunner(unittest.TestCase):
    def test_validate_slm_recipe_valid_and_invalid_cases(self) -> None:
        self.assertEqual(validate_slm_recipe(_make_valid_nano_recipe()), [])
        self.assertEqual(validate_slm_recipe(_make_valid_qlora_recipe()), [])

        # Wrong schema + empty id/name
        bad_meta = _make_valid_nano_recipe()
        bad_meta["schema"] = "wrong.schema.v0"
        bad_meta["id"] = "  "
        bad_meta["name"] = ""
        errs_meta = validate_slm_recipe(bad_meta)
        self.assertGreaterEqual(len(errs_meta), 3)

        # Nano-scratch divisibility & vocab checks
        bad_nano = _make_valid_nano_recipe()
        bad_nano["model"]["vocabSize"] = 128
        bad_nano["model"]["dim"] = 30
        bad_nano["model"]["nHeads"] = 4
        bad_nano["model"]["nKvHeads"] = 3
        errs_nano = validate_slm_recipe(bad_nano)
        self.assertTrue(any("vocabSize" in e for e in errs_nano))
        self.assertTrue(any("divisible by 'nHeads'" in e for e in errs_nano))
        self.assertTrue(any("divisible by 'nKvHeads'" in e for e in errs_nano))

        # Browser WebGPU 150M param cap
        huge_browser = _make_valid_nano_recipe()
        huge_browser["target"] = "browser-webgpu"
        huge_browser["model"].update(
            {
                "vocabSize": 32000,
                "dim": 1024,
                "nLayers": 16,
                "nHeads": 16,
                "nKvHeads": 4,
                "ffnDim": 2816,
            }
        )
        errs_browser = validate_slm_recipe(huge_browser)
        self.assertTrue(any("150M" in e for e in errs_browser))

        # QLoRA checks
        bad_qlora = _make_valid_qlora_recipe()
        bad_qlora["model"]["loraRank"] = 0
        bad_qlora["model"]["baseModelUri"] = ""
        errs_qlora = validate_slm_recipe(bad_qlora)
        self.assertTrue(any("loraRank" in e for e in errs_qlora))
        self.assertTrue(any("baseModelUri" in e for e in errs_qlora))

        # Stage refs & rlvr.groupSize checks
        bad_stages = _make_valid_nano_recipe()
        bad_stages["pretrain"]["datasetRefs"] = []
        bad_stages["sft"]["qaPackRefs"] = [""]
        bad_stages["rlvr"]["groupSize"] = 1
        bad_stages["rlvr"]["envRefs"] = []
        errs_stages = validate_slm_recipe(bad_stages)
        self.assertTrue(any("datasetRefs" in e for e in errs_stages))
        self.assertTrue(any("qaPackRefs" in e for e in errs_stages))
        self.assertTrue(any("groupSize" in e for e in errs_stages))
        self.assertTrue(any("envRefs" in e for e in errs_stages))

    def test_generate_slurm_script(self) -> None:
        script = generate_slurm_script(
            recipe_path="/work/recipes/nano_slm.json",
            output_dir="/work/out/nano_slm",
            gpus=8,
        )
        self.assertIn("#!/bin/bash", script)
        self.assertIn("#SBATCH --gres=gpu:8", script)
        self.assertIn(
            "torchrun --nproc_per_node=8 -m modelscript_trainer.train_dynamic_m "
            "--slm-recipe /work/recipes/nano_slm.json --output-dir /work/out/nano_slm",
            script,
        )
        with self.assertRaises(ValueError):
            generate_slurm_script("r.json", "out", gpus=0)

    def test_run_slm_recipe_end_to_end_and_deterministic(self) -> None:
        recipe = _make_valid_nano_recipe()
        with tempfile.TemporaryDirectory() as tmp:
            out_a = Path(tmp) / "run_a"
            out_b = Path(tmp) / "run_b"

            summary_a = run_slm_recipe(recipe, out_a)
            summary_b = run_slm_recipe(recipe, out_b)

            self.assertEqual(summary_a["status"], "ok")
            self.assertEqual(summary_a["stagesExecuted"], ["pretrain", "sft", "rlvr"])
            self.assertEqual(
                summary_a["artifacts"]["weightsSha256"],
                summary_b["artifacts"]["weightsSha256"],
            )
            self.assertEqual(summary_a["stages"], summary_b["stages"])

            # Verify pretrain & sft optimization progress
            pre = summary_a["stages"]["pretrain"]
            self.assertEqual(pre["stepsCompleted"], 12)
            self.assertLess(pre["finalLoss"], pre["initialLoss"])

            sft = summary_a["stages"]["sft"]
            self.assertEqual(sft["epochsCompleted"], 4)
            self.assertLessEqual(sft["finalLoss"], sft["initialLoss"])

            rlvr = summary_a["stages"]["rlvr"]
            self.assertEqual(rlvr["stepsCompleted"], 8)
            self.assertEqual(len(rlvr["rewardHistory"]), 8)

            # Verify output files exist and are non-empty
            weights_file = out_a / "slm_weights.safetensors"
            summary_file = out_a / "training_summary.json"
            manifest_file = out_a / "slm-recipe.manifest.json"
            for fp in (weights_file, summary_file, manifest_file):
                self.assertTrue(fp.exists(), f"Missing artifact: {fp}")
                self.assertGreater(fp.stat().st_size, 0, f"Empty artifact: {fp}")

            tensors, meta = load_safetensors(weights_file)
            self.assertGreater(len(tensors), 0)
            self.assertEqual(meta["schema"], "modelscript.slm-recipe.v1")
            self.assertEqual(meta["recipe_id"], recipe["id"])

            parsed_summary = json.loads(summary_file.read_text("utf-8"))
            self.assertEqual(parsed_summary["recipeId"], recipe["id"])
            parsed_manifest = json.loads(manifest_file.read_text("utf-8"))
            self.assertEqual(parsed_manifest["schema"], "modelscript.slm-recipe-manifest.v1")
            self.assertEqual(parsed_manifest["stagesExecuted"], ["pretrain", "sft", "rlvr"])

        # Invalid recipe raises ValueError
        bad = _make_valid_nano_recipe()
        bad["rlvr"]["groupSize"] = 1
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaises(ValueError):
                run_slm_recipe(bad, Path(tmp) / "invalid")

    def test_run_slm_recipe_qlora_with_corpus_and_cli_invocation(self) -> None:
        recipe = _make_valid_qlora_recipe()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus = root / "corpus.jsonl"
            corpus.write_text(
                "\n".join(
                    [
                        json.dumps({"token_ids": [1, 2, 3, 4, 5, 6, 7, 8]}),
                        json.dumps({"token_ids": [10, 11, 12, 13, 14, 15, 16, 17]}),
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            qlora_out = root / "qlora_out"
            qlora_summary = run_slm_recipe(recipe, qlora_out, corpus_path=corpus)
            self.assertEqual(qlora_summary["modelMode"], "qlora-base")
            self.assertEqual(qlora_summary["stagesExecuted"], ["sft"])
            self.assertTrue((qlora_out / "slm_weights.safetensors").exists())

            # CLI invocation via train_dynamic_m.main --slm-recipe
            recipe_file = root / "recipe.json"
            recipe_file.write_text(json.dumps(_make_valid_nano_recipe()), encoding="utf-8")
            cli_out = root / "cli_out"
            stdout_buf = io.StringIO()
            with redirect_stdout(stdout_buf):
                rc = train_main(["--slm-recipe", str(recipe_file), "--output-dir", str(cli_out)])
            self.assertEqual(rc, 0)
            cli_payload = json.loads(stdout_buf.getvalue())
            self.assertEqual(cli_payload["status"], "ok")
            self.assertTrue((cli_out / "slm_weights.safetensors").exists())
            self.assertTrue((cli_out / "training_summary.json").exists())
            self.assertTrue((cli_out / "slm-recipe.manifest.json").exists())

    def test_run_slm_recipe_qlora_with_hf_model_loader_all_stages(self) -> None:
        recipe = {
            "schema": "modelscript.slm-recipe.v1",
            "id": "msx-qlora-hf-all-stages-v1",
            "name": "ModelScript QLoRA HF Backbone",
            "target": "hpc-slurm",
            "model": {
                "mode": "qlora-base",
                "baseModelUri": "Qwen/Qwen2.5-Coder-0.5B",
                "quantFormat": "q4_0",
                "loraRank": 4,
                "loraAlpha": 8,
                "targetModules": ["q", "k", "v", "o", "gate", "up", "down"],
            },
            "pretrain": {
                "datasetRefs": ["hf://modelscript/modelica-corpus-v1"],
                "steps": 6,
                "microBatchSize": 2,
                "gradAccumSteps": 1,
                "lr": 0.02,
                "warmupSteps": 1,
                "weightDecay": 0.0,
            },
            "sft": {
                "qaPackRefs": ["pack://modelscript/qa-verified-v1"],
                "requireCompilerVerified": True,
                "epochs": 3,
                "lr": 0.02,
            },
            "rlvr": {
                "algorithm": "grpo",
                "envRefs": [
                    {
                        "envId": "modelica-compile-sim",
                        "version": "1.0.0",
                        "seedRange": [10, 20],
                    }
                ],
                "groupSize": 3,
                "maxCompletionTokens": 32,
                "klBeta": 0.01,
                "steps": 4,
                "lr": 0.01,
            },
            "export": {
                "format": "gguf-lora",
                "generateOllamaModelfile": False,
                "registerInEditorChat": True,
            },
        }

        loaded_models: list[_MockQwen2ForCausalLM] = []
        seen_uris: list[str] = []
        cfg = _MockQwen2Config(vocab_size=64, hidden_size=16, intermediate_size=32, num_hidden_layers=2)

        def fake_hf_loader(model_uri: str) -> _MockQwen2ForCausalLM:
            seen_uris.append(model_uri)
            m = _MockQwen2ForCausalLM(cfg)
            loaded_models.append(m)
            return m

        # Snapshot initial pretrained weights of a fresh reference model to verify base weights stay frozen
        ref_model = _MockQwen2ForCausalLM(cfg)
        ref_embed = to_numpy(ref_model.model.embed_tokens.weight).copy()
        ref_lm_head = to_numpy(ref_model.lm_head.weight).copy()
        ref_q0_weight = to_numpy(ref_model.model.layers[0].self_attn.q_proj.weight).copy()
        ref_q0_bias = to_numpy(ref_model.model.layers[0].self_attn.q_proj.bias).copy()
        ref_down1_weight = to_numpy(ref_model.model.layers[1].mlp.down_proj.weight).copy()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            out_a = root / "hf_run_a"
            out_b = root / "hf_run_b"

            summary_a = run_slm_recipe(recipe, out_a, hf_model_loader=fake_hf_loader)
            summary_b = run_slm_recipe(recipe, out_b, hf_model_loader=fake_hf_loader)

            self.assertEqual(seen_uris, ["Qwen/Qwen2.5-Coder-0.5B", "Qwen/Qwen2.5-Coder-0.5B"])
            self.assertEqual(summary_a["status"], "ok")
            self.assertEqual(summary_a["modelMode"], "qlora-base")
            self.assertEqual(summary_a["stagesExecuted"], ["pretrain", "sft", "rlvr"])
            self.assertEqual(
                summary_a["artifacts"]["weightsSha256"],
                summary_b["artifacts"]["weightsSha256"],
            )
            self.assertEqual(summary_a["stages"], summary_b["stages"])

            # Verify optimization progress across pretrain, sft, rlvr
            self.assertLess(summary_a["stages"]["pretrain"]["finalLoss"], summary_a["stages"]["pretrain"]["initialLoss"])
            self.assertLessEqual(summary_a["stages"]["sft"]["finalLoss"], summary_a["stages"]["sft"]["initialLoss"])
            self.assertEqual(len(summary_a["stages"]["rlvr"]["rewardHistory"]), 4)

            # Verify LoRA wrapping & frozen base weights on the trained model
            trained_model = loaded_models[0]
            for layer in trained_model.model.layers:
                for attn_proj in ("q_proj", "k_proj", "v_proj", "o_proj"):
                    mod = getattr(layer.self_attn, attn_proj)
                    self.assertIsInstance(mod, DynamicMLoraLinear)
                    self.assertIsInstance(mod, HFDynamicMLoraLinear)
                    self.assertFalse(mod.base_weight.requires_grad)
                    self.assertTrue(mod.lora_a.requires_grad)
                    self.assertTrue(mod.lora_b.requires_grad)
                for mlp_proj in ("gate_proj", "up_proj", "down_proj"):
                    mod = getattr(layer.mlp, mlp_proj)
                    self.assertIsInstance(mod, HFDynamicMLoraLinear)
                    self.assertFalse(mod.base_weight.requires_grad)
                    self.assertTrue(mod.lora_a.requires_grad)
                    self.assertTrue(mod.lora_b.requires_grad)

            self.assertFalse(trained_model.model.embed_tokens.weight.requires_grad)
            self.assertFalse(trained_model.lm_head.weight.requires_grad)
            np.testing.assert_array_equal(to_numpy(trained_model.model.embed_tokens.weight), ref_embed)
            np.testing.assert_array_equal(to_numpy(trained_model.lm_head.weight), ref_lm_head)
            np.testing.assert_allclose(
                to_numpy(trained_model.model.layers[0].self_attn.q_proj.base_weight),
                ref_q0_weight,
                atol=1e-12,
            )
            np.testing.assert_allclose(
                to_numpy(trained_model.model.layers[0].self_attn.q_proj.bias),
                ref_q0_bias,
                atol=1e-12,
            )
            np.testing.assert_allclose(
                to_numpy(trained_model.model.layers[1].mlp.down_proj.base_weight),
                ref_down1_weight,
                atol=1e-12,
            )

            # Verify adapterInfo in both returned summary and training_summary.json
            self.assertIn("adapterInfo", summary_a)
            parsed_summary = json.loads((out_a / "training_summary.json").read_text("utf-8"))
            self.assertEqual(parsed_summary["adapterInfo"], summary_a["adapterInfo"])
            adapter_info = parsed_summary["adapterInfo"]
            self.assertEqual(adapter_info["base_model_uri"], "Qwen/Qwen2.5-Coder-0.5B")
            self.assertEqual(len(adapter_info["wrapped_modules"]), 2 * 7)
            self.assertGreater(adapter_info["trainable_param_count"], 0)
            self.assertGreater(adapter_info["frozen_param_count"], 0)
            self.assertEqual(
                adapter_info["total_param_count"],
                adapter_info["trainable_param_count"] + adapter_info["frozen_param_count"],
            )

            # Verify slm_weights.safetensors contains ONLY trainable LoRA + projection tensors
            weights_file = out_a / "slm_weights.safetensors"
            self.assertTrue(weights_file.exists())
            tensors, meta = load_safetensors(weights_file)
            self.assertEqual(meta["base_model_uri"], "Qwen/Qwen2.5-Coder-0.5B")
            self.assertEqual(len(tensors), 2 * 7 * 2 + 2)  # 14 wrapped linears * (lora_a, lora_b) + query_projection_head (w_q, b_q)
            for tensor_name in tensors:
                self.assertTrue(
                    tensor_name.endswith(".lora_a")
                    or tensor_name.endswith(".lora_b")
                    or tensor_name.startswith("query_projection_head."),
                    f"Unexpected non-adapter tensor saved: {tensor_name}",
                )

    def test_run_slm_recipe_qlora_target_module_subset_mapping(self) -> None:
        recipe = _make_valid_qlora_recipe()  # targetModules: ["q", "k", "v", "o"]
        cfg = _MockQwen2Config(vocab_size=64, hidden_size=16, intermediate_size=32, num_hidden_layers=2)
        loaded_models: list[_MockQwen2ForCausalLM] = []

        def fake_hf_loader(_uri: str) -> _MockQwen2ForCausalLM:
            m = _MockQwen2ForCausalLM(cfg)
            loaded_models.append(m)
            return m

        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / "subset_out"
            summary = run_slm_recipe(recipe, out_dir, hf_model_loader=fake_hf_loader)
            adapter_info = summary["adapterInfo"]
            self.assertEqual(len(adapter_info["wrapped_modules"]), 2 * 4)
            for mod_name in adapter_info["wrapped_modules"]:
                leaf = mod_name.rsplit(".", 1)[-1]
                self.assertIn(leaf, {"q_proj", "k_proj", "v_proj", "o_proj"})
            # MLP projections were NOT in targetModules so they remain unwrapped & frozen
            for layer in loaded_models[0].model.layers:
                self.assertNotIsInstance(layer.mlp.gate_proj, DynamicMLoraLinear)
                self.assertFalse(layer.mlp.gate_proj.weight.requires_grad)


if __name__ == "__main__":
    unittest.main()
