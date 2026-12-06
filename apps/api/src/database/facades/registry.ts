// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingManifestSection } from "@modelscript/runtime";
import type {
  ClassMetadata,
  ClassRow,
  CollaboratorPermission,
  ComponentRow,
  ModifierRow,
  OrgRole,
  OrganizationMemberRecord,
  OrganizationRecord,
  PackageCollaboratorRecord,
  RegistryCatalogQueryOptions,
  RegistryCatalogQueryResult,
} from "../init/index.js";
import type { ManufacturingCapabilityFilter, ManufacturingCapabilityRow } from "../repositories/manufacturing.js";
import type { LibraryReleaseRow, PackageTransferRow, UserRow } from "../types.js";
import { LibraryDatabaseDiscoveryFacade } from "./discovery.js";

export abstract class LibraryDatabaseRegistryFacade extends LibraryDatabaseDiscoveryFacade {
  // ── Delegated to LibraryRegistryRepository (database/repositories/library-registry.ts) ──

  storeClassMetadata(libraryName: string, libraryVersion: string, cls: ClassMetadata): void {
    return this.libraryRegistry.storeClassMetadata(libraryName, libraryVersion, cls);
  }

  storeLibraryMetadata(libraryName: string, libraryVersion: string, classes: ClassMetadata[]): void {
    return this.libraryRegistry.storeLibraryMetadata(libraryName, libraryVersion, classes);
  }

  storeClassBatch(libraryName: string, libraryVersion: string, classes: ClassMetadata[]): void {
    return this.libraryRegistry.storeClassBatch(libraryName, libraryVersion, classes);
  }

  getClasses(
    libraryName: string,
    libraryVersion: string,
    opts?: { kind?: string | undefined; q?: string | undefined },
  ): Omit<ClassRow, "id">[] {
    return this.libraryRegistry.getClasses(libraryName, libraryVersion, opts);
  }

  queryRegistryCatalog(opts: RegistryCatalogQueryOptions): RegistryCatalogQueryResult {
    return this.libraryRegistry.queryRegistryCatalog(opts);
  }

  getClassIconHashes(libraryName: string, libraryVersion: string): Map<string, string> {
    return this.libraryRegistry.getClassIconHashes(libraryName, libraryVersion);
  }

  getPreviousVersionClassHashes(
    libraryName: string,
    excludeVersion?: string,
  ): {
    version: string;
    classes: Map<string, ClassMetadata & { iconHash: string | null; diagramHash: string | null }>;
  } | null {
    return this.libraryRegistry.getPreviousVersionClassHashes(libraryName, excludeVersion);
  }

  getClassCount(libraryName: string, libraryVersion: string): number {
    return this.libraryRegistry.getClassCount(libraryName, libraryVersion);
  }

  hasClass(libraryName: string, libraryVersion: string, className: string): boolean {
    return this.libraryRegistry.hasClass(libraryName, libraryVersion, className);
  }

  getClass(
    libraryName: string,
    libraryVersion: string,
    className: string,
  ): {
    classKind: string;
    description: string | null;
    documentation: string | null;
    iconHash: string | null;
    diagramHash: string | null;
    extends: string[];
    components: (Omit<ComponentRow, "id" | "class_id"> & { modifiers: Omit<ModifierRow, "id" | "component_id">[] })[];
  } | null {
    return this.libraryRegistry.getClass(libraryName, libraryVersion, className);
  }

  getAllClasses(
    libraryName: string,
    libraryVersion: string,
  ): {
    className: string;
    classKind: string;
    description: string | null;
    documentation: string | null;
    iconHash: string | null;
    diagramHash: string | null;
    extends: string[];
    components: {
      name: string;
      typeName: string;
      description: string | null;
      causality: string | null;
      variability: string | null;
      modifiers: { name: string; value: string | null }[];
    }[];
  }[] {
    return this.libraryRegistry.getAllClasses(libraryName, libraryVersion);
  }

  getLibraryTriples(libraryName: string, libraryVersion: string): { s: string; p: string; o: string }[] {
    return this.libraryRegistry.getLibraryTriples(libraryName, libraryVersion);
  }

  deleteLibrary(libraryName: string, libraryVersion: string): void {
    return this.libraryRegistry.deleteLibrary(libraryName, libraryVersion);
  }

  saveLibraryRelease(release: {
    libraryName: string;
    libraryVersion: string;
    contentHash: string;
    signature?: string | null | undefined;
    publishedBy?: number | null | undefined;
    oidcIssuer?: string | null | undefined;
    oidcSubject?: string | null | undefined;
    oidcRepository?: string | null | undefined;
    oidcWorkflowRef?: string | null | undefined;
    oidcRunId?: string | null | undefined;
    allowOverwrite?: boolean | undefined;
  }): void {
    return this.libraryRegistry.saveLibraryRelease(release);
  }

  recordUnpublishedVersion(packageName: string, version: string, unpublishedBy?: number | null): void {
    return this.libraryRegistry.recordUnpublishedVersion(packageName, version, unpublishedBy);
  }

  isVersionUnpublished(packageName: string, version: string): boolean {
    return this.libraryRegistry.isVersionUnpublished(packageName, version);
  }

  getOrCreateCiBotUser(info: { provider: string; repository: string; actor?: string | undefined }): UserRow {
    return this.libraryRegistry.getOrCreateCiBotUser(info);
  }

  getLibraryRelease(libraryName: string, libraryVersion: string): LibraryReleaseRow | null {
    return this.libraryRegistry.getLibraryRelease(libraryName, libraryVersion);
  }

  getLibraryReleases(libraryName: string): LibraryReleaseRow[] {
    return this.libraryRegistry.getLibraryReleases(libraryName);
  }

  deprecateLibraryRelease(libraryName: string, libraryVersion: string, reason: string | null): boolean {
    return this.libraryRegistry.deprecateLibraryRelease(libraryName, libraryVersion, reason);
  }

  yankLibraryRelease(libraryName: string, libraryVersion: string, reason: string | null): boolean {
    return this.libraryRegistry.yankLibraryRelease(libraryName, libraryVersion, reason);
  }

  unyankLibraryRelease(libraryName: string, libraryVersion: string): boolean {
    return this.libraryRegistry.unyankLibraryRelease(libraryName, libraryVersion);
  }

  canUserManagePackage(libraryName: string, userId: number): boolean {
    return this.libraryRegistry.canUserManagePackage(libraryName, userId);
  }

  canUserAdministerPackage(libraryName: string, userId: number): boolean {
    return this.libraryRegistry.canUserAdministerPackage(libraryName, userId);
  }

  createPackageTransfer(packageName: string, fromUserId: number, toUserId: number): number {
    return this.libraryRegistry.createPackageTransfer(packageName, fromUserId, toUserId);
  }

  acceptPackageTransfer(transferId: number, toUserId: number): boolean {
    return this.libraryRegistry.acceptPackageTransfer(transferId, toUserId);
  }

  cancelPackageTransfer(transferId: number, fromUserId: number): boolean {
    return this.libraryRegistry.cancelPackageTransfer(transferId, fromUserId);
  }

  getPendingTransfers(userId: number): PackageTransferRow[] {
    return this.libraryRegistry.getPendingTransfers(userId);
  }

  recordPackageDownload(libraryName: string, libraryVersion: string, dateStr?: string): void {
    return this.libraryRegistry.recordPackageDownload(libraryName, libraryVersion, dateStr);
  }

  getPackageStats(
    libraryName: string,
    days: number = 30,
  ): {
    totalDownloads: number;
    daily: { date: string; downloads: number }[];
    versionBreakdown: Record<string, number>;
  } {
    return this.libraryRegistry.getPackageStats(libraryName, days);
  }

  getReverseDependencies(targetPackageName: string): { name: string; version: string; description: string | null }[] {
    return this.libraryRegistry.getReverseDependencies(targetPackageName);
  }

  canUserPublishPackage(libraryName: string, userId: number): { allowed: boolean; reason?: string | undefined } {
    return this.libraryRegistry.canUserPublishPackage(libraryName, userId);
  }

  createOrganization(params: {
    slug: string;
    name: string;
    description?: string | null | undefined;
    avatarUrl?: string | null | undefined;
    createdBy: number;
  }): OrganizationRecord {
    return this.libraryRegistry.createOrganization(params);
  }

  getOrganizationBySlug(slug: string): OrganizationRecord | null {
    return this.libraryRegistry.getOrganizationBySlug(slug);
  }

  getOrganizationById(id: number): OrganizationRecord | null {
    return this.libraryRegistry.getOrganizationById(id);
  }

  updateOrganization(
    orgId: number,
    updates: {
      name?: string | undefined;
      display_name?: string | null | undefined;
      description?: string | null | undefined;
      website?: string | null | undefined;
      billing_email?: string | null | undefined;
      avatar_url?: string | null | undefined;
      banner_url?: string | null | undefined;
      location?: string | null | undefined;
      industry_preset?: string | null | undefined;
    },
  ): OrganizationRecord | null {
    return this.libraryRegistry.updateOrganization(orgId, updates);
  }

  getUserOrganizations(userId: number): (OrganizationRecord & { role: OrgRole })[] {
    return this.libraryRegistry.getUserOrganizations(userId);
  }

  getOrganizationMembers(orgId: number): OrganizationMemberRecord[] {
    return this.libraryRegistry.getOrganizationMembers(orgId);
  }

  getOrganizationMemberRole(orgId: number, userId: number): OrgRole | null {
    return this.libraryRegistry.getOrganizationMemberRole(orgId, userId);
  }

  getOrgMemberRole(orgId: number, userId: number): OrgRole | null {
    return this.libraryRegistry.getOrgMemberRole(orgId, userId);
  }

  addOrganizationMember(orgId: number, userId: number, role: OrgRole): void {
    return this.libraryRegistry.addOrganizationMember(orgId, userId, role);
  }

  removeOrganizationMember(orgId: number, userId: number): boolean {
    return this.libraryRegistry.removeOrganizationMember(orgId, userId);
  }

  addPackageCollaborator(libraryName: string, userId: number, permission: CollaboratorPermission): void {
    return this.libraryRegistry.addPackageCollaborator(libraryName, userId, permission);
  }

  removePackageCollaborator(libraryName: string, userId: number): boolean {
    return this.libraryRegistry.removePackageCollaborator(libraryName, userId);
  }

  getPackageCollaborators(libraryName: string): PackageCollaboratorRecord[] {
    return this.libraryRegistry.getPackageCollaborators(libraryName);
  }

  getOrCreatePackage(name: string): { id: number; created: boolean } {
    return this.libraryRegistry.getOrCreatePackage(name);
  }

  getPackage(name: string):
    | {
        id: number;
        name: string;
        description: string | null;
        readme: string | null;
        readme_filename: string | null;
        license: string | null;
        homepage: string | null;
        repository_type: string | null;
        repository_url: string | null;
        created_at: string;
        modified_at: string;
      }
    | undefined {
    return this.libraryRegistry.getPackage(name);
  }

  updatePackageMeta(
    packageId: number,
    meta: {
      description?: string | null | undefined;
      readme?: string | null | undefined;
      readme_filename?: string | null | undefined;
      license?: string | null | undefined;
      homepage?: string | null | undefined;
      repository_type?: string | null | undefined;
      repository_url?: string | null | undefined;
    },
  ): void {
    return this.libraryRegistry.updatePackageMeta(packageId, meta);
  }

  storePackageVersion(
    packageId: number,
    version: string,
    tarballPath: string,
    tarballShasum: string,
    tarballIntegrity: string | null,
    tarballSize: number,
    manifest: string,
    modelscriptMeta: string | null,
    publishedBy: number | null,
  ): number {
    return this.libraryRegistry.storePackageVersion(
      packageId,
      version,
      tarballPath,
      tarballShasum,
      tarballIntegrity,
      tarballSize,
      manifest,
      modelscriptMeta,
      publishedBy,
    );
  }

  updatePackageVersionManifest(versionId: number, manifest: string): void {
    return this.libraryRegistry.updatePackageVersionManifest(versionId, manifest);
  }

  getPackageVersion(
    packageId: number,
    version: string,
  ):
    | {
        id: number;
        version: string;
        tarball_path: string;
        tarball_shasum: string;
        tarball_integrity: string | null;
        tarball_size: number;
        manifest: string;
        modelscript_meta: string | null;
        published_at: string;
      }
    | undefined {
    return this.libraryRegistry.getPackageVersion(packageId, version);
  }

  getPackageVersions(packageId: number): {
    id: number;
    version: string;
    tarball_path: string;
    tarball_shasum: string;
    tarball_integrity: string | null;
    tarball_size: number;
    manifest: string;
    modelscript_meta: string | null;
    published_at: string;
  }[] {
    return this.libraryRegistry.getPackageVersions(packageId);
  }

  setDistTag(packageId: number, tag: string, version: string): void {
    return this.libraryRegistry.setDistTag(packageId, tag, version);
  }

  getDistTags(packageId: number): Record<string, string> {
    return this.libraryRegistry.getDistTags(packageId);
  }

  storeArtifact(versionId: number, type: string, artifactPath: string, metadata: string | null): number {
    return this.libraryRegistry.storeArtifact(versionId, type, artifactPath, metadata);
  }

  getArtifacts(versionId: number): { id: number; type: string; path: string; metadata: string | null }[] {
    return this.libraryRegistry.getArtifacts(versionId);
  }

  buildPackument(name: string, registryUrl: string): Record<string, unknown> | null {
    return this.libraryRegistry.buildPackument(name, registryUrl);
  }

  searchPackages(
    text: string,
    size = 20,
    from = 0,
  ): {
    objects: {
      package: {
        name: string;
        version: string;
        description: string | null;
        date: string;
      };
    }[];
    total: number;
  } {
    return this.libraryRegistry.searchPackages(text, size, from);
  }

  listPackages(query?: string): {
    name: string;
    description: string | null;
    latest_version: string | null;
    modified_at: string;
  }[] {
    return this.libraryRegistry.listPackages(query);
  }

  getLibraryDiscoverySnapshot(currentUserId?: number) {
    return this.libraryRegistry.getLibraryDiscoverySnapshot(currentUserId);
  }

  getCachedCadGeometry(url: string): string | undefined {
    return this.libraryRegistry.getCachedCadGeometry(url);
  }

  setCachedCadGeometry(url: string, geometryJson: string): void {
    return this.libraryRegistry.setCachedCadGeometry(url, geometryJson);
  }

  createJob(
    name: string,
    status: string,
    type: string,
    triggerSource: string | null = null,
    repositoryId: number | null = null,
    metadata: Record<string, unknown> | null = null,
    userId: number | null = null,
  ): number {
    return this.libraryRegistry.createJob(name, status, type, triggerSource, repositoryId, metadata, userId);
  }

  getJobByMetadataKey(
    key: string,
    value: unknown,
  ): { id: number; name: string; status: string; user_id: number | null; metadata: string | null } | undefined {
    return this.libraryRegistry.getJobByMetadataKey(key, value);
  }

  updateJobStatus(jobId: number, status: string): void {
    return this.libraryRegistry.updateJobStatus(jobId, status);
  }

  updateJobAccounting(
    jobId: number,
    accounting: {
      computeProfile?: string | undefined;
      cpuSeconds?: number | undefined;
      peakMemoryMb?: number | undefined;
      gpuSeconds?: number | undefined;
      costCredits?: number | undefined;
    },
  ): void {
    return this.libraryRegistry.updateJobAccounting(jobId, accounting);
  }

  completeJobWithBilling(
    jobId: number,
    usage: {
      computeProfile?: string | undefined;
      cpuSeconds?: number | undefined;
      peakMemoryMb?: number | undefined;
      gpuSeconds?: number | undefined;
      costCredits?: number | undefined;
    },
    userId?: number | null,
    description?: string,
    metadata?: Record<string, unknown>,
  ): void {
    return this.libraryRegistry.completeJobWithBilling(jobId, usage, userId, description, metadata);
  }

  // ── Delegated to ManufacturingCapabilityRepository ──

  upsertManufacturingCapability(packageName: string, version: string, section: ManufacturingManifestSection): void {
    return this.manufacturing.upsertManufacturingCapability(packageName, version, section);
  }

  getManufacturingCapability(packageName: string, version: string): ManufacturingCapabilityRow | null {
    return this.manufacturing.getManufacturingCapability(packageName, version);
  }

  listManufacturingCapabilitiesByLatest(): Map<string, ManufacturingCapabilityRow> {
    return this.manufacturing.listManufacturingCapabilitiesByLatest();
  }

  queryManufacturingCapabilities(filter: ManufacturingCapabilityFilter): ManufacturingCapabilityRow[] {
    return this.manufacturing.queryManufacturingCapabilities(filter);
  }
}
