// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import { Parser as N3Parser } from "n3";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { ifcRouter, ifcToRdfTurtle, MAX_IFC_BYTES } from "../src/routes/ifc.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const IFC_EXAMPLES_DIR = path.resolve(__dirname, "../../../languages/ifc/examples");
const SIMPLE_BUILDING_IFC = fs.readFileSync(path.join(IFC_EXAMPLES_DIR, "simple-building.ifc"), "utf8");
const NONCOMPLIANT_CLASH_IFC = fs.readFileSync(path.join(IFC_EXAMPLES_DIR, "noncompliant-clash.ifc"), "utf8");
const SAMPLE_IDS_XML = fs.readFileSync(path.join(IFC_EXAMPLES_DIR, "sample-requirements.ids"), "utf8");

function createIfcTestApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: "15mb" }));
  app.use("/api/v1/ifc", ifcRouter());
  return app;
}

describe("IFC REST & RDF API (/api/v1/ifc)", () => {
  const app = createIfcTestApp();

  test("validates missing/empty documentText (400) and oversized payload (413) across endpoints", async () => {
    const endpoints = ["/inspect", "/lint", "/clash", "/verify", "/repair", "/rdf"];
    for (const ep of endpoints) {
      const missingRes = await request(app).post(`/api/v1/ifc${ep}`).send({});
      assert.equal(missingRes.status, 400, `Expected 400 for missing documentText on ${ep}`);
      assert.equal(typeof missingRes.body.error, "string");

      const emptyRes = await request(app).post(`/api/v1/ifc${ep}`).send({ documentText: "   " });
      assert.equal(emptyRes.status, 400, `Expected 400 for empty documentText on ${ep}`);
    }

    const convertMissing = await request(app).post("/api/v1/ifc/convert").send({ targetFormat: "ifcjson" });
    assert.equal(convertMissing.status, 400);

    const diffMissingBase = await request(app).post("/api/v1/ifc/diff").send({ targetText: SIMPLE_BUILDING_IFC });
    assert.equal(diffMissingBase.status, 400);

    const diffMissingTarget = await request(app).post("/api/v1/ifc/diff").send({ baseText: SIMPLE_BUILDING_IFC });
    assert.equal(diffMissingTarget.status, 400);

    const diffNonString = await request(app)
      .post("/api/v1/ifc/diff")
      .send({ baseText: 123, targetText: SIMPLE_BUILDING_IFC });
    assert.equal(diffNonString.status, 400);

    const oversized = "x".repeat(MAX_IFC_BYTES + 64);
    const overRes = await request(app).post("/api/v1/ifc/inspect").send({ documentText: oversized });
    assert.equal(overRes.status, 413);
  });

  test("enforces authentication when STRICT_SIM_AUTH=true", async () => {
    const prev = process.env["STRICT_SIM_AUTH"];
    process.env["STRICT_SIM_AUTH"] = "true";
    try {
      const res = await request(app).post("/api/v1/ifc/inspect").send({ documentText: SIMPLE_BUILDING_IFC });
      assert.equal(res.status, 401);
    } finally {
      if (prev === undefined) delete process.env["STRICT_SIM_AUTH"];
      else process.env["STRICT_SIM_AUTH"] = prev;
    }
  });

  test("POST /inspect returns schema, header, totalEntities, units, summary, and spatialTree", async () => {
    const res = await request(app).post("/api/v1/ifc/inspect").send({ documentText: SIMPLE_BUILDING_IFC });
    assert.equal(res.status, 200);
    assert.equal(res.body.schema, "IFC4");
    assert.ok(res.body.header && Array.isArray(res.body.header.schemas));
    assert.ok(typeof res.body.totalEntities === "number" && res.body.totalEntities > 50);
    assert.equal(res.body.units?.lengthToMeter, 1);
    assert.ok(res.body.summary && Array.isArray(res.body.summary.storeys));
    assert.equal(res.body.summary.storeys.length, 2);
    assert.ok(Array.isArray(res.body.spatialTree) && res.body.spatialTree.length === 1);
    assert.equal(res.body.spatialTree[0].ifcType, "IFCPROJECT");
    assert.equal(res.body.spatialTree[0].name, "SimpleTwoStoreyBuilding");

    const clashInspect = await request(app).post("/api/v1/ifc/inspect").send({ documentText: NONCOMPLIANT_CLASH_IFC });
    assert.equal(clashInspect.status, 200);
    assert.equal(clashInspect.body.schema, "IFC4");
    assert.ok(clashInspect.body.totalEntities > 20);
  });

  test("POST /lint runs SPF lint, optional IDS validation, and optional EXPRESS WHERE rules", async () => {
    const cleanRes = await request(app).post("/api/v1/ifc/lint").send({
      documentText: SIMPLE_BUILDING_IFC,
      idsXml: SAMPLE_IDS_XML,
      checkWhereRules: true,
    });
    assert.equal(cleanRes.status, 200);
    assert.equal(typeof cleanRes.body.diagnosticCount, "number");
    assert.ok(Array.isArray(cleanRes.body.diagnostics));
    assert.ok(cleanRes.body.idsReport);
    assert.equal(cleanRes.body.idsReport.specificationCount, 2);
    assert.equal(cleanRes.body.idsReport.failureCount, 0);
    assert.equal(cleanRes.body.idsReport.passed, true);
    assert.ok(Array.isArray(cleanRes.body.whereViolations));
    assert.equal(cleanRes.body.whereViolations.filter((d: { severity: string }) => d.severity === "error").length, 0);
    assert.equal(cleanRes.body.passed, true);

    const badRes = await request(app).post("/api/v1/ifc/lint").send({
      documentText: NONCOMPLIANT_CLASH_IFC,
      idsXml: SAMPLE_IDS_XML,
      checkWhereRules: true,
    });
    assert.equal(badRes.status, 200);
    assert.ok(badRes.body.diagnosticCount > 0);
    assert.ok(badRes.body.idsReport.failureCount > 0);
    assert.equal(badRes.body.idsReport.passed, false);
    assert.equal(badRes.body.passed, false);
  });

  test("POST /clash detects 3D clashes and supports optional minClearanceM", async () => {
    const cleanRes = await request(app).post("/api/v1/ifc/clash").send({ documentText: SIMPLE_BUILDING_IFC });
    assert.equal(cleanRes.status, 200);
    assert.equal(cleanRes.body.clashCount, 0);
    assert.deepEqual(cleanRes.body.clashes, []);
    assert.equal(cleanRes.body.passed, true);

    const clashRes = await request(app)
      .post("/api/v1/ifc/clash")
      .send({ documentText: NONCOMPLIANT_CLASH_IFC, minClearanceM: 0.05 });
    assert.equal(clashRes.status, 200);
    assert.ok(clashRes.body.clashCount >= 1);
    assert.ok(Array.isArray(clashRes.body.clashes) && clashRes.body.clashes.length >= 1);
    assert.equal(clashRes.body.passed, false);

    const badClearance = await request(app)
      .post("/api/v1/ifc/clash")
      .send({ documentText: SIMPLE_BUILDING_IFC, minClearanceM: -1 });
    assert.equal(badClearance.status, 400);
  });

  test("POST /verify runs code packs (pack) and general building code witnesses", async () => {
    const cleanPack = await request(app).post("/api/v1/ifc/verify").send({
      documentText: SIMPLE_BUILDING_IFC,
      pack: "IBC-2024",
    });
    assert.equal(cleanPack.status, 200);
    assert.equal(cleanPack.body.packId, "IBC-2024");
    assert.equal(cleanPack.body.passed, true);
    assert.ok(Array.isArray(cleanPack.body.witnesses) && cleanPack.body.witnesses.length > 0);

    const badVerify = await request(app).post("/api/v1/ifc/verify").send({
      documentText: NONCOMPLIANT_CLASH_IFC,
    });
    assert.equal(badVerify.status, 200);
    assert.equal(badVerify.body.passed, false);
    assert.ok(
      Array.isArray(badVerify.body.witnesses) && badVerify.body.witnesses.some((w: { passed: boolean }) => !w.passed),
    );

    const badPack = await request(app).post("/api/v1/ifc/verify").send({
      documentText: SIMPLE_BUILDING_IFC,
      pack: "UNKNOWN-PACK",
    });
    assert.equal(badPack.status, 400);
  });

  test("POST /repair repairs noncompliant-clash.ifc and returns patchedSpf + verification", async () => {
    const res = await request(app).post("/api/v1/ifc/repair").send({
      documentText: NONCOMPLIANT_CLASH_IFC,
      useZ3: false,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.converged, true);
    assert.ok(Array.isArray(res.body.patchesApplied) && res.body.patchesApplied.length > 0);
    assert.equal(typeof res.body.patchedSpf, "string");
    assert.ok(res.body.patchedSpf.includes("ISO-10303-21;"));
    assert.ok(Array.isArray(res.body.finalClashes) && res.body.finalClashes.length === 0);
    assert.equal(res.body.verification?.passed, true);
  });

  test("POST /diff computes semantic GlobalId diff between two IFC models", async () => {
    const res = await request(app).post("/api/v1/ifc/diff").send({
      baseText: SIMPLE_BUILDING_IFC,
      targetText: NONCOMPLIANT_CLASH_IFC,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.baseSchema, "IFC4");
    assert.equal(res.body.headSchema, "IFC4");
    assert.ok(Array.isArray(res.body.added));
    assert.ok(Array.isArray(res.body.removed));
    assert.ok(Array.isArray(res.body.modified));
    assert.ok(res.body.added.length > 0 || res.body.removed.length > 0 || res.body.modified.length > 0);
    assert.ok(res.body.complianceDiff);
  });

  test("POST /convert converts between spf, ifcjson, ifcxml, and ifc5-usd", async () => {
    const toJson = await request(app).post("/api/v1/ifc/convert").send({
      documentText: SIMPLE_BUILDING_IFC,
      targetFormat: "ifcjson",
    });
    assert.equal(toJson.status, 200);
    assert.equal(toJson.body.format, "ifcjson");
    assert.ok(toJson.body.entityCount > 0);
    const parsedJson = JSON.parse(toJson.body.content) as { type?: string };
    assert.ok(parsedJson && typeof parsedJson === "object");

    const jsonToSpf = await request(app).post("/api/v1/ifc/convert").send({
      documentText: toJson.body.content,
      targetFormat: "spf",
    });
    assert.equal(jsonToSpf.status, 200);
    assert.equal(jsonToSpf.body.format, "spf");
    assert.ok(jsonToSpf.body.content.includes("ISO-10303-21;"));

    const toXml = await request(app).post("/api/v1/ifc/convert").send({
      documentText: SIMPLE_BUILDING_IFC,
      targetFormat: "ifcxml",
    });
    assert.equal(toXml.status, 200);
    assert.equal(toXml.body.format, "ifcxml");
    assert.ok(toXml.body.content.includes("<"));

    const xmlToSpf = await request(app).post("/api/v1/ifc/convert").send({
      documentText: toXml.body.content,
      targetFormat: "spf",
      fileName: "simple-building.ifcxml",
    });
    assert.equal(xmlToSpf.status, 200);
    assert.ok(xmlToSpf.body.content.includes("ISO-10303-21;"));

    const toUsd = await request(app).post("/api/v1/ifc/convert").send({
      documentText: SIMPLE_BUILDING_IFC,
      targetFormat: "ifc5-usd",
    });
    assert.equal(toUsd.status, 200);
    assert.equal(toUsd.body.format, "ifc5-usd");
    assert.ok(toUsd.body.content.startsWith("#usda 1.0"));

    const usdToSpf = await request(app).post("/api/v1/ifc/convert").send({
      documentText: toUsd.body.content,
      targetFormat: "spf",
    });
    assert.equal(usdToSpf.status, 200);
    assert.ok(usdToSpf.body.content.includes("ISO-10303-21;"));

    const invalidTarget = await request(app).post("/api/v1/ifc/convert").send({
      documentText: SIMPLE_BUILDING_IFC,
      targetFormat: "glb",
    });
    assert.equal(invalidTarget.status, 400);
  });

  test("POST /rdf and ifcToRdfTurtle export valid RDF Turtle with spatial hierarchy, elements, and Psets", async () => {
    const direct = ifcToRdfTurtle(SIMPLE_BUILDING_IFC, "https://example.org/bim/");
    assert.ok(direct.tripleCount > 30);
    assert.ok(direct.turtle.includes("@prefix ifc: <http://standards.buildingsmart.org/IFC/DEV/IFC4/ADD2_TC1/OWL#> ."));
    assert.ok(direct.turtle.includes("@prefix bot: <https://w3id.org/bot#> ."));
    assert.ok(direct.turtle.includes("@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> ."));
    assert.ok(direct.turtle.includes("@prefix model: <https://example.org/bim/> ."));
    assert.ok(direct.turtle.includes("bot:hasBuilding"));
    assert.ok(direct.turtle.includes("bot:hasStorey"));
    assert.ok(direct.turtle.includes("bot:hasSpace"));
    assert.ok(direct.turtle.includes("bot:containsElement"));
    assert.ok(direct.turtle.includes('"0WallSouth000000000001"'));
    assert.ok(direct.turtle.includes('"Pset_WallCommon"'));
    assert.ok(direct.turtle.includes('"2HR"'));

    const parser = new N3Parser({ format: "text/turtle" });
    const quads = parser.parse(direct.turtle);
    assert.equal(quads.length, direct.tripleCount);

    const jsonRes = await request(app).post("/api/v1/ifc/rdf").send({
      documentText: SIMPLE_BUILDING_IFC,
    });
    assert.equal(jsonRes.status, 200);
    assert.equal(typeof jsonRes.body.turtle, "string");
    assert.equal(jsonRes.body.tripleCount, parser.parse(jsonRes.body.turtle).length);

    const turtleAcceptRes = await request(app)
      .post("/api/v1/ifc/rdf")
      .set("Accept", "text/turtle")
      .send({ documentText: SIMPLE_BUILDING_IFC });
    assert.equal(turtleAcceptRes.status, 200);
    assert.ok(String(turtleAcceptRes.headers["content-type"]).includes("text/turtle"));
    assert.ok(turtleAcceptRes.text.includes("@prefix bot: <https://w3id.org/bot#> ."));

    const turtleFormatRes = await request(app).post("/api/v1/ifc/rdf").send({
      documentText: NONCOMPLIANT_CLASH_IFC,
      format: "turtle",
    });
    assert.equal(turtleFormatRes.status, 200);
    assert.ok(String(turtleFormatRes.headers["content-type"]).includes("text/turtle"));
    assert.ok(parser.parse(turtleFormatRes.text).length > 20);
  });
});
