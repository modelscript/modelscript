// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  CreditTransactionRow,
  HpcJobArtifactSummary,
  JobRow,
  JobStepRow,
  ScriptTemplateRow,
  TwinAdaptationRow,
  TwinProposalRow,
  TwinRow,
  UserBillingSummary,
} from "../init/index.js";
import type { BackupRepository, PublicDbSnapshotEntry } from "../repositories/index.js";
import { LibraryDatabaseRegistryFacade } from "./registry.js";

export abstract class LibraryDatabaseBillingJobsFacade extends LibraryDatabaseRegistryFacade {
  // ── Credit Ledger & Billing ─────────────────────────────────────

  getUserBalance(userId: number): number {
    return this.billing.getUserBalance(userId);
  }

  deductUserCredits(
    userId: number,
    amount: number,
    jobId: number | null = null,
    description: string = "HPC Compute Charge",
    metadata?: Record<string, unknown>,
  ): {
    id?: number | undefined;
    success: boolean;
    user_id: number;
    job_id: number | null;
    amount: number;
    balance_after: number;
    transaction_type: string;
    type: string;
    description: string;
    metadata?: string | undefined;
    newBalance: number;
  } {
    return this.billing.deductUserCredits(userId, amount, jobId, description, metadata);
  }

  grantUserCredits(
    userId: number,
    amount: number,
    type: string = "top_up",
    description: string = "Credit Grant",
    metadata?: Record<string, unknown>,
  ): number {
    return this.billing.grantUserCredits(userId, amount, type, description, metadata);
  }

  hasProcessedStripeEvent(eventId?: string | null, paymentIntentId?: string | null): boolean {
    return this.billing.hasProcessedStripeEvent(eventId, paymentIntentId);
  }

  recordProcessedStripeEvent(
    eventId: string,
    paymentIntentId: string | null,
    userId: number | null,
    amountCredits: number,
  ): boolean {
    return this.billing.recordProcessedStripeEvent(eventId, paymentIntentId, userId, amountCredits);
  }

  saveEditorSnippet(
    payloadJson: string,
    dialect: string = "modelica",
    title?: string | null,
    creatorId?: number | null,
  ): string {
    return this.jobs.saveEditorSnippet(payloadJson, dialect, title, creatorId);
  }

  getEditorSnippet(id: string):
    | {
        id: string;
        payload_json: string;
        dialect: string;
        title: string | null;
        creator_id: number | null;
        created_at: string;
      }
    | undefined {
    return this.jobs.getEditorSnippet(id);
  }

  holdUserCredits(
    userId: number,
    amount: number,
    jobId: number | null = null,
    description: string = "HPC Compute Escrow Hold",
    metadata?: Record<string, unknown>,
  ): {
    success: boolean;
    holdId?: number | undefined;
    heldAmount: number;
    newBalance: number;
    reason?: string | undefined;
  } {
    return this.billing.holdUserCredits(userId, amount, jobId, description, metadata);
  }

  settleUserEscrow(
    userId: number,
    jobId: number,
    actualCost: number,
    description: string = "HPC Compute Final Settlement",
    metadata?: Record<string, unknown>,
  ): { success: boolean; settledAmount: number; refundedAmount: number; newBalance: number } {
    return this.billing.settleUserEscrow(userId, jobId, actualCost, description, metadata);
  }

  releaseUserEscrow(
    userId: number,
    jobId: number,
    reason: string = "Job canceled / aborted",
  ): { success: boolean; refundedAmount: number; newBalance: number } {
    return this.billing.releaseUserEscrow(userId, jobId, reason);
  }

  releaseAllHeldEscrowsOnShutdown(): number {
    return this.billing.releaseAllHeldEscrowsOnShutdown();
  }

  getUserTransactions(userId: number, limit: number = 50, offset: number = 0): CreditTransactionRow[] {
    return this.billing.getUserTransactions(userId, limit, offset);
  }

  getUserTransactionCount(userId: number): number {
    return this.billing.getUserTransactionCount(userId);
  }

  getCreditTransactionById(txId: number): CreditTransactionRow | undefined {
    return this.billing.getCreditTransactionById(txId);
  }

  getOrgBalance(orgId: number): number {
    return this.billing.getOrgBalance(orgId);
  }

  grantOrgCredits(
    orgId: number,
    amount: number,
    actorUserId: number | null = null,
    description: string = "Organization Shared Wallet Top-Up",
    metadata?: Record<string, unknown>,
  ): number {
    return this.billing.grantOrgCredits(orgId, amount, actorUserId, description, metadata);
  }

  deductOrgCredits(
    orgId: number,
    amount: number,
    actorUserId: number | null = null,
    jobId: number | null = null,
    description: string = "Organization Compute Charge",
    metadata?: Record<string, unknown>,
  ): { success: boolean; newBalance: number; amount: number } {
    return this.billing.deductOrgCredits(orgId, amount, actorUserId, jobId, description, metadata);
  }

  holdOrgCredits(
    orgId: number,
    amount: number,
    actorUserId: number | null = null,
    jobId: number | null = null,
    description: string = "Organization HPC Escrow Hold",
    metadata?: Record<string, unknown>,
  ): {
    success: boolean;
    holdId?: number | undefined;
    heldAmount: number;
    newBalance: number;
    reason?: string | undefined;
  } {
    return this.billing.holdOrgCredits(orgId, amount, actorUserId, jobId, description, metadata);
  }

  settleOrgEscrow(
    orgId: number,
    jobId: number,
    actualCost: number,
    actorUserId: number | null = null,
    description: string = "Organization HPC Compute Final Settlement",
    metadata?: Record<string, unknown>,
  ): { success: boolean; settledAmount: number; refundedAmount: number; newBalance: number } {
    return this.billing.settleOrgEscrow(orgId, jobId, actualCost, actorUserId, description, metadata);
  }

  releaseOrgEscrow(
    orgId: number,
    jobId: number,
    reason: string = "Job canceled / aborted",
  ): { success: boolean; refundedAmount: number; newBalance: number } {
    return this.billing.releaseOrgEscrow(orgId, jobId, reason);
  }

  getOrgWalletSummary(orgId: number): {
    orgId: number;
    name: string;
    slug: string;
    balance: number;
    totalSpent: number;
    transactions: CreditTransactionRow[];
  } | null {
    return this.billing.getOrgWalletSummary(orgId);
  }

  async waitForPendingBackupReplications(): Promise<void> {
    return await this.backups.waitForPendingBackupReplications();
  }

  createHotBackup(customLabel?: string): {
    fileName: string;
    backupPath: string;
    sizeBytes: number;
    createdAt: string;
    sha256: string;
  } {
    return this.backups.createHotBackup(customLabel);
  }

  listBackups(): {
    fileName: string;
    backupPath: string;
    sizeBytes: number;
    createdAt: string;
    sha256: string;
  }[] {
    return this.backups.listBackups();
  }

  getBackupByFileName(fileName: string): {
    fileName: string;
    backupPath: string;
    sizeBytes: number;
    createdAt: string;
    sha256: string;
  } | null {
    return this.backups.getBackupByFileName(fileName);
  }

  deleteBackup(fileName: string): boolean {
    return this.backups.deleteBackup(fileName);
  }

  pruneBackups(keepCount: number = 7): { deletedCount: number; deletedFiles: string[] } {
    return this.backups.pruneBackups(keepCount);
  }

  createPublicDbSnapshot(customLabel?: string): PublicDbSnapshotEntry {
    return this.backups.createPublicDbSnapshot(customLabel);
  }

  createPublicDbSnapshotAsync(customLabel?: string): Promise<PublicDbSnapshotEntry> {
    return this.backups.createPublicDbSnapshotAsync(customLabel);
  }

  listPublicDbSnapshots(): PublicDbSnapshotEntry[] {
    return this.backups.listPublicDbSnapshots();
  }

  listPublicDbZipSnapshots(): PublicDbSnapshotEntry[] {
    return this.backups.listPublicDbZipSnapshots();
  }

  resolvePublicDbSnapshotPath(fileName: string): string | null {
    return this.backups.resolvePublicDbSnapshotPath(fileName);
  }

  prunePublicDbSnapshots(keepCount: number = 7): { deletedCount: number; deletedFiles: string[] } {
    return this.backups.prunePublicDbSnapshots(keepCount);
  }

  restoreFromBackup(fileName: string): {
    success: boolean;
    restoredFrom: string;
    preRestoreBackup: string;
    tablesRestored: number;
  } {
    return this.backups.restoreFromBackup(fileName);
  }

  saveUploadedBackup(
    fileBuffer: Buffer,
    customLabel?: string,
    restoreImmediately?: boolean,
  ): {
    backup: {
      fileName: string;
      backupPath: string;
      sizeBytes: number;
      createdAt: string;
      sha256: string;
    };
    restoreResult?: ReturnType<BackupRepository["restoreFromBackup"]> | undefined;
  } {
    return this.backups.saveUploadedBackup(fileBuffer, customLabel, restoreImmediately);
  }

  getUserBillingSummary(userId: number): UserBillingSummary {
    return this.billing.getUserBillingSummary(userId);
  }

  // ── Delegated to JobsRepository (database/repositories/jobs.ts) ──

  getJob(jobId: number | string): JobRow | undefined {
    return this.jobs.getJob(jobId);
  }

  getUserCompletedHpcJobs(userId: number, limit = 20): HpcJobArtifactSummary[] {
    return this.jobs.getUserCompletedHpcJobs(userId, limit);
  }

  createArtifactViewFromJob(
    userId: number,
    jobId: number,
    options?: { colormap?: string | undefined; title?: string | undefined; activeField?: string | undefined },
  ): { artifactId: number | string; suggestedCaption: string; viewConfig: Record<string, unknown> } {
    return this.jobs.createArtifactViewFromJob(userId, jobId, options);
  }

  getJobs(limit = 50, offset = 0, userId?: number | null): JobRow[] {
    return this.jobs.getJobs(limit, offset, userId);
  }

  createJobStep(jobId: number, name: string, status: string): number {
    return this.jobs.createJobStep(jobId, name, status);
  }

  updateJobStepStatus(stepId: number, status: string): void {
    return this.jobs.updateJobStepStatus(stepId, status);
  }

  getJobSteps(jobId: number): JobStepRow[] {
    return this.jobs.getJobSteps(jobId);
  }
  // ── Delegated to TwinTemplateRepository (database/repositories/twin-template.ts) ──

  createScriptTemplate(
    name: string,
    slug: string,
    description: string,
    category: string,
    icon: string,
    config: Record<string, unknown>,
  ): number {
    return this.twinTemplates.createScriptTemplate(name, slug, description, category, icon, config);
  }

  getScriptTemplates(): ScriptTemplateRow[] {
    return this.twinTemplates.getScriptTemplates();
  }

  getScriptTemplate(id: number): ScriptTemplateRow | undefined {
    return this.twinTemplates.getScriptTemplate(id);
  }

  getScriptTemplateBySlugOrId(idOrSlug: number | string): ScriptTemplateRow | undefined {
    return this.twinTemplates.getScriptTemplateBySlugOrId(idOrSlug);
  }

  getPackageStudyArtifacts(): {
    artifactId: number;
    packageName: string;
    packageVersion: string;
    path: string;
    metadata: Record<string, unknown>;
  }[] {
    return this.twinTemplates.getPackageStudyArtifacts();
  }

  searchIndexedModelsForStudy(opts?: { q?: string | undefined; limit?: number | undefined }): {
    libraryName: string;
    libraryVersion: string;
    className: string;
    classKind: string;
    description: string | null;
    components: {
      name: string;
      typeName: string;
      variability: string | null;
      causality: string | null;
      description: string | null;
      defaultValue: string | null;
    }[];
  }[] {
    return this.twinTemplates.searchIndexedModelsForStudy(opts);
  }

  createInstance(data: {
    serialNumber: string;
    packageId: number;
    version: string;
    commitSha?: string | null | undefined;
    variant?: string | null | undefined;
    birthData?: string | null | undefined;
  }): number {
    return this.twinTemplates.createInstance(data);
  }

  getInstanceBySerialNumber(serialNumber: string):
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
    | undefined {
    return this.twinTemplates.getInstanceBySerialNumber(serialNumber);
  }

  listInstancesForPackage(
    packageId: number,
    limit = 50,
  ): {
    id: number;
    serial_number: string;
    version: string;
    commit_sha: string | null;
    variant: string | null;
    created_at: string;
  }[] {
    return this.twinTemplates.listInstancesForPackage(packageId, limit);
  }

  listInstances(limit = 50): {
    id: number;
    serial_number: string;
    package_id: number;
    package_name: string;
    version: string;
    commit_sha: string | null;
    variant: string | null;
    created_at: string;
  }[] {
    return this.twinTemplates.listInstances(limit);
  }

  createTwin(data: {
    instanceId: number;
    name: string;
    modelicaClass: string;
    status?: string | undefined;
    healthScore?: number | undefined;
    config: string;
    currentParameters: string;
    currentWeights?: string | null | undefined;
  }): number {
    return this.twinTemplates.createTwin(data);
  }

  getTwin(id: number):
    | (TwinRow & {
        instance_serial: string;
        package_name: string;
        package_version: string;
      })
    | undefined {
    return this.twinTemplates.getTwin(id);
  }

  listTwins(limit = 50): (TwinRow & {
    instance_serial: string;
    package_name: string;
    package_version: string;
  })[] {
    return this.twinTemplates.listTwins(limit);
  }

  updateTwinState(
    id: number,
    data: {
      status?: string | undefined;
      healthScore?: number | undefined;
      currentParameters?: string | undefined;
      currentWeights?: string | null | undefined;
      lastTelemetryAt?: string | undefined;
      lastAdaptedAt?: string | undefined;
    },
  ): void {
    return this.twinTemplates.updateTwinState(id, data);
  }

  createTwinAdaptation(data: {
    twinId: number;
    triggerReason: string;
    priorParameters: string;
    updatedParameters: string;
    residualBefore: number;
    residualAfter: number;
    iterations: number;
  }): number {
    return this.twinTemplates.createTwinAdaptation(data);
  }

  listTwinAdaptations(twinId: number, limit = 50): TwinAdaptationRow[] {
    return this.twinTemplates.listTwinAdaptations(twinId, limit);
  }

  createTwinProposal(data: {
    twinId: number;
    postId?: number | string | null | undefined;
    adaptationId: number;
  }): number {
    return this.twinTemplates.createTwinProposal(data);
  }

  getTwinProposal(id: number):
    | (TwinProposalRow & {
        twin_name: string;
        prior_parameters: string;
        updated_parameters: string;
      })
    | undefined {
    return this.twinTemplates.getTwinProposal(id);
  }

  listTwinProposals(
    twinId?: number,
    status?: string,
    limit = 50,
  ): (TwinProposalRow & {
    twin_name: string;
    prior_parameters: string;
    updated_parameters: string;
  })[] {
    return this.twinTemplates.listTwinProposals(twinId, status, limit);
  }

  reviewTwinProposal(id: number, status: "approved" | "rejected", reviewerId: number, notes?: string): boolean {
    return this.twinTemplates.reviewTwinProposal(id, status, reviewerId, notes);
  }
}
