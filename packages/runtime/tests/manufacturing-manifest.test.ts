// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseModelScriptYaml, stringifyModelScriptYaml } from "../src/workspace/manifest.js";

describe("Manufacturing manifest section in modelscript.yaml", () => {
  it("parses and round-trips a valid UMP manifest", () => {
    const yaml = `
name: "@mfg-process/cnc-3axis-milling"
version: "1.0.0"
manufacturing:
  kind: ump
  taxonomy:
    - "DIN8580:3.2"
  provides:
    - "MaterialRemoval.Milling"
  requires:
    workpieceMaterial:
      kind: material
      traits:
        - "FlowStress.JohnsonCook"
    machineTool:
      kind: tool
      traits:
        - "SpindleEnvelope"
      constraints:
        maxSpindleRpm:
          min: 6000
          unit: "rpm"
  envelope:
    toleranceMinMm: 0.01
    roughnessMinUm: 0.8
  fidelities:
    L0-dae: "./models/milling_l0.mo"
    L3-surrogate: "./surrogates/milling.onnx"
  targets:
    - gcode
    - qif
  qualification:
    standards:
      - "AS9100"
    certified: true
`;
    const parsed = parseModelScriptYaml(yaml);
    assert.equal(parsed.manufacturing?.kind, "ump");
    assert.deepEqual(parsed.manufacturing?.targets, ["gcode", "qif"]);
    assert.equal(parsed.manufacturing?.fidelities?.["L0-dae"], "./models/milling_l0.mo");

    const serialized = stringifyModelScriptYaml(parsed);
    const reparsed = parseModelScriptYaml(serialized);
    assert.deepEqual(reparsed.manufacturing, parsed.manufacturing);
  });

  it("parses material, tool, and process-plan manifests", () => {
    const mat = parseModelScriptYaml(`
name: "@mfg-material/ti-6al-4v"
version: "1.0.0"
manufacturing:
  kind: material
  provides:
    - "FlowStress.JohnsonCook"
`);
    assert.equal(mat.manufacturing?.kind, "material");

    const tool = parseModelScriptYaml(`
name: "@mfg-tool/eos-m290-lpbf"
version: "1.0.0"
manufacturing:
  kind: tool
  envelope:
    workVolumeMm: [250, 250, 325]
    maxPowerKw: 0.4
    qualifiedMaterials:
      - "@mfg-material/ti-6al-4v"
`);
    assert.equal(tool.manufacturing?.kind, "tool");
    assert.deepEqual(tool.manufacturing?.envelope?.workVolumeMm, [250, 250, 325]);

    const plan = parseModelScriptYaml(`
name: "@mfg-plan/ti64-bracket"
version: "1.0.0"
manufacturing:
  kind: process-plan
  targets:
    - aasx
    - qif
`);
    assert.equal(plan.manufacturing?.kind, "process-plan");
  });

  it("rejects invalid manufacturing.kind", () => {
    assert.throws(
      () =>
        parseModelScriptYaml(`
name: "bad-kind"
version: "1.0.0"
manufacturing:
  kind: invalid-archetype
`),
      /manufacturing\.kind/,
    );
  });

  it("rejects invalid fidelities key and empty fidelity path", () => {
    assert.throws(
      () =>
        parseModelScriptYaml(`
name: "bad-fidelity"
version: "1.0.0"
manufacturing:
  kind: ump
  fidelities:
    L9-magic: "./foo.mo"
`),
      /manufacturing\.fidelities/,
    );

    assert.throws(
      () =>
        parseModelScriptYaml(`
name: "empty-fidelity"
version: "1.0.0"
manufacturing:
  kind: ump
  fidelities:
    L0-dae: "   "
`),
      /non-empty string/,
    );
  });

  it("rejects invalid execution targets", () => {
    assert.throws(
      () =>
        parseModelScriptYaml(`
name: "bad-target"
version: "1.0.0"
manufacturing:
  kind: ump
  targets:
    - gcode
    - invalid-target
`),
      /manufacturing\.targets/,
    );
  });

  it("rejects non-positive or malformed envelope bounds", () => {
    assert.throws(
      () =>
        parseModelScriptYaml(`
name: "bad-env-tol"
version: "1.0.0"
manufacturing:
  kind: tool
  envelope:
    toleranceMinMm: -0.01
`),
      /toleranceMinMm/,
    );

    assert.throws(
      () =>
        parseModelScriptYaml(`
name: "bad-env-vol"
version: "1.0.0"
manufacturing:
  kind: tool
  envelope:
    workVolumeMm: [250, 0, 100]
`),
      /workVolumeMm/,
    );
  });
});
