// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { CAE_CACHE_DIR } from "../src/routes/cae/cae-helpers.js";
import {
  MAX_BUNDLE_FILES,
  MAX_BUNDLE_UNCOMPRESSED_BYTES,
  WorkspaceBundleStore,
} from "../src/services/hpc/workspace-bundle-store.js";

test("Content-Addressed Compressed Workspace Bundle Staging", async (t) => {
  await t.test("deterministic SHA-256 deduplication and gzip round-trip", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-bundle-store-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const store = new WorkspaceBundleStore(tmpDir);
    const filesA = [
      { path: "models/circuit.mo", content: "model Circuit\n  Real v;\nequation\n  v = 1.0;\nend Circuit;" },
      { path: "config/params.json", content: '{"tol":1e-6}' },
    ];
    const filesB = [filesA[1]!, filesA[0]!];

    const meta1 = store.putBundle({ files: filesA });
    assert.match(meta1.bundleHash, /^[a-f0-9]{64}$/);
    assert.strictEqual(meta1.fileCount, 2);
    assert.deepStrictEqual(meta1.files, ["config/params.json", "models/circuit.mo"]);
    assert.strictEqual(
      meta1.uncompressedBytes,
      Buffer.byteLength(filesA[0]!.content, "utf8") + Buffer.byteLength(filesA[1]!.content, "utf8"),
    );
    assert.ok(meta1.compressedBytes > 0);

    const gzPath = path.join(tmpDir, "bundles", `${meta1.bundleHash}.json.gz`);
    const metaPath = path.join(tmpDir, "bundles", `${meta1.bundleHash}.meta.json`);
    assert.ok(fs.existsSync(gzPath), "Compressed bundle file must exist");
    assert.ok(fs.existsSync(metaPath), "Bundle metadata file must exist");

    // Reordered files and gzipped Buffer payload must deduplicate to the exact same hash and metadata
    const gzBuffer = gzipSync(Buffer.from(JSON.stringify({ files: filesB }), "utf8"));
    const meta2 = store.putBundle(gzBuffer);
    assert.strictEqual(meta2.bundleHash, meta1.bundleHash);
    assert.strictEqual(meta2.createdAt, meta1.createdAt);

    // Plain UTF-8 JSON Buffer must also deduplicate
    const utf8Buffer = Buffer.from(JSON.stringify({ files: filesA }), "utf8");
    const meta3 = store.putBundle(utf8Buffer);
    assert.strictEqual(meta3.bundleHash, meta1.bundleHash);

    const fetchedMeta = store.getBundleMeta(meta1.bundleHash);
    assert.deepStrictEqual(fetchedMeta, meta1);

    const roundTripFiles = store.readBundleFiles(meta1.bundleHash);
    assert.deepStrictEqual(roundTripFiles, [filesA[1]!, filesA[0]!]);

    // Invalid or unknown hashes return undefined
    assert.strictEqual(store.getBundleMeta("not-a-hash"), undefined);
    assert.strictEqual(store.getBundleMeta("../etc/passwd"), undefined);
    assert.strictEqual(store.getBundleMeta("0".repeat(64)), undefined);
    assert.strictEqual(store.readBundleFiles("0".repeat(64)), undefined);
  });

  await t.test("rejects path traversal, absolute paths, drive letters, NUL bytes, and count/size limits", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-bundle-validate-"));
    t.after(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const store = new WorkspaceBundleStore(tmpDir);

    assert.throws(() => store.putBundle({ files: [] }), /non-empty array/);
    assert.throws(() => store.putBundle({ files: [{ path: "../secret.txt", content: "x" }] }), /\.\./);
    assert.throws(() => store.putBundle({ files: [{ path: "models/../../secret.txt", content: "x" }] }), /\.\./);
    assert.throws(() => store.putBundle({ files: [{ path: "/etc/passwd", content: "x" }] }), /relative/);
    assert.throws(() => store.putBundle({ files: [{ path: "C:\\secret.txt", content: "x" }] }), /drive letter/);
    assert.throws(() => store.putBundle({ files: [{ path: "bad\0path.txt", content: "x" }] }), /NUL/);

    const tooManyFiles = Array.from({ length: MAX_BUNDLE_FILES + 1 }, (_, i) => ({
      path: `files/f-${i}.txt`,
      content: "1",
    }));
    assert.throws(() => store.putBundle({ files: tooManyFiles }), /maximum of 5000/);

    const oversizedContent = "a".repeat(MAX_BUNDLE_UNCOMPRESSED_BYTES + 1);
    assert.throws(
      () => store.putBundle({ files: [{ path: "huge.bin", content: oversizedContent }] }),
      /maximum uncompressed size/,
    );
  });

  await t.test(
    "HTTP endpoints stage JSON/gzip bundles, serve metadata, and resolve workspaceBundleHash in /polyglot",
    async () => {
      const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-bundle-http-"));
      const db = new LibraryDatabase(tmpDbDir);
      db.createUser("dev", "dev@bundles.test", "hashed_pwd", "Dev User");
      const app = createApp({ database: db });

      const createdSweepDirs: string[] = [];
      const createdBundleHashes = new Set<string>();
      t.after(() => {
        for (const dir of createdSweepDirs) {
          if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }
        for (const hash of createdBundleHashes) {
          for (const ext of [".json.gz", ".meta.json"]) {
            const p = path.join(CAE_CACHE_DIR, "bundles", `${hash}${ext}`);
            if (fs.existsSync(p)) {
              fs.rmSync(p, { force: true });
            }
          }
        }
        try {
          db.db.close();
        } catch {
          // ignore close error
        }
        fs.rmSync(tmpDbDir, { recursive: true, force: true });
      });

      const sampleFiles = [
        { path: "models/plant.mo", content: "model Plant\n  parameter Real T = 300;\nend Plant;" },
        { path: "data/cases.csv", content: "case,gain\n1,0.5\n" },
      ];

      // 1. Stage via application/json
      const jsonRes = await request(app).post("/api/v1/cae/sweeps/bundles").send({ files: sampleFiles }).expect(201);

      const bundleHash = jsonRes.body.bundleHash as string;
      assert.match(bundleHash, /^[a-f0-9]{64}$/);
      createdBundleHashes.add(bundleHash);
      assert.strictEqual(jsonRes.body.fileCount, 2);
      assert.deepStrictEqual(jsonRes.body.files, ["data/cases.csv", "models/plant.mo"]);

      // 2. Stage identical payload via application/gzip (deduplicates to same hash)
      const gzPayload = gzipSync(Buffer.from(JSON.stringify({ files: [sampleFiles[1]!, sampleFiles[0]!] }), "utf8"));
      const gzRes = await request(app)
        .post("/api/v1/cae/sweeps/bundles")
        .set("Content-Type", "application/gzip")
        .send(gzPayload)
        .expect(201);
      assert.strictEqual(gzRes.body.bundleHash, bundleHash);

      // 3. Invalid bundle returns 400
      await request(app)
        .post("/api/v1/cae/sweeps/bundles")
        .send({ files: [{ path: "../escape.txt", content: "nope" }] })
        .expect(400);

      // 4. GET /cae/sweeps/bundles/:hash returns metadata or 404
      const metaRes = await request(app).get(`/api/v1/cae/sweeps/bundles/${bundleHash}`).expect(200);
      assert.strictEqual(metaRes.body.bundleHash, bundleHash);
      assert.strictEqual(metaRes.body.fileCount, 2);

      await request(app)
        .get(`/api/v1/cae/sweeps/bundles/${"f".repeat(64)}`)
        .expect(404);
      await request(app).get("/api/v1/cae/sweeps/bundles/invalid-hash").expect(404);

      // 5. POST /cae/sweeps/polyglot with unknown workspaceBundleHash returns 404
      const missingBundleRes = await request(app)
        .post("/api/v1/cae/sweeps/polyglot")
        .send({
          templateId: "modelica-uq",
          workspaceBundleHash: "a".repeat(64),
          sampling: {
            strategy: "lhs",
            sampleCount: 10,
            parameters: [{ name: "ambientTempK", min: 280, max: 310 }],
          },
        })
        .expect(404);
      assert.strictEqual(missingBundleRes.body.error, "Workspace bundle not found");

      // 6. POST /cae/sweeps/polyglot resolves files from staged workspaceBundleHash
      const sweepRes = await request(app)
        .post("/api/v1/cae/sweeps/polyglot")
        .send({
          templateId: "modelica-uq",
          title: "Staged Bundle UQ Sweep",
          workspaceBundleHash: bundleHash,
          sampling: {
            strategy: "lhs",
            sampleCount: 20,
            parameters: [{ name: "ambientTempK", min: 280, max: 310 }],
          },
          sharding: { shardSize: 10 },
        })
        .expect(200);

      const sweepId = sweepRes.body.sweepId as string;
      assert.ok(sweepId);

      const detailRes = await request(app).get(`/api/v1/cae/sweeps/polyglot/${sweepId}`).expect(200);
      assert.strictEqual(detailRes.body.workspaceBundleHash, bundleHash);
      assert.deepStrictEqual(detailRes.body.filePaths, ["data/cases.csv", "models/plant.mo"]);

      const resultDir = detailRes.body.resultDir as string;
      createdSweepDirs.push(resultDir);
      assert.strictEqual(
        fs.readFileSync(path.join(resultDir, "workspace", "models", "plant.mo"), "utf8"),
        sampleFiles[0]!.content,
      );
      assert.strictEqual(
        fs.readFileSync(path.join(resultDir, "workspace", "data", "cases.csv"), "utf8"),
        sampleFiles[1]!.content,
      );
    },
  );
});
