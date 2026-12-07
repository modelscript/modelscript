// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vscodeMockUrl = pathToFileURL(path.resolve(__dirname, "./mocks/vscode.ts")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "vscode") {
      return { url: vscodeMockUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const vscode = await import("vscode");
const { BioChemStudioPanel, parseJcampXyData, renderBioChemStudioHtml, renderJcampSpectrumSvg } =
  await import("../src/biochem-studio-panel.js");

describe("BioChem Studio Webview Panel (renderBioChemStudioHtml & BioChemStudioPanel)", () => {
  it("renders dexpi-pid mode with equipment SVG, stream table, mode metadata, and HTML escaping", () => {
    const html = renderBioChemStudioHtml({
      mode: "dexpi-pid",
      title: 'Ethylene Reactor <script>alert("xss")</script>',
      theme: "dark",
      model: {
        title: "CSTR Train",
        equipment: [
          { id: "P-101", tag: "P-101", name: "Feed Pump", kind: "Pump" },
          { id: "R-201", tag: "R-201", name: 'Reactor <img src="x">', kind: "Reactor" },
          { id: "TIC-201", tag: "TIC-201", kind: "InstrumentBubble", setpoint: "350 K" },
        ],
        piping: [
          {
            id: "L-1",
            from: "P-101",
            to: "R-201",
            streamId: "S-101 <script>bad()</script>",
            T: 320.5,
            P: 4.2,
            molarFlow: 85.0,
            vaporFraction: 0.15,
          },
          { id: "SIG-1", from: "TIC-201", to: "R-201", kind: "instrument", label: "4-20 mA" },
        ],
      },
    });

    assert.ok(html.includes('data-mode="dexpi-pid"'), "Must set body data-mode=dexpi-pid");
    assert.ok(html.includes('data-standard="DEXPI / ISA-5.1"'), "Must include DEXPI / ISA-5.1 metadata");
    assert.ok(html.includes('data-mode-badge="dexpi-pid"'), "Must include mode badge");
    assert.ok(html.includes("DEXPI P&amp;ID"), "Must display DEXPI P&ID label");
    assert.ok(html.includes('data-diagram="dexpi-pid"'), "Must wrap DEXPI diagram stage");
    assert.ok(html.includes("<svg "), "Must embed DEXPI SVG");
    assert.ok(html.includes("dexpi-equipment"), "Must render DEXPI equipment glyphs");
    assert.ok(html.includes("320.5 K"), "Must render stream temperature in table");
    assert.ok(
      html.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"),
      "Must escape XSS script tags in title",
    );
    assert.equal(html.includes('<script>alert("xss")</script>'), false, "Must never emit unescaped script tags");
    assert.equal(/\bon(?:click|input|change|load|error)\s*=/i.test(html), false, "Must have no inline event handlers");
  });

  it("renders sbol-sbgn mode with both SBOL Visual 5'->3' construct and SBGN-PD network", () => {
    const html = renderBioChemStudioHtml({
      mode: "sbol-sbgn",
      title: "Genetic Toggle & Enzyme Cascade",
      theme: "light",
      subMode: "both",
      construct: {
        title: "Toggle Switch <script>sbolXss()</script>",
        parts: [
          { id: "prom1", label: "pTet", role: "promoter" },
          { id: "rbs1", label: "RBS", role: "rbs" },
          { id: "cds1", label: "TetR", role: "cds" },
          { id: "term1", label: "T1", role: "terminator" },
        ],
        regulations: [{ from: "cds1", to: "prom1", type: "repression", label: "Repression" }],
      },
      network: {
        title: "Phosphorylation Step",
        species: [
          { id: "ATP", label: "ATP", kind: "simple_chemical" },
          { id: "Kinase", label: "Kinase <b>active</b>", kind: "macromolecule", stateVariable: "P" },
          { id: "ADP", label: "ADP", kind: "simple_chemical" },
        ],
        processes: [
          {
            id: "proc1",
            label: "v1",
            reactants: ["ATP"],
            products: ["ADP"],
            modifiers: [{ species: "Kinase", kind: "catalysis" }],
          },
        ],
      },
    });

    assert.ok(html.includes('data-mode="sbol-sbgn"'), "Must set body data-mode=sbol-sbgn");
    assert.ok(html.includes('data-standard="SBOL Visual 3 &amp; SBGN-PD"'), "Must include SBOL/SBGN standard metadata");
    assert.ok(html.includes("theme-light"), "Must apply light theme");
    assert.ok(html.includes('data-diagram="sbol-visual"'), "Must embed SBOL Visual SVG");
    assert.ok(html.includes("sbol-glyph"), "Must render SBOL glyphs");
    assert.ok(html.includes('data-diagram="sbgn-process"'), "Must embed SBGN Process Description SVG");
    assert.ok(html.includes("sbgn-node"), "Must render SBGN nodes");
    assert.ok(html.includes("&lt;script&gt;sbolXss()&lt;/script&gt;"), "Must escape HTML in construct title");
    assert.ok(html.includes("&lt;b&gt;active&lt;/b&gt;"), "Must escape HTML in SBGN species label");
    assert.equal(/\bon(?:click|input|change|load|error)\s*=/i.test(html), false, "Must have no inline event handlers");

    // Verify subMode filtering ("sbol" only and "sbgn" only) and empty fallback
    const sbolOnly = renderBioChemStudioHtml({
      mode: "sbol-sbgn",
      subMode: "sbol",
      construct: { parts: [{ id: "p1", label: "pBad", role: "promoter" }] },
      network: { species: [{ id: "s1", label: "S1", kind: "simple_chemical" }], processes: [] },
    });
    assert.ok(sbolOnly.includes('data-diagram="sbol-visual"'));
    assert.equal(sbolOnly.includes('data-diagram="sbgn-process"'), false);

    const emptySbolSbgn = renderBioChemStudioHtml({ mode: "sbol-sbgn" });
    assert.ok(emptySbolSbgn.includes("No SBOL construct or SBGN process network provided."));
  });

  it("renders metabolic-flux mode with Escher SVG, forward/reverse flux badges, and HTML escaping", () => {
    const html = renderBioChemStudioHtml({
      mode: "metabolic-flux",
      title: "Glycolysis FBA Solution",
      fluxUnit: "mmol/gDW/h",
      network: {
        title: "Core Glycolysis",
        metabolites: [
          { id: "glc", label: "D-Glucose" },
          { id: "g6p", label: "G6P" },
          { id: "f6p", label: "F6P" },
        ],
        reactions: [
          {
            id: "HEX1",
            label: "Hexokinase",
            geneReactionRule: "hxk1 &amp; <script>x</script>",
            reactants: ["glc"],
            products: ["g6p"],
          },
          {
            id: "PGI",
            label: "Glucose-6-phosphate isomerase",
            reversible: true,
            reactants: ["g6p"],
            products: ["f6p"],
          },
        ],
      },
      fluxes: {
        HEX1: 12.5,
        PGI: -4.75,
      },
    });

    assert.ok(html.includes('data-mode="metabolic-flux"'), "Must set body data-mode=metabolic-flux");
    assert.ok(html.includes('data-standard="Escher FBA / dFBA"'), "Must include Escher FBA standard metadata");
    assert.ok(html.includes('data-diagram="metabolic-flux"'), "Must embed metabolic flux SVG");
    assert.ok(html.includes("metabolic-metabolite"), "Must render metabolite circles");
    assert.ok(html.includes("metabolic-reaction"), "Must render reaction hubs");
    assert.ok(html.includes("12.50 mmol/gDW/h"), "Must display peak |flux|");
    assert.ok(html.includes(">FORWARD<"), "Must render FORWARD direction badge");
    assert.ok(html.includes(">REVERSE<"), "Must render REVERSE direction badge for negative flux");
    assert.ok(html.includes("&lt;script&gt;x&lt;/script&gt;"), "Must escape HTML in GPR rules");
    assert.equal(html.includes("<script>x</script>"), false, "Must not inject raw script tags");
    assert.equal(/\bon(?:click|input|change|load|error)\s*=/i.test(html), false, "Must have no inline event handlers");
  });

  it("renders jcamp-spectrum mode with SVG XY plot, absorbance/transmittance conversion, and escaping", () => {
    const transmittancePoints = [
      { x: 4000, y: 98.0 },
      { x: 3400, y: 18.0 },
      { x: 3000, y: 92.0 },
      { x: 1715, y: 12.0 },
      { x: 1200, y: 89.0 },
    ];

    const htmlAbs = renderBioChemStudioHtml({
      mode: "jcamp-spectrum",
      title: "Acetone IR <script>alert(9)</script>",
      yMode: "absorbance",
      spectrum: {
        title: "Acetone FT-IR",
        sampleName: "Acetone <b>C3H6O</b>",
        dataType: "INFRARED SPECTRUM",
        xUnits: "1/CM",
        yUnits: "%TRANSMITTANCE",
        yKind: "percent-transmittance",
        points: transmittancePoints,
        peaks: [{ x: 1715, label: "C=O stretch <script>p</script>" }],
      },
    });

    assert.ok(htmlAbs.includes('data-mode="jcamp-spectrum"'), "Must set body data-mode=jcamp-spectrum");
    assert.ok(htmlAbs.includes('data-standard="JCAMP-DX XY Spectroscopy"'), "Must include JCAMP-DX standard metadata");
    assert.ok(htmlAbs.includes('data-diagram="jcamp-spectrum"'), "Must render jcamp-spectrum SVG");
    assert.ok(htmlAbs.includes('data-y-mode="absorbance"'), "Must convert %T into absorbance mode");
    assert.ok(htmlAbs.includes('data-reverse-x="true"'), "Must auto-reverse X axis for IR 1/CM");
    assert.ok(htmlAbs.includes("<polyline "), "Must plot spectrum polyline");
    assert.ok(htmlAbs.includes("1715 (C=O stretch"), "Must annotate C=O stretch peak");
    assert.ok(htmlAbs.includes("&lt;script&gt;alert(9)&lt;/script&gt;"), "Must escape HTML in title");
    assert.ok(htmlAbs.includes("&lt;b&gt;C3H6O&lt;/b&gt;"), "Must escape HTML in sampleName");
    assert.ok(htmlAbs.includes("&lt;script&gt;p&lt;/script&gt;"), "Must escape HTML in peak label");
    assert.equal(htmlAbs.includes("<script>alert(9)</script>"), false, "Must never emit unescaped script tags");
    assert.equal(
      /\bon(?:click|input|change|load|error)\s*=/i.test(htmlAbs),
      false,
      "Must have no inline event handlers",
    );

    // Verify Beer-Lambert absorbance conversion numerically: A = 2 - log10(12) ≈ 0.9208
    const absSvg = renderJcampSpectrumSvg(
      { xUnits: "1/CM", yUnits: "%T", yKind: "percent-transmittance", points: transmittancePoints },
      { yMode: "absorbance" },
    );
    assert.equal(absSvg.effectiveYKind, "absorbance");
    assert.ok(absSvg.yRange !== null && absSvg.yRange[1] > 0.9 && absSvg.yRange[1] < 0.95);

    // Verify JCAMP-DX parser + empty fallback
    const parsed = parseJcampXyData(
      [
        "##TITLE=Polystyrene Reference",
        "##DATA TYPE=INFRARED SPECTRUM",
        "##XUNITS=1/CM",
        "##YUNITS=TRANSMITTANCE",
        "##XYDATA=(X++(Y..Y))",
        "3000 0.95 0.42 0.88",
        "2900 0.91 0.55 0.93",
        "##END=",
      ].join("\n"),
    );
    assert.equal(parsed.title, "Polystyrene Reference");
    assert.equal(parsed.points.length, 6);

    const emptySpectrum = renderJcampSpectrumSvg({ points: [] });
    assert.ok(emptySpectrum.svg.includes("No spectral XY data points provided"));
  });

  it("exposes BioChemStudioPanel viewType, enforces strict CSP/nonces, and cleans up singleton on dispose", async () => {
    assert.equal(BioChemStudioPanel.viewType, "modelscript.biochemStudio");

    const extUri = vscode.Uri.file("/workspace/ext");
    const originalCreate = vscode.window.createWebviewPanel;
    let capturedPanel: ReturnType<typeof originalCreate> | undefined;

    vscode.window.createWebviewPanel = (
      ...args: Parameters<typeof originalCreate>
    ): ReturnType<typeof originalCreate> => {
      const panel = originalCreate(...args);
      capturedPanel = panel;
      return panel;
    };

    try {
      BioChemStudioPanel.createOrShow(extUri);
      const first = BioChemStudioPanel.currentPanel;
      assert.ok(first, "BioChemStudioPanel.currentPanel should be defined after createOrShow");
      await first.update();

      const html = capturedPanel?.webview.html ?? "";
      assert.ok(html.includes('http-equiv="Content-Security-Policy"'), "Must include CSP meta tag");
      const cspMatch = html.match(/script-src\s+'nonce-([A-Za-z0-9]+)'/);
      assert.ok(cspMatch && cspMatch[1], "CSP must specify script-src nonce");
      const nonce = cspMatch[1];
      const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
      assert.ok(scriptTags.length > 0, "Must render nonced script for mode tab switching");
      for (const tag of scriptTags) {
        assert.ok(tag.includes(`nonce="${nonce}"`), `Every <script> must carry nonce="${nonce}"`);
      }

      first.dispose();
      assert.equal(BioChemStudioPanel.currentPanel, undefined, "currentPanel must clear on dispose");
    } finally {
      vscode.window.createWebviewPanel = originalCreate;
      BioChemStudioPanel.currentPanel?.dispose();
      BioChemStudioPanel.currentPanel = undefined;
    }
  });

  it("registers modelscript.openBioChemStudio command in browser-client-main.ts and delegates via desktop-client-main.ts", () => {
    const browserMainSrc = fs.readFileSync(path.resolve(__dirname, "../src/browser-client-main.ts"), "utf8");
    const desktopMainSrc = fs.readFileSync(path.resolve(__dirname, "../src/desktop-client-main.ts"), "utf8");

    assert.ok(
      browserMainSrc.includes("modelscript.openBioChemStudio") &&
        browserMainSrc.includes("BioChemStudioPanel.createOrShow"),
      "browser-client-main.ts must register modelscript.openBioChemStudio",
    );
    assert.ok(
      desktopMainSrc.includes("./browserClientMain.js") &&
        desktopMainSrc.includes("loadedSharedClient.activate(context)"),
      "desktop-client-main.ts must delegate activation (including command registration) to browserClientMain.js",
    );
  });

  it("renders thermo-flash, joback-properties, fed-batch-dfba, and standards-validation modes with XSS escaping", () => {
    const flashHtml = renderBioChemStudioHtml({
      mode: "thermo-flash",
      flashMode: "PT",
      model: "PR",
      T: 350,
      P: 220_000,
      feedZ: [0.5, 0.5],
      components: [
        { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251 },
        { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301 },
      ],
    });
    assert.ok(flashHtml.includes('data-mode="thermo-flash"'));
    assert.ok(flashHtml.includes("Phase Equilibrium Composition"));
    assert.ok(flashHtml.includes("nC5"));

    const jobackHtml = renderBioChemStudioHtml({
      mode: "joback-properties",
      smiles: "CCO",
    });
    assert.ok(jobackHtml.includes('data-mode="joback-properties"'));
    assert.ok(jobackHtml.includes("Joback Functional Group Contributions"));
    assert.ok(jobackHtml.includes("-OH(alcohol)"));

    const dfbaHtml = renderBioChemStudioHtml({
      mode: "fed-batch-dfba",
      config: {
        stoichiometry: [
          [-1, -2, -1],
          [0, 1, -1],
        ],
        lowerBounds: [-10, 0, 0],
        upperBounds: [0, 5, 10],
        objective: [0, 1, 0],
        biomassFluxIndex: 1,
        initialBiomass: 0.5,
        initialVolume: 1.0,
        feedRate: 0.05,
        metabolites: [
          {
            name: "glucose",
            exchangeFluxIndex: 0,
            initialConcentration: 10.0,
            feedConcentration: 20.0,
            vmax: 3.0,
            km: 0.5,
            isSubstrate: true,
          },
          { name: "ethanol", exchangeFluxIndex: 2, initialConcentration: 0.0, isSubstrate: false },
        ],
        tEnd: 4.0,
        dt: 0.2,
      },
    });
    assert.ok(dfbaHtml.includes('data-mode="fed-batch-dfba"'));
    assert.ok(dfbaHtml.includes('data-diagram="fed-batch-dfba"'));
    assert.ok(dfbaHtml.includes("<polyline"));

    const valHtml = renderBioChemStudioHtml({
      mode: "standards-validation",
      standard: "omex",
      source:
        '<omexManifest><content location="./model.xml" format="https://identifiers.org/combine.specifications/sbml" master="true"/></omexManifest><script>evil()</script>',
    });
    assert.ok(valHtml.includes('data-mode="standards-validation"'));
    assert.ok(!valHtml.includes("<script>evil()</script>"));
    assert.ok(valHtml.includes("&lt;script&gt;evil()&lt;/script&gt;"));
  });
});
