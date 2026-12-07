// SPDX-License-Identifier: AGPL-3.0-or-later

import { api } from "./client";
import type { Organization, OrganizationMember, OrgRole } from "./organizations";
import { typedApiRequest, type TypedApiOptions } from "./typed-client";
import type { GitlabBranch, GitlabCommit, GitlabTreeNode } from "./vcs";

export type SpaceOwnerType = "user" | "organization";
export type SpaceVisibility = "public" | "unlisted" | "internal" | "private";
export type SpaceRole = "owner" | "lead_engineer" | "approver" | "contributor" | "reviewer" | "viewer";
export type SpaceChannelKind = "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";

export interface SpaceDomainPreset {
  id: string;
  name: string;
  shortLabel: string;
  icon: string;
  accentColor: string;
  description: string;
  replacesTools: string[];
  complianceStandards: string[];
  languages: string[];
  enabledTabs: string[];
  sampleCodeSnippet: {
    language: string;
    title: string;
    code: string;
  };
}

export interface SpaceRecord {
  id: string;
  slug: string;
  name: string;
  tagline: string | null;
  description: string | null;
  owner_type: SpaceOwnerType;
  user_id: number | null;
  organization_id: number | null;
  owner_namespace: string;
  owner_display_name: string | null;
  owner_avatar_url: string | null;
  domain_preset: string;
  visibility: SpaceVisibility;
  avatar_url: string | null;
  banner_url: string | null;
  default_branch: string;
  git_repo_path: string | null;
  meta_git_repo_path?: string | null;
  enabled_tabs: string[];
  settings: Record<string, unknown>;
  follower_count: number;
  member_count: number;
  created_at: string;
  updated_at: string;
}

export interface SpaceMemberRecord {
  space_id: string;
  user_id: number;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  role: SpaceRole;
  created_at: string;
}

export interface SpacePageRecord {
  id: string;
  space_id: string;
  slug: string;
  title: string;
  summary: string | null;
  content_markdown: string;
  path_in_git: string;
  parent_id: string | null;
  order_index: number;
  last_commit_sha: string | null;
  author_user_id: number | null;
  author_username?: string | null;
  is_published: boolean;
  embedded_artifacts: unknown[];
  created_at: string;
  updated_at: string;
}

export interface SpaceChannelRecord {
  id: string;
  space_id: string;
  slug: string;
  name: string;
  topic: string | null;
  kind: SpaceChannelKind;
  position: number;
  is_private: boolean;
  unread_count?: number;
  unread_mentions_count?: number;
  created_at: string;
}

export interface SpaceMessageRecord {
  id: string;
  channel_id: string;
  space_id: string;
  author_id: number | null;
  author_username: string | null;
  author_display_name: string | null;
  author_avatar_url: string | null;
  sender_type: "user" | "bot" | "telemetry_hook" | "ci_runner";
  sender_name: string | null;
  content: string;
  reply_to_id: string | null;
  thread_reply_count: number;
  attachments: unknown[];
  embedded_artifacts: unknown[];
  reactions: Record<string, string[]>;
  promoted_target_type: string | null;
  promoted_target_id: string | null;
  created_at: string;
  edited_at: string | null;
}

export interface SpaceEcoApprovalRecord {
  eco_id: string;
  user_id: number;
  username: string;
  display_name: string | null;
  role: string;
  decision: "approved" | "changes_requested" | "rejected";
  comment: string | null;
  signature_hex: string | null;
  created_at: string;
}

export interface SpaceEcoProposalRecord {
  id: string;
  space_id: string;
  eco_number: number;
  title: string;
  description: string;
  status: "draft" | "open" | "in_review" | "approved" | "merged" | "rejected";
  severity: "minor" | "standard" | "major" | "safety_critical";
  source_branch: string;
  target_branch: string;
  author_id: number | null;
  author_username: string | null;
  impacted_models: string[];
  simulation_gate_status: "pending" | "running" | "passed" | "failed";
  simulation_summary: Record<string, unknown>;
  promoted_from_msg_id: string | null;
  approvals: SpaceEcoApprovalRecord[];
  created_at: string;
  updated_at: string;
}

export interface SpaceIssueRecord {
  id: string;
  space_id: string;
  issue_number: number;
  title: string;
  description: string;
  status: "open" | "closed";
  severity: "minor" | "standard" | "major" | "safety_critical";
  author_id: number | null;
  author_username: string | null;
  impacted_models: string[];
  labels: string[];
  linked_pr_number: number | null;
  closed_at: string | null;
  external_source?: "jira" | "github" | "gitlab" | "polarion" | null | undefined;
  external_key?: string | null | undefined;
  external_url?: string | null | undefined;
  external_updated_at?: string | null | undefined;
  sync_status?: "synced" | "pending_push" | "conflict" | undefined;
  source_type?: "manual" | "post" | "wiki" | "transclusion" | "chat" | "rlvr_failure" | undefined;
  source_ref_id?: string | null | undefined;
  source_url?: string | null | undefined;
  source_excerpt?: string | null | undefined;
  sourceType?: "manual" | "post" | "wiki" | "transclusion" | "chat" | "rlvr_failure" | undefined;
  sourceRefId?: string | null | undefined;
  sourceUrl?: string | null | undefined;
  sourceExcerpt?: string | null | undefined;
  comments?: SpaceIssueCommentRecord[];
  created_at: string;
  updated_at: string;
}

export type SpaceIssue = SpaceIssueRecord;

export interface SpaceIssueCommentRecord {
  id: string;
  issue_id: string;
  user_id: number;
  username: string;
  display_name: string | null;
  content: string;
  created_at: string;
}

export interface SpaceChatSidebarItem extends SpaceRecord {
  member_role: SpaceRole;
  channels: SpaceChannelRecord[];
  total_unread: number;
  total_mentions: number;
}

export interface SpaceDetailResponse {
  space: SpaceRecord;
  preset: SpaceDomainPreset;
  channels: SpaceChannelRecord[];
  pages: SpacePageRecord[];
  members: SpaceMemberRecord[];
  ecos: SpaceEcoProposalRecord[];
  issues?: SpaceIssueRecord[];
  viewerState: {
    isFollowing: boolean;
    role: SpaceRole | null;
    canWrite: boolean;
    canAdmin: boolean;
  };
}

type ResolvedNamespacePrincipal =
  | {
      kind: "organization";
      organization: Organization & {
        banner_url?: string | null;
        location?: string | null;
        industry_preset?: string | null;
        is_verified?: number;
      };
      spaces: SpaceRecord[];
      members: OrganizationMember[];
      viewerRole: OrgRole | null;
    }
  | {
      kind: "user";
      user: {
        id: number;
        username: string;
        display_name: string | null;
        bio: string | null;
        avatar_url: string | null;
        banner_url: string | null;
        location: string | null;
        website: string | null;
        created_at: string;
      };
      spaces: SpaceRecord[];
    };

export const getSpaceDomainPresets = async (): Promise<SpaceDomainPreset[]> => {
  const data = await typedApiRequest("get", "/api/v1/spaces/presets");
  return data.presets || [];
};

export const getMySpacesAndChatTree = async (): Promise<{
  spaces: SpaceChatSidebarItem[];
  organizations: Organization[];
}> => {
  const data = await typedApiRequest("get", "/api/v1/spaces/my");
  return {
    spaces: data.spaces || [],
    organizations: data.organizations || [],
  };
};

export const resolveNamespacePrincipal = async (slug: string): Promise<ResolvedNamespacePrincipal> => {
  const clean = slug.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/resolve-namespace/{slug}", {
    params: { slug: clean },
  });
  return data as unknown as ResolvedNamespacePrincipal;
};

export const listSpaces = async (params?: {
  ownerType?: SpaceOwnerType;
  namespace?: string;
  domainPreset?: string;
  search?: string;
  limit?: number;
  offset?: number;
}): Promise<SpaceRecord[]> => {
  const query: TypedApiOptions<"/api/v1/spaces", "get">["query"] = {};
  if (params?.ownerType !== undefined) query.ownerType = params.ownerType;
  if (params?.namespace !== undefined) query.namespace = params.namespace;
  if (params?.domainPreset !== undefined) query.domainPreset = params.domainPreset;
  if (params?.search !== undefined) query.search = params.search;
  if (params?.limit !== undefined) query.limit = String(params.limit);
  if (params?.offset !== undefined) query.offset = String(params.offset);
  const data = await typedApiRequest("get", "/api/v1/spaces", {
    ...(Object.keys(query).length > 0 ? { query } : {}),
  });
  return data.spaces || [];
};

export const createSpace = async (payload: {
  slug: string;
  name: string;
  tagline?: string;
  description?: string;
  ownerType: SpaceOwnerType;
  organizationId?: number;
  organizationSlug?: string;
  domainPreset?: string;
  visibility?: SpaceVisibility;
  avatarUrl?: string;
  bannerUrl?: string;
  defaultBranch?: string;
}): Promise<{
  space: SpaceRecord;
  channels: SpaceChannelRecord[];
  pages: SpacePageRecord[];
  ecos: SpaceEcoProposalRecord[];
}> => {
  const { visibility: rawVisibility, ...rest } = payload;
  const visibility: "public" | "unlisted" | undefined =
    rawVisibility === "internal" || rawVisibility === "private" ? "unlisted" : rawVisibility;
  return typedApiRequest("post", "/api/v1/spaces", {
    body: visibility !== undefined ? { ...rest, visibility } : rest,
  });
};

export const getSpaceDetail = async (
  namespace: string,
  slug: string,
  options?: { slim?: boolean; include?: string[] },
): Promise<SpaceDetailResponse> => {
  const cleanNs = namespace.replace(/^@/, "");
  const query: Record<string, string> = {};
  if (options?.slim !== undefined) {
    query.slim = options.slim ? "true" : "false";
  }
  if (options?.include !== undefined) {
    query.include = options.include.join(",");
  }
  const hasQuery = Object.keys(query).length > 0;
  const data = hasQuery
    ? (
        await api.get<SpaceDetailResponse>(`/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}`, {
          params: query,
        })
      ).data
    : await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}", {
        params: { namespace: cleanNs, slug },
      });
  return {
    ...data,
    viewerState: {
      ...data.viewerState,
      role: data.viewerState.role as SpaceRole | null,
    },
  };
};

export const updateSpace = async (
  namespace: string,
  slug: string,
  payload: Partial<{
    name: string;
    tagline: string | null;
    description: string | null;
    domainPreset: string;
    visibility: SpaceVisibility;
    avatarUrl: string | null;
    bannerUrl: string | null;
    defaultBranch: string;
    enabledTabs: string[];
    settings: Record<string, unknown>;
  }>,
): Promise<SpaceRecord> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("patch", "/api/v1/spaces/{namespace}/{slug}", {
    params: { namespace: cleanNs, slug },
    body: payload,
  });
  return data.space as SpaceRecord;
};

export const transferSpace = async (
  namespace: string,
  slug: string,
  payload: { targetOwnerType: SpaceOwnerType; targetSlug: string; newSlug?: string },
): Promise<SpaceRecord> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/transfer", {
    params: { namespace: cleanNs, slug },
    body: payload,
  });
  return data.space;
};

export const deleteSpace = async (namespace: string, slug: string): Promise<void> => {
  const cleanNs = namespace.replace(/^@/, "");
  await typedApiRequest("delete", "/api/v1/spaces/{namespace}/{slug}", {
    params: { namespace: cleanNs, slug },
  });
};

export const followSpace = async (
  namespace: string,
  slug: string,
): Promise<{ isFollowing: boolean; followerCount: number }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/follow", {
    params: { namespace: cleanNs, slug },
  });
};

export const unfollowSpace = async (
  namespace: string,
  slug: string,
): Promise<{ isFollowing: boolean; followerCount: number }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("delete", "/api/v1/spaces/{namespace}/{slug}/follow", {
    params: { namespace: cleanNs, slug },
  });
};

export const addSpaceMember = async (
  namespace: string,
  slug: string,
  username: string,
  role: SpaceRole = "contributor",
): Promise<SpaceMemberRecord[]> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/members", {
    params: { namespace: cleanNs, slug },
    body: { username, role },
  });
  return data.members || [];
};

export const removeSpaceMember = async (
  namespace: string,
  slug: string,
  userId: number,
): Promise<SpaceMemberRecord[]> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("delete", "/api/v1/spaces/{namespace}/{slug}/members/{userId}", {
    params: { namespace: cleanNs, slug, userId: String(userId) },
  });
  return data.members || [];
};

export const upsertSpaceDoc = async (
  namespace: string,
  slug: string,
  payload: {
    slug: string;
    title: string;
    summary?: string;
    contentMarkdown: string;
    parentId?: string | null;
    orderIndex?: number;
  },
): Promise<{ page: SpacePageRecord; pages: SpacePageRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/docs", {
    params: { namespace: cleanNs, slug },
    body: payload,
  });
};

export const createSpaceChannel = async (
  namespace: string,
  slug: string,
  payload: { slug: string; name: string; topic?: string; kind?: SpaceChannelKind },
): Promise<{ channel: SpaceChannelRecord; channels: SpaceChannelRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/channels", {
    params: { namespace: cleanNs, slug },
    body: payload,
  });
};

export interface GetSpaceChannelMessagesOptions {
  parentMessageId?: string | undefined;
  limit?: number | undefined;
  before?: string | undefined;
  after?: string | undefined;
}

export const getSpaceChannelMessages = async (
  namespace: string,
  slug: string,
  channelSlug: string,
  parentMessageIdOrOptions?: string | GetSpaceChannelMessagesOptions,
): Promise<{ channel: SpaceChannelRecord; messages: SpaceMessageRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const options: GetSpaceChannelMessagesOptions =
    typeof parentMessageIdOrOptions === "string"
      ? { parentMessageId: parentMessageIdOrOptions }
      : (parentMessageIdOrOptions ?? {});
  const query: Record<string, string> = {};
  if (options.parentMessageId) query.parentMessageId = options.parentMessageId;
  if (options.limit !== undefined) query.limit = String(options.limit);
  if (options.before) query.before = options.before;
  if (options.after) query.after = options.after;
  const { data } = await api.get<{ channel: SpaceChannelRecord; messages: SpaceMessageRecord[] }>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/channels/${encodeURIComponent(channelSlug)}/messages`,
    Object.keys(query).length > 0 ? { params: query } : undefined,
  );
  return data;
};

export const sendSpaceChannelMessage = async (
  namespace: string,
  slug: string,
  channelSlug: string,
  payload: { content: string; replyToId?: string | null },
): Promise<{ message: SpaceMessageRecord; botReply?: SpaceMessageRecord | null }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/channels/{channelSlug}/messages", {
    params: { namespace: cleanNs, slug, channelSlug },
    body: payload,
  });
};

export const toggleSpaceMessageReaction = async (
  namespace: string,
  slug: string,
  channelSlug: string,
  messageId: string,
  emoji: string,
): Promise<SpaceMessageRecord> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest(
    "post",
    "/api/v1/spaces/{namespace}/{slug}/channels/{channelSlug}/messages/{messageId}/reactions",
    {
      params: { namespace: cleanNs, slug, channelSlug, messageId },
      body: { emoji },
    },
  );
  return data.message;
};

export const promoteSpaceMessage = async (
  namespace: string,
  slug: string,
  channelSlug: string,
  messageId: string,
  targetType: "doc" | "eco" | "issue",
  title?: string,
): Promise<{
  message: SpaceMessageRecord;
  doc?: SpacePageRecord;
  eco?: SpaceEcoProposalRecord;
  issue?: SpaceIssueRecord;
}> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.post<{
    message: SpaceMessageRecord;
    doc?: SpacePageRecord;
    eco?: SpaceEcoProposalRecord;
    issue?: SpaceIssueRecord;
  }>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/channels/${encodeURIComponent(channelSlug)}/messages/${encodeURIComponent(messageId)}/promote`,
    { targetType, title },
  );
  return data;
};

export const createSpaceEco = async (
  namespace: string,
  slug: string,
  payload: {
    title: string;
    description: string;
    severity?: "minor" | "standard" | "major" | "safety_critical";
    sourceBranch?: string;
    targetBranch?: string;
    impactedModels?: string[];
  },
): Promise<{ eco: SpaceEcoProposalRecord; ecos: SpaceEcoProposalRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/ecos", {
    params: { namespace: cleanNs, slug },
    body: payload,
  });
};

interface SpaceEcoReviewPayload {
  decision: "approved" | "changes_requested" | "rejected";
  role?: string | undefined;
  intent?: string | undefined;
  password?: string | undefined;
  comment?: string | null | undefined;
  signatureHex?: string | undefined;
}

export const reviewSpaceEco = async (
  namespace: string,
  slug: string,
  ecoId: string,
  decisionOrPayload: "approved" | "changes_requested" | "rejected" | SpaceEcoReviewPayload,
  comment?: string,
): Promise<{ eco: SpaceEcoProposalRecord; ecos: SpaceEcoProposalRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const payload = typeof decisionOrPayload === "string" ? { decision: decisionOrPayload, comment } : decisionOrPayload;

  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/review", {
    params: { namespace: cleanNs, slug, ecoId },
    body: payload,
  });
};

interface SpaceEcoDiffFile {
  filename: string;
  language: string;
  oldContent: string;
  newContent: string;
  ancestorContent?: string | undefined;
  additions: number;
  deletions: number;
  status: "modified" | "added" | "deleted";
}

export interface SpaceEcoDiffResult {
  sourceBranch: string;
  targetBranch: string;
  mergeBaseSha?: string | undefined;
  files: SpaceEcoDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
}

interface SpaceEcoTrajectoryPoint {
  time: number;
  baseline: number;
  branch: number;
  upperTolerance: number;
  lowerTolerance: number;
}

interface SpaceEcoSimCheck {
  name: string;
  status: "passed" | "failed";
  value: string;
  limit: string;
  margin: string;
}

export interface SpaceEcoSimulationResult {
  gateStatus: SpaceEcoProposalRecord["simulation_gate_status"];
  checkedAt: string;
  solver: string;
  tolerance: number;
  maxRelError: number;
  variablesCount: number;
  equationsCount: number;
  trajectories: SpaceEcoTrajectoryPoint[];
  checks: SpaceEcoSimCheck[];
  workflowRunsCount?: number;
  latestWorkflowRun?: {
    id: string;
    provider: string;
    workflowName: string;
    status: string;
    durationMs: number;
    startedAt: string;
  } | null;
}

export interface SpaceEcoImpactResult {
  directModels: string[];
  downstreamDependencies: { model: string; dependencyType: string; path: string }[];
  allocatedRequirements: { reqId: string; title: string; standard: string; status: "satisfied" | "violated" }[];
  riskScore: "low" | "medium" | "high" | "safety_critical";
}

export const getSpaceEcoDiff = async (namespace: string, slug: string, ecoId: string): Promise<SpaceEcoDiffResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/diff", {
    params: { namespace: cleanNs, slug, ecoId },
  });
  return data.diff;
};

export const getSpaceEcoSimulation = async (
  namespace: string,
  slug: string,
  ecoId: string,
): Promise<SpaceEcoSimulationResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/simulation", {
    params: { namespace: cleanNs, slug, ecoId },
  });
  return data.simulation;
};

export const simulateSpaceEco = async (
  namespace: string,
  slug: string,
  ecoId: string,
): Promise<{ eco: SpaceEcoProposalRecord; simulation: SpaceEcoSimulationResult; ecos: SpaceEcoProposalRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/simulate", {
    params: { namespace: cleanNs, slug, ecoId },
  });
  return data as { eco: SpaceEcoProposalRecord; simulation: SpaceEcoSimulationResult; ecos: SpaceEcoProposalRecord[] };
};

export const getSpaceEcoImpact = async (
  namespace: string,
  slug: string,
  ecoId: string,
): Promise<SpaceEcoImpactResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/impact", {
    params: { namespace: cleanNs, slug, ecoId },
  });
  return data.impact;
};

export const getSpaceEcoBlastRadius = getSpaceEcoImpact;

export interface SpaceEcoBomPart {
  partNumber: string;
  name: string;
  category: string;
  changeStatus: "added" | "removed" | "modified" | "unchanged";
  baselineQuantity: number;
  targetQuantity: number;
  unitCostUsd: number;
  massKg: number;
  packageDependency?: string | undefined;
  variantOverrides?: Record<string, unknown> | undefined;
}

export interface SpaceEcoBomResult {
  sourceBranch: string;
  targetBranch: string;
  summary: {
    totalPartsDelta: number;
    massDeltaKg: number;
    costDeltaUsd: number;
    carbonDeltaKgCo2: number;
  };
  parts: SpaceEcoBomPart[];
}

export const getSpaceEcoBom = async (namespace: string, slug: string, ecoId: string): Promise<SpaceEcoBomResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/bom", {
    params: { namespace: cleanNs, slug, ecoId },
  });
  return data.bom;
};

export interface SpaceEcoMergeResult {
  eco: SpaceEcoProposalRecord;
  ecos: SpaceEcoProposalRecord[];
  releaseTag: string;
  commitSha: string;
  aasxPackage: {
    filename: string;
    assetId: string;
    version: string;
    submodels: string[];
  };
  ddpContainer: {
    filename: string;
    standard: string;
    manifestChecksum: string;
  };
}

export const mergeSpaceEco = async (namespace: string, slug: string, ecoId: string): Promise<SpaceEcoMergeResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/merge", {
    params: { namespace: cleanNs, slug, ecoId },
  });
};

export const autocompleteSpaceEntities = async (
  namespace: string,
  slug: string,
  q: string,
): Promise<
  {
    kind: "doc" | "channel" | "eco" | "member";
    id: string;
    label: string;
    reference: string;
    subtitle: string;
  }[]
> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/autocomplete", {
    params: { namespace: cleanNs, slug },
    query: { q },
  });
  return data.suggestions || [];
};

export const getSpaceTree = async (
  namespace: string,
  slug: string,
  ref = "main",
  path = "",
  recursive = false,
): Promise<GitlabTreeNode[]> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/tree", {
    params: { namespace: cleanNs, slug },
    query: { ref, path, ...(recursive ? { recursive: "true" } : {}) },
  });
  return (data.tree || []) as unknown as GitlabTreeNode[];
};

export const getSpaceFileRaw = async (
  namespace: string,
  slug: string,
  filePath: string,
  ref = "main",
): Promise<string> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.get<string>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/files/raw`,
    { params: { path: filePath, ref }, responseType: "text" },
  );
  return typeof data === "string" ? data : String(data ?? "");
};

export const getSpaceCommits = async (namespace: string, slug: string, ref = "main"): Promise<GitlabCommit[]> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/commits", {
    params: { namespace: cleanNs, slug },
    query: { ref },
  });
  return (data.commits || []) as unknown as GitlabCommit[];
};

export const getSpaceBranches = async (namespace: string, slug: string): Promise<GitlabBranch[]> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/branches", {
    params: { namespace: cleanNs, slug },
  });
  return (data.branches || []) as unknown as GitlabBranch[];
};

export const initSpaceTemplate = async (
  namespace: string,
  slug: string,
): Promise<{ ok: boolean; commitSha?: string; branch?: string }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/init-template", {
    params: { namespace: cleanNs, slug },
  });
  return data as unknown as { ok: boolean; commitSha?: string; branch?: string };
};

// ── Space Problem Reports & Engineering Issues (ECR) ────────────────────────

export interface GetSpaceIssuesParams {
  status?: "open" | "closed" | "all" | string | undefined;
  severity?: SpaceIssueRecord["severity"] | "all" | string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export const getSpaceIssues = async (
  namespace: string,
  slug: string,
  params?: GetSpaceIssuesParams,
): Promise<SpaceIssueRecord[]> => {
  const cleanNs = namespace.replace(/^@/, "");
  const query: Record<string, string> = {};
  if (params?.status !== undefined) query.status = params.status;
  if (params?.severity !== undefined) query.severity = params.severity;
  if (params?.limit !== undefined) query.limit = String(params.limit);
  if (params?.offset !== undefined) query.offset = String(params.offset);
  const { data } = await api.get<{ issues?: SpaceIssueRecord[] }>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/issues`,
    Object.keys(query).length > 0 ? { params: query } : undefined,
  );
  return data.issues || [];
};

export const getSpaceIssueDetail = async (
  namespace: string,
  slug: string,
  issueId: string,
): Promise<SpaceIssueRecord & { comments: SpaceIssueCommentRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("get", "/api/v1/spaces/{namespace}/{slug}/issues/{issueId}", {
    params: { namespace: cleanNs, slug, issueId },
  });
  return data.issue as SpaceIssueRecord & { comments: SpaceIssueCommentRecord[] };
};

export const createSpaceIssue = async (
  namespace: string,
  slug: string,
  payload: {
    title: string;
    description?: string;
    severity?: SpaceIssueRecord["severity"];
    impactedModels?: string[];
    labels?: string[];
    linkedPrNumber?: number | null;
  },
): Promise<{ issue: SpaceIssueRecord; issues: SpaceIssueRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/issues", {
    params: { namespace: cleanNs, slug },
    body: payload,
  });
};

export const updateSpaceIssue = async (
  namespace: string,
  slug: string,
  issueId: string,
  payload: {
    status?: "open" | "closed";
    title?: string;
    description?: string;
    severity?: SpaceIssueRecord["severity"];
    linkedPrNumber?: number | null;
  },
): Promise<{ issue: SpaceIssueRecord; issues: SpaceIssueRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("patch", "/api/v1/spaces/{namespace}/{slug}/issues/{issueId}", {
    params: { namespace: cleanNs, slug, issueId },
    body: payload,
  });
};

export const addSpaceIssueComment = async (
  namespace: string,
  slug: string,
  issueId: string,
  content: string,
): Promise<{ comment: SpaceIssueCommentRecord; issue: SpaceIssueRecord & { comments: SpaceIssueCommentRecord[] } }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const data = await typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/issues/{issueId}/comments", {
    params: { namespace: cleanNs, slug, issueId },
    body: { content },
  });
  return data as {
    comment: SpaceIssueCommentRecord;
    issue: SpaceIssueRecord & { comments: SpaceIssueCommentRecord[] };
  };
};

interface JiraSyncOptions {
  jiraBaseUrl?: string | undefined;
  email?: string | undefined;
  apiToken?: string | undefined;
  jql?: string | undefined;
  maxResults?: number | undefined;
  modelCustomField?: string | undefined;
}

interface JiraSyncResult {
  success: boolean;
  synced: number;
  created: number;
  updated: number;
  issues: SpaceIssueRecord[];
}

export const syncSpaceJiraIssues = async (
  namespace: string,
  slug: string,
  options: JiraSyncOptions,
): Promise<JiraSyncResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("post", "/api/v1/spaces/{namespace}/{slug}/integrations/jira/sync", {
    params: { namespace: cleanNs, slug },
    body: options,
  });
};

interface SpaceJiraIntegrationConfig {
  configured: boolean;
  baseUrl: string;
  email: string;
  jql: string;
  modelCustomField: string;
  autoCommentOnSimulation: boolean;
  hasApiToken: boolean;
}

export const updateSpaceJiraIntegration = async (
  namespace: string,
  slug: string,
  config: {
    baseUrl?: string | undefined;
    email?: string | undefined;
    apiToken?: string | undefined;
    jql?: string | undefined;
    modelCustomField?: string | undefined;
    autoCommentOnSimulation?: boolean | undefined;
    testConnection?: boolean | undefined;
  },
): Promise<{ success: boolean; integration: SpaceJiraIntegrationConfig }> => {
  const cleanNs = namespace.replace(/^@/, "");
  return typedApiRequest("put", "/api/v1/spaces/{namespace}/{slug}/integrations/jira", {
    params: { namespace: cleanNs, slug },
    body: config,
  });
};

// ── ECO Discussion Comments, Escalations & Overlay Patches ─────────────────

export interface SpaceEcoCommentRecord {
  id: string;
  eco_id: string;
  space_id: string;
  author_id: number;
  author_username: string | null;
  body: string;
  created_at: string;
}

export const getSpaceEcoComments = async (
  namespace: string,
  slug: string,
  ecoId: string,
): Promise<SpaceEcoCommentRecord[]> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.get<{ comments: SpaceEcoCommentRecord[] }>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/ecos/${encodeURIComponent(ecoId)}/comments`,
  );
  return data.comments || [];
};

export const addSpaceEcoComment = async (
  namespace: string,
  slug: string,
  ecoId: string,
  body: string,
): Promise<{ comment: SpaceEcoCommentRecord; comments?: SpaceEcoCommentRecord[] }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.post<{ comment: SpaceEcoCommentRecord; comments?: SpaceEcoCommentRecord[] }>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/ecos/${encodeURIComponent(ecoId)}/comments`,
    { body },
  );
  return data;
};

export interface ReportWikiIssuePayload {
  spaceNamespace?: string | undefined;
  spaceSlug?: string | undefined;
  domain?: string | undefined;
  slug?: string | undefined;
  articleSlug?: string | undefined;
  articleTitle?: string | undefined;
  title: string;
  description?: string | undefined;
  severity?: SpaceIssueRecord["severity"] | undefined;
  sourceUrl?: string | undefined;
  sourceExcerpt?: string | undefined;
  impactedModels?: string[] | undefined;
}

export const reportWikiIssueToSpace = async (
  payload: ReportWikiIssuePayload,
): Promise<{
  issue: SpaceIssueRecord;
  issues?: SpaceIssueRecord[];
  space?: { owner_namespace?: string; namespace?: string; slug?: string };
  routedSpace?: string;
  issueUrl?: string;
  url?: string;
}> => {
  const { data } = await api.post<{
    issue: SpaceIssueRecord;
    issues?: SpaceIssueRecord[];
    space?: { owner_namespace?: string; namespace?: string; slug?: string };
    routedSpace?: string;
    issueUrl?: string;
    url?: string;
  }>("/wiki/report-issue", payload);
  return data;
};

export interface EscalatePostToSpaceIssuePayload {
  space?: string | undefined;
  targetSpace?: string | undefined;
  spaceNamespace?: string | undefined;
  spaceSlug?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  severity?: SpaceIssueRecord["severity"] | undefined;
  sourceUrl?: string | undefined;
  sourceExcerpt?: string | undefined;
  impactedModels?: string[] | undefined;
}

export const escalatePostToSpaceIssue = async (
  postId: string | number,
  payload: EscalatePostToSpaceIssuePayload,
): Promise<{
  issue: SpaceIssueRecord;
  issues?: SpaceIssueRecord[];
  space?: { owner_namespace?: string; namespace?: string; slug?: string };
  issueUrl?: string;
  url?: string;
}> => {
  const { data } = await api.post<{
    issue: SpaceIssueRecord;
    issues?: SpaceIssueRecord[];
    space?: { owner_namespace?: string; namespace?: string; slug?: string };
    issueUrl?: string;
    url?: string;
  }>(`/social/posts/${encodeURIComponent(String(postId))}/escalate-issue`, payload);
  return data;
};

export interface CreateOverlayPatchFromIssuePayload {
  recipeUid?: string | undefined;
  exampleId?: string | undefined;
  action?: "quarantine" | "patch_source" | "hypergraph_override" | undefined;
  reason?: string | undefined;
  patchContent?: string | undefined;
  notes?: string | undefined;
}

export const createOverlayPatchFromIssue = async (
  namespace: string,
  slug: string,
  issueId: string,
  payload: CreateOverlayPatchFromIssuePayload = {},
): Promise<{ patch: Record<string, unknown>; issue?: SpaceIssueRecord }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.post<{ patch: Record<string, unknown>; issue?: SpaceIssueRecord }>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/issues/${encodeURIComponent(issueId)}/create-overlay-patch`,
    payload,
  );
  return data;
};

export interface ResolveSpaceEcoConflictPayload {
  filePath: string;
  content: string;
  paramName?: string | undefined;
  value?: number | undefined;
  strategy?: string | undefined;
  commitMessage?: string | undefined;
}

export interface ResolveSpaceEcoConflictResult {
  commitSha: string;
  filePath: string;
  branch: string;
}

export const resolveSpaceEcoConflict = async (
  namespace: string,
  slug: string,
  ecoId: string,
  payload: ResolveSpaceEcoConflictPayload,
): Promise<ResolveSpaceEcoConflictResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.post<ResolveSpaceEcoConflictResult>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/ecos/${encodeURIComponent(ecoId)}/resolve-conflict`,
    payload,
  );
  return data;
};

export interface ImportSpaceGitRepoPayload {
  sourceUrl: string;
  defaultBranch?: string | undefined;
}

export interface ImportSpaceGitRepoResult {
  success: boolean;
  defaultBranch: string;
  headCommitSha: string;
  sidecarPreserved: boolean;
}

export const importSpaceGitRepo = async (
  namespace: string,
  slug: string,
  payload: ImportSpaceGitRepoPayload,
): Promise<ImportSpaceGitRepoResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.post<ImportSpaceGitRepoResult>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/import-repo`,
    payload,
  );
  return data;
};

export interface SyncSpaceUpstreamRepoPayload {
  sourceUrl?: string | undefined;
  defaultBranch?: string | undefined;
}

export interface SyncSpaceUpstreamRepoResult {
  success: boolean;
  defaultBranch: string;
  headCommitSha: string;
  upstreamUrl?: string | undefined;
  lastSyncedAt?: string | undefined;
  syncedAt?: string | undefined;
  updated?: boolean | undefined;
  sidecarPreserved?: boolean | undefined;
}

export const syncSpaceUpstreamRepo = async (
  namespace: string,
  slug: string,
  payload?: SyncSpaceUpstreamRepoPayload,
): Promise<SyncSpaceUpstreamRepoResult> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.post<SyncSpaceUpstreamRepoResult>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/sync-upstream`,
    payload ?? {},
  );
  return data;
};

// ── Physical AI Space Anchor & MuJoCo-WASM Verification ──

export interface SpaceAnchorManifestDto {
  schemaVersion: "1.0.0";
  spaceId: string;
  visualScene?: {
    kind: "splat" | "ifc" | "gltf" | "procedural";
    url: string;
    position?: [number, number, number];
    rotation?: [number, number, number];
    scale?: number | [number, number, number];
  };
  physicsProxy: {
    mjcfInclude?: string;
    floorZ: number;
    gravity: [number, number, number];
    staticBoxes?: Array<{
      id: string;
      min: [number, number, number];
      max: [number, number, number];
      friction?: number;
    }>;
  };
  anchors: {
    robotSpawn: {
      pos: [number, number, number];
      quat?: [number, number, number, number];
    };
    goalZone?: {
      id?: string;
      pos: [number, number, number];
      radius: number;
    };
    keepOutZones?: Array<{
      id: string;
      label?: string;
      box: [[number, number, number], [number, number, number]];
      minClearanceM?: number;
    }>;
  };
  requirementBindings?: Array<{
    requirementId: string;
    title?: string;
    gateKind: "min_base_height" | "min_keepout_clearance" | "max_contact_force" | "max_peak_torque" | "goal_reach";
    threshold: number;
  }>;
}

export interface SpacePhysicalAiAnchorResponse {
  anchor: SpaceAnchorManifestDto;
  ref: string;
  commitSha: string | null;
}

export interface SpacePhysicalAiVerifyPayload {
  mjcfXml?: string;
  mjcfPath?: string;
  ref?: string;
  anchor?: SpaceAnchorManifestDto;
  durationSec?: number;
  dt?: number;
  kp?: number;
  kd?: number;
  modelId?: string;
  seed?: number;
  corners?: Array<{ id: string; paramOverrides?: Record<string, number> }>;
}

export interface SpacePhysicalAiVerifyResponse {
  passed: boolean;
  reward: number;
  spaceId: string;
  anchorSpaceId: string | null;
  cornerResults: Array<{
    cornerId: string;
    passed: boolean;
    backendUsed: "wasm" | "analytic";
    steps: number;
    finalBasePos: [number, number, number];
    minKeepOutDistanceM: number;
    peakContactForceN: number;
    peakTorqueNm: number;
  }>;
  requirementVerdicts: Array<{
    requirementId: string;
    gateKind: string;
    threshold: number;
    actualValue: number;
    passed: boolean;
  }>;
  certificate: Record<string, unknown>;
  sysml2ProjectId?: string | null;
  sysml2CommitId?: string | null;
}

export const getSpacePhysicalAiAnchor = async (
  namespace: string,
  slug: string,
  ref?: string,
): Promise<SpacePhysicalAiAnchorResponse> => {
  const cleanNs = namespace.replace(/^@/, "");
  const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
  const { data } = await api.get<SpacePhysicalAiAnchorResponse>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/physical-ai/anchor${query}`,
  );
  return data;
};

export const putSpacePhysicalAiAnchor = async (
  namespace: string,
  slug: string,
  anchor: SpaceAnchorManifestDto,
): Promise<{ ok: boolean; anchor: SpaceAnchorManifestDto; branch: string; commitSha: string | null }> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.put<{
    ok: boolean;
    anchor: SpaceAnchorManifestDto;
    branch: string;
    commitSha: string | null;
  }>(`/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/physical-ai/anchor`, anchor);
  return data;
};

export const verifySpacePhysicalAi = async (
  namespace: string,
  slug: string,
  payload: SpacePhysicalAiVerifyPayload,
): Promise<SpacePhysicalAiVerifyResponse> => {
  const cleanNs = namespace.replace(/^@/, "");
  const { data } = await api.post<SpacePhysicalAiVerifyResponse>(
    `/spaces/${encodeURIComponent(cleanNs)}/${encodeURIComponent(slug)}/physical-ai/verify`,
    payload,
  );
  return data;
};
