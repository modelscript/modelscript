// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadComponent } from "@modelscript/cad-viewer";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildDefaultEnsembleParamSpec,
  computePrimaryActionLabel,
  estimateEnsembleRunCount,
  extractTrackedFramesFromCadComponents,
  selectVisibleEnsembleTubes,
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
    assert.ok(cadSrc.includes("ensembleTubes={visibleEnsembleTubes}"));
    assert.ok(cadSrc.includes("3D Tracked Body"));
    assert.ok(cadSrc.includes("ghostPoseSamples={ghostPoseSamples ?? ensembleResult?.ghostPoseSamples}"));

    const mockTubes = [
      {
        frameId: "base",
        bodyName: "base",
        mode: "ellipsoid-tube" as const,
        times: [0, 1],
        centers: [0, 0, 0, 1, 0, 0],
        radii: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
      },
      {
        frameId: "elbow",
        bodyName: "elbow",
        mode: "ellipsoid-tube" as const,
        times: [0, 1],
        centers: [0, 0, 0, 1, 0, 0],
        radii: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
      },
      {
        frameId: "tip",
        bodyName: "tip",
        mode: "ellipsoid-tube" as const,
        times: [0, 1],
        centers: [0, 0, 0, 1, 0, 0],
        radii: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1],
      },
    ];
    assert.equal(selectVisibleEnsembleTubes(mockTubes, "auto", null)?.[0]?.frameId, "tip");
    assert.equal(selectVisibleEnsembleTubes(mockTubes, "auto", "elbow")?.[0]?.frameId, "elbow");
    assert.equal(selectVisibleEnsembleTubes(mockTubes, "all", null)?.length, 3);
    assert.equal(selectVisibleEnsembleTubes(mockTubes, "base", null)?.[0]?.frameId, "base");
  });

  it("estimates ensemble run counts and computes mode-aware primary CTA button labels", () => {
    assert.equal(estimateEnsembleRunCount(null, null), 1);
    assert.equal(estimateEnsembleRunCount(null, { steps: 9 }), 9);
    assert.equal(
      estimateEnsembleRunCount({
        mode: "deterministic",
        preferGpu: true,
        parameters: [{ name: "L1", start: 0.4, end: 0.7, steps: 5 }],
      }),
      5,
    );
    assert.equal(
      estimateEnsembleRunCount({
        mode: "deterministic",
        preferGpu: true,
        numSamples: 64,
        parameters: [
          { name: "L1", start: 0.4, end: 0.7, steps: 4 },
          { name: "L2", start: 0.3, end: 0.6, steps: 5 },
        ],
      }),
      20,
    );
    assert.equal(
      estimateEnsembleRunCount({
        mode: "monte-carlo",
        numSamples: 128,
        parameters: [{ name: "L1", min: 0.4, max: 0.7 }],
      }),
      128,
    );
    assert.equal(
      estimateEnsembleRunCount({
        mode: "reachability",
        parameters: [
          { name: "L1", center: 0.55, radius: 0.1 },
          { name: "L2", center: 0.45, radius: 0.05 },
        ],
      }),
      5,
    );

    assert.equal(computePrimaryActionLabel(null, null, false, false), "Simulate");
    assert.equal(computePrimaryActionLabel(null, null, true, false), "Simulating…");
    assert.equal(computePrimaryActionLabel(null, null, false, true), "Optimize");
    assert.equal(computePrimaryActionLabel(null, { steps: 7 }, false, false), "Run Sweep (7)");
    assert.equal(
      computePrimaryActionLabel(
        { mode: "deterministic", parameters: [{ name: "L1", start: 0.4, end: 0.7, steps: 6 }] },
        null,
        false,
        false,
      ),
      "Run Sweep (6)",
    );
    assert.equal(
      computePrimaryActionLabel(
        { mode: "monte-carlo", numSamples: 256, parameters: [{ name: "L1", min: 0.4, max: 0.7 }] },
        null,
        false,
        false,
      ),
      "Run Monte Carlo (256)",
    );
    assert.equal(
      computePrimaryActionLabel(
        { mode: "reachability", parameters: [{ name: "L1", center: 0.55, radius: 0.1 }] },
        null,
        false,
        false,
      ),
      "Verify Set",
    );
    assert.equal(
      computePrimaryActionLabel(
        { mode: "reachability", parameters: [{ name: "L1", center: 0.55, radius: 0.1 }] },
        null,
        true,
        false,
      ),
      "Verifying…",
    );
  });

  it("gates Live Sim behind fail-closed live_sim flag and wires dynamic primary CTA in sidebar", () => {
    const hostSrc = fs.readFileSync(path.join(EDITOR_SRC, "host.tsx"), "utf-8");
    assert.ok(hostSrc.includes('"live_sim"'), "host.tsx must register live_sim in FAIL_CLOSED_EXPERIMENTAL_FLAGS");

    const paramsSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/SimulationParameters.tsx"), "utf-8");
    assert.ok(
      paramsSrc.includes('useEditorFeatureFlag("live_sim")'),
      'SimulationParameters must gate Live Sim toggle behind useEditorFeatureFlag("live_sim")',
    );
    assert.ok(
      paramsSrc.includes("ensemble-mode-switcher") && paramsSrc.includes("Add parameter"),
      "SimulationParameters must expose narrow-friendly 4-way mode switcher and multi-parameter adder",
    );

    const sidebarSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/panels/EditorLeftSidebar.tsx"), "utf-8");
    assert.ok(
      sidebarSrc.includes("computePrimaryActionLabel("),
      "EditorLeftSidebar must render computePrimaryActionLabel(...) for primary CTA",
    );

    const toolbarSrc = fs.readFileSync(
      path.join(EDITOR_SRC, "workbench/simulation-results/components/SimulationToolbar.tsx"),
      "utf-8",
    );
    assert.ok(
      toolbarSrc.includes("reachability-verdict-badge") &&
        toolbarSrc.includes("Certified Zonotope") &&
        toolbarSrc.includes("Certified Filippov") &&
        toolbarSrc.includes("Inconclusive") &&
        toolbarSrc.includes("Violated"),
      "SimulationToolbar must display honest formal verification status pills in reachability mode",
    );
  });
});
