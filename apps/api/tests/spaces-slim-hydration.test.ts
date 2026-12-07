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

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { spacesRouter } from "../src/routes/spaces.js";

test("GET /api/v1/spaces/:ns/:slug slim & include hydration", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-spaces-slim-test-"));
  process.env["GIT_REPOS_DIR"] = path.join(tmpDir, "git-repos");

  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  db.db
    .prepare(
      `INSERT OR IGNORE INTO users (id, username, email, password_hash, display_name, account_type)
       VALUES (1, 'engineer', 'engineer@modelscript.org', 'hash', 'Lead Engineer', 'admin')`,
    )
    .run();

  const engineerToken = jwt.sign(
    {
      id: 1,
      username: "engineer",
      email: "engineer@modelscript.org",
      role: "admin",
      accountType: "admin",
    },
    JWT_SECRET,
  );

  const app = express();
  app.use(express.json());
  app.use("/api/v1/spaces", spacesRouter(db));

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  });

  // Provision a Space and populate all 5 collections (channels, pages, members, ecos, issues)
  await request(app)
    .post("/api/v1/spaces")
    .set("Authorization", `Bearer ${engineerToken}`)
    .send({
      ownerType: "user",
      slug: "slim-lab",
      name: "Slim Hydration Test Lab",
      tagline: "Verify selective space detail hydration",
      domainPreset: "aerospace_cad",
      visibility: "public",
    })
    .expect(201);

  await request(app)
    .post("/api/v1/spaces/engineer/slim-lab/ecos")
    .set("Authorization", `Bearer ${engineerToken}`)
    .send({
      title: "Adjust actuator damping gain",
      description: "Increase damping ratio to 0.72",
      severity: "standard",
      sourceBranch: "eco/damping-gain",
      targetBranch: "main",
      impactedModels: ["Actuator.Damper"],
    })
    .expect(201);

  await request(app)
    .post("/api/v1/spaces/engineer/slim-lab/issues")
    .set("Authorization", `Bearer ${engineerToken}`)
    .send({
      title: "High frequency oscillation at 40 Hz",
      description: "Observed resonance during step response",
      severity: "major",
      impactedModels: ["Actuator.Damper"],
    })
    .expect(201);

  await t.test("1. Default call hydrates channels, pages, members, ecos, and issues", async () => {
    const res = await request(app)
      .get("/api/v1/spaces/@engineer/slim-lab")
      .set("Authorization", `Bearer ${engineerToken}`)
      .expect(200);

    assert.equal(res.body.space.slug, "slim-lab");
    assert.ok(res.body.preset && res.body.preset.id === "aerospace_cad");
    assert.equal(res.body.viewerState.role, "owner");
    assert.equal(res.body.viewerState.canWrite, true);
    assert.equal(res.body.viewerState.canAdmin, true);

    assert.ok(Array.isArray(res.body.channels) && res.body.channels.length >= 1);
    assert.ok(Array.isArray(res.body.pages) && res.body.pages.length >= 1);
    assert.ok(Array.isArray(res.body.members) && res.body.members.length >= 1);
    assert.ok(Array.isArray(res.body.ecos) && res.body.ecos.length >= 1);
    assert.ok(Array.isArray(res.body.issues) && res.body.issues.length >= 1);
  });

  await t.test(
    "2. ?slim=true returns space, viewerState, preset, channels, and [] for pages/members/ecos/issues",
    async (st) => {
      const pagesSpy = st.mock.method(db, "getSpacePages");
      const membersSpy = st.mock.method(db, "getSpaceMembers");
      const ecosSpy = st.mock.method(db, "getSpaceEcoProposals");
      const issuesSpy = st.mock.method(db, "getSpaceIssues");

      const res = await request(app)
        .get("/api/v1/spaces/@engineer/slim-lab?slim=true")
        .set("Authorization", `Bearer ${engineerToken}`)
        .expect(200);

      assert.equal(res.body.space.slug, "slim-lab");
      assert.ok(res.body.preset && res.body.preset.id === "aerospace_cad");
      assert.equal(res.body.viewerState.role, "owner");
      assert.ok(Array.isArray(res.body.channels) && res.body.channels.length >= 1);
      assert.deepEqual(res.body.pages, []);
      assert.deepEqual(res.body.members, []);
      assert.deepEqual(res.body.ecos, []);
      assert.deepEqual(res.body.issues, []);

      assert.equal(pagesSpy.mock.callCount(), 0);
      assert.equal(membersSpy.mock.callCount(), 0);
      assert.equal(ecosSpy.mock.callCount(), 0);
      assert.equal(issuesSpy.mock.callCount(), 0);
    },
  );

  await t.test(
    "3. ?include=pages,issues hydrates pages and issues while keeping channels/members/ecos as []",
    async (st) => {
      const channelsSpy = st.mock.method(db, "getSpaceChannels");
      const membersSpy = st.mock.method(db, "getSpaceMembers");
      const ecosSpy = st.mock.method(db, "getSpaceEcoProposals");

      const res = await request(app)
        .get("/api/v1/spaces/@engineer/slim-lab?include=pages,issues")
        .set("Authorization", `Bearer ${engineerToken}`)
        .expect(200);

      assert.equal(res.body.space.slug, "slim-lab");
      assert.ok(res.body.preset && res.body.preset.id === "aerospace_cad");
      assert.equal(res.body.viewerState.role, "owner");
      assert.deepEqual(res.body.channels, []);
      assert.ok(Array.isArray(res.body.pages) && res.body.pages.length >= 1);
      assert.deepEqual(res.body.members, []);
      assert.deepEqual(res.body.ecos, []);
      assert.ok(Array.isArray(res.body.issues) && res.body.issues.length >= 1);

      assert.equal(channelsSpy.mock.callCount(), 0);
      assert.equal(membersSpy.mock.callCount(), 0);
      assert.equal(ecosSpy.mock.callCount(), 0);
    },
  );
});
