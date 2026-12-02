// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { canDbcLanguage } from "../src/language.js";
import { getCanDbcDiagnostics, getCanDbcDocumentSymbols } from "../src/lsp.js";
import { canDbcTggPlan, createCanDbcTggTransformer } from "../src/tgg/index.js";

describe("CAN-DBC LSP Services, Language Plugin, and TGG", () => {
  const sampleDbc = `VERSION "1.0"
BU_: VCU BMS
BO_ 256 PackStatus: 8 BMS
 SG_ PackVoltage : 0|16@1+ (0.1,0) [0|1000] "V" VCU
 SG_ PackCurrent : 16|16@1- (0.1,0) [-1000|1000] "A" UnknownNode
`;

  it("should declare Alpha-tier language metadata and TGG plan", () => {
    assert.equal(canDbcLanguage.name, "can-dbc");
    assert.ok(canDbcLanguage.fileExtensions?.includes(".dbc"));
    assert.ok(canDbcTggPlan);
    const transformer = createCanDbcTggTransformer();
    assert.ok(transformer);
  });

  it("should provide LSP document symbols and diagnostics", () => {
    const symbols = getCanDbcDocumentSymbols(sampleDbc, "pack.dbc");
    assert.equal(symbols.length, 2); // ECU Nodes + PackStatus
    assert.equal(symbols[0]?.children?.length, 2);
    assert.equal(symbols[1]?.children?.length, 2);

    const diags = getCanDbcDiagnostics(sampleDbc, "pack.dbc");
    assert.ok(diags.some((d) => d.code === "M9605"));
  });

  it("should execute all language plugin actions", async () => {
    const lintAction = canDbcLanguage.actions?.find((a) => a.id === "lint_can_dbc");
    const daeAction = canDbcLanguage.actions?.find((a) => a.id === "lower_can_dbc_dae");
    const arxmlAction = canDbcLanguage.actions?.find((a) => a.id === "export_can_dbc_arxml");
    const moAction = canDbcLanguage.actions?.find((a) => a.id === "export_can_dbc_modelica");
    assert.ok(lintAction?.execute && daeAction?.execute && arxmlAction?.execute && moAction?.execute);

    const ctx = { languageId: "can-dbc" };
    const lintRes = (await lintAction.execute(ctx, { documentText: sampleDbc })) as unknown[];
    assert.ok(lintRes.length >= 1);

    const daeRes = (await daeAction.execute(ctx, { documentText: sampleDbc })) as {
      variableCount: number;
      equationCount: number;
      daeText: string;
    };
    assert.equal(daeRes.variableCount, 5);
    assert.equal(daeRes.equationCount, 2);

    const arxml = (await arxmlAction.execute(ctx, { documentText: sampleDbc })) as string;
    assert.ok(arxml.includes("<I-SIGNAL>"));

    const mo = (await moAction.execute(ctx, { documentText: sampleDbc })) as string;
    assert.ok(mo.includes("PackStatus_PackVoltage"));
  });
});
