# SPDX-License-Identifier: AGPL-3.0-or-later
"""
ModelScript Companion JSON-RPC 2.0 Server for Blender.

Run inside Blender (headless or GUI background thread):
  blender --background --python blender_rpc_addon.py -- --host 127.0.0.1 --port 8765

Compatible with `@modelscript/exchange` (`BlenderBridge`) and `@modelscript/mcp` (`bridge_blender_exec`).
"""

from __future__ import annotations

import argparse
import http.server
import json
import os
import sys
import time
import traceback
from typing import Any, Dict

import bpy

_EXPORT_DIR = os.path.realpath(os.environ.get("MODELSCRIPT_EXPORT_DIR") or os.getcwd())


def _resolve_safe_output_path(raw_path: str, allowed_root: str) -> str:
    if not raw_path or "\x00" in raw_path:
        raise ValueError("Invalid output path.")
    root = os.path.realpath(allowed_root)
    candidate = os.path.realpath(os.path.join(root, raw_path) if not os.path.isabs(raw_path) else raw_path)
    if os.path.commonpath([root, candidate]) != root or not (candidate == root or candidate.startswith(root + os.sep)):
        raise ValueError(f"Output path '{raw_path}' escapes allowed export directory '{root}'.")
    return candidate


def _dispatch(method: str, params: Dict[str, Any]) -> Dict[str, Any]:
    if method == "blender.getSceneInfo":
        scene_name = params.get("sceneName")
        scene = bpy.data.scenes.get(scene_name) if scene_name else bpy.context.scene
        if scene is None:
            raise ValueError(f"Scene '{scene_name}' not found.")
        objects = [
            {
                "name": obj.name,
                "type": obj.type,
                "location": [float(obj.location.x), float(obj.location.y), float(obj.location.z)],
            }
            for obj in scene.objects
        ]
        return {
            "sceneName": scene.name,
            "objectCount": len(objects),
            "objects": objects,
            "renderEngine": scene.render.engine,
        }

    if method == "blender.createMeshObject":
        name = str(params["name"])
        verts = [tuple(map(float, v)) for v in params["vertices"]]
        faces = [list(map(int, f)) for f in params["faces"]]
        mesh = bpy.data.meshes.new(name)
        mesh.from_pydata(verts, [], faces)
        mesh.update()

        obj = bpy.data.objects.new(name, mesh)
        if "location" in params and params["location"]:
            obj.location = tuple(map(float, params["location"]))

        col_name = params.get("collection")
        collection = bpy.data.collections.get(col_name) if col_name else bpy.context.scene.collection
        if collection is None:
            collection = bpy.data.collections.new(col_name)
            bpy.context.scene.collection.children.link(collection)
        collection.objects.link(obj)
        return {
            "name": obj.name,
            "vertexCount": len(mesh.vertices),
            "faceCount": len(mesh.polygons),
            "created": True,
        }

    if method == "blender.assignMaterial":
        obj_name = str(params["objectName"])
        mat_spec = dict(params["material"])
        obj = bpy.data.objects.get(obj_name)
        if obj is None:
            raise ValueError(f"Object '{obj_name}' not found.")

        mat_name = str(mat_spec["name"])
        mat = bpy.data.materials.get(mat_name) or bpy.data.materials.new(name=mat_name)
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF") if mat.node_tree else None
        if bsdf is not None:
            if "baseColor" in mat_spec and mat_spec["baseColor"] is not None:
                bsdf.inputs["Base Color"].default_value = tuple(map(float, mat_spec["baseColor"]))
            if "metallic" in mat_spec and mat_spec["metallic"] is not None:
                bsdf.inputs["Metallic"].default_value = float(mat_spec["metallic"])
            if "roughness" in mat_spec and mat_spec["roughness"] is not None:
                bsdf.inputs["Roughness"].default_value = float(mat_spec["roughness"])

        if obj.data.materials:
            obj.data.materials[0] = mat
        else:
            obj.data.materials.append(mat)
        return {"objectName": obj.name, "materialName": mat.name, "assigned": True}

    if method == "blender.renderViewport":
        scene = bpy.context.scene
        output_path = _resolve_safe_output_path(str(params["outputPath"]), _EXPORT_DIR)
        if params.get("engine"):
            scene.render.engine = str(params["engine"])
        if params.get("width"):
            scene.render.resolution_x = int(params["width"])
        if params.get("height"):
            scene.render.resolution_y = int(params["height"])
        if params.get("samples") and hasattr(scene, "cycles"):
            scene.cycles.samples = int(params["samples"])
        if params.get("camera"):
            cam = bpy.data.objects.get(str(params["camera"]))
            if cam is not None:
                scene.camera = cam

        scene.render.filepath = output_path
        t0 = time.monotonic()
        bpy.ops.render.render(write_still=True)
        elapsed_ms = round((time.monotonic() - t0) * 1000.0, 2)
        return {
            "outputPath": output_path,
            "engine": scene.render.engine,
            "width": int(scene.render.resolution_x),
            "height": int(scene.render.resolution_y),
            "durationMs": elapsed_ms,
        }

    if method == "blender.evalPython":
        raise PermissionError(
            "Arbitrary Python execution over RPC is disabled for security. "
            "Use the structured RPC methods (getSceneInfo, createMeshObject, assignMaterial, renderViewport) instead."
        )

    raise KeyError(f"Method '{method}' not found.")


class _RpcHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8")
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

        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: Any) -> None:
        return


def main() -> None:
    global _EXPORT_DIR
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(description="ModelScript Blender JSON-RPC 2.0 Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--export-dir", default=os.environ.get("MODELSCRIPT_EXPORT_DIR") or os.getcwd())
    args = parser.parse_args(argv)
    _EXPORT_DIR = os.path.realpath(args.export_dir)

    server = http.server.ThreadingHTTPServer((args.host, args.port), _RpcHandler)
    print(f"[ModelScript Blender RPC] Listening on http://{args.host}:{args.port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
