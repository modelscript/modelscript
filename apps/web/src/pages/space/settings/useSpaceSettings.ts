// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  addSpaceMember,
  deleteSpace,
  getSpaceDomainPresets,
  importSpaceGitRepo,
  removeSpaceMember,
  syncSpaceUpstreamRepo,
  transferSpace,
  updateSpace,
  updateSpaceJiraIntegration,
  type SpaceDomainPreset,
  type SpaceOwnerType,
  type SpaceRole,
  type SpaceVisibility,
} from "../../../api";
import { useAuth } from "../../../AuthContext";
import { useToast } from "../../../components/ToastContext";
import { getApiErrorMessage } from "../../../util/error";
import {
  ROLE_TITLES,
  type DocsStorageMode,
  type MinApproversOption,
  type SettingsSection,
  type SpacePatch,
  type SpaceSettingsTabProps,
} from "./types";

function parseEnabledTabsState(rawTabs: string[] | undefined) {
  const list = Array.isArray(rawTabs) && rawTabs.length > 0 ? rawTabs : [];
  const isLegacy = list.length === 0 || list.some((t) => t === "feed" || t === "articles" || t === "twins");
  const normalized = new Set(
    list.map((t) => {
      const low = String(t).toLowerCase();
      if (low === "plm" || low === "pulls") return "changes";
      if (low === "packages") return "repos";
      return low;
    }),
  );
  return {
    enableAi: isLegacy ? true : normalized.has("ai"),
    enableCanvas: isLegacy ? true : normalized.has("canvas"),
    enableCode: isLegacy ? true : normalized.has("code"),
    enableIssues: isLegacy ? true : normalized.has("issues"),
    enableChanges: list.length === 0 ? true : normalized.has("changes"),
    enableChat: list.length === 0 ? true : normalized.has("chat"),
    enableDocs: list.length === 0 ? true : normalized.has("docs"),
    enableRepos: list.length === 0 ? true : normalized.has("repos"),
  };
}

function readGitVaultSettings(settings: Record<string, unknown> | undefined) {
  const gv = (settings?.["gitVault"] as Record<string, unknown> | undefined) || {};
  const docsStorage: DocsStorageMode = settings?.["docsStorage"] === "primary" ? "primary" : "sidecar";
  return {
    docsStorage,
    requireEcoSignoff: gv["requireEcoSignoff"] !== false,
    requireSimCheck: gv["requireSimCheck"] !== false,
    requireSignedCommits: gv["requireSignedCommits"] !== false,
    cadDiffing: gv["cadDiffing"] !== false,
    daeDiffing: gv["daeDiffing"] !== false,
    autoIndexOnPush: gv["autoIndexOnPush"] !== false,
    allowPublicIssues: Boolean(settings?.["allowPublicIssues"]),
  };
}

function readPlmGovernanceSettings(settings: Record<string, unknown> | undefined) {
  const plm = (settings?.["plmGovernance"] as Record<string, unknown> | undefined) || {};
  const minRaw = plm["minApprovers"];
  const minApprovers: MinApproversOption = minRaw === "2" || minRaw === "consensus" ? minRaw : "1";
  return {
    minApprovers,
    requireEd25519: plm["requireEd25519"] !== false,
    enforceSimulationTolerance: plm["enforceSimulationTolerance"] !== false,
    emergencyBypassAllowed: Boolean(plm["emergencyBypassAllowed"]),
    immutableGitNotesAudit: plm["immutableGitNotesAudit"] !== false,
  };
}

function readLandingTab(settings: Record<string, unknown> | undefined): string {
  const raw = typeof settings?.["landingTab"] === "string" ? String(settings["landingTab"]).toLowerCase() : "overview";
  if (raw === "plm" || raw === "pulls") return "changes";
  if (raw === "packages") return "repos";
  return raw || "overview";
}

function normalizeOpenReadVisibility(visibility: SpaceVisibility | undefined): "public" | "unlisted" {
  return visibility === "unlisted" ? "unlisted" : "public";
}

export function useSpaceSettings({
  detail,
  myOrgs,
  onSpaceUpdated,
  onMembersUpdated,
  onRefresh,
}: Pick<SpaceSettingsTabProps, "detail" | "myOrgs" | "onSpaceUpdated" | "onMembersUpdated" | "onRefresh">) {
  const { space, preset, members } = detail;
  const { user } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();

  const [activeSection, setActiveSection] = useState<SettingsSection>("general");
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // General Settings State
  const [name, setName] = useState(space.name || "");
  const [tagline, setTagline] = useState(space.tagline || "");
  const [description, setDescription] = useState(space.description || "");
  const [domainPreset, setDomainPreset] = useState(space.domain_preset || preset.id);
  const [avatarUrl, setAvatarUrl] = useState(space.avatar_url || "");
  const [bannerUrl, setBannerUrl] = useState(space.banner_url || "");
  const [availablePresets, setAvailablePresets] = useState<SpaceDomainPreset[]>([preset]);

  // Access & Members State
  const [memberFilter, setMemberFilter] = useState("");
  const [newMemberUsername, setNewMemberUsername] = useState("");
  const [newMemberRole, setNewMemberRole] = useState<SpaceRole>("contributor");
  const [addingMember, setAddingMember] = useState(false);
  const [pendingRemoveMember, setPendingRemoveMember] = useState<{ userId: number; username: string } | null>(null);
  const [removingMember, setRemovingMember] = useState(false);

  // Git Vault & PDM State
  const initialGitVault = readGitVaultSettings(space.settings);
  const [defaultBranch, setDefaultBranch] = useState(space.default_branch || "main");
  const [docsStorage, setDocsStorage] = useState<DocsStorageMode>(initialGitVault.docsStorage);
  const [requireEcoSignoff, setRequireEcoSignoff] = useState(initialGitVault.requireEcoSignoff);
  const [requireSimCheck, setRequireSimCheck] = useState(initialGitVault.requireSimCheck);
  const [requireSignedCommits, setRequireSignedCommits] = useState(initialGitVault.requireSignedCommits);
  const [cadDiffing, setCadDiffing] = useState(initialGitVault.cadDiffing);
  const [daeDiffing, setDaeDiffing] = useState(initialGitVault.daeDiffing);
  const [autoIndexOnPush, setAutoIndexOnPush] = useState(initialGitVault.autoIndexOnPush);
  const [allowPublicIssues, setAllowPublicIssues] = useState(initialGitVault.allowPublicIssues);
  const [copiedCloneUrl, setCopiedCloneUrl] = useState(false);
  const [importRepoUrl, setImportRepoUrl] = useState("");
  const [importRepoBranch, setImportRepoBranch] = useState("");
  const [importingRepo, setImportingRepo] = useState(false);
  const [syncingUpstream, setSyncingUpstream] = useState(false);
  const [upstreamUrl, setUpstreamUrl] = useState<string>(
    typeof space.settings?.["upstreamUrl"] === "string" ? String(space.settings["upstreamUrl"]) : "",
  );
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(
    typeof space.settings?.["lastSyncedAt"] === "string" ? String(space.settings["lastSyncedAt"]) : null,
  );

  // PLM & Governance State
  const initialPlm = readPlmGovernanceSettings(space.settings);
  const [minApprovers, setMinApprovers] = useState<MinApproversOption>(initialPlm.minApprovers);
  const [requireEd25519, setRequireEd25519] = useState(initialPlm.requireEd25519);
  const [enforceSimulationTolerance, setEnforceSimulationTolerance] = useState(initialPlm.enforceSimulationTolerance);
  const [emergencyBypassAllowed, setEmergencyBypassAllowed] = useState(initialPlm.emergencyBypassAllowed);
  const [immutableGitNotesAudit, setImmutableGitNotesAudit] = useState(initialPlm.immutableGitNotesAudit);

  // Modules & Features State
  const initialModules = parseEnabledTabsState(space.enabled_tabs);
  const [enableAi, setEnableAi] = useState(initialModules.enableAi);
  const [enableCanvas, setEnableCanvas] = useState(initialModules.enableCanvas);
  const [enableCode, setEnableCode] = useState(initialModules.enableCode);
  const [enableIssues, setEnableIssues] = useState(initialModules.enableIssues);
  const [enableChanges, setEnableChanges] = useState(initialModules.enableChanges);
  const [enableChat, setEnableChat] = useState(initialModules.enableChat);
  const [enableDocs, setEnableDocs] = useState(initialModules.enableDocs);
  const [enableRepos, setEnableRepos] = useState(initialModules.enableRepos);
  const [landingTab, setLandingTab] = useState<string>(() => readLandingTab(space.settings));

  // Danger Zone Modals State
  const [visibility, setVisibility] = useState<SpaceVisibility>(space.visibility || "public");
  const [showVisibilityModal, setShowVisibilityModal] = useState(false);
  const [selectedNewVisibility, setSelectedNewVisibilityState] = useState<"public" | "unlisted">(
    normalizeOpenReadVisibility(space.visibility),
  );
  const setSelectedNewVisibility = (value: SpaceVisibility) => {
    setSelectedNewVisibilityState(normalizeOpenReadVisibility(value));
  };
  const [transferTargetType, setTransferTargetType] = useState<SpaceOwnerType>("organization");
  const [transferTargetSlug, setTransferTargetSlug] = useState(myOrgs[0]?.slug || (user ? user.username : ""));
  const [showTransferModal, setShowTransferModal] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirmSlug, setDeleteConfirmSlug] = useState("");

  // Integrations & Jira State
  const savedJira = (space.settings?.["jira"] as Record<string, unknown> | undefined) || {};
  const [jiraBaseUrl, setJiraBaseUrl] = useState(String(savedJira["baseUrl"] ?? savedJira["jiraBaseUrl"] ?? ""));
  const [jiraEmail, setJiraEmail] = useState(String(savedJira["email"] ?? ""));
  const [jiraApiToken, setJiraApiToken] = useState("");
  const [jiraJql, setJiraJql] = useState(String(savedJira["jql"] ?? ""));
  const [jiraModelField, setJiraModelField] = useState(String(savedJira["modelCustomField"] ?? ""));
  const [jiraAutoComment, setJiraAutoComment] = useState(savedJira["autoCommentOnSimulation"] !== false);
  const [testingJira, setTestingJira] = useState(false);
  const [savingJira, setSavingJira] = useState(false);

  const gitCloneUrl = `${
    typeof window !== "undefined" ? window.location.origin : "https://modelscript.net"
  }/git/${space.owner_namespace}/${space.slug}.git`;

  // Fetch all domain presets for selection
  useEffect(() => {
    void getSpaceDomainPresets()
      .then((presets) => {
        if (presets && presets.length > 0) {
          setAvailablePresets(presets);
        }
      })
      .catch(() => undefined);
  }, []);

  // Sync state if space prop changes
  useEffect(() => {
    setName(space.name || "");
    setTagline(space.tagline || "");
    setDescription(space.description || "");
    setDomainPreset(space.domain_preset || preset.id);
    setAvatarUrl(space.avatar_url || "");
    setBannerUrl(space.banner_url || "");
    setDefaultBranch(space.default_branch || "main");
    setVisibility(space.visibility || "public");
    setSelectedNewVisibilityState(normalizeOpenReadVisibility(space.visibility));

    const nextGitVault = readGitVaultSettings(space.settings);
    setDocsStorage(nextGitVault.docsStorage);
    setRequireEcoSignoff(nextGitVault.requireEcoSignoff);
    setRequireSimCheck(nextGitVault.requireSimCheck);
    setRequireSignedCommits(nextGitVault.requireSignedCommits);
    setCadDiffing(nextGitVault.cadDiffing);
    setDaeDiffing(nextGitVault.daeDiffing);
    setAutoIndexOnPush(nextGitVault.autoIndexOnPush);
    setAllowPublicIssues(nextGitVault.allowPublicIssues);
    setUpstreamUrl(typeof space.settings?.["upstreamUrl"] === "string" ? String(space.settings["upstreamUrl"]) : "");
    setLastSyncedAt(
      typeof space.settings?.["lastSyncedAt"] === "string" ? String(space.settings["lastSyncedAt"]) : null,
    );

    const nextPlm = readPlmGovernanceSettings(space.settings);
    setMinApprovers(nextPlm.minApprovers);
    setRequireEd25519(nextPlm.requireEd25519);
    setEnforceSimulationTolerance(nextPlm.enforceSimulationTolerance);
    setEmergencyBypassAllowed(nextPlm.emergencyBypassAllowed);
    setImmutableGitNotesAudit(nextPlm.immutableGitNotesAudit);

    const nextModules = parseEnabledTabsState(space.enabled_tabs);
    setEnableAi(nextModules.enableAi);
    setEnableCanvas(nextModules.enableCanvas);
    setEnableCode(nextModules.enableCode);
    setEnableIssues(nextModules.enableIssues);
    setEnableChanges(nextModules.enableChanges);
    setEnableChat(nextModules.enableChat);
    setEnableDocs(nextModules.enableDocs);
    setEnableRepos(nextModules.enableRepos);
    setLandingTab(readLandingTab(space.settings));
  }, [space, preset]);

  const showSuccess = (msg: string) => {
    setSaveError(null);
    setSavedMessage(msg);
    toast.success(msg);
    setTimeout(() => setSavedMessage(null), 4000);
  };

  const showError = (msg: string) => {
    setSavedMessage(null);
    setSaveError(msg);
    toast.error(msg);
  };

  const handleSaveSpacePatch = async (patch: SpacePatch, successMessage: string): Promise<boolean> => {
    setSaving(true);
    setSaveError(null);
    try {
      const updated = await updateSpace(space.owner_namespace, space.slug, patch);
      onSpaceUpdated?.(updated);
      showSuccess(successMessage);
      if (onRefresh) {
        void onRefresh();
      }
      return true;
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to update Space settings."));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSaveJiraIntegration = async (testConnection: boolean = false) => {
    if (testConnection) setTestingJira(true);
    else setSavingJira(true);

    try {
      const res = await updateSpaceJiraIntegration(space.owner_namespace, space.slug, {
        baseUrl: jiraBaseUrl.trim(),
        email: jiraEmail.trim(),
        ...(testConnection && jiraApiToken.trim() ? { apiToken: jiraApiToken.trim() } : {}),
        jql: jiraJql.trim(),
        modelCustomField: jiraModelField.trim(),
        autoCommentOnSimulation: jiraAutoComment,
        testConnection,
      });

      if (res.success) {
        showSuccess(
          testConnection
            ? "Jira connection verified and settings saved successfully!"
            : "Jira integration configuration updated.",
        );
        onRefresh?.();
      }
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to update Jira integration."));
    } finally {
      setTestingJira(false);
      setSavingJira(false);
    }
  };

  const handleCopyCloneUrl = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(`git clone ${gitCloneUrl}`);
      setCopiedCloneUrl(true);
      toast.success("Git clone command copied to clipboard!");
      setTimeout(() => setCopiedCloneUrl(false), 2500);
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    const usernameTrimmed = newMemberUsername.trim().replace(/^@/, "");
    if (!usernameTrimmed) return;
    setAddingMember(true);
    try {
      const updated = await addSpaceMember(space.owner_namespace, space.slug, usernameTrimmed, newMemberRole);
      onMembersUpdated?.(updated);
      setNewMemberUsername("");
      showSuccess(`Added @${usernameTrimmed} as ${ROLE_TITLES[newMemberRole]}.`);
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to add member."));
    } finally {
      setAddingMember(false);
    }
  };

  const handleRemoveMember = async (userId: number, username: string) => {
    setPendingRemoveMember({ userId, username });
  };

  const confirmRemoveMember = async () => {
    if (!pendingRemoveMember) return;
    setRemovingMember(true);
    try {
      const updated = await removeSpaceMember(space.owner_namespace, space.slug, pendingRemoveMember.userId);
      onMembersUpdated?.(updated);
      showSuccess(`Removed @${pendingRemoveMember.username} from Space members.`);
      setPendingRemoveMember(null);
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to remove member."));
    } finally {
      setRemovingMember(false);
    }
  };

  const cancelRemoveMember = () => {
    setPendingRemoveMember(null);
  };

  const handleChangeRole = async (username: string, newRole: SpaceRole) => {
    try {
      const updated = await addSpaceMember(space.owner_namespace, space.slug, username, newRole);
      onMembersUpdated?.(updated);
      showSuccess(`Updated @${username}'s role to ${ROLE_TITLES[newRole]}.`);
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to update member role."));
    }
  };

  const handleSaveGitVault = async (overrides?: { docsStorage?: DocsStorageMode }) => {
    const nextDocsStorage =
      overrides && typeof overrides === "object" && overrides.docsStorage ? overrides.docsStorage : docsStorage;
    await handleSaveSpacePatch(
      {
        defaultBranch: defaultBranch.trim() || space.default_branch || "main",
        settings: {
          ...(space.settings || {}),
          allowPublicIssues,
          docsStorage: nextDocsStorage,
          gitVault: {
            requireEcoSignoff,
            requireSimCheck,
            requireSignedCommits,
            cadDiffing,
            daeDiffing,
            autoIndexOnPush,
          },
        },
      },
      "Git Vault protection and semantic diffing settings saved.",
    );
  };

  const handleImportExternalRepo = async () => {
    const trimmedUrl = importRepoUrl.trim();
    if (!trimmedUrl) {
      showError("Please enter a valid Git repository URL to import.");
      return;
    }
    const trimmedBranch = importRepoBranch.trim();
    setImportingRepo(true);
    setSaveError(null);
    try {
      const result = await importSpaceGitRepo(space.owner_namespace, space.slug, {
        sourceUrl: trimmedUrl,
        ...(trimmedBranch ? { defaultBranch: trimmedBranch } : {}),
      });
      if (result.defaultBranch) {
        setDefaultBranch(result.defaultBranch);
      }
      setImportRepoUrl("");
      setImportRepoBranch("");
      const syncedTimestamp = new Date().toISOString();
      setUpstreamUrl(trimmedUrl);
      setLastSyncedAt(syncedTimestamp);
      onSpaceUpdated?.({
        ...space,
        default_branch: result.defaultBranch || space.default_branch,
        settings: {
          ...(space.settings || {}),
          upstreamUrl: trimmedUrl,
          lastSyncedAt: syncedTimestamp,
        },
      });
      showSuccess(
        `Imported external repository on branch '${result.defaultBranch}' (${result.headCommitSha.slice(0, 8)}).${
          result.sidecarPreserved ? " Sidecar Living Docs & RLVR tasks preserved." : ""
        }`,
      );
      if (onRefresh) {
        void onRefresh();
      }
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to import external Git repository."));
    } finally {
      setImportingRepo(false);
    }
  };

  const handleSyncUpstream = async () => {
    const trimmedUrl = importRepoUrl.trim() || upstreamUrl.trim();
    if (!trimmedUrl) {
      showError("No upstream Git repository URL configured. Enter a repository URL first.");
      return;
    }
    const trimmedBranch = importRepoBranch.trim();
    setSyncingUpstream(true);
    setSaveError(null);
    try {
      const result = await syncSpaceUpstreamRepo(space.owner_namespace, space.slug, {
        ...(importRepoUrl.trim()
          ? { sourceUrl: importRepoUrl.trim() }
          : upstreamUrl.trim()
            ? { sourceUrl: upstreamUrl.trim() }
            : {}),
        ...(trimmedBranch ? { defaultBranch: trimmedBranch } : {}),
      });
      const nextUpstreamUrl = result.upstreamUrl || trimmedUrl;
      const nextLastSyncedAt = result.lastSyncedAt || result.syncedAt || new Date().toISOString();
      setUpstreamUrl(nextUpstreamUrl);
      setLastSyncedAt(nextLastSyncedAt);
      if (result.defaultBranch) {
        setDefaultBranch(result.defaultBranch);
      }
      onSpaceUpdated?.({
        ...space,
        default_branch: result.defaultBranch || space.default_branch,
        settings: {
          ...(space.settings || {}),
          upstreamUrl: nextUpstreamUrl,
          lastSyncedAt: nextLastSyncedAt,
        },
      });
      showSuccess(
        `Synced upstream repository on branch '${result.defaultBranch || defaultBranch}' (${
          (result.headCommitSha || "").slice(0, 8) || "HEAD"
        }).`,
      );
      if (onRefresh) {
        void onRefresh();
      }
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to sync upstream Git repository."));
    } finally {
      setSyncingUpstream(false);
    }
  };

  const handleSavePlmGovernance = async () => {
    await handleSaveSpacePatch(
      {
        settings: {
          ...(space.settings || {}),
          plmGovernance: {
            minApprovers,
            requireEd25519,
            enforceSimulationTolerance,
            emergencyBypassAllowed,
            immutableGitNotesAudit,
          },
        },
      },
      "Governance and PLM sign-off policies updated.",
    );
  };

  const handleSaveModules = async () => {
    const tabs: string[] = ["overview"];
    if (enableAi) tabs.push("ai");
    if (enableCanvas) tabs.push("canvas");
    if (enableCode) tabs.push("code");
    if (enableIssues) tabs.push("issues");
    if (enableChanges) tabs.push("changes");
    if (enableChat) tabs.push("chat");
    if (enableDocs) tabs.push("docs");
    if (enableRepos) tabs.push("repos");
    await handleSaveSpacePatch(
      {
        enabledTabs: tabs,
        settings: {
          ...(space.settings || {}),
          landingTab,
        },
      },
      "Space modules and navigation updated.",
    );
  };

  const handleConfirmVisibilityChange = async () => {
    const nextVisibility = normalizeOpenReadVisibility(selectedNewVisibility);
    const saved = await handleSaveSpacePatch(
      { visibility: nextVisibility },
      `Space visibility changed to ${nextVisibility}.`,
    );
    if (saved) {
      setVisibility(nextVisibility);
      setSelectedNewVisibilityState(nextVisibility);
      setShowVisibilityModal(false);
    }
  };

  const handleConfirmTransfer = async () => {
    const target = transferTargetSlug.trim().replace(/^@/, "");
    if (!target) return;
    try {
      const updated = await transferSpace(space.owner_namespace, space.slug, {
        targetOwnerType: transferTargetType,
        targetSlug: target,
      });
      setShowTransferModal(false);
      toast.success(`Space successfully transferred to @${updated.owner_namespace}. Redirecting...`);
      setTimeout(() => {
        navigate(`/@${updated.owner_namespace}/${updated.slug}?tab=settings`);
      }, 1000);
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to transfer Space container."));
    }
  };

  const handleConfirmDelete = async () => {
    if (deleteConfirmSlug.trim().toLowerCase() !== space.slug.toLowerCase()) {
      showError("Please type the exact Space slug to confirm deletion.");
      return;
    }
    try {
      await deleteSpace(space.owner_namespace, space.slug);
      setShowDeleteModal(false);
      toast.success(`Space '${space.name}' has been permanently deleted.`);
      navigate(`/@${space.owner_namespace}`);
    } catch (err: unknown) {
      showError(getApiErrorMessage(err, "Failed to delete Space."));
    }
  };

  const filteredMembers = useMemo(() => {
    if (!memberFilter.trim()) return members;
    const query = memberFilter.toLowerCase();
    return members.filter(
      (m) =>
        m.username.toLowerCase().includes(query) ||
        (m.display_name && m.display_name.toLowerCase().includes(query)) ||
        m.role.toLowerCase().includes(query),
    );
  }, [members, memberFilter]);

  const activePresetObj = availablePresets.find((p) => p.id === domainPreset) || preset;

  return {
    activeSection,
    setActiveSection,
    savedMessage,
    saveError,
    saving,
    showSuccess,
    handleSaveSpacePatch,
    user,
    general: {
      name,
      setName,
      tagline,
      setTagline,
      description,
      setDescription,
      domainPreset,
      setDomainPreset,
      avatarUrl,
      setAvatarUrl,
      bannerUrl,
      setBannerUrl,
      availablePresets,
      activePresetObj,
    },
    access: {
      memberFilter,
      setMemberFilter,
      newMemberUsername,
      setNewMemberUsername,
      newMemberRole,
      setNewMemberRole,
      addingMember,
      filteredMembers,
      pendingRemoveMember,
      removingMember,
      handleAddMember,
      handleRemoveMember,
      confirmRemoveMember,
      cancelRemoveMember,
      handleChangeRole,
    },
    git: {
      defaultBranch,
      setDefaultBranch,
      docsStorage,
      setDocsStorage,
      requireEcoSignoff,
      setRequireEcoSignoff,
      requireSimCheck,
      setRequireSimCheck,
      requireSignedCommits,
      setRequireSignedCommits,
      cadDiffing,
      setCadDiffing,
      daeDiffing,
      setDaeDiffing,
      autoIndexOnPush,
      setAutoIndexOnPush,
      allowPublicIssues,
      setAllowPublicIssues,
      copiedCloneUrl,
      gitCloneUrl,
      handleCopyCloneUrl,
      handleSaveGitVault,
      importRepoUrl,
      setImportRepoUrl,
      importRepoBranch,
      setImportRepoBranch,
      importingRepo,
      handleImportExternalRepo,
      syncingUpstream,
      upstreamUrl,
      lastSyncedAt,
      handleSyncUpstream,
    },
    plm: {
      minApprovers,
      setMinApprovers,
      requireEd25519,
      setRequireEd25519,
      enforceSimulationTolerance,
      setEnforceSimulationTolerance,
      emergencyBypassAllowed,
      setEmergencyBypassAllowed,
      immutableGitNotesAudit,
      setImmutableGitNotesAudit,
      handleSavePlmGovernance,
    },
    modules: {
      enableAi,
      setEnableAi,
      enableCanvas,
      setEnableCanvas,
      enableCode,
      setEnableCode,
      enableIssues,
      setEnableIssues,
      enableChanges,
      setEnableChanges,
      enableChat,
      setEnableChat,
      enableDocs,
      setEnableDocs,
      enableRepos,
      setEnableRepos,
      landingTab,
      setLandingTab,
      handleSaveModules,
    },
    integrations: {
      savedJira,
      jiraBaseUrl,
      setJiraBaseUrl,
      jiraEmail,
      setJiraEmail,
      jiraApiToken,
      setJiraApiToken,
      jiraJql,
      setJiraJql,
      jiraModelField,
      setJiraModelField,
      jiraAutoComment,
      setJiraAutoComment,
      testingJira,
      savingJira,
      handleSaveJiraIntegration,
    },
    danger: {
      visibility,
      showVisibilityModal,
      setShowVisibilityModal,
      selectedNewVisibility,
      setSelectedNewVisibility,
      transferTargetType,
      setTransferTargetType,
      transferTargetSlug,
      setTransferTargetSlug,
      showTransferModal,
      setShowTransferModal,
      showDeleteModal,
      setShowDeleteModal,
      deleteConfirmSlug,
      setDeleteConfirmSlug,
      handleConfirmVisibilityChange,
      handleConfirmTransfer,
      handleConfirmDelete,
    },
  };
}
