# SPDX-License-Identifier: AGPL-3.0-or-later
"""Comprehensive unittest suite for the pure-Python ``modelscript_rlvr`` SDK."""

from __future__ import annotations

import json
import os
import socket
import socketserver
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# Ensure `packages/rlvr-py` is importable even without editable install
_PKG_ROOT = Path(__file__).resolve().parents[1]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

import modelscript_rlvr  # noqa: E402
from modelscript_rlvr import (  # noqa: E402
    DaemonManager,
    ModelScriptRlvrEnv,
    RlvrApiError,
    RlvrClient,
    RlvrClientError,
    RlvrConnectionError,
    RlvrStepResult,
    RlvrVerdict,
    RolloutPool,
    VerifiersAdapter,
    make,
)


class _MockRlvrState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.next_session = 1
        self.sessions: dict[str, dict[str, Any]] = {}
        self.verify_batch_calls: list[list[dict[str, Any]]] = []
        self.ci_calls: list[dict[str, Any]] = []


def _make_rlvr_handler(state: _MockRlvrState) -> type[BaseHTTPRequestHandler]:
    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def address_string(self) -> str:
            # Needed for Unix domain sockets where client_address is an empty string/bytes
            return "unix-client"

        def _send_json(self, code: int, body: Any) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> Any:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            if self.path == "/health":
                self._send_json(200, {"ok": True, "service": "msx-rlvr-serve", "version": "1.0.0"})
                return
            self._send_json(404, {"error": f"Unknown GET route: {self.path}"})

        def do_POST(self) -> None:  # noqa: N802
            body = self._read_json()

            if self.path == "/reset":
                env_dir = body.get("env_dir")
                if not env_dir or env_dir == "missing-env":
                    self._send_json(404, {"error": f"Environment not found: {env_dir}"})
                    return
                seed = body.get("seed", 0)
                with state.lock:
                    sess_id = f"sess-{state.next_session}"
                    state.next_session += 1
                    state.sessions[sess_id] = {
                        "env_dir": env_dir,
                        "seed": seed,
                        "step": 0,
                        "files": {"Controller.mo": "model Controller end Controller;"},
                    }
                self._send_json(
                    200,
                    {
                        "session_id": sess_id,
                        "dialect": "modelica",
                        "observation": {
                            "prompt": f"Stabilize {env_dir} (seed={seed})",
                            "publicFiles": ["Controller.mo"],
                        },
                        "files": {"Controller.mo": "model Controller end Controller;"},
                        "info": {"env_dir": env_dir, "seed": seed},
                    },
                )
                return

            if self.path == "/step":
                sess_id = body.get("session_id")
                action = body.get("action")
                if action == "TRIGGER_500":
                    self._send_json(500, {"error": "Internal verifier fault"})
                    return
                with state.lock:
                    sess = state.sessions.get(str(sess_id))
                    if sess is None:
                        self._send_json(404, {"error": f"Unknown session_id: {sess_id}"})
                        return
                    sess["step"] += 1
                    step_idx = sess["step"]
                    if isinstance(action, dict) and action.get("type") == "edit_file":
                        sess["files"][action["path"]] = action["content"]

                is_submit = (
                    (isinstance(action, dict) and action.get("type") == "submit")
                    or (isinstance(action, str) and "PASS" in action)
                )
                if is_submit:
                    verdict = {
                        "passed": True,
                        "reward": 1.0,
                        "rawScore": 1.0,
                        "summary": "All rubric gates passed",
                        "gateResults": [
                            {"id": "syntax", "kind": "syntax", "passed": True, "score": 1.0}
                        ],
                        "sandboxStatus": "ok",
                        "fuelUsed": 4200,
                        "elapsedMs": 12.5,
                    }
                    self._send_json(
                        200,
                        {
                            "session_id": sess_id,
                            "step_index": step_idx,
                            "observation": {"status": "submitted", "message": "PASS"},
                            "reward": 1.0,
                            "terminated": True,
                            "truncated": False,
                            "verdict": verdict,
                            "diagnostics": [],
                            "info": {"step_index": step_idx, "files": dict(sess["files"])},
                        },
                    )
                    return

                self._send_json(
                    200,
                    {
                        "session_id": sess_id,
                        "step_index": step_idx,
                        "observation": {"status": "in_progress", "step": step_idx},
                        "reward": 0.25,
                        "terminated": False,
                        "truncated": False,
                        "diagnostics": [{"severity": "info", "message": f"Step {step_idx} ok"}],
                        "info": {"step_index": step_idx},
                    },
                )
                return

            if self.path == "/verify-batch":
                items = body.get("items")
                if not isinstance(items, list):
                    self._send_json(400, {"error": "Expected 'items' list"})
                    return
                with state.lock:
                    state.verify_batch_calls.append(items)

                verdicts = []
                for item in items:
                    files = item.get("files", {})
                    joined = " ".join(str(v) for v in files.values()) if isinstance(files, dict) else str(files)
                    seed = int(item.get("seed", 0))
                    passed = "GOOD" in joined
                    reward = round(1.0 + 0.01 * seed, 4) if passed else 0.0
                    verdicts.append(
                        {
                            "passed": passed,
                            "reward": reward,
                            "rawScore": reward,
                            "summary": "Verified OK" if passed else "Failed spec",
                            "gateResults": [
                                {"id": "syntax", "kind": "syntax", "passed": passed, "score": 1.0 if passed else 0.0}
                            ],
                            "sandboxStatus": "ok",
                            "fuelUsed": 1500,
                            "peakMemoryBytes": 65536,
                            "elapsedMs": 4.2,
                        }
                    )
                self._send_json(200, {"verdicts": verdicts})
                return

            if self.path == "/ci":
                env_dir = body.get("env_dir")
                if env_dir == "bad-ci":
                    self._send_json(400, {"error": "CI manifest invalid"})
                    return
                with state.lock:
                    state.ci_calls.append(body)
                self._send_json(
                    200,
                    {
                        "env_dir": env_dir,
                        "passed": True,
                        "total_checks": 3,
                        "passed_checks": 3,
                    },
                )
                return

            self._send_json(404, {"error": f"Unknown POST route: {self.path}"})

    return _Handler


if hasattr(socketserver, "ThreadingUnixStreamServer"):

    class _ThreadingUnixHTTPServer(socketserver.ThreadingUnixStreamServer):
        allow_reuse_address = True


class TestModelScriptRlvrSdk(unittest.TestCase):
    http_server: ThreadingHTTPServer
    http_thread: threading.Thread
    state: _MockRlvrState
    endpoint: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockRlvrState()
        cls.http_server = ThreadingHTTPServer(("127.0.0.1", 0), _make_rlvr_handler(cls.state))
        host, port = cls.http_server.server_address
        cls.endpoint = f"http://{host}:{port}"
        cls.http_thread = threading.Thread(target=cls.http_server.serve_forever, daemon=True)
        cls.http_thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.http_server.shutdown()
        cls.http_server.server_close()
        cls.http_thread.join(timeout=2.0)

    def test_top_level_exports(self) -> None:
        for symbol in (
            "make",
            "ModelScriptRlvrEnv",
            "RolloutPool",
            "DaemonManager",
            "RlvrVerdict",
            "RlvrStepResult",
            "RlvrClient",
            "VerifiersAdapter",
        ):
            self.assertTrue(hasattr(modelscript_rlvr, symbol), f"Missing export: {symbol}")

    def test_client_http_endpoints(self) -> None:
        with RlvrClient(endpoint=self.endpoint) as client:
            health = client.health()
            self.assertTrue(health["ok"])
            self.assertEqual(health["service"], "msx-rlvr-serve")

            reset_res = client.reset("envs/modelica-stabilize", seed=42)
            sess_id = reset_res["session_id"]
            self.assertTrue(sess_id.startswith("sess-"))
            self.assertEqual(reset_res["info"]["seed"], 42)

            step1 = client.step(
                sess_id,
                {"type": "edit_file", "path": "Controller.mo", "content": "model Controller parameter Real k=2; end Controller;"},
            )
            self.assertIsInstance(step1, RlvrStepResult)
            self.assertAlmostEqual(step1.reward, 0.25)
            self.assertFalse(step1.terminated)
            self.assertFalse(step1.truncated)

            step2 = client.step(sess_id, {"type": "submit"})
            self.assertTrue(step2.terminated)
            self.assertAlmostEqual(step2.reward, 1.0)
            self.assertIsNotNone(step2.verdict)
            assert step2.verdict is not None
            self.assertTrue(step2.verdict.passed)
            self.assertEqual(step2.verdict.fuel_used, 4200)

            verdicts = client.verify_batch(
                [
                    {"env_dir": "envs/spice-opamp", "seed": 3, "files": {"amp.sp": "GOOD"}},
                    {"env_dir": "envs/spice-opamp", "seed": 4, "files": {"amp.sp": "BAD"}},
                ]
            )
            self.assertEqual(len(verdicts), 2)
            self.assertTrue(verdicts[0].passed)
            self.assertAlmostEqual(verdicts[0].reward, 1.03)
            self.assertFalse(verdicts[1].passed)
            self.assertAlmostEqual(verdicts[1].reward, 0.0)

            ci_res = client.run_ci("envs/modelica-stabilize")
            self.assertTrue(ci_res["passed"])
            self.assertEqual(ci_res["passed_checks"], 3)

    @unittest.skipUnless(hasattr(socket, "AF_UNIX"), "AF_UNIX not supported on this platform")
    def test_client_unix_domain_socket_transport(self) -> None:
        uds_state = _MockRlvrState()
        with tempfile.TemporaryDirectory(prefix="msx_rlvr_uds_") as tmpdir:
            sock_path = os.path.join(tmpdir, "rlvr.sock")
            uds_server = _ThreadingUnixHTTPServer(sock_path, _make_rlvr_handler(uds_state))
            uds_thread = threading.Thread(target=uds_server.serve_forever, daemon=True)
            uds_thread.start()
            try:
                uds_endpoint = f"unix://{sock_path}"
                with RlvrClient(endpoint=uds_endpoint) as client:
                    health = client.health()
                    self.assertTrue(health["ok"])

                    reset_res = client.reset("envs/uds-env", seed=9)
                    sess_id = reset_res["session_id"]

                    step_res = client.step(sess_id, {"type": "submit"})
                    self.assertTrue(step_res.terminated)
                    self.assertAlmostEqual(step_res.reward, 1.0)

                    verdicts = client.verify_batch(
                        [{"env_dir": "envs/uds-env", "seed": 5, "files": {"main.mo": "GOOD"}}]
                    )
                    self.assertEqual(len(verdicts), 1)
                    self.assertTrue(verdicts[0].passed)
                    self.assertAlmostEqual(verdicts[0].reward, 1.05)

                    ci_res = client.run_ci("envs/uds-env")
                    self.assertTrue(ci_res["passed"])
            finally:
                uds_server.shutdown()
                uds_server.server_close()
                uds_thread.join(timeout=2.0)

    def test_env_multi_turn_trajectory_and_export_trace(self) -> None:
        with make("envs/modelica-stabilize", seed=7, endpoint=self.endpoint) as env:
            self.assertIsInstance(env, ModelScriptRlvrEnv)
            obs0, info0 = env.reset(seed=7)
            self.assertIn("prompt", obs0)
            self.assertEqual(info0["seed"], 7)

            obs1, r1, term1, trunc1, info1 = env.step(
                {"type": "edit_file", "path": "Controller.mo", "content": "model Controller Real x; end Controller;"}
            )
            self.assertAlmostEqual(r1, 0.25)
            self.assertFalse(term1)
            self.assertFalse(trunc1)
            self.assertEqual(info1["step_index"], 1)

            obs2, r2, term2, trunc2, _info2 = env.step({"type": "submit"})
            self.assertAlmostEqual(r2, 1.0)
            self.assertTrue(term2)
            self.assertFalse(trunc2)
            self.assertEqual(obs2["status"], "submitted")

            trace = env.export_trace()
            self.assertEqual(trace["schemaVersion"], "1.0.0")
            self.assertEqual(trace["envId"], "envs/modelica-stabilize")
            self.assertEqual(trace["seed"], 7)
            self.assertEqual(trace["totalSteps"], 2)
            self.assertAlmostEqual(trace["finalReward"], 1.0)
            self.assertAlmostEqual(trace["totalReward"], 1.25)
            self.assertTrue(trace["passed"])
            self.assertEqual(trace["dialect"], "modelica")
            self.assertIn("Controller.mo", trace["finalFiles"])
            self.assertEqual(len(trace["steps"]), 2)
            self.assertIn("verdict", trace)

            jsonl_line = env.export_trace_jsonl()
            self.assertNotIn("\n", jsonl_line)
            parsed = json.loads(jsonl_line)
            self.assertEqual(parsed["totalSteps"], 2)

    def test_env_max_steps_truncation(self) -> None:
        with ModelScriptRlvrEnv("envs/trunc-test", seed=1, endpoint=self.endpoint, max_steps=2) as env:
            env.reset()
            _, _, term1, trunc1, _ = env.step({"type": "check_diagnostics"})
            self.assertFalse(term1)
            self.assertFalse(trunc1)
            _, _, term2, trunc2, _ = env.step({"type": "check_diagnostics"})
            self.assertFalse(term2)
            self.assertTrue(trunc2)
            self.assertTrue(env.export_trace()["truncated"])

    def test_rollout_pool_verify_batch_concurrent_order_and_trace(self) -> None:
        items = [
            {
                "env_dir": "envs/spice-opamp",
                "seed": idx,
                "files": {"amp.sp": "GOOD netlist" if idx % 2 == 0 else "BAD netlist"},
            }
            for idx in range(10)
        ]
        with RolloutPool(endpoint=self.endpoint, workers=4) as pool:
            verdicts = pool.verify_batch(items)

        self.assertEqual(len(verdicts), 10)
        for idx, verdict in enumerate(verdicts):
            self.assertIsInstance(verdict, RlvrVerdict)
            if idx % 2 == 0:
                self.assertTrue(verdict.passed)
                self.assertAlmostEqual(verdict.reward, round(1.0 + 0.01 * idx, 4))
            else:
                self.assertFalse(verdict.passed)
                self.assertAlmostEqual(verdict.reward, 0.0)

            trace_dict = verdict.to_trace_dict()
            self.assertEqual(trace_dict["schemaVersion"], "1.0.0")
            self.assertEqual(trace_dict["envId"], "envs/spice-opamp")
            self.assertEqual(trace_dict["seed"], idx)
            self.assertEqual(trace_dict["passed"], verdict.passed)
            self.assertEqual(trace_dict["finalReward"], verdict.reward)
            self.assertIn("amp.sp", trace_dict["finalFiles"])
            self.assertEqual(len(trace_dict["steps"]), 1)

    def test_verifiers_adapter_rollout_and_scoring(self) -> None:
        with VerifiersAdapter("envs/modelica-stabilize", endpoint=self.endpoint, workers=2) as adapter:
            # Single-turn GRPO / verifiers scoring with fenced code extraction
            rewards = adapter(
                prompts=["p1", "p2"],
                completions=[
                    "Here is the solution:\n```modelica\nGOOD model\n```",
                    [{"role": "assistant", "content": "```modelica\nBAD model\n```"}],
                ],
                seeds=[2, 3],
            )
            self.assertEqual(len(rewards), 2)
            self.assertAlmostEqual(rewards[0], 1.02)
            self.assertAlmostEqual(rewards[1], 0.0)

            # Multi-turn rollout
            turn_counter = {"n": 0}

            def _policy(obs: Any, info: dict[str, Any]) -> dict[str, Any]:
                turn_counter["n"] += 1
                if turn_counter["n"] == 1:
                    return {"type": "edit_file", "path": "Controller.mo", "content": "model Controller end Controller;"}
                return {"type": "submit"}

            rollout = adapter.rollout(_policy, seed=5, max_turns=4)
            self.assertTrue(rollout["passed"])
            self.assertTrue(rollout["terminated"])
            self.assertEqual(rollout["turns"], 2)
            self.assertAlmostEqual(rollout["reward"], 1.0)
            self.assertEqual(rollout["trace"]["totalSteps"], 2)

    def test_daemon_manager_lifecycle_and_early_exit_error(self) -> None:
        server_script = """
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
port = int(sys.argv[sys.argv.index("--port") + 1])
class H(BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        body = json.dumps({"ok": True, "port": port}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
HTTPServer(("127.0.0.1", port), H).serve_forever()
"""
        with DaemonManager(
            command=[sys.executable, "-c", server_script],
            startup_timeout=5.0,
        ) as daemon:
            self.assertTrue(daemon.is_running)
            self.assertTrue(daemon.endpoint.startswith("http://127.0.0.1:"))
            with RlvrClient(endpoint=daemon.endpoint, auto_spawn=False) as client:
                self.assertTrue(client.health()["ok"])
            proc = daemon.process
        self.assertIsNotNone(proc)
        assert proc is not None
        self.assertIsNotNone(proc.poll())

        # Early exit must raise RlvrConnectionError with stderr details
        failing_daemon = DaemonManager(
            command=[sys.executable, "-c", "import sys; sys.stderr.write('boom\\n'); sys.exit(2)"],
            startup_timeout=2.0,
        )
        with self.assertRaises(RlvrConnectionError) as ctx:
            failing_daemon.start()
        self.assertIn("exited early with code 2", str(ctx.exception))
        self.assertIn("boom", str(ctx.exception))

    def test_error_propagation(self) -> None:
        with RlvrClient(endpoint=self.endpoint) as client:
            # 404 on missing env
            with self.assertRaises(RlvrApiError) as ctx404:
                client.reset("missing-env")
            self.assertEqual(ctx404.exception.status_code, 404)
            self.assertIn("Environment not found", ctx404.exception.message)

            # 404 on unknown session
            with self.assertRaises(RlvrApiError) as ctx_sess:
                client.step("sess-does-not-exist", {"type": "submit"})
            self.assertEqual(ctx_sess.exception.status_code, 404)

            # 500 internal error
            with self.assertRaises(RlvrApiError) as ctx500:
                client.step("sess-1", "TRIGGER_500")
            self.assertEqual(ctx500.exception.status_code, 500)
            self.assertIn("Internal verifier fault", ctx500.exception.message)

            # 400 on bad CI
            with self.assertRaises(RlvrApiError) as ctx400:
                client.run_ci("bad-ci")
            self.assertEqual(ctx400.exception.status_code, 400)

        # Closed client raises RlvrClientError
        with self.assertRaises(RlvrClientError):
            client.health()

        # Unreachable Unix socket raises RlvrConnectionError
        if hasattr(socket, "AF_UNIX"):
            with RlvrClient(endpoint="unix:///tmp/nonexistent-msx-rlvr-test.sock", auto_spawn=False) as bad_client:
                with self.assertRaises(RlvrConnectionError):
                    bad_client.health()

    def test_trl_reward_func_and_verl_compute_score(self) -> None:
        examples_dir = _PKG_ROOT / "examples"
        if str(examples_dir) not in sys.path:
            sys.path.insert(0, str(examples_dir))
        from trl_verl_grpo_adapter import (  # type: ignore[import-not-found]
            make_trl_reward_func,
            verl_compute_score,
        )

        # 1. TRL GRPOTrainer drop-in reward callback: (prompts, completions, **kwargs) -> list[float]
        reward_fn = make_trl_reward_func(
            "envs/modelica-stabilize",
            endpoint=self.endpoint,
            workers=2,
        )
        try:
            rewards = reward_fn(
                ["Stabilize plant 1", "Stabilize plant 2", "Stabilize plant 3"],
                [
                    "```modelica\nGOOD controller\n```",
                    [{"role": "assistant", "content": "```modelica\nBAD controller\n```"}],
                    {"content": "```modelica\nGOOD controller v2\n```"},
                ],
                seeds=[2, 3, 5],
            )
            self.assertEqual(len(rewards), 3)
            self.assertAlmostEqual(rewards[0], 1.02)
            self.assertAlmostEqual(rewards[1], 0.0)
            self.assertAlmostEqual(rewards[2], 1.05)
            self.assertEqual(reward_fn([], []), [])
        finally:
            reward_fn.close()

        # 2. veRL drop-in custom reward function: compute_score(data_source, solution_str, ground_truth, extra_info)
        pass_res = verl_compute_score(
            data_source="envs/modelica-stabilize",
            solution_str="```modelica\nGOOD solution\n```",
            ground_truth={"seed": 4},
            extra_info={"endpoint": self.endpoint, "filename": "Controller.mo"},
        )
        self.assertAlmostEqual(pass_res["score"], 1.04)
        self.assertTrue(pass_res["hard_pass"])
        self.assertIsNone(pass_res["stl_margin"])

        fail_res = verl_compute_score(
            data_source="envs/modelica-stabilize",
            solution_str="```modelica\nBAD solution\n```",
            ground_truth=None,
            extra_info={"endpoint": self.endpoint, "seed": 1, "filename": "Controller.mo"},
        )
        self.assertAlmostEqual(fail_res["score"], 0.0)
        self.assertFalse(fail_res["hard_pass"])
        self.assertIsNone(fail_res["stl_margin"])


if __name__ == "__main__":
    unittest.main()
