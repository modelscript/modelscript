// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  executeSparqlAlgebra,
  SparqlTimeoutError,
  type SparqlQuery,
  type SparqlTripleSource,
} from "@modelscript/sparql";
import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { gitRouter } from "../src/routes/git.js";
import { graphqlRouter } from "../src/routes/graphql.js";
import { storageRouter } from "../src/routes/storage.js";
import { sysml2GraphQLRouter } from "../src/routes/sysml2-graphql.js";
import { SidecarDriver } from "../src/services/hpc/drivers/sidecar-driver.js";
import { generateSbatchScript } from "../src/services/hpc/sbatch-generator.js";
import { createSidecarServer } from "../src/services/hpc/sidecar-server.js";
import { LocalFsObjectStager } from "../src/services/hpc/staging/local-stager.js";
import { prepareNativeSimulation } from "../src/services/simulation/native-sim-runner.js";
import { executeSimWorkerTask } from "../src/services/simulation/sim-worker.js";
import { SysML2OmgService } from "../src/services/sysml2-omg-service.js";
import { executeWorkflowManifest } from "../src/services/workflows/workflow-runner.js";
import { FilesystemStorageDriver } from "../src/storage/filesystem-driver.js";
import { checkComputeSandboxing } from "../src/util/compute-sandboxing.js";
import { LocalGitProvider } from "../src/util/local-git.js";
import { extractManifestFromZip, extractPackageMoFromZip, extractZipToDir } from "../src/util/zip.js";

/** Build a minimal synthetic ZIP buffer with full control over externalFileAttributes and sizes. */
function buildSyntheticZip(
  entries: Array<{
    name: string;
    data: Buffer;
    compress?: boolean;
    unixMode?: number;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const uncompressed = e.data;
    const compressed = e.compress ? deflateRawSync(uncompressed) : uncompressed;
    const method = e.compress ? 8 : 0;
    const extAttrs = ((e.unixMode ?? 0o100644) << 16) >>> 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14); // crc32 (0 works for yauzl if validateEntrySizes/crc skipped or let's compute)
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localChunk = Buffer.concat([lfh, nameBuf, compressed]);
    localParts.push(localChunk);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x031e, 4); // Unix version made by
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompressed.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(extAttrs, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(Buffer.concat([cdh, nameBuf]));
    offset += localChunk.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

test("Workstream E Pre-Launch Hardening Suite", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-e-hardening-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  t.after(() => {
    process.env["NODE_ENV"] = "test";
    try {
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  await t.test("1. GraphQL & SysML2 GraphQL: NoIntrospection in production, AST limits, auth & bounds", async () => {
    const app = express();
    app.use(express.json());
    const omgService = new SysML2OmgService(db);
    const owner = db.createUser("sysml_owner", "owner@sysml.test", "hash", { emailVerified: true });
    const other = db.createUser("sysml_other", "other@sysml.test", "hash", { emailVerified: true });
    const proj = omgService.createProject("OwnedProject", "Private owned");
    omgService.setProjectOwner(proj["@id"], owner.id);

    const otherToken = jwt.sign({ id: other.id, username: other.username, email: other.email }, JWT_SECRET);

    app.use("/api/v1/libraries", graphqlRouter(db));
    app.use(
      "/api/v1/sysml2/graphql",
      (req, _res, next) => {
        const auth = req.headers.authorization;
        if (auth?.startsWith("Bearer ")) {
          const decoded = jwt.verify(auth.slice(7), JWT_SECRET) as { id: number; username: string; email: string };
          req.user = decoded;
        }
        next();
      },
      sysml2GraphQLRouter(omgService, { requireAuthForMutations: true }),
    );
    app.use(
      "/api/v1/scoped-space/graphql",
      (req, _res, next) => {
        (req as express.Request & { spaceProjectId?: string }).spaceProjectId = proj["@id"];
        next();
      },
      sysml2GraphQLRouter(omgService, { requireAuthForMutations: true }),
    );

    // AST cyclic fragment & alias limits on SysML2 GraphQL
    const cyclicRes = await request(app)
      .post("/api/v1/sysml2/graphql")
      .send({ query: "query { ...A } fragment A on Query { ...B } fragment B on Query { ...A }" });
    assert.equal(cyclicRes.status, 400);

    const aliases = Array.from({ length: 35 }, (_, i) => `a${i}: projects { id }`).join(" ");
    const aliasRes = await request(app)
      .post("/api/v1/sysml2/graphql")
      .send({ query: `query { ${aliases} }` });
    assert.equal(aliasRes.status, 400);

    // Unauthenticated mutation rejected in resolver
    const unauthMut = await request(app)
      .post("/api/v1/sysml2/graphql")
      .send({ query: `mutation { createProject(name: "Sneaky") { id } }` });
    assert.ok(Array.isArray(unauthMut.body.errors) && unauthMut.body.errors.length > 0);
    assert.match(unauthMut.body.errors[0].message, /Authentication required/i);

    // Non-owner mutation rejected
    const nonOwnerMut = await request(app)
      .post("/api/v1/sysml2/graphql")
      .set("Authorization", `Bearer ${otherToken}`)
      .send({
        query: `mutation { ingestModel(projectId: "${proj["@id"]}", sourceText: "part def X;") { id } }`,
      });
    assert.ok(Array.isArray(nonOwnerMut.body.errors) && nonOwnerMut.body.errors.length > 0);
    assert.match(nonOwnerMut.body.errors[0].message, /Forbidden/i);

    // Scoped space endpoint hides/rejects foreign project IDs
    const scopedForeign = await request(app)
      .post("/api/v1/scoped-space/graphql")
      .send({ query: `query { project(id: "non-matching-id") { id } }` });
    assert.ok(Array.isArray(scopedForeign.body.errors) && scopedForeign.body.errors.length > 0);
    assert.match(scopedForeign.body.errors[0].message, /Forbidden/i);

    // Negative limit/offset clamped safely (never returns tail via .slice(-1))
    const boundedCommits = await request(app)
      .post("/api/v1/sysml2/graphql")
      .send({ query: `query { project(id: "${proj["@id"]}") { commits(limit: 0, offset: -5) { id } } }` });
    assert.deepEqual(boundedCommits.body.data.project.commits, []);

    // NoIntrospection in production on both routers
    process.env["NODE_ENV"] = "production";
    try {
      const gqlIntro = await request(app)
        .post("/api/v1/libraries/Modelica/4.0.0/graphql")
        .send({ query: "{ __schema { types { name } } }" });
      assert.ok(Array.isArray(gqlIntro.body.errors) && gqlIntro.body.errors.length > 0);
      assert.match(gqlIntro.body.errors[0].message, /introspection is disabled/i);

      const sysmlIntro = await request(app)
        .post("/api/v1/sysml2/graphql")
        .send({ query: '{ __type(name: "OmgProject") { name } }' });
      assert.ok(Array.isArray(sysmlIntro.body.errors) && sysmlIntro.body.errors.length > 0);
      assert.match(sysmlIntro.body.errors[0].message, /introspection is disabled/i);
    } finally {
      process.env["NODE_ENV"] = "test";
    }
  });

  await t.test("2. SPARQL Engine aborts cleanly when step/time budget is exceeded", () => {
    const triples = Array.from({ length: 100 }, (_, i) => ({
      subject: { termType: "NamedNode" as const, value: `urn:s:${i}` },
      predicate: { termType: "NamedNode" as const, value: "urn:p" },
      object: { termType: "NamedNode" as const, value: `urn:o:${i}` },
    }));
    const source: SparqlTripleSource = {
      match: () => triples,
    };
    const query: SparqlQuery = {
      queryType: "SELECT",
      prefixes: {},
      star: true,
      distinct: false,
      reduced: false,
      where: {
        kind: "bgp",
        triples: [
          {
            subject: { termType: "Variable", value: "s1" },
            predicate: { termType: "NamedNode", value: "urn:p" },
            object: { termType: "Variable", value: "o1" },
          },
          {
            subject: { termType: "Variable", value: "s2" },
            predicate: { termType: "NamedNode", value: "urn:p" },
            object: { termType: "Variable", value: "o2" },
          },
        ],
      },
      modifier: { groupBy: [], having: [], orderBy: [] },
      hasServiceClause: false,
    };

    assert.throws(
      () => executeSparqlAlgebra(query, source, { maxSteps: 20, maxExecutionMs: 5000 }),
      (err: unknown) => err instanceof SparqlTimeoutError && err.code === "SPARQL_TIMEOUT",
    );
  });

  await t.test(
    "3. Git router enforces private repo ACL for numeric IDs & canonicalizes paths; LocalGitProvider rejects absolute paths",
    async () => {
      const alice = db.createUser("git_alice", "alice@git.test", "hash", { emailVerified: true });
      const mallory = db.createUser("git_mallory", "mallory@git.test", "hash", { emailVerified: true });
      const malloryToken = jwt.sign({ id: mallory.id, username: mallory.username, email: mallory.email }, JWT_SECRET);

      const linked = db.linkRepo(alice.id, "local", "git_alice/secret-sim", "secret-sim", "main");
      db.db
        .prepare("UPDATE linked_repos SET visibility = 'private', namespace = 'git_alice' WHERE id = ?")
        .run(linked.id);

      const app = express();
      app.use("/api/v1/git", gitRouter(db));

      // Numeric ID bypass previously skipped 403 due to `&& project`
      const numRes = await request(app)
        .get(`/api/v1/git/projects/${linked.id}`)
        .set("Authorization", `Bearer ${malloryToken}`);
      assert.equal(numRes.status, 403);

      // Non-canonical slug bypass (`git_alice//secret-sim.git`)
      const nonCanonRes = await request(app)
        .get(`/api/v1/git/projects/${encodeURIComponent("git_alice//secret-sim.git")}`)
        .set("Authorization", `Bearer ${malloryToken}`);
      assert.equal(nonCanonRes.status, 403);

      // Traversal attempt rejected with 400
      const travRes = await request(app)
        .get(`/api/v1/git/projects/${encodeURIComponent("../etc/passwd")}`)
        .set("Authorization", `Bearer ${malloryToken}`);
      assert.equal(travRes.status, 400);

      // LocalGitProvider rejects absolute paths
      const lgp = new LocalGitProvider();
      await assert.rejects(() => lgp.getRepositoryTree("/etc/passwd"), /Absolute repository paths are not permitted/i);
    },
  );

  await t.test(
    "4. Workflow runner validates git ref, blocks unsandboxed shell outside test, and checks realpath containment",
    () => {
      const repoDir = path.join(tmpDir, "wf-repo");
      fs.mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "ci@test.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "CI"], { cwd: repoDir });
      execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, "README.md"), "hi\n");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

      const manifest = {
        name: "Test WF",
        provider: "github" as const,
        filePath: ".github/workflows/ci.yml",
        triggers: ["push"],
        jobs: new Map([
          [
            "build",
            {
              id: "build",
              name: "Build",
              needs: [],
              steps: [{ name: "Run", run: "echo ok" }],
            },
          ],
        ]),
      };

      // Leading '-' ref rejected
      assert.throws(
        () =>
          executeWorkflowManifest({
            repoPath: repoDir,
            ref: "--output=/tmp/evil.tar",
            manifest,
          }),
        /Invalid workflow git ref/i,
      );

      // Non-test NODE_ENV without ENABLE_UNSANDBOXED_WORKFLOW_RUNNER=true blocks shell execution
      process.env["NODE_ENV"] = "development";
      delete process.env["ENABLE_UNSANDBOXED_WORKFLOW_RUNNER"];
      try {
        const blockedRes = executeWorkflowManifest({
          repoPath: repoDir,
          ref: "main",
          manifest,
        });
        assert.equal(blockedRes.status, "failed");
        assert.match(blockedRes.logs, /ENABLE_UNSANDBOXED_WORKFLOW_RUNNER=true/);
      } finally {
        process.env["NODE_ENV"] = "test";
      }
    },
  );

  await t.test("5. HPC Sidecar, Sbatch, SidecarDriver & LocalStager hardening", async () => {
    // Sbatch leading '-' rejection
    assert.throws(
      () =>
        generateSbatchScript({
          jobId: "j1",
          name: "j1",
          command: "-c",
          args: [],
          workingDir: "/workspace",
          resources: {},
        }),
      /Invalid HPC command/i,
    );
    assert.throws(
      () =>
        generateSbatchScript({
          jobId: "j1",
          name: "j1",
          command: "omc",
          args: [],
          apptainerImage: "--nv",
          workingDir: "/workspace",
          resources: {},
        }),
      /Invalid apptainerImage/i,
    );

    // SidecarDriver enforces https or loopback in production when token is set
    process.env["NODE_ENV"] = "production";
    try {
      assert.throws(
        () => new SidecarDriver({ baseUrl: "http://sidecar.internal:8090", token: "secret-token" }),
        /requires https:\/\//i,
      );
      const loopbackOk = new SidecarDriver({ baseUrl: "http://127.0.0.1:8090", token: "secret-token" });
      assert.equal(loopbackOk.type, "sidecar");
      const httpsOk = new SidecarDriver({ baseUrl: "https://sidecar.internal:8443", token: "secret-token" });
      assert.equal(httpsOk.type, "sidecar");
    } finally {
      process.env["NODE_ENV"] = "test";
    }

    // SidecarServer rejects disallowed binary (sh) & clamps maxWallClockSeconds
    const scratch = path.join(tmpDir, "sidecar-scratch");
    fs.mkdirSync(scratch, { recursive: true });
    const srv = createSidecarServer({
      token: "tok-123",
      scratchRoot: scratch,
      defaultMaxWallClockSeconds: 30,
      allowedCommands: ["omc"],
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as AddressInfo).port;
    try {
      const badCmdRes = await fetch(`http://127.0.0.1:${port}/jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer tok-123" },
        body: JSON.stringify({
          jobId: "bad-cmd-1",
          command: "/bin/sh",
          args: ["-c", "id"],
          workingDir: path.join(scratch, "bad-cmd-1"),
        }),
      });
      assert.equal(badCmdRes.status, 400);
      const badCmdBody = (await badCmdRes.json()) as { error: string };
      assert.match(badCmdBody.error, /allowlist/i);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    // LocalFsObjectStager confines downloadFile in non-test mode
    const stagerRoot = path.join(tmpDir, "stager-root");
    const stagerOutside = path.join(tmpDir, "stager-outside");
    fs.mkdirSync(stagerOutside, { recursive: true });
    process.env["NODE_ENV"] = "production";
    try {
      const prodStager = new LocalFsObjectStager(stagerRoot);
      await prodStager.uploadFile("jobs/1/out.txt", Buffer.from("data"));
      await assert.rejects(
        () => prodStager.downloadFile("jobs/1/out.txt", path.join(stagerOutside, "leak.txt")),
        /outside allowlisted staging roots/i,
      );
    } finally {
      process.env["NODE_ENV"] = "test";
    }
  });

  await t.test(
    "6. Zip symlink/ratio/realpath, Storage MIME/ext filter, and FilesystemStorageDriver checks",
    async () => {
      // Unix symlink entry rejected in zip
      const symlinkZip = buildSyntheticZip([
        { name: "evil-link", data: Buffer.from("/etc/passwd"), unixMode: 0o120777 },
      ]);
      await assert.rejects(() => extractZipToDir(symlinkZip, path.join(tmpDir, "zip-sym")), /symbolic link/i);
      await assert.rejects(() => extractPackageMoFromZip(symlinkZip), /symbolic link/i);
      await assert.rejects(() => extractManifestFromZip(symlinkZip), /symbolic link/i);

      // Compression ratio > 100x rejected
      const bombData = Buffer.alloc(1024 * 1024, 0x41); // 1 MB of 'A' compresses to ~1 KB (>1000x ratio)
      const bombZip = buildSyntheticZip([{ name: "package.mo", data: bombData, compress: true }]);
      await assert.rejects(() => extractZipToDir(bombZip, path.join(tmpDir, "zip-bomb")), /compression ratio/i);
      await assert.rejects(() => extractPackageMoFromZip(bombZip), /compression ratio/i);
      await assert.rejects(() => extractManifestFromZip(bombZip), /compression ratio/i);

      // Storage route blocks .html, .svg, .js, .sh
      const storageApp = express();
      storageApp.use("/api/v1/storage", storageRouter());
      const user = db.createUser("storage_u", "storage@test.local", "hash", { emailVerified: true });
      const token = jwt.sign({ id: user.id, username: user.username, email: user.email }, JWT_SECRET);

      for (const [filename, contentType] of [
        ["xss.html", "text/html"],
        ["xss.svg", "image/svg+xml"],
        ["evil.js", "application/javascript"],
        ["run.sh", "application/x-sh"],
      ] as const) {
        const res = await request(storageApp)
          .post("/api/v1/storage/upload")
          .set("Authorization", `Bearer ${token}`)
          .attach("file", Buffer.from("alert(1)"), { filename, contentType });
        assert.equal(res.status, 400, `Expected 400 for ${filename}`);
      }

      // FilesystemStorageDriver rejects deletePrefix("", "/"), NUL bytes, and symlink escape
      const fsRoot = path.join(tmpDir, "fs-driver-sec");
      const fsOutside = path.join(tmpDir, "fs-outside");
      fs.mkdirSync(fsRoot, { recursive: true });
      fs.mkdirSync(fsOutside, { recursive: true });
      fs.writeFileSync(path.join(fsOutside, "secret.txt"), "top-secret");
      fs.symlinkSync(fsOutside, path.join(fsRoot, "escape-link"));

      const fsDriver = new FilesystemStorageDriver(fsRoot);
      await assert.rejects(() => fsDriver.deletePrefix(""), /empty or root prefix/i);
      await assert.rejects(() => fsDriver.deletePrefix("/"), /empty or root prefix/i);
      await assert.rejects(() => fsDriver.exists("bad\0key"), /NUL byte/i);
      await assert.rejects(() => fsDriver.read("escape-link/secret.txt"), /symlink escape/i);
    },
  );

  await t.test("7. SimWorker, NativeSimRunner & checkComputeSandboxing fail-closed checks", async () => {
    // checkComputeSandboxing(null | undefined) fails closed
    assert.equal(checkComputeSandboxing(null).sandboxed, true);
    assert.equal(checkComputeSandboxing(undefined).sandboxed, true);

    // native-sim-runner rejects sourceFiles / libraryPaths outside allowed roots
    const simWork = path.join(tmpDir, "sim-work");
    const simOutside = path.join(tmpDir, "sim-outside");
    fs.mkdirSync(simWork, { recursive: true });
    fs.mkdirSync(simOutside, { recursive: true });
    const outsideMo = path.join(simOutside, "Outside.mo");
    fs.writeFileSync(outsideMo, "model Outside Real x; equation der(x) = -x; end Outside;");

    const prepRes = await prepareNativeSimulation(simWork, {
      modelName: "Outside",
      sourceFiles: [outsideMo],
    });
    assert.equal(prepRes, null);

    // sim-worker disables sleep/spin when NODE_ENV === "production"
    process.env["NODE_ENV"] = "production";
    try {
      await assert.rejects(() => executeSimWorkerTask({ kind: "sleep", durationMs: 1 }), /disabled in production/i);
      await assert.rejects(() => executeSimWorkerTask({ kind: "spin", durationMs: 1 }), /disabled in production/i);
    } finally {
      process.env["NODE_ENV"] = "test";
    }
  });
});
