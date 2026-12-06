// SPDX-License-Identifier: AGPL-3.0-or-later

process.env["NODE_ENV"] = "test";

import { COMBINE_FORMATS } from "@modelscript/exchange";
import express from "express";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import request from "supertest";
import { biochemRouter } from "../src/routes/biochem.js";

function createBiochemTestApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use("/api/v1/biochem", biochemRouter());
  return app;
}

describe("Bio & Chemical Engineering REST API (/api/v1/biochem)", () => {
  const app = createBiochemTestApp();

  test("POST /balance verifies reaction network balances and analyzes stoichiometry", async () => {
    const validRes = await request(app)
      .post("/api/v1/biochem/balance")
      .send({
        reactions: [
          {
            name: "GlycolysisOverall",
            reactants: { glc: 1, O2: 6 },
            products: { CO2: 6, H2O: 6 },
          },
        ],
        formulas: {
          glc: "C6H12O6",
          O2: "O2",
          CO2: "CO2",
          H2O: "H2O",
        },
      });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.body.balanced, true);
    assert.equal(validRes.body.balance.balanced, true);
    assert.equal(validRes.body.stoichiometry.rank, 1);
    assert.equal(validRes.body.stoichiometry.numSpecies, 4);
    assert.equal(validRes.body.stoichiometry.numReactions, 1);
    assert.equal(validRes.body.stoichiometry.conservedMoieties.length, 3);

    const imbalancedRes = await request(app)
      .post("/api/v1/biochem/balance")
      .send({
        reactions: [
          {
            name: "Unbalanced",
            reactants: { H2: 1, O2: 1 },
            products: { H2O: 1 },
          },
        ],
      });
    assert.equal(imbalancedRes.status, 200);
    assert.equal(imbalancedRes.body.balanced, false);
    assert.deepEqual(imbalancedRes.body.balance.imbalancedIndices, [0]);

    const missingBody = await request(app).post("/api/v1/biochem/balance").send({});
    assert.equal(missingBody.status, 400);
    assert.equal(typeof missingBody.body.error, "string");

    const emptyReactions = await request(app).post("/api/v1/biochem/balance").send({ reactions: [] });
    assert.equal(emptyReactions.status, 400);

    const badMatrix = await request(app)
      .post("/api/v1/biochem/balance")
      .send({ stoichiometricMatrix: [[1, 2], [3]] });
    assert.equal(badMatrix.status, 400);
  });

  test("POST /flash solves PT, PH, PS, and VLLE flashes and rejects invalid inputs with 400", async () => {
    const pentane = {
      name: "nC5",
      Tc: 469.7,
      Pc: 3.37e6,
      omega: 0.251,
      cpCoeffs: [26.6, 0.34, -1.2e-4, 0],
    };
    const hexane = {
      name: "nC6",
      Tc: 507.6,
      Pc: 3.025e6,
      omega: 0.301,
      cpCoeffs: [31.2, 0.41, -1.5e-4, 0],
    };

    // PT Flash
    const ptRes = await request(app)
      .post("/api/v1/biochem/flash")
      .send({
        mode: "PT",
        components: [pentane, hexane],
        feedZ: [0.5, 0.5],
        T: 350,
        P: 2.2e5,
        model: "PR",
      });
    assert.equal(ptRes.status, 200);
    assert.equal(ptRes.body.mode, "PT");
    assert.equal(ptRes.body.converged, true);
    assert.equal(ptRes.body.phase, "two-phase");
    assert.equal(ptRes.body.x.length, 2);
    assert.equal(ptRes.body.y.length, 2);
    assert.equal(ptRes.body.K.length, 2);

    // PH Flash
    const phRes = await request(app)
      .post("/api/v1/biochem/flash")
      .send({
        mode: "PH",
        components: [pentane, hexane],
        feedZ: [0.5, 0.5],
        H_target: -12000,
        P: 2.2e5,
        model: "PR",
        TMin: 200,
        TMax: 600,
      });
    assert.equal(phRes.status, 200);
    assert.equal(phRes.body.mode, "PH");
    assert.equal(phRes.body.converged, true);
    assert.ok(typeof phRes.body.T === "number" && phRes.body.T > 200);

    // PS Flash
    const psRes = await request(app)
      .post("/api/v1/biochem/flash")
      .send({
        mode: "PS",
        components: [pentane, hexane],
        feedZ: [0.5, 0.5],
        S_target: 0,
        P: 2.2e5,
        model: "PR",
        TMin: 200,
        TMax: 600,
      });
    assert.equal(psRes.status, 200);
    assert.equal(psRes.body.mode, "PS");
    assert.equal(psRes.body.converged, true);
    assert.ok(typeof psRes.body.T === "number" && psRes.body.T > 200);

    // VLLE Flash
    const vlleRes = await request(app)
      .post("/api/v1/biochem/flash")
      .send({
        mode: "VLLE",
        components: [
          { name: "Organic", Psat: 1.4e5 },
          { name: "Water", Psat: 0.8e5 },
        ],
        feedZ: [0.5, 0.5],
        T: 340,
        P: 5.0e5,
        model: "NRTL",
        tau: [
          [0, 2.6],
          [2.6, 0],
        ],
        alpha: [
          [0, 0.2],
          [0.2, 0],
        ],
      });
    assert.equal(vlleRes.status, 200);
    assert.equal(vlleRes.body.mode, "VLLE");
    assert.equal(vlleRes.body.converged, true);
    assert.equal(vlleRes.body.phase, "LLE");
    assert.equal(vlleRes.body.x1.length, 2);
    assert.equal(vlleRes.body.x2.length, 2);

    // 400 validation errors
    const badMode = await request(app)
      .post("/api/v1/biochem/flash")
      .send({ mode: "INVALID", components: [pentane], feedZ: [1], T: 300, P: 1e5 });
    assert.equal(badMode.status, 400);

    const mismatchedFeed = await request(app)
      .post("/api/v1/biochem/flash")
      .send({ components: [pentane, hexane], feedZ: [1], T: 300, P: 1e5 });
    assert.equal(mismatchedFeed.status, 400);

    const nonPositiveT = await request(app)
      .post("/api/v1/biochem/flash")
      .send({ components: [pentane], feedZ: [1], T: -5, P: 1e5 });
    assert.equal(nonPositiveT.status, 400);

    const missingH = await request(app)
      .post("/api/v1/biochem/flash")
      .send({ mode: "PH", components: [pentane], feedZ: [1], P: 1e5 });
    assert.equal(missingH.status, 400);
  });

  test("POST /properties estimates Joback properties from SMILES and group counts", async () => {
    const smilesRes = await request(app).post("/api/v1/biochem/properties").send({ smiles: "CCO" });
    assert.equal(smilesRes.status, 200);
    assert.ok(smilesRes.body.Tb > 300 && smilesRes.body.Tb < 400);
    assert.ok(smilesRes.body.Tc > 450);
    assert.ok(smilesRes.body.Pc > 1e6);
    assert.equal(smilesRes.body.cpCoeffs.length, 4);

    const groupsRes = await request(app)
      .post("/api/v1/biochem/properties")
      .send({ groups: { "=CH-(ring)": 6 } });
    assert.equal(groupsRes.status, 200);
    assert.ok(groupsRes.body.Tb > 300);

    const missingInput = await request(app).post("/api/v1/biochem/properties").send({});
    assert.equal(missingInput.status, 400);

    const unknownGroup = await request(app)
      .post("/api/v1/biochem/properties")
      .send({ groups: { UNKNOWN_GROUP: 2 } });
    assert.equal(unknownGroup.status, 400);
  });

  test("POST /dfba simulates fed-batch dynamic FBA and validates config", async () => {
    const validRes = await request(app)
      .post("/api/v1/biochem/dfba")
      .send({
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
          {
            name: "ethanol",
            exchangeFluxIndex: 2,
            initialConcentration: 0.0,
            isSubstrate: false,
          },
        ],
        tEnd: 4.0,
        dt: 0.2,
      });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.body.times.length, 21);
    assert.equal(validRes.body.feasibleSteps, 20);
    assert.ok(validRes.body.biomass[20] > 0.5);
    assert.ok(validRes.body.metabolites.ethanol[20] > 0);

    const badDt = await request(app)
      .post("/api/v1/biochem/dfba")
      .send({
        stoichiometry: [[-1, -2]],
        lowerBounds: [-10, 0],
        upperBounds: [0, 5],
        objective: [0, 1],
        biomassFluxIndex: 1,
        initialBiomass: 0.5,
        metabolites: [],
        tEnd: 4.0,
        dt: 0,
      });
    assert.equal(badDt.status, 400);

    const emptyBody = await request(app).post("/api/v1/biochem/dfba").send({});
    assert.equal(emptyBody.status, 400);
  });

  test("POST /validate/omex parses and validates COMBINE OMEX manifests and bundles", async () => {
    const manifestXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<omexManifest xmlns="http://identifiers.org/combine.specifications/omex-manifest">',
      `  <content location="." format="${COMBINE_FORMATS.OMEX}"/>`,
      `  <content location="./model.xml" format="${COMBINE_FORMATS.SBML}" master="true"/>`,
      "</omexManifest>",
    ].join("\n");

    const validRes = await request(app)
      .post("/api/v1/biochem/validate/omex")
      .send({
        manifestXml,
        files: {
          "./model.xml": "<sbml/>",
        },
      });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.body.valid, true);
    assert.equal(validRes.body.entryCount, 2);
    assert.equal(validRes.body.issues.length, 0);

    const invalidBundleRes = await request(app)
      .post("/api/v1/biochem/validate/omex")
      .send({
        entries: [{ location: "./model.xml", format: "invalid-format", master: false }],
      });
    assert.equal(invalidBundleRes.status, 200);
    assert.equal(invalidBundleRes.body.valid, false);
    assert.ok(invalidBundleRes.body.issues.length > 0);

    const missingInput = await request(app).post("/api/v1/biochem/validate/omex").send({});
    assert.equal(missingInput.status, 400);

    const emptyXml = await request(app).post("/api/v1/biochem/validate/omex").send({ manifestXml: "   " });
    assert.equal(emptyXml.status, 400);
  });

  test("POST /validate/petab parses and validates PEtab problems", async () => {
    const validRes = await request(app)
      .post("/api/v1/biochem/validate/petab")
      .send({
        yaml: [
          "format_version: 1",
          "parameter_file: parameters.tsv",
          "sbml_files: [model.xml]",
          "condition_files: [conditions.tsv]",
          "observable_files: [observables.tsv]",
          "measurement_files: [measurements.tsv]",
        ].join("\n"),
        parametersTsv: [
          "parameterId\tparameterScale\tlowerBound\tupperBound\tnominalValue\testimate",
          "k_cat\tlog10\t0.01\t100.0\t1.5\t1",
        ].join("\n"),
        conditionsTsv: ["conditionId\tconditionName\tS0", "cond_low\tLow\t1.0"].join("\n"),
        observablesTsv: [
          "observableId\tobservableFormula\tobservableTransformation\tnoiseFormula\tnoiseDistribution",
          "obs_P\tP\tlin\t0.05\tnormal",
        ].join("\n"),
        measurementsTsv: ["observableId\tsimulationConditionId\ttime\tmeasurement", "obs_P\tcond_low\t0\t0.0"].join(
          "\n",
        ),
      });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.body.valid, true);
    assert.equal(validRes.body.counts.parameters, 1);
    assert.equal(validRes.body.counts.conditions, 1);
    assert.equal(validRes.body.counts.observables, 1);
    assert.equal(validRes.body.counts.measurements, 1);

    const missingTables = await request(app)
      .post("/api/v1/biochem/validate/petab")
      .send({ parametersTsv: "parameterId\nk1\n" });
    assert.equal(missingTables.status, 400);
  });

  test("POST /diagram/dexpi parses DEXPI XML and builds P&ID SVG diagrams", async () => {
    const dexpiXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<PlantModel xmlns="http://www.dexpi.org/schema/Proteus">',
      '  <PlantInformation SchemaVersion="4.0.1" OriginatingSystem="ModelScriptTest"/>',
      '  <Equipment ID="V101" TagName="V-101" ComponentClass="Vessel"/>',
      '  <Equipment ID="R201" TagName="R-201" ComponentClass="Bioreactor"/>',
      '  <PipingNetworkSystem ID="SYS1">',
      '    <PipingNetworkSegment ID="SEG1" TagName="L-101" ComponentClass="PipingNetworkSegment">',
      '      <Connection FromID="V101" ToID="R201"/>',
      "    </PipingNetworkSegment>",
      "  </PipingNetworkSystem>",
      '  <ProcessInstrumentationFunction ID="TIC201" TagName="TIC-201" ComponentClass="ProcessInstrumentationFunction" ProcessVariable="Temperature">',
      '    <Association ItemID="R201"/>',
      "  </ProcessInstrumentationFunction>",
      "</PlantModel>",
    ].join("\n");

    const validRes = await request(app).post("/api/v1/biochem/diagram/dexpi").send({
      xml: dexpiXml,
      theme: "dark",
    });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.body.pid.equipment.length, 2);
    assert.equal(validRes.body.pid.pipingNetworkSegments.length, 1);
    assert.equal(validRes.body.diagram.nodes.length, 3);
    assert.equal(validRes.body.diagram.edges.length, 2);
    assert.ok(validRes.body.diagram.svg.startsWith("<svg"));
    assert.ok(validRes.body.diagram.svg.trimEnd().endsWith("</svg>"));

    const missingXml = await request(app).post("/api/v1/biochem/diagram/dexpi").send({});
    assert.equal(missingXml.status, 400);

    const nonXml = await request(app).post("/api/v1/biochem/diagram/dexpi").send({ xml: "not xml" });
    assert.equal(nonXml.status, 400);
  });

  test("POST /diagram/flux builds Escher-style metabolic flux SVG diagrams", async () => {
    const validRes = await request(app)
      .post("/api/v1/biochem/diagram/flux")
      .send({
        network: {
          title: "Glycolysis Slice",
          metabolites: [
            { id: "glc", label: "Glucose" },
            { id: "g6p", label: "G6P" },
            { id: "pyr", label: "Pyruvate" },
          ],
          reactions: [
            { id: "HEX1", label: "HEX1", reactants: ["glc"], products: ["g6p"] },
            { id: "PYK", label: "PYK", reversible: true, reactants: ["g6p"], products: ["pyr"] },
          ],
        },
        fluxes: {
          HEX1: 10.0,
          PYK: -3.5,
        },
      });
    assert.equal(validRes.status, 200);
    assert.equal(validRes.body.maxAbsFlux, 10.0);
    assert.equal(validRes.body.nodes.length, 5);
    assert.equal(validRes.body.edges.length, 4);
    assert.ok(validRes.body.svg.startsWith("<svg"));

    const missingFluxes = await request(app)
      .post("/api/v1/biochem/diagram/flux")
      .send({
        network: {
          metabolites: [{ id: "glc" }],
          reactions: [{ id: "R1", reactants: ["glc"], products: [] }],
        },
      });
    assert.equal(missingFluxes.status, 400);

    const emptyNetwork = await request(app)
      .post("/api/v1/biochem/diagram/flux")
      .send({
        network: { metabolites: [], reactions: [] },
        fluxes: {},
      });
    assert.equal(emptyNetwork.status, 400);
  });

  test("POST /diagram/sbol builds both SBOL Visual and SBGN Process Description diagrams", async () => {
    const sbolRes = await request(app)
      .post("/api/v1/biochem/diagram/sbol")
      .send({
        mode: "sbol",
        construct: {
          title: "Toggle Circuit",
          parts: [
            { id: "pLac", label: "pLac", role: "promoter" },
            { id: "rbs1", label: "B0034", role: "rbs" },
            { id: "gfp", label: "GFP", role: "cds" },
            { id: "term1", label: "B0015", role: "terminator" },
          ],
          regulations: [{ from: "gfp", to: "pLac", type: "repression", label: "Repress" }],
        },
      });
    assert.equal(sbolRes.status, 200);
    assert.equal(sbolRes.body.mode, "sbol");
    assert.equal(sbolRes.body.nodes.length, 4);
    assert.equal(sbolRes.body.edges.length, 1);
    assert.ok(sbolRes.body.svg.startsWith("<svg"));

    const sbgnRes = await request(app)
      .post("/api/v1/biochem/diagram/sbol")
      .send({
        mode: "sbgn",
        network: {
          title: "MAPK Step",
          species: [
            { id: "ERK", label: "ERK", kind: "macromolecule" },
            { id: "ERK_P", label: "ERK-P", kind: "macromolecule" },
            { id: "MEK", label: "MEK1", kind: "macromolecule" },
          ],
          processes: [
            {
              id: "phos",
              reactants: ["ERK"],
              products: ["ERK_P"],
              modifiers: [{ species: "MEK", kind: "catalysis" }],
            },
          ],
        },
      });
    assert.equal(sbgnRes.status, 200);
    assert.equal(sbgnRes.body.mode, "sbgn");
    assert.equal(sbgnRes.body.nodes.length, 4);
    assert.equal(sbgnRes.body.edges.length, 3);
    assert.ok(sbgnRes.body.svg.startsWith("<svg"));

    const badMode = await request(app).post("/api/v1/biochem/diagram/sbol").send({ mode: "unknown" });
    assert.equal(badMode.status, 400);

    const emptyParts = await request(app).post("/api/v1/biochem/diagram/sbol").send({ mode: "sbol", parts: [] });
    assert.equal(emptyParts.status, 400);

    const badSbgnKind = await request(app)
      .post("/api/v1/biochem/diagram/sbol")
      .send({
        mode: "sbgn",
        species: [{ id: "A", kind: "invalid_kind" }],
        processes: [{ id: "P1", reactants: ["A"], products: [] }],
      });
    assert.equal(badSbgnKind.status, 400);
  });

  test("enforces authentication when STRICT_SIM_AUTH=true and mounts cleanly in createApp()", async (t) => {
    const prev = process.env["STRICT_SIM_AUTH"];
    process.env["STRICT_SIM_AUTH"] = "true";
    try {
      const authRes = await request(app).post("/api/v1/biochem/properties").send({ smiles: "CCO" });
      assert.equal(authRes.status, 401);
    } finally {
      if (prev === undefined) delete process.env["STRICT_SIM_AUTH"];
      else process.env["STRICT_SIM_AUTH"] = prev;
    }

    const [{ createApp }, { LibraryDatabase }, { LibraryStorage }] = await Promise.all([
      import("../src/app.js"),
      import("../src/database.js"),
      import("../src/storage.js"),
    ]);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "biochem-app-mount-"));
    const db = new LibraryDatabase(path.join(tmpDir, "db"));
    const storage = new LibraryStorage(path.join(tmpDir, "storage"));
    t.after(() => {
      try {
        db.close();
      } catch {
        // ignore
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const fullApp = createApp({ database: db, storage, enableWorkers: false, seedStdlibOnBoot: false });
    const mountedRes = await request(fullApp).post("/api/v1/biochem/properties").send({ smiles: "CCO" });
    assert.equal(mountedRes.status, 200);
    assert.ok(mountedRes.body.Tb > 300);
  });
});
