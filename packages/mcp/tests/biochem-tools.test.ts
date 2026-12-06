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

describe("MCP Bio & Chemical Engineering Tools", () => {
  const ctx: ServerContext = { current: null, workspaceRoot: process.cwd() } as ServerContext;
  const server = createModelScriptMcpServer(ctx);
  const tools = (server as unknown as { _registeredTools: RegisteredToolMap })._registeredTools;

  it("registers all 6 biochem MCP tools", () => {
    for (const name of [
      "biochem_check_balance",
      "biochem_pt_flash",
      "biochem_estimate_properties",
      "biochem_run_dfba",
      "biochem_validate_omex_petab",
      "biochem_parse_dexpi_batch",
    ]) {
      assert.ok(tools[name], `Missing MCP tool: ${name}`);
    }
  });

  it("biochem_check_balance verifies atom/charge conservation and analyzes stoichiometry", async () => {
    const res = await tools["biochem_check_balance"]!.handler({
      reactions: [
        {
          name: "glycolysis_net",
          reactants: { glc: 1 },
          products: { pyr: 2, H2: 2 },
        },
        {
          name: "bad_rxn",
          reactants: { glc: 1 },
          products: { pyr: 1 },
        },
      ],
      formulas: {
        glc: "C6H12O6",
        pyr: "C3H4O3",
        H2: "H2",
      },
    });
    assert.ok(!res.isError);
    const data = JSON.parse(res.content[0]!.text);
    assert.equal(data.balance.balanced, false);
    assert.deepEqual(data.balance.imbalancedIndices, [1]);
    assert.equal(data.balance.results[0].balanced, true);
    assert.equal(data.stoichiometry.numReactions, 2);
    assert.ok(data.stoichiometry.rank >= 1);
  });

  it("biochem_pt_flash solves isothermal PR flash for n-pentane/n-hexane", async () => {
    const res = await tools["biochem_pt_flash"]!.handler({
      components: [
        { name: "n-pentane", Tc: 469.7, Pc: 3370000, omega: 0.251 },
        { name: "n-hexane", Tc: 507.6, Pc: 3025000, omega: 0.301 },
      ],
      feedZ: [0.5, 0.5],
      T: 350,
      P: 220000,
      model: "PR",
    });
    assert.ok(!res.isError);
    const data = JSON.parse(res.content[0]!.text);
    assert.equal(data.converged, true);
    assert.equal(data.phase, "two-phase");
    assert.ok(data.vaporFraction > 0.05 && data.vaporFraction < 0.95);
    assert.equal(data.x.length, 2);
    assert.equal(data.y.length, 2);
    const z0 = (1 - data.vaporFraction) * data.x[0] + data.vaporFraction * data.y[0];
    assert.ok(Math.abs(z0 - 0.5) < 1e-6);
  });

  it("biochem_estimate_properties estimates Joback properties from SMILES", async () => {
    const res = await tools["biochem_estimate_properties"]!.handler({
      smiles: "CCO",
    });
    assert.ok(!res.isError);
    const data = JSON.parse(res.content[0]!.text);
    assert.ok(data.Tb > 300 && data.Tb < 420);
    assert.ok(data.Tc > data.Tb);
    assert.ok(data.Pc > 1e6);
    assert.equal(data.cpCoeffs.length, 4);
  });

  it("biochem_run_dfba simulates fed-batch bioreactor growth", async () => {
    // 2 metabolites (S, P), 3 reactions: v0=uptake (neg=uptake), v1=growth, v2=secretion
    const res = await tools["biochem_run_dfba"]!.handler({
      stoichiometry: [
        [-1, -2, 0], // S balance: -v_uptake - 2*mu = 0 (negative v_uptake = substrate uptake)
        [0, 1, -1], // P balance: mu - v_secretion = 0
      ],
      lowerBounds: [-10, 0, 0],
      upperBounds: [0, 2, 10],
      objective: [0, 1, 0],
      biomassFluxIndex: 1,
      initialBiomass: 0.5,
      initialVolume: 1.0,
      feedRate: 0.05,
      metabolites: [
        {
          name: "glucose",
          exchangeFluxIndex: 0,
          initialConcentration: 20,
          feedConcentration: 50,
          vmax: 4,
          km: 0.5,
          isSubstrate: true,
        },
        {
          name: "product",
          exchangeFluxIndex: 2,
          initialConcentration: 0,
        },
      ],
      tEnd: 2.0,
      dt: 0.25,
    });
    assert.ok(!res.isError);
    const data = JSON.parse(res.content[0]!.text);
    assert.ok(data.feasibleSteps > 0);
    assert.ok(data.biomass[data.biomass.length - 1] > 0.5);
    assert.ok(data.volume[data.volume.length - 1] > 1.0);
    assert.ok(data.metabolites.product[data.metabolites.product.length - 1] > 0);
  });

  it("biochem_validate_omex_petab validates both OMEX manifests and PEtab problems", async () => {
    const manifestXml = `<?xml version="1.0" encoding="UTF-8"?>
<omexManifest xmlns="http://identifiers.org/combine.specifications/omex-manifest">
  <content location="./model.xml" format="https://identifiers.org/combine.specifications/sbml" master="true"/>
  <content location="./sim.sedml" format="https://identifiers.org/combine.specifications/sed-ml" master="false"/>
</omexManifest>`;
    const omexRes = await tools["biochem_validate_omex_petab"]!.handler({
      mode: "omex",
      manifestXml,
      files: {
        "model.xml": "<sbml/>",
        "sim.sedml": "<sedML/>",
      },
    });
    assert.ok(!omexRes.isError);
    const omexData = JSON.parse(omexRes.content[0]!.text);
    assert.equal(omexData.validation.valid, true);
    assert.equal(omexData.entryCount, 2);

    const petabRes = await tools["biochem_validate_omex_petab"]!.handler({
      mode: "petab",
      parametersTsv:
        "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate\nk1\tlog10\t1e-3\t1e2\t1.0\t1\n",
      conditionsTsv: "conditionId\ncond1\n",
      observablesTsv: "observableId\tobservableFormula\tnoiseFormula\tnoiseDistribution\nobsA\tA\t0.1\tnormal\n",
      measurementsTsv: "observableId\tsimulationConditionId\ttime\tmeasurement\nobsA\tcond1\t0\t1.0\n",
    });
    assert.ok(!petabRes.isError);
    const petabData = JSON.parse(petabRes.content[0]!.text);
    assert.equal(petabData.validation.valid, true);
    assert.equal(petabData.counts.measurements, 1);
  });

  it("biochem_parse_dexpi_batch parses DEXPI XML and validates BatchML recipes", async () => {
    const dexpiXml = `<PlantModel>
  <PlantInformation SchemaVersion="4.1.0" OriginatingSystem="ModelScript"/>
  <Equipment ID="eq1" TagName="R-101" ComponentClass="Reactor">
    <Nozzle ID="noz1" TagName="N1" ComponentClass="Nozzle"/>
  </Equipment>
  <PipingNetworkSystem ID="sys1">
    <PipingNetworkSegment ID="seg1" TagName="P-101" ComponentClass="PipingNetworkSegment">
      <Connection FromID="eq1" ToID="eq2"/>
    </PipingNetworkSegment>
  </PipingNetworkSystem>
  <ProcessInstrumentationFunction ID="inst1" TagName="TIC-101" ComponentClass="ProcessInstrumentationFunction"/>
</PlantModel>`;

    const dexpiRes = await tools["biochem_parse_dexpi_batch"]!.handler({
      kind: "dexpi",
      xml: dexpiXml,
    });
    assert.ok(!dexpiRes.isError);
    const dexpiData = JSON.parse(dexpiRes.content[0]!.text);
    assert.equal(dexpiData.model.equipment.length, 1);
    assert.equal(dexpiData.model.equipment[0].tagName, "R-101");

    const batchXml = `<MasterRecipe ID="MR-1">
  <UnitProcedure ID="UP-1" EquipmentClassID="ReactorClass" isStart="true">
    <Operation ID="OP-1" isStart="true">
      <Phase ID="PH-1" isStart="true"/>
      <Phase ID="PH-2" isEnd="true"/>
      <Transition ID="TR-1" FromID="PH-1" ToID="PH-2"/>
    </Operation>
  </UnitProcedure>
</MasterRecipe>`;

    const batchRes = await tools["biochem_parse_dexpi_batch"]!.handler({
      kind: "batchml",
      xml: batchXml,
      availableEquipmentClasses: ["ReactorClass"],
    });
    assert.ok(!batchRes.isError);
    const batchData = JSON.parse(batchRes.content[0]!.text);
    assert.equal(batchData.validation.valid, true);
    assert.equal(batchData.recipe.unitProcedures.length, 1);
  });
});
