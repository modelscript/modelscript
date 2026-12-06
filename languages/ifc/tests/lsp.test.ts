// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatIfcDocument,
  getIfcCodeActions,
  getIfcCodeLenses,
  getIfcCompletions,
  getIfcDefinition,
  getIfcDocumentSymbols,
  getIfcHover,
  getIfcReferences,
  getIfcSignatureHelp,
} from "../src/lsp-providers.js";
import { provideIfcSemanticTokens, tokenizeIfcSemanticTokens } from "../src/semantic-tokens.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SIMPLE_BUILDING_PATH = path.resolve(__dirname, "../examples/simple-building.ifc");
const simpleBuildingIfc = fs.readFileSync(SIMPLE_BUILDING_PATH, "utf8");

function makeDoc(text: string) {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  return {
    getText: () => text,
    lineCount: lineStarts.length,
    offsetAt: (pos: { line: number; character: number }) => (lineStarts[pos.line] ?? 0) + pos.character,
  };
}

describe("@modelscript/ifc LSP Providers & Semantic Tokens", () => {
  it("resolves go-to-definition on #80 reference back to #80=IFCWALL declaration", () => {
    const refLine = "#128=IFCRELVOIDSELEMENT('0RelVoidDoor0000000001',#2,$,$,#80,#120);";
    const lineIdx = simpleBuildingIfc.indexOf(refLine);
    assert.ok(lineIdx !== -1, "Expected #128 line in simple-building.ifc");
    const refOffset = lineIdx + refLine.indexOf("#80") + 1;

    const def = getIfcDefinition(simpleBuildingIfc, refOffset, "file:///simple-building.ifc");
    assert.ok(def, "Expected definition location for #80");
    assert.equal(def.uri, "file:///simple-building.ifc");

    const lines = simpleBuildingIfc.split("\n");
    const targetLine = lines[def.range.start.line];
    assert.ok(targetLine?.startsWith("#80=IFCWALL("), `Expected #80=IFCWALL line, got: ${targetLine}`);
    assert.equal(def.range.start.character, 0);
    assert.equal(def.range.end.character, 3);
  });

  it("finds declaration and all non-prefix references for #11", () => {
    const declOffset = simpleBuildingIfc.indexOf("#11=IFCAXIS2PLACEMENT3D") + 1;
    const refs = getIfcReferences(simpleBuildingIfc, declOffset, "file:///simple-building.ifc");
    assert.ok(refs.length >= 15, `Expected >= 15 occurrences of #11, got ${refs.length}`);

    const lines = simpleBuildingIfc.split("\n");
    for (const loc of refs) {
      const slice = lines[loc.range.start.line]!.slice(loc.range.start.character, loc.range.end.character);
      assert.equal(slice, "#11", `Expected exact '#11' token, got '${slice}'`);
    }
  });

  it("provides hover with positional IFC4 attributes on #70 (IFCWALL) and Pset_WallCommon", () => {
    const wall70Offset = simpleBuildingIfc.indexOf("#70=IFCWALL(") + 1;
    const wallHover = getIfcHover(wall70Offset, simpleBuildingIfc);
    assert.ok(wallHover, "Expected hover for #70");
    const wallMd = wallHover.contents.value;
    assert.match(wallMd, /#70 = IFCWALL/);
    assert.match(wallMd, /GlobalId/);
    assert.match(wallMd, /ObjectPlacement/);
    assert.match(wallMd, /Representation/);
    assert.match(wallMd, /PredefinedType/);
    assert.match(wallMd, /SouthExteriorWall/);

    const psetOffset = simpleBuildingIfc.indexOf("Pset_WallCommon") + 4;
    const psetHover = getIfcHover(psetOffset, simpleBuildingIfc);
    assert.ok(psetHover, "Expected hover for Pset_WallCommon");
    const psetMd = psetHover.contents.value;
    assert.match(psetMd, /Pset_WallCommon/);
    assert.match(psetMd, /FireRating/);
    assert.match(psetMd, /ThermalTransmittance/);
    assert.match(psetMd, /IsExternal/);
    assert.match(psetMd, /LoadBearing/);
  });

  it("provides completions for IFC entities, .STANDARD. enums, and #id references", () => {
    const entityDoc = "DATA;\n#1=IFCW";
    const entityCompletions = getIfcCompletions(entityDoc, entityDoc.length);
    assert.ok(
      entityCompletions.some((c) => c.label === "IFCWALL"),
      "Expected IFCWALL completion",
    );
    assert.ok(
      entityCompletions.some((c) => c.label === "IFCWINDOW"),
      "Expected IFCWINDOW completion",
    );

    const enumDoc = "DATA;\n#70=IFCWALL('id',#2,'W',$,$,$,$,$,.STAND";
    const enumCompletions = getIfcCompletions(enumDoc, enumDoc.length);
    assert.ok(
      enumCompletions.some((c) => c.label === ".STANDARD."),
      "Expected .STANDARD. enum completion",
    );

    const refDoc = `${simpleBuildingIfc}\n#300=IFCWALL('x',#`;
    const refCompletions = getIfcCompletions(refDoc, refDoc.length);
    assert.ok(
      refCompletions.some((c) => c.label === "#70"),
      "Expected #70 reference completion",
    );
  });

  it("builds hierarchical document symbols for spatial structure and property sets", () => {
    const symbols = getIfcDocumentSymbols(simpleBuildingIfc, "file:///simple-building.ifc");
    assert.ok(symbols.length >= 2, "Expected project root and property/quantity sets group");

    const project = symbols.find((s) => s.detail === "IFCPROJECT");
    assert.ok(project, "Expected IFCPROJECT root symbol");
    assert.match(project.name, /SimpleTwoStoreyBuilding/);

    const site = project.children?.find((s) => s.detail === "IFCSITE");
    assert.ok(site, "Expected IFCSITE child");
    const building = site.children?.find((s) => s.detail === "IFCBUILDING");
    assert.ok(building, "Expected IFCBUILDING child");
    const storeys = building.children?.filter((s) => s.detail === "IFCBUILDINGSTOREY") ?? [];
    assert.equal(storeys.length, 2, "Expected 2 storeys under OfficeBuilding");

    const psetGroup = symbols.find((s) => s.name === "Property & Quantity Sets");
    assert.ok(psetGroup && (psetGroup.children?.length ?? 0) >= 5, "Expected Property & Quantity Sets group");
  });

  it("provides signature help, formatting, code lenses, and code actions", () => {
    const sigText = "DATA;\n#70=IFCWALL('guid',#2,'Name',";
    const sigHelp = getIfcSignatureHelp(makeDoc(sigText), { line: 1, character: sigText.length - 6 });
    assert.ok(sigHelp, "Expected signature help inside IFCWALL(...)");
    assert.equal(sigHelp.activeParameter, 3);
    assert.equal(sigHelp.signatures[0]!.parameters[3]!.label, "Description");

    const messy =
      "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\n#1 = IFCWALL( 'g' , #2 , 'W' ) ;\nENDSEC;\nEND-ISO-10303-21;\n";
    const edits = formatIfcDocument(makeDoc(messy));
    assert.equal(edits.length, 1);
    assert.ok(edits[0]!.newText.includes("#1=IFCWALL('g',#2,'W');"));

    const lenses = getIfcCodeLenses(simpleBuildingIfc, "file:///simple-building.ifc");
    assert.ok(lenses.length >= 2);
    assert.match(lenses[0]!.command!.title, /2 Storeys/);

    const broken = "DATA;\n#10=IFCLOCALPLACEMENT($,#999);\nENDSEC;\n";
    const actions = getIfcCodeActions(
      broken,
      [
        { code: "I1001", message: "Missing ISO-10303-21; and END-ISO-10303-21;" },
        { code: "I2001", message: "Entity #999 is not defined." },
      ],
      "file:///broken.ifc",
    );
    assert.ok(actions.some((a) => a.title.includes("ISO-10303-21;")));
    assert.ok(actions.some((a) => a.title.includes("IFCAXIS2PLACEMENT3D") && a.title.includes("#999")));
  });

  it("classifies semantic tokens for #id declarations/references, entities, enums, strings, numbers, and comments", () => {
    const sample = [
      "ISO-10303-21;",
      "/* IFC4 test comment */",
      "DATA;",
      "#70=IFCWALL('Wall01',#2,'SouthWall',$,$,#71,#72,'W-01',.STANDARD.);",
      "#71=IFCAXIS2PLACEMENT3D(#12,$,$);",
      "#12=IFCCARTESIANPOINT((3.0,0.0,1.5E-02));",
      "ENDSEC;",
      "END-ISO-10303-21;",
    ].join("\n");

    const payload = provideIfcSemanticTokens(sample);
    assert.ok(Array.isArray(payload.data) && payload.data.length > 0);
    assert.equal(payload.data.length % 5, 0);

    const decoded = tokenizeIfcSemanticTokens(sample);
    assert.ok(decoded.some((t) => t.tokenType === "comment"));
    assert.ok(decoded.some((t) => t.tokenType === "keyword" && t.line === 0));
    assert.ok(decoded.some((t) => t.tokenType === "variable" && t.modifiers.includes("declaration") && t.line === 3));
    assert.ok(decoded.some((t) => t.tokenType === "variable" && t.modifiers.length === 0 && t.line === 3));
    assert.ok(decoded.some((t) => t.tokenType === "class" && t.line === 3));
    assert.ok(decoded.some((t) => t.tokenType === "string" && t.line === 3));
    assert.ok(decoded.some((t) => t.tokenType === "enumMember" && t.line === 3));
    assert.ok(decoded.some((t) => t.tokenType === "number" && t.line === 5));
  });
});
