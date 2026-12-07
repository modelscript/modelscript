// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import jwt from "jsonwebtoken";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import request from "supertest";

process.env["NODE_ENV"] = "test";

import { LibraryDatabase } from "../src/database.js";
import { clearPublicKeyCache, setCachedPublicKey } from "../src/middleware/activitypub.js";
import { JWT_SECRET, setAuthDatabase } from "../src/middleware/auth-middleware.js";
import { openCommonsNoPrivateContentMigration } from "../src/migrations/0009_open_commons_no_private_content.js";
import { SqliteMigrationRunner } from "../src/migrations/runner.js";
import { createInboxRouter } from "../src/routes/federation/inbox.js";
import { socialRouter } from "../src/routes/social.js";
import { usersRouter } from "../src/routes/users.js";

function signInboxRequest(
  privateKeyPem: string,
  keyId: string,
  inboxPath: string,
  host: string,
  bodyObj: Record<string, unknown>,
) {
  const bodyStr = JSON.stringify(bodyObj);
  const digest = `SHA-256=${crypto.createHash("sha256").update(bodyStr).digest("base64")}`;
  const date = new Date().toUTCString();
  const stringToSign = `(request-target): post ${inboxPath}\nhost: ${host}\ndate: ${date}\ndigest: ${digest}`;
  const signer = crypto.createSign("sha256");
  signer.update(stringToSign);
  signer.end();
  const signature = signer.sign(privateKeyPem, "base64");
  const sigHeader = `keyId="${keyId}",algorithm="rsa-sha256",headers="(request-target) host date digest",signature="${signature}"`;
  return { digest, date, sigHeader };
}

test("Open Commons: No Private/Direct/Followers Posts, DMs, or Default Visibilities", async (t) => {
  const prevEdition = process.env["MSX_EDITION"];
  delete process.env["MSX_EDITION"];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-open-commons-posts-"));
  const db = new LibraryDatabase(tmpDir);
  setAuthDatabase(db);

  const alice = db.createUser("oc_alice", "alice@oc.test", "hash", { emailVerified: true });
  const bob = db.createUser("oc_bob", "bob@oc.test", "hash", { emailVerified: true });
  const admin = db.createUser("oc_admin", "admin@oc.test", "hash", { emailVerified: true, accountType: "admin" });

  const signToken = (u: { id: number; username: string; email: string }, extra: Record<string, unknown> = {}) =>
    jwt.sign({ id: u.id, username: u.username, email: u.email, tokenVersion: 1, ...extra }, JWT_SECRET);

  const aliceToken = signToken(alice);
  const bobToken = signToken(bob);
  const adminToken = signToken(admin, { role: "admin", accountType: "admin" });

  const app = express();
  app.use(express.json());
  app.use("/api/v1/social", socialRouter(db));
  app.use("/api/v1/users", usersRouter(db));
  app.use("/", createInboxRouter(db, "https://commons.modelscript.test"));

  t.after(() => {
    if (prevEdition === undefined) {
      delete process.env["MSX_EDITION"];
    } else {
      process.env["MSX_EDITION"] = prevEdition;
    }
    clearPublicKeyCache();
    try {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  });

  await t.test(
    "1. POST /api/v1/social/posts rejects direct/followers/private with 400 and accepts public/unlisted (201)",
    async () => {
      for (const badVis of ["direct", "followers", "private"] as const) {
        const res = await request(app)
          .post("/api/v1/social/posts")
          .set("Authorization", `Bearer ${aliceToken}`)
          .send({ content: `Attempted ${badVis} post`, visibility: badVis });
        assert.equal(res.status, 400, `Expected 400 for visibility=${badVis}`);
        assert.match(String(res.body.error), /Direct, followers-only, and private posts are not supported/i);
      }

      // Reject DM payload attempts via directRecipients or DM replyVisibility
      const dmRecipientsRes = await request(app)
        .post("/api/v1/social/posts")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ content: "DM attempt", visibility: "public", directRecipients: ["oc_bob"] });
      assert.equal(dmRecipientsRes.status, 400);

      const dmReplyVisRes = await request(app)
        .post("/api/v1/social/posts")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ content: "DM reply_visibility attempt", visibility: "public", replyVisibility: "direct" });
      assert.equal(dmReplyVisRes.status, 400);

      // Accepts public and unlisted in standard (CE) mode
      const pubRes = await request(app)
        .post("/api/v1/social/posts")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ content: "Public open-commons post", visibility: "public", reply_visibility: "everyone" })
        .expect(201);
      assert.equal(pubRes.body.post.visibility, "public");

      const unlistedRes = await request(app)
        .post("/api/v1/social/posts")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ content: "Unlisted open-commons post", visibility: "unlisted", reply_visibility: "following" })
        .expect(201);
      assert.equal(unlistedRes.body.post.visibility, "unlisted");

      // Public and unlisted replies continue to work
      const replyRes = await request(app)
        .post("/api/v1/social/posts")
        .set("Authorization", `Bearer ${bobToken}`)
        .send({ content: "Public reply", reply_to_id: pubRes.body.post.id, visibility: "public" })
        .expect(201);
      assert.equal(replyRes.body.post.visibility, "public");

      // Also rejects direct/followers/private with 400 even when MSX_EDITION=fe
      process.env["MSX_EDITION"] = "fe";
      try {
        for (const badVis of ["direct", "followers", "private"] as const) {
          const feRes = await request(app)
            .post("/api/v1/social/posts")
            .set("Authorization", `Bearer ${aliceToken}`)
            .send({ content: `FE ${badVis}`, visibility: badVis });
          assert.equal(feRes.status, 400, `Expected 400 in FE mode for visibility=${badVis}`);
        }
      } finally {
        delete process.env["MSX_EDITION"];
      }
    },
  );

  await t.test(
    "2. PATCH/PUT /api/v1/social/posts/:id rejects disallowed visibilities with 400 and preserves author/admin RBAC (403)",
    async () => {
      const created = await request(app)
        .post("/api/v1/social/posts")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ content: "Editable open post", visibility: "public" })
        .expect(201);
      const postId = created.body.post.id;

      // Non-author edit rejected with 403 (even if disallowed visibility is also supplied)
      await request(app)
        .patch(`/api/v1/social/posts/${postId}`)
        .set("Authorization", `Bearer ${bobToken}`)
        .send({ content: "Bob hijack attempt", visibility: "public" })
        .expect(403);

      await request(app)
        .patch(`/api/v1/social/posts/${postId}`)
        .set("Authorization", `Bearer ${bobToken}`)
        .send({ content: "Bob hijack with direct", visibility: "direct" })
        .expect(403);

      // Author attempting to update visibility to direct/followers/private is rejected with 400
      for (const badVis of ["direct", "followers", "private"] as const) {
        const patchRes = await request(app)
          .patch(`/api/v1/social/posts/${postId}`)
          .set("Authorization", `Bearer ${aliceToken}`)
          .send({ visibility: badVis });
        assert.equal(patchRes.status, 400, `Expected 400 on PATCH visibility=${badVis}`);

        const putRes = await request(app)
          .put(`/api/v1/social/posts/${postId}`)
          .set("Authorization", `Bearer ${aliceToken}`)
          .send({ visibility: badVis });
        assert.equal(putRes.status, 400, `Expected 400 on PUT visibility=${badVis}`);
      }

      // Author can update between public and unlisted
      const toUnlisted = await request(app)
        .patch(`/api/v1/social/posts/${postId}`)
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ visibility: "unlisted", content: "Updated unlisted post" })
        .expect(200);
      assert.equal(toUnlisted.body.post.visibility, "unlisted");

      // Admin can edit as well (write RBAC preserved)
      const adminEdit = await request(app)
        .patch(`/api/v1/social/posts/${postId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ visibility: "public", content: "Admin moderated public post" })
        .expect(200);
      assert.equal(adminEdit.body.post.visibility, "public");

      // Non-author cannot delete
      await request(app)
        .delete(`/api/v1/social/posts/${postId}`)
        .set("Authorization", `Bearer ${bobToken}`)
        .expect(403);
    },
  );

  await t.test(
    "3. PUT /api/v1/users/me rejects direct/followers/private default_post_visibility with 400 and accepts public/unlisted",
    async () => {
      for (const badVis of ["direct", "followers", "private"] as const) {
        const res = await request(app)
          .put("/api/v1/users/me")
          .set("Authorization", `Bearer ${aliceToken}`)
          .send({ default_post_visibility: badVis });
        assert.equal(res.status, 400, `Expected 400 for default_post_visibility=${badVis}`);

        const camelRes = await request(app)
          .put("/api/v1/users/me")
          .set("Authorization", `Bearer ${aliceToken}`)
          .send({ defaultPostVisibility: badVis });
        assert.equal(camelRes.status, 400, `Expected 400 for defaultPostVisibility=${badVis}`);
      }

      await request(app)
        .put("/api/v1/users/me")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ default_post_visibility: "unlisted" })
        .expect(200);

      const privAfterUnlisted = await request(app)
        .get("/api/v1/users/me/privacy")
        .set("Authorization", `Bearer ${aliceToken}`)
        .expect(200);
      assert.equal(privAfterUnlisted.body.default_post_visibility, "unlisted");

      await request(app)
        .put("/api/v1/users/me")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ default_post_visibility: "public" })
        .expect(200);
    },
  );

  await t.test(
    "4. Federation inbox drops incoming non-public/direct/followers-only ActivityPub Notes across all editions",
    async () => {
      const { publicKey: remotePub, privateKey: remotePriv } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      const remoteActor = "https://remote-dm.example.org/users/mallory";
      const remoteKeyId = `${remoteActor}#main-key`;
      clearPublicKeyCache();
      setCachedPublicKey(remoteActor, remotePub);

      const sendSignedCreate = async (
        noteId: string,
        to: string[],
        cc: string[],
        extra: Record<string, unknown> = {},
      ) => {
        const payload = {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: `${noteId}/activity`,
          type: "Create",
          actor: remoteActor,
          to,
          cc,
          object: {
            id: noteId,
            type: "Note",
            attributedTo: remoteActor,
            content: `<p>Note ${noteId}</p>`,
            to,
            cc,
            ...extra,
          },
        };
        const { digest, date, sigHeader } = signInboxRequest(remotePriv, remoteKeyId, "/inbox", "127.0.0.1", payload);
        return request(app)
          .post("/inbox")
          .set("Host", "127.0.0.1")
          .set("Date", date)
          .set("Digest", digest)
          .set("Signature", sigHeader)
          .set("Content-Type", "application/activity+json")
          .send(payload);
      };

      const dmNoteId = "https://remote-dm.example.org/notes/dm-1";
      const dmRes = await sendSignedCreate(dmNoteId, ["https://commons.modelscript.test/users/oc_alice"], []);
      assert.equal(dmRes.status, 202);
      assert.equal(db.getPostByApId(dmNoteId), undefined, "Direct DM Note must not be persisted");

      const followersNoteId = "https://remote-dm.example.org/notes/followers-1";
      const folRes = await sendSignedCreate(followersNoteId, [`${remoteActor}/followers`], []);
      assert.equal(folRes.status, 202);
      assert.equal(db.getPostByApId(followersNoteId), undefined, "Followers-only Note must not be persisted");

      const publicNoteId = "https://remote-dm.example.org/notes/public-1";
      const pubRes = await sendSignedCreate(
        publicNoteId,
        ["https://www.w3.org/ns/activitystreams#Public"],
        [`${remoteActor}/followers`],
      );
      assert.equal(pubRes.status, 202);
      assert.equal(db.getPostByApId(publicNoteId)?.visibility, "public");

      const unlistedNoteId = "https://remote-dm.example.org/notes/unlisted-1";
      const unlRes = await sendSignedCreate(
        unlistedNoteId,
        [`${remoteActor}/followers`],
        ["https://www.w3.org/ns/activitystreams#Public"],
      );
      assert.equal(unlRes.status, 202);
      assert.equal(db.getPostByApId(unlistedNoteId)?.visibility, "unlisted");
    },
  );

  await t.test(
    "5. Migration 0009_open_commons_no_private_content normalizes legacy private/direct/followers rows to open-read",
    () => {
      // Seed legacy private/direct/followers posts, private/internal spaces, private space channels, and user defaults
      const legacyPrivatePost = db.createPost(
        alice.id,
        "Legacy private post",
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
        undefined,
        "private",
      );
      const legacyDirectPost = db.createPost(
        alice.id,
        "Legacy direct post",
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
        undefined,
        "direct",
      );
      const legacyFollowersPost = db.createPost(
        alice.id,
        "Legacy followers post",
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
        undefined,
        "followers",
      );
      const unlistedPost = db.createPost(
        alice.id,
        "Unlisted post stays unlisted",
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
        undefined,
        "unlisted",
      );

      const privSpace = db.createSpace({
        slug: "legacy-priv-space",
        name: "Legacy Private Space",
        ownerType: "user",
        userId: alice.id,
        creatorUserId: alice.id,
        visibility: "public",
      });
      const intSpace = db.createSpace({
        slug: "legacy-int-space",
        name: "Legacy Internal Space",
        ownerType: "user",
        userId: alice.id,
        creatorUserId: alice.id,
        visibility: "public",
      });
      db.db.prepare(`UPDATE spaces SET visibility = 'private' WHERE id = ?`).run(privSpace.id);
      db.db.prepare(`UPDATE spaces SET visibility = 'internal' WHERE id = ?`).run(intSpace.id);

      const channel = db.createSpaceChannel({
        spaceId: privSpace.id,
        slug: "legacy-secret-chan",
        name: "Secret Channel",
        isPrivate: true,
      });
      db.db.prepare(`UPDATE space_channels SET is_private = 1 WHERE id = ?`).run(channel.id);

      db.db.prepare(`UPDATE users SET default_post_visibility = 'direct' WHERE id = ?`).run(alice.id);
      db.db.prepare(`UPDATE users SET default_post_visibility = 'followers' WHERE id = ?`).run(bob.id);
      db.db.prepare(`UPDATE users SET default_post_visibility = 'unlisted' WHERE id = ?`).run(admin.id);

      // Re-run migration 0009 by clearing its ledger entry and invoking SqliteMigrationRunner
      db.db
        .prepare(`DELETE FROM _modelscript_migrations WHERE name = ?`)
        .run(openCommonsNoPrivateContentMigration.name);
      const runner = new SqliteMigrationRunner(db.db);
      const res = runner.runPendingSync([openCommonsNoPrivateContentMigration], { skipBackup: true, silent: true });
      assert.equal(res.appliedCount, 1);

      const postVis = (id: number | string) =>
        (db.db.prepare(`SELECT visibility FROM posts WHERE id = ?`).get(String(id)) as { visibility: string })
          .visibility;
      assert.equal(postVis(legacyPrivatePost.id), "public");
      assert.equal(postVis(legacyDirectPost.id), "public");
      assert.equal(postVis(legacyFollowersPost.id), "public");
      assert.equal(postVis(unlistedPost.id), "unlisted");

      const spaceVis = (id: string) =>
        (db.db.prepare(`SELECT visibility FROM spaces WHERE id = ?`).get(id) as { visibility: string }).visibility;
      assert.equal(spaceVis(privSpace.id), "public");
      assert.equal(spaceVis(intSpace.id), "public");

      const chanRow = db.db.prepare(`SELECT is_private FROM space_channels WHERE id = ?`).get(channel.id) as {
        is_private: number;
      };
      assert.equal(chanRow.is_private, 0);

      const userVis = (id: number) =>
        (
          db.db.prepare(`SELECT default_post_visibility FROM users WHERE id = ?`).get(id) as {
            default_post_visibility: string;
          }
        ).default_post_visibility;
      assert.equal(userVis(alice.id), "public");
      assert.equal(userVis(bob.id), "public");
      assert.equal(userVis(admin.id), "unlisted");
    },
  );
});
