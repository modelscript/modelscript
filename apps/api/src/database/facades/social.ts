// SPDX-License-Identifier: AGPL-3.0-or-later

import type { BatchAnalyticsPayload } from "../../services/analytics-buffer.js";
import type { TrafficClass } from "../../services/location.js";
import type { ScholarlyWorkRecord } from "../../services/openalex.js";
import type { NotificationRow, PostMetadata, PostRow, PostVisibility } from "../types.js";
import { LibraryDatabaseIdentityFacade } from "./identity.js";

export abstract class LibraryDatabaseSocialFacade extends LibraryDatabaseIdentityFacade {
  // ── Delegated to ScholarlyCitationRepository (database/repositories/scholarly-citation.ts) ──

  /**
   * Synchronizes `post_citations` rows for a given post by extracting all citation URNs from its content.
   */
  syncPostCitations(postId: number | string, content: string | null | undefined): void {
    this.scholarlyCitations.syncPostCitations(postId, content);
  }

  /**
   * Upserts a `ScholarlyWorkRecord` into `openalex.db`'s `scholarly_works` (automatically indexed in FTS5)
   * and returns the hydrated record with `id`.
   */
  upsertScholarlyWork(work: ScholarlyWorkRecord): ScholarlyWorkRecord {
    return this.scholarlyCitations.upsertScholarlyWork(work);
  }

  // ── Delegated to SocialRepository (database/repositories/social.ts) ──

  createPost(
    authorId: number,
    content: string | null,
    artifactViewId?: number | string,
    replyToId?: number | string,
    quotePostId?: number | string,
    repostOfId?: number | string,
    apId?: string,
    url?: string,
    createdAt?: string,
    updatedAt?: string,
    metadata?: PostMetadata | string | null,
    replyVisibility?: string,
    isSilenced?: boolean | number,
    isSensitiveOrVisibility?: boolean | number | PostVisibility | string,
    contentWarning?: string | null,
    visibility?: PostVisibility | string,
    explicitId?: number | string,
  ): {
    id: number;
    id_str?: string;
    visibility: PostVisibility;
    autoFiltered?: boolean;
    autoFilterAction?: string;
    is_sensitive?: number;
    content_warning?: string | null;
  } {
    return this.social.createPost(
      authorId,
      content,
      artifactViewId,
      replyToId,
      quotePostId,
      repostOfId,
      apId,
      url,
      createdAt,
      updatedAt,
      metadata,
      replyVisibility,
      isSilenced,
      isSensitiveOrVisibility,
      contentWarning,
      visibility,
      explicitId,
    );
  }

  updatePostArtifactViewId(postId: number | string, artifactViewId: number | string) {
    return this.social.updatePostArtifactViewId(postId, artifactViewId);
  }

  updatePost(
    postId: number | string,
    updates: {
      content?: string | null | undefined;
      artifactViewId?: number | string | null | undefined;
      metadata?: PostMetadata | string | null | undefined;
      replyVisibility?: string | undefined;
      contentWarning?: string | null | undefined;
    },
  ): void {
    return this.social.updatePost(postId, updates);
  }

  flushAnalyticsBatch(batch: BatchAnalyticsPayload): void {
    return this.social.flushAnalyticsBatch(batch);
  }

  incrementPostView(postId: number | string, countryCode?: string, regionCode?: string) {
    return this.social.incrementPostView(postId, countryCode, regionCode);
  }

  getPostLocationStats(
    postId: number | string,
    options?: { kAnonymize?: boolean | undefined },
  ): { country: string; views: number }[] {
    return this.social.getPostLocationStats(postId, options);
  }

  getPostRegionStats(
    postId: number | string,
    options?: { kAnonymize?: boolean | undefined },
  ): { country: string; region: string; views: number }[] {
    return this.social.getPostRegionStats(postId, options);
  }

  recordPageView(params: {
    surface: "web" | "docs";
    path: string;
    trafficClass?: TrafficClass | undefined;
    isUniqueVisitor?: boolean | undefined;
    isSiteUniqueVisitor?: boolean | undefined;
    isAllSurfaceUniqueVisitor?: boolean | undefined;
    referrerHost?: string | null | undefined;
    countryCode?: string | undefined;
    regionCode?: string | undefined;
    date?: string | undefined;
  }): void {
    return this.social.recordPageView(params);
  }

  recordClientError(errorName: string, rawPath: string, dateStr?: string): void {
    return this.social.recordClientError(errorName, rawPath, dateStr);
  }

  recordCommonsActivity(metricKey: string, dimension = "", count = 1, dateStr?: string): void {
    return this.social.recordCommonsActivity(metricKey, dimension, count, dateStr);
  }

  getPageAnalyticsSummary(days = 30, surface?: "web" | "docs", options?: { kAnonymize?: boolean | undefined }) {
    return this.social.getPageAnalyticsSummary(days, surface, options);
  }

  exportAnalyticsTable(
    table:
      | "page_views_daily"
      | "page_location_stats_daily"
      | "package_downloads_daily"
      | "page_referrers_daily"
      | "site_traffic_daily"
      | "commons_activity_daily"
      | "client_errors_daily",
    days = 90,
    options?: { kAnonymize?: boolean | undefined },
  ): Record<string, string | number>[] {
    return this.social.exportAnalyticsTable(table, days, options);
  }

  prunePageAnalytics(retainDays: number): {
    deletedDailyRows: number;
    deletedLocationRows: number;
    cutoffDate: string;
  } {
    return this.social.prunePageAnalytics(retainDays);
  }

  hydratePostsBatch(
    rows: (Omit<PostRow, "metadata"> & { metadata?: PostMetadata | string | null | undefined })[],
    currentUserId?: number,
    depth: number = 0,
  ): PostRow[] {
    return this.social.hydratePostsBatch(rows, currentUserId, depth);
  }

  getPost(id: number | string, currentUserId?: number, depth: number = 0): PostRow | null {
    return this.social.getPost(id, currentUserId, depth);
  }

  getReplies(postId: number | string, currentUserId?: number, limit: number = 50): PostRow[] {
    return this.social.getReplies(postId, currentUserId, limit);
  }

  getQuotes(postId: number | string, currentUserId?: number, limit: number = 50): PostRow[] {
    return this.social.getQuotes(postId, currentUserId, limit);
  }

  getReposts(postId: number | string, currentUserId?: number, limit: number = 50): PostRow[] {
    return this.social.getReposts(postId, currentUserId, limit);
  }

  getPostParents(postId: number | string, currentUserId?: number, depth: number = 5): PostRow[] {
    return this.social.getPostParents(postId, currentUserId, depth);
  }

  getHomeTimeline(
    userId: number,
    limit: number = 20,
    offset: number = 0,
    artifactType?: string,
    tag?: string,
  ): PostRow[] {
    return this.social.getHomeTimeline(userId, limit, offset, artifactType, tag);
  }

  getFollowingTimeline(
    userId: number,
    limit: number = 20,
    sort: string = "recent",
    offset: number = 0,
    artifactType?: string,
    tag?: string,
  ): PostRow[] {
    return this.social.getFollowingTimeline(userId, limit, sort, offset, artifactType, tag);
  }

  getExploreTimeline(
    currentUserId?: number,
    limit: number = 20,
    offset: number = 0,
    artifactType?: string,
    tag?: string,
    searchQuery?: string,
  ): PostRow[] {
    return this.social.getExploreTimeline(currentUserId, limit, offset, artifactType, tag, searchQuery);
  }

  getFederatedTimeline(
    currentUserId?: number,
    limit: number = 20,
    offset: number = 0,
    artifactType?: string,
    tag?: string,
  ): PostRow[] {
    return this.social.getFederatedTimeline(currentUserId, limit, offset, artifactType, tag);
  }

  getUserTimeline(
    username: string,
    currentUserId?: number,
    limit: number = 20,
    type?: string,
    offset: number = 0,
  ): PostRow[] {
    return this.social.getUserTimeline(username, currentUserId, limit, type, offset);
  }

  blockUser(blockerId: number, blockedId: number): void {
    return this.social.blockUser(blockerId, blockedId);
  }

  unblockUser(blockerId: number, blockedId: number): void {
    return this.social.unblockUser(blockerId, blockedId);
  }

  isUserBlocked(blockerId: number, blockedId: number): boolean {
    return this.social.isUserBlocked(blockerId, blockedId);
  }

  muteUser(muterId: number, mutedId: number): void {
    return this.social.muteUser(muterId, mutedId);
  }

  unmuteUser(muterId: number, mutedId: number): void {
    return this.social.unmuteUser(muterId, mutedId);
  }

  isUserMuted(muterId: number, mutedId: number): boolean {
    return this.social.isUserMuted(muterId, mutedId);
  }

  toggleLike(userId: number, postId: number | string): boolean {
    return this.social.toggleLike(userId, postId);
  }

  likePost(userId: number, postId: number | string): boolean {
    return this.social.likePost(userId, postId);
  }

  unlikePost(userId: number, postId: number | string): boolean {
    return this.social.unlikePost(userId, postId);
  }

  toggleBookmark(userId: number, postId: number | string): boolean {
    return this.social.toggleBookmark(userId, postId);
  }

  toggleRepost(userId: number, postId: number | string): boolean {
    return this.social.toggleRepost(userId, postId);
  }

  getBookmarks(userId: number, limit: number = 20, offset: number = 0): PostRow[] {
    return this.social.getBookmarks(userId, limit, offset);
  }

  createNotification(
    userId: number,
    actorId: number,
    type: string,
    postId?: number | string | null,
    metadata?: Record<string, unknown> | string | null,
  ): void {
    return this.social.createNotification(userId, actorId, type, postId, metadata);
  }

  async dispatchEmailDigests(frequencyFilter?: "daily" | "weekly"): Promise<{
    dispatchedUsers: number;
    totalItemsCompiled: number;
    results: { userId: number; username: string; email: string; frequency: "daily" | "weekly"; itemCount: number }[];
  }> {
    return this.social.dispatchEmailDigests(frequencyFilter);
  }

  getNotifications(userId: number, limit: number = 20, category?: string, offset: number = 0): NotificationRow[] {
    return this.social.getNotifications(userId, limit, category, offset);
  }

  markNotificationsRead(userId: number, category?: string, ids?: number[]): void {
    return this.social.markNotificationsRead(userId, category, ids);
  }

  triageNotifications(
    userId: number,
    options: {
      ids?: number[] | undefined;
      category?: string | undefined;
      archived?: boolean | undefined;
      starred?: boolean | undefined;
      read?: boolean | undefined;
    },
  ): void {
    return this.social.triageNotifications(userId, options);
  }

  getUnreadNotificationCount(userId: number): number {
    return this.social.getUnreadNotificationCount(userId);
  }
}
