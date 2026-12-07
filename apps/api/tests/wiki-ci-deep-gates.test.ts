// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

const { LibraryDatabase } = await import("../src/database.js");
const { JWT_SECRET, setAuthDatabase } = await import("../src/middleware/auth-middleware.js");
const { qaRouter } = await import("../src/routes/qa.js");
const { resolveScholarlyCitations, runWikiQualityFirewall, validateRlvrTaskSpec } =
  await import("../src/services/wiki-ci.js");

test("Track 3 Deep Verification Gates: Wiki Formal Gates 1-4, Scholarly Citations, RLVR Spec & QA Provenance", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-wiki-deep-gates-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, account_type)
       VALUES (1, 'verifier', 'verifier@modelscript.org', 'hash', 'Verifier Engineer', 'admin')`,
    )
    .run();

  const token = jwt.sign(
    {
      id: 1,
      username: "verifier",
      email: "verifier@modelscript.org",
      role: "admin",
      accountType: "admin",
    },
    JWT_SECRET,
    { expiresIn: "1h" },
  );

  const app = express();
  app.use(express.json());
  app.use("/api/v1/qa", qaRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  await t.test(
    "1. runWikiQualityFirewall evaluates Formal Gates 1-4 on Modelica, SPICE, SysML2, and SCAD blocks",
    () => {
      const validReport = runWikiQualityFirewall(db, {
        slug: "modelica/rc-filter",
        split: "pretrain",
        citations: ["doi:10.1000/rc-filter-1998"],
        bodyMd: [
          "# First-Order RC Thermal Network",
          "",
          "A linear lumped thermal capacitance obeys energy conservation and Newton cooling.",
          "",
          "```modelica",
          "model ThermalRC",
          '  parameter Real C(unit="J/K") = 120.0;',
          '  parameter Real R(unit="K/W") = 0.5;',
          "  Real T(start=300.0);",
          "equation",
          "  C * der(T) = (293.15 - T) / R;",
          "end ThermalRC;",
          "```",
          "",
          "Reference: [[cite:doi:10.1000/rc-filter-1998]].",
        ].join("\n"),
      });

      assert.equal(validReport.passed, true);
      const formalCheck = validReport.checks.find((c) => c.name === "formal-gates") as
        | ((typeof validReport.checks)[number] & {
            gate1GlrSyntax: boolean;
            gate2QudvUnits: boolean;
            gate3SmtFeasibility: boolean;
            gate4DaeBalance: boolean;
          })
        | undefined;
      assert.ok(formalCheck, "Expected 'formal-gates' check to be emitted");
      assert.equal(formalCheck.passed, true);
      assert.equal(formalCheck.gate1GlrSyntax, true);
      assert.equal(formalCheck.gate2QudvUnits, true);
      assert.equal(formalCheck.gate3SmtFeasibility, true);
      assert.equal(formalCheck.gate4DaeBalance, true);

      // Invalid Modelica: Gate 2 empty unit, Gate 3 assert(false), Gate 4 zero equations
      const failingReport = runWikiQualityFirewall(db, {
        slug: "modelica/broken-gates",
        split: "pretrain",
        citations: ["doi:10.1000/broken-gates"],
        bodyMd: [
          "# Broken Thermal Model",
          "",
          "This snippet intentionally violates QUDV unit, SMT feasibility, and DAE balance gates.",
          "",
          "```modelica",
          "model BrokenThermal",
          '  Real T(unit="");',
          "equation",
          "  // missing state equations",
          "end BrokenThermal;",
          "```",
          "",
          "```modelica",
          "model Contradictory",
          "  Real x;",
          "equation",
          '  assert(false, "contradiction");',
          "  x = 1.0;",
          "end Contradictory;",
          "```",
        ].join("\n"),
      });

      assert.equal(failingReport.passed, false);
      const failCheck = failingReport.checks.find((c) => c.name === "formal-gates") as
        | ((typeof failingReport.checks)[number] & {
            gate1GlrSyntax: boolean;
            gate2QudvUnits: boolean;
            gate3SmtFeasibility: boolean;
            gate4DaeBalance: boolean;
          })
        | undefined;
      assert.ok(failCheck);
      assert.equal(failCheck.passed, false);
      assert.equal(failCheck.gate1GlrSyntax, true);
      assert.equal(failCheck.gate2QudvUnits, false);
      assert.equal(failCheck.gate3SmtFeasibility, false);
      assert.equal(failCheck.gate4DaeBalance, false);
    },
  );

  await t.test(
    "2. resolveScholarlyCitations resolves seeded scholarly_works and handles unresolved DOIs & missing tables safely",
    () => {
      db.openalexDb
        .prepare(
          `INSERT INTO scholarly_works (
          urn, doi, title, publication_year, citation_key
        ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          "urn:doi:10.1145/pantelides-1988",
          "10.1145/pantelides-1988",
          "The Consistent Initialization of Differential-Algebraic Systems",
          1988,
          "pantelides1988",
        );

      const results = resolveScholarlyCitations(db, ["doi:10.1145/pantelides-1988", "10.1000/unresolved-doi-9999"]);

      assert.equal(results.length, 2);
      assert.deepEqual(results[0], {
        raw: "doi:10.1145/pantelides-1988",
        found: true,
        doi: "10.1145/pantelides-1988",
        title: "The Consistent Initialization of Differential-Algebraic Systems",
        year: 1988,
      });
      assert.deepEqual(results[1], {
        raw: "10.1000/unresolved-doi-9999",
        found: false,
        doi: null,
        title: null,
        year: null,
      });

      // Firewall report attaches resolvedCitations cleanly
      const report = runWikiQualityFirewall(db, {
        slug: "modelica/pantelides-init",
        split: "pretrain",
        citations: ["doi:10.1145/pantelides-1988", "doi:10.1000/nonexistent"],
        bodyMd:
          "# DAE Initialization\n\nPantelides algorithm determines structural index and consistent initial equations for differential-algebraic systems.",
      });
      assert.equal(report.passed, true);
      assert.equal(report.resolvedCitations.length, 2);
      assert.equal(report.resolvedCitations[0]?.found, true);
      assert.equal(report.resolvedCitations[0]?.year, 1988);
      assert.equal(report.resolvedCitations[1]?.found, false);

      // Missing tables on a bare mock database must never throw
      const bareMockDb = {
        db: {
          prepare() {
            throw new Error("no such table: scholarly_works");
          },
        },
      } as unknown as InstanceType<typeof LibraryDatabase>;
      const safeRes = resolveScholarlyCitations(bareMockDb, ["doi:10.1145/pantelides-1988"]);
      assert.deepEqual(safeRes, [
        {
          raw: "doi:10.1145/pantelides-1988",
          found: false,
          doi: null,
          title: null,
          year: null,
        },
      ]);
    },
  );

  await t.test("3. validateRlvrTaskSpec validates @modelscript/rlvr-core task structure", () => {
    const valid = validateRlvrTaskSpec({
      envId: "qa-rlvr-123",
      dialect: "modelica",
      publicFiles: [{ path: "Model.mo", content: "model M\n  Real x;\nequation\n  x = 1;\nend M;" }],
      rubric: {
        schemaVersion: "1.0.0",
        passThreshold: 1.0,
        requireNoRewardHacking: true,
        gates: [{ id: "syntax-check", kind: "syntax", weight: 1.0, config: { dialect: "modelica" } }],
      },
    });
    assert.equal(valid.valid, true);
    assert.deepEqual(valid.errors, []);

    const invalid = validateRlvrTaskSpec({
      dialect: "",
      publicFiles: [{ path: "", content: 42 }],
      rubric: { gates: [] },
    });
    assert.equal(invalid.valid, false);
    assert.ok(invalid.errors.some((e) => e.includes("envId")));
    assert.ok(invalid.errors.some((e) => e.includes("dialect")));
    assert.ok(invalid.errors.some((e) => e.includes("publicFiles[0].path")));
    assert.ok(invalid.errors.some((e) => e.includes("publicFiles[0].content")));
    assert.ok(invalid.errors.some((e) => e.includes("rubric.gates")));
  });

  await t.test("4. QA answers/branches store formalGates and POST /:id/graduate records provenanceCid", async () => {
    const threadRes = await request(app)
      .post("/api/v1/qa")
      .set("Authorization", `Bearer ${token}`)
      .send({
        title: "Stabilizing DAE pendulum constraint",
        bodyMd: "How do I stabilize the algebraic constraint in a planar pendulum?",
        domain: "mechanics",
        dialect: "modelica",
        mreCode: "model PendulumMRE\n  Real x, y;\nequation\n  x^2 + y^2 = 1;\nend PendulumMRE;",
      })
      .expect(201);

    const threadId = threadRes.body.thread.id as string;

    const ansRes = await request(app)
      .post(`/api/v1/qa/${threadId}/answers`)
      .set("Authorization", `Bearer ${token}`)
      .send({
        bodyMd: "Use index-reduced Baumgarte stabilization equations.",
        codePatch:
          "model PendulumFixed\n  Real x(start=1), vx(start=0);\nequation\n  der(x) = vx;\n  der(vx) = -9.81 * x;\nend PendulumFixed;",
      })
      .expect(201);

    assert.equal(ansRes.body.answer.isCompilerVerified, true);
    assert.ok(ansRes.body.answer.gateCertificate.formalGates);
    assert.equal(ansRes.body.answer.gateCertificate.formalGates.gate1GlrSyntax, true);
    assert.equal(ansRes.body.answer.gateCertificate.formalGates.gate4DaeBalance, true);

    const branchRes = await request(app)
      .post(`/api/v1/qa/${threadId}/branches`)
      .set("Authorization", `Bearer ${token}`)
      .send({
        branchTitle: "Damped pendulum variant",
        questionDeltaMd: "How to add viscous joint damping?",
        answerMd: "Add a linear damping term `-c * vx`.",
        codePatch:
          "model PendulumDamped\n  Real x(start=1), vx(start=0);\nequation\n  der(x) = vx;\n  der(vx) = -9.81 * x - 0.1 * vx;\nend PendulumDamped;",
      })
      .expect(201);

    assert.ok(branchRes.body.branch.verificationGate.formalGates);
    assert.equal(branchRes.body.branch.verificationGate.formalGates.gate1GlrSyntax, true);
    assert.equal(branchRes.body.branch.verificationGate.formalGates.gate4DaeBalance, true);

    const promoteRes = await request(app)
      .post(`/api/v1/qa/${threadId}/promote-rlvr`)
      .set("Authorization", `Bearer ${token}`)
      .send({})
      .expect(200);
    const specValidation = validateRlvrTaskSpec(promoteRes.body);
    assert.equal(specValidation.valid, true);

    const gradRes = await request(app)
      .post(`/api/v1/qa/${threadId}/graduate`)
      .set("Authorization", `Bearer ${token}`)
      .send({})
      .expect(200);

    assert.equal(typeof gradRes.body.provenanceCid, "string");
    assert.ok(gradRes.body.provenanceCid.startsWith("cid:msx:"));

    const provRow = db.db
      .prepare("SELECT cid, node_kind, ref_id FROM provenance_nodes WHERE cid = ?")
      .get(gradRes.body.provenanceCid) as { cid: string; node_kind: string; ref_id: string } | undefined;
    assert.ok(provRow);
    assert.equal(provRow.node_kind, "verified-fix");
    assert.equal(provRow.ref_id, threadId);
  });
});
