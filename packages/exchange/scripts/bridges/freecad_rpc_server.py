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
import contextlib
import http.server
import io
import json
import os
import sys
import traceback
from typing import Any, Dict

import FreeCAD
import Part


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
        out_path = str(params["outputPath"])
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
        code = str(params["code"])
        stdout_buf = io.StringIO()
        stderr_buf = io.StringIO()
        ns: Dict[str, Any] = {
            "FreeCAD": FreeCAD,
            "Part": Part,
            "doc": FreeCAD.getDocument(str(params["docName"])) if params.get("docName") else FreeCAD.ActiveDocument,
            "result": None,
        }
        with contextlib.redirect_stdout(stdout_buf), contextlib.redirect_stderr(stderr_buf):
            exec(compile(code, "<modelscript-freecad-rpc>", "exec"), ns)
        return {
            "stdout": stdout_buf.getvalue(),
            "stderr": stderr_buf.getvalue(),
            "returnValue": ns.get("result"),
        }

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
    parser = argparse.ArgumentParser(description="ModelScript FreeCAD JSON-RPC 2.0 Server")
    parser.add_argument("--mode", choices=["http", "stdio"], default="http")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8766)
    args = parser.parse_args()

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
