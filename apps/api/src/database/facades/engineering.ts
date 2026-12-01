// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ApiTokenRecord, ThreadAuditLogEntry, ThreadConflictRecord, ThreadProposal } from "../init/index.js";
import type { SolutionReleaseRow, SolutionRow } from "../types.js";
import { LibraryDatabaseBillingJobsFacade } from "./billing-jobs.js";

export abstract class LibraryDatabaseEngineeringFacade extends LibraryDatabaseBillingJobsFacade {
  // ── Delegated to Sysml2Repository (database/repositories/sysml2.ts) ──

  saveSysml2Project(project: {
    "@id": string;
    name: string;
    description?: string | undefined;
    created: string;
    defaultBranch: { "@id": string; name: string; headCommitId?: string | undefined };
  }): void {
    return this.sysml2.saveSysml2Project(project);
  }

  getSysml2Projects(): {
    "@id": string;
    "@type": "Project";
    name: string;
    description?: string | undefined;
    created: string;
    defaultBranch: { "@id": string; name: string; headCommitId?: string | undefined };
  }[] {
    return this.sysml2.getSysml2Projects();
  }

  deleteSysml2Project(projectId: string): void {
    return this.sysml2.deleteSysml2Project(projectId);
  }

  saveSysml2Branch(branch: {
    "@id": string;
    projectId: string;
    name: string;
    headCommitId?: string | undefined;
    created: string;
  }): void {
    return this.sysml2.saveSysml2Branch(branch);
  }

  getSysml2Branches(projectId: string): {
    "@id": string;
    "@type": "Branch";
    projectId: string;
    name: string;
    headCommitId?: string | undefined;
    created: string;
  }[] {
    return this.sysml2.getSysml2Branches(projectId);
  }

  deleteSysml2Branch(projectId: string, branchId: string): boolean {
    return this.sysml2.deleteSysml2Branch(projectId, branchId);
  }

  saveSysml2Tag(tag: {
    "@id": string;
    projectId: string;
    name: string;
    taggedCommit: { "@id": string };
    created: string;
  }): void {
    return this.sysml2.saveSysml2Tag(tag);
  }

  getSysml2Tags(projectId: string): {
    "@id": string;
    "@type": "Tag";
    projectId: string;
    name: string;
    taggedCommit: { "@id": string };
    created: string;
  }[] {
    return this.sysml2.getSysml2Tags(projectId);
  }

  saveSysml2Commit(commit: {
    "@id": string;
    projectId: string;
    description: string;
    created: string;
    previousCommit?: { "@id": string } | null | undefined;
    mergedCommit?: { "@id": string } | null | undefined;
  }): void {
    return this.sysml2.saveSysml2Commit(commit);
  }

  getSysml2Commits(projectId: string): {
    "@id": string;
    "@type": "Commit";
    projectId: string;
    description: string;
    created: string;
    previousCommit?: { "@id": string } | null | undefined;
    mergedCommit?: { "@id": string } | null | undefined;
  }[] {
    return this.sysml2.getSysml2Commits(projectId);
  }

  saveSysml2Elements(commitId: string, elements: Record<string, unknown>[]): void {
    return this.sysml2.saveSysml2Elements(commitId, elements);
  }

  getSysml2Elements(commitId: string): Record<string, unknown>[] {
    return this.sysml2.getSysml2Elements(commitId);
  }

  saveSysml2Relationships(commitId: string, relationships: Record<string, unknown>[]): void {
    return this.sysml2.saveSysml2Relationships(commitId, relationships);
  }

  getSysml2Relationships(commitId: string): Record<string, unknown>[] {
    return this.sysml2.getSysml2Relationships(commitId);
  }

  getFeatureFlags() {
    return this.sysml2.getFeatureFlags();
  }

  isFeatureFlagEnabled(key: string): boolean {
    return this.sysml2.isFeatureFlagEnabled(key);
  }

  setFeatureFlag(key: string, isEnabled: boolean, allowedRoles?: string, rolloutPercentage = 100): void {
    return this.sysml2.setFeatureFlag(key, isEnabled, allowedRoles, rolloutPercentage);
  }

  createThreadProposal(proposal: {
    threadId: string;
    title: string;
    description?: string | undefined;
    proposedBy: string;
    diffSummary: string | object;
    safetyStandard?: string | undefined;
  }): ThreadProposal {
    return this.sysml2.createThreadProposal(proposal);
  }

  getThreadProposalById(id: number): ThreadProposal | undefined {
    return this.sysml2.getThreadProposalById(id);
  }

  getThreadProposals(threadId?: string, status?: string): ThreadProposal[] {
    return this.sysml2.getThreadProposals(threadId, status);
  }

  reviewThreadProposal(
    id: number,
    status: "approved" | "rejected" | "applied",
    resolvedBy: string,
    comment?: string,
    safetyStandard?: string,
  ): ThreadProposal | undefined {
    return this.sysml2.reviewThreadProposal(id, status, resolvedBy, comment, safetyStandard);
  }

  logThreadAudit(entry: {
    threadId: string;
    proposalId?: number | null | undefined;
    action: string;
    actor: string;
    safetyStandard?: string | null | undefined;
    metadata?: string | object | undefined;
  }): ThreadAuditLogEntry {
    return this.sysml2.logThreadAudit(entry);
  }

  getThreadAuditLogs(threadId?: string): ThreadAuditLogEntry[] {
    return this.sysml2.getThreadAuditLogs(threadId);
  }

  verifyThreadAuditChain(threadId: string): { valid: boolean; totalEntries: number; brokenAtId?: number | undefined } {
    return this.sysml2.verifyThreadAuditChain(threadId);
  }

  saveThreadSnapshot(
    serializedJson: string,
    metadataMap?: Map<string, unknown> | Record<string, unknown>,
    workspaceId = "default",
  ): void {
    return this.sysml2.saveThreadSnapshot(serializedJson, metadataMap, workspaceId);
  }

  loadThreadSnapshot(workspaceId = "default"): {
    serializedJson: string;
    metadata: Record<string, unknown>;
    updatedAt: string;
  } | null {
    return this.sysml2.loadThreadSnapshot(workspaceId);
  }

  saveThreadConflict(conflict: {
    conflictId: string;
    workspaceId?: string | undefined;
    slot: number;
    sourceDomain: string;
    sourceValue: number;
    sourceUnit: string;
    targetDomain: string;
    targetValue: number;
    targetUnit: string;
    min: number;
    max: number;
    status?: "conflicted" | "resolved" | undefined;
    resolvedValue?: number | null | undefined;
  }): void {
    return this.sysml2.saveThreadConflict(conflict);
  }

  getThreadConflicts(workspaceId = "default", status?: string): ThreadConflictRecord[] {
    return this.sysml2.getThreadConflicts(workspaceId, status);
  }

  resolveThreadConflict(conflictId: string, resolvedValue: number): void {
    return this.sysml2.resolveThreadConflict(conflictId, resolvedValue);
  }
  // ── Delegated to ApiTokenRepository (database/repositories/api-token.ts) ──

  storeApiTokenRow(params: {
    userId: number;
    name: string;
    tokenPrefix: string;
    tokenHash: string;
    scopes: string[];
    packagePattern?: string | undefined;
    ipAllowlist?: string | null | undefined;
    expiresAt?: string | null | undefined;
  }): number {
    return this.apiTokens.storeApiTokenRow(params);
  }

  createApiToken(params: {
    userId: number;
    name: string;
    tokenPrefix: string;
    tokenHash: string;
    scopes: string[];
    packagePattern?: string | undefined;
    ipAllowlist?: string | null | undefined;
    expiresAt?: string | null | undefined;
  }): number {
    return this.apiTokens.createApiToken(params);
  }

  getApiTokenByHash(tokenHash: string): ApiTokenRecord | null {
    return this.apiTokens.getApiTokenByHash(tokenHash);
  }

  listApiTokens(userId: number): Omit<ApiTokenRecord, "token_hash">[] {
    return this.apiTokens.listApiTokens(userId);
  }

  deleteApiToken(tokenId: number, userId: number): boolean {
    return this.apiTokens.deleteApiToken(tokenId, userId);
  }

  touchApiToken(tokenId: number, ip?: string): void {
    return this.apiTokens.touchApiToken(tokenId, ip);
  }

  getUserSolutions(username: string): SolutionRow[] {
    return this.apiTokens.getUserSolutions(username);
  }

  getAllPublicSolutions(): SolutionRow[] {
    return this.apiTokens.getAllPublicSolutions();
  }

  getSolution(
    authorUsername: string,
    slug: string,
  ): {
    solution: SolutionRow;
    release: SolutionReleaseRow | null;
  } | null {
    return this.apiTokens.getSolution(authorUsername, slug);
  }

  getSolutionReleases(authorUsername: string, slug: string): SolutionReleaseRow[] {
    return this.apiTokens.getSolutionReleases(authorUsername, slug);
  }

  createOrUpdateSolution(
    userId: number,
    data: {
      slug: string;
      name: string;
      description?: string | undefined;
      category?: string | undefined;
      icon?: string | undefined;
      supported_formats?: string[] | undefined;
      repo_id?: number | undefined;
    },
  ): number {
    return this.apiTokens.createOrUpdateSolution(userId, data);
  }

  createSolutionRelease(
    solutionId: number,
    data: {
      version: string;
      changelog?: string | undefined;
      bundle_url: string;
      tauri_windows_url?: string | undefined;
      tauri_linux_url?: string | undefined;
      tauri_darwin_url?: string | undefined;
      manifest_json?: string | undefined;
    },
  ): number {
    return this.apiTokens.createSolutionRelease(solutionId, data);
  }
}
