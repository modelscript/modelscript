// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import {
  BeakerIcon,
  BookIcon,
  FileCodeIcon,
  PulseIcon,
  SidebarExpandIcon,
  SlidersIcon,
  WorkflowIcon,
} from "@primer/octicons-react";
import { Button, Heading, Label, UnderlineNav } from "@primer/react";
import React from "react";
import styledImport from "styled-components";
import { getIconUrl, type ClassSummary } from "../../../api";
import Breadcrumbs from "../../../components/Breadcrumbs";
import { getClassKindFallbackIcon } from "../../../components/ClassTree";
import { formatClassKindLabel } from "../../../components/classTreeUtils";
import InvertedSvg from "../../../components/InvertedSvg";
import { useFeatureFlag } from "../../../FeatureFlagContext";
import { HeaderBar, TabBar } from "../styles";
import type { ClassDetail, ClassTabId, JobStatus } from "../types";

const styled: typeof styledImport =
  (styledImport as unknown as { default?: typeof styledImport }).default ?? styledImport;

const HeroRow = styled.div`
  display: flex;
  align-items: flex-start;
  gap: 20px;
  width: 100%;

  @media (max-width: 640px) {
    flex-direction: column;
    gap: 14px;
  }
`;

const HeroLeft = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
`;

const FqnText = styled.div`
  font-size: 12px;
  line-height: 1.35;
  color: var(--color-text-muted);
  font-family: var(--font-mono, monospace);
  word-break: break-all;
  margin-bottom: 4px;
  letter-spacing: -0.1px;
`;

const TitleRow = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 6px;
`;

const FilePathBadge = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  color: var(--color-text-muted);
  background: var(--ms-surface-hover, var(--color-canvas-subtle, rgba(255, 255, 255, 0.04)));
  border: 1px solid var(--ms-border, var(--color-border));
  border-radius: 6px;
  cursor: pointer;
  transition: all 0.15s ease;
  line-height: 1.4;
  width: fit-content;
  margin-bottom: 8px;

  &:hover {
    color: var(--ms-brand, var(--color-accent-cyan, #06b6d4));
    border-color: var(--ms-brand, var(--color-accent-cyan, #06b6d4));
    background: var(--ms-brand-soft, rgba(6, 182, 212, 0.08));
    transform: translateY(-1px);
  }

  &:active {
    transform: translateY(0);
  }

  &:focus-visible {
    outline: 2px solid var(--color-accent-cyan, #06b6d4);
    outline-offset: 1px;
  }
`;

const DescriptionText = styled.p`
  color: var(--color-text-muted);
  font-size: 14px;
  line-height: 1.55;
  margin: 0;
  max-width: 900px;
`;

const HeroIconCard = styled.div`
  width: 52px;
  height: 52px;
  border-radius: 12px;
  background: var(--ms-surface-hover, var(--color-canvas-subtle));
  border: 1px solid var(--ms-border, var(--color-border));
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.06);
  transition:
    transform 0.2s cubic-bezier(0.16, 1, 0.3, 1),
    border-color 0.2s ease;
  padding: 6px;
  box-sizing: border-box;

  &:hover {
    border-color: var(--ms-brand);
    transform: translateY(-1px);
  }

  img,
  svg {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }

  @media (max-width: 640px) {
    width: 44px;
    height: 44px;
    border-radius: 10px;
    padding: 5px;
  }
`;

export interface ClassDetailHeaderProps {
  libraryName: string;
  version: string;
  className: string;
  cls: ClassDetail;
  jobStatus: JobStatus | null;
  activeTab: ClassTabId;
  setActiveTab: (tab: ClassTabId) => void;
  equationsCount: number;
  isSimulatable?: boolean | undefined;
  isOptimizable?: boolean | undefined;
  studiesCount?: number | undefined;
  hasCae?: boolean | undefined;
  treeCollapsed?: boolean | undefined;
  onToggleTreeCollapse?: (() => void) | undefined;
  onOpenLogs?: (() => void) | undefined;
  allClasses?: ClassSummary[] | undefined;
}

export const ClassDetailHeader: React.FC<ClassDetailHeaderProps> = ({
  libraryName,
  version,
  className,
  cls,
  jobStatus,
  activeTab,
  setActiveTab,
  equationsCount,
  isSimulatable = false,
  isOptimizable = false,
  studiesCount = 0,
  hasCae,
  treeCollapsed,
  onToggleTreeCollapse,
  onOpenLogs,
  allClasses: _allClasses = [],
}) => {
  const flagCae = useFeatureFlag("cae_cloud_solver");
  const hasModelicaSim = useFeatureFlag("modelica_simulation");
  const showStudies = hasCae ?? flagCae;

  const rootPkgName = libraryName.includes("/") ? libraryName.split("/")[1]! : libraryName;
  const segments = className.split(".");
  const hasRootPrefix = segments[0] === rootPkgName;
  const classSegments = hasRootPrefix ? segments.slice(1) : segments;
  const prefix = hasRootPrefix ? `${rootPkgName}.` : "";

  const fallbackIcon = (
    <Box
      display="flex"
      flexDirection="column"
      alignItems="center"
      justifyContent="center"
      style={{ color: "var(--color-text-muted)" }}
    >
      {getClassKindFallbackIcon(cls.classKind, 24)}
    </Box>
  );

  return (
    <>
      <HeaderBar>
        <Box mb={3} display="flex" alignItems="center" flexWrap="wrap" gap="8px">
          {treeCollapsed && onToggleTreeCollapse && (
            <Button
              size="small"
              variant="default"
              leadingVisual={SidebarExpandIcon}
              onClick={onToggleTreeCollapse}
              aria-label="Browse symbols"
              title="Expand symbol explorer"
            >
              Browse Symbols
            </Button>
          )}
          <Breadcrumbs
            items={[
              { label: "Packages", href: "/packages" },
              { label: libraryName, href: `/packages/${libraryName}` },
              { label: `v${version}`, href: `/packages/${libraryName}/${version}` },
              ...classSegments.map((segment, i, parts) => {
                const fullName = prefix + parts.slice(0, i + 1).join(".");
                const isLast = i === parts.length - 1;
                return {
                  label: segment,
                  href: isLast ? undefined : `/packages/${libraryName}/${version}/classes/${fullName}`,
                };
              }),
            ]}
          />
        </Box>

        <HeroRow>
          <HeroIconCard title={`${className} (${cls.classKind})`}>
            <InvertedSvg
              src={getIconUrl(libraryName, version, className)}
              alt={`${className} icon`}
              width={36}
              height={36}
              fallback={fallbackIcon}
            />
          </HeroIconCard>

          <HeroLeft>
            <FqnText>{className}</FqnText>

            <TitleRow>
              <Heading
                as="h1"
                style={{
                  color: "var(--color-text-heading)",
                  fontWeight: 700,
                  fontSize: 22,
                  lineHeight: 1.25,
                  margin: 0,
                }}
              >
                {className.includes(".") ? className.split(".").pop() : className}
              </Heading>
              <Label variant="accent">{formatClassKindLabel(cls.classKind)}</Label>
              {jobStatus && jobStatus !== "completed" && (
                <Label
                  variant={jobStatus === "failed" ? "danger" : "attention"}
                  style={{ cursor: onOpenLogs ? "pointer" : "default" }}
                  onClick={onOpenLogs}
                  title={onOpenLogs ? "Click to view logs" : undefined}
                >
                  {jobStatus === "failed" ? "Ingestion Failed" : jobStatus === "processing" ? "Processing…" : "Pending"}
                </Label>
              )}
            </TitleRow>

            {cls.sourceFile && (
              <FilePathBadge
                type="button"
                onClick={() => setActiveTab("source")}
                title="View in Source tab"
                aria-label={`Open source file ${cls.sourceFile}`}
              >
                <FileCodeIcon size={12} style={{ opacity: 0.85 }} />
                <span>{cls.sourceFile}</span>
              </FilePathBadge>
            )}

            {cls.description && <DescriptionText>{cls.description}</DescriptionText>}
          </HeroLeft>
        </HeroRow>
      </HeaderBar>

      {/* ── Javadoc Navigation Tabs ── */}
      <TabBar>
        <UnderlineNav aria-label="Class Documentation Sections" variant="flush">
          <UnderlineNav.Item
            href="#overview"
            aria-current={activeTab === "overview" ? "page" : undefined}
            leadingVisual={<BookIcon size={16} />}
            onSelect={(e) => {
              e.preventDefault();
              setActiveTab("overview");
            }}
          >
            Overview
          </UnderlineNav.Item>
          <UnderlineNav.Item
            href="#parameters"
            aria-current={activeTab === "parameters" ? "page" : undefined}
            leadingVisual={<SlidersIcon size={16} />}
            counter={cls.components.length + (cls.extends?.length || 0)}
            onSelect={(e) => {
              e.preventDefault();
              setActiveTab("parameters");
            }}
          >
            Parameters &amp; Ports
          </UnderlineNav.Item>
          {(equationsCount > 0 || (!cls.classKind.startsWith("sysml") && !cls.classKind.startsWith("cad"))) && (
            <UnderlineNav.Item
              href="#equations"
              aria-current={activeTab === "equations" ? "page" : undefined}
              leadingVisual={<WorkflowIcon size={16} />}
              counter={equationsCount}
              onSelect={(e) => {
                e.preventDefault();
                setActiveTab("equations");
              }}
            >
              Equations
            </UnderlineNav.Item>
          )}
          {isSimulatable && hasModelicaSim && (
            <UnderlineNav.Item
              href="#simulation"
              aria-current={activeTab === "simulation" ? "page" : undefined}
              leadingVisual={<PulseIcon size={16} />}
              counter="WASM"
              onSelect={(e) => {
                e.preventDefault();
                setActiveTab("simulation");
              }}
            >
              Simulation
            </UnderlineNav.Item>
          )}
          {isOptimizable && (
            <UnderlineNav.Item
              href="#optimization"
              aria-current={activeTab === "optimization" ? "page" : undefined}
              leadingVisual={<PulseIcon size={16} />}
              counter="Solve"
              onSelect={(e) => {
                e.preventDefault();
                setActiveTab("optimization");
              }}
            >
              Optimization
            </UnderlineNav.Item>
          )}
          {showStudies && (
            <UnderlineNav.Item
              href="#studies"
              aria-current={activeTab === "studies" ? "page" : undefined}
              leadingVisual={<BeakerIcon size={16} />}
              counter={studiesCount > 0 ? studiesCount : undefined}
              onSelect={(e) => {
                e.preventDefault();
                setActiveTab("studies");
              }}
            >
              Studies &amp; Jobs
            </UnderlineNav.Item>
          )}
          {cls.sourceCode && (
            <UnderlineNav.Item
              href="#source"
              aria-current={activeTab === "source" ? "page" : undefined}
              leadingVisual={<FileCodeIcon size={16} />}
              onSelect={(e) => {
                e.preventDefault();
                setActiveTab("source");
              }}
            >
              Source
            </UnderlineNav.Item>
          )}
        </UnderlineNav>
      </TabBar>
    </>
  );
};
