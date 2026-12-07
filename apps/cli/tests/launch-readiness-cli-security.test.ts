// SPDX-License-Identifier: AGPL-3.0-or-later

import AdmZip from "adm-zip";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import { computePublicKeyFingerprint, Install } from "../src/commands/install.js";
import { Login } from "../src/commands/login.js";
import { isCliError } from "../src/util/cli-error.js";
import { computeBufferIntegrity, readLockfile, writeLockfile, type ModelScriptLockfile } from "../src/util/lockfile.js";
import { generateEd25519KeyPair, signPackageContentHash } from "../src/util/signing.js";
import { GlobalPackageStore } from "../src/util/store.js";

describe("Track D Launch Readiness: CLI Security & OOM Hardening", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-launch-sec-"));
  const store = new GlobalPackageStore(path.join(tmpDir, "store"));

  test.after(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  test("extractToStore rejects archive entry whose header.size exceeds 512 MB before decompression", () => {
    const zip = new AdmZip();
    const content = Buffer.from("small payload", "utf-8");
    zip.addFile("oversized.bin", content);
    const buf = zip.toBuffer();

    // Patch the uncompressed size (uint32 LE = content.length) in LFH & CDH to 600 MB
    const actualLenBuf = Buffer.alloc(4);
    actualLenBuf.writeUInt32LE(content.length, 0);
    const inflatedSizeBuf = Buffer.alloc(4);
    inflatedSizeBuf.writeUInt32LE(600 * 1024 * 1024, 0);

    // Note: in a tiny STORE zip, compressedSize == content.length too; we only want to verify
    // header.size > 512 MB triggers before entry.getData() allocates memory!
    for (let i = 0; i <= buf.length - 4; i++) {
      if (
        buf[i] === actualLenBuf[0] &&
        buf[i + 1] === actualLenBuf[1] &&
        buf[i + 2] === actualLenBuf[2] &&
        buf[i + 3] === actualLenBuf[3]
      ) {
        inflatedSizeBuf.copy(buf, i);
      }
    }

    assert.throws(
      () => store.extractToStore("@org/bomb", "1.0.0", "sha256:deadbeef", buf),
      /exceeds maximum uncompressed size/i,
    );
  });

  test("msx login rejects non-loopback http:// registry URL unless MODELSCRIPT_ALLOW_INSECURE_HTTP=1", async () => {
    const prevAllow = process.env["MODELSCRIPT_ALLOW_INSECURE_HTTP"];
    delete process.env["MODELSCRIPT_ALLOW_INSECURE_HTTP"];
    try {
      await assert.rejects(async () => {
        await (Login.handler as (args: Record<string, unknown>) => Promise<void>)({
          registry: "http://evil-registry.example.com",
          token: "tok",
        });
      }, /insecure non-loopback http/i);
    } finally {
      if (prevAllow !== undefined) process.env["MODELSCRIPT_ALLOW_INSECURE_HTTP"] = prevAllow;
      else delete process.env["MODELSCRIPT_ALLOW_INSECURE_HTTP"];
    }
  });

  test("writeLockfile deterministically sorts packages, dependencies, peerDependencies, domains, and files", () => {
    const dirA = path.join(tmpDir, "lock-order-a");
    const dirB = path.join(tmpDir, "lock-order-b");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const lockA: ModelScriptLockfile = {
      lockfileVersion: 2,
      packages: {
        ZetaPkg: {
          version: "1.0.0",
          resolved: "https://example.com/zeta.zip",
          integrity: "sha256:aaaa",
          dependencies: { ZetaDep: "^2.0.0", AlphaDep: "^1.0.0" },
          peerDependencies: { PeerZ: "^1.0.0", PeerA: "^1.0.0" },
          domains: {
            sysml2: { files: ["z.sysml", "a.sysml"] },
            cad: { files: ["b.step", "a.step"] },
          },
        },
        AlphaPkg: {
          version: "1.0.0",
          resolved: "https://example.com/alpha.zip",
          integrity: "sha256:bbbb",
        },
      },
    };

    const lockB: ModelScriptLockfile = {
      lockfileVersion: 2,
      packages: {
        AlphaPkg: {
          version: "1.0.0",
          resolved: "https://example.com/alpha.zip",
          integrity: "sha256:bbbb",
        },
        ZetaPkg: {
          version: "1.0.0",
          resolved: "https://example.com/zeta.zip",
          integrity: "sha256:aaaa",
          dependencies: { AlphaDep: "^1.0.0", ZetaDep: "^2.0.0" },
          peerDependencies: { PeerA: "^1.0.0", PeerZ: "^1.0.0" },
          domains: {
            cad: { files: ["a.step", "b.step"] },
            sysml2: { files: ["a.sysml", "z.sysml"] },
          },
        },
      },
    };

    writeLockfile(dirA, lockA);
    writeLockfile(dirB, lockB);

    const rawA = fs.readFileSync(path.join(dirA, "modelscript.lock"), "utf-8");
    const rawB = fs.readFileSync(path.join(dirB, "modelscript.lock"), "utf-8");
    assert.equal(rawA, rawB);
  });

  test("--require-signature, TOFU key pinning, --allow-key-rotation, and binary index SHA-256 verification", async () => {
    const kp1 = generateEd25519KeyPair("publisher-v1@modelscript");
    const kp2 = generateEd25519KeyPair("publisher-v2@modelscript");

    const makeZip = (ver: string) => {
      const z = new AdmZip();
      z.addFile("package.mo", Buffer.from(`package PinnedPkg\n  annotation(version="${ver}");\nend PinnedPkg;\n`));
      return z.toBuffer();
    };

    const zipV1 = makeZip("1.0.0");
    const zipV2 = makeZip("2.0.0");
    const hashV1 = computeBufferIntegrity(zipV1);
    const hashV2 = computeBufferIntegrity(zipV2);
    const sigV1 = signPackageContentHash(hashV1, kp1.privateKeyPem).signature;
    const sigV2WithKey2 = signPackageContentHash(hashV2, kp2.privateKeyPem).signature;

    const unsignedZip = makeZip("1.0.0");
    const unsignedHash = computeBufferIntegrity(unsignedZip);

    const validMsidx = Buffer.from("MSIDX_VALID_BINARY_PAYLOAD");
    const validMsidxHash = computeBufferIntegrity(validMsidx);
    const tamperedMsidxHash = `sha256:${crypto.createHash("sha256").update("wrong").digest("hex")}`;

    let indexMode: "valid" | "tampered" | "unsigned" = "valid";

    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);

      if (pathname === "/api/v1/packages/UnsignedPkg") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "UnsignedPkg", versions: ["1.0.0"] }));
        return;
      }
      if (pathname === "/api/v1/packages/UnsignedPkg/1.0.0/download") {
        res.writeHead(200, { "Content-Type": "application/zip", "x-content-sha256": unsignedHash });
        res.end(unsignedZip);
        return;
      }
      if (pathname === "/api/v1/packages/UnsignedPkg/1.0.0/index.msidx") {
        if (indexMode === "tampered") {
          res.writeHead(200, { "Content-Type": "application/octet-stream", "x-content-sha256": tamperedMsidxHash });
          res.end(validMsidx);
          return;
        }
        if (indexMode === "unsigned") {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(validMsidx);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream", "x-content-sha256": validMsidxHash });
        res.end(validMsidx);
        return;
      }

      if (pathname === "/api/v1/packages/PinnedPkg") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "PinnedPkg", versions: ["2.0.0", "1.0.0"] }));
        return;
      }
      if (pathname === "/api/v1/packages/PinnedPkg/1.0.0/download") {
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "x-content-sha256": hashV1,
          "x-package-signature": sigV1,
          "x-package-public-key": kp1.publicKeyOpenSsh,
        });
        res.end(zipV1);
        return;
      }
      if (pathname === "/api/v1/packages/PinnedPkg/2.0.0/download") {
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "x-content-sha256": hashV2,
          "x-package-signature": sigV2WithKey2,
          "x-package-public-key": kp2.publicKeyOpenSsh,
        });
        res.end(zipV2);
        return;
      }

      res.writeHead(404);
      res.end("Not Found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const serverUrl = `http://127.0.0.1:${port}`;

    const origCwd = process.cwd();
    const origUrl = process.env["MODELSCRIPT_API_URL"];
    const origStore = process.env["MODELSCRIPT_STORE_DIR"];
    const origReqSig = process.env["MODELSCRIPT_REQUIRE_SIGNATURE"];
    const origExit = process.exit;
    const origErr = console.error;
    const errors: string[] = [];

    const runInstallExpectExit = async (args: Record<string, unknown>, messagePattern?: RegExp) => {
      let exitCode: number | undefined;
      (process as unknown as { exit: (code?: number) => never }).exit = ((code?: number) => {
        exitCode = code ?? 0;
        throw new Error(`EXIT_${exitCode}`);
      }) as (code?: number) => never;
      try {
        let capturedErr: unknown;
        await assert.rejects(
          async () => {
            await (Install.handler as (a: Record<string, unknown>) => Promise<void>)(args);
          },
          (err: unknown) => {
            capturedErr = err;
            if (isCliError(err)) {
              return err.exitCode === 1;
            }
            return err instanceof Error && /EXIT_1/.test(err.message);
          },
        );
        if (isCliError(capturedErr)) {
          assert.equal(capturedErr.exitCode, 1);
          if (messagePattern) {
            assert.match(capturedErr.message, messagePattern);
          }
        } else {
          assert.equal(exitCode, 1);
          if (messagePattern) {
            assert.ok(
              errors.some((e) => messagePattern.test(e)),
              `Expected error matching ${messagePattern}, got: ${errors.join("\n")}`,
            );
          }
        }
      } finally {
        process.exit = origExit;
      }
    };

    try {
      process.env["MODELSCRIPT_API_URL"] = serverUrl;
      console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));

      // 1. --require-signature and MODELSCRIPT_REQUIRE_SIGNATURE=1 reject unsigned package
      const ws1 = path.join(tmpDir, "ws-req-sig");
      const store1 = path.join(tmpDir, "store-req-sig");
      fs.mkdirSync(ws1, { recursive: true });
      fs.writeFileSync(path.join(ws1, "modelscript.yaml"), 'name: req-sig\nversion: "0.1.0"\ndependencies: {}\n');
      process.env["MODELSCRIPT_STORE_DIR"] = store1;
      process.chdir(ws1);

      await runInstallExpectExit(
        { package: "UnsignedPkg@1.0.0", save: false, requireSignature: true },
        /X-Package-Signature/,
      );

      errors.length = 0;
      process.env["MODELSCRIPT_REQUIRE_SIGNATURE"] = "1";
      await runInstallExpectExit({ package: "UnsignedPkg@1.0.0", save: false }, /X-Package-Signature/);
      delete process.env["MODELSCRIPT_REQUIRE_SIGNATURE"];

      // 2. TOFU key pinning records publicKeyFingerprint and rejects unapproved rotation
      const ws2 = path.join(tmpDir, "ws-tofu");
      const store2 = path.join(tmpDir, "store-tofu");
      fs.mkdirSync(ws2, { recursive: true });
      fs.writeFileSync(path.join(ws2, "modelscript.yaml"), 'name: tofu-ws\nversion: "0.1.0"\ndependencies: {}\n');
      process.env["MODELSCRIPT_STORE_DIR"] = store2;
      process.chdir(ws2);

      await (Install.handler as (a: Record<string, unknown>) => Promise<void>)({
        package: "PinnedPkg@1.0.0",
        save: true,
      });
      const lockAfterV1 = readLockfile(ws2);
      assert.equal(
        lockAfterV1?.packages["PinnedPkg"]?.publicKeyFingerprint,
        computePublicKeyFingerprint(kp1.publicKeyOpenSsh),
      );

      errors.length = 0;
      await runInstallExpectExit({ package: "PinnedPkg@2.0.0", save: true }, /key rotation/i);

      // Explicit --allow-key-rotation succeeds and updates pinned fingerprint
      await (Install.handler as (a: Record<string, unknown>) => Promise<void>)({
        package: "PinnedPkg@2.0.0",
        save: true,
        allowKeyRotation: true,
      });
      const lockAfterV2 = readLockfile(ws2);
      assert.equal(
        lockAfterV2?.packages["PinnedPkg"]?.publicKeyFingerprint,
        computePublicKeyFingerprint(kp2.publicKeyOpenSsh),
      );

      // 3. Binary index SHA-256 mismatch fails install; --frozen-lockfile skips global CAS write for unverified index
      const ws3 = path.join(tmpDir, "ws-idx-tamper");
      const store3 = path.join(tmpDir, "store-idx-tamper");
      fs.mkdirSync(ws3, { recursive: true });
      fs.writeFileSync(path.join(ws3, "modelscript.yaml"), 'name: idx-ws\nversion: "0.1.0"\ndependencies: {}\n');
      process.env["MODELSCRIPT_STORE_DIR"] = store3;
      process.chdir(ws3);

      indexMode = "tampered";
      errors.length = 0;
      await runInstallExpectExit({ package: "UnsignedPkg@1.0.0", save: false }, /integrity mismatch.*index\.msidx/i);

      // --frozen-lockfile with unverified index (no X-Content-SHA256 & no indexIntegrity) skips global CAS write
      const ws4 = path.join(tmpDir, "ws-idx-frozen");
      const store4 = path.join(tmpDir, "store-idx-frozen");
      fs.mkdirSync(ws4, { recursive: true });
      fs.writeFileSync(
        path.join(ws4, "modelscript.yaml"),
        'name: idx-frozen\nversion: "0.1.0"\ndependencies:\n  UnsignedPkg: "1.0.0"\n',
      );
      writeLockfile(ws4, {
        lockfileVersion: 2,
        packages: {
          UnsignedPkg: {
            version: "1.0.0",
            resolved: `${serverUrl}/api/v1/packages/UnsignedPkg/1.0.0/download`,
            integrity: unsignedHash,
          },
        },
      });
      process.env["MODELSCRIPT_STORE_DIR"] = store4;
      process.chdir(ws4);
      indexMode = "unsigned";

      await (Install.handler as (a: Record<string, unknown>) => Promise<void>)({
        frozenLockfile: true,
      });
      const storePkgDir = new GlobalPackageStore(store4).getPackageStorePath("UnsignedPkg", "1.0.0", unsignedHash);
      assert.equal(
        fs.existsSync(path.join(storePkgDir, ".modelscript", "index.msidx")),
        false,
        "Unverified index.msidx must not be written to shared global CAS in --frozen-lockfile mode",
      );
    } finally {
      console.error = origErr;
      process.exit = origExit;
      process.chdir(origCwd);
      if (origUrl === undefined) delete process.env["MODELSCRIPT_API_URL"];
      else process.env["MODELSCRIPT_API_URL"] = origUrl;
      if (origStore === undefined) delete process.env["MODELSCRIPT_STORE_DIR"];
      else process.env["MODELSCRIPT_STORE_DIR"] = origStore;
      if (origReqSig === undefined) delete process.env["MODELSCRIPT_REQUIRE_SIGNATURE"];
      else process.env["MODELSCRIPT_REQUIRE_SIGNATURE"] = origReqSig;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
