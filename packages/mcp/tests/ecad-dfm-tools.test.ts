// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseMcpProfiles } from "../src/profiles.js";
import { upsertEcadBoardSession } from "../src/resources.js";
import { registerTools } from "../src/tools.js";
import { registerEcadDfmTools } from "../src/tools/ecad-dfm-tools.js";
import type { ServerContext } from "../src/types.js";

interface ToolResponse {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

type ToolHandler = (args: unknown) => Promise<ToolResponse>;

function createMockMcpServer(): {
  server: McpServer;
  tools: Map<string, { description: string; schema: unknown; handler: ToolHandler }>;
} {
  const tools = new Map<string, { description: string; schema: unknown; handler: ToolHandler }>();
  const server = {
    tool(name: string, description: string, schema: unknown, handler: ToolHandler) {
      tools.set(name, { description, schema, handler });
      return { name };
    },
  } as unknown as McpServer;
  return { server, tools };
}

function parseToolJson<T>(res: ToolResponse, toolName: string): T {
  assert.ok(!res.isError, `${toolName} returned an error: ${res.content[0]?.text ?? "(empty)"}`);
  const text = res.content[0]?.text;
  assert.ok(text, `${toolName} returned empty text content`);
  return JSON.parse(text) as T;
}

const EXPECTED_DFM_TOOLS = [
  "ecad_fab_dfm_audit",
  "ecad_dfm_auto_repair",
  "ecad_cam_roundtrip_verify",
  "ecad_dfsc_optimize_bom",
  "ecad_first_spin_tapeout_gate",
  "ecad_fab_release_bundle",
  "ecad_dfm_benchmark",
] as const;

const CLEAN_KICAD_PCB = `(kicad_pcb
  (version 20240108)
  (generator "modelscript")
  (general (thickness 1.6))
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (gr_line (start 0 0) (end 40 0) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 40 0) (end 40 30) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 40 30) (end 0 30) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 0 30) (end 0 0) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (footprint "Resistor_SMD:R_0805_2012Metric" (layer "F.Cu") (at 15 15 0)
    (property "Reference" "R1")
    (property "Value" "10k")
    (property "MPN" "RC0805FR-0710KL")
    (pad "1" smd roundrect (at -0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0805_2012Metric" (layer "F.Cu") (at 25 15 0)
    (property "Reference" "R2")
    (property "Value" "10k")
    (property "MPN" "RC0805FR-0710KL")
    (pad "1" smd roundrect (at -0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 2 "GND"))
  )
  (segment (start 14.05 15) (end 14.05 11) (width 0.3) (layer "F.Cu") (net 1))
  (segment (start 14.05 11) (end 24.05 11) (width 0.3) (layer "F.Cu") (net 1))
  (segment (start 24.05 11) (end 24.05 15) (width 0.3) (layer "F.Cu") (net 1))
  (segment (start 15.95 15) (end 15.95 20) (width 0.3) (layer "F.Cu") (net 2))
  (segment (start 15.95 20) (end 25.95 20) (width 0.3) (layer "F.Cu") (net 2))
  (segment (start 25.95 20) (end 25.95 15) (width 0.3) (layer "F.Cu") (net 2))
)`;

const DEFECTIVE_KICAD_PCB = `(kicad_pcb
  (version 20240108)
  (generator "modelscript")
  (general (thickness 1.6))
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (gr_line (start 0 0) (end 40 0) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 40 0) (end 40 40) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 40 40) (end 0 40) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 0 40) (end 0 0) (stroke (width 0.15) (type solid)) (layer "Edge.Cuts"))
  (footprint "Capacitor_SMD:C_0805_2012Metric" (layer "F.Cu") (at 0.5 20 0)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0805_2012Metric" (layer "F.Cu") (at 20 20 0)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd roundrect (at -0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.95 0) (size 1.0 1.3) (layers "F.Cu" "F.Paste" "F.Mask") (net 2 "GND"))
  )
  (segment (start 1.45 20) (end 19.05 20) (width 0.08) (layer "F.Cu") (net 1))
  (via (at 25 25) (size 0.3) (drill 0.15) (layers "F.Cu" "B.Cu") (net 2))
)`;

describe("ECAD DFM & First-Spin-Right Tapeout MCP Tools", () => {
  it("registers all 5 tools under ecad profile and excludes them under fluids profile", () => {
    const ecadMock = createMockMcpServer();
    registerTools(ecadMock.server, { current: null }, parseMcpProfiles("ecad"));
    for (const name of EXPECTED_DFM_TOOLS) {
      assert.ok(ecadMock.tools.has(name), `Expected '${name}' under ecad profile`);
    }

    const fluidsMock = createMockMcpServer();
    registerTools(fluidsMock.server, { current: null }, parseMcpProfiles("fluids"));
    for (const name of EXPECTED_DFM_TOOLS) {
      assert.ok(!fluidsMock.tools.has(name), `Did not expect '${name}' under fluids profile`);
    }
  });

  it("runs all 5 DFM/CAM/DFSC/Tapeout tools end-to-end with raw kicadPcb and boardId session handoff", async () => {
    const ctx: ServerContext = { current: null };
    const { server, tools } = createMockMcpServer();
    registerEcadDfmTools(server, ctx);

    const session = upsertEcadBoardSession(ctx, {
      id: "demo-board",
      name: "DemoBoard",
      kicadPcb: DEFECTIVE_KICAD_PCB,
    });
    assert.equal(session.id, "demo-board");

    // 1. ecad_fab_dfm_audit via boardId
    const auditRes = await tools.get("ecad_fab_dfm_audit")!.handler({
      boardId: "demo-board",
      fabProfileId: "jlcpcb-standard-2l",
    });
    const auditPayload = parseToolJson<{
      boardId: string;
      report: { passed: boolean; errorCount: number; findings: unknown[] };
    }>(auditRes, "ecad_fab_dfm_audit");
    assert.equal(auditPayload.boardId, "demo-board");
    assert.equal(auditPayload.report.passed, false);
    assert.ok(auditPayload.report.errorCount > 0);
    assert.ok(ctx.ecadBoards?.get("demo-board")?.drcSummary);

    // 2. ecad_dfm_auto_repair via boardId updates session kicadPcb
    const repairRes = await tools.get("ecad_dfm_auto_repair")!.handler({
      boardId: "demo-board",
      fabProfileId: "jlcpcb-standard-2l",
      renderViolationSnapshots: true,
    });
    const repairPayload = parseToolJson<{
      boardId: string;
      converged: boolean;
      appliedActions: string[];
      initialAudit: { errorCount: number };
      finalAudit: { errorCount: number };
      repairedSource: string;
    }>(repairRes, "ecad_dfm_auto_repair");
    assert.equal(repairPayload.boardId, "demo-board");
    assert.ok(repairPayload.finalAudit.errorCount < repairPayload.initialAudit.errorCount);
    assert.ok(repairPayload.appliedActions.length > 0);
    assert.equal(ctx.ecadBoards?.get("demo-board")?.kicadPcb, repairPayload.repairedSource);

    // 3. ecad_cam_roundtrip_verify on clean board
    const camRes = await tools.get("ecad_cam_roundtrip_verify")!.handler({
      kicadPcb: CLEAN_KICAD_PCB,
      boardName: "CleanTestBoard",
    });
    const camPayload = parseToolJson<{
      report: { passed: boolean; odb: { lvsPassed?: boolean }; ipc2581: { lvsPassed?: boolean } };
    }>(camRes, "ecad_cam_roundtrip_verify");
    assert.equal(camPayload.report.passed, true);
    assert.equal(camPayload.report.odb.lvsPassed, true);
    assert.equal(camPayload.report.ipc2581.lvsPassed, true);

    // 4. ecad_dfsc_optimize_bom via boardId updates session bomSummary
    const dfscRes = await tools.get("ecad_dfsc_optimize_bom")!.handler({
      boardId: "demo-board",
      boardQuantity: 10,
      quantityBreaks: [10, 100],
    });
    const dfscPayload = parseToolJson<{
      boardId: string;
      report: { dfscScore: number; boardQuantity: number; baselineCostByQty: unknown[] };
    }>(dfscRes, "ecad_dfsc_optimize_bom");
    assert.equal(dfscPayload.boardId, "demo-board");
    assert.equal(dfscPayload.report.boardQuantity, 10);
    assert.ok(dfscPayload.report.dfscScore >= 0 && dfscPayload.report.dfscScore <= 100);
    assert.ok(ctx.ecadBoards?.get("demo-board")?.bomSummary);

    // 5. ecad_first_spin_tapeout_gate on clean board
    const gateRes = await tools.get("ecad_first_spin_tapeout_gate")!.handler({
      kicadPcb: CLEAN_KICAD_PCB,
      fabProfileId: "jlcpcb-standard-4l",
      boardQuantity: 5,
    });
    const gatePayload = parseToolJson<{
      report: {
        readyForTapeout: boolean;
        overallScore: number;
        gates: {
          dfm: { passed: boolean };
          cam: { passed: boolean };
          physicsThermal: { passed: boolean };
          enclosure3d: { passed: boolean };
          designReview: { passed: boolean };
        };
      };
    }>(gateRes, "ecad_first_spin_tapeout_gate");
    assert.equal(gatePayload.report.gates.dfm.passed, true);
    assert.equal(gatePayload.report.gates.cam.passed, true);
    assert.ok(gatePayload.report.overallScore > 0);

    // 6. ecad_fab_release_bundle on board with SOT-23 CPL offset + auto-repair
    const bundlePcb = CLEAN_KICAD_PCB.replace(
      `"Resistor_SMD:R_0805_2012Metric" (layer "F.Cu") (at 25 15 0)`,
      `"Package_TO_SOT_SMD:SOT-23" (layer "F.Cu") (at 25 15 0)`,
    );
    const bundleRes = await tools.get("ecad_fab_release_bundle")!.handler({
      kicadPcb: bundlePcb,
      boardName: "SensorBundle",
      fabProfileId: "jlcpcb-standard-2l",
      autoRepairBeforeRelease: true,
      includeFileContents: true,
    });
    const bundlePayload = parseToolJson<{
      boardName: string;
      tarByteLength: number;
      manifest: { fileList: Array<{ path: string; category: string }> };
      cplRowsCorrected: Array<{ ref: string; appliedOffsetDeg: number }>;
      files: Record<string, string>;
    }>(bundleRes, "ecad_fab_release_bundle");
    assert.equal(bundlePayload.boardName, "SensorBundle");
    assert.ok(bundlePayload.tarByteLength > 0);
    assert.ok(bundlePayload.manifest.fileList.some((f) => f.category === "gerber"));
    assert.ok(bundlePayload.manifest.fileList.some((f) => f.category === "cpl"));
    assert.ok(bundlePayload.cplRowsCorrected.some((r) => r.appliedOffsetDeg !== 0));
    assert.ok(bundlePayload.files["signoff/tapeout-certificate.json"]);

    // 7. ecad_dfm_benchmark across built-in corpus
    const benchRes = await tools.get("ecad_dfm_benchmark")!.handler({
      runAutoRepair: true,
      verifyCamRoundTrip: true,
    });
    const benchPayload = parseToolJson<{
      report: {
        totalBoards: number;
        postRepairPassRate: number;
        initialPassRate: number;
        lvsPreservationRate: number;
        meanRewardLift: number;
        markdownTable: string;
      };
    }>(benchRes, "ecad_dfm_benchmark");
    assert.ok(benchPayload.report.totalBoards >= 8);
    assert.ok(benchPayload.report.postRepairPassRate > benchPayload.report.initialPassRate);
    assert.equal(benchPayload.report.lvsPreservationRate, 1);
    assert.ok(benchPayload.report.meanRewardLift > 0);
    assert.ok(benchPayload.report.markdownTable.includes("|"));
  });
});
