// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import { lintStepContent, parseStepReferences, scanStepEd3Sections } from "../src/index.js";
import { formatStepDocument, validateStepReferencesAndSchema } from "../src/lsp-providers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tablesPath = path.join(__dirname, "../dist/parser.tables.bin");
const wasmPath = fs.existsSync(tablesPath) ? tablesPath : path.join(__dirname, "../dist/parser.wasm");

describe("STEP ISO 10303-21 Edition 3 (ANCHOR;, REFERENCE;, SIGNATURE;, binary hex literals)", () => {
  const validEd3Step = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('STEP AP242 Ed. 3'),'3;1');
FILE_NAME('ed3.stp','2026-11-29T00:00:00',('Author'),('Org'),'Pre','Sys','Auth');
FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));
ENDSEC;
ANCHOR;
<https://example.org/parts/bracket#body> = #10;
<urn:uuid:11111111-2222-4333-8444-555555555555> = #20 { <https://example.org/tag> : 'primary' };
ENDSEC;
REFERENCE;
#100 = <https://example.org/library/bolt.stp#12>;
ENDSEC;
DATA;
#10 = CARTESIAN_POINT('',(0.0,0.0,0.0));
#20 = DIRECTION('',(0.0,0.0,1.0));
#30 = PRODUCT_DEFINITION('PD1','External ref & binary',#100,#10);
#40 = APPLICATION_CONTEXT("0A1B2C3D");
ENDSEC;
SIGNATURE;
"0DEADBEEF1234";
ENDSEC;
END-ISO-10303-21;
`;

  test("parses Edition 3 ANCHOR;, REFERENCE;, SIGNATURE; sections and binary hex literals in WASM GLR parser", async () => {
    const wasmBytes = fs.readFileSync(wasmPath);
    const { parser } = await createWasmParser(wasmBytes);
    const tree = parser.parse(validEd3Step);
    assert.equal(
      tree.rootNode.hasError,
      false,
      `Expected clean Ed. 3 parse tree, got errors in: ${tree.rootNode.text}`,
    );
  });

  test("scans Ed. 3 sections and resolves REFERENCE #id without false-positive unresolved errors", () => {
    const ed3 = scanStepEd3Sections(validEd3Step);
    assert.equal(ed3.anchors.length, 2);
    assert.deepEqual(ed3.anchors[0]!.entityRefs, ["#10"]);
    assert.equal(ed3.references.length, 1);
    assert.equal(ed3.references[0]!.id, "#100");
    assert.equal(ed3.signatures.length, 1);
    assert.equal(ed3.binaryLiterals.length, 2);
    assert.equal(ed3.binaryLiterals[0]!.isValidHex, true);
    assert.equal(ed3.binaryLiterals[1]!.isValidHex, true);

    const { definitions, references } = parseStepReferences(validEd3Step);
    assert.ok(definitions.has("#100"), "REFERENCE #100 should be registered as defined");
    assert.ok(
      !references.some((r) => r.id === "#12"),
      "URI fragment #12 inside <...> must not be treated as local ref",
    );
    assert.ok(
      !references.some((r) => r.id === "#body"),
      "URI fragment #body inside <...> must not be treated as local ref",
    );

    const diags = lintStepContent(validEd3Step);
    assert.equal(diags.length, 0, `Expected 0 diagnostics on valid Ed. 3 file, got: ${JSON.stringify(diags)}`);

    const lspDiags = validateStepReferencesAndSchema(validEd3Step, (off) => ({ line: 0, character: off }));
    assert.equal(
      lspDiags.length,
      0,
      `Expected 0 LSP diagnostics on valid Ed. 3 file, got: ${JSON.stringify(lspDiags)}`,
    );
  });

  test("detects invalid binary hex literals, unclosed Ed. 3 sections, and dangling ANCHOR references", () => {
    const badEd3Step = `ISO-10303-21;
HEADER;
FILE_SCHEMA(('AP242'));
ENDSEC;
ANCHOR;
<https://example.org/broken> = #999;
ENDSEC;
DATA;
#10 = CARTESIAN_POINT('',(0.0,0.0,0.0));
#20 = BINARY_PAYLOAD("0XYZ_NOT_HEX");
ENDSEC;
SIGNATURE;
"0A1B";
END-ISO-10303-21;
`;
    const diags = lintStepContent(badEd3Step);
    assert.ok(
      diags.some((d) => d.code === "T1005" && d.message.includes("#999")),
      "Should catch unresolved #999 in ANCHOR",
    );
    assert.ok(
      diags.some((d) => d.code === "T1001" && d.message.includes("binary")),
      "Should catch invalid binary hex literal",
    );
    assert.ok(
      diags.some((d) => d.code === "T1001" && d.message.includes("SIGNATURE")),
      "Should catch unclosed SIGNATURE section",
    );
  });

  test("formatStepDocument preserves Ed. 3 ANCHOR;, REFERENCE;, SIGNATURE; framing", () => {
    const formatted = formatStepDocument({
      getText: () => validEd3Step,
      lineCount: validEd3Step.split("\n").length,
      offsetAt: () => 0,
    });
    const out = formatted[0]!.newText;
    assert.ok(out.includes("ANCHOR;"));
    assert.ok(out.includes("REFERENCE;"));
    assert.ok(out.includes("SIGNATURE;"));
    assert.ok(out.includes('"0A1B2C3D"'));
  });
});
