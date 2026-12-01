# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pure-stdlib unittest suite for AsyncRlvrClient, AsyncRolloutEngine, fork(), and trainers."""

from __future__ import annotations

import asyncio
import copy
import json
import math
import os
import socket
import socketserver
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

# Ensure `packages/rlvr-py` is importable even without editable install
_PKG_ROOT = Path(__file__).resolve().parents[1]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

import modelscript_rlvr  # noqa: E402
from modelscript_rlvr import (  # noqa: E402
    AsyncRlvrClient,
    AsyncRolloutEngine,
    ModelScriptGymEnv,
    ModelScriptMultiTurnVerifiersEnv,
    ModelScriptRlvrEnv,
    RlvrApiError,
    RlvrClient,
    RlvrClientError,
    RlvrConnectionError,
    TokenTrajectoryMasker,
    TrlMultiTurnRewardAdapter,
    VerlAgentLoopAdapter,
    apply_text_patch,
    compute_grpo_advantages,
    extract_submission_files,
    filter_zero_variance_groups,
)
from modelscript_rlvr.trainers import _HAS_VERIFIERS  # noqa: E402


class _MockAsyncServerState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.next_ep = 1
        self.episodes: dict[str, dict[str, Any]] = {}
        self.deleted_episodes: list[str] = []
        self.in_flight_steps = 0
        self.max_in_flight_steps = 0
        self.step_delay = 0.0
        self.batch_calls: list[dict[str, Any]] = []


def _make_async_mock_handler(state: _MockAsyncServerState) -> type[BaseHTTPRequestHandler]:
    class _Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def address_string(self) -> str:
            return "unix-client"

        def _send_json(self, code: int, body: Any, *, chunked: bool = False) -> None:
            raw = json.dumps(body).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Connection", "close")
            if chunked:
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                mid = max(1, len(raw) // 2)
                for part in (raw[:mid], raw[mid:]):
                    if not part:
                        continue
                    self.wfile.write(f"{len(part):x}\r\n".encode("ascii"))
                    self.wfile.write(part)
                    self.wfile.write(b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
            else:
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        def _read_json(self) -> Any:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)

            if path == "/health":
                self._send_json(200, {"ok": True, "service": "mock-async-rlvr"})
                return

            if path == "/v1/envs":
                chunked = qs.get("chunked", ["false"])[0].lower() == "true"
                self._send_json(
                    200,
                    {
                        "envs": [
                            {"id": "modelscript/modelica-pid@1.0.0", "domain": "modelica", "tier": "beta"},
                            {"id": "modelscript/spice-buck@1.0.0", "domain": "spice", "tier": "beta"},
                        ]
                    },
                    chunked=chunked,
                )
                return

            if path.startswith("/v1/envs/") and path.endswith("/tools"):
                env_id = unquote(path[len("/v1/envs/") : -len("/tools")])
                self._send_json(
                    200,
                    {
                        "env_id": env_id,
                        "tools": [
                            {"type": "function", "function": {"name": "read_file", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}},
                            {"type": "function", "function": {"name": "edit_file", "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}}}}},
                            {"type": "function", "function": {"name": "apply_patch", "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "patch": {"type": "string"}}}}},
                            {"type": "function", "function": {"name": "check_diagnostics", "parameters": {"type": "object", "properties": {}}}},
                            {"type": "function", "function": {"name": "run_public_sim", "parameters": {"type": "object", "properties": {}}}},
                            {"type": "function", "function": {"name": "submit", "parameters": {"type": "object", "properties": {}}}},
                        ],
                    },
                )
                return

            if path == "/v1/benchmarks":
                benchmarks = [
                    {"id": "bench-mo-1", "domain": "modelica", "tier": "beta", "difficulty": "medium"},
                    {"id": "bench-sp-1", "domain": "spice", "tier": "alpha", "difficulty": "hard"},
                    {"id": "bench-cad-1", "domain": "cad", "tier": "beta", "difficulty": "easy"},
                ]
                domain_filter = qs.get("domain", [None])[0]
                tier_filter = qs.get("tier", [None])[0]
                chunked = qs.get("chunked", ["false"])[0].lower() == "true"
                filtered = [
                    b
                    for b in benchmarks
                    if (domain_filter is None or b["domain"] == domain_filter)
                    and (tier_filter is None or b["tier"] == tier_filter)
                ]
                self._send_json(200, {"benchmarks": filtered}, chunked=chunked)
                return

            self._send_json(404, {"error": f"Unknown GET route: {path}"})

        def do_POST(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path
            body = self._read_json()

            if path == "/reset":
                env_dir = str(body.get("env_dir") or "default-env")
                seed = int(body.get("seed", 0))
                with state.lock:
                    ep_id = f"sess-{state.next_ep}"
                    state.next_ep += 1
                    state.episodes[ep_id] = {
                        "episode_id": ep_id,
                        "env_id": env_dir,
                        "seed": seed,
                        "max_steps": 8,
                        "step": 0,
                        "files": {"main.mo": "model Main Real x; end Main;"},
                    }
                self._send_json(
                    200,
                    {
                        "session_id": ep_id,
                        "dialect": "modelica",
                        "observation": {"prompt": f"Solve {env_dir} seed={seed}"},
                        "files": {"main.mo": "model Main Real x; end Main;"},
                        "info": {"seed": seed},
                    },
                )
                return

            if path == "/step":
                sess_id = str(body.get("session_id") or "")
                action = body.get("action")
                return self._handle_episode_step(sess_id, action, is_session_route=True)

            if path == "/v1/episodes":
                env_id = str(body.get("env_id") or "")
                if not env_id:
                    self._send_json(400, {"error": "Missing env_id"})
                    return
                seed = int(body.get("seed", 0))
                max_steps = int(body.get("max_steps", 8))
                with state.lock:
                    ep_id = f"ep-{state.next_ep}"
                    state.next_ep += 1
                    state.episodes[ep_id] = {
                        "episode_id": ep_id,
                        "env_id": env_id,
                        "seed": seed,
                        "max_steps": max_steps,
                        "step": 0,
                        "files": {"main.mo": "model Main\n  Real x;\nend Main;\n"},
                    }
                self._send_json(
                    201,
                    {
                        "episode_id": ep_id,
                        "observation": {"prompt": f"Solve {env_id} seed={seed}", "files": ["main.mo"]},
                        "info": {"seed": seed, "env_id": env_id},
                    },
                )
                return

            if path.startswith("/v1/episodes/") and path.endswith("/step"):
                ep_id = unquote(path[len("/v1/episodes/") : -len("/step")])
                return self._handle_episode_step(ep_id, body.get("action"), is_session_route=False)

            if (path.startswith("/v1/episodes/") or path.startswith("/v1/sessions/")) and path.endswith("/fork"):
                prefix = "/v1/episodes/" if path.startswith("/v1/episodes/") else "/v1/sessions/"
                ep_id = unquote(path[len(prefix) : -len("/fork")])
                with state.lock:
                    parent = state.episodes.get(ep_id)
                    if parent is None:
                        self._send_json(404, {"error": f"Episode not found: {ep_id}"})
                        return
                    child_id = f"ep-{state.next_ep}"
                    state.next_ep += 1
                    child = copy.deepcopy(parent)
                    child["episode_id"] = child_id
                    state.episodes[child_id] = child
                resp_payload: dict[str, Any] = {
                    "episode_id": child_id,
                    "parent_episode_id": ep_id,
                    "step": child["step"],
                    "files": dict(child["files"]),
                }
                if prefix == "/v1/sessions/":
                    resp_payload["session_id"] = child_id
                self._send_json(201, resp_payload)
                return

            if path == "/v1/batch/verify":
                with state.lock:
                    state.batch_calls.append(body)
                submissions = body.get("submissions", [])
                results = []
                for sub in submissions:
                    files = sub.get("files", {})
                    joined = "\n".join(str(v) for v in files.values())
                    seed = int(sub.get("seed", 0))
                    if "GOOD" in joined:
                        reward = round(1.0 + 0.01 * seed, 4)
                        passed = True
                    elif "PARTIAL" in joined:
                        reward = 0.5
                        passed = False
                    else:
                        reward = 0.0
                        passed = False
                    results.append(
                        {
                            "passed": passed,
                            "reward": reward,
                            "seed": seed,
                            "files": list(files.keys()),
                        }
                    )
                self._send_json(200, {"env_id": body.get("env_id"), "results": results})
                return

            self._send_json(404, {"error": f"Unknown POST route: {path}"})

        def _handle_episode_step(self, ep_id: str, action: Any, *, is_session_route: bool) -> None:
            with state.lock:
                ep = state.episodes.get(ep_id)
                if ep is None:
                    self._send_json(404, {"error": f"Episode not found: {ep_id}"})
                    return
                state.in_flight_steps += 1
                if state.in_flight_steps > state.max_in_flight_steps:
                    state.max_in_flight_steps = state.in_flight_steps
                delay = state.step_delay

            try:
                if delay > 0:
                    time.sleep(delay)

                with state.lock:
                    ep = state.episodes[ep_id]
                    ep["step"] += 1
                    step_num = ep["step"]
                    max_steps = ep["max_steps"]
                    seed = ep["seed"]
                    files = ep["files"]

                    action_type = action.get("type") if isinstance(action, dict) else str(action)
                    obs: dict[str, Any] = {"step": step_num, "action": action_type}
                    gate_results: list[dict[str, Any]] = []
                    reward = 0.0
                    terminated = False
                    truncated = False
                    verdict: dict[str, Any] | None = None

                    if action_type == "read_file":
                        fpath = str(action.get("path", "main.mo"))
                        obs["content"] = files.get(fpath, "")
                        obs["path"] = fpath
                    elif action_type == "edit_file":
                        fpath = str(action.get("path", "main.mo"))
                        files[fpath] = str(action.get("content", ""))
                        obs["edited"] = fpath
                        reward = 0.1
                    elif action_type == "apply_patch":
                        fpath = str(action.get("path", "main.mo"))
                        files[fpath] = apply_text_patch(files.get(fpath, ""), str(action.get("patch", "")))
                        obs["patched"] = fpath
                        reward = 0.15
                    elif action_type == "check_diagnostics":
                        joined = "\n".join(files.values())
                        diag_ok = "BAD" not in joined
                        gate_score = 0.8 if diag_ok else 0.0
                        gate_results = [{"id": "diagnostics", "passed": diag_ok, "score": gate_score}]
                        obs["diagnostics_ok"] = diag_ok
                        reward = 0.2 if diag_ok else 0.0
                    elif action_type == "run_public_sim":
                        joined = "\n".join(files.values())
                        sim_ok = "GOOD" in joined or "PASS" in joined
                        gate_score = 1.0 if sim_ok else 0.2
                        gate_results = [{"id": "public_sim", "passed": sim_ok, "score": gate_score}]
                        obs["sim_ok"] = sim_ok
                        reward = 0.5 if sim_ok else 0.1
                    elif action_type == "submit" or (isinstance(action, str) and "PASS" in action):
                        if isinstance(action, dict) and isinstance(action.get("files"), dict):
                            for k, v in action["files"].items():
                                files[str(k)] = str(v)
                        joined = "\n".join(files.values())
                        passed = ("GOOD" in joined) or ("PASS" in joined) or (seed % 2 == 0 and "FAIL" not in joined)
                        if "FAIL" in joined:
                            passed = False
                        reward = 1.0 if passed else 0.0
                        terminated = True
                        verdict = {
                            "passed": passed,
                            "reward": reward,
                            "summary": "Passed" if passed else "Failed",
                            "gateResults": [{"id": "final", "passed": passed, "score": reward}],
                        }
                        obs["submitted"] = True
                        obs["passed"] = passed
                    else:
                        obs["echo"] = action
                        reward = 0.05

                    truncated = (not terminated) and (step_num >= max_steps)

                payload: dict[str, Any] = {
                    "observation": obs,
                    "reward": reward,
                    "terminated": terminated,
                    "truncated": truncated,
                    "info": {
                        "step": step_num,
                        "files": dict(files),
                        "gate_results": gate_results,
                    },
                }
                if gate_results:
                    payload["gate_results"] = gate_results
                if verdict is not None:
                    payload["verdict"] = verdict
                if is_session_route:
                    payload["session_id"] = ep_id
                else:
                    payload["episode_id"] = ep_id
                self._send_json(200, payload)
            finally:
                with state.lock:
                    state.in_flight_steps -= 1

        def do_DELETE(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            path = parsed.path
            if path.startswith("/v1/episodes/"):
                ep_id = unquote(path[len("/v1/episodes/") :])
                with state.lock:
                    existed = ep_id in state.episodes
                    state.episodes.pop(ep_id, None)
                    state.deleted_episodes.append(ep_id)
                if not existed:
                    self._send_json(404, {"error": f"Episode not found: {ep_id}"})
                    return
                self._send_json(200, {"deleted": ep_id})
                return
            self._send_json(404, {"error": f"Unknown DELETE route: {path}"})

    return _Handler


if hasattr(socketserver, "ThreadingUnixStreamServer"):

    class _ThreadingUnixHTTPServer(socketserver.ThreadingUnixStreamServer):
        allow_reuse_address = True


class TestAsyncClientAndFork(unittest.TestCase):
    server: ThreadingHTTPServer
    server_thread: threading.Thread
    state: _MockAsyncServerState
    base_url: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockAsyncServerState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_async_mock_handler(cls.state))
        host, port = cls.server.server_address
        cls.base_url = f"http://{host}:{port}"
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.server_thread.join(timeout=2.0)

    def test_exports_include_async_and_trainers(self) -> None:
        for name in (
            "AsyncRlvrClient",
            "AsyncRolloutEngine",
            "TokenTrajectoryMasker",
            "MaskedTrajectory",
            "compute_grpo_advantages",
            "filter_zero_variance_groups",
            "ModelScriptMultiTurnVerifiersEnv",
            "VerlAgentLoopAdapter",
            "TrlMultiTurnRewardAdapter",
            "apply_text_patch",
            "extract_submission_files",
        ):
            self.assertTrue(hasattr(modelscript_rlvr, name), f"Missing export: {name}")

    def test_sync_client_tools_benchmarks_and_fork(self) -> None:
        with RlvrClient(base_url=self.base_url) as client:
            tools = client.get_tools("modelscript/modelica-pid@1.0.0")
            self.assertEqual(len(tools), 6)
            self.assertEqual(
                [t["function"]["name"] for t in tools],
                ["read_file", "edit_file", "apply_patch", "check_diagnostics", "run_public_sim", "submit"],
            )

            all_benches = client.list_benchmarks()
            self.assertEqual(len(all_benches), 3)
            mo_benches = client.list_benchmarks(domain="modelica", tier="beta")
            self.assertEqual(len(mo_benches), 1)
            self.assertEqual(mo_benches[0]["id"], "bench-mo-1")

            ep = client.create_episode("modelscript/modelica-pid@1.0.0", seed=3, max_steps=6)
            ep_id = ep["episode_id"]
            client.step_episode(ep_id, {"type": "edit_file", "path": "main.mo", "content": "SHARED"})
            forked = client.fork_episode(ep_id)
            fork_id = forked["episode_id"]
            self.assertNotEqual(fork_id, ep_id)
            self.assertEqual(forked["parent_episode_id"], ep_id)
            self.assertEqual(forked["files"]["main.mo"], "SHARED")

            # Mutating child does not affect parent
            client.step_episode(fork_id, {"type": "edit_file", "path": "main.mo", "content": "GOOD"})
            res_parent = client.step_episode(ep_id, {"type": "submit"})
            self.assertFalse(res_parent["verdict"]["passed"])  # seed=3 odd, content="SHARED"
            res_child = client.step_episode(fork_id, {"type": "submit"})
            self.assertTrue(res_child["verdict"]["passed"])

            client.delete_episode(ep_id)
            client.delete_episode(fork_id)

    def test_gym_env_and_rlvr_env_fork(self) -> None:
        with ModelScriptGymEnv("modelscript/modelica-pid@1.0.0", seed=3, max_steps=6, base_url=self.base_url) as env:
            env.reset(seed=3)
            env.step({"type": "edit_file", "path": "main.mo", "content": "BASE"})
            child = env.fork()
            self.assertIsNotNone(child.episode_id)
            self.assertNotEqual(child.episode_id, env.episode_id)
            self.assertEqual(len(child.to_trace_dict()["steps"]), 1)

            # Parent fails, child edits to GOOD and passes
            _, _, term_p, _, info_p = env.step({"type": "submit"})
            self.assertTrue(term_p)
            self.assertFalse(info_p["files"]["main.mo"] == "GOOD")

            child.step({"type": "edit_file", "path": "main.mo", "content": "GOOD"})
            _, r_c, term_c, _, _ = child.step({"type": "submit"})
            self.assertTrue(term_c)
            self.assertAlmostEqual(r_c, 1.0)
            self.assertEqual(len(child.to_trace_dict()["steps"]), 3)

            child_ep_id = child.episode_id
            child.close()
            self.assertIn(child_ep_id, self.state.deleted_episodes)
            # Parent client must remain usable after child.close()
            self.assertIsNotNone(env.episode_id)

        with ModelScriptRlvrEnv("modelscript/modelica-pid@1.0.0", seed=5, endpoint=self.base_url) as r_env:
            r_env.reset(seed=5)
            r_env.step({"type": "edit_file", "path": "main.mo", "content": "BASE"})
            r_child = r_env.fork()
            self.assertNotEqual(r_child.session_id, r_env.session_id)
            self.assertEqual(r_child.export_trace()["totalSteps"], 1)
            r_child.step({"type": "edit_file", "path": "main.mo", "content": "GOOD"})
            _, r_val, term_val, _, _ = r_child.step({"type": "submit"})
            self.assertTrue(term_val)
            self.assertAlmostEqual(r_val, 1.0)
            self.assertEqual(r_child.export_trace()["totalSteps"], 3)
            r_child.close()

    def test_async_client_endpoints_chunked_and_errors(self) -> None:
        async def _run() -> None:
            async with AsyncRlvrClient(base_url=self.base_url, max_concurrency=4) as client:
                envs = await client.list_envs()
                self.assertEqual(len(envs), 2)

                tools = await client.get_tools("modelscript/modelica-pid@1.0.0")
                self.assertEqual(len(tools), 6)

                benches = await client.list_benchmarks(domain="spice")
                self.assertEqual(len(benches), 1)
                self.assertEqual(benches[0]["id"], "bench-sp-1")

                # Chunked transfer encoding
                chunked_benches = await client._request("GET", "/v1/benchmarks?chunked=true")
                self.assertEqual(len(chunked_benches["benchmarks"]), 3)

                ep = await client.create_episode("modelscript/modelica-pid@1.0.0", seed=3, max_steps=5)
                ep_id = ep["episode_id"]
                s1 = await client.step(ep_id, {"type": "edit_file", "path": "main.mo", "content": "GOOD"})
                self.assertAlmostEqual(s1["reward"], 0.1)

                forked = await client.fork_episode(ep_id)
                fork_id = forked["episode_id"]
                self.assertNotEqual(fork_id, ep_id)

                s2 = await client.step(fork_id, {"type": "submit"})
                self.assertTrue(s2["terminated"])
                self.assertAlmostEqual(s2["reward"], 1.0)

                del_res = await client.delete_episode(ep_id)
                self.assertEqual(del_res["deleted"], ep_id)
                await client.delete_episode(fork_id)

                with self.assertRaises(RlvrApiError) as err_ctx:
                    await client.delete_episode(ep_id)
                self.assertEqual(err_ctx.exception.status_code, 404)

                batch = await client.batch_verify(
                    "modelscript/modelica-pid@1.0.0",
                    [
                        {"files": {"main.mo": "BAD"}, "seed": 0},
                        {"files": {"main.mo": "GOOD"}, "seed": 2},
                        {"files": {"main.mo": "PARTIAL"}, "seed": 0},
                        {"files": {"main.mo": "GOOD"}, "seed": 4},
                    ],
                    max_concurrency=2,
                    chunk_size=2,
                )
                rewards = [r["reward"] for r in batch["results"]]
                self.assertEqual(rewards, [0.0, 1.02, 0.5, 1.04])

            with self.assertRaises(RlvrClientError):
                await client.list_envs()

        asyncio.run(_run())

    @unittest.skipUnless(hasattr(socket, "AF_UNIX"), "AF_UNIX not supported on this platform")
    def test_async_client_unix_domain_socket(self) -> None:
        uds_state = _MockAsyncServerState()
        with tempfile.TemporaryDirectory(prefix="msx_async_uds_") as tmpdir:
            sock_path = os.path.join(tmpdir, "rlvr.sock")
            uds_server = _ThreadingUnixHTTPServer(sock_path, _make_async_mock_handler(uds_state))
            uds_thread = threading.Thread(target=uds_server.serve_forever, daemon=True)
            uds_thread.start()
            try:
                async def _run_uds() -> None:
                    async with AsyncRlvrClient(endpoint=f"unix://{sock_path}") as client:
                        envs = await client.list_envs()
                        self.assertEqual(len(envs), 2)
                        ep = await client.create_episode("modelscript/spice-buck@1.0.0", seed=2)
                        res = await client.step(ep["episode_id"], {"type": "submit"})
                        self.assertTrue(res["terminated"])
                        await client.delete_episode(ep["episode_id"])

                    async with AsyncRlvrClient(endpoint="unix:///tmp/nonexistent-msx-async.sock") as bad:
                        with self.assertRaises(RlvrConnectionError):
                            await bad.list_envs()

                asyncio.run(_run_uds())
            finally:
                uds_server.shutdown()
                uds_server.server_close()
                uds_thread.join(timeout=2.0)

    def test_async_rollout_engine_tools_and_bounded_concurrency(self) -> None:
        self.state.in_flight_steps = 0
        self.state.max_in_flight_steps = 0
        self.state.step_delay = 0.02

        async def _run() -> None:
            try:
                async with AsyncRlvrClient(base_url=self.base_url, max_concurrency=16) as client:
                    engine = AsyncRolloutEngine(client, max_concurrency=2, max_turns=6)

                    async def _policy(messages: list[dict[str, Any]], tools: list[dict[str, Any]], state: dict[str, Any]) -> dict[str, Any]:
                        self.assertEqual(len(tools), 6)
                        turn = state["turn"]
                        if turn == 1:
                            return {
                                "role": "assistant",
                                "content": "Inspecting main.mo",
                                "tool_calls": [
                                    {
                                        "id": "call_read",
                                        "type": "function",
                                        "function": {"name": "read_file", "arguments": '{"path": "main.mo"}'},
                                    }
                                ],
                            }
                        if turn == 2:
                            return {
                                "role": "assistant",
                                "content": "Patching main.mo",
                                "tool_calls": [
                                    {
                                        "id": "call_patch",
                                        "type": "function",
                                        "function": {
                                            "name": "apply_patch",
                                            "arguments": json.dumps(
                                                {
                                                    "path": "main.mo",
                                                    "patch": "@@ -1,3 +1,3 @@\n model Main\n-  Real x;\n+  Real x; // GOOD\n end Main;",
                                                }
                                            ),
                                        },
                                    },
                                    {
                                        "id": "call_diag",
                                        "type": "function",
                                        "function": {"name": "check_diagnostics", "arguments": "{}"},
                                    },
                                ],
                            }
                        if turn == 3:
                            return {
                                "role": "assistant",
                                "content": "Running public sim",
                                "tool_calls": [
                                    {
                                        "id": "call_sim",
                                        "type": "function",
                                        "function": {"name": "run_public_sim", "arguments": "{}"},
                                    }
                                ],
                            }
                        return {
                            "role": "assistant",
                            "content": "Submitting final design",
                            "tool_calls": [
                                {
                                    "id": "call_submit",
                                    "type": "function",
                                    "function": {"name": "submit", "arguments": "{}"},
                                }
                            ],
                        }

                    tasks = [
                        {"env_id": "modelscript/modelica-pid@1.0.0", "seed": idx}
                        for idx in range(5)
                    ]
                    results = await engine.run_batch(tasks, _policy)
                    self.assertEqual(len(results), 5)
                    for idx, res in enumerate(results):
                        self.assertEqual(res["seed"], idx)
                        self.assertTrue(res["passed"])
                        self.assertTrue(res["terminated"])
                        self.assertAlmostEqual(res["reward"], 1.0)
                        self.assertEqual(len(res["steps"]), 5)
                    self.assertLessEqual(self.state.max_in_flight_steps, 2)
            finally:
                self.state.step_delay = 0.0

        asyncio.run(_run())


class TestTrainersAndMasking(unittest.TestCase):
    server: ThreadingHTTPServer
    server_thread: threading.Thread
    state: _MockAsyncServerState
    base_url: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockAsyncServerState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_async_mock_handler(cls.state))
        host, port = cls.server.server_address
        cls.base_url = f"http://{host}:{port}"
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.server_thread.join(timeout=2.0)

    def test_token_trajectory_masker(self) -> None:
        # 1. Default UTF-8 byte tokenizer fallback
        masker = TokenTrajectoryMasker()
        messages = [
            {"role": "system", "content": "SYS"},
            {"role": "user", "content": "USR"},
            {
                "role": "assistant",
                "content": "THINK",
                "tool_calls": [{"id": "c1", "type": "function", "function": {"name": "submit", "arguments": "{}"}}],
            },
            {"role": "tool", "content": "OBS_OK", "reward": 1.0},
        ]
        token_ids, loss_mask, step_rewards = masker.mask(messages)
        self.assertEqual(len(token_ids), len(loss_mask))
        self.assertEqual(step_rewards, [1.0])

        sys_len = len(b"SYS")
        usr_len = len(b"USR")
        think_len = len(b"THINK")
        tc_len = len(json.dumps(messages[2]["tool_calls"], sort_keys=True).encode("utf-8"))
        obs_len = len(b"OBS_OK")

        idx = 0
        self.assertEqual(loss_mask[idx : idx + sys_len], [0] * sys_len)
        idx += sys_len
        self.assertEqual(loss_mask[idx : idx + usr_len], [0] * usr_len)
        idx += usr_len
        self.assertEqual(loss_mask[idx : idx + think_len], [1] * think_len)
        idx += think_len
        self.assertEqual(loss_mask[idx : idx + tc_len], [1] * tc_len)
        idx += tc_len
        self.assertEqual(loss_mask[idx : idx + obs_len], [0] * obs_len)

        # 2. Custom whitespace tokenizer callable + step transcript
        ws_masker = TokenTrajectoryMasker(lambda s: [abs(hash(tok)) % 10000 for tok in s.split()])
        transcript = {
            "prompt": "Fix circuit",
            "steps": [
                {"action": "edit R1", "observation": "compiler warning", "reward": 0.25},
                {"action": "submit", "observation": "passed", "reward": 1.0},
            ],
        }
        t_ids, l_mask, s_rewards = ws_masker(transcript)
        self.assertEqual(len(t_ids), len(l_mask))
        self.assertEqual(s_rewards, [0.25, 1.0])
        # "Fix circuit" -> 2 user tokens (0), "edit R1" -> 2 assistant tokens (1),
        # "compiler warning" -> 2 obs tokens (0), "submit" -> 1 assistant token (1), "passed" -> 1 obs token (0)
        self.assertEqual(l_mask, [0, 0, 1, 1, 0, 0, 1, 0])

    def test_compute_grpo_advantages_all_variants(self) -> None:
        rewards = [
            [1.0, 0.0, 1.0, 0.0],  # mean=0.5, std=0.5
            [1.0, 1.0, 1.0, 1.0],  # zero variance: mean=1.0, std=0.0
        ]

        # GRPO: (r - mean) / max(std, eps)
        grpo = compute_grpo_advantages(rewards, variant="grpo")
        self.assertEqual(grpo[0], [1.0, -1.0, 1.0, -1.0])
        self.assertEqual(grpo[1], [0.0, 0.0, 0.0, 0.0])

        # Dr.GRPO: unbiased r - mean
        dr_grpo = compute_grpo_advantages([[3.0, 1.0], [1.0, 1.0]], variant="dr_grpo")
        self.assertEqual(dr_grpo[0], [1.0, -1.0])
        self.assertEqual(dr_grpo[1], [0.0, 0.0])

        # DAPO: group-level + mask/filter metadata for zero-variance groups
        dapo = compute_grpo_advantages(rewards, variant="dapo")
        assert isinstance(dapo, dict)
        self.assertEqual(dapo["advantages"][0], [1.0, -1.0, 1.0, -1.0])
        self.assertEqual(dapo["advantages"][1], [0.0, 0.0, 0.0, 0.0])
        self.assertEqual(dapo["group_mask"], [True, False])
        self.assertEqual(dapo["kept_group_indices"], [0])
        self.assertEqual(dapo["dropped_group_indices"], [1])
        self.assertEqual(dapo["zero_variance_count"], 1)
        self.assertEqual(dapo["sample_mask"], [[True, True, True, True], [False, False, False, False]])

        # REINFORCE++: batch-global normalization
        # All values = [1, 0, 1, 0, 1, 1, 1, 1] -> mean = 6/8 = 0.75
        # var = (6*(0.25^2) + 2*(0.75^2))/8 = (0.375 + 1.125)/8 = 0.1875, std = sqrt(0.1875)
        rpp = compute_grpo_advantages(rewards, variant="reinforce_pp")
        expected_std = math.sqrt(0.1875)
        self.assertAlmostEqual(rpp[0][0], (1.0 - 0.75) / expected_std)
        self.assertAlmostEqual(rpp[0][1], (0.0 - 0.75) / expected_std)
        self.assertAlmostEqual(rpp[1][0], (1.0 - 0.75) / expected_std)

        # Flat input with group_size
        flat_dr = compute_grpo_advantages([2.0, 0.0, 4.0, 4.0], variant="dr_grpo", group_size=2)
        self.assertEqual(flat_dr, [1.0, -1.0, 0.0, 0.0])

    def test_filter_zero_variance_groups(self) -> None:
        groups = [
            [1.0, 1.0, 1.0],
            [1.0, 0.0, 0.5],
            [{"reward": 0.2}, {"reward": 0.2}],
            {"rewards": [0.0, 1.0]},
        ]
        filtered = filter_zero_variance_groups(groups, min_std=1e-6)
        self.assertEqual(filtered["kept_indices"], [1, 3])
        self.assertEqual(filtered["dropped_indices"], [0, 2])
        self.assertEqual(len(filtered["groups"]), 2)
        self.assertEqual(filtered["stats"]["total_groups"], 4)
        self.assertEqual(filtered["stats"]["kept_count"], 2)
        self.assertEqual(filtered["stats"]["dropped_count"], 2)
        self.assertAlmostEqual(filtered["stats"]["kept_fraction"], 0.5)

    def test_modelscript_multiturn_verifiers_env(self) -> None:
        self.assertIsInstance(_HAS_VERIFIERS, bool)

        async def _run() -> None:
            async with ModelScriptMultiTurnVerifiersEnv(
                "modelscript/modelica-pid@1.0.0",
                base_url=self.base_url,
                max_turns=6,
                process_weight=0.25,
                terminal_weight=0.75,
            ) as env:
                schemas = env.get_tool_schemas()
                self.assertEqual(len(schemas), 6)

                # Step-by-step Verifiers protocol
                messages, state = await env.reset(prompt="Design PID controller", seed=2)
                self.assertFalse(await env.is_completed(messages, state))

                async def _completion_fn(msgs: list[dict[str, Any]], tools: list[dict[str, Any]], st: dict[str, Any]) -> dict[str, Any]:
                    turn = st["turn"]
                    if turn == 0:
                        return {
                            "role": "assistant",
                            "tool_calls": [
                                {
                                    "id": "c1",
                                    "type": "function",
                                    "function": {
                                        "name": "edit_file",
                                        "arguments": json.dumps({"path": "main.mo", "content": "GOOD"}),
                                    },
                                }
                            ],
                        }
                    if turn == 1:
                        return {
                            "role": "assistant",
                            "tool_calls": [
                                {"id": "c2", "type": "function", "function": {"name": "check_diagnostics", "arguments": "{}"}},
                                {"id": "c3", "type": "function", "function": {"name": "run_public_sim", "arguments": "{}"}},
                            ],
                        }
                    return {
                        "role": "assistant",
                        "tool_calls": [
                            {"id": "c4", "type": "function", "function": {"name": "submit", "arguments": "{}"}}
                        ],
                    }

                await env.client.delete_episode(state["episode_id"])

                rollout = await env.rollout("Design PID controller", _completion_fn, seed=2)
                self.assertTrue(rollout["passed"])
                self.assertAlmostEqual(rollout["terminal_reward"], 1.0)
                # Gate scores from check_diagnostics (0.8) and run_public_sim (1.0) -> avg 0.9
                self.assertAlmostEqual(rollout["process_reward"], 0.9)
                # 0.25 * 0.9 + 0.75 * 1.0 = 0.975
                self.assertAlmostEqual(rollout["reward"], 0.975)

        asyncio.run(_run())

    def test_verl_agent_loop_adapter(self) -> None:
        async def _run() -> None:
            async with VerlAgentLoopAdapter(
                "modelscript/modelica-pid@1.0.0",
                base_url=self.base_url,
                group_size=2,
                max_turns=4,
                max_concurrency=4,
                advantage_variant="dapo",
            ) as adapter:
                async def _policy(_msgs: list[dict[str, Any]], _tools: list[dict[str, Any]], state: dict[str, Any]) -> dict[str, Any]:
                    # Prompt 0 (seeds 0, 1): seed 0 passes, seed 1 fails -> non-zero variance
                    # Prompt 1 (seeds 2, 3): force both to GOOD -> zero variance (filtered by DAPO)
                    seed = state["seed"]
                    turn = state["turn"]
                    if turn == 0:
                        content = "GOOD" if seed in (0, 2, 3) else "FAIL"
                        return {
                            "role": "assistant",
                            "content": f"Writing {content}",
                            "tool_calls": [
                                {
                                    "id": f"edit_{seed}",
                                    "type": "function",
                                    "function": {
                                        "name": "edit_file",
                                        "arguments": json.dumps({"path": "main.mo", "content": content}),
                                    },
                                }
                            ],
                        }
                    return {
                        "role": "assistant",
                        "content": "Submitting",
                        "tool_calls": [
                            {"id": f"sub_{seed}", "type": "function", "function": {"name": "submit", "arguments": "{}"}}
                        ],
                    }

                batch = await adapter.run_group_rollouts(["Prompt A", "Prompt B"], _policy)
                self.assertEqual(len(batch["trajectories"]), 4)
                self.assertEqual(batch["group_mask"], [True, False])
                self.assertEqual(batch["kept_group_indices"], [0])
                self.assertEqual(batch["dropped_group_indices"], [1])
                self.assertEqual(batch["filter_stats"]["kept_count"], 1)
                self.assertEqual(batch["sample_mask"], [True, True, False, False])

                for traj in batch["trajectories"]:
                    self.assertEqual(len(traj["token_ids"]), len(traj["loss_mask"]))
                    self.assertIn(1, traj["loss_mask"])
                    self.assertIn(0, traj["loss_mask"])

                # Also verify Dr.GRPO mode on same adapter
                dr_batch = await adapter.run_group_rollouts(["Prompt A"], _policy, variant="dr_grpo")
                self.assertEqual(dr_batch["variant"], "dr_grpo")
                self.assertAlmostEqual(sum(dr_batch["advantages"][0]), 0.0)

        asyncio.run(_run())

    def test_trl_multiturn_reward_adapter_and_patch_extraction(self) -> None:
        base_mo = "model Main\n  Real x;\nend Main;\n"
        patch = "@@ -1,3 +1,3 @@\n model Main\n-  Real x;\n+  Real x; // GOOD\n end Main;\n"
        patched = apply_text_patch(base_mo, patch)
        self.assertIn("// GOOD", patched)

        # Multi-turn transcript extraction with apply_patch tool_call
        transcript_patch = [
            {"role": "user", "content": "Improve model"},
            {
                "role": "assistant",
                "content": "Applying patch",
                "tool_calls": [
                    {
                        "id": "c1",
                        "type": "function",
                        "function": {
                            "name": "apply_patch",
                            "arguments": json.dumps({"path": "main.mo", "patch": patch}),
                        },
                    }
                ],
            },
        ]
        extracted = extract_submission_files(
            transcript_patch,
            initial_files={"main.mo": base_mo},
        )
        self.assertIn("// GOOD", extracted["main.mo"])

        reward_fn = TrlMultiTurnRewardAdapter(
            "modelscript/modelica-pid@1.0.0",
            base_url=self.base_url,
            max_concurrency=2,
            chunk_size=2,
            initial_files={"main.mo": base_mo},
        )

        completions = [
            transcript_patch,
            [{"role": "assistant", "content": "```modelica\nPARTIAL\n```"}],
            "BAD attempt",
            {"files": {"main.mo": "GOOD"}},
        ]
        rewards = reward_fn(
            prompts=["p0", "p1", "p2", "p3"],
            completions=completions,
            seeds=[2, 0, 0, 5],
        )
        self.assertEqual(rewards, [1.02, 0.5, 0.0, 1.05])

        # Also verify calling TrlMultiTurnRewardAdapter from inside a running event loop
        async def _call_inside_loop() -> list[float]:
            return reward_fn(completions=["GOOD", "BAD"], seeds=[3, 0])

        loop_rewards = asyncio.run(_call_inside_loop())
        self.assertEqual(loop_rewards, [1.03, 0.0])


if __name__ == "__main__":
    unittest.main()
