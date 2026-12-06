// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  ThermoMLErrorCode,
  executeThermoMLAction,
  getThermoMLDocumentSymbols,
  getThermoMLHover,
  lintThermoML,
  lowerThermoMLToDae,
  parseThermoML,
  thermomlLanguage,
  validateThermoML,
} from "../src/index.js";

const VALID_THERMOML_DOC = `<?xml version="1.0" encoding="UTF-8"?>
<DataReport xmlns="http://www.iupac.org/namespaces/ThermoML">
  <Version>
    <nVersionMajor>2</nVersionMajor>
    <nVersionMinor>0</nVersionMinor>
  </Version>
  <Citation>
    <sTitle>Density of Water + Ethanol Mixtures</sTitle>
    <sAuthor>A. Researcher</sAuthor>
    <sPubName>J. Chem. Eng. Data</sPubName>
    <yrPubYr>2024</yrPubYr>
    <sDOI>10.1021/je.2024.0001</sDOI>
  </Citation>
  <Compound>
    <RegNum><nOrgNum>1</nOrgNum></RegNum>
    <sStandardInChIKey>XLYOFNOQVPJJNP-UHFFFAOYSA-N</sStandardInChIKey>
    <sCommonName>water</sCommonName>
    <sFormulaMolec>H2O</sFormulaMolec>
  </Compound>
  <Compound>
    <RegNum><nOrgNum>2</nOrgNum></RegNum>
    <sStandardInChIKey>LFQSCWFLJHTTHZ-UHFFFAOYSA-N</sStandardInChIKey>
    <sCommonName>ethanol</sCommonName>
    <sFormulaMolec>C2H6O</sFormulaMolec>
  </Compound>
  <PureOrMixtureData>
    <nPureOrMixtureDataNumber>1</nPureOrMixtureDataNumber>
    <Component><RegNum><nOrgNum>1</nOrgNum></RegNum><nSampleNm>1</nSampleNm></Component>
    <Component><RegNum><nOrgNum>2</nOrgNum></RegNum><nSampleNm>1</nSampleNm></Component>
    <Property>
      <nPropNumber>1</nPropNumber>
      <Property-MethodID>
        <PropertyGroup>
          <VolumetricProp>
            <ePropName>Mass density, kg/m3</ePropName>
          </VolumetricProp>
        </PropertyGroup>
      </Property-MethodID>
      <PropPhaseID><ePropPhase>Liquid</ePropPhase></PropPhaseID>
      <CombinedUncertainty>
        <nCombUncertAssessNum>1</nCombUncertAssessNum>
        <nCombUncertLevOfConfid>95</nCombUncertLevOfConfid>
      </CombinedUncertainty>
    </Property>
    <Variable>
      <nVarNumber>1</nVarNumber>
      <VariableID>
        <VariableType><eTemperature>Temperature, K</eTemperature></VariableType>
      </VariableID>
      <VarPhaseID><eVarPhase>Liquid</eVarPhase></VarPhaseID>
    </Variable>
    <Variable>
      <nVarNumber>2</nVarNumber>
      <VariableID>
        <VariableType><ePressure>Pressure, kPa</ePressure></VariableType>
      </VariableID>
      <VarPhaseID><eVarPhase>Liquid</eVarPhase></VarPhaseID>
    </Variable>
    <Variable>
      <nVarNumber>3</nVarNumber>
      <VariableID>
        <VariableType><eComponentComposition>Mole fraction</eComponentComposition></VariableType>
        <RegNum><nOrgNum>1</nOrgNum></RegNum>
      </VariableID>
      <VarPhaseID><eVarPhase>Liquid</eVarPhase></VarPhaseID>
    </Variable>
    <Variable>
      <nVarNumber>4</nVarNumber>
      <VariableID>
        <VariableType><eComponentComposition>Mole fraction</eComponentComposition></VariableType>
        <RegNum><nOrgNum>2</nOrgNum></RegNum>
      </VariableID>
      <VarPhaseID><eVarPhase>Liquid</eVarPhase></VarPhaseID>
    </Variable>
    <NumValues>
      <VariableValue><nVarNumber>1</nVarNumber><nVarValue>298.15</nVarValue></VariableValue>
      <VariableValue><nVarNumber>2</nVarNumber><nVarValue>101.325</nVarValue></VariableValue>
      <VariableValue><nVarNumber>3</nVarNumber><nVarValue>0.5</nVarValue></VariableValue>
      <VariableValue><nVarNumber>4</nVarNumber><nVarValue>0.5</nVarValue></VariableValue>
      <PropertyValue>
        <nPropNumber>1</nPropNumber>
        <nPropValue>887.2</nPropValue>
        <CombinedUncertainty>
          <nCombUncertAssessNum>1</nCombUncertAssessNum>
          <nCombExpandUncertValue>0.45</nCombExpandUncertValue>
        </CombinedUncertainty>
      </PropertyValue>
    </NumValues>
  </PureOrMixtureData>
</DataReport>`;

test("ThermoML Parser: parses Compound, PureOrMixtureData, Property, Variable, NumValues, and uncertainty", () => {
  const doc = parseThermoML(VALID_THERMOML_DOC, "water_ethanol.thermoml");
  const r = doc.report;

  assert.equal(r.hasDataReportElement, true);
  assert.equal(r.versionMajor, 2);
  assert.equal(r.citation.title, "Density of Water + Ethanol Mixtures");
  assert.equal(r.compounds.length, 2);
  assert.equal(r.compounds[0]!.commonNames[0], "water");
  assert.equal(r.compounds[0]!.formula, "H2O");
  assert.equal(r.compounds[1]!.orgNum, 2);

  assert.equal(r.pureOrMixtureData.length, 1);
  const ds = r.pureOrMixtureData[0]!;
  assert.equal(ds.dataNumber, 1);
  assert.equal(ds.components.length, 2);
  assert.equal(ds.properties.length, 1);
  assert.equal(ds.properties[0]!.propName, "Mass density, kg/m3");
  assert.equal(ds.properties[0]!.phase, "Liquid");
  assert.equal(ds.variables.length, 4);
  assert.equal(ds.variables[0]!.varKind, "temperature");
  assert.equal(ds.variables[1]!.varKind, "pressure");
  assert.equal(ds.variables[2]!.varKind, "mole-fraction");
  assert.equal(ds.numValues.length, 1);
  assert.equal(ds.numValues[0]!.propertyValues[0]!.value, 887.2);
  assert.equal(ds.numValues[0]!.propertyValues[0]!.uncertainty, 0.45);
  assert.equal(thermomlLanguage.name, "thermoml");
});

test("ThermoML Linter: returns 0 diagnostics on valid ThermoML document", () => {
  const doc = parseThermoML(VALID_THERMOML_DOC);
  const diags = lintThermoML(doc);
  assert.equal(diags.length, 0);
});

test("ThermoML Linter: detects missing compound refs, negative T/P, and invalid mole fraction sums", () => {
  const flawed = `<?xml version="1.0" encoding="UTF-8"?>
<DataReport>
  <Compound><RegNum><nOrgNum>1</nOrgNum></RegNum><sCommonName>water</sCommonName></Compound>
  <PureOrMixtureData>
    <nPureOrMixtureDataNumber>1</nPureOrMixtureDataNumber>
    <Component><RegNum><nOrgNum>1</nOrgNum></RegNum></Component>
    <Component><RegNum><nOrgNum>99</nOrgNum></RegNum></Component>
    <Property>
      <nPropNumber>1</nPropNumber>
      <Property-MethodID><PropertyGroup><VolumetricProp><ePropName>Mass density, kg/m3</ePropName></VolumetricProp></PropertyGroup></Property-MethodID>
    </Property>
    <Variable>
      <nVarNumber>1</nVarNumber>
      <VariableID><VariableType><eTemperature>Temperature, K</eTemperature></VariableType></VariableID>
    </Variable>
    <Variable>
      <nVarNumber>2</nVarNumber>
      <VariableID><VariableType><ePressure>Pressure, kPa</ePressure></VariableType></VariableID>
    </Variable>
    <Variable>
      <nVarNumber>3</nVarNumber>
      <VariableID>
        <VariableType><eComponentComposition>Mole fraction</eComponentComposition></VariableType>
        <RegNum><nOrgNum>1</nOrgNum></RegNum>
      </VariableID>
    </Variable>
    <Variable>
      <nVarNumber>4</nVarNumber>
      <VariableID>
        <VariableType><eComponentComposition>Mole fraction</eComponentComposition></VariableType>
        <RegNum><nOrgNum>99</nOrgNum></RegNum>
      </VariableID>
    </Variable>
    <NumValues>
      <VariableValue><nVarNumber>1</nVarNumber><nVarValue>-5.0</nVarValue></VariableValue>
      <VariableValue><nVarNumber>2</nVarNumber><nVarValue>-10.0</nVarValue></VariableValue>
      <VariableValue><nVarNumber>3</nVarNumber><nVarValue>0.7</nVarValue></VariableValue>
      <VariableValue><nVarNumber>4</nVarNumber><nVarValue>0.6</nVarValue></VariableValue>
      <PropertyValue><nPropNumber>1</nPropNumber><nPropValue>900.0</nPropValue></PropertyValue>
    </NumValues>
  </PureOrMixtureData>
</DataReport>`;

  const doc = parseThermoML(flawed);
  const diags = lintThermoML(doc);

  assert.ok(diags.some((d) => d.code === ThermoMLErrorCode.MISSING_COMPOUND_REF.code));
  assert.ok(diags.some((d) => d.code === ThermoMLErrorCode.NEGATIVE_TEMPERATURE.code));
  assert.ok(diags.some((d) => d.code === ThermoMLErrorCode.NEGATIVE_PRESSURE.code));
  assert.ok(diags.some((d) => d.code === ThermoMLErrorCode.INVALID_MOLE_FRACTION_SUM.code));
});

test("ThermoML Linter: detects missing DataReport root element", () => {
  const doc = parseThermoML(`<?xml version="1.0"?><InvalidRoot/>`);
  const diags = lintThermoML(doc);
  assert.equal(diags.length, 1);
  assert.equal(diags[0]!.code, ThermoMLErrorCode.MISSING_DATA_REPORT.code);
});

test("ThermoML DAE Lowering: lowers observables and uncertainty bounds into structurally square DAEBuilder", () => {
  const doc = parseThermoML(VALID_THERMOML_DOC);
  const dae = lowerThermoMLToDae(doc);

  assert.notEqual(dae.lookupVariable("obs_d1_p1_pt1"), -1);
  assert.notEqual(dae.lookupVariable("nom_d1_p1_pt1"), -1);
  assert.notEqual(dae.lookupVariable("unc_d1_p1_pt1"), -1);
  assert.notEqual(dae.lookupVariable("lb_d1_p1_pt1"), -1);
  assert.notEqual(dae.lookupVariable("ub_d1_p1_pt1"), -1);
  assert.notEqual(dae.lookupVariable("var_d1_v1_pt1"), -1);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");
});

test("ThermoML LSP: validateThermoML, getThermoMLDocumentSymbols, getThermoMLHover, and actions work", async () => {
  assert.equal(validateThermoML(VALID_THERMOML_DOC).length, 0);

  const symbols = getThermoMLDocumentSymbols(VALID_THERMOML_DOC);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.equal(root.name, "Density of Water + Ethanol Mixtures");
  assert.ok(root.children && root.children.length >= 3);
  assert.ok(root.children.some((c) => c.name === "water"));
  assert.ok(root.children.some((c) => c.name === "ethanol"));
  assert.ok(root.children.some((c) => c.name === "PureOrMixtureData #1"));

  const lines = VALID_THERMOML_DOC.split("\n");
  const waterLine = lines.findIndex((l) => l.includes("<sCommonName>water</sCommonName>"));
  assert.ok(waterLine >= 0);
  const hover = getThermoMLHover(VALID_THERMOML_DOC, { line: waterLine, character: 10 });
  assert.ok(hover);
  assert.ok(hover.contents.value.includes("water"));
  assert.ok(hover.contents.value.includes("H2O"));

  const daeSummary = (await executeThermoMLAction("thermoml_to_dae", VALID_THERMOML_DOC)) as {
    modelName: string;
    variableCount: number;
    equationCount: number;
  };
  assert.equal(daeSummary.modelName, "Density of Water + Ethanol Mixtures");
  assert.equal(daeSummary.variableCount, daeSummary.equationCount);
  assert.ok(daeSummary.variableCount >= 10);
});
