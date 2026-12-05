// SPDX-License-Identifier: AGPL-3.0-or-later

import jwt from "jsonwebtoken";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { compressEmbedPayload, type UniversalEmbedPayload } from "@modelscript/embed";
import { createApp } from "../src/app.js";
import { LibraryDatabase } from "../src/database.js";
import { JWT_SECRET } from "../src/middleware/auth-middleware.js";
import { createSignedEmbedToken, renderStandaloneEmbedBundle } from "../src/routes/oembed.js";

test("Universal oEmbed Provider Route (/api/v1/oembed)", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oembed-test-"));
  const db = new LibraryDatabase(tmpDir);
  const app = createApp({ database: db });

  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await t.test("Missing url returns 400", async () => {
    const res = await request(app).get("/api/v1/oembed");
    assert.strictEqual(res.status, 400);
    assert.ok(res.body.error);
  });

  await t.test("Unsupported format returns 501", async () => {
    const res = await request(app).get("/api/v1/oembed?url=https://modelscript.org&format=xml");
    assert.strictEqual(res.status, 501);
  });

  await t.test("Valid compressed ModelScript embed URL returns rich oEmbed payload", async () => {
    const payload: UniversalEmbedPayload = {
      v: 1,
      lang: "modelica",
      title: "RLC Transient Circuit",
      code: "model RLC ... end RLC;",
      view: "diagram",
      anchor: { elementId: "R1", kind: "component" },
    };
    const token = compressEmbedPayload(payload);
    const targetUrl = `https://modelscript.org/embed/editor#m=${token}`;

    const res = await request(app)
      .get(`/api/v1/oembed?url=${encodeURIComponent(targetUrl)}&maxwidth=640&maxheight=400`)
      .expect(200);

    assert.strictEqual(res.body.type, "rich");
    assert.strictEqual(res.body.version, "1.0");
    assert.strictEqual(res.body.provider_name, "ModelScript Network");
    assert.strictEqual(res.body.title, "RLC Transient Circuit (R1)");
    assert.strictEqual(res.body.width, 640);
    assert.strictEqual(res.body.height, 400);
    assert.ok(res.body.html.includes("<iframe"));
    assert.ok(res.body.html.includes(`m=${token}`));
  });

  await t.test("Social post URL returns post title and iframe embed snippet", async () => {
    // Seed a user and post
    const user = db.createUser("engineer_alice", "alice@example.com", "hash", "Alice Engineer");
    const post = db.createPost(user.id, "High-Voltage EMT Inverter Simulation", undefined, undefined);

    const postUrl = `https://modelscript.org/p/${post.id}`;
    const res = await request(app)
      .get(`/api/v1/oembed?url=${encodeURIComponent(postUrl)}`)
      .expect(200);

    assert.strictEqual(res.body.type, "rich");
    assert.strictEqual(res.body.title, "High-Voltage EMT Inverter Simulation");
    assert.strictEqual(res.body.author_name, "engineer_alice");
    assert.ok(res.body.html.includes("<iframe"));
  });

  await t.test("GET /api/v1/social/posts/:id/card returns OpenGraph & Twitter Card HTML", async () => {
    const user = db.createUser("cad_guru", "guru@example.com", "hash");
    const post = db.createPost(user.id, "Planetary Gearbox CAD Model", undefined, undefined);

    const cardRes = await request(app).get(`/api/v1/social/posts/${post.id}/card`).expect(200);

    assert.ok(cardRes.text.includes('<meta property="og:title" content="Planetary Gearbox CAD Model">'));
    assert.ok(cardRes.text.includes('<meta name="twitter:card" content="summary_large_image">'));
    assert.ok(cardRes.text.includes('rel="alternate" type="application/json+oembed"'));

    // Bot crawler request to /posts/:id should redirect to /card
    const botRes = await request(app)
      .get(`/api/v1/social/posts/${post.id}`)
      .set("User-Agent", "Twitterbot/1.0")
      .expect(302);

    assert.strictEqual(botRes.headers.location, `/api/v1/social/posts/${post.id}/card`);
  });

  await t.test(
    "GET /api/v1/embed.js and renderStandaloneEmbedBundle send structured simulate options and parentOrigin",
    async () => {
      const embedRes = await request(app).get("/api/v1/embed.js").expect(200);
      assert.match(String(embedRes.headers["content-type"]), /javascript/);
      assert.ok(embedRes.text.includes("ModelScriptEmbed") || embedRes.text.includes("modelscript-editor"));

      const fallbackBundle = renderStandaloneEmbedBundle("https://modelscript.net");
      assert.ok(fallbackBundle.includes('type: "TRIGGER_SIMULATE", options: options || {}'));
      assert.ok(fallbackBundle.includes('params.set("parentOrigin", window.location.origin)'));
      assert.ok(!fallbackBundle.includes('params.set("embed_token"'));
      assert.ok(fallbackBundle.includes("#embed_token="));

      // Execute standalone bundle _buildUrl() to confirm embed_token is placed in hash fragment, not query string
      const attrs: Record<string, string> = {
        "artifact-id": "42",
        "embed-token": "tok+with/chars=1",
        view: "diagram",
      };
      const sandbox: Record<string, unknown> = {
        HTMLElement: class {
          attachShadow() {
            return {};
          }
          getAttribute(name: string) {
            return attrs[name] ?? null;
          }
        },
        window: {
          location: { origin: "https://docs.example.com", href: "https://docs.example.com/guide" },
          addEventListener() {},
          removeEventListener() {},
        },
        URL,
        URLSearchParams,
        encodeURIComponent,
      };
      sandbox["globalThis"] = sandbox;
      vm.runInNewContext(fallbackBundle, sandbox);
      const embedApi = (sandbox["window"] as Record<string, unknown>)["ModelScriptEmbed"] as {
        ModelScriptViewerElement: { new (): { _buildUrl(): string } };
      };
      const builtUrl = new URL(new embedApi.ModelScriptViewerElement()._buildUrl());
      assert.strictEqual(builtUrl.searchParams.get("fromArtifact"), "42");
      assert.strictEqual(builtUrl.searchParams.has("embed_token"), false);
      assert.strictEqual(builtUrl.hash, `#embed_token=${encodeURIComponent("tok+with/chars=1")}`);
    },
  );

  await t.test(
    "POST /api/v1/artifacts/:id/embed-token emits #embed_token= in hash fragment and GET /oembed accepts ?embed_token= query auth",
    async () => {
      const owner = db.createUser("embed_owner", "embed_owner@example.com", "hash", "Embed Owner");
      const ownerToken = jwt.sign(
        { id: owner.id, username: owner.username, email: owner.email, tokenVersion: 1 },
        JWT_SECRET,
      );
      const artId = db.createArtifactView(
        owner.id,
        "modelica-code",
        "inline",
        JSON.stringify({ code: "model PrivateModel end PrivateModel;", visibility: "private" }),
        "Private Embed Artifact",
      );

      const tokenRes = await request(app)
        .post(`/api/v1/artifacts/${artId}/embed-token`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ ttlSeconds: 3600 })
        .expect(201);

      const emittedUrl = new URL(tokenRes.body.embedUrl as string, "https://modelscript.org");
      assert.strictEqual(emittedUrl.pathname, "/embed/editor");
      assert.strictEqual(emittedUrl.searchParams.get("fromArtifact"), String(artId));
      assert.strictEqual(emittedUrl.searchParams.has("embed_token"), false);
      assert.strictEqual(emittedUrl.hash, `#embed_token=${encodeURIComponent(tokenRes.body.embedToken as string)}`);

      // GET /api/v1/oembed continues to accept embed_token query param for authorization
      const followersPost = db.createPost(
        owner.id,
        "Followers-only model post",
        artId,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "followers",
      );
      const signedToken = createSignedEmbedToken({
        artifactId: String(followersPost.id),
        exp: Date.now() + 60_000,
      });

      const oembedRes = await request(app)
        .get(
          `/api/v1/oembed?url=${encodeURIComponent(`https://modelscript.org/p/${followersPost.id}`)}&embed_token=${encodeURIComponent(signedToken)}`,
        )
        .expect(200);
      assert.ok(oembedRes.body.html.includes("<iframe"));
      assert.ok(!oembedRes.body.html.includes("?embed_token="));
      assert.ok(!oembedRes.body.html.includes("&embed_token="));

      // Fallback oEmbed URL must also move any embed_token out of query string into hash fragment
      const fallbackRes = await request(app)
        .get(
          `/api/v1/oembed?url=${encodeURIComponent(`https://modelscript.org/embed/editor?embed_token=${encodeURIComponent(signedToken)}`)}`,
        )
        .expect(200);
      assert.ok(!fallbackRes.body.html.includes("?embed_token="));
      assert.ok(!fallbackRes.body.html.includes("&embed_token="));
      assert.ok(fallbackRes.body.html.includes(`#embed_token=${encodeURIComponent(signedToken)}`));
    },
  );
});
