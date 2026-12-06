// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildChronologyTimelineDiagram,
  buildDependencyTreeDiagram,
  buildHarrisMatrixDiagram,
  buildStemmaDiagram,
  parseEdtfExpression,
  renderChronologyTimelineDiagramSvg,
  renderDependencyTreeDiagramSvg,
  renderHarrisMatrixDiagramSvg,
  renderHumanitiesDiagramSvg,
  renderStemmaDiagramSvg,
  type ChronologyTimelineDiagramInput,
  type DependencyTreeDiagramInput,
  type HarrisMatrixDiagramInput,
  type StemmaDiagramInput,
} from "../src/humanities-diagram-builder.js";

describe("Humanities Diagram Builders", () => {
  describe("1. Stemma Codicum Builder", () => {
    const sampleStemma: StemmaDiagramInput = {
      title: "Sophocles — Antigone",
      tradition: "Laurentian & Roman Families",
      nodes: [
        { id: "omega", siglum: "ω", label: "Archetype ω", kind: "archetype", date: "s. IV–V" },
        { id: "alpha", siglum: "α", label: "Hyparchetype α", kind: "hyparchetype", date: "s. IX" },
        { id: "beta", siglum: "β", label: "Hyparchetype β", kind: "lost", date: "s. X" },
        {
          id: "L",
          siglum: "L",
          label: "Laurentianus 32.9",
          kind: "extant",
          date: "ca. 960",
          provenance: "Constantinople",
        },
        {
          id: "A",
          siglum: "A",
          label: "Parisinus gr. 2712",
          kind: "extant",
          date: "s. XIII",
          provenance: "Thessalonica",
        },
        { id: "R", siglum: "R", label: "Vaticanus gr. 2291", kind: "extant", date: "s. XV", fragmentary: true },
      ],
      edges: [
        { from: "omega", to: "alpha", kind: "descent" },
        { from: "omega", to: "beta", kind: "descent" },
        { from: "alpha", to: "L", kind: "descent" },
        { from: "alpha", to: "A", kind: "descent" },
        { from: "beta", to: "R", kind: "descent" },
        { from: "beta", to: "A", kind: "contamination", label: "lateral readings" },
      ],
    };

    it("computes top-down layered coordinates and witness siglum badges", () => {
      const diagram = buildStemmaDiagram(sampleStemma);
      assert.equal(diagram.diagramType, "Stemma");
      assert.equal(diagram.layout, "none");
      assert.equal(diagram.nodes.length, 6);
      assert.equal(diagram.edges.length, 6);

      const byId = new Map(diagram.nodes.map((n) => [n.id, n]));
      const omega = byId.get("omega")!;
      const alpha = byId.get("alpha")!;
      const beta = byId.get("beta")!;
      const msL = byId.get("L")!;
      const msA = byId.get("A")!;
      const msR = byId.get("R")!;

      assert.ok((omega.y ?? 0) < (alpha.y ?? 0), "Archetype must sit above hyparchetype alpha");
      assert.equal(alpha.y, beta.y, "Sibling hyparchetypes share the same vertical layer");
      assert.notEqual(alpha.x, beta.x, "Sibling hyparchetypes must be horizontally separated");
      assert.ok((alpha.y ?? 0) < (msL.y ?? 0), "Extant witnesses sit below hyparchetypes");
      assert.equal(msL.y, msA.y);
      assert.equal(msA.y, msR.y);
      assert.equal(omega.autoLayout, false);

      // Siglum badge and lost dashed styling
      assert.equal(omega.attrs?.["siglum"]?.["text"], "ω");
      assert.equal(beta.attrs?.["siglum"]?.["text"], "*β");
      assert.ok(beta.attrs?.["body"]?.["strokeDasharray"], "Lost witness uses dashed border");
      assert.equal(alpha.data?.["isLost"], true);
      assert.equal(msL.data?.["isLost"], false);

      // Contamination edge has dashed styling and metadata flag
      const contamEdge = diagram.edges.find((e) => e.data?.["isContamination"] === true);
      assert.ok(contamEdge, "Expected a contamination edge");
      assert.ok(contamEdge.attrs?.line?.["strokeDasharray"], "Contamination edge must be dashed");
      assert.equal(diagram.metadata?.["contaminationCount"], 1);
    });

    it("renders valid light and dark stemma SVGs with contamination arcs and escaped XML", () => {
      const escapedInput: StemmaDiagramInput = {
        ...sampleStemma,
        title: "Stemma <A & B>",
      };
      const lightSvg = renderStemmaDiagramSvg(escapedInput, { theme: "light" });
      const darkSvg = renderStemmaDiagramSvg(escapedInput, { theme: "dark" });

      for (const svg of [lightSvg, darkSvg]) {
        assert.ok(svg.startsWith("<svg "));
        assert.ok(svg.endsWith("</svg>"));
        assert.ok(svg.includes('data-diagram="stemma"'));
        assert.ok(svg.includes("Stemma &lt;A &amp; B&gt;"));
        assert.ok(svg.includes('data-contamination="true"'));
        assert.ok(svg.includes('stroke-dasharray="6 4"'));
        assert.ok(svg.includes("lateral readings"));
        assert.ok(svg.includes("Laurentianus 32.9"));
      }
      assert.notEqual(lightSvg, darkSvg);
    });

    it("handles empty stemma input gracefully", () => {
      const emptyDiagram = buildStemmaDiagram({ nodes: [], edges: [] });
      assert.equal(emptyDiagram.nodes.length, 0);
      assert.equal(emptyDiagram.edges.length, 0);
      const svg = renderStemmaDiagramSvg({ nodes: [], edges: [] });
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
    });
  });

  describe("2. Harris Matrix Builder", () => {
    const sampleHarris: HarrisMatrixDiagramInput = {
      siteName: "Trench IV — Villa Romana",
      periods: [
        { id: "modern", name: "Modern", order: 0, dateRange: "19th–20th c." },
        { id: "medieval", name: "Medieval", order: 1, dateRange: "12th–14th c." },
        { id: "roman", name: "Roman", order: 2, dateRange: "2nd–4th c." },
      ],
      contexts: [
        { id: "101", unitNumber: "101", label: "Topsoil", type: "deposit", period: "Modern", elevation: "+14.2m" },
        { id: "102", unitNumber: "102", label: "Robber Trench Fill", type: "fill", period: "Medieval" },
        { id: "103", unitNumber: "103", label: "Robber Cut", type: "cut", period: "Medieval" },
        {
          id: "104",
          unitNumber: "104",
          label: "Mosaic Floor",
          type: "structure",
          period: "Roman",
          finds: ["Tesserae"],
        },
        { id: "105", unitNumber: "105", label: "Makeup Layer", type: "deposit", period: "Roman" },
        { id: "106", unitNumber: "106", label: "Wall Footing", type: "structure", period: "Roman" },
      ],
      relations: [
        { from: "101", to: "102", relation: "above" },
        { from: "102", to: "103", relation: "fills" },
        // Transitive redundant edge: 101 -> 103 (via 101 -> 102 -> 103)
        { from: "101", to: "103", relation: "above" },
        { from: "103", to: "104", relation: "cuts" },
        { from: "104", to: "105", relation: "above" },
        // Transitive redundant edge: 101 -> 105
        { from: "101", to: "105", relation: "above" },
        { from: "104", to: "106", relation: "contemporary", label: "=" },
      ],
    };

    it("applies transitive reduction and period swimlane grouping", () => {
      const reduced = buildHarrisMatrixDiagram(sampleHarris);
      assert.equal(reduced.diagramType, "HarrisMatrix");
      assert.equal(reduced.layout, "none");

      // 3 period container bands + 6 stratigraphic context boxes = 9 nodes
      assert.equal(reduced.nodes.length, 9);
      assert.equal(reduced.metadata?.["removedTransitiveEdges"], 2);
      assert.equal(reduced.edges.length, 5);
      assert.ok(
        !reduced.edges.some((e) => e.source === "101" && e.target === "103"),
        "Redundant transitive edge 101 -> 103 must be removed",
      );
      assert.ok(
        !reduced.edges.some((e) => e.source === "101" && e.target === "105"),
        "Redundant transitive edge 101 -> 105 must be removed",
      );

      // Verify period ordering top-to-bottom (Modern < Medieval < Roman)
      const bands = reduced.nodes.filter((n) => n.data?.["isPeriodGroup"] === true);
      assert.equal(bands.length, 3);
      assert.ok((bands[0]!.y ?? 0) < (bands[1]!.y ?? 0));
      assert.ok((bands[1]!.y ?? 0) < (bands[2]!.y ?? 0));

      // Verify context stratification y ordering
      const byId = new Map(reduced.nodes.map((n) => [n.id, n]));
      assert.ok((byId.get("101")!.y ?? 0) < (byId.get("102")!.y ?? 0));
      assert.ok((byId.get("102")!.y ?? 0) < (byId.get("103")!.y ?? 0));
      assert.ok((byId.get("103")!.y ?? 0) < (byId.get("104")!.y ?? 0));
      assert.ok((byId.get("104")!.y ?? 0) < (byId.get("105")!.y ?? 0));

      // Contemporary contexts share the same rank/y
      assert.equal(byId.get("104")!.y, byId.get("106")!.y);

      // Check parent assignment to period band
      assert.ok(byId.get("104")!.parent?.startsWith("period_band_"));
    });

    it("preserves all edges when transitiveReduction is disabled", () => {
      const unreduced = buildHarrisMatrixDiagram({
        ...sampleHarris,
        transitiveReduction: false,
        groupByPeriod: false,
      });
      assert.equal(unreduced.nodes.length, 6);
      assert.equal(unreduced.edges.length, 7);
      assert.equal(unreduced.metadata?.["removedTransitiveEdges"], 0);
    });

    it("renders valid Harris Matrix SVGs with period bands and cut badges", () => {
      const svg = renderHarrisMatrixDiagramSvg(sampleHarris, { theme: "dark" });
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
      assert.ok(svg.includes('data-diagram="harris-matrix"'));
      assert.ok(svg.includes("Modern (19th–20th c.)"));
      assert.ok(svg.includes("[103] CUT"));
      assert.ok(svg.includes("2 transitive reduced"));
      assert.ok(svg.includes("Mosaic Floor"));
    });
  });

  describe("3. CoNLL-U Dependency Tree Builder", () => {
    const sampleDep: DependencyTreeDiagramInput = {
      sentId: "sent-001",
      text: "The curious scholar read old manuscripts.",
      tokens: [
        { id: 1, form: "The", lemma: "the", upos: "DET", head: 3, deprel: "det" },
        { id: 2, form: "curious", lemma: "curious", upos: "ADJ", head: 3, deprel: "amod" },
        { id: 3, form: "scholar", lemma: "scholar", upos: "NOUN", head: 4, deprel: "nsubj" },
        { id: 4, form: "read", lemma: "read", upos: "VERB", head: 0, deprel: "root" },
        { id: 5, form: "old", lemma: "old", upos: "ADJ", head: 6, deprel: "amod" },
        { id: 6, form: "manuscripts", lemma: "manuscript", upos: "NOUN", head: 4, deprel: "obj" },
        { id: 7, form: ".", lemma: ".", upos: "PUNCT", head: 4, deprel: "punct" },
      ],
    };

    it("places tokens along a linear baseline and scales arc height by span", () => {
      const diagram = buildDependencyTreeDiagram(sampleDep);
      assert.equal(diagram.diagramType, "DependencyTree");
      assert.equal(diagram.layout, "none");
      // 1 ROOT + 7 tokens = 8 nodes; 7 dependency arcs
      assert.equal(diagram.nodes.length, 8);
      assert.equal(diagram.edges.length, 7);

      const tokens = diagram.nodes.filter((n) => n.id.startsWith("tok_") && n.id !== "tok_root");
      assert.equal(tokens.length, 7);

      const baselineY = tokens[0]!.y;
      for (let i = 1; i < tokens.length; i++) {
        assert.equal(tokens[i]!.y, baselineY, "All tokens must lie on the same horizontal baseline");
        assert.ok((tokens[i]!.x ?? 0) > (tokens[i - 1]!.x ?? 0), "Token X coordinates increase left-to-right");
      }

      // Check span-scaled apex height: det (span 2: 1<-3) rises higher (smaller y) than amod (span 1: 2<-3)
      const detArc = diagram.edges.find((e) => e.data?.["deprel"] === "det")!;
      const amodArc = diagram.edges.find((e) => e.data?.["deprel"] === "amod" && e.data?.["depId"] === 2)!;
      assert.ok((detArc.vertices?.[0]?.y ?? 0) < (amodArc.vertices?.[0]?.y ?? 0), "Longer span arcs rise higher");
      assert.equal(diagram.metadata?.["nonProjectiveArcCount"], 0);
    });

    it("detects non-projective crossing arcs", () => {
      const crossingInput: DependencyTreeDiagramInput = {
        tokens: [
          { id: 1, form: "A", upos: "NOUN", head: 3, deprel: "nsubj" },
          { id: 2, form: "B", upos: "ADV", head: 4, deprel: "advmod" },
          { id: 3, form: "C", upos: "VERB", head: 0, deprel: "root" },
          { id: 4, form: "D", upos: "NOUN", head: 3, deprel: "obj" },
        ],
      };
      const diagram = buildDependencyTreeDiagram(crossingInput);
      assert.equal(diagram.metadata?.["nonProjectiveArcCount"], 2);
      const nonProj = diagram.edges.filter((e) => e.data?.["isNonProjective"] === true);
      assert.equal(nonProj.length, 2);
      assert.ok(nonProj[0]!.attrs?.line?.["strokeDasharray"]);
    });

    it("renders valid CoNLL-U dependency arc SVGs with UPOS badges", () => {
      const svg = renderDependencyTreeDiagramSvg(sampleDep, { theme: "light" });
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
      assert.ok(svg.includes('data-diagram="dependency-tree"'));
      assert.ok(svg.includes("ROOT"));
      assert.ok(svg.includes("3 · NOUN"));
      assert.ok(svg.includes("4 · VERB"));
      assert.ok(svg.includes("nsubj"));
      assert.ok(svg.includes("manuscripts"));
    });
  });

  describe("4. EDTF Chronology Timeline Builder", () => {
    it("parses EDTF dates, intervals, approximate (~), uncertain (?), and unspecified (X) bounds", () => {
      const exact = parseEdtfExpression("1453-05-29");
      assert.equal(Math.floor(exact.startYear), 1453);
      assert.equal(exact.isApproximate, false);
      assert.equal(exact.isUncertain, false);

      const approxBce = parseEdtfExpression("-0490~");
      assert.equal(approxBce.startYear, -490);
      assert.equal(approxBce.isApproximate, true);
      assert.equal(approxBce.isUncertain, false);

      const intervalUncertain = parseEdtfExpression("1347/1351?");
      assert.equal(intervalUncertain.startYear, 1347);
      assert.equal(intervalUncertain.endYear, 1351);
      assert.equal(intervalUncertain.isInterval, true);
      assert.equal(intervalUncertain.isUncertain, true);

      const decade = parseEdtfExpression("181X");
      assert.equal(decade.startYear, 1810);
      assert.equal(decade.endYear, 1819);
      assert.equal(decade.isUncertain, true);

      const both = parseEdtfExpression("1500%");
      assert.equal(both.isApproximate, true);
      assert.equal(both.isUncertain, true);
    });

    const sampleChronology: ChronologyTimelineDiagramInput = {
      title: "Mediterranean Manuscript Chronology",
      events: [
        { id: "e_papyrus", label: "Herculaneum Papyrus", edtf: "-0050~", beforeIds: ["e_codex"] },
        { id: "e_codex", label: "Codex Sinaiticus", edtf: "0330/0360?" },
        { id: "e_palimpsest", label: "Archimedes Palimpsest", edtf: "0975~/1000~" },
        { id: "e_gloss", label: "Impossible Early Gloss", edtf: "1450", beforeIds: ["e_codex"] },
      ],
      constraints: [{ from: "e_codex", to: "e_palimpsest", kind: "precedes", label: "precedes" }],
    };

    it("computes chronological timeline positions, uncertainty markers, and anachronism conflicts", () => {
      const diagram = buildChronologyTimelineDiagram(sampleChronology);
      assert.equal(diagram.diagramType, "ChronologyTimeline");
      assert.equal(diagram.layout, "none");
      assert.equal(diagram.nodes.length, 4);
      assert.equal(diagram.edges.length, 3);
      assert.equal(diagram.metadata?.["anachronismCount"], 1);
      assert.equal(diagram.metadata?.["uncertainCount"], 3);

      const byId = new Map(diagram.nodes.map((n) => [n.id, n]));
      const papyrus = byId.get("e_papyrus")!;
      const codex = byId.get("e_codex")!;
      const palimpsest = byId.get("e_palimpsest")!;
      const gloss = byId.get("e_gloss")!;

      assert.ok((papyrus.x ?? 0) < (codex.x ?? 0), "50 BCE sits left of 330 CE");
      assert.ok((codex.x ?? 0) < (palimpsest.x ?? 0), "330 CE sits left of 975 CE");
      assert.ok((palimpsest.x ?? 0) < (gloss.x ?? 0), "975 CE sits left of 1450 CE");

      assert.equal(papyrus.data?.["isApproximate"], true);
      assert.equal(codex.data?.["isUncertain"], true);
      assert.ok(codex.attrs?.["body"]?.["strokeDasharray"], "Uncertain range uses dashed border");

      // Anachronism detected: e_gloss (1450) claims beforeIds: ["e_codex"] (0330/0360)
      assert.equal(gloss.data?.["hasAnachronism"], true);
      assert.equal(codex.data?.["hasAnachronism"], true);
      const conflictEdge = diagram.edges.find((e) => e.data?.["isAnachronism"] === true);
      assert.ok(conflictEdge, "Expected an anachronism conflict edge");
      assert.ok(String(gloss.attrs?.["edtf"]?.["text"]).includes("ANACHRONISM"));
    });

    it("renders valid chronology SVGs in light and dark themes and supports generic renderHumanitiesDiagramSvg", () => {
      const svg = renderChronologyTimelineDiagramSvg(sampleChronology, { theme: "dark" });
      assert.ok(svg.startsWith("<svg ") && svg.endsWith("</svg>"));
      assert.ok(svg.includes('data-diagram="chronology-timeline"'));
      assert.ok(svg.includes("~APPROX"));
      assert.ok(svg.includes("?UNCERTAIN"));
      assert.ok(svg.includes("⚠ ANACHRONISM"));
      assert.ok(svg.includes("1 anachronism conflicts"));

      // Generic RenderDiagramInput -> SVG helper works for all 4 diagram outputs
      for (const built of [
        buildStemmaDiagram({ nodes: [{ id: "w", siglum: "ω", kind: "archetype" }], edges: [] }),
        buildHarrisMatrixDiagram({ contexts: [{ id: "101", label: "Layer" }], relations: [] }),
        buildDependencyTreeDiagram({ tokens: [{ id: 1, form: "Salve", upos: "INTJ", head: 0, deprel: "root" }] }),
        buildChronologyTimelineDiagram(sampleChronology),
      ]) {
        const genericSvg = renderHumanitiesDiagramSvg(built, { theme: "light" });
        assert.ok(genericSvg.startsWith("<svg ") && genericSvg.endsWith("</svg>"));
      }
    });
  });
});
