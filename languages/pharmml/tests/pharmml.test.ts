// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  PharmmlErrorCode,
  executePharmmlAction,
  getPharmmlDocumentSymbols,
  getPharmmlHover,
  lintPharmml,
  lowerPharmmlToDae,
  parsePharmml,
  pharmmlLanguage,
  validatePharmml,
} from "../src/index.js";

const VALID_PHARMML_PK = `<?xml version="1.0" encoding="UTF-8"?>
<PharmML xmlns="http://www.pharmml.org/pharmml/0.8/PharmML" writtenVersion="0.8.1">
  <ct:Name>OneCompOralPK</ct:Name>
  <ModelDefinition xmlns="http://www.pharmml.org/pharmml/0.8/ModelDefinition" id="OneCompOralPK">
    <VariabilityModel blkId="vm_err" type="residualError">
      <Level symbId="ruv"/>
    </VariabilityModel>
    <VariabilityModel blkId="vm_param" type="parameterVariability">
      <Level symbId="indiv"/>
    </VariabilityModel>
    <ParameterModel blkId="pm">
      <PopulationParameter symbId="KA">
        <ct:Assign><ct:Real>1.2</ct:Real></ct:Assign>
      </PopulationParameter>
      <PopulationParameter symbId="CL">
        <ct:Assign><ct:Real>5.0</ct:Real></ct:Assign>
      </PopulationParameter>
      <PopulationParameter symbId="V">
        <ct:Assign><ct:Real>40.0</ct:Real></ct:Assign>
      </PopulationParameter>
      <PopulationParameter symbId="sigma">
        <ct:Assign><ct:Real>0.1</ct:Real></ct:Assign>
      </PopulationParameter>
      <RandomVariable symbId="eta_CL">
        <ct:VariabilityReference><ct:SymbRef symbIdRef="indiv"/></ct:VariabilityReference>
        <Distribution>
          <Normal>
            <Mean><ct:Assign><ct:Real>0.0</ct:Real></ct:Assign></Mean>
          </Normal>
        </Distribution>
      </RandomVariable>
    </ParameterModel>
    <StructuralModel blkId="sm">
      <DerivativeVariable symbId="Ad" symbolType="real">
        <ct:Assign>
          <math:Uniop op="minus">
            <math:Binop op="times">
              <ct:SymbRef symbIdRef="KA"/>
              <ct:SymbRef symbIdRef="Ad"/>
            </math:Binop>
          </math:Uniop>
        </ct:Assign>
        <ct:IndependentVariable><ct:SymbRef symbIdRef="t"/></ct:IndependentVariable>
        <ct:InitialCondition>
          <ct:InitialValue><ct:Assign><ct:Real>100.0</ct:Real></ct:Assign></ct:InitialValue>
        </ct:InitialCondition>
      </DerivativeVariable>
      <DerivativeVariable symbId="Ac" symbolType="real">
        <ct:Assign>
          <math:Binop op="minus">
            <math:Binop op="times">
              <ct:SymbRef symbIdRef="KA"/>
              <ct:SymbRef symbIdRef="Ad"/>
            </math:Binop>
            <math:Binop op="times">
              <math:Binop op="divide">
                <ct:SymbRef symbIdRef="CL"/>
                <ct:SymbRef symbIdRef="V"/>
              </math:Binop>
              <ct:SymbRef symbIdRef="Ac"/>
            </math:Binop>
          </math:Binop>
        </ct:Assign>
        <ct:IndependentVariable><ct:SymbRef symbIdRef="t"/></ct:IndependentVariable>
        <ct:InitialCondition>
          <ct:InitialValue><ct:Assign><ct:Real>0.0</ct:Real></ct:Assign></ct:InitialValue>
        </ct:InitialCondition>
      </DerivativeVariable>
      <Variable symbId="Cc" symbolType="real">
        <ct:Assign>
          <math:Binop op="divide">
            <ct:SymbRef symbIdRef="Ac"/>
            <ct:SymbRef symbIdRef="V"/>
          </math:Binop>
        </ct:Assign>
      </Variable>
    </StructuralModel>
    <ObservationModel blkId="om">
      <ContinuousData>
        <Standard symbId="Y">
          <Output><ct:SymbRef symbIdRef="Cc"/></Output>
          <ErrorModel><ct:Assign>sigma * Cc</ct:Assign></ErrorModel>
        </Standard>
      </ContinuousData>
    </ObservationModel>
  </ModelDefinition>
  <TrialDesign xmlns="http://www.pharmml.org/pharmml/0.8/TrialDesign">
    <Interventions>
      <Administration oid="oral_dose_1">
        <Bolus>
          <DoseAmount><ct:Assign><ct:Real>100.0</ct:Real></ct:Assign></DoseAmount>
          <DosingTimes><ct:Assign>0 24 48</ct:Assign></DosingTimes>
          <DoseTarget><ct:SymbRef symbIdRef="Ad"/></DoseTarget>
        </Bolus>
      </Administration>
    </Interventions>
    <Arms>
      <Arm oid="arm1" size="30">
        <InterventionSequence>
          <InterventionList><InterventionRef oidRef="oral_dose_1"/></InterventionList>
        </InterventionSequence>
        <ObservationTimes>0 1 2 4 8 12 24</ObservationTimes>
      </Arm>
    </Arms>
  </TrialDesign>
</PharmML>`;

test("PharmML Language: exports valid language definition metadata", () => {
  assert.equal(pharmmlLanguage.name, "pharmml");
  assert.ok(pharmmlLanguage.fileExtensions?.includes(".pharmml"));
});

test("PharmML Parser: parses StructuralModel, ParameterModel, VariabilityModel, ObservationModel, and TrialDesign", () => {
  const doc = parsePharmml(VALID_PHARMML_PK, "one_comp_pk.pharmml");
  assert.equal(doc.writtenVersion, "0.8.1");
  assert.equal(doc.name, "OneCompOralPK");

  const md = doc.modelDefinition;
  assert.equal(md.variabilityModels.length, 2);
  assert.equal(md.variabilityModels[0]?.type, "residualError");
  assert.equal(md.variabilityModels[1]?.levels[0]?.id, "indiv");

  assert.equal(md.parameterModels.length, 1);
  const pm = md.parameterModels[0]!;
  assert.equal(pm.parameters.get("KA")?.value, 1.2);
  assert.equal(pm.parameters.get("CL")?.value, 5.0);
  assert.equal(pm.parameters.get("V")?.value, 40.0);
  assert.equal(pm.parameters.get("eta_CL")?.variabilityLevelRef, "indiv");

  assert.equal(md.structuralModels.length, 1);
  const sm = md.structuralModels[0]!;
  const dvAd = sm.derivativeVariables.get("Ad");
  assert.ok(dvAd);
  assert.equal(dvAd.initialCondition, 100.0);
  assert.equal(dvAd.formula, "(-(KA * Ad))");

  const dvAc = sm.derivativeVariables.get("Ac");
  assert.ok(dvAc);
  assert.equal(dvAc.formula, "((KA * Ad) - ((CL / V) * Ac))");

  const varCc = sm.variables.get("Cc");
  assert.ok(varCc);
  assert.equal(varCc.formula, "(Ac / V)");

  assert.equal(md.observationModels.length, 1);
  const obsY = md.observationModels[0]?.observations.get("Y");
  assert.ok(obsY);
  assert.equal(obsY.outputRef, "Cc");

  assert.ok(doc.trialDesign);
  assert.equal(doc.trialDesign.arms.length, 1);
  assert.equal(doc.trialDesign.arms[0]?.size, 30);
  assert.deepEqual(doc.trialDesign.arms[0]?.observationTimes, [0, 1, 2, 4, 8, 12, 24]);

  const adm = doc.trialDesign.interventions.get("oral_dose_1");
  assert.ok(adm);
  assert.equal(adm.route, "bolus");
  assert.equal(adm.doseAmount, 100.0);
  assert.deepEqual(adm.dosingTimes, [0, 24, 48]);
});

test("PharmML Linter: valid model produces zero diagnostics", () => {
  const doc = parsePharmml(VALID_PHARMML_PK);
  const diags = lintPharmml(doc);
  assert.equal(diags.length, 0);
});

test("PharmML Linter: detects missing structural parameter, invalid variability level, and negative clearance/volume", () => {
  const flawedXml = `<?xml version="1.0" encoding="UTF-8"?>
<PharmML writtenVersion="0.8.1">
  <ModelDefinition id="FlawedPK">
    <VariabilityModel blkId="vm_bad" type="bogusVariabilityType">
      <Level symbId="occ" referenceLevel="missingParentLevel"/>
    </VariabilityModel>
    <ParameterModel blkId="pm">
      <PopulationParameter symbId="CL"><Assign><Real>-2.5</Real></Assign></PopulationParameter>
      <PopulationParameter symbId="V"><Assign><Real>0.0</Real></Assign></PopulationParameter>
      <RandomVariable symbId="eta_V" variabilityLevel="nonExistentLevel"/>
    </ParameterModel>
    <StructuralModel blkId="sm">
      <DerivativeVariable symbId="Ac" symbolType="real">
        <Assign>-(CL / V) * Ac + K_UNDECLARED</Assign>
        <IndependentVariable><SymbRef symbIdRef="t"/></IndependentVariable>
        <InitialCondition><InitialValue><Assign><Real>10</Real></Assign></InitialValue></InitialCondition>
      </DerivativeVariable>
    </StructuralModel>
  </ModelDefinition>
</PharmML>`;

  const doc = parsePharmml(flawedXml);
  const diags = lintPharmml(doc);

  assert.ok(
    diags.some(
      (d) => d.code === PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.code && d.message.includes("K_UNDECLARED"),
    ),
    "Expected MISSING_STRUCTURAL_PARAMETER for K_UNDECLARED",
  );
  assert.ok(
    diags.filter((d) => d.code === PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.code).length >= 2,
    "Expected INVALID_VARIABILITY_LEVEL diagnostics for bogus model type and unknown level references",
  );
  assert.ok(
    diags.some((d) => d.code === PharmmlErrorCode.NEGATIVE_CLEARANCE_OR_VOLUME.code && d.message.includes("CL")),
    "Expected NEGATIVE_CLEARANCE_OR_VOLUME for CL = -2.5",
  );
  assert.ok(
    diags.some((d) => d.code === PharmmlErrorCode.NEGATIVE_CLEARANCE_OR_VOLUME.code && d.message.includes("V")),
    "Expected NEGATIVE_CLEARANCE_OR_VOLUME for V = 0.0",
  );
});

test("PharmML DAE Lowering: compiles PK/PD ODEs and parameters into structurally square DAEBuilder", () => {
  const doc = parsePharmml(VALID_PHARMML_PK);
  const dae = lowerPharmmlToDae(doc);

  assert.ok(dae.variables().length >= 9);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");
  assert.notEqual(dae.lookupVariable("KA"), -1);
  assert.notEqual(dae.lookupVariable("CL"), -1);
  assert.notEqual(dae.lookupVariable("V"), -1);
  assert.notEqual(dae.lookupVariable("Ad"), -1);
  assert.notEqual(dae.lookupVariable("Ac"), -1);
  assert.notEqual(dae.lookupVariable("Cc"), -1);
  assert.notEqual(dae.lookupVariable("obs_Y"), -1);
  assert.notEqual(dae.lookupVariable("dose_oral_dose_1"), -1);
});

test("PharmML LSP: validatePharmml, getPharmmlDocumentSymbols, getPharmmlHover, and executePharmmlAction", async () => {
  assert.equal(validatePharmml(VALID_PHARMML_PK).length, 0);

  const symbols = getPharmmlDocumentSymbols(VALID_PHARMML_PK);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.equal(root.name, "OneCompOralPK");
  assert.ok(root.children && root.children.length >= 5);

  const lines = VALID_PHARMML_PK.split("\n");
  const clLine = lines.findIndex((l) => l.includes('symbId="CL"'));
  assert.ok(clLine >= 0);
  const hoverCl = getPharmmlHover(VALID_PHARMML_PK, { line: clLine, character: 28 });
  assert.ok(hoverCl);
  assert.ok(hoverCl.contents.value.includes("PharmML Parameter: **CL**"));
  assert.ok(hoverCl.contents.value.includes("5"));

  const acLine = lines.findIndex((l) => l.includes('symbId="Ac"'));
  assert.ok(acLine >= 0);
  const hoverAc = getPharmmlHover(VALID_PHARMML_PK, { line: acLine, character: 25 });
  assert.ok(hoverAc);
  assert.ok(hoverAc.contents.value.includes("PharmML DerivativeVariable: **Ac**"));

  const actionRes = (await executePharmmlAction("pharmml_to_dae", VALID_PHARMML_PK)) as {
    modelName: string;
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.modelName, "OneCompOralPK");
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
