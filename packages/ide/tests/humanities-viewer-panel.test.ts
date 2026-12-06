// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildHumanitiesPreviewHtml, parseHumanitiesDocumentToPreview } from "../src/humanities-preview-html.js";

describe("Humanities IDE Viewer Panel (buildHumanitiesPreviewHtml)", () => {
  it("renders stemma mode with SVG diagram, witness sigla, and CSP header", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "stemma",
      title: "Cicero Epistulae Stemma",
      theme: "dark",
      data: {
        title: "Cicero Epistulae",
        tradition: "Latin Epistolary",
        nodes: [
          { id: "omega", siglum: "Ω", label: "Archetype", kind: "archetype" },
          { id: "alpha", siglum: "α", label: "Hyparchetype", kind: "hyparchetype" },
          { id: "ms-a", siglum: "A", label: "Mediceus 49.9", kind: "extant", date: "s. IX" },
          { id: "ms-b", siglum: "B", label: "Parisinus 8536", kind: "extant", date: "s. XII" },
        ],
        edges: [
          { from: "omega", to: "alpha", kind: "descent" },
          { from: "alpha", to: "ms-a", kind: "descent" },
          { from: "alpha", to: "ms-b", kind: "descent" },
          { from: "ms-a", to: "ms-b", kind: "contamination", label: "contam." },
        ],
      },
    });

    assert.ok(html.includes('data-mode="stemma"'), "Must mark body data-mode=stemma");
    assert.ok(html.includes('data-diagram="stemma"'), "Must embed Stemma SVG");
    assert.ok(html.includes("Cicero Epistulae Stemma"), "Must include title");
    assert.ok(html.includes("Mediceus 49.9"), "Must include witness label");
    assert.ok(html.includes("Stemma Codicum"), "Must display mode badge");
    assert.ok(html.includes("Content-Security-Policy"), "Must include CSP meta tag");
    assert.equal(
      /\bon(?:click|input|change|load|error)\s*=/i.test(html),
      false,
      "Must not contain inline event handlers",
    );
  });

  it("renders harris mode with stratigraphic contexts and period bands", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "harris",
      theme: "light",
      data: {
        title: "Trench IV Stratigraphy",
        siteName: "Pompeii Regio VI",
        groupByPeriod: true,
        transitiveReduction: true,
        periods: [
          { id: "p-imperial", name: "Imperial", order: 1, dateRange: "1st c. CE" },
          { id: "p-republican", name: "Republican", order: 2, dateRange: "2nd c. BCE" },
        ],
        contexts: [
          { id: "c101", unitNumber: "101", label: "Ash Deposit", type: "deposit", period: "Imperial" },
          { id: "c102", unitNumber: "102", label: "Foundation Cut", type: "cut", period: "Republican" },
          { id: "c103", unitNumber: "103", label: "Cobble Floor", type: "structure", period: "Republican" },
        ],
        relations: [
          { from: "c101", to: "c102", relation: "above" },
          { from: "c102", to: "c103", relation: "cuts" },
          { from: "c101", to: "c103", relation: "above" },
        ],
      },
    });

    assert.ok(html.includes('data-mode="harris"'), "Must mark body data-mode=harris");
    assert.ok(html.includes('data-diagram="harris-matrix"'), "Must embed Harris Matrix SVG");
    assert.ok(html.includes("Trench IV Stratigraphy"), "Must include title");
    assert.ok(html.includes("Ash Deposit"), "Must include deposit node");
    assert.ok(html.includes("Imperial"), "Must include period band");
    assert.ok(html.includes("theme-light"), "Must apply light theme class");
    assert.equal(
      /\bon(?:click|input|change|load|error)\s*=/i.test(html),
      false,
      "Must not contain inline event handlers",
    );
  });

  it("renders conllu mode with dependency arcs and UPOS token tags", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "conllu",
      data: {
        title: "UD Latin Example",
        sentId: "lat-001",
        text: "Gallia est omnis divisa",
        tokens: [
          { id: 1, form: "Gallia", lemma: "Gallia", upos: "PROPN", head: 4, deprel: "nsubj:pass" },
          { id: 2, form: "est", lemma: "sum", upos: "AUX", head: 4, deprel: "aux:pass" },
          { id: 3, form: "omnis", lemma: "omnis", upos: "DET", head: 1, deprel: "det" },
          { id: 4, form: "divisa", lemma: "divido", upos: "VERB", head: 0, deprel: "root" },
        ],
      },
    });

    assert.ok(html.includes('data-mode="conllu"'), "Must mark body data-mode=conllu");
    assert.ok(html.includes('data-diagram="dependency-tree"'), "Must embed Dependency Tree SVG");
    assert.ok(html.includes("Gallia"), "Must include token form");
    assert.ok(html.includes("nsubj:pass"), "Must include dependency relation label");
    assert.ok(html.includes("PROPN"), "Must include UPOS tag");
    assert.equal(
      /\bon(?:click|input|change|load|error)\s*=/i.test(html),
      false,
      "Must not contain inline event handlers",
    );
  });

  it("renders chronology mode with EDTF intervals and anachronism markers", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "chronology",
      data: {
        title: "Early Print Chronology",
        events: [
          { id: "e1", label: "Gutenberg 42-line Bible", edtf: "1454~/1455", lane: "Mainz" },
          { id: "e2", label: "Aldine Virgil", edtf: "1501?", lane: "Venice", beforeIds: ["e1"] },
        ],
      },
    });

    assert.ok(html.includes('data-mode="chronology"'), "Must mark body data-mode=chronology");
    assert.ok(html.includes('data-diagram="chronology-timeline"'), "Must embed Chronology Timeline SVG");
    assert.ok(html.includes("Gutenberg 42-line Bible"), "Must include event label");
    assert.ok(html.includes("1 anachronism conflicts"), "Must detect and display anachronism count");
    assert.equal(
      /\bon(?:click|input|change|load|error)\s*=/i.test(html),
      false,
      "Must not contain inline event handlers",
    );
  });

  it("renders tei-iiif split-pane with xywh overlay boxes, synchronized spans, apparatus notes, and XSS protection", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "tei-iiif",
      title: "Codex Sangallensis f. 12r",
      theme: "dark",
      data: {
        canvasId: "https://iiif.example.org/canvas/f12r",
        canvasLabel: "Fol. 12r",
        manifestId: "https://iiif.example.org/manifest.json",
        imageUrl: "https://iiif.example.org/f12r/full/full/0/default.jpg",
        width: 1200,
        height: 1600,
        zones: [
          {
            id: "zone-line-1",
            xywh: [120, 180, 740, 64],
            label: "L1",
            spanId: "span-1",
          },
          {
            id: "zone-line-2",
            xywh: "xywh=120,260,680,60",
            label: "L2",
            spanId: "span-2",
            uncertain: true,
          },
        ],
        transcription: [
          {
            id: "span-1",
            folio: "12r",
            lineNumber: 1,
            hand: "m1",
            zoneId: "zone-line-1",
            text: "Arma virumque cano, Troiae qui primus ab oris",
            apparatusIds: ["app-1"],
          },
          {
            id: "span-2",
            folio: "12r",
            lineNumber: 2,
            zoneId: "zone-line-2",
            uncertain: true,
            lacuna: true,
            text: "Italiam fato profugus [Laviniaque] venit",
          },
        ],
        apparatus: [
          {
            id: "app-1",
            lemma: "Troiae",
            reading: "Troie",
            witnesses: ["A", "B*"],
            spanId: "span-1",
            zoneId: "zone-line-1",
            type: "orthographic",
            note: "Monophthongized spelling in <script>alert(1)</script> B*",
          },
        ],
      },
    });

    assert.ok(html.includes('data-mode="tei-iiif"'), "Must mark body data-mode=tei-iiif");
    assert.ok(html.includes('data-view="tei-iiif-split"'), "Must render split-pane container");
    assert.ok(html.includes('data-diagram="iiif-facsimile"'), "Must render IIIF SVG overlay");
    assert.ok(
      html.includes('<image href="https://iiif.example.org/f12r/full/full/0/default.jpg"'),
      "Must render IIIF image",
    );
    assert.ok(html.includes('data-zone-id="zone-line-1"'), "Must render zone 1 overlay");
    assert.ok(html.includes('data-xywh="120,180,740,64"'), "Must preserve tuple xywh coordinates");
    assert.ok(html.includes('data-xywh="120,260,680,60"'), "Must parse string xywh= coordinates");
    assert.ok(html.includes('data-span-id="span-1"'), "Must link zone and transcription span");
    assert.ok(
      html.includes("Arma virumque cano, Troiae qui primus ab oris"),
      "Must render diplomatic transcription text",
    );
    assert.ok(html.includes("tag-uncertain") && html.includes("tag-lacuna"), "Must render paleographic status flags");
    assert.ok(html.includes('data-apparatus-id="app-1"'), "Must render critical apparatus entry");
    assert.ok(html.includes("A B*"), "Must render witness sigla");
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "Must escape HTML in apparatus notes");
    assert.equal(html.includes("<script>alert(1)</script>"), false, "Must never inject unescaped script tags");
    assert.equal(
      /\bon(?:click|input|change|load|error)\s*=/i.test(html),
      false,
      "Must not contain inline event handlers",
    );
  });

  it("rejects unsafe javascript: imageUrl and handles empty tei-iiif collections gracefully", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "tei-iiif",
      data: {
        imageUrl: "javascript:alert(1)",
        zones: [],
        transcription: [],
        apparatus: [],
      },
    });

    assert.equal(html.includes("javascript:alert"), false, "Must reject unsafe imageUrl schemes");
    assert.ok(
      html.includes("No TEI diplomatic transcription spans provided."),
      "Must render empty transcription fallback",
    );
    assert.ok(html.includes("No critical apparatus entries recorded."), "Must render empty apparatus fallback");
  });

  it("renders music-score mode with SVG staff engraving, measure summary, and counterpoint alerts", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "music-score",
      title: "Two-Part Chorale",
      theme: "light",
      data: {
        title: "Two-Part Chorale",
        composer: "J.S. Bach",
        clef: "treble",
        timeSignature: "4/4",
        measures: [
          {
            number: 1,
            notes: [
              { id: "n1", pitch: "C4", duration: "quarter" },
              { id: "n2", pitch: "F#4", duration: "half" },
              { id: "n3", pitch: "G4", duration: "quarter" },
            ],
          },
        ],
        violations: [
          {
            kind: "parallel-fifths",
            measure: 1,
            noteIds: ["n1"],
            message: "Parallel fifths alert",
          },
        ],
      },
    });

    assert.ok(html.includes('data-mode="music-score"'));
    assert.ok(html.includes('data-diagram="music-score"'));
    assert.ok(html.includes("Music Score Engraving"));
    assert.ok(html.includes("1 measures"));
    assert.ok(html.includes("1 counterpoint alerts"));
    assert.ok(html.includes("Parallel fifths alert"));
    assert.equal(
      /\bon(?:click|input|change|load|error)\s*=/i.test(html),
      false,
      "Must not contain inline event handlers",
    );
  });

  it("renders sparql-cidoc mode with CIDOC-CRM knowledge-graph SVG, SPARQL table, and XSS protection", () => {
    const html = buildHumanitiesPreviewHtml({
      mode: "sparql-cidoc",
      title: "Mona Lisa Provenance",
      theme: "dark",
      data: {
        entities: [
          { id: "leonardo", type: "E21_Person", label: "Leonardo da Vinci", edtf: "1452-04-15/1519-05-02" },
          { id: "mona_lisa", type: "E22_Human-Made_Object", label: "Mona Lisa <script>alert(1)</script>" },
        ],
        triples: [{ subject: "leonardo", predicate: "P14i_performed", object: "mona_lisa" }],
        query: "SELECT ?person ?obj WHERE { ?person crm:P14i_performed ?obj . }",
        rows: [{ person: "Leonardo da Vinci", obj: "Mona Lisa <img src=x onerror=alert(1)>" }],
      },
    });

    assert.ok(html.includes('data-mode="sparql-cidoc"'));
    assert.ok(html.includes('data-diagram="cidoc-crm-graph"'));
    assert.ok(html.includes('data-view="sparql-cidoc-explorer"'));
    assert.ok(html.includes("SPARQL / CIDOC-CRM Explorer"));
    assert.ok(html.includes("E21_Person"));
    assert.ok(html.includes("P14i_performed"));
    assert.ok(html.includes("SELECT ?person ?obj"));
    assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));
    assert.equal(html.includes("<script>alert(1)</script>"), false, "Must never inject unescaped scripts");
    assert.equal(html.includes("<img src=x"), false, "Must never inject unescaped img tags");
    const htmlWithoutDataAttrs = html.replace(/\sdata-[a-z0-9-]+="[^"]*"/gi, "");
    assert.equal(
      /<[^>]+\bon(?:click|input|change|load|error)\s*=/i.test(htmlWithoutDataAttrs),
      false,
      "Must not contain inline event handlers",
    );
  });

  it("auto-dispatches parseHumanitiesDocumentToPreview across all supported humanities formats", () => {
    const tei = parseHumanitiesDocumentToPreview(
      "inscription.epidoc.xml",
      `<TEI><teiHeader><fileDesc><titleStmt><title>CIL VI 123</title></titleStmt></fileDesc></teiHeader><facsimile><surface><zone xml:id="z1" ulx="10" uly="20" lrx="300" lry="80"/></surface></facsimile><text><body><ab><l n="1" facs="#z1">SPQR</l></ab></body></text></TEI>`,
    );
    assert.equal(tei.mode, "tei-iiif");
    if (tei.mode === "tei-iiif") {
      assert.equal(tei.data.zones.length, 1);
      assert.equal(tei.data.transcription[0]?.text, "SPQR");
    }

    const harris = parseHumanitiesDocumentToPreview(
      "trench.hm",
      `matrix "Trench IV" { unit 101 { type: deposit; period: "Imperial"; above: 102; } unit 102 { type: cut; period: "Republican"; } }`,
    );
    assert.equal(harris.mode, "harris");
    if (harris.mode === "harris") {
      assert.equal(harris.data.contexts.length, 2);
      assert.equal(harris.data.relations.length, 1);
    }

    const conllu = parseHumanitiesDocumentToPreview(
      "lat.conllu",
      `# sent_id = s1\n# text = Gallia est\n1\tGallia\tGallia\tPROPN\t_\t_\t2\tnsubj\t_\t_\n2\test\tsum\tVERB\t_\t_\t0\troot\t_\t_\n`,
    );
    assert.equal(conllu.mode, "conllu");
    if (conllu.mode === "conllu") {
      assert.equal(conllu.data.tokens.length, 2);
    }

    const edtf = parseHumanitiesDocumentToPreview("timeline.edtf", `1454~/1455 # Gutenberg\n1501? # Aldine`);
    assert.equal(edtf.mode, "chronology");
    if (edtf.mode === "chronology") {
      assert.equal(edtf.data.events.length, 2);
    }

    const mei = parseHumanitiesDocumentToPreview(
      "chorale.mei",
      `<mei><meiHead><fileDesc><titleStmt><title>MEI Piece</title></titleStmt></fileDesc></meiHead><music><body><mdiv><score><section><measure n="1"><staff n="1"><layer n="1"><note pname="c" oct="4" dur="4"/></layer></staff></measure></section></score></mdiv></body></music></mei>`,
    );
    assert.equal(mei.mode, "music-score");
    if (mei.mode === "music-score") {
      assert.equal(mei.data.measures.length, 1);
    }

    const krn = parseHumanitiesDocumentToPreview(
      "chorale.krn",
      `!! OTL: Bach Excerpt\n**kern\n*clefG2\n*M4/4\n=1\n4c\n4d\n*-`,
    );
    assert.equal(krn.mode, "music-score");
    if (krn.mode === "music-score") {
      assert.equal(krn.data.title, "Bach Excerpt");
    }

    const crm = parseHumanitiesDocumentToPreview(
      "mona.crm",
      `timespan ts1 edtf "1503/1519";\nentity leo : E21_Person { label: "Leonardo"; }\nentity mona : E22_Human-Made_Object { label: "Mona Lisa"; }\ntriple leo P14i_performed mona;`,
    );
    assert.equal(crm.mode, "sparql-cidoc");
    if (crm.mode === "sparql-cidoc") {
      assert.equal(crm.data.entities.length, 2);
      assert.equal(crm.data.triples.length, 1);
    }

    const iiif = parseHumanitiesDocumentToPreview(
      "folios.iiif.json",
      JSON.stringify({
        "@context": "http://iiif.io/api/presentation/3/context.json",
        id: "https://example.org/manifest",
        type: "Manifest",
        label: { en: ["Codex Folio"] },
        items: [
          {
            id: "https://example.org/canvas/1",
            type: "Canvas",
            width: 1000,
            height: 1400,
            items: [
              {
                type: "AnnotationPage",
                items: [{ type: "Annotation", body: { id: "https://example.org/f1.jpg" } }],
              },
            ],
            annotations: [
              {
                type: "AnnotationPage",
                items: [
                  {
                    type: "Annotation",
                    body: { type: "TextualBody", value: "Incipit" },
                    target: "https://example.org/canvas/1#xywh=10,20,300,50",
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    assert.equal(iiif.mode, "tei-iiif");
    if (iiif.mode === "tei-iiif") {
      assert.equal(iiif.data.zones.length, 1);
      assert.equal(iiif.data.transcription[0]?.text, "Incipit");
    }
  });
});
