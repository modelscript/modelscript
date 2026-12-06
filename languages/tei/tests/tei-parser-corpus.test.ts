// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  compileTeiDocument,
  cstToTeiDocument,
  lintTeiDocument,
  lowerTeiCstToStandoffSpans,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

const TEI_CORPUS: ReadonlyArray<{ id: string; xml: string }> = [
  {
    id: "epidoc-attic-decree",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Attic Decree</title></titleStmt></fileDesc></teiHeader>
  <text><body><div type="edition" xml:lang="grc"><ab>
    <lb n="1"/><w>ἔδοξεν</w> <persName xml:id="pericles" ref="#pericles">Περικλῆς</persName>
    <lb n="2"/><placeName xml:id="athens" ref="#athens">Ἀθήνησιν</placeName> <date when="-0445">445 BCE</date>
  </ab></div></body></text>
</TEI>`,
  },
  {
    id: "homer-iliad-apparatus",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Iliad I.1</title></titleStmt>
    <sourceDesc><listWit><witness xml:id="A">Venetus A</witness><witness xml:id="B">Venetus B</witness></listWit></sourceDesc>
  </fileDesc></teiHeader>
  <text><body><div type="book" n="1"><lg><l n="1">
    <app><lem wit="#A">μῆνιν ἄειδε θεὰ</lem><rdg wit="#B">μῆνιν ἄειδε θεά</rdg></app>
    <persName xml:id="achilles" ref="#achilles">Πηληϊάδεω Ἀχιλῆος</persName>
  </l></lg></div></body></text>
</TEI>`,
  },
  {
    id: "correspondence-letter",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Letter to Atticus</title></titleStmt></fileDesc></teiHeader>
  <text><body><div type="letter" n="1">
    <opener><dateline><placeName xml:id="rome" ref="#rome">Romae</placeName>, <date when="-0065">65 BCE</date></dateline></opener>
    <p><persName xml:id="cicero" ref="#cicero">Cicero</persName> <persName xml:id="atticus" ref="#atticus">Attico</persName> salutem.</p>
    <closer><salute>Vale.</salute></closer>
  </div></body></text>
</TEI>`,
  },
  {
    id: "drama-dialogue",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Antigone Excerpt</title></titleStmt></fileDesc></teiHeader>
  <text><body><div type="scene" n="1">
    <sp who="#antigone"><speaker>Ἀντιγόνη</speaker><l n="1">ὦ κοινὸν αὐτάδελφον</l></sp>
    <sp who="#ismene"><speaker>Ἰσμήνη</speaker><l n="2">τί δ' ἔστι;</l></sp>
    <stage>Exeunt</stage>
  </div></body></text>
</TEI>`,
  },
  {
    id: "latin-inscription-lacuna",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>CIL VI 1</title></titleStmt></fileDesc></teiHeader>
  <text><body><div type="edition" xml:lang="la"><ab>
    <lb n="1"/><expan><abbr>IMP</abbr><ex>erator</ex></expan> <persName xml:id="aug" ref="#aug">Caesar</persName>
    <lb n="2"/><gap reason="lost" quantity="5" unit="character"/> <supplied reason="lost">Augustus</supplied>
  </ab></div></body></text>
</TEI>`,
  },
  {
    id: "editorial-emendation",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Scholia</title></titleStmt></fileDesc></teiHeader>
  <text><body><p>
    <choice><sic>calamitas</sic><corr>calamus</corr></choice>
    <del rend="strikethrough">erratum</del><add place="above">rectum</add>
    <unclear reason="faded">scriptum</unclear>
  </p></body></text>
</TEI>`,
  },
  {
    id: "multi-page-codex",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Codex Fragment</title></titleStmt></fileDesc></teiHeader>
  <text><front><div type="preface"><head>Prologus</head></div></front>
  <body><div type="chapter" n="1"><pb n="1v"/><cb n="a"/><p>First column.</p><cb n="b"/><p>Second column.</p></div></body>
  <back><div type="colophon"><p>Explicit.</p></div></back></text>
</TEI>`,
  },
  {
    id: "bilingual-parallel",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>Rosetta Excerpt</title></titleStmt></fileDesc></teiHeader>
  <text><body>
    <div xml:id="grc-sec" xml:lang="grc"><p>Βασιλεύοντος τοῦ νέου</p></div>
    <div xml:id="en-sec" xml:lang="en" corresp="#grc-sec"><p>In the reign of the young king</p></div>
  </body></text>
</TEI>`,
  },
];

describe("TEI WASM GLR Parser Corpus Stress Tests (@modelscript/tei)", () => {
  it("parses all 8 multi-genre TEI/EpiDoc corpus documents without syntax or lint errors", () => {
    for (const entry of TEI_CORPUS) {
      const tree = parser.parse(entry.xml);
      const root = tree.rootNode as unknown as GenericSyntaxNode;
      const hasErr = typeof root.hasError === "function" ? root.hasError() : Boolean(root.hasError);
      assert.equal(hasErr, false, `Expected clean WASM GLR parse for ${entry.id}`);

      const diags = lintTeiDocument(root, entry.xml);
      assert.deepEqual(diags, [], `Expected zero diagnostics for ${entry.id}, got ${JSON.stringify(diags)}`);

      const model = cstToTeiDocument(root, entry.xml);
      assert.equal(model.roots.length, 1);
      assert.equal(model.roots[0]!.localName, "TEI");
    }
  });

  it("produces identical standoff spans between CST lowering and direct compiler lowering across the corpus", () => {
    for (const entry of TEI_CORPUS) {
      const tree = parser.parse(entry.xml);
      const root = tree.rootNode as unknown as GenericSyntaxNode;
      const cstStandoff = lowerTeiCstToStandoffSpans(root, entry.xml);
      const compiled = compileTeiDocument(entry.xml);

      assert.equal(compiled.standoff.text, cstStandoff.text, `Text parity failed for ${entry.id}`);
      assert.equal(
        compiled.standoff.spans.length,
        cstStandoff.spans.length,
        `Span count parity failed for ${entry.id}`,
      );
      assert.deepEqual(compiled.diagnostics, []);
    }
  });

  it("parses bundled example files and large synthetic 60-line apparatus documents cleanly", () => {
    const examplePaths = [
      path.resolve(__dirname, "../examples/01-epidoc-inscription.epidoc.xml"),
      path.resolve(__dirname, "../examples/02-critical-apparatus.tei"),
    ];
    for (const p of examplePaths) {
      const src = fs.readFileSync(p, "utf-8");
      const tree = parser.parse(src);
      assert.deepEqual(lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, src), []);
    }

    const lines = Array.from({ length: 60 }, (_, idx) => {
      const n = idx + 1;
      return `      <l n="${n}"><app><lem wit="#A">verbum_${n}</lem><rdg wit="#B">vox_${n}</rdg></app> cantus</l>`;
    }).join("\n");
    const largeDoc = `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader><fileDesc><titleStmt><title>60-Line Apparatus</title></titleStmt>
    <sourceDesc><listWit><witness xml:id="A">MS A</witness><witness xml:id="B">MS B</witness></listWit></sourceDesc>
  </fileDesc></teiHeader>
  <text><body><lg>\n${lines}\n  </lg></body></text>
</TEI>`;

    const tree = parser.parse(largeDoc);
    const root = tree.rootNode as unknown as GenericSyntaxNode;
    assert.deepEqual(lintTeiDocument(root, largeDoc), []);
    const standoff = lowerTeiCstToStandoffSpans(root, largeDoc);
    assert.equal(standoff.layers.editorial.filter((s) => s.tag === "app").length, 60);
    assert.equal(standoff.layers.structure.filter((s) => s.tag === "l").length, 60);
  });
});
