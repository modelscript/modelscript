// SPDX-License-Identifier: AGPL-3.0-or-later

import { FileCodeIcon, GlobeIcon } from "@primer/octicons-react";
import { Button, Dialog, Flash } from "@primer/react";
import React, { useState } from "react";
import { createRepo } from "../../../api/social";
import { saveRepositoryFile } from "../../../api/vcs";
import { useAuth } from "../../../AuthContext";
import { useCapabilities } from "../../../CapabilitiesContext";
import { useInstanceBranding } from "../../../InstanceBrandingContext";

export interface CreateNetworkRepoModalProps {
  isOpen: boolean;
  onClose: () => void;
  currentTitle: string;
  currentCode: string;
  currentLangExt: string;
  onSuccess: (repoFullName: string) => void;
}

export const CreateNetworkRepoModal: React.FC<CreateNetworkRepoModalProps> = ({
  isOpen,
  onClose,
  currentTitle,
  currentCode,
  currentLangExt,
  onSuccess,
}) => {
  const { user } = useAuth();
  const { edition } = useCapabilities();
  const branding = useInstanceBranding();
  const brandName = branding.instanceName || "ModelScript Network";
  const defaultSlug =
    currentTitle
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "my-simulation-model";

  const [repoName, setRepoName] = useState(defaultSlug);
  const [description, setDescription] = useState(`Simulation model for ${currentTitle} built with ModelScript.`);
  const [branch, setBranch] = useState("main");
  const [commitCurrentModel, setCommitCurrentModel] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user?.username) {
      setError("You must be logged in to create a repository.");
      return;
    }

    const cleanSlug = repoName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, "-");
    if (!cleanSlug) {
      setError("Please enter a valid repository name.");
      return;
    }

    const repoFullName = `${user.username}/${cleanSlug}`;
    setIsSubmitting(true);
    setError(null);

    try {
      await createRepo({
        provider: "local",
        repo_full_name: repoFullName,
        external_repo_id: repoFullName,
        default_branch: branch.trim() || "main",
        description: description.trim() || undefined,
        is_private: 0,
      });

      if (commitCurrentModel) {
        const fileName = `${cleanSlug}${currentLangExt.startsWith(".") ? currentLangExt : `.${currentLangExt}`}`;
        try {
          await saveRepositoryFile(
            repoFullName,
            fileName,
            currentCode,
            `Initial model commit for ${currentTitle} via ModelScript`,
            branch.trim() || "main",
            "local",
            user.username,
          );
        } catch (commitErr) {
          console.warn("Could not commit initial model file to repo:", commitErr);
        }
      }

      onSuccess(repoFullName);
      onClose();
    } catch (err: unknown) {
      console.error("Failed to create repository:", err);
      const errObj = err as { response?: { data?: { error?: string } }; message?: string } | undefined;
      const msg = errObj?.response?.data?.error || errObj?.message || "Failed to create repository.";
      setError(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <Dialog
      title="Create ModelScript Repository"
      subtitle="Publish your model to a version-controlled repository on ModelScript"
      width="medium"
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
        {error && <Flash variant="danger">{error}</Flash>}

        {/* Repo Name */}
        <div>
          <label
            htmlFor="repo-name"
            style={{ display: "block", fontSize: "13px", fontWeight: 600, marginBottom: "6px" }}
          >
            Repository Name
          </label>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              background: "var(--ms-bg-surface, var(--color-canvas-subtle))",
              border: "1px solid var(--ms-border-default, var(--color-border-default))",
              borderRadius: "6px",
              overflow: "hidden",
            }}
          >
            <span
              style={{
                padding: "6px 10px",
                fontSize: "13px",
                color: "var(--color-fg-muted, #8b949e)",
                borderRight: "1px solid var(--ms-border-default, var(--color-border-default))",
                backgroundColor: "rgba(255, 255, 255, 0.02)",
              }}
            >
              {user?.username || "user"} /
            </span>
            <input
              id="repo-name"
              type="text"
              value={repoName}
              onChange={(e) => setRepoName(e.target.value)}
              placeholder="my-engineering-model"
              required
              style={{
                flex: 1,
                padding: "6px 10px",
                background: "transparent",
                border: "none",
                outline: "none",
                color: "inherit",
                fontSize: "13px",
              }}
            />
          </div>
        </div>

        {/* Description */}
        <div>
          <label
            htmlFor="repo-desc"
            style={{ display: "block", fontSize: "13px", fontWeight: 600, marginBottom: "6px" }}
          >
            Description <span style={{ fontWeight: 400, color: "var(--color-fg-muted, #8b949e)" }}>(optional)</span>
          </label>
          <input
            id="repo-desc"
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Brief summary of your model's domain and parameters"
            style={{
              width: "100%",
              boxSizing: "border-box",
              padding: "6px 10px",
              background: "var(--ms-bg-surface, var(--color-canvas-subtle))",
              border: "1px solid var(--ms-border-default, var(--color-border-default))",
              borderRadius: "6px",
              outline: "none",
              color: "inherit",
              fontSize: "13px",
            }}
          />
        </div>

        {/* Branch */}
        <div>
          <label
            htmlFor="repo-branch"
            style={{ display: "block", fontSize: "13px", fontWeight: 600, marginBottom: "6px" }}
          >
            Default Branch
          </label>
          <input
            id="repo-branch"
            type="text"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            style={{
              width: "140px",
              padding: "6px 10px",
              background: "var(--ms-bg-surface, var(--color-canvas-subtle))",
              border: "1px solid var(--ms-border-default, var(--color-border-default))",
              borderRadius: "6px",
              outline: "none",
              color: "inherit",
              fontSize: "13px",
            }}
          />
        </div>

        {/* Public-Only Visibility Notice */}
        <div
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: "8px",
            padding: "10px",
            borderRadius: "6px",
            border: "1px solid var(--ms-brand)",
            backgroundColor: "var(--ms-brand-soft)",
          }}
        >
          <GlobeIcon size={14} />
          <div>
            <div style={{ fontSize: "12px", fontWeight: 600 }}>
              {edition === "ee" ? "Workspace Repository" : "Public Repository"}
            </div>
            <div style={{ fontSize: "11px", color: "var(--color-fg-muted)", marginTop: 2 }}>
              {edition === "fe"
                ? `All repositories on ${brandName} are public with no expectation of privacy.`
                : edition === "ee"
                  ? `Repositories on ${brandName} are governed by your organization's workspace permissions and enterprise policies.`
                  : `Public repositories on ${brandName} are visible and may federate according to instance settings.`}
            </div>
          </div>
        </div>

        {/* Commit Checkbox */}
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: "8px",
            fontSize: "12px",
            cursor: "pointer",
            userSelect: "none",
          }}
        >
          <input
            type="checkbox"
            checked={commitCurrentModel}
            onChange={(e) => setCommitCurrentModel(e.target.checked)}
          />
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            <FileCodeIcon size={13} /> Commit current canvas model as initial file
          </span>
        </label>

        {/* Buttons */}
        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: "8px",
            marginTop: "8px",
            borderTop: "1px solid var(--ms-divider, var(--color-border-default))",
            paddingTop: "14px",
          }}
        >
          <Button type="button" variant="default" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={isSubmitting}>
            {isSubmitting ? "Creating…" : "Create Repository"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
};
