// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  AutoprotocolErrorCode,
  autoprotocolLanguage,
  executeAutoprotocolAction,
  getAutoprotocolDocumentSymbols,
  getAutoprotocolHover,
  getAutoprotocolWasmParser,
  getAutoprotocolWasmPath,
  lintAutoprotocol,
  lowerAutoprotocolToDae,
  parseAutoprotocol,
  validateAutoprotocol,
} from "../src/index.js";

const VALID_AUTOPROTOCOL = JSON.stringify(
  {
    refs: {
      master_mix: {
        new: "micro-1.5",
        discard: true,
        store: { where: "cold_4" },
      },
      pcr_plate: {
        new: "96-pcr",
        store: { where: "ambient" },
      },
    },
    instructions: [
      {
        op: "dispense",
        object: "pcr_plate",
        reagent: "water",
        columns: [{ column: 0, volume: "20:microliter" }],
      },
      {
        op: "pipette",
        groups: [
          {
            transfer: [
              {
                from: "master_mix/0",
                to: "pcr_plate/A1",
                volume: "10:microliter",
              },
            ],
          },
        ],
      },
      {
        op: "spin",
        object: "pcr_plate",
        acceleration: "1500:g",
        duration: "1:minute",
      },
      {
        op: "thermocycle",
        object: "pcr_plate",
        lid_temperature: "105:celsius",
        groups: [
          {
            cycles: 30,
            steps: [
              { temperature: "95:celsius", duration: "30:second" },
              { temperature: "55:celsius", duration: "30:second" },
              { temperature: "72:celsius", duration: "1:minute" },
            ],
          },
        ],
      },
      {
        op: "incubate",
        object: "pcr_plate",
        where: "warm_37",
        duration: "15:minute",
        shaking: true,
      },
      {
        op: "absorbance",
        object: "pcr_plate",
        wells: ["A1"],
        wavelength: "600:nanometer",
        dataref: "od600",
      },
    ],
  },
  null,
  2,
);

test("Autoprotocol Language & WASM Parser: exports grammar rules and instantiates WASM GLR parser tables", () => {
  assert.equal(autoprotocolLanguage.name, "autoprotocol");
  assert.ok(autoprotocolLanguage.fileExtensions?.includes(".json"));
  assert.ok(autoprotocolLanguage.fileExtensions?.includes(".ap.json"));

  const ruleNames = Object.keys(autoprotocolLanguage.rules ?? {});
  for (const required of ["AutoprotocolDocument", "JsonObject", "JsonPair", "JsonArray"]) {
    assert.ok(ruleNames.includes(required), `Expected grammar rule ${required}`);
  }

  const wasmPath = getAutoprotocolWasmPath();
  assert.ok(wasmPath.endsWith("parser.tables.bin") || wasmPath.endsWith("parser.wasm"));
  const parser = getAutoprotocolWasmParser();
  assert.ok(parser && typeof parser.parse === "function", "Expected instantiated WASM GLR parser");

  const tree = parser.parse(VALID_AUTOPROTOCOL);
  assert.ok(tree, "Expected non-null CST from Autoprotocol WASM GLR parser");
  if (typeof (tree as { delete?: () => void }).delete === "function") {
    (tree as { delete: () => void }).delete();
  }
});

test("Autoprotocol Parser: parses refs and all 6 protocol instructions with unit normalization", () => {
  const doc = parseAutoprotocol(VALID_AUTOPROTOCOL, "pcr_workflow.ap.json");

  assert.equal(doc.parseError, undefined);
  assert.equal(doc.refs.size, 2);
  assert.equal(doc.refs.get("master_mix")?.storeWhere, "cold_4");
  assert.equal(doc.refs.get("master_mix")?.initialTemperatureC, 4);
  assert.equal(doc.refs.get("pcr_plate")?.initialTemperatureC, 22);

  assert.equal(doc.instructions.length, 6);
  assert.deepEqual(
    doc.instructions.map((i) => i.op),
    ["dispense", "pipette", "spin", "thermocycle", "incubate", "absorbance"],
  );

  assert.equal(doc.instructions[0]?.dispenseColumns?.[0]?.volumeUl, 20);
  assert.equal(doc.instructions[1]?.transfers?.[0]?.fromContainer, "master_mix");
  assert.equal(doc.instructions[1]?.transfers?.[0]?.toContainer, "pcr_plate");
  assert.equal(doc.instructions[1]?.transfers?.[0]?.volumeUl, 10);
  assert.equal(doc.instructions[2]?.durationS, 60);
  assert.equal(doc.instructions[2]?.accelerationG, 1500);
  assert.equal(doc.instructions[3]?.groups?.[0]?.cycles, 30);
  assert.equal(doc.instructions[3]?.groups?.[0]?.steps[0]?.temperatureC, 95);
  assert.equal(doc.instructions[4]?.temperatureC, 37);
  assert.equal(doc.instructions[4]?.durationS, 900);
  assert.equal(doc.instructions[5]?.wavelengthNm, 600);
});

test("Autoprotocol Linter: valid protocol produces zero diagnostics", () => {
  const doc = parseAutoprotocol(VALID_AUTOPROTOCOL);
  const diags = lintAutoprotocol(doc);
  assert.equal(diags.length, 0);
});

test("Autoprotocol Linter: detects undefined container refs, negative volumes/durations, and out-of-range temperature", () => {
  const flawedProtocol = JSON.stringify({
    refs: {
      plate_a: { new: "96-flat" },
    },
    instructions: [
      {
        op: "pipette",
        groups: [
          {
            transfer: [{ from: "missing_tube/0", to: "plate_a/A1", volume: "-5:microliter" }],
          },
        ],
      },
      {
        op: "incubate",
        object: "plate_a",
        temperature: "250:celsius",
        duration: "-10:second",
      },
    ],
  });

  const doc = parseAutoprotocol(flawedProtocol);
  const diags = lintAutoprotocol(doc);

  assert.ok(
    diags.some(
      (d) => d.code === AutoprotocolErrorCode.UNDEFINED_CONTAINER_REF.code && d.message.includes("missing_tube"),
    ),
    "Expected UNDEFINED_CONTAINER_REF for missing_tube",
  );
  assert.ok(
    diags.some((d) => d.code === AutoprotocolErrorCode.NEGATIVE_VOLUME.code && d.message.includes("-5")),
    "Expected NEGATIVE_VOLUME for -5 uL",
  );
  assert.ok(
    diags.some((d) => d.code === AutoprotocolErrorCode.NEGATIVE_DURATION.code && d.message.includes("-10")),
    "Expected NEGATIVE_DURATION for -10 s",
  );
  assert.ok(
    diags.some((d) => d.code === AutoprotocolErrorCode.TEMPERATURE_OUT_OF_RANGE.code && d.message.includes("250")),
    "Expected TEMPERATURE_OUT_OF_RANGE for 250 C",
  );
});

test("Autoprotocol DAE Lowering: lowers container volume and temperature states into structurally square DAEBuilder", () => {
  const doc = parseAutoprotocol(VALID_AUTOPROTOCOL);
  const dae = lowerAutoprotocolToDae(doc, { modelName: "PcrWorkflowDae" });

  const vars = dae.variables();
  const eqs = dae.equations();

  assert.ok(vars.length >= 12, `Expected >= 12 variables, got ${vars.length}`);
  assert.equal(vars.length, eqs.length, "Expected structurally square DAE");

  assert.notEqual(dae.lookupVariable("V_pcr_plate_uL"), -1);
  assert.notEqual(dae.lookupVariable("T_pcr_plate_C"), -1);
  assert.notEqual(dae.lookupVariable("V_master_mix_uL"), -1);
  assert.notEqual(dae.lookupVariable("T_master_mix_C"), -1);
  assert.notEqual(dae.lookupVariable("t_total_s"), -1);
});

test("Autoprotocol LSP: validateAutoprotocol, getAutoprotocolDocumentSymbols, getAutoprotocolHover, and executeAutoprotocolAction", async () => {
  assert.equal(validateAutoprotocol(VALID_AUTOPROTOCOL).length, 0);

  const symbols = getAutoprotocolDocumentSymbols(VALID_AUTOPROTOCOL);
  assert.equal(symbols.length, 1);
  const root = symbols[0]!;
  assert.ok(root.children && root.children.length >= 8);
  assert.ok(root.children.some((c) => c.name === "ref: pcr_plate"));
  assert.ok(root.children.some((c) => c.name === "1. dispense"));
  assert.ok(root.children.some((c) => c.name === "4. thermocycle"));

  const lines = VALID_AUTOPROTOCOL.split("\n");
  const refLine = lines.findIndex((l) => l.includes('"master_mix"'));
  assert.ok(refLine >= 0);
  const hoverRef = getAutoprotocolHover(VALID_AUTOPROTOCOL, { line: refLine, character: 6 });
  assert.ok(hoverRef);
  assert.ok(hoverRef.contents.value.includes("master_mix"));

  const thermoLine = lines.findIndex((l) => l.includes('"thermocycle"'));
  assert.ok(thermoLine >= 0);
  const hoverInst = getAutoprotocolHover(VALID_AUTOPROTOCOL, { line: thermoLine, character: 8 });
  assert.ok(hoverInst);
  assert.ok(hoverInst.contents.value.includes("thermocycle"));

  const actionRes = (await executeAutoprotocolAction("autoprotocol_to_dae", VALID_AUTOPROTOCOL)) as {
    variableCount: number;
    equationCount: number;
  };
  assert.equal(actionRes.variableCount, actionRes.equationCount);
});
