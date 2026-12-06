// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import {
  createWorkpieceState,
  executeUmp,
  REFERENCE_MATERIALS,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
} from "@modelscript/manufacturing";
import type { ManufacturingManifestSection } from "@modelscript/runtime";
const { createApp } = await import("../src/app.js");
const { LibraryDatabase } = await import("../src/database.js");
const { SqliteRdfSource } = await import("../src/database-rdf.js");
const { JWT_SECRET } = await import("../src/middleware/auth-middleware.js");
const { seedManufacturingCatalog } = await import("../src/seed/index.js");

function seedManufacturingPackage(
  db: InstanceType<typeof LibraryDatabase>,
  name: string,
  version: string,
  description: string,
  section: ManufacturingManifestSection,
): void {
  const { id: pkgId } = db.getOrCreatePackage(name);
  db.updatePackageMeta(pkgId, { description, license: "AGPL-3.0-or-later" });
  db.storePackageVersion(
    pkgId,
    version,
    `/tmp/${name.replace("/", "_")}-${version}.zip`,
    "deadbeef",
    "sha512-test",
    128,
    JSON.stringify({ name, version, description, manufacturing: section }),
    null,
    null,
  );
  db.setDistTag(pkgId, "latest", version);
  db.upsertManufacturingCapability(name, version, section);
}

test("Manufacturing capability index, RDF triples, and /api/v1/packages filtering", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mfg-registry-test-"));
  const db = new LibraryDatabase(tmpDir);
  const app = createApp({ database: db });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const cncSection: ManufacturingManifestSection = {
    kind: "ump",
    taxonomy: ["DIN8580:3.2", "ISO14649:Milling"],
    provides: ["MaterialRemoval.Milling", "SurfaceFinish.Ra"],
    envelope: {
      toleranceMinMm: 0.01,
      roughnessMinUm: 0.8,
    },
    targets: ["gcode", "qif"],
    qualification: { standards: ["AS9100"], certified: true },
  };

  const haasToolSection: ManufacturingManifestSection = {
    kind: "tool",
    provides: ["EndMillGeometry", "SpindleEnvelope"],
    envelope: {
      toleranceMinMm: 0.005,
      roughnessMinUm: 0.4,
      maxPowerKw: 22.4,
      maxSpindleRpm: 8100,
      qualifiedMaterials: ["@mfg-material/ti-6al-4v", "@mfg-material/al-7075-t6"],
    },
    targets: ["gcode"],
    qualification: { certified: true },
  };

  const ti64Section: ManufacturingManifestSection = {
    kind: "material",
    provides: ["FlowStress.JohnsonCook", "ThermalConductivity"],
    envelope: { maxTempK: 1933 },
    qualification: { certified: false },
  };

  seedManufacturingPackage(db, "@mfg-process/cnc-3axis-milling", "1.0.0", "3-axis CNC milling", cncSection);
  seedManufacturingPackage(db, "@mfg-tool/haas-vf2", "1.0.0", "Haas VF-2 VMC", haasToolSection);
  seedManufacturingPackage(db, "@mfg-material/ti-6al-4v", "1.0.0", "Ti-6Al-4V Grade 5", ti64Section);

  await t.test("Repository queryManufacturingCapabilities filters by kind, trait, tolerance, and certified", () => {
    const umps = db.queryManufacturingCapabilities({ kind: "ump" });
    assert.equal(umps.length, 1);
    assert.equal(umps[0]?.package_name, "@mfg-process/cnc-3axis-milling");

    const precise = db.queryManufacturingCapabilities({ maxToleranceMm: 0.006 });
    assert.equal(precise.length, 1);
    assert.equal(precise[0]?.package_name, "@mfg-tool/haas-vf2");

    const withTrait = db.queryManufacturingCapabilities({ trait: "FlowStress.JohnsonCook" });
    assert.equal(withTrait.length, 1);
    assert.equal(withTrait[0]?.package_name, "@mfg-material/ti-6al-4v");

    const certified = db.queryManufacturingCapabilities({ certified: true });
    assert.equal(certified.length, 2);
  });

  await t.test("SqliteRdfSource emits iof-mfg triples even when classes table is empty", () => {
    const rdf = new SqliteRdfSource(db.db, "@mfg-process/cnc-3axis-milling", "1.0.0").asSparqlSource();
    const quads = Array.from(rdf.match(null, null, null));
    assert.ok(quads.length > 0);
    assert.ok(
      quads.some(
        (q) =>
          q.predicate.value === "http://www.w3.org/1999/02/22-rdf-syntax-ns#type" &&
          q.object.value === "https://spec.industrialontologies.org/ontology/mfg/UnitManufacturingProcess",
      ),
    );
    assert.ok(
      quads.some(
        (q) =>
          q.predicate.value === "https://spec.industrialontologies.org/ontology/mfg/provides_trait" &&
          q.object.value === "MaterialRemoval.Milling",
      ),
    );
    assert.ok(
      quads.some(
        (q) =>
          q.predicate.value === "https://spec.industrialontologies.org/ontology/mfg/tolerance_min_mm" &&
          q.object.value === "0.01",
      ),
    );
  });

  await t.test(
    "GET /api/v1/packages supports mfgKind, trait, material, maxToleranceMm, target, qualified",
    async () => {
      const resUmp = await request(app).get("/api/v1/packages?mfgKind=ump&target=gcode&qualified=true");
      assert.equal(resUmp.status, 200);
      assert.equal(resUmp.body.packages.length, 1);
      assert.equal(resUmp.body.packages[0].name, "@mfg-process/cnc-3axis-milling");
      assert.equal(resUmp.body.packages[0].manufacturing.kind, "ump");
      assert.ok(resUmp.body.packages[0].domains.includes("manufacturing"));

      const resToolForTi = await request(app).get(
        "/api/v1/packages?mfgKind=tool&material=ti-6al-4v&maxToleranceMm=0.008",
      );
      assert.equal(resToolForTi.status, 200);
      assert.equal(resToolForTi.body.packages.length, 1);
      assert.equal(resToolForTi.body.packages[0].name, "@mfg-tool/haas-vf2");

      const resNone = await request(app).get("/api/v1/packages?mfgKind=tool&material=inconel-999");
      assert.equal(resNone.status, 200);
      assert.equal(resNone.body.packages.length, 0);
    },
  );
});

test("seedManufacturingCatalog seeds all 58 expanded industrial catalog packages idempotently", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mfg-seed-test-"));
  const db = new LibraryDatabase(tmpDir);
  const app = createApp({ database: db });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const summary = seedManufacturingCatalog(db);
  assert.ok(summary.seededCount >= 55, `Expected >= 55 seeded packages, got ${summary.seededCount}`);
  assert.equal(summary.seededCount, 58);
  assert.equal(summary.packages.length, summary.seededCount);

  const umps = db.queryManufacturingCapabilities({ kind: "ump" });
  assert.ok(umps.length >= 12, `Expected >= 12 UMP capabilities, got ${umps.length}`);
  assert.ok(db.queryManufacturingCapabilities({ kind: "material" }).length >= 20);
  assert.ok(db.queryManufacturingCapabilities({ kind: "tool" }).length >= 25);
  assert.ok(db.queryManufacturingCapabilities({ kind: "process-plan" }).length >= 1);

  // Second invocation must be idempotent
  const secondSummary = seedManufacturingCatalog(db);
  assert.equal(secondSummary.seededCount, 0);
  assert.equal(secondSummary.packages.length, 0);

  // Expanded vendor tools and materials must be queryable via /api/v1/packages with manufacturing filters
  const toolRes = await request(app).get(
    "/api/v1/packages?mfgKind=tool&trait=FiveAxisKinematics&maxToleranceMm=0.005&material=al-6061-t6&limit=50",
  );
  assert.equal(toolRes.status, 200);
  assert.ok(
    toolRes.body.packages.some((pkg: { name: string }) => pkg.name === "@mfg-tool/dmg-mori-dmu50-5axis"),
    "Expected @mfg-tool/dmg-mori-dmu50-5axis in filtered tool packages",
  );

  const matRes = await request(app).get("/api/v1/packages?mfgKind=material&trait=PowderBedAbsorptivity&limit=50");
  assert.equal(matRes.status, 200);
  assert.ok(
    matRes.body.packages.some((pkg: { name: string }) => pkg.name === "@mfg-material/al-6061-t6"),
    "Expected @mfg-material/al-6061-t6 in filtered material packages",
  );
});

test("POST /api/v1/twins/manufacturing/sync detects 35% drift and returns calibrated overlayYaml", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mfg-twin-sync-test-"));
  const db = new LibraryDatabase(tmpDir);
  const app = createApp({ database: db });

  t.after(() => {
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  });

  const user = db.createUser("mfg_twin_engineer", "mfg-twin@modelscript.test", "hashed_pwd", "Mfg Twin Engineer");
  const authHeader = `Bearer ${jwt.sign(
    { id: user.id, username: user.username, email: user.email, accountType: user.account_type },
    JWT_SECRET,
    { expiresIn: "1h" },
  )}`;

  // Unauthenticated sync requests must be rejected
  await request(app).post("/api/v1/twins/manufacturing/sync").send({ liveSamples: [] }).expect(401);

  const workpiece = createWorkpieceState({
    id: "wp-mfg-sync-test",
    partNumber: "BRK-600",
    revision: "A",
    geometry: { format: "step", uri: "cad://bracket.step", volumeMm3: 44500, massKg: 0.197 },
    materialState: {
      materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
      alloyOrGrade: "Ti-6Al-4V",
      temperatureK: 293.15,
    },
    features: [
      {
        featureId: "bore_main",
        nominalMm: 16.0,
        tolerancePlusMm: 0.025,
        toleranceMinusMm: 0.025,
      },
    ],
  });

  const nominalPred = executeUmp({
    stepId: "op-30-finish-cnc",
    binding: {
      ump: REFERENCE_UMPS.cnc3AxisMilling,
      materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
      tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
    },
    workpiece,
    fidelity: "L1-cosim",
    parameters: { spindleRpm: 4500, feedMmMin: 600, axialDepthMm: 1.5 },
  });

  const nominalSamples = nominalPred.telemetry.map((sample) => ({
    timeSec: sample.timeSec,
    powerKw: sample.powerKw,
    cuttingForceN: sample.cuttingForceN,
    temperatureK: sample.temperatureK,
  }));

  const okRes = await request(app).post("/api/v1/twins/manufacturing/sync").set("Authorization", authHeader).send({
    fidelity: "L1-cosim",
    liveSamples: nominalSamples,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.body.twinReport.driftDetected, false);
  assert.equal(okRes.body.twinReport.interlockRecommended, false);
  assert.equal(okRes.body.calibration, undefined);

  const driftedSamples = nominalPred.telemetry.map((sample) => ({
    timeSec: sample.timeSec,
    powerKw: Number((sample.powerKw * 1.35).toFixed(4)),
    cuttingForceN: Number(((sample.cuttingForceN ?? 100) * 1.35).toFixed(2)),
    temperatureK: sample.temperatureK,
  }));

  const driftRes = await request(app).post("/api/v1/twins/manufacturing/sync").set("Authorization", authHeader).send({
    fidelity: "L1-cosim",
    liveSamples: driftedSamples,
    calibrateOverlay: true,
    overlayPackageName: "@myshop/ti-6al-4v-calibrated",
    overlayVersion: "0.1.0-cal.1",
  });

  assert.equal(driftRes.status, 200);
  assert.equal(driftRes.body.twinReport.driftDetected, true);
  assert.equal(driftRes.body.twinReport.interlockRecommended, true);
  assert.ok(
    Array.isArray(driftRes.body.twinReport.alarms) &&
      driftRes.body.twinReport.alarms.some((a: { code: string }) => a.code === "TWIN_INTERLOCK_CRITICAL"),
  );
  assert.ok(driftRes.body.calibration);
  assert.equal(typeof driftRes.body.calibration.overlayYaml, "string");
  assert.ok(driftRes.body.calibration.overlayYaml.includes("@myshop/ti-6al-4v-calibrated"));
  assert.ok(
    driftRes.body.calibration.calibratedDeltas.some((d: { metric: string }) => d.metric === "machinabilityIndex"),
  );
});
