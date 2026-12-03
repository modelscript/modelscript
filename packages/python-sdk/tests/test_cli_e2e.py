# SPDX-License-Identifier: AGPL-3.0-or-later

"""Live CLI E2E and package verification tests for modelscript_sysml."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tomllib
import unittest

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = PACKAGE_ROOT.parents[1]
AIRFRAME_MODEL = "languages/sysml2/examples/01-uav-airframe-parts/Airframe.sysml"

if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

import modelscript_sysml  # noqa: E402
from modelscript_sysml import OmgRestClient, OmgRestError  # noqa: E402


class TestPackageMetadata(unittest.TestCase):
    def test_package_exports_and_pyproject(self) -> None:
        self.assertEqual(modelscript_sysml.__version__, "0.1.0")
        self.assertTrue(callable(OmgRestClient))
        self.assertTrue(issubclass(OmgRestError, RuntimeError))

        client = OmgRestClient("http://127.0.0.1:3000/api/v1/sysml2/", token="tok")
        self.assertEqual(client.base_url, "http://127.0.0.1:3000/api/v1/sysml2")
        self.assertEqual(
            client._build_url("/projects", {"page[size]": 10}),  # noqa: SLF001
            "http://127.0.0.1:3000/api/v1/sysml2/projects?page%5Bsize%5D=10",
        )

        err = OmgRestError(404, "Not found")
        self.assertEqual(err.status, 404)
        self.assertIn("404", str(err))

        pyproject = tomllib.loads((PACKAGE_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(pyproject["project"]["name"], "modelscript-sysml")
        self.assertEqual(pyproject["project"]["version"], modelscript_sysml.__version__)
        self.assertEqual(pyproject["project"]["dependencies"], [])


class TestLiveSysmlCliE2E(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.npx = shutil.which("npx")
        if cls.npx is None:
            raise unittest.SkipTest("npx is not installed in PATH")
        cls.model_path = REPO_ROOT / AIRFRAME_MODEL
        if not cls.model_path.is_file():
            raise unittest.SkipTest(f"Sample SysML model missing: {cls.model_path}")

    def _run_cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        assert self.npx is not None
        return subprocess.run(
            [self.npx, "tsx", "apps/cli/src/main.ts", *args],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )

    def test_sysml_check_json(self) -> None:
        proc = self._run_cli("sysml", "check", "--format", "json", AIRFRAME_MODEL)
        self.assertEqual(proc.returncode, 0, f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}")
        diagnostics = json.loads(proc.stdout)
        self.assertIsInstance(diagnostics, list)
        errors = [d for d in diagnostics if d.get("severity") == "error"]
        self.assertEqual(errors, [], f"Unexpected SysML check errors: {errors}")

    def test_sysml_render_mermaid_bdd(self) -> None:
        proc = self._run_cli("sysml", "render", AIRFRAME_MODEL, "--format", "mermaid", "--view", "bdd")
        self.assertEqual(proc.returncode, 0, f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}")
        out = proc.stdout.strip()
        self.assertTrue(out.startswith("classDiagram"), f"Expected Mermaid classDiagram, got:\n{out[:200]}")
        for expected_symbol in ("WingAssembly", "Fuselage", "Tailplane", "FixedWingUAV"):
            self.assertIn(expected_symbol, out)

    def test_sysml_render_json_bdd(self) -> None:
        proc = self._run_cli("sysml", "render", AIRFRAME_MODEL, "--format", "json", "--view", "bdd")
        self.assertEqual(proc.returncode, 0, f"stderr:\n{proc.stderr}\nstdout:\n{proc.stdout}")
        payload = json.loads(proc.stdout)
        self.assertIsInstance(payload, dict)
        self.assertEqual(payload.get("diagramType"), "bdd")
        nodes = payload.get("nodes")
        self.assertIsInstance(nodes, list)
        node_names = {
            n.get("properties", {}).get("name")
            for n in nodes
            if isinstance(n, dict)
        }
        for expected_symbol in ("UAVAirframe", "WingAssembly", "Fuselage", "Tailplane", "FixedWingUAV"):
            self.assertIn(expected_symbol, node_names)
        available_views = payload.get("availableViews")
        self.assertIsInstance(available_views, list)
        self.assertTrue(any(isinstance(v, dict) and v.get("id") == "BDD" for v in available_views))


if __name__ == "__main__":
    unittest.main()
