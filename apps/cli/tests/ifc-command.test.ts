// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { IfcCommand, runIfcCliAction } from "../src/commands/ifc.js";
import { Lint } from "../src/commands/lint.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const examplesDir = path.resolve(__dirname, "../../../languages/ifc/examples");
const simpleBuildingIfcPath = path.join(examplesDir, "simple-building.ifc");
const noncompliantClashIfcPath = path.join(examplesDir, "noncompliant-clash.ifc");
const sampleIdsPath = path.join(examplesDir, "sample-requirements.ids");

describe("CLI IfcCommand & `msx lint` IFC Integration", () => {
  const scratchDir = path.resolve(__dirname, "scratch_cli_ifc");

  before(() => {
    fs.mkdirSync(scratchDir, { recursive: true });
  });

  after(() => {
    if (fs.existsSync(scratchDir)) {
      fs.rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it("inspects simple-building.ifc in both text and JSON modes (`inspect`)", async () => {
    const textRes = await runIfcCliAction("inspect", simpleBuildingIfcPath);
    assert.equal(textRes.passed, true);
    assert.ok(textRes.text.includes("Schema: IFC4"));
    assert.ok(textRes.text.includes("Storeys: 2"));
    assert.ok(textRes.text.includes("Spaces: 3"));

    const jsonRes = await runIfcCliAction("inspect", simpleBuildingIfcPath, { json: true });
    const parsed = JSON.parse(jsonRes.text) as {
      schema: string;
      storeys: unknown[];
      spaceCount: number;
      entityCount: number;
    };
    assert.equal(parsed.schema, "IFC4");
    assert.equal(parsed.storeys.length, 2);
    assert.equal(parsed.spaceCount, 3);
    assert.ok(parsed.entityCount > 50);
  });

  it("lints compliant and noncompliant IFC models (`lint`)", async () => {
    const okRes = await runIfcCliAction("lint", simpleBuildingIfcPath, { json: true });
    assert.equal(okRes.passed, true);
    const okParsed = JSON.parse(okRes.text) as { errorCount: number };
    assert.equal(okParsed.errorCount, 0);

    const badRes = await runIfcCliAction("lint", noncompliantClashIfcPath, { json: true });
    assert.equal(badRes.passed, false);
    const parsed = JSON.parse(badRes.text) as {
      errorCount: number;
      diagnostics: Array<{ code: string }>;
    };
    assert.ok(parsed.errorCount >= 3);
    const codes = new Set(parsed.diagnostics.map((d) => d.code));
    assert.ok(codes.has("IFC2001"), "Expected dangling reference IFC2001");
    assert.ok(codes.has("IFC2003"), "Expected duplicate GlobalId IFC2003");
    assert.ok(codes.has("IFC4001"), "Expected orphaned wall IFC4001");
  });

  it("validates IFC models against buildingSMART IDS XML (`ids`)", async () => {
    const okRes = await runIfcCliAction("ids", simpleBuildingIfcPath, { ids: sampleIdsPath });
    assert.equal(okRes.passed, true);
    assert.ok(okRes.text.includes("[PASS]"));

    const badRes = await runIfcCliAction("ids", noncompliantClashIfcPath, {
      ids: sampleIdsPath,
      json: true,
    });
    assert.equal(badRes.passed, false);
    const parsed = JSON.parse(badRes.text) as { errorCount: number; specificationCount: number };
    assert.equal(parsed.specificationCount, 2);
    assert.ok(parsed.errorCount >= 2);

    await assert.rejects(() => runIfcCliAction("ids", simpleBuildingIfcPath), /--ids <path> is required/);
  });

  it("detects 3D clashes and soft clearance violations (`clash`)", async () => {
    const okRes = await runIfcCliAction("clash", simpleBuildingIfcPath, { minClearance: 0 });
    assert.equal(okRes.passed, true);
    assert.ok(okRes.text.includes("[PASS]"));

    const badRes = await runIfcCliAction("clash", noncompliantClashIfcPath, {
      minClearance: 0.05,
      json: true,
    });
    assert.equal(badRes.passed, false);
    const parsed = JSON.parse(badRes.text) as {
      hardClashCount: number;
      clashes: Array<{ elementA: { ifcType: string }; elementB: { ifcType: string } }>;
    };
    assert.ok(parsed.hardClashCount >= 1);
    assert.ok(
      parsed.clashes.some(
        (c) =>
          (c.elementA.ifcType === "IFCBEAM" && c.elementB.ifcType === "IFCDUCTSEGMENT") ||
          (c.elementB.ifcType === "IFCBEAM" && c.elementA.ifcType === "IFCDUCTSEGMENT"),
      ),
    );
  });

  it("verifies building-code constraints via SMT-LIB / Z3 (`verify`)", async () => {
    const okRes = await runIfcCliAction("verify", simpleBuildingIfcPath);
    assert.equal(okRes.passed, true);
    assert.ok(okRes.text.includes("[PASS]"));

    const badRes = await runIfcCliAction("verify", noncompliantClashIfcPath, { json: true });
    assert.equal(badRes.passed, false);
    const parsed = JSON.parse(badRes.text) as {
      passedCount: number;
      failedCount: number;
      witnesses: Array<{ category: string; passed: boolean }>;
    };
    assert.equal(parsed.witnesses.length, 4);
    assert.equal(parsed.failedCount, 4);
  });

  it("slices 2D floorplans per storey (`floorplan`)", async () => {
    const res = await runIfcCliAction("floorplan", simpleBuildingIfcPath, { json: true });
    assert.equal(res.passed, true);
    const parsed = JSON.parse(res.text) as {
      storeyCount: number;
      slices: Array<{ segments: unknown[]; spaces: unknown[] }>;
    };
    assert.equal(parsed.storeyCount, 2);
    assert.ok((parsed.slices[0]?.segments.length ?? 0) > 0);
    assert.equal(parsed.slices[0]?.spaces.length, 2);
  });

  it("lowers thermal zones to DAEBuilder (`dae`)", async () => {
    const res = await runIfcCliAction("dae", simpleBuildingIfcPath, { json: true });
    assert.equal(res.passed, true);
    const parsed = JSON.parse(res.text) as {
      zoneCount: number;
      variableCount: number;
      equationCount: number;
    };
    assert.equal(parsed.zoneCount, 3);
    assert.ok(parsed.variableCount >= 4);
    assert.ok(parsed.equationCount >= 3);
  });

  it("evaluates IFC polyglot TGG rules and plan (`tgg`)", async () => {
    const res = await runIfcCliAction("tgg", simpleBuildingIfcPath, { json: true });
    assert.equal(res.passed, true);
    const parsed = JSON.parse(res.text) as {
      languages: string[];
      ruleCount: number;
      cpaHasConflicts: boolean;
      isFullyLossless: boolean;
      rules: Array<{ ruleName: string; matchedEntityCount: number }>;
    };
    assert.equal(parsed.cpaHasConflicts, false);
    assert.equal(parsed.isFullyLossless, true);
    assert.ok(parsed.ruleCount >= 15);
    assert.ok(parsed.languages.includes("energyplus"));
    assert.ok(parsed.languages.includes("modelica"));
    const spaceRule = parsed.rules.find((r) => r.ruleName === "IfcSpaceToEnergyPlusZone");
    assert.ok(spaceRule && spaceRule.matchedEntityCount === 3);
  });

  it("executes IfcCommand yargs handler with --out file output", async () => {
    const outFile = path.join(scratchDir, "inspect.json");
    const origExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      await IfcCommand.handler({
        action: "inspect",
        file: simpleBuildingIfcPath,
        json: true,
        out: outFile,
        _: ["ifc", "inspect", simpleBuildingIfcPath],
        $0: "msx",
      });
      assert.equal(process.exitCode, 0);
      assert.ok(fs.existsSync(outFile));
      const parsed = JSON.parse(fs.readFileSync(outFile, "utf-8")) as { schema: string };
      assert.equal(parsed.schema, "IFC4");
    } finally {
      process.exitCode = origExitCode;
    }
  });

  it("wires .ifc files into `msx lint` (`Lint.handler`)", async () => {
    const outJson = path.join(scratchDir, "lint-report.json");
    const origExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      await Lint.handler({
        path: noncompliantClashIfcPath,
        paths: undefined,
        language: "ifc",
        format: "json",
        out: outJson,
        strict: false,
        formal: false,
      });
      assert.equal(process.exitCode, 1);
      assert.ok(fs.existsSync(outJson));
      const report = JSON.parse(fs.readFileSync(outJson, "utf-8")) as Array<{ code?: string }>;
      const codes = new Set(report.map((d) => d.code));
      assert.ok(codes.has("IFC2001"), "Expected IFC2001 from `msx lint`");
      assert.ok(codes.has("IFC2003"), "Expected IFC2003 from `msx lint`");
      assert.ok(codes.has("IFC4001"), "Expected IFC4001 from `msx lint`");
    } finally {
      process.exitCode = origExitCode;
    }
  });

  it("runs repair, optimize, diff, bcf, fea, cfd, campus, lifecycle, and to-usd CLI actions", async () => {
    const repairRes = await runIfcCliAction("repair", noncompliantClashIfcPath, { json: true });
    assert.equal(repairRes.passed, true);
    const repairData = JSON.parse(repairRes.text) as { converged: boolean; after: { clashCount: number } };
    assert.equal(repairData.converged, true);
    assert.equal(repairData.after.clashCount, 0);

    const optRes = await runIfcCliAction("optimize", simpleBuildingIfcPath, { json: true });
    assert.equal(optRes.passed, true);
    const optData = JSON.parse(optRes.text) as { paretoFront: unknown[] };
    assert.ok(optData.paretoFront.length >= 1);

    const diffRes = await runIfcCliAction("diff", simpleBuildingIfcPath, {
      compare: noncompliantClashIfcPath,
      json: true,
    });
    assert.equal(diffRes.passed, true);

    const bcfOut = path.join(scratchDir, "findings.bcfzip");
    const bcfRes = await runIfcCliAction("bcf", noncompliantClashIfcPath, { out: bcfOut, json: true });
    assert.equal(bcfRes.passed, true);
    assert.ok(fs.existsSync(bcfOut));

    const feaRes = await runIfcCliAction("fea", simpleBuildingIfcPath);
    assert.ok(feaRes.text.includes("*HEADING"));

    const cfdRes = await runIfcCliAction("cfd", simpleBuildingIfcPath);
    assert.ok(cfdRes.text.includes("SOLVER"));

    const campusRes = await runIfcCliAction("campus", simpleBuildingIfcPath, { json: true });
    assert.equal(campusRes.passed, true);

    const lifeRes = await runIfcCliAction("lifecycle", simpleBuildingIfcPath, { json: true });
    assert.equal(lifeRes.passed, true);

    const usdRes = await runIfcCliAction("to-usd", simpleBuildingIfcPath);
    assert.ok(usdRes.text.startsWith("#usda 1.0"));
  });

  it("round-trips to-json -> from-json, to-xml -> from-xml, to-zip -> from-zip, and runs where-check", async () => {
    // to-json -> from-json
    const jsonOutPath = path.join(scratchDir, "simple-building.ifcjson");
    const toJsonRes = await runIfcCliAction("to-json", simpleBuildingIfcPath, { out: jsonOutPath });
    assert.equal(toJsonRes.passed, true);
    assert.ok(fs.existsSync(jsonOutPath));
    const parsedJson = JSON.parse(fs.readFileSync(jsonOutPath, "utf-8")) as { data?: unknown[] };
    assert.ok(Array.isArray(parsedJson.data) && parsedJson.data.length > 0);

    const fromJsonSpfPath = path.join(scratchDir, "roundtrip-json.ifc");
    const fromJsonRes = await runIfcCliAction("from-json", jsonOutPath, { out: fromJsonSpfPath });
    assert.equal(fromJsonRes.passed, true);
    assert.ok(fromJsonRes.text.includes("ISO-10303-21;"));
    assert.ok(fs.existsSync(fromJsonSpfPath));

    // to-xml -> from-xml
    const xmlOutPath = path.join(scratchDir, "simple-building.ifcxml");
    const toXmlRes = await runIfcCliAction("to-xml", simpleBuildingIfcPath, { out: xmlOutPath });
    assert.equal(toXmlRes.passed, true);
    assert.ok(fs.existsSync(xmlOutPath));
    assert.ok(fs.readFileSync(xmlOutPath, "utf-8").includes("<ifc:ifcXML"));

    const fromXmlRes = await runIfcCliAction("from-xml", xmlOutPath);
    assert.equal(fromXmlRes.passed, true);
    assert.ok(fromXmlRes.text.includes("ISO-10303-21;"));

    // to-zip -> from-zip
    const zipOutPath = path.join(scratchDir, "simple-building.ifczip");
    const toZipRes = await runIfcCliAction("to-zip", simpleBuildingIfcPath, { out: zipOutPath });
    assert.equal(toZipRes.passed, true);
    assert.ok(fs.existsSync(zipOutPath));
    const zipData = toZipRes.data as { bytes: number; base64: string; fileName: string };
    assert.equal(zipData.fileName, "simple-building.ifc");
    assert.ok(zipData.bytes > 22);
    assert.ok(zipData.base64.startsWith("UEsDB"));

    const fromZipOutPath = path.join(scratchDir, "roundtrip-zip.ifc");
    const fromZipRes = await runIfcCliAction("from-zip", zipOutPath, { out: fromZipOutPath });
    assert.equal(fromZipRes.passed, true);
    assert.ok(fromZipRes.text.includes("ISO-10303-21;"));
    assert.equal(fs.readFileSync(fromZipOutPath, "utf-8"), fs.readFileSync(simpleBuildingIfcPath, "utf-8"));

    // where-check (pass on valid-GUID clean SPF, 0 errors on simple-building.ifc, fail on seeded EXPRESS WHERE violations)
    const cleanWherePath = path.join(scratchDir, "clean-where.ifc");
    fs.writeFileSync(
      cleanWherePath,
      [
        "ISO-10303-21;",
        "HEADER;",
        "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
        "FILE_NAME('clean.ifc','2026-12-06T00:00:00',('A'),('O'),'P','O','A');",
        "FILE_SCHEMA(('IFC4'));",
        "ENDSEC;",
        "DATA;",
        "#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'Proj',$,$,$,$,$,#2);",
        "#2=IFCUNITASSIGNMENT((#3));",
        "#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
        "#4=IFCRECTANGLEPROFILEDEF(.AREA.,'OkRect',$,0.3,2.0);",
        "ENDSEC;",
        "END-ISO-10303-21;",
      ].join("\n"),
      "utf-8",
    );
    const wherePassRes = await runIfcCliAction("where-check", cleanWherePath, { json: true });
    assert.equal(wherePassRes.passed, true);
    const wherePassData = JSON.parse(wherePassRes.text) as {
      checkedCount: number;
      violationCount: number;
      violations: unknown[];
    };
    assert.equal(wherePassData.checkedCount, 4);
    assert.equal(wherePassData.violationCount, 0);
    assert.equal(wherePassData.violations.length, 0);

    const whereSimpleRes = await runIfcCliAction("where-check", simpleBuildingIfcPath, { json: true });
    const whereSimpleData = JSON.parse(whereSimpleRes.text) as {
      checkedCount: number;
      violationCount: number;
      violations: Array<{ severity: string }>;
    };
    assert.ok(whereSimpleData.checkedCount > 50);
    assert.equal(whereSimpleData.violations.filter((v) => v.severity === "error").length, 0);

    const badWherePath = path.join(scratchDir, "bad-where.ifc");
    fs.writeFileSync(
      badWherePath,
      [
        "ISO-10303-21;",
        "HEADER;",
        "FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');",
        "FILE_NAME('bad.ifc','2026-12-06T00:00:00',('A'),('O'),'P','O','A');",
        "FILE_SCHEMA(('IFC4'));",
        "ENDSEC;",
        "DATA;",
        "#1=IFCPROJECT('0YvctVUKr0kugbFTf53O9A',$,'Proj',$,$,$,$,$,$);",
        "#2=IFCRECTANGLEPROFILEDEF(.AREA.,'BadRect',$,0.0,-2.0);",
        "ENDSEC;",
        "END-ISO-10303-21;",
      ].join("\n"),
      "utf-8",
    );
    const whereFailRes = await runIfcCliAction("where-check", badWherePath, { json: true });
    assert.equal(whereFailRes.passed, false);
    const whereFailData = JSON.parse(whereFailRes.text) as {
      checkedCount: number;
      violationCount: number;
      violations: Array<{ message: string }>;
    };
    assert.equal(whereFailData.checkedCount, 2);
    assert.ok(whereFailData.violationCount >= 1);
    assert.ok(whereFailData.violations.some((v) => v.message.includes("IfcRectangleProfileDef.PositiveDimensions")));
  });

  it("runs `pr-gate` CI check passing simple-building.ifc and failing noncompliant-clash.ifc with BCF 3.0 output", async () => {
    const passGate = await runIfcCliAction("pr-gate", simpleBuildingIfcPath, {
      ids: sampleIdsPath,
      compare: simpleBuildingIfcPath,
      json: true,
    });
    assert.equal(passGate.passed, true);
    const passData = JSON.parse(passGate.text) as {
      passed: boolean;
      lintErrors: number;
      clashErrors: number;
      failedCodeRules: number;
      diff?: { added: number; removed: number; modified: number };
    };
    assert.equal(passData.passed, true);
    assert.equal(passData.lintErrors, 0);
    assert.equal(passData.clashErrors, 0);
    assert.equal(passData.failedCodeRules, 0);
    assert.equal(passData.diff?.added, 0);

    const prBcfPath = path.join(scratchDir, "pr-gate.bcfzip");
    const failGate = await runIfcCliAction("pr-gate", noncompliantClashIfcPath, {
      out: prBcfPath,
      json: false,
    });
    assert.equal(failGate.passed, false);
    assert.ok(failGate.text.includes("IFC PR Gate: FAIL"));
    assert.ok(fs.existsSync(prBcfPath));
    assert.ok(fs.readFileSync(prBcfPath).subarray(0, 2).toString("ascii") === "PK");
  });
});
