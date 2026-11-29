// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  buildStepDiagram,
  extractStepPmiEntries,
  getStepCodeActions,
  getStepCompletions,
  lintStepContent,
} from "../src/index.js";

describe("@modelscript/step LSP Completions, QuickFixes, Diagram & PMI", () => {
  const sampleAssemblyStep = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('AP242 Assembly with PMI'),'2;1');
FILE_NAME('gearbox.step','2026-11-29T00:00:00',('Engineer'),('ModelScript'),'MSX','MSX','');
FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));
ENDSEC;
DATA;
#10 = PRODUCT('Gearbox_Asm','Gearbox_Asm','Top-level assembly',(#11));
#11 = PRODUCT_CONTEXT('',#12,'mechanical');
#12 = APPLICATION_CONTEXT('managed model based 3d engineering');
#13 = PRODUCT_DEFINITION_FORMATION('1','',#10);
#14 = PRODUCT_DEFINITION('design','',#13,#15);
#15 = PRODUCT_DEFINITION_CONTEXT('part definition',#12,'design');
#20 = PRODUCT('Housing','Housing','Main cast housing',(#11));
#21 = PRODUCT_DEFINITION_FORMATION('1','',#20);
#22 = PRODUCT_DEFINITION('design','',#21,#15);
#23 = PRODUCT_DEFINITION_SHAPE('HousingShape','',#22);
#24 = ADVANCED_BREP_SHAPE_REPRESENTATION('HousingBrep',(#30),#12);
#25 = SHAPE_DEFINITION_REPRESENTATION(#23,#24);
#30 = MANIFOLD_SOLID_BREP('Housing_Solid',#31);
#31 = CLOSED_SHELL('Outer_Shell',(#32,#33,#34,#35,#36,#37));
#32 = ADVANCED_FACE('Bottom',(),#40,.T.);
#33 = ADVANCED_FACE('Top',(),#40,.T.);
#34 = ADVANCED_FACE('Left',(),#40,.T.);
#35 = ADVANCED_FACE('Right',(),#40,.T.);
#36 = ADVANCED_FACE('Front',(),#40,.T.);
#37 = ADVANCED_FACE('Back',(),#40,.T.);
#40 = PLANE('BasePlane',#43);
#41 = CARTESIAN_POINT('Origin',(0.0,0.0,0.0));
#42 = DIRECTION('ZAxis',(0.0,0.0,1.0));
#43 = AXIS2_PLACEMENT_3D('BaseFrame',#41,#42,#42);
#50 = NEXT_ASSEMBLY_USAGE_OCCURRENCE('NAUO_1','HousingInst','',#14,#22,$);
#60 = SI_UNIT(.MILLI.,.METRE.);
#61 = LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.05),#60);
#62 = LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(0.10),#60);
#70 = DATUM_FEATURE('Datum_A','Primary mounting face',#32,.T.);
#71 = DATUM('Datum_A','Primary datum',#70,'A');
#72 = DATUM_SYSTEM('DRF_A',(#71));
#73 = FLATNESS_TOLERANCE('Base_Flatness','Mounting face flatness',#61,#32);
#74 = POSITION_TOLERANCE('Bore_Position','Shaft bore true position',#62,#33,#72);
ENDSEC;
END-ISO-10303-21;
`;

  test("getStepCompletions returns AP203/214/242 entity templates and snippets", () => {
    const allItems = getStepCompletions("DATA;\n\nENDSEC;", 6);
    const labels = new Set(allItems.map((i) => i.label));
    for (const expected of [
      "CARTESIAN_POINT",
      "DIRECTION",
      "AXIS2_PLACEMENT_3D",
      "ADVANCED_FACE",
      "MANIFOLD_SOLID_BREP",
      "PRODUCT",
      "DATUM_FEATURE",
    ]) {
      assert.ok(labels.has(expected), `Expected completion for ${expected}`);
    }

    const filtered = getStepCompletions("DATA;\n#10 = CART", "DATA;\n#10 = CART".length);
    assert.ok(
      filtered.some((i) => i.label === "CARTESIAN_POINT" && i.insertText?.includes("CARTESIAN_POINT(")),
      "Should filter to CARTESIAN_POINT with snippet",
    );
  });

  test("getStepCompletions returns defined #id completions when typing '#'", () => {
    const textWithHash = `${sampleAssemblyStep.slice(0, sampleAssemblyStep.indexOf("ENDSEC;\nEND-ISO"))}#99 = AXIS2_PLACEMENT_3D('',#`;
    const items = getStepCompletions(textWithHash, textWithHash.length);
    assert.ok(items.length >= 10, "Should list defined #id entities");
    assert.ok(
      items.some((i) => i.label === "#41" && i.detail?.includes("CARTESIAN_POINT")),
      "Should include #41 CARTESIAN_POINT",
    );
    assert.ok(
      items.some((i) => i.label === "#70" && i.detail?.includes("DATUM_FEATURE")),
      "Should include #70 DATUM_FEATURE",
    );

    const filteredHash = getStepCompletions(`${textWithHash}4`, textWithHash.length + 1);
    assert.ok(
      filteredHash.every((i) => i.label.startsWith("#4")),
      "Should filter #id completions by typed digits",
    );
  });

  test("getStepCodeActions fixes missing ISO-10303-21 framing and creates stubs for unresolved #id", () => {
    const brokenStep = `HEADER;
FILE_SCHEMA(('AP242'));
ENDSEC;
DATA;
#10 = CARTESIAN_POINT('',(0.0,0.0,0.0));
#20 = AXIS2_PLACEMENT_3D('',#10,#999,#999);
ENDSEC;
`;
    const diags = lintStepContent(brokenStep);
    const actions = getStepCodeActions(brokenStep, diags, "file:///broken.step");
    assert.ok(
      actions.some((a) => a.title.includes("ISO-10303-21;") && !a.title.includes("END-")),
      "Should provide quickfix for missing opening ISO-10303-21;",
    );
    assert.ok(
      actions.some((a) => a.title.includes("END-ISO-10303-21;")),
      "Should provide quickfix for missing closing END-ISO-10303-21;",
    );
    const stubAction = actions.find((a) => a.title.includes("#999"));
    assert.ok(stubAction, "Should provide stub creation quickfix for unresolved #999");
    const edit = stubAction.edit.changes["file:///broken.step"]?.[0];
    assert.ok(edit, "Should attach workspace edit for URI");
    assert.ok(edit.newText.includes("#999 = DIRECTION("), `Expected inferred DIRECTION stub, got: ${edit.newText}`);
  });

  test("buildStepDiagram produces X6 DiagramData with PRODUCT/NAUO hierarchy, B-Rep bodies, and PMI/GD&T", () => {
    const diagram = buildStepDiagram(sampleAssemblyStep);
    assert.equal(diagram.className, "Gearbox_Asm");
    assert.ok(diagram.coordinateSystem.width >= 800);
    assert.ok(diagram.coordinateSystem.height >= 500);

    const nodeIds = new Set(diagram.nodes.map((n) => n.id));
    assert.ok(nodeIds.has("product_10"), "Should include top-level assembly PRODUCT #10");
    assert.ok(nodeIds.has("product_20"), "Should include child part PRODUCT #20");
    assert.ok(nodeIds.has("brep_30"), "Should include MANIFOLD_SOLID_BREP #30");
    assert.ok(nodeIds.has("pmi_70"), "Should include DATUM_FEATURE #70");
    assert.ok(nodeIds.has("tol_73"), "Should include FLATNESS_TOLERANCE #73");
    assert.ok(nodeIds.has("tol_74"), "Should include POSITION_TOLERANCE #74");

    const brepNode = diagram.nodes.find((n) => n.id === "brep_30");
    assert.equal(brepNode?.data?.["faceCount"], 6, "B-Rep node should report 6 faces");

    assert.ok(
      diagram.edges.some((e) => e.source.cell === "product_10" && e.target.cell === "product_20"),
      "Should link parent assembly #10 to child part #20 via NAUO edge",
    );
    assert.ok(
      diagram.edges.some((e) => e.source.cell === "product_20" && e.target.cell === "brep_30"),
      "Should link part #20 to B-Rep solid #30",
    );
  });

  test("extractStepPmiEntries extracts DATUM_FEATURE and *_TOLERANCE rows with datums and values", () => {
    const pmi = extractStepPmiEntries(sampleAssemblyStep);
    const datumFeat = pmi.find((r) => r.id === "#70");
    assert.ok(datumFeat && datumFeat.type === "DATUM_FEATURE");
    assert.equal(datumFeat.name, "Datum_A");

    const flatness = pmi.find((r) => r.id === "#73");
    assert.ok(flatness && flatness.type === "FLATNESS_TOLERANCE");
    assert.equal(flatness.value, "0.05 mm");

    const posTol = pmi.find((r) => r.id === "#74");
    assert.ok(posTol && posTol.type === "POSITION_TOLERANCE");
    assert.equal(posTol.value, "0.1 mm");
    assert.ok(posTol.referencedDatums.includes("A"), "Should resolve referenced datum A via DATUM_SYSTEM #72");
  });
});
