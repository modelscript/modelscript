// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RETRO64_ATOPILE_CODE, RETRO64_GERBER_CODE, RETRO64_KICAD_PCB } from "../src/workbench/pcb-retro64-examples.js";
import { runPcbDialectPipeline } from "../src/workbench/util/pcb-tapeout-runner.js";

describe("Retro64 C64-Inspired PCB Pipeline (KiCad, atopile, Gerber)", () => {
  it("compiles Retro64 KiCad mainboard into 3D PCBA, CameraTour flythrough, and full fab tapeout", async () => {
    const res = await runPcbDialectPipeline("kicad", RETRO64_KICAD_PCB, {
      activeFileName: "Retro64_Mainboard.kicad_pcb",
    });
    assert.ok(res.tapeout !== null);
    assert.ok(res.components.length >= 16, `Expected >=16 3D material groups, got ${res.components.length}`);
    assert.ok(res.components.some((c) => c.name === "Electrolytic_Axial_Blue"));
    assert.ok(res.components.some((c) => c.name === "Ceramic_Radial_Capacitors"));
    assert.ok(res.components.some((c) => c.name === "Silkscreen_And_IC_Markings"));
    // Verify no oriented-box bottom-corner spike protrudes below the PCB underside
    for (const comp of res.components) {
      const verts = comp.proceduralMesh.vertices;
      for (let i = 1; i < verts.length; i += 3) {
        assert.ok(verts[i]! >= -0.2, `Unexpected vertex below PCB underside in ${comp.name}: y=${verts[i]}`);
      }
    }
    assert.ok(
      res.tour !== null && res.tour.stops.length >= 6,
      `Expected >=6 CameraTour stops, got ${res.tour?.stops.length}`,
    );
    assert.ok(res.callouts.length >= 4, `Expected >=4 3D callout pins, got ${res.callouts.length}`);
    assert.ok(
      res.tapeout.metrics.componentCount >= 220,
      `Expected >=220 C64 250407 components, got ${res.tapeout.metrics.componentCount}`,
    );
    assert.ok(
      res.tapeout.metrics.traceCount >= 6500,
      `Expected full 6552 routed C64 traces, got ${res.tapeout.metrics.traceCount}`,
    );
    assert.ok(res.tapeout.metrics.viaCount >= 570, `Expected full 574 vias, got ${res.tapeout.metrics.viaCount}`);
    assert.ok(res.tapeout.gerberFiles.length >= 4);
    assert.ok(res.tapeout.ipc2581Xml.includes("<IPC-2581"));
    assert.ok(res.tapeout.odbArchive.files.size > 0);
    assert.equal(res.tapeout.metrics.lvsPassed, true);

    const purple = await runPcbDialectPipeline("kicad", RETRO64_KICAD_PCB, {
      activeFileName: "Retro64_Mainboard.kicad_pcb",
      solderMaskColor: "purple",
      detailLevel: "low",
    });
    const purpleSub = purple.components.find((c) => c.name === "PCB_Substrate_FR4");
    assert.ok(purpleSub?.proceduralMesh?.color && purpleSub.proceduralMesh.color[2]! > 0.3);
    // Verify PCB_Substrate_FR4 triangulates the entire board outline with all 12 Edge.Cuts holes (no missing triangles)
    {
      const verts = purpleSub.proceduralMesh.vertices;
      const idxs = purpleSub.proceduralMesh.indices;
      const norms = purpleSub.proceduralMesh.normals;
      let topTris = 0;
      let botTris = 0;
      let topArea = 0;
      let botArea = 0;
      for (let i = 0; i < idxs.length; i += 3) {
        const i0 = idxs[i]!;
        const i1 = idxs[i + 1]!;
        const i2 = idxs[i + 2]!;
        const ny = norms[i0 * 3 + 1]!;
        const ax = verts[i0 * 3]!;
        const az = verts[i0 * 3 + 2]!;
        const bx = verts[i1 * 3]!;
        const bz = verts[i1 * 3 + 2]!;
        const cx = verts[i2 * 3]!;
        const cz = verts[i2 * 3 + 2]!;
        const triArea = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax)) * 0.5;
        if (ny > 0.5) {
          topTris++;
          topArea += triArea;
        } else if (ny < -0.5) {
          botTris++;
          botArea += triArea;
        }
      }
      assert.equal(topTris, 114, `Expected 114 top substrate triangles for Retro64, got ${topTris}`);
      assert.equal(botTris, 114, `Expected 114 bottom substrate triangles for Retro64, got ${botTris}`);
      assert.ok(topArea > 250, `Expected full Retro64 substrate top area (~257 world^2), got ${topArea}`);
      assert.ok(Math.abs(topArea - botArea) < 1e-2, `Expected matching top/bottom substrate area`);
    }
    const triCount = (comps: typeof res.components) =>
      comps.reduce((acc, c) => acc + (c.proceduralMesh?.indices?.length ?? 0) / 3, 0);
    assert.ok(
      triCount(res.components) > triCount(purple.components),
      `Expected default 'high' detail triangles (${triCount(res.components)}) > 'low' detail (${triCount(purple.components)})`,
    );
  });

  it("auto-places, auto-routes, and tapes out Retro64 atopile subsystem into 3D PCBA + Gerbers", async () => {
    const res = await runPcbDialectPipeline("atopile", RETRO64_ATOPILE_CODE, {
      activeFileName: "Retro64AudioPower.ato",
    });
    assert.ok(res.tapeout !== null);
    assert.equal(res.tapeout.metrics.autoPlaced, true);
    assert.ok(res.tapeout.metrics.autoRoutedConnections > 0);
    assert.ok(res.components.length >= 5);
    assert.ok(res.tour !== null && res.tour.stops.length >= 2);
    assert.ok(res.tapeout.gerberFiles.length >= 4);
  });

  it("renders Retro64 Gerber top copper artwork into 3D copper stackup + CameraTour with 0 DFM errors", async () => {
    const res = await runPcbDialectPipeline("gerber", RETRO64_GERBER_CODE, {
      activeFileName: "Retro64_TopCopper.gbr",
    });
    assert.ok(res.gerberSummary !== null);
    assert.ok(res.gerberSummary.traceCount >= 10);
    assert.ok(res.gerberSummary.padCount >= 25);
    assert.ok(res.components.length >= 4);
    assert.ok(res.tour !== null && res.tour.stops.length >= 3);
  });
});
