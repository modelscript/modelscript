// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { CheckIcon, CopyIcon, SyncIcon } from "@primer/octicons-react";
import { Button, Flash, Heading, Text, TextInput } from "@primer/react";
import React, { useEffect, useState } from "react";
import { importSpaceGitRepo, syncSpaceUpstreamRepo, type SpaceDomainPreset, type SpaceRecord } from "../../../api";
import { useToast } from "../../../components/ToastContext";
import { getApiErrorMessage } from "../../../util/error";
import { StyledBox } from "../../workspace/styles";
import { FieldDescription, FieldLabel, FormRow } from "./styles";
import type { DocsStorageMode, SpacePatch } from "./types";

export interface GitVaultSettingsSectionProps {
  space: SpaceRecord;
  preset: SpaceDomainPreset;
  canAdmin: boolean;
  saving: boolean;
  defaultBranch: string;
  setDefaultBranch: (value: string) => void;
  docsStorage?: DocsStorageMode;
  setDocsStorage?: (value: DocsStorageMode) => void;
  requireEcoSignoff: boolean;
  setRequireEcoSignoff: (value: boolean) => void;
  requireSimCheck: boolean;
  setRequireSimCheck: (value: boolean) => void;
  requireSignedCommits: boolean;
  setRequireSignedCommits: (value: boolean) => void;
  cadDiffing: boolean;
  setCadDiffing: (value: boolean) => void;
  daeDiffing: boolean;
  setDaeDiffing: (value: boolean) => void;
  autoIndexOnPush: boolean;
  setAutoIndexOnPush: (value: boolean) => void;
  allowPublicIssues: boolean;
  setAllowPublicIssues: (value: boolean) => void;
  copiedCloneUrl: boolean;
  gitCloneUrl: string;
  onCopyCloneUrl: () => void;
  onSaveSpacePatch: (patch: SpacePatch, successMessage: string) => Promise<boolean>;
  onSaveGitVault: (overrides?: { docsStorage?: DocsStorageMode }) => Promise<void>;
  importRepoUrl?: string;
  setImportRepoUrl?: (value: string) => void;
  importRepoBranch?: string;
  setImportRepoBranch?: (value: string) => void;
  importingRepo?: boolean;
  onImportExternalRepo?: () => Promise<void>;
  upstreamUrl?: string;
  lastSyncedAt?: string | null;
  syncingUpstream?: boolean;
  onSyncUpstream?: () => Promise<void>;
}

export const GitVaultSettingsSection: React.FC<GitVaultSettingsSectionProps> = ({
  space,
  preset,
  canAdmin,
  saving,
  defaultBranch,
  setDefaultBranch,
  docsStorage: propDocsStorage,
  setDocsStorage: propSetDocsStorage,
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
  onCopyCloneUrl,
  onSaveSpacePatch,
  onSaveGitVault,
  importRepoUrl: propImportRepoUrl,
  setImportRepoUrl: propSetImportRepoUrl,
  importRepoBranch: propImportRepoBranch,
  setImportRepoBranch: propSetImportRepoBranch,
  importingRepo: propImportingRepo,
  onImportExternalRepo,
  upstreamUrl: propUpstreamUrl,
  lastSyncedAt: propLastSyncedAt,
  syncingUpstream: propSyncingUpstream,
  onSyncUpstream,
}) => {
  const toast = useToast();
  const [localDocsStorage, setLocalDocsStorage] = useState<DocsStorageMode>(
    space.settings?.["docsStorage"] === "primary" ? "primary" : "sidecar",
  );
  const [localImportUrl, setLocalImportUrl] = useState("");
  const [localImportBranch, setLocalImportBranch] = useState("");
  const [localImporting, setLocalImporting] = useState(false);
  const [localSyncingUpstream, setLocalSyncingUpstream] = useState(false);
  const [localUpstreamUrl, setLocalUpstreamUrl] = useState<string>(
    typeof space.settings?.["upstreamUrl"] === "string" ? String(space.settings["upstreamUrl"]) : "",
  );
  const [localLastSyncedAt, setLocalLastSyncedAt] = useState<string | null>(
    typeof space.settings?.["lastSyncedAt"] === "string" ? String(space.settings["lastSyncedAt"]) : null,
  );
  const [localImportFeedback, setLocalImportFeedback] = useState<{
    variant: "success" | "danger";
    message: string;
  } | null>(null);

  useEffect(() => {
    setLocalDocsStorage(space.settings?.["docsStorage"] === "primary" ? "primary" : "sidecar");
    setLocalUpstreamUrl(
      typeof space.settings?.["upstreamUrl"] === "string" ? String(space.settings["upstreamUrl"]) : "",
    );
    setLocalLastSyncedAt(
      typeof space.settings?.["lastSyncedAt"] === "string" ? String(space.settings["lastSyncedAt"]) : null,
    );
  }, [space.settings]);

  const activeDocsStorage = propDocsStorage ?? localDocsStorage;
  const handleChangeDocsStorage = propSetDocsStorage ?? setLocalDocsStorage;

  const activeImportUrl = propImportRepoUrl ?? localImportUrl;
  const handleChangeImportUrl = propSetImportRepoUrl ?? setLocalImportUrl;
  const activeImportBranch = propImportRepoBranch ?? localImportBranch;
  const handleChangeImportBranch = propSetImportRepoBranch ?? setLocalImportBranch;
  const isImporting = propImportingRepo ?? localImporting;
  const activeUpstreamUrl = propUpstreamUrl !== undefined ? propUpstreamUrl : localUpstreamUrl;
  const activeLastSyncedAt = propLastSyncedAt !== undefined ? propLastSyncedAt : localLastSyncedAt;
  const isSyncingUpstream = propSyncingUpstream ?? localSyncingUpstream;

  const handleImportClick = async () => {
    if (onImportExternalRepo) {
      await onImportExternalRepo();
      return;
    }
    const trimmedUrl = activeImportUrl.trim();
    if (!trimmedUrl) {
      const msg = "Please enter a valid Git repository URL to import.";
      setLocalImportFeedback({ variant: "danger", message: msg });
      toast.error(msg);
      return;
    }
    const trimmedBranch = activeImportBranch.trim();
    setLocalImporting(true);
    setLocalImportFeedback(null);
    try {
      const result = await importSpaceGitRepo(space.owner_namespace, space.slug, {
        sourceUrl: trimmedUrl,
        ...(trimmedBranch ? { defaultBranch: trimmedBranch } : {}),
      });
      if (result.defaultBranch) {
        setDefaultBranch(result.defaultBranch);
      }
      setLocalImportUrl("");
      setLocalImportBranch("");
      setLocalUpstreamUrl(trimmedUrl);
      setLocalLastSyncedAt(new Date().toISOString());
      const msg = `Imported external repository on branch '${result.defaultBranch}' (${result.headCommitSha.slice(0, 8)}).${
        result.sidecarPreserved ? " Sidecar Living Docs & RLVR tasks preserved." : ""
      }`;
      setLocalImportFeedback({ variant: "success", message: msg });
      toast.success(msg);
    } catch (err: unknown) {
      const msg = getApiErrorMessage(err, "Failed to import external Git repository.");
      setLocalImportFeedback({ variant: "danger", message: msg });
      toast.error(msg);
    } finally {
      setLocalImporting(false);
    }
  };

  const handleSyncUpstreamClick = async () => {
    if (onSyncUpstream) {
      await onSyncUpstream();
      return;
    }
    const trimmedUrl = activeImportUrl.trim() || activeUpstreamUrl.trim();
    if (!trimmedUrl) {
      const msg = "No upstream Git repository URL configured. Enter a repository URL first.";
      setLocalImportFeedback({ variant: "danger", message: msg });
      toast.error(msg);
      return;
    }
    const trimmedBranch = activeImportBranch.trim();
    setLocalSyncingUpstream(true);
    setLocalImportFeedback(null);
    try {
      const result = await syncSpaceUpstreamRepo(space.owner_namespace, space.slug, {
        ...(activeImportUrl.trim()
          ? { sourceUrl: activeImportUrl.trim() }
          : activeUpstreamUrl.trim()
            ? { sourceUrl: activeUpstreamUrl.trim() }
            : {}),
        ...(trimmedBranch ? { defaultBranch: trimmedBranch } : {}),
      });
      if (result.defaultBranch) {
        setDefaultBranch(result.defaultBranch);
      }
      setLocalUpstreamUrl(result.upstreamUrl || trimmedUrl);
      setLocalLastSyncedAt(result.lastSyncedAt || result.syncedAt || new Date().toISOString());
      const msg = `Synced upstream repository on branch '${result.defaultBranch || defaultBranch}' (${
        (result.headCommitSha || "").slice(0, 8) || "HEAD"
      }).`;
      setLocalImportFeedback({ variant: "success", message: msg });
      toast.success(msg);
    } catch (err: unknown) {
      const msg = getApiErrorMessage(err, "Failed to sync upstream Git repository.");
      setLocalImportFeedback({ variant: "danger", message: msg });
      toast.error(msg);
    } finally {
      setLocalSyncingUpstream(false);
    }
  };

  return (
    <Box display="flex" flexDirection="column" gap={4}>
      <Box>
        <Heading
          as="h2"
          style={{
            fontSize: "24px",
            borderBottom: "1px solid var(--color-border-default)",
            paddingBottom: "8px",
            marginBottom: "8px",
          }}
        >
          Backing Git Vault & PDM Storage
        </Heading>
        <Text color="var(--color-fg-muted)" style={{ fontSize: "13px", display: "block", marginBottom: "20px" }}>
          Configure the backing multi-model Git repository, LFS storage, CAD diffing, and branch protection.
        </Text>

        {/* Git Clone Box */}
        <StyledBox p={3} mb={3}>
          <Text style={{ fontWeight: 700, fontSize: "14px", display: "block", marginBottom: "6px" }}>
            Git Remote Clone URL
          </Text>
          <Text color="var(--color-fg-muted)" style={{ fontSize: "12.5px", display: "block", marginBottom: "10px" }}>
            Clone this Space directly using standard Git CLI or VS Code to sync CAD STEP/STL files, Modelica/SysML2
            code, and living docs.
          </Text>
          <Box
            p={2}
            borderRadius={2}
            style={{
              background: "var(--color-canvas-subtle)",
              border: "1px solid var(--color-border-default)",
              fontFamily: "var(--ms-font-mono, monospace)",
              fontSize: "13px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <code>git clone {gitCloneUrl}</code>
            <Button size="small" onClick={onCopyCloneUrl}>
              {copiedCloneUrl ? <CheckIcon /> : <CopyIcon />} {copiedCloneUrl ? "Copied" : "Copy"}
            </Button>
          </Box>
        </StyledBox>

        {/* Default Branch */}
        <StyledBox p={4} display="flex" flexDirection="column" gap={4}>
          <FormRow>
            <FieldLabel>Default Branch</FieldLabel>
            <FieldDescription>
              The base branch used for multi-model merging, simulation baselines, and Living Docs rendering.
            </FieldDescription>
            <Box display="flex" gap={2} flexWrap="wrap">
              <TextInput
                value={defaultBranch}
                onChange={(e) => setDefaultBranch(e.target.value)}
                disabled={!canAdmin}
              />
              {canAdmin && (
                <Button
                  variant="primary"
                  disabled={saving || defaultBranch === space.default_branch}
                  onClick={() => void onSaveSpacePatch({ defaultBranch }, `Default branch set to '${defaultBranch}'.`)}
                >
                  Update Default Branch
                </Button>
              )}
            </Box>
          </FormRow>

          {/* Living Docs Storage Mode */}
          <FormRow style={{ borderTop: "1px solid var(--color-border-default)", paddingTop: "16px" }}>
            <FieldLabel>Living Docs Storage Mode</FieldLabel>
            <FieldDescription>
              Select where Space-managed Living Docs &amp; RLVR metadata are persisted alongside your engineering code.
            </FieldDescription>
            <select
              id="living-docs-storage-mode"
              aria-label="Living Docs Storage Mode"
              value={activeDocsStorage}
              onChange={(e) => handleChangeDocsStorage(e.target.value as DocsStorageMode)}
              disabled={!canAdmin}
              style={{
                padding: "8px 12px",
                borderRadius: "6px",
                border: "1px solid var(--color-border-default)",
                background: "var(--color-canvas-default)",
                color: "var(--color-fg-default)",
                fontSize: "14px",
                maxWidth: "580px",
              }}
            >
              <option value="sidecar">
                Sidecar Vault ({space.slug}.space.git) — Keeps primary code repo clean (Recommended)
              </option>
              <option value="primary">Primary Code Repo (main/docs/)</option>
            </select>
          </FormRow>

          {/* Branch Protection Rules */}
          <Box style={{ borderTop: "1px solid var(--color-border-default)", paddingTop: "16px" }}>
            <Text style={{ fontWeight: 700, fontSize: "14px", display: "block", marginBottom: "12px" }}>
              Branch Protection & Release Gates ({defaultBranch})
            </Text>
            <Box display="flex" flexDirection="column" gap={3}>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={requireEcoSignoff}
                  onChange={(e) => setRequireEcoSignoff(e.target.checked)}
                  disabled={!canAdmin}
                />
                <Text style={{ fontSize: "13.5px" }}>
                  Require an approved <strong>Engineering Change Order (ECO)</strong> before merging into{" "}
                  {defaultBranch}
                </Text>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={requireSimCheck}
                  onChange={(e) => setRequireSimCheck(e.target.checked)}
                  disabled={!canAdmin}
                />
                <Text style={{ fontSize: "13.5px" }}>
                  Require ModelScript polyglot compiler & simulation regression checks to pass
                </Text>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={requireSignedCommits}
                  onChange={(e) => setRequireSignedCommits(e.target.checked)}
                  disabled={!canAdmin}
                />
                <Text style={{ fontSize: "13.5px" }}>Require signed cryptographic commits (GPG / SSH Ed25519)</Text>
              </label>
            </Box>
          </Box>

          {/* CAD & DAE Semantic Diffing */}
          <Box style={{ borderTop: "1px solid var(--color-border-default)", paddingTop: "16px" }}>
            <Text style={{ fontWeight: 700, fontSize: "14px", display: "block", marginBottom: "12px" }}>
              Cyber-Physical & CAD Semantic Diffing
            </Text>
            <Box display="flex" flexDirection="column" gap={3}>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={cadDiffing}
                  onChange={(e) => setCadDiffing(e.target.checked)}
                  disabled={!canAdmin}
                />
                <Text style={{ fontSize: "13.5px" }}>
                  Enable 3D CAD STEP/STL geometric semantic diffing in merge requests and ECO reviews
                </Text>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={daeDiffing}
                  onChange={(e) => setDaeDiffing(e.target.checked)}
                  disabled={!canAdmin}
                />
                <Text style={{ fontSize: "13.5px" }}>
                  Enable DAE linear equation AST algebraic diffing and BLT dependency analysis
                </Text>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={autoIndexOnPush}
                  onChange={(e) => setAutoIndexOnPush(e.target.checked)}
                  disabled={!canAdmin}
                />
                <Text style={{ fontSize: "13.5px" }}>
                  Automatically index polyglot packages ({preset.languages.join(", ")}) into package registry on git
                  push
                </Text>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={allowPublicIssues}
                  onChange={(e) => setAllowPublicIssues(e.target.checked)}
                  disabled={!canAdmin}
                />
                <Text style={{ fontSize: "13.5px" }}>
                  Allow public community members to submit Engineering Issues (ECRs) and Wiki/Post escalations to this
                  Space
                </Text>
              </label>
            </Box>
          </Box>

          {canAdmin && (
            <Box alignSelf="flex-start" mt={2}>
              <Button
                variant="primary"
                disabled={saving}
                onClick={() => void onSaveGitVault(propSetDocsStorage ? undefined : { docsStorage: activeDocsStorage })}
              >
                {saving ? "Saving..." : "Save Git Vault Settings"}
              </Button>
            </Box>
          )}
        </StyledBox>
      </Box>

      {/* Import External Git Repository */}
      <Box>
        <Heading
          as="h3"
          style={{
            fontSize: "18px",
            marginBottom: "8px",
          }}
        >
          Import External Git Repository
        </Heading>
        <Text color="var(--color-fg-muted)" style={{ fontSize: "13px", display: "block", marginBottom: "14px" }}>
          Mirror an existing external Git repository into this Space&apos;s primary code vault.
        </Text>

        <StyledBox p={4} display="flex" flexDirection="column" gap={3}>
          <Flash variant="warning">
            <strong>Primary Repo Replacement:</strong> Importing replaces this Space&apos;s primary{" "}
            <code>git_repo_path</code> with the cloned repository while preserving your sidecar{" "}
            <code>{space.slug}.space.git</code> Living Docs &amp; RLVR tasks.
          </Flash>

          {(activeUpstreamUrl || activeLastSyncedAt) && (
            <Box
              p={2}
              borderRadius={2}
              style={{
                background: "var(--color-canvas-subtle)",
                border: "1px solid var(--color-border-default)",
                display: "flex",
                flexDirection: "column",
                gap: "4px",
                fontSize: "12.5px",
              }}
            >
              {activeUpstreamUrl && (
                <Text style={{ fontSize: "12.5px" }}>
                  <strong>Configured Upstream:</strong> <code>{activeUpstreamUrl}</code>
                </Text>
              )}
              {activeLastSyncedAt && (
                <Text color="var(--color-fg-muted)" style={{ fontSize: "12px" }}>
                  Last synced: {activeLastSyncedAt}
                </Text>
              )}
            </Box>
          )}

          {localImportFeedback && <Flash variant={localImportFeedback.variant}>{localImportFeedback.message}</Flash>}

          <FormRow>
            <FieldLabel>Source Git Repository URL</FieldLabel>
            <FieldDescription>
              HTTPS or SSH clone URL of the upstream repository to import into this Space.
            </FieldDescription>
            <TextInput
              id="import-repo-source-url"
              aria-label="Source Git Repository URL"
              value={activeImportUrl}
              onChange={(e) => handleChangeImportUrl(e.target.value)}
              placeholder="https://github.com/org/engineering-models.git"
              block
              disabled={!canAdmin || isImporting || isSyncingUpstream}
            />
          </FormRow>

          <FormRow>
            <FieldLabel>Target Default Branch (Optional)</FieldLabel>
            <FieldDescription>
              Leave blank to preserve the upstream repository&apos;s HEAD branch, or specify a branch name.
            </FieldDescription>
            <TextInput
              id="import-repo-target-branch"
              aria-label="Target Default Branch (Optional)"
              value={activeImportBranch}
              onChange={(e) => handleChangeImportBranch(e.target.value)}
              placeholder="main"
              block
              disabled={!canAdmin || isImporting || isSyncingUpstream}
            />
          </FormRow>

          {canAdmin && (
            <Box display="flex" alignItems="center" gap={2} flexWrap="wrap" mt={1}>
              <Button
                variant="primary"
                disabled={isImporting || isSyncingUpstream || !activeImportUrl.trim()}
                onClick={() => void handleImportClick()}
              >
                {isImporting ? "Importing Repository..." : "Import Repository"}
              </Button>
              <Button
                disabled={isImporting || isSyncingUpstream || (!activeUpstreamUrl.trim() && !activeImportUrl.trim())}
                onClick={() => void handleSyncUpstreamClick()}
              >
                <SyncIcon /> {isSyncingUpstream ? "Syncing Upstream..." : "Sync Upstream"}
              </Button>
            </Box>
          )}
        </StyledBox>
      </Box>
    </Box>
  );
};
