// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { detectExchangeFormatFromPath, runEngExchangeAction } from "../src/commands/eng-exchange.js";

describe("CLI msx exchange Subcommand", () => {
  it("detects, solves, converts, and renders OpenSees, Gmsh, and UPF files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-exchange-"));
    try {
      const tclPath = path.join(tmpDir, "truss.tcl");
      fs.writeFileSync(
        tclPath,
        [
          "model BasicBuilder -ndm 2 -ndf 2",
          "node 1 0 0",
          "node 2 4 0",
          "node 3 4 3",
          "fix 1 1 1",
          "fix 2 1 1",
          "uniaxialMaterial Elastic 1 200e9",
          "element truss 1 1 3 0.01 1",
          "element truss 2 2 3 0.01 1",
          "pattern Plain 1 1 { load 3 10000 0 }",
        ].join("\n"),
      );

      assert.equal(detectExchangeFormatFromPath(tclPath, fs.readFileSync(tclPath, "utf8")), "opensees");
      const solved = runEngExchangeAction("solve", tclPath) as {
        format: string;
        result: { elementForces: Array<{ axialForce: number }> };
      };
      assert.equal(solved.format, "opensees");
      assert.ok(Math.abs(solved.result.elementForces[0]!.axialForce - 12500) < 1e-3);

      const svg = runEngExchangeAction("render", tclPath) as string;
      assert.ok(svg.startsWith("<svg "));

      const mshPath = path.join(tmpDir, "tri.msh");
      fs.writeFileSync(
        mshPath,
        "$MeshFormat\n2.2 0 8\n$EndMeshFormat\n$Nodes\n3\n1 0 0 0\n2 1 0 0\n3 0 1 0\n$EndNodes\n$Elements\n1\n1 2 2 1 1 1 2 3\n$EndElements\n",
      );
      const gltf = runEngExchangeAction("convert", mshPath, { to: "gltf" }) as { asset: { version: string } };
      assert.equal(gltf.asset.version, "2.0");

      const upfPath = path.join(tmpDir, "chip.upf");
      fs.writeFileSync(
        upfPath,
        "create_power_domain PD_TOP\ncreate_supply_net VDD -domain PD_TOP\nset_domain_supply_net PD_TOP -primary_power_net VDD\n",
      );
      const upfVal = runEngExchangeAction("validate", upfPath) as { valid: boolean };
      assert.equal(upfVal.valid, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
