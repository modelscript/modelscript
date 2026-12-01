// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { GitBranchIcon, MarkGithubIcon, PackageIcon, RepoIcon, SearchIcon } from "@primer/octicons-react";
import { Dialog, Text, TextInput } from "@primer/react";
import React, { useEffect, useMemo, useState } from "react";
import styled from "styled-components";
import { createArtifactView, getLibraries, getRepos, type LibraryListItem, type SocialRepoRecord } from "../api";
import { useFeatureFlag } from "../FeatureFlagContext";

const TabContainer = styled.div`
  display: flex;
  gap: 8px;
  padding: 4px 24px 12px 24px;
  border-bottom: 1px solid var(--color-border);
`;

const TabButton = styled.button<{ $active: boolean }>`
  background: ${(props) => (props.$active ? "var(--gradient-cta)" : "rgba(255, 255, 255, 0.05)")};
  color: ${(props) => (props.$active ? "#ffffff" : "var(--color-text-primary, #c9d1d9)")};
  border: 1px solid ${(props) => (props.$active ? "transparent" : "var(--color-border-glass)")};
  border-radius: 9999px;
  padding: 6px 14px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  display: flex;
  align-items: center;
  gap: 6px;
  transition: all 0.15s ease;

  &:hover {
    background: ${(props) => (props.$active ? "var(--gradient-cta)" : "rgba(255, 255, 255, 0.1)")};
  }
`;

const ItemList = styled.div`
  flex: 1;
  overflow-y: auto;
  padding: 12px 24px;
  display: flex;
  flex-direction: column;
  gap: 8px;
`;

const ItemCard = styled.div`
  background: rgba(255, 255, 255, 0.02);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 12px 16px;
  cursor: pointer;
  transition: all 0.15s ease;
  display: flex;
  flex-direction: column;
  gap: 6px;

  &:hover {
    background: rgba(6, 182, 212, 0.06);
    border-color: rgba(6, 182, 212, 0.35);
    transform: translateY(-1px);
  }
`;

interface PickerLibraryItem extends LibraryListItem {
  version?: string | undefined;
  dialect?: string | undefined;
}

interface PackageRepoPickerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (result: {
    id: number | string;
    artifactId: number | string;
    title: string;
    type: "package" | "repository";
  }) => void;
}

export const PackageRepoPickerModal: React.FC<PackageRepoPickerModalProps> = ({ isOpen, onClose, onSelect }) => {
  const hasRepos = useFeatureFlag("git_repositories");
  const [activeTab, setActiveTab] = useState<"packages" | "repositories">("packages");
  const effectiveTab = hasRepos ? activeTab : "packages";
  const [searchQuery, setSearchQuery] = useState("");
  const [packages, setPackages] = useState<PickerLibraryItem[]>([]);
  const [repos, setRepos] = useState<SocialRepoRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [attaching, setAttaching] = useState(false);

  useEffect(() => {
    if (!isOpen) return;

    let mounted = true;
    setLoading(true);

    if (effectiveTab === "packages") {
      getLibraries(searchQuery)
        .then((pkgs) => {
          if (mounted) setPackages(pkgs || []);
        })
        .catch(console.error)
        .finally(() => {
          if (mounted) setLoading(false);
        });
    } else {
      getRepos()
        .then((data) => {
          if (mounted) setRepos(data.repos || []);
        })
        .catch(console.error)
        .finally(() => {
          if (mounted) setLoading(false);
        });
    }

    return () => {
      mounted = false;
    };
  }, [isOpen, effectiveTab, searchQuery]);

  const filteredRepos = useMemo(() => {
    if (!searchQuery) return repos;
    const q = searchQuery.toLowerCase();
    return repos.filter(
      (r) =>
        r.project?.toLowerCase().includes(q) ||
        r.namespace?.toLowerCase().includes(q) ||
        r.description?.toLowerCase().includes(q),
    );
  }, [repos, searchQuery]);

  if (!isOpen) return null;

  const handleSelectPackage = async (pkg: PickerLibraryItem) => {
    setAttaching(true);
    try {
      const pkgVersion = pkg.version || pkg.versions?.[0] || "latest";
      const data = await createArtifactView({
        artifact_type: "package",
        source_type: "registry",
        title: `${pkg.name}@${pkgVersion}`,
        view_config: JSON.stringify({
          name: pkg.name,
          version: pkgVersion,
          description: pkg.description,
          license: pkg.license,
          dialect: pkg.dialect || "modelica",
        }),
      });
      onSelect({
        id: data.id,
        artifactId: data.id,
        title: pkg.name,
        type: "package",
      });
      onClose();
    } catch (err) {
      console.error("Failed to attach package artifact:", err);
    } finally {
      setAttaching(false);
    }
  };

  const handleSelectRepo = async (repo: SocialRepoRecord) => {
    setAttaching(true);
    try {
      const fullName = `${repo.namespace}/${repo.project}`;
      const data = await createArtifactView({
        artifact_type: "repository",
        source_type: "git",
        title: fullName,
        view_config: JSON.stringify({
          namespace: repo.namespace,
          project: repo.project,
          provider: repo.provider || "github",
          description: repo.description,
          defaultBranch: repo.default_branch || "main",
        }),
      });
      onSelect({
        id: data.id,
        artifactId: data.id,
        title: fullName,
        type: "repository",
      });
      onClose();
    } catch (err) {
      console.error("Failed to attach repository artifact:", err);
    } finally {
      setAttaching(false);
    }
  };

  if (!isOpen) return null;

  return (
    <Dialog
      title={
        <Box display="flex" alignItems="center" gap={2}>
          {activeTab === "packages" ? (
            <span style={{ color: "var(--color-accent-purple, #a855f7)", display: "inline-flex" }}>
              <PackageIcon size={20} />
            </span>
          ) : (
            <span style={{ color: "var(--ms-accent, #06b6d4)", display: "inline-flex" }}>
              <RepoIcon size={20} />
            </span>
          )}
          <Text style={{ fontWeight: 700, fontSize: "16px", color: "var(--color-fg-default)" }}>
            Attach Engineering Resource
          </Text>
        </Box>
      }
      width="large"
      onClose={onClose}
    >
      <Box display="flex" flexDirection="column" maxHeight="75vh" overflow="hidden">
        <Box mb={3}>
          <TextInput
            block
            leadingVisual={SearchIcon}
            placeholder={
              effectiveTab === "packages" ? "Search packages (e.g. Modelica, Buildings)..." : "Search repositories..."
            }
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            autoFocus
          />
        </Box>

        {hasRepos && (
          <TabContainer>
            <TabButton $active={effectiveTab === "packages"} onClick={() => setActiveTab("packages")}>
              <PackageIcon size={14} /> Packages
            </TabButton>
            <TabButton $active={effectiveTab === "repositories"} onClick={() => setActiveTab("repositories")}>
              <RepoIcon size={14} /> Repositories
            </TabButton>
          </TabContainer>
        )}

        <ItemList>
          {loading ? (
            <Box display="flex" justifyContent="center" alignItems="center" p={6}>
              <Spinner size="medium" />
            </Box>
          ) : effectiveTab === "packages" ? (
            packages.length === 0 ? (
              <Box textAlign="center" p={6} color="var(--color-text-muted)">
                No packages found.
              </Box>
            ) : (
              packages.map((pkg) => {
                const pkgVersion = pkg.version || pkg.versions?.[0] || "latest";
                return (
                  <ItemCard key={`${pkg.name}-${pkgVersion}`} onClick={() => !attaching && handleSelectPackage(pkg)}>
                    <Box display="flex" justifyContent="space-between" alignItems="center">
                      <Box display="flex" alignItems="center" gap={2}>
                        <span style={{ fontWeight: 700, fontSize: "14px", color: "var(--color-fg-default)" }}>
                          {pkg.name}
                        </span>
                        <span
                          style={{
                            fontSize: "11px",
                            fontFamily: "var(--font-mono)",
                            padding: "1px 6px",
                            borderRadius: "4px",
                            background: "rgba(255, 255, 255, 0.08)",
                            color: "var(--color-text-muted)",
                          }}
                        >
                          v{pkgVersion}
                        </span>
                      </Box>
                      <span
                        style={{
                          fontSize: "10px",
                          fontFamily: "var(--font-mono)",
                          color: "var(--color-accent-cyan)",
                          fontWeight: 600,
                        }}
                      >
                        ⚡ {(pkg.dialect || "modelica").toUpperCase()}
                      </span>
                    </Box>
                    {pkg.description && (
                      <Text style={{ fontSize: "12px", color: "var(--color-fg-muted)" }}>{pkg.description}</Text>
                    )}
                  </ItemCard>
                );
              })
            )
          ) : filteredRepos.length === 0 ? (
            <Box textAlign="center" p={6} color="var(--color-text-muted)">
              No repositories found.
            </Box>
          ) : (
            filteredRepos.map((repo) => (
              <ItemCard
                key={repo.id || `${repo.namespace}/${repo.project}`}
                onClick={() => !attaching && handleSelectRepo(repo)}
              >
                <Box display="flex" justifyContent="space-between" alignItems="center">
                  <Box display="flex" alignItems="center" gap={2}>
                    <span style={{ fontWeight: 700, fontSize: "14px", color: "var(--color-fg-default)" }}>
                      {repo.namespace}/{repo.project}
                    </span>
                    <span
                      style={{
                        fontSize: "11px",
                        fontFamily: "var(--font-mono)",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "3px",
                        color: "var(--color-text-muted)",
                      }}
                    >
                      <GitBranchIcon size={11} /> {repo.default_branch || "main"}
                    </span>
                  </Box>
                  <span
                    style={{
                      fontSize: "11px",
                      color: "var(--color-accent-purple)",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                  >
                    {repo.provider === "github" ? <MarkGithubIcon size={12} /> : null}
                    {repo.provider || "git"}
                  </span>
                </Box>
                {repo.description && (
                  <Text style={{ fontSize: "12px", color: "var(--color-fg-muted)" }}>{repo.description}</Text>
                )}
              </ItemCard>
            ))
          )}
        </ItemList>
      </Box>
    </Dialog>
  );
};

export default PackageRepoPickerModal;
