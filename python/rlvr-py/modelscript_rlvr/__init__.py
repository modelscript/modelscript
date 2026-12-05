# SPDX-License-Identifier: AGPL-3.0-or-later
"""Python-first RLVR SDK for ModelScript engineering environments."""

from .async_client import (
    AsyncRlvrClient,
    AsyncRolloutEngine,
    DEFAULT_TOOL_SCHEMAS,
    extract_tool_calls,
    get_openai_tool_schemas,
    parse_openai_tool_call,
)
from .client import (
    DaemonManager,
    RlvrApiError,
    RlvrClient,
    RlvrClientError,
    RlvrConnectionError,
    RlvrStepResult,
    RlvrVerdict,
    RolloutPool,
)
from .env import ModelScriptRlvrEnv, VerifiersAdapter, make
from .gym_env import ModelScriptGymEnv
from .trainers import (
    MaskedTrajectory,
    ModelScriptMultiTurnVerifiersEnv,
    TokenTrajectoryMasker,
    TrlMultiTurnRewardAdapter,
    VerlAgentLoopAdapter,
    apply_text_patch,
    compute_grpo_advantages,
    extract_submission_files,
    filter_zero_variance_groups,
)
from .verifiers_adapter import batch_verify, make_reward_fn
from .wasm_fastpath import WasmtimeFastEvaluator

__all__ = [
    "make",
    "ModelScriptRlvrEnv",
    "VerifiersAdapter",
    "RolloutPool",
    "DaemonManager",
    "RlvrVerdict",
    "RlvrStepResult",
    "RlvrClient",
    "RlvrClientError",
    "RlvrConnectionError",
    "RlvrApiError",
    "ModelScriptGymEnv",
    "batch_verify",
    "make_reward_fn",
    "WasmtimeFastEvaluator",
    "AsyncRlvrClient",
    "AsyncRolloutEngine",
    "DEFAULT_TOOL_SCHEMAS",
    "get_openai_tool_schemas",
    "parse_openai_tool_call",
    "extract_tool_calls",
    "MaskedTrajectory",
    "TokenTrajectoryMasker",
    "compute_grpo_advantages",
    "filter_zero_variance_groups",
    "ModelScriptMultiTurnVerifiersEnv",
    "VerlAgentLoopAdapter",
    "TrlMultiTurnRewardAdapter",
    "apply_text_patch",
    "extract_submission_files",
]
