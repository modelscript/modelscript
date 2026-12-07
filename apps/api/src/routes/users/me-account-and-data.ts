// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import { Router as createRouter, type Request, type Response, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { defaultArchiveExportLimiter } from "../../middleware/archive-limiter.js";
import { extractTokenFromRequest, requireAuth, verifySessionJwt } from "../../middleware/auth-middleware.js";
import { authRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { ArchiveQueue, defaultArchiveQueue } from "../../services/archive-queue.js";
import type { FederationWorker } from "../../services/federation-worker.js";
import { gatherUserDataBundle, generateUserArchiveZip } from "../../services/user-archive.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { assertSafePublicUrl, safePublicFetch } from "../../util/ssrf.js";
import { verifyTotpCodeAsync } from "../../util/totp.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  getRequestBaseUrl,
  hasMatchingOrcidResearcherUrl,
  hasMatchingRelMeTag,
  isSafeProfileUrl,
  isScopedApiToken,
  isValidOrcidChecksum,
  requireAccountWriteScope,
  resolveUserActorUrl,
} from "./user-helpers.js";

const PROFILE_FIELD_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    value: { type: "string", required: true },
    verified_at: { type: "string", nullable: true },
  },
} as const;

const VERIFIED_PROFILE_FIELD_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    value: { type: "string", required: true },
    verified_at: { type: "string", required: true, nullable: true },
  },
} as const;

const MODERATION_LIST_USER_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string", required: true, nullable: true },
    avatar_url: { type: "string", required: true, nullable: true },
    remote_domain: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
  },
} as const;

const ACCOUNT_WARNING_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    target_user_id: { type: "number", required: true },
    actor_id: { type: "number", nullable: true },
    moderator_id: { type: "number", nullable: true },
    action: {
      type: "string",
      enum: ["none", "disable", "mark_statuses_sensitive", "delete_statuses", "silence", "suspend", "warn"] as const,
      required: true,
    },
    text: { type: "string", required: true },
    rule_ids: { type: "array", required: true, items: { type: "number" } },
    post_ids: { type: "array", items: { type: "number" } },
    report_id: { type: "number", nullable: true },
    acknowledged_at: { type: "string", nullable: true },
    created_at: { type: "string", required: true },
    actor_username: { type: "string", nullable: true },
    moderator_username: { type: "string", nullable: true },
    target_username: { type: "string", nullable: true },
  },
} as const;

const PUSH_SUBSCRIPTION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", required: true },
    endpoint: { type: "string", required: true },
    p256dh: { type: "string", required: true },
    auth: { type: "string", required: true },
    alerts: { type: "object", required: true, properties: {}, additionalProperties: { type: "boolean" } },
    policy: { type: "string", enum: ["all", "followed", "follower", "none"] as const, required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

const ARCHIVE_JOB_STATUS_SCHEMA = {
  type: "object",
  nullable: true,
  properties: {
    id: { type: "string", required: true },
    status: { type: "string", enum: ["queued", "processing", "completed", "failed"] as const, required: true },
    format: { type: "string", enum: ["zip", "json"] as const, required: true },
    queuePosition: { type: "number" },
    createdAt: { type: "string", required: true },
    startedAt: { type: "string" },
    completedAt: { type: "string" },
    expiresAt: { type: "string" },
    fileSizeBytes: { type: "number" },
    error: { type: "string" },
    downloadUrl: { type: "string" },
    concurrency: { type: "number", required: true },
  },
} as const;

const NUMERIC_ID_PARAM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
  },
} as const;

interface SensitiveAuthBody {
  password?: unknown;
  totpCode?: unknown;
  confirmUsername?: unknown;
}

/**
 * Verifies password, TOTP (if 2FA is enabled), or SSO username confirmation
 * before executing irreversible account actions (`move` or `delete`).
 */
async function verifySensitiveAccountAuth(
  database: LibraryDatabase,
  userId: number,
  username: string,
  rawBody: unknown,
  action: "migrate" | "delete",
  res: Response,
): Promise<boolean> {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as SensitiveAuthBody;

  const passwordHash = database.getPasswordHash(userId);
  if (passwordHash) {
    const password = body.password;
    if (typeof password !== "string" || !password || Buffer.byteLength(password, "utf8") > 72) {
      res.status(400).json({ error: `Current password is required to ${action} your account` });
      return false;
    }
    if (!(await bcrypt.compare(password, passwordHash))) {
      res.status(401).json({ error: "Incorrect password" });
      return false;
    }
  }

  const state2FA = database.getUser2FAState(userId);
  const has2FA = Boolean(state2FA?.totp_enabled && state2FA.totp_secret);
  if (has2FA && state2FA?.totp_secret) {
    const totpCode = typeof body.totpCode === "string" ? body.totpCode.trim() : "";
    if (!totpCode) {
      res.status(401).json({ error: `Two-factor authentication code is required to ${action} your account` });
      return false;
    }
    if (
      !(await verifyTotpCodeAsync(state2FA.totp_secret, totpCode, {
        preventReplay: process.env["NODE_ENV"] !== "test",
      }))
    ) {
      res.status(401).json({ error: "Invalid two-factor authentication code" });
      return false;
    }
  }

  if (!passwordHash && !has2FA) {
    const confirmUsername = typeof body.confirmUsername === "string" ? body.confirmUsername.trim() : "";
    if (!confirmUsername || confirmUsername.toLowerCase() !== username.toLowerCase()) {
      res.status(400).json({ error: `Username confirmation is required to ${action} your account` });
      return false;
    }
  }

  return true;
}

export function createMeAccountAndDataRouter(
  database: LibraryDatabase,
  worker?: FederationWorker,
  archiveQueue: ArchiveQueue = defaultArchiveQueue,
): Router {
  const router = createRouter();

  /**
   * PUT /api/v1/users/me
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/users",
      path: "/me",
      summary: "Update authenticated user profile and privacy settings",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          display_name: { type: "string" },
          bio: { type: "string" },
          location: { type: "string" },
          website: { type: "string" },
          avatar_url: { type: "string" },
          banner_url: { type: "string" },
          discoverable: { type: "boolean" },
          indexable: { type: "boolean" },
          locked: { type: "boolean" },
          default_post_visibility: { type: "string" },
          also_known_as: { type: "array", items: { type: "string" } },
          alsoKnownAs: { type: "array", items: { type: "string" } },
          profile_fields: { type: "array", items: PROFILE_FIELD_SCHEMA },
          profileFields: { type: "array", items: PROFILE_FIELD_SCHEMA },
        },
      } as const,
      responses: {
        200: {
          description: "Profile updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      if (isScopedApiToken(req)) {
        res.status(403).json({ error: "Restricted personal access tokens cannot update user profiles" });
        return;
      }
      const userId = req.user!.id;
      const {
        display_name,
        bio,
        location,
        website,
        avatar_url,
        banner_url,
        discoverable,
        indexable,
        locked,
        default_post_visibility,
        also_known_as,
        alsoKnownAs,
        profile_fields,
        profileFields,
      } = body ?? {};

      if (!isSafeProfileUrl(website) || !isSafeProfileUrl(avatar_url) || !isSafeProfileUrl(banner_url)) {
        res.status(400).json({ error: "Profile URLs must use http://, https://, or a relative path" });
        return;
      }

      const rawDefaultPostVisibility =
        default_post_visibility !== undefined
          ? default_post_visibility
          : (body as Record<string, unknown> | undefined)?.["defaultPostVisibility"];
      let validatedDefaultPostVisibility: "public" | "unlisted" | undefined;
      if (rawDefaultPostVisibility !== undefined) {
        if (typeof rawDefaultPostVisibility !== "string") {
          res.status(400).json({
            error:
              "Direct, followers-only, and private posts are not supported; default_post_visibility must be public or unlisted.",
          });
          return;
        }
        const normalizedDefaultVis = rawDefaultPostVisibility.trim().toLowerCase();
        if (normalizedDefaultVis !== "public" && normalizedDefaultVis !== "unlisted") {
          res.status(400).json({
            error:
              "Direct, followers-only, and private posts are not supported; default_post_visibility must be public or unlisted.",
          });
          return;
        }
        validatedDefaultPostVisibility = normalizedDefaultVis;
      }

      const rawFields = profile_fields !== undefined ? profile_fields : profileFields;
      const rawAliases = also_known_as !== undefined ? also_known_as : alsoKnownAs;

      database.updateProfile(userId, {
        display_name: typeof display_name === "string" ? display_name.slice(0, 100) : display_name,
        bio: typeof bio === "string" ? bio.slice(0, 1000) : bio,
        location: typeof location === "string" ? location.slice(0, 100) : location,
        website,
        avatar_url,
        banner_url,
        discoverable: typeof discoverable === "boolean" ? discoverable : undefined,
        indexable: typeof indexable === "boolean" ? indexable : undefined,
        locked: typeof locked === "boolean" ? locked : undefined,
        default_post_visibility: validatedDefaultPostVisibility,
        also_known_as: Array.isArray(rawAliases) ? rawAliases.map(String) : undefined,
        profile_fields: Array.isArray(rawFields) ? rawFields : undefined,
      });

      // Broadcast Update(Person) to remote followers if federated
      const fedInfo = database.getUserFederationInfo(userId);
      const updatedUser = database.getUserById(userId);
      if (fedInfo?.actor_url && updatedUser) {
        let parsedFields: Array<{ name: string; value: string; verified_at?: string | null }> = [];
        try {
          if (fedInfo.profile_fields) {
            parsedFields = JSON.parse(fedInfo.profile_fields);
          }
        } catch {
          // Ignore malformed profile_fields JSON
        }
        let parsedAliases: string[] = [];
        try {
          if (fedInfo.also_known_as) {
            parsedAliases = JSON.parse(fedInfo.also_known_as);
          }
        } catch {
          // Ignore malformed also_known_as JSON
        }
        const updatePersonActivity = {
          "@context": [
            "https://www.w3.org/ns/activitystreams",
            "https://w3id.org/security/v1",
            {
              manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
              discoverable: "toot:discoverable",
              indexable: "toot:indexable",
              alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
              schema: "http://schema.org#",
              PropertyValue: "schema:PropertyValue",
              value: "schema:value",
            },
          ],
          id: `${fedInfo.actor_url}#update-${Date.now()}`,
          type: "Update",
          actor: fedInfo.actor_url,
          to: ["https://www.w3.org/ns/activitystreams#Public"],
          cc: [`${fedInfo.actor_url}/followers`],
          object: {
            id: fedInfo.actor_url,
            type: updatedUser.account_type === "bot" ? "Service" : "Person",
            preferredUsername: updatedUser.username,
            name: updatedUser.display_name || updatedUser.username,
            summary: updatedUser.bio || "",
            manuallyApprovesFollowers: Boolean(fedInfo.locked),
            discoverable: fedInfo.discoverable === undefined ? true : Boolean(fedInfo.discoverable),
            indexable: fedInfo.indexable === undefined ? true : Boolean(fedInfo.indexable),
            ...(parsedAliases.length > 0 ? { alsoKnownAs: parsedAliases } : {}),
            ...(parsedFields.length > 0
              ? {
                  attachment: parsedFields.map((f) => ({
                    type: "PropertyValue",
                    name: f.name,
                    value: f.value,
                    ...(f.verified_at ? { verified_at: f.verified_at } : {}),
                  })),
                }
              : {}),
          },
        };
        if (worker) {
          worker.enqueueActivityBroadcast(updatePersonActivity, userId);
        }
      }

      send(200, { success: true });
    },
  );

  /**
   * GET /api/v1/users/me/privacy
   * Returns current account privacy, discovery, follow lock, post visibility, verified profile fields, and ActivityPub migration state.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/privacy",
      summary: "Get authenticated user's privacy and federation settings",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Privacy and federation settings",
          schema: {
            type: "object",
            properties: {
              discoverable: { type: "boolean", required: true },
              indexable: { type: "boolean", required: true },
              locked: { type: "boolean", required: true },
              default_post_visibility: { type: "string", required: true },
              profile_fields: { type: "array", required: true, items: PROFILE_FIELD_SCHEMA },
              also_known_as: { type: "array", required: true, items: { type: "string" } },
              moved_to_actor_url: { type: "string", required: true, nullable: true },
              actor_url: { type: "string", required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const userId = req.user!.id;
      const fedInfo = database.getUserFederationInfo(userId);
      if (!fedInfo) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      let profileFields: Array<{ name: string; value: string; verified_at?: string | null }> = [];
      let alsoKnownAs: string[] = [];
      try {
        if (fedInfo.profile_fields) {
          const parsed = JSON.parse(fedInfo.profile_fields);
          if (Array.isArray(parsed)) profileFields = parsed;
        }
      } catch {
        // Ignore malformed profile_fields JSON
      }
      try {
        if (fedInfo.also_known_as) {
          const parsed = JSON.parse(fedInfo.also_known_as);
          if (Array.isArray(parsed)) alsoKnownAs = parsed.map(String);
        }
      } catch {
        // Ignore malformed also_known_as JSON
      }

      const currentUser = database.getUserById(userId);
      const resolvedActorUrl = resolveUserActorUrl(
        req,
        currentUser?.username || req.user!.username,
        fedInfo.actor_url,
        currentUser?.remote_domain,
      );

      send(200, {
        discoverable: fedInfo.discoverable !== undefined ? Boolean(fedInfo.discoverable) : true,
        indexable: fedInfo.indexable !== undefined ? Boolean(fedInfo.indexable) : true,
        locked: Boolean(fedInfo.locked),
        default_post_visibility: fedInfo.default_post_visibility === "unlisted" ? "unlisted" : "public",
        profile_fields: profileFields,
        also_known_as: alsoKnownAs,
        moved_to_actor_url: fedInfo.moved_to_actor_url ?? null,
        actor_url: resolvedActorUrl || null,
      });
    },
  );

  /**
   * GET /api/v1/users/me/blocked
   * Lists accounts blocked by the authenticated user.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/blocked",
      summary: "List blocked accounts",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Blocked user accounts",
          schema: {
            type: "object",
            properties: {
              blocked: { type: "array", required: true, items: MODERATION_LIST_USER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const blocked = database.getBlockedUsersDetailed(req.user!.id);
      send(200, { blocked });
    },
  );

  /**
   * GET /api/v1/users/me/muted
   * Lists accounts muted by the authenticated user.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/muted",
      summary: "List muted accounts",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Muted user accounts",
          schema: {
            type: "object",
            properties: {
              muted: { type: "array", required: true, items: MODERATION_LIST_USER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const muted = database.getMutedUsersDetailed(req.user!.id);
      send(200, { muted });
    },
  );

  /**
   * POST /api/v1/users/me/verify-fields
   * Verifies profile metadata fields via rel="me" link backlink check or ORCID identifier validation.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/verify-fields",
      summary: "Verify profile metadata fields",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      body: {
        type: "object",
        properties: {
          profile_fields: { type: "array", items: PROFILE_FIELD_SCHEMA },
        },
      } as const,
      responses: {
        200: {
          description: "Verification results for profile fields",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              profile_fields: { type: "array", required: true, items: VERIFIED_PROFILE_FIELD_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }) => {
      const userId = req.user!.id;
      const user = database.getUserById(userId);
      const fedInfo = database.getUserFederationInfo(userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      let fields: Array<{ name: string; value: string; verified_at?: string | null | undefined }> = [];
      try {
        if (Array.isArray(body?.profile_fields)) {
          fields = body.profile_fields;
        } else if (fedInfo?.profile_fields) {
          fields = JSON.parse(fedInfo.profile_fields);
        }
      } catch {
        fields = [];
      }

      const baseUrl = getRequestBaseUrl(req);
      const actorUrl = resolveUserActorUrl(req, user.username, fedInfo?.actor_url, user.remote_domain);
      const profilePageUrl = `${baseUrl}/@${user.username}`;
      const canonicalProfileUrl = `${baseUrl}/users/${user.username}`;
      const targetProfileUrls = [actorUrl, profilePageUrl, canonicalProfileUrl].filter(Boolean);
      const orcidRegex = /^(?:https?:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dX])$/i;

      const rawCandidates = fields.slice(0, 8);
      const verifiedResults = await Promise.all(
        rawCandidates.map(async (field) => {
          const name = String(field.name || "")
            .trim()
            .slice(0, 64);
          const value = String(field.value || "")
            .trim()
            .slice(0, 512);
          if (!name || !value) return null;

          let verifiedAt: string | null = null;

          // 1. Check ORCID format, ISO 7064 (MOD 11-2) checksum, and public backlink
          const orcidMatch = orcidRegex.exec(value);
          if (orcidMatch) {
            const orcidId = orcidMatch[1]!.toUpperCase();
            if (isValidOrcidChecksum(orcidId)) {
              let orcidVerified = false;
              try {
                const apiResp = await safePublicFetch(`https://pub.orcid.org/v3.0/${orcidId}/researcher-urls`, {
                  headers: { Accept: "application/json" },
                });
                if (apiResp.ok) {
                  const payload = (await apiResp.json()) as unknown;
                  if (hasMatchingOrcidResearcherUrl(payload, targetProfileUrls)) {
                    orcidVerified = true;
                  }
                }
              } catch {
                // Network or SSRF rejection falls through to HTML check / unverified
              }

              if (!orcidVerified) {
                try {
                  const pageResp = await safePublicFetch(`https://orcid.org/${orcidId}`, {
                    headers: { Accept: "text/html,application/xhtml+xml" },
                  });
                  if (pageResp.ok) {
                    const fullText = await pageResp.text();
                    const html = fullText.slice(0, 512 * 1024);
                    if (hasMatchingRelMeTag(html, targetProfileUrls)) {
                      orcidVerified = true;
                    }
                  }
                } catch {
                  // Network or SSRF rejection leaves verifiedAt null
                }
              }

              if (orcidVerified) {
                verifiedAt = new Date().toISOString();
              }
            }
          } else if (/^https?:\/\//i.test(value)) {
            // 2. Check rel="me" backlink on a single <a> or <link> tag on the remote HTML page
            try {
              const resp = await safePublicFetch(value, {
                headers: { Accept: "text/html,application/xhtml+xml" },
              });
              if (resp.ok) {
                const fullText = await resp.text();
                const html = fullText.slice(0, 512 * 1024);
                if (hasMatchingRelMeTag(html, targetProfileUrls)) {
                  verifiedAt = new Date().toISOString();
                }
              }
            } catch {
              // Network or SSRF rejection leaves verifiedAt unchanged
            }
          }

          return { name, value, verified_at: verifiedAt };
        }),
      );
      const verifiedFields = verifiedResults.filter((item): item is NonNullable<typeof item> => item !== null);

      database.updateProfile(userId, { profile_fields: verifiedFields });
      send(200, { success: true, profile_fields: verifiedFields });
    },
  );

  /**
   * POST /api/v1/users/me/aliases
   * Configures ActivityPub `alsoKnownAs` identity aliases required before incoming account migration (`Move`).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/aliases",
      summary: "Configure ActivityPub identity aliases",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      body: {
        type: "object",
        properties: {
          alsoKnownAs: { type: "array", items: { type: "string" } },
          also_known_as: { type: "array", items: { type: "string" } },
          aliases: { type: "array", items: { type: "string" } },
        },
      } as const,
      responses: {
        200: {
          description: "Identity aliases updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              alsoKnownAs: { type: "array", required: true, items: { type: "string" } },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const rawAliases = body?.alsoKnownAs ?? body?.also_known_as ?? body?.aliases ?? [];
      if (!Array.isArray(rawAliases)) {
        res.status(400).json({ error: "alsoKnownAs must be an array of actor URIs" });
        return;
      }
      const updated = database.setUserAliases(req.user!.id, rawAliases.map(String));
      send(200, { success: true, alsoKnownAs: updated });
    },
  );

  /**
   * POST /api/v1/users/me/move
   * Initiates an outbound ActivityPub `Move` migration to a target account URI.
   * Requires server-side re-authentication (password and/or 2FA TOTP, or confirmUsername for SSO-only accounts).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/move",
      summary: "Initiate outbound ActivityPub account migration",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope, authRateLimiter],
      body: {
        type: "object",
        properties: {
          targetActorUrl: { type: "string" },
          target_actor_url: { type: "string" },
          password: { type: "string" },
          totpCode: { type: "string" },
          confirmUsername: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Account migration initiated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              movedToActorUrl: { type: "string", required: true },
              migratedLocalFollowers: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }) => {
      const userId = req.user!.id;
      const user = database.getUserById(userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const targetActorUrl = String(body?.targetActorUrl || body?.target_actor_url || "").trim();
      if (!targetActorUrl) {
        res.status(400).json({ error: "targetActorUrl is required" });
        return;
      }

      if (!(await verifySensitiveAccountAuth(database, userId, user.username, body, "migrate", res))) {
        return;
      }

      try {
        const fedInfo = database.getUserFederationInfo(userId);
        const result = database.initiateLocalUserMove(userId, targetActorUrl);

        if (fedInfo?.actor_url) {
          const moveActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: `${fedInfo.actor_url}#move-${Date.now()}`,
            type: "Move",
            actor: fedInfo.actor_url,
            object: fedInfo.actor_url,
            target: targetActorUrl,
            to: ["https://www.w3.org/ns/activitystreams#Public"],
            cc: [`${fedInfo.actor_url}/followers`],
          };
          if (worker) {
            worker.enqueueActivityBroadcast(moveActivity, userId);
          } else {
            const remoteFollowers = database.getRemoteFollowersInboxes(userId);
            for (const f of remoteFollowers) {
              database.enqueueFederationDelivery(
                "Move",
                moveActivity.id,
                moveActivity,
                f.shared_inbox_url || f.inbox_url,
                f.remote_domain || (f.inbox_url ? new URL(f.inbox_url).hostname : "remote"),
              );
            }
          }
        }

        database.logAudit({
          actorId: userId,
          action: "user_account_moved",
          resourceType: "user",
          resourceId: String(userId),
          details: { targetActorUrl, migratedLocalFollowers: result.migratedLocalFollowers },
        });

        send(200, {
          success: true,
          movedToActorUrl: result.movedToActorUrl,
          migratedLocalFollowers: result.migratedLocalFollowers,
        });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to initiate account move" });
      }
    },
  );

  /**
   * GET /api/v1/users/me/social-graph/export
   * Exports following, blocks, and mutes in JSON or Mastodon-compatible CSV format.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/social-graph/export",
      summary: "Export authenticated user's social graph",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["json", "csv"] as const },
          type: { type: "string", enum: ["following", "blocks", "mutes", "all"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "Social graph export (JSON or CSV)",
          schema: {
            type: "object",
            properties: {
              type: { type: "string" },
              following: { type: "array", items: { type: "string" } },
              followers: { type: "array", items: { type: "string" } },
              blocks: { type: "array", items: { type: "string" } },
              mutes: { type: "array", items: { type: "string" } },
              bookmarks: { type: "array", items: { type: "number" } },
              followingCsv: { type: "string" },
              blocksCsv: { type: "string" },
              mutesCsv: { type: "string" },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, send }) => {
      const graph = database.exportUserSocialGraph(req.user!.id);
      const format = String(query.format || "json").toLowerCase();
      const rawType = req.query["type"];
      const listType = String(rawType || "following").toLowerCase();

      if (format === "csv") {
        const sanitizeCsvCell = (val: string): string => {
          const clean = String(val ?? "").replace(/[\r\n]+/g, " ");
          if (/^[=+\-@\t]/.test(clean)) {
            return `'${clean}`;
          }
          return clean;
        };
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        if (listType === "blocks") {
          res.setHeader("Content-Disposition", 'attachment; filename="blocked_accounts.csv"');
          res.send(["Account address", ...graph.blocks.map(sanitizeCsvCell)].join("\n"));
          return;
        }
        if (listType === "mutes") {
          res.setHeader("Content-Disposition", 'attachment; filename="muted_accounts.csv"');
          res.send(["Account address", ...graph.mutes.map(sanitizeCsvCell)].join("\n"));
          return;
        }
        res.setHeader("Content-Disposition", 'attachment; filename="following_accounts.csv"');
        const lines = [
          "Account address,Show boosts,Notify on new posts,Languages",
          ...graph.following.map((addr) => `${sanitizeCsvCell(addr)},true,false,`),
        ];
        res.send(lines.join("\n"));
        return;
      }

      if (rawType !== undefined && String(rawType).trim() !== "") {
        const requestedType = String(rawType).trim().toLowerCase();
        if (requestedType === "following") {
          send(200, { type: "following", following: graph.following });
          return;
        }
        if (requestedType === "blocks") {
          send(200, { type: "blocks", blocks: graph.blocks });
          return;
        }
        if (requestedType === "mutes") {
          send(200, { type: "mutes", mutes: graph.mutes });
          return;
        }
        if (requestedType !== "all") {
          res
            .status(400)
            .json({ error: "Invalid social graph export type. Must be one of: following, blocks, mutes, all." });
          return;
        }
      }

      send(200, graph);
    },
  );

  /**
   * POST /api/v1/users/me/social-graph/import
   * Imports following, blocks, or mutes from JSON arrays or Mastodon CSV text.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/social-graph/import",
      summary: "Import following, blocks, or mutes into social graph",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      body: {
        type: "object",
        properties: {
          following: { type: "array", items: { type: "string" } },
          blocks: { type: "array", items: { type: "string" } },
          mutes: { type: "array", items: { type: "string" } },
          csv: { type: "string" },
          type: { type: "string" },
          mode: { type: "string", enum: ["merge", "overwrite"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "Social graph import summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              importedFollowing: { type: "number", required: true },
              importedBlocks: { type: "number", required: true },
              importedMutes: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, send }) => {
      const { following, blocks, mutes, csv, type, mode } = body || {};
      let parsedFollowing: string[] | undefined = Array.isArray(following) ? following.map(String) : undefined;
      let parsedBlocks: string[] | undefined = Array.isArray(blocks) ? blocks.map(String) : undefined;
      let parsedMutes: string[] | undefined = Array.isArray(mutes) ? mutes.map(String) : undefined;

      if (typeof csv === "string" && csv.trim()) {
        const addresses = csv
          .split(/\r?\n/)
          .map((line) => line.split(",")[0]?.trim() || "")
          .filter((val) => val && val.toLowerCase() !== "account address");
        const targetList = String(type || "following").toLowerCase();
        if (targetList === "blocks") parsedBlocks = addresses;
        else if (targetList === "mutes") parsedMutes = addresses;
        else parsedFollowing = addresses;
      }

      const result = database.importUserSocialGraph(req.user!.id, {
        following: parsedFollowing,
        blocks: parsedBlocks,
        mutes: parsedMutes,
        mode: mode === "overwrite" ? "overwrite" : "merge",
      });

      send(200, { success: true, ...result });
    },
  );

  /**
   * GET /api/v1/users/me/warnings
   * Lists moderation warnings / strikes issued to the current user.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/warnings",
      summary: "List moderation warnings for the current user",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Account moderation warnings",
          schema: {
            type: "object",
            properties: {
              warnings: { type: "array", required: true, items: ACCOUNT_WARNING_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const warnings = database.listAccountWarnings(req.user!.id);
      send(200, { warnings });
    },
  );

  /**
   * POST /api/v1/users/me/warnings/:id/acknowledge
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/warnings/:id/acknowledge",
      summary: "Acknowledge a moderation warning",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: NUMERIC_ID_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Warning acknowledged",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const warningId = Number(params.id);
      const acknowledged = database.acknowledgeAccountWarning(warningId, req.user!.id);
      if (!acknowledged) {
        res.status(404).json({ error: "Warning not found" });
        return;
      }
      send(200, { success: true });
    },
  );

  /**
   * GET /api/v1/users/me/push-subscriptions
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/push-subscriptions",
      summary: "List user Web Push subscriptions",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Web Push subscriptions",
          schema: {
            type: "object",
            properties: {
              subscriptions: { type: "array", required: true, items: PUSH_SUBSCRIPTION_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const subscriptions = database.listPushSubscriptions(req.user!.id);
      send(200, { subscriptions });
    },
  );

  /**
   * POST /api/v1/users/me/push-subscriptions
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/push-subscriptions",
      summary: "Create or update a Web Push subscription",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          endpoint: { type: "string", required: true },
          keys: {
            type: "object",
            properties: {
              p256dh: { type: "string" },
              auth: { type: "string" },
            },
          },
          p256dh: { type: "string" },
          auth: { type: "string" },
          alerts: { type: "object", properties: {}, additionalProperties: { type: "boolean" } },
        },
      } as const,
      responses: {
        201: {
          description: "Push subscription saved",
          schema: {
            type: "object",
            properties: {
              subscription: { ...PUSH_SUBSCRIPTION_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const { endpoint, keys, p256dh, auth, alerts } = body || {};
      const resolvedP256dh = keys?.p256dh || p256dh;
      const resolvedAuth = keys?.auth || auth;
      if (!endpoint || !resolvedP256dh || !resolvedAuth) {
        res.status(400).json({ error: "endpoint, keys.p256dh, and keys.auth are required" });
        return;
      }
      try {
        assertSafePublicUrl(String(endpoint));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Invalid push subscription endpoint URL";
        res.status(400).json({ error: msg });
        return;
      }
      const subscription = database.upsertPushSubscription(
        req.user!.id,
        String(endpoint),
        String(resolvedP256dh),
        String(resolvedAuth),
        typeof alerts === "object" && alerts !== null ? alerts : undefined,
      );
      send(201, { subscription });
    },
  );

  /**
   * DELETE /api/v1/users/me/push-subscriptions/:id
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/users",
      path: "/me/push-subscriptions/:id",
      summary: "Delete a Web Push subscription",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: NUMERIC_ID_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Push subscription deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const subId = Number(params.id);
      if (!Number.isInteger(subId) || subId <= 0) {
        res.status(400).json({ error: "Invalid push subscription ID" });
        return;
      }
      const deleted = database.deletePushSubscription(req.user!.id, subId);
      if (!deleted) {
        res.status(404).json({ error: "Push subscription not found" });
        return;
      }
      send(200, { success: true });
    },
  );

  /**
   * DELETE /api/v1/users/me
   * GDPR Article 17: Right to Erasure / Account Deletion.
   * Requires server-side re-authentication (password and/or 2FA TOTP, or confirmUsername for SSO-only accounts).
   * Redacts personal data, deletes tokens & relationships, logs compliance audit,
   * and enqueues ActivityPub Delete tombstone if federated.
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/users",
      path: "/me",
      summary: "Delete authenticated user's account (GDPR Article 17)",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, authRateLimiter],
      body: {
        type: "object",
        properties: {
          password: { type: "string" },
          totpCode: { type: "string" },
          confirmUsername: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Account erased",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }) => {
      if (isScopedApiToken(req)) {
        res.status(403).json({ error: "Restricted personal access tokens cannot delete user accounts" });
        return;
      }
      if (req.user?.accountType === "bot") {
        res.status(403).json({ error: "Bot accounts cannot delete primary user accounts" });
        return;
      }
      const userId = req.user!.id;
      const user = database.getUserById(userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      if (!(await verifySensitiveAccountAuth(database, userId, user.username, body, "delete", res))) {
        return;
      }

      // Snapshot followers, actor URI, and signing key BEFORE anonymizeUser() wipes follows and keys
      const followersSnapshot = database.getUserFollowers(userId);
      const actorUrlSnapshot =
        user.actor_url || resolveUserActorUrl(req, user.username, user.actor_url, user.remote_domain);
      const rsaPrivateKeySnapshot = user.rsa_private_key ?? null;

      const { success, actorUrl } = database.anonymizeUser(userId);
      if (!success) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      try {
        archiveQueue.purgeUserArchives(userId);
      } catch {
        // Archive purge is best-effort during account deletion
      }

      const effectiveActorUrl = actorUrl || actorUrlSnapshot;
      if (effectiveActorUrl && worker && process.env["NODE_ENV"] !== "test") {
        try {
          void rsaPrivateKeySnapshot;
          for (const f of followersSnapshot) {
            const targetInbox = f.inbox_url;
            if (f.actor_url && f.remote_domain && targetInbox) {
              const deleteActivity = {
                "@context": "https://www.w3.org/ns/activitystreams",
                id: `${effectiveActorUrl}#delete-${Date.now()}`,
                type: "Delete",
                actor: effectiveActorUrl,
                object: effectiveActorUrl,
              };
              database.enqueueFederationDelivery(
                "Delete",
                deleteActivity.id,
                deleteActivity,
                targetInbox,
                f.remote_domain,
              );
            }
          }
          void worker.processQueue();
        } catch {
          // Federated Delete activity broadcast is best-effort
        }
      }

      send(200, {
        success: true,
        message: "Account successfully deleted pursuant to GDPR Article 17 Right to Erasure.",
      });
    },
  );

  /**
   * POST /api/v1/users/me/export
   * Asynchronous queue trigger for GDPR Art. 20 / CCPA data archives.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/export",
      summary: "Enqueue asynchronous GDPR/CCPA data archive export",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope, defaultArchiveExportLimiter.middleware()],
      query: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["zip", "json"] as const },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          format: { type: "string", enum: ["zip", "json"] as const },
        },
      } as const,
      responses: {
        202: {
          description: "Archive job enqueued",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              job: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "string", required: true },
                  status: {
                    type: "string",
                    enum: ["queued", "processing", "completed", "failed"] as const,
                    required: true,
                  },
                  queuePosition: { type: "number" },
                  format: { type: "string", enum: ["zip", "json"] as const, required: true },
                  createdAt: { type: "string", required: true },
                  concurrency: { type: "number", required: true },
                },
              },
              concurrency: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, body, send }) => {
      const userId = req.user!.id;
      const user = database.getUserById(userId);
      if (!user) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const format = (body?.format || query.format || "zip") === "json" ? "json" : "zip";
      const job = archiveQueue.enqueue(database, userId, user.username, format);

      database.logAudit({
        actorId: userId,
        action: "gdpr_data_archive_job_enqueued",
        resourceType: "user",
        resourceId: String(userId),
        details: { jobId: job.id, format, queuePosition: job.queuePosition },
      });

      send(202, {
        success: true,
        job: {
          id: job.id,
          status: job.status,
          queuePosition: job.queuePosition,
          format: job.format,
          createdAt: job.createdAt,
          concurrency: archiveQueue.getConcurrency(),
        },
        concurrency: archiveQueue.getConcurrency(),
      });
    },
  );

  /**
   * GET /api/v1/users/me/export/status
   * Polls the status of the user's latest asynchronous archive job.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/export/status",
      summary: "Get asynchronous archive export job status",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireAccountWriteScope],
      query: {
        type: "object",
        properties: {
          jobId: { type: "string", description: "Optional explicit archive job ID." },
        },
      } as const,
      responses: {
        200: {
          description: "Archive job status",
          schema: {
            type: "object",
            properties: {
              job: { ...ARCHIVE_JOB_STATUS_SCHEMA, required: true },
              concurrency: { type: "number" },
            },
          } as const,
        },
      },
    },
    ({ req, query, send }) => {
      const userId = req.user!.id;
      const jobId = query.jobId;
      const job = jobId ? archiveQueue.getJob(jobId) : archiveQueue.getLatestUserJob(userId);

      if (!job || job.userId !== userId) {
        send(200, { job: null });
        return;
      }

      send(200, {
        job: {
          id: job.id,
          status: job.status,
          format: job.format,
          queuePosition: job.queuePosition,
          createdAt: job.createdAt,
          startedAt: job.startedAt,
          completedAt: job.completedAt,
          expiresAt: job.expiresAt,
          fileSizeBytes: job.fileSizeBytes,
          error: job.error,
          downloadUrl: job.status === "completed" ? `/api/v1/users/me/export/download?jobId=${job.id}` : undefined,
          concurrency: archiveQueue.getConcurrency(),
        },
        concurrency: archiveQueue.getConcurrency(),
      });
    },
  );

  /**
   * GET /api/v1/users/me/export/download
   * Streams a completed asynchronous archive from staging storage.
   */
  router.get("/me/export/download", requireAuth, requireAccountWriteScope, (req: Request, res: Response) => {
    const userId = req.user!.id;
    const jobId = req.query["jobId"] as string | undefined;
    const job = jobId ? archiveQueue.getJob(jobId) : archiveQueue.getLatestUserJob(userId);

    if (!job || job.userId !== userId || job.status !== "completed" || !job.filePath) {
      res.status(404).json({ error: "No completed archive found or archive has expired." });
      return;
    }

    const filename = `modelscript-archive-${job.username}.${job.format}`;
    res.setHeader("Content-Type", job.format === "zip" ? "application/zip" : "application/json");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.sendFile(job.filePath);
  });

  /**
   * GET /api/v1/users/me/export
   * GDPR Article 20: Right to Data Portability (synchronous download route).
   * Exports an interactive Twitter-style ZIP archive with offline HTML viewer or raw JSON.
   */
  router.get(
    "/me/export",
    requireAuth,
    requireAccountWriteScope,
    defaultArchiveExportLimiter.middleware(),
    async (req: Request, res: Response): Promise<void> => {
      const userId = req.user!.id;
      const format = (req.query["format"] as string)?.toLowerCase();
      const isZip = format === "zip" || (!format && req.headers.accept === "application/zip");

      database.logAudit({
        actorId: userId,
        action: "gdpr_data_archive_exported",
        resourceType: "user",
        resourceId: String(userId),
        details: { format: isZip ? "zip" : "json" },
      });

      if (isZip) {
        const zipBuffer = await generateUserArchiveZip(database, userId);
        if (!zipBuffer) {
          res.status(404).json({ error: "User not found" });
          return;
        }

        const user = database.getUserById(userId);
        const username = user?.username || `user-${userId}`;
        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="modelscript-archive-${username}.zip"`);
        res.send(zipBuffer);
        return;
      }

      const exportBundle = gatherUserDataBundle(database, userId);
      if (!exportBundle) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      res.setHeader("Content-Disposition", `attachment; filename="modelscript-user-export-${userId}.json"`);
      res.json(exportBundle);
    },
  );

  /**
   * POST /api/v1/users/me/appeals
   * Allows a user (including frozen or suspended accounts holding a signed JWT) to appeal a moderation decision.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/appeals",
      summary: "Submit a moderation appeal",
      tags: ["users", "account"],
      security: AUTH_SECURITY,
      body: {
        type: "object",
        properties: {
          reason: { type: "string" },
          details: { type: "string" },
          postId: { type: "number" },
        },
      } as const,
      responses: {
        201: {
          description: "Moderation appeal submitted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              appealId: { type: "number", required: true },
              reportId: { type: "number", required: true },
              status: { type: "string", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      let appealingUserId: number | null = req.user?.id ?? null;

      if (!appealingUserId) {
        const token = extractTokenFromRequest(req);
        if (token) {
          const decoded = verifySessionJwt(token, { database, allowBlocked: true });
          if (decoded) {
            appealingUserId = decoded.id;
          }
        }
      }

      if (!appealingUserId) {
        res.status(401).json({ error: "Authentication required to submit a moderation appeal" });
        return;
      }

      const user = database.getUserById(appealingUserId);
      if (!user || user.status === "deleted") {
        res.status(404).json({ error: "User account not found" });
        return;
      }

      const { reason, details, postId } = body || {};
      const appealReason =
        typeof reason === "string" && reason.trim()
          ? reason.trim()
          : `Appeal for ${user.status || "account"} moderation action`;

      if (!details && !reason) {
        res.status(400).json({ error: "Appeal reason or details are required" });
        return;
      }

      if (isPublicDbModeEnabled()) {
        res.status(403).json({ error: "In-database moderation appeals are disabled in Public-Database Mode." });
        return;
      }
      const report = database.createContentReport(user.id, {
        postId: typeof postId === "number" ? postId : undefined,
        targetUserId: user.id,
        targetType: "appeal",
        targetResourceId: postId ? `post:${postId}` : `user:${user.id}`,
        reason: appealReason,
        details: typeof details === "string" ? details : undefined,
      });

      database.logAudit({
        actorId: user.id,
        action: "moderation_appeal_submitted",
        resourceType: "user",
        resourceId: String(user.id),
        ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
        details: {
          appealId: report.id,
          userStatus: user.status,
          reason: appealReason,
          details,
          postId,
        },
      });

      send(201, {
        success: true,
        appealId: report.id,
        reportId: report.id,
        status: report.status,
        message: "Your moderation appeal has been submitted for administrative review.",
      });
    },
  );

  return router;
}
