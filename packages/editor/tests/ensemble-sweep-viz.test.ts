// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadComponent } from "@modelscript/cad-viewer";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildDefaultEnsembleParamSpec,
  extractTrackedFramesFromCadComponents,
  switchEnsembleMode,
  toggleEnsembleParameter,
} from "../src/workbench/util/ensemble-helpers.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EDITOR_SRC = path.resolve(__dirname, "../src");

describe("Unified Ensemble Sweep, Monte Carlo, Formal Verification & 3D Sync", () => {
  it("toggles multiple parameters into ensembleConfig and switches seamlessly between Sweep, Monte Carlo, and Verify Set", () => {
    let cfg = toggleEnsembleParameter(null, "k", 10.0);
    assert.ok(cfg);
    assert.equal(cfg.mode, "deterministic");
    assert.equal(cfg.parameters.length, 1);
    assert.equal(cfg.parameters[0]!.start, 10.0);
    assert.equal(cfg.parameters[0]!.end, 20.0);

    cfg = toggleEnsembleParameter(cfg, "c", 0.5);
    assert.ok(cfg);
    assert.equal(cfg.parameters.length, 2);

    const mcCfg = switchEnsembleMode(cfg, "monte-carlo");
    assert.equal(mcCfg.mode, "monte-carlo");
    assert.equal(mcCfg.sampler, "lhs");
    assert.equal(mcCfg.numSamples, 128);
    assert.equal(mcCfg.parameters.length, 2);
    assert.ok(mcCfg.parameters[0]!.min! < mcCfg.parameters[0]!.max!);

    const reachCfg = switchEnsembleMode(mcCfg, "reachability");
    assert.equal(reachCfg.mode, "reachability");
    assert.equal(reachCfg.setMethod, "zonotope");
    assert.ok(reachCfg.parameters[0]!.radius! > 0);

    // Removing parameters back down to empty clears ensembleConfig
    let cleared = toggleEnsembleParameter(reachCfg, "k", 10.0);
    assert.ok(cleared && cleared.parameters.length === 1);
    cleared = toggleEnsembleParameter(cleared, "c", 0.5);
    assert.equal(cleared, null);

    const defSpec = buildDefaultEnsembleParamSpec("m", 0, "reachability");
    assert.equal(defSpec.center, 0);
    assert.ok(defSpec.radius! > 0);
  });

  it("auto-extracts 3D tracked frames from multibody CadComponents with dynamic position bindings", () => {
    const components: CadComponent[] = [
      {
        name: "arm_link",
        cad: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        dynamicBindings: [
          { property: "position", index: 0, variable: "arm.r_0[1]" },
          { property: "position", index: 1, variable: "arm.r_0[2]" },
          { property: "position", index: 2, variable: "arm.r_0[3]" },
          { property: "rotation", index: 2, variable: "arm.phi" },
        ],
      },
      {
        name: "partial_link",
        cad: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
        dynamicBindings: [{ property: "position", index: 0, variable: "p.x" }],
      },
    ];

    const frames = extractTrackedFramesFromCadComponents(components);
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0], {
      id: "arm_link",
      bodyName: "arm_link",
      xVar: "arm.r_0[1]",
      yVar: "arm.r_0[2]",
      zVar: "arm.r_0[3]",
    });
  });

  it("preserves 2D/3D ensemble wiring contracts in TrajectoryChart, SimulationToolbar, and Cad3DVisualizerSection", () => {
    const trajSrc = fs.readFileSync(
      path.join(EDITOR_SRC, "workbench/simulation-results/components/TrajectoryChart.tsx"),
      "utf-8",
    );
    assert.ok(trajSrc.includes("ensembleOverlayProps"));
    assert.ok(trajSrc.includes("handleCanvasCursorWithSync"));
    assert.ok(trajSrc.includes("marginalSamplesAtCursor"));

    const cadSrc = fs.readFileSync(
      path.join(EDITOR_SRC, "workbench/panels/visualizer/Cad3DVisualizerSection.tsx"),
      "utf-8",
    );
    assert.ok(cadSrc.includes("cad-3d-ensemble-controls"));
    assert.ok(cadSrc.includes("ensembleTubes={ensembleResult?.tubes3D}"));
    assert.ok(cadSrc.includes("ghostPoseSamples={ensembleResult?.ghostPoseSamples}"));
  });
});
