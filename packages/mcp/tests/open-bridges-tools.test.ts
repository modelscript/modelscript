// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import { registerOpenBridgeTools, setOpenBridgeTransportFactoryForTests } from "../src/tools/open-bridges-tools.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

describe("Open-Tool ECAD / CAD / 3D / MATLAB Bridge MCP Tools", () => {
  const ctx: ServerContext = { current: null };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;
  if (!tools["ecad_easyeda_import"]) {
    registerOpenBridgeTools(server, ctx);
  }

  const sampleEasyEdaBoard = JSON.stringify({
    unit: "mm",
    outline: [
      [0, 0],
      [40, 0],
      [40, 30],
      [0, 30],
    ],
    components: [
      {
        designator: "R1",
        value: "4.7k",
        footprint: "R0603",
        lcsc: "C23162",
        x: 12,
        y: 15,
        rotation: 0,
        layer: "TopLayer",
        pads: [
          { pin: "1", x: -0.8, y: 0, width: 0.8, height: 0.9, shape: "rect", net: "VCC" },
          { pin: "2", x: 0.8, y: 0, width: 0.8, height: 0.9, shape: "rect", net: "SDA" },
        ],
      },
    ],
    traces: [{ start: [12.8, 15], end: [25, 15], width: 0.25, layer: "TopLayer", net: "SDA" }],
    vias: [{ center: [25, 15], drill: 0.3, diameter: 0.6, net: "SDA" }],
  });

  it("ecad_easyeda_import and ecad_jlcpcb_bom_export import EasyEDA Pro data and emit JLCPCB CSVs", async () => {
    const importRes = await tools["ecad_easyeda_import"]!.handler({
      input: sampleEasyEdaBoard,
      mode: "board",
    });
    assert.ok(!importRes.isError, importRes.content[0]?.text);
    const importData = JSON.parse(importRes.content[0]!.text);
    assert.strictEqual(importData.board.lcscParts.R1, "C23162");
    assert.strictEqual(importData.board.stats.vias, 1);

    const exportRes = await tools["ecad_jlcpcb_bom_export"]!.handler({
      easyedaInput: sampleEasyEdaBoard,
    });
    assert.ok(!exportRes.isError, exportRes.content[0]?.text);
    const exportData = JSON.parse(exportRes.content[0]!.text);
    assert.ok(exportData.bomCsv.startsWith("Comment,Designator,Footprint,LCSC Part #"));
    assert.ok(exportData.cplCsv.startsWith("Designator,Val,Package,Mid X,Mid Y,Rotation,Layer"));
    assert.ok(exportData.bomCsv.includes("C23162"));
    assert.ok(exportData.cplCsv.includes("R1,4.7k,R0603"));
  });

  it("bridge_freecad_exec, bridge_blender_exec, bridge_kicad_ipc_sync, and bridge_matlab_eval dispatch via mock transport", async () => {
    const calls: Array<{ kind: string; method: string; params: Record<string, unknown> }> = [];
    setOpenBridgeTransportFactoryForTests((kind) => ({
      async request<TResult>(method: string, params: Record<string, unknown> = {}): Promise<TResult> {
        calls.push({ kind, method, params });
        return { ok: true, kind, method, params } as TResult;
      },
      close() {},
    }));

    try {
      const fcRes = await tools["bridge_freecad_exec"]!.handler({
        action: "createDocument",
        docName: "Housing",
      });
      assert.ok(!fcRes.isError, fcRes.content[0]?.text);
      assert.strictEqual(JSON.parse(fcRes.content[0]!.text).method, "freecad.createDocument");

      const blRes = await tools["bridge_blender_exec"]!.handler({
        action: "getSceneInfo",
        sceneName: "Main",
      });
      assert.ok(!blRes.isError, blRes.content[0]?.text);
      assert.strictEqual(JSON.parse(blRes.content[0]!.text).method, "blender.getSceneInfo");

      const kcRes = await tools["bridge_kicad_ipc_sync"]!.handler({
        action: "runDrc",
        refillZones: true,
      });
      assert.ok(!kcRes.isError, kcRes.content[0]?.text);
      assert.strictEqual(JSON.parse(kcRes.content[0]!.text).method, "kicad.runDrc");

      const mlRes = await tools["bridge_matlab_eval"]!.handler({
        action: "evalScript",
        code: "disp(1+1);",
      });
      assert.ok(!mlRes.isError, mlRes.content[0]?.text);
      assert.strictEqual(JSON.parse(mlRes.content[0]!.text).method, "matlab.evalScript");

      assert.strictEqual(calls.length, 4);
    } finally {
      setOpenBridgeTransportFactoryForTests(undefined);
    }
  });
});
