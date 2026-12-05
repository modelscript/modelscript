# SPDX-License-Identifier: AGPL-3.0-or-later

"""
External RLVR Ecosystem Recipe Exporters (`veRL`, `prime-rl`, `TRL`).

Generates ready-to-run configuration files and training scripts from a
`SlmTrainingRecipeV1` dictionary (`modelscript.slm-recipe.v1`) wired to
`modelscript_rlvr` adapters and the `msx rlvr serve` verifier daemon.
"""

from __future__ import annotations

import json
from typing import Any, Dict, List


def _yaml_scalar(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    return json.dumps(str(value))


def _toml_scalar(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, list):
        return "[" + ", ".join(_toml_scalar(v) for v in value) + "]"
    return json.dumps(str(value))


def _extract_recipe_rlvr_context(recipe: Dict[str, Any]) -> Dict[str, Any]:
    if not isinstance(recipe, dict):
        raise ValueError("Recipe must be a JSON object.")

    recipe_id = str(recipe.get("id") or "msx-rlvr-run").strip()
    recipe_name = str(recipe.get("name") or recipe_id).strip()
    model_cfg = recipe.get("model") if isinstance(recipe.get("model"), dict) else {}
    rlvr_cfg = recipe.get("rlvr") if isinstance(recipe.get("rlvr"), dict) else {}

    mode = str(model_cfg.get("mode") or "qlora-base")
    if mode == "qlora-base":
        model_uri = str(model_cfg.get("baseModelUri") or "Qwen/Qwen2.5-Coder-1.5B")
    else:
        model_uri = str(model_cfg.get("baseModelUri") or f"./checkpoints/{recipe_id}")

    algorithm = str(rlvr_cfg.get("algorithm") or "grpo").strip()
    group_size = int(rlvr_cfg.get("groupSize", rlvr_cfg.get("group_size", 4)))
    max_completion_tokens = int(
        rlvr_cfg.get("maxCompletionTokens", rlvr_cfg.get("max_completion_tokens", 256))
    )
    kl_beta = float(rlvr_cfg.get("klBeta", rlvr_cfg.get("kl_beta", 0.02)))
    steps = int(rlvr_cfg.get("steps", 100))
    lr = float(rlvr_cfg.get("lr", 1e-5))
    eps_low = float(rlvr_cfg.get("epsLow", rlvr_cfg.get("eps_low", 0.2)))
    eps_high = float(
        rlvr_cfg.get("epsHigh", rlvr_cfg.get("eps_high", 0.28 if algorithm == "dapo" else 0.2))
    )
    endpoint = str(
        rlvr_cfg.get("rlvrEndpoint")
        or rlvr_cfg.get("rlvr_endpoint")
        or "http://127.0.0.1:8787"
    ).strip()
    raw_envs = rlvr_cfg.get("envRefs") or rlvr_cfg.get("env_refs") or [
        {"envId": "modelica-compile-sim", "version": "1.0.0", "seedRange": [0, 100]}
    ]
    env_refs: List[Dict[str, Any]] = []
    for env in raw_envs:
        if isinstance(env, dict):
            seed_range = list(env.get("seedRange") or [0, 100])
            env_refs.append(
                {
                    "envId": str(env.get("envId") or "modelica-compile-sim"),
                    "version": str(env.get("version") or "1.0.0"),
                    "seedRange": [int(seed_range[0]), int(seed_range[-1])],
                }
            )

    return {
        "recipe_id": recipe_id,
        "recipe_name": recipe_name,
        "mode": mode,
        "model_uri": model_uri,
        "seq_len": int(model_cfg.get("seqLen") or 512),
        "lora_rank": int(model_cfg.get("loraRank") or 16),
        "lora_alpha": float(model_cfg.get("loraAlpha") or 32.0),
        "target_modules": [str(m) for m in (model_cfg.get("targetModules") or ["q_proj", "k_proj", "v_proj", "o_proj"])],
        "algorithm": algorithm,
        "group_size": group_size,
        "max_completion_tokens": max_completion_tokens,
        "kl_beta": kl_beta,
        "steps": steps,
        "lr": lr,
        "eps_low": eps_low,
        "eps_high": eps_high,
        "endpoint": endpoint,
        "env_refs": env_refs,
    }


def generate_verl_config(recipe: Dict[str, Any]) -> str:
    """
    Generates a YAML training configuration for `veRL` (`verl.trainer.main_ppo`)
    configured for GRPO / DAPO with `modelscript_rlvr` reward and agent-loop
    adapters backed by `msx rlvr serve`.
    """
    ctx = _extract_recipe_rlvr_context(recipe)
    algo = ctx["algorithm"]
    is_dapo = algo == "dapo"
    is_dr_grpo = algo == "dr_grpo"
    adv_estimator = "reinforce_plus_plus" if algo == "reinforce-pp" else "grpo"
    loss_agg_mode = "token-mean" if is_dapo else "seq-mean-token-mean"
    serve_cmd = "msx rlvr serve --host 127.0.0.1 --port 8787"

    lines = [
        f"# Auto-generated veRL RLVR config for {ctx['recipe_name']} ({ctx['recipe_id']})",
        f"# Start verifier daemon first: {serve_cmd}",
        "",
        "algorithm:",
        f"  adv_estimator: {_yaml_scalar(adv_estimator)}",
        f"  norm_adv_by_std_in_grpo: {_yaml_scalar(not is_dr_grpo)}",
        "  use_kl_in_reward: false",
        "  kl_ctrl:",
        "    type: fixed",
        f"    kl_coef: {_yaml_scalar(ctx['kl_beta'])}",
        "  filter_groups:",
        f"    enable: {_yaml_scalar(is_dapo)}",
        "    metric: seq_final_reward",
        "    max_num_gen_batches: 10",
        "",
        "data:",
        f"  max_prompt_length: {_yaml_scalar(ctx['seq_len'])}",
        f"  max_response_length: {_yaml_scalar(ctx['max_completion_tokens'])}",
        "  train_batch_size: 64",
        "  return_raw_chat: true",
        "",
        "actor_rollout_ref:",
        "  model:",
        f"    path: {_yaml_scalar(ctx['model_uri'])}",
        "    enable_gradient_checkpointing: true",
        "  actor:",
        "    optim:",
        f"      lr: {_yaml_scalar(ctx['lr'])}",
        f"    use_kl_loss: {_yaml_scalar(ctx['kl_beta'] > 0.0)}",
        f"    kl_loss_coef: {_yaml_scalar(ctx['kl_beta'])}",
        "    kl_loss_type: low_var_kl",
        f"    clip_ratio_low: {_yaml_scalar(ctx['eps_low'])}",
        f"    clip_ratio_high: {_yaml_scalar(ctx['eps_high'])}",
        f"    loss_agg_mode: {_yaml_scalar(loss_agg_mode)}",
        "  rollout:",
        "    name: vllm",
        f"    n: {_yaml_scalar(ctx['group_size'])}",
        f"    response_length: {_yaml_scalar(ctx['max_completion_tokens'])}",
        "    multi_turn:",
        "      enable: true",
        "      max_turns: 4",
        "      agent_loop_module: \"modelscript_rlvr.verl_agent_loop\"",
        "      agent_loop_class: \"ModelScriptVerlAgentLoop\"",
        "",
        "custom_reward_function:",
        "  path: \"modelscript_rlvr.verl_reward\"",
        "  name: \"ModelScriptVerlRewardAdapter\"",
        "",
        "reward_model:",
        "  enable: false",
        "  reward_manager: \"modelscript_rlvr\"",
        "",
        "modelscript_rlvr:",
        f"  serve_command: {_yaml_scalar(serve_cmd)}",
        f"  endpoint: {_yaml_scalar(ctx['endpoint'])}",
        "  reward_adapter: \"modelscript_rlvr.verl_reward.ModelScriptVerlRewardAdapter\"",
        "  agent_loop_adapter: \"modelscript_rlvr.verl_agent_loop.ModelScriptVerlAgentLoop\"",
        "  env_refs:",
    ]
    for env in ctx["env_refs"]:
        lines.extend(
            [
                f"    - env_id: {_yaml_scalar(env['envId'])}",
                f"      version: {_yaml_scalar(env['version'])}",
                f"      seed_range: [{env['seedRange'][0]}, {env['seedRange'][1]}]",
            ]
        )

    lines.extend(
        [
            "",
            "trainer:",
            "  project_name: \"modelscript-rlvr\"",
            f"  experiment_name: {_yaml_scalar(ctx['recipe_id'])}",
            f"  total_training_steps: {_yaml_scalar(ctx['steps'])}",
            "  n_gpus_per_node: 1",
            "  nnodes: 1",
            "",
        ]
    )
    return "\n".join(lines)


def generate_prime_rl_config(recipe: Dict[str, Any]) -> str:
    """
    Generates a TOML configuration for `prime-rl` / `verifiers` wired to
    `ModelScriptMultiTurnVerifiersEnv` and the `msx rlvr serve` daemon.
    """
    ctx = _extract_recipe_rlvr_context(recipe)
    algo = ctx["algorithm"]
    is_dapo = algo == "dapo"
    serve_cmd = "msx rlvr serve --host 127.0.0.1 --port 8787"

    lines = [
        f"# Auto-generated prime-rl / verifiers config for {ctx['recipe_name']} ({ctx['recipe_id']})",
        f"# Start verifier daemon first: {serve_cmd}",
        "",
        f"experiment_name = {_toml_scalar(ctx['recipe_id'])}",
        f"max_steps = {_toml_scalar(ctx['steps'])}",
        "",
        "[model]",
        f"name = {_toml_scalar(ctx['model_uri'])}",
        f"mode = {_toml_scalar(ctx['mode'])}",
        f"seq_len = {_toml_scalar(ctx['seq_len'])}",
        f"lora_rank = {_toml_scalar(ctx['lora_rank'])}",
        f"lora_alpha = {_toml_scalar(ctx['lora_alpha'])}",
        f"target_modules = {_toml_scalar(ctx['target_modules'])}",
        "",
        "[trainer]",
        f"algorithm = {_toml_scalar(algo)}",
        f"learning_rate = {_toml_scalar(ctx['lr'])}",
        f"kl_coef = {_toml_scalar(ctx['kl_beta'])}",
        f"clip_ratio_low = {_toml_scalar(ctx['eps_low'])}",
        f"clip_ratio_high = {_toml_scalar(ctx['eps_high'])}",
        f"filter_zero_variance_groups = {_toml_scalar(is_dapo)}",
        f"token_level_loss = {_toml_scalar(is_dapo)}",
        "",
        "[orchestrator]",
        f"rollouts_per_example = {_toml_scalar(ctx['group_size'])}",
        f"max_tokens = {_toml_scalar(ctx['max_completion_tokens'])}",
        "batch_size = 64",
        "",
        "[[orchestrator.env]]",
        'id = "ModelScriptMultiTurnVerifiersEnv"',
        'env_cls = "modelscript_rlvr.verifiers_env.ModelScriptMultiTurnVerifiersEnv"',
        f"rlvr_endpoint = {_toml_scalar(ctx['endpoint'])}",
        f"serve_command = {_toml_scalar(serve_cmd)}",
        "max_turns = 4",
        "",
    ]

    for env in ctx["env_refs"]:
        lines.extend(
            [
                "[[orchestrator.env.env_refs]]",
                f"env_id = {_toml_scalar(env['envId'])}",
                f"version = {_toml_scalar(env['version'])}",
                f"seed_range = {_toml_scalar(env['seedRange'])}",
                "",
            ]
        )

    return "\n".join(lines)


def generate_trl_grpo_script(recipe: Dict[str, Any]) -> str:
    """
    Generates a ready-to-run Python `TRL` `GRPOTrainer` script wired to
    `TrlMultiTurnRewardAdapter` and `msx rlvr serve`.
    """
    ctx = _extract_recipe_rlvr_context(recipe)
    algo = ctx["algorithm"]
    loss_type = "dapo" if algo == "dapo" else ("dr_grpo" if algo == "dr_grpo" else "grpo")
    scale_rewards = False if algo == "dr_grpo" else True
    output_dir = f"./outputs/{ctx['recipe_id']}-rlvr"

    lora_setup = ""
    trainer_peft_arg = ""
    peft_import = ""
    if ctx["mode"] == "qlora-base":
        peft_import = "from peft import LoraConfig\n"
        lora_setup = (
            "    peft_config = LoraConfig(\n"
            f"        r={ctx['lora_rank']},\n"
            f"        lora_alpha={ctx['lora_alpha']},\n"
            f"        target_modules={ctx['target_modules']!r},\n"
            '        task_type="CAUSAL_LM",\n'
            "    )\n"
        )
        trainer_peft_arg = "        peft_config=peft_config,\n"

    script = (
        "# SPDX-License-Identifier: AGPL-3.0-or-later\n"
        f'"""Auto-generated TRL GRPOTrainer RLVR script for {ctx["recipe_name"]} ({ctx["recipe_id"]})."""\n\n'
        "# Start verifier daemon first: msx rlvr serve --host 127.0.0.1 --port 8787\n\n"
        "from __future__ import annotations\n\n"
        "from datasets import Dataset\n"
        f"{peft_import}"
        "from transformers import AutoModelForCausalLM, AutoTokenizer\n"
        "from trl import GRPOConfig, GRPOTrainer\n"
        "from modelscript_rlvr import TrlMultiTurnRewardAdapter\n\n"
        f"MODEL_URI = {ctx['model_uri']!r}\n"
        f"RLVR_ENDPOINT = {ctx['endpoint']!r}\n"
        f"OUTPUT_DIR = {output_dir!r}\n"
        f"ENV_REFS = {ctx['env_refs']!r}\n\n\n"
        "def build_prompt_dataset() -> Dataset:\n"
        "    rows = []\n"
        "    for env in ENV_REFS:\n"
        '        seed_lo, seed_hi = env["seedRange"]\n'
        "        for seed in range(int(seed_lo), min(int(seed_hi) + 1, int(seed_lo) + 16)):\n"
        "            rows.append(\n"
        "                {\n"
        '                    "prompt": f"Solve ModelScript environment {env[\'envId\']} (v{env[\'version\']}) seed={seed}.",\n'
        '                    "env_id": env["envId"],\n'
        '                    "seed": seed,\n'
        "                }\n"
        "            )\n"
        "    return Dataset.from_list(rows)\n\n\n"
        "def main() -> None:\n"
        "    tokenizer = AutoTokenizer.from_pretrained(MODEL_URI)\n"
        "    if tokenizer.pad_token is None:\n"
        "        tokenizer.pad_token = tokenizer.eos_token\n"
        "    model = AutoModelForCausalLM.from_pretrained(MODEL_URI)\n\n"
        "    reward_adapter = TrlMultiTurnRewardAdapter(\n"
        "        endpoint=RLVR_ENDPOINT,\n"
        "        env_refs=ENV_REFS,\n"
        "    )\n\n"
        "    training_args = GRPOConfig(\n"
        "        output_dir=OUTPUT_DIR,\n"
        f"        learning_rate={ctx['lr']!r},\n"
        f"        max_steps={ctx['steps']!r},\n"
        f"        num_generations={ctx['group_size']!r},\n"
        f"        max_completion_tokens={ctx['max_completion_tokens']!r},\n"
        f"        beta={ctx['kl_beta']!r},\n"
        f"        loss_type={loss_type!r},\n"
        f"        epsilon={ctx['eps_low']!r},\n"
        f"        epsilon_high={ctx['eps_high']!r},\n"
        f"        scale_rewards={scale_rewards!r},\n"
        "        logging_steps=1,\n"
        "    )\n\n"
        f"{lora_setup}"
        "    trainer = GRPOTrainer(\n"
        "        model=model,\n"
        "        processing_class=tokenizer,\n"
        "        reward_funcs=[reward_adapter],\n"
        "        args=training_args,\n"
        "        train_dataset=build_prompt_dataset(),\n"
        f"{trainer_peft_arg}"
        "    )\n"
        "    trainer.train()\n"
        "    trainer.save_model(OUTPUT_DIR)\n\n\n"
        'if __name__ == "__main__":\n'
        "    main()\n"
    )
    return script
