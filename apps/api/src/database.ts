// SPDX-License-Identifier: AGPL-3.0-or-later

import { LibraryDatabaseSpacesFacade, normalizeUtcTimestamp } from "./database/facades/index.js";
import type {
  ApiTokenRecord,
  ClassMetadata,
  ClassRow,
  CollaboratorPermission,
  ComponentMetadata,
  ComponentRow,
  CreditTransactionRow,
  ExtendsRow,
  HpcJobArtifactSummary,
  JobRow,
  JobStepRow,
  ModifierRow,
  OrgRole,
  OrganizationMemberRecord,
  OrganizationRecord,
  PackageCollaboratorRecord,
  RawAccountWarningRow,
  RawContentFilterRow,
  RegistryCatalogItem,
  RegistryCatalogQueryOptions,
  RegistryCatalogQueryResult,
  RepoWebhookRecord,
  ScriptTemplateRow,
  SpaceChannelKind,
  SpaceChannelRecord,
  SpaceEcoApprovalRecord,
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
  ThreadAuditLogEntry,
  ThreadConflictRecord,
  ThreadProposal,
  TrendingTopicRow,
  TwinAdaptationRow,
  TwinProposalRow,
  TwinRow,
  UserBillingSummary,
  WebhookDeliveryRecord,
} from "./database/init/index.js";
import {
  ActivityPubPostRepository,
  AdminRepository,
  ApiTokenRepository,
  BackupRepository,
  BillingRepository,
  BotOAuthRepository,
  BtxRepository,
  DiscoveryFeedRepository,
  EmailConfigRepository,
  FederationRepository,
  InstanceAdminRepository,
  JobsRepository,
  LibraryRegistryRepository,
  ManufacturingCapabilityRepository,
  MemoryRepository,
  ModelsAndRunsRepository,
  ModerationSafetyRepository,
  PackageRepository,
  RecipeDebugRepository,
  ReferencesRepository,
  ReferralRepository,
  RlhfArenaRepository,
  ScholarlyCitationRepository,
  SocialRepository,
  SpaceRepository,
  Sysml2Repository,
  TwinTemplateRepository,
  UserLifecycleRepository,
  UserRepository,
} from "./database/repositories/index.js";
import type {
  AccountWarningRow,
  AdminUserSummaryRow,
  ArtifactViewRow,
  AuditLogRow,
  CanonicalEmailBlockRow,
  ContentFilterKeyword,
  ContentFilterMatch,
  ContentFilterRow,
  ContentReportRow,
  DmcaNoticeRow,
  FederationRelayRow,
  InstanceRuleRow,
  IpBlockRow,
  LibraryReleaseRow,
  LinkedRepoRow,
  NotificationRow,
  PackageTransferRow,
  PostMetadata,
  PostPollOption,
  PostPollView,
  PostRow,
  PostVisibility,
  ProfileField,
  PushSubscriptionRow,
  RemoteActorProfile,
  RemoteArtifactCacheRow,
  RemotePackageRow,
  RssFeedRow,
  SolutionReleaseRow,
  SolutionRow,
  StaffNoteRow,
  UserArchiveData,
  UserFederationInfo,
  UserReferralRow,
  UserRow,
  WaitlistSubmissionRow,
} from "./database/types.js";
import { AnalyticsBuffer } from "./services/analytics-buffer.js";
import { WebPushService } from "./services/web-push-service.js";
import type { WorkflowRunResult } from "./services/workflows/index.js";

export { normalizeUtcTimestamp };

export type {
  AccountWarningRow,
  AdminUserSummaryRow,
  ApiTokenRecord,
  ArtifactViewRow,
  AuditLogRow,
  CanonicalEmailBlockRow,
  ClassMetadata,
  ClassRow,
  CollaboratorPermission,
  ComponentMetadata,
  ComponentRow,
  ContentFilterKeyword,
  ContentFilterMatch,
  ContentFilterRow,
  ContentReportRow,
  CreditTransactionRow,
  DmcaNoticeRow,
  ExtendsRow,
  FederationRelayRow,
  HpcJobArtifactSummary,
  InstanceRuleRow,
  IpBlockRow,
  JobRow,
  JobStepRow,
  LibraryReleaseRow,
  LinkedRepoRow,
  ModifierRow,
  NotificationRow,
  OrgRole,
  OrganizationMemberRecord,
  OrganizationRecord,
  PackageCollaboratorRecord,
  PackageTransferRow,
  PostMetadata,
  PostPollOption,
  PostPollView,
  PostRow,
  PostVisibility,
  ProfileField,
  PushSubscriptionRow,
  RawAccountWarningRow,
  RawContentFilterRow,
  RegistryCatalogItem,
  RegistryCatalogQueryOptions,
  RegistryCatalogQueryResult,
  RemoteActorProfile,
  RemoteArtifactCacheRow,
  RemotePackageRow,
  RepoWebhookRecord,
  RssFeedRow,
  ScriptTemplateRow,
  SolutionReleaseRow,
  SolutionRow,
  SpaceChannelKind,
  SpaceChannelRecord,
  SpaceEcoApprovalRecord,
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
  StaffNoteRow,
  ThreadAuditLogEntry,
  ThreadConflictRecord,
  ThreadProposal,
  TrendingTopicRow,
  TwinAdaptationRow,
  TwinProposalRow,
  TwinRow,
  UserArchiveData,
  UserBillingSummary,
  UserFederationInfo,
  UserReferralRow,
  UserRow,
  WaitlistSubmissionRow,
  WebhookDeliveryRecord,
  WorkflowRunResult,
};

/**
 * SQLite-backed storage for Modelica class metadata, social federation, spaces, billing, and administration.
 */
export class LibraryDatabase extends LibraryDatabaseSpacesFacade {
  override readonly referrals: ReferralRepository;
  override readonly users: UserRepository;
  override readonly userLifecycle: UserLifecycleRepository;
  override readonly botOAuth: BotOAuthRepository;
  override readonly packages: PackageRepository;
  override readonly billing: BillingRepository;
  override readonly federation: FederationRepository;
  override readonly activityPubPosts: ActivityPubPostRepository;
  override readonly admin: AdminRepository;
  override readonly sysml2: Sysml2Repository;
  override readonly apiTokens: ApiTokenRepository;
  override readonly spaces: SpaceRepository;
  override readonly jobs: JobsRepository;
  override readonly twinTemplates: TwinTemplateRepository;
  override readonly moderationSafety: ModerationSafetyRepository;
  override readonly social: SocialRepository;
  override readonly discoveryFeed: DiscoveryFeedRepository;
  override readonly libraryRegistry: LibraryRegistryRepository;
  override readonly manufacturing: ManufacturingCapabilityRepository;
  override readonly instanceAdmin: InstanceAdminRepository;
  override readonly emailConfig: EmailConfigRepository;
  override readonly scholarlyCitations: ScholarlyCitationRepository;
  override readonly backups: BackupRepository;
  override readonly btx: BtxRepository;
  override readonly memory: MemoryRepository;
  override readonly recipeDebug: RecipeDebugRepository;
  override readonly modelsAndRuns: ModelsAndRunsRepository;
  override readonly references: ReferencesRepository;
  override readonly rlhfArena: RlhfArenaRepository;
  override readonly analyticsBuffer: AnalyticsBuffer;
  #webPushService: WebPushService | null = null;

  get webPushService(): WebPushService {
    if (!this.#webPushService) {
      this.#webPushService = new WebPushService(this);
    }
    return this.#webPushService;
  }

  constructor(dbDir?: string) {
    super(dbDir);
    const db = this.db;
    this.referrals = new ReferralRepository(db, this);
    this.users = new UserRepository(db, this);
    this.userLifecycle = new UserLifecycleRepository(db, this);
    this.botOAuth = new BotOAuthRepository(db, this);
    this.packages = new PackageRepository(db, this);
    this.billing = new BillingRepository(db, this);
    this.federation = new FederationRepository(db, this);
    this.activityPubPosts = new ActivityPubPostRepository(db, this);
    this.admin = new AdminRepository(db, this);
    this.sysml2 = new Sysml2Repository(db, this);
    this.apiTokens = new ApiTokenRepository(db, this);
    this.spaces = new SpaceRepository(db, this);
    this.jobs = new JobsRepository(db, this);
    this.twinTemplates = new TwinTemplateRepository(db, this);
    this.moderationSafety = new ModerationSafetyRepository(db, this);
    this.social = new SocialRepository(db, this);
    this.discoveryFeed = new DiscoveryFeedRepository(db, this);
    this.libraryRegistry = new LibraryRegistryRepository(db, this);
    this.manufacturing = new ManufacturingCapabilityRepository(db, this);
    this.instanceAdmin = new InstanceAdminRepository(db, this);
    this.emailConfig = new EmailConfigRepository(db, this);
    this.scholarlyCitations = new ScholarlyCitationRepository(db, this);
    this.backups = new BackupRepository(db, this);
    this.btx = new BtxRepository(db, this);
    this.memory = new MemoryRepository(db, this);
    this.recipeDebug = new RecipeDebugRepository(db, this);
    this.modelsAndRuns = new ModelsAndRunsRepository(db, this);
    this.references = new ReferencesRepository(db, this);
    this.rlhfArena = new RlhfArenaRepository(db, this);
    this.analyticsBuffer = new AnalyticsBuffer(this);
    this.reconcileSchema();
    this.syncMailerFromDatabase();
  }
}

export type Database = LibraryDatabase;
