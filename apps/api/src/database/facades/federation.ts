// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PostRow } from "../types.js";
import { LibraryDatabaseSocialFacade } from "./social.js";

export abstract class LibraryDatabaseFederationFacade extends LibraryDatabaseSocialFacade {
  // ── Federation Domain Moderation ─────────────────────────────────

  getDomainTier(domain: string) {
    return this.federation.getDomainTier(domain);
  }

  setDomainTier(
    domain: string,
    tier: "allow" | "silence" | "suspend",
    reason?: string,
    options?: {
      rejectMedia?: boolean | undefined;
      rejectReports?: boolean | undefined;
      obfuscate?: boolean | undefined;
      publicComment?: string | null | undefined;
      privateComment?: string | null | undefined;
    },
  ): void {
    this.federation.setDomainTier(domain, tier, reason, options);
  }

  deleteDomainTier(domain: string): void {
    this.federation.deleteDomainTier(domain);
  }

  listFederationDomains() {
    return this.federation.listFederationDomains();
  }

  isDomainSuspended(domain: string): boolean {
    return this.federation.isDomainSuspended(domain);
  }

  isDomainSilenced(domain: string): boolean {
    return this.federation.isDomainSilenced(domain);
  }

  isDomainAllowedForFederation(domain: string): boolean {
    return this.federation.isDomainAllowedForFederation(domain);
  }

  exportFederationDomains(format: "json" | "csv" = "json"): string {
    return this.federation.exportFederationDomains(format);
  }

  importFederationDomains(
    entries: {
      domain: string;
      tier?: "allow" | "silence" | "suspend";
      reason?: string | null | undefined;
      rejectMedia?: boolean | undefined;
      rejectReports?: boolean | undefined;
      obfuscate?: boolean | undefined;
      publicComment?: string | null | undefined;
      privateComment?: string | null | undefined;
    }[],
    mode: "merge" | "replace" = "merge",
  ): { importedCount: number } {
    return this.federation.importFederationDomains(entries, mode);
  }

  // ── Federation Delivery Queue ─────────────────────────────────────

  enqueueFederationDelivery(
    activityType: string,
    activityId: string,
    payload: Record<string, unknown>,
    targetInboxUrl: string,
    targetDomain: string,
  ): { id: number; skipped?: boolean } {
    return this.federation.enqueueFederationDelivery(activityType, activityId, payload, targetInboxUrl, targetDomain);
  }

  fetchPendingFederationDeliveries(limit: number = 25) {
    return this.federation.fetchPendingFederationDeliveries(limit);
  }

  updateFederationDeliveryStatus(
    id: number,
    status: "pending" | "processing" | "completed" | "failed",
    error?: string,
    nextRetryMs?: number,
  ): void {
    this.federation.updateFederationDeliveryStatus(id, status, error, nextRetryMs);
  }

  getFederationQueueStats() {
    return this.federation.getFederationQueueStats();
  }

  listFederationDeliveries(status?: string, domain?: string, limit: number = 50) {
    return this.federation.listFederationDeliveries(status, domain, limit);
  }

  retryFailedFederationDeliveries(domain?: string): { retriedCount: number } {
    return this.federation.retryFailedFederationDeliveries(domain);
  }

  purgeFederationDeliveries(status?: string, domain?: string): { deletedCount: number } {
    return this.federation.purgeFederationDeliveries(status, domain);
  }

  getFederationDomainHealth() {
    return this.federation.getFederationDomainHealth();
  }

  circuitBreakFederationDomain(
    domain: string,
    tier: "silence" | "suspend" = "suspend",
    reason?: string,
  ): {
    domain: string;
    tier: "silence" | "suspend";
    purgedDeliveries: number;
  } {
    return this.federation.circuitBreakFederationDomain(domain, tier, reason);
  }

  // ── Delegated to ActivityPubPostRepository (database/repositories/activitypub-post.ts) ──

  getFollowState(followerId: number, followingId: number): "pending" | "accepted" | "rejected" | null {
    return this.activityPubPosts.getFollowState(followerId, followingId);
  }

  updateFollowState(followerId: number, followingId: number, state: "pending" | "accepted" | "rejected"): void {
    this.activityPubPosts.updateFollowState(followerId, followingId, state);
  }

  getUserOutboxCount(userId: number): number {
    return this.activityPubPosts.getUserOutboxCount(userId);
  }

  getUserOutboxPosts(userId: number, limit: number = 20, offset: number = 0): PostRow[] {
    return this.activityPubPosts.getUserOutboxPosts(userId, limit, offset);
  }

  getUserFollowerActors(userId: number, limit: number = 50, offset: number = 0): string[] {
    return this.activityPubPosts.getUserFollowerActors(userId, limit, offset);
  }

  getUserFollowerActorsCount(userId: number): number {
    return this.activityPubPosts.getUserFollowerActorsCount(userId);
  }

  getUserFollowingActors(userId: number, limit: number = 50, offset: number = 0): string[] {
    return this.activityPubPosts.getUserFollowingActors(userId, limit, offset);
  }

  getUserFollowingActorsCount(userId: number): number {
    return this.activityPubPosts.getUserFollowingActorsCount(userId);
  }

  getPostByApId(apId: string): PostRow | undefined {
    return this.activityPubPosts.getPostByApId(apId);
  }

  deletePostByApId(apId: string, expectedAuthorId?: number): boolean {
    return this.activityPubPosts.deletePostByApId(apId, expectedAuthorId);
  }

  updatePostContentByApId(apId: string, content: string, expectedAuthorId?: number): boolean {
    return this.activityPubPosts.updatePostContentByApId(apId, content, expectedAuthorId);
  }
}
