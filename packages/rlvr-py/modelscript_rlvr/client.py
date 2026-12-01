# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pure-stdlib HTTP/Unix-socket client, daemon manager, and GRPO RolloutPool for ModelScript RLVR."""

from __future__ import annotations

import atexit
import concurrent.futures
import http.client
import json
import math
import os
import shutil
import socket
import ssl
import subprocess
import time
import urllib.parse
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence


# ── Exceptions ────────────────────────────────────────────────────────────────


class RlvrClientError(RuntimeError):
    """Base error raised by :class:`RlvrClient`."""


class RlvrConnectionError(RlvrClientError):
    """Raised when the RLVR server cannot be reached or failed to start."""


class RlvrApiError(RlvrClientError):
    """Raised when the RLVR HTTP/UDS server returns a non-2xx status code."""

    def __init__(self, status_code: int, message: str, body: Any = None) -> None:
        super().__init__(f"HTTP {status_code}: {message}")
        self.status_code = status_code
        self.message = message
        self.body = body


# ── Typed Result Dataclasses ──────────────────────────────────────────────────


@dataclass
class RlvrVerdict:
    """Typed verification verdict returned by ``verify_batch`` or a terminal ``step``."""

    passed: bool
    reward: float
    raw_score: float = 0.0
    summary: str = ""
    gate_results: list[dict[str, Any]] = field(default_factory=list)
    corner_results: list[dict[str, Any]] = field(default_factory=list)
    diagnostics: list[dict[str, Any]] = field(default_factory=list)
    reward_hacking: dict[str, Any] | None = None
    sandbox_status: str = "ok"
    fuel_used: int = 0
    peak_memory_bytes: int = 0
    elapsed_ms: float = 0.0
    env_dir: str | None = None
    seed: int | None = None
    files: dict[str, str] = field(default_factory=dict)
    raw: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(
        cls,
        data: Mapping[str, Any],
        *,
        env_dir: str | None = None,
        seed: int | None = None,
        files: Mapping[str, str] | None = None,
    ) -> RlvrVerdict:
        """Construct an :class:`RlvrVerdict` from either camelCase or snake_case JSON."""
        raw_dict = dict(data)
        passed = bool(raw_dict.get("passed", False))
        reward_val = raw_dict.get("reward", raw_dict.get("score", 1.0 if passed else 0.0))
        reward = float(reward_val) if reward_val is not None else 0.0
        raw_score_val = raw_dict.get("raw_score", raw_dict.get("rawScore", reward))
        raw_score = float(raw_score_val) if raw_score_val is not None else reward

        gate_results = raw_dict.get("gate_results", raw_dict.get("gateResults", []))
        corner_results = raw_dict.get("corner_results", raw_dict.get("cornerResults", []))
        diagnostics = raw_dict.get("diagnostics", [])
        reward_hacking = raw_dict.get("reward_hacking", raw_dict.get("rewardHacking"))

        resolved_env_dir = env_dir or raw_dict.get("env_dir") or raw_dict.get("envDir") or raw_dict.get("envId")
        resolved_seed = seed if seed is not None else raw_dict.get("seed")
        resolved_files: dict[str, str] = {}
        if files:
            resolved_files = {str(k): str(v) for k, v in files.items()}
        elif isinstance(raw_dict.get("files"), Mapping):
            resolved_files = {str(k): str(v) for k, v in raw_dict["files"].items()}
        elif isinstance(raw_dict.get("finalFiles"), Mapping):
            resolved_files = {str(k): str(v) for k, v in raw_dict["finalFiles"].items()}

        return cls(
            passed=passed,
            reward=reward,
            raw_score=raw_score,
            summary=str(raw_dict.get("summary", "")),
            gate_results=list(gate_results) if isinstance(gate_results, list) else [],
            corner_results=list(corner_results) if isinstance(corner_results, list) else [],
            diagnostics=list(diagnostics) if isinstance(diagnostics, list) else [],
            reward_hacking=dict(reward_hacking) if isinstance(reward_hacking, Mapping) else None,
            sandbox_status=str(raw_dict.get("sandbox_status", raw_dict.get("sandboxStatus", "ok"))),
            fuel_used=int(raw_dict.get("fuel_used", raw_dict.get("fuelUsed", 0)) or 0),
            peak_memory_bytes=int(
                raw_dict.get("peak_memory_bytes", raw_dict.get("peakMemoryBytes", 0)) or 0
            ),
            elapsed_ms=float(raw_dict.get("elapsed_ms", raw_dict.get("elapsedMs", 0.0)) or 0.0),
            env_dir=str(resolved_env_dir) if resolved_env_dir is not None else None,
            seed=int(resolved_seed) if resolved_seed is not None else None,
            files=resolved_files,
            raw=raw_dict,
        )

    def to_dict(self) -> dict[str, Any]:
        """Serialize verdict to a plain dictionary."""
        return {
            "passed": self.passed,
            "reward": self.reward,
            "rawScore": self.raw_score,
            "summary": self.summary,
            "gateResults": list(self.gate_results),
            "cornerResults": list(self.corner_results),
            "diagnostics": list(self.diagnostics),
            "rewardHacking": self.reward_hacking,
            "sandboxStatus": self.sandbox_status,
            "fuelUsed": self.fuel_used,
            "peakMemoryBytes": self.peak_memory_bytes,
            "elapsedMs": self.elapsed_ms,
        }

    def to_trace_dict(self) -> dict[str, Any]:
        """Convert this single-turn verdict into a JSONL-ready trace dict for ModelScript Editor replay."""
        now_ms = int(time.time() * 1000)
        env_id = self.env_dir or "unknown-env"
        seed = 0 if self.seed is None else int(self.seed)
        verdict_dict = self.to_dict()
        return {
            "schemaVersion": "1.0.0",
            "envId": env_id,
            "seed": seed,
            "startedAtMs": max(0, now_ms - int(self.elapsed_ms)),
            "completedAtMs": now_ms,
            "totalSteps": 1,
            "finalReward": self.reward,
            "passed": self.passed,
            "finalFiles": dict(self.files),
            "verdict": verdict_dict,
            "steps": [
                {
                    "stepIndex": 0,
                    "action": {"type": "submit"},
                    "observation": {
                        "stepIndex": 0,
                        "actionType": "submit",
                        "ok": self.passed,
                        "done": True,
                        "reward": self.reward,
                        "diagnostics": list(self.diagnostics),
                        "publicFiles": sorted(self.files.keys()),
                        "verdict": verdict_dict,
                        "message": self.summary,
                    },
                    "timestampMs": now_ms,
                }
            ],
        }


@dataclass
class RlvrStepResult:
    """Typed result returned by :meth:`RlvrClient.step`."""

    session_id: str
    observation: Any
    reward: float
    terminated: bool
    truncated: bool
    info: dict[str, Any] = field(default_factory=dict)
    verdict: RlvrVerdict | None = None
    diagnostics: list[dict[str, Any]] = field(default_factory=list)
    step_index: int = 0
    raw: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any], *, session_id: str = "") -> RlvrStepResult:
        raw_dict = dict(data)
        resolved_session = str(
            raw_dict.get("session_id")
            or raw_dict.get("sessionId")
            or raw_dict.get("episode_id")
            or session_id
        )
        obs = raw_dict["observation"] if "observation" in raw_dict else raw_dict.get("obs")
        reward = float(raw_dict.get("reward", 0.0) or 0.0)
        terminated = bool(raw_dict.get("terminated", raw_dict.get("done", False)))
        truncated = bool(raw_dict.get("truncated", False))
        raw_info = raw_dict.get("info")
        info: dict[str, Any] = dict(raw_info) if isinstance(raw_info, Mapping) else {}

        verdict_obj: RlvrVerdict | None = None
        raw_verdict = raw_dict.get("verdict")
        if raw_verdict is None and isinstance(info.get("verdict"), Mapping):
            raw_verdict = info["verdict"]
        if isinstance(raw_verdict, Mapping):
            verdict_obj = RlvrVerdict.from_dict(raw_verdict)

        raw_diags = raw_dict.get("diagnostics")
        if raw_diags is None and isinstance(obs, Mapping):
            raw_diags = obs.get("diagnostics")
        diagnostics = list(raw_diags) if isinstance(raw_diags, list) else []

        step_index = int(
            raw_dict.get("step_index", raw_dict.get("stepIndex", info.get("step_index", 0))) or 0
        )

        return cls(
            session_id=resolved_session,
            observation=obs,
            reward=reward,
            terminated=terminated,
            truncated=truncated,
            info=info,
            verdict=verdict_obj,
            diagnostics=diagnostics,
            step_index=step_index,
            raw=raw_dict,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "observation": self.observation,
            "reward": self.reward,
            "terminated": self.terminated,
            "truncated": self.truncated,
            "info": dict(self.info),
            "verdict": self.verdict.to_dict() if self.verdict is not None else None,
            "diagnostics": list(self.diagnostics),
            "step_index": self.step_index,
        }


# ── Transport Helpers (HTTP & Unix Domain Socket) ─────────────────────────────


class _UnixHTTPConnection(http.client.HTTPConnection):
    """``http.client.HTTPConnection`` subclass tunneling HTTP/1.1 over ``AF_UNIX``."""

    def __init__(self, socket_path: str, timeout: float | None = None) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path

    def connect(self) -> None:
        if not hasattr(socket, "AF_UNIX"):
            raise RlvrConnectionError("Unix domain sockets are not supported on this platform.")
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            if self.timeout is not None:
                sock.settimeout(self.timeout)
            sock.connect(self._socket_path)
        except Exception:
            sock.close()
            raise
        self.sock = sock


def _parse_endpoint(endpoint: str) -> tuple[str, str, int | None, str]:
    """Parse ``http://host:port``, ``https://host:port``, or ``unix:///path/to.sock``.

    Returns ``(scheme, host_or_socket_path, port, base_path)``.
    """
    raw = endpoint.strip()
    if raw.startswith("unix://"):
        sock_path = raw[len("unix://") :]
        if not sock_path:
            raise ValueError(f"Invalid Unix socket endpoint: {endpoint!r}")
        return ("unix", sock_path, None, "")
    if raw.startswith("unix:"):
        sock_path = raw[len("unix:") :]
        if not sock_path:
            raise ValueError(f"Invalid Unix socket endpoint: {endpoint!r}")
        return ("unix", sock_path, None, "")

    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(
            f"Unsupported RLVR endpoint scheme {parsed.scheme!r} in {endpoint!r}. "
            "Expected 'http://', 'https://', or 'unix://'."
        )
    if not parsed.hostname:
        raise ValueError(f"Missing host in RLVR endpoint: {endpoint!r}")
    port = parsed.port
    if port is None:
        port = 443 if parsed.scheme == "https" else 80
    base_path = parsed.path.rstrip("/")
    return (parsed.scheme, parsed.hostname, port, base_path)


def _pick_ephemeral_port(host: str = "127.0.0.1") -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def _format_server_command(
    command: Sequence[str] | None,
    host: str,
    port: int | None,
    socket_path: str | None = None,
) -> list[str]:
    if command is None:
        base_cmd = _resolve_default_daemon_base_command()
        if socket_path:
            return [*base_cmd, "--socket", socket_path]
        return [*base_cmd, "--host", host, "--port", str(port)]

    raw = [str(part) for part in command]
    has_port_placeholder = any("{port}" in part for part in raw)
    has_host_placeholder = any("{host}" in part for part in raw)
    has_socket_placeholder = any("{socket}" in part for part in raw)
    formatted = [
        part.replace("{host}", host)
        .replace("{port}", "" if port is None else str(port))
        .replace("{socket}", socket_path or "")
        for part in raw
    ]

    if socket_path:
        if not has_socket_placeholder and "--socket" not in formatted:
            formatted.extend(["--socket", socket_path])
    else:
        if not has_host_placeholder and "--host" not in formatted:
            formatted.extend(["--host", host])
        if port is not None and not has_port_placeholder and "--port" not in formatted:
            formatted.extend(["--port", str(port)])
    return formatted


def _resolve_default_daemon_base_command() -> list[str]:
    """Resolve the ``msx rlvr serve`` command in priority order:

    1. ``MODELSCRIPT_RLVR_BIN`` environment variable
    2. ``MSX_BIN`` environment variable
    3. Bundled binary under ``modelscript_rlvr/bin/msx`` or ``msx`` on ``PATH``
    4. Dev monorepo fallback: ``npx tsx <repo>/apps/cli/src/main.ts rlvr serve``
    """
    rlvr_bin = os.environ.get("MODELSCRIPT_RLVR_BIN")
    if rlvr_bin:
        return [rlvr_bin, "rlvr", "serve"]

    msx_bin = os.environ.get("MSX_BIN")
    if msx_bin:
        return [msx_bin, "rlvr", "serve"]

    bundled = Path(__file__).resolve().parent / "bin" / "msx"
    if bundled.is_file() and os.access(bundled, os.X_OK):
        return [str(bundled), "rlvr", "serve"]

    on_path = shutil.which("msx")
    if on_path:
        return [on_path, "rlvr", "serve"]

    # Dev fallback inside ModelScript monorepo
    repo_root = Path(os.environ.get("MODELSCRIPT_REPO_ROOT", Path(__file__).resolve().parents[3]))
    cli_main = repo_root / "apps" / "cli" / "src" / "main.ts"
    if cli_main.is_file():
        return ["npx", "tsx", str(cli_main), "rlvr", "serve"]

    return ["msx", "rlvr", "serve"]


# ── DaemonManager ─────────────────────────────────────────────────────────────


class DaemonManager:
    """Manages a persistent background ``msx rlvr serve`` daemon process.

    Supports either TCP HTTP (``host`` + ephemeral ``port``) or Unix Domain Socket
    (``socket_path``), waits for ``GET /health``, and cleanly terminates the process
    on :meth:`close` or interpreter ``atexit``.
    """

    def __init__(
        self,
        *,
        command: Sequence[str] | None = None,
        host: str = "127.0.0.1",
        port: int | None = None,
        socket_path: str | None = None,
        startup_timeout: float = 15.0,
        env: Mapping[str, str] | None = None,
        auto_start: bool = False,
    ) -> None:
        self._command = list(command) if command is not None else None
        self.host = host
        self.socket_path = socket_path
        self.port = None if socket_path else (port if port is not None else _pick_ephemeral_port(host))
        self.startup_timeout = float(startup_timeout)
        self._extra_env = dict(env) if env else None
        self._process: subprocess.Popen[bytes] | None = None
        self._closed = False
        self._atexit_registered = False

        if auto_start:
            self.start()

    @property
    def endpoint(self) -> str:
        if self.socket_path:
            return f"unix://{self.socket_path}"
        return f"http://{self.host}:{self.port}"

    @property
    def process(self) -> subprocess.Popen[bytes] | None:
        return self._process

    @property
    def is_running(self) -> bool:
        return self._process is not None and self._process.poll() is None

    def start(self) -> str:
        """Start the daemon if not already running, wait for ``/health``, and return its endpoint."""
        if self.is_running:
            return self.endpoint

        self._closed = False
        if self.socket_path:
            # Remove stale socket file if left behind by a crashed process
            try:
                if os.path.exists(self.socket_path):
                    os.unlink(self.socket_path)
            except OSError:
                pass
        elif self.port is None:
            self.port = _pick_ephemeral_port(self.host)

        cmd = _format_server_command(self._command, self.host, self.port, self.socket_path)
        proc_env = os.environ.copy()
        if self._extra_env:
            proc_env.update(self._extra_env)

        try:
            self._process = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=proc_env,
            )
        except FileNotFoundError as exc:
            raise RlvrConnectionError(
                f"Failed to spawn RLVR daemon command {cmd!r}: executable not found. "
                "Set MODELSCRIPT_RLVR_BIN, pass `endpoint`, or ensure `msx` is on PATH."
            ) from exc
        except OSError as exc:
            raise RlvrConnectionError(
                f"Failed to spawn RLVR daemon command {cmd!r}: {exc}"
            ) from exc

        if not self._atexit_registered:
            atexit.register(self.close)
            self._atexit_registered = True

        self._wait_for_health(cmd)
        return self.endpoint

    def _wait_for_health(self, cmd: Sequence[str]) -> None:
        deadline = time.monotonic() + max(0.1, self.startup_timeout)
        delay = 0.025
        last_err: Exception | None = None
        probe = RlvrClient(endpoint=self.endpoint, auto_spawn=False, timeout=2.0)

        try:
            while time.monotonic() < deadline:
                if self._process is not None and self._process.poll() is not None:
                    proc = self._process
                    self._process = None
                    stderr_text = ""
                    if proc.stderr is not None:
                        stderr_text = proc.stderr.read().decode("utf-8", errors="replace").strip()
                    rc = proc.returncode
                    for stream in (proc.stdout, proc.stderr):
                        if stream is not None:
                            try:
                                stream.close()
                            except OSError:
                                pass
                    raise RlvrConnectionError(
                        f"RLVR server {list(cmd)!r} exited early with code {rc}"
                        + (f": {stderr_text}" if stderr_text else ".")
                    )
                try:
                    probe.health()
                    return
                except RlvrClientError as exc:
                    last_err = exc
                    time.sleep(delay)
                    delay = min(0.25, delay * 1.5)
        finally:
            probe.close()

        self.close()
        raise RlvrConnectionError(
            f"Timed out after {self.startup_timeout:.1f}s waiting for RLVR server at {self.endpoint}/health"
            + (f" (last error: {last_err})" if last_err else "")
        )

    def close(self) -> None:
        """Terminate the managed daemon process cleanly."""
        self._closed = True
        proc = self._process
        self._process = None
        if proc is not None:
            try:
                if proc.poll() is None:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5.0)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=2.0)
            finally:
                for stream in (proc.stdout, proc.stderr):
                    if stream is not None:
                        try:
                            stream.close()
                        except OSError:
                            pass
        if self.socket_path:
            try:
                if os.path.exists(self.socket_path):
                    os.unlink(self.socket_path)
            except OSError:
                pass

    def __enter__(self) -> DaemonManager:
        self.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()


# ── RlvrClient ────────────────────────────────────────────────────────────────


class RlvrClient:
    """Zero-dependency HTTP / Unix-Domain-Socket client for ``msx rlvr serve``.

    Supports:
      - Remote/local TCP HTTP: ``endpoint="http://127.0.0.1:8765"``
      - Local Unix Domain Socket: ``endpoint="unix:///tmp/msx-rlvr.sock"``
      - Auto-spawned local daemon when ``endpoint`` / ``base_url`` are omitted
        and ``auto_spawn=True``.
    """

    def __init__(
        self,
        endpoint: str | None = None,
        *,
        base_url: str | None = None,
        timeout: float = 30.0,
        auto_spawn: bool = True,
        server_command: Sequence[str] | None = None,
        host: str = "127.0.0.1",
        port: int | None = None,
        socket_path: str | None = None,
        startup_timeout: float = 15.0,
        env: Mapping[str, str] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self.timeout = float(timeout)
        self._headers = dict(headers) if headers else {}
        self._daemon: DaemonManager | None = None
        self._process: subprocess.Popen[bytes] | None = None
        self._closed = False

        resolved = endpoint if endpoint is not None else base_url
        if resolved is not None:
            self.endpoint = resolved.rstrip("/") if not resolved.startswith("unix:") else resolved
        elif auto_spawn:
            self._daemon = DaemonManager(
                command=server_command,
                host=host,
                port=port,
                socket_path=socket_path,
                startup_timeout=startup_timeout,
                env=env,
                auto_start=True,
            )
            self._process = self._daemon.process
            self.endpoint = self._daemon.endpoint
        else:
            env_url = os.environ.get("MODELSCRIPT_RLVR_URL", "http://127.0.0.1:8765")
            self.endpoint = env_url.rstrip("/") if not env_url.startswith("unix:") else env_url

        self.base_url = self.endpoint
        self._scheme, self._target, self._port, self._base_path = _parse_endpoint(self.endpoint)

    def _open_connection(self) -> http.client.HTTPConnection:
        if self._scheme == "unix":
            return _UnixHTTPConnection(self._target, timeout=self.timeout)
        if self._scheme == "https":
            return http.client.HTTPSConnection(
                self._target,
                self._port,
                timeout=self.timeout,
                context=ssl.create_default_context(),
            )
        return http.client.HTTPConnection(self._target, self._port, timeout=self.timeout)

    def _request(
        self,
        method: str,
        path: str,
        payload: Any = None,
    ) -> Any:
        if self._closed:
            raise RlvrClientError("RlvrClient is closed.")

        req_path = f"{self._base_path}{path}"
        body_bytes: bytes | None = None
        req_headers: dict[str, str] = {
            "Accept": "application/json",
            **self._headers,
        }
        if payload is not None:
            body_bytes = json.dumps(payload).encode("utf-8")
            req_headers["Content-Type"] = "application/json"
            req_headers["Content-Length"] = str(len(body_bytes))

        conn = self._open_connection()
        try:
            conn.request(method, req_path, body=body_bytes, headers=req_headers)
            resp = conn.getresponse()
            raw = resp.read()
            status = resp.status
            reason = resp.reason
        except (OSError, http.client.HTTPException) as exc:
            raise RlvrConnectionError(
                f"Request {method} {self.endpoint}{path} failed: {exc}"
            ) from exc
        finally:
            try:
                conn.close()
            except Exception:
                pass

        if status < 200 or status >= 300:
            parsed_err: Any = None
            err_msg = reason or "HTTP error"
            if raw:
                err_text = raw.decode("utf-8", errors="replace")
                try:
                    parsed_err = json.loads(err_text)
                    if isinstance(parsed_err, dict):
                        err_msg = str(
                            parsed_err.get("error")
                            or parsed_err.get("message")
                            or parsed_err.get("detail")
                            or err_text
                        )
                    else:
                        err_msg = err_text
                except json.JSONDecodeError:
                    parsed_err = err_text
                    err_msg = err_text
            raise RlvrApiError(status, err_msg, body=parsed_err)

        if not raw:
            return {}
        text = raw.decode("utf-8")
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return {"raw": text}

    # ── Canonical `msx rlvr serve` Endpoints ──────────────────────────────────

    def health(self) -> dict[str, Any]:
        """Call ``GET /health``."""
        res = self._request("GET", "/health")
        return res if isinstance(res, dict) else {"status": res}

    def reset(
        self,
        env_dir: str,
        seed: int | None = None,
        *,
        options: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call ``POST /reset`` to initialize a new RLVR session."""
        body: dict[str, Any] = {"env_dir": str(env_dir)}
        if seed is not None:
            body["seed"] = int(seed)
        if options:
            body["options"] = dict(options)
        res = self._request("POST", "/reset", body)
        if not isinstance(res, dict):
            raise RlvrClientError(f"Unexpected response from POST /reset: {res!r}")
        return res

    def step(self, session_id: str, action: Any) -> RlvrStepResult:
        """Call ``POST /step`` to advance an active RLVR session."""
        res = self._request(
            "POST",
            "/step",
            {"session_id": str(session_id), "action": action},
        )
        if not isinstance(res, dict):
            raise RlvrClientError(f"Unexpected response from POST /step: {res!r}")
        return RlvrStepResult.from_dict(res, session_id=str(session_id))

    def verify_batch(self, items: Sequence[Mapping[str, Any]]) -> list[RlvrVerdict]:
        """Call ``POST /verify-batch`` and return typed :class:`RlvrVerdict` items."""
        normalized_items = [dict(item) for item in items]
        if not normalized_items:
            return []
        res = self._request("POST", "/verify-batch", {"items": normalized_items})

        raw_list: list[Any]
        if isinstance(res, list):
            raw_list = res
        elif isinstance(res, dict):
            extracted = res.get("verdicts")
            if not isinstance(extracted, list):
                extracted = res.get("results")
            if not isinstance(extracted, list):
                extracted = res.get("items")
            if not isinstance(extracted, list):
                raise RlvrClientError(
                    f"Unexpected response shape from POST /verify-batch: {res!r}"
                )
            raw_list = extracted
        else:
            raise RlvrClientError(f"Unexpected response from POST /verify-batch: {res!r}")

        verdicts: list[RlvrVerdict] = []
        for idx, entry in enumerate(raw_list):
            src_item = normalized_items[idx] if idx < len(normalized_items) else {}
            src_env = src_item.get("env_dir") or src_item.get("env_id")
            src_seed = src_item.get("seed")
            src_files = src_item.get("files") if isinstance(src_item.get("files"), Mapping) else None
            if isinstance(entry, Mapping):
                verdicts.append(
                    RlvrVerdict.from_dict(
                        entry,
                        env_dir=str(src_env) if src_env is not None else None,
                        seed=int(src_seed) if src_seed is not None else None,
                        files=src_files,
                    )
                )
            else:
                verdicts.append(
                    RlvrVerdict(
                        passed=bool(entry),
                        reward=1.0 if entry else 0.0,
                        env_dir=str(src_env) if src_env is not None else None,
                        seed=int(src_seed) if src_seed is not None else None,
                        files=dict(src_files) if src_files else {},
                    )
                )
        return verdicts

    def run_ci(
        self,
        env_dir: str,
        *,
        options: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call ``POST /ci`` to execute the environment's deterministic CI suite."""
        body: dict[str, Any] = {"env_dir": str(env_dir)}
        if options:
            body["options"] = dict(options)
        res = self._request("POST", "/ci", body)
        if not isinstance(res, dict):
            raise RlvrClientError(f"Unexpected response from POST /ci: {res!r}")
        return res

    # ── REST v1 Episode Endpoints (Gym / verifiers backward compatibility) ────

    def list_envs(self) -> list[Any]:
        """Call ``GET /v1/envs`` and return the list of environment descriptors."""
        res = self._request("GET", "/v1/envs")
        if isinstance(res, list):
            return res
        if isinstance(res, dict):
            for key in ("envs", "items"):
                val = res.get(key)
                if isinstance(val, list):
                    return val
        return [res] if res else []

    def get_tools(self, env_id: str) -> list[dict[str, Any]]:
        """Call ``GET /v1/envs/{env_id}/tools`` and return OpenAI-style tool schemas."""
        quoted_id = urllib.parse.quote(str(env_id), safe="")
        res = self._request("GET", f"/v1/envs/{quoted_id}/tools")
        if isinstance(res, list):
            return [dict(item) if isinstance(item, Mapping) else {"tool": item} for item in res]
        if isinstance(res, dict):
            for key in ("tools", "items", "schemas"):
                val = res.get(key)
                if isinstance(val, list):
                    return [dict(item) if isinstance(item, Mapping) else {"tool": item} for item in val]
        return [res] if isinstance(res, dict) and res else []

    def list_benchmarks(self, **filters: Any) -> list[dict[str, Any]]:
        """Call ``GET /v1/benchmarks`` with optional query filters."""
        params: list[tuple[str, str]] = []
        for key, value in filters.items():
            if value is None:
                continue
            if isinstance(value, bool):
                params.append((str(key), "true" if value else "false"))
            elif isinstance(value, (list, tuple)):
                for item in value:
                    if item is not None:
                        params.append((str(key), str(item)))
            else:
                params.append((str(key), str(value)))

        path = "/v1/benchmarks"
        if params:
            path = f"{path}?{urllib.parse.urlencode(params)}"
        res = self._request("GET", path)
        if isinstance(res, list):
            return [dict(item) if isinstance(item, Mapping) else {"benchmark": item} for item in res]
        if isinstance(res, dict):
            for key in ("tasks", "benchmarks", "items", "envs"):
                val = res.get(key)
                if isinstance(val, list):
                    return [dict(item) if isinstance(item, Mapping) else {"benchmark": item} for item in val]
        return [res] if isinstance(res, dict) and res else []

    def create_episode(
        self,
        env_id: str,
        *,
        seed: int = 0,
        max_steps: int = 8,
        options: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call ``POST /v1/episodes``."""
        body: dict[str, Any] = {
            "env_id": env_id,
            "seed": int(seed),
            "max_steps": int(max_steps),
        }
        if options:
            body["options"] = dict(options)
        res = self._request("POST", "/v1/episodes", body)
        if not isinstance(res, dict):
            raise RlvrClientError(f"Unexpected response from POST /v1/episodes: {res!r}")
        return res

    def step_episode(self, episode_id: str, action: Any) -> dict[str, Any]:
        """Call ``POST /v1/episodes/{id}/step``."""
        quoted_id = urllib.parse.quote(str(episode_id), safe="")
        res = self._request("POST", f"/v1/episodes/{quoted_id}/step", {"action": action})
        if not isinstance(res, dict):
            raise RlvrClientError(
                f"Unexpected response from POST /v1/episodes/{episode_id}/step: {res!r}"
            )
        return res

    def fork_episode(
        self,
        episode_id: str,
        *,
        options: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call ``POST /v1/episodes/{episode_id}/fork`` (falling back to ``/v1/sessions/{id}/fork`` on 404 route miss)."""
        quoted_id = urllib.parse.quote(str(episode_id), safe="")
        body: dict[str, Any] = dict(options) if options else {}
        try:
            res = self._request("POST", f"/v1/episodes/{quoted_id}/fork", body)
        except RlvrApiError as first_err:
            if first_err.status_code != 404:
                raise
            try:
                res = self._request("POST", f"/v1/sessions/{quoted_id}/fork", body)
            except RlvrApiError:
                raise first_err from None
        if not isinstance(res, dict):
            raise RlvrClientError(
                f"Unexpected response from POST /v1/episodes/{episode_id}/fork: {res!r}"
            )
        return res

    def batch_verify(
        self,
        env_id: str,
        submissions: Sequence[Mapping[str, Any]],
    ) -> dict[str, Any] | list[Any]:
        """Call ``POST /v1/batch/verify`` with ``{ env_id, submissions }``."""
        normalized: list[dict[str, Any]] = []
        for item in submissions:
            entry: dict[str, Any] = {
                "files": (
                    dict(item["files"])
                    if isinstance(item.get("files"), Mapping)
                    else item.get("files", {})
                ),
                "seed": int(item.get("seed", 0)),
            }
            for k, v in item.items():
                if k not in ("files", "seed"):
                    entry[k] = v
            normalized.append(entry)
        return self._request(
            "POST",
            "/v1/batch/verify",
            {"env_id": env_id, "submissions": normalized},
        )

    def delete_episode(self, episode_id: str) -> dict[str, Any]:
        """Call ``DELETE /v1/episodes/{id}``."""
        quoted_id = urllib.parse.quote(str(episode_id), safe="")
        res = self._request("DELETE", f"/v1/episodes/{quoted_id}")
        return res if isinstance(res, dict) else {"deleted": True}

    # ── Lifecycle ─────────────────────────────────────────────────────────────

    def close(self) -> None:
        """Terminate any auto-spawned server daemon and mark client closed."""
        self._closed = True
        daemon = self._daemon
        self._daemon = None
        self._process = None
        if daemon is not None:
            daemon.close()

    def __enter__(self) -> RlvrClient:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass


# ── RolloutPool (GRPO / veRL / TRL / OpenRLHF Batch Verifier) ─────────────────


class RolloutPool:
    """High-throughput batch verifier for GRPO (``veRL``, ``TRL``, ``OpenRLHF``).

    Wraps :class:`RlvrClient` + :class:`DaemonManager` for zero-config local execution,
    or connects directly to a remote cluster ``endpoint="http://..."`` / ``unix:///...``.
    """

    def __init__(
        self,
        *,
        endpoint: str | None = None,
        workers: int = 4,
        timeout: float = 60.0,
        socket_path: str | None = None,
        daemon: DaemonManager | None = None,
        client: RlvrClient | None = None,
        server_command: Sequence[str] | None = None,
        startup_timeout: float = 15.0,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self.workers = max(1, int(workers))
        self._owns_daemon = False
        self._owns_client = False
        self._daemon: DaemonManager | None = None

        if client is not None:
            self.client = client
        elif endpoint is not None:
            self.client = RlvrClient(
                endpoint=endpoint,
                auto_spawn=False,
                timeout=timeout,
                headers=headers,
            )
            self._owns_client = True
        elif daemon is not None:
            self._daemon = daemon
            if not daemon.is_running:
                daemon.start()
            self.client = RlvrClient(
                endpoint=daemon.endpoint,
                auto_spawn=False,
                timeout=timeout,
                headers=headers,
            )
            self._owns_client = True
        else:
            self._daemon = DaemonManager(
                command=server_command,
                socket_path=socket_path,
                startup_timeout=startup_timeout,
                auto_start=True,
            )
            self._owns_daemon = True
            self.client = RlvrClient(
                endpoint=self._daemon.endpoint,
                auto_spawn=False,
                timeout=timeout,
                headers=headers,
            )
            self._owns_client = True

    @property
    def endpoint(self) -> str:
        return self.client.endpoint

    def health(self) -> dict[str, Any]:
        return self.client.health()

    def run_ci(self, env_dir: str, *, options: Mapping[str, Any] | None = None) -> dict[str, Any]:
        return self.client.run_ci(env_dir, options=options)

    def verify_batch(
        self,
        items: Sequence[Mapping[str, Any]],
        *,
        chunk_size: int | None = None,
    ) -> list[RlvrVerdict]:
        """Verify a batch of rollout submissions and return typed :class:`RlvrVerdict` objects.

        Preserves exact input order even when fanned out across multiple worker threads.
        Each returned verdict provides ``verdict.to_trace_dict()`` for ModelScript Editor replay.
        """
        item_list = [dict(item) for item in items]
        if not item_list:
            return []

        if self.workers <= 1 or len(item_list) == 1:
            return self.client.verify_batch(item_list)

        effective_workers = min(self.workers, len(item_list))
        step = (
            max(1, int(chunk_size))
            if chunk_size is not None
            else math.ceil(len(item_list) / effective_workers)
        )
        chunks = [item_list[i : i + step] for i in range(0, len(item_list), step)]

        with concurrent.futures.ThreadPoolExecutor(max_workers=effective_workers) as pool:
            futures = [pool.submit(self.client.verify_batch, chunk) for chunk in chunks]
            verdicts: list[RlvrVerdict] = []
            for fut in futures:
                verdicts.extend(fut.result())
        return verdicts

    def close(self) -> None:
        if self._owns_client:
            self.client.close()
        if self._owns_daemon and self._daemon is not None:
            self._daemon.close()

    def __enter__(self) -> RolloutPool:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()
