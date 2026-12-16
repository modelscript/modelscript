// SPDX-License-Identifier: AGPL-3.0-or-later

import { assertSemanticEnvelopeCompliance } from "@modelscript/runtime";
import { describe, it } from "node:test";
import { cmgPolyglotConfig } from "../src/tgg/index.js";

describe("CMG L2 Semantic Envelope Compliance", () => {
  it("satisfies CPA confluence, zero information leak, and GetPut/PutGet lens laws", () => {
    assertSemanticEnvelopeCompliance({
      language: "cmg",
      level: "L2",
      config: cmgPolyglotConfig,
      samples: [
        {
          ruleName: "CmgWellToModelicaBoundary",
          sourceLang: "cmg",
          targetLang: "modelica",
          perturbTargetProp: "p",
          makeSource: (i, rand) => ({
            kind: "CmgWell",
            name: `WELL_${i}`,
            properties: {
              name: `WELL_${i}`,
              targetBhp: 500.0 + rand() * 20000.0,
            },
          }),
        },
        {
          ruleName: "CmgGridToSysmlPart",
          sourceLang: "cmg",
          targetLang: "sysml2",
          perturbTargetProp: "porosity",
          makeSource: (i, rand) => ({
            kind: "CmgGrid",
            name: `Grid_${i}`,
            properties: {
              name: `Grid_${i}`,
              porosity: 0.05 + rand() * 0.3,
            },
          }),
        },
      ],
    });
  });
});
