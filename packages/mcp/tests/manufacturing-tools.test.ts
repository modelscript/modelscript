// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CarbonFetchLike, PrinterTransport } from "@modelscript/exchange";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import {
  registerManufacturingTools,
  setCarbonFetchForTests,
  setPrinterTransportFactoryForTests,
  setSlicerRunnerForTests,
} from "../src/tools/manufacturing-tools.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

const SAMPLE_SIMREADY_USDA = `#usda 1.0
(
    defaultPrim = "ArmBracket"
    metersPerUnit = 1.0
    upAxis = "Z"
)

def Xform "ArmBracket" (
    kind = "component"
    prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
)
{
    float physics:mass = 0.45
    def Mesh "geometry" (
        prepend apiSchemas = ["PhysicsCollisionAPI"]
    )
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(0, 0, 0), (1, 0, 0), (0, 1, 0)]
        uniform token subdivisionScheme = "none"
    }
}
`;

describe("Manufacturing & SimReady USD MCP Tools Suite", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;
  if (!tools["mfg_slice_model"]) {
    registerManufacturingTools(server, ctx);
  }

  it("mfg_slice_model slices workspace model via mocked SlicerCommandRunner and rejects path traversal", async () => {
    setSlicerRunnerForTests(async (cmd, args) => ({
      exitCode: 0,
      stdout: `Executed ${cmd} ${args.join(" ")}`,
      stderr: "",
    }));

    try {
      const res = await tools["mfg_slice_model"]!.handler({
        inputPath: "packages/mcp/tests/fixtures/bracket.stl",
        outputPath: "packages/mcp/tests/fixtures/bracket.gcode",
        slicer: "orcaslicer",
        layerHeightMm: 0.2,
        infillDensity: 20,
        supports: "tree",
        gcodeText: "; total layer number: 80\n; filament used [g] = 18.2\n; total estimated time: 45m 0s\n",
      });

      assert.ok(!res.isError, res.content[0]?.text);
      const data = JSON.parse(res.content[0]!.text);
      assert.strictEqual(data.slicer, "orcaslicer");
      assert.strictEqual(data.estimate.layerCount, 80);
      assert.strictEqual(data.estimate.filamentMassGrams, 18.2);
      assert.strictEqual(data.estimate.estimatedTimeSeconds, 2700);

      // Path traversal outside workspace must fail
      const badRes = await tools["mfg_slice_model"]!.handler({
        inputPath: "../../../../etc/passwd",
        outputPath: "out.gcode",
      });
      assert.strictEqual(badRes.isError, true);
      assert.ok(badRes.content[0]!.text.includes("Access denied"));
    } finally {
      setSlicerRunnerForTests(undefined);
    }
  });

  it("mfg_printer_status and mfg_printer_control enforce dryRun defaults for start/cancel/set_temps", async () => {
    const executedActions: string[] = [];
    const mockTransport: PrinterTransport = {
      async request(action) {
        executedActions.push(action);
        if (action === "mqtt.pushall") {
          return {
            print: {
              gcode_state: "IDLE",
              mc_percent: 0,
              nozzle_temper: 25.0,
              nozzle_target_temper: 0,
              bed_temper: 24.5,
              bed_target_temper: 0,
            },
          };
        }
        if (action === "mqtt.ams_status") {
          return { print: { ams: { tray_now: "1", ams: [] } } };
        }
        return { ok: true };
      },
      async upload(filename) {
        executedActions.push(`upload:${filename}`);
        return { remotePath: `/cache/${filename}` };
      },
      close() {},
    };

    setPrinterTransportFactoryForTests(() => mockTransport);

    try {
      const statusRes = await tools["mfg_printer_status"]!.handler({
        backend: "bambu",
        host: "192.168.1.88",
        serialNumber: "SN123",
      });
      assert.ok(!statusRes.isError, statusRes.content[0]?.text);
      const statusData = JSON.parse(statusRes.content[0]!.text);
      assert.strictEqual(statusData.status.state, "idle");
      assert.strictEqual(statusData.ams.activeTrayId, "1");

      executedActions.length = 0;

      // start, cancel, set_temps default dryRun: true -> zero transport mutations
      for (const payload of [
        { backend: "bambu", host: "192.168.1.88", action: "start", filename: "part.gcode.3mf" },
        { backend: "bambu", host: "192.168.1.88", action: "cancel" },
        { backend: "bambu", host: "192.168.1.88", action: "set_temps", nozzleC: 220, bedC: 60 },
      ]) {
        const dryRes = await tools["mfg_printer_control"]!.handler(payload);
        assert.ok(!dryRes.isError, dryRes.content[0]?.text);
        const dryData = JSON.parse(dryRes.content[0]!.text);
        assert.strictEqual(dryData.dryRun, true);
        assert.strictEqual(dryData.executed, false);
      }
      assert.strictEqual(executedActions.length, 0);

      // Armed dryRun: false executes upload + start + set_temps
      const uploadRes = await tools["mfg_printer_control"]!.handler({
        backend: "bambu",
        host: "192.168.1.88",
        action: "upload",
        filename: "part.gcode.3mf",
        gcodeContent: "G28\n",
        dryRun: false,
      });
      assert.ok(!uploadRes.isError, uploadRes.content[0]?.text);
      assert.strictEqual(JSON.parse(uploadRes.content[0]!.text).executed, true);

      const startRes = await tools["mfg_printer_control"]!.handler({
        backend: "bambu",
        host: "192.168.1.88",
        action: "start",
        filename: "part.gcode.3mf",
        dryRun: false,
      });
      assert.ok(!startRes.isError, startRes.content[0]?.text);
      assert.strictEqual(JSON.parse(startRes.content[0]!.text).executed, true);
      assert.deepStrictEqual(executedActions, ["upload:part.gcode.3mf", "mqtt.print.project_file"]);
    } finally {
      setPrinterTransportFactoryForTests(undefined);
    }
  });

  it("mfg_carbon_sync_bom and mfg_carbon_create_job invoke CarbonErpConnector over injectable fetch", async () => {
    const mockFetch: CarbonFetchLike = async (url) => {
      if (url.endsWith("/engineering/boms/sync")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ synced: true }),
          text: async () => "",
        };
      }
      if (url.endsWith("/production/jobs")) {
        return {
          ok: true,
          status: 201,
          json: async () => ({ job: { id: "job_99", jobNumber: "WO-099", status: "released" } }),
          text: async () => "",
        };
      }
      return { ok: false, status: 404, json: async () => ({}), text: async () => "Not Found" };
    };

    setCarbonFetchForTests(mockFetch);

    try {
      const bomRes = await tools["mfg_carbon_sync_bom"]!.handler({
        baseUrl: "https://carbon.local",
        apiKey: "test-key",
        rootPartNumber: "ASM-01",
        revision: "A",
        items: [
          {
            partNumber: "PRT-01",
            quantity: 2,
            makeOrBuy: "make",
          },
        ],
      });
      assert.ok(!bomRes.isError, bomRes.content[0]?.text);
      const bomData = JSON.parse(bomRes.content[0]!.text);
      assert.strictEqual(bomData.partsSynced, 2);
      assert.strictEqual(bomData.bomRowsSynced, 1);

      const jobRes = await tools["mfg_carbon_create_job"]!.handler({
        baseUrl: "https://carbon.local",
        apiKey: "test-key",
        partNumber: "PRT-01",
        revision: "A",
        quantity: 4,
        dueDate: "2026-12-20",
        routingSteps: [{ sequence: 10, operationName: "Print", workCenter: "PRINTER-1", processType: "3d_print" }],
      });
      assert.ok(!jobRes.isError, jobRes.content[0]?.text);
      const jobData = JSON.parse(jobRes.content[0]!.text);
      assert.strictEqual(jobData.jobNumber, "WO-099");
      assert.strictEqual(jobData.routingStepCount, 1);
    } finally {
      setCarbonFetchForTests(undefined);
    }
  });

  it("usd_validate_simready validates SimReady OpenUSD scenes", async () => {
    const tool = tools["usd_validate_simready"];
    assert.ok(tool);
    const res = await tool.handler({ source: SAMPLE_SIMREADY_USDA });
    assert.ok(!res.isError, res.content[0]?.text);
    const report = JSON.parse(res.content[0]!.text);
    assert.strictEqual(typeof report, "object");
  });
});
