// SPDX-License-Identifier: AGPL-3.0-or-later

import { assertSemanticEnvelopeCompliance } from "@modelscript/runtime";
import { describe, it } from "node:test";
import { intersectPolyglotConfig } from "../src/tgg/index.js";

describe("INTERSECT L2 Semantic Envelope Compliance", () => {
  it("satisfies CPA confluence, zero information leak, and GetPut/PutGet lens laws", () => {
    assertSemanticEnvelopeCompliance({
      language: "intersect",
      level: "L2",
      config: intersectPolyglotConfig,
      samples: [
        {
          ruleName: "IntersectWellConstraintToEclipseControl",
          sourceLang: "intersect",
          targetLang: "eclipse",
          perturbTargetProp: "bhpLimit",
          makeSource: (i, rand) => ({
            kind: "WellConstraint",
            name: `PROD_${i}`,
            properties: {
              target: `PROD_${i}`,
              bhp: 50.0 + rand() * 300.0,
            },
          }),
        },
        {
          ruleName: "IntersectFieldManagementToModelicaParameter",
          sourceLang: "intersect",
          targetLang: "modelica",
          perturbTargetProp: "k",
          makeSource: (i, rand) => ({
            kind: "FieldManagementConstraint",
            name: `FM_Limit_${i}`,
            properties: {
              name: `FM_Limit_${i}`,
              limit: 100.0 + rand() * 5000.0,
            },
          }),
        },
        {
          ruleName: "IntersectReservoirToEclipseGrid",
          sourceLang: "intersect",
          targetLang: "eclipse",
          perturbTargetProp: "porosity",
          makeSource: (i, rand) => ({
            kind: "ReservoirModel",
            name: `Reservoir_${i}`,
            properties: {
              name: `Reservoir_${i}`,
              porosity: 0.05 + rand() * 0.3,
            },
          }),
        },
      ],
    });
  });
});
