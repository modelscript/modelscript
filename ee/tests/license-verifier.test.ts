// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import type { Request, Response } from "express";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { verifyAdminOrAuditorUser } from "../src/license/middleware.js";
import {
  ALL_ENTERPRISE_FEATURES,
  generateLicenseKeyPair,
  REVOKED_LICENSE_JTIS,
  signEnterpriseLicense,
  verifyEnterpriseLicense,
} from "../src/license/verifier.js";

describe("Enterprise Ed25519 Offline License Verifier", () => {
  const { publicKeyPem, privateKeyPem } = generateLicenseKeyPair();
  const nowSec = Math.floor(Date.now() / 1000);

  it("signs and verifies a valid Ed25519 license token offline", () => {
    const token = signEnterpriseLicense(
      {
        sub: "acme-aero",
        org: "Acme Aerospace",
        tier: "appliance",
        seats: 25,
        features: ["airgap_compliance", "slurm_hpc"],
        exp: nowSec + 86400,
      },
      privateKeyPem,
    );

    const res = verifyEnterpriseLicense(token, { publicKeyPem, nowSeconds: nowSec });
    assert.equal(res.valid, true);
    assert.equal(res.mode, "licensed");
    assert.equal(res.claims?.sub, "acme-aero");
    assert.equal(res.claims?.seats, 25);
    assert.deepEqual(res.claims?.features, ["airgap_compliance", "slurm_hpc"]);
  });

  it("rejects tokens signed with a different Ed25519 keypair", () => {
    const other = generateLicenseKeyPair();
    const token = signEnterpriseLicense(
      {
        sub: "rogue",
        org: "Rogue Corp",
        tier: "cloud-enterprise",
        seats: 10,
        features: [...ALL_ENTERPRISE_FEATURES],
        exp: nowSec + 3600,
      },
      other.privateKeyPem,
    );

    const res = verifyEnterpriseLicense(token, { publicKeyPem, nowSeconds: nowSec });
    assert.equal(res.valid, false);
    assert.equal(res.mode, "invalid");
  });

  it("rejects tampered payloads", () => {
    const token = signEnterpriseLicense(
      {
        sub: "acme",
        org: "Acme",
        tier: "appliance",
        seats: 5,
        features: ["slurm_hpc"],
        exp: nowSec + 3600,
      },
      privateKeyPem,
    );

    const [, sig] = token.slice("msx_lic_".length).split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        jti: "lic_forged",
        sub: "acme",
        org: "Acme",
        tier: "appliance",
        seats: 0,
        features: [...ALL_ENTERPRISE_FEATURES],
        iat: nowSec,
        exp: nowSec + 9999999,
      }),
    ).toString("base64url");

    const res = verifyEnterpriseLicense(`msx_lic_${forgedPayload}.${sig}`, { publicKeyPem, nowSeconds: nowSec });
    assert.equal(res.valid, false);
    assert.equal(res.mode, "invalid");
  });

  it("rejects expired licenses", () => {
    const token = signEnterpriseLicense(
      {
        sub: "expired-org",
        org: "Expired Org",
        tier: "appliance",
        seats: 5,
        features: ["airgap_compliance"],
        iat: nowSec - 7200,
        exp: nowSec - 60,
      },
      privateKeyPem,
    );

    const res = verifyEnterpriseLicense(token, { publicKeyPem, nowSeconds: nowSec });
    assert.equal(res.valid, false);
    assert.equal(res.mode, "expired");
  });

  it("rejects explicitly revoked license JTIs", () => {
    const revokedJti = Array.from(REVOKED_LICENSE_JTIS)[0];
    assert.ok(revokedJti, "Expected at least one revoked JTI in REVOKED_LICENSE_JTIS");

    const token = signEnterpriseLicense(
      {
        jti: revokedJti,
        sub: "revoked-org",
        org: "Revoked Org",
        tier: "appliance",
        seats: 1,
        features: ["slurm_hpc"],
        exp: nowSec + 86400,
      },
      privateKeyPem,
    );

    const res = verifyEnterpriseLicense(token, { publicKeyPem, nowSeconds: nowSec });
    assert.equal(res.valid, false);
    assert.equal(res.mode, "invalid");
    assert.match(res.reason ?? "", /revoked/i);
  });

  it("rejects malformed tokens missing the msx_lic_ prefix", () => {
    const res = verifyEnterpriseLicense("not-a-license-token", { publicKeyPem });
    assert.equal(res.valid, false);
    assert.equal(res.mode, "invalid");
  });

  it("B-11: verifies against compiled-in PRODUCTION_ENTERPRISE_PUBLIC_KEY_PEM in production when MSX_LICENSE_PUBLIC_KEY is unset", () => {
    const prevNodeEnv = process.env["NODE_ENV"];
    const prevEnforce = process.env["MSX_LICENSE_ENFORCE"];
    const prevPubKey = process.env["MSX_LICENSE_PUBLIC_KEY"];
    process.env["NODE_ENV"] = "production";
    process.env["MSX_LICENSE_ENFORCE"] = "true";
    delete process.env["MSX_LICENSE_PUBLIC_KEY"];

    try {
      const token = signEnterpriseLicense(
        {
          sub: "prod-test-org",
          org: "Prod Test Org",
          tier: "appliance",
          seats: 10,
          features: ["airgap_compliance"],
          exp: nowSec + 3600,
        },
        privateKeyPem,
      );

      // Should attempt Ed25519 signature verification against PRODUCTION_ENTERPRISE_PUBLIC_KEY_PEM
      // rather than failing with "Explicit publicKeyPem or MSX_LICENSE_PUBLIC_KEY is required".
      const prodDefaultRes = verifyEnterpriseLicense(token, { nowSeconds: nowSec });
      assert.equal(prodDefaultRes.valid, false);
      assert.equal(prodDefaultRes.mode, "invalid");
      assert.equal(prodDefaultRes.reason, "Cryptographic Ed25519 signature verification failed.");

      // Explicit publicKeyPem option and MSX_LICENSE_PUBLIC_KEY env var still work in strict production mode.
      const explicitOptionRes = verifyEnterpriseLicense(token, { publicKeyPem, nowSeconds: nowSec });
      assert.equal(explicitOptionRes.valid, true);
      assert.equal(explicitOptionRes.mode, "licensed");

      process.env["MSX_LICENSE_PUBLIC_KEY"] = publicKeyPem;
      const explicitEnvRes = verifyEnterpriseLicense(token, { nowSeconds: nowSec });
      assert.equal(explicitEnvRes.valid, true);
      assert.equal(explicitEnvRes.mode, "licensed");
    } finally {
      if (prevNodeEnv === undefined) delete process.env["NODE_ENV"];
      else process.env["NODE_ENV"] = prevNodeEnv;
      if (prevEnforce === undefined) delete process.env["MSX_LICENSE_ENFORCE"];
      else process.env["MSX_LICENSE_ENFORCE"] = prevEnforce;
      if (prevPubKey === undefined) delete process.env["MSX_LICENSE_PUBLIC_KEY"];
      else process.env["MSX_LICENSE_PUBLIC_KEY"] = prevPubKey;
    }
  });

  it("verifyAdminOrAuditorUser enforces PAT tokenScopes ('*' or 'admin')", () => {
    const makeRes = () => {
      const result = { statusCode: 200, body: null as unknown };
      const res = {
        status(code: number) {
          result.statusCode = code;
          return res;
        },
        json(payload: unknown) {
          result.body = payload;
          return res;
        },
      } as unknown as Response;
      return { res, result };
    };

    const makeReq = (user: Record<string, unknown>, tokenScopes?: string[]) =>
      ({ user, tokenScopes }) as unknown as Request;

    // 1. Admin JWT (no tokenScopes) -> allowed
    const r1 = makeRes();
    assert.equal(verifyAdminOrAuditorUser(makeReq({ id: 1, role: "admin" }), r1.res), true);

    // 2. Admin with limited PAT scopes -> rejected 403
    const r2 = makeRes();
    assert.equal(
      verifyAdminOrAuditorUser(makeReq({ id: 1, role: "admin" }, ["packages:read", "spaces:read"]), r2.res),
      false,
    );
    assert.equal(r2.result.statusCode, 403);

    // 3. Auditor with empty PAT scopes -> rejected 403
    const r3 = makeRes();
    assert.equal(verifyAdminOrAuditorUser(makeReq({ id: 2, accountType: "auditor" }, []), r3.res), false);
    assert.equal(r3.result.statusCode, 403);

    // 4. Admin with 'admin' or '*' PAT scope -> allowed
    const r4 = makeRes();
    assert.equal(verifyAdminOrAuditorUser(makeReq({ id: 1, role: "admin" }, ["admin"]), r4.res), true);
    const r5 = makeRes();
    assert.equal(verifyAdminOrAuditorUser(makeReq({ id: 1, role: "admin" }, ["*"]), r5.res), true);
  });

  it("supports external CRL files (MSX_LICENSE_CRL_PATH / options.crlPath) with mtime reload and options.revokedJtis", () => {
    const prevCrlPath = process.env["MSX_LICENSE_CRL_PATH"];
    delete process.env["MSX_LICENSE_CRL_PATH"];

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ee-crl-test-"));
    const objectCrlPath = path.join(tmpDir, "crl-object.json");
    const arrayCrlPath = path.join(tmpDir, "crl-array.json");

    try {
      const tokenA = signEnterpriseLicense(
        {
          jti: "lic_ext_revoked_a",
          sub: "acme-a",
          org: "Acme A",
          tier: "appliance",
          seats: 5,
          features: ["airgap_compliance"],
          exp: nowSec + 86400,
        },
        privateKeyPem,
      );
      const tokenB = signEnterpriseLicense(
        {
          jti: "lic_ext_revoked_b",
          sub: "acme-b",
          org: "Acme B",
          tier: "appliance",
          seats: 5,
          features: ["airgap_compliance"],
          exp: nowSec + 86400,
        },
        privateKeyPem,
      );

      // 1. options.revokedJtis (array and Set)
      assert.equal(verifyEnterpriseLicense(tokenA, { publicKeyPem, nowSeconds: nowSec }).valid, true);
      const optArrayRevoked = verifyEnterpriseLicense(tokenA, {
        publicKeyPem,
        nowSeconds: nowSec,
        revokedJtis: ["lic_ext_revoked_a"],
      });
      assert.equal(optArrayRevoked.valid, false);
      assert.equal(optArrayRevoked.mode, "invalid");
      assert.match(optArrayRevoked.reason ?? "", /revoked/i);

      const optSetRevoked = verifyEnterpriseLicense(tokenB, {
        publicKeyPem,
        nowSeconds: nowSec,
        revokedJtis: new Set(["lic_ext_revoked_b"]),
      });
      assert.equal(optSetRevoked.valid, false);
      assert.match(optSetRevoked.reason ?? "", /revoked/i);

      // 2. options.crlPath with { "revokedJtis": [...] } format
      fs.writeFileSync(objectCrlPath, JSON.stringify({ revokedJtis: ["lic_ext_revoked_a"] }), "utf-8");
      const crlObjResA = verifyEnterpriseLicense(tokenA, {
        publicKeyPem,
        nowSeconds: nowSec,
        crlPath: objectCrlPath,
      });
      assert.equal(crlObjResA.valid, false);
      assert.match(crlObjResA.reason ?? "", /lic_ext_revoked_a.*revoked/i);

      const crlObjResB = verifyEnterpriseLicense(tokenB, {
        publicKeyPem,
        nowSeconds: nowSec,
        crlPath: objectCrlPath,
      });
      assert.equal(crlObjResB.valid, true);

      // 3. MSX_LICENSE_CRL_PATH with plain string array format and mtime-invalidated reload
      fs.writeFileSync(arrayCrlPath, JSON.stringify([]), "utf-8");
      process.env["MSX_LICENSE_CRL_PATH"] = arrayCrlPath;
      assert.equal(verifyEnterpriseLicense(tokenB, { publicKeyPem, nowSeconds: nowSec }).valid, true);

      // Ops updates CRL file on disk -> mtime/size changes -> next verification rejects tokenB
      fs.writeFileSync(arrayCrlPath, JSON.stringify(["lic_ext_revoked_b"]), "utf-8");
      const futureMtime = new Date(Date.now() + 2000);
      fs.utimesSync(arrayCrlPath, futureMtime, futureMtime);

      const afterUpdateRes = verifyEnterpriseLicense(tokenB, { publicKeyPem, nowSeconds: nowSec });
      assert.equal(afterUpdateRes.valid, false);
      assert.equal(afterUpdateRes.mode, "invalid");
      assert.match(afterUpdateRes.reason ?? "", /lic_ext_revoked_b.*revoked/i);

      // 4. Missing or malformed CRL fails closed
      const missingRes = verifyEnterpriseLicense(tokenA, {
        publicKeyPem,
        nowSeconds: nowSec,
        crlPath: path.join(tmpDir, "does-not-exist.json"),
      });
      assert.equal(missingRes.valid, false);
      assert.equal(missingRes.mode, "invalid");
    } finally {
      if (prevCrlPath === undefined) delete process.env["MSX_LICENSE_CRL_PATH"];
      else process.env["MSX_LICENSE_CRL_PATH"] = prevCrlPath;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
