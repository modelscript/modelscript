// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  BatchmlErrorCode,
  batchmlLanguage,
  executeBatchmlAction,
  getBatchmlDocumentSymbols,
  getBatchmlHover,
  lintBatchml,
  lowerBatchmlToDae,
  parseBatchml,
  validateBatchml,
} from "../src/index.js";

const VALID_BATCHML_RECIPE = `<?xml version="1.0" encoding="UTF-8"?>
<BatchInformation>
  <MasterRecipe>
    <ID>MR_Polymer_01</ID>
    <Version>1.2</Version>
    <Description>Batch Polymerization Master Recipe</Description>
    <Header>
      <ProductName>PolyesterResin_A</ProductName>
    </Header>
    <EquipmentRequirement>
      <ID>ER_REACTOR_1</ID>
      <UnitClass>JacketedReactor</UnitClass>
      <Constraint><Condition>Volume &gt;= 10</Condition></Constraint>
    </EquipmentRequirement>
    <Formula>
      <Parameter>
        <ID>TargetTempC</ID>
        <Value><ValueString>85.0</ValueString><UnitOfMeasure>degC</UnitOfMeasure></Value>
      </Parameter>
    </Formula>
    <ProcedureLogic>
      <Step>
        <ID>S_BEGIN</ID>
        <RecipeElementType>Begin</RecipeElementType>
        <Description>Initial state</Description>
        <Duration>1</Duration>
      </Step>
      <Step>
        <ID>S_CHARGE</ID>
        <RecipeElementID>RE_Charge</RecipeElementID>
        <RecipeElementType>Phase</RecipeElementType>
        <EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID>
        <Description>Charge monomer</Description>
        <Duration>30</Duration>
      </Step>
      <Step>
        <ID>S_HEAT</ID>
        <RecipeElementID>RE_Heat</RecipeElementID>
        <RecipeElementType>Phase</RecipeElementType>
        <EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID>
        <Description>Heat to reaction temperature</Description>
        <Duration>120</Duration>
      </Step>
      <Step>
        <ID>S_END</ID>
        <RecipeElementType>End</RecipeElementType>
        <Description>Batch complete</Description>
        <Duration>1</Duration>
      </Step>
      <Transition>
        <ID>T1</ID>
        <FromID>S_BEGIN</FromID>
        <ToID>S_CHARGE</ToID>
        <Condition>Ready == true</Condition>
      </Transition>
      <Transition>
        <ID>T2</ID>
        <FromID>S_CHARGE</FromID>
        <ToID>S_HEAT</ToID>
        <Condition>Level &gt;= TargetLevel</Condition>
      </Transition>
      <Transition>
        <ID>T3</ID>
        <FromID>S_HEAT</FromID>
        <ToID>S_END</ToID>
        <Condition>Temp &gt;= 85.0</Condition>
      </Transition>
    </ProcedureLogic>
    <RecipeElement>
      <ID>RE_Charge</ID>
      <RecipeElementType>Phase</RecipeElementType>
      <EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID>
    </RecipeElement>
    <RecipeElement>
      <ID>RE_Heat</ID>
      <RecipeElementType>Phase</RecipeElementType>
      <EquipmentRequirementID>ER_REACTOR_1</EquipmentRequirementID>
    </RecipeElement>
  </MasterRecipe>
</BatchInformation>`;

test("BatchML Parser: parses MasterRecipe, equipment requirements, parameters, steps, and transitions", () => {
  const doc = parseBatchml(VALID_BATCHML_RECIPE, "polymer.batchml");
  assert.equal(doc.recipes.length, 1);

  const mr = doc.recipes[0]!;
  assert.equal(mr.id, "MR_Polymer_01");
  assert.equal(mr.version, "1.2");
  assert.equal(mr.productName, "PolyesterResin_A");
  assert.equal(mr.equipmentRequirements.length, 1);
  assert.equal(mr.equipmentRequirements[0]!.id, "ER_REACTOR_1");
  assert.equal(mr.equipmentRequirements[0]!.unitClass, "JacketedReactor");

  assert.equal(mr.parameters.length, 1);
  assert.equal(mr.parameters[0]!.id, "TargetTempC");
  assert.equal(mr.parameters[0]!.value, 85.0);

  assert.equal(mr.steps.length, 4);
  assert.equal(mr.steps[1]!.id, "S_CHARGE");
  assert.equal(mr.steps[1]!.durationSeconds, 30);
  assert.equal(mr.transitions.length, 3);
  assert.equal(mr.transitions[1]!.condition, "Level >= TargetLevel");
  assert.equal(mr.recipeElements.length, 2);
  assert.equal(batchmlLanguage.name, "batchml");
});

test("BatchML Linter: returns 0 diagnostics on valid MasterRecipe", () => {
  const doc = parseBatchml(VALID_BATCHML_RECIPE);
  const diags = lintBatchml(doc);
  assert.equal(diags.length, 0);
});

test("BatchML Linter: detects unreachable steps, duplicate IDs, and missing equipment requirements", () => {
  const flawed = `<?xml version="1.0" encoding="UTF-8"?>
<BatchInformation>
  <MasterRecipe>
    <ID>MR_Flawed</ID>
    <EquipmentRequirement>
      <ID>ER_1</ID>
    </EquipmentRequirement>
    <ProcedureLogic>
      <Step>
        <ID>S_BEGIN</ID>
        <RecipeElementType>Begin</RecipeElementType>
      </Step>
      <Step>
        <ID>S_MIX</ID>
        <RecipeElementType>Phase</RecipeElementType>
        <EquipmentRequirementID>ER_MISSING</EquipmentRequirementID>
      </Step>
      <Step>
        <ID>S_MIX</ID>
        <RecipeElementType>Phase</RecipeElementType>
      </Step>
      <Step>
        <ID>S_ORPHAN</ID>
        <RecipeElementType>Phase</RecipeElementType>
      </Step>
      <Transition>
        <ID>T_1</ID>
        <FromID>S_BEGIN</FromID>
        <ToID>S_MIX</ToID>
      </Transition>
      <Transition>
        <ID>T_DANGLING</ID>
        <FromID>S_MIX</FromID>
        <ToID>S_NONEXISTENT</ToID>
        <Condition>Done</Condition>
      </Transition>
    </ProcedureLogic>
  </MasterRecipe>
</BatchInformation>`;

  const doc = parseBatchml(flawed);
  const diags = lintBatchml(doc);

  assert.ok(diags.some((d) => d.code === BatchmlErrorCode.DUPLICATE_ID.code));
  assert.ok(diags.some((d) => d.code === BatchmlErrorCode.UNREACHABLE_STEP.code));
  assert.ok(diags.some((d) => d.code === BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.code));
  assert.ok(diags.some((d) => d.code === BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.code));
  assert.ok(diags.some((d) => d.code === BatchmlErrorCode.INVALID_TRANSITION_CONDITION.code));
});

test("BatchML Linter: flags missing MasterRecipe and missing recipe-level equipment requirements", () => {
  const noRecipe = parseBatchml(`<?xml version="1.0"?><BatchInformation/>`);
  const noRecipeDiags = lintBatchml(noRecipe);
  assert.equal(noRecipeDiags.length, 1);
  assert.equal(noRecipeDiags[0]!.code, BatchmlErrorCode.MISSING_MASTER_RECIPE.code);

  const noEqReq = parseBatchml(`<?xml version="1.0"?>
<MasterRecipe>
  <ID>MR_NoEq</ID>
  <ProcedureLogic>
    <Step><ID>S_BEGIN</ID><RecipeElementType>Begin</RecipeElementType></Step>
  </ProcedureLogic>
</MasterRecipe>`);
  const noEqDiags = lintBatchml(noEqReq);
  assert.ok(noEqDiags.some((d) => d.code === BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.code));
});

test("BatchML DAE Lowering: lowers phases and transitions into DAEBuilder discrete state machine", () => {
  const doc = parseBatchml(VALID_BATCHML_RECIPE);
  const dae = lowerBatchmlToDae(doc);

  assert.notEqual(dae.lookupVariable("recipe_MR_Polymer_01_state"), -1);
  assert.notEqual(dae.lookupVariable("recipe_MR_Polymer_01_phase_time"), -1);
  assert.notEqual(dae.lookupVariable("step_S_CHARGE_active"), -1);
  assert.notEqual(dae.lookupVariable("step_S_CHARGE_duration"), -1);
  assert.notEqual(dae.lookupVariable("trans_T1_fired"), -1);
  assert.notEqual(dae.lookupVariable("param_MR_Polymer_01_TargetTempC"), -1);
  assert.equal(dae.variables().length, dae.equations().length, "Expected structurally square DAE");

  const sms = dae.getStateMachines();
  assert.equal(sms.length, 1);
  assert.equal(sms[0]!.initialState, "S_BEGIN");
  assert.equal(sms[0]!.states.length, 4);
  assert.equal(sms[0]!.transitions.length, 3);
});

test("BatchML LSP: validateBatchml, getBatchmlDocumentSymbols, getBatchmlHover, and actions work", async () => {
  assert.equal(validateBatchml(VALID_BATCHML_RECIPE).length, 0);

  const symbols = getBatchmlDocumentSymbols(VALID_BATCHML_RECIPE);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.equal(root.name, "MR_Polymer_01");
  assert.ok(root.children && root.children.length >= 8);
  assert.ok(root.children.some((c) => c.name === "S_CHARGE"));
  assert.ok(root.children.some((c) => c.name === "T2"));
  assert.ok(root.children.some((c) => c.name === "ER_REACTOR_1"));

  const lines = VALID_BATCHML_RECIPE.split("\n");
  const chargeLine = lines.findIndex((l) => l.includes("<ID>S_CHARGE</ID>"));
  assert.ok(chargeLine >= 0);
  const hover = getBatchmlHover(VALID_BATCHML_RECIPE, { line: chargeLine, character: 10 });
  assert.ok(hover);
  assert.ok(hover.contents.value.includes("S_CHARGE"));
  assert.ok(hover.contents.value.includes("ER_REACTOR_1"));

  const daeSummary = (await executeBatchmlAction("batchml_to_dae", VALID_BATCHML_RECIPE)) as {
    modelName: string;
    variableCount: number;
    equationCount: number;
    stateMachineCount: number;
  };
  assert.equal(daeSummary.modelName, "MR_Polymer_01");
  assert.equal(daeSummary.variableCount, daeSummary.equationCount);
  assert.equal(daeSummary.stateMachineCount, 1);
});
