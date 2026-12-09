// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { ConflictError, LibraryStorage, S3StorageDriver } from "../src/storage.js";
import { createZipBuffer } from "../src/util/zip-helpers.js";

async function createPackageZip(name: string, version: string): Promise<Buffer> {
  const pkgShort = name.includes("/") ? name.split("/")[1] : name;
  return createZipBuffer([
    {
      name: "package.json",
      data: Buffer.from(
        JSON.stringify({ name, version, description: `Test package ${name}`, license: "MIT" }, null, 2),
        "utf-8",
      ),
    },
    {
      name: "package.mo",
      data: Buffer.from(`package ${pkgShort}\n  annotation(version="${version}");\nend ${pkgShort};\n`, "utf-8"),
    },
  ]);
}

/**
 * Creates a valid zip archive containing a `.txt` entry whose DEFLATE stream expands
 * to `actualBytes`, then patches the zip header `uncompressedSize` fields down to 16 bytes
 * to simulate a spoofed-header zip bomb targeting non-.mo entries.
 */
function createSpoofedHeaderZipBomb(name: string, version: string, actualBytes: number): Buffer {
  const pkgJson = Buffer.from(JSON.stringify({ name, version, description: "Bomb test" }), "utf-8");
  const rawPayload = Buffer.alloc(actualBytes, 0x41); // Highly compressible 'A's
  const deflatedPayload = zlib.deflateRawSync(rawPayload);

  const rawEntries = [
    { name: "package.json", raw: pkgJson, compressed: pkgJson, method: 0 },
    {
      name: "payload.txt",
      raw: rawPayload,
      compressed: deflatedPayload,
      method: 8,
      spoofUncompressedSize: 16,
    },
  ];

  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of rawEntries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = zlib.crc32(entry.raw) >>> 0;
    const compSize = entry.compressed.length;
    const uncompSize = entry.spoofUncompressedSize ?? entry.raw.length;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(entry.method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compSize, 18);
    lfh.writeUInt32LE(uncompSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, entry.compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(entry.method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compSize, 20);
    cdh.writeUInt32LE(uncompSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + entry.compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(rawEntries.length, 8);
  eocd.writeUInt16LE(rawEntries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("Track D Launch Readiness: Package Management System", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-pkg-test-"));
  const dbDir = path.join(tmpDir, "db");
  const storageDir = path.join(tmpDir, "storage");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });

  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage });

  t.after(() => {
    try {
      app.locals["jobQueue"]?.clear();
      db.db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  const alice = db.createUser("alice", "alice@example.com", "hash", { emailVerified: true });
  const aliceToken = jwt.sign({ id: alice.id, username: alice.username }, JWT_SECRET);
  db.createOrganization({ name: "MyOrg", slug: "myorg", createdBy: alice.id });

  await t.test("Scoped npm packument emits stripped tarball filename and both scoped URL forms download", async () => {
    const scopedName = "@myorg/thermo-lib";
    const version = "1.2.0";
    const zipBuf = await createPackageZip(scopedName, version);

    const pubRes = await request(app)
      .post(`/api/v1/libraries/${scopedName}/${version}`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .attach("file", zipBuf, "pkg.zip");
    assert.equal(pubRes.status, 201);

    // Packument via encoded and unencoded scoped routes
    const packRes = await request(app).get(`/api/v1/npm/${encodeURIComponent(scopedName)}`);
    assert.equal(packRes.status, 200);
    const tarballUrl = packRes.body?.versions?.[version]?.dist?.tarball as string;
    assert.ok(tarballUrl, "Expected dist.tarball in packument");
    assert.ok(
      tarballUrl.endsWith(`/${encodeURIComponent(scopedName)}/-/thermo-lib-${version}.tgz`),
      `Expected tarball URL to strip @scope/ after /-/, got: ${tarballUrl}`,
    );

    // Download via encoded scope path (%40myorg%2Fthermo-lib)
    const dlEncoded = await request(app).get(
      `/api/v1/npm/${encodeURIComponent(scopedName)}/-/thermo-lib-${version}.tgz`,
    );
    assert.equal(dlEncoded.status, 200);
    assert.equal(Buffer.compare(dlEncoded.body, zipBuf), 0);

    // Download via slash-separated scope path (@myorg/thermo-lib)
    const dlSlash = await request(app).get(`/api/v1/npm/${scopedName}/-/thermo-lib-${version}.tgz`);
    assert.equal(dlSlash.status, 200);
    assert.equal(Buffer.compare(dlSlash.body, zipBuf), 0);
  });

  await t.test(
    "Atomic publish immutability (TOCTOU): storage.store() and saveLibraryRelease() reject duplicates",
    async () => {
      const pkgName = "@myorg/atomic-pkg";
      const version = "1.0.0";
      const zipBuf = await createPackageZip(pkgName, version);

      await storage.store(pkgName, version, zipBuf);

      // Second store without overwrite must throw ConflictError atomically via flag: "wx"
      await assert.rejects(async () => {
        await storage.store(pkgName, version, zipBuf);
      }, ConflictError);

      // Concurrent store race: at least one must throw ConflictError
      const r1 = await createPackageZip("@myorg/race-pkg", "1.0.0");
      const results = await Promise.allSettled([
        storage.store("@myorg/race-pkg", "1.0.0", r1),
        storage.store("@myorg/race-pkg", "1.0.0", r1),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok((rejected[0] as PromiseRejectedResult).reason instanceof ConflictError);

      // saveLibraryRelease() defaults to ON CONFLICT DO NOTHING and throws ConflictError on 0 changes
      db.saveLibraryRelease({
        libraryName: pkgName,
        libraryVersion: version,
        contentHash: "sha256:first",
        publishedBy: alice.id,
      });
      assert.throws(() => {
        db.saveLibraryRelease({
          libraryName: pkgName,
          libraryVersion: version,
          contentHash: "sha256:second",
          publishedBy: alice.id,
        });
      }, ConflictError);

      // allowOverwrite: true permits explicit idempotent updates (e.g., startup seeding)
      db.saveLibraryRelease({
        libraryName: pkgName,
        libraryVersion: version,
        contentHash: "sha256:updated",
        publishedBy: alice.id,
        allowOverwrite: true,
      });
      assert.equal(db.getLibraryRelease(pkgName, version)?.content_hash, "sha256:updated");
    },
  );

  await t.test(
    "Unpublish records tombstone and blocks re-publish with 409; DELETE validates package name",
    async () => {
      const pkgName = "@myorg/tombstone-pkg";
      const version = "2.0.0";
      const zipBuf = await createPackageZip(pkgName, version);

      const pub1 = await request(app)
        .post(`/api/v1/libraries/${pkgName}/${version}`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .attach("file", zipBuf, "pkg.zip");
      assert.equal(pub1.status, 201);

      // Invalid package name on DELETE -> 400
      const badDel = await request(app)
        .delete(`/api/v1/libraries/bad$name/${version}`)
        .set("Authorization", `Bearer ${aliceToken}`);
      assert.equal(badDel.status, 400);

      // Valid DELETE records tombstone
      const delRes = await request(app)
        .delete(`/api/v1/libraries/${pkgName}/${version}`)
        .set("Authorization", `Bearer ${aliceToken}`);
      assert.equal(delRes.status, 200);
      assert.equal(db.isVersionUnpublished(pkgName, version), true);

      // Re-publish same (name, version) -> 409 Conflict
      const pub2 = await request(app)
        .post(`/api/v1/libraries/${pkgName}/${version}`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .attach("file", zipBuf, "pkg.zip");
      assert.equal(pub2.status, 409);
      assert.match(pub2.body.error, /unpublished|tombstone/i);
    },
  );

  await t.test("Spoofed-header zip bomb is rejected before storage.store() or DB release commit", async () => {
    const pkgName = "@myorg/spoofed-bomb";
    const version = "1.0.0";
    // 55 MB uncompressed payload.txt whose zip headers lie and claim 16 bytes
    const bombZip = createSpoofedHeaderZipBomb(pkgName, version, 55 * 1024 * 1024);

    const res = await request(app)
      .post(`/api/v1/libraries/${pkgName}/${version}`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .attach("file", bombZip, "bomb.zip");

    assert.equal(res.status, 400);
    assert.equal(await storage.existsAsync(pkgName, version), false, "Zip bomb must never be committed to storage");
    assert.equal(db.getLibraryRelease(pkgName, version), null, "Zip bomb must never commit a DB release");
  });

  await t.test(
    "S3 multi-replica async storage, If-None-Match 412 conflict, session token, and production creds guard",
    async () => {
      const s3Objects = new Map<string, { data: Buffer; contentType?: string }>();
      let lastSecurityToken: string | undefined;

      const mockS3 = http.createServer((req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host}`);
        const key = decodeURIComponent(url.pathname.replace(/^\/s3-bucket\/?/, ""));

        const auth = req.headers["authorization"];
        if (!auth || !auth.startsWith("AWS4-HMAC-SHA256")) {
          res.writeHead(403).end();
          return;
        }
        if (typeof req.headers["x-amz-security-token"] === "string") {
          lastSecurityToken = req.headers["x-amz-security-token"];
        }

        if (req.method === "HEAD") {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Length": String(obj.data.length), ETag: `"${obj.data.length}"` }).end();
          return;
        }

        if (req.method === "GET") {
          if (url.searchParams.get("list-type") === "2") {
            const prefix = url.searchParams.get("prefix") || "";
            const matching = Array.from(s3Objects.keys()).filter((k) => k.startsWith(prefix));
            const xmlKeys = matching.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("");
            res.writeHead(200, { "Content-Type": "application/xml" });
            res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${xmlKeys}</ListBucketResult>`);
            return;
          }
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Type": obj.contentType || "application/octet-stream" });
          res.end(obj.data);
          return;
        }

        if (req.method === "PUT") {
          if (req.headers["if-none-match"] === "*" && s3Objects.has(key)) {
            res.writeHead(412, { "Content-Type": "application/xml" });
            res.end("<Error><Code>PreconditionFailed</Code></Error>");
            return;
          }
          const chunks: Buffer[] = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            s3Objects.set(key, {
              data: Buffer.concat(chunks),
              contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
            });
            res.writeHead(200).end();
          });
          return;
        }

        if (req.method === "DELETE") {
          s3Objects.delete(key);
          res.writeHead(204).end();
          return;
        }

        res.writeHead(405).end();
      });

      await new Promise<void>((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
      const port = (mockS3.address() as { port: number }).port;
      const endpoint = `http://127.0.0.1:${port}`;

      const replicaACache = path.join(tmpDir, "replica-a-cache");
      const replicaBCache = path.join(tmpDir, "replica-b-cache");

      const origEnv = {
        NODE_ENV: process.env["NODE_ENV"],
        FEATURE_FLAG_S3_STORAGE: process.env["FEATURE_FLAG_S3_STORAGE"],
        STORAGE_BACKEND: process.env["STORAGE_BACKEND"],
        S3_BUCKET: process.env["S3_BUCKET"],
        S3_ENDPOINT: process.env["S3_ENDPOINT"],
        S3_ACCESS_KEY_ID: process.env["S3_ACCESS_KEY_ID"],
        S3_SECRET_ACCESS_KEY: process.env["S3_SECRET_ACCESS_KEY"],
        AWS_SESSION_TOKEN: process.env["AWS_SESSION_TOKEN"],
        S3_FORCE_PATH_STYLE: process.env["S3_FORCE_PATH_STYLE"],
      };

      try {
        // Production credential guard check
        const prevAk = process.env["AWS_ACCESS_KEY_ID"];
        const prevSk = process.env["AWS_SECRET_ACCESS_KEY"];
        delete process.env["AWS_ACCESS_KEY_ID"];
        delete process.env["AWS_SECRET_ACCESS_KEY"];
        process.env["NODE_ENV"] = "production";
        const unauthDriver = new S3StorageDriver({
          bucket: "s3-bucket",
          endpoint,
          forcePathStyle: true,
        });
        await assert.rejects(async () => {
          await unauthDriver.read("any/key");
        }, /missing s3 credentials/i);
        process.env["NODE_ENV"] = "test";
        if (prevAk !== undefined) process.env["AWS_ACCESS_KEY_ID"] = prevAk;
        if (prevSk !== undefined) process.env["AWS_SECRET_ACCESS_KEY"] = prevSk;

        // Configure S3 via LibraryStorage.fromEnv() + AWS_SESSION_TOKEN
        process.env["FEATURE_FLAG_S3_STORAGE"] = "true";
        process.env["STORAGE_BACKEND"] = "s3";
        process.env["S3_BUCKET"] = "s3-bucket";
        process.env["S3_ENDPOINT"] = endpoint;
        process.env["S3_ACCESS_KEY_ID"] = "TEST_AK";
        process.env["S3_SECRET_ACCESS_KEY"] = "TEST_SK";
        process.env["AWS_SESSION_TOKEN"] = "TEST_STS_TOKEN";
        process.env["S3_FORCE_PATH_STYLE"] = "true";

        const replicaA = LibraryStorage.fromEnv(replicaACache);
        const replicaB = LibraryStorage.fromEnv(replicaBCache);
        assert.equal(replicaA.driver.driverName, "s3");

        const pkgName = "@myorg/s3-replica";
        const version = "3.0.0";
        const zipBuf = await createPackageZip(pkgName, version);

        // Replica A publishes package + artifacts
        await replicaA.store(pkgName, version, zipBuf);
        assert.equal(lastSecurityToken, "TEST_STS_TOKEN");
        await replicaA.storeSvgAsync(pkgName, version, "Motor", "<svg><rect/></svg>", "<svg><line/></svg>");
        await replicaA.storeCachedAasxAsync(pkgName, version, Buffer.from("AASX_BYTES"));
        await replicaA.storeCadMeshAsync(pkgName, version, "cad/part.step", '{"vertices":[]}');

        // Replica B has empty local cache, yet all async S3-aware methods succeed
        assert.equal(replicaB.exists(pkgName, version), false);
        assert.equal(await replicaB.existsAsync(pkgName, version), true);
        assert.ok((await replicaB.listAsync()).includes(pkgName));
        assert.deepEqual(await replicaB.versionsAsync(pkgName), [version]);

        const extractedB = await replicaB.extractLibrary(pkgName, version);
        assert.ok(fs.existsSync(path.join(extractedB, "package.mo")));

        assert.equal(await replicaB.readSvgAsync(pkgName, version, "Motor", "icon"), "<svg><rect/></svg>");
        assert.equal((await replicaB.readCachedAasxAsync(pkgName, version))?.toString(), "AASX_BYTES");
        assert.equal(await replicaB.readCadMeshAsync(pkgName, version, "cad/part.step"), '{"vertices":[]}');

        // Replica B attempting to store same version fails atomically with ConflictError (If-None-Match / 412)
        await assert.rejects(async () => {
          await replicaB.store(pkgName, version, zipBuf);
        }, ConflictError);

        // Direct S3 412 test bypassing local cache check via S3StorageDriver.write(..., { ifNoneMatch: "*" })
        await assert.rejects(
          async () => {
            await (replicaB.driver as S3StorageDriver).write("@myorg__s3-replica/3.0.0.zip", zipBuf, {
              contentType: "application/zip",
              ifNoneMatch: "*",
            });
          },
          (err: unknown) => (err as { status?: number })?.status === 412,
        );

        // Delete awaits S3 removal across both archive and prefix
        const deleted = await replicaB.deleteAsync(pkgName, version);
        assert.equal(deleted, true);
        assert.equal(await replicaB.existsAsync(pkgName, version), false);
        assert.equal(await replicaB.driver.exists("@myorg__s3-replica/3.0.0/package.aasx"), false);
      } finally {
        for (const [k, v] of Object.entries(origEnv)) {
          if (v === undefined) Reflect.deleteProperty(process.env, k);
          else process.env[k] = v;
        }
        mockS3.closeAllConnections?.();
        mockS3.close();
      }
    },
  );

  await t.test("Pre-authz rejects unauthorized/invalid/tombstoned publish before multer buffers upload", async () => {
    const bob = db.createUser("bob-precheck", "bob-pre@example.com", "hash", { emailVerified: true });
    const bobToken = jwt.sign({ id: bob.id, username: bob.username }, JWT_SECRET);

    // Send malformed/unclosed multipart payload: if multer ran before authz/validation, multer would fail with 500
    // "Multipart: Boundary not found" / unexpected end of form instead of clean 403/400/409 from precheck!
    const badAuthRes = await request(app)
      .post("/api/v1/libraries/@myorg/secret-pkg/1.0.0")
      .set("Authorization", `Bearer ${bobToken}`)
      .set("Content-Type", "multipart/form-data; boundary=---unclosed-boundary")
      .send('-----unclosed-boundary\r\nContent-Disposition: form-data; name="file"; filename="a.zip"\r\n');
    assert.equal(badAuthRes.status, 403);
    assert.match(badAuthRes.body.error, /owner or maintainer/i);

    const badVerRes = await request(app)
      .post("/api/v1/libraries/@myorg/secret-pkg/not-a-semver")
      .set("Authorization", `Bearer ${aliceToken}`)
      .set("Content-Type", "multipart/form-data; boundary=---unclosed-boundary")
      .send("-----unclosed-boundary\r\n");
    assert.equal(badVerRes.status, 400);
    assert.match(badVerRes.body.error, /semantic version/i);
  });

  await t.test("Download counter deduplicates repeated fetches by (ip, name, version) within 1h TTL", async () => {
    const pkgName = "@myorg/dedup-pkg";
    const version = "1.0.0";
    const zipBuf = await createPackageZip(pkgName, version);

    const pubRes = await request(app)
      .post(`/api/v1/libraries/${pkgName}/${version}`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .attach("file", zipBuf, "pkg.zip");
    assert.equal(pubRes.status, 201);

    // Verify tarballIntegrity (sha512-...) is stored and exposed in packument
    const packRes = await request(app).get(`/api/v1/npm/${encodeURIComponent(pkgName)}`);
    assert.equal(packRes.status, 200);
    const integrity = packRes.body?.versions?.[version]?.dist?.integrity as string | undefined;
    assert.ok(integrity && integrity.startsWith("sha512-"), `Expected sha512- SRI integrity, got: ${integrity}`);

    // Same IP across library download and npm tarball endpoint -> counted once
    await request(app)
      .get(`/api/v1/libraries/${pkgName}/${version}/download`)
      .set("X-Forwarded-For", "198.51.100.10")
      .expect(200);
    await request(app)
      .get(`/api/v1/libraries/${pkgName}/${version}/download`)
      .set("X-Forwarded-For", "198.51.100.10")
      .expect(200);
    await request(app)
      .get(`/api/v1/npm/${encodeURIComponent(pkgName)}/-/dedup-pkg-${version}.tgz`)
      .set("X-Forwarded-For", "198.51.100.10")
      .expect(200);

    let statsRes = await request(app).get(`/api/v1/libraries/${pkgName}/stats`).expect(200);
    assert.equal(statsRes.body.totalDownloads, 1);

    // Distinct IP increments count to 2
    await request(app)
      .get(`/api/v1/libraries/${pkgName}/${version}/download`)
      .set("X-Forwarded-For", "198.51.100.11")
      .expect(200);
    statsRes = await request(app).get(`/api/v1/libraries/${pkgName}/stats`).expect(200);
    assert.equal(statsRes.body.totalDownloads, 2);
  });

  await t.test("Catalog pagination and index-backed exact/prefix search", async () => {
    for (const p of ["@myorg/page-a", "@myorg/page-b", "@myorg/page-c"]) {
      const res = await request(app)
        .post(`/api/v1/libraries/${p}/1.0.0`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .attach("file", await createPackageZip(p, "1.0.0"), "pkg.zip");
      assert.equal(res.status, 201);
    }

    const fullRes = await request(app).get("/api/v1/packages?sort=name").expect(200);
    assert.equal(fullRes.body.total, undefined);
    assert.ok(fullRes.body.packages.length >= 3);

    const pagedRes = await request(app).get("/api/v1/packages?sort=name&limit=2&offset=1").expect(200);
    assert.equal(pagedRes.body.packages.length, 2);
    assert.equal(pagedRes.body.limit, 2);
    assert.equal(pagedRes.body.offset, 1);
    assert.equal(pagedRes.body.total, fullRes.body.packages.length);
    assert.equal(pagedRes.body.packages[0].name, fullRes.body.packages[1].name);

    const prefixSearch = db.searchPackages("@myorg/page-");
    assert.equal(prefixSearch.total, 3);
    const exactSearch = db.searchPackages("@myorg/page-b");
    assert.equal(exactSearch.total, 1);
    assert.equal(exactSearch.objects[0]?.package.name, "@myorg/page-b");
    const prefixList = db.listPackages("@myorg/page-");
    assert.equal(prefixList.length, 3);
  });

  await t.test(
    "S3 publish -> local cache wipe -> async download/extract E2E + cache eviction + IMDS/ECS/IRSA",
    async () => {
      const s3Objects = new Map<string, { data: Buffer; contentType?: string }>();
      const observedAuthHeaders: string[] = [];
      const observedTokens: string[] = [];

      const mockS3 = http.createServer((req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host}`);
        const key = decodeURIComponent(url.pathname.replace(/^\/e2e-bucket\/?/, ""));

        const auth = req.headers["authorization"];
        if (!auth || !auth.startsWith("AWS4-HMAC-SHA256")) {
          res.writeHead(403).end();
          return;
        }
        observedAuthHeaders.push(auth);
        if (typeof req.headers["x-amz-security-token"] === "string") {
          observedTokens.push(req.headers["x-amz-security-token"]);
        }

        if (req.method === "HEAD") {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Length": String(obj.data.length), ETag: `"${obj.data.length}"` }).end();
          return;
        }
        if (req.method === "GET") {
          if (url.searchParams.get("list-type") === "2") {
            const prefix = url.searchParams.get("prefix") || "";
            const matching = Array.from(s3Objects.keys()).filter((k) => k.startsWith(prefix));
            const xmlKeys = matching.map((k) => `<Contents><Key>${k}</Key></Contents>`).join("");
            res.writeHead(200, { "Content-Type": "application/xml" });
            res.end(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>${xmlKeys}</ListBucketResult>`);
            return;
          }
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "Content-Type": obj.contentType || "application/octet-stream" });
          res.end(obj.data);
          return;
        }
        if (req.method === "PUT") {
          if (req.headers["if-none-match"] === "*" && s3Objects.has(key)) {
            res.writeHead(412).end();
            return;
          }
          const chunks: Buffer[] = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            s3Objects.set(key, {
              data: Buffer.concat(chunks),
              contentType: typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined,
            });
            res.writeHead(200).end();
          });
          return;
        }
        if (req.method === "DELETE") {
          s3Objects.delete(key);
          res.writeHead(204).end();
          return;
        }
        res.writeHead(405).end();
      });

      // Mock AWS Metadata / ECS / STS server for IMDSv2, ECS, and IRSA tests
      const mockAwsMeta = http.createServer((req, res) => {
        const url = new URL(req.url || "/", `http://${req.headers.host}`);
        if (req.method === "PUT" && url.pathname === "/latest/api/token") {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("imds-v2-session-token");
          return;
        }
        if (req.method === "GET" && url.pathname === "/latest/meta-data/iam/security-credentials/") {
          assert.equal(req.headers["x-aws-ec2-metadata-token"], "imds-v2-session-token");
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("modelscript-ec2-role");
          return;
        }
        if (
          req.method === "GET" &&
          url.pathname === "/latest/meta-data/iam/security-credentials/modelscript-ec2-role"
        ) {
          assert.equal(req.headers["x-aws-ec2-metadata-token"], "imds-v2-session-token");
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              AccessKeyId: "ASIA_IMDS_KEY",
              SecretAccessKey: "IMDS_SECRET_KEY",
              Token: "IMDS_SESSION_TOKEN",
              Expiration: new Date(Date.now() + 3600_000).toISOString(),
            }),
          );
          return;
        }
        if (req.method === "GET" && url.pathname === "/ecs-creds") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              AccessKeyId: "ASIA_ECS_KEY",
              SecretAccessKey: "ECS_SECRET_KEY",
              Token: "ECS_SESSION_TOKEN",
              Expiration: new Date(Date.now() + 3600_000).toISOString(),
            }),
          );
          return;
        }
        if (req.method === "POST" && url.pathname === "/") {
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(`<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>
          <AccessKeyId>ASIA_IRSA_KEY</AccessKeyId>
          <SecretAccessKey>IRSA_SECRET_KEY</SecretAccessKey>
          <SessionToken>IRSA_SESSION_TOKEN</SessionToken>
          <Expiration>${new Date(Date.now() + 3600_000).toISOString()}</Expiration>
        </Credentials></AssumeRoleWithWebIdentityResult></AssumeRoleWithWebIdentityResponse>`);
          return;
        }
        res.writeHead(404).end();
      });

      await new Promise<void>((resolve) => mockS3.listen(0, "127.0.0.1", resolve));
      await new Promise<void>((resolve) => mockAwsMeta.listen(0, "127.0.0.1", resolve));
      const s3Port = (mockS3.address() as { port: number }).port;
      const metaPort = (mockAwsMeta.address() as { port: number }).port;
      const s3Endpoint = `http://127.0.0.1:${s3Port}`;
      const metaEndpoint = `http://127.0.0.1:${metaPort}`;

      const s3CacheDir = path.join(tmpDir, "s3-e2e-cache");
      const s3DbDir = path.join(tmpDir, "s3-e2e-db");
      fs.mkdirSync(s3CacheDir, { recursive: true });
      fs.mkdirSync(s3DbDir, { recursive: true });

      const origEnv: Record<string, string | undefined> = {
        NODE_ENV: process.env["NODE_ENV"],
        STORAGE_CACHE_MAX_BYTES: process.env["STORAGE_CACHE_MAX_BYTES"],
        AWS_CONTAINER_CREDENTIALS_FULL_URI: process.env["AWS_CONTAINER_CREDENTIALS_FULL_URI"],
        AWS_WEB_IDENTITY_TOKEN_FILE: process.env["AWS_WEB_IDENTITY_TOKEN_FILE"],
        AWS_ROLE_ARN: process.env["AWS_ROLE_ARN"],
        AWS_STS_ENDPOINT: process.env["AWS_STS_ENDPOINT"],
        AWS_EC2_METADATA_SERVICE_ENDPOINT: process.env["AWS_EC2_METADATA_SERVICE_ENDPOINT"],
        AWS_ACCESS_KEY_ID: process.env["AWS_ACCESS_KEY_ID"],
        AWS_SECRET_ACCESS_KEY: process.env["AWS_SECRET_ACCESS_KEY"],
      };

      const s3Db = new LibraryDatabase(s3DbDir);
      const s3Driver = new S3StorageDriver({
        bucket: "e2e-bucket",
        endpoint: s3Endpoint,
        accessKeyId: "E2E_AK",
        secretAccessKey: "E2E_SK",
        forcePathStyle: true,
      });
      const s3Storage = new LibraryStorage(s3Driver, s3CacheDir);
      const s3App = createApp({ database: s3Db, storage: s3Storage });

      try {
        const s3User = s3Db.createUser("s3pub", "s3pub@example.com", "hash", { emailVerified: true });
        const s3UserToken = jwt.sign({ id: s3User.id, username: s3User.username }, JWT_SECRET);
        s3Db.createOrganization({ name: "S3Org", slug: "s3org", createdBy: s3User.id });

        const pkgName = "@s3org/e2e-model";
        const version = "1.0.0";
        const zipBuf = await createPackageZip(pkgName, version);

        // 1. Publish via HTTP POST to S3-backed app
        const pubRes = await request(s3App)
          .post(`/api/v1/libraries/${pkgName}/${version}`)
          .set("Authorization", `Bearer ${s3UserToken}`)
          .attach("file", zipBuf, "pkg.zip");
        assert.equal(pubRes.status, 201);

        // 2. Wipe local cache completely
        fs.rmSync(s3CacheDir, { recursive: true, force: true });
        fs.mkdirSync(s3CacheDir, { recursive: true });
        assert.equal(s3Storage.exists(pkgName, version), false);

        // 3. Download via HTTP GET -> falls back to S3 and re-populates cache
        const dlRes = await request(s3App)
          .get(`/api/v1/libraries/${pkgName}/${version}/download`)
          .buffer(true)
          .parse((res, cb) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () => cb(null, Buffer.concat(chunks)));
          });
        assert.equal(dlRes.status, 200);
        assert.equal(Buffer.compare(dlRes.body as Buffer, zipBuf), 0);

        // 4. Wipe local cache again and test async extractLibrary() from S3
        fs.rmSync(s3CacheDir, { recursive: true, force: true });
        fs.mkdirSync(s3CacheDir, { recursive: true });
        const extractedDir = await s3Storage.extractLibrary(pkgName, version);
        assert.ok(fs.existsSync(path.join(extractedDir, "package.mo")));

        // 5. Bounded local cache eviction in S3 mode
        const zip2 = await createPackageZip("@s3org/evict-new", "1.0.0");
        const oldZipPath = path.join(s3CacheDir, "@s3org__e2e-model", "1.0.0.zip");
        const oldTime = new Date(Date.now() - 60_000);
        fs.utimesSync(oldZipPath, oldTime, oldTime);
        process.env["STORAGE_CACHE_MAX_BYTES"] = String(zip2.length + 10);
        await s3Storage.store("@s3org/evict-new", "1.0.0", zip2);
        assert.equal(
          fs.existsSync(oldZipPath),
          false,
          "Oldest cached .zip should be evicted when cache limit exceeded",
        );
        assert.equal(await s3Storage.existsAsync(pkgName, version), true, "Evicted package must still exist in S3");

        // 6. Dynamic credential resolution (ECS, IRSA, IMDSv2) in production mode
        delete process.env["AWS_ACCESS_KEY_ID"];
        delete process.env["AWS_SECRET_ACCESS_KEY"];
        process.env["NODE_ENV"] = "production";

        // 6a. ECS
        process.env["AWS_CONTAINER_CREDENTIALS_FULL_URI"] = `${metaEndpoint}/ecs-creds`;
        const ecsDriver = new S3StorageDriver({ bucket: "e2e-bucket", endpoint: s3Endpoint, forcePathStyle: true });
        await ecsDriver.write("cred-check/ecs.txt", Buffer.from("ok"));
        assert.ok(observedAuthHeaders.some((h) => h.includes("Credential=ASIA_ECS_KEY/")));
        assert.ok(observedTokens.includes("ECS_SESSION_TOKEN"));
        delete process.env["AWS_CONTAINER_CREDENTIALS_FULL_URI"];

        // 6b. IRSA
        const webTokenPath = path.join(tmpDir, "web-identity-token");
        fs.writeFileSync(webTokenPath, "oidc-jwt-token", "utf-8");
        process.env["AWS_WEB_IDENTITY_TOKEN_FILE"] = webTokenPath;
        process.env["AWS_ROLE_ARN"] = "arn:aws:iam::123456789012:role/ModelScriptS3";
        process.env["AWS_STS_ENDPOINT"] = metaEndpoint;
        const irsaDriver = new S3StorageDriver({ bucket: "e2e-bucket", endpoint: s3Endpoint, forcePathStyle: true });
        await irsaDriver.write("cred-check/irsa.txt", Buffer.from("ok"));
        assert.ok(observedAuthHeaders.some((h) => h.includes("Credential=ASIA_IRSA_KEY/")));
        assert.ok(observedTokens.includes("IRSA_SESSION_TOKEN"));
        delete process.env["AWS_WEB_IDENTITY_TOKEN_FILE"];
        delete process.env["AWS_ROLE_ARN"];
        delete process.env["AWS_STS_ENDPOINT"];

        // 6c. EC2 IMDSv2
        process.env["AWS_EC2_METADATA_SERVICE_ENDPOINT"] = metaEndpoint;
        const imdsDriver = new S3StorageDriver({ bucket: "e2e-bucket", endpoint: s3Endpoint, forcePathStyle: true });
        await imdsDriver.write("cred-check/imds.txt", Buffer.from("ok"));
        assert.ok(observedAuthHeaders.some((h) => h.includes("Credential=ASIA_IMDS_KEY/")));
        assert.ok(observedTokens.includes("IMDS_SESSION_TOKEN"));
      } finally {
        s3App.locals["jobQueue"]?.clear();
        s3Db.db.close();
        for (const [k, v] of Object.entries(origEnv)) {
          if (v === undefined) Reflect.deleteProperty(process.env, k);
          else process.env[k] = v;
        }
        mockS3.closeAllConnections?.();
        mockS3.close();
        mockAwsMeta.closeAllConnections?.();
        mockAwsMeta.close();
      }
    },
  );
});
