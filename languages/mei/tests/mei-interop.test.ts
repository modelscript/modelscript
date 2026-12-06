// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHumanitiesTheoryCoordinator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileMeiDocument } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("MEI Cross-Domain Interop: Textual Criticism + Music Theory + CIDOC-CRM (@modelscript/mei)", () => {
  it("coordinates MEI critical apparatus (<app>/<lem>/<rdg>) with TextualCriticismOracle, MusicTheoryOracle, and CIDOC-CRM ontology", () => {
    const mei = fs.readFileSync(path.resolve(__dirname, "../examples/01-chorale-excerpt/example.mei"), "utf-8");
    const compiled = compileMeiDocument(mei);
    assert.deepEqual(compiled.diagnostics, []);

    const coordinator = createHumanitiesTheoryCoordinator();

    // 1. CIDOC-CRM / LRMoo bibliographic & work projections
    coordinator.assertLiteral({
      predicate: "subClassOf",
      args: ["MusicalScore", "E73_Information_Object"],
      domain: "ontology",
    });
    coordinator.assertLiteral({
      predicate: "classAssertion",
      args: ["chorale_ms_a", "MusicalScore"],
      domain: "ontology",
    });

    // 2. Textual criticism apparatus witnesses for MEI <app><lem><rdg>
    coordinator.assertLiteral({ predicate: "witness", args: ["MS_A"], domain: "constraint" });
    coordinator.assertLiteral({ predicate: "witness", args: ["MS_B"], domain: "constraint" });
    coordinator.assertLiteral({ predicate: "stemmaEdge", args: ["MS_A", "MS_B"], domain: "constraint" });

    const appStart = mei.indexOf("<app>");
    const appEnd = mei.indexOf("</app>") + "</app>".length;
    coordinator.assertLiteral({
      predicate: "apparatusRef",
      args: ["mei-app-1", "MS_A", appStart, appEnd, mei.length],
      domain: "constraint",
    });

    // 3. MusicTheoryOracle exact rational measure duration accounting for both staves of measure 1
    coordinator.assertLiteral({
      predicate: "measureDuration",
      args: [
        "m1_staff1",
        4,
        4,
        [
          [3, 8],
          [1, 8],
          [1, 8],
          [1, 8],
          [1, 4],
        ],
      ],
      domain: "constraint",
    });
    coordinator.assertLiteral({
      predicate: "measureDuration",
      args: [
        "m1_staff2",
        4,
        4,
        [
          [1, 2],
          [1, 2],
        ],
      ],
      domain: "constraint",
    });

    const res = coordinator.checkSat();
    assert.equal(res.isSat, true);
  });
});
