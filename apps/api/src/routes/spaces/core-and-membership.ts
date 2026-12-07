// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase, SpaceOwnerType, SpaceRole, SpaceVisibility } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { spaceIdempotencyMiddleware } from "../../middleware/idempotency.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { sanitizeGitRef } from "../../services/local-git-vault.js";
import { getSpaceDomainPreset, listSpaceDomainPresets } from "../../services/spaces/domain-presets.js";
import {
  CREATE_SPACE_TYPED_SCHEMA,
  findSpaceOr404,
  isCallerAdmin,
  isValidSlug,
  paginateSpaceItems,
  parsePaginationQuery,
  sanitizeSafeHttpUrl,
  SPACE_AUTH_SECURITY,
  SPACE_CHANNEL_SCHEMA,
  SPACE_ECO_SCHEMA,
  SPACE_ISSUE_SCHEMA,
  SPACE_MEMBER_SCHEMA,
  SPACE_PAGE_SCHEMA,
  SPACE_PARAMS_SCHEMA,
  SPACE_RECORD_SCHEMA,
  VALID_SPACE_ROLES,
} from "./space-helpers.js";

const MY_SPACE_RECORD_SCHEMA = {
  type: "object",
  properties: {
    ...SPACE_RECORD_SCHEMA.properties,
    member_role: {
      type: "string",
      enum: ["owner", "lead_engineer", "approver", "contributor", "reviewer", "viewer"] as const,
      required: true,
    },
    channels: { type: "array", required: true, items: SPACE_CHANNEL_SCHEMA },
    total_unread: { type: "number", required: true },
    total_mentions: { type: "number", required: true },
  },
} as const;

const MY_ORGANIZATION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    slug: { type: "string", required: true },
    name: { type: "string", required: true },
    display_name: { type: "string", nullable: true },
    description: { type: "string", required: true, nullable: true },
    website: { type: "string", nullable: true },
    billing_email: { type: "string", nullable: true },
    avatar_url: { type: "string", required: true, nullable: true },
    banner_url: { type: "string", nullable: true },
    location: { type: "string", nullable: true },
    industry_preset: { type: "string", nullable: true },
    is_verified: { type: "number" },
    created_by: { type: "number", required: true },
    created_at: { type: "string", required: true },
    role: { type: "string", enum: ["owner", "maintainer", "contributor"] as const, required: true },
  },
} as const;

const SPACE_DOMAIN_PRESET_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    name: { type: "string", required: true },
    shortLabel: { type: "string", required: true },
    icon: { type: "string", required: true },
    accentColor: { type: "string", required: true },
    description: { type: "string", required: true },
    replacesTools: { type: "array", required: true, items: { type: "string" } },
    complianceStandards: { type: "array", required: true, items: { type: "string" } },
    languages: { type: "array", required: true, items: { type: "string" } },
    enabledTabs: { type: "array", required: true, items: { type: "string" } },
    defaultChannels: { type: "array", required: true },
    starterDocs: { type: "array", required: true },
    sampleCodeSnippet: {
      type: "object",
      required: true,
      properties: {
        language: { type: "string", required: true },
        title: { type: "string", required: true },
        code: { type: "string", required: true },
      },
    },
  },
} as const;

export function createCoreAndMembershipRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/spaces/presets
   * Returns all 7 industry domain presets covering the 68 engineering languages.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/presets",
      summary: "List Space industry domain presets",
      tags: ["spaces"],
      responses: {
        200: {
          description: "List of Space domain presets",
          schema: {
            type: "object",
            properties: {
              presets: { type: "array", required: true, items: SPACE_DOMAIN_PRESET_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      send(200, { presets: listSpaceDomainPresets() });
    },
  );

  /**
   * GET /api/v1/spaces/my
   * Returns the authenticated user's joined and owned Spaces with channels and unread counts
   * for the Slack/Discord-style Chat Sidenav.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/my",
      summary: "List authenticated user's Spaces",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Authenticated user's Spaces and organizations",
          schema: {
            type: "object",
            properties: {
              spaces: { type: "array", required: true, items: MY_SPACE_RECORD_SCHEMA },
              organizations: { type: "array", required: true, items: MY_ORGANIZATION_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const tree = database.getUserChatSidebarTree(req.user!.id);
      const organizations = database.getUserOrganizations(req.user!.id);
      send(200, {
        spaces: tree.spaces,
        organizations,
      });
    },
  );

  /**
   * GET /api/v1/spaces/resolve-namespace/:slug
   * Resolves a polymorphic container slug (`/@:slug`) to either an Organization or a User Profile,
   * including all visible Spaces inside that container.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/resolve-namespace/:slug",
      summary: "Resolve a namespace slug to an organization or user",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          slug: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Resolved organization or user principal with contained Spaces",
          schema: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["organization", "user"] as const, required: true },
              organization: {
                type: "object",
                properties: {
                  id: { type: "number", required: true },
                  slug: { type: "string", required: true },
                  name: { type: "string", required: true },
                  display_name: { type: "string", nullable: true },
                  description: { type: "string", required: true, nullable: true },
                  website: { type: "string", nullable: true },
                  billing_email: { type: "string", nullable: true },
                  avatar_url: { type: "string", required: true, nullable: true },
                  banner_url: { type: "string", nullable: true },
                  location: { type: "string", nullable: true },
                  industry_preset: { type: "string", nullable: true },
                  is_verified: { type: "number" },
                  created_by: { type: "number", required: true },
                  created_at: { type: "string", required: true },
                },
              },
              members: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    org_id: { type: "number", required: true },
                    user_id: { type: "number", required: true },
                    username: { type: "string" },
                    display_name: { type: "string", nullable: true },
                    avatar_url: { type: "string", nullable: true },
                    role: { type: "string", enum: ["owner", "maintainer", "contributor"] as const, required: true },
                    created_at: { type: "string", required: true },
                  },
                },
              },
              viewerRole: {
                type: "string",
                enum: ["owner", "maintainer", "contributor"] as const,
                nullable: true,
              },
              user: {
                type: "object",
                properties: {
                  id: { type: "number", required: true },
                  username: { type: "string", required: true },
                  display_name: { type: "string", required: true, nullable: true },
                  bio: { type: "string", required: true, nullable: true },
                  avatar_url: { type: "string", required: true, nullable: true },
                  banner_url: { type: "string", required: true, nullable: true },
                  location: { type: "string", required: true, nullable: true },
                  website: { type: "string", required: true, nullable: true },
                  created_at: { type: "string", required: true },
                },
              },
              spaces: { type: "array", required: true, items: SPACE_RECORD_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const rawSlug = String(params.slug ?? "").trim();
      const resolved = database.resolveNamespacePrincipal(rawSlug, req.user?.id);
      if (!resolved) {
        res.status(404).json({ error: `Namespace '@${rawSlug.replace(/^@/, "")}' not found` });
        return;
      }
      send(200, resolved);
    },
  );

  /**
   * GET /api/v1/spaces
   * List and filter Spaces across the platform.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/",
      summary: "List and filter Spaces",
      tags: ["spaces"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          ownerType: { type: "string", description: "Filter by owner type ('user' or 'organization')." },
          namespace: { type: "string", description: "Filter by owner namespace slug." },
          domainPreset: { type: "string", description: "Filter by domain preset identifier." },
          search: { type: "string", description: "Search query filter." },
          limit: { type: "string", description: "Maximum number of spaces to return." },
          offset: { type: "string", description: "Number of spaces to skip after visibility filtering." },
        },
      } as const,
      responses: {
        200: {
          description: "List of matching Spaces",
          schema: {
            type: "object",
            properties: {
              spaces: { type: "array", required: true, items: SPACE_RECORD_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, send }) => {
      const ownerTypeRaw = typeof query.ownerType === "string" ? query.ownerType.trim() : "";
      const ownerType: SpaceOwnerType | undefined =
        ownerTypeRaw === "organization" || ownerTypeRaw === "user" ? ownerTypeRaw : undefined;
      const namespace = typeof query.namespace === "string" ? query.namespace.trim() : undefined;
      const domainPreset = typeof query.domainPreset === "string" ? query.domainPreset.trim() : undefined;
      const search = typeof query.search === "string" ? query.search.trim() : undefined;
      const { offset, limit } = parsePaginationQuery(query, { defaultLimit: 100, maxLimit: 250 });
      const effectiveLimit = limit ?? 100;

      const spaces = database.listSpaces({
        ownerType,
        namespace,
        domainPreset,
        search,
        viewerUserId: req.user?.id,
        limit: offset > 0 ? 250 : effectiveLimit,
      });
      send(200, { spaces: spaces.slice(offset, offset + effectiveLimit) });
    },
  );

  /**
   * POST /api/v1/spaces
   * Create a new Space under either the authenticated User's profile or an Organization.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/",
      summary: "Create a new engineering Space",
      description: "Create a new Space under either the authenticated user's profile or an organization container.",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth, spaceIdempotencyMiddleware],
      validateRequestBody: true,
      body: CREATE_SPACE_TYPED_SCHEMA,
      responses: {
        201: {
          description: "Space created successfully with default channels, starter docs, and ECO list.",
          schema: {
            type: "object",
            properties: {
              space: { ...SPACE_RECORD_SCHEMA, required: true },
              channels: { type: "array", required: true, items: SPACE_CHANNEL_SCHEMA },
              pages: { type: "array", required: true, items: SPACE_PAGE_SCHEMA },
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
            },
          } as const,
        },
      },
      errorResponses: {
        "400": {
          description: "Invalid Space payload or missing organization reference.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "401": {
          description: "Unauthorized.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "403": {
          description: "Caller lacks permission to create a Space in the target organization.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "409": {
          description: "A Space with the specified slug already exists in this namespace.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
      },
    },
    ({ req, body, res, send }) => {
      const slug = String(body?.slug ?? "")
        .trim()
        .toLowerCase();
      const name = String(body?.name ?? "").trim();
      const tagline = body?.tagline != null ? String(body.tagline).trim() : null;
      const description = body?.description != null ? String(body.description).trim() : null;
      const ownerType: SpaceOwnerType = body?.ownerType === "organization" ? "organization" : "user";
      const domainPreset = typeof body?.domainPreset === "string" ? body.domainPreset.trim() : "systems_general";
      const visibilityRaw = typeof body?.visibility === "string" ? body.visibility.trim().toLowerCase() : "public";
      if (visibilityRaw === "private" || visibilityRaw === "internal") {
        res
          .status(400)
          .json({
            error: "Private and internal spaces are not supported; all spaces are open-read within the instance.",
          });
        return;
      }
      const visibility: SpaceVisibility = visibilityRaw === "unlisted" ? "unlisted" : "public";
      let avatarUrl: string | null = null;
      let bannerUrl: string | null = null;
      try {
        avatarUrl = sanitizeSafeHttpUrl(body?.avatarUrl);
        bannerUrl = sanitizeSafeHttpUrl(body?.bannerUrl);
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Invalid avatarUrl or bannerUrl" });
        return;
      }
      const defaultBranch = sanitizeGitRef(body?.defaultBranch, "main");

      if (!slug || !isValidSlug(slug)) {
        res.status(400).json({ error: "Space slug must be 2–64 alphanumeric, dash, or underscore characters" });
        return;
      }
      if (!name) {
        res.status(400).json({ error: "Space name is required" });
        return;
      }

      let organizationId: number | null = null;
      if (ownerType === "organization") {
        if (body?.organizationId) {
          organizationId = Number(body.organizationId);
        } else if (typeof body?.organizationSlug === "string" && body.organizationSlug.trim()) {
          const org = database.getOrganizationBySlug(body.organizationSlug.trim().replace(/^@/, ""));
          if (org) organizationId = org.id;
        }
        if (!organizationId || Number.isNaN(organizationId)) {
          res
            .status(400)
            .json({ error: "Valid organizationId or organizationSlug is required for organization Spaces" });
          return;
        }
        const orgRole = database.getOrganizationMemberRole(organizationId, req.user!.id);
        if (!isCallerAdmin(req) && orgRole !== "owner" && orgRole !== "maintainer") {
          res
            .status(403)
            .json({ error: "Only organization owners or maintainers can create Spaces in this organization" });
          return;
        }
      }

      try {
        const space = database.createSpace({
          slug,
          name,
          tagline,
          description,
          ownerType,
          userId: ownerType === "user" ? req.user!.id : null,
          organizationId,
          creatorUserId: req.user!.id,
          domainPreset,
          visibility,
          avatarUrl,
          bannerUrl,
          defaultBranch,
        });

        send(201, {
          space,
          channels: database.getSpaceChannels(space.id, req.user!.id),
          pages: database.getSpacePages(space.id),
          ecos: database.getSpaceEcoProposals(space.id),
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const status = msg.includes("already exists") ? 409 : 400;
        res.status(status).json({ error: msg || "Failed to create Space" });
      }
    },
  );

  /**
   * GET /api/v1/spaces/:namespace/:slug
   * Full hydration of a Space by owner namespace (`@user` or `@org`) and Space slug.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug",
      summary: "Get Space details",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          slim: {
            type: "string",
            enum: ["true", "false"] as const,
            description: "When 'true', skip hydrating pages, members, ecos, and issues (returns [] for them).",
          },
          include: {
            type: "string",
            description: "Comma-separated list of collections to hydrate (channels, pages, members, ecos, issues).",
          },
        },
      } as const,
      responses: {
        200: {
          description: "Hydrated Space payload",
          schema: {
            type: "object",
            properties: {
              space: { ...SPACE_RECORD_SCHEMA, required: true },
              preset: { ...SPACE_DOMAIN_PRESET_SCHEMA, required: true },
              channels: { type: "array", required: true, items: SPACE_CHANNEL_SCHEMA },
              pages: { type: "array", required: true, items: SPACE_PAGE_SCHEMA },
              members: { type: "array", required: true, items: SPACE_MEMBER_SCHEMA },
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
              issues: { type: "array", required: true, items: SPACE_ISSUE_SCHEMA },
              viewerState: {
                type: "object",
                required: true,
                properties: {
                  isFollowing: { type: "boolean", required: true },
                  role: { type: "string", nullable: true, required: true },
                  canWrite: { type: "boolean", required: true },
                  canAdmin: { type: "boolean", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      const namespace = String(params.namespace ?? "");
      const slug = String(params.slug ?? "");
      const space = database.getSpaceByNamespaceAndSlug(namespace, slug);
      if (!space) {
        res.status(404).json({ error: `Space '@${namespace.replace(/^@/, "")}/${slug}' not found` });
        return;
      }

      const includeParam = typeof query.include === "string" ? query.include : undefined;
      const includeSet =
        includeParam !== undefined
          ? new Set(
              includeParam
                .split(",")
                .map((s) => s.trim().toLowerCase())
                .filter(Boolean),
            )
          : null;
      const isSlim = includeSet === null && query.slim === "true";

      const shouldInclude = (key: "channels" | "pages" | "members" | "ecos" | "issues"): boolean => {
        if (includeSet !== null) return includeSet.has(key);
        if (isSlim) return key === "channels";
        return true;
      };

      const isAdmin = isCallerAdmin(req);
      const channels = shouldInclude("channels") ? database.getSpaceChannels(space.id, req.user?.id) : [];
      const pages = shouldInclude("pages") ? database.getSpacePages(space.id) : [];
      const members = shouldInclude("members") ? database.getSpaceMembers(space.id) : [];
      const ecos = shouldInclude("ecos") ? database.getSpaceEcoProposals(space.id) : [];
      const issues = shouldInclude("issues") ? database.getSpaceIssues(space.id) : [];
      const preset = getSpaceDomainPreset(space.domain_preset);
      const isFollowing = req.user ? database.isFollowingSpace(space.id, req.user.id) : false;
      const viewerRole = req.user ? database.getSpaceMemberRole(space.id, req.user.id) : null;
      const canWrite = database.canUserWriteSpace(space, req.user?.id, isAdmin);
      const canAdmin = database.canUserAdminSpace(space, req.user?.id, isAdmin);

      send(200, {
        space,
        preset,
        channels,
        pages,
        members,
        ecos,
        issues,
        viewerState: {
          isFollowing,
          role: viewerRole,
          canWrite,
          canAdmin,
        },
      });
    },
  );

  /**
   * PATCH / PUT /api/v1/spaces/:namespace/:slug
   * Update Space settings.
   */
  const UPDATE_SPACE_BODY_SCHEMA = {
    type: "object",
    properties: {
      name: { type: "string" },
      tagline: { type: "string", nullable: true },
      description: { type: "string", nullable: true },
      domainPreset: { type: "string" },
      visibility: { type: "string" },
      avatarUrl: { type: "string", nullable: true },
      bannerUrl: { type: "string", nullable: true },
      defaultBranch: { type: "string" },
      enabledTabs: { type: "array", items: { type: "string" } },
      settings: { type: "object", properties: {}, additionalProperties: true },
    },
  } as const;

  for (const method of ["patch", "put"] as const) {
    registerTypedRoute(
      router,
      {
        method,
        mountPath: "/api/v1/spaces",
        path: "/:namespace/:slug",
        summary: "Update Space settings",
        tags: ["spaces"],
        security: SPACE_AUTH_SECURITY,
        middleware: [requireAuth],
        validateRequestBody: true,
        params: SPACE_PARAMS_SCHEMA,
        body: UPDATE_SPACE_BODY_SCHEMA,
        responses: {
          200: {
            description: "Updated Space record",
            schema: {
              type: "object",
              properties: {
                space: { ...SPACE_RECORD_SCHEMA, required: true, nullable: true },
              },
            } as const,
          },
        },
      },
      ({ req, res, body, send }) => {
        const space = findSpaceOr404(database, req, res);
        if (!space) return;
        if (!database.canUserAdminSpace(space, req.user!.id, isCallerAdmin(req))) {
          res.status(403).json({ error: "Only Space owners, lead engineers, or org admins can update Space settings" });
          return;
        }

        const visibilityRaw = typeof body?.visibility === "string" ? body.visibility.trim().toLowerCase() : undefined;
        if (visibilityRaw === "private" || visibilityRaw === "internal") {
          res
            .status(400)
            .json({
              error: "Private and internal spaces are not supported; all spaces are open-read within the instance.",
            });
          return;
        }
        const visibility: SpaceVisibility | undefined =
          visibilityRaw === "public" || visibilityRaw === "unlisted" ? visibilityRaw : undefined;

        let avatarUrl: string | null | undefined = undefined;
        let bannerUrl: string | null | undefined = undefined;
        try {
          if (body?.avatarUrl !== undefined) {
            avatarUrl = sanitizeSafeHttpUrl(body.avatarUrl);
          }
          if (body?.bannerUrl !== undefined) {
            bannerUrl = sanitizeSafeHttpUrl(body.bannerUrl);
          }
        } catch (err: unknown) {
          res.status(400).json({ error: err instanceof Error ? err.message : "Invalid avatarUrl or bannerUrl" });
          return;
        }

        const updated = database.updateSpace(space.id, {
          name: typeof body?.name === "string" && body.name.trim() ? body.name.trim() : undefined,
          tagline: body?.tagline !== undefined ? (body.tagline ? String(body.tagline).trim() : null) : undefined,
          description:
            body?.description !== undefined ? (body.description ? String(body.description).trim() : null) : undefined,
          domainPreset: typeof body?.domainPreset === "string" ? body.domainPreset.trim() : undefined,
          visibility,
          avatarUrl,
          bannerUrl,
          defaultBranch:
            typeof body?.defaultBranch === "string"
              ? sanitizeGitRef(body.defaultBranch, space.default_branch || "main")
              : undefined,
          enabledTabs: Array.isArray(body?.enabledTabs) ? body.enabledTabs.map(String) : undefined,
          settings: body?.settings && typeof body.settings === "object" ? body.settings : undefined,
        });

        send(200, { space: updated });
      },
    );
  }

  /**
   * POST /api/v1/spaces/:namespace/:slug/transfer
   * Transfer a Space between a User Profile and an Organization container.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/transfer",
      summary: "Transfer Space ownership",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          targetOwnerType: { type: "string", enum: ["user", "organization"] as const },
          targetSlug: { type: "string", required: true },
          newSlug: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Transferred Space record",
          schema: {
            type: "object",
            properties: {
              space: { ...SPACE_RECORD_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;

      const isAdmin = isCallerAdmin(req);
      if (!database.canUserAdminSpace(space, req.user!.id, isAdmin)) {
        res.status(403).json({ error: "Only the Space owner or organization admin can transfer ownership" });
        return;
      }

      const targetOwnerType: SpaceOwnerType = body?.targetOwnerType === "organization" ? "organization" : "user";
      const targetSlug = String(body?.targetSlug ?? "")
        .trim()
        .replace(/^@/, "")
        .toLowerCase();
      const newSlug = typeof body?.newSlug === "string" ? body.newSlug.trim().toLowerCase() : undefined;

      if (!targetSlug) {
        res.status(400).json({ error: "targetSlug is required" });
        return;
      }

      if (targetOwnerType === "organization") {
        const org = database.getOrganizationBySlug(targetSlug);
        if (!org) {
          res.status(404).json({ error: `Target organization '@${targetSlug}' not found` });
          return;
        }
        const callerOrgRole = database.getOrganizationMemberRole(org.id, req.user!.id);
        if (!isAdmin && callerOrgRole !== "owner" && callerOrgRole !== "maintainer") {
          res
            .status(403)
            .json({ error: `You must be an owner or maintainer of '@${targetSlug}' to transfer a Space into it` });
          return;
        }
      } else {
        const targetUser = database.getUserByUsername(targetSlug);
        if (!targetUser) {
          res.status(404).json({ error: `Target user '@${targetSlug}' not found` });
          return;
        }
        if (!isAdmin && targetUser.id !== req.user!.id) {
          res.status(403).json({ error: "Can only transfer a personal Space to your own profile" });
          return;
        }
      }

      try {
        const transferred = database.transferSpaceOwnership(space.id, targetOwnerType, targetSlug, newSlug);
        send(200, { space: transferred });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to transfer Space" });
      }
    },
  );

  /**
   * DELETE /api/v1/spaces/:namespace/:slug
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug",
      summary: "Delete a Space",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Space deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserAdminSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Only Space owners can delete this Space" });
        return;
      }
      database.deleteSpace(space.id);
      send(200, { success: true });
    },
  );

  /**
   * POST / DELETE /api/v1/spaces/:namespace/:slug/follow
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/follow",
      summary: "Follow a Space",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Follow state",
          schema: {
            type: "object",
            properties: {
              isFollowing: { type: "boolean", required: true },
              followerCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      database.followSpace(space.id, req.user!.id);
      const refreshed = database.getSpaceById(space.id)!;
      send(200, { isFollowing: true, followerCount: refreshed.follower_count });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/follow",
      summary: "Unfollow a Space",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Follow state",
          schema: {
            type: "object",
            properties: {
              isFollowing: { type: "boolean", required: true },
              followerCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      database.unfollowSpace(space.id, req.user!.id);
      const refreshed = database.getSpaceById(space.id)!;
      send(200, { isFollowing: false, followerCount: refreshed.follower_count });
    },
  );

  /**
   * GET / POST / DELETE /api/v1/spaces/:namespace/:slug/members
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/members",
      summary: "List Space members",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          offset: { type: "string", description: "Number of members to skip." },
          limit: { type: "string", description: "Maximum number of members to return." },
        },
      } as const,
      responses: {
        200: {
          description: "Space members",
          schema: {
            type: "object",
            properties: {
              members: { type: "array", required: true, items: SPACE_MEMBER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      send(200, { members: paginateSpaceItems(database.getSpaceMembers(space.id), query) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/members",
      summary: "Add or update a Space member",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          username: { type: "string" },
          userId: { type: "number" },
          role: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated Space members",
          schema: {
            type: "object",
            properties: {
              members: { type: "array", required: true, items: SPACE_MEMBER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserAdminSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Only Space admins can manage Space members" });
        return;
      }
      const roleRaw = String(body?.role ?? "contributor")
        .trim()
        .toLowerCase() as SpaceRole;
      if (!VALID_SPACE_ROLES.includes(roleRaw)) {
        res.status(400).json({ error: `Invalid Space role. Must be one of: ${VALID_SPACE_ROLES.join(", ")}` });
        return;
      }
      let targetUserId = Number(body?.userId);
      if (!targetUserId || Number.isNaN(targetUserId)) {
        const uname = String(body?.username ?? "")
          .trim()
          .replace(/^@/, "");
        const u = uname ? database.getUserByUsername(uname) : null;
        if (u) targetUserId = u.id;
      }
      if (!targetUserId || Number.isNaN(targetUserId) || !database.getUserById(targetUserId)) {
        res.status(400).json({ error: "Valid username or userId is required" });
        return;
      }
      database.upsertSpaceMember(space.id, targetUserId, roleRaw);
      send(200, { members: database.getSpaceMembers(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/members/:userId",
      summary: "Remove a Space member",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          userId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Updated Space members",
          schema: {
            type: "object",
            properties: {
              members: { type: "array", required: true, items: SPACE_MEMBER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      const targetUserId = Number(params.userId);
      if (targetUserId !== req.user!.id && !database.canUserAdminSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      database.removeSpaceMember(space.id, targetUserId);
      send(200, { members: database.getSpaceMembers(space.id) });
    },
  );

  return router;
}
