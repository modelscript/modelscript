// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import rateLimit, { type RateLimitRequestHandler } from "express-rate-limit";
import fs from "node:fs";

import type { LibraryDatabase, SpaceRole, SpaceVisibility } from "../../database.js";
import type { ObjectSchema } from "../../middleware/validate.js";
import type { LocalGitVaultService } from "../../services/local-git-vault.js";
import { resolveSpaceGitRepoPath } from "../../services/spaces/space-git-vault.js";

export type SpaceRecord = NonNullable<ReturnType<LibraryDatabase["getSpaceByNamespaceAndSlug"]>>;

export function isValidSlug(slug: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$/.test(slug);
}

export const VALID_SPACE_ROLES: readonly SpaceRole[] = [
  "owner",
  "lead_engineer",
  "approver",
  "contributor",
  "reviewer",
  "viewer",
];

export const VALID_VISIBILITIES: readonly SpaceVisibility[] = ["public", "unlisted", "internal", "private"];

export const SPACE_AUTH_SECURITY: Array<Record<string, string[]>> = [
  { bearerAuth: [] },
  { cookieAuth: [] },
  { patAuth: [] },
];

export const SPACE_PARAMS_SCHEMA = {
  type: "object",
  properties: {
    namespace: { type: "string", required: true },
    slug: { type: "string", required: true },
  },
} as const;

export const SPACE_RECORD_SCHEMA = {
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

export const SPACE_CHANNEL_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    space_id: { type: "string", required: true },
    slug: { type: "string", required: true },
    name: { type: "string", required: true },
    topic: { type: "string", required: true, nullable: true },
    kind: {
      type: "string",
      enum: ["text", "announcement", "bot_feed", "telemetry", "ecr_review"] as const,
      required: true,
    },
    position: { type: "number", required: true },
    is_private: { type: "boolean", required: true },
    unread_count: { type: "number" },
    unread_mentions_count: { type: "number" },
    created_at: { type: "string", required: true },
  },
} as const;

export const SPACE_PAGE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    space_id: { type: "string", required: true },
    slug: { type: "string", required: true },
    title: { type: "string", required: true },
    summary: { type: "string", required: true, nullable: true },
    content_markdown: { type: "string", required: true },
    path_in_git: { type: "string", required: true },
    parent_id: { type: "string", required: true, nullable: true },
    order_index: { type: "number", required: true },
    last_commit_sha: { type: "string", required: true, nullable: true },
    author_user_id: { type: "number", required: true, nullable: true },
    author_username: { type: "string", nullable: true },
    is_published: { type: "boolean", required: true },
    embedded_artifacts: { type: "array", required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

export const SPACE_MEMBER_SCHEMA = {
  type: "object",
  properties: {
    space_id: { type: "string", required: true },
    user_id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string", required: true, nullable: true },
    avatar_url: { type: "string", required: true, nullable: true },
    role: {
      type: "string",
      enum: ["owner", "lead_engineer", "approver", "contributor", "reviewer", "viewer"] as const,
      required: true,
    },
    created_at: { type: "string", required: true },
  },
} as const;

export const SPACE_ECO_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    space_id: { type: "string", required: true },
    eco_number: { type: "number", required: true },
    title: { type: "string", required: true },
    description: { type: "string", required: true },
    status: {
      type: "string",
      enum: ["draft", "open", "in_review", "approved", "merged", "rejected"] as const,
      required: true,
    },
    severity: { type: "string", enum: ["minor", "standard", "major", "safety_critical"] as const, required: true },
    source_branch: { type: "string", required: true },
    target_branch: { type: "string", required: true },
    author_id: { type: "number", required: true, nullable: true },
    author_username: { type: "string", required: true, nullable: true },
    impacted_models: { type: "array", required: true, items: { type: "string" } },
    simulation_gate_status: {
      type: "string",
      enum: ["pending", "running", "passed", "failed"] as const,
      required: true,
    },
    simulation_summary: { type: "object", required: true, properties: {}, additionalProperties: true },
    promoted_from_msg_id: { type: "string", required: true, nullable: true },
    approvals: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          eco_id: { type: "string", required: true },
          user_id: { type: "number", required: true },
          username: { type: "string", required: true },
          display_name: { type: "string", required: true, nullable: true },
          role: { type: "string", required: true },
          decision: { type: "string", enum: ["approved", "changes_requested", "rejected"] as const, required: true },
          comment: { type: "string", required: true, nullable: true },
          signature_hex: { type: "string", required: true, nullable: true },
          created_at: { type: "string", required: true },
        },
      },
    },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

export const SPACE_ISSUE_COMMENT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    issue_id: { type: "string", required: true },
    user_id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string", required: true, nullable: true },
    content: { type: "string", required: true },
    created_at: { type: "string", required: true },
  },
} as const;

export const SPACE_ISSUE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    space_id: { type: "string", required: true },
    issue_number: { type: "number", required: true },
    title: { type: "string", required: true },
    description: { type: "string", required: true },
    status: { type: "string", enum: ["open", "closed"] as const, required: true },
    severity: { type: "string", enum: ["minor", "standard", "major", "safety_critical"] as const, required: true },
    author_id: { type: "number", required: true, nullable: true },
    author_username: { type: "string", required: true, nullable: true },
    impacted_models: { type: "array", required: true, items: { type: "string" } },
    labels: { type: "array", required: true, items: { type: "string" } },
    linked_pr_number: { type: "number", required: true, nullable: true },
    closed_at: { type: "string", required: true, nullable: true },
    external_source: { type: "string", enum: ["jira", "github", "gitlab", "polarion"] as const, nullable: true },
    external_key: { type: "string", nullable: true },
    external_url: { type: "string", nullable: true },
    external_updated_at: { type: "string", nullable: true },
    sync_status: { type: "string", enum: ["synced", "pending_push", "conflict"] as const },
    comments: {
      type: "array",
      items: SPACE_ISSUE_COMMENT_SCHEMA,
    },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

export const SPACE_MESSAGE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    channel_id: { type: "string", required: true },
    space_id: { type: "string", required: true },
    author_id: { type: "number", required: true, nullable: true },
    author_username: { type: "string", required: true, nullable: true },
    author_display_name: { type: "string", required: true, nullable: true },
    author_avatar_url: { type: "string", required: true, nullable: true },
    sender_type: { type: "string", enum: ["user", "bot", "telemetry_hook", "ci_runner"] as const, required: true },
    sender_name: { type: "string", required: true, nullable: true },
    content: { type: "string", required: true },
    reply_to_id: { type: "string", required: true, nullable: true },
    thread_reply_count: { type: "number", required: true },
    attachments: { type: "array", required: true },
    embedded_artifacts: { type: "array", required: true },
    reactions: {
      type: "object",
      required: true,
      properties: {},
      additionalProperties: { type: "array", items: { type: "string" } },
    },
    promoted_target_type: { type: "string", required: true, nullable: true },
    promoted_target_id: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    edited_at: { type: "string", required: true, nullable: true },
  },
} as const;

export const SPACE_WORKFLOW_RUN_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    space_id: { type: "string", required: true },
    eco_id: { type: "string", required: true, nullable: true },
    provider: { type: "string", enum: ["github", "gitlab", "modelscript"] as const, required: true },
    workflow_file: { type: "string", required: true },
    workflow_name: { type: "string", required: true },
    trigger_event: { type: "string", required: true },
    commit_sha: { type: "string", required: true, nullable: true },
    ref: { type: "string", required: true, nullable: true },
    status: { type: "string", enum: ["pending", "running", "passed", "failed", "cancelled"] as const, required: true },
    conclusion: { type: "string", required: true, nullable: true },
    started_at: { type: "string", required: true },
    completed_at: { type: "string", required: true, nullable: true },
    duration_ms: { type: "number", required: true },
    jobs: { type: "array", required: true },
    artifacts: { type: "array", required: true },
    summary: { type: "object", required: true, properties: {}, additionalProperties: true },
    logs: { type: "string", required: true },
  },
} as const;

export const SPACE_ECO_DIFF_SCHEMA = {
  type: "object",
  properties: {
    sourceBranch: { type: "string", required: true },
    targetBranch: { type: "string", required: true },
    mergeBaseSha: { type: "string" },
    files: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          filename: { type: "string", required: true },
          language: { type: "string", required: true },
          oldContent: { type: "string", required: true },
          newContent: { type: "string", required: true },
          ancestorContent: { type: "string" },
          additions: { type: "number", required: true },
          deletions: { type: "number", required: true },
          status: { type: "string", enum: ["modified", "added", "deleted"] as const, required: true },
        },
      },
    },
    totalAdditions: { type: "number", required: true },
    totalDeletions: { type: "number", required: true },
  },
} as const;

export const SPACE_ECO_SIMULATION_SCHEMA = {
  type: "object",
  properties: {
    gateStatus: { type: "string", enum: ["pending", "running", "passed", "failed"] as const, required: true },
    checkedAt: { type: "string", required: true },
    solver: { type: "string", required: true },
    tolerance: { type: "number", required: true },
    maxRelError: { type: "number", required: true },
    variablesCount: { type: "number", required: true },
    equationsCount: { type: "number", required: true },
    trajectories: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          time: { type: "number", required: true },
          baseline: { type: "number", required: true },
          branch: { type: "number", required: true },
          upperTolerance: { type: "number", required: true },
          lowerTolerance: { type: "number", required: true },
        },
      },
    },
    checks: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          name: { type: "string", required: true },
          status: { type: "string", enum: ["passed", "failed"] as const, required: true },
          value: { type: "string", required: true },
          limit: { type: "string", required: true },
          margin: { type: "string", required: true },
        },
      },
    },
    workflowRunsCount: { type: "number" },
    latestWorkflowRun: {
      type: "object",
      nullable: true,
      properties: {
        id: { type: "string", required: true },
        provider: { type: "string", required: true },
        workflowName: { type: "string", required: true },
        status: { type: "string", required: true },
        durationMs: { type: "number", required: true },
        startedAt: { type: "string", required: true },
      },
    },
  },
} as const;

export const SPACE_ECO_IMPACT_SCHEMA = {
  type: "object",
  properties: {
    directModels: { type: "array", required: true, items: { type: "string" } },
    downstreamDependencies: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          model: { type: "string", required: true },
          dependencyType: { type: "string", required: true },
          path: { type: "string", required: true },
        },
      },
    },
    allocatedRequirements: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          reqId: { type: "string", required: true },
          title: { type: "string", required: true },
          standard: { type: "string", required: true },
          status: { type: "string", enum: ["satisfied", "violated"] as const, required: true },
        },
      },
    },
    riskScore: { type: "string", enum: ["low", "medium", "high", "safety_critical"] as const, required: true },
  },
} as const;

export const SPACE_ECO_BOM_SCHEMA = {
  type: "object",
  properties: {
    sourceBranch: { type: "string", required: true },
    targetBranch: { type: "string", required: true },
    summary: {
      type: "object",
      required: true,
      properties: {
        totalPartsDelta: { type: "number", required: true },
        massDeltaKg: { type: "number", required: true },
        costDeltaUsd: { type: "number", required: true },
        carbonDeltaKgCo2: { type: "number", required: true },
      },
    },
    parts: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          partNumber: { type: "string", required: true },
          name: { type: "string", required: true },
          category: { type: "string", required: true },
          changeStatus: {
            type: "string",
            enum: ["added", "removed", "modified", "unchanged"] as const,
            required: true,
          },
          baselineQuantity: { type: "number", required: true },
          targetQuantity: { type: "number", required: true },
          unitCostUsd: { type: "number", required: true },
          massKg: { type: "number", required: true },
          packageDependency: { type: "string" },
          variantOverrides: { type: "object", properties: {}, additionalProperties: true },
        },
      },
    },
  },
} as const;

export const CREATE_ECO_TYPED_SCHEMA = {
  type: "object",
  required: ["title"],
  description: "Payload for creating a PLM Engineering Change Order (ECO) proposal in a Space.",
  properties: {
    title: {
      type: "string",
      required: true,
      minLength: 1,
      description: "Short title summarizing the Engineering Change Order.",
    },
    description: {
      type: "string",
      description: "Detailed markdown rationale and engineering impact description.",
    },
    severity: {
      type: "string",
      description: "Change severity classification (e.g., 'standard', 'minor', 'major', 'safety_critical').",
    },
    sourceBranch: {
      type: "string",
      description: "Source Git branch containing proposed model changes.",
    },
    targetBranch: {
      type: "string",
      description: "Target Git branch for merging (defaults to the Space default branch).",
    },
    impactedModels: {
      type: "array",
      items: { type: "string" },
      description: "List of fully-qualified model or component identifiers impacted by this ECO.",
    },
  },
} as const;

export const CREATE_SPACE_TYPED_SCHEMA = {
  type: "object",
  required: ["slug", "name"],
  description: "Payload for creating a new engineering Space under a user or organization namespace.",
  properties: {
    slug: {
      type: "string",
      required: true,
      minLength: 2,
      maxLength: 64,
      description: "URL-safe space slug (2-64 alphanumeric, dash, or underscore characters).",
    },
    name: {
      type: "string",
      required: true,
      minLength: 1,
      description: "Human-readable display name of the engineering Space.",
    },
    tagline: {
      type: "string",
      description: "Short one-line summary of the Space.",
    },
    description: {
      type: "string",
      description: "Detailed markdown description of the Space.",
    },
    ownerType: {
      type: "string",
      enum: ["user", "organization"] as const,
      description: "Owner namespace kind (defaults to 'user').",
    },
    organizationId: {
      type: "number",
      min: 1,
      description: "Organization numeric ID when ownerType is 'organization'.",
    },
    organizationSlug: {
      type: "string",
      description: "Organization slug when ownerType is 'organization'.",
    },
    domainPreset: {
      type: "string",
      description: "Engineering domain preset identifier (defaults to 'systems_general').",
    },
    visibility: {
      type: "string",
      enum: ["public", "unlisted"] as const,
      description: "Visibility level for the Space (defaults to 'public').",
    },
    avatarUrl: {
      type: "string",
      description: "Optional avatar image URL for the Space.",
    },
    bannerUrl: {
      type: "string",
      description: "Optional banner image URL for the Space.",
    },
    defaultBranch: {
      type: "string",
      description: "Default Git branch name (defaults to 'main').",
    },
  },
} as const;

export const createSpaceSchema: ObjectSchema = {
  type: "object",
  required: ["slug", "name"],
  description: "Payload for creating a new engineering Space under a user or organization namespace.",
  properties: {
    slug: {
      type: "string",
      required: true,
      minLength: 2,
      maxLength: 64,
      description: "URL-safe space slug (2-64 alphanumeric, dash, or underscore characters).",
    },
    name: {
      type: "string",
      required: true,
      minLength: 1,
      description: "Human-readable display name of the engineering Space.",
    },
    tagline: {
      type: "string",
      description: "Short one-line summary of the Space.",
    },
    description: {
      type: "string",
      description: "Detailed markdown description of the Space.",
    },
    ownerType: {
      type: "string",
      enum: ["user", "organization"],
      description: "Owner namespace kind (defaults to 'user').",
    },
    organizationId: {
      type: "number",
      min: 1,
      description: "Organization numeric ID when ownerType is 'organization'.",
    },
    organizationSlug: {
      type: "string",
      description: "Organization slug when ownerType is 'organization'.",
    },
    domainPreset: {
      type: "string",
      description: "Engineering domain preset identifier (defaults to 'systems_general').",
    },
    visibility: {
      type: "string",
      enum: ["public", "unlisted"],
      description: "Visibility level for the Space (defaults to 'public').",
    },
    avatarUrl: {
      type: "string",
      description: "Optional avatar image URL for the Space.",
    },
    bannerUrl: {
      type: "string",
      description: "Optional banner image URL for the Space.",
    },
    defaultBranch: {
      type: "string",
      description: "Default Git branch name (defaults to 'main').",
    },
  },
};

export const createEcoSchema: ObjectSchema = {
  type: "object",
  required: ["title"],
  description: "Payload for creating a PLM Engineering Change Order (ECO) proposal in a Space.",
  properties: {
    title: {
      type: "string",
      required: true,
      minLength: 1,
      description: "Short title summarizing the Engineering Change Order.",
    },
    description: {
      type: "string",
      description: "Detailed markdown rationale and engineering impact description.",
    },
    severity: {
      type: "string",
      description: "Change severity classification (e.g., 'standard', 'minor', 'major', 'safety_critical').",
    },
    sourceBranch: {
      type: "string",
      description: "Source Git branch containing proposed model changes.",
    },
    targetBranch: {
      type: "string",
      description: "Target Git branch for merging (defaults to the Space default branch).",
    },
    impactedModels: {
      type: "array",
      items: { type: "string" },
      description: "List of fully-qualified model or component identifiers impacted by this ECO.",
    },
  },
};

export function isCallerAdmin(req: Request): boolean {
  return Boolean(
    req.user && (req.user.account_type === "admin" || req.user.accountType === "admin" || req.user.role === "admin"),
  );
}

/**
 * Looks up a Space from `:namespace` and `:slug` route params, sending a 404 JSON response if missing.
 */
export function findSpaceOr404(database: LibraryDatabase, req: Request, res: Response): SpaceRecord | null {
  const space = database.getSpaceByNamespaceAndSlug(
    String(req.params["namespace"] ?? ""),
    String(req.params["slug"] ?? ""),
  );
  if (!space) {
    res.status(404).json({ error: "Space not found" });
    return null;
  }
  return space;
}

/**
 * Resolves the on-disk bare Git repository path for a Space, checking the stored path, database dir, and vault.
 */
export function resolveSpaceBareRepoPath(
  database: LibraryDatabase,
  localGitVault: LocalGitVaultService,
  space: {
    git_repo_path?: string | null | undefined;
    owner_namespace: string;
    slug: string;
  },
): string | null {
  if (space.git_repo_path && fs.existsSync(space.git_repo_path)) {
    return space.git_repo_path;
  }
  const dbRepoPath = resolveSpaceGitRepoPath(database.dbDir, space.owner_namespace, space.slug);
  if (dbRepoPath && fs.existsSync(dbRepoPath)) {
    return dbRepoPath;
  }
  return localGitVault.resolveLocalGitRepoDir(space.owner_namespace, space.slug);
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and sanitizes an optional avatar or banner URL.
 * Allows null/empty -> null, safe relative paths starting with '/' (not '//' or '/\\'),
 * or http:/https: URLs. Throws an Error for unsafe schemes (javascript:, data:, vbscript:, etc.) or malformed URLs.
 */
export function sanitizeSafeHttpUrl(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new Error("URL must be a string");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (hasControlChars(trimmed)) {
    throw new Error("URL contains invalid control characters");
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
      throw new Error("Protocol-relative URLs are not allowed");
    }
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid URL format");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL protocol '${parsed.protocol}'. Only http:, https:, or relative '/' paths are allowed.`,
    );
  }
  return trimmed;
}

/**
 * Parses optional `offset` and `limit` query parameters with safe `Number.isFinite` clamping.
 */
export function parsePaginationQuery(
  query: Record<string, unknown> | undefined,
  opts?: { defaultLimit?: number | undefined; maxLimit?: number | undefined },
): { hasOffset: boolean; hasLimit: boolean; offset: number; limit: number | undefined } {
  const maxLimit = opts?.maxLimit ?? 250;
  const rawOffset = query?.["offset"];
  const rawLimit = query?.["limit"];
  const hasOffset = rawOffset !== undefined && String(rawOffset).trim() !== "";
  const hasLimit = rawLimit !== undefined && String(rawLimit).trim() !== "";

  let offset = 0;
  if (hasOffset) {
    const parsedOffset = Number(rawOffset);
    if (Number.isFinite(parsedOffset)) {
      offset = Math.max(0, Math.trunc(parsedOffset));
    }
  }

  let limit: number | undefined = opts?.defaultLimit;
  if (hasLimit) {
    const parsedLimit = Number(rawLimit);
    if (Number.isFinite(parsedLimit)) {
      limit = Math.min(Math.max(1, Math.trunc(parsedLimit)), maxLimit);
    }
  }

  return { hasOffset, hasLimit, offset, limit };
}

/**
 * Applies optional `offset` and `limit` slicing to an array while preserving exact default output when omitted.
 */
export function paginateSpaceItems<T>(items: T[], query: Record<string, unknown> | undefined, maxLimit = 250): T[] {
  const { hasOffset, hasLimit, offset, limit } = parsePaginationQuery(query, { maxLimit });
  if (!hasOffset && !hasLimit) {
    return items;
  }
  if (limit !== undefined) {
    return items.slice(offset, offset + limit);
  }
  return items.slice(offset);
}

/**
 * Per-endpoint rate limiter for expensive Space actions (30 req/min outside test mode).
 */
export function createExpensiveSpaceActionLimiter(): RateLimitRequestHandler {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const user = (req as { user?: { userId?: number | string | undefined; id?: number | string | undefined } }).user;
      const uid = user?.userId ?? user?.id;
      if (uid !== undefined && uid !== null && String(uid).length > 0) {
        return `user:${String(uid)}`;
      }
      return req.ip || req.socket?.remoteAddress || "unknown";
    },
    validate: { keyGeneratorIpFallback: false },
    skip: () => process.env["NODE_ENV"] === "test",
    message: { error: "Rate limit exceeded for expensive Space operation. Please try again shortly." },
  });
}
