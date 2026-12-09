// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase, OrgRole } from "../database.js";
import { optionalAuth, requireAuth, requireTokenScope } from "../middleware/auth-middleware.js";
import { defaultApiLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";
import { isSafeProfileUrl } from "./users.js";

const SLUG_PARAM_SCHEMA = {
  type: "object",
  properties: {
    slug: { type: "string", required: true },
  },
} as const;

const ORGANIZATION_SCHEMA = {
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
    created_by: { type: "number" },
    created_at: { type: "string", required: true },
  },
} as const;

const ORGANIZATION_WITH_ROLE_SCHEMA = {
  type: "object",
  properties: {
    ...ORGANIZATION_SCHEMA.properties,
    role: { type: "string", enum: ["owner", "maintainer", "contributor"] as const, required: true },
  },
} as const;

const ORGANIZATION_MEMBER_SCHEMA = {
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
} as const;

const ORGANIZATION_SPACE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    slug: { type: "string", required: true },
    name: { type: "string", required: true },
    tagline: { type: "string", required: true, nullable: true },
    description: { type: "string", required: true, nullable: true },
    owner_type: { type: "string", enum: ["user", "organization"] as const, required: true },
    user_id: { type: "number", required: true, nullable: true },
    organization_id: { type: "number", required: true, nullable: true },
    owner_namespace: { type: "string", required: true },
    owner_display_name: { type: "string", required: true, nullable: true },
    owner_avatar_url: { type: "string", required: true, nullable: true },
    domain_preset: { type: "string", required: true },
    visibility: { type: "string", enum: ["public", "unlisted", "internal", "private"] as const, required: true },
    avatar_url: { type: "string", required: true, nullable: true },
    banner_url: { type: "string", required: true, nullable: true },
    default_branch: { type: "string", required: true },
    git_repo_path: { type: "string", required: true, nullable: true },
    meta_git_repo_path: { type: "string", nullable: true },
    enabled_tabs: { type: "array", required: true, items: { type: "string" } },
    settings: { type: "object", required: true, properties: {}, additionalProperties: true },
    follower_count: { type: "number", required: true },
    member_count: { type: "number", required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

const CREATE_ORGANIZATION_SCHEMA = {
  type: "object",
  required: ["slug", "name"],
  description: "Payload for creating a new organization namespace.",
  properties: {
    slug: {
      type: "string",
      required: true,
      minLength: 2,
      maxLength: 50,
      description: "URL-safe organization slug (2-50 alphanumeric, dash, or underscore characters).",
    },
    name: {
      type: "string",
      required: true,
      minLength: 1,
      description: "Human-readable organization name.",
    },
    description: {
      type: "string",
      description: "Optional description of the organization.",
    },
    avatarUrl: {
      type: "string",
      description: "Optional avatar image URL for the organization.",
    },
  },
} as const;

const UPSERT_ORGANIZATION_MEMBER_SCHEMA = {
  type: "object",
  description: "Payload for adding or updating an organization member's role. Supply either `userId` or `username`.",
  properties: {
    userId: {
      type: "number",
      min: 1,
      description: "Numeric ID of the target user.",
    },
    username: {
      type: "string",
      minLength: 1,
      description: "Username of the target user (used when userId is omitted).",
    },
    role: {
      type: "string",
      description:
        "Organization role ('owner', 'maintainer', or 'contributor'; aliases 'admin' and 'member' are normalized).",
    },
  },
} as const;

function isValidSlug(slug: string): boolean {
  return /^[a-zA-Z0-9_-]{2,50}$/.test(slug);
}

function normalizeOrgRole(raw: unknown): OrgRole | null {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (s === "owner") return "owner";
  if (s === "maintainer" || s === "admin") return "maintainer";
  if (s === "contributor" || s === "member") return "contributor";
  return null;
}

export function organizationsRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  router.use(defaultApiLimiter);
  const requireOrgWriteScope = requireTokenScope("org:write", "account:write");

  /**
   * GET /api/v1/organizations/my
   *
   * List organizations the authenticated user belongs to.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/organizations",
      path: "/my",
      summary: "List authenticated user's organizations",
      tags: ["organizations"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Organizations the authenticated user belongs to",
          schema: {
            type: "object",
            properties: {
              organizations: { type: "array", required: true, items: ORGANIZATION_WITH_ROLE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const orgs = database.getUserOrganizations(req.user!.id);
      send(200, { organizations: orgs });
    },
  );

  /**
   * POST /api/v1/organizations
   *
   * Create a new organization and assign the creator as 'owner'.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/organizations",
      path: "/",
      summary: "Create a new organization",
      description: "Create a new organization namespace and assign the authenticated creator as 'owner'.",
      tags: ["organizations"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireOrgWriteScope],
      validateRequestBody: true,
      body: CREATE_ORGANIZATION_SCHEMA,
      responses: {
        201: {
          description: "Organization created successfully.",
          schema: {
            type: "object",
            properties: {
              organization: { ...ORGANIZATION_SCHEMA, required: true },
            },
          } as const,
        },
      },
      errorResponses: {
        "400": {
          description: "Invalid organization slug or missing name.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "401": {
          description: "Unauthorized.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "403": {
          description: "Insufficient token scope.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "409": {
          description: "Organization slug already exists or conflicts with a user namespace.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
      },
    },
    ({ req, body, res, send }) => {
      const slug = String(body?.slug ?? "")
        .trim()
        .toLowerCase();
      const name = String(body?.name ?? "").trim();
      const description = body?.description ? String(body.description).trim() : null;
      const avatarUrl = body?.avatarUrl ? String(body.avatarUrl).trim() : null;

      if (!slug || !isValidSlug(slug)) {
        res.status(400).json({ error: "Organization slug must be 2-50 alphanumeric or dash/underscore characters" });
        return;
      }

      if (!name) {
        res.status(400).json({ error: "Organization name is required" });
        return;
      }

      if (!isSafeProfileUrl(avatarUrl)) {
        res.status(400).json({ error: "Invalid URL: must be http://, https://, or a relative path" });
        return;
      }

      const existingOrg = database.getOrganizationBySlug(slug);
      if (existingOrg) {
        res.status(409).json({ error: `Organization with slug '${slug}' already exists` });
        return;
      }

      // Check if user with this username exists (prevent namespace confusion)
      const existingUser = database.getUserByUsername(slug);
      if (existingUser && existingUser.id !== req.user!.id) {
        res.status(409).json({ error: `Namespace '${slug}' is already reserved by a user account` });
        return;
      }

      try {
        const org = database.createOrganization({
          slug,
          name,
          description,
          avatarUrl,
          createdBy: req.user!.id,
        });

        send(201, { organization: org });
      } catch (err: unknown) {
        logger.error("[OrganizationsRouter] Create organization error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create organization") });
      }
    },
  );

  /**
   * GET /api/v1/organizations/:slug
   *
   * Get organization profile and details.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/organizations",
      path: "/:slug",
      summary: "Get organization profile and details",
      tags: ["organizations"],
      middleware: [optionalAuth],
      params: SLUG_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Organization profile, spaces, and members",
          schema: {
            type: "object",
            properties: {
              organization: { ...ORGANIZATION_SCHEMA, required: true },
              spaces: { type: "array", required: true, items: ORGANIZATION_SPACE_SCHEMA },
              members: { type: "array", required: true, items: ORGANIZATION_MEMBER_SCHEMA },
              viewerRole: { type: "string", nullable: true, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const slug = String(params.slug ?? "")
        .trim()
        .toLowerCase();
      const org = database.getOrganizationBySlug(slug);
      if (!org) {
        res.status(404).json({ error: `Organization '${slug}' not found` });
        return;
      }

      const callerRole = req.user ? database.getOrganizationMemberRole(org.id, req.user.id) : null;
      const isMemberOrAdmin = Boolean(callerRole || req.user?.accountType === "admin");
      const spaces = database.getOrganizationSpaces(org.id, req.user?.id);
      const members = database.getOrganizationMembers(org.id);

      const safeOrg = isMemberOrAdmin
        ? org
        : {
            id: org.id,
            slug: org.slug,
            name: org.name,
            display_name: org.display_name,
            description: org.description,
            avatar_url: org.avatar_url,
            banner_url: org.banner_url,
            location: org.location,
            industry_preset: org.industry_preset,
            is_verified: org.is_verified,
            website: org.website,
            created_at: org.created_at,
          };

      send(200, {
        organization: safeOrg,
        spaces,
        members,
        viewerRole: callerRole,
      });
    },
  );

  /**
   * GET /api/v1/organizations/:slug/spaces
   *
   * List Spaces belonging to an organization.
   */
  router.get("/:slug/spaces", optionalAuth, (req: Request, res: Response): void => {
    const slug = String(req.params["slug"] ?? "")
      .trim()
      .toLowerCase();
    const org = database.getOrganizationBySlug(slug);
    if (!org) {
      res.status(404).json({ error: `Organization '${slug}' not found` });
      return;
    }
    const spaces = database.getOrganizationSpaces(org.id, req.user?.id);
    res.json({ spaces });
  });

  /**
   * PATCH /api/v1/organizations/:slug
   * PUT /api/v1/organizations/:slug
   *
   * Update organization profile settings.
   * Requires caller to be an 'owner' or 'maintainer' in the organization.
   */
  const UPDATE_ORGANIZATION_BODY_SCHEMA = {
    type: "object",
    properties: {
      name: { type: "string" },
      display_name: { type: "string", nullable: true },
      displayName: { type: "string", nullable: true },
      description: { type: "string", nullable: true },
      website: { type: "string", nullable: true },
      billing_email: { type: "string", nullable: true },
      billingEmail: { type: "string", nullable: true },
      avatar_url: { type: "string", nullable: true },
      avatarUrl: { type: "string", nullable: true },
      banner_url: { type: "string", nullable: true },
      bannerUrl: { type: "string", nullable: true },
      location: { type: "string", nullable: true },
      industry_preset: { type: "string", nullable: true },
      industryPreset: { type: "string", nullable: true },
    },
  } as const;

  for (const method of ["patch", "put"] as const) {
    registerTypedRoute(
      router,
      {
        method,
        mountPath: "/api/v1/organizations",
        path: "/:slug",
        summary: "Update organization profile settings",
        tags: ["organizations"],
        security: AUTH_SECURITY,
        middleware: [requireAuth, requireOrgWriteScope],
        params: SLUG_PARAM_SCHEMA,
        body: UPDATE_ORGANIZATION_BODY_SCHEMA,
        responses: {
          200: {
            description: "Organization updated",
            schema: {
              type: "object",
              properties: {
                success: { type: "boolean", required: true },
                organization: { ...ORGANIZATION_SCHEMA, nullable: true, required: true },
              },
            } as const,
          },
        },
      },
      ({ req, params, body, res, send }): void => {
        const slug = String(params.slug ?? "")
          .trim()
          .toLowerCase();
        const org = database.getOrganizationBySlug(slug);
        if (!org) {
          res.status(404).json({ error: `Organization '${slug}' not found` });
          return;
        }

        const callerRole = database.getOrganizationMemberRole(org.id, req.user!.id);
        const isAdmin =
          req.user!.account_type === "admin" || req.user!.accountType === "admin" || req.user!.role === "admin";
        if (!isAdmin && callerRole !== "owner" && callerRole !== "maintainer") {
          res.status(403).json({ error: "Only organization owners or maintainers can update organization settings" });
          return;
        }

        const payload = body ?? {};
        const displayNameRaw =
          payload.display_name !== undefined
            ? payload.display_name
            : payload.displayName !== undefined
              ? payload.displayName
              : undefined;
        const nameRaw =
          payload.name !== undefined ? payload.name : displayNameRaw !== undefined ? displayNameRaw : undefined;
        const descriptionRaw = payload.description !== undefined ? payload.description : undefined;
        const websiteRaw = payload.website !== undefined ? payload.website : undefined;
        const billingEmailRaw =
          payload.billing_email !== undefined
            ? payload.billing_email
            : payload.billingEmail !== undefined
              ? payload.billingEmail
              : undefined;
        const avatarUrlRaw =
          payload.avatar_url !== undefined
            ? payload.avatar_url
            : payload.avatarUrl !== undefined
              ? payload.avatarUrl
              : undefined;
        const bannerUrlRaw =
          payload.banner_url !== undefined
            ? payload.banner_url
            : payload.bannerUrl !== undefined
              ? payload.bannerUrl
              : undefined;
        const locationRaw = payload.location !== undefined ? payload.location : undefined;
        const industryPresetRaw =
          payload.industry_preset !== undefined
            ? payload.industry_preset
            : payload.industryPreset !== undefined
              ? payload.industryPreset
              : undefined;

        if (!isSafeProfileUrl(websiteRaw) || !isSafeProfileUrl(avatarUrlRaw) || !isSafeProfileUrl(bannerUrlRaw)) {
          res.status(400).json({ error: "Invalid URL: must be http://, https://, or a relative path" });
          return;
        }

        try {
          const updated = database.updateOrganization(org.id, {
            name: typeof nameRaw === "string" && nameRaw.trim() ? nameRaw.trim() : undefined,
            display_name:
              displayNameRaw !== undefined ? (displayNameRaw ? String(displayNameRaw).trim() : null) : undefined,
            description:
              descriptionRaw !== undefined ? (descriptionRaw ? String(descriptionRaw).trim() : null) : undefined,
            website: websiteRaw !== undefined ? (websiteRaw ? String(websiteRaw).trim() : null) : undefined,
            billing_email:
              billingEmailRaw !== undefined ? (billingEmailRaw ? String(billingEmailRaw).trim() : null) : undefined,
            avatar_url: avatarUrlRaw !== undefined ? (avatarUrlRaw ? String(avatarUrlRaw).trim() : null) : undefined,
            banner_url: bannerUrlRaw !== undefined ? (bannerUrlRaw ? String(bannerUrlRaw).trim() : null) : undefined,
            location: locationRaw !== undefined ? (locationRaw ? String(locationRaw).trim() : null) : undefined,
            industry_preset:
              industryPresetRaw !== undefined
                ? industryPresetRaw
                  ? String(industryPresetRaw).trim()
                  : null
                : undefined,
          });

          send(200, { success: true, organization: updated });
        } catch (err: unknown) {
          logger.error("[OrganizationsRouter] Update organization error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to update organization") });
        }
      },
    );
  }

  /**
   * GET /api/v1/organizations/:slug/members
   *
   * List members of an organization.
   * Requires authenticated caller to be a member of the organization or an instance admin.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/organizations",
      path: "/:slug/members",
      summary: "List organization members",
      tags: ["organizations"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: SLUG_PARAM_SCHEMA,
      responses: {
        200: {
          description: "List of organization members",
          schema: {
            type: "object",
            properties: {
              members: { type: "array", required: true, items: ORGANIZATION_MEMBER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const slug = String(params.slug ?? "")
        .trim()
        .toLowerCase();
      const org = database.getOrganizationBySlug(slug);
      if (!org) {
        res.status(404).json({ error: `Organization '${slug}' not found` });
        return;
      }

      const callerRole = database.getOrganizationMemberRole(org.id, req.user!.id);
      const isAdmin =
        req.user!.account_type === "admin" || req.user!.accountType === "admin" || req.user!.role === "admin";
      if (!isAdmin && !callerRole) {
        res.status(403).json({ error: "Only organization members can view the member list" });
        return;
      }

      const members = database.getOrganizationMembers(org.id);
      send(200, { members });
    },
  );

  const handleUpsertMemberRole = (
    req: Request,
    res: Response,
    targetParam?: string,
    onSuccess?: (payload: { success: boolean; role: OrgRole; message: string }) => void,
  ): void => {
    const slug = String(req.params["slug"] ?? "")
      .trim()
      .toLowerCase();
    const org = database.getOrganizationBySlug(slug);
    if (!org) {
      res.status(404).json({ error: `Organization '${slug}' not found` });
      return;
    }

    const callerRole = database.getOrganizationMemberRole(org.id, req.user!.id);
    const isAdmin =
      req.user!.account_type === "admin" || req.user!.accountType === "admin" || req.user!.role === "admin";
    if (!isAdmin && callerRole !== "owner" && callerRole !== "maintainer") {
      res.status(403).json({ error: "Only organization owners or maintainers can manage membership" });
      return;
    }

    const role = normalizeOrgRole(req.body?.role ?? "contributor");
    if (!role) {
      res.status(400).json({ error: "Role must be 'owner', 'maintainer', or 'contributor'" });
      return;
    }

    let targetUserId = Number(targetParam ?? req.body?.userId);
    if (!targetUserId || Number.isNaN(targetUserId)) {
      const usernameCandidate = String(targetParam ?? req.body?.username ?? "").trim();
      if (usernameCandidate) {
        const targetUser = database.getUserByUsername(usernameCandidate);
        if (targetUser) targetUserId = targetUser.id;
      }
    }

    if (!targetUserId || Number.isNaN(targetUserId) || !database.getUserById(targetUserId)) {
      res.status(400).json({ error: "Valid userId or username is required" });
      return;
    }

    const targetCurrentRole = database.getOrganizationMemberRole(org.id, targetUserId);
    if (!isAdmin && callerRole === "maintainer") {
      if (role === "owner") {
        res.status(403).json({ error: "Maintainers cannot assign the 'owner' role" });
        return;
      }
      if (targetCurrentRole === "owner") {
        res.status(403).json({ error: "Maintainers cannot modify an organization owner" });
        return;
      }
    }

    if (targetCurrentRole === "owner" && role !== "owner") {
      const members = database.getOrganizationMembers(org.id);
      const ownerCount = members.filter((m) => m.role === "owner").length;
      if (ownerCount <= 1) {
        res.status(400).json({ error: "Cannot demote the last remaining owner of the organization" });
        return;
      }
    }

    try {
      database.addOrganizationMember(org.id, targetUserId, role);
      const payload = { success: true, role, message: `Member role set to '${role}'` };
      if (onSuccess) {
        onSuccess(payload);
      } else {
        res.json(payload);
      }
    } catch {
      res.status(500).json({ error: "Failed to update organization member" });
    }
  };

  /**
   * POST /api/v1/organizations/:slug/members
   *
   * Add or update an organization member's role.
   * Requires caller to be an 'owner' or 'maintainer' in the organization.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/organizations",
      path: "/:slug/members",
      summary: "Add or update an organization member",
      description: "Add a user to an organization or update their role. Requires owner or maintainer privileges.",
      tags: ["organizations"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireOrgWriteScope],
      validateRequestBody: true,
      params: SLUG_PARAM_SCHEMA,
      body: UPSERT_ORGANIZATION_MEMBER_SCHEMA,
      responses: {
        200: {
          description: "Member role added or updated successfully.",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              role: { type: "string", enum: ["owner", "maintainer", "contributor"] as const, required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
      errorResponses: {
        "400": {
          description: "Invalid role, missing userId/username, or cannot demote last owner.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "401": {
          description: "Unauthorized.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "403": {
          description: "Caller lacks permission to manage organization membership.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "404": {
          description: "Organization not found.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
      },
    },
    ({ req, res, send }) => {
      handleUpsertMemberRole(req, res, undefined, (payload) => send(200, payload));
    },
  );

  /**
   * PATCH /api/v1/organizations/:slug/members/:userOrId
   * PUT /api/v1/organizations/:slug/members/:userOrId
   *
   * Update an existing member's role by username or userId.
   */
  for (const method of ["patch", "put"] as const) {
    registerTypedRoute(
      router,
      {
        method,
        mountPath: "/api/v1/organizations",
        path: "/:slug/members/:userOrId",
        summary: "Update an organization member's role",
        tags: ["organizations"],
        security: AUTH_SECURITY,
        middleware: [requireAuth, requireOrgWriteScope],
        params: {
          type: "object",
          properties: {
            slug: { type: "string", required: true },
            userOrId: { type: "string", required: true },
          },
        } as const,
        body: UPSERT_ORGANIZATION_MEMBER_SCHEMA,
        responses: {
          200: {
            description: "Member role updated successfully",
            schema: {
              type: "object",
              properties: {
                success: { type: "boolean", required: true },
                role: { type: "string", enum: ["owner", "maintainer", "contributor"] as const, required: true },
                message: { type: "string", required: true },
              },
            } as const,
          },
        },
      },
      ({ req, params, res, send }): void => {
        handleUpsertMemberRole(req, res, String(params.userOrId ?? ""), (payload) => send(200, payload));
      },
    );
  }

  /**
   * DELETE /api/v1/organizations/:slug/members/:userId
   *
   * Remove a member from the organization.
   * Requires caller to be an 'owner' in the organization.
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/organizations",
      path: "/:slug/members/:userId",
      summary: "Remove a member from an organization",
      tags: ["organizations"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, requireOrgWriteScope],
      params: {
        type: "object",
        properties: {
          slug: { type: "string", required: true },
          userId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Member removed from organization",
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
    ({ req, params, res, send }): void => {
      const slug = String(params.slug ?? "")
        .trim()
        .toLowerCase();
      const rawUserParam = String(params.userId ?? "").trim();
      let targetUserId = Number(rawUserParam);
      if (!targetUserId || Number.isNaN(targetUserId)) {
        const targetUser = database.getUserByUsername(rawUserParam);
        if (targetUser) targetUserId = targetUser.id;
      }

      const org = database.getOrganizationBySlug(slug);
      if (!org) {
        res.status(404).json({ error: `Organization '${slug}' not found` });
        return;
      }

      const callerRole = database.getOrganizationMemberRole(org.id, req.user!.id);
      const isAdmin =
        req.user!.account_type === "admin" || req.user!.accountType === "admin" || req.user!.role === "admin";
      if (!isAdmin && callerRole !== "owner") {
        res.status(403).json({ error: "Only organization owners can remove members" });
        return;
      }

      const targetRole = database.getOrganizationMemberRole(org.id, targetUserId);
      if (targetRole === "owner") {
        const members = database.getOrganizationMembers(org.id);
        const ownerCount = members.filter((m) => m.role === "owner").length;
        if (ownerCount <= 1) {
          res.status(400).json({ error: "Cannot remove the last remaining owner of the organization" });
          return;
        }
      }

      const removed = database.removeOrganizationMember(org.id, targetUserId);
      if (!removed) {
        res.status(404).json({ error: "Member not found in organization" });
        return;
      }

      send(200, { success: true, message: "Member removed from organization" });
    },
  );

  return router;
}
