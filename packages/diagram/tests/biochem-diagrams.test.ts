// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDexpiPidDiagram } from "../src/dexpi-pid-builder.js";
import {
  buildDexpiPidDiagram as buildDexpiFromIndex,
  buildMetabolicFluxDiagram as buildFluxFromIndex,
  buildSbgnProcessDiagram as buildSbgnFromIndex,
  buildSbolVisualDiagram as buildSbolFromIndex,
} from "../src/index.js";
import { buildMetabolicFluxDiagram } from "../src/metabolic-flux-builder.js";
import { buildSbgnProcessDiagram, buildSbolVisualDiagram } from "../src/sbgn-sbol-builder.js";

describe("Workstream D: Biochemical & Process Diagram Builders", () => {
  it("exports all Workstream D builders cleanly from package index", () => {
    assert.equal(buildDexpiFromIndex, buildDexpiPidDiagram);
    assert.equal(buildSbolFromIndex, buildSbolVisualDiagram);
    assert.equal(buildSbgnFromIndex, buildSbgnProcessDiagram);
    assert.equal(buildFluxFromIndex, buildMetabolicFluxDiagram);
  });

  it("DEXPI P&ID: renders all ISA-5.1 equipment symbols, piping, and live stream-table overlays", () => {
    const result = buildDexpiPidDiagram({
      title: "Acetic Acid & Esterification Unit <P&ID>",
      equipment: [
        { id: "V101", tag: "V-101", name: "Feed Drum", kind: "Vessel" },
        { id: "P101", tag: "P-101", name: "Charge Pump", kind: "Pump" },
        { id: "E101", tag: "E-101", name: "Preheater", kind: "HeatExchanger" },
        { id: "R101", tag: "R-101", name: "CSTR Reactor", kind: "Reactor" },
        { id: "CV101", tag: "LCV-101", name: "Level Valve", kind: "Valve" },
        { id: "T101", tag: "T-101", name: "Product Column", kind: "DistillationColumn" },
        { id: "TIC101", tag: "TIC-101", kind: "InstrumentBubble", setpoint: "365 K" },
      ],
      piping: [
        {
          id: "pipe_1",
          from: "V101",
          to: "P101",
          lineNumber: "L-101",
          streamId: "S1",
          T: 298.15,
          P: 1.2,
          molarFlow: 45.0,
          vaporFraction: 0.0,
        },
        {
          id: "pipe_2",
          from: "P101",
          to: "E101",
          lineNumber: "L-102",
          streamId: "S2",
          T: 300.5,
          P: 4.5,
          molarFlow: 45.0,
          vaporFraction: 0.0,
        },
        {
          id: "pipe_3",
          from: "E101",
          to: "R101",
          lineNumber: "L-103",
          streamId: "S3",
          T: 365.0,
          P: 4.2,
          molarFlow: 45.0,
          vaporFraction: 0.15,
        },
        {
          id: "pipe_4",
          from: "R101",
          to: "CV101",
          lineNumber: "L-104",
          streamId: "S4",
          T: 372.4,
          P: 3.9,
          molarFlow: 44.8,
          vaporFraction: 0.25,
        },
        {
          id: "pipe_5",
          from: "CV101",
          to: "T101",
          lineNumber: "L-105",
          streamId: "S5",
          T: 371.0,
          P: 1.5,
          molarFlow: 44.8,
          vaporFraction: 0.62,
        },
        {
          id: "sig_1",
          from: "R101",
          to: "TIC101",
          kind: "instrument",
          label: "TT-101",
        },
      ],
    });

    assert.equal(result.nodes.length, 7);
    assert.equal(result.edges.length, 6);
    assert.equal(result.streamTable.length, 5);
    assert.ok(result.width > 0 && result.height > 0);
    assert.ok(result.svg.startsWith("<svg"));
    assert.ok(result.svg.trimEnd().endsWith("</svg>"));
    assert.ok(result.svg.includes("&lt;P&amp;ID&gt;"), "Must XML-escape title characters");
    assert.ok(result.svg.includes('data-kind="Reactor"'));
    assert.ok(result.svg.includes('data-kind="DistillationColumn"'));
    assert.ok(result.svg.includes('data-kind="HeatExchanger"'));
    assert.ok(result.svg.includes('data-kind="Pump"'));
    assert.ok(result.svg.includes('data-kind="Valve"'));
    assert.ok(result.svg.includes('data-kind="InstrumentBubble"'));
    assert.ok(result.svg.includes('id="dexpi-stream-table"'));
    assert.ok(result.svg.includes('data-stream-overlay="S3"'));
    assert.ok(result.svg.includes("365.0 K"));
    assert.ok(result.svg.includes("0.620"));
  });

  it("SBOL Visual: renders 5'->3' ordered glyphs (promoter, rbs, cds, terminator, operator, scar) with regulatory arcs", () => {
    const result = buildSbolVisualDiagram({
      title: "LacI Toggle Circuit",
      parts: [
        { id: "pLac", label: "pLac", role: "promoter" },
        { id: "lacO", label: "lacO", role: "operator" },
        { id: "rbs1", label: "B0034", role: "rbs" },
        { id: "gfp", label: "GFP", role: "cds" },
        { id: "scar1", label: "scar", role: "scar" },
        { id: "term1", label: "B0015", role: "terminator" },
      ],
      regulations: [
        { id: "reg_rep", from: "gfp", to: "lacO", type: "repression", label: "Repress" },
        { id: "reg_act", from: "gfp", to: "pLac", type: "activation", label: "Activate" },
      ],
    });

    assert.equal(result.nodes.length, 6);
    assert.equal(result.edges.length, 2);
    assert.ok(result.width > 0 && result.height > 0);

    // Strictly ordered 5' -> 3' left-to-right
    for (let i = 1; i < result.nodes.length; i++) {
      assert.ok(
        result.nodes[i]!.x > result.nodes[i - 1]!.x,
        `Expected part ${result.nodes[i]!.id} to be positioned to the right of ${result.nodes[i - 1]!.id}`,
      );
      assert.equal(result.nodes[i]!.orderIndex, i);
    }

    assert.ok(result.svg.startsWith("<svg"));
    assert.ok(result.svg.trimEnd().endsWith("</svg>"));
    assert.ok(result.svg.includes("5&apos;"));
    assert.ok(result.svg.includes("3&apos;"));
    assert.ok(result.svg.includes('data-role="promoter"'));
    assert.ok(result.svg.includes('data-role="rbs"'));
    assert.ok(result.svg.includes('data-role="cds"'));
    assert.ok(result.svg.includes('data-role="terminator"'));
    assert.ok(result.svg.includes('data-role="operator"'));
    assert.ok(result.svg.includes('data-role="scar"'));
    assert.ok(result.svg.includes('marker-end="url(#sbol-repression)"'));
    assert.ok(result.svg.includes('marker-end="url(#sbol-activation)"'));
  });

  it("SBGN Process Description: renders macromolecule, simple_chemical, process square, catalysis & inhibition arcs", () => {
    const result = buildSbgnProcessDiagram({
      title: "MAPK Phosphorylation Step",
      species: [
        { id: "ERK", label: "ERK", kind: "macromolecule" },
        { id: "ATP", label: "ATP", kind: "simple_chemical" },
        { id: "ERK_P", label: "ERK-P", kind: "macromolecule", stateVariable: "P" },
        { id: "MEK", label: "MEK1", kind: "macromolecule" },
        { id: "U0126", label: "U0126", kind: "simple_chemical" },
      ],
      processes: [
        {
          id: "phos",
          label: "v_phos",
          reactants: ["ERK", "ATP"],
          products: [{ species: "ERK_P", stoichiometry: 1 }],
          modifiers: [
            { species: "MEK", kind: "catalysis" },
            { species: "U0126", kind: "inhibition" },
          ],
        },
      ],
    });

    assert.equal(result.nodes.length, 6); // 5 species + 1 process square
    assert.equal(result.edges.length, 5); // 2 consumption + 1 production + 1 catalysis + 1 inhibition
    assert.ok(result.width > 0 && result.height > 0);
    assert.ok(result.nodes.some((n) => n.kind === "process"));
    assert.ok(result.nodes.some((n) => n.kind === "macromolecule"));
    assert.ok(result.nodes.some((n) => n.kind === "simple_chemical"));

    assert.ok(result.svg.startsWith("<svg"));
    assert.ok(result.svg.trimEnd().endsWith("</svg>"));
    assert.ok(result.svg.includes('data-kind="process"'));
    assert.ok(result.svg.includes('data-kind="macromolecule"'));
    assert.ok(result.svg.includes('data-kind="simple_chemical"'));
    assert.ok(result.svg.includes('marker-end="url(#sbgn-pd-catalysis)"'));
    assert.ok(result.svg.includes('marker-end="url(#sbgn-pd-inhibition)"'));
    assert.ok(result.svg.includes('marker-end="url(#sbgn-pd-arrow)"'));
  });

  it("Metabolic Flux Map: scales stroke width, dynamically colors magnitudes, and reverses negative flux arrows", () => {
    const result = buildMetabolicFluxDiagram(
      {
        title: "Central Carbon FBA Slice",
        metabolites: [
          { id: "glc", label: "D-Glucose" },
          { id: "g6p", label: "G6P" },
          { id: "f6p", label: "F6P" },
          { id: "pyr", label: "Pyruvate" },
        ],
        reactions: [
          { id: "HEX1", label: "HEX1", reactants: ["glc"], products: ["g6p"] },
          { id: "PGI", label: "PGI", reversible: true, reactants: ["g6p"], products: ["f6p"] },
          { id: "PYK", label: "PYK", reactants: ["f6p"], products: ["pyr"] },
        ],
      },
      {
        HEX1: 12.0,
        PGI: -4.5,
        PYK: 0.0,
      },
    );

    assert.equal(result.nodes.length, 7); // 4 metabolites + 3 reactions
    assert.equal(result.edges.length, 6); // 2 segments per reaction
    assert.equal(result.maxAbsFlux, 12.0);
    assert.ok(result.width > 0 && result.height > 0);

    const hexProdEdge = result.edges.find((e) => e.reactionId === "HEX1" && e.role === "product")!;
    const pgiReactEdge = result.edges.find((e) => e.reactionId === "PGI" && e.role === "reactant")!;
    const pgiProdEdge = result.edges.find((e) => e.reactionId === "PGI" && e.role === "product")!;
    const pykProdEdge = result.edges.find((e) => e.reactionId === "PYK" && e.role === "product")!;

    // Stroke width scales monotonically with |flux|
    assert.ok(hexProdEdge.strokeWidth > pgiReactEdge.strokeWidth);
    assert.ok(pgiReactEdge.strokeWidth > pykProdEdge.strokeWidth);
    assert.notEqual(hexProdEdge.color, pgiReactEdge.color);
    assert.notEqual(pgiReactEdge.color, pykProdEdge.color);

    // Negative flux (-4.5 on PGI) reverses direction and moves arrow to reaction -> reactant
    assert.equal(pgiReactEdge.reversed, true);
    assert.equal(pgiReactEdge.direction, "reverse");
    assert.equal(pgiReactEdge.source, "PGI");
    assert.equal(pgiReactEdge.target, "g6p");
    assert.equal(pgiReactEdge.hasArrow, true);

    assert.equal(pgiProdEdge.reversed, true);
    assert.equal(pgiProdEdge.source, "f6p");
    assert.equal(pgiProdEdge.target, "PGI");
    assert.equal(pgiProdEdge.hasArrow, false);

    // Zero flux is inactive without arrowhead
    assert.equal(pykProdEdge.direction, "inactive");
    assert.equal(pykProdEdge.hasArrow, false);

    assert.ok(result.svg.startsWith("<svg"));
    assert.ok(result.svg.trimEnd().endsWith("</svg>"));
    assert.ok(result.svg.includes("+12.00 mmol/gDW/h"));
    assert.ok(result.svg.includes("-4.50 mmol/gDW/h"));
    assert.ok(result.svg.includes('data-reversed="true"'));
  });
});
