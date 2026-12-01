// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router, type Request, type Response } from "express";
import type { LibraryDatabase } from "../database.js";
import { requireAuth, requireTokenScope } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import {
  appendKeyLogEntry,
  createDelegationStatement,
  createRegistrationChallenge,
  verifyDelegationSignature,
  verifyKeyLogChain,
  verifyProofOfPossession,
} from "../services/git-sync/key-registry.js";
import { parseSshPublicKey } from "../services/git-sync/sshsig.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const PUBLIC_SIGNING_KEY_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    fingerprint_sha256: { type: "string", required: true },
    public_key_openssh: { type: "string", required: true },
    public_key_multibase: { type: "string", required: true },
    algo: { type: "string", required: true },
    label: { type: "string", nullable: true },
    trust_level: { type: "string", required: true },
    created_at: { type: "string", required: true },
    activated_at: { type: "string", required: true },
    prev_key_id: { type: "number", nullable: true },
    rotation_proof: { type: "string", nullable: true },
  },
} as const;

const SIGNING_KEY_RECORD_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", required: true },
    public_key_multibase: { type: "string", required: true },
    public_key_openssh: { type: "string", required: true },
    fingerprint_sha256: { type: "string", required: true },
    algo: { type: "string", required: true },
    label: { type: "string", nullable: true },
    trust_level: { type: "string", required: true },
    created_at: { type: "string", required: true },
    activated_at: { type: "string", required: true },
    revoked_at: { type: "string", nullable: true },
    revoked_reason: { type: "string", nullable: true },
    prev_key_id: { type: "number", nullable: true },
    rotation_proof: { type: "string", nullable: true },
  },
} as const;

export function createSigningKeysRouter(database: LibraryDatabase): Router {
  const router = Router();
  const requireSigningScope = requireTokenScope("account:write", "signing:write");

  /**
   * GET /api/v1/users/me/signing-keys
   * Authenticated endpoint returning the current user's signing keys and strict signing policy.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/signing-keys",
      summary: "List authenticated user's signing keys",
      tags: ["signing-keys"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Authenticated user's signing keys and strict signing policy",
          schema: {
            type: "object",
            properties: {
              username: { type: "string", required: true },
              signing_verified: { type: "boolean", required: true },
              signing_policy_strict: { type: "boolean", required: true },
              keys: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    user_id: { type: "number", required: true },
                    fingerprint_sha256: { type: "string", required: true },
                    public_key_openssh: { type: "string", required: true },
                    public_key_multibase: { type: "string", required: true },
                    algo: { type: "string", required: true },
                    label: { type: "string", nullable: true },
                    trust_level: { type: "string", required: true },
                    created_at: { type: "string", required: true },
                    activated_at: { type: "string", required: true },
                    revoked_at: { type: "string", nullable: true, required: true },
                    revocation_reason: { type: "string", nullable: true, required: true },
                    prev_key_id: { type: "number", nullable: true },
                    rotation_proof: { type: "string", nullable: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
      const authUser = req.user!;
      const user = database.getUserById(authUser.id);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const keys = database.getSigningKeysForUser(user.id, false);
      const isVerified = Boolean(user.signing_verified && keys.length > 0);

      send(200, {
        username: user.username,
        signing_verified: isVerified,
        signing_policy_strict: Boolean(user.signing_policy_strict),
        keys: keys.map((k) => ({
          id: k.id,
          user_id: k.user_id,
          fingerprint_sha256: k.fingerprint_sha256,
          public_key_openssh: k.public_key_openssh,
          public_key_multibase: k.public_key_multibase,
          algo: k.algo,
          label: k.label,
          trust_level: k.trust_level,
          created_at: k.created_at,
          activated_at: k.activated_at,
          revoked_at: k.revoked_at ?? null,
          revocation_reason: k.revoked_reason ?? null,
          prev_key_id: k.prev_key_id,
          rotation_proof: k.rotation_proof,
        })),
      });
    },
  );

  /**
   * GET /api/v1/users/:username/signing-keys
   * Public inspection endpoint for verified account keys & badge info.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username/signing-keys",
      summary: "List public signing keys for a user",
      tags: ["signing-keys"],
      params: {
        type: "object",
        properties: {
          username: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "User signing keys and verification policy",
          schema: {
            type: "object",
            properties: {
              username: { type: "string", required: true },
              signing_verified: { type: "boolean", required: true },
              signing_policy_strict: { type: "boolean", required: true },
              keys: { type: "array", required: true, items: PUBLIC_SIGNING_KEY_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      const username = String(params.username || "");
      if (!username) {
        res.status(400).json({ error: "Username required" });
        return;
      }

      const user = database.getUserByUsername(username);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const keys = database.getSigningKeysForUser(user.id, false);
      const isVerified = Boolean(user.signing_verified && keys.length > 0);

      send(200, {
        username: user.username,
        signing_verified: isVerified,
        signing_policy_strict: Boolean(user.signing_policy_strict),
        keys: keys.map((k) => ({
          id: k.id,
          fingerprint_sha256: k.fingerprint_sha256,
          public_key_openssh: k.public_key_openssh,
          public_key_multibase: k.public_key_multibase,
          algo: k.algo,
          label: k.label,
          trust_level: k.trust_level,
          created_at: k.created_at,
          activated_at: k.activated_at,
          prev_key_id: k.prev_key_id,
          rotation_proof: k.rotation_proof,
        })),
      });
    },
  );

  /**
   * GET /api/v1/users/:username/signing-keys/log
   * Public transparency log for key lifecycle events.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username/signing-keys/log",
      summary: "Get public signing key transparency log for a user",
      tags: ["signing-keys"],
      params: {
        type: "object",
        properties: {
          username: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Signing key lifecycle transparency log",
          schema: {
            type: "object",
            properties: {
              username: { type: "string", required: true },
              chain_valid: { type: "boolean", required: true },
              log: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    seq: { type: "number", required: true },
                    user_id: { type: "number", required: true },
                    event: { type: "string", required: true },
                    payload_json: { type: "string", required: true },
                    prev_hash: { type: "string", required: true },
                    entry_hash: { type: "string", required: true },
                    created_at: { type: "string", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }): void => {
      const username = String(params.username || "");
      if (!username) {
        res.status(400).json({ error: "Username required" });
        return;
      }

      const user = database.getUserByUsername(username);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const log = database.getKeyLogForUser(user.id);
      const chainValid = verifyKeyLogChain(log);

      send(200, {
        username: user.username,
        chain_valid: chainValid,
        log,
      });
    },
  );

  /**
   * GET /api/v1/users/me/signing-challenge
   * Generates a nonce-based challenge for Proof of Possession (PoP).
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/signing-challenge",
      summary: "Generate a proof-of-possession signing challenge",
      tags: ["signing-keys"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireSigningScope],
      responses: {
        200: {
          description: "Signing challenge nonce",
          schema: {
            type: "object",
            properties: {
              challenge: { type: "string", required: true },
              challengeText: { type: "string", required: true },
              challengeId: { type: "string", required: true },
              expiresAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const user = req.user!;
      const challenge = createRegistrationChallenge(user.id);
      send(200, {
        challenge,
        challengeText: challenge,
        challengeId: challenge,
        expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      });
    },
  );

  /**
   * POST /api/v1/users/me/signing-keys
   * Registers a new signing key for the authenticated user with Proof of Possession.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/signing-keys",
      summary: "Register a new cryptographic signing key",
      tags: ["signing-keys"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireSigningScope],
      body: {
        type: "object",
        properties: {
          publicKeyOpenssh: { type: "string" },
          publicKeyOpenSsh: { type: "string" },
          challenge: { type: "string" },
          challengeText: { type: "string" },
          challengeId: { type: "string" },
          signature: { type: "string" },
          proofOfPossession: { type: "string" },
          label: { type: "string" },
          trustLevel: { type: "string" },
          algo: { type: "string" },
          delegation: {
            type: "object",
            properties: {
              masterKeyId: { type: "number" },
              signature: { type: "string" },
            },
          },
        },
      } as const,
      responses: {
        201: {
          description: "Signing key registered",
          schema: SIGNING_KEY_RECORD_SCHEMA,
        },
      },
    },
    ({ req, res, body, send }) => {
      const user = req.user!;
      const { label, trustLevel, delegation } = body || {};
      const publicKeyOpenssh = body?.publicKeyOpenssh || body?.publicKeyOpenSsh;
      const challenge = body?.challenge || body?.challengeText || body?.challengeId;
      const signature = body?.signature || body?.proofOfPossession;

      if (!publicKeyOpenssh || typeof publicKeyOpenssh !== "string") {
        res.status(400).json({ error: "Missing publicKeyOpenssh in body" });
        return;
      }

      let parsedKey;
      try {
        parsedKey = parseSshPublicKey(publicKeyOpenssh);
      } catch (err) {
        res.status(400).json({ error: `Invalid public key: ${err instanceof Error ? err.message : String(err)}` });
        return;
      }

      // Check if key is banned
      if (database.isSigningKeyBanned(parsedKey.fingerprintSha256)) {
        res.status(403).json({ error: "This signing key has been banned from the instance." });
        return;
      }

      // Verify Proof of Possession if signature provided
      let validPoP = false;
      if (challenge && signature) {
        const parts = String(challenge).split(":");
        if (parts[0] !== "register" || parts[1] !== String(user.id)) {
          res.status(400).json({ error: "Challenge does not match authenticated user ID" });
          return;
        }
        validPoP = verifyProofOfPossession(challenge, signature, parsedKey.rawPubkey);
        if (!validPoP) {
          res.status(400).json({ error: "Proof of possession signature failed verification" });
          return;
        }
      }

      // Check if key already registered (with anti-squatting reclamation)
      const existing = database.getSigningKeyByFingerprint(parsedKey.fingerprintSha256);
      if (existing) {
        if (existing.user_id === user.id) {
          res.status(409).json({ error: "You have already registered this signing key." });
          return;
        }
        // If previous claimant was unverified (no PoP) and current claimant provides valid PoP:
        if (existing.trust_level === "unverified_paste" && validPoP) {
          const effectiveTrustLevel = typeof trustLevel === "string" ? trustLevel : "hardware_or_cli";
          database.users.reclaimUnverifiedSigningKey({
            keyId: existing.id,
            userId: user.id,
            label: typeof label === "string" ? label.slice(0, 100) : null,
            trustLevel: effectiveTrustLevel,
          });

          appendKeyLogEntry(database, existing.user_id, "revoke", {
            keyId: existing.id,
            fingerprint: existing.fingerprint_sha256,
            reason: "unverified_squat_claimed_by_verified_owner",
          });

          appendKeyLogEntry(database, user.id, "register", {
            keyId: existing.id,
            fingerprint: existing.fingerprint_sha256,
            multibase: existing.public_key_multibase,
            label: typeof label === "string" ? label.slice(0, 100) : null,
            trustLevel: effectiveTrustLevel,
            reclaimedFromUserId: existing.user_id,
          });

          const updated = database.getSigningKeyById(existing.id)!;
          send(201, updated);
          return;
        } else {
          res.status(409).json({ error: "This signing key is already claimed by another account." });
          return;
        }
      }

      let prevKeyId: number | null = null;
      let rotationProof: string | null = null;
      let validDelegation = false;

      if (delegation && typeof delegation === "object") {
        const masterKey = database.getSigningKeyById(Number(delegation.masterKeyId));
        if (!masterKey || masterKey.user_id !== user.id || masterKey.revoked_at) {
          res.status(400).json({ error: "Master key not found or revoked" });
          return;
        }
        validDelegation = verifyDelegationSignature(
          user.id,
          masterKey.public_key_openssh,
          masterKey.fingerprint_sha256,
          parsedKey.fingerprintSha256,
          String(delegation.signature || ""),
        );
        if (!validDelegation) {
          res.status(400).json({ error: "Delegation signature verification failed" });
          return;
        }
        prevKeyId = masterKey.id;
        rotationProof = String(delegation.signature);
      }

      let effectiveTrustLevel: string;
      if (validDelegation) {
        effectiveTrustLevel = "delegated_by_master";
      } else if (validPoP) {
        effectiveTrustLevel = typeof trustLevel === "string" ? trustLevel : "hardware_or_cli";
      } else {
        effectiveTrustLevel = "unverified_paste";
      }

      const registered = database.registerSigningKey({
        userId: user.id,
        publicKeyMultibase: parsedKey.multibase,
        publicKeyOpenssh: parsedKey.openssh,
        fingerprintSha256: parsedKey.fingerprintSha256,
        algo: parsedKey.algo,
        label: typeof label === "string" ? label.slice(0, 100) : null,
        trustLevel: effectiveTrustLevel,
        prevKeyId,
        rotationProof,
      });

      // Append to transparency log
      appendKeyLogEntry(database, user.id, "register", {
        keyId: registered.id,
        fingerprint: registered.fingerprint_sha256,
        multibase: registered.public_key_multibase,
        label: registered.label,
        trustLevel: effectiveTrustLevel,
        prevKeyId,
      });

      if (prevKeyId) {
        appendKeyLogEntry(database, user.id, "delegate_device", {
          keyId: registered.id,
          masterKeyId: prevKeyId,
          fingerprint: registered.fingerprint_sha256,
          delegationProof: rotationProof,
        });
      }

      database.logAudit({
        actorId: user.id,
        action: "signing_key_registered",
        resourceType: "signing_key",
        resourceId: String(registered.id),
        details: { fingerprint: registered.fingerprint_sha256, label: registered.label },
      });

      send(201, registered);
    },
  );

  /**
   * GET /api/v1/users/me/signing-keys/:id/delegation-statement
   * Generates the deterministic delegation statement for signing offline.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/signing-keys/:id/delegation-statement",
      summary: "Generate a deterministic offline key delegation statement",
      tags: ["signing-keys"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireSigningScope],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          masterKeyId: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Deterministic delegation statement",
          schema: {
            type: "object",
            properties: {
              statement: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }): void => {
      const user = req.user!;
      const keyId = Number.parseInt(String(params.id || ""), 10);
      const masterKeyId = Number.parseInt(String(query.masterKeyId || ""), 10);
      if (!Number.isFinite(keyId) || !Number.isFinite(masterKeyId)) {
        res.status(400).json({ error: "Device key ID and masterKeyId query param required" });
        return;
      }

      const deviceKey = database.getSigningKeyById(keyId);
      const masterKey = database.getSigningKeyById(masterKeyId);
      if (!deviceKey || deviceKey.user_id !== user.id || !masterKey || masterKey.user_id !== user.id) {
        res.status(404).json({ error: "Signing key not found" });
        return;
      }

      const statement = createDelegationStatement(user.id, masterKey.fingerprint_sha256, deviceKey.fingerprint_sha256);
      send(200, { statement });
    },
  );

  /**
   * POST /api/v1/users/me/signing-keys/:id/delegate
   * Attests and links an existing device key to an authorized master key.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/signing-keys/:id/delegate",
      summary: "Delegate a device signing key to a master signing key",
      tags: ["signing-keys"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireSigningScope],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          masterKeyId: { type: "number" },
          signature: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Device signing key delegated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              key: { ...SIGNING_KEY_RECORD_SCHEMA, nullable: true, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }): void => {
      const user = req.user!;
      const keyId = Number.parseInt(String(params.id || ""), 10);
      if (!Number.isFinite(keyId)) {
        res.status(400).json({ error: "Invalid key ID" });
        return;
      }

      const deviceKey = database.getSigningKeyById(keyId);
      if (!deviceKey || deviceKey.user_id !== user.id || deviceKey.revoked_at) {
        res.status(404).json({ error: "Device signing key not found or revoked" });
        return;
      }

      const { masterKeyId, signature } = body || {};
      if (!masterKeyId || !signature) {
        res.status(400).json({ error: "Missing masterKeyId or signature" });
        return;
      }

      const masterKey = database.getSigningKeyById(Number(masterKeyId));
      if (!masterKey || masterKey.user_id !== user.id || masterKey.revoked_at) {
        res.status(400).json({ error: "Master signing key not found or revoked" });
        return;
      }

      const valid = verifyDelegationSignature(
        user.id,
        masterKey.public_key_openssh,
        masterKey.fingerprint_sha256,
        deviceKey.fingerprint_sha256,
        String(signature),
      );
      if (!valid) {
        res.status(400).json({ error: "Delegation signature verification failed" });
        return;
      }

      const updated = database.delegateSigningKey(deviceKey.id, user.id, masterKey.id, String(signature));
      if (!updated) {
        res.status(500).json({ error: "Failed to update key delegation status" });
        return;
      }

      appendKeyLogEntry(database, user.id, "delegate_device", {
        keyId: deviceKey.id,
        masterKeyId: masterKey.id,
        masterFingerprint: masterKey.fingerprint_sha256,
        deviceFingerprint: deviceKey.fingerprint_sha256,
      });

      database.logAudit({
        actorId: user.id,
        action: "signing_key_delegated",
        resourceType: "signing_key",
        resourceId: String(deviceKey.id),
        details: {
          masterKeyId: masterKey.id,
          masterFingerprint: masterKey.fingerprint_sha256,
          deviceFingerprint: deviceKey.fingerprint_sha256,
        },
      });

      send(200, { success: true, key: database.getSigningKeyById(deviceKey.id) });
    },
  );

  /**
   * POST /api/v1/users/me/signing-keys/:id/revoke
   * Revokes an active signing key.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/signing-keys/:id/revoke",
      summary: "Revoke a registered signing key",
      tags: ["signing-keys"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireSigningScope],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Signing key revoked",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              revokedId: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const user = req.user!;
      const keyId = Number.parseInt(String(params.id || ""), 10);
      if (!Number.isFinite(keyId)) {
        res.status(400).json({ error: "Invalid key ID" });
        return;
      }

      const key = database.getSigningKeyById(keyId);
      if (!key || key.user_id !== user.id) {
        res.status(404).json({ error: "Signing key not found" });
        return;
      }

      const reason = typeof body?.reason === "string" ? body.reason.slice(0, 200) : "User revoked key";
      const ok = database.revokeSigningKey(keyId, user.id, reason);
      if (!ok) {
        res.status(400).json({ error: "Key is already revoked" });
        return;
      }

      appendKeyLogEntry(database, user.id, "revoke", {
        keyId,
        fingerprint: key.fingerprint_sha256,
        reason,
      });

      database.logAudit({
        actorId: user.id,
        action: "signing_key_revoked",
        resourceType: "signing_key",
        resourceId: String(keyId),
        details: { fingerprint: key.fingerprint_sha256, reason },
      });

      send(200, { success: true, revokedId: keyId });
    },
  );

  /**
   * PUT /api/v1/users/me/signing-policy
   * Updates strict signing policy.
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/users",
      path: "/me/signing-policy",
      summary: "Update strict signing policy",
      tags: ["signing-keys"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireSigningScope],
      body: {
        type: "object",
        properties: {
          strict: { type: "boolean", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Signing policy updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              signing_policy_strict: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, send }) => {
      const user = req.user!;
      const strict = Boolean(body?.strict);
      database.setSigningPolicyStrict(user.id, strict);

      database.logAudit({
        actorId: user.id,
        action: "signing_policy_updated",
        resourceType: "user",
        resourceId: String(user.id),
        details: { strict },
      });

      send(200, { success: true, signing_policy_strict: strict });
    },
  );

  return router;
}

/**
 * Creates the public post evidence verification router.
 */
export function createPostEvidenceRouter(database: LibraryDatabase): Router {
  const router = Router();

  /**
   * GET /api/v1/posts/:postId/evidence
   * Returns cryptographic evidence (payload, proof, commit) for a post.
   */
  router.get("/:postId/evidence", (req: Request, res: Response): void => {
    const postId = String(req.params["postId"] || "");
    if (!postId) {
      res.status(400).json({ error: "Post ID required" });
      return;
    }

    const evidence = database.getSignedPostEvidence(postId);
    if (!evidence) {
      res.status(404).json({ error: "No cryptographic evidence found for this post" });
      return;
    }

    let payload: Record<string, unknown> = {};
    let proof: Record<string, unknown> = {};
    try {
      payload = JSON.parse(evidence.payload_json);
      proof = JSON.parse(evidence.proof_json);
    } catch {
      // Fallback to empty objects if stored evidence JSON is malformed
    }

    const key = evidence.key_id ? database.getSigningKeyById(evidence.key_id) : null;

    res.json({
      post_id: evidence.post_id,
      rev: evidence.rev,
      received_at: evidence.received_at,
      commit_oid: evidence.commit_oid,
      key: key
        ? {
            fingerprint_sha256: key.fingerprint_sha256,
            public_key_openssh: key.public_key_openssh,
            public_key_multibase: key.public_key_multibase,
            algo: key.algo,
            label: key.label,
          }
        : null,
      payload,
      proof,
    });
  });

  return router;
}
