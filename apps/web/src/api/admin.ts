// SPDX-License-Identifier: AGPL-3.0-or-later

import { isModelScriptOrgHost } from "../util/host-mode";
import { api } from "./client";
import { type TypedApiOptions, typedApiRequest } from "./typed-client";

export type AdminModerationAction =
  | "none"
  | "delete_post"
  | "quarantine_resource"
  | "silence_post"
  | "mark_sensitive"
  | "silence_domain"
  | "suspend_domain"
  | "freeze_user"
  | "suspend_user"
  | "restore_user";

export interface AdminModerationReport {
  id: number;
  reporter_id: number | null;
  reporter_username?: string | undefined;
  target_type: "post" | "user" | "package" | "repo" | "appeal" | "comment" | string;
  target_resource_id?: string | null | undefined;
  target_id?: number | string | undefined;
  target_user_id?: number | null | undefined;
  target_username?: string | undefined;
  post_id?: number | null | undefined;
  post_content?: string | undefined;
  post_author_id?: number | null | undefined;
  author_username?: string | undefined;
  author_domain?: string | null | undefined;
  reason: string;
  details?: string | null | undefined;
  status: "pending" | "resolved" | "dismissed";
  resolution_notes?: string | undefined;
  action_taken?: string | null | undefined;
  content_snapshot?: string | null | undefined;
  target_report_count?: number | undefined;
  author_prior_violations?: number | undefined;
  created_at: string;
  resolved_at?: string | undefined;
}

export interface AdminOverviewCounts {
  pendingReports: number;
  pendingDmca: number;
  failedDeliveries: number;
  suspendedDomains: number;
  restrictedUsers: number;
}

export interface AdminUserSummary {
  id: number;
  username: string;
  email: string;
  display_name: string | null;
  account_type: string;
  status: string;
  email_verified: number;
  totp_enabled: number;
  credit_balance: number;
  remote_domain: string | null;
  created_at: string;
  post_count: number;
  report_count: number;
  resolved_violation_count: number;
}

export interface AdminUsersStatusBreakdown {
  active: number;
  frozen: number;
  suspended: number;
  admins: number;
  moderators: number;
  auditors: number;
}

export interface AdminFederationDomain {
  domain: string;
  tier: "allow" | "silence" | "suspend";
  reason?: string | undefined;
  created_at?: string | undefined;
  updated_at?: string | undefined;
}

export interface AdminFederationQueueStats {
  pending: number;
  processing: number;
  completed: number;
  failed: number;
  total: number;
}

export interface AdminFederationDeliveryItem {
  id: number;
  activity_type: string;
  activity_id: string;
  payload?: string | undefined;
  target_inbox_url: string;
  target_domain: string;
  attempts: number;
  max_attempts: number;
  next_retry_at: string;
  last_error: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface AdminDmcaNotice {
  id: number;
  claimant_name: string;
  claimant_email: string;
  copyright_owner: string;
  work_description: string;
  infringing_url: string;
  resource_type?: string | undefined;
  resource_id?: string | undefined;
  status: "pending" | "resolved" | "rejected";
  action_taken?: string | undefined;
  created_at: string;
  resolved_at?: string | undefined;
}

export interface AdminQuarantinedResource {
  id: number;
  resource_type: string;
  resource_id: string;
  reason: string;
  dmca_notice_id: number | null;
  quarantined_by: number | null;
  status: string;
  counter_notice: string | null;
  restore_after: string | null;
  created_at: string;
  restored_at: string | null;
}

export interface AdminAuditLog {
  id: number;
  actor_id: number | null;
  actor_username?: string | undefined;
  action: string;
  resource_type?: string | undefined;
  resource_id?: string | undefined;
  ip_address?: string | undefined;
  details?: Record<string, unknown> | string | null | undefined;
  prev_hash?: string | null | undefined;
  entry_hash?: string | null | undefined;
  created_at: string;
}

export interface AdminAuditChainVerification {
  valid: boolean;
  totalEntries: number;
  verifiedEntries: number;
  headHash: string | null;
  brokenAtId?: number | undefined;
}

export interface AdminBackupInfo {
  fileName: string;
  filePath?: string | undefined;
  backupPath?: string | undefined;
  sizeBytes: number;
  createdAt: string;
  sha256?: string | undefined;
}

export interface AdminDbStatus {
  currentVersion: string | number | null;
  latestVersion?: string | number | null | undefined;
  pendingCount?: number | undefined;
  applied?:
    | {
        id: number;
        name: string;
        applied_at?: string | undefined;
        checksum?: string | undefined;
        execution_ms?: number | undefined;
      }[]
    | undefined;
  pending?: { id?: number | undefined; name: string }[] | undefined;
  pendingMigrations?: { id: number; name: string }[] | undefined;
  appliedMigrations?: { id: number; name: string; applied_at?: string | undefined }[] | undefined;
}

interface AdminPreflightCheckItem {
  id: string;
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
  remediation?: string | undefined;
}

export interface AdminPreflightResult {
  readyForProduction: boolean;
  checks: AdminPreflightCheckItem[];
}

export type AdminUserStatusBreakdown = AdminUsersStatusBreakdown;

export interface AdminInstanceSettings {
  instanceName: string;
  instanceBadge?: string | undefined;
  instanceTagline?: string | undefined;
  instanceDescription: string;
  contactEmail: string;
  brandLogoUrl?: string | undefined;
  brandLogoDarkUrl?: string | undefined;
  brandFaviconUrl?: string | undefined;
  brandAccentColor?: string | undefined;
  docsBaseUrl?: string | undefined;
  showPoweredBy?: boolean | undefined;
  registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
  allowedEmailDomains: string[];
  federationMode: "open" | "allowlist" | "disabled";
  ingressMode?: "direct" | "cloudflare" | undefined;
  tunnelToken?: string | undefined;
  cloudflareTunnelConfigured?: boolean | undefined;
  waitlistEnabled?: boolean | undefined;
  userInvitesEnabled?: boolean | undefined;
  onboardingWizardEnabled?: boolean | undefined;
  academicFastTrackEnabled?: boolean | undefined;
  academicDomainPatterns?: string[] | undefined;
  requireAdmin2FA?: boolean | undefined;
  maintenanceMode: boolean;
  maintenanceLevel?: "off" | "scheduled" | "read_only" | "lockdown" | undefined;
  maintenanceEta?: string | undefined;
  maintenanceStartedAt?: string | undefined;
  announcementBanner: string;
  announcementLevel: "info" | "warning" | "critical";
  autoQuarantineReportThreshold: number;
  backupRetentionCount: number;
  autoBackupIntervalHours?: number | undefined;
  autoFilterKeywords?: string[] | undefined;
  autoFilterAction?: "cw" | "silence" | "quarantine" | undefined;
  customTermsMarkdown?: string | undefined;
  customPrivacyMarkdown?: string | undefined;
  customCookiesMarkdown?: string | undefined;
  legalPolicyMode?: "append" | "override" | undefined;
  legalJurisdiction?: string | undefined;
  legalEffectiveDate?: string | undefined;
  authorizedFetchEnabled?: boolean | undefined;
  federatedTimelinePublic?: boolean | undefined;
  domainBlocksPublic?: boolean | undefined;
  remoteContentRetentionDays?: number | undefined;
  remoteMediaCacheRetentionDays?: number | undefined;
  githubClientId?: string | undefined;
  githubClientSecret?: string | undefined;
  clearGithubClientSecret?: boolean | undefined;
  githubClientSecretConfigured?: boolean | undefined;
  githubClientSecretMasked?: string | undefined;
  gitlabClientId?: string | undefined;
  gitlabClientSecret?: string | undefined;
  clearGitlabClientSecret?: boolean | undefined;
  gitlabClientSecretConfigured?: boolean | undefined;
  gitlabClientSecretMasked?: string | undefined;
  gitlabUrl?: string | undefined;
  lockedByEnv: string[];
}

export interface AdminInstanceInvite {
  id: number;
  code: string;
  created_by: number | null;
  creator_username: string | null;
  max_uses: number;
  used_count: number;
  initial_credits: number;
  assigned_role: string;
  note: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface AdminSystemDiagnosticsResponse {
  edition: "ce" | "ee" | "fe";
  uptimeSeconds: number;
  nodeVersion: string;
  memoryUsage: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
  };
  geoipReady: boolean;
  geoIpReady?: boolean | undefined;
  geoIpMessage?: string | undefined;
  mailerConfigured: boolean;
  mailerDriver?: string | undefined;
  airgapMode: boolean;
  auditChainValid: boolean;
  auditVerifiedEntries: number;
  schemaVersion: string | null;
  pendingMigrations: number;
  schema?:
    | {
        currentVersion: string | number | null;
        targetVersion: string | number | null;
        pendingCount: number;
      }
    | undefined;
  dbSizeBytes?: number | undefined;
  walSizeBytes?: number | undefined;
  backupCount?: number | undefined;
  totalBackupBytes?: number | undefined;
  counts?:
    | {
        users: number;
        posts: number;
        packages: number;
        repositories: number;
        jobs: number;
        auditLogs: number;
        pendingReports: number;
        quarantinedResources: number;
      }
    | undefined;
  jobQueue?:
    | {
        pending: number;
        running: number;
        completed: number;
        failed: number;
      }
    | undefined;
  preflight?: AdminPreflightResult | undefined;
  diagnostics: {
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
  };
  settings: AdminInstanceSettings;
}

export type AdminSystemHealth = AdminSystemDiagnosticsResponse;

export const getTotalAdminBadgeCount = (counts?: AdminOverviewCounts | null): number => {
  if (!counts) return 0;
  return (
    (Number(counts.pendingReports) || 0) +
    (Number(counts.restrictedUsers) || 0) +
    (Number(counts.failedDeliveries) || 0) +
    (Number(counts.pendingDmca) || 0)
  );
};

const notifyAdminOverviewUpdated = (detail?: AdminOverviewCounts) => {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("modelscript:admin-overview-update", detail ? { detail } : undefined));
  }
};

export const getAdminOverview = async (): Promise<AdminOverviewCounts> => {
  const data = await typedApiRequest("get", "/api/v1/admin/overview");
  notifyAdminOverviewUpdated(data);
  return data;
};

export const getAdminModerationQueue = async (
  status?: string,
  limit = 50,
  offset = 0,
  targetType?: string,
  q?: string,
): Promise<{
  reports: AdminModerationReport[];
  count: number;
  total?: number | undefined;
  pendingCount?: number | undefined;
}> => {
  const query: TypedApiOptions<"/api/v1/admin/moderation/queue", "get">["query"] = { status, limit, offset };
  if (targetType !== undefined) {
    query.targetType = targetType;
  }
  if (q !== undefined) {
    query.q = q;
  }
  const data = await typedApiRequest("get", "/api/v1/admin/moderation/queue", { query });
  return data as unknown as {
    reports: AdminModerationReport[];
    count: number;
    total?: number | undefined;
    pendingCount?: number | undefined;
  };
};

export const resolveAdminModerationReport = async (
  id: number,
  data: {
    status: "resolved" | "dismissed";
    resolutionNotes?: string | undefined;
    action?: AdminModerationAction | undefined;
    domain?: string | undefined;
    resolveAllForTarget?: boolean | undefined;
    contentWarning?: string | undefined;
    forwardFederatedFlag?: boolean | undefined;
  },
): Promise<{
  success: boolean;
  reportId: number;
  status: string;
  actionExecuted: string;
  federatedFlagQueued?: boolean | undefined;
}> => {
  const res = await typedApiRequest("post", "/api/v1/admin/moderation/reports/{id}/resolve", {
    params: { id: String(id) },
    body: data,
  });
  notifyAdminOverviewUpdated();
  return res;
};

export const bulkResolveAdminModerationReports = async (data: {
  reportIds: number[];
  status: "resolved" | "dismissed";
  resolutionNotes?: string | undefined;
  action?: AdminModerationAction | undefined;
  contentWarning?: string | undefined;
}): Promise<{ success: boolean; resolvedCount: number; status: string }> => {
  const res = await typedApiRequest("post", "/api/v1/admin/moderation/bulk-resolve", { body: data });
  notifyAdminOverviewUpdated();
  return res;
};

export const deleteAdminPost = async (
  postId: number,
): Promise<{ success: boolean; postId: number; tombstonePropagated: boolean }> => {
  const data = await typedApiRequest("delete", "/api/v1/admin/posts/{id}", {
    params: { id: String(postId) },
  });
  notifyAdminOverviewUpdated();
  return data as unknown as { success: boolean; postId: number; tombstonePropagated: boolean };
};

export const getAdminUsers = async (options?: {
  q?: string | undefined;
  status?: string | undefined;
  role?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}): Promise<{
  users: AdminUserSummary[];
  total: number;
  count: number;
  statusBreakdown?: AdminUsersStatusBreakdown | undefined;
}> => {
  const query: TypedApiOptions<"/api/v1/admin/users", "get">["query"] = {};
  if (options?.q !== undefined) query.q = options.q;
  if (options?.status !== undefined) query.status = options.status;
  if (options?.role !== undefined) query.role = options.role;
  if (options?.limit !== undefined) query.limit = String(options.limit);
  if (options?.offset !== undefined) query.offset = String(options.offset);
  return typedApiRequest("get", "/api/v1/admin/users", { query });
};

export const createAdminUser = async (payload: {
  username: string;
  email: string;
  password: string;
  displayName?: string | undefined;
  role?: "user" | "moderator" | "auditor" | "admin" | undefined;
  initialCredits?: number | undefined;
  emailVerified?: boolean | undefined;
}): Promise<{
  success: boolean;
  user: AdminUserSummary;
}> => {
  const data = await typedApiRequest("post", "/api/v1/admin/users", { body: payload });
  notifyAdminOverviewUpdated();
  return data as unknown as { success: boolean; user: AdminUserSummary };
};

export const moderateAdminUser = async (
  userId: number,
  data: {
    status?: "active" | "frozen" | "suspended" | "pending_verification" | undefined;
    role?: "user" | "moderator" | "auditor" | "admin" | undefined;
    revokeSessions?: boolean | undefined;
    purgePosts?: boolean | undefined;
    emailVerified?: boolean | undefined;
    reset2FA?: boolean | undefined;
    reason?: string | undefined;
  },
): Promise<{
  success: boolean;
  userId: number;
  status?: string | undefined;
  role?: string | undefined;
  emailVerified?: boolean | undefined;
  reset2FA?: boolean | undefined;
  sessionsRevoked: boolean;
  purgedPostCount: number;
}> => {
  const res = await typedApiRequest("patch", "/api/v1/admin/users/{id}", {
    params: { id: String(userId) },
    body: data,
  });
  notifyAdminOverviewUpdated();
  return res;
};

export const adjustAdminUserCredits = async (
  userId: number,
  amount: number,
  reason: string,
): Promise<{
  success: boolean;
  userId: number;
  delta: number;
  newBalance: number;
  reason: string;
}> => {
  return typedApiRequest("post", "/api/v1/admin/users/{id}/credits", {
    params: { id: String(userId) },
    body: { amount, reason },
  });
};

export const getAdminFederationDomains = async (): Promise<{ domains: AdminFederationDomain[]; count: number }> => {
  const data = await typedApiRequest("get", "/api/v1/admin/federation/domains");
  return {
    ...data,
    domains: data.domains.map((d) => ({
      ...d,
      tier: d.tier as AdminFederationDomain["tier"],
    })),
  };
};

export const setAdminFederationDomainTier = async (
  domain: string,
  tier: "allow" | "silence" | "suspend",
  reason?: string,
): Promise<{ success: boolean; domain: string; tier: string; reason?: string | undefined }> => {
  const data = await typedApiRequest("post", "/api/v1/admin/federation/domains", {
    body: { domain, tier, reason },
  });
  notifyAdminOverviewUpdated();
  return data;
};

export const deleteAdminFederationDomainTier = async (
  domain: string,
): Promise<{ success: boolean; domain: string }> => {
  const data = await typedApiRequest("delete", "/api/v1/admin/federation/domains/{domain}", {
    params: { domain },
  });
  notifyAdminOverviewUpdated();
  return data;
};

export const exportAdminFederationDomains = async (
  format: "csv" | "json" = "csv",
): Promise<{ format: "csv" | "json"; count: number; content: string }> => {
  return typedApiRequest("get", "/api/v1/admin/federation/domains/export", {
    query: { format },
  });
};

export const importAdminFederationDomains = async (payload: {
  content?: string | undefined;
  format?: "csv" | "json" | undefined;
  mode?: "merge" | "replace" | undefined;
  csv?: string | undefined;
  domains?:
    Array<{ domain: string; tier: "allow" | "silence" | "suspend"; reason?: string | null | undefined }> | undefined;
}): Promise<{
  success: boolean;
  importedCount: number;
  imported?: number | undefined;
  skipped?: number | undefined;
  mode: string;
}> => {
  const data = await typedApiRequest("post", "/api/v1/admin/federation/domains/import", {
    body: payload,
  });
  notifyAdminOverviewUpdated();
  return data;
};

export const testAdminFederationDomain = async (
  domain: string,
): Promise<{
  domain: string;
  validSyntax: boolean;
  currentTier: string;
  reason: string | null;
  federationMode: string;
  exportControlStatus: string;
  allowedByPolicy: boolean;
  nodeInfoUrl: string;
  actorInboxUrl: string;
  ready: boolean;
}> => {
  return typedApiRequest("post", "/api/v1/admin/federation/test-domain", {
    body: { domain },
  });
};

export interface IngressVerificationResult {
  domain: string;
  targetUrl: string;
  webfingerUrl: string;
  inboxUrl: string;
  reachable: boolean;
  latencyMs: number;
  tunnelDetected: boolean;
  cfRay: string | null;
  federationMode: string;
  details: string;
  verifiedAt: string;
}

export const verifyAdminFederationIngress = async (targetUrl?: string): Promise<IngressVerificationResult> => {
  return typedApiRequest("post", "/api/v1/admin/federation/verify-ingress", {
    body: { targetUrl },
  });
};

export const getAdminFederationQueue = async (
  status?: string,
  domain?: string,
  limit = 50,
): Promise<{
  stats: AdminFederationQueueStats;
  deliveries: AdminFederationDeliveryItem[];
  count: number;
}> => {
  return typedApiRequest("get", "/api/v1/admin/federation/queue", {
    query: { status, domain, limit },
  });
};

export const retryAdminFederationQueue = async (
  domain?: string,
): Promise<{ success: boolean; retriedCount: number }> => {
  const data = await typedApiRequest("post", "/api/v1/admin/federation/queue/retry", {
    body: domain ? { domain } : {},
  });
  notifyAdminOverviewUpdated();
  return data;
};

export const purgeAdminFederationQueue = async (
  status = "failed",
  domain?: string,
): Promise<{ success: boolean; deletedCount: number }> => {
  const data = await typedApiRequest("delete", "/api/v1/admin/federation/queue", {
    query: { status, domain },
  });
  notifyAdminOverviewUpdated();
  return data;
};

export const getAdminDmcaNotices = async (status?: string): Promise<{ notices: AdminDmcaNotice[]; count: number }> => {
  const data = await typedApiRequest("get", "/api/v1/admin/dmca/notices", {
    query: { status },
  });
  return data as unknown as { notices: AdminDmcaNotice[]; count: number };
};

export const resolveAdminDmcaNotice = async (
  id: number,
  actionTaken: string,
  options?: {
    status?: "resolved" | "rejected" | undefined;
    quarantineResource?: boolean | undefined;
  },
): Promise<{ success: boolean; noticeId: number; status?: string | undefined; actionTaken: string }> => {
  const payload = options ? { actionTaken, ...options } : { actionTaken };
  const data = await typedApiRequest("post", "/api/v1/admin/dmca/notices/{id}/resolve", {
    params: { id: String(id) },
    body: payload,
  });
  notifyAdminOverviewUpdated();
  return data;
};

export const fileAdminDmcaCounterNotice = async (
  id: number,
  counterNoticeText: string,
): Promise<{
  success: boolean;
  noticeId: number;
  restoreAfter: string;
  restoreEligibleAt?: string | undefined;
}> => {
  return typedApiRequest("post", "/api/v1/admin/dmca/notices/{id}/counter-notice", {
    params: { id: String(id) },
    body: { counterNoticeText },
  });
};

export const getAdminQuarantinedResources = async (
  status?: string,
): Promise<{
  items: AdminQuarantinedResource[];
  resources?: AdminQuarantinedResource[] | undefined;
  count: number;
}> => {
  return typedApiRequest("get", "/api/v1/admin/quarantine", {
    query: { status },
  });
};

export const restoreAdminQuarantinedResource = async (
  resourceType: string,
  resourceId: string,
): Promise<{ success: boolean; resourceType: string; resourceId: string }> => {
  return typedApiRequest("post", "/api/v1/admin/quarantine/restore", {
    body: { resourceType, resourceId },
  });
};

export const getAdminAuditLogs = async (
  limit = 50,
  offset = 0,
  action?: string,
  resourceType?: string,
): Promise<{
  logs: AdminAuditLog[];
  count: number;
  total?: number | undefined;
  totalCount?: number | undefined;
}> => {
  const query: TypedApiOptions<"/api/v1/admin/audit-logs", "get">["query"] = { limit, offset, action };
  if (resourceType !== undefined) {
    query.resourceType = resourceType;
  }
  const data = await typedApiRequest("get", "/api/v1/admin/audit-logs", { query });
  return data as unknown as {
    logs: AdminAuditLog[];
    count: number;
    total?: number | undefined;
    totalCount?: number | undefined;
  };
};

export const verifyAdminAuditLogsChain = async (): Promise<AdminAuditChainVerification> => {
  return typedApiRequest("get", "/api/v1/admin/audit-logs/verify");
};

export const redactExpiredAdminAuditLogs = async (
  retentionDays = 30,
): Promise<{
  success: boolean;
  retentionDays: number;
  redactedCount: number;
  redactedAuditIps?: number | undefined;
  chainValid: boolean;
}> => {
  return typedApiRequest("post", "/api/v1/admin/audit-logs/redact-expired", {
    body: { retentionDays },
  });
};

export const getAdminDbStatus = async (): Promise<AdminDbStatus> => {
  const data = await typedApiRequest("get", "/api/v1/admin/db/status");
  return {
    ...data,
    pending: Array.isArray(data.pending)
      ? data.pending.map((p) => ({
          name: p.name,
          id: typeof p.id === "number" ? p.id : Number.isFinite(Number(p.id)) ? Number(p.id) : undefined,
        }))
      : undefined,
  };
};

export const runAdminDbUpgrade = async (options?: {
  dryRun?: boolean | undefined;
  skipBackup?: boolean | undefined;
}): Promise<{
  success: boolean;
  appliedCount?: number | undefined;
  dryRun?: boolean | undefined;
  error?: string | undefined;
}> => {
  return typedApiRequest("post", "/api/v1/admin/db/upgrade", { body: options || {} });
};

export const verifyAdminDbIntegrity = async (): Promise<{
  valid?: boolean | undefined;
  foreignKeysOk?: boolean | undefined;
  integrityOk?: boolean | undefined;
  issues?: string[] | undefined;
}> => {
  return typedApiRequest("get", "/api/v1/admin/db/verify");
};

export const getAdminBackups = async (): Promise<{ backups: AdminBackupInfo[]; count: number }> => {
  return typedApiRequest("get", "/api/v1/admin/backups");
};

export const createAdminHotBackup = async (label?: string): Promise<{ success: boolean; backup: AdminBackupInfo }> => {
  return typedApiRequest("post", "/api/v1/admin/backup", { body: label ? { label } : {} });
};

export const deleteAdminBackup = async (fileName: string): Promise<{ success: boolean; fileName: string }> => {
  return typedApiRequest("delete", "/api/v1/admin/backups/{fileName}", { params: { fileName } });
};

export const pruneAdminBackups = async (
  keepCount = 7,
): Promise<{
  success: boolean;
  keepCount: number;
  keptCount?: number | undefined;
  deletedCount: number;
  deletedFiles: string[];
}> => {
  return typedApiRequest("post", "/api/v1/admin/backups/prune", { body: { keepCount } });
};

export const restoreAdminBackup = async (
  fileName: string,
): Promise<{
  success: boolean;
  restoredFrom: string;
  preRestoreBackup: string;
  preRestoreSnapshot?: { fileName: string } | undefined;
  tablesRestored: number;
  restoredTables?: number | undefined;
}> => {
  return typedApiRequest("post", "/api/v1/admin/backups/{fileName}/restore", { params: { fileName } });
};

export const getAdminBackupDownloadUrl = (fileName: string): string => {
  return `/api/v1/admin/backups/${encodeURIComponent(fileName)}/download`;
};

export const getAdminInstanceSettings = async (): Promise<{ settings: AdminInstanceSettings }> => {
  const data = await typedApiRequest("get", "/api/v1/admin/settings");
  return data as unknown as { settings: AdminInstanceSettings };
};

export const patchAdminInstanceSettings = async (
  patch: Partial<AdminInstanceSettings>,
): Promise<{ success: boolean; settings: AdminInstanceSettings }> => {
  const data = await typedApiRequest("patch", "/api/v1/admin/settings", { body: patch });
  return {
    success: data.success,
    settings: data.settings as unknown as AdminInstanceSettings,
  };
};

const getAdminInvites = async (): Promise<{ invites: AdminInstanceInvite[]; count: number }> => {
  return typedApiRequest("get", "/api/v1/admin/invites");
};

const createAdminInvite = async (payload: {
  code?: string | undefined;
  maxUses?: number | undefined;
  initialCredits?: number | undefined;
  assignedRole?: string | undefined;
  note?: string | undefined;
  expiresInDays?: number | undefined;
  recipientEmail?: string | undefined;
}): Promise<{ success: boolean; invite: AdminInstanceInvite; emailDispatched?: boolean | undefined }> => {
  const data = await typedApiRequest("post", "/api/v1/admin/invites", { body: payload });
  return data as unknown as { success: boolean; invite: AdminInstanceInvite; emailDispatched?: boolean | undefined };
};

const revokeAdminInvite = async (id: number): Promise<{ success: boolean; id: number }> => {
  return typedApiRequest("delete", "/api/v1/admin/invites/{id}", { params: { id: String(id) } });
};

export const getAdminInstanceInvites = getAdminInvites;
export const createAdminInstanceInvite = createAdminInvite;
export const revokeAdminInstanceInvite = revokeAdminInvite;

export const getAdminSystemHealth = async (): Promise<AdminSystemDiagnosticsResponse> => {
  const data = await typedApiRequest("get", "/api/v1/admin/system");
  return data as unknown as AdminSystemDiagnosticsResponse;
};

export interface AdminFeatureFlag {
  key: string;
  name: string;
  description: string;
  defaultValue: boolean;
  category: string;
  maturity: string;
  allowedRoles?: string[] | undefined;
  currentEnabled: boolean;
  rolloutPercentage: number;
  dbAllowedRoles: string[];
}

export const getAdminFeatureFlags = async (): Promise<{ flags: AdminFeatureFlag[] }> => {
  return typedApiRequest("get", "/api/v1/admin/flags");
};

export const patchAdminFeatureFlag = async (
  key: string,
  isEnabled: boolean,
  allowedRoles?: string,
  rolloutPercentage?: number,
): Promise<{ success: boolean; key: string; isEnabled: boolean }> => {
  return typedApiRequest("patch", "/api/v1/admin/flags/{key}", {
    params: { key },
    body: { isEnabled, allowedRoles, rolloutPercentage },
  });
};

export interface AnalyticsDashboardData {
  days: number;
  surface: "all" | "web" | "docs";
  totals: {
    totalViews: number;
    uniqueViews: number;
    siteUniqueViews?: number | undefined;
    avgDailyUniqueViews?: number | undefined;
    webViews: number;
    docsViews: number;
    totalPostViews: number;
    totalPackageDownloads: number;
  };
  trafficByClass?:
    | {
        human: number;
        bot: number;
        automated: number;
      }
    | undefined;
  ecosystem?:
    | {
        users: number;
        posts: number;
        packages: number;
        repositories: number;
        spaces: number;
      }
    | undefined;
  dailySeries: {
    day: string;
    views: number;
    uniqueViews: number;
    siteUniqueViews?: number | undefined;
    botViews?: number | undefined;
  }[];
  topPages: {
    path: string;
    surface: string;
    views: number;
    uniqueViews: number;
  }[];
  topReferrers?:
    | {
        referrerHost: string;
        views: number;
      }[]
    | undefined;
  clientErrors?:
    | {
        errorName: string;
        path: string;
        occurrences: number;
      }[]
    | undefined;
  commonsActivity?:
    | {
        metricKey: string;
        dimension: string;
        count: number;
      }[]
    | undefined;
  countryBreakdown: {
    countryCode: string;
    views: number;
  }[];
  regionBreakdown: {
    countryCode: string;
    region: string;
    views: number;
  }[];
  geoipConfigured?: boolean | undefined;
  methodology?:
    | {
        cookieless: boolean;
        rawIpPersisted: boolean;
        gpcDntPolicy: string;
        geoRegionMinCount: number;
        geoCountryMinCount: number;
        license: string;
      }
    | undefined;
}

export type AdminAnalyticsSummary = AnalyticsDashboardData;
export type PublicAnalyticsSummary = AnalyticsDashboardData;

export const getAdminAnalytics = async (
  days = 30,
  surface: "all" | "web" | "docs" = "all",
): Promise<AdminAnalyticsSummary> => {
  return typedApiRequest("get", "/api/v1/admin/analytics", { query: { days, surface } });
};

export const getPublicAnalytics = async (
  days = 30,
  surface: "all" | "web" | "docs" = "all",
): Promise<PublicAnalyticsSummary> => {
  return typedApiRequest("get", "/api/v1/public-db/analytics", { query: { days, surface } });
};

export const pruneAdminAnalytics = async (
  retainDays = 90,
): Promise<{
  success: boolean;
  retainDays: number;
  deletedDailyRows: number;
  deletedLocationRows: number;
}> => {
  return typedApiRequest("post", "/api/v1/admin/analytics/prune", { body: { retainDays } });
};

export const recordPageViewBeacon = (path: string, surface: "web" | "docs" = "web"): void => {
  if (isModelScriptOrgHost()) return;
  if (typeof window !== "undefined") {
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") return;
  }
  const cleanPath = (path || "/").split(/[?#]/)[0] || "/";
  const referrer = typeof document !== "undefined" && document.referrer ? document.referrer : undefined;
  const payload = JSON.stringify({ path: cleanPath, surface, ...(referrer ? { referrer } : {}) });

  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([payload], { type: "application/json" });
      navigator.sendBeacon("/api/v1/analytics/pageview", blob);
      return;
    }
  } catch {
    // Fall back to typedApiRequest below
  }

  typedApiRequest("post", "/api/v1/analytics/pageview", {
    body: { path: cleanPath, surface, ...(referrer ? { referrer } : {}) },
  }).catch(() => {});
};

export interface AdminUserForensics {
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
}

export const getAdminUserForensics = async (userId: number): Promise<AdminUserForensics> => {
  return typedApiRequest("get", "/api/v1/admin/users/{id}/forensics", {
    params: { id: String(userId) },
  });
};

export interface AdminInstanceBundle {
  formatVersion: number;
  exportedAt: string;
  snapshot: {
    fileName: string;
    sizeBytes: number;
    sha256: string;
  };
  settings: AdminInstanceSettings;
  federationDomains: AdminFederationDomain[];
  quarantinedResources: AdminQuarantinedResource[];
  featureFlags: AdminFeatureFlag[];
  packageCount: number;
  userCount: number;
  bundleSha256: string;
}

export const exportAdminInstanceBundle = async (): Promise<AdminInstanceBundle> => {
  const data = await typedApiRequest("get", "/api/v1/admin/bundle/export");
  return data as unknown as AdminInstanceBundle;
};

export const importAdminInstanceBundle = async (
  bundle: Record<string, unknown>,
): Promise<{
  success: boolean;
  settingsUpdated: boolean;
  importedDomains: number;
  importedFlags: number;
  importedQuarantines: number;
}> => {
  return typedApiRequest("post", "/api/v1/admin/bundle/import", {
    body: bundle as TypedApiOptions<"/api/v1/admin/bundle/import", "post">["body"],
  });
};

export const broadcastAdminActivityPubMove = async (payload: {
  sourceActorUri: string;
  targetActorUri: string;
  alsoKnownAs?: string[];
}): Promise<{
  success: boolean;
  activityId: string;
  actor: string;
  target: string;
  queuedDeliveries: number;
}> => {
  return typedApiRequest("post", "/api/v1/admin/federation/move", { body: payload });
};

export interface PublicInstanceBannerResponse {
  instanceName: string;
  instanceBadge?: string;
  instanceTagline?: string;
  instanceDescription?: string;
  contactEmail?: string;
  brandLogoUrl?: string;
  brandLogoDarkUrl?: string;
  brandFaviconUrl?: string;
  brandAccentColor?: string;
  docsBaseUrl?: string;
  showPoweredBy?: boolean;
  maintenanceMode: boolean;
  maintenanceLevel?: "off" | "scheduled" | "read_only" | "lockdown";
  maintenanceEta?: string;
  maintenanceStartedAt?: string;
  announcementBanner: string;
  announcementLevel: "info" | "warning" | "critical";
  registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
  federationMode?: "open" | "allowlist" | "disabled";
  waitlistEnabled?: boolean;
  userInvitesEnabled?: boolean;
  academicFastTrackEnabled?: boolean;
  academicDomainPatterns?: string[];
  onboardingWizardEnabled?: boolean;
  customTermsMarkdown?: string;
  customPrivacyMarkdown?: string;
  customCookiesMarkdown?: string;
  legalPolicyMode?: "append" | "override";
  legalJurisdiction?: string;
  legalEffectiveDate?: string;
  ingressMode?: "direct" | "cloudflare";
  cloudflareTunnelConfigured?: boolean;
  authorizedFetchEnabled?: boolean;
  federatedTimelinePublic?: boolean;
  domainBlocksPublic?: boolean;
  remoteContentRetentionDays?: number;
  remoteMediaCacheRetentionDays?: number;
  autoFilterAction?: "cw" | "silence" | "quarantine";
  autoQuarantineReportThreshold?: number;
  rules?: AdminInstanceRule[];
  needsSetup?: boolean;
  setupCompleted?: boolean;
  buildVersion?: string | undefined;
  subsystems?: {
    coreApi: "operational" | "read_only" | "maintenance";
    packageRegistry: "operational" | "read_only" | "maintenance";
    cloudSolvers: "operational" | "paused";
    federationQueue: "operational" | "paused" | "disabled";
    wasmSandbox: "operational";
  };
}

let inFlightBannerPromise: Promise<PublicInstanceBannerResponse> | null = null;

export const getPublicInstanceBanner = async (): Promise<PublicInstanceBannerResponse> => {
  if (!inFlightBannerPromise) {
    inFlightBannerPromise = typedApiRequest("get", "/api/v1/instance/banner")
      .then((data) => data as unknown as PublicInstanceBannerResponse)
      .finally(() => {
        inFlightBannerPromise = null;
      });
  }
  return inFlightBannerPromise;
};

export interface PublicDomainBlockItem {
  domain: string;
  severity: "silence" | "suspend";
  comment: string | null;
}

export const getPublicDomainBlocks = async (): Promise<{ domainBlocks: PublicDomainBlockItem[] }> => {
  return typedApiRequest("get", "/api/v1/instance/domain-blocks");
};

export interface SetupTierPreset {
  id: "local" | "federated" | "enterprise" | "flagship";
  label: string;
  description: string;
  registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
  federationMode: "open" | "allowlist" | "disabled";
  autoQuarantineReportThreshold: number;
  backupRetentionCount: number;
  defaultInstanceName?: string | undefined;
  defaultInstanceBadge?: string | undefined;
  defaultDocsBaseUrl?: string | undefined;
  defaultShowPoweredBy?: boolean | undefined;
  waitlistEnabled?: boolean | undefined;
  userInvitesEnabled?: boolean | undefined;
  onboardingWizardEnabled?: boolean | undefined;
  academicFastTrackEnabled?: boolean | undefined;
}

interface WaitlistApplyPayload {
  email: string;
  fullName?: string;
  organization?: string;
  discipline?: string;
  portfolioUrl?: string;
  statement?: string;
}

export const applyToWaitlist = async (payload: WaitlistApplyPayload) => {
  const data = await typedApiRequest("post", "/api/v1/waitlist/apply", { body: payload });
  return data as { success: boolean; message: string; submission: { id: number; email: string; status: string } };
};

export interface AdminWaitlistEntry {
  id: number;
  email: string;
  name: string;
  organization?: string | null | undefined;
  engineeringDiscipline?: string | null | undefined;
  intendedUse?: string | null | undefined;
  portfolioUrl?: string | null | undefined;
  appliedAt: string;
  status: "pending" | "approved" | "rejected";
  isAcademic?: boolean | undefined;
  rejectionReason?: string | null | undefined;
  inviteCode?: string | null | undefined;
}

interface WaitlistSubmissionItem {
  id: number;
  email: string;
  full_name: string | null;
  organization: string | null;
  discipline: string | null;
  portfolio_url: string | null;
  statement: string | null;
  status: "pending" | "approved" | "rejected";
  invite_code?: string | null;
  approved_by?: number | null;
  academic_fast_track?: number | boolean | null;
  rejection_reason?: string | null;
  created_at: string;
  reviewed_at?: string | null;
  name?: string | null;
  engineeringDiscipline?: string | null;
  intendedUse?: string | null;
  portfolioUrl?: string | null;
  appliedAt?: string;
  isAcademic?: boolean;
  rejectionReason?: string | null;
}

export const getAdminWaitlist = async (params?: { status?: string; limit?: number; offset?: number }) => {
  const data = await typedApiRequest("get", "/api/v1/admin/waitlist", params ? { query: params } : undefined);
  return data as unknown as {
    submissions?: WaitlistSubmissionItem[];
    waitlist?: (WaitlistSubmissionItem | AdminWaitlistEntry)[];
    count: number;
  };
};

export const approveWaitlistSubmission = async (id: number) => {
  const data = await typedApiRequest("post", "/api/v1/admin/waitlist/{id}/approve", {
    params: { id: String(id) },
  });
  return data as unknown as { success: boolean; submission: WaitlistSubmissionItem; inviteCode: string };
};

export const rejectWaitlistSubmission = async (id: number, reason?: string) => {
  const data = await typedApiRequest("post", "/api/v1/admin/waitlist/{id}/reject", {
    params: { id: String(id) },
    body: reason ? { reason } : {},
  });
  return data as { success: boolean; id: number };
};

interface UserOnboardingStatus {
  completed: boolean;
  persona: string | null;
  invitesRemaining: number;
  completedAt?: string | null;
}

export const getUserOnboardingStatus = async () => {
  return typedApiRequest("get", "/api/v1/users/me/onboarding") as Promise<UserOnboardingStatus>;
};

export const completeUserOnboarding = async (persona: string) => {
  return typedApiRequest("post", "/api/v1/users/me/onboarding/complete", {
    body: { persona },
  }) as Promise<{ success: boolean; status: UserOnboardingStatus }>;
};

export const getUserInvites = async () => {
  const data = await typedApiRequest("get", "/api/v1/users/me/invites");
  return {
    ...data,
    invites: data.invites.map((inv) => ({
      ...inv,
      uses_count: inv.uses_count ?? inv.usesCount ?? inv.used_count ?? 0,
    })),
    referrals: data.referrals.map((ref) => ({
      ...ref,
      referee_username: ref.referee_username ?? "",
      created_at: ref.created_at ?? "",
    })),
  };
};

export const generateUserInvite = async (note?: string, initialCredits?: number) => {
  return typedApiRequest("post", "/api/v1/users/me/invites/generate", {
    body: { note, initialCredits },
  }) as Promise<{ success: boolean; invite: { id: number; code: string }; invitesRemaining: number }>;
};

export interface InstanceSetupStatus {
  needsSetup: boolean;
  hasAdmin: boolean;
  setupCompleted: boolean;
  reopened?: boolean | undefined;
  userCount: number;
  edition: "ce" | "ee" | "fe";
  airgapEnforced: boolean;
  settings: AdminInstanceSettings;
  preflight?: AdminPreflightResult | undefined;
  presets: Record<"local" | "federated" | "enterprise" | "flagship", SetupTierPreset>;
}

export const getInstanceSetupStatus = async (): Promise<InstanceSetupStatus> => {
  const data = await typedApiRequest("get", "/api/v1/setup/status");
  return data as unknown as InstanceSetupStatus;
};

export const resetInstanceSetupWizard = async (): Promise<InstanceSetupStatus & { success: boolean }> => {
  const data = (await typedApiRequest("post", "/api/v1/setup/reset")) as unknown as InstanceSetupStatus & {
    success: boolean;
  };
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent("modelscript:setup-reset", { detail: data }));
  }
  return data;
};

interface SetupCompletePayload {
  profileTier?: "local" | "federated" | "enterprise" | "flagship";
  admin?: {
    username: string;
    email: string;
    password: string;
    displayName?: string | undefined;
  };
  settings?: Partial<AdminInstanceSettings>;
  ingressMode?: "direct" | "cloudflare" | undefined;
  tunnelToken?: string | undefined;
  cloudflareTunnelConfigured?: boolean | undefined;
  initialInvitesCount?: number;
  initialInviteMaxUses?: number;
  initialInviteCredits?: number;
  initialInviteRole?: "user" | "moderator" | "auditor";
  createInitialBackup?: boolean;
  migrationBundle?: Record<string, unknown> | null;
}

export const completeInstanceSetup = async (
  payload: SetupCompletePayload,
): Promise<{
  success: boolean;
  setupCompleted: boolean;
  token: string;
  user: {
    id: number;
    username: string;
    email: string;
    display_name: string | null;
    account_type: string;
    status: string;
    credit_balance: number;
  };
  settings: AdminInstanceSettings;
  invites: AdminInstanceInvite[];
  backupSnapshot: {
    fileName: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  } | null;
  importedBundle: {
    success: boolean;
    settingsUpdated: boolean;
    importedDomains: number;
    importedFlags: number;
    importedQuarantines: number;
  } | null;
}> => {
  const data = await typedApiRequest("post", "/api/v1/setup/complete", {
    body: payload as TypedApiOptions<"/api/v1/setup/complete", "post">["body"],
  });
  return data as unknown as {
    success: boolean;
    setupCompleted: boolean;
    token: string;
    user: {
      id: number;
      username: string;
      email: string;
      display_name: string | null;
      account_type: string;
      status: string;
      credit_balance: number;
    };
    settings: AdminInstanceSettings;
    invites: AdminInstanceInvite[];
    backupSnapshot: {
      fileName: string;
      sizeBytes: number;
      sha256: string;
      createdAt: string;
    } | null;
    importedBundle: {
      success: boolean;
      settingsUpdated: boolean;
      importedDomains: number;
      importedFlags: number;
      importedQuarantines: number;
    } | null;
  };
};

export const uploadAdminBackup = async (payload: {
  fileBase64: string;
  label?: string | undefined;
  restoreImmediately?: boolean | undefined;
}): Promise<{
  success: boolean;
  backup: {
    fileName: string;
    sizeBytes: number;
    sha256: string;
    createdAt: string;
  };
  restoreResult?: {
    restoredFrom: string;
    preRestoreBackup: string;
    tablesRestored: number;
  } | null;
  restored?: {
    restoredFrom: string;
    preRestoreBackup: string;
    tablesRestored: number;
  } | null;
}> => {
  const data = await typedApiRequest("post", "/api/v1/admin/backups/upload", { body: payload });
  return data as unknown as {
    success: boolean;
    backup: {
      fileName: string;
      sizeBytes: number;
      sha256: string;
      createdAt: string;
    };
    restoreResult?: {
      restoredFrom: string;
      preRestoreBackup: string;
      tablesRestored: number;
    } | null;
    restored?: {
      restoredFrom: string;
      preRestoreBackup: string;
      tablesRestored: number;
    } | null;
  };
};

export const exportInstanceEnvConfig = async (): Promise<{
  envSnippet: string;
  dockerComposeSnippet: string;
  settings: AdminInstanceSettings;
}> => {
  const data = await typedApiRequest("get", "/api/v1/admin/settings/export-env");
  return data as unknown as {
    envSnippet: string;
    dockerComposeSnippet: string;
    settings: AdminInstanceSettings;
  };
};

export const verifyAdminSudo = async (
  password: string,
): Promise<{
  success: boolean;
  verifiedAt: string;
  expiresAt: string;
  sudoToken: string;
  mfaVerified?: boolean | undefined;
}> => {
  const payload: { password?: string } = {};
  if (password) payload.password = password;
  const data = await typedApiRequest("post", "/api/v1/admin/sudo/verify", { body: payload });
  return data as unknown as {
    success: boolean;
    verifiedAt: string;
    expiresAt: string;
    sudoToken: string;
    mfaVerified?: boolean | undefined;
  };
};

export const sendAdminTestEmail = async (
  recipientEmail?: string,
  templateId?: string,
): Promise<{
  success: boolean;
  recipient: string;
  driver: string;
  templateId?: string | undefined;
  sentAt: string;
}> => {
  const payload: { recipientEmail?: string; templateId?: string } = {};
  if (recipientEmail) payload.recipientEmail = recipientEmail;
  if (templateId) payload.templateId = templateId;
  return typedApiRequest("post", "/api/v1/admin/system/test-email", { body: payload });
};

export type AdminEmailTemplateId =
  "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";

export interface AdminEmailTemplateDefinition {
  id: AdminEmailTemplateId;
  name: string;
  description: string;
  availableVariables: string[];
  subject: string;
  heading: string;
  body: string;
  ctaLabel: string;
  enabled: boolean;
}

interface AdminEmailTemplateOverride {
  subject?: string | undefined;
  heading?: string | undefined;
  body?: string | undefined;
  ctaLabel?: string | undefined;
  enabled?: boolean | undefined;
}

interface AdminEmailThemeConfig {
  headerBgColor: string;
  accentColor: string;
  logoUrl: string;
  footerText: string;
}

export interface AdminEmailConfig {
  driver: "auto" | "console" | "smtp" | "sendgrid" | "resend";
  activeDriver: "console" | "smtp" | "sendgrid" | "resend";
  configuredForLiveDelivery: boolean;
  airgapEnforced: boolean;
  fromName: string;
  fromEmail: string;
  replyTo: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPassConfigured: boolean;
  smtpPassMasked: string;
  smtpTlsMode: "starttls" | "implicit" | "none";
  smtpTlsRejectUnauthorized: boolean;
  smtpCaCertPath: string;
  sendgridApiKeyConfigured: boolean;
  sendgridApiKeyMasked: string;
  resendApiKeyConfigured: boolean;
  resendApiKeyMasked: string;
  theme: AdminEmailThemeConfig;
  templates: Record<AdminEmailTemplateId, AdminEmailTemplateDefinition>;
  defaultTemplates: Record<AdminEmailTemplateId, AdminEmailTemplateDefinition>;
  templateOverrides: Partial<Record<AdminEmailTemplateId, AdminEmailTemplateOverride>>;
  lockedByEnv: string[];
}

export interface AdminEmailOutboxItem {
  id: string;
  to: string;
  from?: string | undefined;
  replyTo?: string | undefined;
  subject: string;
  text: string;
  html?: string | undefined;
  templateId?: AdminEmailTemplateId | "custom" | "test" | undefined;
  timestamp: string;
  status: "sent" | "failed";
  driver: "console" | "smtp" | "sendgrid" | "resend";
  latencyMs: number;
  error?: string | undefined;
}

interface AdminEmailConnectionStep {
  step: "dns" | "tcp" | "ehlo" | "starttls" | "auth" | "provider_api" | "airgap";
  label: string;
  status: "ok" | "warning" | "error" | "skipped";
  latencyMs: number;
  detail: string;
}

export interface AdminEmailConnectionDiagnostic {
  success: boolean;
  driver: "console" | "smtp" | "sendgrid" | "resend";
  host?: string | undefined;
  port?: number | undefined;
  tlsMode?: "starttls" | "implicit" | "none" | undefined;
  totalLatencyMs: number;
  steps: AdminEmailConnectionStep[];
  testedAt: string;
}

export const getAdminEmailConfig = async (): Promise<{
  config: AdminEmailConfig;
  outbox: AdminEmailOutboxItem[];
  outboxCount: number;
}> => {
  const data = await typedApiRequest("get", "/api/v1/admin/email/config");
  return data as unknown as {
    config: AdminEmailConfig;
    outbox: AdminEmailOutboxItem[];
    outboxCount: number;
  };
};

export const updateAdminEmailConfig = async (
  patch: Record<string, unknown>,
  sudoToken?: string,
): Promise<{
  success: boolean;
  config: AdminEmailConfig;
}> => {
  const headers = sudoToken ? { "x-admin-sudo-token": sudoToken } : undefined;
  const data = await typedApiRequest("put", "/api/v1/admin/email/config", {
    body: patch,
    ...(headers ? { headers } : {}),
  });
  return data as unknown as {
    success: boolean;
    config: AdminEmailConfig;
  };
};

export const testAdminEmailConnection = async (
  overrideConfig?: Record<string, unknown>,
): Promise<AdminEmailConnectionDiagnostic> => {
  return typedApiRequest("post", "/api/v1/admin/email/test-connection", {
    body: overrideConfig || {},
  });
};

export const previewAdminEmailTemplate = async (payload: {
  templateId: AdminEmailTemplateId;
  templateOverride?: AdminEmailTemplateOverride | undefined;
  themeOverride?: Partial<AdminEmailThemeConfig> | undefined;
  variables?: Record<string, string> | undefined;
}): Promise<{
  templateId: AdminEmailTemplateId;
  subject: string;
  text: string;
  html: string;
  sampleVariables: Record<string, string>;
}> => {
  return typedApiRequest("post", "/api/v1/admin/email/preview", { body: payload });
};

export const retryAdminEmailOutboxItem = async (
  id: string,
): Promise<{
  success: boolean;
  originalId: string;
  messageId?: string | undefined;
  outbox: AdminEmailOutboxItem[];
}> => {
  return typedApiRequest("post", "/api/v1/admin/email/outbox/{id}/retry", {
    params: { id },
  });
};

export const dispatchAdminEmailDigests = async (
  frequency?: "daily" | "weekly",
): Promise<{
  success: boolean;
  dispatchedUsers: number;
  totalItemsCompiled: number;
  results: { userId: number; username: string; email: string; frequency: "daily" | "weekly"; itemCount: number }[];
}> => {
  return typedApiRequest("post", "/api/v1/admin/email/dispatch-digests", {
    body: frequency ? { frequency } : {},
  });
};

export const downloadAdminSupportBundle = async (): Promise<Record<string, unknown>> => {
  return typedApiRequest("get", "/api/v1/admin/system/support-bundle");
};

export const fetchAdminPrometheusMetrics = async (): Promise<string> => {
  const { data } = await api.get<string>("/admin/metrics", { responseType: "text" });
  return typeof data === "string" ? data : JSON.stringify(data);
};

export const circuitBreakAdminFederationDomain = async (payload: {
  domain: string;
  tier?: "silence" | "suspend" | undefined;
  reason?: string | undefined;
}): Promise<{
  success: boolean;
  domain: string;
  tier: "silence" | "suspend";
  purgedDeliveries: number;
}> => {
  const data = await typedApiRequest("post", "/api/v1/admin/federation/circuit-break", { body: payload });
  notifyAdminOverviewUpdated();
  return data;
};

export interface AdminInstanceRule {
  id: number;
  text: string;
  hint: string | null;
  priority?: number | undefined;
  position?: number | undefined;
  created_at: string;
  updated_at: string;
}

export const getAdminInstanceRules = async (): Promise<{ rules: AdminInstanceRule[] }> => {
  return typedApiRequest("get", "/api/v1/admin/rules");
};

export const createAdminInstanceRule = async (payload: {
  text: string;
  hint?: string | null | undefined;
  position?: number | undefined;
  priority?: number | undefined;
}): Promise<{ rule: AdminInstanceRule }> => {
  return typedApiRequest("post", "/api/v1/admin/rules", { body: payload });
};

export const updateAdminInstanceRule = async (
  id: number,
  payload: {
    text?: string | undefined;
    hint?: string | null | undefined;
    position?: number | undefined;
    priority?: number | undefined;
  },
): Promise<{ rule: AdminInstanceRule }> => {
  return typedApiRequest("put", "/api/v1/admin/rules/{id}", {
    params: { id: String(id) },
    body: payload,
  });
};

export const deleteAdminInstanceRule = async (id: number): Promise<{ success: boolean }> => {
  return typedApiRequest("delete", "/api/v1/admin/rules/{id}", {
    params: { id: String(id) },
  });
};
