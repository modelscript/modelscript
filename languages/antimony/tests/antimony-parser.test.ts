// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { lintAntimony, parseAntimony, serializeAntimony } from "../src/index.js";

const MODEL_TEXT = `
model GlycolysisToy()
  compartment cytoplasm = 1.0;
  species Glc in cytoplasm = 5.0, G6P in cytoplasm = 0.1, Pyr in cytoplasm = 0.0;
  const k_hex = 0.8, k_pkm = 0.5;

  v1: Glc => G6P; k_hex * Glc;
  v2: G6P => 2 Pyr; k_pkm * G6P;

  TotalCarbon := Glc * 6.0 + G6P * 6.0 + Pyr * 3.0;
end
`;

test("Antimony Parser: parses compartments, species, stoichiometries, and assignment rules", () => {
  const doc = parseAntimony(MODEL_TEXT, "glycolysis.ant");
  const mod = doc.mainModule;

  assert.equal(mod.id, "GlycolysisToy");
  assert.equal(mod.compartments.size, 1);
  assert.equal(mod.species.size, 3);
  assert.equal(mod.reactions.size, 2);

  const v2 = mod.reactions.get("v2");
  assert.ok(v2);
  assert.equal(v2.products[0]?.species, "Pyr");
  assert.equal(v2.products[0]?.stoichiometry, 2);

  assert.equal(mod.rules.length, 1);
  assert.equal(mod.rules[0]?.variable, "TotalCarbon");
});

test("Antimony Serializer: roundtrips AST to canonical Antimony format", () => {
  const doc = parseAntimony(MODEL_TEXT);
  const text = serializeAntimony(doc);

  assert.ok(text.includes("model GlycolysisToy()"));
  assert.ok(text.includes("compartment cytoplasm;"));
  assert.ok(text.includes("v1: Glc => G6P; k_hex * Glc;"));
  assert.ok(text.includes("v2: G6P => 2 Pyr; k_pkm * G6P;"));

  const reparsed = parseAntimony(text);
  assert.equal(reparsed.mainModule.species.size, 3);
});

const ANNOTATED_MODEL_TEXT = `
// Created by libAntimony v3.2.0
model *BioModelsAnnotated()
  compartment cell = 1.0;
  species A in cell = 10.0, B in cell = 0.0;
  const k1 = 0.25;

  J0: A => B; cell * k1 * A;

  J0 isVersionOf "http://identifiers.org/ec-code/2.7.11.1",
                 "http://identifiers.org/go/GO:0000185"

  model model_source "http://identifiers.org/biomodels.db/MODEL6615119181"
  model model_source "http://identifiers.org/biomodels.db/BIOMD0000000010"
  model publication "http://identifiers.org/pubmed/10712587"
  model isVersionOf "http://identifiers.org/go/GO:0000165"
  model isHomologTo "http://identifiers.org/reactome/REACT_634"
  model hasTaxon "http://identifiers.org/taxonomy/8355"
  model created "2005-02-12T00:18:12Z"
  model modified "2015-06-02T12:04:33Z"
  model creator1.givenName "Herbert"
  model creator1.familyName "Sauro"
  model creator1.organization "Keck Graduate Institute"
  model creator1.email "Herbert_Sauro@kgi.edu"

  model notes \`\`\`
This encoded model description should not start a new module
even if prose mentions model or end on its own.
end
\`\`\`
end

BioModelsAnnotated is "Annotated MAPK Toy"
`;

test("Antimony Parser: parses model-level annotations and triple-backtick notes inside model *ID() ... end without spawning fake modules", () => {
  const doc = parseAntimony(ANNOTATED_MODEL_TEXT, "annotated.ant");

  assert.equal(doc.modules.size, 1);
  assert.equal(doc.mainModule.id, "BioModelsAnnotated");
  assert.equal(doc.mainModule.name, "Annotated MAPK Toy");
  assert.equal(doc.mainModule.species.size, 2);
  assert.equal(doc.mainModule.reactions.size, 1);

  const diags = lintAntimony(doc);
  assert.equal(diags.length, 0, `Expected zero lint diagnostics, got: ${JSON.stringify(diags)}`);

  assert.ok(doc.mainModule.notes?.includes("This encoded model description should not start a new module"));

  const annotations = doc.mainModule.annotations ?? [];
  assert.ok(
    annotations.some(
      (a) =>
        a.subject === "model" &&
        a.predicate === "model_source" &&
        a.values[0] === "http://identifiers.org/biomodels.db/BIOMD0000000010",
    ),
  );
  assert.ok(
    annotations.some((a) => a.subject === "model" && a.predicate === "creator1.givenName" && a.values[0] === "Herbert"),
  );
  assert.ok(
    annotations.some(
      (a) =>
        a.subject === "J0" &&
        a.predicate === "isVersionOf" &&
        a.values.length === 2 &&
        a.values[1] === "http://identifiers.org/go/GO:0000185",
    ),
  );

  // Round-trip serialization preserves single module, notes, and annotations
  const serialized = serializeAntimony(doc);
  const reparsed = parseAntimony(serialized);
  assert.equal(reparsed.modules.size, 1);
  assert.equal(lintAntimony(reparsed).length, 0);
  assert.ok(reparsed.mainModule.notes?.includes("This encoded model description"));
});

test("Antimony Parser: still parses module definitions without parentheses", () => {
  const doc = parseAntimony(`
    model NoParens
      species A = 2.0, B = 0.0;
      J1: A => B; 0.5 * A;
    end
  `);
  assert.equal(doc.modules.size, 1);
  assert.equal(doc.mainModule.id, "NoParens");
  assert.equal(doc.mainModule.species.size, 2);
  assert.equal(lintAntimony(doc).length, 0);
});
