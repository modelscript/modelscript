// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createModelScriptMcpServer } from "../src/factory.js";
import type { ServerContext } from "../src/types.js";

type RegisteredToolMap = Record<
  string,
  {
    handler: (
      args: Record<string, unknown>,
    ) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
  }
>;

describe("MCP Cross-Discipline Engineering Tools", () => {
  const ctx: ServerContext = { current: null, workspaceRoot: process.cwd() } as ServerContext;
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: RegisteredToolMap })._registeredTools;

  it("registers all 8 cross-discipline MCP tools", () => {
    for (const name of [
      "civil_solve_opensees",
      "civil_analyze_landxml_gbxml",
      "chem_solve_dwsim_and_dexpi",
      "chem_validate_molecular_md",
      "mech_analyze_mesh_and_multibody",
      "eda_verify_ic_and_pcb",
      "scada_map_opcua_modbus",
      "diagram_render_engineering_svg",
    ]) {
      assert.ok(tools[name], `Missing MCP tool: ${name}`);
    }
  });

  it("solves OpenSees, verifies UPF/SV, maps Modbus/OPC UA, and renders engineering SVGs", async () => {
    const civilRes = await tools["civil_solve_opensees"]!.handler({
      format: "opensees",
      source: `
        model BasicBuilder -ndm 2 -ndf 2
        node 1 0 0
        node 2 4 0
        node 3 4 3
        fix 1 1 1
        fix 2 1 1
        uniaxialMaterial Elastic 1 200e9
        element truss 1 1 3 0.01 1
        element truss 2 2 3 0.01 1
        pattern Plain 1 1 { load 3 10000 0 }
      `,
    });
    assert.ok(!civilRes.isError);
    const civilData = JSON.parse(civilRes.content[0]!.text);
    assert.equal(civilData.validation.valid, true);
    assert.ok(Math.abs(civilData.solution.elementForces[0].axialForce - 12500) < 1e-3);

    const edaRes = await tools["eda_verify_ic_and_pcb"]!.handler({
      systemVerilog: `module m(input logic clk, output logic q); always_ff @(posedge clk) q = 1'b1; endmodule`,
      upf: `create_power_domain PD_A\ncreate_supply_net VDD -domain PD_A\nset_domain_supply_net PD_A -primary_power_net VDD`,
    });
    assert.ok(!edaRes.isError);
    const edaData = JSON.parse(edaRes.content[0]!.text);
    assert.ok(edaData.svDiagnostics.some((d: { code: string }) => d.code === "SV_BLOCKING_IN_FF"));

    const scadaRes = await tools["scada_map_opcua_modbus"]!.handler({
      modbusMap: "name,registerType,address,dataType,unit\nFreq,holding,40001,REAL,Hz\n",
    });
    assert.ok(!scadaRes.isError);
    const scadaData = JSON.parse(scadaRes.content[0]!.text);
    assert.equal(scadaData.modbusUnsTags.length, 1);

    const svgRes = await tools["diagram_render_engineering_svg"]!.handler({
      kind: "upf",
      source: "create_power_domain PD_A\ncreate_power_domain PD_B\ncreate_power_switch SW -domain PD_B",
      crossings: [{ sourceDomain: "PD_B", sinkDomain: "PD_A", signal: "sig" }],
    });
    assert.ok(!svgRes.isError);
    const svgData = JSON.parse(svgRes.content[0]!.text);
    assert.ok(svgData.svg.startsWith("<svg "));
  });
});
