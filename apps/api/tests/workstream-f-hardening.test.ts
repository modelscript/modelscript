// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { describe } from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { clearPublicKeyCache, clearReplayCache, createActivityPubVerifier } from "../src/middleware/activitypub.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import {
  createProxyResolveAndPackagesRouter,
  signMediaProxyUrl,
} from "../src/routes/federation/proxy-resolve-and-packages.js";
import { npmRegistryRouter } from "../src/routes/npm-registry.js";
import { oembedRouter } from "../src/routes/oembed.js";
import { webhooksRouter } from "../src/routes/webhooks.js";
import { s3UriToHttpsUrl } from "../src/services/openalex.js";
import { sendRfc9421SignedRequest } from "../src/util/activitypub-crypto.js";
import { sanitizeRemoteHtml } from "../src/util/html-sanitizer.js";
import { renderPostOgSvg } from "../src/util/og-renderer.js";
import { getMasterKeyBytes, getPublicDbActorRsaKeypair, verifyPublicDbSafety } from "../src/util/public-db-mode.js";
import { resolveRequestHost } from "../src/util/seo-injector.js";
import { assertSafePublicUrl, isLoopbackOrMetadataIp, isPrivateIp, parseIpv6ToBigInt } from "../src/util/ssrf.js";

describe("Workstream F Security Hardening", () => {
  test("1. SSRF IPv6 canonicalization blocks non-canonical, SIIT, NAT64, Teredo, ULA, and zone-ID encodings", () => {
    const blockedUrls = [
      "http://[0:0:0:0:0:0:0:1]/",
      "http://[0000::0001]/",
      "http://[::]/",
      "http://[::ffff:7f00:1]/",
      "http://[0:0:0:0:0:ffff:169.254.169.254]/",
      "http://[::ffff:0:127.0.0.1]/",
      "http://[0:0:0:0:ffff:0:a9fe:a9fe]/",
      "http://[64:ff9b::127.0.0.1]/",
      "http://[64:ff9b:1::10.0.0.1]/",
      "http://[fe80:0:0:0::1]/",
      "http://[fc00:0::1]/",
      "http://[fd12:3456:789a::1]/",
      "http://[100::1]/",
      "http://[2001:db8::1]/",
      "http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/",
      "http://[2002:7f00:0001::]/",
    ];
    for (const u of blockedUrls) {
      assert.throws(() => assertSafePublicUrl(u), /Forbidden/, `Expected SSRF block for ${u}`);
    }

    assert.equal(isPrivateIp("0:0:0:0:0:0:0:1"), true);
    assert.equal(isPrivateIp("fe80::1%eth0"), true);
    assert.equal(isPrivateIp("2606:4700:4700::1111"), false);
    assert.equal(isLoopbackOrMetadataIp("0:0:0:0:0:ffff:169.254.169.254"), true);
    assert.equal(isLoopbackOrMetadataIp("::ffff:7f00:1"), true);
    assert.equal(parseIpv6ToBigInt("0:0:0:0:0:0:0:1"), 1n);
    assert.equal(parseIpv6ToBigInt("fe80::1%eth0"), null);
  });

  test("2. State-machine HTML sanitizer neutralizes unspaced attributes, event handlers, and dangerous schemes", () => {
    assert.equal(sanitizeRemoteHtml('<img src="x"onerror=alert(1)>'), "");
    assert.equal(sanitizeRemoteHtml('<img src="x"onerror="alert(1)">'), "");

    const unspacedAnchor = sanitizeRemoteHtml('<a id="x"href="javascript:alert(1)">click</a>');
    assert.equal(unspacedAnchor, "<a>click</a>");

    const mixedEntities = sanitizeRemoteHtml(
      '<p class="lead" style="color:red" onclick="evil()"><a href="&#x6a;&#x61;vascript:alert(1)" rel="noopener" target="_blank">bad</a> <a href="https://example.com/ok?a=1&b=2" target="_blank" rel="noopener">good</a></p>',
    );
    assert.ok(!mixedEntities.includes("javascript"));
    assert.ok(!mixedEntities.includes("onclick"));
    assert.ok(!mixedEntities.includes("style="));
    assert.ok(mixedEntities.includes('<p class="lead">'));
    assert.ok(mixedEntities.includes('href="https://example.com/ok?a=1&amp;b=2"'));

    assert.equal(sanitizeRemoteHtml("<script>alert(1)</script><p>Safe</p>"), "<p>Safe</p>");
    assert.equal(sanitizeRemoteHtml('<svg onload="alert(1)"><circle/></svg>Hello'), "Hello");
    assert.equal(sanitizeRemoteHtml('<a href="//evil.example.com">x</a>'), "<a>x</a>");
    assert.equal(
      sanitizeRemoteHtml('<a href="mailto:eng@example.com">mail</a>'),
      '<a href="mailto:eng@example.com">mail</a>',
    );
  });

  test("3. Media proxy enforces signed/persisted URLs in production, 15 MB streaming cap, and per-IP rate limit", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-proxy-"));
    const db = new LibraryDatabase(tmpDir);
    t.after(() => {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const app = express();
    app.use(createProxyResolveAndPackagesRouter(db));

    const prevEnv = process.env["NODE_ENV"];
    const origFetch = globalThis.fetch;
    t.after(() => {
      process.env["NODE_ENV"] = prevEnv;
      globalThis.fetch = origFetch;
    });

    const user = db.createUser("proxy_u", "proxy@example.com", "hash");
    const persistedUrl = "https://93.184.216.34/models/turbine.step";
    db.createArtifactView(
      user.id,
      "cad-step",
      "step",
      JSON.stringify({ url: persistedUrl }),
      "Turbine",
      null,
      persistedUrl,
    );

    process.env["NODE_ENV"] = "production";

    // Unsigned, unpersisted URL is rejected in production
    const unauthRes = await request(app).get(
      `/api/v1/federation/media-proxy?url=${encodeURIComponent("https://93.184.216.34/secret.png")}`,
    );
    assert.equal(unauthRes.status, 403);

    // Invalid signature is rejected
    const badSigRes = await request(app).get(
      `/api/v1/federation/media-proxy?url=${encodeURIComponent(persistedUrl)}&sig=invalid-sig`,
    );
    assert.equal(badSigRes.status, 403);

    // Signed URL streams and enforces 15 MB incremental abort cap
    const bigStreamUrl = "https://93.184.216.34/huge.bin";
    const validSig = signMediaProxyUrl(bigStreamUrl);
    globalThis.fetch = (async () => {
      const chunk = new Uint8Array(4 * 1024 * 1024); // 4 MB chunks -> 16 MB total > 15 MB
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 4) {
            controller.close();
            return;
          }
          sent++;
          controller.enqueue(chunk);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/octet-stream" },
      });
    }) as typeof fetch;

    const tooBigRes = await request(app).get(
      `/api/v1/federation/media-proxy?url=${encodeURIComponent(bigStreamUrl)}&sig=${encodeURIComponent(validSig)}`,
    );
    assert.equal(tooBigRes.status, 413);

    // Persisted URL succeeds in production when upstream returns small payload
    globalThis.fetch = (async () =>
      new Response(Buffer.from("STEP-ISO-10303-21"), {
        status: 200,
        headers: { "content-type": "model/step" },
      })) as typeof fetch;

    const persistedRes = await request(app).get(
      `/api/v1/federation/media-proxy?url=${encodeURIComponent(persistedUrl)}`,
    );
    assert.equal(persistedRes.status, 200);
    assert.equal(persistedRes.text, "STEP-ISO-10303-21");

    // Rate limit enforcement (60 req/min default -> 61st request returns 429)
    let hit429 = false;
    for (let i = 0; i < 65; i++) {
      const r = await request(app).get(`/api/v1/federation/media-proxy?url=${encodeURIComponent(persistedUrl)}`);
      if (r.status === 429) {
        hit429 = true;
        break;
      }
    }
    assert.equal(hit429, true, "Expected per-IP rate limit 429 on media proxy");
  });

  test("4. ActivityPub verifier enforces 300s skew, validates timestamp/digest before key fetch, non-test coverage, prod Host check, and RFC9421 created param", async (t) => {
    clearPublicKeyCache();
    clearReplayCache();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-ap-"));
    const db = new LibraryDatabase(tmpDir);
    const prevEnv = process.env["NODE_ENV"];
    const prevPub = process.env["PUBLIC_URL"];
    const origFetch = globalThis.fetch;

    t.after(() => {
      process.env["NODE_ENV"] = prevEnv;
      if (prevPub === undefined) delete process.env["PUBLIC_URL"];
      else process.env["PUBLIC_URL"] = prevPub;
      globalThis.fetch = origFetch;
      clearPublicKeyCache();
      clearReplayCache();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const { publicKey: edPub, privateKey: edPriv } = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const { publicKey: rsaPub, privateKey: rsaPriv } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    let fetchCalls = 0;
    const remoteActor = "https://93.184.216.34/users/alice";
    const remoteKeyId = `${remoteActor}#main-key`;

    const apApp = express();
    apApp.use(
      express.json({
        type: ["application/json", "application/activity+json"],
        verify: (req, _res, buf) => {
          (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
        },
      }),
    );
    apApp.post("/inbox", createActivityPubVerifier(db), (_req, res) => {
      res.status(202).json({ ok: true });
    });

    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          id: remoteActor,
          type: "Person",
          publicKey: { id: remoteKeyId, owner: remoteActor, publicKeyPem: rsaPub },
        }),
        { status: 200, headers: { "content-type": "application/activity+json" } },
      );
    }) as typeof fetch;

    // 4a. Draft-Cavage Date skew > 300s (e.g. 7 min old) fails BEFORE fetching remote actor key
    const staleDate = new Date(Date.now() - 7 * 60 * 1000).toUTCString();
    const staleBody = JSON.stringify({ type: "Create", actor: remoteActor });
    const staleDigest = `SHA-256=${crypto.createHash("sha256").update(staleBody).digest("base64")}`;
    const staleSig = crypto
      .createSign("RSA-SHA256")
      .update(`(request-target): post /inbox\nhost: hub.example.org\ndate: ${staleDate}\ndigest: ${staleDigest}`)
      .sign(rsaPriv, "base64");

    const staleRes = await request(apApp)
      .post("/inbox")
      .set("Host", "hub.example.org")
      .set("Date", staleDate)
      .set("Digest", staleDigest)
      .set(
        "Signature",
        `keyId="${remoteKeyId}",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${staleSig}"`,
      )
      .set("Content-Type", "application/activity+json")
      .send(staleBody);
    assert.equal(staleRes.status, 401);
    assert.equal(fetchCalls, 0, "Stale Date must fail BEFORE fetching remote actor public key");

    // 4b. Digest mismatch fails BEFORE fetching remote actor key
    const freshDate = new Date().toUTCString();
    const badDigestRes = await request(apApp)
      .post("/inbox")
      .set("Host", "hub.example.org")
      .set("Date", freshDate)
      .set("Digest", "SHA-256=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=")
      .set(
        "Signature",
        `keyId="${remoteKeyId}",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="dummy"`,
      )
      .set("Content-Type", "application/activity+json")
      .send(staleBody);
    assert.equal(badDigestRes.status, 401);
    assert.equal(fetchCalls, 0, "Mismatched Digest must fail BEFORE fetching remote actor public key");

    // 4c. Non-test environment (staging) enforces header coverage checks
    process.env["NODE_ENV"] = "staging";
    const missingDateRes = await request(apApp)
      .post("/inbox")
      .set("Host", "hub.example.org")
      .set(
        "Signature",
        `keyId="${remoteKeyId}",algorithm="rsa-sha256",headers="(request-target) host",signature="dummy"`,
      )
      .set("Content-Type", "application/activity+json")
      .send(staleBody);
    assert.equal(missingDateRes.status, 401);
    assert.equal(fetchCalls, 0);

    // 4d. Production Host header verification against PUBLIC_URL
    process.env["NODE_ENV"] = "production";
    process.env["PUBLIC_URL"] = "https://canonical.example.org";
    const badHostRes = await request(apApp)
      .post("/inbox")
      .set("Host", "spoofed.attacker.org")
      .set("Date", freshDate)
      .set("Digest", staleDigest)
      .set(
        "Signature",
        `keyId="${remoteKeyId}",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="dummy"`,
      )
      .set("Content-Type", "application/activity+json")
      .send(staleBody);
    assert.equal(badHostRes.status, 401);
    assert.match(String(badHostRes.body.error), /PUBLIC_URL/);
    assert.equal(fetchCalls, 0);

    // 4e. sendRfc9421SignedRequest includes ;created=<unix_ts> and verifies cleanly in production
    let capturedHeaders: Headers | null = null;
    let capturedBody = "";
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      if (String(_url).includes("/inbox")) {
        capturedHeaders = h;
        capturedBody = String(init?.body || "");
        return new Response(JSON.stringify({ ok: true }), { status: 202 });
      }
      return new Response(
        JSON.stringify({
          id: remoteActor,
          type: "Person",
          assertionMethod: [{ id: remoteKeyId, publicKeyPem: edPub }],
        }),
        { status: 200, headers: { "content-type": "application/activity+json" } },
      );
    }) as typeof fetch;

    await sendRfc9421SignedRequest(
      "https://93.184.216.34/inbox",
      { "@context": "https://www.w3.org/ns/activitystreams", type: "Create", actor: remoteActor },
      remoteKeyId,
      edPriv,
      "ed25519",
    );
    assert.ok(capturedHeaders);
    const sigInput = capturedHeaders!.get("signature-input") || "";
    assert.match(sigInput, /;created=\d+;/);

    const verifyRes = await request(apApp)
      .post("/inbox")
      .set("Host", "canonical.example.org")
      .set("Date", capturedHeaders!.get("date")!)
      .set("Content-Digest", capturedHeaders!.get("content-digest")!)
      .set("Signature-Input", sigInput)
      .set("Signature", capturedHeaders!.get("signature")!)
      .set("Content-Type", "application/activity+json")
      .send(capturedBody);
    assert.equal(verifyRes.status, 202);
  });

  test("5. Webhooks enforce delivery deduplication, Buffer.byteLength timingSafeEqual, no prod ?secret=, and HTTP(S) externalUrl", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-wh-"));
    const db = new LibraryDatabase(tmpDir);
    const prevEnv = process.env["NODE_ENV"];
    const prevJiraSecret = process.env["JIRA_WEBHOOK_SECRET"];

    t.after(() => {
      process.env["NODE_ENV"] = prevEnv;
      if (prevJiraSecret === undefined) delete process.env["JIRA_WEBHOOK_SECRET"];
      else process.env["JIRA_WEBHOOK_SECRET"] = prevJiraSecret;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const user = db.createUser("wh_owner", "wh@example.com", "hash");
    const space = db.createSpace({
      userId: user.id,
      ownerType: "user",
      slug: "prop",
      name: "Prop",
      visibility: "public",
    });
    db.linkRepo(user.id, "github", "99", "wh_owner/prop", "main");
    const repo = db.getLinkedRepos(user.id)[0]!;
    const ghSecret = "wh-secret-123";
    db.createRepoWebhook({ repoId: repo.id, userId: user.id, provider: "github", secret: ghSecret });

    const app = express();
    app.use(
      express.json({
        verify: (req, _res, buf) => {
          (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
        },
      }),
    );
    app.use("/api/v1/webhooks", webhooksRouter(db));

    // 5a. X-GitHub-Delivery deduplication
    const ghBody = JSON.stringify({ repository: { full_name: "wh_owner/prop" }, ref: "refs/heads/main" });
    const ghSig = "sha256=" + crypto.createHmac("sha256", ghSecret).update(ghBody).digest("hex");

    const first = await request(app)
      .post("/api/v1/webhooks/incoming/github")
      .set("x-github-event", "push")
      .set("x-github-delivery", "deliv-abc-123")
      .set("x-hub-signature-256", ghSig)
      .set("Content-Type", "application/json")
      .send(ghBody);
    assert.equal(first.status, 202);

    const dup = await request(app)
      .post("/api/v1/webhooks/incoming/github")
      .set("x-github-event", "push")
      .set("x-github-delivery", "deliv-abc-123")
      .set("x-hub-signature-256", ghSig)
      .set("Content-Type", "application/json")
      .send(ghBody);
    assert.equal(dup.status, 200);
    assert.equal(dup.body.duplicate, true);

    // 5b. Multi-byte UTF-8 secret does not throw 500 RangeError in timingSafeEqual
    process.env["JIRA_WEBHOOK_SECRET"] = "abc";
    const utf8Res = await request(app)
      .post(`/api/v1/webhooks/incoming/jira?space=${user.username}/${space.slug}&secret=${encodeURIComponent("€€€")}`)
      .send({ issue: { key: "PROP-1", fields: { summary: "Test" } } });
    assert.equal(utf8Res.status, 401);

    // 5c. ?secret= disallowed in production
    process.env["NODE_ENV"] = "production";
    const querySecretRes = await request(app)
      .post(`/api/v1/webhooks/incoming/jira?space=${user.username}/${space.slug}&secret=abc`)
      .send({ issue: { key: "PROP-1", fields: { summary: "Test" } } });
    assert.equal(querySecretRes.status, 401);

    // 5d. javascript: jiraBaseUrl is sanitized to null externalUrl
    const validJiraRes = await request(app)
      .post(
        `/api/v1/webhooks/incoming/jira?space=${user.username}/${space.slug}&jiraBaseUrl=${encodeURIComponent("javascript:alert(1)")}`,
      )
      .set("x-webhook-secret", "abc")
      .send({
        webhookEvent: "jira:issue_created",
        issue: { key: "PROP-9", fields: { summary: "XSS Check" } },
      });
    assert.equal(validJiraRes.status, 200);
    assert.equal(validJiraRes.body.issue.external_url, null);
  });

  test("6. oEmbed & SEO: untrusted X-Forwarded-Host ignored, /embed.js disables public caching when dynamic, editor-snippets GET auth, embed-token 404/direct, iframe allow", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-oembed-"));
    const db = new LibraryDatabase(tmpDir);
    const prevPub = process.env["PUBLIC_URL"];
    const prevEnv = process.env["NODE_ENV"];
    t.after(() => {
      if (prevPub === undefined) delete process.env["PUBLIC_URL"];
      else process.env["PUBLIC_URL"] = prevPub;
      process.env["NODE_ENV"] = prevEnv;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    delete process.env["PUBLIC_URL"];
    const app = express();
    app.use(express.json());
    app.use("/api/v1", oembedRouter(db));

    // Untrusted X-Forwarded-Host is ignored in resolveRequestHost
    const untrusted = resolveRequestHost(
      {
        headers: { "x-forwarded-host": "evil.attacker.com", host: "modelscript.net" },
        socket: { remoteAddress: "198.51.100.42" },
        protocol: "https",
      } as never,
      "https://modelscript.net",
    );
    assert.equal(untrusted, "https://modelscript.net");

    // /embed.js without PUBLIC_URL in production disables public caching and doesn't reflect untrusted X-Forwarded-Host
    process.env["NODE_ENV"] = "production";
    const embedDynamicRes = await request(app).get("/api/v1/embed.js").set("X-Forwarded-Host", "evil.attacker.com");
    assert.equal(embedDynamicRes.status, 200);
    assert.equal(embedDynamicRes.headers["cache-control"], "private, no-store");
    assert.ok(!embedDynamicRes.text.includes("evil.attacker.com"));
    process.env["NODE_ENV"] = "test";

    // /embed.js with PUBLIC_URL uses PUBLIC_URL and public cache
    process.env["PUBLIC_URL"] = "https://cdn.modelscript.net";
    const embedStaticRes = await request(app).get("/api/v1/embed.js");
    assert.equal(embedStaticRes.status, 200);
    assert.equal(embedStaticRes.headers["cache-control"], "public, max-age=3600");
    assert.ok(embedStaticRes.text.includes("https://cdn.modelscript.net"));

    // oEmbed iframe does not contain camera; microphone; display-capture
    const oembedRes = await request(app).get(
      `/api/v1/oembed?url=${encodeURIComponent("https://cdn.modelscript.net/embed/editor")}`,
    );
    assert.equal(oembedRes.status, 200);
    assert.ok(!oembedRes.body.html.includes("camera"));
    assert.ok(!oembedRes.body.html.includes("microphone"));
    assert.ok(!oembedRes.body.html.includes("display-capture"));

    // Corporate auth enforced on GET /api/v1/editor-snippets/:id
    const owner = db.createUser("snip_owner", "snip@corp.internal", "hash");
    const other = db.createUser("other_u", "other@corp.internal", "hash");
    const ownerToken = jwt.sign({ id: owner.id, username: owner.username, tokenVersion: 1 }, JWT_SECRET);
    const otherToken = jwt.sign({ id: other.id, username: other.username, tokenVersion: 1 }, JWT_SECRET);
    const snipId = db.saveEditorSnippet(
      JSON.stringify({ code: "model M end M;", view: "diagram" }),
      "modelica",
      "M",
      owner.id,
    );
    db.updateInstanceSettings({ federationMode: "disabled", registrationMode: "domain_allowlist" });

    const unauthSnip = await request(app).get(`/api/v1/editor-snippets/${snipId}`);
    assert.equal(unauthSnip.status, 401);
    const authSnip = await request(app)
      .get(`/api/v1/editor-snippets/${snipId}`)
      .set("Authorization", `Bearer ${ownerToken}`);
    assert.equal(authSnip.status, 200);

    // POST /artifacts/:id/embed-token returns 404 for nonexistent artifact
    const missingArtRes = await request(app)
      .post("/api/v1/artifacts/999999/embed-token")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({});
    assert.equal(missingArtRes.status, 404);

    // visibility === "direct" is treated as private
    const directArtId = db.createArtifactView(
      owner.id,
      "modelica-code",
      "inline",
      JSON.stringify({ code: "model D end D;", visibility: "direct" }),
      "Direct Artifact",
    );
    const forbiddenTokenRes = await request(app)
      .post(`/api/v1/artifacts/${directArtId}/embed-token`)
      .set("Authorization", `Bearer ${otherToken}`)
      .send({});
    assert.equal(forbiddenTokenRes.status, 403);
  });

  test("7. Public-DB Mode, OpenAlex, OG Renderer & npm-registry hardening", async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-pubdb-"));
    const db = new LibraryDatabase(tmpDir);
    const prevEnv = process.env["NODE_ENV"];
    const prevEdition = process.env["MSX_EDITION"];
    const prevMaster = process.env["MSX_MASTER_KEY"];
    const prevRsa = process.env["MSX_FEDERATION_RSA_PRIVATE_KEY"];
    const prevAirgap = process.env["AIRGAP_ENFORCED"];
    const prevGitlab = process.env["GITLAB_TOKEN"];

    t.after(() => {
      process.env["NODE_ENV"] = prevEnv;
      if (prevEdition === undefined) delete process.env["MSX_EDITION"];
      else process.env["MSX_EDITION"] = prevEdition;
      if (prevMaster === undefined) delete process.env["MSX_MASTER_KEY"];
      else process.env["MSX_MASTER_KEY"] = prevMaster;
      if (prevRsa === undefined) delete process.env["MSX_FEDERATION_RSA_PRIVATE_KEY"];
      else process.env["MSX_FEDERATION_RSA_PRIVATE_KEY"] = prevRsa;
      if (prevAirgap === undefined) delete process.env["AIRGAP_ENFORCED"];
      else process.env["AIRGAP_ENFORCED"] = prevAirgap;
      if (prevGitlab === undefined) delete process.env["GITLAB_TOKEN"];
      else process.env["GITLAB_TOKEN"] = prevGitlab;
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // verifyPublicDbSafety scans spaces.settings_json and artifact_views.view_config
    const u = db.createUser("pub_u", "public+github+1@public.modelscript.invalid", "hash");
    db.db.prepare(`UPDATE users SET password_hash = NULL`).run();
    db.db
      .prepare(
        `INSERT INTO spaces (id, slug, name, owner_type, user_id, visibility, settings_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("sp1", "sp1", "Space 1", "user", u.id, "public", JSON.stringify({ jira: { apiToken: "secret-jira-tok" } }));
    db.createArtifactView(u.id, "modelica-code", "inline", JSON.stringify({ visibility: "direct" }), "Direct");

    const audit = verifyPublicDbSafety(db.db);
    assert.equal(audit.ok, false);
    const cols = audit.violations.map((v) => `${v.table}:${v.column}`);
    assert.ok(cols.includes("spaces:settings_json"));
    assert.ok(cols.includes("artifact_views:view_config"));

    // getMasterKeyBytes / getPublicDbActorRsaKeypair fail closed outside dev/test (e.g. staging)
    process.env["NODE_ENV"] = "staging";
    process.env["MSX_EDITION"] = "fe";
    delete process.env["MSX_MASTER_KEY"];
    delete process.env["MSX_FEDERATION_RSA_PRIVATE_KEY"];
    assert.throws(() => getMasterKeyBytes(), /MSX_MASTER_KEY/);
    assert.throws(() => getPublicDbActorRsaKeypair(), /MSX_FEDERATION_RSA_PRIVATE_KEY/);

    // s3UriToHttpsUrl restricts origins to https://openalex.s3.amazonaws.com
    assert.throws(() => s3UriToHttpsUrl("https://evil.example.com/data.gz"), /Forbidden OpenAlex S3 URL origin/);
    assert.throws(() => s3UriToHttpsUrl("http://169.254.169.254/latest/meta-data"), /Forbidden OpenAlex S3 URL origin/);
    assert.equal(
      s3UriToHttpsUrl("https://openalex.s3.amazonaws.com/data/works/part_000.gz"),
      "https://openalex.s3.amazonaws.com/data/works/part_000.gz",
    );

    // og-renderer escapes post.id
    const svg = renderPostOgSvg({ id: "1<script>alert(1)</script>", content: "Test" });
    assert.ok(!svg.includes("<script>"));
    assert.ok(svg.includes("&lt;script&gt;"));

    // npm-registry respects isStrictAirgapEnv() (MODELSCRIPT_TIER=enterprise)
    process.env["NODE_ENV"] = "test";
    process.env["GITLAB_TOKEN"] = "glpat-dummy";
    process.env["MODELSCRIPT_TIER"] = "enterprise";
    const npmApp = express();
    npmApp.use("/api/v1/npm", npmRegistryRouter(db));
    const npmRes = await request(npmApp).get("/api/v1/npm/some-external-pkg");
    delete process.env["MODELSCRIPT_TIER"];
    assert.equal(npmRes.status, 404);
  });
});
