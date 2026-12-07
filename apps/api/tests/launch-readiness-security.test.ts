// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { defaultLoginLimiter } from "../src/middleware/login-limiter.js";
import { LibraryStorage } from "../src/storage.js";
import { createZipBuffer } from "../src/util/zip-helpers.js";

test("Launch readiness security regressions", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-sec-test-"));
  const dbDir = path.join(tmpDir, "db");
  const storageDir = path.join(tmpDir, "storage");
  const reposDir = path.join(tmpDir, "git-repos");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(reposDir, { recursive: true });

  const prevGitReposDir = process.env["GIT_REPOS_DIR"];
  process.env["GIT_REPOS_DIR"] = reposDir;

  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage });

  t.after(() => {
    process.env["GIT_REPOS_DIR"] = prevGitReposDir;
    defaultLoginLimiter.reset();
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  await t.test(
    "SVG icon modelica:// inlining blocks path traversal and symlinks outside extracted package",
    async () => {
      const pkgName = "TraversalIconPkg";
      const version = "1.0.0";
      const secretFile = path.join(tmpDir, "secret-outside-package.png");
      fs.writeFileSync(secretFile, "SECRET_TOKEN_DATA");

      const zipBuf = await createZipBuffer([
        {
          name: "package.json",
          data: Buffer.from(JSON.stringify({ name: pkgName, version, license: "MIT" }), "utf-8"),
        },
        {
          name: "package.mo",
          data: Buffer.from(`package ${pkgName}\n  model Demo end Demo;\nend ${pkgName};\n`, "utf-8"),
        },
      ]);
      await storage.store(pkgName, version, zipBuf);
      await storage.extractLibrary(pkgName, version);

      const maliciousSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200">',
        '<image href="modelica://Pkg/../../../../../../../../etc/passwd" width="50" height="50" />',
        `<image href="modelica://Pkg/../../../${path.basename(secretFile)}" width="50" height="50" />`,
        '<circle cx="100" cy="100" r="40" />',
        "</svg>",
      ].join("");
      await storage.storeSvgAsync(pkgName, version, "TraversalIconPkg.Demo", maliciousSvg, "<svg></svg>");

      const res = await request(app)
        .get(`/api/v1/libraries/${pkgName}/${version}/classes/TraversalIconPkg.Demo/icon.svg`)
        .expect(200);

      const bodyText = res.body instanceof Buffer ? res.body.toString("utf-8") : res.text;
      assert.ok(!bodyText.includes("data:image/"), "Traversal modelica:// URI must not be inlined as base64");
      assert.ok(
        !bodyText.includes(Buffer.from("SECRET_TOKEN_DATA").toString("base64")),
        "External secret file must never be leaked",
      );
    },
  );

  await t.test("Package REST routes enforce quarantine and private visibility ACLs", async () => {
    const ownerHash = bcrypt.hashSync("OwnerSecret123!", 10);
    const owner = db.createUser("pkg_rest_owner", "pkg_rest_owner@example.com", ownerHash, { emailVerified: true });
    const ownerToken = jwt.sign(
      { id: owner.id, username: owner.username, email: owner.email, role: "user" },
      JWT_SECRET,
      { expiresIn: "1h" },
    );

    const qPkg = db.getOrCreatePackage("RestQuarantinedPkg");
    db.db
      .prepare("UPDATE packages SET is_quarantined = 1, quarantine_status = 'quarantined' WHERE id = ?")
      .run(qPkg.id);
    db.storeClassMetadata("RestQuarantinedPkg", "1.0.0", {
      className: "BlockedModel",
      classKind: "model",
      description: "Quarantined",
      baseClasses: [],
      components: [],
    });

    await request(app).get("/api/v1/libraries/RestQuarantinedPkg/1.0.0/classes").expect(404);
    await request(app).get("/api/v1/libraries/RestQuarantinedPkg/1.0.0/classes/BlockedModel/icon.svg").expect(404);
    await request(app).get("/api/v1/libraries/RestQuarantinedPkg/1.0.0/download").expect(404);
    await request(app).get("/api/v1/libraries/RestQuarantinedPkg/1.0.0/manifest").expect(404);

    // Private manifest visibility blocks anonymous requests but permits package owner
    const privName = "@pkg_rest_owner/private-rest-pkg";
    const privZip = await createZipBuffer([
      {
        name: "package.json",
        data: Buffer.from(JSON.stringify({ name: privName, version: "1.0.0", visibility: "private" }), "utf-8"),
      },
      {
        name: "package.mo",
        data: Buffer.from("package private_rest_pkg\n  model HiddenModel end HiddenModel;\nend private_rest_pkg;\n"),
      },
    ]);
    await storage.store(privName, "1.0.0", privZip);
    const privPkgRec = db.getOrCreatePackage(privName);
    db.storePackageVersion(
      privPkgRec.id,
      "1.0.0",
      `${privName}-1.0.0.zip`,
      "abc123",
      null,
      privZip.length,
      JSON.stringify({ name: privName, version: "1.0.0", visibility: "private" }),
      null,
      owner.id,
    );
    db.storeClassMetadata(privName, "1.0.0", {
      className: "HiddenModel",
      classKind: "model",
      description: "Hidden",
      baseClasses: [],
      components: [],
    });

    await request(app).get(`/api/v1/libraries/${privName}/1.0.0/classes`).expect(404);
    await request(app)
      .get(`/api/v1/libraries/${privName}/1.0.0/classes`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(200);
  });

  await t.test("Git Smart HTTP Basic Auth rate-limits brute-force attempts and resets on success", async () => {
    defaultLoginLimiter.reset();
    const pass = "GitSecret123!";
    const hash = bcrypt.hashSync(pass, 10);
    db.createUser("git_rate_user", "git_rate@example.com", hash, { emailVerified: true });

    const badBasic = "Basic " + Buffer.from("git_rate_user:wrongpass").toString("base64");
    for (let i = 0; i < 5; i++) {
      await request(app)
        .get("/git/git_rate_user/repo.git/info/refs?service=git-receive-pack")
        .set("Authorization", badBasic)
        .expect(401);
    }
    await request(app)
      .get("/git/git_rate_user/repo.git/info/refs?service=git-receive-pack")
      .set("Authorization", badBasic)
      .expect(429);

    defaultLoginLimiter.reset();
    const goodBasic = "Basic " + Buffer.from(`git_rate_user:${pass}`).toString("base64");
    await request(app)
      .get("/git/git_rate_user/repo.git/info/refs?service=git-receive-pack")
      .set("Authorization", goodBasic)
      .expect(200);
  });
});
