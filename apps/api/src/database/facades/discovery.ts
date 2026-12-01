// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RepoWebhookRecord, TrendingTopicRow } from "../init/index.js";
import type {
  AccountKeyLogEntry,
  AccountSigningKey,
  ArtifactViewRow,
  LinkedRepoRow,
  PostRow,
  RemotePackageRow,
  RssFeedRow,
  SignedPostEvidence,
  UserArchiveData,
} from "../types.js";
import { LibraryDatabaseAdminFacade } from "./admin.js";

export abstract class LibraryDatabaseDiscoveryFacade extends LibraryDatabaseAdminFacade {
  // ── Delegated to DiscoveryFeedRepository (database/repositories/discovery-feed.ts) ──

  createRssProfile(
    url: string,
    title: string,
    description: string,
    siteUrl: string,
    avatarUrl: string,
    customUsername?: string,
  ): number {
    return this.discoveryFeed.createRssProfile(url, title, description, siteUrl, avatarUrl, customUsername);
  }

  getRssFeedByUrl(url: string): RssFeedRow | undefined {
    return this.discoveryFeed.getRssFeedByUrl(url);
  }

  getRssFeedsToPoll(): RssFeedRow[] {
    return this.discoveryFeed.getRssFeedsToPoll();
  }

  updateRssFeedPollMetadata(
    feedId: number,
    etag: string | null,
    lastModified: string | null,
    pollIntervalMins: number,
  ): void {
    return this.discoveryFeed.updateRssFeedPollMetadata(feedId, etag, lastModified, pollIntervalMins);
  }

  subscribeToRssFeed(userId: number, rssFeedId: number): void {
    return this.discoveryFeed.subscribeToRssFeed(userId, rssFeedId);
  }

  unsubscribeFromRssFeed(userId: number, rssFeedId: number): void {
    return this.discoveryFeed.unsubscribeFromRssFeed(userId, rssFeedId);
  }

  getUserRssSubscriptions(userId: number): RssFeedRow[] {
    return this.discoveryFeed.getUserRssSubscriptions(userId);
  }

  updateRssFeedStatus(rssFeedId: number, lastFetchedAt: string, lastGuid: string | null): void {
    return this.discoveryFeed.updateRssFeedStatus(rssFeedId, lastFetchedAt, lastGuid);
  }

  getArtifactView(id: number | string): ArtifactViewRow | undefined {
    return this.discoveryFeed.getArtifactView(id);
  }

  createArtifactView(
    creatorId: number,
    type: string,
    source_type: string,
    viewConfig: string,
    title?: string | null | undefined,
    thumbnailUrl?: string | null | undefined,
    remoteOriginUrl?: string | null | undefined,
    explicitId?: number | string | null | undefined,
  ): string {
    return this.discoveryFeed.createArtifactView(
      creatorId,
      type,
      source_type,
      viewConfig,
      title,
      thumbnailUrl,
      remoteOriginUrl,
      explicitId,
    );
  }

  listArtifactViewsByCreator(
    creatorId: number,
    viewTypes: string[],
    limit = 50,
  ): Pick<ArtifactViewRow, "id" | "view_type" | "title" | "thumbnail_url" | "created_at">[] {
    return this.discoveryFeed.listArtifactViewsByCreator(creatorId, viewTypes, limit);
  }

  getAllArtifactViews(): ArtifactViewRow[] {
    return this.discoveryFeed.getAllArtifactViews();
  }

  getArtifactViewByTitle(title: string): ArtifactViewRow | undefined {
    return this.discoveryFeed.getArtifactViewByTitle(title);
  }

  updateArtifactViewConfig(id: number | string, viewConfig: string, title?: string | null | undefined): void {
    return this.discoveryFeed.updateArtifactViewConfig(id, viewConfig, title);
  }

  updateArtifactThumbnail(id: number | string, thumbnailUrl: string, thumbnailUrlDark?: string): void {
    return this.discoveryFeed.updateArtifactThumbnail(id, thumbnailUrl, thumbnailUrlDark);
  }

  getUserArchiveData(userId: number): UserArchiveData {
    return this.discoveryFeed.getUserArchiveData(userId);
  }

  registerSigningKey(key: {
    userId: number;
    publicKeyMultibase: string;
    publicKeyOpenssh: string;
    fingerprintSha256: string;
    algo?: string;
    label?: string | null;
    trustLevel?: string;
    prevKeyId?: number | null;
    rotationProof?: string | null;
  }): AccountSigningKey {
    return this.discoveryFeed.registerSigningKey(key);
  }

  getSigningKeyById(keyId: number): AccountSigningKey | null {
    return this.discoveryFeed.getSigningKeyById(keyId);
  }

  getSigningKeyByFingerprint(fingerprint: string): AccountSigningKey | null {
    return this.discoveryFeed.getSigningKeyByFingerprint(fingerprint);
  }

  getSigningKeysForUser(userId: number, includeRevoked: boolean = false): AccountSigningKey[] {
    return this.discoveryFeed.getSigningKeysForUser(userId, includeRevoked);
  }

  revokeSigningKey(keyId: number, userId: number, reason: string = "User revoked key"): boolean {
    return this.discoveryFeed.revokeSigningKey(keyId, userId, reason);
  }

  delegateSigningKey(keyId: number, userId: number, masterKeyId: number, delegationProof: string): boolean {
    return this.discoveryFeed.delegateSigningKey(keyId, userId, masterKeyId, delegationProof);
  }

  insertKeyLogEntry(entry: {
    user_id: number;
    event: string;
    payload_json: string;
    prev_hash: string;
    entry_hash: string;
  }): AccountKeyLogEntry {
    return this.discoveryFeed.insertKeyLogEntry(entry);
  }

  getKeyLogForUser(userId: number): AccountKeyLogEntry[] {
    return this.discoveryFeed.getKeyLogForUser(userId);
  }

  recordSignedPostEvidence(evidence: {
    postId: string;
    rev?: number;
    payloadJson: string;
    proofJson: string;
    keyId?: number | null;
    commitOid?: string | null;
  }): void {
    return this.discoveryFeed.recordSignedPostEvidence(evidence);
  }

  getSignedPostEvidence(postId: string, rev?: number): SignedPostEvidence | null {
    return this.discoveryFeed.getSignedPostEvidence(postId, rev);
  }

  listSignedPostEvidence(postId: string): SignedPostEvidence[] {
    return this.discoveryFeed.listSignedPostEvidence(postId);
  }

  isSigningKeyBanned(fingerprint: string): boolean {
    return this.discoveryFeed.isSigningKeyBanned(fingerprint);
  }

  banSigningKey(fingerprint: string, reason: string): void {
    return this.discoveryFeed.banSigningKey(fingerprint, reason);
  }

  setSigningPolicyStrict(userId: number, strict: boolean): void {
    return this.discoveryFeed.setSigningPolicyStrict(userId, strict);
  }

  setSigningVerified(userId: number, verified: boolean): void {
    return this.discoveryFeed.setSigningVerified(userId, verified);
  }

  recordRemotePackage(pkg: {
    name: string;
    version: string;
    actorUrl: string;
    downloadUrl: string;
    checksum: string;
    license?: string | null | undefined;
    description?: string | null | undefined;
    metadata?: string | null | undefined;
  }): { id: number } {
    return this.discoveryFeed.recordRemotePackage(pkg);
  }

  getRemotePackage(name: string, version: string): RemotePackageRow | undefined {
    return this.discoveryFeed.getRemotePackage(name, version);
  }

  getRemotePackages(limit = 50, offset = 0): RemotePackageRow[] {
    return this.discoveryFeed.getRemotePackages(limit, offset);
  }

  deleteRemotePackage(name: string, version: string, actorUrl?: string): void {
    return this.discoveryFeed.deleteRemotePackage(name, version, actorUrl);
  }

  updateTopicScore(
    concept: string,
    displayName: string,
    weight: number,
    halfLifeHours: number = 24,
    location: string | null = null,
  ): number {
    return this.discoveryFeed.updateTopicScore(concept, displayName, weight, halfLifeHours, location);
  }

  linkPostToTopic(postId: number | string, topicId: number): void {
    return this.discoveryFeed.linkPostToTopic(postId, topicId);
  }

  cleanupOrphanedTopics(topicIds?: number[]): void {
    return this.discoveryFeed.cleanupOrphanedTopics(topicIds);
  }

  boostPostTopics(postId: number | string, weight: number): void {
    return this.discoveryFeed.boostPostTopics(postId, weight);
  }

  syncPostTopics(postId: number | string): void {
    return this.discoveryFeed.syncPostTopics(postId);
  }

  decayTrendingTopics(halfLifeHours: number = 24): void {
    return this.discoveryFeed.decayTrendingTopics(halfLifeHours);
  }

  getTopTrendingTopics(
    limit: number = 10,
    halfLifeHours: number = 24,
    location: string | null = null,
  ): (TrendingTopicRow & { real_score: number; post_count: number; unique_authors?: number })[] {
    return this.discoveryFeed.getTopTrendingTopics(limit, halfLifeHours, location);
  }

  getRelatedTopics(
    concept: string,
    limit: number = 8,
  ): { concept: string; display_name: string; co_occurrence_count: number; post_count: number }[] {
    return this.discoveryFeed.getRelatedTopics(concept, limit);
  }

  getTopicPosts(
    concept: string,
    currentUserId?: number,
    limit = 20,
    offset = 0,
    artifactType?: string,
    sort: string = "recent",
  ): PostRow[] {
    return this.discoveryFeed.getTopicPosts(concept, currentUserId, limit, offset, artifactType, sort);
  }

  getLinkedRepos(userId: number): LinkedRepoRow[] {
    return this.discoveryFeed.getLinkedRepos(userId);
  }

  getUserRepos(userId: number): LinkedRepoRow[] {
    return this.discoveryFeed.getUserRepos(userId);
  }

  getPopularRepos(limit: number = 5): LinkedRepoRow[] {
    return this.discoveryFeed.getPopularRepos(limit);
  }

  linkRepo(
    userId: number,
    provider: string,
    externalId: string,
    repoFullName: string,
    defaultBranch?: string,
    description?: string,
    avatarUrl?: string,
  ): LinkedRepoRow | undefined {
    return this.discoveryFeed.linkRepo(
      userId,
      provider,
      externalId,
      repoFullName,
      defaultBranch,
      description,
      avatarUrl,
    );
  }

  unlinkRepo(userId: number, repoIdOrName: number | string): void {
    return this.discoveryFeed.unlinkRepo(userId, repoIdOrName);
  }

  updateLinkedRepo(
    userId: number,
    repoIdOrName: number | string,
    updates: {
      name?: string | undefined;
      repo_full_name?: string | undefined;
      visibility?: string | undefined;
      default_branch?: string | undefined;
      social_preview_url?: string | undefined;
      description?: string | undefined;
    },
  ): LinkedRepoRow | undefined {
    return this.discoveryFeed.updateLinkedRepo(userId, repoIdOrName, updates);
  }

  getLinkedRepoById(idOrSlug: number | string, preferredUserId?: number): LinkedRepoRow | undefined {
    return this.discoveryFeed.getLinkedRepoById(idOrSlug, preferredUserId);
  }

  createRepoWebhook(params: {
    repoId: number;
    provider: "github" | "gitlab" | "local" | "custom";
    secret: string;
    events?: string[] | undefined;
    autoPublish?: boolean | undefined;
    tagPattern?: string | undefined;
  }): RepoWebhookRecord {
    return this.discoveryFeed.createRepoWebhook(params);
  }

  getRepoWebhooks(repoId: number): RepoWebhookRecord[] {
    return this.discoveryFeed.getRepoWebhooks(repoId);
  }

  deleteRepoWebhook(id: number, repoId?: number): boolean {
    return this.discoveryFeed.deleteRepoWebhook(id, repoId);
  }

  findWebhooksForRepo(
    provider: string,
    namespace: string,
    project: string,
  ): (RepoWebhookRecord & { namespace: string; project: string; user_id: number })[] {
    return this.discoveryFeed.findWebhooksForRepo(provider, namespace, project);
  }

  recordWebhookDelivery(params: {
    webhookId: number;
    eventType: string;
    payload: string;
    responseStatus?: number | undefined;
    errorMessage?: string | undefined;
  }): number {
    return this.discoveryFeed.recordWebhookDelivery(params);
  }

  createRepoBotReview(params: {
    repoId: number;
    botId: number;
    prNumber?: number | undefined;
    commitSha?: string | undefined;
    verdict: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
    summary: string;
    issuesJson?: string | undefined;
    postId?: number | undefined;
  }): { id: number } {
    return this.discoveryFeed.createRepoBotReview(params);
  }

  getRepoBotReviews(
    repoId: number,
    limit: number = 50,
  ): {
    id: number;
    repo_id: number;
    bot_id: number;
    bot_username: string;
    bot_display_name: string;
    pr_number: number | null;
    commit_sha: string | null;
    verdict: string;
    summary: string;
    issues_json: string | null;
    post_id: number | null;
    created_at: string;
  }[] {
    return this.discoveryFeed.getRepoBotReviews(repoId, limit);
  }

  globalSearch(query: string, limitPerCategory: number = 3) {
    return this.discoveryFeed.globalSearch(query, limitPerCategory);
  }
}
