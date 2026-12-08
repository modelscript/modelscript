# SPDX-License-Identifier: AGPL-3.0-or-later
"""
ModelScript Companion JSON-RPC 2.0 Server for FreeCAD.

Run in headless HTTP mode or stdio JSON-RPC mode with FreeCAD's Python interpreter:
  freecadcmd freecad_rpc_server.py --mode http --host 127.0.0.1 --port 8766
  freecadcmd freecad_rpc_server.py --mode stdio

Compatible with `@modelscript/exchange` (`FreeCadBridge`) and `@modelscript/mcp` (`bridge_freecad_exec`).
"""

from __future__ import annotations

import argparse
import http.server
import json
import os
import sys
import traceback
from typing import Any, Dict

import FreeCAD
import Part

_EXPORT_DIR = os.path.realpath(os.environ.get("MODELSCRIPT_EXPORT_DIR") or os.getcwd())


def _resolve_safe_output_path(raw_path: str, allowed_root: str) -> str:
    if not raw_path or "\x00" in raw_path:
        raise ValueError("Invalid output path.")
    root = os.path.realpath(allowed_root)
    candidate = os.path.normpath(os.path.join(root, raw_path))
    if not candidate.startswith(root + os.sep):
        raise ValueError(f"Output path '{raw_path}' escapes allowed export directory '{root}'.")
    resolved = os.path.realpath(candidate)
    if not resolved.startswith(root + os.sep):
        raise ValueError(f"Output path '{raw_path}' escapes allowed export directory '{root}'.")
    return resolved


def _get_doc(name: str) -> Any:
    doc = FreeCAD.getDocument(name)
    if doc is None:
        raise ValueError(f"FreeCAD document '{name}' is not open.")
    return doc


def _dispatch(method: str, params: Dict[str, Any]) -> Dict[str, Any]:
    if method == "freecad.createDocument":
        name = str(params["name"])
        doc = FreeCAD.newDocument(name)
        if params.get("label"):
            doc.Label = str(params["label"])
        return {"document": doc.Name, "label": doc.Label, "created": True}

    if method == "freecad.addFeature":
        doc = _get_doc(str(params["document"]))
        feat_type = str(params["type"])
        feat_name = str(params["name"])
        obj = doc.addObject(feat_type, feat_name)
        for key, val in dict(params.get("properties") or {}).items():
            setattr(obj, key, val)
        doc.recompute()
        return {"document": doc.Name, "name": obj.Name, "type": obj.TypeId, "recomputed": True}

    if method == "freecad.setParameter":
        doc = _get_doc(str(params["document"]))
        obj_name = str(params["object"])
        obj = doc.getObject(obj_name)
        if obj is None:
            raise ValueError(f"Object '{obj_name}' not found in '{doc.Name}'.")
        param = str(params["parameter"])
        val = params["value"]
        setattr(obj, param, val)
        doc.recompute()
        return {
            "document": doc.Name,
            "object": obj.Name,
            "parameter": param,
            "value": val,
            "recomputed": True,
        }

    if method == "freecad.exportStep":
        doc = _get_doc(str(params["document"]))
        out_path = _resolve_safe_output_path(str(params["outputPath"]), _EXPORT_DIR)
        req_objs = params.get("objects")
        if req_objs:
            objs = [doc.getObject(str(n)) for n in req_objs if doc.getObject(str(n)) is not None]
        else:
            objs = [o for o in doc.Objects if hasattr(o, "Shape")]
        Part.export(objs, out_path)
        size = os.path.getsize(out_path) if os.path.exists(out_path) else 0
        return {
            "document": doc.Name,
            "outputPath": out_path,
            "format": "STEP",
            "bytesWritten": size,
            "objectCount": len(objs),
        }

    if method == "freecad.evalPython":
        raise PermissionError(
            "Arbitrary Python execution over RPC is disabled for security. "
            "Use the structured RPC methods (createDocument, addFeature, setParameter, exportStep) instead."
        )

    raise KeyError(f"Method '{method}' not found.")


def _handle_json_line(raw: str) -> str:
    req_id = None
    try:
        req = json.loads(raw)
        req_id = req.get("id")
        result = _dispatch(str(req["method"]), dict(req.get("params") or {}))
        payload = {"jsonrpc": "2.0", "id": req_id, "result": result}
    except KeyError as exc:
        payload = {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": str(exc)}}
    except Exception as exc:
        payload = {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32603, "message": str(exc), "data": traceback.format_exc()},
        }
    return json.dumps(payload)


class _RpcHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8")
        body = _handle_json_line(raw).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: Any) -> None:
        return


def main() -> None:
    global _EXPORT_DIR
    parser = argparse.ArgumentParser(description="ModelScript FreeCAD JSON-RPC 2.0 Server")
    parser.add_argument("--mode", choices=["http", "stdio"], default="http")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    parser.add_argument("--export-dir", default=os.environ.get("MODELSCRIPT_EXPORT_DIR") or os.getcwd())
    args = parser.parse_args()
    _EXPORT_DIR = os.path.realpath(args.export_dir)

    if args.mode == "stdio":
        for line in sys.stdin:
            stripped = line.strip()
            if not stripped:
                continue
            print(_handle_json_line(stripped), flush=True)
        return

    server = http.server.ThreadingHTTPServer((args.host, args.port), _RpcHandler)
    print(f"[ModelScript FreeCAD RPC] Listening on http://{args.host}:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
