// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  computeQifSemanticTokensData,
  executeQifAction,
  formatFeatureControlFrame,
  formatQifDocument,
  getQifCodeActions,
  getQifCompletions,
  getQifDefinition,
  getQifDocumentSymbols,
  getQifHover,
  getQifInlayHints,
  validateQif,
} from "../src/index.js";
import { parseQif } from "../src/parser/index.js";

describe("QIF 3.0 LSP Services & Unicode GD&T Feature Control Frames", () => {
  const sampleQif = `QIF 3.0.0 qpId="a0a0a0a0-b1b1-4c2c-8d3d-e4e4e4e4e4e4"
DATUM A id=D1 feature=F_PLANE
DATUM B id=D2 feature=F_BORE
DATUM C id=D3 feature=F_PLANE
FEATURE F_PLANE Plane "DatumPlaneA" points=4
FEATURE F_BORE Cylinder "PrimaryBore" size=20.0 points=6
DEVICE CMM1 CMM "Zeiss_Contura" uncertainty=0.001
CHARACTERISTIC C_POS Position "Bore_Pos" zone=0.05 diametrical=true material=MMC datums=[A,B,C] features=[F_BORE] device=CMM1
STEP S1 step=1 feature=F_BORE characteristic=C_POS device=CMM1 points=6
ACTUAL ACT1 characteristic=C_POS serial="SN-01" value=0.03 actualSize=20.01 status=PASS`;

  it("renders ASME Y14.5 Unicode GD&T Feature Control Frames on hover", () => {
    const doc = parseQif(sampleQif);
    const fcf = formatFeatureControlFrame(doc.characteristics[0]!);
    assert.strictEqual(fcf, "| ⌖ | ⌀0.05 Ⓜ | A | B | C |");

    const charOffset = sampleQif.indexOf("CHARACTERISTIC C_POS") + 5;
    const hover = getQifHover(sampleQif, charOffset);
    assert(hover !== null);
    assert(hover.contents.value.includes("| ⌖ | ⌀0.05 Ⓜ | A | B | C |"));
  });

  it("validates QIF documents, extracts symbols, completions, and go-to-definition", () => {
    const diags = validateQif(sampleQif);
    assert.strictEqual(diags.length, 0);

    const symbols = getQifDocumentSymbols(sampleQif);
    assert(symbols.length >= 8);

    const completions = getQifCompletions(sampleQif);
    assert(completions.some((c) => c.label === "F_BORE"));
    assert(completions.some((c) => c.label === "MMC"));

    const refOffset = sampleQif.indexOf("feature=F_BORE") + "feature=".length + 2;
    const defLoc = getQifDefinition(sampleQif, refOffset, "file:///sample.qif");
    assert(defLoc !== null);
    assert.strictEqual(defLoc.uri, "file:///sample.qif");
    assert.strictEqual(defLoc.range.start.line, 5);
  });

  it("executes QIF LSP actions", async () => {
    const daeRes = await executeQifAction("qif_to_dae", sampleQif);
    assert(daeRes.variableCount >= 6);

    const spcRes = await executeQifAction("qif_spc", sampleQif);
    assert.strictEqual(spcRes.overallPassRate, 1.0);

    const sysmlRes = await executeQifAction("qif_to_sysml2", sampleQif);
    assert(sysmlRes.includes("requirement def"));
  });

  it("formats QIF 3.0 XML, JSON, and QIF DSL cleanly", () => {
    const rawXml =
      '<?xml version="1.0"?><QIFDocument versionQIF="3.0.0"><Header><PartName>Bracket</PartName></Header><Features><CylinderFeatureNominal id="F1" qpId="q1"><Name>Bore</Name><Diameter>20</Diameter></CylinderFeatureNominal></Features></QIFDocument>';
    const formattedXml = formatQifDocument(rawXml, "part.qif");
    assert(formattedXml.includes("\n  <Header>\n    <PartName>Bracket</PartName>\n  </Header>"));
    assert(formattedXml.includes("\n    <CylinderFeatureNominal "));
    assert.strictEqual(parseQif(formattedXml).features[0]?.name, "Bore");

    const rawJson = '{"qpId":"a0a0","version":"3.0.0","features":[{"id":"F1","featureType":"Cylinder"}]}';
    const formattedJson = formatQifDocument(rawJson, "part.json");
    assert.strictEqual(formattedJson, JSON.stringify(JSON.parse(rawJson), null, 2));

    const rawDsl = `   QIF 3.0.0   qpId="a0a0"\n\n\n   FEATURE  F1   Cylinder   "Bore"   points = 6  // comment`;
    const formattedDsl = formatQifDocument(rawDsl);
    assert.strictEqual(formattedDsl, `QIF 3.0.0 qpId="a0a0"\n\nFEATURE F1 Cylinder "Bore" points=6 // comment\n`);
    assert.strictEqual(parseQif(formattedDsl).features[0]?.probingPoints, 6);
  });

  it("provides QuickFix code actions for M8101, M8105/M8106 probing points, and datum/material modifiers", () => {
    const brokenDsl = [
      'QIF 3.0.0 qpId="a0a0"',
      'FEATURE F1 Cylinder "Bore" points=3',
      'CHARACTERISTIC C1 Flatness "Flat" zone=0.0 material=MMC features=[F_MISSING]',
    ].join("\n");

    const diags = validateQif(brokenDsl);
    const allDiags = [
      ...diags,
      {
        code: "M8105",
        message: "Probing point count '3' is below minimum required '5' for 'Cylinder' in 'F1'.",
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 35 } },
      },
      {
        code: "M8101",
        message: "Missing datum reference frame in characteristic 'C1'.",
        range: { start: { line: 2, character: 0 }, end: { line: 2, character: 70 } },
      },
    ];

    const actions = getQifCodeActions(brokenDsl, allDiags, "file:///broken.qif");
    assert(actions.some((a) => a.edit.changes["file:///broken.qif"]?.some((e) => e.newText.includes('qpId="'))));
    assert(actions.some((a) => a.edit.changes["file:///broken.qif"]?.some((e) => e.newText === "6")));
    assert(actions.some((a) => a.edit.changes["file:///broken.qif"]?.some((e) => e.newText === "RFS")));
    assert(actions.some((a) => a.edit.changes["file:///broken.qif"]?.some((e) => e.newText.includes("datums=[A]"))));

    const zeroZoneDsl = 'CHARACTERISTIC C2 Position "Pos" zone=0.0 features=[F1]';
    const zeroDiags = validateQif(zeroZoneDsl);
    const zeroActions = getQifCodeActions(zeroZoneDsl, zeroDiags, "file:///zero.qif");
    assert(
      zeroActions.some((a) => a.edit.changes["file:///zero.qif"]?.some((e) => e.newText.includes("material=MMC"))),
    );
  });

  it("computes valid delta-encoded semantic tokens and PASS/FAIL tolerance inlay hints", () => {
    const tokens = computeQifSemanticTokensData(sampleQif);
    assert(tokens.length > 0);
    assert.strictEqual(tokens.length % 5, 0);
    for (const n of tokens) {
      assert(Number.isInteger(n) && n >= 0);
    }

    const qifWithPassAndFail = `${sampleQif}
ACTUAL ACT2 characteristic=C_POS serial="SN-02" value=0.25 actualSize=20.00 status=PASS`;

    const hints = getQifInlayHints(qifWithPassAndFail);
    assert(hints.length >= 3);
    assert(hints.some((h) => h.label.includes("0.05") && h.label.includes("| ⌖ |")));
    assert(hints.some((h) => h.label.includes("PASS")));
    assert(hints.some((h) => h.label.includes("FAIL")));

    // Range-filtered inlay hints
    const lastLineHints = getQifInlayHints(qifWithPassAndFail, {
      start: { line: 10, character: 0 },
      end: { line: 10, character: 200 },
    });
    assert.strictEqual(lastLineHints.length, 1);
    assert(lastLineHints[0]!.label.includes("FAIL"));
  });
});
