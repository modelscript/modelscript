// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  AdminRepository,
  EmailConfigRepository,
  EmailConfigView,
  FederationRepository,
  InstanceAdminRepository,
} from "../repositories/index.js";
import type {
  AccountWarningRow,
  AdminUserSummaryRow,
  AuditLogRow,
  ContentReportRow,
  DmcaNoticeRow,
  StaffNoteRow,
  UserReferralRow,
  WaitlistSubmissionRow,
} from "../types.js";
import { LibraryDatabaseFederationFacade } from "./federation.js";

export abstract class LibraryDatabaseAdminFacade extends LibraryDatabaseFederationFacade {
  // ── Moderation & Content Reports ─────────────────────────────────

  createContentReport(
    reporterId: number,
    data: {
      postId?: number | string | undefined;
      targetUserId?: number | undefined;
      targetType?: "post" | "user" | "package" | "repo" | "appeal" | string | undefined;
      targetResourceId?: string | undefined;
      reason: string;
      details?: string | undefined;
      ruleIds?: number[] | undefined;
      category?: string | undefined;
    },
  ): { id: number; status: string; autoQuarantined?: boolean } {
    return this.admin.createContentReport(reporterId, data);
  }

  getContentReport(reportId: number): ContentReportRow | undefined {
    return this.admin.getContentReport(reportId);
  }

  getModerationQueue(
    status?: string,
    limit: number = 50,
    offset: number = 0,
    targetType?: string,
    search?: string,
  ): ContentReportRow[] {
    return this.admin.getModerationQueue(status, limit, offset, targetType, search);
  }

  getModerationQueueCount(status?: string, targetType?: string, search?: string): number {
    return this.admin.getModerationQueueCount(status, targetType, search);
  }

  resolveContentReport(
    reportId: number,
    status: "resolved" | "dismissed",
    resolutionNotes?: string,
    actionTaken?: string,
    resolveAllForTarget?: boolean,
  ): boolean {
    return this.admin.resolveContentReport(reportId, status, resolutionNotes, actionTaken, resolveAllForTarget);
  }

  silencePost(postId: number | string, silenced: boolean = true): boolean {
    return this.activityPubPosts.silencePost(postId, silenced);
  }

  markPostSensitive(postId: number | string, isSensitive: boolean = true, contentWarning?: string | null): boolean {
    return this.activityPubPosts.markPostSensitive(postId, isSensitive, contentWarning);
  }

  deletePost(postId: number | string): { success: boolean; apId?: string | undefined; authorId?: number | undefined } {
    return this.activityPubPosts.deletePost(postId);
  }

  // ── DMCA Notices & Universal Resource Quarantine ──────────────────

  createDmcaNotice(data: {
    claimantName: string;
    claimantEmail: string;
    copyrightOwner: string;
    workDescription: string;
    infringingUrl: string;
    resourceType?: string | undefined;
    resourceId?: string | undefined;
  }): { id: number } {
    return this.admin.createDmcaNotice(data);
  }

  listDmcaNotices(status?: string): DmcaNoticeRow[] {
    return this.admin.listDmcaNotices(status);
  }

  getDmcaNotice(id: number): DmcaNoticeRow | undefined {
    return this.admin.getDmcaNotice(id);
  }

  resolveDmcaNotice(id: number, actionTaken: string, status: "resolved" | "rejected" = "resolved"): boolean {
    return this.admin.resolveDmcaNotice(id, actionTaken, status);
  }

  quarantineResource(data: {
    resourceType: string;
    resourceId: string;
    reason: string;
    dmcaNoticeId?: number | null | undefined;
    quarantinedBy?: number | null | undefined;
    counterNotice?: string | null | undefined;
    restoreAfter?: string | null | undefined;
  }): { id: number; resourceType: string; resourceId: string } {
    return this.admin.quarantineResource(data);
  }

  restoreQuarantinedResource(resourceType: string, resourceId: string): boolean {
    return this.admin.restoreQuarantinedResource(resourceType, resourceId);
  }

  isResourceQuarantined(resourceType: string, resourceId: string): boolean {
    return this.admin.isResourceQuarantined(resourceType, resourceId);
  }

  listQuarantinedResources(status?: string) {
    return this.admin.listQuarantinedResources(status);
  }

  fileDmcaCounterNotice(noticeId: number, counterNoticeText: string): { success: boolean; restoreAfter: string } {
    return this.admin.fileDmcaCounterNotice(noticeId, counterNoticeText);
  }

  // ── Admin Overview & User Governance ─────────────────────────────

  getAdminPendingCounts() {
    return this.admin.getAdminPendingCounts();
  }

  listUsersForAdmin(options?: {
    query?: string | undefined;
    status?: string | undefined;
    role?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  }): {
    users: AdminUserSummaryRow[];
    total: number;
    statusBreakdown: {
      active: number;
      frozen: number;
      suspended: number;
      admins: number;
      moderators: number;
      auditors: number;
    };
  } {
    return this.instanceAdmin.listUsersForAdmin(options);
  }

  moderateUserAccount(
    userId: number,
    options: {
      status?: "active" | "frozen" | "suspended" | "pending_verification" | undefined;
      role?: "user" | "moderator" | "auditor" | "admin" | undefined;
      revokeSessions?: boolean | undefined;
      purgePosts?: boolean | undefined;
    },
  ): {
    success: boolean;
    purgedPostCount: number;
    sessionsRevoked: boolean;
  } {
    return this.instanceAdmin.moderateUserAccount(userId, options);
  }

  adjustUserCreditsForAdmin(
    userId: number,
    deltaCredits: number,
    reason: string,
  ): {
    success: boolean;
    userId: number;
    previousBalance: number;
    newBalance: number;
  } {
    return this.instanceAdmin.adjustUserCreditsForAdmin(userId, deltaCredits, reason);
  }

  logAudit(data: {
    actorId?: number | null | undefined;
    action: string;
    resourceType: string;
    resourceId?: string | null | undefined;
    ipAddress?: string | null | undefined;
    details?: Record<string, unknown> | string | undefined;
  }): void {
    return this.instanceAdmin.logAudit(data);
  }

  verifyAuditLogChain(): {
    valid: boolean;
    totalEntries: number;
    verifiedEntries: number;
    headHash: string | null;
    brokenAtId?: number | undefined;
  } {
    return this.instanceAdmin.verifyAuditLogChain();
  }

  getAuditLogs(limit: number = 50, offset: number = 0, action?: string, resourceType?: string): AuditLogRow[] {
    return this.instanceAdmin.getAuditLogs(limit, offset, action, resourceType);
  }

  purgeExpiredLogs(retentionDays: number = 30): { deletedCount: number; redactedCount: number } {
    return this.instanceAdmin.purgeExpiredLogs(retentionDays);
  }

  getAuditLogsCount(action?: string, resourceType?: string): number {
    return this.instanceAdmin.getAuditLogsCount(action, resourceType);
  }

  getInstanceSettings(): {
    instanceName: string;
    instanceBadge: string;
    instanceTagline: string;
    instanceDescription: string;
    contactEmail: string;
    brandLogoUrl: string;
    brandLogoDarkUrl: string;
    brandFaviconUrl: string;
    brandAccentColor: string;
    docsBaseUrl: string;
    showPoweredBy: boolean;
    registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
    allowedEmailDomains: string[];
    federationMode: "open" | "allowlist" | "disabled" | "mesh" | "consortium";
    maintenanceMode: boolean;
    maintenanceLevel: "off" | "scheduled" | "read_only" | "lockdown";
    maintenanceEta: string;
    maintenanceStartedAt: string;
    announcementBanner: string;
    announcementLevel: "info" | "warning" | "critical";
    autoQuarantineReportThreshold: number;
    backupRetentionCount: number;
    autoBackupIntervalHours: number;
    autoFilterKeywords: string[];
    autoFilterAction: "cw" | "silence" | "quarantine";
    customTermsMarkdown: string;
    customPrivacyMarkdown: string;
    customCookiesMarkdown: string;
    legalPolicyMode: "append" | "override";
    legalJurisdiction: string;
    legalEffectiveDate: string;
    requireAdmin2FA: boolean;
    waitlistEnabled: boolean;
    userInvitesEnabled: boolean;
    userDefaultInviteCount: number;
    academicFastTrackEnabled: boolean;
    academicDomainPatterns: string[];
    onboardingWizardEnabled: boolean;
    ingressMode: "direct" | "cloudflare";
    cloudflareTunnelConfigured: boolean;
    cloudflareTunnelTokenMasked: string;
    authorizedFetchEnabled: boolean;
    federatedTimelinePublic: boolean;
    domainBlocksPublic: boolean;
    trendingRequiresApproval: boolean;
    remoteContentRetentionDays: number;
    remoteMediaCacheRetentionDays: number;
    autoCircuitBreakThreshold: number;
    artifactCdnHost: string;
    githubClientId: string;
    githubClientSecretConfigured: boolean;
    githubClientSecretMasked: string;
    gitlabClientId: string;
    gitlabClientSecretConfigured: boolean;
    gitlabClientSecretMasked: string;
    gitlabUrl: string;
    lockedByEnv: string[];
  } {
    return this.instanceAdmin.getInstanceSettings();
  }

  getOAuthCredentials(provider: string): {
    clientId: string;
    clientSecret: string;
    baseUrl: string;
  } {
    return this.instanceAdmin.getOAuthCredentials(provider);
  }

  getMaintenanceState(): {
    mode: "off" | "scheduled" | "read_only" | "lockdown";
    active: boolean;
    eta: string;
    startedAt: string;
    banner: string;
  } {
    return this.instanceAdmin.getMaintenanceState();
  }

  updateInstanceSettings(
    patch: Record<string, unknown>,
    actorId: number | null = null,
  ): ReturnType<InstanceAdminRepository["getInstanceSettings"]> {
    return this.instanceAdmin.updateInstanceSettings(patch, actorId);
  }

  // ── Delegated to EmailConfigRepository (database/repositories/email-config.ts) ──

  public syncMailerFromDatabase(): void {
    this.emailConfig.syncMailerFromDatabase();
  }

  public getEmailConfig(): EmailConfigView {
    return this.emailConfig.getEmailConfig();
  }

  public updateEmailConfig(
    patch: Record<string, unknown>,
    actorId: number | null = null,
  ): ReturnType<EmailConfigRepository["getEmailConfig"]> {
    return this.emailConfig.updateEmailConfig(patch, actorId);
  }

  getPreflightChecks(): {
    allPassed: boolean;
    warningCount: number;
    checks: {
      id: string;
      label: string;
      status: "ok" | "warning" | "error";
      detail: string;
    }[];
  } {
    return this.instanceAdmin.getPreflightChecks();
  }

  exportEnvConfigSnippet(): {
    envText: string;
    envSnippet: string;
    dockerComposeSnippet: string;
    generatedAt: string;
  } {
    return this.instanceAdmin.exportEnvConfigSnippet();
  }

  isSetupCompleted(): boolean {
    return this.instanceAdmin.isSetupCompleted();
  }

  resetSetupWizard(actorId: number | null = null): void {
    return this.instanceAdmin.resetSetupWizard(actorId);
  }

  markSetupCompleted(actorId: number | null = null): void {
    return this.instanceAdmin.markSetupCompleted(actorId);
  }

  isInstanceInitialized(): boolean {
    return this.instanceAdmin.isInstanceInitialized();
  }

  getSetupStatus(): {
    needsSetup: boolean;
    hasAdmin: boolean;
    setupCompleted: boolean;
    reopened: boolean;
    userCount: number;
    settings: ReturnType<InstanceAdminRepository["getInstanceSettings"]>;
    preflight: ReturnType<InstanceAdminRepository["getPreflightChecks"]>;
  } {
    return this.instanceAdmin.getSetupStatus();
  }

  createInstanceInvite(options?: {
    code?: string | undefined;
    createdBy?: number | null | undefined;
    maxUses?: number | undefined;
    initialCredits?: number | undefined;
    assignedRole?: string | undefined;
    note?: string | undefined;
    expiresInDays?: number | undefined;
  }): {
    id: number;
    code: string;
    createdBy: number | null;
    maxUses: number;
    usedCount: number;
    usesCount: number;
    initialCredits: number;
    assignedRole: string;
    note: string | null;
    expiresAt: string | null;
    revoked: boolean;
    createdAt: string;
  } {
    return this.instanceAdmin.createInstanceInvite(options);
  }

  listInstanceInvites(): {
    id: number;
    code: string;
    created_by: number | null;
    createdBy: number | null;
    creator_username: string | null;
    max_uses: number;
    maxUses: number;
    used_count: number;
    usesCount: number;
    initial_credits: number;
    assigned_role: string;
    note: string | null;
    expires_at: string | null;
    expiresAt: string | null;
    revoked_at: string | null;
    revoked: boolean;
    created_at: string;
    createdAt: string;
  }[] {
    return this.instanceAdmin.listInstanceInvites();
  }

  revokeInstanceInvite(id: number): boolean {
    return this.instanceAdmin.revokeInstanceInvite(id);
  }

  // ── User Referrals, Golden Tickets & Waitlist ──────────────

  getUserOnboardingStatus(userId: number) {
    return this.referrals.getUserOnboardingStatus(userId);
  }

  completeUserOnboarding(userId: number, persona?: string): boolean {
    return this.referrals.completeUserOnboarding(userId, persona);
  }

  recordUserReferral(
    referrerId: number,
    refereeId: number,
    inviteId: number | null = null,
    rewardAmount = 50.0,
  ): UserReferralRow {
    return this.referrals.recordUserReferral(referrerId, refereeId, inviteId, rewardAmount);
  }

  getUserReferrals(referrerId: number): UserReferralRow[] {
    return this.referrals.getUserReferrals(referrerId);
  }

  getReferralByReferee(refereeId: number): UserReferralRow | undefined {
    return this.referrals.getReferralByReferee(refereeId);
  }

  grantReferralReward(refereeId: number): boolean {
    return this.referrals.grantReferralReward(refereeId);
  }

  generateUserGoldenTicket(
    userId: number,
    note?: string,
    initialCredits = 100,
  ): ReturnType<InstanceAdminRepository["createInstanceInvite"]> {
    return this.referrals.generateUserGoldenTicket(userId, note, initialCredits);
  }

  getUserInvites(userId: number): ReturnType<InstanceAdminRepository["listInstanceInvites"]> {
    return this.referrals.getUserInvites(userId);
  }

  createWaitlistSubmission(data: {
    email: string;
    full_name?: string | null;
    organization?: string | null;
    discipline?: string | null;
    portfolio_url?: string | null;
    statement?: string | null;
    ip_address?: string | null;
  }): WaitlistSubmissionRow {
    return this.referrals.createWaitlistSubmission(data);
  }

  getWaitlistSubmissions(options?: {
    status?: "pending" | "approved" | "rejected";
    limit?: number;
    offset?: number;
  }): WaitlistSubmissionRow[] {
    return this.referrals.getWaitlistSubmissions(options);
  }

  getWaitlistSubmissionById(id: number): WaitlistSubmissionRow | undefined {
    return this.referrals.getWaitlistSubmissionById(id);
  }

  getWaitlistSubmissionByEmail(email: string): WaitlistSubmissionRow | undefined {
    return this.referrals.getWaitlistSubmissionByEmail(email);
  }

  approveWaitlistSubmission(
    id: number,
    approvedBy: number | null = null,
  ): {
    success: boolean;
    alreadyApproved?: boolean | undefined;
    submission?: WaitlistSubmissionRow | undefined;
    inviteCode?: string | undefined;
  } {
    return this.referrals.approveWaitlistSubmission(id, approvedBy);
  }

  rejectWaitlistSubmission(id: number, approvedBy: number | null = null, reason: string | null = null): boolean {
    return this.referrals.rejectWaitlistSubmission(id, approvedBy, reason);
  }

  getSystemDiagnostics(): {
    dbSizeBytes: number;
    walSizeBytes: number;
    counts: {
      users: number;
      posts: number;
      packages: number;
      repositories: number;
      jobs: number;
      auditLogs: number;
      pendingReports: number;
      quarantinedResources: number;
    };
    backups: {
      count: number;
      totalBytes: number;
      latestAt: string | null;
    };
    jobQueue: {
      pending: number;
      running: number;
      completed: number;
      failed: number;
    };
  } {
    return this.instanceAdmin.getSystemDiagnostics();
  }

  validateAndConsumeInstanceInvite(code: string): {
    valid: boolean;
    reason?: string | undefined;
    invite?:
      | {
          id: number;
          code: string;
          initialCredits: number;
          assignedRole: string;
          createdBy?: number | null | undefined;
        }
      | undefined;
  } {
    return this.instanceAdmin.validateAndConsumeInstanceInvite(code);
  }

  getUserForensicsForAdmin(userId: number): {
    user: {
      id: number;
      username: string;
      email: string | null;
      display_name: string | null;
      account_type: string;
      status: string;
      credit_balance: number;
      total_spent: number;
      remote_domain: string | null;
      email_verified: number;
      totp_enabled: number;
      created_at: string;
    };
    recentPosts: {
      id: number;
      content: string;
      content_warning: string | null;
      visibility: string;
      created_at: string;
    }[];
    publishedPackages: {
      name: string;
      description: string | null;
      created_at: string;
    }[];
    recentTransactions: {
      id: number;
      amount: number;
      balance_after: number;
      type: string;
      description: string | null;
      created_at: string;
    }[];
    recentAuditLogs: {
      id: number;
      action: string;
      resource_type: string;
      resource_id: string | null;
      ip_address: string | null;
      created_at: string;
    }[];
    reportsAgainstUser: {
      id: number;
      reason: string;
      status: string;
      target_type: string | null;
      created_at: string;
    }[];
    warnings: AccountWarningRow[];
    accountWarnings: AccountWarningRow[];
    staffNotes: StaffNoteRow[];
  } | null {
    return this.instanceAdmin.getUserForensicsForAdmin(userId);
  }

  exportInstanceBundle(): {
    formatVersion: number;
    exportedAt: string;
    snapshot: {
      fileName: string;
      sizeBytes: number;
      sha256: string;
    };
    settings: ReturnType<InstanceAdminRepository["getInstanceSettings"]>;
    federationDomains: ReturnType<FederationRepository["listFederationDomains"]>;
    quarantinedResources: ReturnType<AdminRepository["listQuarantinedResources"]>;
    featureFlags: ReturnType<AdminRepository["getFeatureFlags"]>;
    packageCount: number;
    userCount: number;
    bundleSha256: string;
  } {
    return this.instanceAdmin.exportInstanceBundle();
  }

  importInstanceBundle(
    bundle: {
      settings?: Record<string, unknown> | undefined;
      federationDomains?:
        { domain: string; tier?: "allow" | "silence" | "suspend"; reason?: string | null }[] | undefined;
      featureFlags?:
        | { flag_key: string; is_enabled: number | boolean; allowed_roles?: string; rollout_percentage?: number }[]
        | undefined;
      quarantinedResources?: { resource_type: string; resource_id: string; reason: string }[] | undefined;
    },
    actorId: number | null = null,
  ): {
    success: boolean;
    settingsUpdated: boolean;
    importedDomains: number;
    importedFlags: number;
    importedQuarantines: number;
  } {
    return this.instanceAdmin.importInstanceBundle(bundle, actorId);
  }

  recordActivityPubMigration(data: {
    sourceActorUri: string;
    targetActorUri: string;
    alsoKnownAs?: string[] | undefined;
    actorId?: number | null | undefined;
  }): {
    activityId: string;
    type: "Move";
    actor: string;
    object: string;
    target: string;
    alsoKnownAs: string[];
    queuedDeliveries: number;
  } {
    return this.instanceAdmin.recordActivityPubMigration(data);
  }
}
