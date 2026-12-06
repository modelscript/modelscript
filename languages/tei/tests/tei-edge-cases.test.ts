// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  TeiErrorCode,
  compileTeiDocument,
  decodeXmlEntities,
  lintTeiDocument,
  lintTeiSource,
  lowerTeiToStandoffSpans,
  parseTeiXml,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("TEI Edge Cases & Multilingual Unicode Scripts (@modelscript/tei)", () => {
  it("handles empty and comment-only XML documents gracefully without crashing", () => {
    for (const input of ["", "   \n\t  ", "<!-- only a comment -->", '<?xml version="1.0"?><!-- trailing -->']) {
      const model = parseTeiXml(input);
      assert.equal(model.roots.length, 0);
      assert.deepEqual(lintTeiSource(input), []);
      const lowered = lowerTeiToStandoffSpans(input);
      assert.equal(lowered.text, "");
      assert.equal(lowered.spans.length, 0);
    }
  });

  it("handles Greek polytonic, Arabic RTL, and CJK scripts with accurate UTF-16 standoff offsets", () => {
    const multilingual = `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Multilingual Witness</title></titleStmt></fileDesc></teiHeader>
  <text><body>
    <p xml:lang="grc"><persName xml:id="homer" ref="#homer">Ὅμηρος</persName></p>
    <p xml:lang="ar"><placeName xml:id="cairo" ref="#cairo">القاهرة</placeName></p>
    <p xml:lang="ja"><orgName xml:id="utokyo" ref="#utokyo">東京大学</orgName></p>
  </body></text>
</TEI>`;

    const tree = parser.parse(multilingual);
    assert.deepEqual(lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, multilingual), []);

    const compiled = compileTeiDocument(multilingual);
    assert.ok(compiled.standoff.text.includes("Ὅμηρος"));
    assert.ok(compiled.standoff.text.includes("القاهرة"));
    assert.ok(compiled.standoff.text.includes("東京大学"));

    for (const sp of compiled.standoff.layers["named-entities"]) {
      assert.equal(compiled.standoff.text.slice(sp.start, sp.end), sp.text);
    }
  });

  it("decodes named, decimal, and hexadecimal XML entities and preserves CDATA payloads", () => {
    assert.equal(decodeXmlEntities("A &amp; B &lt; C &gt; &quot;D&quot; &apos;E&apos;"), `A & B < C > "D" 'E'`);
    assert.equal(decodeXmlEntities("&#937; &#x03A9;"), "Ω Ω");

    const cdataXml = `<TEI>
  <teiHeader><fileDesc><titleStmt><title>CDATA &amp; Entities</title></titleStmt></fileDesc></teiHeader>
  <text><body><p>Alpha &amp; Beta <![CDATA[<verbatim> & raw]]></p></body></text>
</TEI>`;
    const lowered = lowerTeiToStandoffSpans(cdataXml);
    assert.ok(lowered.text.includes("Alpha & Beta"));
    assert.ok(lowered.text.includes("<verbatim> & raw"));
  });

  it("reports unclosed tags and stray closing tags deterministically", () => {
    const strayClose = `<TEI><teiHeader/></TEI></stray>`;
    const diags = lintTeiSource(strayClose);
    assert.ok(diags.some((d) => d.code === TeiErrorCode.PARSE_ERROR.code));
  });
});
