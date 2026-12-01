// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TrendingTopicRow } from "../init/index.js";
import { FederationRepository } from "../repositories/federation.js";
import type {
  AccountWarningRow,
  CanonicalEmailBlockRow,
  ContentFilterRow,
  FederationRelayRow,
  InstanceRuleRow,
  IpBlockRow,
  PostPollView,
  PostRow,
  PushSubscriptionRow,
  RemoteArtifactCacheRow,
  StaffNoteRow,
} from "../types.js";
import { LibraryDatabaseEngineeringFacade } from "./engineering.js";

export abstract class LibraryDatabaseModerationFacade extends LibraryDatabaseEngineeringFacade {
  // ── Delegated to ModerationSafetyRepository (database/repositories/moderation-safety.ts) ──

  recordDomainDeliverySuccess(domain: string): void {
    return this.moderationSafety.recordDomainDeliverySuccess(domain);
  }

  recordDomainDeliveryFailure(
    domain: string,
    errorMessage?: string,
  ): { consecutiveFailures: number; unavailableSince: string | null } {
    return this.moderationSafety.recordDomainDeliveryFailure(domain, errorMessage);
  }

  isDomainUnavailable(domain: string): boolean {
    return this.moderationSafety.isDomainUnavailable(domain);
  }

  static obfuscateDomainName(domain: string): string {
    return FederationRepository.obfuscateDomainName(domain);
  }

  listPublicDomainBlocks() {
    return this.moderationSafety.listPublicDomainBlocks();
  }

  listKnownPeers(): string[] {
    return this.moderationSafety.listKnownPeers();
  }

  listFederationRelays(): FederationRelayRow[] {
    return this.moderationSafety.listFederationRelays();
  }

  getFederationRelayById(id: number): FederationRelayRow | undefined {
    return this.moderationSafety.getFederationRelayById(id);
  }

  getFederationRelayByActor(actorUrl: string): FederationRelayRow | undefined {
    return this.moderationSafety.getFederationRelayByActor(actorUrl);
  }

  addFederationRelay(
    inboxUrl: string,
    actorUrl?: string,
    followActivityId?: string,
    state: "pending" | "accepted" | "rejected" | "paused" = "pending",
  ): FederationRelayRow {
    return this.moderationSafety.addFederationRelay(inboxUrl, actorUrl, followActivityId, state);
  }

  updateFederationRelayState(
    idOrActorUrl: number | string,
    state: "pending" | "accepted" | "rejected" | "paused",
    lastError?: string | null,
  ): FederationRelayRow | undefined {
    return this.moderationSafety.updateFederationRelayState(idOrActorUrl, state, lastError);
  }

  deleteFederationRelay(id: number): FederationRelayRow | undefined {
    return this.moderationSafety.deleteFederationRelay(id);
  }

  incrementRelayStats(idOrActorUrl: number | string, direction: "forwarded" | "received"): void {
    return this.moderationSafety.incrementRelayStats(idOrActorUrl, direction);
  }

  listInstanceRules(): InstanceRuleRow[] {
    return this.moderationSafety.listInstanceRules();
  }

  createInstanceRule(text: string, hint?: string | null, priority?: number): InstanceRuleRow {
    return this.moderationSafety.createInstanceRule(text, hint, priority);
  }

  updateInstanceRule(
    id: number,
    updates: { text?: string | undefined; hint?: string | null | undefined; priority?: number | undefined },
  ): InstanceRuleRow | undefined {
    return this.moderationSafety.updateInstanceRule(id, updates);
  }

  deleteInstanceRule(id: number): boolean {
    return this.moderationSafety.deleteInstanceRule(id);
  }

  createAccountWarning(params: {
    targetUserId: number;
    actorId?: number | null | undefined;
    moderatorId?: number | null | undefined;
    action?: AccountWarningRow["action"] | string | undefined;
    text: string;
    reportId?: number | null | undefined;
    ruleIds?: number[] | undefined;
    postIds?: number[] | undefined;
  }): AccountWarningRow {
    return this.moderationSafety.createAccountWarning(params);
  }

  listAccountWarnings(targetUserId?: number): AccountWarningRow[] {
    return this.moderationSafety.listAccountWarnings(targetUserId);
  }

  acknowledgeAccountWarning(warningId: number, userId: number): boolean {
    return this.moderationSafety.acknowledgeAccountWarning(warningId, userId);
  }

  createStaffNote(
    targetType: "user" | "domain" | "report",
    targetId: string,
    authorId: number,
    content: string,
  ): StaffNoteRow {
    return this.moderationSafety.createStaffNote(targetType, targetId, authorId, content);
  }

  listStaffNotes(targetType: "user" | "domain" | "report", targetId?: string): StaffNoteRow[] {
    return this.moderationSafety.listStaffNotes(targetType, targetId);
  }

  deleteStaffNote(noteId: number): boolean {
    return this.moderationSafety.deleteStaffNote(noteId);
  }

  listIpBlocks(): IpBlockRow[] {
    return this.moderationSafety.listIpBlocks();
  }

  createIpBlock(
    paramsOrCidr:
      | string
      | {
          cidr: string;
          severity?: IpBlockRow["severity"] | undefined;
          comment?: string | null | undefined;
          createdBy?: number | null | undefined;
          expiresAt?: string | null | undefined;
        },
    severityArg?: IpBlockRow["severity"],
    commentArg?: string | null,
    expiresAtArg?: string | null,
    createdByArg?: number | null,
  ): IpBlockRow {
    return this.moderationSafety.createIpBlock(paramsOrCidr, severityArg, commentArg, expiresAtArg, createdByArg);
  }

  deleteIpBlock(id: number): boolean {
    return this.moderationSafety.deleteIpBlock(id);
  }

  checkIpBlock(clientIp?: string | null): IpBlockRow | null {
    return this.moderationSafety.checkIpBlock(clientIp);
  }

  listCanonicalEmailBlocks(): CanonicalEmailBlockRow[] {
    return this.moderationSafety.listCanonicalEmailBlocks();
  }

  createCanonicalEmailBlock(
    emailOrHash: string,
    reason?: string | null,
    createdBy?: number | null,
  ): CanonicalEmailBlockRow {
    return this.moderationSafety.createCanonicalEmailBlock(emailOrHash, reason, createdBy);
  }

  deleteCanonicalEmailBlock(id: number): boolean {
    return this.moderationSafety.deleteCanonicalEmailBlock(id);
  }

  isCanonicalEmailBlocked(email: string): {
    blocked: boolean;
    reason?: string | undefined;
    block?: CanonicalEmailBlockRow | undefined;
  } {
    return this.moderationSafety.isCanonicalEmailBlocked(email);
  }

  listContentFilters(userId?: number | null): ContentFilterRow[] {
    return this.moderationSafety.listContentFilters(userId);
  }

  createContentFilter(params: {
    userId?: number | null | undefined;
    title: string;
    context?: ("home" | "public" | "notifications" | "thread" | "account")[] | string[] | undefined;
    filterAction?: "warn" | "hide" | "drop" | undefined;
    keywords: { keyword: string; whole_word?: boolean | undefined }[];
    expiresAt?: string | null | undefined;
  }): ContentFilterRow {
    return this.moderationSafety.createContentFilter(params);
  }

  updateContentFilter(
    id: number,
    userId: number | null,
    updates: {
      title?: string | undefined;
      context?: ("home" | "public" | "notifications" | "thread" | "account")[] | string[] | undefined;
      filterAction?: "warn" | "hide" | "drop" | undefined;
      keywords?: { keyword: string; whole_word?: boolean | undefined }[] | undefined;
      expiresAt?: string | null | undefined;
    },
  ): ContentFilterRow | undefined {
    return this.moderationSafety.updateContentFilter(id, userId, updates);
  }

  deleteContentFilter(id: number, userId?: number | null): boolean {
    return this.moderationSafety.deleteContentFilter(id, userId);
  }

  applyContentFiltersToPosts(
    posts: PostRow[],
    context: "home" | "public" | "notifications" | "thread" | "account",
    currentUserId?: number,
  ): PostRow[] {
    return this.moderationSafety.applyContentFiltersToPosts(posts, context, currentUserId);
  }

  createPostPoll(
    postId: number | string,
    options: (string | { title: string; votes_count?: number })[],
    expiresAt?: string | null,
    multiple: boolean = false,
  ): PostPollView {
    return this.moderationSafety.createPostPoll(postId, options, expiresAt, multiple);
  }

  getPostPoll(postId: number | string, currentUserId?: number): PostPollView | null {
    return this.moderationSafety.getPostPoll(postId, currentUserId);
  }

  votePostPoll(
    postId: number | string,
    choices: number[],
    voterUserId?: number | null,
    voterActorUrl?: string | null,
  ): PostPollView {
    return this.moderationSafety.votePostPoll(postId, choices, voterUserId, voterActorUrl);
  }

  getPendingFollowRequests(userId: number): {
    id: number;
    follower_id: number;
    username: string;
    display_name: string | null;
    avatar_url: string | null;
    bio: string | null;
    actor_url: string | null;
    inbox_url: string | null;
    created_at: string;
  }[] {
    return this.moderationSafety.getPendingFollowRequests(userId);
  }

  acceptFollowRequest(followingId: number, followerId: number): boolean {
    return this.moderationSafety.acceptFollowRequest(followingId, followerId);
  }

  rejectFollowRequest(followingId: number, followerId: number): boolean {
    return this.moderationSafety.rejectFollowRequest(followingId, followerId);
  }

  setUserAliases(userId: number, alsoKnownAs: string[]): string[] {
    return this.moderationSafety.setUserAliases(userId, alsoKnownAs);
  }

  initiateLocalUserMove(
    userId: number,
    targetActorUrl: string,
  ): { movedToActorUrl: string; migratedLocalFollowers: number } {
    return this.moderationSafety.initiateLocalUserMove(userId, targetActorUrl);
  }

  executeInboundActorMove(
    sourceActorUrl: string,
    targetActorUrl: string,
    targetAlsoKnownAs: string[],
    targetProfile?: {
      username?: string | undefined;
      displayName?: string | undefined;
      inboxUrl?: string | undefined;
      sharedInboxUrl?: string | undefined;
      publicKey?: string | undefined;
    },
  ): { success: boolean; reason?: string | undefined; migratedFollowers: number } {
    return this.moderationSafety.executeInboundActorMove(
      sourceActorUrl,
      targetActorUrl,
      targetAlsoKnownAs,
      targetProfile,
    );
  }

  exportUserSocialGraph(userId: number): {
    following: string[];
    followers: string[];
    blocks: string[];
    mutes: string[];
    bookmarks: number[];
    followingCsv: string;
    blocksCsv: string;
    mutesCsv: string;
  } {
    return this.moderationSafety.exportUserSocialGraph(userId);
  }

  importUserSocialGraph(
    userId: number,
    data: {
      following?: string[] | undefined;
      blocks?: string[] | undefined;
      mutes?: string[] | undefined;
      mode?: "merge" | "replace" | "overwrite" | undefined;
    },
    modeArg: "merge" | "replace" | "overwrite" = "merge",
  ): {
    importedFollowing: number;
    importedBlocks: number;
    importedMutes: number;
  } {
    return this.moderationSafety.importUserSocialGraph(userId, data, modeArg);
  }

  getCachedRemoteArtifact(sourceUrl: string): RemoteArtifactCacheRow | undefined {
    return this.moderationSafety.getCachedRemoteArtifact(sourceUrl);
  }

  putCachedRemoteArtifact(entry: {
    sourceUrl: string;
    remoteDomain: string;
    mediaType: string;
    byteSize: number;
    sha256: string;
    data: Buffer;
    ttlDays?: number | undefined;
  }): RemoteArtifactCacheRow {
    return this.moderationSafety.putCachedRemoteArtifact(entry);
  }

  pruneRemoteMediaCache(olderThanDays?: number): { deletedFiles: number; freedBytes: number } {
    return this.moderationSafety.pruneRemoteMediaCache(olderThanDays);
  }

  pruneRemoteContent(olderThanDays?: number): { deletedPosts: number } {
    return this.moderationSafety.pruneRemoteContent(olderThanDays);
  }

  pruneRemoteAccounts(olderThanDays: number = 90): { deletedAccounts: number } {
    return this.moderationSafety.pruneRemoteAccounts(olderThanDays);
  }

  listTrendingTopicsForAdmin(reviewStatus?: string, limit: number = 50): TrendingTopicRow[] {
    return this.moderationSafety.listTrendingTopicsForAdmin(reviewStatus, limit);
  }

  reviewTrendingTopic(
    topicId: number,
    status: "pending" | "approved" | "rejected",
    reviewerId?: number | null,
  ): TrendingTopicRow | undefined {
    return this.moderationSafety.reviewTrendingTopic(topicId, status, reviewerId);
  }

  listPushSubscriptions(userId: number): PushSubscriptionRow[] {
    return this.moderationSafety.listPushSubscriptions(userId);
  }

  upsertPushSubscription(
    userId: number,
    endpoint: string,
    p256dh: string,
    auth: string,
    alerts: Record<string, boolean> = {
      mention: true,
      follow: true,
      reblog: true,
      favourite: true,
      poll: true,
    },
    policy: string = "all",
  ): PushSubscriptionRow {
    return this.moderationSafety.upsertPushSubscription(userId, endpoint, p256dh, auth, alerts, policy);
  }

  deletePushSubscription(userId: number, idOrEndpoint: number | string): boolean {
    return this.moderationSafety.deletePushSubscription(userId, idOrEndpoint);
  }
}
