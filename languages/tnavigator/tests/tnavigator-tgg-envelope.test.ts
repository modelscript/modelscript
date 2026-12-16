// SPDX-License-Identifier: AGPL-3.0-or-later

import { assertSemanticEnvelopeCompliance } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTNavigatorTggTransformer, tnavigatorPolyglotConfig, tnavigatorTggPlan } from "../src/index.js";

describe("@modelscript/tnavigator — TGG Polyglot L2 Semantic Envelope Compliance", () => {
  it("exposes planned TGG rules and instantiates PolyglotTransformer", () => {
    assert.deepEqual(tnavigatorPolyglotConfig.languages, ["modelica", "sysml2"]);
    assert.equal(tnavigatorTggPlan.rules.length, 3);
    assert.deepEqual(
      tnavigatorTggPlan.rules.map((r) => r.ruleName),
      ["TNavigatorWellToModelicaSink", "TNavigatorUncertaintyToModelicaParam", "TNavigatorGridToSysmlPart"],
    );

    const transformer = createTNavigatorTggTransformer();
    assert.ok(transformer);
  });

  it("satisfies L2 semantic envelope compliance across all tNavigator TGG rules", () => {
    assertSemanticEnvelopeCompliance({
      language: "tnavigator",
      level: "L2",
      config: tnavigatorPolyglotConfig,
      samples: [
        {
          ruleName: "TNavigatorWellToModelicaSink",
          sourceLang: "tnavigator",
          targetLang: "modelica",
          perturbTargetProp: "p",
          makeSource: (i, rand) => ({
            kind: "WellSpec",
            name: `WELL_${i}`,
            properties: {
              name: `WELL_${i}`,
              bhpBar: 20.0 + rand() * 400.0,
            },
          }),
        },
        {
          ruleName: "TNavigatorUncertaintyToModelicaParam",
          sourceLang: "tnavigator",
          targetLang: "modelica",
          perturbTargetProp: "start",
          makeSource: (i, rand) => ({
            kind: "UncertaintyParam",
            name: `UQ_${i}`,
            properties: {
              name: `UQ_${i}`,
              nominal: 0.25 + rand() * 1.75,
            },
          }),
        },
        {
          ruleName: "TNavigatorGridToSysmlPart",
          sourceLang: "tnavigator",
          targetLang: "sysml2",
          perturbTargetProp: "porosity",
          makeSource: (i, rand) => ({
            kind: "ReservoirGrid",
            name: `Reservoir_${i}`,
            properties: {
              name: `Reservoir_${i}`,
              porosity: 0.05 + rand() * 0.35,
            },
          }),
        },
      ],
    });
  });
});
