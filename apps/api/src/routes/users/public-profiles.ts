// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase, UserRow } from "../../database.js";
import { optionalAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { normalizeSolutionBundleUrl } from "../solutions.js";
import { resolveUserActorUrl, USER_ROW_SCHEMA, USERNAME_PARAM_SCHEMA } from "./user-helpers.js";

const PUBLIC_PROFILE_DETAIL_SCHEMA = {
  type: "object",
  properties: {
    ...USER_ROW_SCHEMA.properties,
    account_based_in: { type: "string", required: true, nullable: true },
    account_country_code: { type: "string", required: true, nullable: true },
    username_changes_count: { type: "number", required: true },
  },
} as const;

const LINKED_ACCOUNT_SCHEMA = {
  type: "object",
  properties: {
    provider: { type: "string", required: true },
    provider_user_id: { type: "string", required: true },
  },
} as const;

const ABOUT_PROFILE_SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string", required: true },
    avatar_url: { type: "string", nullable: true },
    account_type: { type: "string", required: true },
    created_at: { type: "string" },
  },
} as const;

const USER_LINKED_REPO_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", required: true },
    provider: { type: "string", required: true },
    namespace: { type: "string", required: true },
    project: { type: "string", required: true },
    external_id: { type: "string", required: true, nullable: true },
    description: { type: "string", required: true, nullable: true },
    avatar_url: { type: "string", required: true, nullable: true },
    pinned: { type: "number", required: true },
    created_at: { type: "string", required: true },
    username: { type: "string" },
    display_name: { type: "string", nullable: true },
  },
} as const;

const USER_SOLUTION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", required: true },
    repo_id: { type: "number", required: true, nullable: true },
    slug: { type: "string", required: true },
    name: { type: "string", required: true },
    description: { type: "string", required: true, nullable: true },
    category: { type: "string", required: true },
    icon: { type: "string", required: true },
    supported_formats: { type: "array", required: true, items: { type: "string" } },
    is_public: { type: "number", required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
    author_username: { type: "string" },
    author_display_name: { type: "string", nullable: true },
    author_avatar_url: { type: "string", nullable: true },
    latest_version: { type: "string", nullable: true },
    bundle_url: { type: "string", required: true, nullable: true },
    tauri_windows_url: { type: "string", nullable: true },
    tauri_linux_url: { type: "string", nullable: true },
    tauri_darwin_url: { type: "string", nullable: true },
  },
} as const;

async function resolvePublicProfile(database: LibraryDatabase, rawUsername: string): Promise<UserRow | undefined> {
  const username = rawUsername.startsWith("@") ? rawUsername.slice(1) : rawUsername;
  let profile = database.getFullProfileByUsername(username);

  if (!profile && username.includes("@")) {
    try {
      const { resolveActorHandle } = await import("../federation.js");
      const resolved = await resolveActorHandle(username, database);
      if (resolved && resolved.user) {
        profile = database.getFullProfileByUsername(resolved.user.username);
      }
    } catch {
      // Remote ActivityPub actor lookup is best-effort; fall through to 404
    }
  }

  return profile;
}

export function createPublicProfilesRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/users/:username
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username",
      summary: "Get a user's public profile",
      tags: ["users", "profiles"],
      middleware: [optionalAuth],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Public user profile and viewer relationship state",
          schema: {
            type: "object",
            properties: {
              profile: { ...PUBLIC_PROFILE_DETAIL_SCHEMA, required: true },
              isFollowing: { type: "boolean", required: true },
              isBlocked: { type: "boolean", required: true },
              isBlockedBy: { type: "boolean", required: true },
              isMuted: { type: "boolean", required: true },
              linkedAccounts: { type: "array", required: true, items: LINKED_ACCOUNT_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, res, params, send }) => {
      let profile = await resolvePublicProfile(database, params.username);

      if (!profile) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const resolvedActorUrl = resolveUserActorUrl(req, profile.username, profile.actor_url, profile.remote_domain);
      profile = {
        ...profile,
        actor_url: resolvedActorUrl,
      };

      // Check if the current user follows, blocks, or mutes this profile (if authenticated)
      let isFollowing = false;
      let isBlocked = false;
      let isBlockedBy = false;
      let isMuted = false;
      const currentUserId = req.user?.id;
      if (currentUserId && currentUserId !== profile.id) {
        isFollowing = database.isFollowing(currentUserId, profile.id);
        isBlocked = database.isUserBlocked(currentUserId, profile.id);
        isBlockedBy = database.isUserBlocked(profile.id, currentUserId);
        isMuted = database.isUserMuted(currentUserId, profile.id);
      }

      const loc = database.getUserAccountLocation(profile.id);
      const usernameChanges = database.getUsernameChanges(profile.id);
      const profileWithMeta = {
        ...profile,
        account_based_in: loc ? loc.countryName : null,
        account_country_code: loc ? loc.countryCode : null,
        username_changes_count: usernameChanges.count,
      };

      const linkedAccounts = database.getPublicOAuthAccounts(profile.id);

      send(200, { profile: profileWithMeta, isFollowing, isBlocked, isBlockedBy, isMuted, linkedAccounts });
    },
  );

  /**
   * GET /api/v1/users/:username/about
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username/about",
      summary: "Get account transparency metadata for a user",
      tags: ["users", "profiles"],
      middleware: [optionalAuth],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Account location, username change history, and verification metadata",
          schema: {
            type: "object",
            properties: {
              profile: { ...ABOUT_PROFILE_SUMMARY_SCHEMA, required: true },
              username: { type: "string", required: true },
              displayName: { type: "string", required: true },
              avatarUrl: { type: "string", nullable: true },
              accountType: { type: "string", required: true },
              createdAt: { type: "string" },
              joinedAt: { type: "string" },
              basedIn: { type: "string", required: true, nullable: true },
              countryCode: { type: "string", required: true, nullable: true },
              locationDetails: {
                type: "object",
                required: true,
                nullable: true,
                properties: {
                  countryCode: { type: "string", required: true, nullable: true },
                  countryName: { type: "string", required: true, nullable: true },
                  regionCode: { type: "string", required: true, nullable: true },
                  lastUpdated: { type: "string", required: true, nullable: true },
                },
              },
              usernameChanges: {
                type: "object",
                required: true,
                properties: {
                  count: { type: "number", required: true },
                  lastChangedAt: { type: "string", required: true, nullable: true },
                  history: {
                    type: "array",
                    required: true,
                    items: {
                      type: "object",
                      properties: {
                        oldUsername: { type: "string", required: true },
                        newUsername: { type: "string", required: true },
                        changedAt: { type: "string", required: true },
                      },
                    },
                  },
                },
              },
              isVerified: { type: "boolean", required: true },
              signing_verified: { type: "boolean", required: true },
              isBlocked: { type: "boolean", required: true },
              isBlockedBy: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, params, send }) => {
      const profile = await resolvePublicProfile(database, params.username);

      if (!profile) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const currentUserId = req.user?.id;
      let isBlocked = false;
      let isBlockedBy = false;
      if (currentUserId && currentUserId !== profile.id) {
        isBlocked = database.isUserBlocked(currentUserId, profile.id);
        isBlockedBy = database.isUserBlocked(profile.id, currentUserId);
      }

      const loc = database.getUserAccountLocation(profile.id);
      const usernameChanges = database.getUsernameChanges(profile.id);
      const linkedAccounts = database.getPublicOAuthAccounts(profile.id);
      const isVerified = linkedAccounts.some((acc) => acc.provider === "twitter" || acc.provider === "github");

      send(200, {
        profile: {
          id: profile.id,
          username: profile.username,
          display_name: profile.display_name || profile.username,
          avatar_url: profile.avatar_url,
          account_type: profile.account_type || "user",
          created_at: profile.created_at,
        },
        username: profile.username,
        displayName: profile.display_name || profile.username,
        avatarUrl: profile.avatar_url,
        accountType: profile.account_type || "user",
        createdAt: profile.created_at,
        joinedAt: profile.created_at,
        basedIn: loc ? loc.countryName : null,
        countryCode: loc?.countryCode || null,
        locationDetails: loc
          ? {
              countryCode: loc.countryCode,
              countryName: loc.countryName,
              regionCode: loc.regionCode,
              lastUpdated: loc.updatedAt,
            }
          : null,
        usernameChanges: {
          count: usernameChanges.count,
          lastChangedAt: usernameChanges.lastChangedAt,
          history: usernameChanges.history.map((h) => ({
            oldUsername: h.oldUsername,
            newUsername: h.newUsername,
            changedAt: h.changedAt,
          })),
        },
        isVerified,
        signing_verified: Boolean(profile.signing_verified),
        isBlocked,
        isBlockedBy,
      });
    },
  );

  const parsePagination = (query: { limit?: string | undefined; offset?: string | undefined }) => {
    const rawLimit = query.limit !== undefined && query.limit !== "" ? Number(query.limit) : NaN;
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.floor(rawLimit))) : 20;
    const rawOffset = query.offset !== undefined && query.offset !== "" ? Number(query.offset) : NaN;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    return { limit, offset };
  };

  /**
   * GET /api/v1/users/:username/following
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username/following",
      summary: "List accounts a user is following",
      tags: ["users", "profiles"],
      middleware: [optionalAuth],
      params: USERNAME_PARAM_SCHEMA,
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of followed users to return (1-100)." },
          offset: { type: "string", description: "Pagination offset." },
        },
      } as const,
      responses: {
        200: {
          description: "List of followed user accounts",
          schema: {
            type: "object",
            properties: {
              following: { type: "array", required: true, items: USER_ROW_SCHEMA },
              total: { type: "number", required: true },
              limit: { type: "number", required: true },
              offset: { type: "number", required: true },
              hasMore: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, query, send }) => {
      const rawUsername = params.username;
      const username = rawUsername.startsWith("@") ? rawUsername.slice(1) : rawUsername;
      const targetUser = database.getUserByUsername(username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      const currentUserId = req.user?.id;
      const { limit, offset } = parsePagination(query);
      if (
        currentUserId &&
        currentUserId !== targetUser.id &&
        (database.isUserBlocked(currentUserId, targetUser.id) || database.isUserBlocked(targetUser.id, currentUserId))
      ) {
        send(200, { following: [], total: 0, limit, offset, hasMore: false });
        return;
      }
      const following = database.userLifecycle.getUserFollowing(targetUser.id, currentUserId, limit, offset);
      const total = database.userLifecycle.getUserFollowingCount(targetUser.id, currentUserId);
      send(200, { following, total, limit, offset, hasMore: offset + following.length < total });
    },
  );

  /**
   * GET /api/v1/users/:username/followers
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username/followers",
      summary: "List a user's followers",
      tags: ["users", "profiles"],
      middleware: [optionalAuth],
      params: USERNAME_PARAM_SCHEMA,
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of followers to return (1-100)." },
          offset: { type: "string", description: "Pagination offset." },
        },
      } as const,
      responses: {
        200: {
          description: "List of follower user accounts",
          schema: {
            type: "object",
            properties: {
              followers: { type: "array", required: true, items: USER_ROW_SCHEMA },
              total: { type: "number", required: true },
              limit: { type: "number", required: true },
              offset: { type: "number", required: true },
              hasMore: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, query, send }) => {
      const rawUsername = params.username;
      const username = rawUsername.startsWith("@") ? rawUsername.slice(1) : rawUsername;
      const targetUser = database.getUserByUsername(username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      const currentUserId = req.user?.id;
      const { limit, offset } = parsePagination(query);
      if (
        currentUserId &&
        currentUserId !== targetUser.id &&
        (database.isUserBlocked(currentUserId, targetUser.id) || database.isUserBlocked(targetUser.id, currentUserId))
      ) {
        send(200, { followers: [], total: 0, limit, offset, hasMore: false });
        return;
      }
      const followers = database.userLifecycle.getUserFollowers(targetUser.id, currentUserId, limit, offset);
      const total = database.userLifecycle.getUserFollowersCount(targetUser.id, currentUserId);
      send(200, { followers, total, limit, offset, hasMore: offset + followers.length < total });
    },
  );

  /**
   * GET /api/v1/users/:username/repos
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username/repos",
      summary: "List a user's repositories",
      tags: ["users", "profiles"],
      middleware: [optionalAuth],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "List of user repositories visible to viewer",
          schema: {
            type: "object",
            properties: {
              repos: { type: "array", required: true, items: USER_LINKED_REPO_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const targetUser = database.getUserByUsername(params.username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      try {
        const allRepos = database.getUserRepos(targetUser.id);
        const isAdmin =
          req.user?.account_type === "admin" || req.user?.accountType === "admin" || req.user?.role === "admin";
        const canViewPrivate = req.user?.id === targetUser.id || isAdmin;
        const canViewInternal =
          canViewPrivate ||
          (Boolean(req.user) &&
            req.user?.account_type !== "community_federated" &&
            req.user?.accountType !== "community_federated");
        const repos = canViewPrivate
          ? allRepos
          : allRepos.filter((r) => {
              const vis = (r as { visibility?: string | undefined }).visibility;
              if (vis === "private") return false;
              if (vis === "internal" && !canViewInternal) return false;
              return true;
            });
        send(200, { repos });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch user repositories") });
      }
    },
  );

  /**
   * GET /api/v1/users/:username/solutions
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/:username/solutions",
      summary: "List a user's published solutions",
      tags: ["users", "profiles"],
      middleware: [optionalAuth],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "List of user solutions",
          schema: {
            type: "object",
            properties: {
              solutions: { type: "array", required: true, items: USER_SOLUTION_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ res, params, send }) => {
      const username = params.username;
      try {
        const solutions = database.getUserSolutions(username).map((s) => ({
          ...s,
          bundle_url: normalizeSolutionBundleUrl(s.bundle_url, s.slug),
        }));
        send(200, { solutions });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch user solutions") });
      }
    },
  );

  return router;
}
