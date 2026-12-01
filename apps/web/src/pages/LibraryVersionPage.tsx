// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { PackageIcon, TagIcon } from "@primer/octicons-react";
import { Flash, Heading, Label, Text } from "@primer/react";
import React, { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import styled, { css, keyframes } from "styled-components";
import type { Library } from "../api";
import { getLibraryVersions } from "../api";
import Breadcrumbs from "../components/Breadcrumbs";
import { CiteButton } from "../components/citations/CiteButton";
import { buildCitationFromPackage } from "../util/citations";
import { usePageTitle } from "../util/title";
import { resolvePackageParams } from "../util/url";

/* ─── styled helpers ─── */

const fadeIn = keyframes`
  from { opacity: 0; transform: translateY(8px); }
  to   { opacity: 1; transform: translateY(0); }
`;

const PageWrap = styled.div`
  background-color: transparent;
  color: var(--color-text-primary);
  min-height: 100%;
  display: flex;
  flex-direction: column;
  transition:
    background-color 0.3s ease,
    color 0.3s ease;
`;

const HeaderBar = styled.div`
  max-width: 1280px;
  width: 100%;
  margin: 0 auto;
  padding: 32px 40px 40px;
  box-sizing: border-box;
  border-bottom: 1px solid var(--color-border);

  @media (max-width: 768px) {
    padding: 20px;
  }
`;

const ContentArea = styled.div`
  max-width: 1280px;
  width: 100%;
  margin: 0 auto;
  padding: 32px 40px 60px;
  box-sizing: border-box;
  animation: ${fadeIn} 0.4s ease;

  @media (max-width: 768px) {
    padding: 20px;
  }
`;

const glassCard = css`
  background: var(--color-glass-bg);
  backdrop-filter: blur(12px);
  border: 1px solid var(--color-glass-border);
  border-radius: 8px;
`;

const SectionTitle = styled(Heading)`
  font-size: 12px !important;
  text-transform: uppercase;
  letter-spacing: 1px;
  color: var(--color-text-muted) !important;
  margin-bottom: 12px !important;
  font-weight: 600 !important;
`;

const VersionCard = styled(Link)`
  ${glassCard}
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  margin-bottom: 8px;
  text-decoration: none;
  transition: all 0.2s ease;

  &,
  &:hover,
  &:visited,
  &:active,
  & * {
    text-decoration: none;
  }

  &:hover {
    border-color: var(--color-accent-blue-border);
    background: var(--color-glass-bg-hover);
  }
`;

const VersionName = styled.span`
  font-size: 16px;
  font-weight: 600;
  color: var(--color-link);
  display: inline-flex;
  align-items: center;
  gap: 8px;
`;

/* ─── main page ─── */

const LibraryVersionPage: React.FC = () => {
  const rawParams = useParams<{
    scope?: string | undefined;
    name?: string | undefined;
    first?: string | undefined;
    second?: string | undefined;
  }>();
  const { name } = resolvePackageParams(rawParams);
  usePageTitle(name ? `${name} — Versions` : "Versions");
  const [library, setLibrary] = useState<Library | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const fetchVersions = async () => {
      if (!name) {
        setLoading(false);
        setError("Library not found");
        return;
      }
      try {
        setLoading(true);
        const data = await getLibraryVersions(name);
        setLibrary(data);
      } catch (err) {
        setError("Failed to load versions");
        console.error(err);
      } finally {
        setLoading(false);
      }
    };

    fetchVersions();
  }, [name]);

  if (loading) {
    return (
      <PageWrap>
        <HeaderBar>
          <Box mb={3}>
            <Breadcrumbs items={[{ label: "Libraries", href: "/packages" }, { label: name || "" }]} />
          </Box>
          <Box display="flex" alignItems="center" gap="16px">
            <PackageIcon size={48} fill="var(--color-accent-purple)" style={{ flexShrink: 0 }} />
            <Box>
              <Box display="flex" alignItems="center" gap="8px">
                <Heading
                  as="h1"
                  style={{ color: "var(--color-text-heading)", fontWeight: 700, fontSize: 28, margin: 0 }}
                >
                  {name}
                </Heading>
                <div className="skeleton" style={{ width: 80, height: 22, borderRadius: 12 }} />
              </Box>
              <Text as="p" style={{ color: "var(--color-text-muted)", fontSize: 15, margin: "4px 0 0" }}>
                Select a version to view documentation and details.
              </Text>
            </Box>
          </Box>
        </HeaderBar>
        <ContentArea>
          <SectionTitle as="h3">All Versions</SectionTitle>
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className="skeleton"
              style={{
                height: 54,
                borderRadius: 8,
                marginBottom: 8,
              }}
            />
          ))}
        </ContentArea>
      </PageWrap>
    );
  }

  if (error || !library) {
    return (
      <PageWrap>
        <Box p={8}>
          <Flash variant="danger">{error || "Library not found"}</Flash>
        </Box>
      </PageWrap>
    );
  }

  return (
    <PageWrap>
      {/* ── Header ── */}
      <HeaderBar>
        <Box mb={3}>
          <Breadcrumbs items={[{ label: "Libraries", href: "/packages" }, { label: name || "" }]} />
        </Box>
        <Box display="flex" alignItems="center" gap="16px">
          <PackageIcon size={48} fill="var(--color-accent-purple)" style={{ flexShrink: 0 }} />
          <Box>
            <Box display="flex" alignItems="center" gap="8px">
              <Heading as="h1" style={{ color: "var(--color-text-heading)", fontWeight: 700, fontSize: 28, margin: 0 }}>
                {name}
              </Heading>
              <Label
                variant="secondary"
                style={{
                  fontSize: 13,
                  padding: "2px 10px",
                  background: "var(--color-badge-bg)",
                  color: "var(--color-text-muted)",
                  border: "1px solid var(--color-border-strong)",
                }}
              >
                {library.versions.length} version{library.versions.length !== 1 ? "s" : ""}
              </Label>
              <CiteButton
                target={buildCitationFromPackage({
                  name: name || "",
                  version: library.versions[0] || "1.0.0",
                })}
                label="Cite Package"
                variant="button"
                testId="library-versions-cite-btn"
              />
            </Box>
            <Text as="p" style={{ color: "var(--color-text-muted)", fontSize: 15, margin: "4px 0 0" }}>
              Select a version to view documentation and details.
            </Text>
          </Box>
        </Box>
      </HeaderBar>

      {/* ── Body ── */}
      <ContentArea>
        <SectionTitle as="h3">All Versions</SectionTitle>
        {library.versions.map((version, index) => (
          <VersionCard key={version} to={`/packages/${name}/${version}`}>
            <VersionName>
              <TagIcon size={16} />
              {version}
            </VersionName>
            <Box display="flex" alignItems="center" gap="12px">
              {index === 0 && (
                <Label
                  variant="accent"
                  style={{
                    fontSize: 11,
                    padding: "2px 8px",
                    background: "var(--color-accent-blue-bg)",
                    color: "var(--color-accent-blue)",
                    border: "1px solid var(--color-accent-blue-border)",
                  }}
                >
                  latest
                </Label>
              )}
              <Text style={{ fontSize: 13, color: "var(--color-text-muted)", fontWeight: 500 }}>View Package →</Text>
            </Box>
          </VersionCard>
        ))}
      </ContentArea>
    </PageWrap>
  );
};

export default LibraryVersionPage;
