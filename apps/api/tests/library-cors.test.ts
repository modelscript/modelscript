// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

test("Public library read CORS allows modelscript.org in production without opening private/authenticated endpoints", async () => {
  const [{ createApp }, { LibraryDatabase }, { LibraryStorage }] = await Promise.all([
    import("../src/app.js"),
    import("../src/database.js"),
    import("../src/storage.js"),
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "library-cors-"));
  const db = new LibraryDatabase(path.join(tmpDir, "db"));
  const storage = new LibraryStorage(path.join(tmpDir, "storage"));
  const app = createApp({ database: db, storage, enableWorkers: false });

  const prevNodeEnv = process.env["NODE_ENV"];
  const prevPublicUrl = process.env["PUBLIC_URL"];
  const prevAllowed = process.env["CORS_ALLOWED_ORIGINS"];
  process.env["NODE_ENV"] = "production";
  process.env["PUBLIC_URL"] = "https://modelscript.net";
  delete process.env["CORS_ALLOWED_ORIGINS"];

  try {
    const preflight = await request(app)
      .options("/api/v1/libraries/Modelica/4.1.0/index.msidx")
      .set("Origin", "https://modelscript.org")
      .set("Access-Control-Request-Method", "GET");
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers["access-control-allow-origin"], "*");
    assert.match(String(preflight.headers["access-control-expose-headers"] || ""), /ETag/i);

    const getRes = await request(app)
      .get("/api/v1/libraries/Modelica/4.1.0/index.msidx")
      .set("Origin", "https://modelscript.org");
    assert.equal(getRes.headers["access-control-allow-origin"], "*");

    // Authenticated requests must NOT receive wildcard ACAO
    const authedGet = await request(app)
      .get("/api/v1/libraries/Modelica/4.1.0/index.msidx")
      .set("Origin", "https://modelscript.org")
      .set("Authorization", "Bearer some-token");
    assert.notEqual(authedGet.headers["access-control-allow-origin"], "*");

    // Non-public API routes must NOT receive wildcard ACAO
    const privateRes = await request(app).get("/api/v1/auth/me").set("Origin", "https://modelscript.org");
    assert.notEqual(privateRes.headers["access-control-allow-origin"], "*");

    // Corporate / air-gapped nodes with federation disabled must NOT allow wildcard ACAO on libraries
    db.updateInstanceSettings({ federationMode: "disabled" }, null);
    const corporateGet = await request(app)
      .get("/api/v1/libraries/Modelica/4.1.0/index.msidx")
      .set("Origin", "https://modelscript.org");
    assert.notEqual(corporateGet.headers["access-control-allow-origin"], "*");
    const corporatePreflight = await request(app)
      .options("/api/v1/libraries/Modelica/4.1.0/index.msidx")
      .set("Origin", "https://modelscript.org")
      .set("Access-Control-Request-Method", "GET");
    assert.notEqual(corporatePreflight.headers["access-control-allow-origin"], "*");
  } finally {
    process.env["NODE_ENV"] = prevNodeEnv;
    if (prevPublicUrl === undefined) delete process.env["PUBLIC_URL"];
    else process.env["PUBLIC_URL"] = prevPublicUrl;
    if (prevAllowed === undefined) delete process.env["CORS_ALLOWED_ORIGINS"];
    else process.env["CORS_ALLOWED_ORIGINS"] = prevAllowed;
    try {
      db.close();
    } catch {
      // ignore close error
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
