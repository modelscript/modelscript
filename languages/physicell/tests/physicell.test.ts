// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  PhysiCellErrorCode,
  executePhysicellAction,
  getPhysicellDocumentSymbols,
  getPhysicellHover,
  lintPhysicell,
  lowerPhysicellToDae,
  parsePhysicell,
  physicellLanguage,
  validatePhysicell,
} from "../src/index.js";

const VALID_PHYSICELL_XML = `<?xml version="1.0" encoding="UTF-8"?>
<PhysiCell_settings version="devel-version">
  <domain>
    <x_min>-500</x_min>
    <x_max>500</x_max>
    <y_min>-500</y_min>
    <y_max>500</y_max>
    <z_min>-10</z_min>
    <z_max>10</z_max>
    <dx>20</dx>
    <dy>20</dy>
    <dz>20</dz>
    <use_2D>true</use_2D>
  </domain>
  <overall>
    <max_time units="min">7200</max_time>
    <time_units>min</time_units>
    <space_units>micron</space_units>
    <dt_diffusion units="min">0.01</dt_diffusion>
    <dt_mechanics units="min">0.1</dt_mechanics>
    <dt_phenotype units="min">6</dt_phenotype>
  </overall>
  <microenvironment_setup>
    <variable name="oxygen" units="mmHg" ID="0">
      <physical_parameter_set>
        <diffusion_coefficient units="micron^2/min">100000.0</diffusion_coefficient>
        <decay_rate units="1/min">0.1</decay_rate>
      </physical_parameter_set>
      <initial_condition units="mmHg">38.0</initial_condition>
      <Dirichlet_boundary_condition units="mmHg" enabled="true">38.0</Dirichlet_boundary_condition>
    </variable>
    <variable name="cytokine" units="dimensionless" ID="1">
      <physical_parameter_set>
        <diffusion_coefficient units="micron^2/min">555.56</diffusion_coefficient>
        <decay_rate units="1/min">0.05</decay_rate>
      </physical_parameter_set>
      <initial_condition units="dimensionless">0.0</initial_condition>
      <Dirichlet_boundary_condition units="dimensionless" enabled="false">0.0</Dirichlet_boundary_condition>
    </variable>
  </microenvironment_setup>
  <cell_definitions>
    <cell_definition name="tumor_cell" ID="0">
      <initial_population>250</initial_population>
      <phenotype>
        <cycle code="5" name="live">
          <phase_transition_rates units="1/min">
            <rate start_index="0" end_index="0" fixed_duration="false">0.00072</rate>
          </phase_transition_rates>
        </cycle>
        <death>
          <model code="100" name="apoptosis">
            <death_rate units="1/min">5.31667e-05</death_rate>
          </model>
          <model code="101" name="necrosis">
            <death_rate units="1/min">0.0</death_rate>
          </model>
        </death>
        <motility>
          <speed units="micron/min">0.5</speed>
          <persistence_time units="min">5.0</persistence_time>
          <migration_bias units="dimensionless">0.2</migration_bias>
          <options>
            <enabled>true</enabled>
            <use_2D>true</use_2D>
            <chemotaxis>
              <enabled>true</enabled>
              <substrate>oxygen</substrate>
            </chemotaxis>
          </options>
        </motility>
        <secretion>
          <substrate name="oxygen">
            <secretion_rate units="1/min">0.0</secretion_rate>
            <secretion_target units="substrate density">1.0</secretion_target>
            <uptake_rate units="1/min">10.0</uptake_rate>
          </substrate>
          <substrate name="cytokine">
            <secretion_rate units="1/min">0.25</secretion_rate>
            <secretion_target units="substrate density">1.0</secretion_target>
            <uptake_rate units="1/min">0.0</uptake_rate>
          </substrate>
        </secretion>
      </phenotype>
    </cell_definition>
  </cell_definitions>
  <user_parameters>
    <tumor_radius type="double" units="micron">250.0</tumor_radius>
  </user_parameters>
</PhysiCell_settings>`;

test("PhysiCell Parser: parses domain, overall, microenvironment substrates, and cell definitions", () => {
  const doc = parsePhysicell(VALID_PHYSICELL_XML, "PhysiCell_settings.xml");

  assert.equal(doc.hasPhysiCellRoot, true);
  assert.equal(doc.domain?.xMin, -500);
  assert.equal(doc.domain?.xMax, 500);
  assert.equal(doc.domain?.dx, 20);
  assert.equal(doc.domain?.use2D, true);

  assert.equal(doc.overall?.maxTime, 7200);
  assert.equal(doc.overall?.dtDiffusion, 0.01);
  assert.equal(doc.overall?.dtMechanics, 0.1);
  assert.equal(doc.overall?.dtPhenotype, 6);

  assert.equal(doc.substrates.length, 2);
  const oxygen = doc.substrates[0]!;
  assert.equal(oxygen.name, "oxygen");
  assert.equal(oxygen.diffusionCoefficient, 100000.0);
  assert.equal(oxygen.decayRate, 0.1);
  assert.equal(oxygen.initialCondition, 38.0);
  assert.equal(oxygen.dirichletBoundaryEnabled, true);

  assert.equal(doc.cellDefinitions.length, 1);
  const cell = doc.cellDefinitions[0]!;
  assert.equal(cell.name, "tumor_cell");
  assert.equal(cell.cycle?.phaseTransitionRates[0]?.rate, 0.00072);
  assert.equal(cell.deathModels.length, 2);
  assert.equal(cell.motility?.speed, 0.5);
  assert.equal(cell.motility?.chemotaxisSubstrate, "oxygen");
  assert.equal(cell.secretions.length, 2);
  assert.equal(doc.userParameters.get("tumor_radius")?.numericValue, 250.0);
  assert.equal(physicellLanguage.name, "physicell");
});

test("PhysiCell Linter: returns 0 diagnostics on valid PhysiCell XML", () => {
  const doc = parsePhysicell(VALID_PHYSICELL_XML);
  const diags = lintPhysicell(doc);
  assert.equal(diags.length, 0);
});

test("PhysiCell Linter: detects negative diffusion/decay, invalid domain bounds, non-positive dt, and negative cell rates", () => {
  const flawed = `<?xml version="1.0" encoding="UTF-8"?>
<PhysiCell_settings>
  <domain>
    <x_min>200</x_min>
    <x_max>100</x_max>
    <y_min>-100</y_min>
    <y_max>100</y_max>
    <use_2D>true</use_2D>
  </domain>
  <overall>
    <dt_diffusion>0</dt_diffusion>
    <dt_mechanics>-0.1</dt_mechanics>
    <dt_phenotype>6</dt_phenotype>
  </overall>
  <microenvironment_setup>
    <variable name="oxygen" ID="0">
      <physical_parameter_set>
        <diffusion_coefficient>-10.0</diffusion_coefficient>
        <decay_rate>-0.5</decay_rate>
      </physical_parameter_set>
    </variable>
    <variable name="oxygen" ID="1">
      <physical_parameter_set>
        <diffusion_coefficient>100.0</diffusion_coefficient>
        <decay_rate>0.1</decay_rate>
      </physical_parameter_set>
    </variable>
  </microenvironment_setup>
  <cell_definitions>
    <cell_definition name="bad_cell" ID="0">
      <phenotype>
        <death>
          <model name="apoptosis">
            <death_rate>-0.01</death_rate>
          </model>
        </death>
        <secretion>
          <substrate name="missing_substrate">
            <secretion_rate>1.0</secretion_rate>
          </substrate>
        </secretion>
      </phenotype>
    </cell_definition>
  </cell_definitions>
</PhysiCell_settings>`;

  const doc = parsePhysicell(flawed);
  const diags = lintPhysicell(doc);

  assert.ok(diags.some((d) => d.code === PhysiCellErrorCode.INVALID_DOMAIN_BOUNDS.code));
  assert.ok(diags.some((d) => d.code === PhysiCellErrorCode.NON_POSITIVE_DT.code));
  assert.ok(diags.some((d) => d.code === PhysiCellErrorCode.NEGATIVE_DIFFUSION_COEFFICIENT.code));
  assert.ok(diags.some((d) => d.code === PhysiCellErrorCode.NEGATIVE_DECAY_RATE.code));
  assert.ok(diags.some((d) => d.code === PhysiCellErrorCode.DUPLICATE_SUBSTRATE_ID.code));
  assert.ok(diags.some((d) => d.code === PhysiCellErrorCode.NEGATIVE_CELL_RATE.code));
  assert.ok(diags.some((d) => d.code === PhysiCellErrorCode.UNDEFINED_SECRETION_SUBSTRATE.code));
});

test("PhysiCell Linter: detects missing PhysiCell root element", () => {
  const doc = parsePhysicell(`<?xml version="1.0"?><InvalidRoot/>`);
  const diags = lintPhysicell(doc);
  assert.equal(diags.length, 1);
  assert.equal(diags[0]!.code, PhysiCellErrorCode.MISSING_PHYSICELL_ROOT.code);
});

test("PhysiCell DAE Lowering: lowers substrate diffusion/decay and cell population ODEs into square DAEBuilder", () => {
  const doc = parsePhysicell(VALID_PHYSICELL_XML);
  const dae = lowerPhysicellToDae(doc);

  assert.notEqual(dae.lookupVariable("C_oxygen"), -1);
  assert.notEqual(dae.lookupVariable("D_oxygen"), -1);
  assert.notEqual(dae.lookupVariable("lambda_oxygen"), -1);
  assert.notEqual(dae.lookupVariable("C_cytokine"), -1);
  assert.notEqual(dae.lookupVariable("N_tumor_cell"), -1);
  assert.notEqual(dae.lookupVariable("r_growth_tumor_cell"), -1);
  assert.notEqual(dae.lookupVariable("r_death_tumor_cell"), -1);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");
});

test("PhysiCell LSP: validatePhysicell, symbols, hover, and actions work", async () => {
  assert.equal(validatePhysicell(VALID_PHYSICELL_XML).length, 0);

  const symbols = getPhysicellDocumentSymbols(VALID_PHYSICELL_XML);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.equal(root.name, "PhysiCell_settings");
  assert.ok(root.children?.some((c) => c.name === "oxygen"));
  assert.ok(root.children?.some((c) => c.name === "tumor_cell"));

  const lines = VALID_PHYSICELL_XML.split("\n");
  const oxygenLine = lines.findIndex((l) => l.includes('name="oxygen"'));
  assert.ok(oxygenLine >= 0);
  const hover = getPhysicellHover(VALID_PHYSICELL_XML, { line: oxygenLine, character: 10 });
  assert.ok(hover);
  assert.ok(hover.contents.value.includes("oxygen"));
  assert.ok(hover.contents.value.includes("100000"));

  const summary = (await executePhysicellAction("physicell_to_dae", VALID_PHYSICELL_XML)) as {
    modelName: string;
    variableCount: number;
    equationCount: number;
  };
  assert.equal(summary.modelName, "PhysiCell_settings");
  assert.equal(summary.variableCount, summary.equationCount);
  assert.ok(summary.variableCount >= 10);
});
