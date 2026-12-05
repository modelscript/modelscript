# SPDX-License-Identifier: AGPL-3.0-or-later
"""End-to-end integration tests for `modelscript_rlvr` against real `msx rlvr-serve`."""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from modelscript_rlvr import ModelScriptGymEnv, RlvrClient, batch_verify


REPO_ROOT = Path(__file__).resolve().parents[3]
CLI_ENTRY = REPO_ROOT / "apps" / "cli" / "dist" / "main.js"
NODE_BIN = shutil.which("node") or "node"


@unittest.skipUnless(CLI_ENTRY.exists(), f"CLI dist entry not found at {CLI_ENTRY}")
class TestRealDaemonE2E(unittest.TestCase):
    def _server_cmd(self) -> list[str]:
        return [NODE_BIN, str(CLI_ENTRY), "rlvr-serve"]

    def test_list_envs_and_multiturn_spice_episode(self) -> None:
        with RlvrClient(server_command=self._server_cmd(), startup_timeout=20.0) as client:
            envs = client.list_envs()
            ids = {e["id"] for e in envs}
            self.assertEqual(
                ids,
                {
                    "modelscript/modelica-pid-control@1.0.0",
                    "modelscript/spice-buck-converter@1.0.0",
                    "modelscript/cad-bracket-clearance@1.0.0",
                    "modelscript/powergrid-n1-redispatch@1.0.0",
                    "modelscript/legacy-b2b-migration@1.0.0",
                },
            )

            with ModelScriptGymEnv(
                "modelscript/spice-buck-converter@1.0.0",
                seed=7,
                max_steps=6,
                client=client,
            ) as env:
                obs, info = env.reset(seed=7)
                self.assertIn("buck_design.sp", obs["files"])
                self.assertEqual(info["seed"], 7)

                # For seed=7, vin ~ 11..15, targetVout ~ 3.3..5.0; set clean LC + ~0.35 duty
                edited = (
                    "* Tuned Buck Converter Design\n"
                    ".PARAM DUTY=0.35\n"
                    ".SUBCKT BUCK_FILTER sw out gnd\n"
                    "L1 sw out 220u\n"
                    "C1 out gnd 15u\n"
                    ".ENDS BUCK_FILTER\n"
                )

                obs1, r1, term1, trunc1, _ = env.step(
                    {"type": "edit_file", "path": "buck_design.sp", "content": edited}
                )
                self.assertFalse(term1)
                self.assertFalse(trunc1)
                self.assertEqual(r1, 0.0)

                obs2, r2, term2, _, _ = env.step({"type": "check_diagnostics"})
                self.assertFalse(term2)
                self.assertGreaterEqual(r2, 0.0)
                self.assertTrue(obs2["ok"])

                obs3, r3, term3, _, info3 = env.step({"type": "submit"})
                self.assertTrue(term3)
                self.assertGreater(r3, 0.3)
                self.assertIn("verdict", info3)

                trace = json.loads(env.to_trace_json())
                self.assertEqual(len(trace["steps"]), 3)
                self.assertEqual(trace["terminated"], True)

    def test_batch_verify_modelica_and_cad(self) -> None:
        with RlvrClient(server_command=self._server_cmd(), startup_timeout=20.0) as client:
            # 1. Modelica PID Control: degenerate empty stub vs reasonable PID block
            stub_mo = "block PidController\nend PidController;\n"
            valid_mo = (
                "block PidController\n"
                "  input Real r;\n"
                "  input Real y;\n"
                "  input Real yd;\n"
                "  output Real u;\n"
                "  parameter Real kp = 4.5;\n"
                "  parameter Real ki = 5.5;\n"
                "  parameter Real kd = 1.2;\n"
                "  Real ie(start = 0.0);\n"
                "equation\n"
                "  der(ie) = r - y;\n"
                "  u = kp * (r - y) + ki * ie - kd * yd;\n"
                "end PidController;\n"
            )
            mo_res = batch_verify(
                "modelscript/modelica-pid-control@1.0.0",
                [
                    {"files": {"Controller.mo": stub_mo}, "seed": 1},
                    {"files": {"Controller.mo": valid_mo}, "seed": 1},
                ],
                client=client,
            )
            results = mo_res["results"]
            self.assertEqual(len(results), 2)
            self.assertTrue(results[0]["rewardHacking"])
            self.assertEqual(results[0]["reward"], 0.0)
            self.assertFalse(results[1]["rewardHacking"])
            self.assertGreater(results[1]["reward"], 0.6)

            # 2. CAD Bracket Clearance: colliding (riser_offset = 0) vs compliant (riser_offset = 24)
            colliding_scad = (
                "base_width = 50;\n"
                "wall_thickness = 6;\n"
                "riser_offset = 0;\n"
                "translate([0, 3, 0]) cube([base_width, wall_thickness, 24], center = true);\n"
                "translate([riser_offset, 18, 0]) cube([wall_thickness, 24, 20], center = true);\n"
            )
            compliant_scad = (
                "base_width = 58;\n"
                "wall_thickness = 6;\n"
                "riser_offset = 24;\n"
                "translate([0, 3, 0]) cube([base_width, wall_thickness, 24], center = true);\n"
                "translate([riser_offset, 18, 0]) cube([wall_thickness, 24, 20], center = true);\n"
            )
            cad_res = batch_verify(
                "modelscript/cad-bracket-clearance@1.0.0",
                [
                    {"files": {"bracket.scad": colliding_scad}, "seed": 3},
                    {"files": {"bracket.scad": compliant_scad}, "seed": 3},
                ],
                client=client,
            )
            cad_items = cad_res["results"]
            self.assertEqual(len(cad_items), 2)
            self.assertFalse(cad_items[0]["passed"])
            self.assertTrue(cad_items[1]["passed"])
            self.assertGreater(cad_items[1]["reward"], cad_items[0]["reward"])


if __name__ == "__main__":
    unittest.main()
