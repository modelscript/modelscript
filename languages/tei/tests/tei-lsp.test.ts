// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getTeiCompletions, getTeiDefinition, getTeiDocumentSymbols, getTeiHover } from "../src/index.js";

const SAMPLE_TEI = `<?xml version="1.0" encoding="UTF-8"?>
<TEI xmlns="http://www.tei-c.org/ns/1.0">
  <teiHeader>
    <fileDesc>
      <titleStmt><title>Aeneid Sample</title></titleStmt>
      <sourceDesc>
        <listWit>
          <witness xml:id="M">Codex Mediceus</witness>
          <witness xml:id="P">Codex Palatinus</witness>
        </listWit>
      </sourceDesc>
    </fileDesc>
  </teiHeader>
  <text>
    <body>
      <div type="book" n="1">
        <p xml:id="note1">Commentary on <persName ref="#note1">Vergil</persName>.</p>
        <p><app><lem wit="#M">Arma</lem><rdg wit="#P">Arva</rdg></app></p>
      </div>
    </body>
  </text>
</TEI>`;

describe("TEI LSP Services (@modelscript/tei)", () => {
  it("extracts hierarchical document symbols for TEI structure and witnesses", () => {
    const syms = getTeiDocumentSymbols(SAMPLE_TEI);
    assert.equal(syms.length, 1);
    assert.equal(syms[0]!.name, "<TEI>");
    assert.ok(syms[0]!.children && syms[0]!.children.length >= 2);
    const serialized = JSON.stringify(syms);
    assert.ok(serialized.includes("<witness #M>"));
    assert.ok(serialized.includes("<p #note1>"));
    assert.deepEqual(getTeiDocumentSymbols("   "), []);
  });

  it("provides hover for @wit witnesses, @ref internal pointers, and TEI elements", () => {
    const witLineIdx = SAMPLE_TEI.split("\n").findIndex((l) => l.includes('wit="#M"'));
    const witCharIdx = SAMPLE_TEI.split("\n")[witLineIdx]!.indexOf("#M") + 1;
    const witHover = getTeiHover(SAMPLE_TEI, { line: witLineIdx, character: witCharIdx });
    assert.ok(witHover);
    assert.equal(witHover.contents.kind, "markdown");
    assert.ok(witHover.contents.value.includes("Codex Mediceus"));

    const refLineIdx = SAMPLE_TEI.split("\n").findIndex((l) => l.includes('ref="#note1"'));
    const refCharIdx = SAMPLE_TEI.split("\n")[refLineIdx]!.indexOf("#note1") + 2;
    const refHover = getTeiHover(SAMPLE_TEI, { line: refLineIdx, character: refCharIdx });
    assert.ok(refHover);
    assert.ok(refHover.contents.value.includes("note1"));

    const appCharIdx = SAMPLE_TEI.split("\n")[witLineIdx]!.indexOf("<app>") + 1;
    const appHover = getTeiHover(SAMPLE_TEI, { line: witLineIdx, character: appCharIdx });
    assert.ok(appHover);
    assert.ok(appHover.contents.value.includes("Apparatus Readings"));
  });

  it("provides context-aware completions for @wit, @ref, and TEI elements", () => {
    const lines = SAMPLE_TEI.split("\n");
    const witLineIdx = lines.findIndex((l) => l.includes('wit="#M"'));
    const witCol = lines[witLineIdx]!.indexOf('wit="#M"') + 6;
    const witItems = getTeiCompletions(SAMPLE_TEI, { line: witLineIdx, character: witCol });
    assert.ok(witItems.some((i) => i.label === "#M"));
    assert.ok(witItems.some((i) => i.label === "#P"));

    const refLineIdx = lines.findIndex((l) => l.includes('ref="#note1"'));
    const refCol = lines[refLineIdx]!.indexOf('ref="#note1"') + 6;
    const refItems = getTeiCompletions(SAMPLE_TEI, { line: refLineIdx, character: refCol });
    assert.ok(refItems.some((i) => i.label === "#note1"));

    const generalItems = getTeiCompletions(SAMPLE_TEI, { line: 0, character: 0 });
    assert.ok(generalItems.some((i) => i.label === "persName"));
    assert.ok(generalItems.some((i) => i.label === "witness"));
  });

  it("resolves go-to-definition for @wit and @ref pointers", () => {
    const lines = SAMPLE_TEI.split("\n");
    const witLineIdx = lines.findIndex((l) => l.includes('wit="#M"'));
    const witCharIdx = lines[witLineIdx]!.indexOf("#M") + 1;
    const witLoc = getTeiDefinition(SAMPLE_TEI, { line: witLineIdx, character: witCharIdx });
    assert.ok(witLoc);
    const expectedWitLine = lines.findIndex((l) => l.includes('<witness xml:id="M">'));
    assert.equal(witLoc.range.start.line, expectedWitLine);

    const refLineIdx = lines.findIndex((l) => l.includes('ref="#note1"'));
    const refCharIdx = lines[refLineIdx]!.indexOf("#note1") + 2;
    const refLoc = getTeiDefinition(SAMPLE_TEI, { line: refLineIdx, character: refCharIdx });
    assert.ok(refLoc);
    assert.equal(refLoc.range.start.line, refLineIdx);
  });
});
