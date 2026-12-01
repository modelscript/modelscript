// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import yargs from "yargs";
import { createApp } from "../../api/src/app.js";
import { LibraryDatabase } from "../../api/src/database.js";
import { JobQueue } from "../../api/src/jobs.js";
import { LibraryStorage } from "../../api/src/storage.js";
import { Archive } from "../src/commands/archive.js";
import { BillingCommand } from "../src/commands/billing.js";
import { CaeCommand } from "../src/commands/cae.js";
import { Cloud } from "../src/commands/cloud.js";
import { Cosim, optimizeCosim } from "../src/commands/cosim.js";
import { Db } from "../src/commands/db.js";
import { Deprecate } from "../src/commands/deprecate.js";
import { HubAccounts, HubStatus, runHubAccounts } from "../src/commands/hub.js";
import { KeysCommand } from "../src/commands/keys.js";
import { Login } from "../src/commands/login.js";
import { Logout } from "../src/commands/logout.js";
import { Mirror } from "../src/commands/mirror.js";
import { MemoryCommand, ModelCommand, RunsCommand } from "../src/commands/ml-training.js";
import { OrgCommand } from "../src/commands/org.js";
import { PkgAdminCommand } from "../src/commands/pkg-admin.js";
import { Publish } from "../src/commands/publish.js";
import { RefCommand } from "../src/commands/ref.js";
import { RepoCommand } from "../src/commands/repo.js";
import { RlhfCommand } from "../src/commands/rlhf.js";
import { RlvrHubCommand } from "../src/commands/rlvr-hub.js";
import { Search } from "../src/commands/search.js";
import { simulateCloud } from "../src/commands/simulate-cloud.js";
import { SocialCommand } from "../src/commands/social.js";
import { SpaceCommand } from "../src/commands/space.js";
import { SshKeyCommand } from "../src/commands/ssh-key.js";
import { Token } from "../src/commands/token.js";
import { TwinCommand } from "../src/commands/twin.js";
import { Unpublish } from "../src/commands/unpublish.js";
import { Vendor } from "../src/commands/vendor.js";
import { WhoAmI } from "../src/commands/whoami.js";
import { Yank } from "../src/commands/yank.js";
import { ApiError } from "../src/util/api-client.js";
import { clearToken, getApiUrl, getToken, saveApiUrl } from "../src/util/auth.js";

process.env["NODE_ENV"] = "test";

class ProcessExitError extends Error {
  public readonly code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

describe("CLI-to-API End-to-End Integration (@modelscript/cli <-> @modelscript/api)", () => {
  let tmpRoot: string;
  let server: http.Server;
  let serverUrl: string;
  let db: LibraryDatabase;
  let storage: LibraryStorage;
  let jobQueue: JobQueue;

  const aliceEmail = "alice-e2e@acme.corp";
  const alicePassword = "AlicePassword123!";
  const adminEmail = "admin-e2e@acme.corp";
  const adminPassword = "AdminPassword123!";
  let aliceId = 0;
  let adminToken = "";

  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    "MODELSCRIPT_RC_PATH",
    "MODELSCRIPT_API_URL",
    "MODELSCRIPT_API_TOKEN",
    "MODELSCRIPT_AUTH_TOKEN",
    "MODELSCRIPT_TOKEN",
    "MODELSCRIPT_SUDO_TOKEN",
    "MODELSCRIPT_SUDO_PASSWORD",
    "MSX_TOKEN",
    "MSX_HUB_URL",
    "REQUIRE_ADMIN_SUDO",
    "FEATURE_FLAGS_ENABLE_ALL",
  ];

  let origLog: typeof console.log;
  let origError: typeof console.error;
  let origWarn: typeof console.warn;
  let origWrite: typeof process.stdout.write;

  function captureOutput(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
    const out: string[] = [];
    const err: string[] = [];
    console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
    console.warn = (...a: unknown[]) => err.push(a.map(String).join(" "));
    return fn()
      .finally(() => {
        console.log = origLog;
        console.error = origError;
        console.warn = origWarn;
      })
      .then(() => ({ stdout: out.join("\n"), stderr: err.join("\n") }));
  }

  async function expectProcessExit(fn: () => Promise<void>): Promise<number> {
    const origExit = process.exit;
    process.exit = ((code?: number) => {
      throw new ProcessExitError(code ?? 0);
    }) as typeof process.exit;
    try {
      await fn();
      assert.fail("Expected command to call process.exit()");
    } catch (err: unknown) {
      if (err instanceof ProcessExitError) {
        return err.code;
      }
      throw err;
    } finally {
      process.exit = origExit;
    }
  }

  before(async () => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      Reflect.deleteProperty(process.env, k);
    }

    process.env["FEATURE_FLAGS_ENABLE_ALL"] = "true";

    origLog = console.log;
    origError = console.error;
    origWarn = console.warn;
    origWrite = process.stdout.write;

    tmpRoot = fs.mkdtempSync(path.join(import.meta.dirname, "scratch-cli-api-e2e-"));
    process.env["MODELSCRIPT_RC_PATH"] = path.join(tmpRoot, ".modelscriptrc");
    const dbDir = path.join(tmpRoot, "db");
    const storageDir = path.join(tmpRoot, "storage");
    fs.mkdirSync(dbDir, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });

    db = new LibraryDatabase(dbDir);
    storage = new LibraryStorage(storageDir);
    jobQueue = new JobQueue();

    const app = createApp({ database: db, storage, jobQueue });
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        serverUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    process.env["MODELSCRIPT_API_URL"] = serverUrl;

    const apiRequire = createRequire(new URL("../../api/package.json", import.meta.url));
    const bcrypt = apiRequire("bcryptjs") as { hashSync(pw: string, rounds: number): string };

    const alice = db.createUser("alice_e2e", aliceEmail, bcrypt.hashSync(alicePassword, 10), {
      emailVerified: true,
    });
    aliceId = alice.id;

    const admin = db.createUser("admin_e2e", adminEmail, bcrypt.hashSync(adminPassword, 10), {
      emailVerified: true,
    });
    db.setUserAccountType(admin.id, "admin");

    // Log in as admin once via fetch to get an admin bearer token for admin tests
    const loginRes = await fetch(`${serverUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: adminEmail, password: adminPassword }),
    });
    assert.equal(loginRes.status, 200, "Admin login failed");
    const loginJson = (await loginRes.json()) as { token: string };
    adminToken = loginJson.token;
  });

  after(async () => {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;
    process.stdout.write = origWrite;
    process.exitCode = 0;

    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    jobQueue?.clear();
    db?.close();

    for (const k of envKeys) {
      if (savedEnv[k] !== undefined) {
        process.env[k] = savedEnv[k];
      } else {
        Reflect.deleteProperty(process.env, k);
      }
    }

    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("1. Auth & Keys: Login -> WhoAmI -> Token CRUD -> Keys register/list/policy/revoke -> Logout preserves apiUrl", async () => {
    saveApiUrl(serverUrl);
    clearToken();

    await (Login.handler as (a: Record<string, unknown>) => Promise<void>)({
      email: aliceEmail,
      password: alicePassword,
      apiUrl: serverUrl,
    });
    assert.ok(getToken(), "Login must persist session token");

    const whoOut = await captureOutput(async () => {
      await (WhoAmI.handler as (a: Record<string, unknown>) => Promise<void>)({
        apiUrl: serverUrl,
        json: true,
      });
    });
    const whoJson = JSON.parse(whoOut.stdout) as { authenticated: boolean; user: { username: string; email: string } };
    assert.equal(whoJson.authenticated, true);
    assert.equal(whoJson.user.username, "alice_e2e");
    assert.equal(whoJson.user.email, aliceEmail);

    // Token create / list / revoke via Token yargs command
    const tokCreateOut = await captureOutput(async () => {
      await yargs(["token", "create", "ci-e2e-token", "--scope", "packages:publish", "--json"])
        .command(Token)
        .exitProcess(false)
        .parseAsync();
    });
    const createdTok = JSON.parse(tokCreateOut.stdout) as { id: number; token: string; name: string };
    assert.ok(createdTok.token.startsWith("ms_pat_"), "Created PAT must have ms_pat_ prefix");

    const tokListOut = await captureOutput(async () => {
      await yargs(["token", "list", "--json"]).command(Token).exitProcess(false).parseAsync();
    });
    const listedToks = JSON.parse(tokListOut.stdout) as Array<{ id: number; name: string }>;
    assert.ok(listedToks.some((t) => t.id === createdTok.id));

    await captureOutput(async () => {
      await yargs(["token", "revoke", String(createdTok.id), "--json"])
        .command(Token)
        .exitProcess(false)
        .parseAsync();
    });

    // Keys: generate -> register (verifies flat SigningKey response works!) -> list -> policy -> revoke
    const keyPath = path.join(tmpRoot, "id_ed25519_e2e");
    await captureOutput(async () => {
      await yargs(["keys", "generate", keyPath, "--comment", "alice-e2e", "--force"])
        .command(KeysCommand)
        .exitProcess(false)
        .parseAsync();
    });

    const regOut = await captureOutput(async () => {
      await yargs(["keys", "register", `${keyPath}.pub`, "--key", keyPath, "--label", "e2e-key"])
        .command(KeysCommand)
        .exitProcess(false)
        .parseAsync();
    });
    assert.match(regOut.stdout, /Key registered successfully!/);
    assert.match(regOut.stdout, /Fingerprint: SHA256:/);

    const listKeysOut = await captureOutput(async () => {
      await yargs(["keys", "list", "--json"]).command(KeysCommand).exitProcess(false).parseAsync();
    });
    const keysJson = JSON.parse(listKeysOut.stdout) as {
      signing_verified: boolean;
      keys: Array<{ id: number; label: string }>;
    };
    assert.equal(keysJson.signing_verified, true);
    assert.equal(keysJson.keys.length, 1);
    const keyId = keysJson.keys[0]!.id;

    await captureOutput(async () => {
      await yargs(["keys", "policy", "strict"]).command(KeysCommand).exitProcess(false).parseAsync();
      await yargs(["keys", "policy", "optional"]).command(KeysCommand).exitProcess(false).parseAsync();
      await yargs(["keys", "revoke", String(keyId)])
        .command(KeysCommand)
        .exitProcess(false)
        .parseAsync();
    });

    // Logout must clear token while preserving apiUrl in ~/.modelscriptrc
    await (Logout.handler as (a: Record<string, unknown>) => Promise<void>)({ apiUrl: serverUrl });
    assert.equal(getToken(), undefined);
    delete process.env["MODELSCRIPT_API_URL"];
    assert.equal(getApiUrl(), serverUrl, "Logout/clearToken must preserve saved apiUrl");
    process.env["MODELSCRIPT_API_URL"] = serverUrl;
  });

  test("2. Package Lifecycle: Publish -> Search -> Deprecate/Undeprecate -> Yank/Unyank -> Unpublish", async () => {
    await (Login.handler as (a: Record<string, unknown>) => Promise<void>)({
      email: aliceEmail,
      password: alicePassword,
      apiUrl: serverUrl,
    });

    const pkgName = "@alice_e2e/e2e-spring-mass";
    const pkgDir = path.join(tmpRoot, "e2e-pkg");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, "modelscript.yaml"),
      `name: "${pkgName}"\nversion: "1.0.0"\ndescription: "CLI-API E2E test package"\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(pkgDir, "package.mo"),
      `package E2ESpringMass\n  model Mass\n    Real x(start = 1.0);\n  equation\n    der(x) = -x;\n  end Mass;\nend E2ESpringMass;\n`,
      "utf8",
    );

    await (Publish.handler as (a: Record<string, unknown>) => Promise<void>)({
      path: pkgDir,
    });

    const searchOut = await captureOutput(async () => {
      await (Search.handler as (a: Record<string, unknown>) => Promise<void>)({
        query: "e2e-spring-mass",
        limit: 10,
        json: true,
      });
    });
    const searchJson = JSON.parse(searchOut.stdout) as { results: Array<{ name: string }> };
    assert.ok(searchJson.results.some((p) => p.name === pkgName));

    await (Deprecate.handler as (a: Record<string, unknown>) => Promise<void>)({
      package: `${pkgName}@1.0.0`,
      reason: "Use 2.0.0",
      json: true,
    });
    await (Deprecate.handler as (a: Record<string, unknown>) => Promise<void>)({
      package: `${pkgName}@1.0.0`,
      undo: true,
      json: true,
    });

    await (Yank.handler as (a: Record<string, unknown>) => Promise<void>)({
      package: `${pkgName}@1.0.0`,
      reason: "Regression in 1.0.0",
      json: true,
    });
    await (Yank.handler as (a: Record<string, unknown>) => Promise<void>)({
      package: `${pkgName}@1.0.0`,
      undo: true,
      json: true,
    });

    await (Unpublish.handler as (a: Record<string, unknown>) => Promise<void>)({
      name: pkgName,
      version: "1.0.0",
    });

    clearToken();
  });

  test("3. Admin & Sudo Enforcement (REQUIRE_ADMIN_SUDO=true): Db & Hub", async () => {
    process.env["REQUIRE_ADMIN_SUDO"] = "true";
    process.env["MODELSCRIPT_API_TOKEN"] = adminToken;

    try {
      // HubStatus against real server
      const statusOut = await captureOutput(async () => {
        await (HubStatus.handler as (a: Record<string, unknown>) => Promise<void>)({ url: serverUrl });
      });
      assert.ok(statusOut.stdout.includes("Status:"));

      // Unauthenticated runHubAccounts must reject with ApiError (401/403) and NOT print ✅
      delete process.env["MODELSCRIPT_API_TOKEN"];
      clearToken();
      let hubErrOut = "";
      await assert.rejects(
        async () => {
          await captureOutput(async () => {
            try {
              await runHubAccounts({ action: "list", url: serverUrl });
            } catch (err) {
              hubErrOut = err instanceof Error ? err.message : String(err);
              throw err;
            }
          });
        },
        (err: unknown) => err instanceof ApiError && (err.status === 401 || err.status === 403),
      );
      assert.ok(!hubErrOut.includes("✅"));
      process.exitCode = 0;

      // HubAccounts.handler with invalid token sets process.exitCode = 1 cleanly without ✅
      const handlerOut = await captureOutput(async () => {
        await (HubAccounts.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "list",
          url: serverUrl,
          token: "invalid-token",
        });
      });
      assert.ok(!handlerOut.stdout.includes("✅"), "Must not print success checkmark on 401/403");
      assert.equal(process.exitCode, 1);
      process.exitCode = 0;

      // Authenticated admin: HubAccounts modify fails 403 SUDO_REQUIRED without sudo, succeeds with sudoPassword
      await assert.rejects(
        () =>
          runHubAccounts({
            action: "modify",
            username: "alice_e2e",
            status: "active",
            url: serverUrl,
            token: adminToken,
          }),
        (err: unknown) => err instanceof ApiError && err.status === 403 && err.code === "SUDO_REQUIRED",
      );
      process.exitCode = 0;

      const updated = await runHubAccounts({
        action: "modify",
        username: "alice_e2e",
        status: "active",
        url: serverUrl,
        token: adminToken,
        sudoPassword: adminPassword,
      });
      assert.ok(updated);
      assert.equal(db.getUserById(aliceId)?.status, "active");

      // Db status & backup with admin token
      process.env["MODELSCRIPT_API_TOKEN"] = adminToken;
      await (Db.handler as (a: Record<string, unknown>) => Promise<void>)({
        action: "status",
        apiUrl: serverUrl,
      });

      // Db rollback WITHOUT sudo fails (403 SUDO_REQUIRED -> process.exit(1))
      const exitCode = await expectProcessExit(() =>
        (Db.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "rollback",
          skipBackup: true,
          apiUrl: serverUrl,
        }),
      );
      assert.equal(exitCode, 1);

      // Db rollback WITH sudoPassword exchanges sudo token via /api/v1/admin/sudo/verify and reaches API cleanly
      await (Db.handler as (a: Record<string, unknown>) => Promise<void>)({
        action: "rollback",
        skipBackup: true,
        apiUrl: serverUrl,
        sudoPassword: adminPassword,
      });
    } finally {
      delete process.env["REQUIRE_ADMIN_SUDO"];
      delete process.env["MODELSCRIPT_API_TOKEN"];
      process.exitCode = 0;
    }
  });

  test("4. Co-Sim & ML Commands: Cosim status/sessions/fmus/eval + Memory/Model/Runs", async () => {
    process.env["MODELSCRIPT_API_TOKEN"] = adminToken;

    try {
      await captureOutput(async () => {
        await yargs(["cosim", "status", "--api-url", serverUrl]).command(Cosim).exitProcess(false).parseAsync();
        await yargs(["cosim", "sessions", "--api-url", serverUrl]).command(Cosim).exitProcess(false).parseAsync();
        await yargs(["cosim", "fmus", "--api-url", serverUrl]).command(Cosim).exitProcess(false).parseAsync();
      });

      // Create an active co-sim session directly on API and verify `cosim optimize --session` hits API cleanly
      // (without 400 Missing sessionId/fmuId; note empty session returns 422 which falls back to surrogate, so let's verify request shape)
      const createSessRes = await fetch(`${serverUrl}/api/v1/cosim/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ stepSize: 0.01 }),
      });
      if (createSessRes.ok) {
        const sessJson = (await createSessRes.json()) as { sessionId: string };
        await (optimizeCosim.handler as (a: Record<string, unknown>) => Promise<void>)({
          "api-url": serverUrl,
          session: sessJson.sessionId,
          params: "kp:0.1:2.0",
          objective: "y",
          algorithm: "de",
          generations: 2,
          population: 4,
          seed: 1,
        });
      }

      // ML commands: memory stats, model list, runs list
      const memOut = await captureOutput(async () => {
        await (MemoryCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "stats",
          apiUrl: serverUrl,
          topK: 5,
          includeSocial: true,
        });
      });
      assert.ok(memOut.stdout.trim().startsWith("{"));
      assert.equal(process.exitCode ?? 0, 0);

      const modelOut = await captureOutput(async () => {
        await (ModelCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "list",
          apiUrl: serverUrl,
        });
      });
      assert.ok(modelOut.stdout.trim().startsWith("{"));
      assert.equal(process.exitCode ?? 0, 0);

      const runsOut = await captureOutput(async () => {
        await (RunsCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "list",
          apiUrl: serverUrl,
        });
      });
      assert.ok(runsOut.stdout.trim().startsWith("{"));
      assert.equal(process.exitCode ?? 0, 0);
    } finally {
      delete process.env["MODELSCRIPT_API_TOKEN"];
      process.exitCode = 0;
    }
  });

  test("5. Signed Publish under strict policy & Vendor/Mirror round-trip against real API", async () => {
    await (Login.handler as (a: Record<string, unknown>) => Promise<void>)({
      email: aliceEmail,
      password: alicePassword,
      apiUrl: serverUrl,
    });

    const signedKeyPath = path.join(tmpRoot, "id_ed25519_signed_e2e");
    await captureOutput(async () => {
      await yargs(["keys", "generate", signedKeyPath, "--comment", "alice-signed-e2e", "--force"])
        .command(KeysCommand)
        .exitProcess(false)
        .parseAsync();
      await yargs(["keys", "register", `${signedKeyPath}.pub`, "--key", signedKeyPath, "--label", "signed-e2e"])
        .command(KeysCommand)
        .exitProcess(false)
        .parseAsync();
      await yargs(["keys", "policy", "strict"]).command(KeysCommand).exitProcess(false).parseAsync();
    });

    const signedPkgName = "@alice_e2e/e2e-signed-pkg";
    const signedPkgDir = path.join(tmpRoot, "e2e-signed-pkg");
    fs.mkdirSync(signedPkgDir, { recursive: true });
    fs.writeFileSync(
      path.join(signedPkgDir, "modelscript.yaml"),
      `name: "${signedPkgName}"\nversion: "1.0.0"\ndescription: "Signed CLI-API E2E test package"\n`,
      "utf8",
    );
    fs.writeFileSync(
      path.join(signedPkgDir, "package.mo"),
      `package E2ESignedPkg\n  model Damper\n    Real v(start = 1.0);\n  equation\n    der(v) = -2 * v;\n  end Damper;\nend E2ESignedPkg;\n`,
      "utf8",
    );

    // Unsigned publish must fail under strict signing policy
    const unsignedExit = await expectProcessExit(() =>
      captureOutput(async () => {
        await (Publish.handler as (a: Record<string, unknown>) => Promise<void>)({
          path: signedPkgDir,
        });
      }),
    );
    assert.equal(unsignedExit, 1);

    // Signed publish succeeds under strict policy
    await (Publish.handler as (a: Record<string, unknown>) => Promise<void>)({
      path: signedPkgDir,
      sign: true,
      key: signedKeyPath,
    });

    // Vendor into consumer workspace
    const consumerDir = path.join(tmpRoot, "e2e-vendor-consumer");
    fs.mkdirSync(consumerDir, { recursive: true });
    fs.writeFileSync(
      path.join(consumerDir, "modelscript.yaml"),
      `name: "@alice_e2e/consumer"\nversion: "0.1.0"\ndependencies:\n  "${signedPkgName}": "1.0.0"\n`,
      "utf8",
    );
    await captureOutput(async () => {
      await (Vendor.handler as (a: Record<string, unknown>) => Promise<void>)({
        path: consumerDir,
        out: "vendor",
        cache: true,
        json: true,
      });
    });
    const vendorManifestPath = path.join(consumerDir, "vendor", "vendor-manifest.json");
    assert.ok(fs.existsSync(vendorManifestPath), "vendor-manifest.json must be written");
    const vendorManifest = JSON.parse(fs.readFileSync(vendorManifestPath, "utf8")) as {
      packages: Record<string, { version: string }>;
    };
    assert.equal(vendorManifest.packages[signedPkgName]?.version, "1.0.0");

    // Mirror export
    const mirrorDir = path.join(tmpRoot, "e2e-mirror-out");
    await captureOutput(async () => {
      await (Mirror.handler as (a: Record<string, unknown>) => Promise<void>)({
        packages: [`${signedPkgName}@1.0.0`],
        out: mirrorDir,
        includeSalsa: true,
        json: true,
      });
    });
    const mirrorManifestPath = path.join(mirrorDir, "mirror-manifest.json");
    assert.ok(fs.existsSync(mirrorManifestPath), "mirror-manifest.json must be written");
    const mirrorManifest = JSON.parse(fs.readFileSync(mirrorManifestPath, "utf8")) as {
      packages: Record<string, { version: string }>;
    };
    assert.equal(mirrorManifest.packages[signedPkgName]?.version, "1.0.0");

    // Cleanup signed package & reset policy
    await (Unpublish.handler as (a: Record<string, unknown>) => Promise<void>)({
      name: signedPkgName,
      version: "1.0.0",
    });
    await captureOutput(async () => {
      await yargs(["keys", "policy", "optional"]).command(KeysCommand).exitProcess(false).parseAsync();
    });
    clearToken();
  });

  test("6. GDPR Archive (msx archive request/wait/download) against real API", async () => {
    await (Login.handler as (a: Record<string, unknown>) => Promise<void>)({
      email: aliceEmail,
      password: alicePassword,
      apiUrl: serverUrl,
    });

    const archiveOutPath = path.join(tmpRoot, "alice-export.zip");
    await captureOutput(async () => {
      await (Archive.handler as (a: Record<string, unknown>) => Promise<void>)({
        action: "request",
        apiUrl: serverUrl,
        format: "zip",
        wait: true,
        output: archiveOutPath,
      });
    });

    assert.ok(fs.existsSync(archiveOutPath), "Downloaded archive ZIP must exist");
    const buf = fs.readFileSync(archiveOutPath);
    assert.ok(buf.length > 2 && buf[0] === 0x50 && buf[1] === 0x4b, "Archive must be a valid ZIP (PK header)");

    clearToken();
  });

  test("7. Cloud (msx cloud) & Cloud Burst Simulation (msx simulate --cloud) against real API", async () => {
    process.env["MODELSCRIPT_API_TOKEN"] = adminToken;

    try {
      const profilesOut = await captureOutput(async () => {
        await (Cloud.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "profiles",
          apiUrl: serverUrl,
        });
      });
      assert.ok(profilesOut.stdout.includes("standard"), "Profiles output must include standard profile");

      const balanceOut = await captureOutput(async () => {
        await (Cloud.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "balance",
          apiUrl: serverUrl,
        });
      });
      assert.ok(balanceOut.stdout.includes("Current Balance:"), "Balance output must show wallet balance");

      const jobsOut = await captureOutput(async () => {
        await (Cloud.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "jobs",
          apiUrl: serverUrl,
        });
      });
      assert.ok(jobsOut.stdout.includes("ModelScript Cloud Jobs"), "Jobs output must render header");

      const simFile = path.join(tmpRoot, "CloudOsc.mo");
      fs.writeFileSync(
        simFile,
        `model CloudOsc\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend CloudOsc;\n`,
        "utf8",
      );

      let simRes: { jobId: string } | undefined;
      await captureOutput(async () => {
        simRes = await simulateCloud(
          {
            name: "CloudOsc",
            paths: [simFile],
            cloud: true,
            async: true,
            profile: "standard",
            startTime: 0,
            stopTime: 5,
            interval: 0.5,
            apiUrl: serverUrl,
            format: "csv",
            solver: "dopri5",
            engine: "js",
            jacobian: "sparse",
          },
          { exitOnError: false },
        );
      });
      assert.ok(simRes?.jobId, "Cloud simulation dispatch must return a jobId");
    } finally {
      delete process.env["MODELSCRIPT_API_TOKEN"];
      process.exitCode = 0;
    }
  });

  test("8. Parity Commands: Org, Space, Billing, and RLVR Hub against real API", async () => {
    process.env["MODELSCRIPT_API_TOKEN"] = adminToken;

    try {
      // OrgCommand: create -> list -> show -> members
      const orgCreateOut = await captureOutput(async () => {
        await (OrgCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "create",
          target: "e2e-parity-org",
          name: "E2E Parity Org",
          description: "CLI parity org",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const createdOrg = JSON.parse(orgCreateOut.stdout) as { organization: { slug: string } };
      assert.equal(createdOrg.organization.slug, "e2e-parity-org");
      assert.equal(process.exitCode ?? 0, 0);

      const orgListOut = await captureOutput(async () => {
        await (OrgCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "list",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const orgList = JSON.parse(orgListOut.stdout) as { organizations: Array<{ slug: string }> };
      assert.ok(orgList.organizations.some((o) => o.slug === "e2e-parity-org"));

      const orgShowOut = await captureOutput(async () => {
        await (OrgCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "show",
          target: "e2e-parity-org",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const orgShow = JSON.parse(orgShowOut.stdout) as { organization: { slug: string } };
      assert.equal(orgShow.organization.slug, "e2e-parity-org");

      const orgMembersOut = await captureOutput(async () => {
        await (OrgCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "members",
          target: "e2e-parity-org",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const orgMembers = JSON.parse(orgMembersOut.stdout) as { members: unknown[] };
      assert.ok(orgMembers.members.length >= 1);

      // SpaceCommand: create -> my -> show -> issues
      const spaceCreateOut = await captureOutput(async () => {
        await (SpaceCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "create",
          slug: "e2e-parity-space",
          name: "E2E Parity Space",
          description: "CLI parity space",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const createdSpace = JSON.parse(spaceCreateOut.stdout) as {
        space: { slug: string; owner_namespace: string };
      };
      assert.equal(createdSpace.space.slug, "e2e-parity-space");

      const spaceMyOut = await captureOutput(async () => {
        await (SpaceCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "my",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const mySpaces = JSON.parse(spaceMyOut.stdout) as { spaces: Array<{ slug: string }> };
      assert.ok(mySpaces.spaces.some((s) => s.slug === "e2e-parity-space"));

      const spaceRef = `${createdSpace.space.owner_namespace}/${createdSpace.space.slug}`;
      const spaceShowOut = await captureOutput(async () => {
        await (SpaceCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "show",
          target: spaceRef,
          apiUrl: serverUrl,
          json: true,
        });
      });
      const shownSpace = JSON.parse(spaceShowOut.stdout) as { space: { slug: string } };
      assert.equal(shownSpace.space.slug, "e2e-parity-space");

      const spaceIssuesOut = await captureOutput(async () => {
        await (SpaceCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "issues",
          target: spaceRef,
          apiUrl: serverUrl,
          json: true,
        });
      });
      const spaceIssues = JSON.parse(spaceIssuesOut.stdout) as { issues: unknown[] };
      assert.ok(Array.isArray(spaceIssues.issues));

      // BillingCommand: wallet -> usage -> transactions -> summary
      for (const action of ["wallet", "usage", "transactions", "summary"] as const) {
        const billOut = await captureOutput(async () => {
          await (BillingCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
            action,
            apiUrl: serverUrl,
            json: true,
          });
        });
        const parsed = JSON.parse(billOut.stdout) as Record<string, unknown>;
        assert.ok(parsed && typeof parsed === "object");
        assert.equal(process.exitCode ?? 0, 0);
      }

      // RlvrHubCommand: envs -> leaderboard
      const envsOut = await captureOutput(async () => {
        await (RlvrHubCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "envs",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const envsJson = JSON.parse(envsOut.stdout) as {
        environments: Array<{ org: string; slug: string; envId: string }>;
      };
      assert.ok(Array.isArray(envsJson.environments));
      assert.ok(envsJson.environments.length >= 1, "At least 1 RLVR environment should be discovered");

      const firstEnv = envsJson.environments[0]!;
      const lbOut = await captureOutput(async () => {
        await (RlvrHubCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "leaderboard",
          env: `${firstEnv.org}/${firstEnv.slug}`,
          apiUrl: serverUrl,
          json: true,
        });
      });
      const lbJson = JSON.parse(lbOut.stdout) as { leaderboard: unknown[] };
      assert.ok(Array.isArray(lbJson.leaderboard));
      assert.equal(process.exitCode ?? 0, 0);
    } finally {
      delete process.env["MODELSCRIPT_API_TOKEN"];
      process.exitCode = 0;
    }
  });

  test("9. Repo, SSH Key, Twin, and PkgAdmin commands against real API", async () => {
    await (Login.handler as (a: Record<string, unknown>) => Promise<void>)({
      email: aliceEmail,
      password: alicePassword,
      apiUrl: serverUrl,
    });

    try {
      // RepoCommand: link -> list -> add-webhook -> webhooks -> rm-webhook -> unlink
      const repoLinkOut = await captureOutput(async () => {
        await (RepoCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "link",
          provider: "github",
          externalId: "987654",
          name: "alice_e2e/e2e-linked-repo",
          branch: "main",
          description: "E2E linked repo",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const linkedRepo = JSON.parse(repoLinkOut.stdout) as { success: boolean; repo: { id: number | string } };
      assert.equal(linkedRepo.success, true);
      const repoId = String(linkedRepo.repo.id);
      assert.equal(process.exitCode ?? 0, 0);

      const repoListOut = await captureOutput(async () => {
        await (RepoCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "list",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const repoList = JSON.parse(repoListOut.stdout) as { repos: Array<{ id: number | string }> };
      assert.ok(repoList.repos.some((r) => String(r.id) === repoId));

      const whAddOut = await captureOutput(async () => {
        await (RepoCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "add-webhook",
          target: repoId,
          provider: "github",
          events: "push,release",
          tagPattern: "^v.*",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const addedWh = JSON.parse(whAddOut.stdout) as { webhook: { id: number } };
      const webhookId = addedWh.webhook.id;
      assert.ok(webhookId > 0);

      const whListOut = await captureOutput(async () => {
        await (RepoCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "webhooks",
          target: repoId,
          apiUrl: serverUrl,
          json: true,
        });
      });
      const whList = JSON.parse(whListOut.stdout) as { webhooks: Array<{ id: number }> };
      assert.ok(whList.webhooks.some((w) => w.id === webhookId));

      await captureOutput(async () => {
        await (RepoCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "rm-webhook",
          target: repoId,
          subtarget: String(webhookId),
          apiUrl: serverUrl,
          json: true,
        });
        await (RepoCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "unlink",
          target: repoId,
          apiUrl: serverUrl,
          json: true,
        });
      });
      assert.equal(process.exitCode ?? 0, 0);

      // SshKeyCommand: add (from file) -> list -> delete
      const { publicKey } = crypto.generateKeyPairSync("ed25519");
      const sshPubPath = path.join(tmpRoot, "alice-auth-key.pub.pem");
      fs.writeFileSync(sshPubPath, publicKey.export({ type: "spki", format: "pem" }).toString(), "utf8");

      const sshAddOut = await captureOutput(async () => {
        await (SshKeyCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "add",
          keyId: "alice-ssh-e2e",
          publicKey: sshPubPath,
          device: "e2e-laptop",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const sshAdded = JSON.parse(sshAddOut.stdout) as { id: number; key_id_string: string };
      assert.equal(sshAdded.key_id_string, "alice-ssh-e2e");

      const sshListOut = await captureOutput(async () => {
        await (SshKeyCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "list",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const sshListed = JSON.parse(sshListOut.stdout) as { keys: Array<{ id: number; key_id_string: string }> };
      assert.ok(sshListed.keys.some((k) => k.id === sshAdded.id && k.key_id_string === "alice-ssh-e2e"));

      await captureOutput(async () => {
        await (SshKeyCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "delete",
          target: String(sshAdded.id),
          apiUrl: serverUrl,
          json: true,
        });
      });
      assert.equal(process.exitCode ?? 0, 0);

      // TwinCommand: list
      const twinListOut = await captureOutput(async () => {
        await (TwinCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "list",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const twinListJson = JSON.parse(twinListOut.stdout) as { twins: unknown[] };
      assert.ok(Array.isArray(twinListJson.twins));
      assert.equal(process.exitCode ?? 0, 0);

      // PkgAdminCommand: publish package -> add-collaborator -> collaborators -> rm-collaborator -> transfer -> transfers -> cancel-transfer -> unpublish
      const adminPkgName = "@alice_e2e/e2e-pkg-admin";
      const adminPkgDir = path.join(tmpRoot, "e2e-pkg-admin");
      fs.mkdirSync(adminPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(adminPkgDir, "modelscript.yaml"),
        `name: "${adminPkgName}"\nversion: "1.0.0"\ndescription: "PkgAdmin E2E test package"\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(adminPkgDir, "package.mo"),
        `package E2EPkgAdmin\n  model Node\n    Real v = 1.0;\n  end Node;\nend E2EPkgAdmin;\n`,
        "utf8",
      );

      await (Publish.handler as (a: Record<string, unknown>) => Promise<void>)({
        path: adminPkgDir,
      });

      const addCollabOut = await captureOutput(async () => {
        await (PkgAdminCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "add-collaborator",
          target: adminPkgName,
          username: "admin_e2e",
          permission: "write",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const addCollabJson = JSON.parse(addCollabOut.stdout) as { success: boolean };
      assert.equal(addCollabJson.success, true);

      const listCollabOut = await captureOutput(async () => {
        await (PkgAdminCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "collaborators",
          target: adminPkgName,
          apiUrl: serverUrl,
          json: true,
        });
      });
      const collabJson = JSON.parse(listCollabOut.stdout) as {
        package: string;
        collaborators: Array<{ user_id: number; username?: string; permission: string }>;
      };
      assert.equal(collabJson.package, adminPkgName);
      const collabEntry = collabJson.collaborators.find((c) => c.username === "admin_e2e");
      assert.ok(collabEntry, "admin_e2e must appear in collaborators list");
      assert.equal(collabEntry.permission, "write");

      await captureOutput(async () => {
        await (PkgAdminCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "rm-collaborator",
          target: adminPkgName,
          subtarget: String(collabEntry.user_id),
          apiUrl: serverUrl,
          json: true,
        });
      });

      const transferOut = await captureOutput(async () => {
        await (PkgAdminCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "transfer",
          target: adminPkgName,
          to: "admin_e2e",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const transferJson = JSON.parse(transferOut.stdout) as {
        success: boolean;
        transferId: number;
        status: string;
      };
      assert.equal(transferJson.success, true);
      assert.equal(transferJson.status, "pending");

      const transfersListOut = await captureOutput(async () => {
        await (PkgAdminCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "transfers",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const transfersListJson = JSON.parse(transfersListOut.stdout) as {
        transfers: Array<{ id: number; package_name: string }>;
      };
      assert.ok(transfersListJson.transfers.some((t) => t.id === transferJson.transferId));

      const cancelTransferOut = await captureOutput(async () => {
        await (PkgAdminCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "cancel-transfer",
          target: String(transferJson.transferId),
          apiUrl: serverUrl,
          json: true,
        });
      });
      const cancelTransferJson = JSON.parse(cancelTransferOut.stdout) as { success: boolean };
      assert.equal(cancelTransferJson.success, true);
      assert.equal(process.exitCode ?? 0, 0);

      await (Unpublish.handler as (a: Record<string, unknown>) => Promise<void>)({
        name: adminPkgName,
        version: "1.0.0",
      });
    } finally {
      clearToken();
      process.exitCode = 0;
    }
  });

  test("10. Ref, RLHF, Social, and CAE parity commands against real API", async () => {
    await (Login.handler as (a: Record<string, unknown>) => Promise<void>)({
      email: aliceEmail,
      password: alicePassword,
      apiUrl: serverUrl,
    });

    try {
      // RefCommand: facets -> library -> collections
      const refFacetsOut = await captureOutput(async () => {
        await (RefCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "facets",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const facetsJson = JSON.parse(refFacetsOut.stdout) as { topics: unknown[]; years: unknown[] };
      assert.ok(Array.isArray(facetsJson.topics));
      assert.ok(Array.isArray(facetsJson.years));

      const refLibOut = await captureOutput(async () => {
        await (RefCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "library",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const libJson = JSON.parse(refLibOut.stdout) as { items: unknown[] };
      assert.ok(Array.isArray(libJson.items));

      const refColOut = await captureOutput(async () => {
        await (RefCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "collections",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const colJson = JSON.parse(refColOut.stdout) as { collections: unknown[] };
      assert.ok(Array.isArray(colJson.collections));

      // RlhfCommand: challenges -> campaigns -> leaderboard -> reputation
      const rlhfChallengesOut = await captureOutput(async () => {
        await (RlhfCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "challenges",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const challengesJson = JSON.parse(rlhfChallengesOut.stdout) as { challenges: unknown[] };
      assert.ok(Array.isArray(challengesJson.challenges));

      const rlhfCampaignsOut = await captureOutput(async () => {
        await (RlhfCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "campaigns",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const campaignsJson = JSON.parse(rlhfCampaignsOut.stdout) as { campaigns: unknown[] };
      assert.ok(Array.isArray(campaignsJson.campaigns));

      const rlhfLbOut = await captureOutput(async () => {
        await (RlhfCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "leaderboard",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const rlhfLbJson = JSON.parse(rlhfLbOut.stdout) as { leaderboard: unknown[] };
      assert.ok(Array.isArray(rlhfLbJson.leaderboard));

      const rlhfRepOut = await captureOutput(async () => {
        await (RlhfCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "reputation",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const repJson = JSON.parse(rlhfRepOut.stdout) as { reputation: unknown[] };
      assert.ok(Array.isArray(repJson.reputation));

      // SocialCommand: post -> explore -> timeline -> trending -> notifications -> bookmarks
      const socialPostOut = await captureOutput(async () => {
        await (SocialCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "post",
          target: "Wave 14 CLI E2E Social Verification Post",
          visibility: "public",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const createdPost = JSON.parse(socialPostOut.stdout) as { post: { id: number | string; content: string } };
      assert.ok(createdPost.post.id);

      const socialExploreOut = await captureOutput(async () => {
        await (SocialCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "explore",
          query: "Wave 14",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const exploreJson = JSON.parse(socialExploreOut.stdout) as { posts: Array<{ id: number | string }> };
      assert.ok(exploreJson.posts.some((p) => String(p.id) === String(createdPost.post.id)));

      const socialTlOut = await captureOutput(async () => {
        await (SocialCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "timeline",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const tlJson = JSON.parse(socialTlOut.stdout) as { posts: unknown[] };
      assert.ok(Array.isArray(tlJson.posts));

      const socialTrendOut = await captureOutput(async () => {
        await (SocialCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "trending",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const trendJson = JSON.parse(socialTrendOut.stdout) as { topics: unknown[] };
      assert.ok(Array.isArray(trendJson.topics));

      const socialNotifOut = await captureOutput(async () => {
        await (SocialCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "notifications",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const notifJson = JSON.parse(socialNotifOut.stdout) as { notifications: unknown[] };
      assert.ok(Array.isArray(notifJson.notifications));

      const socialBmOut = await captureOutput(async () => {
        await (SocialCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "bookmarks",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const bmJson = JSON.parse(socialBmOut.stdout) as { posts: unknown[] };
      assert.ok(Array.isArray(bmJson.posts));

      // CaeCommand: profiles -> status -> jobs -> sweeps
      const caeProfOut = await captureOutput(async () => {
        await (CaeCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "profiles",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const profJson = JSON.parse(caeProfOut.stdout) as { profiles: unknown[] };
      assert.ok(Array.isArray(profJson.profiles));
      assert.ok(profJson.profiles.length >= 1);

      const caeStatusOut = await captureOutput(async () => {
        await (CaeCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "status",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const statusJson = JSON.parse(caeStatusOut.stdout) as { backend: string };
      assert.equal(typeof statusJson.backend, "string");

      const caeJobsOut = await captureOutput(async () => {
        await (CaeCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "jobs",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const caeJobsJson = JSON.parse(caeJobsOut.stdout) as { jobs: unknown[] };
      assert.ok(Array.isArray(caeJobsJson.jobs));

      const caeSweepsOut = await captureOutput(async () => {
        await (CaeCommand.handler as (a: Record<string, unknown>) => Promise<void>)({
          action: "sweeps",
          apiUrl: serverUrl,
          json: true,
        });
      });
      const sweepsRaw = JSON.parse(caeSweepsOut.stdout) as unknown;
      assert.ok(
        Array.isArray(sweepsRaw) ||
          (typeof sweepsRaw === "object" &&
            sweepsRaw !== null &&
            Array.isArray((sweepsRaw as { sweeps?: unknown }).sweeps)),
      );
      assert.equal(process.exitCode ?? 0, 0);
    } finally {
      clearToken();
      process.exitCode = 0;
    }
  });
});
