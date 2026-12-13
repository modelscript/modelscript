// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createModelScriptMcpServer } from "../src/factory.js";
import {
  handleIfcAutoRepair,
  handleIfcCheckWhereRules,
  handleIfcConvertFormat,
  handleIfcDetectClashes,
  handleIfcExportBcf,
  handleIfcInspectModel,
  handleIfcLifecycle4d5d6d,
  handleIfcLintAndIds,
  handleIfcLowerThermalDae,
  handleIfcMultiphysicsExport,
  handleIfcSemanticDiff,
  handleIfcToIfc5Usd,
  handleIfcVerifiedEdit,
  handleIfcVerifyBuildingCodes,
} from "../src/tools/ifc-tools.js";
import type { ServerContext } from "../src/types.js";

interface RegisteredToolEntry {
  handler: (args: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const SIMPLE_IFC_REL = "languages/ifc/examples/simple-building.ifc";
const CLASH_IFC_REL = "languages/ifc/examples/noncompliant-clash.ifc";
const SAMPLE_IDS_REL = "languages/ifc/examples/sample-requirements.ids";

const SIMPLE_IFC_TEXT = fs.readFileSync(path.join(REPO_ROOT, SIMPLE_IFC_REL), "utf-8");
const CLASH_IFC_TEXT = fs.readFileSync(path.join(REPO_ROOT, CLASH_IFC_REL), "utf-8");
const SAMPLE_IDS_TEXT = fs.readFileSync(path.join(REPO_ROOT, SAMPLE_IDS_REL), "utf-8");

describe("IFC BIM MCP Tools Suite", () => {
  const ctx: ServerContext = { current: null, workspaceRoot: REPO_ROOT };
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: Record<string, RegisteredToolEntry> })._registeredTools;

  it("registers all 14 IFC MCP tools on the server", () => {
    const expectedIfcTools = [
      "ifc_inspect_model",
      "ifc_lint_and_ids",
      "ifc_detect_clashes",
      "ifc_verify_building_codes",
      "ifc_lower_thermal_dae",
      "ifc_auto_repair",
      "ifc_semantic_diff",
      "ifc_export_bcf",
      "ifc_lifecycle_4d5d6d",
      "ifc_to_ifc5_usd",
      "ifc_multiphysics_export",
      "ifc_convert_format",
      "ifc_check_where_rules",
      "ifc_verified_edit",
    ];
    assert.strictEqual(expectedIfcTools.length, 14);
    const registeredIfcTools = Object.keys(tools).filter((name) => name.startsWith("ifc_"));
    assert.strictEqual(registeredIfcTools.length, 14);
    for (const name of expectedIfcTools) {
      assert.ok(tools[name], `Expected tool '${name}' to be registered`);
    }
  });

  it("ifc_inspect_model indexes spatial tree, storeys, element counts, Psets/Qtos, and units", async () => {
    const direct = await handleIfcInspectModel({ source: SIMPLE_IFC_TEXT });
    assert.strictEqual(direct.schema, "IFC4");
    assert.ok(direct.totalEntities > 50);
    assert.strictEqual(direct.units.lengthToMeter, 1);
    assert.strictEqual(direct.storeys.length, 2);
    assert.strictEqual(direct.spaceCount, 3);
    assert.ok(direct.spatialTree.length === 1);
    assert.strictEqual(direct.entityCountsByType["IFCWALL"], 3);
    assert.strictEqual(direct.entityCountsByType["IFCSPACE"], 3);
    assert.ok(direct.propertySets.psetCount > 0);
    assert.ok(direct.quantitySets.qtoCount >= 3);

    const mcpTool = tools["ifc_inspect_model"]!;
    const res = await mcpTool.handler({ source: SIMPLE_IFC_REL, includePsets: false });
    assert.ok(!res.isError, res.content[0]?.text);
    const parsed = JSON.parse(res.content[0]!.text);
    assert.strictEqual(parsed.storeys.length, 2);
    assert.strictEqual(parsed.propertySets.byElement, undefined);
  });

  it("ifc_lint_and_ids validates simple-building.ifc and flags noncompliant-clash.ifc + IDS failures", async () => {
    const clean = await handleIfcLintAndIds({
      source: SIMPLE_IFC_TEXT,
      idsSource: SAMPLE_IDS_TEXT,
    });
    assert.strictEqual(clean.schema, "IFC4");
    assert.strictEqual(clean.idsCount, 0, JSON.stringify(clean.idsDiagnostics));
    assert.strictEqual(clean.errorCount, 0, JSON.stringify(clean.diagnostics));
    assert.strictEqual(clean.passed, true);

    const noncompliant = await handleIfcLintAndIds({
      source: CLASH_IFC_TEXT,
      idsSource: SAMPLE_IDS_TEXT,
    });
    assert.strictEqual(noncompliant.passed, false);
    assert.ok(noncompliant.errorCount > 0);
    assert.ok(noncompliant.lintCount > 0);
    assert.ok(noncompliant.idsCount > 0);

    const mcpTool = tools["ifc_lint_and_ids"]!;
    const res = await mcpTool.handler({ source: CLASH_IFC_REL, idsSource: SAMPLE_IDS_REL });
    assert.ok(!res.isError, res.content[0]?.text);
    const parsed = JSON.parse(res.content[0]!.text);
    assert.strictEqual(parsed.passed, false);
    assert.ok(parsed.idsCount > 0);
  });

  it("ifc_detect_clashes distinguishes clash-free simple-building.ifc from noncompliant-clash.ifc", async () => {
    const clean = await handleIfcDetectClashes({ source: SIMPLE_IFC_TEXT, minClearanceM: 0 });
    assert.ok(clean.compiledMeshCount > 0);
    assert.strictEqual(clean.hardClashCount, 0, JSON.stringify(clean.clashes));

    const clashing = await handleIfcDetectClashes({ source: CLASH_IFC_TEXT, minClearanceM: 0 });
    assert.strictEqual(clashing.passed, false);
    assert.ok(clashing.hardClashCount > 0);
    assert.ok(
      clashing.clashes.some(
        (c) =>
          (c.elementA.ifcType === "IFCBEAM" && c.elementB.ifcType === "IFCDUCTSEGMENT") ||
          (c.elementA.ifcType === "IFCDUCTSEGMENT" && c.elementB.ifcType === "IFCBEAM"),
      ),
      `Expected beam-duct hard clash in ${JSON.stringify(clashing.clashes)}`,
    );

    const mcpTool = tools["ifc_detect_clashes"]!;
    const res = await mcpTool.handler({ source: CLASH_IFC_REL, minClearanceM: 0.1 });
    assert.ok(!res.isError, res.content[0]?.text);
    const parsed = JSON.parse(res.content[0]!.text);
    assert.strictEqual(parsed.passed, false);
    assert.ok(parsed.clashCount >= 1);
  });

  it("ifc_verify_building_codes proves compliance on simple-building.ifc and detects violations on noncompliant-clash.ifc", async () => {
    const clean = await handleIfcVerifyBuildingCodes({
      source: SIMPLE_IFC_TEXT,
      useZ3: false,
    });
    assert.strictEqual(clean.witnesses.length, 4);
    assert.strictEqual(clean.allPassed, true, JSON.stringify(clean.witnesses));
    assert.strictEqual(clean.passedCount, 4);
    assert.strictEqual(clean.failedCount, 0);

    const failing = await handleIfcVerifyBuildingCodes({
      source: CLASH_IFC_TEXT,
      useZ3: false,
      includeSmtLib: true,
    });
    assert.strictEqual(failing.witnesses.length, 4);
    assert.strictEqual(failing.allPassed, false);
    assert.ok(failing.failedCount >= 3, JSON.stringify(failing.witnesses));
    assert.ok(failing.witnesses.every((w) => typeof w.smtLib === "string" && w.smtLib.includes("(check-sat)")));

    const mcpTool = tools["ifc_verify_building_codes"]!;
    const res = await mcpTool.handler({
      source: CLASH_IFC_REL,
      rules: ["egress", "clearance"],
      useZ3: false,
    });
    assert.ok(!res.isError, res.content[0]?.text);
    const parsed = JSON.parse(res.content[0]!.text);
    assert.strictEqual(parsed.witnesses.length, 2);
    assert.strictEqual(parsed.allPassed, false);
  });

  it("ifc_lower_thermal_dae lowers IFC spaces into DAE thermal capacities, equations, and variables", async () => {
    const direct = await handleIfcLowerThermalDae({
      source: SIMPLE_IFC_TEXT,
      outdoorTempK: 278.15,
    });
    assert.strictEqual(direct.schema, "IFC4");
    assert.strictEqual(direct.zoneCount, 3);
    assert.strictEqual(direct.variableCount, 4);
    assert.strictEqual(direct.equationCount, 3);
    assert.strictEqual(direct.outdoorTempVarName, "T_outdoor");
    assert.strictEqual(direct.outdoorTempK, 278.15);
    assert.ok(direct.zones.every((z) => z.capacitanceJPerK > 0));
    assert.strictEqual(direct.equations.length, 3);
    assert.ok(direct.daeText && direct.daeText.includes("der(T_"));

    const mcpTool = tools["ifc_lower_thermal_dae"]!;
    const res = await mcpTool.handler({ source: SIMPLE_IFC_REL, includeDaeText: false });
    assert.ok(!res.isError, res.content[0]?.text);
    const parsed = JSON.parse(res.content[0]!.text);
    assert.strictEqual(parsed.zoneCount, 3);
    assert.strictEqual(parsed.equationCount, 3);
    assert.strictEqual(parsed.daeText, undefined);
  });

  it("returns structured MCP error when workspace file does not exist", async () => {
    const mcpTool = tools["ifc_inspect_model"]!;
    const res = await mcpTool.handler({ source: "languages/ifc/examples/does-not-exist.ifc" });
    assert.strictEqual(res.isError, true);
    assert.ok(res.content[0]!.text.includes("File not found in workspace"));
  });

  it("executes auto-repair, semantic diff, BCF export, 4D/5D/6D lifecycle, IFC5 USD, and multiphysics MCP tools", async () => {
    const repair = await handleIfcAutoRepair({ source: CLASH_IFC_TEXT });
    assert.strictEqual(repair.converged, true);
    assert.strictEqual(repair.after.clashCount, 0);

    const diff = await handleIfcSemanticDiff({ baseSource: SIMPLE_IFC_TEXT, headSource: CLASH_IFC_TEXT });
    assert.ok(diff.added.length + diff.removed.length + diff.modified.length > 0);

    const bcf = await handleIfcExportBcf({ source: CLASH_IFC_TEXT, projectName: "QA" });
    assert.ok(bcf.topicCount >= 3);
    assert.ok(bcf.zipByteLength > 100);
    assert.ok(bcf.entries.includes("bcf.version"));

    const life = await handleIfcLifecycle4d5d6d({ source: SIMPLE_IFC_TEXT });
    assert.ok(life.schedule4d.totalDurationDays > 0);
    assert.ok(life.cost5d.totalCost > 0);
    assert.ok(life.carbon6d.totalWholeLifeKgCo2e > 0);

    const usd = await handleIfcToIfc5Usd({ source: SIMPLE_IFC_TEXT });
    assert.ok(usd.usda.startsWith("#usda 1.0"));

    const mp = await handleIfcMultiphysicsExport({ source: SIMPLE_IFC_TEXT });
    assert.ok(mp.fea.nodeCount > 0);
    assert.ok(mp.cfd.spaceCount >= 3);
    assert.ok(mp.campus.sspComponentCount >= 3);
  });

  it("ifc_convert_format converts between SPF, ifcJSON, ifcXML, IFC5-USD, and base64 IFCZIP with auto-detection", async () => {
    // SPF -> ifcJSON -> SPF (direct handler + workspace path via MCP tool handler)
    const toJson = await handleIfcConvertFormat({ source: SIMPLE_IFC_TEXT, targetFormat: "ifcjson" });
    assert.strictEqual(toJson.sourceFormat, "spf");
    assert.strictEqual(toJson.targetFormat, "ifcjson");
    assert.ok(toJson.output.trim().startsWith("{"));

    const fromJson = await handleIfcConvertFormat({ source: toJson.output, targetFormat: "spf" });
    assert.strictEqual(fromJson.sourceFormat, "ifcjson");
    assert.strictEqual(fromJson.targetFormat, "spf");
    assert.ok(fromJson.output.includes("ISO-10303-21;"));

    // SPF -> ifcXML -> ifc5-usd -> SPF
    const toXml = await handleIfcConvertFormat({ source: SIMPLE_IFC_TEXT, targetFormat: "ifcxml" });
    assert.strictEqual(toXml.sourceFormat, "spf");
    assert.ok(toXml.output.includes("<ifc:ifcXML"));

    const xmlToUsd = await handleIfcConvertFormat({ source: toXml.output, targetFormat: "ifc5-usd" });
    assert.strictEqual(xmlToUsd.sourceFormat, "ifcxml");
    assert.ok(xmlToUsd.output.startsWith("#usda 1.0"));

    const usdToSpf = await handleIfcConvertFormat({ source: xmlToUsd.output, targetFormat: "spf" });
    assert.strictEqual(usdToSpf.sourceFormat, "ifc5-usd");
    assert.ok(usdToSpf.output.includes("ISO-10303-21;"));

    // Workspace relative file -> base64 IFCZIP -> auto-detected base64 UEsDB -> SPF via MCP tool handler
    const convertTool = tools["ifc_convert_format"]!;
    const relToZipRes = await convertTool.handler({
      source: SIMPLE_IFC_REL,
      targetFormat: "ifczip",
      fileName: "tower.ifc",
    });
    assert.ok(!relToZipRes.isError, relToZipRes.content[0]?.text);
    const toZip = JSON.parse(relToZipRes.content[0]!.text) as {
      sourceFormat: string;
      targetFormat: string;
      fileName?: string;
      byteLength?: number;
      output: string;
    };
    assert.strictEqual(toZip.sourceFormat, "spf");
    assert.strictEqual(toZip.targetFormat, "ifczip");
    assert.strictEqual(toZip.fileName, "tower.ifc");
    assert.ok(toZip.output.startsWith("UEsDB"));
    assert.ok((toZip.byteLength ?? 0) > 22);

    const zipToolRes = await convertTool.handler({ source: toZip.output, targetFormat: "spf" });
    assert.ok(!zipToolRes.isError, zipToolRes.content[0]?.text);
    const parsed = JSON.parse(zipToolRes.content[0]!.text) as {
      sourceFormat: string;
      targetFormat: string;
      fileName?: string;
      output: string;
    };
    assert.strictEqual(parsed.sourceFormat, "ifczip");
    assert.strictEqual(parsed.targetFormat, "spf");
    assert.strictEqual(parsed.fileName, "tower.ifc");
    assert.strictEqual(parsed.output, SIMPLE_IFC_TEXT);
  });

  it("ifc_check_where_rules evaluates EXPRESS WHERE rules on compliant and violating IFC models", async () => {
    const cleanSpf = [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
      "FILE_NAME('clean.ifc','2026-12-06T00:00:00',('A'),('O'),'P','O','A');",
      "FILE_SCHEMA(('IFC4'));",
      "ENDSEC;",
      "DATA;",
      "#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'CleanProj',$,$,$,$,$,#2);",
      "#2=IFCUNITASSIGNMENT((#3));",
      "#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
      "#4=IFCCARTESIANPOINT((0.,0.,0.));",
      "#5=IFCDIRECTION((1.,0.,0.));",
      "#6=IFCRECTANGLEPROFILEDEF(.AREA.,'Rect',$,0.3,2.0);",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");

    const clean = await handleIfcCheckWhereRules({ source: cleanSpf });
    assert.strictEqual(clean.schema, "IFC4");
    assert.strictEqual(clean.passed, true);
    assert.strictEqual(clean.checkedEntities, 6);
    assert.strictEqual(clean.passedCount, 6);
    assert.strictEqual(clean.violationCount, 0);
    assert.strictEqual(clean.violations.length, 0);

    const whereTool = tools["ifc_check_where_rules"]!;
    const simpleRelRes = await whereTool.handler({ source: SIMPLE_IFC_REL });
    assert.ok(!simpleRelRes.isError, simpleRelRes.content[0]?.text);
    const simpleRelParsed = JSON.parse(simpleRelRes.content[0]!.text) as {
      checkedEntities: number;
      violationCount: number;
      violations: Array<{ severity: string }>;
    };
    assert.ok(simpleRelParsed.checkedEntities > 50);
    assert.strictEqual(simpleRelParsed.violations.filter((v) => v.severity === "error").length, 0);

    const badIfc = [
      "ISO-10303-21;",
      "HEADER;",
      "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
      "FILE_NAME('bad.ifc','2026-12-06T00:00:00',('A'),('O'),'P','O','A');",
      "FILE_SCHEMA(('IFC4'));",
      "ENDSEC;",
      "DATA;",
      "#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'Proj',$,$,$,$,$,$);",
      "#2=IFCRECTANGLEPROFILEDEF(.AREA.,'BadRect',$,0.0,-1.0);",
      "#3=IFCDIRECTION((0.,0.,0.));",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");

    const badRes = await whereTool.handler({ source: badIfc });
    assert.ok(!badRes.isError, badRes.content[0]?.text);
    const parsed = JSON.parse(badRes.content[0]!.text) as {
      passed: boolean;
      checkedEntities: number;
      passedCount: number;
      violationCount: number;
      violations: Array<{ message: string }>;
    };
    assert.strictEqual(parsed.passed, false);
    assert.strictEqual(parsed.checkedEntities, 3);
    assert.strictEqual(parsed.passedCount, 1);
    assert.strictEqual(parsed.violationCount, 2);
    assert.ok(parsed.violations.some((v) => v.message.includes("IfcRectangleProfileDef.PositiveDimensions")));
    assert.ok(parsed.violations.some((v) => v.message.includes("IfcDirection.MagnitudeGreaterZero")));
  });

  it("ifc_verified_edit runs closed-loop verification on edits, autoRepair, and regressions", async () => {
    const propRes = await handleIfcVerifiedEdit({
      source: SIMPLE_IFC_TEXT,
      edits: [
        {
          kind: "setProperty",
          entityId: 70,
          psetName: "Pset_WallCommon",
          propName: "FireRating",
          value: "3HR",
          valueType: "IFCLABEL",
        },
      ],
      includePatchedText: true,
    });
    assert.strictEqual(propRes.appliedEdits, 1);
    assert.strictEqual(propRes.passed, true);
    assert.strictEqual(propRes.rollbackRecommended, false);
    assert.ok(propRes.patchedSpf?.includes("3HR"));

    const repairedRes = await handleIfcVerifiedEdit({
      source: CLASH_IFC_TEXT,
      edits: [{ kind: "autoRepair", maxIterations: 3 }],
      includePatchedText: true,
    });
    assert.strictEqual(repairedRes.appliedEdits, 1);
    assert.strictEqual(repairedRes.improved, true);
    assert.strictEqual(repairedRes.rollbackRecommended, false);
    assert.ok(repairedRes.before.totalIssues > repairedRes.after.totalIssues);
    assert.strictEqual(repairedRes.after.clashErrors, 0);
    assert.strictEqual(repairedRes.after.failedCodeRules, 0);
    assert.ok(repairedRes.patchedSpf?.includes("ISO-10303-21;"));

    // Regressing an already compliant building via narrowing door width triggers rollbackRecommended
    const regressedTool = tools["ifc_verified_edit"]!;
    const regressedPayload = await regressedTool.handler({
      source: SIMPLE_IFC_REL,
      edits: [{ kind: "resize", entityId: 130, width: 0.5 }],
      includePatchedText: false,
    });
    assert.ok(!regressedPayload.isError, regressedPayload.content[0]?.text);
    const parsedReg = JSON.parse(regressedPayload.content[0]!.text) as {
      regressed: boolean;
      rollbackRecommended: boolean;
      after: { failedCodeRules: number };
    };
    assert.strictEqual(parsedReg.regressed, true);
    assert.strictEqual(parsedReg.rollbackRecommended, true);
    assert.ok(parsedReg.after.failedCodeRules > 0);
  });
});
