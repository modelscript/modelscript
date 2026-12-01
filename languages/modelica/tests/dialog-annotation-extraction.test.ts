// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/modelica/parser";
import assert from "node:assert";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildComponentProperties } from "../src/diagram/data.js";
import { applyEditsToText, computeParameterEdit } from "../src/diagram/edits.js";
import { ModelicaVariability } from "../src/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const modelicaWasm = path.resolve(__dirname, "../dist/parser.wasm");

describe("Modelica Dialog(...) Annotation Extraction & Property Schema", () => {
  it("extracts Dialog(tab, group, enable) into structured EntityPropertySchema tabs and groups", () => {
    // Construct component class instance (e.g. Resistor definition)
    const resistorClassInstance = {
      name: "Resistor",
      classKind: "model",
      elements: [
        {
          kind: "Component",
          isComponentInstance: true,
          name: "R",
          description: "Resistance",
          variability: ModelicaVariability.PARAMETER,
          modification: { expression: "100" },
          classInstance: {
            name: "Real",
            modification: {
              getModificationArgument: (name: string) => (name === "unit" ? { expression: '"Ohm"' } : null),
            },
          },
          annotation: (name: string) => (name === "Dialog" ? { tab: "General", group: "Parameters" } : null),
        },
        {
          kind: "Component",
          isComponentInstance: true,
          name: "use_HeatPort",
          description: "Enable thermal port",
          variability: ModelicaVariability.PARAMETER,
          modification: { expression: "false" },
          classInstance: { name: "Boolean" },
          annotation: (name: string) => (name === "Dialog" ? { tab: "Thermal", group: "Settings" } : null),
        },
        {
          kind: "Component",
          isComponentInstance: true,
          name: "T",
          description: "Operating temperature",
          variability: ModelicaVariability.PARAMETER,
          modification: { expression: "293.15" },
          classInstance: {
            name: "Real",
            modification: {
              getModificationArgument: (name: string) => (name === "unit" ? { expression: '"K"' } : null),
            },
          },
          annotation: (name: string) =>
            name === "Dialog"
              ? { tab: "Thermal", group: "Settings", enable: "use_HeatPort", showStartAttribute: true }
              : null,
        },
      ],
      annotation: () => null,
    };

    // Construct parent circuit with component instance r1
    const circuitInstance = {
      name: "Circuit",
      components: [
        {
          name: "r1",
          description: "Primary resistor",
          classInstance: resistorClassInstance,
          modification: {
            getModificationArgument: (name: string) => {
              if (name === "R") return { expression: "220" };
              if (name === "use_HeatPort") return { expression: "true" };
              return null;
            },
          },
        },
      ],
    };

    const props = buildComponentProperties(circuitInstance as any, "r1");
    assert.ok(props, "Component properties must not be null");
    assert.strictEqual(props.name, "r1");
    assert.strictEqual(props.className, "Resistor");

    // Check schema existence
    assert.ok(props.schema, "props.schema must exist");
    const tabs = props.schema.tabs;
    assert.ok(tabs && tabs.length >= 2, "Must have at least General and Thermal tabs");

    // General tab check
    const generalTab = tabs.find((t: any) => t.label === "General" || t.id === "general");
    assert.ok(generalTab, "General tab must exist");
    const paramGroup = generalTab.groups.find((g: any) => g.label === "Parameters" || g.id === "parameters");
    assert.ok(paramGroup, "Parameters group must exist");
    const rField = paramGroup.fields.find((f: any) => f.key === "R");
    assert.ok(rField, "R field must exist in Parameters group");
    assert.strictEqual(rField.unit, "Ω");
    assert.strictEqual(rField.kind, "quantity");
    assert.strictEqual(props.values?.["R"], "220");

    // Thermal tab check
    const thermalTab = tabs.find((t: any) => t.label === "Thermal" || t.id === "thermal");
    assert.ok(thermalTab, "Thermal tab must exist");
    const settingsGroup = thermalTab.groups.find((g: any) => g.label === "Settings" || g.id === "settings");
    assert.ok(settingsGroup, "Settings group must exist");

    const useHeatPortField = settingsGroup.fields.find((f: any) => f.key === "use_HeatPort");
    assert.ok(useHeatPortField, "use_HeatPort field must exist");
    assert.strictEqual(useHeatPortField.kind, "boolean");
    assert.strictEqual(props.values?.["use_HeatPort"], "true");

    const tField = settingsGroup.fields.find((f: any) => f.key === "T");
    assert.ok(tField, "T field must exist");
    assert.strictEqual(tField.enabledIf, "use_HeatPort");
    assert.strictEqual(tField.unit, "K");
    assert.strictEqual(props.values?.["T"], "293.15");

    const tStartField = settingsGroup.fields.find((f: any) => f.key === "T.start");
    assert.ok(tStartField, "T.start field must exist due to showStartAttribute");
    assert.strictEqual(tStartField.unit, "K");
    assert.strictEqual(tStartField.enabledIf, "use_HeatPort");
  });

  it("infers 1/K for LinearTemperatureCoefficient and evaluates live component parameters in iconSvg", () => {
    const resistorCls = {
      name: "Resistor",
      classKind: "model",
      elements: [
        {
          kind: "Component",
          name: "R",
          description: "Resistance",
          variability: ModelicaVariability.PARAMETER,
          modification: { expression: "1" },
          classInstance: { name: "Modelica.Units.SI.Resistance" },
        },
        {
          kind: "Component",
          name: "alpha",
          description: "Temperature coefficient",
          variability: ModelicaVariability.PARAMETER,
          modification: { expression: "0" },
          classInstance: { name: "Modelica.Units.SI.LinearTemperatureCoefficient" },
        },
      ],
      annotation: (name: string) =>
        name === "Icon"
          ? {
              graphics: [
                {
                  "@type": "Text",
                  textString: "R=%R",
                  extent: [
                    [-50, -50],
                    [50, 50],
                  ],
                },
              ],
            }
          : null,
    };

    const circuit = {
      name: "Circuit",
      components: [
        {
          name: "R1",
          classInstance: resistorCls,
          modification: {
            getModificationArgument: (name: string) => (name === "R" ? { expression: "100" } : null),
          },
        },
      ],
    };

    const props = buildComponentProperties(circuit as any, "R1");
    assert.ok(props);
    const alphaField = props.schema?.tabs?.[0]?.groups?.[0]?.fields?.find((f: any) => f.key === "alpha");
    assert.strictEqual(alphaField?.unit, "1/K", "LinearTemperatureCoefficient must have unit 1/K");
    assert.ok(props.iconSvg, "iconSvg must be generated");
    assert.ok(props.iconSvg.includes("R=100"), "iconSvg must evaluate component's R=100 parameter");
  });

  it("computes surgical parameter edits on CST modifications", async () => {
    const { parser } = await createWasmParser(modelicaWasm);
    const code = `model Circuit
  Resistor r1(R=100);
end Circuit;`;
    const tree = parser.parse(code);
    const findNodeByType = (node: any, type: string): any => {
      if (!node) return null;
      if (node.type === type) return node;
      for (const ch of node.children || []) {
        const found = findNodeByType(ch, type);
        if (found) return found;
      }
      return null;
    };
    const compDecl = findNodeByType(tree.rootNode, "component_declaration");
    assert.ok(compDecl, "component_declaration CST node must exist");

    const classInstance = {
      name: "Circuit",
      components: [{ name: "r1", cstNode: compDecl }],
    };

    // Update existing modifier R = 220
    const edits = computeParameterEdit(classInstance as any, "r1", "R", "220");
    assert.strictEqual(edits.length, 1);
    assert.strictEqual(edits[0].newText, "=220");
    assert.strictEqual(edits[0].range.start.line, 1);
    assert.ok(applyEditsToText(code, edits).includes("Resistor r1(R=220);"));

    // Append new modifier use_HeatPort = true
    const addEdits = computeParameterEdit(classInstance as any, "r1", "use_HeatPort", "true");
    assert.strictEqual(addEdits.length, 1);
    assert.strictEqual(addEdits[0].range.start.line, 1);
    assert.ok(applyEditsToText(code, addEdits).includes("Resistor r1(R=100, use_HeatPort = true);"));
  });
});
