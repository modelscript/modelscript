# SPDX-License-Identifier: AGPL-3.0-or-later

"""Unit tests for modelscript_sysml (OmgRestClient)."""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import threading
from typing import Any
import unittest
import urllib.parse

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from modelscript_sysml import (  # noqa: E402
    OmgRestClient,
    OmgRestError,
)


class _OmgMockState:
    def __init__(self) -> None:
        self.requests: list[tuple[str, str, dict[str, list[str]], Any, dict[str, str]]] = []
        self.projects: dict[str, dict[str, Any]] = {
            "urn:uuid:autonomous-drone-sysml2": {
                "@id": "urn:uuid:autonomous-drone-sysml2",
                "@type": "Project",
                "name": "Autonomous Drone",
                "defaultBranch": "main",
            }
        }
        self.commits: dict[str, list[dict[str, Any]]] = {
            "urn:uuid:autonomous-drone-sysml2": [
                {
                    "@id": "c-1",
                    "@type": "Commit",
                    "description": "Initial commit",
                }
            ]
        }
        self.elements: list[dict[str, Any]] = [
            {"@id": "el-1", "@type": "PartDefinition", "name": "Drone"},
            {"@id": "el-2", "@type": "PartUsage", "name": "battery"},
        ]


def _make_omg_handler(state: _OmgMockState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            pass

        def _send_json(self, status: int, payload: Any) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/ld+json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> Any:
            length = int(self.headers.get("Content-Length", "0"))
            if length == 0:
                return None
            return json.loads(self.rfile.read(length).decode("utf-8"))

        def do_GET(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            headers = {k.lower(): v for k, v in self.headers.items()}
            state.requests.append(("GET", parsed.path, qs, None, headers))

            parts = [urllib.parse.unquote(p) for p in parsed.path.strip("/").split("/") if p]
            if parts == ["api", "v1", "sysml2", "projects"]:
                members = list(state.projects.values())
                self._send_json(200, {"@type": "Collection", "members": members, "totalCount": len(members)})
                return

            if len(parts) == 5 and parts[:4] == ["api", "v1", "sysml2", "projects"]:
                pid = parts[4]
                proj = state.projects.get(pid)
                if not proj:
                    self._send_json(404, {"error": f"Project '{pid}' not found."})
                    return
                self._send_json(200, proj)
                return

            if len(parts) == 6 and parts[5] == "commits":
                pid = parts[4]
                commits = state.commits.get(pid, [])
                self._send_json(200, {"@type": "Collection", "members": commits, "totalCount": len(commits)})
                return

            if len(parts) == 7 and parts[5] == "commits":
                pid, cid = parts[4], parts[6]
                for c in state.commits.get(pid, []):
                    if c["@id"] == cid:
                        self._send_json(200, c)
                        return
                self._send_json(404, {"error": f"Commit '{cid}' not found."})
                return

            if len(parts) == 8 and parts[5] == "commits" and parts[7] == "elements":
                results = list(state.elements)
                if "type" in qs:
                    results = [e for e in results if e["@type"] == qs["type"][0]]
                if "name" in qs:
                    results = [e for e in results if e["name"] == qs["name"][0]]
                self._send_json(200, {"@type": "Collection", "members": results, "totalCount": len(results)})
                return

            if len(parts) == 9 and parts[5] == "commits" and parts[7] == "elements":
                eid = parts[8]
                for el in state.elements:
                    if el["@id"] == eid:
                        self._send_json(200, el)
                        return
                self._send_json(404, {"error": f"Element '{eid}' not found."})
                return

            if len(parts) == 10 and parts[7] == "elements" and parts[9] == "relationships":
                self._send_json(
                    200,
                    {
                        "@type": "Collection",
                        "members": [{"@id": "rel-1", "@type": "FeatureTyping", "source": parts[8]}],
                        "totalCount": 1,
                    },
                )
                return

            self._send_json(404, {"error": f"Unknown GET path: {parsed.path}"})

        def do_POST(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            body = self._read_json()
            headers = {k.lower(): v for k, v in self.headers.items()}
            state.requests.append(("POST", parsed.path, qs, body, headers))

            parts = [urllib.parse.unquote(p) for p in parsed.path.strip("/").split("/") if p]
            if parts == ["api", "v1", "sysml2", "projects"]:
                proj = {
                    "@id": "proj-new",
                    "@type": "Project",
                    "name": body["name"],
                    "description": body.get("description"),
                }
                state.projects["proj-new"] = proj
                self._send_json(201, proj)
                return

            if len(parts) == 6 and parts[5] == "commits":
                pid = parts[4]
                commit = {"@id": "c-2", "@type": "Commit", "description": body["description"]}
                state.commits.setdefault(pid, []).append(commit)
                self._send_json(201, commit)
                return

            if len(parts) == 6 and parts[5] == "ingest":
                commit = {
                    "@id": "c-ingest",
                    "@type": "Commit",
                    "description": body.get("description", "Ingested SysML v2 model"),
                    "sourceLength": len(body["source"]),
                }
                state.commits.setdefault(parts[4], []).append(commit)
                self._send_json(201, commit)
                return

            if len(parts) == 8 and parts[5] == "commits" and parts[7] == "queries":
                target_type = (body or {}).get("where", {}).get("@type")
                matched = [e for e in state.elements if not target_type or e["@type"] == target_type]
                self._send_json(200, {"@type": "Collection", "members": matched, "totalCount": len(matched)})
                return

            self._send_json(404, {"error": f"Unknown POST path: {parsed.path}"})

        def do_DELETE(self) -> None:  # noqa: N802
            parsed = urllib.parse.urlparse(self.path)
            headers = {k.lower(): v for k, v in self.headers.items()}
            state.requests.append(("DELETE", parsed.path, {}, None, headers))
            parts = [urllib.parse.unquote(p) for p in parsed.path.strip("/").split("/") if p]
            if len(parts) == 5 and parts[:4] == ["api", "v1", "sysml2", "projects"]:
                pid = parts[4]
                if pid in state.projects:
                    del state.projects[pid]
                    self.send_response(204)
                    self.end_headers()
                    return
            self._send_json(404, {"error": "Not found"})

    return Handler


class TestOmgRestClient(unittest.TestCase):
    def setUp(self) -> None:
        self.state = _OmgMockState()
        handler_cls = _make_omg_handler(self.state)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        port = self.server.server_address[1]
        self.client = OmgRestClient(
            f"http://127.0.0.1:{port}/api/v1/sysml2",
            token="secret-token",
        )

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def test_projects_commits_elements_queries_and_ingest(self) -> None:
        projects = self.client.list_projects()
        self.assertEqual(len(projects), 1)
        pid = projects[0]["@id"]
        self.assertEqual(pid, "urn:uuid:autonomous-drone-sysml2")

        # Verify bearer token header and URL encoding of URN project ID
        fetched = self.client.get_project(pid)
        self.assertEqual(fetched["name"], "Autonomous Drone")
        self.assertEqual(self.state.requests[-1][4].get("authorization"), "Bearer secret-token")
        self.assertIn("urn%3Auuid%3Aautonomous-drone-sysml2", self.state.requests[-1][1])

        created_proj = self.client.create_project("Orbiter", description="CubeSat")
        self.assertEqual(created_proj["@id"], "proj-new")

        commits = self.client.list_commits(pid)
        self.assertEqual(commits[0]["@id"], "c-1")

        commit = self.client.get_commit(pid, "c-1")
        self.assertEqual(commit["description"], "Initial commit")

        created_commit = self.client.create_commit(pid, "Add payload", elements=[{"@type": "PartUsage"}])
        self.assertEqual(created_commit["@id"], "c-2")

        elements = self.client.list_elements(pid, "c-1", type="PartDefinition", page_size=50, page_after="0")
        self.assertEqual(len(elements), 1)
        self.assertEqual(elements[0]["name"], "Drone")
        last_qs = self.state.requests[-1][2]
        self.assertEqual(last_qs["page[size]"], ["50"])
        self.assertEqual(last_qs["page[after]"], ["0"])

        el = self.client.get_element(pid, "c-1", "el-2")
        self.assertEqual(el["name"], "battery")

        rels = self.client.get_element_relationships(pid, "c-1", "el-2")
        self.assertEqual(rels[0]["@type"], "FeatureTyping")

        queried = self.client.run_query(pid, "c-1", {"where": {"@type": "PartUsage"}})
        self.assertEqual(len(queried), 1)
        self.assertEqual(queried[0]["@id"], "el-2")

        ingested = self.client.ingest_sysml(
            pid,
            "package Drone { part payload; }",
            description="Ingest test",
            uri="file://Drone.sysml",
            branch="main",
        )
        self.assertEqual(ingested["@id"], "c-ingest")

        self.client.delete_project("proj-new")
        with self.assertRaises(OmgRestError) as err_ctx:
            self.client.get_project("proj-new")
        self.assertEqual(err_ctx.exception.status, 404)


if __name__ == "__main__":
    unittest.main()
