// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fetchPackageInfo } from "../src/commands/info.js";
import { removeWorkspacePackage } from "../src/commands/remove.js";
import { resolveUpdateTargets } from "../src/commands/update.js";
import { readLockfile, writeLockfile } from "../src/util/lockfile.js";

describe("CLI Package Lifecycle Commands (remove, update, info)", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ms-cli-lifecycle-"));

  before(() => {
    fs.mkdirSync(tmpRoot, { recursive: true });
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("removeWorkspacePackage removes .modelscript/packages/@acme/valve, cleans empty @acme/, and updates manifest + lockfile", () => {
    const wsDir = path.join(tmpRoot, "ws-remove");
    const scopedPkgDir = path.join(wsDir, ".modelscript", "packages", "@acme", "valve");
    fs.mkdirSync(scopedPkgDir, { recursive: true });
    fs.writeFileSync(path.join(scopedPkgDir, "package.mo"), "package Valve end Valve;\n");

    fs.writeFileSync(
      path.join(wsDir, "modelscript.yaml"),
      [
        'name: "@alice/demo"',
        'version: "0.1.0"',
        "dependencies:",
        '  "@acme/valve": "^1.0.0"',
        '  "Modelica": "4.1.0"',
        "",
      ].join("\n"),
    );

    writeLockfile(wsDir, {
      lockfileVersion: 2,
      packages: {
        "@acme/valve": {
          version: "1.0.0",
          resolved: "https://modelscript.net/api/v1/packages/@acme/valve/1.0.0/download",
          integrity: "sha256:" + "a".repeat(64),
          isDirect: true,
        },
        Modelica: {
          version: "4.1.0",
          resolved: "https://modelscript.net/api/v1/packages/Modelica/4.1.0/download",
          integrity: "sha256:" + "b".repeat(64),
          isDirect: true,
        },
      },
    });

    const dry = removeWorkspacePackage("@acme/valve", { cwd: wsDir, dryRun: true });
    assert.equal(dry.removedDirectory, ".modelscript/packages/@acme/valve");
    assert.equal(dry.removedFromManifest, true);
    assert.equal(dry.removedFromLockfile, true);
    assert.ok(fs.existsSync(scopedPkgDir), "Dry run must not delete package directory");

    const res = removeWorkspacePackage("@acme/valve", { cwd: wsDir });
    assert.equal(res.removedDirectory, ".modelscript/packages/@acme/valve");
    assert.equal(res.removedFromManifest, true);
    assert.equal(res.removedFromLockfile, true);
    assert.equal(fs.existsSync(scopedPkgDir), false);
    assert.equal(fs.existsSync(path.join(wsDir, ".modelscript", "packages", "@acme")), false);

    const updatedYaml = fs.readFileSync(path.join(wsDir, "modelscript.yaml"), "utf-8");
    assert.ok(!updatedYaml.includes("@acme/valve"));
    assert.ok(updatedYaml.includes("Modelica"));

    const updatedLock = readLockfile(wsDir);
    assert.ok(updatedLock);
    assert.equal("@acme/valve" in updatedLock.packages, false);
    assert.equal("Modelica" in updatedLock.packages, true);
  });

  test("resolveUpdateTargets reads modelscript.yaml dependencies and handles single-package vs all-packages mode", () => {
    const wsDir = path.join(tmpRoot, "ws-update");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, "modelscript.yaml"),
      [
        'name: "@alice/demo"',
        'version: "0.1.0"',
        "dependencies:",
        '  "@acme/valve": "^1.0.0"',
        '  "Modelica": "4.1.0"',
        '  "local-lib": "file:./local-lib"',
        "",
      ].join("\n"),
    );

    assert.deepEqual(resolveUpdateTargets(undefined, wsDir), ["@acme/valve", "Modelica"]);
    assert.deepEqual(resolveUpdateTargets("@acme/valve@1.2.0", wsDir), ["@acme/valve"]);
  });

  test("fetchPackageInfo retrieves metadata for both scoped and unscoped packages", async () => {
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/api/v1/packages/%40acme/thermallib") {
        res.end(
          JSON.stringify({
            name: "@acme/thermallib",
            versions: ["2.1.0", "2.0.0"],
            releases: [{ version: "2.1.0", isYanked: false, isDeprecated: false, publishedAt: "2026-12-01T00:00:00Z" }],
          }),
        );
        return;
      }
      if (req.url === "/api/v1/packages/%40acme/thermallib/2.1.0") {
        res.end(
          JSON.stringify({
            name: "@acme/thermallib",
            version: "2.1.0",
            description: "Thermal loop components",
            license: "MIT",
            author: "acme",
            downloads: 420,
          }),
        );
        return;
      }
      if (req.url === "/api/v1/packages/Modelica") {
        res.end(
          JSON.stringify({
            name: "Modelica",
            versions: ["4.1.0"],
            releases: [{ version: "4.1.0", isYanked: false, isDeprecated: false }],
          }),
        );
        return;
      }
      if (req.url === "/api/v1/packages/Modelica/4.1.0") {
        res.end(
          JSON.stringify({
            name: "Modelica",
            version: "4.1.0",
            description: "Modelica Standard Library",
            license: "BSD-3-Clause",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };
    const apiUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const scoped = await fetchPackageInfo("@acme/thermallib", { apiUrl, token: "" });
      assert.equal(scoped.name, "@acme/thermallib");
      assert.equal(scoped.version, "2.1.0");
      assert.equal(scoped.license, "MIT");
      assert.equal(scoped.downloads, 420);
      assert.deepEqual(scoped.versions, ["2.1.0", "2.0.0"]);

      const unscoped = await fetchPackageInfo("Modelica@4.1.0", { apiUrl, token: "" });
      assert.equal(unscoped.name, "Modelica");
      assert.equal(unscoped.version, "4.1.0");
      assert.equal(unscoped.description, "Modelica Standard Library");
      assert.equal(unscoped.license, "BSD-3-Clause");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
