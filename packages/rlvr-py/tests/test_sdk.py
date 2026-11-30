# SPDX-License-Identifier: AGPL-3.0-or-later
"""Unit tests for the pure-Python ``modelscript_rlvr`` SDK."""

from __future__ import annotations

import json
import math
import struct
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote
from unittest import mock

# Ensure `packages/rlvr-py` is importable even without editable install
_PKG_ROOT = Path(__file__).resolve().parents[1]
if str(_PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT))

import modelscript_rlvr  # noqa: E402
from modelscript_rlvr import (  # noqa: E402
    ModelScriptGymEnv,
    RlvrApiError,
    RlvrClient,
    WasmtimeFastEvaluator,
    batch_verify,
    make,
    make_reward_fn,
)
from modelscript_rlvr import wasm_fastpath  # noqa: E402
from modelscript_rlvr.wasm_fastpath import (  # noqa: E402
    CAD_CONSTRAINT_STRUCT,
    CAD_MESH_META_STRUCT,
    CAD_PAIR_RESULT_STRUCT,
    CAD_SUMMARY_STRUCT,
    DAE_SUMMARY_STRUCT,
    SPICE_ANALYSIS_TRAN,
    SPICE_KIND_CODES,
    SPICE_METRIC_MAX,
    SPICE_SPEC_STRUCT,
    SPICE_VERDICT_STRUCT,
    CadClearanceConstraint,
    CadMeshSpec,
    SpiceEvalSpec,
    SpiceNetlistBuffer,
    pack_cad_constraints,
    pack_cad_meshes_meta,
    pack_spice_corners,
    pack_spice_netlist,
    pack_spice_spec,
    unpack_cad_pair_results,
    unpack_cad_summary,
    unpack_dae_summary_rows,
    unpack_spice_verdicts,
)


class _MockServerState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.next_ep = 1
        self.episodes: dict[str, dict[str, Any]] = {}
        self.deleted_episodes: list[str] = []
        self.batch_calls: list[dict[str, Any]] = []


def _make_handler(state: _MockServerState) -> type[BaseHTTPRequestHandler]:
    class _Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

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
                self._send_json(200, {"ok": True, "service": "mock-rlvr"})
                return
            if self.path == "/v1/envs":
                self._send_json(
                    200,
                    {
                        "envs": [
                            {"id": "modelica-stabilize-v0", "kind": "modelica"},
                            {"id": "spice-opamp-v0", "kind": "spice"},
                        ]
                    },
                )
                return
            self._send_json(404, {"error": f"Unknown GET route: {self.path}"})

        def do_POST(self) -> None:  # noqa: N802
            body = self._read_json()

            if self.path == "/v1/episodes":
                with state.lock:
                    ep_id = f"ep-{state.next_ep}"
                    state.next_ep += 1
                    ep = {
                        "episode_id": ep_id,
                        "env_id": body["env_id"],
                        "seed": body["seed"],
                        "max_steps": body["max_steps"],
                        "step": 0,
                    }
                    state.episodes[ep_id] = ep
                self._send_json(
                    201,
                    {
                        "episode_id": ep_id,
                        "observation": {"prompt": f"Solve {body['env_id']} seed={body['seed']}"},
                        "info": {"seed": body["seed"]},
                    },
                )
                return

            if self.path.startswith("/v1/episodes/") and self.path.endswith("/step"):
                ep_id = unquote(self.path[len("/v1/episodes/") : -len("/step")])
                with state.lock:
                    ep = state.episodes.get(ep_id)
                    if ep is None:
                        self._send_json(404, {"error": f"Episode not found: {ep_id}"})
                        return
                    ep["step"] += 1
                    step_num = ep["step"]
                    max_steps = ep["max_steps"]

                action = body.get("action")
                passed = isinstance(action, str) and "PASS" in action
                reward = 1.0 if passed else 0.25
                terminated = passed
                truncated = (not terminated) and (step_num >= max_steps)
                self._send_json(
                    200,
                    {
                        "observation": {"step": step_num, "action": action},
                        "reward": reward,
                        "terminated": terminated,
                        "truncated": truncated,
                        "info": {"passed": passed, "step": step_num},
                    },
                )
                return

            if self.path == "/v1/batch/verify":
                with state.lock:
                    state.batch_calls.append(body)
                submissions = body.get("submissions", [])
                results = []
                for sub in submissions:
                    files = sub.get("files", {})
                    joined = "\n".join(str(v) for v in files.values())
                    seed = int(sub.get("seed", 0))
                    if "GOOD" in joined:
                        reward = 1.0 + 0.01 * seed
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

            self._send_json(404, {"error": f"Unknown POST route: {self.path}"})

        def do_DELETE(self) -> None:  # noqa: N802
            if self.path.startswith("/v1/episodes/"):
                ep_id = unquote(self.path[len("/v1/episodes/") :])
                with state.lock:
                    existed = ep_id in state.episodes
                    state.episodes.pop(ep_id, None)
                    state.deleted_episodes.append(ep_id)
                if not existed:
                    self._send_json(404, {"error": f"Episode not found: {ep_id}"})
                    return
                self._send_json(200, {"deleted": ep_id})
                return
            self._send_json(404, {"error": f"Unknown DELETE route: {self.path}"})

    return _Handler


class TestRlvrSdk(unittest.TestCase):
    server: ThreadingHTTPServer
    server_thread: threading.Thread
    state: _MockServerState
    base_url: str

    @classmethod
    def setUpClass(cls) -> None:
        cls.state = _MockServerState()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(cls.state))
        host, port = cls.server.server_address
        cls.base_url = f"http://{host}:{port}"
        cls.server_thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.server_thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.server_thread.join(timeout=2.0)

    def test_exports_surface(self) -> None:
        for name in (
            "RlvrClient",
            "ModelScriptGymEnv",
            "make",
            "batch_verify",
            "make_reward_fn",
            "WasmtimeFastEvaluator",
        ):
            self.assertTrue(hasattr(modelscript_rlvr, name), f"Missing export: {name}")

    def test_client_rest_contract(self) -> None:
        with RlvrClient(base_url=self.base_url) as client:
            health = client.health()
            self.assertTrue(health["ok"])

            envs = client.list_envs()
            self.assertEqual(len(envs), 2)
            self.assertEqual(envs[0]["id"], "modelica-stabilize-v0")

            ep = client.create_episode("modelica-stabilize-v0", seed=7, max_steps=4)
            ep_id = ep["episode_id"]
            self.assertEqual(ep["info"]["seed"], 7)

            step1 = client.step_episode(ep_id, "try 1")
            self.assertAlmostEqual(step1["reward"], 0.25)
            self.assertFalse(step1["terminated"])

            step2 = client.step_episode(ep_id, "PASS solution")
            self.assertAlmostEqual(step2["reward"], 1.0)
            self.assertTrue(step2["terminated"])

            batch = client.batch_verify(
                "spice-opamp-v0",
                [
                    {"files": {"amp.sp": "GOOD"}, "seed": 2},
                    {"files": {"amp.sp": "BAD"}, "seed": 3},
                ],
            )
            self.assertEqual(len(batch["results"]), 2)
            self.assertAlmostEqual(batch["results"][0]["reward"], 1.02)
            self.assertAlmostEqual(batch["results"][1]["reward"], 0.0)

            deleted = client.delete_episode(ep_id)
            self.assertEqual(deleted["deleted"], ep_id)

            with self.assertRaises(RlvrApiError) as ctx:
                client.delete_episode(ep_id)
            self.assertEqual(ctx.exception.status_code, 404)

    def test_client_auto_spawn_ephemeral_port_and_teardown(self) -> None:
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
        proc_ref = None
        with RlvrClient(
            server_command=[sys.executable, "-c", server_script],
            startup_timeout=5.0,
        ) as client:
            proc_ref = client._process
            self.assertIsNotNone(proc_ref)
            self.assertIsNone(proc_ref.poll())
            health = client.health()
            self.assertTrue(health["ok"])
            self.assertTrue(client.base_url.startswith("http://127.0.0.1:"))

        assert proc_ref is not None
        self.assertIsNotNone(proc_ref.poll())

    def test_gym_env_make_reset_step_trace_and_close(self) -> None:
        with make("modelica-stabilize-v0", seed=11, max_steps=3, base_url=self.base_url) as env:
            self.assertIsInstance(env, ModelScriptGymEnv)
            obs, info = env.reset(seed=11)
            self.assertIn("modelica-stabilize-v0", obs["prompt"])
            ep_id = info["episode_id"]

            obs1, r1, term1, trunc1, info1 = env.step("attempt 1")
            self.assertAlmostEqual(r1, 0.25)
            self.assertFalse(term1)
            self.assertFalse(trunc1)
            self.assertEqual(info1["step"], 1)
            self.assertEqual(obs1["action"], "attempt 1")

            obs2, r2, term2, trunc2, _ = env.step("PASS")
            self.assertAlmostEqual(r2, 1.0)
            self.assertTrue(term2)
            self.assertFalse(trunc2)
            self.assertEqual(obs2["step"], 2)

            trace = json.loads(env.to_trace_json())
            self.assertEqual(trace["env_id"], "modelica-stabilize-v0")
            self.assertEqual(trace["episode_id"], ep_id)
            self.assertEqual(trace["seed"], 11)
            self.assertAlmostEqual(trace["total_reward"], 1.25)
            self.assertTrue(trace["terminated"])
            self.assertEqual(len(trace["steps"]), 2)

        self.assertIn(ep_id, self.state.deleted_episodes)

    def test_batch_verify_concurrent_preserves_order(self) -> None:
        submissions = [
            {"files": {"m.mo": "BAD"}, "seed": 0},
            {"files": {"m.mo": "GOOD"}, "seed": 5},
            {"files": {"m.mo": "PARTIAL"}, "seed": 0},
            {"files": {"m.mo": "GOOD"}, "seed": 10},
            {"files": {"m.mo": "BAD"}, "seed": 1},
        ]
        res = batch_verify(
            "modelica-stabilize-v0",
            submissions,
            base_url=self.base_url,
            concurrency=3,
        )
        rewards = [item["reward"] for item in res["results"]]
        self.assertEqual(rewards, [0.0, 1.05, 0.5, 1.10, 0.0])

    def test_make_reward_fn_trl_verl_verifiers_shapes(self) -> None:
        reward_fn = make_reward_fn(
            "modelica-stabilize-v0",
            base_url=self.base_url,
            concurrency=2,
            default_filename="circuit.mo",
        )
        try:
            # TRL GRPO keyword arguments + fenced markdown extraction + chat format
            rewards_trl = reward_fn(
                prompts=["p1", "p2", "p3"],
                completions=[
                    [{"role": "assistant", "content": "Here:\n```modelica\nGOOD\n```"}],
                    "PARTIAL attempt",
                    "BAD attempt",
                ],
                seeds=[4, 0, 0],
            )
            self.assertEqual(rewards_trl, [1.04, 0.5, 0.0])

            # Positional (prompts, completions)
            rewards_pos2 = reward_fn(["p1", "p2"], ["GOOD", "BAD"])
            self.assertEqual(rewards_pos2, [1.0, 0.0])

            # Positional (completions,)
            rewards_pos1 = reward_fn(["PARTIAL", "GOOD"])
            self.assertEqual(rewards_pos1, [0.5, 1.0])

            # veRL solution_strs alias
            rewards_verl = reward_fn(solution_strs=["BAD", "GOOD"])
            self.assertEqual(rewards_verl, [0.0, 1.0])
        finally:
            reward_fn.close()  # type: ignore[attr-defined]


class TestWasmFastpath(unittest.TestCase):
    def test_missing_wasmtime_raises_clear_import_error(self) -> None:
        with mock.patch.object(wasm_fastpath, "_HAS_WASMTIME", False), mock.patch.object(
            wasm_fastpath, "wasmtime", None
        ):
            with self.assertRaises(ImportError) as ctx:
                WasmtimeFastEvaluator()
            msg = str(ctx.exception)
            self.assertIn("wasmtime", msg)
            self.assertIn("modelscript-rlvr[wasm]", msg)

    def test_spice_netlist_corners_spec_and_verdict_packing(self) -> None:
        netlist = SpiceNetlistBuffer(
            num_nodes=2,
            num_branches=1,
            kinds=[SPICE_KIND_CODES["V"], SPICE_KIND_CODES["R"], SPICE_KIND_CODES["R"]],
            node_a=[0, 0, 1],
            node_b=[-1, 1, -1],
            branch_idx=[2, -1, -1],
            values=[5.0, 1000.0, 1000.0],
        )
        base_ptr = 4096
        packed = pack_spice_netlist(netlist, base_ptr)
        hdr = struct.unpack_from("<4i12I4i", packed, 0)
        self.assertEqual(hdr[0], 3)  # numComps
        self.assertEqual(hdr[1], 2)  # numNodes
        self.assertEqual(hdr[2], 1)  # numBranches
        self.assertEqual(hdr[3], 3)  # totalSize
        kind_ptr = hdr[4]
        val_ptr = hdr[10]
        self.assertEqual(kind_ptr, base_ptr + 80)
        self.assertEqual(
            struct.unpack_from("<3B", packed, kind_ptr - base_ptr),
            (SPICE_KIND_CODES["V"], SPICE_KIND_CODES["R"], SPICE_KIND_CODES["R"]),
        )
        self.assertEqual(
            struct.unpack_from("<3d", packed, val_ptr - base_ptr),
            (5.0, 1000.0, 1000.0),
        )

        corners_base = 8192
        corners_bytes = pack_spice_corners(
            [1, 2],
            [0, 0],
            [[1000.0, 1000.0], [2000.0, 1000.0]],
            corners_base,
        )
        c_hdr = struct.unpack_from("<2i3Ii", corners_bytes, 0)
        self.assertEqual(c_hdr[0], 2)  # K overrides
        comp_off = c_hdr[2] - corners_base
        field_off = c_hdr[3] - corners_base
        val_off = c_hdr[4] - corners_base
        self.assertEqual(struct.unpack_from("<2i", corners_bytes, comp_off), (1, 2))
        self.assertEqual(struct.unpack_from("<2i", corners_bytes, field_off), (0, 0))
        self.assertEqual(
            struct.unpack_from("<4d", corners_bytes, val_off),
            (1000.0, 1000.0, 2000.0, 1000.0),
        )

        spec_bytes = pack_spice_spec(
            SpiceEvalSpec(
                analysis_mode=SPICE_ANALYSIS_TRAN,
                target_idx=1,
                metric_kind=SPICE_METRIC_MAX,
                min_bound=1.5,
                max_bound=3.5,
            )
        )
        self.assertEqual(len(spec_bytes), SPICE_SPEC_STRUCT.size)
        self.assertEqual(len(spec_bytes), 104)

        raw_verdicts = SPICE_VERDICT_STRUCT.pack(1, 1, 2.5) + SPICE_VERDICT_STRUCT.pack(0, 1, 1.2)
        verdicts = unpack_spice_verdicts(raw_verdicts, 2)
        self.assertEqual(
            verdicts,
            [
                {"passed": True, "converged": True, "measured_value": 2.5},
                {"passed": False, "converged": True, "measured_value": 1.2},
            ],
        )

    def test_dae_and_cad_packing_helpers(self) -> None:
        row0 = (0.4, 0.1, -1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.1, 0.5, 2.0, 0.01, 1.02, 1.0, 1.0, 101.0)
        raw_dae = DAE_SUMMARY_STRUCT.pack(*row0)
        rows = unpack_dae_summary_rows(raw_dae, 1)
        self.assertEqual(len(rows), 1)
        self.assertAlmostEqual(rows[0]["stl_rho0"], 0.4)
        self.assertAlmostEqual(rows[0]["pass_ratio"], 1.0)
        self.assertAlmostEqual(rows[0]["num_steps_recorded"], 101.0)

        meshes = [
            CadMeshSpec(aabb=(0.0, 0.0, 0.0, 1.0, 1.0, 1.0), part_id=10),
            CadMeshSpec(aabb=(2.0, 0.0, 0.0, 3.0, 1.0, 1.0), part_id=20),
        ]
        meta_bytes = pack_cad_meshes_meta(meshes)
        self.assertEqual(len(meta_bytes), 2 * CAD_MESH_META_STRUCT.size)

        con_bytes = pack_cad_constraints([CadClearanceConstraint(0, 1, 0.5)])
        self.assertEqual(len(con_bytes), CAD_CONSTRAINT_STRUCT.size)

        pair_raw = CAD_PAIR_RESULT_STRUCT.pack(0, 1, 0, 0, 1.0, 0.5)
        pairs = unpack_cad_pair_results(pair_raw, 1)
        self.assertEqual(pairs[0]["distance"], 1.0)
        self.assertFalse(pairs[0]["used_exact_mesh"])

        summary_raw = CAD_SUMMARY_STRUCT.pack(0.0, 1.0, 1.0)
        summary = unpack_cad_summary(summary_raw)
        self.assertEqual(summary, {"violations": 0, "gdt_feasible": True, "min_distance": 1.0})

    def test_wasmtime_fast_evaluator_fuel_metering_and_abort_stub_with_mock(self) -> None:
        class _FakeConfig:
            consume_fuel = False

        class _FakeEngine:
            def __init__(self, cfg: Any) -> None:
                self.cfg = cfg

        class _FakeMemory:
            def __init__(self) -> None:
                self.buf = bytearray(65536)

            def write(self, _store: Any, data: bytes, ptr: int) -> None:
                self.buf[ptr : ptr + len(data)] = data

            def read(self, _store: Any, start: int, stop: int) -> bytearray:
                return self.buf[start:stop]

        class _FakeStore:
            def __init__(self, engine: Any) -> None:
                self.engine = engine
                self.fuel = 0

            def set_fuel(self, fuel: int) -> None:
                self.fuel = fuel

            def get_fuel(self) -> int:
                return self.fuel

        class _FakeModule:
            @classmethod
            def from_file(cls, _engine: Any, path: str) -> "_FakeModule":
                return cls(path)

            def __init__(self, path: str) -> None:
                self.path = path

        class _FakeExports(dict):
            pass

        class _FakeInstance:
            def __init__(self, store: _FakeStore, module: _FakeModule, imports: Any) -> None:
                self._mem = _FakeMemory()
                self._next_ptr = 1024
                self.freed: list[int] = []
                self.imports = imports

                def _alloc(_s: Any, size: int) -> int:
                    p = self._next_ptr
                    self._next_ptr += ((size + 7) & ~7) + 8
                    return p

                def _free(_s: Any, ptr: int) -> None:
                    self.freed.append(ptr)

                def _spice_batch(
                    s: _FakeStore,
                    _net_ptr: int,
                    _corners_ptr: int,
                    num_corners: int,
                    _spec_ptr: int,
                    out_ptr: int,
                ) -> int:
                    s.fuel -= 1234
                    for idx in range(num_corners):
                        SPICE_VERDICT_STRUCT.pack_into(
                            self._mem.buf, out_ptr + idx * 16, 1, 1, 2.5 + idx
                        )
                    return num_corners

                def _cad_clearance(
                    s: _FakeStore,
                    _meshes_ptr: int,
                    _num_meshes: int,
                    _cons_ptr: int,
                    _num_cons: int,
                    pair_ptr: int,
                    _cz_ptr: int,
                    summary_ptr: int,
                ) -> int:
                    s.fuel -= 500
                    CAD_PAIR_RESULT_STRUCT.pack_into(self._mem.buf, pair_ptr, 0, 1, 0, 0, 1.0, 0.5)
                    CAD_SUMMARY_STRUCT.pack_into(self._mem.buf, summary_ptr, 0.0, 1.0, 1.0)
                    return 1

                def _dae_batch(s: _FakeStore, *args: Any) -> float:
                    s.fuel -= 2000
                    out_ptr = args[-1]
                    DAE_SUMMARY_STRUCT.pack_into(
                        self._mem.buf,
                        out_ptr,
                        0.75,
                        0.75,
                        -1.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        0.0,
                        1.0,
                        1.0,
                        11.0,
                    )
                    return 0.75

                self._exports = _FakeExports(
                    {
                        "memory": self._mem,
                        "alloc": _alloc,
                        "free": _free,
                        "atomicChunkAlloc": _alloc,
                        "atomicChunkFree": _free,
                        "rlvr_eval_spice_batch": _spice_batch,
                        "rlvr_eval_cad_clearance": _cad_clearance,
                        "rlvr_eval_dae_batch": _dae_batch,
                    }
                )

            def exports(self, _store: Any) -> _FakeExports:
                return self._exports

        class _FakeLinker:
            defined: list[tuple[str, str, Any]] = []

            def __init__(self, _engine: Any) -> None:
                self.defined = []

            def define(self, _store: Any, mod: str, name: str, func: Any) -> None:
                self.defined.append((mod, name, func))

            def instantiate(self, store: _FakeStore, module: _FakeModule) -> _FakeInstance:
                # Verify env.abort stub is registered and callable without raising
                abort_entries = [fn for m, n, fn in self.defined if m == "env" and n == "abort"]
                if not abort_entries:
                    raise AssertionError("env.abort stub not registered")
                abort_entries[0].fn(0, 0, 0, 0)
                return _FakeInstance(store, module, self.defined)

        class _FakeFunc:
            def __init__(self, _store: Any, _ty: Any, fn: Any) -> None:
                self.fn = fn

        class _FakeValType:
            @staticmethod
            def i32() -> str:
                return "i32"

        class _FakeFuncType:
            def __init__(self, params: Any, results: Any) -> None:
                self.params = params
                self.results = results

        fake_wasmtime = mock.MagicMock()
        fake_wasmtime.Config = _FakeConfig
        fake_wasmtime.Engine = _FakeEngine
        fake_wasmtime.Store = _FakeStore
        fake_wasmtime.Module = _FakeModule
        fake_wasmtime.Instance = _FakeInstance
        fake_wasmtime.Linker = _FakeLinker
        fake_wasmtime.Func = _FakeFunc
        fake_wasmtime.ValType = _FakeValType
        fake_wasmtime.FuncType = _FakeFuncType

        with mock.patch.object(wasm_fastpath, "_HAS_WASMTIME", True), mock.patch.object(
            wasm_fastpath, "wasmtime", fake_wasmtime
        ):
            ev = WasmtimeFastEvaluator(
                spice_wasm_path="spice-solver.wasm",
                runtime_wasm_path="release.wasm",
                fuel_budget=100_000,
            )

            net = SpiceNetlistBuffer(
                num_nodes=1,
                num_branches=1,
                kinds=[SPICE_KIND_CODES["V"], SPICE_KIND_CODES["R"]],
                node_a=[0, 0],
                node_b=[-1, -1],
                branch_idx=[1, -1],
                values=[5.0, 1000.0],
            )
            spice_res = ev.eval_spice_batch(
                net,
                [1],
                [0],
                [[1000.0], [2000.0]],
                SpiceEvalSpec(min_bound=2.0, max_bound=4.0),
                fuel_budget=10_000,
            )
            self.assertEqual(spice_res["pass_count"], 2)
            self.assertEqual(spice_res["fuel_consumed"], 1234)
            self.assertEqual(spice_res["fuel_remaining"], 10_000 - 1234)
            self.assertAlmostEqual(spice_res["verdicts"][1]["measured_value"], 3.5)

            cad_res = ev.eval_cad_clearance(
                [
                    CadMeshSpec(aabb=(0, 0, 0, 1, 1, 1)),
                    CadMeshSpec(aabb=(2, 0, 0, 3, 1, 1)),
                ],
                [CadClearanceConstraint(0, 1, 0.5)],
                fuel_budget=5_000,
            )
            self.assertTrue(cad_res["compliant"])
            self.assertEqual(cad_res["fuel_consumed"], 500)
            self.assertEqual(cad_res["pairs"][0]["distance"], 1.0)

            dae_res = ev.eval_dae_batch(
                dae_ptr=128,
                bytecode=b"\x01\x02\x03\x04",
                literals=[1.0],
                env_base=[0.0, 1.0],
                corner_var_ids=[1],
                corners=[[2.0]],
                state_ids=[0],
                deriv_ids=[1],
                out_ids=[0],
                steps=10,
                fuel_budget=20_000,
            )
            self.assertAlmostEqual(dae_res["worst_score"], 0.75)
            self.assertEqual(dae_res["fuel_consumed"], 2000)
            self.assertAlmostEqual(dae_res["rows"][0]["stl_rho0"], 0.75)


if __name__ == "__main__":
    unittest.main()
