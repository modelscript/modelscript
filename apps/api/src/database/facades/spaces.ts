// SPDX-License-Identifier: AGPL-3.0-or-later

import type { computeEcoBlastRadius } from "../../services/spaces/eco-blast-radius-service.js";
import type { computeEcoSimulationVerification } from "../../services/spaces/eco-simulation-gate-service.js";
import type {
  OrgRole,
  OrganizationMemberRecord,
  OrganizationRecord,
  SpaceChannelKind,
  SpaceChannelRecord,
  SpaceEcoProposalRecord,
  SpaceIssueCommentRecord,
  SpaceIssueRecord,
  SpaceMemberRecord,
  SpaceMessageRecord,
  SpaceOwnerType,
  SpacePageRecord,
  SpaceRecord,
  SpaceRole,
  SpaceVisibility,
  SpaceWorkflowRunRecord,
} from "../init/index.js";
import type { SpaceEcoCommentRecord, SpaceIssueWithSourceRecord } from "../repositories/space.js";
import { LibraryDatabaseModerationFacade } from "./moderation-safety.js";

export abstract class LibraryDatabaseSpacesFacade extends LibraryDatabaseModerationFacade {
  // ── Delegated to SpaceRepository (database/repositories/space.ts) ──

  resolveNamespacePrincipal(
    rawSlug: string,
    viewerUserId?: number,
  ):
    | {
        kind: "organization";
        organization: OrganizationRecord;
        spaces: SpaceRecord[];
        members: OrganizationMemberRecord[];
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
      }
    | null {
    return this.spaces.resolveNamespacePrincipal(rawSlug, viewerUserId);
  }

  createSpace(params: {
    slug: string;
    name: string;
    tagline?: string | null | undefined;
    description?: string | null | undefined;
    ownerType: SpaceOwnerType;
    userId?: number | null | undefined;
    organizationId?: number | null | undefined;
    creatorUserId: number;
    domainPreset?: string | undefined;
    visibility?: SpaceVisibility | undefined;
    avatarUrl?: string | null | undefined;
    bannerUrl?: string | null | undefined;
    defaultBranch?: string | undefined;
  }): SpaceRecord {
    return this.spaces.createSpace(params);
  }

  getSpaceById(id: string): SpaceRecord | null {
    return this.spaces.getSpaceById(id);
  }

  getSpaceByNamespaceAndSlug(namespace: string, slug: string): SpaceRecord | null {
    return this.spaces.getSpaceByNamespaceAndSlug(namespace, slug);
  }

  canUserViewSpace(space: SpaceRecord, viewerUserId?: number | null, isAdmin?: boolean): boolean {
    return this.spaces.canUserViewSpace(space, viewerUserId, isAdmin);
  }

  canUserWriteSpace(space: SpaceRecord, viewerUserId?: number | null, isAdmin?: boolean): boolean {
    return this.spaces.canUserWriteSpace(space, viewerUserId, isAdmin);
  }

  canUserAdminSpace(space: SpaceRecord, viewerUserId?: number | null, isAdmin?: boolean): boolean {
    return this.spaces.canUserAdminSpace(space, viewerUserId, isAdmin);
  }

  listSpaces(opts?: {
    ownerType?: SpaceOwnerType | undefined;
    namespace?: string | undefined;
    domainPreset?: string | undefined;
    search?: string | undefined;
    viewerUserId?: number | undefined;
    limit?: number | undefined;
  }): SpaceRecord[] {
    return this.spaces.listSpaces(opts);
  }

  getOrganizationSpaces(orgId: number, viewerUserId?: number): SpaceRecord[] {
    return this.spaces.getOrganizationSpaces(orgId, viewerUserId);
  }

  updateSpace(
    spaceId: string,
    updates: {
      name?: string | undefined;
      tagline?: string | null | undefined;
      description?: string | null | undefined;
      domainPreset?: string | undefined;
      visibility?: SpaceVisibility | undefined;
      avatarUrl?: string | null | undefined;
      bannerUrl?: string | null | undefined;
      defaultBranch?: string | undefined;
      enabledTabs?: string[] | undefined;
      settings?: Record<string, unknown> | undefined;
    },
  ): SpaceRecord | null {
    return this.spaces.updateSpace(spaceId, updates);
  }

  transferSpaceOwnership(
    spaceId: string,
    targetOwnerType: SpaceOwnerType,
    targetSlug: string,
    newSlug?: string,
  ): SpaceRecord {
    return this.spaces.transferSpaceOwnership(spaceId, targetOwnerType, targetSlug, newSlug);
  }

  deleteSpace(spaceId: string): boolean {
    return this.spaces.deleteSpace(spaceId);
  }

  getSpaceMembers(spaceId: string): SpaceMemberRecord[] {
    return this.spaces.getSpaceMembers(spaceId);
  }

  getSpaceMemberRole(spaceId: string, userId: number): SpaceRole | null {
    return this.spaces.getSpaceMemberRole(spaceId, userId);
  }

  upsertSpaceMember(spaceId: string, userId: number, role: SpaceRole): void {
    return this.spaces.upsertSpaceMember(spaceId, userId, role);
  }

  removeSpaceMember(spaceId: string, userId: number): boolean {
    return this.spaces.removeSpaceMember(spaceId, userId);
  }

  followSpace(spaceId: string, userId: number): void {
    return this.spaces.followSpace(spaceId, userId);
  }

  unfollowSpace(spaceId: string, userId: number): void {
    return this.spaces.unfollowSpace(spaceId, userId);
  }

  isFollowingSpace(spaceId: string, userId: number): boolean {
    return this.spaces.isFollowingSpace(spaceId, userId);
  }

  getSpacePages(spaceId: string): SpacePageRecord[] {
    return this.spaces.getSpacePages(spaceId);
  }

  getSpacePageBySlug(spaceId: string, slug: string): SpacePageRecord | null {
    return this.spaces.getSpacePageBySlug(spaceId, slug);
  }

  upsertSpacePage(params: {
    spaceId: string;
    slug: string;
    title: string;
    summary?: string | null | undefined;
    contentMarkdown: string;
    parentId?: string | null | undefined;
    orderIndex?: number | undefined;
    authorUserId: number;
  }): SpacePageRecord {
    return this.spaces.upsertSpacePage(params);
  }

  deleteSpacePage(spaceId: string, slug: string): boolean {
    return this.spaces.deleteSpacePage(spaceId, slug);
  }

  getSpaceChannels(spaceId: string, viewerUserId?: number): SpaceChannelRecord[] {
    return this.spaces.getSpaceChannels(spaceId, viewerUserId);
  }

  getSpaceChannelBySlug(spaceId: string, channelSlug: string): SpaceChannelRecord | null {
    return this.spaces.getSpaceChannelBySlug(spaceId, channelSlug);
  }

  createSpaceChannel(params: {
    spaceId: string;
    slug: string;
    name: string;
    topic?: string | null | undefined;
    kind?: SpaceChannelKind | undefined;
    isPrivate?: boolean | undefined;
  }): SpaceChannelRecord {
    return this.spaces.createSpaceChannel(params);
  }

  getSpaceMessages(
    channelId: string,
    opts?: {
      limit?: number | undefined;
      parentMessageId?: string | null | undefined;
      before?: string | undefined;
      after?: string | undefined;
    },
  ): SpaceMessageRecord[] {
    return this.spaces.getSpaceMessages(channelId, opts);
  }

  createSpaceMessage(params: {
    channelId: string;
    spaceId: string;
    authorId?: number | null | undefined;
    senderType?: "user" | "bot" | "telemetry_hook" | "ci_runner" | undefined;
    senderName?: string | null | undefined;
    content: string;
    replyToId?: string | null | undefined;
    attachments?: unknown[] | undefined;
    embeddedArtifacts?: unknown[] | undefined;
  }): SpaceMessageRecord {
    return this.spaces.createSpaceMessage(params);
  }

  toggleSpaceMessageReaction(messageId: string, username: string, emoji: string): SpaceMessageRecord | null {
    return this.spaces.toggleSpaceMessageReaction(messageId, username, emoji);
  }

  markSpaceChannelRead(channelId: string, userId: number, lastMessageId?: string): void {
    return this.spaces.markSpaceChannelRead(channelId, userId, lastMessageId);
  }

  promoteSpaceMessage(params: {
    messageId: string;
    targetType: "doc" | "eco";
    actorUserId: number;
    title?: string | undefined;
  }): { message: SpaceMessageRecord; doc?: SpacePageRecord | undefined; eco?: SpaceEcoProposalRecord | undefined } {
    return this.spaces.promoteSpaceMessage(params);
  }

  getSpaceEcoProposals(spaceId: string): SpaceEcoProposalRecord[] {
    return this.spaces.getSpaceEcoProposals(spaceId);
  }

  getSpaceEcoProposalById(spaceId: string, ecoId: string): SpaceEcoProposalRecord | null {
    return this.spaces.getSpaceEcoProposalById(spaceId, ecoId);
  }

  getSpaceEcoComments(spaceId: string, ecoId: string): SpaceEcoCommentRecord[] {
    return this.spaces.getSpaceEcoComments(spaceId, ecoId);
  }

  addSpaceEcoComment(
    spaceId: string,
    ecoId: string,
    authorId: number,
    authorUsername: string | null,
    body: string,
  ): SpaceEcoCommentRecord {
    return this.spaces.addSpaceEcoComment(spaceId, ecoId, authorId, authorUsername, body);
  }

  createSpaceEcoProposal(params: {
    spaceId: string;
    title: string;
    description: string;
    severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
    sourceBranch?: string | undefined;
    targetBranch?: string | undefined;
    authorId: number;
    impactedModels?: string[] | undefined;
    promotedFromMsgId?: string | null | undefined;
  }): SpaceEcoProposalRecord {
    return this.spaces.createSpaceEcoProposal(params);
  }

  reviewSpaceEcoProposal(params: {
    ecoId: string;
    spaceId: string;
    userId: number;
    decision: "approved" | "changes_requested" | "rejected";
    role?: string | null | undefined;
    intent?: string | null | undefined;
    signatureHex?: string | null | undefined;
    comment?: string | null | undefined;
  }): SpaceEcoProposalRecord | null {
    return this.spaces.reviewSpaceEcoProposal(params);
  }

  getSpaceEcoDiff(
    spaceId: string,
    ecoId: string,
  ): {
    sourceBranch: string;
    targetBranch: string;
    files: {
      filename: string;
      language: string;
      oldContent: string;
      newContent: string;
      additions: number;
      deletions: number;
      status: "modified" | "added" | "deleted";
    }[];
    totalAdditions: number;
    totalDeletions: number;
    isSyntheticFallback: boolean;
  } | null {
    return this.spaces.getSpaceEcoDiff(spaceId, ecoId);
  }

  getSpaceEcoSimulation(spaceId: string, ecoId: string): ReturnType<typeof computeEcoSimulationVerification> | null {
    return this.spaces.getSpaceEcoSimulation(spaceId, ecoId);
  }

  getSpaceWorkflowRuns(spaceId: string, ecoId?: string): SpaceWorkflowRunRecord[] {
    return this.spaces.getSpaceWorkflowRuns(spaceId, ecoId);
  }

  createSpaceWorkflowRun(params: {
    id?: string;
    spaceId: string;
    ecoId?: string | null;
    provider?: "github" | "gitlab" | "modelscript";
    workflowFile: string;
    workflowName: string;
    triggerEvent?: string;
    commitSha?: string | null;
    ref?: string | null;
    status?: "pending" | "running" | "passed" | "failed" | "cancelled";
    conclusion?: string | null;
    durationMs?: number;
    jobs?: unknown[];
    artifacts?: unknown[];
    summary?: Record<string, unknown>;
    logs?: string;
  }): SpaceWorkflowRunRecord {
    return this.spaces.createSpaceWorkflowRun(params);
  }

  findEcoByCommitOrBranch(spaceId: string, commitOrBranch: string): SpaceEcoProposalRecord | null {
    return this.spaces.findEcoByCommitOrBranch(spaceId, commitOrBranch);
  }

  async runSpaceWorkflows(
    spaceId: string,
    ecoId: string,
    workflowFile?: string,
  ): Promise<{
    eco: SpaceEcoProposalRecord;
    runs: SpaceWorkflowRunRecord[];
    simulation: ReturnType<typeof computeEcoSimulationVerification> | null;
  } | null> {
    return this.spaces.runSpaceWorkflows(spaceId, ecoId, workflowFile);
  }

  async reverifySpaceEcoSimulation(
    spaceId: string,
    ecoId: string,
  ): Promise<{
    eco: SpaceEcoProposalRecord;
    simulation: ReturnType<typeof computeEcoSimulationVerification> | null;
  } | null> {
    return this.spaces.reverifySpaceEcoSimulation(spaceId, ecoId);
  }

  getSpaceEcoBlastRadius(spaceId: string, ecoId: string): ReturnType<typeof computeEcoBlastRadius> | null {
    return this.spaces.getSpaceEcoBlastRadius(spaceId, ecoId);
  }

  getSpaceEcoBom(
    spaceId: string,
    ecoId: string,
  ): {
    sourceBranch: string;
    targetBranch: string;
    summary: {
      totalPartsDelta: number;
      massDeltaKg: number;
      costDeltaUsd: number;
      carbonDeltaKgCo2: number;
    };
    parts: {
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
    }[];
    isSyntheticFallback: boolean;
  } | null {
    return this.spaces.getSpaceEcoBom(spaceId, ecoId);
  }

  mergeSpaceEcoProposal(params: { spaceId: string; ecoId: string; userId: number }): {
    eco: SpaceEcoProposalRecord;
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
    announcementMessage?: SpaceMessageRecord | undefined;
  } {
    return this.spaces.mergeSpaceEcoProposal(params);
  }

  getSpaceIssues(spaceId: string): SpaceIssueWithSourceRecord[] {
    return this.spaces.getSpaceIssues(spaceId);
  }

  getSpaceIssueById(
    spaceId: string,
    issueIdOrNum: string | number,
  ): (SpaceIssueWithSourceRecord & { comments: SpaceIssueCommentRecord[] }) | null {
    return this.spaces.getSpaceIssueById(spaceId, issueIdOrNum);
  }

  createSpaceIssue(params: {
    spaceId: string;
    title: string;
    description?: string | undefined;
    severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
    authorId: number;
    impactedModels?: string[] | undefined;
    labels?: string[] | undefined;
    linkedPrNumber?: number | null | undefined;
    sourceType?: string | undefined;
    sourceRefId?: string | null | undefined;
    sourceUrl?: string | null | undefined;
    sourceExcerpt?: string | null | undefined;
  }): SpaceIssueWithSourceRecord {
    return this.spaces.createSpaceIssue(params);
  }

  updateSpaceIssue(params: {
    spaceId: string;
    issueId: string;
    status?: "open" | "closed" | undefined;
    title?: string | undefined;
    description?: string | undefined;
    severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
    linkedPrNumber?: number | null | undefined;
  }): SpaceIssueWithSourceRecord | null {
    return this.spaces.updateSpaceIssue(params);
  }

  upsertSpaceIssueFromExternal(params: {
    spaceId: string;
    externalSource: "jira" | "github" | "gitlab" | "polarion";
    externalKey: string;
    externalUrl?: string | null | undefined;
    externalUpdatedAt?: string | null | undefined;
    title: string;
    description?: string | undefined;
    status: "open" | "closed";
    severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
    authorId?: number | null | undefined;
    impactedModels?: string[] | undefined;
    labels?: string[] | undefined;
    linkedPrNumber?: number | null | undefined;
    syncStatus?: "synced" | "pending_push" | "conflict" | undefined;
  }): { issue: SpaceIssueRecord; isNew: boolean } {
    return this.spaces.upsertSpaceIssueFromExternal(params);
  }

  addSpaceIssueComment(params: { issueId: string; userId: number; content: string }): SpaceIssueCommentRecord {
    return this.spaces.addSpaceIssueComment(params);
  }

  autocompleteSpaceEntities(
    spaceId: string,
    query: string,
    includePrivate?: boolean,
  ): {
    kind: "doc" | "channel" | "eco" | "member";
    id: string;
    label: string;
    reference: string;
    subtitle: string;
  }[] {
    return this.spaces.autocompleteSpaceEntities(spaceId, query, includePrivate);
  }

  getUserChatSidebarTree(userId: number): {
    spaces: (SpaceRecord & {
      member_role: SpaceRole;
      channels: SpaceChannelRecord[];
      total_unread: number;
      total_mentions: number;
    })[];
  } {
    return this.spaces.getUserChatSidebarTree(userId);
  }
}
