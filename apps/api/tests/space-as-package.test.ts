// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";
import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { LibraryStorage } from "../src/storage.js";
import {
  buildSpacePackageArchive,
  parseScopedSpaceSpecifier,
  resolveInstallableSpace,
} from "../src/util/space-as-package.js";
import { readZipBufferEntries } from "../src/util/zip-helpers.js";

test("parseScopedSpaceSpecifier handles @namespace/slug and @namespace/@slug", () => {
  assert.deepEqual(parseScopedSpaceSpecifier("@acme/propulsion"), {
    namespace: "acme",
    slug: "propulsion",
    canonicalPackageName: "@acme/propulsion",
  });
  assert.deepEqual(parseScopedSpaceSpecifier("@acme/@propulsion"), {
    namespace: "acme",
    slug: "propulsion",
    canonicalPackageName: "@acme/propulsion",
  });
  assert.deepEqual(parseScopedSpaceSpecifier("@acme@modelscript.net/@propulsion"), {
    namespace: "acme",
    slug: "propulsion",
    canonicalPackageName: "@acme/propulsion",
  });
  assert.equal(parseScopedSpaceSpecifier("Modelica"), null);
  assert.equal(parseScopedSpaceSpecifier("@acme/a/b"), null);
});

test("resolveInstallableSpace and buildSpacePackageArchive package a public Space as an installable zip", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-space-pkg-"));
  const db = new LibraryDatabase(path.join(tmpDir, "test.db"));
  try {
    const user = db.createUser("alice", "alice@example.com", "hash");
    const space = db.createSpace({
      slug: "thermal-loop",
      name: "Thermal Loop",
      tagline: "Closed-loop thermal control space",
      description: "Reusable thermal models.",
      ownerType: "user",
      userId: user.id,
      creatorUserId: user.id,
      visibility: "public",
      domainPreset: "mechatronics",
    });

    // Lookup works with both @alice/thermal-loop and @alice/@thermal-loop
    const resolved1 = resolveInstallableSpace(db, "@alice/thermal-loop");
    const resolved2 = resolveInstallableSpace(db, "@alice/@thermal-loop");
    assert.ok(resolved1);
    assert.ok(resolved2);
    assert.equal(resolved1.space.id, space.id);
    assert.equal(resolved2.space.id, space.id);
    assert.equal(resolved1.canonicalPackageName, "@alice/thermal-loop");
    assert.equal(resolved1.version, "0.1.0");

    // Archive is a valid zip containing modelscript.yaml and README.md
    const archive = await buildSpacePackageArchive(db, resolved1.space, resolved1.version);
    assert.ok(archive.buffer.length > 0);
    assert.equal(archive.sha256.length, 64);
    const entries = await readZipBufferEntries(archive.buffer);
    const entryNames = entries.map((e) => e.entryName.toLowerCase());
    assert.ok(entryNames.includes("modelscript.yaml"), `Expected modelscript.yaml in ${JSON.stringify(entryNames)}`);
    assert.ok(entryNames.includes("readme.md"), `Expected README.md in ${JSON.stringify(entryNames)}`);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("GET /api/v1/libraries/:name/:version/download for a Space sets sha256:-prefixed X-Content-SHA256", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-space-dl-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage });
  try {
    const user = db.createUser("alice", "alice@example.com", "hash");
    db.createSpace({
      slug: "thermal-loop",
      name: "Thermal Loop",
      tagline: "Closed-loop thermal control space",
      description: "Reusable thermal models.",
      ownerType: "user",
      userId: user.id,
      creatorUserId: user.id,
      visibility: "public",
      domainPreset: "mechatronics",
    });

    const res = await request(app)
      .get(`/api/v1/libraries/${encodeURIComponent("@alice/thermal-loop")}/0.1.0/download`)
      .expect(200);

    assert.equal(res.headers["x-modelscript-package-kind"], "space");
    assert.match(String(res.headers["x-content-sha256"]), /^sha256:[0-9a-f]{64}$/);
    assert.equal(res.headers["etag"], `"${res.headers["x-content-sha256"]}"`);
  } finally {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
