// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { buildJobEnv } from "../src/services/workflows/workflow-runner.js";
import { LibraryStorage } from "../src/storage.js";
import {
  getInstanceEd25519PublicJwk,
  mintWorkflowOidcToken,
  signOutboundWebhookEd25519,
  verifyOutboundWebhookEd25519,
  verifySnapshotManifest,
  verifyWorkflowOidcToken,
  type SignedSnapshotManifest,
} from "../src/util/commons-identity.js";

test("Zero-Secrets Open Commons: Integrity & Authentication Crypto, JWKS, Signed Snapshots, OIDC", async (t) => {
  const prevEdition = process.env["MSX_EDITION"];
  const prevMasterKey = process.env["MSX_MASTER_KEY"];
  const prevPublicUrl = process.env["MSX_PUBLIC_URL"];
  const prevHostSecret = process.env["OPENAI_API_KEY"];

  process.env["MSX_EDITION"] = "fe";
  process.env["MSX_MASTER_KEY"] = "commons-test-master-key-32-chars-min!!";
  process.env["MSX_PUBLIC_URL"] = "https://commons.modelscript.test";
  process.env["OPENAI_API_KEY"] = "sk-host-secret-must-never-leak";

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "commons-zero-secrets-"));
  const dbDir = path.join(tmpDir, "db");
  const storageDir = path.join(tmpDir, "storage");
  fs.mkdirSync(dbDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });

  const db = new LibraryDatabase(dbDir);
  const storage = new LibraryStorage(storageDir);
  const app = createApp({ database: db, storage });

  t.after(() => {
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
    if (prevEdition !== undefined) process.env["MSX_EDITION"] = prevEdition;
    else delete process.env["MSX_EDITION"];
    if (prevMasterKey !== undefined) process.env["MSX_MASTER_KEY"] = prevMasterKey;
    else delete process.env["MSX_MASTER_KEY"];
    if (prevPublicUrl !== undefined) process.env["MSX_PUBLIC_URL"] = prevPublicUrl;
    else delete process.env["MSX_PUBLIC_URL"];
    if (prevHostSecret !== undefined) process.env["OPENAI_API_KEY"] = prevHostSecret;
    else delete process.env["OPENAI_API_KEY"];
  });

  await t.test("1. Static crypto policy check: no confidentiality crypto anywhere under apps/api/src", () => {
    const srcRoot = path.resolve(import.meta.dirname, "../src");
    const tsFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          tsFiles.push(full);
        }
      }
    };
    walk(srcRoot);
    assert.ok(tsFiles.length > 50, `Expected >50 TypeScript source files under ${srcRoot}, found ${tsFiles.length}`);

    const forbiddenPattern = /createCipheriv|createDecipheriv|ml-kem|crypto\.encapsulate|crypto\.decapsulate/;
    for (const full of tsFiles) {
      const rel = path.relative(srcRoot, full);
      const contents = fs.readFileSync(full, "utf8");
      assert.equal(
        forbiddenPattern.test(contents),
        false,
        `${rel} must not contain confidentiality cryptography (createCipheriv/createDecipheriv/ml-kem/encapsulate/decapsulate)`,
      );
    }
  });

  await t.test("2. JWKS, PEM public key, and public-db status advertise zero-secrets integrity policy", async () => {
    const jwksRes = await request(app).get("/.well-known/jwks.json").expect(200);
    assert.ok(Array.isArray(jwksRes.body.keys));
    assert.equal(jwksRes.body.keys.length, 1);
    const jwk = jwksRes.body.keys[0];
    assert.equal(jwk.kty, "OKP");
    assert.equal(jwk.crv, "Ed25519");
    assert.equal(jwk.use, "sig");
    assert.equal(jwk.alg, "EdDSA");
    assert.ok(typeof jwk.kid === "string" && jwk.kid.length > 0);
    assert.ok(typeof jwk.x === "string" && jwk.x.length > 0);

    const pemRes = await request(app).get("/api/v1/public-db/public-key.pem").expect(200);
    assert.match(pemRes.text, /-----BEGIN PUBLIC KEY-----/);
    const derivedFromPem = crypto.createPublicKey(pemRes.text).export({ format: "jwk" }) as { x: string };
    assert.equal(derivedFromPem.x, jwk.x);

    const statusRes = await request(app).get("/api/v1/public-db/status").expect(200);
    assert.equal(statusRes.body.secretsPolicy, "none");
    assert.equal(statusRes.body.cryptoPolicy, "integrity-and-authentication-only");
    assert.equal(statusRes.body.jwksUrl, "/.well-known/jwks.json");
    assert.equal(statusRes.body.publicKeyUrl, "/api/v1/public-db/public-key.pem");
  });

  await t.test("3. Signed public DB snapshots emit, serve, verify, and prune .db.gz.sig sidecars", async () => {
    const snap1 = db.createPublicDbSnapshot("s1");
    const gzPath1 = db.resolvePublicDbSnapshotPath(snap1.fileName);
    const sigPath1 = db.resolvePublicDbSnapshotPath(`${snap1.fileName}.sig`);
    assert.ok(gzPath1);
    assert.ok(sigPath1);

    const listRes = await request(app).get("/api/v1/public-db/snapshots").expect(200);
    assert.equal(listRes.body.snapshots.length, 1);
    assert.equal(listRes.body.snapshots[0].sigUrl, `/api/v1/public-db/snapshots/${snap1.fileName}.sig`);

    const sigRes = await request(app).get("/api/v1/public-db/latest.db.gz.sig").expect(200);
    const manifest = sigRes.body as SignedSnapshotManifest;
    assert.equal(manifest.version, 1);
    assert.equal(manifest.alg, "EdDSA");
    assert.equal(manifest.kid, getInstanceEd25519PublicJwk().kid);
    assert.equal(manifest.fileName, snap1.fileName);
    assert.equal(manifest.sha256, snap1.sha256);

    const pemRes = await request(app).get("/api/v1/public-db/public-key.pem").expect(200);
    assert.equal(verifySnapshotManifest(manifest, pemRes.text), true);

    // Tampered sha256 or filename fails verification
    assert.equal(verifySnapshotManifest({ ...manifest, sha256: "0".repeat(64) }, pemRes.text), false);
    assert.equal(verifySnapshotManifest({ ...manifest, fileName: "tampered.db.gz" }, pemRes.text), false);

    // Specific snapshot .sig download works
    const namedSigRes = await request(app).get(`/api/v1/public-db/snapshots/${snap1.fileName}.sig`).expect(200);
    assert.equal(namedSigRes.body.signature, manifest.signature);

    // Creating a second snapshot and pruning keepCount=1 removes the old .sig sidecar too
    await new Promise((resolve) => setTimeout(resolve, 15));
    const snap2 = db.createPublicDbSnapshot("s2");
    assert.notEqual(snap2.fileName, snap1.fileName);
    const pruneRes = db.prunePublicDbSnapshots(1);
    assert.equal(pruneRes.deletedCount, 1);
    assert.equal(fs.existsSync(sigPath1), false, "Pruned snapshot must remove its .sig sidecar");
  });

  await t.test("4. Outbound webhook Ed25519 signing and tamper rejection", () => {
    const body = JSON.stringify({
      event: "simulation.completed",
      model: "Modelica.Electrical.Analog.Examples.ChuaCircuit",
    });
    const headers = signOutboundWebhookEd25519(body, 1_700_000_000);
    assert.equal(headers["X-ModelScript-Key-Id"], getInstanceEd25519PublicJwk().kid);
    assert.equal(
      verifyOutboundWebhookEd25519(
        body,
        headers["X-ModelScript-Signature-Ed25519"],
        headers["X-ModelScript-Signature-Timestamp"],
      ),
      true,
    );
    assert.equal(
      verifyOutboundWebhookEd25519(
        body + " ",
        headers["X-ModelScript-Signature-Ed25519"],
        headers["X-ModelScript-Signature-Timestamp"],
      ),
      false,
    );
    assert.equal(verifyOutboundWebhookEd25519(body, headers["X-ModelScript-Signature-Ed25519"], "1700000001"), false);
  });

  await t.test(
    "5. OIDC workflow workload identity token minting, JWKS verification, and buildJobEnv isolation",
    async () => {
      const jwksRes = await request(app).get("/.well-known/jwks.json").expect(200);
      const jwk = jwksRes.body.keys[0];
      const jwkPem = crypto
        .createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: "jwk" })
        .export({ type: "spki", format: "pem" })
        .toString();

      const env = buildJobEnv(
        {
          repoPath: tmpDir,
          ref: "refs/heads/main",
          commitSha: "a".repeat(40),
          spaceId: "spc_commons_1",
          manifest: {
            name: "Open Thermal Check",
            provider: "github",
            jobs: [],
          },
          oidc: {
            repo: "open-org/thermal-bench",
            audience: "pypi-registry",
            runId: "run_42",
          },
        },
        {
          id: "simulate",
          name: "Simulate",
          steps: [],
        },
      );

      assert.equal(env["OPENAI_API_KEY"], undefined, "Host secrets must never be forwarded into job env");
      assert.equal(env["MODELSCRIPT_JWKS_URL"], "https://commons.modelscript.test/.well-known/jwks.json");
      assert.ok(env["MODELSCRIPT_OIDC_TOKEN"]);

      const verified = verifyWorkflowOidcToken(env["MODELSCRIPT_OIDC_TOKEN"]!, "pypi-registry", jwkPem);
      assert.ok(verified);
      assert.equal(verified.iss, "https://commons.modelscript.test");
      assert.equal(verified.aud, "pypi-registry");
      assert.equal(verified.sub, "repo:open-org/thermal-bench:ref:refs/heads/main");
      assert.equal(verified.repo, "open-org/thermal-bench");
      assert.equal(verified.space, "spc_commons_1");
      assert.equal(verified.commitSha, "a".repeat(40));
      assert.equal(verified.workflow, "Open Thermal Check");
      assert.equal(verified.runId, "run_42");

      // Wrong audience or tampered token fails verification
      assert.equal(verifyWorkflowOidcToken(env["MODELSCRIPT_OIDC_TOKEN"]!, "other-audience", jwkPem), null);
      const parts = env["MODELSCRIPT_OIDC_TOKEN"]!.split(".");
      const tampered = `${parts[0]}.${parts[1]}.AAAA${parts[2]!.slice(4)}`;
      assert.equal(verifyWorkflowOidcToken(tampered, "pypi-registry", jwkPem), null);

      // Expired token fails verification
      const expired = mintWorkflowOidcToken({
        issuer: "https://commons.modelscript.test",
        audience: "pypi-registry",
        subject: "repo:open-org/thermal-bench:ref:main",
        ref: "main",
        ttlSeconds: 30,
      });
      const [eh, ep] = expired.split(".") as [string, string, string];
      const decoded = JSON.parse(Buffer.from(ep, "base64url").toString("utf8")) as Record<string, unknown>;
      decoded["exp"] = Math.floor(Date.now() / 1000) - 120;
      const fakeExpired = `${eh}.${Buffer.from(JSON.stringify(decoded)).toString("base64url")}.sig`;
      assert.equal(verifyWorkflowOidcToken(fakeExpired, "pypi-registry", jwkPem), null);
    },
  );
});
