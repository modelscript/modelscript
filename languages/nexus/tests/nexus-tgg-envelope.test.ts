// SPDX-License-Identifier: AGPL-3.0-or-later

import { assertSemanticEnvelopeCompliance } from "@modelscript/runtime";
import { describe, it } from "node:test";
import { nexusPolyglotConfig } from "../src/tgg/index.js";

describe("Nexus L2 Semantic Envelope Compliance", () => {
  it("satisfies CPA confluence, zero information leak, and GetPut/PutGet lens laws", () => {
    assertSemanticEnvelopeCompliance({
      language: "nexus",
      level: "L2",
      config: nexusPolyglotConfig,
      samples: [
        {
          ruleName: "NexusConnectionToOlgaFlowpath",
          sourceLang: "nexus",
          targetLang: "olga",
          perturbTargetProp: "diameter",
          makeSource: (i, rand) => ({
            kind: "NexusConnection",
            name: `CONN_${i}`,
            properties: {
              name: `CONN_${i}`,
              diameter: 0.1 + rand() * 2.0,
              length: 500 + rand() * 3000,
              roughness: 1e-5 + rand() * 2e-4,
              chokeDiameter: 0.05 + rand() * 0.2,
            },
          }),
        },
        {
          ruleName: "NexusNodeToOlgaNode",
          sourceLang: "nexus",
          targetLang: "olga",
          perturbTargetProp: "pressure",
          makeSource: (i, rand) => ({
            kind: "NexusNode",
            name: `NODE_${i}`,
            properties: {
              name: `NODE_${i}`,
              pressure: 100 + rand() * 4000,
              depth: rand() * 100,
              nodeType: "MANIFOLD",
            },
          }),
        },
        {
          ruleName: "NexusWellToModelicaBoundary",
          sourceLang: "nexus",
          targetLang: "modelica",
          perturbTargetProp: "p",
          makeSource: (i, rand) => ({
            kind: "NexusWellSpec",
            name: `WELL_${i}`,
            properties: {
              name: `WELL_${i}`,
              pwf: 500 + rand() * 4000,
              completions: 2,
              skin: rand() * 2.0,
            },
          }),
        },
      ],
    });
  });
});
