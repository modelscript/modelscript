# SPDX-License-Identifier: AGPL-3.0-or-later

"""
Unit & integration tests for verifier-backed RLVR (`rlvr_grpo.py`) and
external RLVR ecosystem recipe exporters (`export_recipes.py`).
"""

from __future__ import annotations

import ast
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import tomllib
from typing import Any, Dict, List
import unittest
import numpy as np

# Allow discovery directly from repo root without requiring editable pip install
_PKG_ROOT = Path(__file__).resolve().parents[1]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

from modelscript_trainer import (
    build_completion_loss_mask,
    compute_advantages,
    compute_policy_surrogate_loss,
    filter_zero_variance_groups,
    generate_prime_rl_config,
    generate_trl_grpo_script,
    generate_verl_config,
    run_rlvr_grpo_stage,
    run_slm_recipe,
)
from modelscript_trainer._backend import as_tensor, to_numpy
from modelscript_trainer.slm_recipe_runner import _CompactSlmModel


def _make_small_model(vocab_size: int = 16, seed: int = 42) -> _CompactSlmModel:
    model_cfg = {
        "mode": "nano-scratch",
        "vocabSize": vocab_size,
        "dim": 16,
        "nLayers": 1,
        "nHeads": 2,
        "nKvHeads": 2,
        "ffnDim": 32,
        "seqLen": 16,
    }
    return _CompactSlmModel(model_cfg, seed=seed)


def _make_rlvr_recipe(algorithm: str = "dapo", rlvr_endpoint: str | None = None) -> Dict[str, Any]:
    rlvr_block: Dict[str, Any] = {
        "algorithm": algorithm,
        "envRefs": [
            {
                "envId": "modelica-compile-sim",
                "version": "1.0.0",
                "seedRange": [10, 20],
            }
        ],
        "groupSize": 4,
        "maxCompletionTokens": 6,
        "klBeta": 0.02,
        "steps": 4,
        "lr": 0.02,
    }
    if rlvr_endpoint is not None:
        rlvr_block["rlvrEndpoint"] = rlvr_endpoint

    return {
        "schema": "modelscript.slm-recipe.v1",
        "id": f"msx-rlvr-{algorithm}-v1",
        "name": f"ModelScript RLVR {algorithm.upper()}",
        "target": "hpc-slurm",
        "model": {
            "mode": "qlora-base",
            "baseModelUri": "Qwen/Qwen2.5-Coder-1.5B",
            "quantFormat": "q4_0",
            "loraRank": 8,
            "loraAlpha": 16,
            "targetModules": ["q", "k", "v", "o"],
        },
        "rlvr": rlvr_block,
        "export": {
            "format": "gguf-lora",
            "generateOllamaModelfile": False,
            "registerInEditorChat": True,
        },
    }


class TestRlvrGrpoAndExportRecipes(unittest.TestCase):
    def test_run_rlvr_grpo_stage_with_custom_verifier_improves_reward(self) -> None:
        vocab_size = 16
        model = _make_small_model(vocab_size=vocab_size, seed=7)
        calls: List[Dict[str, Any]] = []

        def custom_verifier(
            prompts: List[List[int]],
            completions: List[List[int]],
            seeds: List[int],
        ) -> List[float]:
            calls.append({"n": len(completions), "comp_len": len(completions[0]), "seeds": list(seeds)})
            rewards: List[float] = []
            for prompt, comp, seed in zip(prompts, completions, seeds):
                target_tok = (sum(prompt) + int(seed)) % vocab_size
                hits = sum(1 for tok in comp if int(tok) == target_tok)
                rewards.append(float(hits) / float(len(comp)))
            return rewards

        cfg = {
            "algorithm": "grpo",
            "envRefs": [{"envId": "modelica-compile-sim", "version": "1.0.0", "seedRange": [3, 5]}],
            "groupSize": 6,
            "maxCompletionTokens": 3,
            "klBeta": 0.002,
            "steps": 14,
            "lr": 0.08,
            "passThreshold": 0.3,
        }
        summary = run_rlvr_grpo_stage(model, cfg, base_seed=1234, verifier_fn=custom_verifier)

        self.assertEqual(summary["status"], "ok")
        self.assertEqual(summary["algorithm"], "grpo")
        self.assertEqual(summary["verifierMode"], "external_callback")
        self.assertEqual(summary["stepsCompleted"], 14)
        self.assertEqual(len(calls), 14)
        self.assertTrue(all(c["n"] == 2 * 6 and c["comp_len"] == 3 for c in calls))
        self.assertEqual(len(summary["rewardHistory"]), 14)
        self.assertEqual(len(summary["klHistory"]), 14)
        self.assertGreater(summary["finalReward"], summary["initialReward"])
        self.assertAlmostEqual(summary["meanReward"], float(np.mean(summary["rewardHistory"])), places=5)
        self.assertGreaterEqual(summary["passRate"], 0.0)
        self.assertLessEqual(summary["passRate"], 1.0)
        self.assertGreaterEqual(summary["meanKl"], 0.0)
        self.assertIn("policyLoss", summary)

    def test_dapo_zero_variance_filtering_and_clip_higher_surrogate(self) -> None:
        rewards = np.array(
            [
                [1.0, 1.0, 1.0, 1.0],  # zero variance -> filtered
                [0.0, 1.0, 0.5, 0.0],  # active
                [0.25, 0.25, 0.25, 0.25],  # zero variance -> filtered
            ],
            dtype=np.float64,
        )
        keep_mask, filtered, num_filtered = filter_zero_variance_groups(rewards)
        self.assertEqual(keep_mask.tolist(), [False, True, False])
        self.assertEqual(num_filtered, 2)
        self.assertEqual(filtered.shape, (1, 4))

        adv, adv_keep, adv_filtered = compute_advantages(rewards, algorithm="dapo")
        self.assertEqual(adv_filtered, 2)
        self.assertEqual(adv_keep.tolist(), [False, True, False])
        np.testing.assert_allclose(adv[0], 0.0)
        np.testing.assert_allclose(adv[2], 0.0)
        self.assertGreater(np.std(adv[1]), 0.5)

        # Asymmetric clip-higher test: ratio = exp(cur - old) = 1.25 (between 1.20 and 1.28)
        old_lp = np.array([[-1.0, -1.0]], dtype=np.float32)
        delta_125 = float(np.log(1.25))
        cur_grpo = as_tensor([[-1.0 + delta_125, -1.0 + delta_125]], requires_grad=True, dtype="float")
        cur_dapo = as_tensor([[-1.0 + delta_125, -1.0 + delta_125]], requires_grad=True, dtype="float")
        advantages = np.array([1.0], dtype=np.float32)
        mask = np.array([[1.0, 1.0]], dtype=np.float32)

        loss_grpo, pg_grpo, _ = compute_policy_surrogate_loss(
            cur_grpo, old_lp, advantages, mask, algorithm="grpo", eps_low=0.2, eps_high=0.28
        )
        loss_grpo.backward()
        loss_dapo, pg_dapo, _ = compute_policy_surrogate_loss(
            cur_dapo, old_lp, advantages, mask, algorithm="dapo", eps_low=0.2, eps_high=0.28
        )
        loss_dapo.backward()

        # GRPO clips at 1 + 0.20 = 1.20 (zero gradient); DAPO allows up to 1 + 0.28 = 1.28 (active gradient)
        self.assertAlmostEqual(pg_grpo, -1.20, places=4)
        self.assertAlmostEqual(pg_dapo, -1.25, places=4)
        np.testing.assert_allclose(to_numpy(cur_grpo.grad), 0.0, atol=1e-6)
        np.testing.assert_allclose(to_numpy(cur_dapo.grad), -0.625, atol=1e-5)

        # Above 1 + eps_high = 1.28 -> DAPO also clips cleanly
        delta_135 = float(np.log(1.35))
        cur_dapo_hi = as_tensor([[-1.0 + delta_135, -1.0 + delta_135]], requires_grad=True, dtype="float")
        loss_hi, pg_hi, _ = compute_policy_surrogate_loss(
            cur_dapo_hi, old_lp, advantages, mask, algorithm="dapo", eps_low=0.2, eps_high=0.28
        )
        loss_hi.backward()
        self.assertAlmostEqual(pg_hi, -1.28, places=4)
        np.testing.assert_allclose(to_numpy(cur_dapo_hi.grad), 0.0, atol=1e-6)

        # Token-level averaging (DAPO) vs sequence-level averaging (GRPO) on unequal masks
        unequal_mask = np.array([[1.0, 0.0, 0.0], [1.0, 1.0, 1.0]], dtype=np.float32)
        seq_old = np.zeros((2, 3), dtype=np.float32)
        seq_cur = np.zeros((2, 3), dtype=np.float32)
        seq_adv = np.array([1.0, -1.0], dtype=np.float32)
        # Active token losses: row 0 -> [-1.0], row 1 -> [+1.0, +1.0, +1.0]
        # Token-level mean (DAPO) = (-1 + 1 + 1 + 1) / 4 = +0.5
        # Sequence-level mean (GRPO) = (-1/1 + (1+1+1)/3) / 2 = 0.0
        _, pg_tok_avg, _ = compute_policy_surrogate_loss(
            as_tensor(seq_cur, dtype="float"), seq_old, seq_adv, unequal_mask, algorithm="dapo"
        )
        _, pg_seq_avg, _ = compute_policy_surrogate_loss(
            as_tensor(seq_cur, dtype="float"), seq_old, seq_adv, unequal_mask, algorithm="grpo"
        )
        self.assertAlmostEqual(pg_tok_avg, 0.5, places=5)
        self.assertAlmostEqual(pg_seq_avg, 0.0, places=5)

        # End-to-end DAPO run where group 0 always has zero variance and group 1 has variance
        model = _make_small_model(vocab_size=16, seed=11)

        def mixed_var_verifier(
            prompts: List[List[int]],
            completions: List[List[int]],
            seeds: List[int],
        ) -> List[float]:
            out: List[float] = []
            for idx, comp in enumerate(completions):
                if idx < 4:
                    out.append(0.5)  # Prompt 0 group has zero variance
                else:
                    out.append(1.0 if comp[0] % 2 == 0 else 0.0)
            return out

        dapo_summary = run_rlvr_grpo_stage(
            model,
            {
                "algorithm": "dapo",
                "envRefs": [{"envId": "e1", "version": "1.0.0", "seedRange": [1, 2]}],
                "groupSize": 4,
                "maxCompletionTokens": 3,
                "klBeta": 0.01,
                "steps": 3,
                "lr": 0.01,
            },
            base_seed=99,
            verifier_fn=mixed_var_verifier,
        )
        self.assertEqual(dapo_summary["status"], "ok")
        self.assertEqual(dapo_summary["algorithm"], "dapo")
        self.assertGreaterEqual(dapo_summary["filteredZeroVarGroups"], 3)

    def test_dr_grpo_unbiased_advantage_and_reinforce_pp(self) -> None:
        rewards = np.array([[1.0, 3.0], [10.0, 20.0]], dtype=np.float64)

        dr_adv, dr_keep, dr_filt = compute_advantages(rewards, algorithm="dr_grpo")
        self.assertEqual(dr_filt, 0)
        self.assertEqual(dr_keep.tolist(), [True, True])
        # Unbiased r - mean(r) without dividing by std
        np.testing.assert_allclose(dr_adv, np.array([[-1.0, 1.0], [-5.0, 5.0]]), atol=1e-8)

        rpp_adv, _, rpp_filt = compute_advantages(rewards, algorithm="reinforce-pp")
        self.assertEqual(rpp_filt, 0)
        expected_rpp = (rewards - np.mean(rewards)) / max(float(np.std(rewards)), 1e-6)
        np.testing.assert_allclose(rpp_adv, expected_rpp, atol=1e-8)

        for algo in ("dr_grpo", "reinforce-pp"):
            model = _make_small_model(vocab_size=16, seed=19)
            res = run_rlvr_grpo_stage(
                model,
                {
                    "algorithm": algo,
                    "envRefs": [{"envId": "e1", "version": "1.0.0", "seedRange": [0, 4]}],
                    "groupSize": 3,
                    "maxCompletionTokens": 3,
                    "klBeta": 0.01,
                    "steps": 3,
                    "lr": 0.02,
                },
                base_seed=55,
            )
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["algorithm"], algo)
            self.assertEqual(res["verifierMode"], "local_fallback")
            self.assertTrue(np.isfinite(res["meanReward"]))

    def test_token_level_observation_masking_blocks_gradients(self) -> None:
        # prompt_len=3, completion_len=4 -> target sequence length = 6 (indices 0..5)
        # indices 0,1 are prompt tokens -> masked to 0
        # indices 2,3,4,5 correspond to completion tokens 0,1,2,3
        obs_masks = np.array([[0, 1, 1, 0], [0, 0, 1, 0]], dtype=np.float32)
        loss_mask = build_completion_loss_mask(
            batch_size=2,
            prompt_len=3,
            completion_len=4,
            observation_masks=obs_masks,
        )
        expected_mask = np.array(
            [
                [0.0, 0.0, 1.0, 0.0, 0.0, 1.0],
                [0.0, 0.0, 1.0, 1.0, 0.0, 1.0],
            ],
            dtype=np.float32,
        )
        np.testing.assert_allclose(loss_mask, expected_mask)

        cur_lp = as_tensor(np.full((2, 6), -1.0, dtype=np.float32), requires_grad=True, dtype="float")
        old_lp = np.full((2, 6), -1.0, dtype=np.float32)
        adv = np.array([1.0, -1.0], dtype=np.float32)

        loss, _, _ = compute_policy_surrogate_loss(
            cur_lp, old_lp, adv, loss_mask, algorithm="dapo"
        )
        loss.backward()
        grad = to_numpy(cur_lp.grad)

        # Prompt positions (cols 0,1) and observation positions (row0 cols 3,4; row1 col 4) must have 0 gradient
        np.testing.assert_allclose(grad[:, :2], 0.0, atol=1e-7)
        self.assertAlmostEqual(float(grad[0, 3]), 0.0, places=7)
        self.assertAlmostEqual(float(grad[0, 4]), 0.0, places=7)
        self.assertAlmostEqual(float(grad[1, 4]), 0.0, places=7)
        # Active completion positions must receive non-zero gradients
        self.assertNotAlmostEqual(float(grad[0, 2]), 0.0, places=5)
        self.assertNotAlmostEqual(float(grad[0, 5]), 0.0, places=5)
        self.assertNotAlmostEqual(float(grad[1, 2]), 0.0, places=5)

    def test_http_daemon_rlvr_endpoint_with_mock_server(self) -> None:
        received_requests: List[Dict[str, Any]] = []

        class _MockRlvrHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                received_requests.append({"path": self.path, "payload": payload})
                completions = payload["completions"]
                rewards = [1.0 if (sum(c) % 2 == 0) else 0.25 for c in completions]
                body = json.dumps({"rewards": rewards}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
                return

        server = ThreadingHTTPServer(("127.0.0.1", 0), _MockRlvrHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            endpoint = f"http://127.0.0.1:{port}"
            model = _make_small_model(vocab_size=16, seed=29)
            summary = run_rlvr_grpo_stage(
                model,
                {
                    "algorithm": "grpo",
                    "envRefs": [{"envId": "modelica-compile-sim", "version": "1.0.0", "seedRange": [1, 4]}],
                    "groupSize": 4,
                    "maxCompletionTokens": 4,
                    "klBeta": 0.01,
                    "steps": 3,
                    "lr": 0.02,
                },
                base_seed=77,
                rlvr_endpoint=endpoint,
            )
            self.assertEqual(summary["verifierMode"], "http_daemon")
            self.assertEqual(len(received_requests), 3)
            self.assertEqual(received_requests[0]["path"], "/verify")
            self.assertEqual(len(received_requests[0]["payload"]["completions"]), 8)

            # Also verify wiring through run_slm_recipe with rlvrEndpoint in cfg
            recipe = _make_rlvr_recipe(algorithm="dapo", rlvr_endpoint=f"{endpoint}/verify")
            with tempfile.TemporaryDirectory() as tmp:
                slm_summary = run_slm_recipe(recipe, Path(tmp) / "http_slm")
                self.assertEqual(slm_summary["stagesExecuted"], ["rlvr"])
                self.assertEqual(slm_summary["stages"]["rlvr"]["verifierMode"], "http_daemon")
                self.assertEqual(len(received_requests), 3 + 4)
                self.assertEqual(received_requests[-1]["path"], "/verify")
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_export_recipes_verl_prime_rl_and_trl(self) -> None:
        dapo_recipe = _make_rlvr_recipe(algorithm="dapo", rlvr_endpoint="http://127.0.0.1:9123")
        grpo_recipe = _make_rlvr_recipe(algorithm="grpo")

        # 1. veRL YAML config
        verl_dapo = generate_verl_config(dapo_recipe)
        self.assertIn("msx rlvr serve", verl_dapo)
        self.assertIn("modelscript_rlvr", verl_dapo)
        self.assertIn("ModelScriptVerlRewardAdapter", verl_dapo)
        self.assertIn("ModelScriptVerlAgentLoop", verl_dapo)
        self.assertIn("clip_ratio_low: 0.2", verl_dapo)
        self.assertIn("clip_ratio_high: 0.28", verl_dapo)
        self.assertIn('loss_agg_mode: "token-mean"', verl_dapo)
        self.assertIn("enable: true", verl_dapo)
        self.assertIn("http://127.0.0.1:9123", verl_dapo)

        verl_grpo = generate_verl_config(grpo_recipe)
        self.assertIn('loss_agg_mode: "seq-mean-token-mean"', verl_grpo)

        # 2. prime-rl / verifiers TOML config (parseable by stdlib tomllib)
        prime_toml = generate_prime_rl_config(dapo_recipe)
        parsed_toml = tomllib.loads(prime_toml)
        self.assertEqual(parsed_toml["experiment_name"], dapo_recipe["id"])
        self.assertEqual(parsed_toml["trainer"]["algorithm"], "dapo")
        self.assertTrue(parsed_toml["trainer"]["filter_zero_variance_groups"])
        self.assertEqual(parsed_toml["orchestrator"]["rollouts_per_example"], 4)
        env_block = parsed_toml["orchestrator"]["env"][0]
        self.assertEqual(env_block["id"], "ModelScriptMultiTurnVerifiersEnv")
        self.assertIn("msx rlvr serve", env_block["serve_command"])
        self.assertEqual(env_block["rlvr_endpoint"], "http://127.0.0.1:9123")
        self.assertEqual(env_block["env_refs"][0]["env_id"], "modelica-compile-sim")

        # 3. TRL GRPOTrainer Python script (valid Python AST)
        trl_script = generate_trl_grpo_script(dapo_recipe)
        ast.parse(trl_script)
        self.assertIn("GRPOTrainer", trl_script)
        self.assertIn("GRPOConfig", trl_script)
        self.assertIn("TrlMultiTurnRewardAdapter", trl_script)
        self.assertIn("loss_type='dapo'", trl_script)
        self.assertIn("LoraConfig", trl_script)
        self.assertIn("http://127.0.0.1:9123", trl_script)


if __name__ == "__main__":
    unittest.main()
