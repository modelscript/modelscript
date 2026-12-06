// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import { setUmpRegistryFetchForTests } from "../src/tools/ump-tools.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

describe("Unit Manufacturing Process (UMP) MCP Tools", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;

  it("mfg_search_catalog filters UMPs, materials, tools, and targets", async () => {
    const res = await tools["mfg_search_catalog"]!.handler({
      kind: "ump",
      target: "gcode",
      qualified: true,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as { total: number; packages: Array<{ name: string }> };
    assert.equal(data.total >= 2, true);
    assert.ok(data.packages.some((p) => p.name === "@mfg-process/cnc-3axis-milling"));
  });

  it("mfg_search_catalog queries live Hub registry when apiUrl is provided", async () => {
    const requestedUrls: string[] = [];
    setUmpRegistryFetchForTests(async (url) => {
      requestedUrls.push(url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total: 1,
          packages: [
            {
              name: "@aero-hub/cnc-5axis-ti",
              version: "1.2.0",
              description: "Qualified 5-axis CNC UMP from Hub",
            },
          ],
        }),
      };
    });

    try {
      const res = await tools["mfg_search_catalog"]!.handler({
        apiUrl: "https://hub.modelscript.example/",
        kind: "ump",
        query: "5axis",
        trait: "machining",
        material: "Ti-6Al-4V",
        maxToleranceMm: 0.02,
        target: "gcode",
        qualified: true,
      });
      assert.ok(!res.isError, res.content[0]?.text);
      assert.equal(requestedUrls.length, 1);
      const parsedUrl = new URL(requestedUrls[0]!);
      assert.equal(parsedUrl.origin + parsedUrl.pathname, "https://hub.modelscript.example/api/v1/packages");
      assert.equal(parsedUrl.searchParams.get("mfgKind"), "ump");
      assert.equal(parsedUrl.searchParams.get("q"), "5axis");
      assert.equal(parsedUrl.searchParams.get("trait"), "machining");
      assert.equal(parsedUrl.searchParams.get("material"), "Ti-6Al-4V");
      assert.equal(parsedUrl.searchParams.get("maxToleranceMm"), "0.02");
      assert.equal(parsedUrl.searchParams.get("target"), "gcode");
      assert.equal(parsedUrl.searchParams.get("qualified"), "true");

      const data = JSON.parse(res.content[0]!.text) as {
        source: string;
        total: number;
        packages: Array<{ name: string; version: string }>;
      };
      assert.equal(data.source, "registry");
      assert.equal(data.total, 1);
      assert.equal(data.packages[0]?.name, "@aero-hub/cnc-5axis-ti");
    } finally {
      setUmpRegistryFetchForTests(undefined);
    }
  });

  it("mfg_validate_binding validates compatible and incompatible bindings", async () => {
    const okRes = await tools["mfg_validate_binding"]!.handler({
      ump: "cnc3AxisMilling",
      materials: { workpieceMaterial: "ti6Al4V" },
      tools: { machineTool: "haasVf2Carbide10mm" },
    });
    assert.ok(!okRes.isError);
    const okData = JSON.parse(okRes.content[0]!.text) as { valid: boolean; diagnostics: unknown[] };
    assert.equal(okData.valid, true);
    assert.equal(okData.diagnostics.length, 0);

    const badRes = await tools["mfg_validate_binding"]!.handler({
      ump: "cnc3AxisMilling",
      materials: { workpieceMaterial: "in718" },
      tools: { machineTool: "haasVf2Carbide10mm" },
    });
    assert.ok(!badRes.isError);
    const badData = JSON.parse(badRes.content[0]!.text) as {
      valid: boolean;
      diagnostics: Array<{ code: string }>;
    };
    assert.equal(badData.valid, false);
    assert.ok(badData.diagnostics.some((d) => d.code === "MFG_UNQUALIFIED_MATERIAL"));
  });

  it("mfg_simulate_plan executes reference plan with verification and SSP XML", async () => {
    const res = await tools["mfg_simulate_plan"]!.handler({
      plan: "reference",
      fidelity: "L1-cosim",
      verify: true,
      includeSsdXml: true,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      valid: boolean;
      inSpec: boolean;
      genealogySteps: number;
      verification: { passed: boolean };
      ssdXml: string;
    };
    assert.equal(data.valid, true);
    assert.equal(data.inSpec, true);
    assert.equal(data.genealogySteps, 3);
    assert.equal(data.verification.passed, true);
    assert.ok(data.ssdXml.includes("<ssd:SystemStructureDescription"));
  });

  it("mfg_optimize_and_uq returns Pareto front and Monte Carlo Cpk stats", async () => {
    const res = await tools["mfg_optimize_and_uq"]!.handler({
      mode: "both",
      fidelity: "L0-dae",
      samples: 15,
      seed: 99,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      optimization: { evaluatedCount: number; paretoFrontCount: number };
      uq: { samples: number; yieldRate: number; featureStats: Array<{ cpk: number }> };
    };
    assert.equal(data.optimization.evaluatedCount, 16);
    assert.ok(data.optimization.paretoFrontCount >= 1);
    assert.equal(data.uq.samples, 15);
    assert.ok((data.uq.featureStats[0]?.cpk ?? 0) > 0);
  });

  it("mfg_compile_artifacts emits shop-floor artifacts and calibrated overlay on drift", async () => {
    const res = await tools["mfg_compile_artifacts"]!.handler({
      targets: ["gcode", "plcopen", "ros2", "qif", "aasx"],
      driftScaleFactor: 1.25,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const data = JSON.parse(res.content[0]!.text) as {
      artifacts: Array<{ target: string; filename: string }>;
      calibration: { calibratedDeltas: Array<{ metric: string }>; overlayYaml: string };
    };
    assert.equal(data.artifacts.length, 5);
    assert.ok(data.calibration.calibratedDeltas.some((d) => d.metric === "machinabilityIndex"));
    assert.ok(data.calibration.overlayYaml.includes("@myshop/ti-6al-4v-calibrated"));
  });
});
