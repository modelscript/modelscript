# SPDX-License-Identifier: AGPL-3.0-or-later
"""Pure-stdlib asyncio HTTP/Unix-socket RLVR client and concurrent rollout engine."""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import math
import os
import socket
import ssl
import urllib.parse
from typing import Any, Callable, Mapping, Sequence

from .client import (
    RlvrApiError,
    RlvrClientError,
    RlvrConnectionError,
    _parse_endpoint,
)


# ── OpenAI Tool Schemas & Parsing ─────────────────────────────────────────────


DEFAULT_TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "read_file",
            "description": "Read the contents of a file in the RLVR workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Relative path to the file to read.",
                    }
                },
                "required": ["path"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "edit_file",
            "description": "Overwrite or create a file in the RLVR workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Relative path to the file to write.",
                    },
                    "content": {
                        "type": "string",
                        "description": "Full updated file content.",
                    },
                },
                "required": ["path", "content"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "apply_patch",
            "description": "Apply a unified diff or search/replace patch to a workspace file.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Optional target file path if not embedded in patch headers.",
                    },
                    "patch": {
                        "type": "string",
                        "description": "Unified diff or patch text to apply.",
                    },
                },
                "required": ["patch"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "check_diagnostics",
            "description": "Run fast compiler/static diagnostics on the current workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Optional specific file path to check.",
                    }
                },
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_public_sim",
            "description": "Run public simulation checks on the current workspace.",
            "parameters": {
                "type": "object",
                "properties": {
                    "options": {
                        "type": "object",
                        "description": "Optional simulation parameters.",
                    }
                },
                "additionalProperties": True,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "submit",
            "description": "Submit the current workspace for final hidden-corner RLVR verification.",
            "parameters": {
                "type": "object",
                "properties": {
                    "summary": {
                        "type": "string",
                        "description": "Optional brief summary of the final solution.",
                    },
                    "files": {
                        "type": "object",
                        "description": "Optional final file overrides before grading.",
                    },
                },
                "additionalProperties": True,
            },
        },
    },
]


def get_openai_tool_schemas(
    tools: Sequence[Mapping[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Return deep-copied OpenAI-format function tool schemas."""
    source = tools if tools is not None else DEFAULT_TOOL_SCHEMAS
    normalized: list[dict[str, Any]] = []
    for tool in source:
        entry = copy.deepcopy(dict(tool))
        if "type" not in entry and "name" in entry:
            entry = {
                "type": "function",
                "function": {
                    "name": str(entry["name"]),
                    "description": str(entry.get("description", "")),
                    "parameters": copy.deepcopy(
                        entry.get("parameters", {"type": "object", "properties": {}})
                    ),
                },
            }
        normalized.append(entry)
    return normalized


def _parse_json_arguments(raw_args: Any) -> dict[str, Any]:
    if raw_args is None or raw_args == "":
        return {}
    if isinstance(raw_args, Mapping):
        return dict(raw_args)
    if isinstance(raw_args, str):
        text = raw_args.strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
            if isinstance(parsed, Mapping):
                return dict(parsed)
            return {"value": parsed}
        except json.JSONDecodeError:
            return {"raw_arguments": raw_args}
    return {"value": raw_args}


def parse_openai_tool_call(tool_call: Mapping[str, Any]) -> tuple[str, str, dict[str, Any]]:
    """Convert an OpenAI tool call payload into ``(call_id, tool_name, rlvr_action)``."""
    call_id = str(tool_call.get("id") or "")
    fn_block = tool_call.get("function")
    if isinstance(fn_block, Mapping):
        name = str(fn_block.get("name") or "")
        args = _parse_json_arguments(fn_block.get("arguments"))
    else:
        name = str(tool_call.get("name") or tool_call.get("type") or "")
        if "arguments" in tool_call:
            args = _parse_json_arguments(tool_call.get("arguments"))
        else:
            args = {
                str(k): v
                for k, v in tool_call.items()
                if k not in ("id", "type", "name", "function")
            }

    action: dict[str, Any] = {"type": name}
    action.update(args)
    return call_id, name, action


def extract_tool_calls(message_or_response: Any) -> list[dict[str, Any]]:
    """Extract normalized OpenAI tool-call dicts from a message or completion response."""
    msg = message_or_response
    if hasattr(msg, "choices") and getattr(msg, "choices", None):
        choice0 = msg.choices[0]
        msg = getattr(choice0, "message", choice0)
    elif isinstance(msg, Mapping) and isinstance(msg.get("choices"), list) and msg["choices"]:
        choice0 = msg["choices"][0]
        msg = choice0.get("message", choice0) if isinstance(choice0, Mapping) else choice0

    raw_calls: Any = None
    if isinstance(msg, Mapping):
        raw_calls = msg.get("tool_calls")
        if raw_calls is None and isinstance(msg.get("function_call"), Mapping):
            raw_calls = [{"id": "call_0", "type": "function", "function": msg["function_call"]}]
        elif raw_calls is None and msg.get("type") in (
            "read_file",
            "edit_file",
            "apply_patch",
            "check_diagnostics",
            "run_public_sim",
            "submit",
        ):
            return [
                {
                    "id": str(msg.get("id") or "call_0"),
                    "type": "function",
                    "function": {
                        "name": str(msg["type"]),
                        "arguments": json.dumps(
                            {k: v for k, v in msg.items() if k not in ("id", "type")}
                        ),
                    },
                }
            ]
    elif hasattr(msg, "tool_calls"):
        raw_calls = getattr(msg, "tool_calls")

    if not raw_calls:
        return []

    out: list[dict[str, Any]] = []
    for idx, tc in enumerate(raw_calls):
        if isinstance(tc, Mapping):
            tc_dict = dict(tc)
        else:
            fn = getattr(tc, "function", None)
            tc_dict = {
                "id": getattr(tc, "id", None) or f"call_{idx}",
                "type": getattr(tc, "type", "function"),
                "function": {
                    "name": getattr(fn, "name", "") if fn is not None else getattr(tc, "name", ""),
                    "arguments": (
                        getattr(fn, "arguments", "{}")
                        if fn is not None
                        else getattr(tc, "arguments", "{}")
                    ),
                },
            }
        tc_dict.setdefault("id", f"call_{idx}")
        tc_dict.setdefault("type", "function")
        out.append(tc_dict)
    return out


def normalize_assistant_message(response: Any) -> dict[str, Any]:
    """Normalize a completion response, message object, or action into an assistant dict."""
    if hasattr(response, "choices") and getattr(response, "choices", None):
        response = getattr(response.choices[0], "message", response.choices[0])
    elif isinstance(response, Mapping) and isinstance(response.get("choices"), list) and response["choices"]:
        c0 = response["choices"][0]
        response = c0.get("message", c0) if isinstance(c0, Mapping) else c0

    if isinstance(response, Mapping):
        if "role" in response or "tool_calls" in response or "content" in response:
            msg: dict[str, Any] = {
                "role": str(response.get("role", "assistant")),
                "content": response.get("content", ""),
            }
            tool_calls = extract_tool_calls(response)
            if tool_calls:
                msg["tool_calls"] = tool_calls
            return msg
        # Raw RLVR action dict (e.g. {"type": "submit"})
        tool_calls = extract_tool_calls(response)
        if tool_calls:
            return {"role": "assistant", "content": "", "tool_calls": tool_calls}
        return {"role": "assistant", "content": json.dumps(dict(response))}

    if isinstance(response, list):
        tool_calls = extract_tool_calls({"tool_calls": response})
        return {"role": "assistant", "content": "", "tool_calls": tool_calls}

    if hasattr(response, "content") or hasattr(response, "tool_calls"):
        msg = {
            "role": str(getattr(response, "role", "assistant")),
            "content": getattr(response, "content", "") or "",
        }
        tool_calls = extract_tool_calls(response)
        if tool_calls:
            msg["tool_calls"] = tool_calls
        return msg

    return {"role": "assistant", "content": str(response)}


# ── Async HTTP/1.1 Transport Helpers ──────────────────────────────────────────


async def _read_http_response(
    reader: asyncio.StreamReader,
    method: str,
) -> tuple[int, str, dict[str, str], bytes]:
    status_line_raw = await reader.readline()
    if not status_line_raw:
        raise EOFError("Empty HTTP response from RLVR server")
    status_line = status_line_raw.decode("latin-1").strip()
    parts = status_line.split(" ", 2)
    if len(parts) < 2 or not parts[1].isdigit():
        raise ValueError(f"Malformed HTTP status line: {status_line!r}")
    status_code = int(parts[1])
    reason = parts[2] if len(parts) > 2 else ""

    headers: dict[str, str] = {}
    while True:
        line = await reader.readline()
        if not line or line in (b"\r\n", b"\n"):
            break
        decoded = line.decode("latin-1").rstrip("\r\n")
        if ":" in decoded:
            k, v = decoded.split(":", 1)
            key_lower = k.strip().lower()
            val_clean = v.strip()
            if key_lower in headers:
                headers[key_lower] = f"{headers[key_lower]}, {val_clean}"
            else:
                headers[key_lower] = val_clean

    if method.upper() == "HEAD" or status_code in (204, 304) or (100 <= status_code < 200):
        return status_code, reason, headers, b""

    transfer_encoding = headers.get("transfer-encoding", "").lower()
    if "chunked" in transfer_encoding:
        chunks: list[bytes] = []
        while True:
            size_line = await reader.readline()
            if not size_line:
                raise EOFError("Unexpected EOF while reading chunk size")
            size_token = size_line.decode("ascii", errors="strict").strip().split(";", 1)[0]
            chunk_size = int(size_token, 16)
            if chunk_size == 0:
                # Consume optional trailer headers up to empty line
                while True:
                    trailer = await reader.readline()
                    if not trailer or trailer in (b"\r\n", b"\n"):
                        break
                break
            chunk_data = await reader.readexactly(chunk_size)
            chunks.append(chunk_data)
            crlf = await reader.readline()
            if crlf not in (b"\r\n", b"\n", b""):
                raise ValueError(f"Invalid chunk terminator: {crlf!r}")
        return status_code, reason, headers, b"".join(chunks)

    if "content-length" in headers:
        content_len = int(headers["content-length"])
        body = await reader.readexactly(content_len) if content_len > 0 else b""
        return status_code, reason, headers, body

    body = await reader.read()
    return status_code, reason, headers, body


# ── AsyncRlvrClient ───────────────────────────────────────────────────────────


class AsyncRlvrClient:
    """Pure-stdlib ``asyncio`` HTTP / Unix-Domain-Socket client for ModelScript RLVR.

    Uses ``asyncio.open_connection`` / ``asyncio.open_unix_connection`` with
    ``asyncio.Semaphore`` concurrency limiting and supports both ``Content-Length``
    and ``Transfer-Encoding: chunked`` HTTP/1.1 responses.
    """

    def __init__(
        self,
        endpoint: str | None = None,
        *,
        base_url: str | None = None,
        timeout: float = 30.0,
        max_concurrency: int = 64,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self.timeout = float(timeout)
        self.max_concurrency = max(1, int(max_concurrency))
        self._headers = dict(headers) if headers else {}
        self._closed = False
        self._loop: asyncio.AbstractEventLoop | None = None
        self._semaphore: asyncio.Semaphore | None = None

        resolved = endpoint if endpoint is not None else base_url
        if resolved is None:
            resolved = os.environ.get("MODELSCRIPT_RLVR_URL", "http://127.0.0.1:8765")
        self.endpoint = resolved.rstrip("/") if not resolved.startswith("unix:") else resolved
        self.base_url = self.endpoint
        self._scheme, self._target, self._port, self._base_path = _parse_endpoint(self.endpoint)

    def _get_semaphore(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        if self._semaphore is None or self._loop is not loop:
            self._loop = loop
            self._semaphore = asyncio.Semaphore(self.max_concurrency)
        return self._semaphore

    async def _open_streams(self) -> tuple[asyncio.StreamReader, asyncio.StreamWriter]:
        if self._scheme == "unix":
            if not hasattr(socket, "AF_UNIX") or not hasattr(asyncio, "open_unix_connection"):
                raise RlvrConnectionError("Unix domain sockets are not supported on this platform.")
            return await asyncio.open_unix_connection(self._target)
        if self._scheme == "https":
            return await asyncio.open_connection(
                self._target,
                self._port,
                ssl=ssl.create_default_context(),
            )
        return await asyncio.open_connection(self._target, self._port)

    async def _request_once(
        self,
        method: str,
        req_path: str,
        body_bytes: bytes | None,
        req_headers: Mapping[str, str],
    ) -> tuple[int, str, bytes]:
        reader, writer = await self._open_streams()
        try:
            header_lines = [f"{method.upper()} {req_path} HTTP/1.1"]
            for k, v in req_headers.items():
                header_lines.append(f"{k}: {v}")
            raw_head = ("\r\n".join(header_lines) + "\r\n\r\n").encode("latin-1")
            writer.write(raw_head)
            if body_bytes:
                writer.write(body_bytes)
            await writer.drain()

            status, reason, _resp_headers, raw_body = await _read_http_response(reader, method)
            return status, reason, raw_body
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    async def _request(self, method: str, path: str, payload: Any = None) -> Any:
        if self._closed:
            raise RlvrClientError("AsyncRlvrClient is closed.")

        req_path = f"{self._base_path}{path}"
        host_header = (
            "localhost"
            if self._scheme == "unix"
            else (
                f"{self._target}:{self._port}"
                if self._port not in (None, 80, 443)
                else self._target
            )
        )
        body_bytes: bytes | None = None
        req_headers: dict[str, str] = {
            "Host": host_header,
            "Accept": "application/json",
            "Connection": "close",
            **self._headers,
        }
        if payload is not None:
            body_bytes = json.dumps(payload).encode("utf-8")
            req_headers["Content-Type"] = "application/json"
            req_headers["Content-Length"] = str(len(body_bytes))

        async with self._get_semaphore():
            try:
                status, reason, raw = await asyncio.wait_for(
                    self._request_once(method, req_path, body_bytes, req_headers),
                    timeout=self.timeout,
                )
            except RlvrClientError:
                raise
            except (OSError, asyncio.TimeoutError, TimeoutError, EOFError, ValueError) as exc:
                raise RlvrConnectionError(
                    f"Async request {method} {self.endpoint}{path} failed: {exc}"
                ) from exc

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

    # ── REST Endpoints ────────────────────────────────────────────────────────

    async def health(self) -> dict[str, Any]:
        """Call ``GET /health``."""
        res = await self._request("GET", "/health")
        return res if isinstance(res, dict) else {"status": res}

    async def list_envs(self) -> list[Any]:
        """Call ``GET /v1/envs`` and return environment descriptors."""
        res = await self._request("GET", "/v1/envs")
        if isinstance(res, list):
            return res
        if isinstance(res, dict):
            for key in ("envs", "items"):
                val = res.get(key)
                if isinstance(val, list):
                    return val
        return [res] if res else []

    async def get_tools(self, env_id: str) -> list[dict[str, Any]]:
        """Call ``GET /v1/envs/{env_id}/tools`` and return tool schemas."""
        quoted_id = urllib.parse.quote(str(env_id), safe="")
        res = await self._request("GET", f"/v1/envs/{quoted_id}/tools")
        if isinstance(res, list):
            return [dict(item) if isinstance(item, Mapping) else {"tool": item} for item in res]
        if isinstance(res, dict):
            for key in ("tools", "items", "schemas"):
                val = res.get(key)
                if isinstance(val, list):
                    return [dict(item) if isinstance(item, Mapping) else {"tool": item} for item in val]
        return [res] if isinstance(res, dict) and res else []

    async def list_benchmarks(self, **filters: Any) -> list[dict[str, Any]]:
        """Call ``GET /v1/benchmarks`` with optional query parameters."""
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
        res = await self._request("GET", path)
        if isinstance(res, list):
            return [dict(item) if isinstance(item, Mapping) else {"benchmark": item} for item in res]
        if isinstance(res, dict):
            for key in ("tasks", "benchmarks", "items", "envs"):
                val = res.get(key)
                if isinstance(val, list):
                    return [dict(item) if isinstance(item, Mapping) else {"benchmark": item} for item in val]
        return [res] if isinstance(res, dict) and res else []

    async def create_episode(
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
        res = await self._request("POST", "/v1/episodes", body)
        if not isinstance(res, dict):
            raise RlvrClientError(f"Unexpected response from POST /v1/episodes: {res!r}")
        return res

    async def step(self, episode_id: str, action: Any) -> dict[str, Any]:
        """Call ``POST /v1/episodes/{episode_id}/step``."""
        quoted_id = urllib.parse.quote(str(episode_id), safe="")
        res = await self._request("POST", f"/v1/episodes/{quoted_id}/step", {"action": action})
        if not isinstance(res, dict):
            raise RlvrClientError(
                f"Unexpected response from POST /v1/episodes/{episode_id}/step: {res!r}"
            )
        return res

    step_episode = step

    async def fork_episode(
        self,
        episode_id: str,
        *,
        options: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Call ``POST /v1/episodes/{episode_id}/fork`` (with ``/v1/sessions/{id}/fork`` fallback)."""
        quoted_id = urllib.parse.quote(str(episode_id), safe="")
        body: dict[str, Any] = dict(options) if options else {}
        try:
            res = await self._request("POST", f"/v1/episodes/{quoted_id}/fork", body)
        except RlvrApiError as first_err:
            if first_err.status_code != 404:
                raise
            try:
                res = await self._request("POST", f"/v1/sessions/{quoted_id}/fork", body)
            except RlvrApiError:
                raise first_err from None
        if not isinstance(res, dict):
            raise RlvrClientError(
                f"Unexpected response from POST /v1/episodes/{episode_id}/fork: {res!r}"
            )
        return res

    async def delete_episode(self, episode_id: str) -> dict[str, Any]:
        """Call ``DELETE /v1/episodes/{episode_id}``."""
        quoted_id = urllib.parse.quote(str(episode_id), safe="")
        res = await self._request("DELETE", f"/v1/episodes/{quoted_id}")
        return res if isinstance(res, dict) else {"deleted": True}

    async def batch_verify(
        self,
        env_id: str,
        submissions: Sequence[Mapping[str, Any]],
        *,
        max_concurrency: int | None = None,
        chunk_size: int | None = None,
    ) -> dict[str, Any] | list[Any]:
        """Call ``POST /v1/batch/verify`` concurrently when chunked, preserving input order."""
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

        if not normalized:
            return {"env_id": env_id, "results": []}

        workers = max(1, int(max_concurrency)) if max_concurrency is not None else 1
        effective_chunk = (
            max(1, int(chunk_size))
            if chunk_size is not None
            else (math.ceil(len(normalized) / workers) if workers > 1 else len(normalized))
        )
        if effective_chunk >= len(normalized):
            return await self._request(
                "POST",
                "/v1/batch/verify",
                {"env_id": env_id, "submissions": normalized},
            )

        chunks = [
            normalized[i : i + effective_chunk]
            for i in range(0, len(normalized), effective_chunk)
        ]
        sem = asyncio.Semaphore(max(1, workers if max_concurrency is not None else self.max_concurrency))

        async def _send_chunk(chunk: list[dict[str, Any]]) -> Any:
            async with sem:
                return await self._request(
                    "POST",
                    "/v1/batch/verify",
                    {"env_id": env_id, "submissions": chunk},
                )

        responses = await asyncio.gather(*(_send_chunk(c) for c in chunks))
        if all(isinstance(r, list) for r in responses):
            merged: list[Any] = []
            for r in responses:
                merged.extend(r)
            return merged

        first = responses[0]
        list_key = "results"
        if isinstance(first, Mapping):
            for candidate in ("results", "verdicts", "items"):
                if isinstance(first.get(candidate), list):
                    list_key = candidate
                    break
        merged_items: list[Any] = []
        out = dict(first) if isinstance(first, Mapping) else {"env_id": env_id}
        for resp in responses:
            if isinstance(resp, Mapping) and isinstance(resp.get(list_key), list):
                merged_items.extend(resp[list_key])
        out[list_key] = merged_items
        return out

    async def close(self) -> None:
        """Mark the async client as closed."""
        self._closed = True

    async def __aenter__(self) -> AsyncRlvrClient:
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await self.close()


# ── Policy Invocation Helper ──────────────────────────────────────────────────


async def _invoke_policy(
    policy_fn: Callable[..., Any],
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]],
    state: dict[str, Any],
) -> Any:
    """Invoke a sync or async policy/completion function with flexible arity."""
    try:
        sig = inspect.signature(policy_fn)
    except (TypeError, ValueError):
        sig = None

    if sig is None:
        result = policy_fn(messages)
    else:
        params = list(sig.parameters.values())
        accepts_varkw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params)
        has_varargs = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params)
        pos_params = [
            p
            for p in params
            if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
        ]
        kw_only_names = {
            p.name for p in params if p.kind == inspect.Parameter.KEYWORD_ONLY
        }

        kwargs: dict[str, Any] = {}
        if accepts_varkw or "tools" in kw_only_names:
            kwargs["tools"] = tools
        if accepts_varkw or "state" in kw_only_names:
            kwargs["state"] = state

        if accepts_varkw and len(pos_params) <= 1:
            result = policy_fn(messages, **kwargs)
        elif len(pos_params) >= 3 or (has_varargs and len(pos_params) == 0):
            result = policy_fn(messages, tools, state, **kwargs)
        elif len(pos_params) == 2:
            second_name = pos_params[1].name.lower()
            second_arg = state if "state" in second_name else tools
            result = policy_fn(messages, second_arg, **kwargs)
        else:
            result = policy_fn(messages, **kwargs)

    if inspect.isawaitable(result):
        return await result
    return result


# ── AsyncRolloutEngine ────────────────────────────────────────────────────────


class AsyncRolloutEngine:
    """Concurrent multi-turn rollout engine using OpenAI-format tool calls.

    Bounded by ``max_concurrency`` via an ``asyncio.Semaphore`` and supports the
    standard RLVR tools: ``read_file``, ``edit_file``, ``apply_patch``,
    ``check_diagnostics``, ``run_public_sim``, and ``submit``.
    """

    def __init__(
        self,
        client: AsyncRlvrClient,
        *,
        max_concurrency: int = 8,
        max_turns: int = 8,
        tools: Sequence[Mapping[str, Any]] | None = None,
        fetch_env_tools: bool = False,
        system_prompt: str | None = None,
    ) -> None:
        self.client = client
        self.max_concurrency = max(1, int(max_concurrency))
        self.max_turns = max(1, int(max_turns))
        self._tools = get_openai_tool_schemas(tools) if tools is not None else None
        self.fetch_env_tools = bool(fetch_env_tools)
        self.system_prompt = system_prompt
        self._loop: asyncio.AbstractEventLoop | None = None
        self._semaphore: asyncio.Semaphore | None = None

    def _get_semaphore(self, override: int | None = None) -> asyncio.Semaphore:
        if override is not None:
            return asyncio.Semaphore(max(1, int(override)))
        loop = asyncio.get_running_loop()
        if self._semaphore is None or self._loop is not loop:
            self._loop = loop
            self._semaphore = asyncio.Semaphore(self.max_concurrency)
        return self._semaphore

    async def get_tools(self, env_id: str) -> list[dict[str, Any]]:
        """Return OpenAI tool schemas for ``env_id``."""
        if self._tools is not None:
            return copy.deepcopy(self._tools)
        if self.fetch_env_tools:
            try:
                remote = await self.client.get_tools(env_id)
                if remote:
                    return get_openai_tool_schemas(remote)
            except RlvrClientError:
                pass
        return get_openai_tool_schemas(DEFAULT_TOOL_SCHEMAS)

    async def run_rollout(
        self,
        env_id: str,
        policy_fn: Callable[..., Any],
        *,
        seed: int = 0,
        max_steps: int | None = None,
        max_turns: int | None = None,
        options: Mapping[str, Any] | None = None,
        prompt: Any = None,
        system_prompt: str | None = None,
        tools: Sequence[Mapping[str, Any]] | None = None,
        _semaphore: asyncio.Semaphore | None = None,
    ) -> dict[str, Any]:
        """Run one multi-turn OpenAI-tool-calling rollout against ``env_id``."""
        sem = _semaphore if _semaphore is not None else self._get_semaphore()
        effective_turns = max(1, int(max_turns if max_turns is not None else self.max_turns))
        effective_max_steps = max(
            1, int(max_steps if max_steps is not None else effective_turns)
        )
        tool_schemas = (
            get_openai_tool_schemas(tools)
            if tools is not None
            else await self.get_tools(env_id)
        )

        async with sem:
            ep = await self.client.create_episode(
                env_id,
                seed=int(seed),
                max_steps=effective_max_steps,
                options=options,
            )
            ep_id = str(ep.get("episode_id") or ep.get("session_id") or ep.get("id") or "")
            if not ep_id:
                raise RlvrClientError(f"Server did not return an episode_id: {ep!r}")

            try:
                obs0 = ep.get("observation", ep.get("obs"))
                info0 = dict(ep["info"]) if isinstance(ep.get("info"), Mapping) else {}
                messages: list[dict[str, Any]] = []
                sys_text = system_prompt if system_prompt is not None else self.system_prompt
                if sys_text:
                    messages.append({"role": "system", "content": sys_text})

                if prompt is not None:
                    if isinstance(prompt, Sequence) and not isinstance(prompt, (str, bytes)):
                        for item in prompt:
                            if isinstance(item, Mapping):
                                messages.append(dict(item))
                            else:
                                messages.append({"role": "user", "content": str(item)})
                    else:
                        messages.append({"role": "user", "content": str(prompt)})
                else:
                    user_text = (
                        obs0.get("prompt")
                        if isinstance(obs0, Mapping) and obs0.get("prompt") is not None
                        else (obs0 if isinstance(obs0, str) else json.dumps(obs0))
                    )
                    messages.append({"role": "user", "content": str(user_text)})

                steps: list[dict[str, Any]] = []
                step_rewards: list[float] = []
                total_reward = 0.0
                last_reward = 0.0
                terminated = False
                truncated = False
                passed = False
                verdict: dict[str, Any] | None = None
                turns = 0

                state: dict[str, Any] = {
                    "episode_id": ep_id,
                    "env_id": env_id,
                    "seed": int(seed),
                    "turn": 0,
                    "observation": obs0,
                    "info": info0,
                    "steps": steps,
                }

                while not (terminated or truncated) and turns < effective_turns:
                    turns += 1
                    state["turn"] = turns
                    raw_resp = await _invoke_policy(policy_fn, messages, tool_schemas, state)
                    assistant_msg = normalize_assistant_message(raw_resp)
                    messages.append(assistant_msg)

                    tool_calls = assistant_msg.get("tool_calls") or []
                    if not tool_calls:
                        # No tool call emitted; end rollout cleanly
                        break

                    for tc in tool_calls:
                        call_id, tool_name, action = parse_openai_tool_call(tc)
                        step_res = await self.client.step(ep_id, action)
                        obs = step_res.get("observation", step_res.get("obs"))
                        reward = float(step_res.get("reward", 0.0) or 0.0)
                        terminated = bool(step_res.get("terminated", step_res.get("done", False)))
                        truncated = bool(step_res.get("truncated", False))
                        info = dict(step_res["info"]) if isinstance(step_res.get("info"), Mapping) else {}

                        if isinstance(step_res.get("verdict"), Mapping):
                            verdict = dict(step_res["verdict"])
                        elif isinstance(info.get("verdict"), Mapping):
                            verdict = dict(info["verdict"])

                        if verdict is not None and "passed" in verdict:
                            passed = bool(verdict["passed"])
                        elif "passed" in info:
                            passed = bool(info["passed"])
                        elif terminated and reward > 0.0:
                            passed = True

                        step_rewards.append(reward)
                        total_reward += reward
                        last_reward = reward
                        step_record = {
                            "step": len(steps),
                            "turn": turns,
                            "tool_call_id": call_id,
                            "tool_name": tool_name,
                            "action": action,
                            "observation": obs,
                            "reward": reward,
                            "terminated": terminated,
                            "truncated": truncated,
                            "info": info,
                        }
                        steps.append(step_record)
                        state["observation"] = obs
                        state["info"] = info

                        obs_content = obs if isinstance(obs, str) else json.dumps(obs)
                        messages.append(
                            {
                                "role": "tool",
                                "tool_call_id": call_id,
                                "name": tool_name,
                                "content": obs_content,
                                "reward": reward,
                            }
                        )
                        if terminated or truncated:
                            break

                return {
                    "episode_id": ep_id,
                    "env_id": env_id,
                    "seed": int(seed),
                    "turns": turns,
                    "reward": float(last_reward),
                    "total_reward": float(total_reward),
                    "step_rewards": step_rewards,
                    "passed": bool(passed),
                    "terminated": bool(terminated),
                    "truncated": bool(truncated),
                    "verdict": verdict,
                    "messages": messages,
                    "steps": steps,
                }
            finally:
                try:
                    await self.client.delete_episode(ep_id)
                except Exception:
                    pass

    async def run_batch(
        self,
        tasks: Sequence[Mapping[str, Any] | str],
        policy_fn: Callable[..., Any],
        *,
        max_concurrency: int | None = None,
        max_turns: int | None = None,
        system_prompt: str | None = None,
        tools: Sequence[Mapping[str, Any]] | None = None,
    ) -> list[dict[str, Any]]:
        """Run ``N`` concurrent multi-turn rollouts bounded by ``max_concurrency``."""
        if not tasks:
            return []
        sem = self._get_semaphore(max_concurrency)
        coros = []
        for task in tasks:
            if isinstance(task, str):
                coros.append(
                    self.run_rollout(
                        task,
                        policy_fn,
                        max_turns=max_turns,
                        system_prompt=system_prompt,
                        tools=tools,
                        _semaphore=sem,
                    )
                )
            else:
                env_id = str(task.get("env_id") or task.get("env_dir") or "")
                coros.append(
                    self.run_rollout(
                        env_id,
                        policy_fn,
                        seed=int(task.get("seed", 0)),
                        max_steps=task.get("max_steps"),
                        max_turns=task.get("max_turns", max_turns),
                        options=task.get("options"),
                        prompt=task.get("prompt"),
                        system_prompt=task.get("system_prompt", system_prompt),
                        tools=task.get("tools", tools),
                        _semaphore=sem,
                    )
                )
        return list(await asyncio.gather(*coros))

    run_rollouts = run_batch
