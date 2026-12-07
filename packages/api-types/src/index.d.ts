// SPDX-License-Identifier: AGPL-3.0-or-later
// AUTO-GENERATED FILE — DO NOT EDIT MANUALLY.
// Regenerate via: pnpm run generate:api-types

export interface ApiSchemas {
  ApiError: {
    error: string;
    code?: string | undefined;
    details?: unknown[] | Record<string, unknown> | undefined;
  };
  AuthResponse: {
    token: string;
    requires2FA?: boolean | undefined;
    challengeToken?: string | undefined;
    user?:
      | {
          id?: number | string | undefined;
          username?: string | undefined;
          email?: string | undefined;
          displayName?: string | undefined;
          role?: string | undefined;
        }
      | undefined;
  };
  CreatePostRequest: {
    content?: string | undefined;
    artifact_view_id?: string | undefined;
    artifactId?: string | undefined;
    reply_to_id?: string | undefined;
    quote_post_id?: string | undefined;
    repost_of_id?: string | undefined;
    visibility?: "public" | "unlisted" | "followers" | "direct" | undefined;
    reply_visibility?: string | undefined;
    content_warning?: string | undefined;
    metadata?: Record<string, unknown> | undefined;
    poll?: Record<string, unknown> | undefined;
    notebook?: Record<string, unknown> | undefined;
    cells?: unknown[] | undefined;
  };
  CreateSpaceRequest: {
    slug: string;
    name: string;
    tagline?: string | undefined;
    description?: string | undefined;
    ownerType?: "user" | "organization" | undefined;
    organizationId?: number | undefined;
    organizationSlug?: string | undefined;
    domainPreset?: string | undefined;
    visibility?: "public" | "private" | "unlisted" | undefined;
    defaultBranch?: string | undefined;
  };
  JobStatusResponse: {
    jobId: string;
    status: "queued" | "running" | "completed" | "failed" | "cancelled";
    progress?: number | undefined;
    createdAt?: string | undefined;
    startedAt?: string | undefined;
    completedAt?: string | undefined;
    error?: string | undefined;
    resultUrl?: string | undefined;
  };
  LoginRequest: {
    email: string;
    password: string;
  };
  OAuthExchangeRequest: {
    code: string;
  };
  PaginationParams: {
    limit?: number | undefined;
    offset?: number | undefined;
    cursor?: string | undefined;
  };
  SimulateRequest: {
    modelName: string;
    modelSource?: string | undefined;
    libraryName?: string | undefined;
    libraryVersion?: string | undefined;
    dependencies?:
      | Array<{
          name: string;
          version: string;
        }>
      | undefined;
    profile?: string | undefined;
  };
  TopupRequest: {
    amount: number;
    paymentIntentId?: string | undefined;
  };
  WalletResponse: {
    userId: number | string;
    creditBalance: number;
    totalSpent?: number | undefined;
    totalJobs?: number | undefined;
    totalCpuSeconds?: number | undefined;
    totalGpuSeconds?: number | undefined;
    wallet?: Record<string, unknown> | undefined;
  };
}

export interface ApiPaths {
  "/-/ping": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/-/user/org.couchdb.user\\:{username}": {
    put: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/-/v1/search": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/-/whoami": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/.well-known/jwks.json": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/.well-known/nodeinfo": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/.well-known/security.txt": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/.well-known/webfinger": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/actor": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/actor/inbox": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/actor/outbox": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/github/{subpath}": {
    options: {
      params: {
        subpath: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/languages/user": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/languages/user/events": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/languages/user/{id}/parser.wasm": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/analytics": {
    get: {
      query: {
        days?: string | undefined;
        surface?: "all" | "web" | "docs" | undefined;
      };
      responses: {
        200: {
          totalViews: number;
          uniqueVisitors: number;
          siteUniqueVisitors?: number | undefined;
          avgDailyUniqueVisitors?: number | undefined;
          webViews: number;
          docsViews: number;
          postViewsTotal: number;
          packageDownloadsTotal: number;
          trafficByClass?:
            | {
                human: number;
                bot: number;
                automated: number;
              }
            | undefined;
          daily: Array<{
            date: string;
            views: number;
            uniqueVisitors: number;
            siteUniqueVisitors?: number | undefined;
            botViews?: number | undefined;
            webViews: number;
            docsViews: number;
          }>;
          topReferrers?:
            | Array<{
                referrerHost: string;
                views: number;
              }>
            | undefined;
          clientErrors?:
            | Array<{
                errorName: string;
                path: string;
                occurrences: number;
              }>
            | undefined;
          commonsActivity?:
            | Array<{
                metricKey: string;
                dimension: string;
                count: number;
              }>
            | undefined;
          locationStats: Array<{
            country: string;
            views: number;
          }>;
          regionStats: Array<{
            country: string;
            region: string;
            views: number;
          }>;
          days: number;
          surface: "all" | "web" | "docs";
          geoipConfigured: boolean;
          geolocation: {
            dbLoaded: boolean;
            fallbackActive: boolean;
          };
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
          dailySeries: Array<{
            day: string;
            views: number;
            uniqueViews: number;
            siteUniqueViews?: number | undefined;
            botViews?: number | undefined;
          }>;
          topPages: Array<{
            surface: "web" | "docs";
            path: string;
            views: number;
            uniqueVisitors: number;
            uniqueViews: number;
          }>;
          countryBreakdown: Array<{
            countryCode: string;
            views: number;
          }>;
          regionBreakdown: Array<{
            countryCode: string;
            region: string;
            views: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/analytics/prune": {
    post: {
      query: {
        retainDays?: string | undefined;
      };
      body: {
        retainDays?: number | undefined;
      };
      responses: {
        200: {
          success: boolean;
          retainDays: number;
          deletedDailyRows: number;
          deletedLocationRows: number;
          cutoffDate: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/audit-logs": {
    get: {
      query: {
        action?: string | undefined;
        resourceType?: string | undefined;
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          logs: Array<{
            id: number;
            actor_id: number | null;
            action: string;
            resource_type: string;
            resource_id: string | null;
            ip_address: string | null;
            details: string | null;
            prev_hash?: string | null | undefined;
            entry_hash?: string | null | undefined;
            created_at: string;
            actor_username?: string | null | undefined;
          }>;
          count: number;
          total: number;
          limit: number;
          offset: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/audit-logs/redact-expired": {
    post: {
      query: {
        retentionDays?: string | undefined;
      };
      body: {
        retentionDays?: number | undefined;
      };
      responses: {
        200: {
          success: boolean;
          retentionDays: number;
          deletedCount: number;
          redactedCount: number;
          redactedAuditIps: number;
          chainValid: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/audit-logs/verify": {
    get: {
      responses: {
        200: {
          valid: boolean;
          totalEntries: number;
          verifiedEntries: number;
          headHash: string | null;
          brokenAtId?: number | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/backup": {
    post: {
      body: {
        label?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          backup: {
            fileName: string;
            backupPath: string;
            sizeBytes: number;
            createdAt: string;
            sha256: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/backups": {
    get: {
      responses: {
        200: {
          backups: Array<{
            fileName: string;
            backupPath: string;
            sizeBytes: number;
            createdAt: string;
            sha256: string;
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        label?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          backup: {
            fileName: string;
            backupPath: string;
            sizeBytes: number;
            createdAt: string;
            sha256: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/backups/prune": {
    post: {
      query: {
        keepCount?: string | undefined;
      };
      body: {
        keepCount?: number | undefined;
        keepLatest?: number | undefined;
      };
      responses: {
        200: {
          success: boolean;
          keepCount: number;
          deletedCount: number;
          deletedFiles: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/backups/upload": {
    post: {
      body: {
        fileBase64: string;
        label?: string | undefined;
        restoreImmediately?: boolean | undefined;
      };
      responses: {
        201: {
          success: boolean;
          backup: {
            fileName: string;
            backupPath: string;
            sizeBytes: number;
            createdAt: string;
            sha256: string;
          };
          restored: boolean;
          restoreResult?:
            | {
                restoredFrom: string;
                preRestoreBackup: string;
                tablesRestored: number;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/backups/{fileName}": {
    delete: {
      params: {
        fileName: string;
      };
      responses: {
        200: {
          success: boolean;
          fileName: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/backups/{fileName}/download": {
    get: {
      params: {
        fileName: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/backups/{fileName}/restore": {
    post: {
      params: {
        fileName: string;
      };
      responses: {
        200: {
          success: boolean;
          restoredFrom: string;
          preRestoreBackup: string;
          tablesRestored: number;
          restoredTables: number;
          preRestoreSnapshot: {
            fileName: string;
            filePath: string;
            sizeBytes: number;
            createdAt: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/bundle/export": {
    get: {
      responses: {
        200: {
          formatVersion: number;
          exportedAt: string;
          snapshot: {
            fileName: string;
            sizeBytes: number;
            sha256: string;
          };
          settings: Record<string, unknown>;
          federationDomains: Array<Record<string, unknown>>;
          quarantinedResources: Array<Record<string, unknown>>;
          featureFlags: Array<Record<string, unknown>>;
          packageCount: number;
          userCount: number;
          bundleSha256: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: {
          formatVersion: number;
          exportedAt: string;
          snapshot: {
            fileName: string;
            sizeBytes: number;
            sha256: string;
          };
          settings: Record<string, unknown>;
          federationDomains: Array<Record<string, unknown>>;
          quarantinedResources: Array<Record<string, unknown>>;
          featureFlags: Array<Record<string, unknown>>;
          packageCount: number;
          userCount: number;
          bundleSha256: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/bundle/import": {
    post: {
      body: {
        settings?: Record<string, unknown> | undefined;
        federationDomains?:
          | Array<{
              domain: string;
              tier?: "allow" | "silence" | "suspend" | undefined;
              reason?: string | null | undefined;
            }>
          | undefined;
        featureFlags?:
          | Array<{
              flag_key: string;
              is_enabled: boolean;
              allowed_roles?: string | undefined;
              rollout_percentage?: number | undefined;
            }>
          | undefined;
        quarantinedResources?:
          | Array<{
              resource_type: string;
              resource_id: string;
              reason: string;
            }>
          | undefined;
      };
      responses: {
        200: {
          success: boolean;
          settingsUpdated: boolean;
          importedDomains: number;
          importedFlags: number;
          importedQuarantines: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/db/rollback": {
    post: {
      body: {
        skipBackup?: boolean | undefined;
      };
      responses: {
        200: {
          success: boolean;
          rolledBack: string | null;
          backupPath: string | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/db/status": {
    get: {
      responses: {
        200: {
          applied: Array<{
            id: number;
            name: string;
            checksum: string;
            applied_at: string;
            execution_ms: number;
            checksumMatch?: boolean | undefined;
          }>;
          pending: Array<{
            id: string;
            name: string;
          }>;
          currentVersion: string | null;
          targetVersion: string | null;
          pendingCount: number;
          checksumMatch: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/db/upgrade": {
    post: {
      body: {
        dryRun?: boolean | undefined;
        skipBackup?: boolean | undefined;
      };
      responses: {
        200: {
          success: boolean;
          appliedCount: number;
          backupPath: string | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/db/verify": {
    get: {
      responses: {
        200: {
          foreignKeysOk: boolean;
          integrityOk: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/dmca/notices": {
    get: {
      query: {
        status?: string | undefined;
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          notices: Array<{
            id: number;
            claimant_name: string;
            claimant_email: string;
            copyright_owner: string;
            work_description: string;
            infringing_url: string;
            resource_type: string;
            resource_id: string | null;
            status: string;
            action_taken: string | null;
            created_at: string;
            resolved_at: string | null;
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        claimantName: string;
        claimantEmail: string;
        copyrightOwner: string;
        workDescription: string;
        infringingUrl: string;
        resourceType?: string | undefined;
        resourceId?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          noticeId: number;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/dmca/notices/{id}/counter-notice": {
    post: {
      params: {
        id: string;
      };
      body: {
        counterNoticeText: string;
      };
      responses: {
        200: {
          success: boolean;
          noticeId: number;
          restoreAfter: string;
          restoreEligibleAt: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/dmca/notices/{id}/resolve": {
    post: {
      params: {
        id: string;
      };
      body: {
        actionTaken: string;
        status?: "resolved" | "rejected" | undefined;
        quarantineResource?: boolean | undefined;
        resourceType?: string | undefined;
        resourceId?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          noticeId: number;
          status: "resolved" | "rejected";
          actionTaken: string;
          quarantinedRecord: {
            id: number;
            resourceType: string;
            resourceId: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/ee/posture": {
    get: {
      responses: {
        200: {
          edition: string;
          airgapEnforced: boolean;
          ceiiHeadersActive: boolean;
          exportControlActive: boolean;
          activeSeats: number;
          repositoriesCount: number;
          quarantinedCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email-blocks": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          emailBlocks: Array<{
            id: number;
            canonical_email_hash: string;
            email_hint: string;
            reason: string;
            created_by?: number | null | undefined;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        email: string;
        reason?: string | null | undefined;
      };
      responses: {
        201: {
          emailBlock: {
            id: number;
            canonical_email_hash: string;
            email_hint: string;
            reason: string;
            created_by?: number | null | undefined;
            created_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email-blocks/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email/config": {
    get: {
      responses: {
        200: {
          config: {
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
            theme: {
              headerBgColor?: string | undefined;
              accentColor?: string | undefined;
              logoUrl?: string | undefined;
              footerText?: string | undefined;
            };
            templates: {
              verification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              password_reset: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              invite: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              security_alert: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              social_notification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              digest: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
            };
            defaultTemplates: {
              verification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              password_reset: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              invite: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              security_alert: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              social_notification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              digest: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
            };
            templateOverrides: {
              verification?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              password_reset?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              invite?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              security_alert?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              social_notification?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              digest?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
            };
            lockedByEnv: Array<string>;
          };
          outbox: Array<{
            id: string;
            to: string;
            subject: string;
            text: string;
            html?: string | undefined;
            from?: string | undefined;
            replyTo?: string | undefined;
            templateId?:
              | "verification"
              | "password_reset"
              | "invite"
              | "security_alert"
              | "social_notification"
              | "digest"
              | "custom"
              | "test"
              | undefined;
            timestamp: string;
            status: "sent" | "failed";
            driver: "console" | "smtp" | "sendgrid" | "resend";
            latencyMs: number;
            error?: string | undefined;
          }>;
          outboxCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      body: Record<string, unknown>;
      responses: {
        200: {
          success: boolean;
          config: {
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
            theme: {
              headerBgColor?: string | undefined;
              accentColor?: string | undefined;
              logoUrl?: string | undefined;
              footerText?: string | undefined;
            };
            templates: {
              verification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              password_reset: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              invite: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              security_alert: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              social_notification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              digest: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
            };
            defaultTemplates: {
              verification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              password_reset: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              invite: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              security_alert: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              social_notification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              digest: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
            };
            templateOverrides: {
              verification?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              password_reset?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              invite?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              security_alert?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              social_notification?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              digest?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
            };
            lockedByEnv: Array<string>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      body: Record<string, unknown>;
      responses: {
        200: {
          success: boolean;
          config: {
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
            theme: {
              headerBgColor?: string | undefined;
              accentColor?: string | undefined;
              logoUrl?: string | undefined;
              footerText?: string | undefined;
            };
            templates: {
              verification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              password_reset: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              invite: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              security_alert: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              social_notification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              digest: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
            };
            defaultTemplates: {
              verification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              password_reset: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              invite: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              security_alert: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              social_notification: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
              digest: {
                id: "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
                name: string;
                description: string;
                availableVariables: Array<string>;
                subject: string;
                heading: string;
                body: string;
                ctaLabel: string;
                enabled: boolean;
              };
            };
            templateOverrides: {
              verification?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              password_reset?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              invite?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              security_alert?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              social_notification?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
              digest?:
                | {
                    subject?: string | undefined;
                    heading?: string | undefined;
                    body?: string | undefined;
                    ctaLabel?: string | undefined;
                    enabled?: boolean | undefined;
                  }
                | undefined;
            };
            lockedByEnv: Array<string>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email/dispatch-digests": {
    post: {
      body: {
        frequency?: "daily" | "weekly" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          dispatchedUsers: number;
          totalItemsCompiled: number;
          results: Array<{
            userId: number;
            username: string;
            email: string;
            frequency: "daily" | "weekly";
            itemCount: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email/outbox": {
    get: {
      responses: {
        200: {
          items: Array<{
            id: string;
            to: string;
            subject: string;
            text: string;
            html?: string | undefined;
            from?: string | undefined;
            replyTo?: string | undefined;
            templateId?:
              | "verification"
              | "password_reset"
              | "invite"
              | "security_alert"
              | "social_notification"
              | "digest"
              | "custom"
              | "test"
              | undefined;
            timestamp: string;
            status: "sent" | "failed";
            driver: "console" | "smtp" | "sendgrid" | "resend";
            latencyMs: number;
            error?: string | undefined;
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email/outbox/{id}/retry": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          originalId: string;
          messageId?: string | undefined;
          outbox: Array<{
            id: string;
            to: string;
            subject: string;
            text: string;
            html?: string | undefined;
            from?: string | undefined;
            replyTo?: string | undefined;
            templateId?:
              | "verification"
              | "password_reset"
              | "invite"
              | "security_alert"
              | "social_notification"
              | "digest"
              | "custom"
              | "test"
              | undefined;
            timestamp: string;
            status: "sent" | "failed";
            driver: "console" | "smtp" | "sendgrid" | "resend";
            latencyMs: number;
            error?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email/preview": {
    post: {
      body: {
        templateId: string;
        templateOverride?:
          | {
              subject?: string | undefined;
              heading?: string | undefined;
              body?: string | undefined;
              ctaLabel?: string | undefined;
              enabled?: boolean | undefined;
            }
          | undefined;
        themeOverride?:
          | {
              headerBgColor?: string | undefined;
              accentColor?: string | undefined;
              logoUrl?: string | undefined;
              footerText?: string | undefined;
            }
          | undefined;
        variables?: Record<string, string> | undefined;
      };
      responses: {
        200: {
          templateId:
            "verification" | "password_reset" | "invite" | "security_alert" | "social_notification" | "digest";
          subject: string;
          text: string;
          html: string;
          sampleVariables: Record<string, string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/email/test-connection": {
    post: {
      body: Record<string, unknown>;
      responses: {
        200: {
          success: boolean;
          driver: "console" | "smtp" | "sendgrid" | "resend";
          host?: string | undefined;
          port?: number | undefined;
          tlsMode?: "starttls" | "implicit" | "none" | undefined;
          totalLatencyMs: number;
          steps: Array<{
            step: "dns" | "tcp" | "ehlo" | "starttls" | "auth" | "provider_api" | "airgap";
            label: string;
            status: "ok" | "warning" | "error" | "skipped";
            latencyMs: number;
            detail: string;
          }>;
          testedAt: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/circuit-break": {
    post: {
      body: {
        domain: string;
        tier?: "silence" | "suspend" | undefined;
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          domain: string;
          tier: "silence" | "suspend";
          purgedDeliveries: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/domains": {
    get: {
      responses: {
        200: {
          domains: Array<{
            domain: string;
            tier: string;
            reason?: string | undefined;
            reject_media: number;
            reject_reports: number;
            obfuscate: number;
            public_comment: string | null;
            private_comment: string | null;
            unavailable_since: string | null;
            consecutive_failures: number;
            last_seen_at: string | null;
            created_at: string;
            updated_at: string;
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        domain: string;
        tier: "allow" | "silence" | "suspend";
        reason?: string | undefined;
        rejectMedia?: boolean | undefined;
        reject_media?: boolean | undefined;
        rejectReports?: boolean | undefined;
        reject_reports?: boolean | undefined;
        obfuscate?: boolean | undefined;
        publicComment?: string | undefined;
        public_comment?: string | undefined;
        privateComment?: string | undefined;
        private_comment?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          domain: string;
          tier: "allow" | "silence" | "suspend";
          reason?: string | undefined;
          rejectMedia?: boolean | undefined;
          rejectReports?: boolean | undefined;
          obfuscate?: boolean | undefined;
          publicComment?: string | undefined;
          privateComment?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/domains/export": {
    get: {
      query: {
        format?: "csv" | "json" | undefined;
        download?: string | undefined;
      };
      responses: {
        200: {
          format: "csv" | "json";
          count: number;
          content: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/domains/import": {
    post: {
      body: {
        mode?: "merge" | "replace" | undefined;
        format?: "csv" | "json" | undefined;
        content?: string | undefined;
        csv?: string | undefined;
        domains?:
          | Array<{
              domain: string;
              tier?: "allow" | "silence" | "suspend" | undefined;
              reason?: string | null | undefined;
            }>
          | undefined;
      };
      responses: {
        200: {
          success: boolean;
          importedCount: number;
          imported: number;
          skipped: number;
          mode: "merge" | "replace";
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/domains/{domain}": {
    delete: {
      params: {
        domain: string;
      };
      responses: {
        200: {
          success: boolean;
          domain: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/health": {
    get: {
      responses: {
        200: {
          domains: Array<{
            domain: string;
            tier: "allow" | "silence" | "suspend";
            pending: number;
            processing: number;
            completed: number;
            failed: number;
            total: number;
            maxAttempts: number;
            lastError: string | null;
            lastUpdatedAt: string | null;
            unavailableSince: string | null;
            consecutiveFailures: number;
            lastSeenAt: string | null;
          }>;
          queueStats: {
            pending: number;
            processing: number;
            completed: number;
            failed: number;
            total: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/move": {
    post: {
      body: {
        sourceActorUri: string;
        targetActorUri: string;
        alsoKnownAs?: Array<string> | undefined;
      };
      responses: {
        200: {
          success: boolean;
          activityId: string;
          type: "Move";
          actor: string;
          object: string;
          target: string;
          alsoKnownAs: Array<string>;
          queuedDeliveries: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/prune": {
    post: {
      body: {
        remoteContentDays?: number | undefined;
        mediaCacheDays?: number | undefined;
        remoteAccountDays?: number | undefined;
      };
      responses: {
        200: {
          success: boolean;
          deletedPosts: number;
          deletedFiles: number;
          freedBytes: number;
          deletedAccounts: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/queue": {
    delete: {
      query: {
        status?: string | undefined;
        domain?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          deletedCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      query: {
        status?: string | undefined;
        domain?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          stats: {
            pending: number;
            processing: number;
            completed: number;
            failed: number;
            total: number;
          };
          deliveries: Array<{
            id: number;
            activity_type: string;
            activity_id: string;
            payload: string;
            target_inbox_url: string;
            target_domain: string;
            attempts: number;
            max_attempts: number;
            next_retry_at: string;
            last_error: string | null;
            status: string;
            created_at: string;
            updated_at: string;
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/queue/retry": {
    post: {
      body: {
        domain?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          retriedCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/relays": {
    get: {
      responses: {
        200: {
          relays: Array<{
            id: number;
            inbox_url: string;
            actor_url: string;
            domain?: string | undefined;
            state: "pending" | "accepted" | "rejected" | "paused";
            follow_activity_id?: string | null | undefined;
            last_received_at?: string | null | undefined;
            last_error?: string | null | undefined;
            forwarded_count: number;
            received_count: number;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        inboxUrl?: string | undefined;
        inbox_url?: string | undefined;
        actorUrl?: string | undefined;
        state?: "pending" | "accepted" | "paused" | undefined;
      };
      responses: {
        201: {
          success: boolean;
          relay: {
            id: number;
            inbox_url: string;
            actor_url: string;
            domain?: string | undefined;
            state: "pending" | "accepted" | "rejected" | "paused";
            follow_activity_id?: string | null | undefined;
            last_received_at?: string | null | undefined;
            last_error?: string | null | undefined;
            forwarded_count: number;
            received_count: number;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/relays/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        id: string;
      };
      body: {
        state: "pending" | "accepted" | "rejected" | "paused";
        lastError?: string | null | undefined;
      };
      responses: {
        200: {
          success: boolean;
          relay?:
            | {
                id: number;
                inbox_url: string;
                actor_url: string;
                domain?: string | undefined;
                state: "pending" | "accepted" | "rejected" | "paused";
                follow_activity_id?: string | null | undefined;
                last_received_at?: string | null | undefined;
                last_error?: string | null | undefined;
                forwarded_count: number;
                received_count: number;
                created_at: string;
                updated_at: string;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/test-domain": {
    post: {
      body: {
        domain: string;
      };
      responses: {
        200: {
          domain: string;
          validSyntax: boolean;
          currentTier: string;
          effectiveTier: string;
          reason: string | null;
          federationMode: string;
          exportControlStatus: string;
          allowedByPolicy: boolean;
          nodeInfoUrl: string;
          actorInboxUrl: string;
          ready: boolean;
          probeResult: string | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/federation/verify-ingress": {
    post: {
      body: {
        targetUrl?: string | undefined;
      };
      responses: {
        200: {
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
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/filters": {
    get: {
      responses: {
        200: {
          filters: Array<{
            id: number;
            user_id?: number | null | undefined;
            title: string;
            context: Array<"home" | "notifications" | "public" | "thread" | "account">;
            contexts?: Array<"home" | "notifications" | "public" | "thread" | "account"> | undefined;
            filter_action: "warn" | "hide" | "drop";
            keywords: Array<{
              keyword: string;
              whole_word?: boolean | undefined;
            }>;
            expires_at?: string | null | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        title: string;
        context?: Array<string> | undefined;
        filter_action?: "warn" | "hide" | "drop" | undefined;
        filterAction?: "warn" | "hide" | "drop" | undefined;
        keywords?:
          | Array<{
              keyword?: string | undefined;
              whole_word?: boolean | undefined;
            }>
          | undefined;
        expires_at?: string | null | undefined;
        expiresAt?: string | null | undefined;
      };
      responses: {
        201: {
          filter: {
            id: number;
            user_id?: number | null | undefined;
            title: string;
            context: Array<"home" | "notifications" | "public" | "thread" | "account">;
            contexts?: Array<"home" | "notifications" | "public" | "thread" | "account"> | undefined;
            filter_action: "warn" | "hide" | "drop";
            keywords: Array<{
              keyword: string;
              whole_word?: boolean | undefined;
            }>;
            expires_at?: string | null | undefined;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/filters/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/flags": {
    get: {
      responses: {
        200: {
          flags: Array<{
            key: string;
            name: string;
            description: string;
            defaultValue: boolean;
            category: "core" | "compute" | "financial" | "social" | "iot" | "developer" | "experimental" | "languages";
            maturity: "production" | "beta" | "alpha" | "internal";
            allowedRoles?: Array<"admin" | "beta_tester" | "user" | "guest"> | undefined;
            currentEnabled: boolean;
            rolloutPercentage: number;
            dbAllowedRoles: Array<string>;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/flags/{key}": {
    patch: {
      params: {
        key: string;
      };
      body: {
        isEnabled: boolean;
        allowedRoles?: string | undefined;
        rolloutPercentage?: number | undefined;
      };
      responses: {
        200: {
          success: boolean;
          key: string;
          isEnabled: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/invites": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          invites: Array<{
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
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        code?: string | undefined;
        maxUses?: number | undefined;
        initialCredits?: number | undefined;
        assignedRole?: string | undefined;
        note?: string | undefined;
        expiresInDays?: number | undefined;
        recipientEmail?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          invite: {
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
          };
          emailDispatched: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/invites/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          id: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/ip-blocks": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          ipBlocks: Array<{
            id: number;
            cidr: string;
            ip_cidr?: string | undefined;
            severity: "sign_up_requires_approval" | "sign_up_block" | "no_access" | "no_sign_up";
            comment: string | null;
            created_by?: number | null | undefined;
            expires_at?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        ipCidr?: string | undefined;
        ip_cidr?: string | undefined;
        ip?: string | undefined;
        severity?: "sign_up_requires_approval" | "no_sign_up" | "sign_up_block" | "no_access" | undefined;
        comment?: string | null | undefined;
        expiresAt?: string | null | undefined;
      };
      responses: {
        201: {
          ipBlock: {
            id: number;
            cidr: string;
            ip_cidr?: string | undefined;
            severity: "sign_up_requires_approval" | "sign_up_block" | "no_access" | "no_sign_up";
            comment: string | null;
            created_by?: number | null | undefined;
            expires_at?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/ip-blocks/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/metrics": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/moderation/bulk-resolve": {
    post: {
      body: {
        reportIds: Array<number>;
        status: "resolved" | "dismissed";
        resolutionNotes?: string | undefined;
        action?: string | undefined;
        contentWarning?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          resolvedCount: number;
          status: "resolved" | "dismissed";
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/moderation/queue": {
    get: {
      query: {
        status?: string | undefined;
        targetType?: string | undefined;
        q?: string | undefined;
        search?: string | undefined;
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          reports: Array<{
            id: number;
            reporter_id: number;
            post_id: number | null;
            target_user_id: number | null;
            target_type?: string | undefined;
            target_resource_id?: string | null | undefined;
            reason: string;
            details: string | null;
            status: string;
            resolution_notes: string | null;
            action_taken?: string | null | undefined;
            content_snapshot?: string | null | undefined;
            rule_ids?: Array<number> | undefined;
            category?: string | undefined;
            created_at: string;
            resolved_at: string | null;
            reporter_username?: string | null | undefined;
            post_content?: string | null | undefined;
            post_author_id?: number | null | undefined;
            author_username?: string | null | undefined;
            target_username?: string | null | undefined;
            author_domain?: string | null | undefined;
            target_report_count?: number | undefined;
            author_prior_violations?: number | undefined;
          }>;
          count: number;
          total: number;
          limit: number;
          offset: number;
          pendingCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/moderation/reports/{id}/resolve": {
    post: {
      params: {
        id: string;
      };
      body: {
        status: "resolved" | "dismissed";
        resolutionNotes?: string | undefined;
        action?: string | undefined;
        domain?: string | undefined;
        resolveAllForTarget?: boolean | undefined;
        contentWarning?: string | undefined;
        forwardFederatedFlag?: boolean | undefined;
      };
      responses: {
        200: {
          success: boolean;
          reportId: number;
          status: "resolved" | "dismissed";
          actionExecuted: string;
          tombstoneActivity: Record<string, unknown> | null;
          federatedFlagQueued: boolean;
          flagActivity: Record<string, unknown> | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/notes": {
    get: {
      query: {
        targetType?: string | undefined;
        target_type?: string | undefined;
        targetId?: string | undefined;
        target_id?: string | undefined;
      };
      responses: {
        200: {
          notes: Array<{
            id: number;
            target_type: "user" | "domain" | "report";
            target_id: string;
            author_id: number;
            content: string;
            created_at: string;
            author_username?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        targetType?: string | undefined;
        target_type?: string | undefined;
        targetId?: string | undefined;
        target_id?: string | undefined;
        content: string;
      };
      responses: {
        201: {
          note: {
            id: number;
            target_type: "user" | "domain" | "report";
            target_id: string;
            author_id: number;
            content: string;
            created_at: string;
            author_username?: string | null | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/notes/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/overview": {
    get: {
      responses: {
        200: {
          pendingReports: number;
          pendingDmca: number;
          failedDeliveries: number;
          suspendedDomains: number;
          restrictedUsers: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/posts/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          postId: string;
          tombstonePropagated: boolean;
          tombstoneActivity: Record<string, unknown> | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/quarantine": {
    get: {
      query: {
        status?: string | undefined;
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          items: Array<{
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
          }>;
          resources: Array<{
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
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/quarantine/restore": {
    post: {
      body: {
        resourceType: string;
        resourceId: string;
      };
      responses: {
        200: {
          success: boolean;
          resourceType: string;
          resourceId: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/rules": {
    get: {
      responses: {
        200: {
          rules: Array<{
            id: number;
            text: string;
            hint: string | null;
            category: string;
            sort_order: number;
            priority?: number | undefined;
            enabled?: number | undefined;
            is_active?: number | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        text: string;
        hint?: string | null | undefined;
        position?: number | undefined;
        priority?: number | undefined;
      };
      responses: {
        201: {
          rule: {
            id: number;
            text: string;
            hint: string | null;
            category: string;
            sort_order: number;
            priority?: number | undefined;
            enabled?: number | undefined;
            is_active?: number | undefined;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/rules/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        id: string;
      };
      body: {
        text?: string | undefined;
        hint?: string | null | undefined;
        position?: number | undefined;
        priority?: number | undefined;
      };
      responses: {
        200: {
          rule: {
            id: number;
            text: string;
            hint: string | null;
            category: string;
            sort_order: number;
            priority?: number | undefined;
            enabled?: number | undefined;
            is_active?: number | undefined;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/settings": {
    get: {
      responses: {
        200: {
          settings: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      body: {
        maintenanceMode?: boolean | undefined;
        maintenanceLevel?: "off" | "scheduled" | "read_only" | "lockdown" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          settings: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/settings/export-env": {
    get: {
      responses: {
        200: {
          envText: string;
          envSnippet: string;
          dockerComposeSnippet: string;
          generatedAt: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/stats": {
    get: {
      responses: {
        200: {
          edition: "ce" | "ee" | "fe";
          counts: {
            pendingReports: number;
            pendingDmca: number;
            failedDeliveries: number;
            suspendedDomains: number;
            restrictedUsers: number;
          };
          diagnostics: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/sudo/verify": {
    post: {
      body: {
        password?: string | undefined;
        totpCode?: string | undefined;
        code?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          verified: boolean;
          sudoToken: string;
          mfaVerified: boolean;
          expiresAt: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/system": {
    get: {
      responses: {
        200: {
          edition: "ce" | "ee" | "fe";
          uptimeSeconds: number;
          nodeVersion: string;
          memoryUsage: {
            rss: number;
            heapTotal: number;
            heapUsed: number;
            external: number;
            arrayBuffers: number;
          };
          geoipReady: boolean;
          geoIpReady: boolean;
          mailerConfigured: boolean;
          mailerDriver: string;
          airgapMode: boolean;
          auditChainValid: boolean;
          auditVerifiedEntries: number;
          schemaVersion: string | null;
          pendingMigrations: number;
          schema: {
            currentVersion: string | null;
            targetVersion: string | null;
            pendingCount: number;
          };
          preflight: Record<string, unknown>;
          dbSizeBytes: number;
          walSizeBytes: number;
          counts: Record<string, unknown>;
          backups: Record<string, unknown>;
          jobQueue: Record<string, unknown>;
          diagnostics: Record<string, unknown>;
          settings: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/system/support-bundle": {
    get: {
      responses: {
        200: {
          bundleType: string;
          generatedAt: string;
          edition: string;
          runtime: {
            nodeVersion: string;
            platform: string;
            arch: string;
            uptimeSeconds: number;
            memoryUsage: Record<string, unknown>;
            mailerDriver: string;
            geoIpReady: boolean;
          };
          environment: {
            NODE_ENV: string;
            PUBLIC_URL: string | null;
            JWT_SECRET: string;
            SMTP_PASS: string;
            SENDGRID_API_KEY: string;
            MSX_LICENSE_KEY: string | null;
          };
          preflight: Record<string, unknown>;
          database: {
            schemaVersion: string | null;
            pendingMigrations: number;
            integrity: {
              foreignKeysOk: boolean;
              integrityOk: boolean;
            };
            diagnostics: Record<string, unknown>;
          };
          schema: {
            currentVersion: string | null;
            targetVersion: string | null;
            pendingCount: number;
            appliedCount: number;
            integrityOk: boolean;
            foreignKeysOk: boolean;
          };
          auditIntegrity: {
            valid: boolean;
            totalEntries: number;
            verifiedEntries: number;
            headHash: string | null;
          };
          auditChain: {
            valid: boolean;
            totalEntries: number;
            verifiedEntries: number;
            headHash: string | null;
          };
          diagnostics: Record<string, unknown>;
          federation: {
            queue: Record<string, unknown>;
            domainHealth: Array<Record<string, unknown>>;
          };
          settings: Record<string, unknown>;
          featureFlags: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/system/test-email": {
    post: {
      body: {
        recipientEmail?: string | undefined;
        templateId?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          driver: string;
          recipient: string;
          templateId: string;
          messageId?: string | undefined;
          sentAt: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/trending": {
    get: {
      query: {
        status?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          topics: Array<{
            id: number;
            concept: string;
            location?: string | null | undefined;
            display_name: string;
            current_score: number;
            last_updated_at: string;
            post_count?: number | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/trending/{id}": {
    patch: {
      params: {
        id: string;
      };
      body: {
        status?: "approved" | "rejected" | "pending" | undefined;
        review_status?: "approved" | "rejected" | "pending" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          topicId: number;
          status: "approved" | "rejected" | "pending";
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/users": {
    get: {
      query: {
        q?: string | undefined;
        status?: string | undefined;
        role?: string | undefined;
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          users: Array<{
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
          }>;
          total: number;
          count: number;
          limit: number;
          offset: number;
          statusBreakdown: {
            active: number;
            frozen: number;
            suspended: number;
            admins: number;
            moderators: number;
            auditors: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        username: string;
        email: string;
        password: string;
        displayName?: string | undefined;
        role?: "user" | "moderator" | "auditor" | "admin" | undefined;
        emailVerified?: boolean | undefined;
        initialCredits?: number | undefined;
      };
      responses: {
        201: {
          success: boolean;
          user: {
            id: number;
            username: string;
            email: string;
            account_type?: string | undefined;
            avatar_url?: string | null | undefined;
            banner_url?: string | null | undefined;
            display_name?: string | null | undefined;
            bio?: string | null | undefined;
            location?: string | null | undefined;
            website?: string | null | undefined;
            email_verified?: number | undefined;
            status?: string | undefined;
            credit_balance?: number | undefined;
            token_version?: number | undefined;
            totp_enabled?: number | undefined;
            remote_domain?: string | null | undefined;
            created_at?: string | undefined;
            onboarding_completed?: number | undefined;
            engineering_persona?: string | null | undefined;
            invites_remaining?: number | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/users/{id}": {
    patch: {
      params: {
        id: string;
      };
      body: {
        status?: "active" | "frozen" | "suspended" | "pending_verification" | undefined;
        role?: "user" | "moderator" | "auditor" | "admin" | undefined;
        revokeSessions?: boolean | undefined;
        purgePosts?: boolean | undefined;
        reason?: string | undefined;
        emailVerified?: boolean | undefined;
        reset2FA?: boolean | undefined;
      };
      responses: {
        200: {
          success: boolean;
          userId: number;
          status?: string | undefined;
          role?: string | undefined;
          emailVerified: boolean;
          twoFactorReset: boolean;
          reset2FA: boolean;
          sessionsRevoked: boolean;
          purgedPostCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/users/{id}/credits": {
    post: {
      params: {
        id: string;
      };
      body: {
        amount?: number | undefined;
        deltaCredits?: number | undefined;
        reason?: string | undefined;
        idempotencyKey?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          userId: number;
          delta: number;
          deltaCredits: number;
          newBalance: number;
          reason: string;
          idempotentReplay?: boolean | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/users/{id}/forensics": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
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
          recentPosts: Array<{
            id: number;
            content: string;
            content_warning: string | null;
            visibility: string;
            created_at: string;
          }>;
          publishedPackages: Array<{
            name: string;
            description: string | null;
            created_at: string;
          }>;
          recentTransactions: Array<{
            id: number;
            amount: number;
            balance_after: number;
            type: string;
            description: string | null;
            created_at: string;
          }>;
          recentAuditLogs: Array<{
            id: number;
            action: string;
            resource_type: string;
            resource_id: string | null;
            ip_address: string | null;
            created_at: string;
          }>;
          reportsAgainstUser: Array<{
            id: number;
            reason: string;
            status: string;
            target_type: string | null;
            created_at: string;
          }>;
          warnings: Array<{
            id: number;
            target_user_id: number;
            actor_id?: number | null | undefined;
            moderator_id?: number | null | undefined;
            action: "none" | "disable" | "mark_statuses_sensitive" | "delete_statuses" | "silence" | "suspend" | "warn";
            text: string;
            rule_ids: Array<number>;
            post_ids?: Array<number> | undefined;
            report_id?: number | null | undefined;
            acknowledged_at?: string | null | undefined;
            created_at: string;
            actor_username?: string | null | undefined;
            moderator_username?: string | null | undefined;
            target_username?: string | null | undefined;
          }>;
          accountWarnings: Array<{
            id: number;
            target_user_id: number;
            actor_id?: number | null | undefined;
            moderator_id?: number | null | undefined;
            action: "none" | "disable" | "mark_statuses_sensitive" | "delete_statuses" | "silence" | "suspend" | "warn";
            text: string;
            rule_ids: Array<number>;
            post_ids?: Array<number> | undefined;
            report_id?: number | null | undefined;
            acknowledged_at?: string | null | undefined;
            created_at: string;
            actor_username?: string | null | undefined;
            moderator_username?: string | null | undefined;
            target_username?: string | null | undefined;
          }>;
          staffNotes: Array<{
            id: number;
            target_type: "user" | "domain" | "report";
            target_id: string;
            author_id: number;
            content: string;
            created_at: string;
            author_username?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/users/{id}/warnings": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          warnings: Array<{
            id: number;
            target_user_id: number;
            actor_id?: number | null | undefined;
            moderator_id?: number | null | undefined;
            action: "none" | "disable" | "mark_statuses_sensitive" | "delete_statuses" | "silence" | "suspend" | "warn";
            text: string;
            rule_ids: Array<number>;
            post_ids?: Array<number> | undefined;
            report_id?: number | null | undefined;
            acknowledged_at?: string | null | undefined;
            created_at: string;
            actor_username?: string | null | undefined;
            moderator_username?: string | null | undefined;
            target_username?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      body: {
        action?: "none" | "sensitive" | "delete_posts" | "freeze" | "suspend" | undefined;
        text: string;
        reportId?: number | undefined;
        ruleIds?: Array<number> | undefined;
        rule_ids?: Array<number> | undefined;
      };
      responses: {
        201: {
          warning: {
            id: number;
            target_user_id: number;
            actor_id?: number | null | undefined;
            moderator_id?: number | null | undefined;
            action: "none" | "disable" | "mark_statuses_sensitive" | "delete_statuses" | "silence" | "suspend" | "warn";
            text: string;
            rule_ids: Array<number>;
            post_ids?: Array<number> | undefined;
            report_id?: number | null | undefined;
            acknowledged_at?: string | null | undefined;
            created_at: string;
            actor_username?: string | null | undefined;
            moderator_username?: string | null | undefined;
            target_username?: string | null | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/waitlist": {
    get: {
      query: {
        status?: string | undefined;
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          submissions: Array<{
            id: number;
            email: string;
            full_name?: string | null | undefined;
            organization?: string | null | undefined;
            discipline?: string | null | undefined;
            portfolio_url?: string | null | undefined;
            statement?: string | null | undefined;
            status: "pending" | "approved" | "rejected";
            approved_by?: number | null | undefined;
            invite_code_id?: number | null | undefined;
            ip_address?: string | null | undefined;
            rejection_reason?: string | null | undefined;
            created_at?: string | undefined;
            reviewed_at?: string | null | undefined;
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/waitlist/{id}/approve": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          submission: {
            id: number;
            email: string;
            full_name?: string | null | undefined;
            organization?: string | null | undefined;
            discipline?: string | null | undefined;
            portfolio_url?: string | null | undefined;
            statement?: string | null | undefined;
            status: "pending" | "approved" | "rejected";
            approved_by?: number | null | undefined;
            invite_code_id?: number | null | undefined;
            ip_address?: string | null | undefined;
            rejection_reason?: string | null | undefined;
            created_at?: string | undefined;
            reviewed_at?: string | null | undefined;
          };
          inviteCode?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/admin/waitlist/{id}/reject": {
    post: {
      params: {
        id: string;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          id: number;
          reason?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ai/attribution/earnings": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ai/chat": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ai/modelscript/chat": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ai/provenance/{cid}/revoke": {
    post: {
      params: {
        cid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ai/providers": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ai/traces/{traceId}/escalate-arena": {
    post: {
      params: {
        traceId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ai/traces/{traceId}/feedback": {
    post: {
      params: {
        traceId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/alm/discover": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/alm/protocols": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/alm/pull": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/alm/push": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/alm/webhook/{protocol}": {
    post: {
      params: {
        protocol: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/analytics/client-error": {
    post: {
      body: {
        name?: string | undefined;
        message?: string | undefined;
        path?: string | undefined;
        stack?: string | undefined;
        componentStack?: string | undefined;
      };
      responses: {
        202: {
          success: boolean;
          recorded: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/analytics/pageview": {
    post: {
      body: {
        path?: string | undefined;
        surface?: "web" | "docs" | undefined;
        referrer?: string | undefined;
      };
      responses: {
        202: {
          success: boolean;
          counted: boolean;
          ignored?: string | undefined;
          surface?: "web" | "docs" | undefined;
          path?: string | undefined;
          isUnique?: boolean | undefined;
          isUniqueVisitor?: boolean | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/artifacts/types": {
    get: {
      responses: {
        200: {
          types: Array<{
            type: string;
            displayName: string;
            extensions: Array<string>;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/artifacts/view/{id}": {
    get: {
      params: {
        id: string;
      };
      query: {
        embed_token?: string | undefined;
      };
      responses: {
        200: {
          artifactView: {
            id: number;
            creator_id?: number | undefined;
            author_id?: number | undefined;
            view_type: string;
            source_type?: string | undefined;
            source_ref?: string | null | undefined;
            title?: string | null | undefined;
            view_config: string;
            thumbnail_url?: string | null | undefined;
            remote_origin_url?: string | null | undefined;
            created_at?: string | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/artifacts/{id}": {
    get: {
      params: {
        id: string;
      };
      query: {
        embed_token?: string | undefined;
      };
      responses: {
        200: {
          artifactView: {
            id: number;
            creator_id?: number | undefined;
            author_id?: number | undefined;
            view_type: string;
            source_type?: string | undefined;
            source_ref?: string | null | undefined;
            title?: string | null | undefined;
            view_config: string;
            thumbnail_url?: string | null | undefined;
            remote_origin_url?: string | null | undefined;
            created_at?: string | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/artifacts/{id}/embed-token": {
    post: {
      params: {
        id: string;
      };
      body: {
        allowedOrigins?: Array<string> | undefined;
        ttlSeconds?: number | undefined;
      };
      responses: {
        201: {
          artifactId: string;
          embedToken: string;
          expiresAt: string;
          embedUrl: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/2fa/backup-codes/regenerate": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/2fa/challenge": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/2fa/disable": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/2fa/setup": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/2fa/verify": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/account": {
    put: {
      body: {
        password?: string | undefined;
        totpCode?: string | undefined;
        username?: string | undefined;
        email?: string | undefined;
        display_name?: string | undefined;
        avatar_url?: string | undefined;
        banner_url?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          emailChanged: boolean;
          verificationRequired: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/callback/{provider}": {
    get: {
      params: {
        provider: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/config": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/connected-accounts": {
    get: {
      responses: {
        200: {
          providers: Array<{
            provider: string;
            name: string;
            connected: boolean;
            identifier?: string | undefined;
          }>;
          supportedProviders: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/connected-accounts/{provider}": {
    delete: {
      params: {
        provider: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/forgot-password": {
    post: {
      body: {
        email: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
          resetToken?: string | undefined;
        };
        400: unknown;
        401: ApiSchemas["ApiError"];
        429: unknown;
      };
    };
  };
  "/api/v1/auth/keys": {
    get: {
      responses: {
        200: {
          keys: Array<{
            id: number;
            key_id_string: string;
            public_key_pem: string;
            device_name: string | null;
            created_at: string;
            is_active: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        key_id_string: string;
        public_key_pem: string;
        device_name?: string | undefined;
      };
      responses: {
        201: {
          id: number;
          key_id_string: string;
          device_name?: string | null | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/keys/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/link/{provider}": {
    get: {
      params: {
        provider: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        provider: string;
      };
      body: {
        token?: string | undefined;
      };
      responses: {
        200: {
          redirectUrl: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/login": {
    post: {
      body: {
        email: string;
        password: string;
      };
      responses: {
        200: {
          token?: string | undefined;
          user?:
            | {
                id: number;
                username: string;
                email: string;
                account_type?: string | undefined;
                role?: string | undefined;
                avatar_url?: string | null | undefined;
                banner_url?: string | null | undefined;
                display_name?: string | null | undefined;
                bio?: string | null | undefined;
                location?: string | null | undefined;
                website?: string | null | undefined;
                email_verified?: number | undefined;
                status?: string | undefined;
                credit_balance?: number | undefined;
                token_version?: number | undefined;
                totp_enabled: boolean;
                has_password: boolean;
                actor_url?: string | null | undefined;
                inbox_url?: string | null | undefined;
                outbox_url?: string | null | undefined;
                remote_domain?: string | null | undefined;
                also_known_as?: string | null | undefined;
                moved_to_actor_url?: string | null | undefined;
                profile_fields?: string | null | undefined;
                default_post_visibility?: string | undefined;
                invites_remaining?: number | undefined;
                backup_codes_remaining?: number | undefined;
                require_admin_2fa_setup?: boolean | undefined;
                branch_tip_oid?: string | null | undefined;
              }
            | undefined;
          requires2FA?: boolean | undefined;
          tempToken?: string | undefined;
          message?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        429: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/login/{provider}": {
    get: {
      params: {
        provider: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/logout": {
    post: {
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/me": {
    get: {
      responses: {
        200: {
          user: {
            id: number;
            username: string;
            email: string;
            account_type?: string | undefined;
            role?: string | undefined;
            avatar_url?: string | null | undefined;
            banner_url?: string | null | undefined;
            display_name?: string | null | undefined;
            bio?: string | null | undefined;
            location?: string | null | undefined;
            website?: string | null | undefined;
            email_verified?: number | undefined;
            status?: string | undefined;
            credit_balance?: number | undefined;
            token_version?: number | undefined;
            totp_enabled: boolean;
            has_password: boolean;
            actor_url?: string | null | undefined;
            inbox_url?: string | null | undefined;
            outbox_url?: string | null | undefined;
            remote_domain?: string | null | undefined;
            also_known_as?: string | null | undefined;
            moved_to_actor_url?: string | null | undefined;
            profile_fields?: string | null | undefined;
            default_post_visibility?: string | undefined;
            invites_remaining?: number | undefined;
            backup_codes_remaining?: number | undefined;
            require_admin_2fa_setup?: boolean | undefined;
            branch_tip_oid?: string | null | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/notifications": {
    get: {
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      body: Record<string, unknown>;
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/oauth/exchange": {
    post: {
      body: {
        code: string;
      };
      responses: {
        200: {
          token?: string | undefined;
          requires2FA: boolean;
        };
        400: unknown;
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/oidc/callback": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/oidc/config": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/oidc/login": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/oidc/token": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/password": {
    put: {
      body: {
        oldPassword?: string | undefined;
        newPassword?: string | undefined;
        totpCode?: string | undefined;
        code?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          token: string;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/preferences": {
    get: {
      responses: {
        200: {
          preferences: {
            theme?: string | undefined;
            display?: Record<string, unknown> | undefined;
            modeling?: Record<string, unknown> | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      body: {
        theme?: string | undefined;
        display?: Record<string, unknown> | undefined;
        modeling?: Record<string, unknown> | undefined;
      };
      responses: {
        200: {
          success: boolean;
          preferences: {
            theme?: string | undefined;
            display?: Record<string, unknown> | undefined;
            modeling?: Record<string, unknown> | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/register": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/resend-verification": {
    post: {
      body: {
        email?: string | undefined;
      };
      responses: {
        200: {
          message: string;
          verificationToken?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/reset-password": {
    post: {
      body: {
        token: string;
        newPassword: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: unknown;
        401: ApiSchemas["ApiError"];
        403: unknown;
        429: unknown;
      };
    };
  };
  "/api/v1/auth/revoke-sessions": {
    post: {
      responses: {
        200: {
          success: boolean;
          message: string;
          token: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/tokens": {
    get: {
      responses: {
        200: {
          tokens: Array<{
            id: number;
            user_id: number;
            name: string;
            token_prefix: string;
            scopes: Array<string>;
            package_pattern: string;
            ip_allowlist?: string | null | undefined;
            expires_at: string | null;
            last_used_at: string | null;
            last_used_ip: string | null;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        name: string;
        scopes: Array<string>;
        packagePattern?: string | undefined;
        expiresInDays?: number | undefined;
        expiresAt?: string | undefined;
        ipAllowlist?: string | undefined;
        cidr?: string | undefined;
      };
      responses: {
        201: {
          token: string;
          id: number;
          name: string;
          prefix: string;
          scopes: Array<string>;
          packagePattern: string;
          ipAllowlist: string | null;
          expiresAt: string | null;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/tokens/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/auth/verify-email": {
    get: {
      query: {
        token?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
          creditsGranted: number;
          user: {
            id: number;
            username: string;
            email: string;
            email_verified?: number | undefined;
            status?: string | undefined;
            credit_balance?: number | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      query: {
        token?: string | undefined;
      };
      body: {
        token?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
          creditsGranted: number;
          user: {
            id: number;
            username: string;
            email: string;
            email_verified?: number | undefined;
            status?: string | undefined;
            credit_balance?: number | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/checkout-session": {
    post: {
      body: {
        amount: number;
        orgId?: number | undefined;
        successUrl?: string | undefined;
        cancelUrl?: string | undefined;
        idempotencyKey?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          sessionId: string;
          checkoutUrl: string;
          amountCredits: number;
          amountCents: number;
          automaticTax: boolean;
          taxIdCollection: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/invoices/{txId}": {
    get: {
      params: {
        txId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/orgs/{orgId}/summary": {
    get: {
      params: {
        orgId: string;
      };
      responses: {
        200: {
          orgId: number;
          name: string;
          slug: string;
          creditBalance: number;
          totalSpent: number;
          transactions: Array<{
            id: number;
            user_id: number;
            job_id: number | null;
            amount: number;
            balance_after: number;
            type: string;
            transaction_type?: string | undefined;
            description: string;
            metadata?: string | null | undefined;
            created_at: string;
          }>;
          activeTier?: "free" | "pro" | "team" | "enterprise" | undefined;
          subscriptionStatus?: string | undefined;
          billingCycle?: "monthly" | "annual" | undefined;
          profiles?:
            | Array<{
                id: string;
                name: string;
                description: string;
                partition: string;
                cpus: number;
                memoryMb: number;
                gpus?: number | undefined;
                gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
                tasksPerNode?: number | undefined;
                nodes?: number | undefined;
                costCreditsPerHour: number;
                maxWallClockMinutes?: number | undefined;
              }>
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/orgs/{orgId}/topup": {
    post: {
      params: {
        orgId: string;
      };
      body: ApiSchemas["TopupRequest"];
      responses: {
        200: ApiSchemas["WalletResponse"];
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/orgs/{orgId}/wallet": {
    get: {
      params: {
        orgId: string;
      };
      responses: {
        200: {
          orgId: number;
          name: string;
          slug: string;
          creditBalance: number;
          totalSpent: number;
          transactions: Array<{
            id: number;
            user_id: number;
            job_id: number | null;
            amount: number;
            balance_after: number;
            type: string;
            transaction_type?: string | undefined;
            description: string;
            metadata?: string | null | undefined;
            created_at: string;
          }>;
          activeTier?: "free" | "pro" | "team" | "enterprise" | undefined;
          subscriptionStatus?: string | undefined;
          billingCycle?: "monthly" | "annual" | undefined;
          profiles?:
            | Array<{
                id: string;
                name: string;
                description: string;
                partition: string;
                cpus: number;
                memoryMb: number;
                gpus?: number | undefined;
                gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
                tasksPerNode?: number | undefined;
                nodes?: number | undefined;
                costCreditsPerHour: number;
                maxWallClockMinutes?: number | undefined;
              }>
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/payment-intent": {
    post: {
      body: {
        amount: number;
        customerCountry?: string | undefined;
        cardCountry?: string | undefined;
        simulateRadarScore?: number | undefined;
        idempotencyKey?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          clientSecret: string;
          paymentIntentId: string;
          amountCents: number;
          requires3DS: boolean;
          status: "requires_action" | "requires_payment_method" | "succeeded";
          riskScore: number;
          radarAction: "allow" | "challenge_3ds" | "block";
        };
        400: unknown;
        401: unknown;
        403: unknown;
        429: unknown;
      };
    };
  };
  "/api/v1/billing/subscriptions/checkout": {
    post: {
      body: {
        tier: "pro" | "team";
        billingCycle: "monthly" | "annual";
        orgId?: number | undefined;
        successUrl?: string | undefined;
        cancelUrl?: string | undefined;
        idempotencyKey?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          sessionId: string;
          checkoutUrl: string;
          mode: "subscription";
          tier: "pro" | "team";
          billingCycle: "monthly" | "annual";
          interval: "month" | "year";
          amountCents: number;
          currency: "usd";
          automaticTax: boolean;
          taxIdCollection: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/summary": {
    get: {
      responses: {
        200: {
          userId: number;
          creditBalance: number;
          totalSpent: number;
          totalJobs: number;
          totalCpuSeconds: number;
          totalGpuSeconds: number;
          profileUsage: Record<
            string,
            {
              jobsCount: number;
              costCredits: number;
              cpuSeconds: number;
            }
          >;
          recentTransactions: Array<{
            id: number;
            user_id: number;
            job_id: number | null;
            amount: number;
            balance_after: number;
            type: string;
            transaction_type?: string | undefined;
            description: string;
            metadata?: string | null | undefined;
            created_at: string;
          }>;
          recent_transactions: Array<{
            id: number;
            user_id: number;
            job_id: number | null;
            amount: number;
            balance_after: number;
            type: string;
            transaction_type?: string | undefined;
            description: string;
            metadata?: string | null | undefined;
            created_at: string;
          }>;
          profiles: Array<{
            id: string;
            name: string;
            description: string;
            partition: string;
            cpus: number;
            memoryMb: number;
            gpus?: number | undefined;
            gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
            tasksPerNode?: number | undefined;
            nodes?: number | undefined;
            costCreditsPerHour: number;
            maxWallClockMinutes?: number | undefined;
          }>;
          activeTier: "free" | "pro" | "team" | "enterprise";
          subscriptionStatus: string;
          billingCycle: "monthly" | "annual";
          wallet: {
            total_spent: number;
            total_jobs_dispatched: number;
            total_cpu_core_hours: number;
            total_gpu_hours: number;
            creditBalance: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/topup": {
    post: {
      body: {
        amount: number;
        description?: string | undefined;
        paymentMethod?: string | undefined;
        paymentIntentId?: string | undefined;
        simulatePaymentFailure?: boolean | undefined;
      };
      responses: {
        200: {
          success: boolean;
          amountAdded: number;
          newBalance: number;
          creditBalance: number;
          message: string;
        };
        400: unknown;
        401: unknown;
        402: unknown;
        403: unknown;
        409: unknown;
        429: unknown;
      };
    };
  };
  "/api/v1/billing/transactions": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          transactions: Array<{
            id: number;
            user_id: number;
            job_id: number | null;
            amount: number;
            balance_after: number;
            type: string;
            transaction_type?: string | undefined;
            description: string;
            metadata?: string | null | undefined;
            created_at: string;
          }>;
          total: number;
          limit: number;
          offset: number;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/usage": {
    get: {
      responses: {
        200: {
          userId: number;
          creditBalance: number;
          totalSpent: number;
          totalJobs: number;
          totalCpuSeconds: number;
          totalGpuSeconds: number;
          profileUsage: Record<
            string,
            {
              jobsCount: number;
              costCredits: number;
              cpuSeconds: number;
            }
          >;
          recentTransactions: Array<{
            id: number;
            user_id: number;
            job_id: number | null;
            amount: number;
            balance_after: number;
            type: string;
            transaction_type?: string | undefined;
            description: string;
            metadata?: string | null | undefined;
            created_at: string;
          }>;
          recent_transactions: Array<{
            id: number;
            user_id: number;
            job_id: number | null;
            amount: number;
            balance_after: number;
            type: string;
            transaction_type?: string | undefined;
            description: string;
            metadata?: string | null | undefined;
            created_at: string;
          }>;
          profiles: Array<{
            id: string;
            name: string;
            description: string;
            partition: string;
            cpus: number;
            memoryMb: number;
            gpus?: number | undefined;
            gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
            tasksPerNode?: number | undefined;
            nodes?: number | undefined;
            costCreditsPerHour: number;
            maxWallClockMinutes?: number | undefined;
          }>;
          activeTier: "free" | "pro" | "team" | "enterprise";
          subscriptionStatus: string;
          billingCycle: "monthly" | "annual";
          wallet: {
            total_spent: number;
            total_jobs_dispatched: number;
            total_cpu_core_hours: number;
            total_gpu_hours: number;
            creditBalance: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/wallet": {
    get: {
      responses: {
        200: {
          userId: number;
          creditBalance: number;
          totalSpent: number;
          totalJobs: number;
          totalCpuSeconds: number;
          totalGpuSeconds: number;
          total_spent: number;
          total_jobs_dispatched: number;
          total_cpu_core_hours: number;
          total_gpu_hours: number;
          activeTier: "free" | "pro" | "team" | "enterprise";
          subscriptionStatus: string;
          billingCycle: "monthly" | "annual";
          wallet: {
            total_spent: number;
            total_jobs_dispatched: number;
            total_cpu_core_hours: number;
            total_gpu_hours: number;
            creditBalance: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/billing/webhook": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/btx/derivations": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/btx/derivations/{derivationKey}/status": {
    patch: {
      params: {
        derivationKey: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/btx/quota": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/btx/status": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cad/convert": {
    get: {
      query: {
        url?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/cluster/status": {
    get: {
      responses: {
        200: {
          backend: string;
          connected: boolean;
          latencyMs: number;
          version?: string | undefined;
          stagingBackend: string;
          partitions: Array<Record<string, unknown>>;
          nodesCount: number;
          nodes: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs": {
    post: {
      body: {
        solver?: string | undefined;
        title?: string | undefined;
        deck?:
          | {
              content?: string | undefined;
              casHash?: string | undefined;
              format?: string | undefined;
            }
          | undefined;
        geometry?:
          | {
              casHash?: string | undefined;
            }
          | undefined;
        options?:
          | {
              profile?: string | undefined;
              cores?: number | undefined;
              timeoutSeconds?: number | undefined;
              runner?: string | undefined;
            }
          | undefined;
      };
      responses: {
        200: {
          jobId: string;
          status: string;
          solver: string;
          profile: string;
          resultDir: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          cancelled: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          jobId: string;
          name: string;
          status: string;
          createdAt: string;
          completedAt: string | null;
          resultPath?: string | undefined;
          profile?: string | null | undefined;
          usage: {
            cpuSeconds?: number | null | undefined;
            cpuCoreSeconds?: number | null | undefined;
            peakMemoryMb?: number | null | undefined;
            gpuSeconds?: number | null | undefined;
            costCredits?: number | null | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/cancel": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          cancelled: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/events": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/logs": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          jobId: number;
          status: string;
          logs: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/mesh-payload": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/reproduce-spec": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          jobId: number;
          name: string;
          solver: string;
          profile: string;
          deckContent: string | null;
          deckFormat: string;
          geometryPath: string | null;
          cores: number;
          costCredits: number;
          cpuSeconds: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/results": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/retry": {
    post: {
      params: {
        id: string;
      };
      responses: {
        202: {
          success: boolean;
          jobId: string;
          previousJobId: string;
          status: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/jobs/{id}/scalars": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/profiles": {
    get: {
      responses: {
        200: {
          profiles: Array<{
            id: string;
            name: string;
            description: string;
            partition: string;
            cpus: number;
            memoryMb: number;
            gpus?: number | undefined;
            gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
            tasksPerNode?: number | undefined;
            nodes?: number | undefined;
            costCreditsPerHour: number;
            maxWallClockMinutes?: number | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps": {
    get: {
      responses: {
        200: Array<{
          sweepId: string;
          title: string;
          solver: string;
          strategy: string;
          status: string;
          totalRuns: number;
          completedRuns: number;
          failedRuns: number;
          progressPercent: number;
          createdAt: string;
          completedAt?: string | undefined;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        title?: string | undefined;
        solver?: string | undefined;
        templateDeck?: string | undefined;
        deckFormat?: "inp" | "cfg" | undefined;
        geometry?:
          | {
              casHash?: string | undefined;
              filename?: string | undefined;
            }
          | undefined;
        sampling?:
          | {
              strategy?: "lhs" | "sobol" | "grid" | "random" | undefined;
              sampleCount?: number | undefined;
              concurrency?: number | undefined;
              parameters?: Array<Record<string, unknown>> | undefined;
            }
          | undefined;
        options?:
          | {
              cores?: number | undefined;
              timeoutSeconds?: number | undefined;
              runner?: "auto" | "docker" | "host" | "fallback" | undefined;
              profile?: string | undefined;
              sharded?: boolean | undefined;
            }
          | undefined;
      };
      responses: {
        200: {
          sweepId: string;
          title: string;
          status: string;
          totalRuns: number;
          strategy: string;
          concurrency?: number | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/bundles": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/bundles/{hash}": {
    get: {
      params: {
        hash: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot": {
    get: {
      responses: {
        200: Array<Record<string, unknown>>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        templateId?: string | undefined;
        title?: string | undefined;
        workspaceBundleHash?: string | undefined;
        files?:
          | Array<{
              path: string;
              content: string;
            }>
          | undefined;
        sampling?:
          | {
              strategy?: "lhs" | "sobol" | "grid" | "random" | undefined;
              sampleCount?: number | undefined;
              concurrency?: number | undefined;
              parameters?: Array<Record<string, unknown>> | undefined;
            }
          | undefined;
        sharding?:
          | {
              shardSize?: number | undefined;
              maxParallelShards?: number | undefined;
            }
          | undefined;
        options?:
          | {
              profile?: string | undefined;
            }
          | undefined;
      };
      responses: {
        200: {
          sweepId: string;
          templateId: string;
          domain: string;
          tier: string;
          languages: Array<string>;
          title: string;
          status: string;
          sampleCount: number;
          strategy: string;
          concurrency: number;
          recommendedProfile: string;
          shardPlan: Record<string, unknown>;
          shards: Array<Record<string, unknown>>;
          createdAt: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot/estimate": {
    post: {
      body: {
        templateId?: string | undefined;
        sampleCount?: number | undefined;
        shardSize?: number | undefined;
        maxParallelShards?: number | undefined;
        profile?: string | undefined;
        profileId?: string | undefined;
        sampling?:
          | {
              sampleCount?: number | undefined;
            }
          | undefined;
        sharding?:
          | {
              shardSize?: number | undefined;
              maxParallelShards?: number | undefined;
            }
          | undefined;
        options?:
          | {
              profile?: string | undefined;
            }
          | undefined;
      };
      responses: {
        200: {
          templateId: string;
          totalSamples: number;
          totalShards: number;
          shardSize: number;
          maxParallelShards: number;
          profileId: string;
          perSampleSeconds: number;
          desktopBaselineSeconds: number;
          estimatedWallClockSeconds: number;
          estimatedCpuCoreHours: number;
          estimatedCredits: number;
          estimatedSpeedupFactor: number;
          arrayDirective: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot/{sweepId}": {
    delete: {
      params: {
        sweepId: string;
      };
      responses: {
        200: {
          cancelled: boolean;
          sweepId: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        sweepId: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot/{sweepId}/execute": {
    post: {
      params: {
        sweepId: string;
      };
      responses: {
        202: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot/{sweepId}/report.html": {
    get: {
      params: {
        sweepId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot/{sweepId}/stream": {
    get: {
      params: {
        sweepId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot/{sweepId}/summary": {
    get: {
      params: {
        sweepId: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/polyglot/{sweepId}/train-surrogate": {
    post: {
      params: {
        sweepId: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/templates": {
    get: {
      responses: {
        200: {
          templates: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          cancelled: boolean;
          sweepId: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/{id}/dataset": {
    get: {
      params: {
        id: string;
      };
      query: {
        targetField?: string | undefined;
      };
      responses: {
        200: {
          M: number;
          N: number;
          numSnapshots: number;
          numFeatures: number;
          p: number;
          q: number;
          parameterNames: Array<string>;
          scalarNames: Array<string>;
          snapshotMatrix: Array<number>;
          parameters: Array<number>;
          scalarOutputs: Array<number>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/{id}/events": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/sweeps/{id}/train-surrogate": {
    post: {
      params: {
        id: string;
      };
      body: Record<string, unknown>;
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/upload": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cae/user-jobs": {
    get: {
      query: {
        limit?: string | undefined;
      };
      responses: {
        200: {
          jobs: Array<{
            id: number;
            name: string;
            status: string;
            solver: string;
            computeProfile: string;
            cpuSeconds: number;
            gpuSeconds: number;
            costCredits: number;
            startedAt: string;
            completedAt: string | null;
            hasVtu: boolean;
            hasScalars: boolean;
            scalars?: Record<string, unknown> | undefined;
            resultDir?: string | undefined;
          }>;
          count: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/canvas": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/canvas/{boardId}": {
    get: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/canvas/{boardId}/ssp": {
    get: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/canvas/{boardId}/svg": {
    get: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/balance": {
    get: {
      responses: {
        200: {
          userId?: number | undefined;
          creditBalance: number;
          tier?: string | undefined;
          totalSpent?: number | undefined;
          totalJobs?: number | undefined;
          totalCpuSeconds?: number | undefined;
          totalGpuSeconds?: number | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/dispatch": {
    post: {
      body: {
        domain?:
          "modelica" | "cfd" | "fea" | "monte-carlo" | "physics" | "polyglot" | "pscad" | "ifc" | "biochem" | undefined;
        name?: string | undefined;
        modelName?: string | undefined;
        engine?: "modelscript" | "omc" | undefined;
        profile?: string | undefined;
        sourceContent?: string | undefined;
        libraryName?: string | undefined;
        libraryVersion?: string | undefined;
        dependencies?:
          | Array<{
              name: string;
              version: string;
            }>
          | undefined;
        deck?:
          | {
              content: string;
              format: "cfg" | "inp";
            }
          | undefined;
        geometryPath?: string | undefined;
        geometryHash?: string | undefined;
        config?: Record<string, unknown> | undefined;
        experiment?:
          | {
              startTime?: number | undefined;
              stopTime?: number | undefined;
              interval?: number | undefined;
              numberOfIntervals?: number | undefined;
              tolerance?: number | undefined;
            }
          | undefined;
        parameters?: Record<string, unknown> | undefined;
        monteCarlo?:
          | {
              samples: number;
              seed?: number | undefined;
            }
          | undefined;
      };
      responses: {
        202: {
          jobId: string;
          dbJobId: number | null;
          status: string;
          profile: string;
          lockfile?:
            | {
                $schema: string;
                lockfileVersion: number;
                name: string;
                version: string;
                generatedAt: string;
                rootIntegrity: string;
                lockfileIntegrity: string;
                compiler: {
                  engine: string;
                  version: string;
                };
              }
            | undefined;
          streamUrl: string;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          jobs: Array<{
            jobId: string;
            dbJobId?: number | null | undefined;
            domain: string;
            name: string;
            profile: string;
            status: string;
            startTime: number;
            endTime?: number | undefined;
            costCredits?: number | undefined;
            error?: string | undefined;
          }>;
          total: number;
          limit: number;
          offset: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        domain?:
          "modelica" | "cfd" | "fea" | "monte-carlo" | "physics" | "polyglot" | "pscad" | "ifc" | "biochem" | undefined;
        name?: string | undefined;
        modelName?: string | undefined;
        engine?: "modelscript" | "omc" | undefined;
        profile?: string | undefined;
        sourceContent?: string | undefined;
        libraryName?: string | undefined;
        libraryVersion?: string | undefined;
        dependencies?:
          | Array<{
              name: string;
              version: string;
            }>
          | undefined;
        deck?:
          | {
              content: string;
              format: "cfg" | "inp";
            }
          | undefined;
        geometryPath?: string | undefined;
        geometryHash?: string | undefined;
        config?: Record<string, unknown> | undefined;
        experiment?:
          | {
              startTime?: number | undefined;
              stopTime?: number | undefined;
              interval?: number | undefined;
              numberOfIntervals?: number | undefined;
              tolerance?: number | undefined;
            }
          | undefined;
        parameters?: Record<string, unknown> | undefined;
        monteCarlo?:
          | {
              samples: number;
              seed?: number | undefined;
            }
          | undefined;
      };
      responses: {
        202: {
          jobId: string;
          dbJobId: number | null;
          status: string;
          profile: string;
          lockfile?:
            | {
                $schema: string;
                lockfileVersion: number;
                name: string;
                version: string;
                generatedAt: string;
                rootIntegrity: string;
                lockfileIntegrity: string;
                compiler: {
                  engine: string;
                  version: string;
                };
              }
            | undefined;
          streamUrl: string;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          jobId: string;
          domain: string;
          name: string;
          profile: string;
          status: string;
          elapsedSeconds: number;
          startTime: number;
          endTime?: number | undefined;
          usage?:
            | {
                wallClockSeconds: number;
                cpuCoreSeconds: number;
                peakMemoryMb: number;
                gpuSeconds?: number | undefined;
                costCredits: number;
                nativeJobId?: string | undefined;
                exitCode?: number | undefined;
                suspiciousActivity?: string | undefined;
                networkIsolationEnforced?: boolean | undefined;
                sandboxRuntime?: string | undefined;
              }
            | undefined;
          lockfile?:
            | {
                $schema: string;
                lockfileVersion: number;
                name: string;
                version: string;
                generatedAt: string;
                rootIntegrity: string;
                lockfileIntegrity: string;
                compiler: {
                  engine: string;
                  version: string;
                };
              }
            | undefined;
          error?: string | undefined;
          hasResult: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs/{id}/cancel": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs/{id}/events": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs/{id}/lockfile": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          $schema: string;
          lockfileVersion: number;
          name: string;
          version: string;
          generatedAt: string;
          rootIntegrity: string;
          lockfileIntegrity: string;
          compiler: {
            engine: string;
            version: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs/{id}/logs": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          jobId: string;
          status: string;
          logs: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs/{id}/result": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/jobs/{id}/retry": {
    post: {
      params: {
        id: string;
      };
      responses: {
        202: {
          success: boolean;
          jobId: string;
          previousJobId: string;
          status: string;
          streamUrl: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cloud/profiles": {
    get: {
      responses: {
        200: {
          profiles: Array<{
            id: string;
            name: string;
            description: string;
            partition: string;
            cpus: number;
            memoryMb: number;
            gpus?: number | undefined;
            gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
            tasksPerNode?: number | undefined;
            nodes?: number | undefined;
            costCreditsPerHour: number;
            maxWallClockMinutes?: number | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/compliance/airgap": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/compliance/airgap/self-test": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/compliance/policy": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/compliance/readiness": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/components": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/corpus/build": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/corpus/contributors/{username}": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/corpus/mixture/preview": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/corpus/releases": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/corpus/releases/{id}/export": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/eval": {
    post: {
      body: {
        sessionId?: string | undefined;
        fmuId?: string | undefined;
        parameters?: Record<string, number> | undefined;
        objective?: string | undefined;
        stopTime?: number | undefined;
        stepSize?: number | undefined;
      };
      responses: {
        200: {
          ok: boolean;
          score: number;
          loss: number;
          objective?: string | undefined;
          value: number;
          outputs: Record<string, number>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions": {
    get: {
      responses: {
        200: {
          sessions: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/couplings": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/participants": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/participants/fmu": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/participants/{pid}": {
    delete: {
      params: {
        id: string;
        pid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/pause": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/resume": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/start": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/sessions/{id}/stop": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/cosim/ssp/import": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/curation/clusters": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/curation/clusters/run": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/curation/clusters/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/curation/clusters/{id}/dismiss": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/curation/clusters/{id}/merge": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/curation/clusters/{id}/promote-rlvr": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/curation/clusters/{id}/publish": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/dev/reset": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/diagram": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/editor-snippets": {
    post: {
      body: {
        code: string;
        dialect?: string | undefined;
        lang?: string | undefined;
        title?: string | undefined;
        view?: string | undefined;
        payload?: Record<string, unknown> | undefined;
      };
      responses: {
        201: {
          id: string;
          dialect: string;
          title: string | null;
          view: string;
          embedUrl: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/editor-snippets/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          id: string;
          dialect: string;
          code: string;
          title: string | null;
          view: string;
          payload: Record<string, unknown>;
          created_at: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/capabilities": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/ci-tokens/exchange-oidc": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/ci-tokens/mint": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/ci-tokens/verify": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/collab/status": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/compliance/attest": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/compliance/verify-attestation": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/compliance/verify-attestation-chain": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/desktop/authorize-blackbox": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/desktop/compliance": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/hil/authorize": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/license/status": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/ee/plm/authorize": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/embed.js": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/federation/media-proxy": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/federation/resolve": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/flags": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/fmus": {
    get: {
      responses: {
        200: {
          fmus: Array<{
            id: string;
            filename: string;
            modelName: string;
            supportsCoSimulation: boolean;
            variableCount: number;
            sizeBytes: number;
            uploadedAt: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/fmus/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/fmus/{id}/description": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/fmus/{id}/download": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/fmus/{id}/variables": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/issues": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Array<{
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          author: {
            name: string;
            avatar_url: string | null;
          };
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      body: {
        title?: string | undefined;
        description?: string | undefined;
      };
      responses: {
        200: {
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          author: {
            name: string;
            avatar_url: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/merge_requests": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Array<{
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          source_branch: string;
          target_branch: string;
          web_url?: string | undefined;
          sha?: string | undefined;
          target_sha?: string | undefined;
          commits_ahead?: number | undefined;
          author: {
            name: string;
            avatar_url: string | null;
          };
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      body: {
        title: string;
        description?: string | undefined;
        source_branch: string;
        target_branch: string;
      };
      responses: {
        201: {
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          source_branch: string;
          target_branch: string;
          web_url?: string | undefined;
          sha?: string | undefined;
          target_sha?: string | undefined;
          commits_ahead?: number | undefined;
          author: {
            name: string;
            avatar_url: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/merge_requests/{iid}/file_blobs": {
    get: {
      params: {
        id: string;
        iid: string;
      };
      query: {
        path?: string | undefined;
      };
      responses: {
        200: {
          path: string;
          oldContent: string;
          newContent: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/pipelines": {
    get: {
      params: {
        id: string;
      };
      query: {
        ref?: string | undefined;
      };
      responses: {
        200: Array<{
          id: number;
          iid: number;
          project_id: number;
          sha: string;
          ref: string;
          status: string;
          source: string;
          created_at: string;
          updated_at: string;
          web_url: string;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/pipelines/{pipeline_id}/jobs": {
    get: {
      params: {
        id: string;
        pipeline_id: string;
      };
      responses: {
        200: Array<{
          id: number;
          status: string;
          stage: string;
          name: string;
          ref: string;
          tag: boolean;
          coverage: string | null;
          allow_failure: boolean;
          created_at: string;
          started_at: string;
          finished_at: string;
          duration: number;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/repository/commits": {
    get: {
      params: {
        id: string;
      };
      query: {
        ref_name?: string | undefined;
      };
      responses: {
        200: Array<{
          id: string;
          short_id: string;
          title: string;
          created_at: string;
          author_name: string;
          author_email?: string | undefined;
          message: string;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/repository/files/{file_path}/raw": {
    get: {
      params: {
        id: string;
        file_path: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/git/projects/{id}/repository/tree": {
    get: {
      params: {
        id: string;
      };
      query: {
        ref?: string | undefined;
        path?: string | undefined;
      };
      responses: {
        200: Array<{
          id: string;
          name: string;
          type: "tree" | "blob" | "commit";
          path: string;
          mode?: string | undefined;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/issues": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Array<{
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          author: {
            name: string;
            avatar_url: string | null;
          };
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      body: {
        title?: string | undefined;
        description?: string | undefined;
      };
      responses: {
        200: {
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          author: {
            name: string;
            avatar_url: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/merge_requests": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: Array<{
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          source_branch: string;
          target_branch: string;
          web_url?: string | undefined;
          sha?: string | undefined;
          target_sha?: string | undefined;
          commits_ahead?: number | undefined;
          author: {
            name: string;
            avatar_url: string | null;
          };
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      body: {
        title: string;
        description?: string | undefined;
        source_branch: string;
        target_branch: string;
      };
      responses: {
        201: {
          id: number;
          iid: number;
          project_id: number;
          title: string;
          description: string;
          state: string;
          created_at: string;
          updated_at: string;
          source_branch: string;
          target_branch: string;
          web_url?: string | undefined;
          sha?: string | undefined;
          target_sha?: string | undefined;
          commits_ahead?: number | undefined;
          author: {
            name: string;
            avatar_url: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/merge_requests/{iid}/file_blobs": {
    get: {
      params: {
        id: string;
        iid: string;
      };
      query: {
        path?: string | undefined;
      };
      responses: {
        200: {
          path: string;
          oldContent: string;
          newContent: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/pipelines": {
    get: {
      params: {
        id: string;
      };
      query: {
        ref?: string | undefined;
      };
      responses: {
        200: Array<{
          id: number;
          iid: number;
          project_id: number;
          sha: string;
          ref: string;
          status: string;
          source: string;
          created_at: string;
          updated_at: string;
          web_url: string;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/pipelines/{pipeline_id}/jobs": {
    get: {
      params: {
        id: string;
        pipeline_id: string;
      };
      responses: {
        200: Array<{
          id: number;
          status: string;
          stage: string;
          name: string;
          ref: string;
          tag: boolean;
          coverage: string | null;
          allow_failure: boolean;
          created_at: string;
          started_at: string;
          finished_at: string;
          duration: number;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/repository/commits": {
    get: {
      params: {
        id: string;
      };
      query: {
        ref_name?: string | undefined;
      };
      responses: {
        200: Array<{
          id: string;
          short_id: string;
          title: string;
          created_at: string;
          author_name: string;
          author_email?: string | undefined;
          message: string;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/repository/files/{file_path}/raw": {
    get: {
      params: {
        id: string;
        file_path: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/gitlab/projects/{id}/repository/tree": {
    get: {
      params: {
        id: string;
      };
      query: {
        ref?: string | undefined;
        path?: string | undefined;
      };
      responses: {
        200: Array<{
          id: string;
          name: string;
          type: "tree" | "blob" | "commit";
          path: string;
          mode?: string | undefined;
        }>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/grid-gatekeeper/evaluate": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/grid-gatekeeper/health": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/replay": {
    post: {
      body: {
        sessionId: string;
        from?: string | undefined;
        to?: string | undefined;
        speedFactor?: number | undefined;
      };
      responses: {
        200: {
          ok: boolean;
          replayId: string;
          sessionId: string;
          speedFactor: number;
          state: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/replay/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/replay/{id}/pause": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/replay/{id}/resume": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/replay/{id}/stop": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/sessions": {
    get: {
      responses: {
        200: {
          sessions: Array<{
            id: string;
            startTime: string | null;
            stopTime: string | null;
            state: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/sessions/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/telemetry": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/telemetry/aggregate": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/historian/telemetry/latest": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/balance": {
    get: {
      responses: {
        200: {
          userId?: number | undefined;
          creditBalance: number;
          tier?: string | undefined;
          totalSpent?: number | undefined;
          totalJobs?: number | undefined;
          totalCpuSeconds?: number | undefined;
          totalGpuSeconds?: number | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/cluster/status": {
    get: {
      responses: {
        200: {
          backend: string;
          connected: boolean;
          latencyMs: number;
          version?: string | undefined;
          stagingBackend: string;
          partitions: Array<Record<string, unknown>>;
          nodesCount: number;
          nodes: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          jobs: Array<{
            jobId: string;
            dbJobId?: number | null | undefined;
            domain: string;
            name: string;
            profile: string;
            status: string;
            startTime: number;
            endTime?: number | undefined;
            costCredits?: number | undefined;
            error?: string | undefined;
          }>;
          total: number;
          limit: number;
          offset: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        domain?:
          "modelica" | "cfd" | "fea" | "monte-carlo" | "physics" | "polyglot" | "pscad" | "ifc" | "biochem" | undefined;
        name?: string | undefined;
        modelName?: string | undefined;
        engine?: "modelscript" | "omc" | undefined;
        profile?: string | undefined;
        sourceContent?: string | undefined;
        libraryName?: string | undefined;
        libraryVersion?: string | undefined;
        dependencies?:
          | Array<{
              name: string;
              version: string;
            }>
          | undefined;
        deck?:
          | {
              content: string;
              format: "cfg" | "inp";
            }
          | undefined;
        geometryPath?: string | undefined;
        geometryHash?: string | undefined;
        config?: Record<string, unknown> | undefined;
        experiment?:
          | {
              startTime?: number | undefined;
              stopTime?: number | undefined;
              interval?: number | undefined;
              numberOfIntervals?: number | undefined;
              tolerance?: number | undefined;
            }
          | undefined;
        parameters?: Record<string, unknown> | undefined;
        monteCarlo?:
          | {
              samples: number;
              seed?: number | undefined;
            }
          | undefined;
      };
      responses: {
        202: {
          jobId: string;
          dbJobId: number | null;
          status: string;
          profile: string;
          lockfile?:
            | {
                $schema: string;
                lockfileVersion: number;
                name: string;
                version: string;
                generatedAt: string;
                rootIntegrity: string;
                lockfileIntegrity: string;
                compiler: {
                  engine: string;
                  version: string;
                };
              }
            | undefined;
          streamUrl: string;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          jobId: string;
          domain: string;
          name: string;
          profile: string;
          status: string;
          elapsedSeconds: number;
          startTime: number;
          endTime?: number | undefined;
          usage?:
            | {
                wallClockSeconds: number;
                cpuCoreSeconds: number;
                peakMemoryMb: number;
                gpuSeconds?: number | undefined;
                costCredits: number;
                nativeJobId?: string | undefined;
                exitCode?: number | undefined;
                suspiciousActivity?: string | undefined;
                networkIsolationEnforced?: boolean | undefined;
                sandboxRuntime?: string | undefined;
              }
            | undefined;
          lockfile?:
            | {
                $schema: string;
                lockfileVersion: number;
                name: string;
                version: string;
                generatedAt: string;
                rootIntegrity: string;
                lockfileIntegrity: string;
                compiler: {
                  engine: string;
                  version: string;
                };
              }
            | undefined;
          error?: string | undefined;
          hasResult: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs/{id}/cancel": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs/{id}/events": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs/{id}/lockfile": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          $schema: string;
          lockfileVersion: number;
          name: string;
          version: string;
          generatedAt: string;
          rootIntegrity: string;
          lockfileIntegrity: string;
          compiler: {
            engine: string;
            version: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs/{id}/logs": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          jobId: string;
          status: string;
          logs: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs/{id}/result": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/jobs/{id}/retry": {
    post: {
      params: {
        id: string;
      };
      responses: {
        202: {
          success: boolean;
          jobId: string;
          previousJobId: string;
          status: string;
          streamUrl: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/profiles": {
    get: {
      responses: {
        200: {
          profiles: Array<{
            id: string;
            name: string;
            description: string;
            partition: string;
            cpus: number;
            memoryMb: number;
            gpus?: number | undefined;
            gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
            tasksPerNode?: number | undefined;
            nodes?: number | undefined;
            costCreditsPerHour: number;
            maxWallClockMinutes?: number | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/hpc/upload": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instance/banner": {
    get: {
      responses: {
        200: {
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
          buildVersion: string;
          ingressMode: "direct" | "cloudflare";
          cloudflareTunnelConfigured: boolean;
          maintenanceMode: boolean;
          maintenanceLevel: "off" | "scheduled" | "read_only" | "lockdown";
          maintenanceEta: string;
          maintenanceStartedAt: string;
          announcementBanner: string;
          announcementLevel: "info" | "warning" | "critical";
          registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
          federationMode: "open" | "allowlist" | "disabled" | "mesh" | "consortium";
          waitlistEnabled: boolean;
          userInvitesEnabled: boolean;
          academicFastTrackEnabled: boolean;
          academicDomainPatterns: Array<string>;
          onboardingWizardEnabled: boolean;
          customTermsMarkdown: string;
          customPrivacyMarkdown: string;
          customCookiesMarkdown: string;
          legalPolicyMode: "append" | "override";
          legalJurisdiction: string;
          legalEffectiveDate: string;
          remoteContentRetentionDays: number;
          remoteMediaCacheRetentionDays: number;
          autoFilterAction: "cw" | "silence" | "quarantine";
          autoQuarantineReportThreshold: number;
          authorizedFetchEnabled: boolean;
          federatedTimelinePublic: boolean;
          domainBlocksPublic: boolean;
          rules: Array<{
            id: number;
            text: string;
            hint: string | null;
            category: string;
            sort_order: number;
            priority?: number | undefined;
            enabled?: number | undefined;
            is_active?: number | undefined;
            created_at: string;
            updated_at: string;
          }>;
          needsSetup: boolean;
          setupCompleted: boolean;
          subsystems: {
            coreApi: "operational" | "read_only" | "maintenance";
            packageRegistry: "operational" | "read_only" | "maintenance";
            cloudSolvers: "operational" | "paused";
            federationQueue: "operational" | "paused" | "disabled";
            wasmSandbox: "operational";
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instance/branding": {
    get: {
      responses: {
        200: {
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
          buildVersion: string;
          ingressMode: "direct" | "cloudflare";
          cloudflareTunnelConfigured: boolean;
          maintenanceMode: boolean;
          maintenanceLevel: "off" | "scheduled" | "read_only" | "lockdown";
          maintenanceEta: string;
          maintenanceStartedAt: string;
          announcementBanner: string;
          announcementLevel: "info" | "warning" | "critical";
          registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
          federationMode: "open" | "allowlist" | "disabled" | "mesh" | "consortium";
          waitlistEnabled: boolean;
          userInvitesEnabled: boolean;
          academicFastTrackEnabled: boolean;
          academicDomainPatterns: Array<string>;
          onboardingWizardEnabled: boolean;
          customTermsMarkdown: string;
          customPrivacyMarkdown: string;
          customCookiesMarkdown: string;
          legalPolicyMode: "append" | "override";
          legalJurisdiction: string;
          legalEffectiveDate: string;
          remoteContentRetentionDays: number;
          remoteMediaCacheRetentionDays: number;
          autoFilterAction: "cw" | "silence" | "quarantine";
          autoQuarantineReportThreshold: number;
          authorizedFetchEnabled: boolean;
          federatedTimelinePublic: boolean;
          domainBlocksPublic: boolean;
          rules: Array<{
            id: number;
            text: string;
            hint: string | null;
            category: string;
            sort_order: number;
            priority?: number | undefined;
            enabled?: number | undefined;
            is_active?: number | undefined;
            created_at: string;
            updated_at: string;
          }>;
          needsSetup: boolean;
          setupCompleted: boolean;
          subsystems: {
            coreApi: "operational" | "read_only" | "maintenance";
            packageRegistry: "operational" | "read_only" | "maintenance";
            cloudSolvers: "operational" | "paused";
            federationQueue: "operational" | "paused" | "disabled";
            wasmSandbox: "operational";
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instance/capabilities": {
    get: {
      responses: {
        200: {
          tier: string;
          edition: "ce" | "ee" | "fe";
          airgapEnforced: boolean;
          capabilities: {
            userInvites: boolean;
            waitlist: boolean;
            onboardingWizard: boolean;
            academicFastTrack: boolean;
            activityPubFederation: boolean;
            cloudSolvers: boolean;
            offlineSandbox: boolean;
            airgapEnforced: boolean;
            billing: boolean;
            caeCompute: boolean;
            cosimMqtt: boolean;
            timescaleHistorian: boolean;
            botAccounts: boolean;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instance/domain-blocks": {
    get: {
      responses: {
        200: {
          domainBlocks: Array<{
            domain: string;
            digest: string;
            severity: "silence" | "suspend";
            comment: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instance/peers": {
    get: {
      responses: {
        200: {
          peers: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instance/rules": {
    get: {
      responses: {
        200: {
          rules: Array<{
            id: number;
            text: string;
            hint: string | null;
            category: string;
            sort_order: number;
            priority?: number | undefined;
            enabled?: number | undefined;
            is_active?: number | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instances": {
    get: {
      query: {
        limit?: number | undefined;
        package?: string | undefined;
      };
      responses: {
        200: {
          instances: Array<{
            id: number;
            serial_number: string;
            package_id?: number | undefined;
            package_name?: string | undefined;
            version: string;
            commit_sha: string | null;
            variant: string | null;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        serialNumber: string;
        packageName: string;
        version: string;
        commitSha?: string | null | undefined;
        variant?: string | null | undefined;
        birthData?: Record<string, unknown> | null | undefined;
      };
      responses: {
        201: {
          id: number;
          instance?:
            | {
                id: number;
                serial_number: string;
                package_id: number;
                package_name: string;
                version: string;
                commit_sha: string | null;
                variant: string | null;
                birth_data: string | null;
                created_at: string;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instances/{serialNumber}": {
    get: {
      params: {
        serialNumber: string;
      };
      responses: {
        200: {
          id: number;
          serial_number: string;
          package_id: number;
          package_name: string;
          version: string;
          commit_sha: string | null;
          variant: string | null;
          birth_data: Record<string, unknown> | null;
          created_at: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/instances/{serialNumber}/twin": {
    get: {
      params: {
        serialNumber: string;
      };
      responses: {
        200: {
          instance: {
            id: number;
            serial_number: string;
            package_id: number;
            package_name: string;
            version: string;
            commit_sha: string | null;
            variant: string | null;
            birth_data: Record<string, unknown> | null;
            created_at: string;
          };
          design: {
            package_name: string;
            version: string;
            commit_sha: string | null;
            variant: string | null;
            manifest: Record<string, unknown> | null;
          };
          telemetry: {
            sessionCount: number;
            recentSessions: Array<Record<string, unknown>>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs": {
    get: {
      query: {
        limit?: number | undefined;
        offset?: number | undefined;
      };
      responses: {
        200: {
          jobs: Array<{
            id: number;
            name: string;
            status: string;
            type: string;
            repository_id: number | null;
            trigger_source: string | null;
            metadata: string | null;
            started_at: string;
            completed_at: string | null;
            compute_profile?: string | null | undefined;
            cpu_seconds?: number | null | undefined;
            peak_memory_mb?: number | null | undefined;
            gpu_seconds?: number | null | undefined;
            cost_credits?: number | null | undefined;
            user_id?: number | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/compatible-models": {
    get: {
      query: {
        templateSlug?: string | undefined;
        domain?: string | undefined;
        q?: string | undefined;
        limit?: number | undefined;
      };
      responses: {
        200: {
          models: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/inspect-model": {
    post: {
      body: {
        code?: string | undefined;
        modelNameHint?: string | undefined;
      };
      responses: {
        200: {
          modelName: string;
          parameters: Array<Record<string, unknown>>;
          observables: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/linked": {
    get: {
      query: {
        package?: string | undefined;
        packageName?: string | undefined;
        version?: string | undefined;
        artifact?: string | undefined;
        model?: string | undefined;
        domain?: string | undefined;
      };
      responses: {
        200: {
          bundledStudies: Array<Record<string, unknown>>;
          linkedTemplates: Array<Record<string, unknown>>;
          compatibleTemplates: Array<Record<string, unknown>>;
          linkedJobs: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/runs": {
    post: {
      params: {
        id: string;
      };
      body: {
        templateIdOrSlug?: string | undefined;
        templateSlug?: string | undefined;
        name?: string | undefined;
        modelId?: string | undefined;
        modelName?: string | undefined;
        modelDomain?: string | undefined;
        dialect?: string | undefined;
        modelCode?: string | undefined;
        code?: string | undefined;
        packageName?: string | null | undefined;
        packageVersion?: string | null | undefined;
        targetArtifact?: string | undefined;
        executionTarget?: string | undefined;
        computeProfile?: string | undefined;
        standardFormat?: string | undefined;
        inputs?: Record<string, unknown> | undefined;
        studyInputs?: Record<string, unknown> | undefined;
        parameterOverrides?: Record<string, number> | undefined;
        observables?: Array<string> | undefined;
        saveInstanceToPackage?: boolean | string | undefined;
        studyInstanceSource?: string | undefined;
      };
      responses: {
        200: {
          jobId: number;
          status: string;
          studyDefinition: Record<string, unknown>;
          model: Record<string, unknown>;
          studyInstance: Record<string, unknown>;
          results: Record<string, unknown>;
          studyResults: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/synthesize": {
    post: {
      params: {
        id: string;
      };
      body: {
        templateIdOrSlug?: string | undefined;
        templateSlug?: string | undefined;
        standardFormat?: string | undefined;
        modelId?: string | undefined;
        modelName?: string | undefined;
        modelDomain?: string | undefined;
        dialect?: string | undefined;
        modelCode?: string | undefined;
        packageName?: string | null | undefined;
        packageVersion?: string | null | undefined;
        executionTarget?: string | undefined;
        computeProfile?: string | undefined;
        presetId?: string | undefined;
        inputs?: Record<string, unknown> | undefined;
        studyInputs?: Record<string, unknown> | undefined;
        parameterOverrides?: Record<string, number> | undefined;
        observables?: Array<string> | undefined;
        saveInstanceToPackage?: string | undefined;
      };
      responses: {
        200: {
          studyDefinition: Record<string, unknown>;
          model: Record<string, unknown>;
          studyInstance: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/templates": {
    get: {
      query: {
        q?: string | undefined;
        sourceType?: string | undefined;
        standardFormat?: string | undefined;
        kind?: string | undefined;
        category?: string | undefined;
        domain?: string | undefined;
        target?: string | undefined;
      };
      responses: {
        200: {
          templates: Array<Record<string, unknown>>;
          studyDefinitions: Array<Record<string, unknown>>;
          facets: {
            bySource: Record<string, number>;
            byStandard: Record<string, number>;
            byKind: Record<string, number>;
            byCategory: Record<string, number>;
            byDomain: Record<string, number>;
            byTarget: Record<string, number>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        name?: string | undefined;
        slug?: string | undefined;
        description?: string | undefined;
        kind?: string | undefined;
        category?: string | undefined;
        standardFormat?: string | undefined;
        rawStandardContent?: string | undefined;
        filename?: string | undefined;
        packageName?: string | undefined;
        packageVersion?: string | undefined;
        tags?: Array<string> | undefined;
        modelContract?: Record<string, unknown> | undefined;
        inputs?: Array<Record<string, unknown>> | undefined;
        presets?: Array<Record<string, unknown>> | undefined;
        execution?: Record<string, unknown> | undefined;
        outputs?: Record<string, unknown> | undefined;
      };
      responses: {
        201: {
          id: number;
          slug: string;
          template: {
            id: number;
            name: string;
            slug: string;
            description: string;
            category: string;
            icon: string;
            config: string;
            studyDefinition: Record<string, unknown> | null;
          };
          studyDefinition: Record<string, unknown> | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/templates/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          template: Record<string, unknown>;
          studyDefinition: Record<string, unknown>;
          compatibleModels: Array<Record<string, unknown>>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/templates/{id}/run": {
    post: {
      params: {
        id: string;
      };
      body: {
        templateIdOrSlug?: string | undefined;
        templateSlug?: string | undefined;
        name?: string | undefined;
        modelId?: string | undefined;
        modelName?: string | undefined;
        modelDomain?: string | undefined;
        dialect?: string | undefined;
        modelCode?: string | undefined;
        code?: string | undefined;
        packageName?: string | null | undefined;
        packageVersion?: string | null | undefined;
        targetArtifact?: string | undefined;
        executionTarget?: string | undefined;
        computeProfile?: string | undefined;
        standardFormat?: string | undefined;
        inputs?: Record<string, unknown> | undefined;
        studyInputs?: Record<string, unknown> | undefined;
        parameterOverrides?: Record<string, number> | undefined;
        observables?: Array<string> | undefined;
        saveInstanceToPackage?: boolean | string | undefined;
        studyInstanceSource?: string | undefined;
      };
      responses: {
        200: {
          jobId: number;
          status: string;
          studyDefinition: Record<string, unknown>;
          model: Record<string, unknown>;
          studyInstance: Record<string, unknown>;
          results: Record<string, unknown>;
          studyResults: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/templates/{id}/synthesize": {
    post: {
      params: {
        id: string;
      };
      body: {
        templateIdOrSlug?: string | undefined;
        templateSlug?: string | undefined;
        standardFormat?: string | undefined;
        modelId?: string | undefined;
        modelName?: string | undefined;
        modelDomain?: string | undefined;
        dialect?: string | undefined;
        modelCode?: string | undefined;
        packageName?: string | null | undefined;
        packageVersion?: string | null | undefined;
        executionTarget?: string | undefined;
        computeProfile?: string | undefined;
        presetId?: string | undefined;
        inputs?: Record<string, unknown> | undefined;
        studyInputs?: Record<string, unknown> | undefined;
        parameterOverrides?: Record<string, number> | undefined;
        observables?: Array<string> | undefined;
        saveInstanceToPackage?: string | undefined;
      };
      responses: {
        200: {
          studyDefinition: Record<string, unknown>;
          model: Record<string, unknown>;
          studyInstance: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          job: Record<string, unknown>;
          steps: Array<Record<string, unknown>>;
          studyResults?: Record<string, unknown> | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/cancel": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/logs": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/rerun": {
    post: {
      params: {
        id: string;
      };
      body: {
        templateIdOrSlug?: string | undefined;
        templateSlug?: string | undefined;
        name?: string | undefined;
        modelId?: string | undefined;
        modelName?: string | undefined;
        modelDomain?: string | undefined;
        dialect?: string | undefined;
        modelCode?: string | undefined;
        code?: string | undefined;
        packageName?: string | null | undefined;
        packageVersion?: string | null | undefined;
        targetArtifact?: string | undefined;
        executionTarget?: string | undefined;
        computeProfile?: string | undefined;
        standardFormat?: string | undefined;
        inputs?: Record<string, unknown> | undefined;
        studyInputs?: Record<string, unknown> | undefined;
        parameterOverrides?: Record<string, number> | undefined;
        observables?: Array<string> | undefined;
        saveInstanceToPackage?: boolean | string | undefined;
        studyInstanceSource?: string | undefined;
      };
      responses: {
        200: {
          jobId: number;
          previousJobId: number;
          status: string;
          studyDefinition: Record<string, unknown>;
          model: Record<string, unknown>;
          studyInstance: Record<string, unknown>;
          results: Record<string, unknown>;
          studyResults: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/result": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/retry": {
    post: {
      params: {
        id: string;
      };
      responses: {
        202: {
          success: boolean;
          jobId: string;
          previousJobId: string;
          status: string;
          streamUrl?: string | undefined;
          studyDefinition?: Record<string, unknown> | undefined;
          model?: Record<string, unknown> | undefined;
          studyInstance?: Record<string, unknown> | undefined;
          results?: Record<string, unknown> | undefined;
          studyResults?: Record<string, unknown> | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/save-as-template": {
    post: {
      params: {
        id: string;
      };
      body: {
        name?: string | undefined;
        slug?: string | undefined;
        description?: string | undefined;
        packageName?: string | undefined;
        packageVersion?: string | undefined;
        standardFormat?: string | undefined;
        targetModel?: string | undefined;
        targetArtifact?: string | undefined;
      };
      responses: {
        201: {
          id: number;
          slug: string;
          studyDefinition: Record<string, unknown> | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/stream": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/jobs/{id}/study-instance": {
    get: {
      params: {
        id: string;
      };
      query: {
        download?: string | undefined;
        raw?: string | undefined;
      };
      responses: {
        200: {
          studyInstance: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries": {
    get: {
      query: {
        q?: string | undefined;
        author?: string | undefined;
        sort?: string | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
        mfgKind?: string | undefined;
        taxonomy?: string | undefined;
        trait?: string | undefined;
        material?: string | undefined;
        maxToleranceMm?: number | undefined;
        maxRoughnessUm?: number | undefined;
        target?: string | undefined;
        qualified?: string | undefined;
      };
      responses: {
        200: {
          packages: Array<{
            name: string;
            versions: Array<string>;
            latestVersion: string | null;
            profile: string;
            resourcesCount?: number | undefined;
            description?: string | undefined;
            license?: string | undefined;
            author?: string | undefined;
            scope?: string | undefined;
            publishedAt?: string | undefined;
            totalDownloads: number;
            downloads30d: number;
            downloads7d: number;
            dependentsCount: number;
            recommendationScore: number;
            recommendationReason?: string | undefined;
            isDeprecated: boolean;
            deprecationReason: string | null;
            isYanked: boolean;
            language: string;
            domains: Array<string>;
            manufacturing?:
              | {
                  kind: string;
                  taxonomy?: Array<string> | undefined;
                  provides?: Array<string> | undefined;
                  targets?: Array<string> | undefined;
                  certified?: boolean | undefined;
                  toleranceMinMm?: number | undefined;
                  roughnessMinUm?: number | undefined;
                  maxPowerKw?: number | undefined;
                  maxTempK?: number | undefined;
                  maxSpindleRpm?: number | undefined;
                  qualifiedMaterials?: Array<string> | undefined;
                }
              | undefined;
            jobStatus: {
              status: "pending" | "processing" | "completed" | "failed";
              classesProcessed?: number | undefined;
              error?: string | undefined;
            } | null;
          }>;
          total?: number | undefined;
          limit?: number | undefined;
          offset?: number | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/resolve-lockfile": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/transfers/pending": {
    get: {
      responses: {
        200: {
          transfers: Array<{
            id: number;
            package_name: string;
            from_user_id: number;
            to_user_id: number;
            status: string;
            created_at: string;
            resolved_at: string | null;
            from_username: string;
            to_username: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/transfers/{id}/accept": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/transfers/{id}/cancel": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      query: {
        includeYanked?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          versions: Array<string>;
          releases: Array<{
            version: string;
            isYanked: boolean;
            yankReason?: string | null | undefined;
            isDeprecated: boolean;
            deprecationReason?: string | null | undefined;
            publishedAt?: string | null | undefined;
          }>;
          kind?: string | undefined;
          spaceId?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/collaborators": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      responses: {
        200: {
          package: string;
          collaborators: Array<{
            library_name: string;
            user_id: number;
            username?: string | undefined;
            permission: "admin" | "write" | "read";
            created_at: string;
          }>;
          canManage: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        name: string;
        scope: string;
      };
      body: {
        username?: string | undefined;
        userId?: number | undefined;
        permission?: "admin" | "write" | "read" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/collaborators/{userId}": {
    delete: {
      params: {
        name: string;
        userId: string;
        scope: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/compare": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      query: {
        base?: string | undefined;
        head?: string | undefined;
      };
      responses: {
        200: {
          versionDelta: {
            base: string;
            head: string;
          };
          classes: {
            added: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            removed: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            modified: Array<{
              name: string;
              kind: string;
              parameterChanges: Array<Record<string, unknown>>;
            }>;
          };
          cadChanges: Array<{
            file: string;
            status: "added" | "removed" | "modified" | "unchanged";
            volumeDeltaPercent?: number | undefined;
          }>;
          parityDrift: Array<{
            className: string;
            parameter: string;
            oldUnit: string;
            newUnit: string;
            conversionHint?: string | undefined;
          }>;
          breakingChanges: Array<{
            category: "connector_incompatible" | "component_removed" | "causality_drift" | "class_removed";
            className: string;
            componentName?: string | undefined;
            message: string;
            severity: "breaking" | "warning";
          }>;
          vulnerabilities: {
            fixed: Array<Record<string, unknown>>;
            introduced: Array<Record<string, unknown>>;
            unresolved: Array<Record<string, unknown>>;
            current: Array<Record<string, unknown>>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/dependents": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          count: number;
          dependents: Array<{
            name: string;
            version: string;
            description: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/stats": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      query: {
        days?: number | undefined;
      };
      responses: {
        200: {
          name: string;
          totalDownloads: number;
          daily: Array<{
            date: string;
            downloads: number;
          }>;
          versionBreakdown: Record<string, number>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/transfer-ownership": {
    post: {
      params: {
        name: string;
        scope: string;
      };
      body: {
        targetUsername?: string | undefined;
        toUsername?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          transferId: number;
          package: string;
          toUser: string;
          status: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}": {
    delete: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          kind?: string | undefined;
          spaceId?: string | undefined;
          description?: string | null | undefined;
          license?: string | undefined;
          author?: string | undefined;
          profile?: string | undefined;
          resourcesCount?: number | undefined;
          resources?: Array<Record<string, unknown>> | undefined;
          modelicaVersion?: string | null | undefined;
          size: number;
          sha256?: string | undefined;
          fileCount?: number | undefined;
          files?:
            | Array<{
                path: string;
                size: number;
              }>
            | undefined;
          homepage?: string | undefined;
          contentHash?: string | undefined;
          signature?: string | undefined;
          publishedAt?: string | null | undefined;
          domain?: string | undefined;
          tier?: string | undefined;
          upstream?: Record<string, unknown> | undefined;
          isDeprecated?: boolean | undefined;
          deprecationReason?: string | null | undefined;
          isYanked?: boolean | undefined;
          yankReason?: string | null | undefined;
          yankedAt?: string | null | undefined;
          canManage?: boolean | undefined;
          oidcIssuer?: string | undefined;
          oidcSubject?: string | undefined;
          oidcRepository?: string | undefined;
          oidcWorkflowRef?: string | undefined;
          oidcRunId?: string | undefined;
          vulnerabilitiesCount?: number | undefined;
          vulnerabilities?: Array<Record<string, unknown>> | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/archive.zip": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/audit": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/cad-mesh/{path}": {
    get: {
      params: {
        path: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/classes": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        kind?: string | undefined;
        q?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          classes: Array<{
            class_name: string;
            class_kind: string;
            description: string | null;
            documentation?: string | null | undefined;
            icon_hash?: string | null | undefined;
            diagram_hash?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/classes/{className}": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          className: string;
          classKind: string;
          description: string | null;
          documentation: string | null;
          iconHash: string | null;
          diagramHash: string | null;
          extends: Array<string>;
          components: Array<{
            component_name: string;
            type_name: string;
            description: string | null;
            causality: string | null;
            variability: string | null;
            modifiers: Array<{
              modifier_name: string;
              modifier_value: string | null;
            }>;
          }>;
          sourceFile: string | null;
          sourceCode: string | null;
          equations: Array<string>;
          sysmlConfig?: Record<string, unknown> | undefined;
          cadResourceUrl?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/classes/{className}/diagram.svg": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/classes/{className}/icon.svg": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/deprecate": {
    delete: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
          deprecationReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/download": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/export/aasx": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/export/datapackage": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/export/kpar": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/export/lockfile": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/export/okh": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/files": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        stream?: string | undefined;
        tree?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          primaryFile?: string | undefined;
          files: Record<string, string>;
          tree?:
            | Array<{
                path: string;
                rawPath: string;
                size: number;
              }>
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/icons": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          icons: Record<string, string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/index.msidx": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/lockfile": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/logs/stream": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/lsp-bundle": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/manifest": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        lens?: "npm" | "aas" | "okh" | "kpar" | "datapackage" | "lockfile" | undefined;
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/memos": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        keys?: string | undefined;
      };
      responses: {
        200: {
          memos: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/provenance.intoto.jsonl": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/provenance.json": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/rdf": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/resources/{path}": {
    get: {
      params: {
        path: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/salsa-index.db": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/sbom.json": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/status": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          status: "pending" | "processing" | "completed" | "failed";
          error?: string | undefined;
          resultPath?: string | undefined;
          classesProcessed?: number | undefined;
          logs?: Array<string> | undefined;
          profile?: string | undefined;
          retried?: boolean | undefined;
          degraded?: boolean | undefined;
          usage?:
            | {
                wallClockSeconds: number;
                cpuCoreSeconds: number;
                peakMemoryMb: number;
                gpuSeconds?: number | undefined;
                costCredits: number;
                nativeJobId?: string | undefined;
                exitCode?: number | undefined;
                suspiciousActivity?: "potential_cryptomining" | "timeout" | "credit_exhausted" | undefined;
                networkIsolationEnforced?: boolean | undefined;
                sandboxRuntime?: string | undefined;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/symbols.bin": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/unyank": {
    post: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{name}/{version}/yank": {
    post: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
          yankReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      query: {
        includeYanked?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          versions: Array<string>;
          releases: Array<{
            version: string;
            isYanked: boolean;
            yankReason?: string | null | undefined;
            isDeprecated: boolean;
            deprecationReason?: string | null | undefined;
            publishedAt?: string | null | undefined;
          }>;
          kind?: string | undefined;
          spaceId?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/collaborators": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      responses: {
        200: {
          package: string;
          collaborators: Array<{
            library_name: string;
            user_id: number;
            username?: string | undefined;
            permission: "admin" | "write" | "read";
            created_at: string;
          }>;
          canManage: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        scope: string;
        name: string;
      };
      body: {
        username?: string | undefined;
        userId?: number | undefined;
        permission?: "admin" | "write" | "read" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/collaborators/{userId}": {
    delete: {
      params: {
        scope: string;
        name: string;
        userId: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/compare": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      query: {
        base?: string | undefined;
        head?: string | undefined;
      };
      responses: {
        200: {
          versionDelta: {
            base: string;
            head: string;
          };
          classes: {
            added: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            removed: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            modified: Array<{
              name: string;
              kind: string;
              parameterChanges: Array<Record<string, unknown>>;
            }>;
          };
          cadChanges: Array<{
            file: string;
            status: "added" | "removed" | "modified" | "unchanged";
            volumeDeltaPercent?: number | undefined;
          }>;
          parityDrift: Array<{
            className: string;
            parameter: string;
            oldUnit: string;
            newUnit: string;
            conversionHint?: string | undefined;
          }>;
          breakingChanges: Array<{
            category: "connector_incompatible" | "component_removed" | "causality_drift" | "class_removed";
            className: string;
            componentName?: string | undefined;
            message: string;
            severity: "breaking" | "warning";
          }>;
          vulnerabilities: {
            fixed: Array<Record<string, unknown>>;
            introduced: Array<Record<string, unknown>>;
            unresolved: Array<Record<string, unknown>>;
            current: Array<Record<string, unknown>>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/dependents": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      responses: {
        200: {
          name: string;
          count: number;
          dependents: Array<{
            name: string;
            version: string;
            description: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/stats": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      query: {
        days?: number | undefined;
      };
      responses: {
        200: {
          name: string;
          totalDownloads: number;
          daily: Array<{
            date: string;
            downloads: number;
          }>;
          versionBreakdown: Record<string, number>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/transfer-ownership": {
    post: {
      params: {
        scope: string;
        name: string;
      };
      body: {
        targetUsername?: string | undefined;
        toUsername?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          transferId: number;
          package: string;
          toUser: string;
          status: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}": {
    delete: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          kind?: string | undefined;
          spaceId?: string | undefined;
          description?: string | null | undefined;
          license?: string | undefined;
          author?: string | undefined;
          profile?: string | undefined;
          resourcesCount?: number | undefined;
          resources?: Array<Record<string, unknown>> | undefined;
          modelicaVersion?: string | null | undefined;
          size: number;
          sha256?: string | undefined;
          fileCount?: number | undefined;
          files?:
            | Array<{
                path: string;
                size: number;
              }>
            | undefined;
          homepage?: string | undefined;
          contentHash?: string | undefined;
          signature?: string | undefined;
          publishedAt?: string | null | undefined;
          domain?: string | undefined;
          tier?: string | undefined;
          upstream?: Record<string, unknown> | undefined;
          isDeprecated?: boolean | undefined;
          deprecationReason?: string | null | undefined;
          isYanked?: boolean | undefined;
          yankReason?: string | null | undefined;
          yankedAt?: string | null | undefined;
          canManage?: boolean | undefined;
          oidcIssuer?: string | undefined;
          oidcSubject?: string | undefined;
          oidcRepository?: string | undefined;
          oidcWorkflowRef?: string | undefined;
          oidcRunId?: string | undefined;
          vulnerabilitiesCount?: number | undefined;
          vulnerabilities?: Array<Record<string, unknown>> | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/archive.zip": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/audit": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/cad-mesh/{path}": {
    get: {
      params: {
        path: string;
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/classes": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        kind?: string | undefined;
        q?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          classes: Array<{
            class_name: string;
            class_kind: string;
            description: string | null;
            documentation?: string | null | undefined;
            icon_hash?: string | null | undefined;
            diagram_hash?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/classes/{className}": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          className: string;
          classKind: string;
          description: string | null;
          documentation: string | null;
          iconHash: string | null;
          diagramHash: string | null;
          extends: Array<string>;
          components: Array<{
            component_name: string;
            type_name: string;
            description: string | null;
            causality: string | null;
            variability: string | null;
            modifiers: Array<{
              modifier_name: string;
              modifier_value: string | null;
            }>;
          }>;
          sourceFile: string | null;
          sourceCode: string | null;
          equations: Array<string>;
          sysmlConfig?: Record<string, unknown> | undefined;
          cadResourceUrl?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/classes/{className}/diagram.svg": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/classes/{className}/icon.svg": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/deprecate": {
    delete: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
          deprecationReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/download": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/export/aasx": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/export/datapackage": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/export/kpar": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/export/lockfile": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/export/okh": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/files": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        stream?: string | undefined;
        tree?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          primaryFile?: string | undefined;
          files: Record<string, string>;
          tree?:
            | Array<{
                path: string;
                rawPath: string;
                size: number;
              }>
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/icons": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          icons: Record<string, string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/index.msidx": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/lockfile": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/logs/stream": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/lsp-bundle": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/manifest": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        lens?: "npm" | "aas" | "okh" | "kpar" | "datapackage" | "lockfile" | undefined;
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/memos": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        keys?: string | undefined;
      };
      responses: {
        200: {
          memos: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/provenance.intoto.jsonl": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/provenance.json": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/rdf": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/resources/{path}": {
    get: {
      params: {
        path: string;
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/salsa-index.db": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/sbom.json": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/status": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          status: "pending" | "processing" | "completed" | "failed";
          error?: string | undefined;
          resultPath?: string | undefined;
          classesProcessed?: number | undefined;
          logs?: Array<string> | undefined;
          profile?: string | undefined;
          retried?: boolean | undefined;
          degraded?: boolean | undefined;
          usage?:
            | {
                wallClockSeconds: number;
                cpuCoreSeconds: number;
                peakMemoryMb: number;
                gpuSeconds?: number | undefined;
                costCredits: number;
                nativeJobId?: string | undefined;
                exitCode?: number | undefined;
                suspiciousActivity?: "potential_cryptomining" | "timeout" | "credit_exhausted" | undefined;
                networkIsolationEnforced?: boolean | undefined;
                sandboxRuntime?: string | undefined;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/symbols.bin": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/unyank": {
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/libraries/{scope}/{name}/{version}/yank": {
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
          yankReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/mcp": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/mcp/messages": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/mcp/sse": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/chunks": {
    get: {
      query: {
        sourceKind?: string | undefined;
        dialect?: string | undefined;
        modalityKind?: string | undefined;
        embeddingModelId?: string | undefined;
        search?: string | undefined;
        formalVerified?: boolean | undefined;
        isQuarantined?: boolean | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
      };
      responses: {
        200: {
          chunks: Array<{
            chunkId: string;
            sourceKind: "package-doc" | "package-symbol" | "owl2-axiom" | "social-post" | "rlhf-verified-fix";
            sourceUri: string;
            packageName: string | null;
            packageVersion: string | null;
            dialect: string;
            tenantScope: "public" | "org" | "project-private";
            formalVerified: boolean;
            isQuarantined: boolean;
            embeddingModelId: string;
            modalityKind: "code" | "cad" | "wam" | "ontology" | "social";
            authorUserId: number | null;
            symbolTags: Array<string>;
            contentPreview: string;
            independentReproductions: number;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/chunks/{chunkId}": {
    delete: {
      params: {
        chunkId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/chunks/{chunkId}/quarantine": {
    post: {
      params: {
        chunkId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/compact": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/datasets": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/datasets/compile": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/datasets/shards": {
    get: {
      query: {
        recipeName?: string | undefined;
        dialect?: string | undefined;
        datasetKind?: string | undefined;
        includePrivate?: boolean | undefined;
        spaceId?: string | undefined;
      };
      responses: {
        200: {
          shards: Array<{
            shardId: string;
            recipeName: string;
            recipeVersion: string;
            datasetKind: "dataset-pretrain" | "dataset-posttrain" | "training-recipe" | "memory-shard";
            dialect: string;
            mMin: number;
            mMax: number;
            exampleCount: number;
            byteSize: number;
            tenantScope: "public" | "org" | "project-private";
            spaceId?: string | null | undefined;
            originNode?: string | undefined;
            signerPubkey?: string | undefined;
            memoryContract?:
              | {
                  embedderId: string;
                  embedderHash: string;
                  dimension: number;
                  quantization: "int8-diskann" | "pq-diskann" | "fp16-diskann";
                  sourcePackages: Array<{
                    originNode: string;
                    packageName: string;
                    version: string;
                    signerPubkey: string;
                    gitSha?: string | undefined;
                  }>;
                }
              | null
              | undefined;
            provenance: Record<string, unknown>;
            downloadUrl: string;
            createdAt: string;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/datasets/shards/{shardId}": {
    get: {
      params: {
        shardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/federated/attest": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/federated/peers": {
    delete: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/federated/query": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/federated/sign-manifest": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/federated/verify-manifest": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/index/git-diff": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/index/social": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/leaderboards": {
    get: {
      query: {
        domain?: string | undefined;
        parameterScale?: string | undefined;
      };
      responses: {
        200: {
          entries: Array<{
            rank: number;
            recipeName: string;
            recipeVersion: string;
            releaseId: string;
            domain: string;
            dialects: Array<string>;
            parameterScale: string;
            passAt1: number;
            gate1To4PassRate: number;
            score: number;
            efficiencyAdjustedScore: number;
            independentReproductions: number;
            shardCount: number;
            totalExamples: number;
            createdAt: string;
          }>;
          total: number;
          rankingFormula: string;
          filters: {
            domain: string | null;
            parameterScale: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/query": {
    post: {
      body: {
        mode?: "latent" | "hybrid" | undefined;
        latentVector?: Array<number> | undefined;
        embedderId?: string | undefined;
        embedderHash?: string | undefined;
        textQuery?: string | undefined;
        packagePins?: Record<string, string> | undefined;
        memoryPins?:
          | Array<{
              originNode: string;
              packageName: string;
              version: string;
              signerPubkey: string;
              gitSha?: string | undefined;
            }>
          | undefined;
        dialects?: Array<string> | undefined;
        includeSocialPosts?: boolean | undefined;
        topK?: number | undefined;
        tenantScope?: "public" | "org" | "project-private" | undefined;
      };
      responses: {
        200: {
          backend: "diskann";
          embedderId?: string | undefined;
          latencyMs: number;
          chunks: Array<{
            chunkId: string;
            sourceKind: "package-doc" | "package-symbol" | "owl2-axiom" | "social-post" | "rlhf-verified-fix";
            sourceUri: string;
            originNode?: string | undefined;
            packageName?: string | undefined;
            packageVersion?: string | undefined;
            dialect?: string | undefined;
            score: number;
            content: string;
            formalVerified: boolean;
            symbolTags: Array<string>;
          }>;
          shardCompatibility?:
            | {
                compatibleShards: Array<{
                  shardId: string;
                  packageName: string;
                  version: string;
                  originNode: string;
                  embedderId: string;
                }>;
                incompatibleShards: Array<{
                  shardId: string;
                  packageName: string;
                  version: string;
                  originNode: string;
                  signerPubkey: string;
                  reasons: Array<string>;
                }>;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/memory/stats": {
    get: {
      responses: {
        200: {
          backend: "diskann";
          vectorDim: number;
          activeEmbeddingModelId: string;
          totalChunks: number;
          quarantinedChunks: number;
          formalVerifiedChunks: number;
          ramInt8Bytes: number;
          nvmeFp32Bytes: number;
          deadSlotBytes: number;
          maxVamanaDegree: number;
          bySourceKind: Record<string, number>;
          byModality: Record<string, number>;
          byEmbeddingModel: Record<string, number>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/models": {
    get: {
      query: {
        spaceId?: string | undefined;
        space_id?: string | undefined;
        kind?: string | undefined;
        promotionStage?: string | undefined;
        promotion_stage?: string | undefined;
        name?: string | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
      };
      responses: {
        200: {
          models: Array<{
            id: number;
            name: string;
            version: string;
            kind: "model-core" | "lora-adapter" | "projection-head";
            baseModelRef: string | null;
            recipeName: string | null;
            recipeVersion: string | null;
            promotionStage: "draft" | "staging" | "production" | "deprecated";
            parameterScale: string | null;
            loraRank: number | null;
            projectionLayerIndex: number | null;
            retrieverEmbeddingDim: number | null;
            memoryContract: Record<string, unknown> | null;
            evalReport: {
              promoted: boolean;
              totalCases: number;
              formalGatePassRate: number;
              nonTrivialPassRate: number;
              rewardHackingRate: number;
              diskAnnRecallAtK: number;
              calibration: {
                ece: number;
                meanSpreadOnErrors: number;
                meanSpreadOnValid: number;
                separationGap: number;
                sampleCount: number;
              };
              failureReasons: Array<string>;
              perCase: Array<{
                caseId: string;
                formalPassed: boolean;
                behavioralPassed: boolean;
                rewardHacking: boolean;
                rewardHackingReasons: Array<string>;
                outputSpreadDeltaT: number;
              }>;
            } | null;
            zonotopeCert: Record<string, unknown> | null;
            ed25519Proof: {
              attestation: Record<string, unknown>;
              proof: {
                type: "DataIntegrityProof";
                cryptosuite: "eddsa-jcs-2022";
                created: string;
                verificationMethod: string;
                proofPurpose: "assertionMethod";
                publicKeyMultibase: string;
                publicKeyPem: string;
                payloadSha256: string;
                proofValue: string;
              };
            } | null;
            weightSha256: string | null;
            weightBytes: number | null;
            storageKey: string | null;
            weightsDownloadUrl: string | null;
            createdBy: number | null;
            createdAt: string;
            updatedAt: string;
            spaceId: string | null;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/models/{name}/{version}": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: {
          model: {
            id: number;
            name: string;
            version: string;
            kind: "model-core" | "lora-adapter" | "projection-head";
            baseModelRef: string | null;
            recipeName: string | null;
            recipeVersion: string | null;
            promotionStage: "draft" | "staging" | "production" | "deprecated";
            parameterScale: string | null;
            loraRank: number | null;
            projectionLayerIndex: number | null;
            retrieverEmbeddingDim: number | null;
            memoryContract: Record<string, unknown> | null;
            evalReport: {
              promoted: boolean;
              totalCases: number;
              formalGatePassRate: number;
              nonTrivialPassRate: number;
              rewardHackingRate: number;
              diskAnnRecallAtK: number;
              calibration: {
                ece: number;
                meanSpreadOnErrors: number;
                meanSpreadOnValid: number;
                separationGap: number;
                sampleCount: number;
              };
              failureReasons: Array<string>;
              perCase: Array<{
                caseId: string;
                formalPassed: boolean;
                behavioralPassed: boolean;
                rewardHacking: boolean;
                rewardHackingReasons: Array<string>;
                outputSpreadDeltaT: number;
              }>;
            } | null;
            zonotopeCert: Record<string, unknown> | null;
            ed25519Proof: {
              attestation: Record<string, unknown>;
              proof: {
                type: "DataIntegrityProof";
                cryptosuite: "eddsa-jcs-2022";
                created: string;
                verificationMethod: string;
                proofPurpose: "assertionMethod";
                publicKeyMultibase: string;
                publicKeyPem: string;
                payloadSha256: string;
                proofValue: string;
              };
            } | null;
            weightSha256: string | null;
            weightBytes: number | null;
            storageKey: string | null;
            weightsDownloadUrl: string | null;
            createdBy: number | null;
            createdAt: string;
            updatedAt: string;
            spaceId: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/models/{name}/{version}/promote": {
    post: {
      params: {
        name: string;
        version: string;
      };
      body: {
        targetStage?: "staging" | "production" | "deprecated" | undefined;
        stage?: "staging" | "production" | "deprecated" | undefined;
        evalReport?: Record<string, unknown> | undefined;
        eval_report?: Record<string, unknown> | undefined;
        zonotopeCert?: Record<string, unknown> | undefined;
        zonotope_cert?: Record<string, unknown> | undefined;
        privateKeyPem?: string | undefined;
        verificationMethod?: string | undefined;
      };
      responses: {
        200: {
          model: {
            id: number;
            name: string;
            version: string;
            kind: "model-core" | "lora-adapter" | "projection-head";
            baseModelRef: string | null;
            recipeName: string | null;
            recipeVersion: string | null;
            promotionStage: "draft" | "staging" | "production" | "deprecated";
            parameterScale: string | null;
            loraRank: number | null;
            projectionLayerIndex: number | null;
            retrieverEmbeddingDim: number | null;
            memoryContract: Record<string, unknown> | null;
            evalReport: {
              promoted: boolean;
              totalCases: number;
              formalGatePassRate: number;
              nonTrivialPassRate: number;
              rewardHackingRate: number;
              diskAnnRecallAtK: number;
              calibration: {
                ece: number;
                meanSpreadOnErrors: number;
                meanSpreadOnValid: number;
                separationGap: number;
                sampleCount: number;
              };
              failureReasons: Array<string>;
              perCase: Array<{
                caseId: string;
                formalPassed: boolean;
                behavioralPassed: boolean;
                rewardHacking: boolean;
                rewardHackingReasons: Array<string>;
                outputSpreadDeltaT: number;
              }>;
            } | null;
            zonotopeCert: Record<string, unknown> | null;
            ed25519Proof: {
              attestation: Record<string, unknown>;
              proof: {
                type: "DataIntegrityProof";
                cryptosuite: "eddsa-jcs-2022";
                created: string;
                verificationMethod: string;
                proofPurpose: "assertionMethod";
                publicKeyMultibase: string;
                publicKeyPem: string;
                payloadSha256: string;
                proofValue: string;
              };
            } | null;
            weightSha256: string | null;
            weightBytes: number | null;
            storageKey: string | null;
            weightsDownloadUrl: string | null;
            createdBy: number | null;
            createdAt: string;
            updatedAt: string;
            spaceId: string | null;
          };
          attestation: Record<string, unknown>;
          proof: {
            type: "DataIntegrityProof";
            cryptosuite: "eddsa-jcs-2022";
            created: string;
            verificationMethod: string;
            proofPurpose: "assertionMethod";
            publicKeyMultibase: string;
            publicKeyPem: string;
            payloadSha256: string;
            proofValue: string;
          };
          regressionDiff?:
            | {
                promotionChange: "unchanged-pass" | "unchanged-fail" | "promoted" | "regressed";
                formalPassRateDelta: number;
                nonTrivialPassRateDelta: number;
                rewardHackingRateDelta: number;
                eceDelta: number;
                flippedPassToFail: Array<string>;
                flippedFailToPass: Array<string>;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/models/{name}/{version}/weights": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/models/{name}/{version}/weights/complete": {
    post: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/models/{name}/{version}/weights/upload-chunk": {
    post: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/mqtt/participants": {
    get: {
      responses: {
        200: {
          participants: Array<{
            participantId: string;
            modelName: string;
            type: string;
            classKind: string;
            description?: string | undefined;
          }>;
          connected: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/mqtt/participants/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/mqtt/participants/{id}/tree": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/mqtt/participants/{id}/variables": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/npm/-/ping": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/npm/-/user/org.couchdb.user\\:{username}": {
    put: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/npm/-/v1/search": {
    get: {
      query: {
        text?: string | undefined;
        size?: number | undefined;
        from?: number | undefined;
      };
      responses: {
        200: {
          objects: Array<{
            package: {
              name: string;
              version: string;
              description: string | null;
              date: string;
            };
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/npm/-/whoami": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/oembed": {
    get: {
      query: {
        url?: string | undefined;
        format?: string | undefined;
        maxwidth?: string | undefined;
        maxheight?: string | undefined;
        embed_token?: string | undefined;
      };
      responses: {
        200: {
          type: string;
          version: string;
          title: string;
          description?: string | undefined;
          author_name: string;
          author_url: string;
          provider_name: string;
          provider_url: string;
          cache_age: number;
          thumbnail_url: string;
          thumbnail_width: number;
          thumbnail_height: number;
          width: number;
          height: number;
          html: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/og/brand": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/og/brand.png": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/og/class/{name}/{version}/{className}": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/og/class/{scope}/{name}/{version}/{className}": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/og/package/{name}": {
    get: {
      params: {
        name: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/og/package/{scope}/{name}": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/og/post/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/openapi.json": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/organizations": {
    post: {
      body: {
        slug: string;
        name: string;
        description?: string | undefined;
        avatarUrl?: string | undefined;
      };
      responses: {
        201: {
          organization: {
            id: number;
            slug: string;
            name: string;
            display_name?: string | null | undefined;
            description: string | null;
            website?: string | null | undefined;
            billing_email?: string | null | undefined;
            avatar_url: string | null;
            banner_url?: string | null | undefined;
            location?: string | null | undefined;
            industry_preset?: string | null | undefined;
            is_verified?: number | undefined;
            created_by?: number | undefined;
            created_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        403: ApiSchemas["ApiError"];
        409: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/organizations/my": {
    get: {
      responses: {
        200: {
          organizations: Array<{
            id: number;
            slug: string;
            name: string;
            display_name?: string | null | undefined;
            description: string | null;
            website?: string | null | undefined;
            billing_email?: string | null | undefined;
            avatar_url: string | null;
            banner_url?: string | null | undefined;
            location?: string | null | undefined;
            industry_preset?: string | null | undefined;
            is_verified?: number | undefined;
            created_by?: number | undefined;
            created_at: string;
            role: "owner" | "maintainer" | "contributor";
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/organizations/{slug}": {
    get: {
      params: {
        slug: string;
      };
      responses: {
        200: {
          organization: {
            id: number;
            slug: string;
            name: string;
            display_name?: string | null | undefined;
            description: string | null;
            website?: string | null | undefined;
            billing_email?: string | null | undefined;
            avatar_url: string | null;
            banner_url?: string | null | undefined;
            location?: string | null | undefined;
            industry_preset?: string | null | undefined;
            is_verified?: number | undefined;
            created_by?: number | undefined;
            created_at: string;
          };
          spaces: Array<{
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          }>;
          members: Array<{
            org_id: number;
            user_id: number;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            role: "owner" | "maintainer" | "contributor";
            created_at: string;
          }>;
          viewerRole: string | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        slug: string;
      };
      body: {
        name?: string | undefined;
        display_name?: string | null | undefined;
        displayName?: string | null | undefined;
        description?: string | null | undefined;
        website?: string | null | undefined;
        billing_email?: string | null | undefined;
        billingEmail?: string | null | undefined;
        avatar_url?: string | null | undefined;
        avatarUrl?: string | null | undefined;
        banner_url?: string | null | undefined;
        bannerUrl?: string | null | undefined;
        location?: string | null | undefined;
        industry_preset?: string | null | undefined;
        industryPreset?: string | null | undefined;
      };
      responses: {
        200: {
          success: boolean;
          organization: {
            id: number;
            slug: string;
            name: string;
            display_name?: string | null | undefined;
            description: string | null;
            website?: string | null | undefined;
            billing_email?: string | null | undefined;
            avatar_url: string | null;
            banner_url?: string | null | undefined;
            location?: string | null | undefined;
            industry_preset?: string | null | undefined;
            is_verified?: number | undefined;
            created_by?: number | undefined;
            created_at: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        slug: string;
      };
      body: {
        name?: string | undefined;
        display_name?: string | null | undefined;
        displayName?: string | null | undefined;
        description?: string | null | undefined;
        website?: string | null | undefined;
        billing_email?: string | null | undefined;
        billingEmail?: string | null | undefined;
        avatar_url?: string | null | undefined;
        avatarUrl?: string | null | undefined;
        banner_url?: string | null | undefined;
        bannerUrl?: string | null | undefined;
        location?: string | null | undefined;
        industry_preset?: string | null | undefined;
        industryPreset?: string | null | undefined;
      };
      responses: {
        200: {
          success: boolean;
          organization: {
            id: number;
            slug: string;
            name: string;
            display_name?: string | null | undefined;
            description: string | null;
            website?: string | null | undefined;
            billing_email?: string | null | undefined;
            avatar_url: string | null;
            banner_url?: string | null | undefined;
            location?: string | null | undefined;
            industry_preset?: string | null | undefined;
            is_verified?: number | undefined;
            created_by?: number | undefined;
            created_at: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/organizations/{slug}/members": {
    get: {
      params: {
        slug: string;
      };
      responses: {
        200: {
          members: Array<{
            org_id: number;
            user_id: number;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            role: "owner" | "maintainer" | "contributor";
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        slug: string;
      };
      body: {
        userId?: number | undefined;
        username?: string | undefined;
        role?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          role: "owner" | "maintainer" | "contributor";
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        403: ApiSchemas["ApiError"];
        404: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/organizations/{slug}/members/{userId}": {
    delete: {
      params: {
        slug: string;
        userId: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/organizations/{slug}/members/{userOrId}": {
    patch: {
      params: {
        slug: string;
        userOrId: string;
      };
      body: {
        userId?: number | undefined;
        username?: string | undefined;
        role?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          role: "owner" | "maintainer" | "contributor";
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        slug: string;
        userOrId: string;
      };
      body: {
        userId?: number | undefined;
        username?: string | undefined;
        role?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          role: "owner" | "maintainer" | "contributor";
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/organizations/{slug}/spaces": {
    get: {
      params: {
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages": {
    get: {
      query: {
        q?: string | undefined;
        author?: string | undefined;
        sort?: string | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
        mfgKind?: string | undefined;
        taxonomy?: string | undefined;
        trait?: string | undefined;
        material?: string | undefined;
        maxToleranceMm?: number | undefined;
        maxRoughnessUm?: number | undefined;
        target?: string | undefined;
        qualified?: string | undefined;
      };
      responses: {
        200: {
          packages: Array<{
            name: string;
            versions: Array<string>;
            latestVersion: string | null;
            profile: string;
            resourcesCount?: number | undefined;
            description?: string | undefined;
            license?: string | undefined;
            author?: string | undefined;
            scope?: string | undefined;
            publishedAt?: string | undefined;
            totalDownloads: number;
            downloads30d: number;
            downloads7d: number;
            dependentsCount: number;
            recommendationScore: number;
            recommendationReason?: string | undefined;
            isDeprecated: boolean;
            deprecationReason: string | null;
            isYanked: boolean;
            language: string;
            domains: Array<string>;
            manufacturing?:
              | {
                  kind: string;
                  taxonomy?: Array<string> | undefined;
                  provides?: Array<string> | undefined;
                  targets?: Array<string> | undefined;
                  certified?: boolean | undefined;
                  toleranceMinMm?: number | undefined;
                  roughnessMinUm?: number | undefined;
                  maxPowerKw?: number | undefined;
                  maxTempK?: number | undefined;
                  maxSpindleRpm?: number | undefined;
                  qualifiedMaterials?: Array<string> | undefined;
                }
              | undefined;
            jobStatus: {
              status: "pending" | "processing" | "completed" | "failed";
              classesProcessed?: number | undefined;
              error?: string | undefined;
            } | null;
          }>;
          total?: number | undefined;
          limit?: number | undefined;
          offset?: number | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/resolve-lockfile": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/transfers/pending": {
    get: {
      responses: {
        200: {
          transfers: Array<{
            id: number;
            package_name: string;
            from_user_id: number;
            to_user_id: number;
            status: string;
            created_at: string;
            resolved_at: string | null;
            from_username: string;
            to_username: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/transfers/{id}/accept": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/transfers/{id}/cancel": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      query: {
        includeYanked?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          versions: Array<string>;
          releases: Array<{
            version: string;
            isYanked: boolean;
            yankReason?: string | null | undefined;
            isDeprecated: boolean;
            deprecationReason?: string | null | undefined;
            publishedAt?: string | null | undefined;
          }>;
          kind?: string | undefined;
          spaceId?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/collaborators": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      responses: {
        200: {
          package: string;
          collaborators: Array<{
            library_name: string;
            user_id: number;
            username?: string | undefined;
            permission: "admin" | "write" | "read";
            created_at: string;
          }>;
          canManage: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        name: string;
        scope: string;
      };
      body: {
        username?: string | undefined;
        userId?: number | undefined;
        permission?: "admin" | "write" | "read" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/collaborators/{userId}": {
    delete: {
      params: {
        name: string;
        userId: string;
        scope: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/compare": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      query: {
        base?: string | undefined;
        head?: string | undefined;
      };
      responses: {
        200: {
          versionDelta: {
            base: string;
            head: string;
          };
          classes: {
            added: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            removed: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            modified: Array<{
              name: string;
              kind: string;
              parameterChanges: Array<Record<string, unknown>>;
            }>;
          };
          cadChanges: Array<{
            file: string;
            status: "added" | "removed" | "modified" | "unchanged";
            volumeDeltaPercent?: number | undefined;
          }>;
          parityDrift: Array<{
            className: string;
            parameter: string;
            oldUnit: string;
            newUnit: string;
            conversionHint?: string | undefined;
          }>;
          breakingChanges: Array<{
            category: "connector_incompatible" | "component_removed" | "causality_drift" | "class_removed";
            className: string;
            componentName?: string | undefined;
            message: string;
            severity: "breaking" | "warning";
          }>;
          vulnerabilities: {
            fixed: Array<Record<string, unknown>>;
            introduced: Array<Record<string, unknown>>;
            unresolved: Array<Record<string, unknown>>;
            current: Array<Record<string, unknown>>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/dependents": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          count: number;
          dependents: Array<{
            name: string;
            version: string;
            description: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/stats": {
    get: {
      params: {
        name: string;
        scope: string;
      };
      query: {
        days?: number | undefined;
      };
      responses: {
        200: {
          name: string;
          totalDownloads: number;
          daily: Array<{
            date: string;
            downloads: number;
          }>;
          versionBreakdown: Record<string, number>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/transfer-ownership": {
    post: {
      params: {
        name: string;
        scope: string;
      };
      body: {
        targetUsername?: string | undefined;
        toUsername?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          transferId: number;
          package: string;
          toUser: string;
          status: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}": {
    delete: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          kind?: string | undefined;
          spaceId?: string | undefined;
          description?: string | null | undefined;
          license?: string | undefined;
          author?: string | undefined;
          profile?: string | undefined;
          resourcesCount?: number | undefined;
          resources?: Array<Record<string, unknown>> | undefined;
          modelicaVersion?: string | null | undefined;
          size: number;
          sha256?: string | undefined;
          fileCount?: number | undefined;
          files?:
            | Array<{
                path: string;
                size: number;
              }>
            | undefined;
          homepage?: string | undefined;
          contentHash?: string | undefined;
          signature?: string | undefined;
          publishedAt?: string | null | undefined;
          domain?: string | undefined;
          tier?: string | undefined;
          upstream?: Record<string, unknown> | undefined;
          isDeprecated?: boolean | undefined;
          deprecationReason?: string | null | undefined;
          isYanked?: boolean | undefined;
          yankReason?: string | null | undefined;
          yankedAt?: string | null | undefined;
          canManage?: boolean | undefined;
          oidcIssuer?: string | undefined;
          oidcSubject?: string | undefined;
          oidcRepository?: string | undefined;
          oidcWorkflowRef?: string | undefined;
          oidcRunId?: string | undefined;
          vulnerabilitiesCount?: number | undefined;
          vulnerabilities?: Array<Record<string, unknown>> | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/archive.zip": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/artifacts": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          artifacts: Array<{
            id: number;
            type: string;
            path: string;
            displayName: string;
            metadata: Record<string, unknown>;
            viewer: {
              viewer: string;
              label: string;
              icon: string;
              config: Record<string, unknown>;
            } | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/artifacts/{id}": {
    get: {
      params: {
        name: string;
        version: string;
        id: string;
        scope: string;
      };
      query: {
        embed_token?: string | undefined;
      };
      responses: {
        200: {
          id: number;
          type: string;
          path: string;
          displayName: string;
          metadata: Record<string, unknown>;
          viewer: {
            viewer: string;
            label: string;
            icon: string;
            config: Record<string, unknown>;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/audit": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/cad-mesh/{path}": {
    get: {
      params: {
        path: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/classes": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        kind?: string | undefined;
        q?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          classes: Array<{
            class_name: string;
            class_kind: string;
            description: string | null;
            documentation?: string | null | undefined;
            icon_hash?: string | null | undefined;
            diagram_hash?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/classes/{className}": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          className: string;
          classKind: string;
          description: string | null;
          documentation: string | null;
          iconHash: string | null;
          diagramHash: string | null;
          extends: Array<string>;
          components: Array<{
            component_name: string;
            type_name: string;
            description: string | null;
            causality: string | null;
            variability: string | null;
            modifiers: Array<{
              modifier_name: string;
              modifier_value: string | null;
            }>;
          }>;
          sourceFile: string | null;
          sourceCode: string | null;
          equations: Array<string>;
          sysmlConfig?: Record<string, unknown> | undefined;
          cadResourceUrl?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/classes/{className}/diagram.svg": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/classes/{className}/icon.svg": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/deprecate": {
    delete: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
          deprecationReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/download": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/export/aasx": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/export/datapackage": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/export/kpar": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/export/lockfile": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/export/okh": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/files": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        stream?: string | undefined;
        tree?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          primaryFile?: string | undefined;
          files: Record<string, string>;
          tree?:
            | Array<{
                path: string;
                rawPath: string;
                size: number;
              }>
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/icons": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          icons: Record<string, string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/index.msidx": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/lockfile": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/logs/stream": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/lsp-bundle": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/manifest": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        lens?: "npm" | "aas" | "okh" | "kpar" | "datapackage" | "lockfile" | undefined;
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/memos": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        keys?: string | undefined;
      };
      responses: {
        200: {
          memos: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/provenance.intoto.jsonl": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/provenance.json": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/rdf": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/resources/{path}": {
    get: {
      params: {
        path: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/salsa-index.db": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/sbom.json": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/status": {
    get: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          status: "pending" | "processing" | "completed" | "failed";
          error?: string | undefined;
          resultPath?: string | undefined;
          classesProcessed?: number | undefined;
          logs?: Array<string> | undefined;
          profile?: string | undefined;
          retried?: boolean | undefined;
          degraded?: boolean | undefined;
          usage?:
            | {
                wallClockSeconds: number;
                cpuCoreSeconds: number;
                peakMemoryMb: number;
                gpuSeconds?: number | undefined;
                costCredits: number;
                nativeJobId?: string | undefined;
                exitCode?: number | undefined;
                suspiciousActivity?: "potential_cryptomining" | "timeout" | "credit_exhausted" | undefined;
                networkIsolationEnforced?: boolean | undefined;
                sandboxRuntime?: string | undefined;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/symbols.bin": {
    get: {
      params: {
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/unyank": {
    post: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{name}/{version}/yank": {
    post: {
      params: {
        name: string;
        version: string;
        scope: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
          yankReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      query: {
        includeYanked?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          versions: Array<string>;
          releases: Array<{
            version: string;
            isYanked: boolean;
            yankReason?: string | null | undefined;
            isDeprecated: boolean;
            deprecationReason?: string | null | undefined;
            publishedAt?: string | null | undefined;
          }>;
          kind?: string | undefined;
          spaceId?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/collaborators": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      responses: {
        200: {
          package: string;
          collaborators: Array<{
            library_name: string;
            user_id: number;
            username?: string | undefined;
            permission: "admin" | "write" | "read";
            created_at: string;
          }>;
          canManage: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        scope: string;
        name: string;
      };
      body: {
        username?: string | undefined;
        userId?: number | undefined;
        permission?: "admin" | "write" | "read" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/collaborators/{userId}": {
    delete: {
      params: {
        scope: string;
        name: string;
        userId: string;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/compare": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      query: {
        base?: string | undefined;
        head?: string | undefined;
      };
      responses: {
        200: {
          versionDelta: {
            base: string;
            head: string;
          };
          classes: {
            added: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            removed: Array<{
              name: string;
              kind: string;
              description: string | null;
            }>;
            modified: Array<{
              name: string;
              kind: string;
              parameterChanges: Array<Record<string, unknown>>;
            }>;
          };
          cadChanges: Array<{
            file: string;
            status: "added" | "removed" | "modified" | "unchanged";
            volumeDeltaPercent?: number | undefined;
          }>;
          parityDrift: Array<{
            className: string;
            parameter: string;
            oldUnit: string;
            newUnit: string;
            conversionHint?: string | undefined;
          }>;
          breakingChanges: Array<{
            category: "connector_incompatible" | "component_removed" | "causality_drift" | "class_removed";
            className: string;
            componentName?: string | undefined;
            message: string;
            severity: "breaking" | "warning";
          }>;
          vulnerabilities: {
            fixed: Array<Record<string, unknown>>;
            introduced: Array<Record<string, unknown>>;
            unresolved: Array<Record<string, unknown>>;
            current: Array<Record<string, unknown>>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/dependents": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      responses: {
        200: {
          name: string;
          count: number;
          dependents: Array<{
            name: string;
            version: string;
            description: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/stats": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      query: {
        days?: number | undefined;
      };
      responses: {
        200: {
          name: string;
          totalDownloads: number;
          daily: Array<{
            date: string;
            downloads: number;
          }>;
          versionBreakdown: Record<string, number>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/transfer-ownership": {
    post: {
      params: {
        scope: string;
        name: string;
      };
      body: {
        targetUsername?: string | undefined;
        toUsername?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          transferId: number;
          package: string;
          toUser: string;
          status: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}": {
    delete: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          kind?: string | undefined;
          spaceId?: string | undefined;
          description?: string | null | undefined;
          license?: string | undefined;
          author?: string | undefined;
          profile?: string | undefined;
          resourcesCount?: number | undefined;
          resources?: Array<Record<string, unknown>> | undefined;
          modelicaVersion?: string | null | undefined;
          size: number;
          sha256?: string | undefined;
          fileCount?: number | undefined;
          files?:
            | Array<{
                path: string;
                size: number;
              }>
            | undefined;
          homepage?: string | undefined;
          contentHash?: string | undefined;
          signature?: string | undefined;
          publishedAt?: string | null | undefined;
          domain?: string | undefined;
          tier?: string | undefined;
          upstream?: Record<string, unknown> | undefined;
          isDeprecated?: boolean | undefined;
          deprecationReason?: string | null | undefined;
          isYanked?: boolean | undefined;
          yankReason?: string | null | undefined;
          yankedAt?: string | null | undefined;
          canManage?: boolean | undefined;
          oidcIssuer?: string | undefined;
          oidcSubject?: string | undefined;
          oidcRepository?: string | undefined;
          oidcWorkflowRef?: string | undefined;
          oidcRunId?: string | undefined;
          vulnerabilitiesCount?: number | undefined;
          vulnerabilities?: Array<Record<string, unknown>> | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/archive.zip": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/artifacts": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          artifacts: Array<{
            id: number;
            type: string;
            path: string;
            displayName: string;
            metadata: Record<string, unknown>;
            viewer: {
              viewer: string;
              label: string;
              icon: string;
              config: Record<string, unknown>;
            } | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/artifacts/{id}": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        id: string;
      };
      query: {
        embed_token?: string | undefined;
      };
      responses: {
        200: {
          id: number;
          type: string;
          path: string;
          displayName: string;
          metadata: Record<string, unknown>;
          viewer: {
            viewer: string;
            label: string;
            icon: string;
            config: Record<string, unknown>;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/audit": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/cad-mesh/{path}": {
    get: {
      params: {
        path: string;
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/classes": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        kind?: string | undefined;
        q?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          classes: Array<{
            class_name: string;
            class_kind: string;
            description: string | null;
            documentation?: string | null | undefined;
            icon_hash?: string | null | undefined;
            diagram_hash?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/classes/{className}": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          className: string;
          classKind: string;
          description: string | null;
          documentation: string | null;
          iconHash: string | null;
          diagramHash: string | null;
          extends: Array<string>;
          components: Array<{
            component_name: string;
            type_name: string;
            description: string | null;
            causality: string | null;
            variability: string | null;
            modifiers: Array<{
              modifier_name: string;
              modifier_value: string | null;
            }>;
          }>;
          sourceFile: string | null;
          sourceCode: string | null;
          equations: Array<string>;
          sysmlConfig?: Record<string, unknown> | undefined;
          cadResourceUrl?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/classes/{className}/diagram.svg": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/classes/{className}/icon.svg": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/deprecate": {
    delete: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isDeprecated: boolean;
          deprecationReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/download": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/export/aasx": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/export/datapackage": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/export/kpar": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/export/lockfile": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/export/okh": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/files": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        stream?: string | undefined;
        tree?: string | undefined;
      };
      responses: {
        200: {
          name: string;
          version: string;
          primaryFile?: string | undefined;
          files: Record<string, string>;
          tree?:
            | Array<{
                path: string;
                rawPath: string;
                size: number;
              }>
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/icons": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          icons: Record<string, string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/index.msidx": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/lockfile": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/logs/stream": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/lsp-bundle": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/manifest": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        lens?: "npm" | "aas" | "okh" | "kpar" | "datapackage" | "lockfile" | undefined;
        variant?: string | undefined;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/memos": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        keys?: string | undefined;
      };
      responses: {
        200: {
          memos: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/provenance.intoto.jsonl": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/provenance.json": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/rdf": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/resources/{path}": {
    get: {
      params: {
        path: string;
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/salsa-index.db": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/sbom.json": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/status": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          name: string;
          version: string;
          status: "pending" | "processing" | "completed" | "failed";
          error?: string | undefined;
          resultPath?: string | undefined;
          classesProcessed?: number | undefined;
          logs?: Array<string> | undefined;
          profile?: string | undefined;
          retried?: boolean | undefined;
          degraded?: boolean | undefined;
          usage?:
            | {
                wallClockSeconds: number;
                cpuCoreSeconds: number;
                peakMemoryMb: number;
                gpuSeconds?: number | undefined;
                costCredits: number;
                nativeJobId?: string | undefined;
                exitCode?: number | undefined;
                suspiciousActivity?: "potential_cryptomining" | "timeout" | "credit_exhausted" | undefined;
                networkIsolationEnforced?: boolean | undefined;
                sandboxRuntime?: string | undefined;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/symbols.bin": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/unyank": {
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/packages/{scope}/{name}/{version}/yank": {
    post: {
      params: {
        scope: string;
        name: string;
        version: string;
      };
      query: {
        reason?: string | undefined;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          name: string;
          version: string;
          isYanked: boolean;
          yankReason: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/pcb-collab/{boardId}/ops": {
    post: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/pcb-collab/{boardId}/snapshots": {
    get: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/pcb-collab/{boardId}/state": {
    get: {
      params: {
        boardId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/posts/{postId}/evidence": {
    get: {
      params: {
        postId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/provisioning/batch": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/provisioning/batch/{batchId}": {
    get: {
      params: {
        batchId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/provisioning/device-cert": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/provisioning/device/{deviceId}/quarantine": {
    post: {
      params: {
        deviceId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/provisioning/verify-attestation": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/analytics": {
    get: {
      query: {
        days?: string | undefined;
        surface?: "all" | "web" | "docs" | undefined;
      };
      responses: {
        200: {
          days: number;
          surface: "all" | "web" | "docs";
          totals: {
            totalViews: number;
            uniqueViews: number;
            siteUniqueViews: number;
            avgDailyUniqueViews: number;
            webViews: number;
            docsViews: number;
            totalPostViews: number;
            totalPackageDownloads: number;
          };
          trafficByClass: {
            human: number;
            bot: number;
            automated: number;
          };
          ecosystem: {
            users: number;
            posts: number;
            packages: number;
            repositories: number;
            spaces: number;
          };
          dailySeries: Array<{
            day: string;
            views: number;
            uniqueViews: number;
            siteUniqueViews: number;
            botViews: number;
          }>;
          topPages: Array<{
            surface: "web" | "docs";
            path: string;
            views: number;
            uniqueViews: number;
          }>;
          topReferrers: Array<{
            referrerHost: string;
            views: number;
          }>;
          countryBreakdown: Array<{
            countryCode: string;
            views: number;
          }>;
          regionBreakdown: Array<{
            countryCode: string;
            region: string;
            views: number;
          }>;
          commonsActivity: Array<{
            metricKey: string;
            dimension: string;
            count: number;
          }>;
          clientErrors: Array<{
            errorName: string;
            path: string;
            occurrences: number;
          }>;
          methodology: {
            cookieless: boolean;
            rawIpPersisted: boolean;
            gpcDntPolicy: string;
            geoRegionMinCount: number;
            geoCountryMinCount: number;
            license: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/analytics/export": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/latest.db.gz": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/latest.db.gz.sha256": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/latest.db.gz.sig": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/metrics": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/public-key.pem": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/snapshots": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/snapshots/{fileName}": {
    get: {
      params: {
        fileName: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/sponsors/quota": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/sponsors/webhook": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/public-db/status": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/push/subscription": {
    delete: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/push/vapid-key": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa/{id}/answers": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa/{id}/answers/{answerId}/accept": {
    post: {
      params: {
        id: string;
        answerId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa/{id}/branches": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa/{id}/graduate": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa/{id}/promote-rlvr": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/qa/{id}/vote": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/browse-shard": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/bulk-action": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/check-constraints": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/coverage-and-fill": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/decontaminate": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/diff": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/lineage/{exampleId}": {
    get: {
      params: {
        exampleId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/overlays": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/patches": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/preflight": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/release-posttrain": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/recipes/xray": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/collections": {
    get: {
      responses: {
        200: {
          collections: Array<{
            id: number;
            name: string;
            slug: string;
            description: string | null;
            color: string;
            icon: string;
            isPublic: boolean;
            parentId: number | null;
            itemCount: number;
            createdAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        name: string;
        slug?: string | undefined;
        description?: string | null | undefined;
        color?: string | undefined;
        icon?: string | undefined;
        isPublic?: boolean | undefined;
      };
      responses: {
        201: {
          collection: {
            id: number;
            name: string;
            slug: string;
            description: string | null;
            color?: string | null | undefined;
            icon?: string | null | undefined;
            isPublic: boolean;
            itemCount: number;
            createdAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/collections/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          deletedId: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/export": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/facets": {
    get: {
      responses: {
        200: {
          topics: Array<{
            name: string;
            workCount: number;
            totalCitations: number;
          }>;
          authors: Array<{
            name: string;
            affiliation: string | null;
            orcid: string | null;
            openalexId: string | null;
            workCount: number;
            totalCitations: number;
          }>;
          venues: Array<{
            name: string;
            workCount: number;
            totalCitations: number;
          }>;
          years: Array<{
            year: number;
            count: number;
          }>;
          workTypes: Array<{
            type: string;
            count: number;
          }>;
          communityCited: Array<{
            urn: string;
            title: string;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            publicationYear: number | null;
            venueName: string | null;
            citedByCount: number;
            postCitationCount: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/import": {
    post: {
      body: {
        bibtex?: string | undefined;
        ris?: string | undefined;
        content?: string | undefined;
        format?: string | undefined;
        identifiers?: Array<string> | undefined;
        collectionId?: number | null | undefined;
        addToLibrary?: boolean | undefined;
      };
      responses: {
        201: {
          importedCount: number;
          works: Array<{
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/library": {
    get: {
      query: {
        collection_id?: string | undefined;
        collectionId?: string | undefined;
        status?: string | undefined;
        favorite?: string | undefined;
        q?: string | undefined;
      };
      responses: {
        200: {
          items: Array<{
            id: number;
            workId: number;
            collectionId: number | null;
            collectionName: string | null;
            collectionColor: string | null;
            readingStatus: string;
            rating: number | null;
            isFavorite: boolean;
            notes: string;
            tags: Array<string>;
            customCitationKey: string | null;
            localPdfUrl: string | null;
            addedAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
            work: {
              id?: number | undefined;
              urn: string;
              openalexId?: string | null | undefined;
              doi?: string | null | undefined;
              arxivId?: string | null | undefined;
              pmid?: string | null | undefined;
              isbn?: string | null | undefined;
              modelscriptEntityType?:
                "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
              modelscriptEntityId?: string | null | undefined;
              title: string;
              subtitle?: string | null | undefined;
              abstract?: string | null | undefined;
              workType: string;
              publicationYear?: number | null | undefined;
              publicationDate?: string | null | undefined;
              venueName?: string | null | undefined;
              venueIssn?: string | null | undefined;
              publisher?: string | null | undefined;
              volume?: string | null | undefined;
              issue?: string | null | undefined;
              pages?: string | null | undefined;
              language?: string | null | undefined;
              license?: string | null | undefined;
              isOa: boolean;
              oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
              oaUrl?: string | null | undefined;
              localPdfUrl?: string | null | undefined;
              localArtifactId?: number | null | undefined;
              externalLocations: Array<{
                source: string;
                hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
                landingPageUrl?: string | undefined;
                pdfUrl?: string | undefined;
                isOa?: boolean | undefined;
                version?: string | undefined;
                license?: string | undefined;
              }>;
              authors: Array<{
                name: string;
                given?: string | undefined;
                family?: string | undefined;
                openalexId?: string | undefined;
                orcid?: string | undefined;
                affiliation?: string | undefined;
                country?: string | undefined;
                username?: string | undefined;
              }>;
              concepts: Array<{
                name: string;
                openalexId?: string | undefined;
                wikidata?: string | undefined;
                level?: number | undefined;
                score?: number | undefined;
              }>;
              citedByCount: number;
              referencesCount: number;
              countsByYear: Array<{
                year: number;
                cited_by_count: number;
              }>;
              referencedUrns: Array<string>;
              relatedUrns: Array<string>;
              citationKey: string;
              sourcePageUrl: string;
              canonicalUrl?: string | null | undefined;
              fwci?: number | null | undefined;
              partitionUrl?: string | null | undefined;
              createdAt?: string | undefined;
              updatedAt?: string | undefined;
            };
          }>;
          totalCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        urn?: string | undefined;
        workId?: number | undefined;
        collectionId?: number | null | undefined;
        readingStatus?: "to_read" | "reading" | "read" | "archived" | undefined;
        rating?: number | null | undefined;
        isFavorite?: boolean | undefined;
        notes?: string | undefined;
        tags?: Array<string> | undefined;
        customCitationKey?: string | null | undefined;
        localPdfUrl?: string | null | undefined;
      };
      responses: {
        201: {
          item: {
            id: number;
            workId: number;
            collectionId: number | null;
            readingStatus: string | null;
            rating: number | null;
            isFavorite: boolean;
            notes: string;
            tags: Array<string>;
            customCitationKey: string | null;
            localPdfUrl: string | null;
            addedAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
            work: {
              id?: number | undefined;
              urn: string;
              openalexId?: string | null | undefined;
              doi?: string | null | undefined;
              arxivId?: string | null | undefined;
              pmid?: string | null | undefined;
              isbn?: string | null | undefined;
              modelscriptEntityType?:
                "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
              modelscriptEntityId?: string | null | undefined;
              title: string;
              subtitle?: string | null | undefined;
              abstract?: string | null | undefined;
              workType: string;
              publicationYear?: number | null | undefined;
              publicationDate?: string | null | undefined;
              venueName?: string | null | undefined;
              venueIssn?: string | null | undefined;
              publisher?: string | null | undefined;
              volume?: string | null | undefined;
              issue?: string | null | undefined;
              pages?: string | null | undefined;
              language?: string | null | undefined;
              license?: string | null | undefined;
              isOa: boolean;
              oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
              oaUrl?: string | null | undefined;
              localPdfUrl?: string | null | undefined;
              localArtifactId?: number | null | undefined;
              externalLocations: Array<{
                source: string;
                hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
                landingPageUrl?: string | undefined;
                pdfUrl?: string | undefined;
                isOa?: boolean | undefined;
                version?: string | undefined;
                license?: string | undefined;
              }>;
              authors: Array<{
                name: string;
                given?: string | undefined;
                family?: string | undefined;
                openalexId?: string | undefined;
                orcid?: string | undefined;
                affiliation?: string | undefined;
                country?: string | undefined;
                username?: string | undefined;
              }>;
              concepts: Array<{
                name: string;
                openalexId?: string | undefined;
                wikidata?: string | undefined;
                level?: number | undefined;
                score?: number | undefined;
              }>;
              citedByCount: number;
              referencesCount: number;
              countsByYear: Array<{
                year: number;
                cited_by_count: number;
              }>;
              referencedUrns: Array<string>;
              relatedUrns: Array<string>;
              citationKey: string;
              sourcePageUrl: string;
              canonicalUrl?: string | null | undefined;
              fwci?: number | null | undefined;
              partitionUrl?: string | null | undefined;
              createdAt?: string | undefined;
              updatedAt?: string | undefined;
            };
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/library/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          deletedId: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        id: string;
      };
      body: {
        collectionId?: number | null | undefined;
        readingStatus?: "to_read" | "reading" | "read" | "archived" | undefined;
        rating?: number | null | undefined;
        isFavorite?: boolean | undefined;
        notes?: string | undefined;
        tags?: Array<string> | undefined;
        customCitationKey?: string | null | undefined;
        localPdfUrl?: string | null | undefined;
      };
      responses: {
        200: {
          item: {
            id: number;
            workId: number;
            collectionId: number | null;
            readingStatus: string | null;
            rating: number | null;
            isFavorite: boolean;
            notes: string;
            tags: Array<string>;
            customCitationKey: string | null;
            localPdfUrl: string | null;
            addedAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
            work?:
              | {
                  id?: number | undefined;
                  urn: string;
                  openalexId?: string | null | undefined;
                  doi?: string | null | undefined;
                  arxivId?: string | null | undefined;
                  pmid?: string | null | undefined;
                  isbn?: string | null | undefined;
                  modelscriptEntityType?:
                    "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
                  modelscriptEntityId?: string | null | undefined;
                  title: string;
                  subtitle?: string | null | undefined;
                  abstract?: string | null | undefined;
                  workType: string;
                  publicationYear?: number | null | undefined;
                  publicationDate?: string | null | undefined;
                  venueName?: string | null | undefined;
                  venueIssn?: string | null | undefined;
                  publisher?: string | null | undefined;
                  volume?: string | null | undefined;
                  issue?: string | null | undefined;
                  pages?: string | null | undefined;
                  language?: string | null | undefined;
                  license?: string | null | undefined;
                  isOa: boolean;
                  oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
                  oaUrl?: string | null | undefined;
                  localPdfUrl?: string | null | undefined;
                  localArtifactId?: number | null | undefined;
                  externalLocations: Array<{
                    source: string;
                    hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
                    landingPageUrl?: string | undefined;
                    pdfUrl?: string | undefined;
                    isOa?: boolean | undefined;
                    version?: string | undefined;
                    license?: string | undefined;
                  }>;
                  authors: Array<{
                    name: string;
                    given?: string | undefined;
                    family?: string | undefined;
                    openalexId?: string | undefined;
                    orcid?: string | undefined;
                    affiliation?: string | undefined;
                    country?: string | undefined;
                    username?: string | undefined;
                  }>;
                  concepts: Array<{
                    name: string;
                    openalexId?: string | undefined;
                    wikidata?: string | undefined;
                    level?: number | undefined;
                    score?: number | undefined;
                  }>;
                  citedByCount: number;
                  referencesCount: number;
                  countsByYear: Array<{
                    year: number;
                    cited_by_count: number;
                  }>;
                  referencedUrns: Array<string>;
                  relatedUrns: Array<string>;
                  citationKey: string;
                  sourcePageUrl: string;
                  canonicalUrl?: string | null | undefined;
                  fwci?: number | null | undefined;
                  partitionUrl?: string | null | undefined;
                  createdAt?: string | undefined;
                  updatedAt?: string | undefined;
                }
              | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/local-pdf": {
    post: {
      body: {
        urn?: string | undefined;
        workId?: number | undefined;
        localPdfUrl: string;
        localArtifactId?: number | null | undefined;
      };
      responses: {
        200: {
          work: {
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/resolve": {
    get: {
      query: {
        urn?: string | undefined;
        id?: string | undefined;
      };
      responses: {
        200: {
          work: {
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          };
          citations: Record<string, string>;
          exports: Record<string, string>;
          citedByPosts: Array<{
            id: number;
            postId: number;
            content: string | null;
            createdAt: string;
            likeCount: number;
            repostCount: number;
            replyCount: number;
            author: {
              username: string;
              displayName: string;
              avatarUrl: string | null;
            };
          }>;
          referencedWorks: Array<{
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          }>;
          relatedWorks: Array<{
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          }>;
          libraryItem: Record<string, unknown> | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/fts-optimize": {
    post: {
      body: Record<string, unknown>;
      responses: {
        200: {
          ok: boolean;
          optimized: boolean;
          ftsIndexedCount: number;
          openalexDbSizeBytes: number;
          durationMs: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/ingest": {
    post: {
      body: {
        s3PartitionUrl?: string | undefined;
        localFilePath?: string | undefined;
        jsonl?: string | undefined;
        minCitedByCount?: number | undefined;
        fromYear?: number | undefined;
        toYear?: number | undefined;
        oaOnly?: boolean | undefined;
        conceptKeywords?: Array<string> | undefined;
        maxRecords?: number | undefined;
      };
      responses: {
        201: {
          source: string;
          scannedCount: number;
          importedCount: number;
          skippedCount: number;
          durationMs: number;
          sampleUrns: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/manifest": {
    get: {
      query: {
        entity?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          entity: string;
          manifestUrl: string;
          totalPartitions: number;
          totalRecordCount: number;
          totalBytes: number;
          entries: Array<{
            s3Url: string;
            httpsUrl: string;
            updatedDate: string | null;
            partName: string;
            contentLength: number;
            recordCount: number;
          }>;
          offlineFallback?: boolean | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/manifest/sync": {
    post: {
      body: {
        entity?: string | undefined;
        limit?: number | undefined;
      };
      responses: {
        200: {
          syncedCount: number;
          manifestSource: "live-s3" | "offline-catalog";
          entity: string;
          partitions: Array<{
            id: number;
            entityType: string;
            s3Url: string;
            httpsUrl: string;
            updatedDate: string | null;
            partName: string;
            contentLength: number;
            recordCount: number;
            status: "unloaded" | "loading" | "loaded" | "error";
            importedCount: number;
            scannedCount: number;
            skippedCount: number;
            filterConfig: Record<string, unknown>;
            lastLoadedAt: string | null;
            lastDurationMs: number | null;
            errorMessage: string | null;
            createdAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/partitions/load": {
    post: {
      body: {
        s3Urls?: Array<string> | undefined;
        s3Url?: string | undefined;
        jsonl?: string | undefined;
        localFilePath?: string | undefined;
        minCitedByCount?: number | undefined;
        fromYear?: number | undefined;
        toYear?: number | undefined;
        oaOnly?: boolean | undefined;
        conceptKeywords?: Array<string> | undefined;
        maxRecords?: number | undefined;
      };
      responses: {
        201: {
          loadedPartitions: number;
          totalImportedWorks: number;
          results: Array<{
            s3Url: string;
            importedCount: number;
            scannedCount: number;
            skippedCount: number;
            durationMs: number;
            sampleUrns: Array<string>;
          }>;
          openalexDbSizeBytes: number;
          partitions: Array<{
            id: number;
            entityType: string;
            s3Url: string;
            httpsUrl: string;
            updatedDate: string | null;
            partName: string;
            contentLength: number;
            recordCount: number;
            status: "unloaded" | "loading" | "loaded" | "error";
            importedCount: number;
            scannedCount: number;
            skippedCount: number;
            filterConfig: Record<string, unknown>;
            lastLoadedAt: string | null;
            lastDurationMs: number | null;
            errorMessage: string | null;
            createdAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/partitions/unload": {
    post: {
      body: {
        s3Urls?: Array<string> | undefined;
        s3Url?: string | undefined;
        unloadAll?: boolean | undefined;
      };
      responses: {
        200: {
          removedWorks: number;
          openalexDbSizeBytes: number;
          partitions: Array<{
            id: number;
            entityType: string;
            s3Url: string;
            httpsUrl: string;
            updatedDate: string | null;
            partName: string;
            contentLength: number;
            recordCount: number;
            status: "unloaded" | "loading" | "loaded" | "error";
            importedCount: number;
            scannedCount: number;
            skippedCount: number;
            filterConfig: Record<string, unknown>;
            lastLoadedAt: string | null;
            lastDurationMs: number | null;
            errorMessage: string | null;
            createdAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/preload-first-slice": {
    post: {
      body: {
        force?: boolean | undefined;
        maxRecords?: number | undefined;
        s3Url?: string | undefined;
      };
      responses: {
        200: {
          status: "already_loaded" | "preloaded" | "fallback_loaded";
          s3Url: string;
          importedCount: number;
          totalWorks: number;
          durationMs: number;
          cachedFilePath?: string | undefined;
          fromCache?: boolean | undefined;
          sampleUrns: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/s3-sync/status": {
    get: {
      responses: {
        200: {
          mode: string;
          openalexDbPath: string;
          openalexDbSizeBytes: number;
          openalexCacheDir: string;
          cachedPartitionsCount: number;
          cachedPartitionsSizeBytes: number;
          fts5Enabled: boolean;
          ftsIndexedCount: number;
          s3BucketUri: string;
          s3HttpsBaseUrl: string;
          s3BrowseUrl: string;
          s3WorksManifestUrl: string;
          paidRestApiForwarded: boolean;
          catalogStats: {
            totalWorks: number;
            openAccessWorks: number;
            localPdfWorks: number;
            distinctVenues: number;
            totalCitations: number;
            loadedPartitionsCount: number;
            totalPartitionsCount: number;
          };
          partitions: Array<{
            id: number;
            entityType: string;
            s3Url: string;
            httpsUrl: string;
            updatedDate: string | null;
            partName: string;
            contentLength: number;
            recordCount: number;
            status: "unloaded" | "loading" | "loaded" | "error";
            importedCount: number;
            scannedCount: number;
            skippedCount: number;
            filterConfig: Record<string, unknown>;
            lastLoadedAt: string | null;
            lastDurationMs: number | null;
            errorMessage: string | null;
            createdAt?: string | null | undefined;
            updatedAt?: string | null | undefined;
          }>;
          awsCliSyncCommand: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/search": {
    get: {
      query: {
        q?: string | undefined;
        query?: string | undefined;
        type?: string | undefined;
        author?: string | undefined;
        topic?: string | undefined;
        concept?: string | undefined;
        venue?: string | undefined;
        oa?: string | undefined;
        local_pdf?: string | undefined;
        year?: string | undefined;
        sort?: string | undefined;
        page?: string | undefined;
        per_page?: string | undefined;
        limit?: string | undefined;
        local_only?: string | undefined;
      };
      responses: {
        200: {
          results: Array<{
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
            inUserLibrary: boolean;
          }>;
          works: Array<{
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
            inUserLibrary: boolean;
          }>;
          totalCount: number;
          page: number;
          perPage: number;
          searchEngine: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/works": {
    post: {
      body: {
        title: string;
        urn?: string | undefined;
        openalexId?: string | null | undefined;
        doi?: string | null | undefined;
        arxivId?: string | null | undefined;
        pmid?: string | null | undefined;
        isbn?: string | null | undefined;
        modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
        modelscriptEntityId?: string | null | undefined;
        subtitle?: string | null | undefined;
        abstract?: string | null | undefined;
        workType?: string | undefined;
        publicationYear?: number | null | undefined;
        publicationDate?: string | null | undefined;
        venueName?: string | null | undefined;
        venueIssn?: string | null | undefined;
        publisher?: string | null | undefined;
        volume?: string | null | undefined;
        issue?: string | null | undefined;
        pages?: string | null | undefined;
        language?: string | null | undefined;
        license?: string | null | undefined;
        isOa?: boolean | undefined;
        oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
        oaUrl?: string | null | undefined;
        localPdfUrl?: string | null | undefined;
        localArtifactId?: number | null | undefined;
        externalLocations?:
          | Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>
          | undefined;
        authors?: unknown[] | undefined;
        concepts?:
          | Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>
          | undefined;
        citedByCount?: number | undefined;
        referencesCount?: number | undefined;
        countsByYear?:
          | Array<{
              year: number;
              cited_by_count: number;
            }>
          | undefined;
        referencedUrns?: Array<string> | undefined;
        relatedUrns?: Array<string> | undefined;
        citationKey?: string | undefined;
        canonicalUrl?: string | null | undefined;
      };
      responses: {
        201: {
          work: {
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          };
          citations: Record<string, string>;
          exports: Record<string, string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/works/{identifier}": {
    get: {
      params: {
        identifier: string;
      };
      responses: {
        200: {
          work: {
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          };
          citations: Record<string, string>;
          exports: Record<string, string>;
          citedByPosts: Array<{
            id: number;
            postId: number;
            content: string | null;
            createdAt: string;
            likeCount: number;
            repostCount: number;
            replyCount: number;
            author: {
              username: string;
              displayName: string;
              avatarUrl: string | null;
            };
          }>;
          referencedWorks: Array<{
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          }>;
          relatedWorks: Array<{
            id?: number | undefined;
            urn: string;
            openalexId?: string | null | undefined;
            doi?: string | null | undefined;
            arxivId?: string | null | undefined;
            pmid?: string | null | undefined;
            isbn?: string | null | undefined;
            modelscriptEntityType?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | undefined;
            modelscriptEntityId?: string | null | undefined;
            title: string;
            subtitle?: string | null | undefined;
            abstract?: string | null | undefined;
            workType: string;
            publicationYear?: number | null | undefined;
            publicationDate?: string | null | undefined;
            venueName?: string | null | undefined;
            venueIssn?: string | null | undefined;
            publisher?: string | null | undefined;
            volume?: string | null | undefined;
            issue?: string | null | undefined;
            pages?: string | null | undefined;
            language?: string | null | undefined;
            license?: string | null | undefined;
            isOa: boolean;
            oaStatus?: "gold" | "green" | "hybrid" | "bronze" | "closed" | "local" | undefined;
            oaUrl?: string | null | undefined;
            localPdfUrl?: string | null | undefined;
            localArtifactId?: number | null | undefined;
            externalLocations: Array<{
              source: string;
              hostType: "publisher" | "repository" | "preprint" | "aggregator" | "local_instance";
              landingPageUrl?: string | undefined;
              pdfUrl?: string | undefined;
              isOa?: boolean | undefined;
              version?: string | undefined;
              license?: string | undefined;
            }>;
            authors: Array<{
              name: string;
              given?: string | undefined;
              family?: string | undefined;
              openalexId?: string | undefined;
              orcid?: string | undefined;
              affiliation?: string | undefined;
              country?: string | undefined;
              username?: string | undefined;
            }>;
            concepts: Array<{
              name: string;
              openalexId?: string | undefined;
              wikidata?: string | undefined;
              level?: number | undefined;
              score?: number | undefined;
            }>;
            citedByCount: number;
            referencesCount: number;
            countsByYear: Array<{
              year: number;
              cited_by_count: number;
            }>;
            referencedUrns: Array<string>;
            relatedUrns: Array<string>;
            citationKey: string;
            sourcePageUrl: string;
            canonicalUrl?: string | null | undefined;
            fwci?: number | null | undefined;
            partitionUrl?: string | null | undefined;
            createdAt?: string | undefined;
            updatedAt?: string | undefined;
          }>;
          libraryItem: Record<string, unknown> | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/references/works/{splat}": {
    get: {
      params: {
        splat: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/repos": {
    get: {
      query: {
        username?: string | undefined;
      };
      responses: {
        200: {
          repos: Array<{
            id: number;
            user_id: number;
            provider: string;
            namespace: string;
            project: string;
            external_id: string | null;
            description: string | null;
            avatar_url: string | null;
            pinned: number;
            created_at: string;
            username?: string | undefined;
            display_name?: string | null | undefined;
            repo_full_name?: string | undefined;
            name?: string | undefined;
            default_branch?: string | undefined;
            visibility?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        provider: string;
        external_repo_id: string;
        repo_full_name: string;
        default_branch?: string | undefined;
        description?: string | undefined;
        avatar_url?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          repo: {
            id: number;
            user_id: number;
            provider: string;
            namespace: string;
            project: string;
            external_id: string | null;
            description: string | null;
            avatar_url: string | null;
            pinned: number;
            created_at: string;
            username?: string | undefined;
            display_name?: string | null | undefined;
            repo_full_name?: string | undefined;
            name?: string | undefined;
            default_branch?: string | undefined;
            visibility?: string | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/repos/popular": {
    get: {
      query: {
        limit?: string | undefined;
      };
      responses: {
        200: {
          repos: Array<{
            id: number;
            user_id: number;
            provider: string;
            namespace: string;
            project: string;
            external_id: string | null;
            description: string | null;
            avatar_url: string | null;
            pinned: number;
            created_at: string;
            username?: string | undefined;
            display_name?: string | null | undefined;
            repo_full_name?: string | undefined;
            name?: string | undefined;
            default_branch?: string | undefined;
            visibility?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/repos/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/repos/{id}/reviews": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/repos/{id}/webhooks": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/repos/{id}/webhooks/{webhookId}": {
    delete: {
      params: {
        id: string;
        webhookId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/adjudication": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/campaigns": {
    get: {
      query: {
        status?: string | undefined;
        dialect?: string | undefined;
        limit?: number | undefined;
      };
      responses: {
        200: {
          campaigns: Array<{
            id: number;
            slug: string;
            title: string;
            description: string;
            dialect: string;
            challengeType: string;
            targetAnnotations: number;
            completedAnnotations: number;
            consensusMinVotes: number;
            consensusAgreementThreshold: number;
            bountyPoints: number;
            status: string;
            createdBy: number | null;
            challengeCount: number;
            resolvedChallengeCount: number;
            needsAdjudicationCount: number;
            progressPct: number;
            createdAt: string;
            updatedAt: string;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/challenges": {
    get: {
      query: {
        spaceId?: string | undefined;
        space_id?: string | undefined;
        dialect?: string | undefined;
        challengeType?: string | undefined;
        status?: string | undefined;
        consensusStatus?: string | undefined;
        campaignId?: string | undefined;
        limit?: number | undefined;
      };
      responses: {
        200: {
          challenges: Array<{
            id: number;
            postId: number | null;
            campaignId: number | null;
            spaceId: string | null;
            createdBy: number | null;
            challengeType: "pairwise_arena" | "fix_it_bounty" | "tolerance_labeling";
            dialect: string;
            title: string;
            prompt: string;
            deltaTTrigger: number | null;
            priorityScore: number;
            consensusStatus: "pending" | "consensus_reached" | "needs_adjudication" | "adjudicated";
            winningCandidateId: number | null;
            skipCount: number;
            flagCount: number;
            status: string;
            annotationCount: number;
            aiGovernance: {
              allowRag: boolean;
              allowPretrain: boolean;
              allowPosttrain: boolean;
              tenantScope: "public" | "org" | "project-private";
              license?: string | undefined;
              reciprocalTrainingLicense?: string | undefined;
              attributionRequired?: boolean | undefined;
              royaltyBps?: number | undefined;
              licenseTier?: "open-attribution" | "commercial-revshare" | "org-private" | undefined;
              revocationTombstoneCid?: string | undefined;
            };
            candidates: Array<{
              id: number;
              label: string;
              dialect: string;
              artifactId: string | null;
              mInit: number;
              tokenCount: number;
              formalCert: {
                gate1GlrSyntax: boolean;
                gate2QudvUnits: boolean;
                gate3SmtFeasibility: boolean;
                gate4DaeBalance: boolean;
                verifierEngine?: "wasm_glr" | "heuristic_fallback" | undefined;
                cadClearance?: boolean | undefined;
                simulationVerified?: boolean | undefined;
                diagnostics: Array<string>;
                verifiedAtIso: string;
              } | null;
            }>;
            createdAt: string;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/challenges/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/challenges/{id}/adjudicate": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/challenges/{id}/annotate": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/challenges/{id}/skip-or-flag": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/export/dataset-posttrain": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/leaderboard": {
    get: {
      query: {
        domain?: string | undefined;
        dialect?: string | undefined;
        limit?: number | undefined;
      };
      responses: {
        200: {
          domain: string;
          leaderboard: Array<{
            rank: number;
            userId: number;
            username: string;
            displayName: string;
            domain: string;
            trustScore: number;
            verifiedFixes: number;
            totalAnnotations: number;
            honeypotHits: number;
            honeypotMisses: number;
            honeypotAccuracy: number | null;
            score: number;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/queue/next": {
    get: {
      query: {
        spaceId?: string | undefined;
        space_id?: string | undefined;
        dialect?: string | undefined;
        challengeType?: string | undefined;
        campaignId?: string | undefined;
      };
      responses: {
        200: {
          challenge: {
            id: number;
            postId: number | null;
            campaignId: number | null;
            spaceId: string | null;
            createdBy: number | null;
            challengeType: "pairwise_arena" | "fix_it_bounty" | "tolerance_labeling";
            dialect: string;
            title: string;
            prompt: string;
            sourceCode: string | null;
            sourceHypergraph: {
              exampleId: string;
              uri: string;
              dialect: string;
              mInit: number;
              tokenIds: Array<number>;
              groupIds: Array<number>;
              relTypeIds: Array<number>;
              relSigns: Array<number>;
              spans: Array<{
                index: number;
                text: string;
                startOffset: number;
                endOffset: number;
                startLine: number;
                startColumn: number;
                endLine: number;
                endColumn: number;
                tokenId: number;
                groupId: number;
                relTypeId: number;
                relSign: number;
                symbolName?: string | undefined;
                symbolKind?: string | undefined;
                ontologyIri?: string | undefined;
              }>;
              groups: Array<{
                groupId: number;
                label: string;
                primaryRelType: number;
                tokenCount: number;
                symbolName?: string | undefined;
                ontologyIri?: string | undefined;
                toleranceSpec?:
                  | {
                      lower?: number | undefined;
                      upper?: number | undefined;
                      unit?: string | undefined;
                    }
                  | undefined;
              }>;
              formalCert?:
                | {
                    gate1GlrSyntax: boolean;
                    gate2QudvUnits: boolean;
                    gate3SmtFeasibility: boolean;
                    gate4DaeBalance: boolean;
                    verifierEngine?: "wasm_glr" | "heuristic_fallback" | undefined;
                    cadClearance?: boolean | undefined;
                    simulationVerified?: boolean | undefined;
                    diagnostics: Array<string>;
                    verifiedAtIso: string;
                  }
                | undefined;
            } | null;
            deltaTTrigger: number | null;
            priorityScore: number;
            consensusStatus: "pending" | "consensus_reached" | "needs_adjudication" | "adjudicated";
            status: string;
            skipCount: number;
            flagCount: number;
            blindMode: boolean;
            presentationOrder: Array<number>;
            candidates: Array<{
              id: number;
              slotIndex: number;
              blindLabel: string;
              label: string;
              code: string;
              dialect: string;
              artifactId: string | null;
              mInit: number;
              tokenCount: number;
              formalCert: {
                gate1GlrSyntax: boolean;
                gate2QudvUnits: boolean;
                gate3SmtFeasibility: boolean;
                gate4DaeBalance: boolean;
                verifierEngine?: "wasm_glr" | "heuristic_fallback" | undefined;
                cadClearance?: boolean | undefined;
                simulationVerified?: boolean | undefined;
                diagnostics: Array<string>;
                verifiedAtIso: string;
              } | null;
              hypergraph: {
                exampleId: string;
                uri: string;
                dialect: string;
                mInit: number;
                tokenIds: Array<number>;
                groupIds: Array<number>;
                relTypeIds: Array<number>;
                relSigns: Array<number>;
                spans: Array<{
                  index: number;
                  text: string;
                  startOffset: number;
                  endOffset: number;
                  startLine: number;
                  startColumn: number;
                  endLine: number;
                  endColumn: number;
                  tokenId: number;
                  groupId: number;
                  relTypeId: number;
                  relSign: number;
                  symbolName?: string | undefined;
                  symbolKind?: string | undefined;
                  ontologyIri?: string | undefined;
                }>;
                groups: Array<{
                  groupId: number;
                  label: string;
                  primaryRelType: number;
                  tokenCount: number;
                  symbolName?: string | undefined;
                  ontologyIri?: string | undefined;
                  toleranceSpec?:
                    | {
                        lower?: number | undefined;
                        upper?: number | undefined;
                        unit?: string | undefined;
                      }
                    | undefined;
                }>;
                formalCert?:
                  | {
                      gate1GlrSyntax: boolean;
                      gate2QudvUnits: boolean;
                      gate3SmtFeasibility: boolean;
                      gate4DaeBalance: boolean;
                      verifierEngine?: "wasm_glr" | "heuristic_fallback" | undefined;
                      cadClearance?: boolean | undefined;
                      simulationVerified?: boolean | undefined;
                      diagnostics: Array<string>;
                      verifiedAtIso: string;
                    }
                  | undefined;
              };
            }>;
            createdAt: string;
          } | null;
          presentationOrder: Array<number>;
          remainingCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/reputation/me": {
    get: {
      responses: {
        200: {
          reputation: Array<{
            user_id: number;
            domain: string;
            trust_score: number;
            total_annotations: number;
            honeypot_hits: number;
            honeypot_misses: number;
            verified_fixes: number;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/sft-pack": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlhf/stewards": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/benchmarks": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/envs": {
    get: {
      query: {
        modality?: string | undefined;
        q?: string | undefined;
        spaceId?: string | undefined;
      };
      responses: {
        200: {
          environments: Array<{
            envId: string;
            org: string;
            slug: string;
            name: string;
            version: string;
            description?: string | undefined;
            license?: string | undefined;
            languages: Array<string>;
            modality: string;
            episodeMode: string;
            procedural: boolean;
            sealedEval: boolean;
            ciBadge: string;
            passed: boolean;
            p50Ms: number;
            p95Ms: number;
            manifestSha256: string;
            episode?:
              | {
                  mode: string;
                  maxTurns: number;
                  editablePaths: Array<string>;
                  allowedTools: Array<string>;
                }
              | undefined;
            sandbox?:
              | {
                  timeoutMs: number;
                  memoryLimitMiB: number;
                  fuelBudget: number;
                  sealedEval: boolean;
                }
              | undefined;
            publicParams?:
              | Record<
                  string,
                  {
                    dist: string;
                    min?: number | undefined;
                    max?: number | undefined;
                    values?: unknown[] | undefined;
                    unit?: string | undefined;
                    visibility?: string | undefined;
                  }
                >
              | undefined;
            publicFiles: Array<string>;
            editableFiles: Array<string>;
            redactedManifest: {
              name: string;
              version: string;
              description?: string | undefined;
              license?: string | undefined;
              main?: string | undefined;
              languages?: Array<string> | undefined;
            };
            spaceId?: string | undefined;
            spaceNamespace?: string | undefined;
            spaceSlug?: string | undefined;
            leaderboardCount: number;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/envs/{org}/{name}": {
    get: {
      params: {
        org: string;
        name: string;
      };
      responses: {
        200: {
          environment: {
            envId: string;
            org: string;
            slug: string;
            name: string;
            version: string;
            description?: string | undefined;
            license?: string | undefined;
            languages: Array<string>;
            modality: string;
            episodeMode: string;
            procedural: boolean;
            sealedEval: boolean;
            ciBadge: string;
            passed: boolean;
            p50Ms: number;
            p95Ms: number;
            manifestSha256: string;
            episode?:
              | {
                  mode: string;
                  maxTurns: number;
                  editablePaths: Array<string>;
                  allowedTools: Array<string>;
                }
              | undefined;
            sandbox?:
              | {
                  timeoutMs: number;
                  memoryLimitMiB: number;
                  fuelBudget: number;
                  sealedEval: boolean;
                }
              | undefined;
            publicParams?:
              | Record<
                  string,
                  {
                    dist: string;
                    min?: number | undefined;
                    max?: number | undefined;
                    values?: unknown[] | undefined;
                    unit?: string | undefined;
                    visibility?: string | undefined;
                  }
                >
              | undefined;
            publicFiles: Array<string>;
            editableFiles: Array<string>;
            redactedManifest: {
              name: string;
              version: string;
              description?: string | undefined;
              license?: string | undefined;
              main?: string | undefined;
              languages?: Array<string> | undefined;
            };
            spaceId?: string | undefined;
            spaceNamespace?: string | undefined;
            spaceSlug?: string | undefined;
            leaderboardCount: number;
          };
          leaderboard: Array<{
            envId: string;
            modelId: string;
            seed: number;
            turns: number;
            reward: number;
            hardPass: boolean;
            certified: boolean;
            certificate: {
              certificateId: string;
              verdictSha256: string;
              manifestSha256: string;
              timestampMs: number;
              keyId: string;
              algorithm: "Ed25519";
              signatureBase64: string;
            };
            timestampMs: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/envs/{org}/{name}/export": {
    get: {
      params: {
        org: string;
        name: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/eval-jobs": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/eval-jobs/{jobId}": {
    get: {
      params: {
        jobId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/leaderboard": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/public-key": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/sealed-submit": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/submit-trace": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/rlvr/verify-certificate": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs": {
    get: {
      query: {
        spaceId?: string | undefined;
        space_id?: string | undefined;
        status?: string | undefined;
        recipeName?: string | undefined;
        recipe_name?: string | undefined;
        backend?: string | undefined;
        limit?: number | undefined;
        offset?: number | undefined;
      };
      responses: {
        200: {
          runs: Array<{
            id: number;
            runUid: string;
            recipeName: string;
            recipeVersion: string;
            modelName: string | null;
            backend: "webgpu" | "pytorch" | "slurm";
            status: "queued" | "running" | "paused" | "completed" | "failed" | "cancelled";
            hyperparams: Record<string, unknown>;
            shardIds: Array<string>;
            slurmJobId: string | null;
            latestCheckpointKey: string | null;
            evalReport: {
              promoted: boolean;
              totalCases: number;
              formalGatePassRate: number;
              nonTrivialPassRate: number;
              rewardHackingRate: number;
              diskAnnRecallAtK: number;
              calibration: {
                ece: number;
                meanSpreadOnErrors: number;
                meanSpreadOnValid: number;
                separationGap: number;
                sampleCount: number;
              };
              failureReasons: Array<string>;
              perCase: Array<{
                caseId: string;
                formalPassed: boolean;
                behavioralPassed: boolean;
                rewardHacking: boolean;
                rewardHackingReasons: Array<string>;
                outputSpreadDeltaT: number;
              }>;
            } | null;
            startedAt: string | null;
            finishedAt: string | null;
            createdBy: number | null;
            createdAt: string;
            updatedAt: string;
            spaceId: string | null;
          }>;
          total: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/living-triggers": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/living-triggers/evaluate": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/slm-recipe/burst-hpc": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/slm-recipe/dispatch": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/{runUid}": {
    get: {
      params: {
        runUid: string;
      };
      responses: {
        200: {
          run: {
            id: number;
            runUid: string;
            recipeName: string;
            recipeVersion: string;
            modelName: string | null;
            backend: "webgpu" | "pytorch" | "slurm";
            status: "queued" | "running" | "paused" | "completed" | "failed" | "cancelled";
            hyperparams: Record<string, unknown>;
            shardIds: Array<string>;
            slurmJobId: string | null;
            latestCheckpointKey: string | null;
            evalReport: {
              promoted: boolean;
              totalCases: number;
              formalGatePassRate: number;
              nonTrivialPassRate: number;
              rewardHackingRate: number;
              diskAnnRecallAtK: number;
              calibration: {
                ece: number;
                meanSpreadOnErrors: number;
                meanSpreadOnValid: number;
                separationGap: number;
                sampleCount: number;
              };
              failureReasons: Array<string>;
              perCase: Array<{
                caseId: string;
                formalPassed: boolean;
                behavioralPassed: boolean;
                rewardHacking: boolean;
                rewardHackingReasons: Array<string>;
                outputSpreadDeltaT: number;
              }>;
            } | null;
            startedAt: string | null;
            finishedAt: string | null;
            createdBy: number | null;
            createdAt: string;
            updatedAt: string;
            spaceId: string | null;
          };
          metrics: Array<{
            id: number;
            runId: number;
            step: number;
            epoch: number | null;
            centerLoss: number | null;
            worstCaseLoss: number | null;
            mActive: number | null;
            maxSpreadDeltaT: number | null;
            prunedCount: number;
            mergedCount: number;
            expandedCount: number;
            girardCapCount: number;
            gate1To4PassRate: number | null;
            ece: number | null;
            wqRecallAtK: number | null;
            extra: Record<string, unknown>;
            recordedAt: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/{runUid}/checkpoint": {
    get: {
      params: {
        runUid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/{runUid}/dispatch": {
    post: {
      params: {
        runUid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/{runUid}/metrics": {
    post: {
      params: {
        runUid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/{runUid}/status": {
    post: {
      params: {
        runUid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/{runUid}/telemetry": {
    get: {
      params: {
        runUid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        runUid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/runs/{runUid}/worker-callback": {
    post: {
      params: {
        runUid: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/alarms": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/alarms/collapse": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/alarms/raise": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/alarms/{alarmId}/ack": {
    post: {
      params: {
        alarmId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/alarms/{alarmId}/shelve": {
    post: {
      params: {
        alarmId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/compile": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/copilot/query": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/copilot/switching-card": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/rlvr/evaluate": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/shield/verify": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/state": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/tags/{tagId}": {
    post: {
      params: {
        tagId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/scada/what-if": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/search/completions": {
    get: {
      query: {
        q?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          topics: Array<{
            id: number;
            display_name: string;
            current_score: number;
          }>;
          users: Array<{
            id: number;
            username: string;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            bio?: string | null | undefined;
          }>;
          packages: Array<{
            id: number;
            name: string;
            description?: string | null | undefined;
          }>;
          repositories: Array<{
            id: number;
            provider: string;
            namespace: string;
            project: string;
            description?: string | null | undefined;
            avatar_url?: string | null | undefined;
          }>;
          wikiArticles: Array<{
            slug: string;
            title: string;
            domain: string;
            tier: string;
          }>;
          qaThreads: Array<{
            id: string;
            title: string;
            domain: string;
            status: string;
            upvotes: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/setup/complete": {
    post: {
      body: {
        setupToken?: string | undefined;
        profileTier?: string | undefined;
        admin?:
          | {
              username: string;
              email: string;
              password: string;
              displayName?: string | undefined;
            }
          | undefined;
        settings?: Record<string, unknown> | undefined;
        ingressMode?: "direct" | "cloudflare" | undefined;
        tunnelToken?: string | undefined;
        cloudflareTunnelConfigured?: boolean | undefined;
        initialInvitesCount?: number | undefined;
        initialInviteMaxUses?: number | undefined;
        initialInviteCredits?: number | undefined;
        initialInviteRole?: "user" | "moderator" | "auditor" | undefined;
        createInitialBackup?: boolean | undefined;
        migrationBundle?: Record<string, unknown> | null | undefined;
      };
      responses: {
        201: {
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
            onboarding_completed: boolean;
          };
          settings: Record<string, unknown>;
          invites: Array<{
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
          }>;
          backupSnapshot: {
            fileName: string;
            sizeBytes: number;
            createdAt: string;
            sha256: string;
          } | null;
          importedBundle: {
            success: boolean;
            settingsUpdated: boolean;
            importedDomains: number;
            importedFlags: number;
            importedQuarantines: number;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/setup/reset": {
    post: {
      responses: {
        200: {
          success: boolean;
          needsSetup: boolean;
          hasAdmin: boolean;
          setupCompleted: boolean;
          reopened: boolean;
          userCount?: number | undefined;
          settings: Record<string, unknown>;
          preflight: Record<string, unknown>;
          edition: "ce" | "ee" | "fe";
          airgapEnforced: boolean;
          presets: Record<
            string,
            {
              id: string;
              label: string;
              description: string;
              registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
              federationMode: "disabled" | "open" | "mesh" | "consortium";
              waitlistEnabled?: boolean | undefined;
              userInvitesEnabled?: boolean | undefined;
              onboardingWizardEnabled?: boolean | undefined;
              academicFastTrackEnabled?: boolean | undefined;
              requireAdmin2FA?: boolean | undefined;
              autoQuarantineReportThreshold: number;
              backupRetentionCount: number;
              defaultInstanceName: string;
              defaultInstanceBadge: string;
              defaultDocsBaseUrl: string;
              defaultShowPoweredBy: boolean;
            }
          >;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/setup/status": {
    get: {
      responses: {
        200: {
          needsSetup: boolean;
          hasAdmin: boolean;
          setupCompleted: boolean;
          reopened: boolean;
          userCount?: number | undefined;
          settings: Record<string, unknown>;
          preflight: Record<string, unknown>;
          edition: "ce" | "ee" | "fe";
          airgapEnforced: boolean;
          presets: Record<
            string,
            {
              id: string;
              label: string;
              description: string;
              registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
              federationMode: "disabled" | "open" | "mesh" | "consortium";
              waitlistEnabled?: boolean | undefined;
              userInvitesEnabled?: boolean | undefined;
              onboardingWizardEnabled?: boolean | undefined;
              academicFastTrackEnabled?: boolean | undefined;
              requireAdmin2FA?: boolean | undefined;
              autoQuarantineReportThreshold: number;
              backupRetentionCount: number;
              defaultInstanceName: string;
              defaultInstanceBadge: string;
              defaultDocsBaseUrl: string;
              defaultShowPoweredBy: boolean;
            }
          >;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/simulate": {
    post: {
      body: ApiSchemas["SimulateRequest"];
      responses: {
        200: ApiSchemas["JobStatusResponse"];
        202: ApiSchemas["JobStatusResponse"];
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/simulate/{jobId}": {
    get: {
      params: {
        jobId: string;
      };
      responses: {
        200: ApiSchemas["JobStatusResponse"];
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        404: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/ai/draft": {
    post: {
      body: {
        artifactId?: number | string | null | undefined;
        artifact_id?: number | string | null | undefined;
        artifactIds?: Array<number | string> | undefined;
        artifactMeta?:
          | {
              viewType?: string | undefined;
              title?: string | undefined;
              viewConfig?: Record<string, unknown> | string | undefined;
            }
          | undefined;
        artifact_view?: Record<string, unknown> | undefined;
        existingText?: string | undefined;
        tone?: string | undefined;
        isNotebook?: boolean | undefined;
      };
      responses: {
        200: {
          draft: string;
          notebookTitle: string;
          notebookSummary: string;
          domain: string;
          highlights: Array<string>;
          hashtags: Array<string>;
          suggestedHashtags: Array<string>;
          source: "remote-llm" | "remote-deterministic";
          provider: "remote-llm" | "remote-deterministic";
          model: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/ai/polish": {
    post: {
      body: {
        content?: string | undefined;
        text?: string | undefined;
        mode?: "polish" | "concise" | "expand" | "hashtags" | undefined;
        artifactId?: number | string | undefined;
        artifact_id?: number | string | undefined;
      };
      responses: {
        200: {
          polished: string;
          mode: "polish" | "concise" | "expand" | "hashtags";
          domain: string;
          hashtags: Array<string>;
          suggestedHashtags: Array<string>;
          source: "remote-llm" | "remote-deterministic";
          provider: "remote-llm" | "remote-deterministic";
          model: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/artifact-views": {
    get: {
      query: {
        types?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          items: Array<{
            id: number;
            view_type: string;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
            created_at?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        artifact_type: string;
        view_config?: Record<string, unknown> | string | undefined;
        title?: string | undefined;
      };
      responses: {
        201: {
          id: number;
          thumbnail_url: string | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/artifact-views/from-hpc-job": {
    post: {
      body: {
        jobId: number | string;
        colormap?: string | undefined;
        activeField?: string | undefined;
        title?: string | undefined;
      };
      responses: {
        201: {
          id: number;
          artifactId: number;
          suggestedCaption: string;
          viewConfig: Record<string, unknown>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/artifact-views/{id}": {
    get: {
      params: {
        id: string;
      };
      query: {
        embed_token?: string | undefined;
      };
      responses: {
        200: {
          artifactView: {
            id: number;
            creator_id?: number | undefined;
            author_id?: number | undefined;
            view_type: string;
            source_type?: string | undefined;
            source_ref?: string | null | undefined;
            title?: string | null | undefined;
            view_config: string;
            thumbnail_url?: string | null | undefined;
            remote_origin_url?: string | null | undefined;
            created_at?: string | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        id: string;
      };
      body: {
        view_config?: Record<string, unknown> | string | undefined;
        viewConfig?: Record<string, unknown> | string | undefined;
        artifact_type?: string | undefined;
        title?: string | undefined;
      };
      responses: {
        200: {
          id: number;
          artifactView: {
            id: number;
            creator_id?: number | undefined;
            author_id?: number | undefined;
            view_type: string;
            source_type?: string | undefined;
            source_ref?: string | null | undefined;
            title?: string | null | undefined;
            view_config: string;
            thumbnail_url?: string | null | undefined;
            remote_origin_url?: string | null | undefined;
            created_at?: string | undefined;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/artifact-views/{id}/thumbnail": {
    put: {
      params: {
        id: string;
      };
      body: {
        dataUrl?: string | undefined;
        image?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          thumbnailUrl: string;
          message?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/bookmarks": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/explore": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
        artifactType?: string | undefined;
        tag?: string | undefined;
        q?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/feeds": {
    get: {
      responses: {
        200: {
          feeds: Array<{
            id: number;
            url: string;
            user_id: number;
            title: string | null;
            description: string | null;
            site_url: string | null;
            last_fetched_at: string | null;
            last_guid: string | null;
            created_at: string;
            etag?: string | null | undefined;
            last_modified?: string | null | undefined;
            poll_interval_mins?: number | undefined;
            last_polled_at?: string | null | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/feeds/subscribe": {
    post: {
      body: {
        url: string;
      };
      responses: {
        200: {
          success: boolean;
          feed?:
            | {
                id: number;
                url: string;
                user_id: number;
                title: string | null;
                description: string | null;
                site_url: string | null;
                last_fetched_at: string | null;
                last_guid: string | null;
                created_at: string;
                etag?: string | null | undefined;
                last_modified?: string | null | undefined;
                poll_interval_mins?: number | undefined;
                last_polled_at?: string | null | undefined;
                username?: string | undefined;
                display_name?: string | null | undefined;
                avatar_url?: string | null | undefined;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/feeds/{id}/unsubscribe": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/filters": {
    get: {
      responses: {
        200: {
          filters: Array<{
            id: number;
            user_id?: number | null | undefined;
            title: string;
            context: Array<"home" | "notifications" | "public" | "thread" | "account">;
            contexts?: Array<"home" | "notifications" | "public" | "thread" | "account"> | undefined;
            filter_action: "warn" | "hide" | "drop";
            keywords: Array<{
              keyword: string;
              whole_word?: boolean | undefined;
            }>;
            expires_at?: string | null | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        title: string;
        context?: Array<string> | undefined;
        filter_action?: "warn" | "hide" | "drop" | undefined;
        filterAction?: "warn" | "hide" | "drop" | undefined;
        keywords?: unknown[] | undefined;
        keywords_attributes?: unknown[] | undefined;
        expires_at?: string | null | undefined;
        expiresAt?: string | null | undefined;
      };
      responses: {
        201: {
          filter: {
            id: number;
            user_id?: number | null | undefined;
            title: string;
            context: Array<"home" | "notifications" | "public" | "thread" | "account">;
            contexts?: Array<"home" | "notifications" | "public" | "thread" | "account"> | undefined;
            filter_action: "warn" | "hide" | "drop";
            keywords: Array<{
              keyword: string;
              whole_word?: boolean | undefined;
            }>;
            expires_at?: string | null | undefined;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/filters/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        id: string;
      };
      body: {
        title?: string | undefined;
        context?: Array<string> | undefined;
        filter_action?: "warn" | "hide" | "drop" | undefined;
        filterAction?: "warn" | "hide" | "drop" | undefined;
        keywords?: unknown[] | undefined;
        keywords_attributes?: unknown[] | undefined;
        expires_at?: string | null | undefined;
        expiresAt?: string | null | undefined;
      };
      responses: {
        200: {
          filter: {
            id: number;
            user_id?: number | null | undefined;
            title: string;
            context: Array<"home" | "notifications" | "public" | "thread" | "account">;
            contexts?: Array<"home" | "notifications" | "public" | "thread" | "account"> | undefined;
            filter_action: "warn" | "hide" | "drop";
            keywords: Array<{
              keyword: string;
              whole_word?: boolean | undefined;
            }>;
            expires_at?: string | null | undefined;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/notifications": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
        category?: string | undefined;
      };
      responses: {
        200: {
          notifications: Array<{
            id: number;
            user_id: number;
            actor_id: number;
            type: string;
            post_id: number | null;
            metadata: Record<string, unknown> | null;
            read: number;
            archived?: number | undefined;
            starred?: number | undefined;
            created_at: string;
            actor_username?: string | undefined;
            actor_display_name?: string | null | undefined;
            actor_avatar_url?: string | null | undefined;
            post_content?: string | null | undefined;
            post_artifact_config?: string | null | undefined;
            post_artifact_type?: string | null | undefined;
          }>;
          unreadCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/notifications/read": {
    post: {
      body: {
        category?: string | undefined;
        id?: number | undefined;
        notification_id?: number | undefined;
        ids?: Array<number> | undefined;
        notification_ids?: Array<number> | undefined;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/notifications/triage": {
    post: {
      body: {
        category?: string | undefined;
        archived?: boolean | undefined;
        starred?: boolean | undefined;
        read?: boolean | undefined;
        id?: number | undefined;
        notification_id?: number | undefined;
        ids?: Array<number> | undefined;
        notification_ids?: Array<number> | undefined;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/notifications/unread-count": {
    get: {
      responses: {
        200: {
          unreadCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts": {
    post: {
      body: {
        content?: string | null | undefined;
        artifact_view_id?: string | number | null | undefined;
        artifactId?: string | number | null | undefined;
        reply_to_id?: string | number | null | undefined;
        quote_post_id?: string | number | null | undefined;
        repost_of_id?: string | number | null | undefined;
        client_signature?: string | undefined;
        key_id_string?: string | undefined;
        metadata?: Record<string, unknown> | undefined;
        reply_visibility?: string | undefined;
        visibility?: string | undefined;
        poll?: Record<string, unknown> | undefined;
        content_warning?: string | undefined;
        notebook?: Record<string, unknown> | undefined;
        cells?: unknown[] | undefined;
        proof?: Record<string, unknown> | undefined;
        proof_payload?: Record<string, unknown> | undefined;
      };
      responses: {
        201: {
          post: {
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          postId: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        id: string;
      };
      query: {
        format?: string | undefined;
      };
      responses: {
        200: {
          post: {
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        id: string;
      };
      body: {
        content?: string | null | undefined;
        artifact_view_id?: string | number | null | undefined;
        artifactId?: string | number | null | undefined;
        client_signature?: string | undefined;
        key_id_string?: string | undefined;
        metadata?: Record<string, unknown> | undefined;
        reply_visibility?: string | undefined;
        visibility?: string | undefined;
        content_warning?: string | null | undefined;
        notebook?: Record<string, unknown> | undefined;
        cells?: unknown[] | undefined;
        proof?: Record<string, unknown> | undefined;
        proof_payload?: Record<string, unknown> | undefined;
      };
      responses: {
        200: {
          post: {
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        id: string;
      };
      body: {
        content?: string | null | undefined;
        artifact_view_id?: string | number | null | undefined;
        artifactId?: string | number | null | undefined;
        client_signature?: string | undefined;
        key_id_string?: string | undefined;
        metadata?: Record<string, unknown> | undefined;
        reply_visibility?: string | undefined;
        visibility?: string | undefined;
        content_warning?: string | null | undefined;
        notebook?: Record<string, unknown> | undefined;
        cells?: unknown[] | undefined;
        proof?: Record<string, unknown> | undefined;
        proof_payload?: Record<string, unknown> | undefined;
      };
      responses: {
        200: {
          post: {
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/analytics": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          view_count?: number | undefined;
          like_count?: number | undefined;
          reply_count?: number | undefined;
          repost_count?: number | undefined;
          location_stats: Array<{
            country: string;
            views: number;
          }>;
          region_stats: Array<{
            country: string;
            region: string;
            views: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/bookmark": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          bookmarked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/card": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/escalate-issue": {
    post: {
      params: {
        id: string;
      };
      body: {
        spaceNamespace: string;
        spaceSlug: string;
        title?: string | undefined;
        description?: string | undefined;
        severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
        labels?: Array<string> | undefined;
      };
      responses: {
        201: {
          issue: {
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          };
          space: {
            id: string;
            namespace: string;
            slug: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/like": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          liked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/parents": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/poll/vote": {
    post: {
      params: {
        id: string;
      };
      body: {
        choices?: Array<number> | undefined;
        choice?: number | undefined;
      };
      responses: {
        200: {
          poll: {
            id: number;
            post_id: number;
            options: Array<{
              title: string;
              votes_count: number;
            }>;
            expires_at?: string | null | undefined;
            multiple: boolean;
            voters_count: number;
            votes_count: number;
            expired: boolean;
            voted?: boolean | undefined;
            own_votes?: Array<number> | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/quotes": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          quotes: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/replies": {
    get: {
      params: {
        id: string;
      };
      query: {
        limit?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/report": {
    post: {
      params: {
        id: string;
      };
      body: {
        reason: string;
        details?: string | undefined;
        forwardFederatedFlag?: boolean | undefined;
        ruleIds?: Array<number> | undefined;
        rule_ids?: Array<number> | undefined;
        category?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          reportId: number;
          status: string;
          federatedFlagQueued: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/repost": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          reposted: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/reposts": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          reposts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/revisions": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          postId: string;
          currentRev: number;
          revisions: Array<{
            rev: number;
            key_id?: number | null | undefined;
            commit_oid?: string | null | undefined;
            received_at: string;
            payload?: Record<string, unknown> | null | undefined;
            proof?: Record<string, unknown> | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/posts/{id}/view": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
          counted: boolean;
          ignored?: string | undefined;
          deduplicated?: boolean | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/reports": {
    post: {
      body: {
        targetType?: "post" | "user" | "package" | "repo" | undefined;
        targetResourceId?: string | undefined;
        postId?: number | undefined;
        targetUserId?: number | undefined;
        reason: string;
        details?: string | undefined;
        ruleIds?: Array<number> | undefined;
        rule_ids?: Array<number> | undefined;
        category?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          reportId: number;
          status: string;
          targetType: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/timeline": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
        artifactType?: string | undefined;
        tag?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/timeline/federated": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
        artifactType?: string | undefined;
        tag?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/timeline/following": {
    get: {
      query: {
        limit?: string | undefined;
        sort?: string | undefined;
        offset?: string | undefined;
        artifactType?: string | undefined;
        tag?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/topics/{concept}/posts": {
    get: {
      params: {
        concept: string;
      };
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
        artifactType?: string | undefined;
        sort?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/topics/{concept}/related": {
    get: {
      params: {
        concept: string;
      };
      query: {
        limit?: string | undefined;
      };
      responses: {
        200: {
          topics: Array<{
            concept: string;
            display_name: string;
            co_occurrence_count: number;
            post_count: number;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/trending": {
    get: {
      query: {
        limit?: string | undefined;
      };
      responses: {
        200: {
          topics: Array<{
            id: number;
            concept: string;
            location?: string | null | undefined;
            display_name: string;
            current_score: number;
            last_updated_at: string;
            real_score: number;
            post_count: number;
            unique_authors?: number | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/social/users/{username}/posts": {
    get: {
      params: {
        username: string;
      };
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
        type?: string | undefined;
      };
      responses: {
        200: {
          posts: Array<{
            id: number;
            id_str?: string | undefined;
            author_id: number;
            content: string | null;
            artifact_view_id?: number | null | undefined;
            reply_to_id?: number | null | undefined;
            quote_post_id?: number | null | undefined;
            repost_of_id?: number | null | undefined;
            view_count?: number | undefined;
            ap_id?: string | null | undefined;
            url?: string | null | undefined;
            metadata?: Record<string, unknown> | null | undefined;
            visibility?: string | undefined;
            reply_visibility?: string | undefined;
            is_silenced?: number | undefined;
            is_sensitive?: boolean | undefined;
            content_warning?: string | null | undefined;
            created_at: string;
            updated_at?: string | undefined;
            username?: string | undefined;
            display_name?: string | null | undefined;
            avatar_url?: string | null | undefined;
            account_type?: string | undefined;
            signing_verified?: boolean | undefined;
            like_count?: number | undefined;
            reply_count?: number | undefined;
            repost_count?: number | undefined;
            bookmark_count?: number | undefined;
            liked?: boolean | undefined;
            reposted?: boolean | undefined;
            bookmarked?: boolean | undefined;
            total_score?: number | undefined;
            diversity_score?: number | undefined;
            engagement_score?: number | undefined;
            client_signature?: string | undefined;
            key_id_string?: string | undefined;
            title?: string | null | undefined;
            thumbnail_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/solutions": {
    get: {
      responses: {
        200: {
          solutions: Array<{
            id: number;
            user_id: number;
            repo_id: number | null;
            slug: string;
            name: string;
            description: string | null;
            category: string;
            icon: string;
            supported_formats: Array<string>;
            is_public: number;
            created_at: string;
            updated_at: string;
            author_username?: string | undefined;
            author_display_name?: string | null | undefined;
            author_avatar_url?: string | null | undefined;
            latest_version?: string | null | undefined;
            bundle_url?: string | null | undefined;
            tauri_windows_url?: string | null | undefined;
            tauri_linux_url?: string | null | undefined;
            tauri_darwin_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/solutions/publish": {
    post: {
      body: {
        slug: string;
        name: string;
        description?: string | undefined;
        category?: string | undefined;
        icon?: string | undefined;
        supported_formats?: Array<string> | undefined;
        repo_id?: number | null | undefined;
        version: string;
        changelog?: string | undefined;
        bundle_url: string;
        tauri_windows_url?: string | null | undefined;
        tauri_linux_url?: string | null | undefined;
        tauri_darwin_url?: string | null | undefined;
        manifest?: Record<string, unknown> | null | undefined;
      };
      responses: {
        201: {
          success: boolean;
          solutionId: number;
          releaseId: number;
          url: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/solutions/{author}/{slug}": {
    get: {
      params: {
        author: string;
        slug: string;
      };
      responses: {
        200: {
          solution: {
            id: number;
            user_id: number;
            repo_id: number | null;
            slug: string;
            name: string;
            description: string | null;
            category: string;
            icon: string;
            supported_formats: Array<string>;
            is_public: number;
            created_at: string;
            updated_at: string;
            author_username?: string | undefined;
            author_display_name?: string | null | undefined;
            author_avatar_url?: string | null | undefined;
            latest_version?: string | null | undefined;
            bundle_url?: string | null | undefined;
            tauri_windows_url?: string | null | undefined;
            tauri_linux_url?: string | null | undefined;
            tauri_darwin_url?: string | null | undefined;
          };
          release: {
            id: number;
            solution_id: number;
            version: string;
            changelog: string | null;
            bundle_url: string;
            tauri_windows_url: string | null;
            tauri_linux_url: string | null;
            tauri_darwin_url: string | null;
            manifest_json: string | null;
            manifest?: Record<string, unknown> | null | undefined;
            created_at: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/solutions/{author}/{slug}/releases": {
    get: {
      params: {
        author: string;
        slug: string;
      };
      responses: {
        200: {
          releases: Array<{
            id: number;
            solution_id: number;
            version: string;
            changelog: string | null;
            bundle_url: string;
            tauri_windows_url: string | null;
            tauri_linux_url: string | null;
            tauri_darwin_url: string | null;
            manifest_json: string | null;
            manifest?: Record<string, unknown> | null | undefined;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces": {
    get: {
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
        ownerType?: string | undefined;
        namespace?: string | undefined;
        domainPreset?: string | undefined;
        search?: string | undefined;
      };
      responses: {
        200: {
          spaces: Array<{
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        slug: string;
        name: string;
        tagline?: string | undefined;
        description?: string | undefined;
        ownerType?: "user" | "organization" | undefined;
        organizationId?: number | undefined;
        organizationSlug?: string | undefined;
        domainPreset?: string | undefined;
        visibility?: "public" | "unlisted" | undefined;
        avatarUrl?: string | undefined;
        bannerUrl?: string | undefined;
        defaultBranch?: string | undefined;
      };
      responses: {
        201: {
          space: {
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          };
          channels: Array<{
            id: string;
            space_id: string;
            slug: string;
            name: string;
            topic: string | null;
            kind: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";
            position: number;
            is_private: boolean;
            unread_count?: number | undefined;
            unread_mentions_count?: number | undefined;
            created_at: string;
          }>;
          pages: Array<{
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
            author_username?: string | null | undefined;
            is_published: boolean;
            embedded_artifacts: unknown[];
            created_at: string;
            updated_at: string;
          }>;
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        403: ApiSchemas["ApiError"];
        409: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/my": {
    get: {
      responses: {
        200: {
          spaces: Array<{
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
            member_role: "owner" | "lead_engineer" | "approver" | "contributor" | "reviewer" | "viewer";
            channels: Array<{
              id: string;
              space_id: string;
              slug: string;
              name: string;
              topic: string | null;
              kind: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";
              position: number;
              is_private: boolean;
              unread_count?: number | undefined;
              unread_mentions_count?: number | undefined;
              created_at: string;
            }>;
            total_unread: number;
            total_mentions: number;
          }>;
          organizations: Array<{
            id: number;
            slug: string;
            name: string;
            display_name?: string | null | undefined;
            description: string | null;
            website?: string | null | undefined;
            billing_email?: string | null | undefined;
            avatar_url: string | null;
            banner_url?: string | null | undefined;
            location?: string | null | undefined;
            industry_preset?: string | null | undefined;
            is_verified?: number | undefined;
            created_by: number;
            created_at: string;
            role: "owner" | "maintainer" | "contributor";
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/presets": {
    get: {
      responses: {
        200: {
          presets: Array<{
            id: string;
            name: string;
            shortLabel: string;
            icon: string;
            accentColor: string;
            description: string;
            replacesTools: Array<string>;
            complianceStandards: Array<string>;
            languages: Array<string>;
            enabledTabs: Array<string>;
            defaultChannels: unknown[];
            starterDocs: unknown[];
            sampleCodeSnippet: {
              language: string;
              title: string;
              code: string;
            };
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/resolve-namespace/{slug}": {
    get: {
      params: {
        slug: string;
      };
      responses: {
        200: {
          kind: "organization" | "user";
          organization?:
            | {
                id: number;
                slug: string;
                name: string;
                display_name?: string | null | undefined;
                description: string | null;
                website?: string | null | undefined;
                billing_email?: string | null | undefined;
                avatar_url: string | null;
                banner_url?: string | null | undefined;
                location?: string | null | undefined;
                industry_preset?: string | null | undefined;
                is_verified?: number | undefined;
                created_by: number;
                created_at: string;
              }
            | undefined;
          members?:
            | Array<{
                org_id: number;
                user_id: number;
                username?: string | undefined;
                display_name?: string | null | undefined;
                avatar_url?: string | null | undefined;
                role: "owner" | "maintainer" | "contributor";
                created_at: string;
              }>
            | undefined;
          viewerRole?: "owner" | "maintainer" | "contributor" | undefined;
          user?:
            | {
                id: number;
                username: string;
                display_name: string | null;
                bio: string | null;
                avatar_url: string | null;
                banner_url: string | null;
                location: string | null;
                website: string | null;
                created_at: string;
              }
            | undefined;
          spaces: Array<{
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{id}/eq": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{id}/eq/{eqId}": {
    patch: {
      params: {
        id: string;
        eqId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{id}/rfq": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{id}/rfq/download": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{id}/rfq/latest": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}": {
    delete: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        slim?: "true" | "false" | undefined;
        include?: string | undefined;
      };
      responses: {
        200: {
          space: {
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          };
          preset: {
            id: string;
            name: string;
            shortLabel: string;
            icon: string;
            accentColor: string;
            description: string;
            replacesTools: Array<string>;
            complianceStandards: Array<string>;
            languages: Array<string>;
            enabledTabs: Array<string>;
            defaultChannels: unknown[];
            starterDocs: unknown[];
            sampleCodeSnippet: {
              language: string;
              title: string;
              code: string;
            };
          };
          channels: Array<{
            id: string;
            space_id: string;
            slug: string;
            name: string;
            topic: string | null;
            kind: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";
            position: number;
            is_private: boolean;
            unread_count?: number | undefined;
            unread_mentions_count?: number | undefined;
            created_at: string;
          }>;
          pages: Array<{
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
            author_username?: string | null | undefined;
            is_published: boolean;
            embedded_artifacts: unknown[];
            created_at: string;
            updated_at: string;
          }>;
          members: Array<{
            space_id: string;
            user_id: number;
            username: string;
            display_name: string | null;
            avatar_url: string | null;
            role: "owner" | "lead_engineer" | "approver" | "contributor" | "reviewer" | "viewer";
            created_at: string;
          }>;
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
          issues: Array<{
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          }>;
          viewerState: {
            isFollowing: boolean;
            role: string | null;
            canWrite: boolean;
            canAdmin: boolean;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        name?: string | undefined;
        tagline?: string | null | undefined;
        description?: string | null | undefined;
        domainPreset?: string | undefined;
        visibility?: string | undefined;
        avatarUrl?: string | null | undefined;
        bannerUrl?: string | null | undefined;
        defaultBranch?: string | undefined;
        enabledTabs?: Array<string> | undefined;
        settings?: Record<string, unknown> | undefined;
      };
      responses: {
        200: {
          space: {
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        name?: string | undefined;
        tagline?: string | null | undefined;
        description?: string | null | undefined;
        domainPreset?: string | undefined;
        visibility?: string | undefined;
        avatarUrl?: string | null | undefined;
        bannerUrl?: string | null | undefined;
        defaultBranch?: string | undefined;
        enabledTabs?: Array<string> | undefined;
        settings?: Record<string, unknown> | undefined;
      };
      responses: {
        200: {
          space: {
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/autocomplete": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        q?: string | undefined;
      };
      responses: {
        200: {
          suggestions: Array<{
            kind: "doc" | "channel" | "eco" | "member";
            id: string;
            label: string;
            reference: string;
            subtitle: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/branches": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        vault?: string | undefined;
      };
      responses: {
        200: {
          branches: Array<{
            name: string;
            default: boolean;
            commit?:
              | {
                  id: string;
                }
              | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/channels": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: {
          channels: Array<{
            id: string;
            space_id: string;
            slug: string;
            name: string;
            topic: string | null;
            kind: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";
            position: number;
            is_private: boolean;
            unread_count?: number | undefined;
            unread_mentions_count?: number | undefined;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        slug?: string | undefined;
        name?: string | undefined;
        topic?: string | null | undefined;
        kind?: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review" | undefined;
        isPrivate?: boolean | undefined;
      };
      responses: {
        201: {
          channel: {
            id: string;
            space_id: string;
            slug: string;
            name: string;
            topic: string | null;
            kind: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";
            position: number;
            is_private: boolean;
            unread_count?: number | undefined;
            unread_mentions_count?: number | undefined;
            created_at: string;
          };
          channels: Array<{
            id: string;
            space_id: string;
            slug: string;
            name: string;
            topic: string | null;
            kind: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";
            position: number;
            is_private: boolean;
            unread_count?: number | undefined;
            unread_mentions_count?: number | undefined;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/channels/{channelSlug}/messages": {
    get: {
      params: {
        namespace: string;
        slug: string;
        channelSlug: string;
      };
      query: {
        parentMessageId?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          channel: {
            id: string;
            space_id: string;
            slug: string;
            name: string;
            topic: string | null;
            kind: "text" | "announcement" | "bot_feed" | "telemetry" | "ecr_review";
            position: number;
            is_private: boolean;
            unread_count?: number | undefined;
            unread_mentions_count?: number | undefined;
            created_at: string;
          };
          messages: Array<{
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
            reactions: Record<string, Array<string>>;
            promoted_target_type: string | null;
            promoted_target_id: string | null;
            created_at: string;
            edited_at: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
        channelSlug: string;
      };
      body: {
        content: string;
        replyToId?: string | null | undefined;
        attachments?: unknown[] | undefined;
        embeddedArtifacts?: unknown[] | undefined;
      };
      responses: {
        201: {
          message: {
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
            reactions: Record<string, Array<string>>;
            promoted_target_type: string | null;
            promoted_target_id: string | null;
            created_at: string;
            edited_at: string | null;
          };
          botReply: {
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
            reactions: Record<string, Array<string>>;
            promoted_target_type: string | null;
            promoted_target_id: string | null;
            created_at: string;
            edited_at: string | null;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/channels/{channelSlug}/messages/{messageId}/promote": {
    post: {
      params: {
        namespace: string;
        slug: string;
        channelSlug: string;
        messageId: string;
      };
      body: {
        targetType?: "doc" | "eco" | "issue" | undefined;
        title?: string | undefined;
        description?: string | undefined;
        severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
      };
      responses: {
        201: {
          message: {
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
            reactions: Record<string, Array<string>>;
            promoted_target_type: string | null;
            promoted_target_id: string | null;
            created_at: string;
            edited_at: string | null;
          };
          doc?:
            | {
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
                author_username?: string | null | undefined;
                is_published: boolean;
                embedded_artifacts: unknown[];
                created_at: string;
                updated_at: string;
              }
            | undefined;
          eco?:
            | {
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
                impacted_models: Array<string>;
                simulation_gate_status: "pending" | "running" | "passed" | "failed";
                simulation_summary: Record<string, unknown>;
                promoted_from_msg_id: string | null;
                approvals: Array<{
                  eco_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  role: string;
                  decision: "approved" | "changes_requested" | "rejected";
                  comment: string | null;
                  signature_hex: string | null;
                  created_at: string;
                }>;
                created_at: string;
                updated_at: string;
              }
            | undefined;
          issue?:
            | {
                id: string;
                space_id: string;
                issue_number: number;
                title: string;
                description: string;
                status: "open" | "closed";
                severity: "minor" | "standard" | "major" | "safety_critical";
                author_id: number | null;
                author_username: string | null;
                impacted_models: Array<string>;
                labels: Array<string>;
                linked_pr_number: number | null;
                closed_at: string | null;
                external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
                external_key?: string | null | undefined;
                external_url?: string | null | undefined;
                external_updated_at?: string | null | undefined;
                sync_status?: "synced" | "pending_push" | "conflict" | undefined;
                comments?:
                  | Array<{
                      id: string;
                      issue_id: string;
                      user_id: number;
                      username: string;
                      display_name: string | null;
                      content: string;
                      created_at: string;
                    }>
                  | undefined;
                created_at: string;
                updated_at: string;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/channels/{channelSlug}/messages/{messageId}/reactions": {
    post: {
      params: {
        namespace: string;
        slug: string;
        channelSlug: string;
        messageId: string;
      };
      body: {
        emoji?: string | undefined;
      };
      responses: {
        200: {
          message: {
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
            reactions: Record<string, Array<string>>;
            promoted_target_type: string | null;
            promoted_target_id: string | null;
            created_at: string;
            edited_at: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/commits": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        ref?: string | undefined;
        vault?: string | undefined;
      };
      responses: {
        200: {
          commits: Array<{
            id: string;
            short_id: string;
            title: string;
            created_at: string;
            author_name: string;
            author_email?: string | undefined;
            message: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/docs": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: {
          pages: Array<{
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
            author_username?: string | null | undefined;
            is_published: boolean;
            embedded_artifacts: unknown[];
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        slug: string;
        title: string;
        summary?: string | null | undefined;
        contentMarkdown?: string | undefined;
        content?: string | undefined;
        parentId?: string | null | undefined;
        orderIndex?: number | undefined;
      };
      responses: {
        201: {
          page: {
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
            author_username?: string | null | undefined;
            is_published: boolean;
            embedded_artifacts: unknown[];
            created_at: string;
            updated_at: string;
          };
          pages: Array<{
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
            author_username?: string | null | undefined;
            is_published: boolean;
            embedded_artifacts: unknown[];
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/docs/{docSlug}": {
    delete: {
      params: {
        namespace: string;
        slug: string;
        docSlug: string;
      };
      responses: {
        200: {
          pages: Array<{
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
            author_username?: string | null | undefined;
            is_published: boolean;
            embedded_artifacts: unknown[];
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        namespace: string;
        slug: string;
        docSlug: string;
      };
      responses: {
        200: {
          page: {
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
            author_username?: string | null | undefined;
            is_published: boolean;
            embedded_artifacts: unknown[];
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        offset?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        title: string;
        description?: string | undefined;
        severity?: string | undefined;
        sourceBranch?: string | undefined;
        targetBranch?: string | undefined;
        impactedModels?: Array<string> | undefined;
      };
      responses: {
        201: {
          eco: {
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          };
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        404: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/blast-radius": {
    get: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          impact: {
            directModels: Array<string>;
            downstreamDependencies: Array<{
              model: string;
              dependencyType: string;
              path: string;
            }>;
            allocatedRequirements: Array<{
              reqId: string;
              title: string;
              standard: string;
              status: "satisfied" | "violated";
            }>;
            riskScore: "low" | "medium" | "high" | "safety_critical";
          };
          blastRadius: {
            directModels: Array<string>;
            downstreamDependencies: Array<{
              model: string;
              dependencyType: string;
              path: string;
            }>;
            allocatedRequirements: Array<{
              reqId: string;
              title: string;
              standard: string;
              status: "satisfied" | "violated";
            }>;
            riskScore: "low" | "medium" | "high" | "safety_critical";
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/bom": {
    get: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          bom: {
            sourceBranch: string;
            targetBranch: string;
            summary: {
              totalPartsDelta: number;
              massDeltaKg: number;
              costDeltaUsd: number;
              carbonDeltaKgCo2: number;
            };
            parts: Array<{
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
            }>;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/comments": {
    get: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          comments: Array<{
            id: string;
            eco_id: string;
            space_id: string;
            author_id: number;
            author_username: string | null;
            body: string;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      body: {
        body?: string | undefined;
        content?: string | undefined;
      };
      responses: {
        201: {
          comment: {
            id: string;
            eco_id: string;
            space_id: string;
            author_id: number;
            author_username: string | null;
            body: string;
            created_at: string;
          };
          comments: Array<{
            id: string;
            eco_id: string;
            space_id: string;
            author_id: number;
            author_username: string | null;
            body: string;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/diff": {
    get: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          diff: {
            sourceBranch: string;
            targetBranch: string;
            mergeBaseSha?: string | undefined;
            files: Array<{
              filename: string;
              language: string;
              oldContent: string;
              newContent: string;
              ancestorContent?: string | undefined;
              additions: number;
              deletions: number;
              status: "modified" | "added" | "deleted";
            }>;
            totalAdditions: number;
            totalDeletions: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/impact": {
    get: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          impact: {
            directModels: Array<string>;
            downstreamDependencies: Array<{
              model: string;
              dependencyType: string;
              path: string;
            }>;
            allocatedRequirements: Array<{
              reqId: string;
              title: string;
              standard: string;
              status: "satisfied" | "violated";
            }>;
            riskScore: "low" | "medium" | "high" | "safety_critical";
          };
          blastRadius: {
            directModels: Array<string>;
            downstreamDependencies: Array<{
              model: string;
              dependencyType: string;
              path: string;
            }>;
            allocatedRequirements: Array<{
              reqId: string;
              title: string;
              standard: string;
              status: "satisfied" | "violated";
            }>;
            riskScore: "low" | "medium" | "high" | "safety_critical";
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/merge": {
    post: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          eco: {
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          };
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
          releaseTag: string;
          commitSha: string;
          aasxPackage: {
            filename: string;
            assetId: string;
            version: string;
            submodels: Array<string>;
          };
          ddpContainer: {
            filename: string;
            standard: string;
            manifestChecksum: string;
          };
          announcementMessage?:
            | {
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
                reactions: Record<string, Array<string>>;
                promoted_target_type: string | null;
                promoted_target_id: string | null;
                created_at: string;
                edited_at: string | null;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/resolve-conflict": {
    post: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      body: {
        filePath: string;
        content: string;
        paramName?: string | undefined;
        value?: number | undefined;
        strategy?: string | undefined;
        commitMessage?: string | undefined;
      };
      responses: {
        200: {
          commitSha: string;
          filePath: string;
          branch: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/review": {
    post: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      body: {
        decision?: "approved" | "changes_requested" | "rejected" | undefined;
        role?: string | undefined;
        intent?: string | undefined;
        password?: string | undefined;
        comment?: string | null | undefined;
        signatureHex?: string | undefined;
      };
      responses: {
        200: {
          eco: {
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          };
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/simulate": {
    post: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          eco: {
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          };
          simulation: {
            gateStatus: "pending" | "running" | "passed" | "failed";
            checkedAt: string;
            solver: string;
            tolerance: number;
            maxRelError: number;
            variablesCount: number;
            equationsCount: number;
            trajectories: Array<{
              time: number;
              baseline: number;
              branch: number;
              upperTolerance: number;
              lowerTolerance: number;
            }>;
            checks: Array<{
              name: string;
              status: "passed" | "failed";
              value: string;
              limit: string;
              margin: string;
            }>;
            workflowRunsCount?: number | undefined;
            latestWorkflowRun?:
              | {
                  id: string;
                  provider: string;
                  workflowName: string;
                  status: string;
                  durationMs: number;
                  startedAt: string;
                }
              | null
              | undefined;
          } | null;
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/simulation": {
    get: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          simulation: {
            gateStatus: "pending" | "running" | "passed" | "failed";
            checkedAt: string;
            solver: string;
            tolerance: number;
            maxRelError: number;
            variablesCount: number;
            equationsCount: number;
            trajectories: Array<{
              time: number;
              baseline: number;
              branch: number;
              upperTolerance: number;
              lowerTolerance: number;
            }>;
            checks: Array<{
              name: string;
              status: "passed" | "failed";
              value: string;
              limit: string;
              margin: string;
            }>;
            workflowRunsCount?: number | undefined;
            latestWorkflowRun?:
              | {
                  id: string;
                  provider: string;
                  workflowName: string;
                  status: string;
                  durationMs: number;
                  startedAt: string;
                }
              | null
              | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/workflows": {
    get: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      responses: {
        200: {
          manifests: Array<{
            provider: string;
            name: string;
            filePath: string;
            jobs: Array<{
              id: string;
              name: string;
              needs: Array<string>;
              runsOn: string;
              stepsCount: number;
            }>;
          }>;
          runs: Array<{
            id: string;
            space_id: string;
            eco_id: string | null;
            provider: "github" | "gitlab" | "modelscript";
            workflow_file: string;
            workflow_name: string;
            trigger_event: string;
            commit_sha: string | null;
            ref: string | null;
            status: "pending" | "running" | "passed" | "failed" | "cancelled";
            conclusion: string | null;
            started_at: string;
            completed_at: string | null;
            duration_ms: number;
            jobs: unknown[];
            artifacts: unknown[];
            summary: Record<string, unknown>;
            logs: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/workflows/external-report": {
    post: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      body: {
        provider?: string | undefined;
        status?: string | undefined;
        workflowName?: string | undefined;
        workflowFile?: string | undefined;
        commitSha?: string | null | undefined;
        ref?: string | undefined;
        jobs?: unknown[] | undefined;
        artifacts?: unknown[] | undefined;
        simulationSummary?: Record<string, unknown> | undefined;
        logs?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          runId: string;
          simulationGateStatus: "passed" | "failed";
          eco: {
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          };
          simulation: {
            gateStatus: "pending" | "running" | "passed" | "failed";
            checkedAt: string;
            solver: string;
            tolerance: number;
            maxRelError: number;
            variablesCount: number;
            equationsCount: number;
            trajectories: Array<{
              time: number;
              baseline: number;
              branch: number;
              upperTolerance: number;
              lowerTolerance: number;
            }>;
            checks: Array<{
              name: string;
              status: "passed" | "failed";
              value: string;
              limit: string;
              margin: string;
            }>;
            workflowRunsCount?: number | undefined;
            latestWorkflowRun?:
              | {
                  id: string;
                  provider: string;
                  workflowName: string;
                  status: string;
                  durationMs: number;
                  startedAt: string;
                }
              | null
              | undefined;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/ecos/{ecoId}/workflows/run": {
    post: {
      params: {
        namespace: string;
        slug: string;
        ecoId: string;
      };
      body: {
        workflowFile?: string | undefined;
      };
      responses: {
        200: {
          eco: {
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          };
          runs: Array<{
            id: string;
            space_id: string;
            eco_id: string | null;
            provider: "github" | "gitlab" | "modelscript";
            workflow_file: string;
            workflow_name: string;
            trigger_event: string;
            commit_sha: string | null;
            ref: string | null;
            status: "pending" | "running" | "passed" | "failed" | "cancelled";
            conclusion: string | null;
            started_at: string;
            completed_at: string | null;
            duration_ms: number;
            jobs: unknown[];
            artifacts: unknown[];
            summary: Record<string, unknown>;
            logs: string;
          }>;
          simulation: {
            gateStatus: "pending" | "running" | "passed" | "failed";
            checkedAt: string;
            solver: string;
            tolerance: number;
            maxRelError: number;
            variablesCount: number;
            equationsCount: number;
            trajectories: Array<{
              time: number;
              baseline: number;
              branch: number;
              upperTolerance: number;
              lowerTolerance: number;
            }>;
            checks: Array<{
              name: string;
              status: "passed" | "failed";
              value: string;
              limit: string;
              margin: string;
            }>;
            workflowRunsCount?: number | undefined;
            latestWorkflowRun?:
              | {
                  id: string;
                  provider: string;
                  workflowName: string;
                  status: string;
                  durationMs: number;
                  startedAt: string;
                }
              | null
              | undefined;
          } | null;
          ecos: Array<{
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
            impacted_models: Array<string>;
            simulation_gate_status: "pending" | "running" | "passed" | "failed";
            simulation_summary: Record<string, unknown>;
            promoted_from_msg_id: string | null;
            approvals: Array<{
              eco_id: string;
              user_id: number;
              username: string;
              display_name: string | null;
              role: string;
              decision: "approved" | "changes_requested" | "rejected";
              comment: string | null;
              signature_hex: string | null;
              created_at: string;
            }>;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/files/raw": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        path: string;
        ref?: string | undefined;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        403: ApiSchemas["ApiError"];
        404: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/follow": {
    delete: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: {
          isFollowing: boolean;
          followerCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: {
          isFollowing: boolean;
          followerCount: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/import-repo": {
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        sourceUrl: string;
        defaultBranch?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          defaultBranch: string;
          headCommitSha: string;
          sidecarPreserved: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/init-template": {
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        vault?: string | undefined;
      };
      responses: {
        200: {
          ok: boolean;
          commitSha: string | null;
          branch: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/integrations/jira": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: {
          configured: boolean;
          baseUrl: string;
          email: string;
          jql: string;
          modelCustomField: string;
          autoCommentOnSimulation: boolean;
          hasApiToken: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        baseUrl?: string | undefined;
        jiraBaseUrl?: string | undefined;
        email?: string | undefined;
        apiToken?: string | undefined;
        jql?: string | undefined;
        modelCustomField?: string | undefined;
        autoCommentOnSimulation?: boolean | undefined;
        testConnection?: boolean | undefined;
      };
      responses: {
        200: {
          success: boolean;
          integration: {
            configured: boolean;
            baseUrl: string;
            email: string;
            jql: string;
            modelCustomField: string;
            autoCommentOnSimulation: boolean;
            hasApiToken: boolean;
          };
          space: {
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/integrations/jira/issues/{key}/verify": {
    post: {
      params: {
        namespace: string;
        slug: string;
        key: string;
      };
      body: {
        jiraBaseUrl?: string | undefined;
        baseUrl?: string | undefined;
        email?: string | undefined;
        apiToken?: string | undefined;
        comment: string;
        auth?:
          | {
              email?: string | undefined;
              apiToken?: string | undefined;
            }
          | undefined;
      };
      responses: {
        200: {
          success: boolean;
          commentId: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/integrations/jira/sync": {
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        jiraBaseUrl?: string | undefined;
        baseUrl?: string | undefined;
        email?: string | undefined;
        apiToken?: string | undefined;
        jql?: string | undefined;
        maxResults?: number | undefined;
        modelCustomField?: string | undefined;
        auth?:
          | {
              email?: string | undefined;
              apiToken?: string | undefined;
            }
          | undefined;
      };
      responses: {
        200: {
          success: boolean;
          synced: number;
          created: number;
          updated: number;
          issues: Array<{
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/issues": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        offset?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          issues: Array<{
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        title: string;
        description?: string | undefined;
        severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
        impactedModels?: Array<string> | undefined;
        labels?: Array<string> | undefined;
        linkedPrNumber?: number | null | undefined;
        sourceType?: "manual" | "post" | "wiki" | "transclusion" | "chat" | "rlvr_failure" | undefined;
        sourceRefId?: string | null | undefined;
        sourceUrl?: string | null | undefined;
        sourceExcerpt?: string | null | undefined;
      };
      responses: {
        201: {
          issue: {
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          };
          issues: Array<{
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/issues/{issueId}": {
    get: {
      params: {
        namespace: string;
        slug: string;
        issueId: string;
      };
      responses: {
        200: {
          issue: {
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        namespace: string;
        slug: string;
        issueId: string;
      };
      body: {
        status?: "open" | "closed" | undefined;
        title?: string | undefined;
        description?: string | undefined;
        severity?: "minor" | "standard" | "major" | "safety_critical" | undefined;
        linkedPrNumber?: number | null | undefined;
      };
      responses: {
        200: {
          issue: {
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          };
          issues: Array<{
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/issues/{issueId}/comments": {
    post: {
      params: {
        namespace: string;
        slug: string;
        issueId: string;
      };
      body: {
        content: string;
      };
      responses: {
        201: {
          comment: {
            id: string;
            issue_id: string;
            user_id: number;
            username: string;
            display_name: string | null;
            content: string;
            created_at: string;
          };
          issue: {
            id: string;
            space_id: string;
            issue_number: number;
            title: string;
            description: string;
            status: "open" | "closed";
            severity: "minor" | "standard" | "major" | "safety_critical";
            author_id: number | null;
            author_username: string | null;
            impacted_models: Array<string>;
            labels: Array<string>;
            linked_pr_number: number | null;
            closed_at: string | null;
            external_source?: "jira" | "github" | "gitlab" | "polarion" | undefined;
            external_key?: string | null | undefined;
            external_url?: string | null | undefined;
            external_updated_at?: string | null | undefined;
            sync_status?: "synced" | "pending_push" | "conflict" | undefined;
            comments?:
              | Array<{
                  id: string;
                  issue_id: string;
                  user_id: number;
                  username: string;
                  display_name: string | null;
                  content: string;
                  created_at: string;
                }>
              | undefined;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/issues/{issueId}/create-overlay-patch": {
    post: {
      params: {
        namespace: string;
        slug: string;
        issueId: string;
      };
      body: {
        recipeName?: string | undefined;
        exampleId?: string | undefined;
        action?: "quarantine" | "patch_source" | "hypergraph_override" | undefined;
        reason?: string | undefined;
        patchContent?: string | undefined;
      };
      responses: {
        201: {
          patchId: number;
          issueId: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/members": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        offset?: string | undefined;
        limit?: string | undefined;
      };
      responses: {
        200: {
          members: Array<{
            space_id: string;
            user_id: number;
            username: string;
            display_name: string | null;
            avatar_url: string | null;
            role: "owner" | "lead_engineer" | "approver" | "contributor" | "reviewer" | "viewer";
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        username?: string | undefined;
        userId?: number | undefined;
        role?: string | undefined;
      };
      responses: {
        200: {
          members: Array<{
            space_id: string;
            user_id: number;
            username: string;
            display_name: string | null;
            avatar_url: string | null;
            role: "owner" | "lead_engineer" | "approver" | "contributor" | "reviewer" | "viewer";
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/members/{userId}": {
    delete: {
      params: {
        namespace: string;
        slug: string;
        userId: string;
      };
      responses: {
        200: {
          members: Array<{
            space_id: string;
            user_id: number;
            username: string;
            display_name: string | null;
            avatar_url: string | null;
            role: "owner" | "lead_engineer" | "approver" | "contributor" | "reviewer" | "viewer";
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/packages/{filename}": {
    get: {
      params: {
        namespace: string;
        slug: string;
        filename: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        403: ApiSchemas["ApiError"];
        404: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/physical-ai/anchor": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/physical-ai/verify": {
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sync-upstream": {
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        sourceUrl?: string | undefined;
        defaultBranch?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          defaultBranch: string;
          headCommitSha: string;
          lastSyncedAt: string;
          sidecarPreserved: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sysml2": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: Record<string, unknown>;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        403: ApiSchemas["ApiError"];
        404: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sysml2/commits": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sysml2/commits/{commitId}": {
    get: {
      params: {
        namespace: string;
        slug: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sysml2/commits/{commitId}/elements": {
    get: {
      params: {
        namespace: string;
        slug: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sysml2/elements": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sysml2/events": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/sysml2/ingest": {
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/transfer": {
    post: {
      params: {
        namespace: string;
        slug: string;
      };
      body: {
        targetOwnerType?: "user" | "organization" | undefined;
        targetSlug: string;
        newSlug?: string | undefined;
      };
      responses: {
        200: {
          space: {
            id: string;
            slug: string;
            name: string;
            tagline: string | null;
            description: string | null;
            owner_type: "user" | "organization";
            user_id: number | null;
            organization_id: number | null;
            owner_namespace: string;
            owner_display_name: string | null;
            owner_avatar_url: string | null;
            domain_preset: string;
            visibility: "public" | "unlisted" | "internal" | "private";
            avatar_url: string | null;
            banner_url: string | null;
            default_branch: string;
            git_repo_path: string | null;
            meta_git_repo_path?: string | null | undefined;
            enabled_tabs: Array<string>;
            settings: Record<string, unknown>;
            follower_count: number;
            member_count: number;
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/tree": {
    get: {
      params: {
        namespace: string;
        slug: string;
      };
      query: {
        ref?: string | undefined;
        path?: string | undefined;
        recursive?: string | undefined;
        vault?: string | undefined;
      };
      responses: {
        200: {
          tree: Array<{
            id: string;
            name: string;
            type: "tree" | "blob" | "commit";
            path: string;
            mode?: string | undefined;
          }>;
          ref: string;
          path: string;
          empty?: boolean | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/spaces/{namespace}/{slug}/webhooks/{provider}": {
    post: {
      params: {
        namespace: string;
        slug: string;
        provider: string;
      };
      body: Record<string, unknown>;
      responses: {
        202: {
          success: boolean;
          spaceId: string;
          ecoId: string | null;
          eventType: string;
          ciStatus: "pending" | "running" | "passed" | "failed";
          runId: string | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/storage/upload": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/supply-chain/part/{mpn}": {
    get: {
      params: {
        mpn: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/supply-chain/scrub-bom": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}": {
    delete: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/branches": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/branches/{branchId}": {
    delete: {
      params: {
        projectId: string;
        branchId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        projectId: string;
        branchId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits/{commitId}": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits/{commitId}/elements": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits/{commitId}/elements/{elementId}": {
    get: {
      params: {
        projectId: string;
        commitId: string;
        elementId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits/{commitId}/elements/{elementId}/relationships": {
    get: {
      params: {
        projectId: string;
        commitId: string;
        elementId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits/{commitId}/fmu3": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits/{commitId}/queries": {
    post: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/commits/{commitId}/ssp": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/diff": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/events": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/export/fmu3": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/export/ssp": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/ingest": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/merge": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/sysml2/projects/{projectId}/tags": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/audit-log": {
    get: {
      query: {
        threadId?: string | undefined;
      };
      responses: {
        200: {
          auditLogs: Array<{
            id: number;
            thread_id: string;
            proposal_id: number | null;
            action: string;
            actor: string;
            safety_standard: string | null;
            checksum: string;
            metadata: string | null;
            created_at: string;
          }>;
          verification: {
            valid: boolean;
            totalEntries: number;
            brokenAtId?: number | undefined;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/audit-log/verify": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/blast-radius": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/conflicts/diagnose": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/conflicts/reconcile": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/graph": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/import": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/nodes": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/proposals": {
    get: {
      query: {
        threadId?: string | undefined;
        status?: string | undefined;
      };
      responses: {
        200: {
          proposals: Array<{
            id: number;
            thread_id: string;
            title: string;
            description: string | null;
            status: "open" | "approved" | "rejected" | "applied";
            proposed_by: string;
            diff_summary: string;
            created_at: string;
            resolved_at: string | null;
            resolved_by: string | null;
            review_comment: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        threadId: string;
        title: string;
        description?: string | undefined;
        proposedBy?: string | undefined;
        diffSummary?: Record<string, unknown> | undefined;
        safetyStandard?: string | undefined;
      };
      responses: {
        201: {
          proposal: {
            id: number;
            thread_id: string;
            title: string;
            description: string | null;
            status: "open" | "approved" | "rejected" | "applied";
            proposed_by: string;
            diff_summary: string;
            created_at: string;
            resolved_at: string | null;
            resolved_by: string | null;
            review_comment: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/proposals/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/proposals/{id}/review": {
    post: {
      params: {
        id: string;
      };
      body: {
        status: "approved" | "rejected" | "applied";
        comment?: string | undefined;
        resolvedBy?: string | undefined;
        safetyStandard?: string | undefined;
      };
      responses: {
        200: {
          proposal: {
            id: number;
            thread_id: string;
            title: string;
            description: string | null;
            status: "open" | "approved" | "rejected" | "applied";
            proposed_by: string;
            diff_summary: string;
            created_at: string;
            resolved_at: string | null;
            resolved_by: string | null;
            review_comment: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/seed-demo": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/stream": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/threads/trade-study": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins": {
    get: {
      query: {
        limit?: string | undefined;
      };
      responses: {
        200: {
          twins: Array<{
            id: number;
            instance_id: number;
            instance_serial: string;
            package_name: string;
            package_version: string;
            name: string;
            modelica_class: string;
            status: string;
            health_score: number;
            config: string;
            current_parameters: string;
            current_weights: string | null;
            created_at: string;
            last_telemetry_at: string | null;
            last_adapted_at: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        serialNumber: string;
        name: string;
        modelicaClass?: string | undefined;
        config?: Record<string, unknown> | undefined;
        initialParameters?: Record<string, number> | undefined;
      };
      responses: {
        201: {
          twin: {
            id: number;
            instance_id: number;
            instance_serial: string;
            package_name: string;
            package_version: string;
            name: string;
            modelica_class: string;
            status: string;
            health_score: number;
            config: string;
            current_parameters: string;
            current_weights: string | null;
            created_at: string;
            last_telemetry_at: string | null;
            last_adapted_at: string | null;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/manufacturing/sync": {
    post: {
      body: {
        fidelity?: "L0-dae" | "L1-cosim" | "L2-continuum" | "L3-surrogate" | undefined;
        liveSamples: Array<{
          timeSec: number;
          powerKw?: number | undefined;
          cuttingForceN?: number | undefined;
          temperatureK?: number | undefined;
          spindleRpm?: number | undefined;
        }>;
        calibrateOverlay?: boolean | undefined;
        overlayPackageName?: string | undefined;
        overlayVersion?: string | undefined;
      };
      responses: {
        200: {
          twinReport: Record<string, unknown>;
          calibration?: Record<string, unknown> | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: {
          twin: {
            id: number;
            instance_id: number;
            instance_serial: string;
            package_name: string;
            package_version: string;
            name: string;
            modelica_class: string;
            status: string;
            health_score: number;
            config: string;
            current_parameters: string;
            current_weights: string | null;
            created_at: string;
            last_telemetry_at: string | null;
            last_adapted_at: string | null;
          };
          activeSession: {
            currentParameters: Record<string, number>;
            healthScore: number;
            status: string;
            sampleCount: number;
            timeRange: {
              startTime: number;
              endTime: number;
            } | null;
          };
          proposals: Array<{
            id: number;
            twin_id: number;
            post_id: string | null;
            adaptation_id: number;
            status: string;
            reviewer_id: number | null;
            review_notes: string | null;
            reviewed_at: string | null;
            created_at: string;
            twin_name: string;
            prior_parameters: string;
            updated_parameters: string;
          }>;
          recentAdaptations: Array<{
            id: number;
            twin_id: number;
            trigger_reason: string;
            prior_parameters: string;
            updated_parameters: string;
            residual_before: number;
            residual_after: number;
            iterations: number;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}/adapt": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}/prognostics": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}/proposals": {
    get: {
      params: {
        id: string;
      };
      query: {
        status?: string | undefined;
      };
      responses: {
        200: {
          proposals: Array<{
            id: number;
            twin_id: number;
            post_id: string | null;
            adaptation_id: number;
            status: string;
            reviewer_id: number | null;
            review_notes: string | null;
            reviewed_at: string | null;
            created_at: string;
            twin_name: string;
            prior_parameters: string;
            updated_parameters: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}/proposals/{proposalId}/approve": {
    post: {
      params: {
        id: string;
        proposalId: string;
      };
      body: {
        notes?: string | undefined;
        reviewerId?: number | undefined;
      };
      responses: {
        200: {
          success: boolean;
          status: string;
          proposal: {
            id: number;
            twin_id: number;
            post_id: string | null;
            adaptation_id: number;
            status: string;
            reviewer_id: number | null;
            review_notes: string | null;
            reviewed_at: string | null;
            created_at: string;
            twin_name: string;
            prior_parameters: string;
            updated_parameters: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}/proposals/{proposalId}/reject": {
    post: {
      params: {
        id: string;
        proposalId: string;
      };
      body: {
        notes?: string | undefined;
        reviewerId?: number | undefined;
      };
      responses: {
        200: {
          success: boolean;
          status: string;
          proposal: {
            id: number;
            twin_id: number;
            post_id: string | null;
            adaptation_id: number;
            status: string;
            reviewer_id: number | null;
            review_notes: string | null;
            reviewed_at: string | null;
            created_at: string;
            twin_name: string;
            prior_parameters: string;
            updated_parameters: string;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}/stream": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/twins/{id}/telemetry": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/invites": {
    get: {
      responses: {
        200: {
          invitesEnabled: boolean;
          invitesRemaining: number;
          invites: Array<{
            id: number;
            code: string;
            created_by: number | null;
            creator_username?: string | null | undefined;
            max_uses: number;
            used_count: number;
            initial_credits: number;
            assigned_role: string;
            note: string | null;
            expires_at: string | null;
            revoked_at: string | null;
            created_at: string;
            createdBy?: number | null | undefined;
            maxUses?: number | undefined;
            usesCount?: number | undefined;
            uses_count?: number | undefined;
            expiresAt?: string | null | undefined;
            revoked?: boolean | undefined;
            createdAt?: string | undefined;
          }>;
          referrals: Array<{
            id: number;
            referrer_id: number;
            referee_id: number;
            invite_id?: number | null | undefined;
            reward_granted: boolean;
            reward_amount: number;
            created_at?: string | undefined;
            referrer_username?: string | undefined;
            referee_username?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/invites/generate": {
    post: {
      body: {
        note?: string | undefined;
        initialCredits?: number | undefined;
      };
      responses: {
        201: {
          success: boolean;
          invite: {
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
          };
          invitesRemaining: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me": {
    delete: {
      body: {
        password?: string | undefined;
        totpCode?: string | undefined;
        confirmUsername?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      body: {
        display_name?: string | undefined;
        bio?: string | undefined;
        location?: string | undefined;
        website?: string | undefined;
        avatar_url?: string | undefined;
        banner_url?: string | undefined;
        discoverable?: boolean | undefined;
        indexable?: boolean | undefined;
        locked?: boolean | undefined;
        default_post_visibility?: string | undefined;
        also_known_as?: Array<string> | undefined;
        alsoKnownAs?: Array<string> | undefined;
        profile_fields?:
          | Array<{
              name: string;
              value: string;
              verified_at?: string | null | undefined;
            }>
          | undefined;
        profileFields?:
          | Array<{
              name: string;
              value: string;
              verified_at?: string | null | undefined;
            }>
          | undefined;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/aliases": {
    post: {
      body: {
        alsoKnownAs?: Array<string> | undefined;
        also_known_as?: Array<string> | undefined;
        aliases?: Array<string> | undefined;
      };
      responses: {
        200: {
          success: boolean;
          alsoKnownAs: Array<string>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/appeals": {
    post: {
      body: {
        reason?: string | undefined;
        details?: string | undefined;
        postId?: number | undefined;
      };
      responses: {
        201: {
          success: boolean;
          appealId: number;
          reportId: number;
          status: string;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/blocked": {
    get: {
      responses: {
        200: {
          blocked: Array<{
            id: number;
            username: string;
            display_name: string | null;
            avatar_url: string | null;
            remote_domain: string | null;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/bots": {
    get: {
      responses: {
        200: {
          bots: Array<{
            id: number;
            username: string;
            display_name: string;
            avatar_url: string;
            bio: string;
            bot_scopes?: string | undefined;
            bot_system_prompt?: string | undefined;
            bot_model?: string | undefined;
            bot_api_key: string | null;
            bot_endpoint_url?: string | undefined;
            bot_last_used_at?: string | undefined;
            created_at: string;
            has_bot_api_key: boolean;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        username: string;
        display_name: string;
        bio?: string | undefined;
        avatar_url?: string | undefined;
        scopes?: string | undefined;
        system_prompt?: string | undefined;
        model?: string | undefined;
        api_key?: string | undefined;
        endpoint_url?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          bot: {
            id: number;
            username: string;
            display_name?: string | undefined;
            bio?: string | undefined;
            avatar_url?: string | undefined;
            bot_model?: string | undefined;
            bot_endpoint_url?: string | undefined;
            bot_system_prompt?: string | undefined;
            bot_scopes?: string | undefined;
            has_api_key?: boolean | undefined;
            has_bot_api_key?: boolean | undefined;
            bot_last_used_at?: string | null | undefined;
            created_at?: string | undefined;
          };
          token: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/bots/{botId}": {
    delete: {
      params: {
        botId: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    patch: {
      params: {
        botId: string;
      };
      body: {
        display_name?: string | undefined;
        bio?: string | undefined;
        avatar_url?: string | undefined;
        scopes?: string | undefined;
        system_prompt?: string | undefined;
        model?: string | undefined;
        api_key?: string | undefined;
        endpoint_url?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          bot: {
            id: number;
            owner_id: number;
            username: string;
            display_name: string;
            avatar_url: string;
            bio: string;
            bot_scopes: string;
            bot_system_prompt: string;
            bot_model: string;
            bot_api_key: string | null;
            bot_endpoint_url: string | null;
            bot_last_used_at: string | null;
            has_bot_api_key: boolean;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/bots/{botId}/rotate-token": {
    post: {
      params: {
        botId: string;
      };
      responses: {
        200: {
          success: boolean;
          token: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/export": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      query: {
        format?: "zip" | "json" | undefined;
      };
      body: {
        format?: "zip" | "json" | undefined;
      };
      responses: {
        202: {
          success: boolean;
          job: {
            id: string;
            status: "queued" | "processing" | "completed" | "failed";
            queuePosition?: number | undefined;
            format: "zip" | "json";
            createdAt: string;
            concurrency: number;
          };
          concurrency: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/export/download": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/export/status": {
    get: {
      query: {
        jobId?: string | undefined;
      };
      responses: {
        200: {
          job: {
            id: string;
            status: "queued" | "processing" | "completed" | "failed";
            format: "zip" | "json";
            queuePosition?: number | undefined;
            createdAt: string;
            startedAt?: string | undefined;
            completedAt?: string | undefined;
            expiresAt?: string | undefined;
            fileSizeBytes?: number | undefined;
            error?: string | undefined;
            downloadUrl?: string | undefined;
            concurrency: number;
          } | null;
          concurrency?: number | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/follow-requests": {
    get: {
      responses: {
        200: {
          requests: Array<{
            id: number;
            follower_id: number;
            username: string;
            display_name: string | null;
            avatar_url: string | null;
            bio: string | null;
            actor_url: string | null;
            inbox_url: string | null;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/follow-requests/{followerId}/accept": {
    post: {
      params: {
        followerId: string;
      };
      responses: {
        200: {
          success: boolean;
          state: "accepted";
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/follow-requests/{followerId}/reject": {
    post: {
      params: {
        followerId: string;
      };
      responses: {
        200: {
          success: boolean;
          state: "rejected";
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/invites": {
    get: {
      responses: {
        200: {
          invitesEnabled: boolean;
          invitesRemaining: number;
          invites: Array<{
            id: number;
            code: string;
            created_by: number | null;
            creator_username?: string | null | undefined;
            max_uses: number;
            used_count: number;
            initial_credits: number;
            assigned_role: string;
            note: string | null;
            expires_at: string | null;
            revoked_at: string | null;
            created_at: string;
            createdBy?: number | null | undefined;
            maxUses?: number | undefined;
            usesCount?: number | undefined;
            uses_count?: number | undefined;
            expiresAt?: string | null | undefined;
            revoked?: boolean | undefined;
            createdAt?: string | undefined;
          }>;
          referrals: Array<{
            id: number;
            referrer_id: number;
            referee_id: number;
            invite_id?: number | null | undefined;
            reward_granted: boolean;
            reward_amount: number;
            created_at?: string | undefined;
            referrer_username?: string | undefined;
            referee_username?: string | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/invites/generate": {
    post: {
      body: {
        note?: string | undefined;
        initialCredits?: number | undefined;
      };
      responses: {
        201: {
          success: boolean;
          invite: {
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
          };
          invitesRemaining: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/move": {
    post: {
      body: {
        targetActorUrl?: string | undefined;
        target_actor_url?: string | undefined;
        password?: string | undefined;
        totpCode?: string | undefined;
        confirmUsername?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          movedToActorUrl: string;
          migratedLocalFollowers: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/muted": {
    get: {
      responses: {
        200: {
          muted: Array<{
            id: number;
            username: string;
            display_name: string | null;
            avatar_url: string | null;
            remote_domain: string | null;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/onboarding": {
    get: {
      responses: {
        200: {
          completed: boolean;
          persona: string | null;
          invitesRemaining: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/onboarding/complete": {
    post: {
      body: {
        persona?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          status: {
            completed: boolean;
            persona: string | null;
            invitesRemaining: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/privacy": {
    get: {
      responses: {
        200: {
          discoverable: boolean;
          indexable: boolean;
          locked: boolean;
          default_post_visibility: string;
          profile_fields: Array<{
            name: string;
            value: string;
            verified_at?: string | null | undefined;
          }>;
          also_known_as: Array<string>;
          moved_to_actor_url: string | null;
          actor_url: string | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/push-subscriptions": {
    get: {
      responses: {
        200: {
          subscriptions: Array<{
            id: number;
            user_id: number;
            endpoint: string;
            p256dh: string;
            auth: string;
            alerts: Record<string, boolean>;
            policy: "all" | "followed" | "follower" | "none";
            created_at: string;
            updated_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        endpoint: string;
        keys?:
          | {
              p256dh?: string | undefined;
              auth?: string | undefined;
            }
          | undefined;
        p256dh?: string | undefined;
        auth?: string | undefined;
        alerts?: Record<string, boolean> | undefined;
      };
      responses: {
        201: {
          subscription: {
            id: number;
            user_id: number;
            endpoint: string;
            p256dh: string;
            auth: string;
            alerts: Record<string, boolean>;
            policy: "all" | "followed" | "follower" | "none";
            created_at: string;
            updated_at: string;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/push-subscriptions/{id}": {
    delete: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/signing-challenge": {
    get: {
      responses: {
        200: {
          challenge: string;
          challengeText: string;
          challengeId: string;
          expiresAt: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/signing-keys": {
    get: {
      responses: {
        200: {
          username: string;
          signing_verified: boolean;
          signing_policy_strict: boolean;
          keys: Array<{
            id: number;
            user_id: number;
            fingerprint_sha256: string;
            public_key_openssh: string;
            public_key_multibase: string;
            algo: string;
            label?: string | null | undefined;
            trust_level: string;
            created_at: string;
            activated_at: string;
            revoked_at: string | null;
            revocation_reason: string | null;
            prev_key_id?: number | null | undefined;
            rotation_proof?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      body: {
        publicKeyOpenssh?: string | undefined;
        publicKeyOpenSsh?: string | undefined;
        challenge?: string | undefined;
        challengeText?: string | undefined;
        challengeId?: string | undefined;
        signature?: string | undefined;
        proofOfPossession?: string | undefined;
        label?: string | undefined;
        trustLevel?: string | undefined;
        algo?: string | undefined;
        delegation?:
          | {
              masterKeyId?: number | undefined;
              signature?: string | undefined;
            }
          | undefined;
      };
      responses: {
        201: {
          id: number;
          user_id: number;
          public_key_multibase: string;
          public_key_openssh: string;
          fingerprint_sha256: string;
          algo: string;
          label?: string | null | undefined;
          trust_level: string;
          created_at: string;
          activated_at: string;
          revoked_at?: string | null | undefined;
          revoked_reason?: string | null | undefined;
          prev_key_id?: number | null | undefined;
          rotation_proof?: string | null | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/signing-keys/{id}/delegate": {
    post: {
      params: {
        id: string;
      };
      body: {
        masterKeyId?: number | undefined;
        signature?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          key: {
            id: number;
            user_id: number;
            public_key_multibase: string;
            public_key_openssh: string;
            fingerprint_sha256: string;
            algo: string;
            label?: string | null | undefined;
            trust_level: string;
            created_at: string;
            activated_at: string;
            revoked_at?: string | null | undefined;
            revoked_reason?: string | null | undefined;
            prev_key_id?: number | null | undefined;
            rotation_proof?: string | null | undefined;
          } | null;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/signing-keys/{id}/delegation-statement": {
    get: {
      params: {
        id: string;
      };
      query: {
        masterKeyId?: string | undefined;
      };
      responses: {
        200: {
          statement: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/signing-keys/{id}/revoke": {
    post: {
      params: {
        id: string;
      };
      body: {
        reason?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          revokedId: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/signing-policy": {
    put: {
      body: {
        strict: boolean;
      };
      responses: {
        200: {
          success: boolean;
          signing_policy_strict: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/social-graph/export": {
    get: {
      query: {
        format?: "json" | "csv" | undefined;
        type?: "following" | "blocks" | "mutes" | "all" | undefined;
      };
      responses: {
        200: {
          type?: string | undefined;
          following?: Array<string> | undefined;
          followers?: Array<string> | undefined;
          blocks?: Array<string> | undefined;
          mutes?: Array<string> | undefined;
          bookmarks?: Array<number> | undefined;
          followingCsv?: string | undefined;
          blocksCsv?: string | undefined;
          mutesCsv?: string | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/social-graph/import": {
    post: {
      body: {
        following?: Array<string> | undefined;
        blocks?: Array<string> | undefined;
        mutes?: Array<string> | undefined;
        csv?: string | undefined;
        type?: string | undefined;
        mode?: "merge" | "overwrite" | undefined;
      };
      responses: {
        200: {
          success: boolean;
          importedFollowing: number;
          importedBlocks: number;
          importedMutes: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/topics": {
    get: {
      responses: {
        200: {
          topics: Array<{
            concept: string;
            is_active: boolean;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    put: {
      body: {
        concept: string;
        is_active: boolean;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/verify-fields": {
    post: {
      body: {
        profile_fields?:
          | Array<{
              name: string;
              value: string;
              verified_at?: string | null | undefined;
            }>
          | undefined;
      };
      responses: {
        200: {
          success: boolean;
          profile_fields: Array<{
            name: string;
            value: string;
            verified_at: string | null;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/warnings": {
    get: {
      responses: {
        200: {
          warnings: Array<{
            id: number;
            target_user_id: number;
            actor_id?: number | null | undefined;
            moderator_id?: number | null | undefined;
            action: "none" | "disable" | "mark_statuses_sensitive" | "delete_statuses" | "silence" | "suspend" | "warn";
            text: string;
            rule_ids: Array<number>;
            post_ids?: Array<number> | undefined;
            report_id?: number | null | undefined;
            acknowledged_at?: string | null | undefined;
            created_at: string;
            actor_username?: string | null | undefined;
            moderator_username?: string | null | undefined;
            target_username?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/me/warnings/{id}/acknowledge": {
    post: {
      params: {
        id: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/onboarding": {
    get: {
      responses: {
        200: {
          completed: boolean;
          persona: string | null;
          invitesRemaining: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/onboarding/complete": {
    post: {
      body: {
        persona?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          status: {
            completed: boolean;
            persona: string | null;
            invitesRemaining: number;
          };
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/suggestions": {
    get: {
      query: {
        limit?: string | undefined;
      };
      responses: {
        200: {
          suggestions: Array<{
            id: number;
            username: string;
            account_type?: string | undefined;
            avatar_url?: string | null | undefined;
            banner_url?: string | null | undefined;
            display_name?: string | null | undefined;
            bio?: string | null | undefined;
            location?: string | null | undefined;
            website?: string | null | undefined;
            actor_url?: string | null | undefined;
            inbox_url?: string | null | undefined;
            outbox_url?: string | null | undefined;
            remote_domain?: string | null | undefined;
            owner_id?: number | null | undefined;
            owner_username?: string | null | undefined;
            follower_count?: number | undefined;
            following_count?: number | undefined;
            post_count?: number | undefined;
            is_following?: boolean | undefined;
            follow_request_pending?: boolean | undefined;
            created_at?: string | undefined;
            discoverable?: boolean | undefined;
            indexable?: boolean | undefined;
            locked?: boolean | undefined;
            also_known_as?: string | null | undefined;
            moved_to_actor_url?: string | null | undefined;
            profile_fields?: string | null | undefined;
            default_post_visibility?: string | undefined;
            signing_verified?: boolean | undefined;
            signing_policy_strict?: boolean | undefined;
            recommendation_reason?: string | null | undefined;
            mutual_followers_count?: number | undefined;
            shared_topics_count?: number | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: {
          profile: {
            id: number;
            username: string;
            account_type?: string | undefined;
            avatar_url?: string | null | undefined;
            banner_url?: string | null | undefined;
            display_name?: string | null | undefined;
            bio?: string | null | undefined;
            location?: string | null | undefined;
            website?: string | null | undefined;
            actor_url?: string | null | undefined;
            inbox_url?: string | null | undefined;
            outbox_url?: string | null | undefined;
            remote_domain?: string | null | undefined;
            owner_id?: number | null | undefined;
            owner_username?: string | null | undefined;
            follower_count?: number | undefined;
            following_count?: number | undefined;
            post_count?: number | undefined;
            is_following?: boolean | undefined;
            follow_request_pending?: boolean | undefined;
            created_at?: string | undefined;
            discoverable?: boolean | undefined;
            indexable?: boolean | undefined;
            locked?: boolean | undefined;
            also_known_as?: string | null | undefined;
            moved_to_actor_url?: string | null | undefined;
            profile_fields?: string | null | undefined;
            default_post_visibility?: string | undefined;
            signing_verified?: boolean | undefined;
            signing_policy_strict?: boolean | undefined;
            account_based_in: string | null;
            account_country_code: string | null;
            username_changes_count: number;
          };
          isFollowing: boolean;
          isBlocked: boolean;
          isBlockedBy: boolean;
          isMuted: boolean;
          linkedAccounts: Array<{
            provider: string;
            provider_user_id: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/about": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: {
          profile: {
            id: number;
            username: string;
            display_name: string;
            avatar_url?: string | null | undefined;
            account_type: string;
            created_at?: string | undefined;
          };
          username: string;
          displayName: string;
          avatarUrl?: string | null | undefined;
          accountType: string;
          createdAt?: string | undefined;
          joinedAt?: string | undefined;
          basedIn: string | null;
          countryCode: string | null;
          locationDetails: {
            countryCode: string | null;
            countryName: string | null;
            regionCode: string | null;
            lastUpdated: string | null;
          } | null;
          usernameChanges: {
            count: number;
            lastChangedAt: string | null;
            history: Array<{
              oldUsername: string;
              newUsername: string;
              changedAt: string;
            }>;
          };
          isVerified: boolean;
          signing_verified: boolean;
          isBlocked: boolean;
          isBlockedBy: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/block": {
    delete: {
      params: {
        username: string;
      };
      query: {
        userId?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          blocked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        username: string;
      };
      responses: {
        200: {
          success: boolean;
          blocked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/follow": {
    delete: {
      params: {
        username: string;
      };
      responses: {
        200: {
          success: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        username: string;
      };
      responses: {
        200: {
          success: boolean;
          state: "pending" | "accepted";
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/followers": {
    get: {
      params: {
        username: string;
      };
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          followers: Array<{
            id: number;
            username: string;
            account_type?: string | undefined;
            avatar_url?: string | null | undefined;
            banner_url?: string | null | undefined;
            display_name?: string | null | undefined;
            bio?: string | null | undefined;
            location?: string | null | undefined;
            website?: string | null | undefined;
            actor_url?: string | null | undefined;
            inbox_url?: string | null | undefined;
            outbox_url?: string | null | undefined;
            remote_domain?: string | null | undefined;
            owner_id?: number | null | undefined;
            owner_username?: string | null | undefined;
            follower_count?: number | undefined;
            following_count?: number | undefined;
            post_count?: number | undefined;
            is_following?: boolean | undefined;
            follow_request_pending?: boolean | undefined;
            created_at?: string | undefined;
            discoverable?: boolean | undefined;
            indexable?: boolean | undefined;
            locked?: boolean | undefined;
            also_known_as?: string | null | undefined;
            moved_to_actor_url?: string | null | undefined;
            profile_fields?: string | null | undefined;
            default_post_visibility?: string | undefined;
            signing_verified?: boolean | undefined;
            signing_policy_strict?: boolean | undefined;
          }>;
          total: number;
          limit: number;
          offset: number;
          hasMore: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/following": {
    get: {
      params: {
        username: string;
      };
      query: {
        limit?: string | undefined;
        offset?: string | undefined;
      };
      responses: {
        200: {
          following: Array<{
            id: number;
            username: string;
            account_type?: string | undefined;
            avatar_url?: string | null | undefined;
            banner_url?: string | null | undefined;
            display_name?: string | null | undefined;
            bio?: string | null | undefined;
            location?: string | null | undefined;
            website?: string | null | undefined;
            actor_url?: string | null | undefined;
            inbox_url?: string | null | undefined;
            outbox_url?: string | null | undefined;
            remote_domain?: string | null | undefined;
            owner_id?: number | null | undefined;
            owner_username?: string | null | undefined;
            follower_count?: number | undefined;
            following_count?: number | undefined;
            post_count?: number | undefined;
            is_following?: boolean | undefined;
            follow_request_pending?: boolean | undefined;
            created_at?: string | undefined;
            discoverable?: boolean | undefined;
            indexable?: boolean | undefined;
            locked?: boolean | undefined;
            also_known_as?: string | null | undefined;
            moved_to_actor_url?: string | null | undefined;
            profile_fields?: string | null | undefined;
            default_post_visibility?: string | undefined;
            signing_verified?: boolean | undefined;
            signing_policy_strict?: boolean | undefined;
          }>;
          total: number;
          limit: number;
          offset: number;
          hasMore: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/mute": {
    delete: {
      params: {
        username: string;
      };
      query: {
        userId?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          muted: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        username: string;
      };
      responses: {
        200: {
          success: boolean;
          muted: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/report": {
    post: {
      params: {
        username: string;
      };
      body: {
        reason: string;
        details?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          reportId: number;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/repos": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: {
          repos: Array<{
            id: number;
            user_id: number;
            provider: string;
            namespace: string;
            project: string;
            external_id: string | null;
            description: string | null;
            avatar_url: string | null;
            pinned: number;
            created_at: string;
            username?: string | undefined;
            display_name?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/signing-keys": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: {
          username: string;
          signing_verified: boolean;
          signing_policy_strict: boolean;
          keys: Array<{
            id: number;
            fingerprint_sha256: string;
            public_key_openssh: string;
            public_key_multibase: string;
            algo: string;
            label?: string | null | undefined;
            trust_level: string;
            created_at: string;
            activated_at: string;
            prev_key_id?: number | null | undefined;
            rotation_proof?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/signing-keys/log": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: {
          username: string;
          chain_valid: boolean;
          log: Array<{
            seq: number;
            user_id: number;
            event: string;
            payload_json: string;
            prev_hash: string;
            entry_hash: string;
            created_at: string;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/solutions": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: {
          solutions: Array<{
            id: number;
            user_id: number;
            repo_id: number | null;
            slug: string;
            name: string;
            description: string | null;
            category: string;
            icon: string;
            supported_formats: Array<string>;
            is_public: number;
            created_at: string;
            updated_at: string;
            author_username?: string | undefined;
            author_display_name?: string | null | undefined;
            author_avatar_url?: string | null | undefined;
            latest_version?: string | null | undefined;
            bundle_url: string | null;
            tauri_windows_url?: string | null | undefined;
            tauri_linux_url?: string | null | undefined;
            tauri_darwin_url?: string | null | undefined;
          }>;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/unblock": {
    post: {
      params: {
        username: string;
      };
      query: {
        userId?: string | undefined;
      };
      body: {
        userId?: number | string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          blocked: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/users/{username}/unmute": {
    post: {
      params: {
        username: string;
      };
      query: {
        userId?: string | undefined;
      };
      body: {
        userId?: number | string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          muted: boolean;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/waitlist/apply": {
    post: {
      body: {
        email: string;
        fullName?: string | undefined;
        organization?: string | undefined;
        discipline?: string | undefined;
        portfolioUrl?: string | undefined;
        statement?: string | undefined;
        plan?: string | undefined;
        source?: string | undefined;
        utmSource?: string | undefined;
        utmMedium?: string | undefined;
        utmCampaign?: string | undefined;
        website?: string | undefined;
        captchaToken?: string | undefined;
      };
      responses: {
        201: {
          success: boolean;
          message: string;
          submission?:
            | {
                id: number;
                email: string;
                status: "pending" | "approved" | "rejected";
                createdAt?: string | undefined;
              }
            | undefined;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        429: ApiSchemas["ApiError"];
        500: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/waitlist/config": {
    get: {
      responses: {
        200: {
          turnstileEnabled: boolean;
          turnstileSiteKey: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/waitlist/inquiry": {
    post: {
      body: {
        email: string;
        fullName?: string | undefined;
        organization?: string | undefined;
        discipline?: string | undefined;
        portfolioUrl?: string | undefined;
        statement?: string | undefined;
        plan?: string | undefined;
        source?: string | undefined;
        utmSource?: string | undefined;
        utmMedium?: string | undefined;
        utmCampaign?: string | undefined;
        website?: string | undefined;
        captchaToken?: string | undefined;
      };
      responses: {
        200: {
          success: boolean;
          message: string;
        };
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
        429: ApiSchemas["ApiError"];
        500: ApiSchemas["ApiError"];
        502: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/webhooks/incoming/jira": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/webhooks/incoming/{provider}": {
    post: {
      params: {
        provider: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki/distill-qa": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki/index": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki/propose-edit": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki/report-issue": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki/{domain}/{slugParts}": {
    get: {
      params: {
        domain: string;
        slugParts: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki/{domain}/{slug}": {
    get: {
      params: {
        domain: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/api/v1/wiki/{domain}/{slug}/backlinks": {
    get: {
      params: {
        domain: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/embed/solution/{slug}": {
    get: {
      params: {
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/federation/media-proxy": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/federation/packages": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/federation/resolve": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/git/{namespace}/{project}/git-receive-pack": {
    post: {
      params: {
        namespace: string;
        project: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/git/{namespace}/{project}/git-upload-pack": {
    post: {
      params: {
        namespace: string;
        project: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/git/{namespace}/{project}/info/refs": {
    get: {
      params: {
        namespace: string;
        project: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/github.com/{owner}/{repo}": {
    get: {
      params: {
        owner: string;
        repo: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/github.com/{owner}/{repo}/tree/{ref}": {
    get: {
      params: {
        owner: string;
        repo: string;
        ref: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/github.com/{owner}/{repo}/tree/{ref}/{subpath}": {
    get: {
      params: {
        owner: string;
        repo: string;
        ref: string;
        subpath: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/gitlab.com/{owner}/{repo}": {
    get: {
      params: {
        owner: string;
        repo: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/gitlab.com/{owner}/{repo}/-/tree/{ref}": {
    get: {
      params: {
        owner: string;
        repo: string;
        ref: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/gitlab.com/{owner}/{repo}/-/tree/{ref}/{subpath}": {
    get: {
      params: {
        owner: string;
        repo: string;
        ref: string;
        subpath: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/gitlab.com/{owner}/{repo}/tree/{ref}": {
    get: {
      params: {
        owner: string;
        repo: string;
        ref: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/health": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/health/ready": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/inbox": {
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/legal": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/lsp/server/dist/{filename}": {
    get: {
      params: {
        filename: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/metrics": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/modelscript.net/{owner}/{repo}": {
    get: {
      params: {
        owner: string;
        repo: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/modelscript.net/{owner}/{repo}/tree/{ref}": {
    get: {
      params: {
        owner: string;
        repo: string;
        ref: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/modelscript.net/{owner}/{repo}/tree/{ref}/{subpath}": {
    get: {
      params: {
        owner: string;
        repo: string;
        ref: string;
        subpath: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/nodeinfo/2.0": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/nodeinfo/2.1": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/p/{id}.md": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{name}.md": {
    get: {
      params: {
        name: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{name}/classes/{className}.md": {
    get: {
      params: {
        name: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{name}/llms.txt": {
    get: {
      params: {
        name: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{name}/v/{version}/classes/{className}.md": {
    get: {
      params: {
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{scope}/{name}.md": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{scope}/{name}/classes/{className}.md": {
    get: {
      params: {
        scope: string;
        name: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{scope}/{name}/llms.txt": {
    get: {
      params: {
        scope: string;
        name: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/package/{scope}/{name}/v/{version}/classes/{className}.md": {
    get: {
      params: {
        scope: string;
        name: string;
        version: string;
        className: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/packages/llms.txt": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/posts/{id}.md": {
    get: {
      params: {
        id: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}": {
    delete: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/branches": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/branches/{branchId}": {
    delete: {
      params: {
        projectId: string;
        branchId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    get: {
      params: {
        projectId: string;
        branchId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits/{commitId}": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits/{commitId}/elements": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits/{commitId}/elements/{elementId}": {
    get: {
      params: {
        projectId: string;
        commitId: string;
        elementId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits/{commitId}/elements/{elementId}/relationships": {
    get: {
      params: {
        projectId: string;
        commitId: string;
        elementId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits/{commitId}/fmu3": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits/{commitId}/queries": {
    post: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/commits/{commitId}/ssp": {
    get: {
      params: {
        projectId: string;
        commitId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/diff": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/events": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/export/fmu3": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/export/ssp": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/ingest": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/merge": {
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/projects/{projectId}/tags": {
    get: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
    post: {
      params: {
        projectId: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/robots.txt": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/security.txt": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/sitemap.xml": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/sitemaps/classes.xml": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/sitemaps/packages.xml": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/sitemaps/posts.xml": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/static/devextensions/server/dist/{filename}": {
    get: {
      params: {
        filename: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/static/embed.iife.js": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/static/embed.js": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/static/embed@{version}.iife.js": {
    get: {
      params: {
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/static/embed@{version}.js": {
    get: {
      params: {
        version: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/static/solutions/{slug}/index.html": {
    get: {
      params: {
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/users/{username}": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/users/{username}/followers": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/users/{username}/followers/synchronization": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/users/{username}/following": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/users/{username}/inbox": {
    post: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/users/{username}/outbox": {
    get: {
      params: {
        username: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/vscode-static/out/vs/workbench/contrib/webview/browser/pre/index-no-csp.html": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/vscode-static/out/vs/workbench/contrib/webview/browser/pre/index.html": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/vscode/workbench": {
    get: {
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
  "/wiki/{domain}/{slug}.md": {
    get: {
      params: {
        domain: string;
        slug: string;
      };
      responses: {
        200: unknown;
        400: ApiSchemas["ApiError"];
        401: ApiSchemas["ApiError"];
      };
    };
  };
}
