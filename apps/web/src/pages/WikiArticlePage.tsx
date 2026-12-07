// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AlertIcon,
  BeakerIcon,
  BookIcon,
  CheckCircleFillIcon,
  CodeIcon,
  CommentDiscussionIcon,
  CopyIcon,
  FileCodeIcon,
  GitBranchIcon,
  GitCommitIcon,
  HistoryIcon,
  IssueOpenedIcon,
  LawIcon,
  LinkIcon,
  PencilIcon,
  PlusIcon,
  RepoIcon,
  SearchIcon,
  ShieldCheckIcon,
  SparklesFillIcon,
  TagIcon,
  VerifiedIcon,
  XCircleFillIcon,
  XIcon,
} from "@primer/octicons-react";
import DOMPurify from "dompurify";
import katex from "katex";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import styled from "styled-components";
import { api, getCsrfHeaders } from "../api/client";
import { useToast } from "../components/ToastContext";
import { useFeatureFlag } from "../FeatureFlagContext";
import { usePageTitle } from "../util/title";

type CorpusSplit = "pretrain" | "sft" | "rlvr-train" | "rlvr-eval-heldout";
type WikiTier = "virtual" | "draft" | "compiled" | "peer_reviewed" | "gold";
type TransclusionTargetKind = "wiki" | "pkg" | "sft" | "rlvr" | "cite" | "query";
type TransclusionStatus = "ok" | "broken_anchor" | "missing_target" | "cycle_error" | "split_violation";
type ArticleTab = "article" | "qa" | "rlvr" | "talk" | "history";

interface WikiArticleRecord {
  slug: string;
  spaceId: string | null;
  spaceNamespace: string | null;
  spaceSlug: string | null;
  filePath: string;
  commitSha: string;
  title: string;
  summary: string | null;
  domain: string;
  bodyMd: string;
  split: CorpusSplit;
  tier: WikiTier;
  license: string;
  tokenCount: number;
  densityScore: number;
  contentSha256: string;
  citations: string[];
  isAiAssisted: boolean;
  updatedAt: string;
}

interface TransclusionDirective {
  raw: string;
  kind: TransclusionTargetKind;
  ref: string;
  anchor: string | null;
  pinnedVersion: string | null;
  options: Record<string, string>;
}

interface ResolvedTransclusionBlock {
  directive: TransclusionDirective;
  status: TransclusionStatus;
  sourceSpace: string | null;
  sourcePath: string | null;
  commitSha: string | null;
  blockSha256: string | null;
  resolvedSplit: CorpusSplit | null;
  resolvedLicense: string | null;
  renderedMd: string;
  deduplicated?: boolean;
  errorMessage?: string;
}

interface WikiFirewallCheckResult {
  name: string;
  passed: boolean;
  severity: "error" | "warning" | "info";
  message: string;
}

interface WikiQualityFirewallReport {
  passed: boolean;
  tokenCount: number;
  densityScore: number;
  checks: WikiFirewallCheckResult[];
  violations: string[];
}

interface WikiEditProposalResult {
  routedSpace: string | null;
  routedFilePath: string;
  branchName: string;
  ecoId: string | null;
  ecoNumber: number | null;
  firewall: WikiQualityFirewallReport;
  status: "eco_opened" | "firewall_blocked" | "staged_draft";
}

interface WikiBacklinkItem {
  slug: string;
  domain: string;
  title: string;
  tier?: WikiTier;
}

interface WikiRlvrTaskItem {
  id: string;
  title: string;
  dialect: string;
  prompt?: string;
  difficulty?: string;
  split?: string;
  gateSummary?: string;
}

interface WikiTalkNoteItem {
  id: string;
  author?: string;
  message: string;
  ecoNumber?: number | null;
  ecoId?: string | null;
  branchName?: string | null;
  status?: string;
  createdAt: string;
}

interface WikiRedlinkItem {
  slug: string;
  domain: string;
  title?: string;
  referencedByCount?: number;
  referencedFrom?: string[];
}

interface WikiDirectoryResponse {
  articles?: WikiArticleRecord[];
  domains?: Array<{ domain: string; count: number; spaceNamespace?: string | null; spaceSlug?: string | null }>;
  wantedRedlinks?: WikiRedlinkItem[];
  redlinks?: WikiRedlinkItem[];
}

interface WikiCitationMetadata {
  id?: string;
  ref?: string;
  citation?: string;
  doi?: string;
  title?: string;
  authors?: string;
  venue?: string;
  year?: string | number;
  url?: string;
  bibtex?: string;
}

interface WikiArticleDetailResponse {
  article?: WikiArticleRecord;
  resolvedMd?: string;
  resolvedTransclusions?: ResolvedTransclusionBlock[];
  transclusions?: ResolvedTransclusionBlock[];
  blocks?: ResolvedTransclusionBlock[];
  resolvedCitations?: Array<WikiCitationMetadata | string>;
  backlinks?: WikiBacklinkItem[];
  rlvrTasks?: WikiRlvrTaskItem[];
  talkNotes?: WikiTalkNoteItem[];
  ecoLinks?: Array<{ ecoId: string; ecoNumber: number | null; title?: string; status?: string; branchName?: string }>;
  qaCount?: number;
}

interface QaThreadSummary {
  id: string;
  wikiSlug: string | null;
  domain: string;
  title: string;
  bodyMd: string;
  dialect: string;
  tags: string[];
  status: "open" | "answered" | "verified" | "graduated";
  upvotes: number;
  variantCount: number;
  sourceModels: string[];
  createdAt: string;
}

interface TocHeading {
  id: string;
  level: 2 | 3;
  text: string;
}

interface MarkdownSection {
  id: string;
  heading: string | null;
  rawHeadingLine: string | null;
  content: string;
}

interface WikiReportIssueResult {
  issue?: {
    id?: string;
    issue_number?: number;
    title?: string;
  };
  space?: {
    owner_namespace?: string;
    namespace?: string;
    slug?: string;
  };
  routedSpace?: string | null;
  issueUrl?: string | null;
  url?: string | null;
}

const DOMAIN_SUGGESTIONS = [
  "all",
  "modelica",
  "thermal",
  "fluid",
  "electrical",
  "mechanics",
  "control",
  "cad",
  "power-systems",
  "biochem",
];

const TIER_LABELS: Record<WikiTier, string> = {
  virtual: "Virtual Stub",
  draft: "Draft",
  compiled: "Compiled",
  peer_reviewed: "Peer-Reviewed",
  gold: "Gold",
};

const LICENSE_OPTIONS = ["CC-BY-SA-4.0", "CC-BY-4.0", "MIT", "Apache-2.0"];

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

function extractHeadings(md: string): TocHeading[] {
  const headings: TocHeading[] = [];
  const lines = md.split("\n");
  let inFence = false;
  const seen = new Map<string, number>();

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{2,3})\s+(.+)$/.exec(line.trim());
    if (!match || !match[1] || !match[2]) continue;
    const level = match[1].length as 2 | 3;
    const text = match[2].replace(/\s+#+\s*$/, "").trim();
    const baseId = slugifyHeading(text) || "section";
    const count = seen.get(baseId) ?? 0;
    seen.set(baseId, count + 1);
    const id = count === 0 ? baseId : `${baseId}-${count}`;
    headings.push({ id, level, text });
  }
  return headings;
}

function splitMarkdownSections(md: string): MarkdownSection[] {
  const lines = md.split("\n");
  const sections: MarkdownSection[] = [];
  let currentHeading: string | null = null;
  let currentRawHeadingLine: string | null = null;
  let currentId = "overview";
  let buffer: string[] = [];
  let inFence = false;
  const seen = new Map<string, number>();

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      buffer.push(line);
      continue;
    }
    if (!inFence) {
      const h2Match = /^##\s+(.+)$/.exec(line.trim());
      if (h2Match && h2Match[1]) {
        if (buffer.length > 0 || currentHeading !== null) {
          sections.push({
            id: currentId,
            heading: currentHeading,
            rawHeadingLine: currentRawHeadingLine,
            content: buffer.join("\n").trim(),
          });
        }
        const headingText = h2Match[1].replace(/\s+#+\s*$/, "").trim();
        const baseId = slugifyHeading(headingText) || "section";
        const count = seen.get(baseId) ?? 0;
        seen.set(baseId, count + 1);
        currentId = count === 0 ? baseId : `${baseId}-${count}`;
        currentHeading = headingText;
        currentRawHeadingLine = line;
        buffer = [];
        continue;
      }
    }
    buffer.push(line);
  }

  if (buffer.length > 0 || currentHeading !== null) {
    sections.push({
      id: currentId,
      heading: currentHeading,
      rawHeadingLine: currentRawHeadingLine,
      content: buffer.join("\n").trim(),
    });
  }

  return sections;
}

function renderLatexHtml(expr: string, displayMode: boolean): string {
  try {
    const html = katex.renderToString(expr.trim(), {
      throwOnError: false,
      displayMode,
    });
    return DOMPurify.sanitize(html);
  } catch {
    return DOMPurify.sanitize(expr);
  }
}

function formatInlineMarkdown(raw: string): string {
  let escaped = raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Inline LaTeX $...$
  escaped = escaped.replace(/(?<!\\)\$([^$\n]+?)\$/g, (_m, expr: string) => {
    return renderLatexHtml(expr, false);
  });

  // Inline code `...`
  escaped = escaped.replace(/`([^`]+)`/g, (_m, code: string) => `<code>${code}</code>`);

  // Markdown links [label](url)
  escaped = escaped.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => {
    const safeHref = href.trim();
    const isSafe = /^(https?:\/\/|\/|#)/.test(safeHref);
    if (!isSafe) return label;
    const targetAttr = safeHref.startsWith("http") ? ' target="_blank" rel="noopener noreferrer"' : "";
    return `<a href="${safeHref}"${targetAttr}>${label}</a>`;
  });

  // Bold & italic
  escaped = escaped.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  escaped = escaped.replace(/\*([^*]+)\*/g, "<em>$1</em>");

  return DOMPurify.sanitize(escaped, {
    ADD_ATTR: ["target", "rel", "aria-hidden", "style", "class"],
  });
}

function getApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const maybeAxios = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
    if (maybeAxios.response?.data?.error) return maybeAxios.response.data.error;
    if (maybeAxios.response?.data?.message) return maybeAxios.response.data.message;
    if (maybeAxios.message) return maybeAxios.message;
  }
  return fallback;
}

function shortSha(sha: string | null | undefined): string {
  if (!sha) return "HEAD";
  return sha.slice(0, 7);
}

interface NormalizedCitationItem {
  key: string;
  label: string;
  href: string | null;
  subtitle: string | null;
  bibtex: string;
}

function normalizeCitations(
  article: WikiArticleRecord,
  resolvedCitations: Array<WikiCitationMetadata | string>,
): { items: NormalizedCitationItem[]; bibtexBlock: string } {
  const seen = new Set<string>();
  const items: NormalizedCitationItem[] = [];

  const pushEntry = (rawKey: string, meta?: WikiCitationMetadata) => {
    const trimmed = rawKey.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);

    const idx = items.length + 1;
    const doiValue = meta?.doi?.trim() || (trimmed.toLowerCase().startsWith("doi:") ? trimmed.slice(4).trim() : null);
    const href =
      meta?.url?.trim() ||
      (doiValue
        ? `https://doi.org/${doiValue}`
        : /^https?:\/\//i.test(trimmed)
          ? trimmed
          : trimmed.toLowerCase().startsWith("qa:")
            ? `/qa/${trimmed.slice(3).trim()}`
            : null);

    const citeKey = `ref_${
      trimmed
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 32) || idx
    }`;
    const subtitleParts = [meta?.authors, meta?.title, meta?.venue, meta?.year ? String(meta.year) : undefined]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map((v) => v.trim());

    let bibtex = meta?.bibtex?.trim() || "";
    if (!bibtex) {
      const fields: string[] = [];
      if (meta?.authors) fields.push(`  author = {${meta.authors}}`);
      if (meta?.title) fields.push(`  title = {${meta.title}}`);
      else if (trimmed.toLowerCase().startsWith("qa:")) {
        fields.push(`  title = {ModelScript Q\\&A Discussion (${trimmed})}`);
      } else {
        fields.push(`  title = {Reference for ${article.title}: ${trimmed}}`);
      }
      if (meta?.venue) fields.push(`  journal = {${meta.venue}}`);
      if (meta?.year) fields.push(`  year = {${meta.year}}`);
      if (doiValue) fields.push(`  doi = {${doiValue}}`);
      if (href) fields.push(`  url = {${href}}`);
      const entryType = doiValue ? "article" : "misc";
      bibtex = `@${entryType}{${citeKey},\n${fields.join(",\n")}\n}`;
    }

    items.push({
      key: trimmed,
      label: trimmed,
      href,
      subtitle: subtitleParts.length > 0 ? subtitleParts.join(" — ") : null,
      bibtex,
    });
  };

  for (const rc of resolvedCitations) {
    if (typeof rc === "string") {
      pushEntry(rc);
    } else if (rc && typeof rc === "object") {
      const key = rc.ref || rc.citation || rc.id || (rc.doi ? `doi:${rc.doi}` : "");
      if (key) pushEntry(key, rc);
    }
  }

  for (const cit of article.citations ?? []) {
    pushEntry(cit);
  }

  const slugCiteKey = `modelscript_wiki_${article.slug.replace(/[^a-zA-Z0-9]+/g, "_")}`;
  const articleBibtex = [
    `@misc{${slugCiteKey},`,
    `  title = {${article.title}},`,
    `  howpublished = {ModelScript Federated Engineering Encyclopedia (${article.domain})},`,
    `  note = {Slug: ${article.slug}, Commit: ${shortSha(article.commitSha)}, License: ${article.license}}`,
    `}`,
  ].join("\n");

  const bibtexBlock = items.length > 0 ? items.map((item) => item.bibtex).join("\n\n") : articleBibtex;

  return { items, bibtexBlock };
}

/* ─── Styled Components ─── */

const PageShell = styled.div`
  width: 100%;
  max-width: 1600px;
  margin: 0 auto;
  padding: 20px 24px 64px;
  color: var(--color-text-primary);
  font-family: var(--font-sans);
  box-sizing: border-box;
`;

const TopBreadcrumbBar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 18px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--color-border);
`;

const BreadcrumbTrail = styled.nav`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--color-text-secondary);

  a {
    color: var(--color-link);
    text-decoration: none;
    font-weight: 500;
  }
  a:hover {
    color: var(--color-link-hover);
    text-decoration: underline;
  }
`;

const ActionGroup = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
`;

const PrimaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--color-accent-primary);
  color: var(--color-fg-on-emphasis);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition:
    filter 0.15s ease,
    opacity 0.15s ease;

  &:hover:not(:disabled) {
    filter: brightness(1.08);
  }
  &:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
`;

const SecondaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-btn-secondary-bg);
  color: var(--color-btn-secondary-text);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    border-color 0.15s ease;

  &:hover:not(:disabled) {
    background: var(--surface-row-hover);
    border-color: var(--color-border-strong);
  }
  &:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
`;

const MirrorLink = styled.a`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-secondary);
  font-size: 12px;
  font-family: var(--font-mono);
  text-decoration: none;

  &:hover {
    color: var(--color-link);
    border-color: var(--color-accent-primary);
  }
`;

const ThreeColLayout = styled.div`
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr) 290px;
  gap: 24px;
  align-items: start;

  @media (max-width: 1120px) {
    grid-template-columns: minmax(0, 1fr) 270px;
  }
  @media (max-width: 860px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const TocRail = styled.aside`
  position: sticky;
  top: 72px;
  max-height: calc(100vh - 96px);
  overflow-y: auto;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);

  @media (max-width: 1120px) {
    display: none;
  }
`;

const RailHeading = styled.div`
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--color-text-muted);
  margin-bottom: 10px;
`;

const TocLink = styled.a<{ $level: 2 | 3; $active: boolean }>`
  display: block;
  padding: 5px 8px;
  padding-left: ${(p) => (p.$level === 3 ? "18px" : "8px")};
  border-left: 2px solid ${(p) => (p.$active ? "var(--color-accent-primary)" : "transparent")};
  color: ${(p) => (p.$active ? "var(--color-text-heading)" : "var(--color-text-secondary)")};
  font-size: ${(p) => (p.$level === 3 ? "12px" : "13px")};
  font-weight: ${(p) => (p.$active ? 600 : 400)};
  text-decoration: none;
  border-radius: 0 6px 6px 0;
  transition:
    background-color 0.12s ease,
    color 0.12s ease;

  &:hover {
    background: var(--surface-row-hover);
    color: var(--color-text-heading);
  }
`;

const CenterPane = styled.main`
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
`;

const ArticleHeaderCard = styled.header`
  padding: 20px 24px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
`;

const ArticleTitle = styled.h1`
  margin: 0 0 8px;
  font-size: 28px;
  line-height: 1.25;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--color-text-heading);
`;

const ArticleSummary = styled.p`
  margin: 0 0 12px;
  font-size: 15px;
  line-height: 1.55;
  color: var(--color-text-secondary);
`;

const BadgeRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
`;

const TierBadge = styled.span<{ $tier: WikiTier }>`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid
    ${(p) => {
      switch (p.$tier) {
        case "gold":
          return "var(--status-warning-border)";
        case "peer_reviewed":
          return "var(--status-verified-border)";
        case "compiled":
          return "var(--color-accent-blue-border)";
        case "virtual":
          return "var(--status-danger-border)";
        default:
          return "var(--color-border-default)";
      }
    }};
  background: ${(p) => {
    switch (p.$tier) {
      case "gold":
        return "var(--status-warning-bg)";
      case "peer_reviewed":
        return "var(--color-success-subtle)";
      case "compiled":
        return "var(--color-accent-subtle)";
      case "virtual":
        return "var(--status-danger-bg)";
      default:
        return "var(--color-badge-bg)";
    }
  }};
  color: ${(p) => {
    switch (p.$tier) {
      case "gold":
        return "var(--status-warning-fg)";
      case "peer_reviewed":
        return "var(--color-success-fg)";
      case "compiled":
        return "var(--color-accent-fg)";
      case "virtual":
        return "var(--status-danger-fg)";
      default:
        return "var(--color-text-secondary)";
    }
  }};
`;

const Pill = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: var(--color-badge-bg);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
`;

const VirtualBanner = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 16px 20px;
  border-radius: 12px;
  border: 1px dashed var(--status-warning-border);
  background: var(--status-warning-bg);
  color: var(--color-text-primary);
`;

const TabStrip = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  border-bottom: 1px solid var(--color-border);
  padding-bottom: 0;
`;

const TabButton = styled.button<{ $active: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 10px 14px;
  border: none;
  border-bottom: 2px solid ${(p) => (p.$active ? "var(--color-accent-primary)" : "transparent")};
  background: transparent;
  color: ${(p) => (p.$active ? "var(--color-text-heading)" : "var(--color-text-secondary)")};
  font-size: 13.5px;
  font-weight: ${(p) => (p.$active ? 600 : 500)};
  cursor: pointer;
  transition:
    color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    color: var(--color-text-heading);
    background: var(--surface-row-hover);
  }
`;

const TabCounter = styled.span`
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--color-badge-bg);
  color: var(--color-text-secondary);
`;

const ArticleBodyCard = styled.article`
  padding: 22px 26px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  line-height: 1.7;
  font-size: 15px;
`;

const SectionBlock = styled.section`
  position: relative;
  margin-bottom: 24px;

  &:last-child {
    margin-bottom: 0;
  }

  .edit-section-trigger {
    opacity: 0;
    transition: opacity 0.15s ease;
  }

  &:hover .edit-section-trigger,
  &:focus-within .edit-section-trigger {
    opacity: 1;
  }
`;

const SectionHeaderRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 8px;
  margin-bottom: 10px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--color-border);

  h2 {
    margin: 0;
    font-size: 20px;
    font-weight: 700;
    color: var(--color-text-heading);
  }
`;

const EditSectionBtn = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-secondary);
  font-size: 12px;
  cursor: pointer;

  &:hover {
    color: var(--color-link);
    border-color: var(--color-accent-primary);
  }
`;

const MarkdownProse = styled.div`
  color: var(--color-text-primary);

  h3 {
    margin: 18px 0 8px;
    font-size: 16.5px;
    font-weight: 600;
    color: var(--color-text-heading);
  }
  p {
    margin: 0 0 12px;
  }
  ul,
  ol {
    margin: 0 0 12px;
    padding-left: 22px;
  }
  li {
    margin-bottom: 4px;
  }
  blockquote {
    margin: 12px 0;
    padding: 10px 14px;
    border-left: 3px solid var(--color-accent-primary);
    background: var(--color-bg-secondary);
    border-radius: 0 8px 8px 0;
    color: var(--color-text-secondary);
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.88em;
    padding: 2px 5px;
    border-radius: 4px;
    background: var(--color-code-bg);
  }
  a {
    color: var(--color-link);
    text-decoration: none;
  }
  a:hover {
    text-decoration: underline;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    margin: 14px 0;
    font-size: 13.5px;
  }
  th,
  td {
    border: 1px solid var(--color-table-border);
    padding: 8px 10px;
    text-align: left;
  }
  th {
    background: var(--color-table-header-bg);
    font-weight: 600;
  }
`;

const CodeBlockWrap = styled.div`
  margin: 12px 0;
  border-radius: 10px;
  border: 1px solid var(--color-border);
  background: var(--color-pre-bg);
  overflow: hidden;
`;

const CodeBlockHeader = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--color-text-muted);
`;

const PreCode = styled.pre`
  margin: 0;
  padding: 12px 14px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.55;
  color: var(--color-text-primary);
`;

const MathBlock = styled.div`
  margin: 14px 0;
  padding: 12px 16px;
  border-radius: 8px;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  overflow-x: auto;
  text-align: center;
`;

const TransclusionBox = styled.div<{ $status: TransclusionStatus }>`
  margin: 16px 0;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid ${(p) => (p.$status === "ok" ? "var(--color-accent-blue-border)" : "var(--status-danger-border)")};
  background: ${(p) => (p.$status === "ok" ? "var(--color-bg-secondary)" : "var(--status-danger-bg)")};
`;

const TransclusionHeader = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 12px;
`;

const ProvenancePill = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: 999px;
  background: var(--color-accent-subtle);
  border: 1px solid var(--color-accent-blue-border);
  color: var(--color-accent-fg);
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 500;
`;

const InfoboxCard = styled.aside`
  position: sticky;
  top: 72px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
  display: flex;
  flex-direction: column;
  gap: 12px;

  @media (max-width: 860px) {
    position: static;
  }
`;

const InfoboxTitle = styled.div`
  font-size: 13px;
  font-weight: 700;
  color: var(--color-text-heading);
  padding-bottom: 8px;
  border-bottom: 1px solid var(--color-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
`;

const InfoboxRow = styled.div`
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  font-size: 12.5px;
`;

const InfoboxLabel = styled.span`
  color: var(--color-text-muted);
  flex-shrink: 0;
`;

const InfoboxValue = styled.span`
  color: var(--color-text-primary);
  font-weight: 500;
  text-align: right;
  word-break: break-word;
`;

const Card = styled.div`
  padding: 18px 20px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  display: flex;
  flex-direction: column;
  gap: 12px;
`;

const DirectoryHero = styled.section`
  padding: 22px 24px;
  border-radius: 14px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 20px;
`;

const SearchInputWrap = styled.div`
  position: relative;
  flex: 1;
  min-width: 240px;

  svg {
    position: absolute;
    left: 11px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--color-text-muted);
  }
`;

const Input = styled.input`
  width: 100%;
  box-sizing: border-box;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13.5px;
  font-family: inherit;

  &:focus {
    outline: none;
    border-color: var(--color-accent-primary);
  }
`;

const Select = styled.select`
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13.5px;
  font-family: inherit;
`;

const Textarea = styled.textarea`
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13px;
  line-height: 1.5;
  resize: vertical;

  &:focus {
    outline: none;
    border-color: var(--color-accent-primary);
  }
`;

const DirectoryGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
  gap: 14px;
`;

const ArticleCardLink = styled(Link)`
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px 18px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  text-decoration: none;
  color: inherit;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    border-color: var(--color-accent-primary);
    background: var(--color-bg-card-hover);
  }
`;

const RedlinkPill = styled(Link)`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 11px;
  border-radius: 8px;
  border: 1px dashed var(--status-danger-border);
  background: var(--status-danger-bg);
  color: var(--status-danger-fg);
  font-size: 12.5px;
  font-weight: 500;
  text-decoration: none;

  &:hover {
    filter: brightness(1.06);
  }
`;

const ModalOverlay = styled.div`
  position: fixed;
  inset: 0;
  z-index: 9000;
  background: var(--color-overlay-backdrop);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
`;

const ModalDialog = styled.div`
  width: 100%;
  max-width: 780px;
  max-height: 90vh;
  overflow-y: auto;
  border-radius: 14px;
  border: 1px solid var(--color-border-strong);
  background: var(--surface-overlay);
  box-shadow: var(--color-overlay-shadow);
  padding: 22px 24px;
  display: flex;
  flex-direction: column;
  gap: 14px;
`;

const FieldLabel = styled.label`
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--color-text-secondary);
  margin-bottom: 5px;
`;

const FormGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;

  @media (max-width: 640px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

/* ─── Markdown + Transclusion Renderer ─── */

const CopyCodeBtn: React.FC<{ text: string }> = ({ text }) => {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        background: "transparent",
        border: "none",
        color: "var(--color-text-muted)",
        cursor: "pointer",
        fontSize: 11.5,
      }}
    >
      <CopyIcon size={12} />
      {copied ? "Copied" : "Copy"}
    </button>
  );
};

const MarkdownContentRenderer: React.FC<{
  markdown: string;
  transclusions: ResolvedTransclusionBlock[];
}> = ({ markdown, transclusions }) => {
  const transclusionMap = useMemo(() => {
    const map = new Map<string, ResolvedTransclusionBlock>();
    for (const block of transclusions) {
      map.set(block.directive.raw.trim(), block);
    }
    return map;
  }, [transclusions]);

  const blocks = useMemo(() => {
    type Block =
      | { type: "code"; lang: string; code: string }
      | { type: "math"; expr: string }
      | { type: "transclusion"; raw: string; resolved?: ResolvedTransclusionBlock }
      | { type: "html"; html: string };

    const out: Block[] = [];
    const lines = markdown.split("\n");
    let i = 0;

    const flushParagraph = (paraLines: string[]) => {
      const trimmed = paraLines.join("\n").trim();
      if (!trimmed) return;
      // Check simple block types
      if (/^###\s+/.test(trimmed)) {
        const headingText = trimmed.replace(/^###\s+/, "").trim();
        const hid = slugifyHeading(headingText);
        out.push({ type: "html", html: `<h3 id="${hid}">${formatInlineMarkdown(headingText)}</h3>` });
        return;
      }
      if (/^>\s?/.test(trimmed)) {
        const quoteBody = trimmed
          .split("\n")
          .map((l) => l.replace(/^>\s?/, ""))
          .join("<br />");
        out.push({ type: "html", html: `<blockquote>${formatInlineMarkdown(quoteBody)}</blockquote>` });
        return;
      }
      if (trimmed.split("\n").every((l) => /^\s*[-*]\s+/.test(l))) {
        const items = trimmed
          .split("\n")
          .map((l) => `<li>${formatInlineMarkdown(l.replace(/^\s*[-*]\s+/, ""))}</li>`)
          .join("");
        out.push({ type: "html", html: `<ul>${items}</ul>` });
        return;
      }
      if (trimmed.split("\n").every((l) => /^\s*\d+\.\s+/.test(l))) {
        const items = trimmed
          .split("\n")
          .map((l) => `<li>${formatInlineMarkdown(l.replace(/^\s*\d+\.\s+/, ""))}</li>`)
          .join("");
        out.push({ type: "html", html: `<ol>${items}</ol>` });
        return;
      }
      out.push({
        type: "html",
        html: `<p>${formatInlineMarkdown(trimmed).replace(/\n/g, "<br />")}</p>`,
      });
    };

    let paraBuffer: string[] = [];

    while (i < lines.length) {
      const line = lines[i] ?? "";

      // Fenced code block
      const fenceMatch = /^\s*```([\w-]*)\s*$/.exec(line);
      if (fenceMatch) {
        flushParagraph(paraBuffer);
        paraBuffer = [];
        const lang = fenceMatch[1] || "text";
        const codeLines: string[] = [];
        i += 1;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i] ?? "")) {
          codeLines.push(lines[i] ?? "");
          i += 1;
        }
        out.push({ type: "code", lang, code: codeLines.join("\n") });
        i += 1;
        continue;
      }

      // Display math $$...$$
      if (/^\s*\$\$/.test(line)) {
        flushParagraph(paraBuffer);
        paraBuffer = [];
        const singleLine = /^\s*\$\$(.+)\$\$\s*$/.exec(line);
        if (singleLine && singleLine[1]) {
          out.push({ type: "math", expr: singleLine[1] });
          i += 1;
          continue;
        }
        const mathLines: string[] = [];
        i += 1;
        while (i < lines.length && !/^\s*\$\$\s*$/.test(lines[i] ?? "")) {
          mathLines.push(lines[i] ?? "");
          i += 1;
        }
        out.push({ type: "math", expr: mathLines.join("\n") });
        i += 1;
        continue;
      }

      // Transclusion directive {{transclude:...}} or ![[wiki:...]] etc.
      const transMatch =
        /^\s*(?:(\{\{(?:transclude|wiki|pkg|sft|rlvr|cite|query):[^}]+\}\})|(!\[\[(?:wiki|pkg|sft|rlvr|cite|query):[^\]]+\]\]))\s*$/.exec(
          line,
        );
      if (transMatch && (transMatch[1] || transMatch[2])) {
        flushParagraph(paraBuffer);
        paraBuffer = [];
        const raw = (transMatch[1] ?? transMatch[2] ?? "").trim();
        out.push({ type: "transclusion", raw, resolved: transclusionMap.get(raw) });
        i += 1;
        continue;
      }

      if (line.trim() === "") {
        flushParagraph(paraBuffer);
        paraBuffer = [];
      } else if (/^###\s+/.test(line.trim())) {
        flushParagraph(paraBuffer);
        paraBuffer = [];
        flushParagraph([line]);
      } else {
        paraBuffer.push(line);
      }
      i += 1;
    }

    flushParagraph(paraBuffer);
    return out;
  }, [markdown, transclusionMap]);

  return (
    <>
      {blocks.map((block, idx) => {
        if (block.type === "code") {
          return (
            <CodeBlockWrap key={idx}>
              <CodeBlockHeader>
                <span>{block.lang}</span>
                <CopyCodeBtn text={block.code} />
              </CodeBlockHeader>
              <PreCode>{block.code}</PreCode>
            </CodeBlockWrap>
          );
        }
        if (block.type === "math") {
          return <MathBlock key={idx} dangerouslySetInnerHTML={{ __html: renderLatexHtml(block.expr, true) }} />;
        }
        if (block.type === "transclusion") {
          const res = block.resolved;
          const status: TransclusionStatus = res?.status ?? "ok";
          return (
            <TransclusionBox key={idx} $status={status}>
              <TransclusionHeader>
                <ProvenancePill>
                  <GitCommitIcon size={12} />
                  <span>
                    {res?.sourceSpace ? `@${res.sourceSpace}` : block.raw} · {shortSha(res?.commitSha)}
                  </span>
                </ProvenancePill>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                  {res?.resolvedLicense && <Pill>{res.resolvedLicense}</Pill>}
                  {res?.resolvedSplit && <Pill>{res.resolvedSplit}</Pill>}
                  {status !== "ok" && (
                    <Pill style={{ color: "var(--status-danger-fg)", borderColor: "var(--status-danger-border)" }}>
                      {status}
                    </Pill>
                  )}
                </div>
              </TransclusionHeader>
              {res?.errorMessage ? (
                <div style={{ color: "var(--status-danger-fg)", fontSize: 13 }}>{res.errorMessage}</div>
              ) : res?.renderedMd ? (
                <MarkdownContentRenderer markdown={res.renderedMd} transclusions={[]} />
              ) : (
                <code style={{ fontFamily: "var(--font-mono)", fontSize: 12.5 }}>{block.raw}</code>
              )}
            </TransclusionBox>
          );
        }
        return <MarkdownProse key={idx} dangerouslySetInnerHTML={{ __html: block.html }} />;
      })}
    </>
  );
};

/* ─── Main Page Component ─── */

export const WikiArticlePage: React.FC = () => {
  const { domain, slug } = useParams<{ domain?: string; slug?: string }>();
  const navigate = useNavigate();
  const toast = useToast();
  const hasQa = useFeatureFlag("qa_portal");
  const isDirectoryMode = !domain || !slug;

  usePageTitle(isDirectoryMode ? "Engineering Encyclopedia" : `${slug} · ${domain} Wiki`);

  // Directory state
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [directoryArticles, setDirectoryArticles] = useState<WikiArticleRecord[]>([]);
  const [wantedRedlinks, setWantedRedlinks] = useState<WikiRedlinkItem[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [domainFilter, setDomainFilter] = useState("all");
  const [tierFilter, setTierFilter] = useState<"all" | WikiTier>("all");

  // Article state
  const [articleLoading, setArticleLoading] = useState(false);
  const [articleError, setArticleError] = useState<string | null>(null);
  const [article, setArticle] = useState<WikiArticleRecord | null>(null);
  const [resolvedTransclusions, setResolvedTransclusions] = useState<ResolvedTransclusionBlock[]>([]);
  const [resolvedCitations, setResolvedCitations] = useState<Array<WikiCitationMetadata | string>>([]);
  const [backlinks, setBacklinks] = useState<WikiBacklinkItem[]>([]);
  const [rlvrTasks, setRlvrTasks] = useState<WikiRlvrTaskItem[]>([]);
  const [talkNotes, setTalkNotes] = useState<WikiTalkNoteItem[]>([]);
  const [activeTab, setActiveTab] = useState<ArticleTab>("article");
  const [activeHeadingId, setActiveHeadingId] = useState<string>("overview");

  // Linked Q&A state
  const [qaThreads, setQaThreads] = useState<QaThreadSummary[]>([]);
  const [qaLoading, setQaLoading] = useState(false);
  const [showInlineAskForm, setShowInlineAskForm] = useState(false);
  const [askTitle, setAskTitle] = useState("");
  const [askBodyMd, setAskBodyMd] = useState("");
  const [askMreCode, setAskMreCode] = useState("");
  const [askDialect, setAskDialect] = useState("modelica");
  const [askSubmitting, setAskSubmitting] = useState(false);

  // Talk discussion post state
  const [talkTitle, setTalkTitle] = useState("");
  const [talkBodyMd, setTalkBodyMd] = useState("");
  const [talkSubmitting, setTalkSubmitting] = useState(false);

  // Edit / Create / Materialize Modal state
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editMode, setEditMode] = useState<"edit-section" | "edit-article" | "create" | "materialize">("edit-article");
  const [editingSectionId, setEditingSectionId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDomain, setEditDomain] = useState("modelica");
  const [editSlug, setEditSlug] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editLicense, setEditLicense] = useState("CC-BY-SA-4.0");
  const [editRationale, setEditRationale] = useState("");
  const [editBodyMd, setEditBodyMd] = useState("");
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [proposalResult, setProposalResult] = useState<WikiEditProposalResult | null>(null);

  // Report Wiki Issue to Space Modal state
  const [reportIssueModalOpen, setReportIssueModalOpen] = useState(false);
  const [reportIssueTitle, setReportIssueTitle] = useState("");
  const [reportIssueDescription, setReportIssueDescription] = useState("");
  const [reportIssueSeverity, setReportIssueSeverity] = useState<"minor" | "standard" | "major" | "safety_critical">(
    "standard",
  );
  const [reportIssueSubmitting, setReportIssueSubmitting] = useState(false);
  const [reportIssueResult, setReportIssueResult] = useState<{
    issueUrl: string;
    issueNumber?: number | undefined;
    spaceLabel: string;
  } | null>(null);

  useEffect(() => {
    if (!editModalOpen && !reportIssueModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setEditModalOpen(false);
        setReportIssueModalOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [editModalOpen, reportIssueModalOpen]);

  const loadDirectory = useCallback(async () => {
    setDirectoryLoading(true);
    setDirectoryError(null);
    try {
      const res = await api.get<WikiDirectoryResponse>("/wiki", {
        params: {
          q: searchQuery.trim() || undefined,
          domain: domainFilter !== "all" ? domainFilter : undefined,
          tier: tierFilter !== "all" ? tierFilter : undefined,
        },
      });
      const data = res.data;
      setDirectoryArticles(Array.isArray(data?.articles) ? data.articles : []);
      setWantedRedlinks(
        Array.isArray(data?.wantedRedlinks) ? data.wantedRedlinks : Array.isArray(data?.redlinks) ? data.redlinks : [],
      );
    } catch (err) {
      setDirectoryError(getApiErrorMessage(err, "Failed to load encyclopedia directory."));
    } finally {
      setDirectoryLoading(false);
    }
  }, [searchQuery, domainFilter, tierFilter]);

  const loadArticle = useCallback(async (dom: string, sl: string) => {
    setArticleLoading(true);
    setArticleError(null);
    try {
      const res = await api.get<WikiArticleDetailResponse | WikiArticleRecord>(
        `/wiki/${encodeURIComponent(dom)}/${encodeURIComponent(sl)}`,
      );
      const data = res.data;
      const art = "article" in data && data.article ? data.article : (data as WikiArticleRecord);
      setArticle(art);
      if ("article" in data) {
        setResolvedTransclusions(data.resolvedTransclusions ?? data.transclusions ?? data.blocks ?? []);
        setResolvedCitations(data.resolvedCitations ?? []);
        setBacklinks(data.backlinks ?? []);
        setRlvrTasks(data.rlvrTasks ?? []);
        setTalkNotes(data.talkNotes ?? []);
      } else {
        setResolvedTransclusions([]);
        setResolvedCitations([]);
        setBacklinks([]);
        setRlvrTasks([]);
        setTalkNotes([]);
      }
    } catch (err) {
      setArticleError(getApiErrorMessage(err, "Failed to load wiki article."));
      setArticle(null);
    } finally {
      setArticleLoading(false);
    }
  }, []);

  const loadArticleQa = useCallback(async (sl: string) => {
    setQaLoading(true);
    try {
      const res = await api.get<{ threads?: QaThreadSummary[]; items?: QaThreadSummary[] } | QaThreadSummary[]>("/qa", {
        params: { wikiSlug: sl },
      });
      const data = res.data;
      const list = Array.isArray(data) ? data : (data.threads ?? data.items ?? []);
      setQaThreads(list);
    } catch {
      setQaThreads([]);
    } finally {
      setQaLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isDirectoryMode) {
      void loadDirectory();
    } else if (domain && slug) {
      const fullSlug = slug.includes("/") ? slug : `${domain}/${slug}`;
      setActiveTab("article");
      void loadArticle(domain, slug);
      void loadArticleQa(fullSlug);
    }
  }, [isDirectoryMode, domain, slug, loadDirectory, loadArticle, loadArticleQa]);

  const tocHeadings = useMemo(() => (article ? extractHeadings(article.bodyMd) : []), [article]);
  const sections = useMemo(() => (article ? splitMarkdownSections(article.bodyMd) : []), [article]);
  const citationInfo = useMemo(
    () => (article ? normalizeCitations(article, resolvedCitations) : { items: [], bibtexBlock: "" }),
    [article, resolvedCitations],
  );
  const talkThreads = useMemo(() => {
    const isTalk = (q: QaThreadSummary) => Array.isArray(q.tags) && q.tags.includes("wiki-talk");
    return [...qaThreads].sort((a, b) => Number(isTalk(b)) - Number(isTalk(a)));
  }, [qaThreads]);

  const openEditModal = (
    mode: "edit-section" | "edit-article" | "create" | "materialize",
    section?: MarkdownSection,
  ) => {
    setProposalResult(null);
    setEditMode(mode);
    if (mode === "create") {
      setEditingSectionId(null);
      setEditTitle("");
      setEditDomain(domainFilter !== "all" ? domainFilter : "modelica");
      setEditSlug("");
      setEditSummary("");
      setEditLicense("CC-BY-SA-4.0");
      setEditRationale("Create new federated encyclopedia article");
      setEditBodyMd(
        "## Overview\n\nDescribe the engineering concept, governing equations, and assumptions.\n\n## Modelica Formulation\n\n```modelica\nmodel Example\n  Real x(start = 1.0);\nequation\n  der(x) = -x;\nend Example;\n```\n",
      );
    } else if (article) {
      setEditTitle(article.title);
      setEditDomain(article.domain);
      setEditSlug(article.slug);
      setEditSummary(article.summary ?? "");
      setEditLicense(article.license || "CC-BY-SA-4.0");
      if (mode === "materialize") {
        setEditingSectionId(null);
        setEditRationale(`Materialize virtual stub '${article.slug}' into Space Git`);
        setEditBodyMd(
          article.bodyMd?.trim()
            ? article.bodyMd
            : `## Overview\n\n${article.title} in the ${article.domain} domain.\n\n## Mathematical Formulation\n\n$$\\dot{x} = f(x, u)$$\n\n## References & Transclusions\n`,
        );
      } else if (mode === "edit-section" && section) {
        setEditingSectionId(section.id);
        setEditRationale(`Update section: ${section.heading ?? "Overview"}`);
        const fullSection = section.rawHeadingLine
          ? `${section.rawHeadingLine}\n\n${section.content}`
          : section.content;
        setEditBodyMd(fullSection);
      } else {
        setEditingSectionId(null);
        setEditRationale("Propose encyclopedia article edit");
        setEditBodyMd(article.bodyMd);
      }
    }
    setEditModalOpen(true);
  };

  const handleSubmitProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    setEditSubmitting(true);
    setProposalResult(null);
    try {
      let finalBodyMd = editBodyMd;
      if (editMode === "edit-section" && article && editingSectionId) {
        const rebuilt = sections.map((sec) => {
          if (sec.id === editingSectionId) {
            return editBodyMd.trim();
          }
          return sec.rawHeadingLine ? `${sec.rawHeadingLine}\n\n${sec.content}`.trim() : sec.content.trim();
        });
        finalBodyMd = rebuilt.filter(Boolean).join("\n\n");
      }

      const targetSlug =
        editSlug.trim() ||
        editTitle
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "");

      const res = await api.post<WikiEditProposalResult>(
        "/wiki/propose-edit",
        {
          slug: targetSlug,
          domain: editDomain.trim(),
          title: editTitle.trim(),
          summary: editSummary.trim() || null,
          license: editLicense,
          editSummary: editRationale.trim(),
          bodyMd: finalBodyMd,
          materialize: editMode === "materialize" || editMode === "create",
        },
        { headers: getCsrfHeaders() },
      );
      setProposalResult(res.data);
      if (res.data.firewall.passed) {
        toast.success(
          res.data.ecoNumber
            ? `ECO #${res.data.ecoNumber} opened in ${res.data.routedSpace ?? editDomain}`
            : "Edit staged",
        );
        if (isDirectoryMode && targetSlug) {
          void loadDirectory();
        } else if (domain && slug) {
          void loadArticle(domain, slug);
        }
      } else {
        toast.warning("Quality Firewall flagged issues in this proposal.");
      }
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to submit wiki edit proposal."));
    } finally {
      setEditSubmitting(false);
    }
  };

  const openReportIssueModal = () => {
    setReportIssueResult(null);
    setReportIssueTitle(article ? `Issue in ${article.title}` : "");
    setReportIssueDescription("");
    setReportIssueSeverity("standard");
    setReportIssueModalOpen(true);
  };

  const handleSubmitReportIssue = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!article || !reportIssueTitle.trim()) return;
    setReportIssueSubmitting(true);
    try {
      const res = await api.post<WikiReportIssueResult>(
        "/wiki/report-issue",
        {
          slug: article.slug,
          title: reportIssueTitle.trim(),
          description: reportIssueDescription.trim(),
          severity: reportIssueSeverity,
        },
        { headers: getCsrfHeaders() },
      );
      const data = res.data || {};
      let ns = data.space?.owner_namespace ?? data.space?.namespace ?? article.spaceNamespace ?? "";
      let spSlug = data.space?.slug ?? article.spaceSlug ?? "";
      if ((!ns || !spSlug) && typeof data.routedSpace === "string" && data.routedSpace.includes("/")) {
        const clean = data.routedSpace.replace(/^@/, "");
        const [rNs, rSlug] = clean.split("/");
        ns = ns || rNs || "";
        spSlug = spSlug || rSlug || "";
      }
      const issueId = data.issue?.id;
      const fallbackUrl =
        ns && spSlug
          ? `/@${ns}/${spSlug}?tab=issues${issueId ? `&issue=${encodeURIComponent(issueId)}` : ""}`
          : "/spaces";
      const issueUrl = data.issueUrl || data.url || fallbackUrl;
      const spaceLabel = ns && spSlug ? `@${ns}/${spSlug}` : "Owning Space";
      setReportIssueResult({
        issueUrl,
        issueNumber: data.issue?.issue_number,
        spaceLabel,
      });
      toast.success(
        data.issue?.issue_number
          ? `Reported Issue #${data.issue.issue_number} to ${spaceLabel}`
          : `Reported issue to ${spaceLabel}`,
      );
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to report wiki issue to Space."));
    } finally {
      setReportIssueSubmitting(false);
    }
  };

  const handleInlineAskQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!article || !askTitle.trim() || !askBodyMd.trim()) return;
    setAskSubmitting(true);
    try {
      const res = await api.post<{ thread?: QaThreadSummary; id?: string }>(
        "/qa",
        {
          wikiSlug: article.slug,
          domain: article.domain,
          title: askTitle.trim(),
          bodyMd: askBodyMd.trim(),
          mreCode: askMreCode.trim() || null,
          dialect: askDialect,
          tags: [article.domain, article.slug],
        },
        { headers: getCsrfHeaders() },
      );
      toast.success("Question posted and linked to this wiki article.");
      setAskTitle("");
      setAskBodyMd("");
      setAskMreCode("");
      setShowInlineAskForm(false);
      await loadArticleQa(article.slug);
      const createdId = res.data?.thread?.id ?? res.data?.id;
      if (createdId) {
        toast.info("Thread created — click to view.", createdId);
      }
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to post question."));
    } finally {
      setAskSubmitting(false);
    }
  };

  const handlePostTalkEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!article || !talkTitle.trim() || !talkBodyMd.trim()) return;
    setTalkSubmitting(true);
    try {
      await api.post<{ thread?: QaThreadSummary; id?: string }>(
        "/qa",
        {
          wikiSlug: article.slug,
          domain: article.domain,
          title: talkTitle.trim(),
          bodyMd: talkBodyMd.trim(),
          dialect: "modelica",
          tags: ["wiki-talk"],
        },
        { headers: getCsrfHeaders() },
      );
      toast.success("Talk discussion posted.");
      setTalkTitle("");
      setTalkBodyMd("");
      await loadArticleQa(article.slug);
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to post talk discussion."));
    } finally {
      setTalkSubmitting(false);
    }
  };

  const renderReportIssueModal = () => {
    if (!reportIssueModalOpen || !article) return null;
    return (
      <ModalOverlay onClick={() => setReportIssueModalOpen(false)}>
        <ModalDialog
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-modal="true"
          aria-label="Report Wiki Issue to Space"
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <h2 style={{ margin: 0, fontSize: 18, color: "var(--color-text-heading)" }}>
              Report Issue to Owning Space
            </h2>
            <SecondaryButton type="button" onClick={() => setReportIssueModalOpen(false)} aria-label="Close modal">
              <XIcon size={14} />
            </SecondaryButton>
          </div>

          <div style={{ fontSize: 13, color: "var(--color-text-secondary)" }}>
            Escalate an equation discrepancy, broken transclusion, or technical error on <code>{article.slug}</code> to
            its owning Space issue tracker.
          </div>

          {reportIssueResult ? (
            <Card
              data-testid="wiki-report-issue-success"
              style={{
                borderColor: "var(--color-success-emphasis, #1f883d)",
                background: "var(--color-success-subtle, rgba(31, 136, 61, 0.1))",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                <CheckCircleFillIcon size={16} />
                <span>
                  {reportIssueResult.issueNumber
                    ? `Issue #${reportIssueResult.issueNumber} created in ${reportIssueResult.spaceLabel}`
                    : `Issue created in ${reportIssueResult.spaceLabel}`}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                <Link
                  to={reportIssueResult.issueUrl}
                  onClick={() => setReportIssueModalOpen(false)}
                  style={{ fontWeight: 600, color: "var(--color-link)" }}
                >
                  View Space Issue ({reportIssueResult.spaceLabel}) →
                </Link>
                <SecondaryButton type="button" onClick={() => setReportIssueModalOpen(false)}>
                  Close
                </SecondaryButton>
              </div>
            </Card>
          ) : (
            <form onSubmit={handleSubmitReportIssue} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div>
                <FieldLabel htmlFor="wiki-report-issue-title">Issue Title *</FieldLabel>
                <Input
                  id="wiki-report-issue-title"
                  value={reportIssueTitle}
                  onChange={(e) => setReportIssueTitle(e.target.value)}
                  required
                  placeholder="Describe the discrepancy or broken transclusion..."
                />
              </div>

              <div>
                <FieldLabel htmlFor="wiki-report-issue-severity">Severity</FieldLabel>
                <Select
                  id="wiki-report-issue-severity"
                  value={reportIssueSeverity}
                  onChange={(e) =>
                    setReportIssueSeverity(e.target.value as "minor" | "standard" | "major" | "safety_critical")
                  }
                >
                  <option value="minor">Minor</option>
                  <option value="standard">Standard</option>
                  <option value="major">Major Defect</option>
                  <option value="safety_critical">Safety-Critical</option>
                </Select>
              </div>

              <div>
                <FieldLabel htmlFor="wiki-report-issue-description">Description</FieldLabel>
                <Textarea
                  id="wiki-report-issue-description"
                  rows={4}
                  value={reportIssueDescription}
                  onChange={(e) => setReportIssueDescription(e.target.value)}
                  placeholder="Provide equations, parameter values, or transclusion references..."
                />
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
                <SecondaryButton type="button" onClick={() => setReportIssueModalOpen(false)}>
                  Cancel
                </SecondaryButton>
                <PrimaryButton type="submit" disabled={reportIssueSubmitting || !reportIssueTitle.trim()}>
                  <IssueOpenedIcon size={14} />
                  {reportIssueSubmitting ? "Reporting Issue..." : "Report Issue to Space"}
                </PrimaryButton>
              </div>
            </form>
          )}
        </ModalDialog>
      </ModalOverlay>
    );
  };

  const renderEditModal = () => {
    if (!editModalOpen) return null;
    return (
      <ModalOverlay onClick={() => setEditModalOpen(false)}>
        <ModalDialog
          onClick={(e) => e.stopPropagation()}
          role="dialog"
          aria-modal="true"
          aria-label="Propose Wiki Edit"
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <h2 style={{ margin: 0, fontSize: 18, color: "var(--color-text-heading)" }}>
              {editMode === "create"
                ? "Create Encyclopedia Article"
                : editMode === "materialize"
                  ? "Materialize Virtual Stub in Space Git"
                  : editMode === "edit-section"
                    ? "Edit Section · Propose ECO"
                    : "Propose Article Edit"}
            </h2>
            <SecondaryButton type="button" onClick={() => setEditModalOpen(false)} aria-label="Close modal">
              <XIcon size={14} />
            </SecondaryButton>
          </div>

          <form onSubmit={handleSubmitProposal} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <FormGrid>
              <div>
                <FieldLabel htmlFor="wiki-edit-title">Title</FieldLabel>
                <Input
                  id="wiki-edit-title"
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  required
                  placeholder="e.g. DAE Index Reduction (Pantelides)"
                />
              </div>
              <div>
                <FieldLabel htmlFor="wiki-edit-domain">Domain</FieldLabel>
                <Input
                  id="wiki-edit-domain"
                  value={editDomain}
                  onChange={(e) => setEditDomain(e.target.value)}
                  required
                  placeholder="modelica"
                />
              </div>
              <div>
                <FieldLabel htmlFor="wiki-edit-slug">Slug</FieldLabel>
                <Input
                  id="wiki-edit-slug"
                  value={editSlug}
                  onChange={(e) => setEditSlug(e.target.value)}
                  placeholder="auto-generated-from-title"
                  disabled={editMode === "edit-article" || editMode === "edit-section"}
                />
              </div>
              <div>
                <FieldLabel htmlFor="wiki-edit-license">License</FieldLabel>
                <Select id="wiki-edit-license" value={editLicense} onChange={(e) => setEditLicense(e.target.value)}>
                  {LICENSE_OPTIONS.map((lic) => (
                    <option key={lic} value={lic}>
                      {lic}
                    </option>
                  ))}
                </Select>
              </div>
            </FormGrid>

            <div>
              <FieldLabel htmlFor="wiki-edit-summary">Summary</FieldLabel>
              <Input
                id="wiki-edit-summary"
                value={editSummary}
                onChange={(e) => setEditSummary(e.target.value)}
                placeholder="One-line technical definition for directory & infobox"
              />
            </div>

            <div>
              <FieldLabel htmlFor="wiki-edit-body">Markdown Content (supports KaTeX & transclusions)</FieldLabel>
              <Textarea
                id="wiki-edit-body"
                rows={12}
                style={{ fontFamily: "var(--font-mono)" }}
                value={editBodyMd}
                onChange={(e) => setEditBodyMd(e.target.value)}
                required
              />
            </div>

            <div>
              <FieldLabel htmlFor="wiki-edit-rationale">Edit Rationale / ECO Commit Message</FieldLabel>
              <Input
                id="wiki-edit-rationale"
                value={editRationale}
                onChange={(e) => setEditRationale(e.target.value)}
                required
                placeholder="Explain technical corrections, equations, or transclusions added"
              />
            </div>

            {proposalResult && (
              <Card
                style={{
                  background: proposalResult.firewall.passed
                    ? "var(--color-success-subtle)"
                    : "var(--status-danger-bg)",
                  borderColor: proposalResult.firewall.passed
                    ? "var(--status-verified-border)"
                    : "var(--status-danger-border)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 13.5 }}>
                    {proposalResult.firewall.passed ? <CheckCircleFillIcon size={16} /> : <XCircleFillIcon size={16} />}
                    <span>
                      Quality Firewall: {proposalResult.firewall.passed ? "Passed" : "Blocked"} ·{" "}
                      {proposalResult.firewall.tokenCount} tokens · density{" "}
                      {proposalResult.firewall.densityScore.toFixed(2)}
                    </span>
                  </div>
                  <Pill>{proposalResult.status}</Pill>
                </div>

                <div style={{ fontSize: 12.5, color: "var(--color-text-secondary)" }}>
                  Routed to <code>{proposalResult.routedSpace ?? editDomain}</code> ·{" "}
                  <code>{proposalResult.routedFilePath}</code> (branch <code>{proposalResult.branchName}</code>)
                  {proposalResult.ecoNumber !== null && (
                    <>
                      {" "}
                      ·{" "}
                      <Link
                        to={`/spaces/${proposalResult.routedSpace ?? editDomain}?eco=${proposalResult.ecoNumber}`}
                        style={{ color: "var(--color-link)", fontWeight: 600 }}
                      >
                        ECO #{proposalResult.ecoNumber}
                      </Link>
                    </>
                  )}
                </div>

                {proposalResult.firewall.checks.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                    {proposalResult.firewall.checks.map((chk, idx) => (
                      <div key={idx} style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 12.5 }}>
                        {chk.passed ? <CheckCircleFillIcon size={13} /> : <AlertIcon size={13} />}
                        <strong>{chk.name}:</strong>
                        <span>{chk.message}</span>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
              <SecondaryButton type="button" onClick={() => setEditModalOpen(false)}>
                Close
              </SecondaryButton>
              <PrimaryButton type="submit" disabled={editSubmitting}>
                <GitBranchIcon size={14} />
                {editSubmitting ? "Running Quality Firewall..." : "Submit Edit Proposal"}
              </PrimaryButton>
            </div>
          </form>
        </ModalDialog>
      </ModalOverlay>
    );
  };

  /* ─── Directory View (/wiki) ─── */
  if (isDirectoryMode) {
    const filteredArticles = directoryArticles.filter((item) => {
      const q = searchQuery.trim().toLowerCase();
      if (domainFilter !== "all" && item.domain.toLowerCase() !== domainFilter.toLowerCase()) return false;
      if (tierFilter !== "all" && item.tier !== tierFilter) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.slug.toLowerCase().includes(q) ||
        (item.summary ?? "").toLowerCase().includes(q) ||
        item.domain.toLowerCase().includes(q)
      );
    });

    return (
      <PageShell>
        <DirectoryHero>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
              <BookIcon size={22} />
              <h1 style={{ margin: 0, fontSize: 24, color: "var(--color-text-heading)" }}>
                Federated Engineering Encyclopedia
              </h1>
            </div>
            <p style={{ margin: 0, fontSize: 14, color: "var(--color-text-secondary)", maxWidth: 680 }}>
              Peer-reviewed, Git-backed articles with cross-space transclusions, KaTeX governing equations,
              compiler-verified Q&A threads, and cleanroom pretrain provenance.
            </p>
          </div>
          <ActionGroup>
            {hasQa && (
              <Link to="/qa" style={{ textDecoration: "none" }}>
                <SecondaryButton type="button">
                  <CommentDiscussionIcon size={14} />
                  Browse Q&amp;A Portal
                </SecondaryButton>
              </Link>
            )}
            <PrimaryButton type="button" onClick={() => openEditModal("create")}>
              <PlusIcon size={14} />
              Create Article
            </PrimaryButton>
          </ActionGroup>
        </DirectoryHero>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginBottom: 18, alignItems: "center" }}>
          <SearchInputWrap>
            <SearchIcon size={15} />
            <Input
              style={{ paddingLeft: 34 }}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search articles, symbols, governing laws, or slugs..."
              aria-label="Search encyclopedia articles"
            />
          </SearchInputWrap>
          <Select value={domainFilter} onChange={(e) => setDomainFilter(e.target.value)} aria-label="Filter by domain">
            {DOMAIN_SUGGESTIONS.map((d) => (
              <option key={d} value={d}>
                {d === "all" ? "All Domains" : d}
              </option>
            ))}
          </Select>
          <Select
            value={tierFilter}
            onChange={(e) => setTierFilter(e.target.value as "all" | WikiTier)}
            aria-label="Filter by verification tier"
          >
            <option value="all">All Tiers</option>
            <option value="gold">Gold</option>
            <option value="peer_reviewed">Peer-Reviewed</option>
            <option value="compiled">Compiled</option>
            <option value="draft">Draft</option>
            <option value="virtual">Virtual Stubs</option>
          </Select>
        </div>

        {directoryError && (
          <Card
            style={{
              marginBottom: 18,
              borderColor: "var(--status-danger-border)",
              background: "var(--status-danger-bg)",
            }}
          >
            <div style={{ color: "var(--status-danger-fg)", fontSize: 13.5 }}>{directoryError}</div>
          </Card>
        )}

        {directoryLoading ? (
          <Card>Loading Federated Encyclopedia directory...</Card>
        ) : (
          <DirectoryGrid>
            {filteredArticles.map((item) => (
              <ArticleCardLink key={`${item.domain}:${item.slug}`} to={`/wiki/${item.domain}/${item.slug}`}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                  <strong style={{ fontSize: 16, color: "var(--color-text-heading)" }}>{item.title}</strong>
                  <TierBadge $tier={item.tier}>{TIER_LABELS[item.tier]}</TierBadge>
                </div>
                {item.summary && (
                  <div style={{ fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.5 }}>
                    {item.summary}
                  </div>
                )}
                <BadgeRow style={{ marginTop: "auto" }}>
                  <Pill>{item.domain}</Pill>
                  {item.spaceNamespace && item.spaceSlug && (
                    <Pill>
                      @{item.spaceNamespace}/{item.spaceSlug}
                    </Pill>
                  )}
                  <Pill>{item.tokenCount.toLocaleString()} tok</Pill>
                  <Pill>{item.license}</Pill>
                </BadgeRow>
              </ArticleCardLink>
            ))}
            {filteredArticles.length === 0 && (
              <Card style={{ gridColumn: "1 / -1" }}>
                <div style={{ fontSize: 14, color: "var(--color-text-secondary)" }}>
                  No articles match your filter. You can create a new article directly into Space Git.
                </div>
              </Card>
            )}
          </DirectoryGrid>
        )}

        {wantedRedlinks.length > 0 && (
          <Card style={{ marginTop: 24 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 15 }}>
                <LinkIcon size={16} />
                <span>Wanted Redlinks ({wantedRedlinks.length})</span>
              </div>
              <span style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
                Referenced concepts awaiting materialization in Space Git
              </span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              {wantedRedlinks.map((red) => (
                <RedlinkPill key={`${red.domain}:${red.slug}`} to={`/wiki/${red.domain}/${red.slug}`}>
                  <PlusIcon size={12} />
                  <span>{red.title ?? red.slug}</span>
                  <span style={{ opacity: 0.75 }}>({red.domain})</span>
                </RedlinkPill>
              ))}
            </div>
          </Card>
        )}

        {renderEditModal()}
      </PageShell>
    );
  }

  /* ─── Article View (/wiki/:domain/:slug) ─── */
  const botMirrorHref = `/wiki/${encodeURIComponent(domain ?? "")}/${encodeURIComponent(slug ?? "")}.md`;

  return (
    <PageShell>
      <TopBreadcrumbBar>
        <BreadcrumbTrail aria-label="Wiki breadcrumb">
          <Link to="/wiki">Encyclopedia</Link>
          <span>/</span>
          <Link to={`/wiki`}>{domain}</Link>
          <span>/</span>
          <strong style={{ color: "var(--color-text-heading)" }}>{article?.title ?? slug}</strong>
        </BreadcrumbTrail>

        <ActionGroup>
          <MirrorLink href={botMirrorHref} target="_blank" rel="noopener noreferrer" title="Raw Markdown Bot Mirror">
            <FileCodeIcon size={13} />
            {slug}.md
          </MirrorLink>
          {article && (
            <>
              <SecondaryButton type="button" onClick={openReportIssueModal}>
                <IssueOpenedIcon size={13} />
                Report Issue to Space
              </SecondaryButton>
              <SecondaryButton type="button" onClick={() => openEditModal("edit-article")}>
                <PencilIcon size={13} />
                Propose Edit
              </SecondaryButton>
            </>
          )}
        </ActionGroup>
      </TopBreadcrumbBar>

      {articleLoading && <Card>Loading article...</Card>}

      {articleError && (
        <Card style={{ borderColor: "var(--status-danger-border)", background: "var(--status-danger-bg)" }}>
          <strong style={{ color: "var(--status-danger-fg)" }}>{articleError}</strong>
          <div>
            <SecondaryButton type="button" onClick={() => navigate("/wiki")}>
              Back to Encyclopedia Directory
            </SecondaryButton>
          </div>
        </Card>
      )}

      {article && (
        <ThreeColLayout>
          {/* Left Sticky Table of Contents */}
          <TocRail aria-label="Table of contents">
            <RailHeading>Contents</RailHeading>
            <TocLink
              href="#top"
              $level={2}
              $active={activeHeadingId === "overview"}
              onClick={() => setActiveHeadingId("overview")}
            >
              Overview
            </TocLink>
            {tocHeadings.map((h) => (
              <TocLink
                key={h.id}
                href={`#${h.id}`}
                $level={h.level}
                $active={activeHeadingId === h.id}
                onClick={() => setActiveHeadingId(h.id)}
              >
                {h.text}
              </TocLink>
            ))}
          </TocRail>

          {/* Center Article Pane */}
          <CenterPane id="top">
            <ArticleHeaderCard>
              <ArticleTitle>{article.title}</ArticleTitle>
              {article.summary && <ArticleSummary>{article.summary}</ArticleSummary>}
              <BadgeRow>
                <TierBadge $tier={article.tier}>
                  <VerifiedIcon size={12} />
                  {TIER_LABELS[article.tier]}
                </TierBadge>
                <Pill>
                  <TagIcon size={12} />
                  {article.domain}
                </Pill>
                <Pill>
                  <LawIcon size={12} />
                  {article.license}
                </Pill>
                <Pill>split: {article.split}</Pill>
                {article.isAiAssisted && (
                  <Pill>
                    <SparklesFillIcon size={12} />
                    AI-Assisted
                  </Pill>
                )}
              </BadgeRow>
            </ArticleHeaderCard>

            {article.tier === "virtual" && (
              <VirtualBanner>
                <div>
                  <strong style={{ display: "block", fontSize: 14, marginBottom: 4 }}>Virtual Stub Article</strong>
                  <span style={{ fontSize: 13, color: "var(--color-text-secondary)" }}>
                    This topic is linked in the knowledge graph but has not yet been materialized into a Space Git
                    repository.
                  </span>
                </div>
                <PrimaryButton type="button" onClick={() => openEditModal("materialize")}>
                  <RepoIcon size={14} />
                  Materialize Article in Git
                </PrimaryButton>
              </VirtualBanner>
            )}

            <TabStrip role="tablist" aria-label="Article sections">
              <TabButton
                type="button"
                role="tab"
                $active={activeTab === "article"}
                onClick={() => setActiveTab("article")}
              >
                <BookIcon size={14} />
                Article
              </TabButton>
              <TabButton type="button" role="tab" $active={activeTab === "qa"} onClick={() => setActiveTab("qa")}>
                <CommentDiscussionIcon size={14} />
                Q&amp;A
                <TabCounter>{qaThreads.length}</TabCounter>
              </TabButton>
              <TabButton type="button" role="tab" $active={activeTab === "rlvr"} onClick={() => setActiveTab("rlvr")}>
                <BeakerIcon size={14} />
                RLVR Tasks
                <TabCounter>{rlvrTasks.length}</TabCounter>
              </TabButton>
              <TabButton type="button" role="tab" $active={activeTab === "talk"} onClick={() => setActiveTab("talk")}>
                <GitBranchIcon size={14} />
                Talk
                {talkNotes.length + talkThreads.length > 0 && (
                  <TabCounter>{talkNotes.length + talkThreads.length}</TabCounter>
                )}
              </TabButton>
              <TabButton
                type="button"
                role="tab"
                $active={activeTab === "history"}
                onClick={() => setActiveTab("history")}
              >
                <HistoryIcon size={14} />
                History &amp; Provenance
              </TabButton>
            </TabStrip>

            {activeTab === "article" && (
              <>
                <ArticleBodyCard>
                  {sections.map((sec) => (
                    <SectionBlock key={sec.id} id={sec.id}>
                      {sec.heading && (
                        <SectionHeaderRow>
                          <h2>{sec.heading}</h2>
                          <EditSectionBtn
                            type="button"
                            className="edit-section-trigger"
                            onClick={() => openEditModal("edit-section", sec)}
                          >
                            <PencilIcon size={12} />
                            Edit Section
                          </EditSectionBtn>
                        </SectionHeaderRow>
                      )}
                      <MarkdownContentRenderer markdown={sec.content} transclusions={resolvedTransclusions} />
                    </SectionBlock>
                  ))}
                </ArticleBodyCard>

                <Card id="references-and-citations" aria-label="References and Citations">
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <LinkIcon size={15} />
                      <strong style={{ fontSize: 15, color: "var(--color-text-heading)" }}>
                        References &amp; Citations
                      </strong>
                    </div>
                    <Pill>{citationInfo.items.length} citations</Pill>
                  </div>

                  {citationInfo.items.length > 0 ? (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {citationInfo.items.map((cit) =>
                        cit.href ? (
                          <a
                            key={cit.key}
                            href={cit.href}
                            target={cit.href.startsWith("http") ? "_blank" : undefined}
                            rel={cit.href.startsWith("http") ? "noopener noreferrer" : undefined}
                            style={{ textDecoration: "none" }}
                            title={cit.subtitle ?? cit.label}
                          >
                            <Pill
                              style={{ borderColor: "var(--color-accent-blue-border)", color: "var(--color-link)" }}
                            >
                              <LinkIcon size={11} />
                              <span style={{ fontFamily: "var(--font-mono)" }}>{cit.label}</span>
                              {cit.subtitle && <span>· {cit.subtitle}</span>}
                            </Pill>
                          </a>
                        ) : (
                          <Pill key={cit.key} title={cit.subtitle ?? cit.label}>
                            <span style={{ fontFamily: "var(--font-mono)" }}>{cit.label}</span>
                            {cit.subtitle && <span>· {cit.subtitle}</span>}
                          </Pill>
                        ),
                      )}
                    </div>
                  ) : (
                    <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>
                      No external bibliographic references declared yet. Use the BibTeX entry below to cite this
                      article.
                    </div>
                  )}

                  <CodeBlockWrap style={{ margin: 0 }}>
                    <CodeBlockHeader>
                      <span>bibtex</span>
                      <CopyCodeBtn text={citationInfo.bibtexBlock} />
                    </CodeBlockHeader>
                    <PreCode>{citationInfo.bibtexBlock}</PreCode>
                  </CodeBlockWrap>
                </Card>
              </>
            )}

            {activeTab === "qa" && (
              <Card>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
                  <div>
                    <strong style={{ fontSize: 15, color: "var(--color-text-heading)" }}>
                      Linked Engineering Q&amp;A Threads
                    </strong>
                    <div style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
                      Questions, MREs, and compiler-verified solutions anchored to <code>{article.slug}</code>
                    </div>
                  </div>
                  <PrimaryButton type="button" onClick={() => setShowInlineAskForm((v) => !v)}>
                    <PlusIcon size={14} />
                    Ask Question about this topic
                  </PrimaryButton>
                </div>

                {showInlineAskForm && (
                  <form
                    onSubmit={handleInlineAskQuestion}
                    style={{
                      padding: 14,
                      borderRadius: 10,
                      border: "1px solid var(--color-border-default)",
                      background: "var(--color-bg-secondary)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 10,
                    }}
                  >
                    <FormGrid>
                      <div>
                        <FieldLabel htmlFor="inline-qa-title">Question Title</FieldLabel>
                        <Input
                          id="inline-qa-title"
                          value={askTitle}
                          onChange={(e) => setAskTitle(e.target.value)}
                          required
                          placeholder="e.g. Why does Pantelides reduction fail on over-constrained loop?"
                        />
                      </div>
                      <div>
                        <FieldLabel htmlFor="inline-qa-dialect">Dialect</FieldLabel>
                        <Select
                          id="inline-qa-dialect"
                          value={askDialect}
                          onChange={(e) => setAskDialect(e.target.value)}
                        >
                          <option value="modelica">Modelica</option>
                          <option value="sysml2">SysML v2</option>
                          <option value="spice">SPICE</option>
                          <option value="scad">OpenSCAD</option>
                          <option value="urdf">URDF</option>
                        </Select>
                      </div>
                    </FormGrid>
                    <div>
                      <FieldLabel htmlFor="inline-qa-body">Details (Markdown / LaTeX)</FieldLabel>
                      <Textarea
                        id="inline-qa-body"
                        rows={4}
                        value={askBodyMd}
                        onChange={(e) => setAskBodyMd(e.target.value)}
                        required
                        placeholder="Describe expected behavior, solver diagnostics, and boundary conditions..."
                      />
                    </div>
                    <div>
                      <FieldLabel htmlFor="inline-qa-mre">Minimal Reproducible Example (Optional)</FieldLabel>
                      <Textarea
                        id="inline-qa-mre"
                        rows={4}
                        style={{ fontFamily: "var(--font-mono)" }}
                        value={askMreCode}
                        onChange={(e) => setAskMreCode(e.target.value)}
                        placeholder="model MRE ..."
                      />
                    </div>
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <SecondaryButton type="button" onClick={() => setShowInlineAskForm(false)}>
                        Cancel
                      </SecondaryButton>
                      <PrimaryButton type="submit" disabled={askSubmitting}>
                        {askSubmitting ? "Posting..." : "Post Question"}
                      </PrimaryButton>
                    </div>
                  </form>
                )}

                {qaLoading ? (
                  <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>Loading Q&amp;A threads...</div>
                ) : qaThreads.length === 0 ? (
                  <div style={{ fontSize: 13.5, color: "var(--color-text-secondary)" }}>
                    No Q&amp;A threads linked to this article yet. Ask the first question above.
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    {qaThreads.map((q) => (
                      <div
                        key={q.id}
                        style={{
                          padding: "12px 14px",
                          borderRadius: 10,
                          border: "1px solid var(--color-border)",
                          background: "var(--color-bg-secondary)",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 12,
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <Link
                            to={`/qa/${q.id}`}
                            style={{
                              fontWeight: 600,
                              fontSize: 14.5,
                              color: "var(--color-link)",
                              textDecoration: "none",
                            }}
                          >
                            {q.title}
                          </Link>
                          <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap" }}>
                            <Pill>{q.status}</Pill>
                            <Pill>{q.dialect}</Pill>
                            <Pill>{q.variantCount} chat variants</Pill>
                          </div>
                        </div>
                        <div style={{ textAlign: "right", flexShrink: 0, fontSize: 13, fontWeight: 600 }}>
                          {q.upvotes} votes
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </Card>
            )}

            {activeTab === "rlvr" && (
              <Card>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong style={{ fontSize: 15, color: "var(--color-text-heading)" }}>
                    Linked RLVR Tasks &amp; Verification Queries
                  </strong>
                  <Link to="/rlvr" style={{ fontSize: 13, color: "var(--color-link)" }}>
                    Open RLVR Hub
                  </Link>
                </div>
                {rlvrTasks.length === 0 ? (
                  <div style={{ fontSize: 13.5, color: "var(--color-text-secondary)" }}>
                    No RLVR tasks linked directly yet. Promote a verified Q&amp;A thread or add a{" "}
                    <code>{"{{rlvr:...}}"}</code> transclusion.
                  </div>
                ) : (
                  rlvrTasks.map((task) => (
                    <div
                      key={task.id}
                      style={{
                        padding: 12,
                        borderRadius: 10,
                        border: "1px solid var(--color-border)",
                        background: "var(--color-bg-secondary)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <strong style={{ fontSize: 14 }}>{task.title}</strong>
                        <div style={{ display: "flex", gap: 6 }}>
                          <Pill>{task.dialect}</Pill>
                          {task.split && <Pill>{task.split}</Pill>}
                        </div>
                      </div>
                      {task.prompt && (
                        <p style={{ margin: "6px 0 0", fontSize: 13, color: "var(--color-text-secondary)" }}>
                          {task.prompt}
                        </p>
                      )}
                      {task.gateSummary && (
                        <div style={{ marginTop: 6, fontSize: 12, color: "var(--color-success-fg)" }}>
                          <ShieldCheckIcon size={12} /> {task.gateSummary}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </Card>
            )}

            {activeTab === "talk" && (
              <Card>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 10,
                  }}
                >
                  <div>
                    <strong style={{ fontSize: 15, color: "var(--color-text-heading)" }}>
                      Talk, Peer Review &amp; ECO History
                    </strong>
                    <div style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
                      Editorial discussions (<code>wiki-talk</code>), linked Q&amp;A threads, and Space ECO proposals
                      for <code>{article.slug}</code>
                    </div>
                  </div>
                  <SecondaryButton type="button" onClick={() => openEditModal("edit-article")}>
                    <GitBranchIcon size={13} />
                    Open New ECO Proposal
                  </SecondaryButton>
                </div>

                <form
                  onSubmit={handlePostTalkEntry}
                  style={{
                    padding: 14,
                    borderRadius: 10,
                    border: "1px solid var(--color-border-default)",
                    background: "var(--color-bg-secondary)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 10,
                  }}
                >
                  <strong style={{ fontSize: 13.5, color: "var(--color-text-heading)" }}>
                    Start a Talk Discussion
                  </strong>
                  <div>
                    <FieldLabel htmlFor="wiki-talk-title">Discussion Topic</FieldLabel>
                    <Input
                      id="wiki-talk-title"
                      value={talkTitle}
                      onChange={(e) => setTalkTitle(e.target.value)}
                      required
                      placeholder="e.g. Clarify sign convention in back-calculation proof"
                    />
                  </div>
                  <div>
                    <FieldLabel htmlFor="wiki-talk-body">Comment / Review Note (Markdown &amp; LaTeX)</FieldLabel>
                    <Textarea
                      id="wiki-talk-body"
                      rows={3}
                      value={talkBodyMd}
                      onChange={(e) => setTalkBodyMd(e.target.value)}
                      required
                      placeholder="Discuss derivations, notation consistency, missing citations, or proposed ECOs..."
                    />
                  </div>
                  <div style={{ display: "flex", justifyContent: "flex-end" }}>
                    <PrimaryButton type="submit" disabled={talkSubmitting}>
                      <CommentDiscussionIcon size={13} />
                      {talkSubmitting ? "Posting..." : "Post Talk Entry"}
                    </PrimaryButton>
                  </div>
                </form>

                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <RailHeading style={{ marginBottom: 0 }}>Discussion Threads ({talkThreads.length})</RailHeading>
                  {qaLoading ? (
                    <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>Loading discussions...</div>
                  ) : talkThreads.length === 0 ? (
                    <div style={{ fontSize: 13.5, color: "var(--color-text-secondary)" }}>
                      No discussion threads recorded for this article yet. Start one above.
                    </div>
                  ) : (
                    talkThreads.map((q) => {
                      const isTalkTag = Array.isArray(q.tags) && q.tags.includes("wiki-talk");
                      return (
                        <div
                          key={q.id}
                          style={{
                            padding: 12,
                            borderRadius: 10,
                            border: "1px solid var(--color-border)",
                            background: "var(--color-bg-secondary)",
                            display: "flex",
                            flexDirection: "column",
                            gap: 6,
                          }}
                        >
                          <div
                            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}
                          >
                            <Link
                              to={`/qa/${q.id}`}
                              style={{
                                fontWeight: 600,
                                fontSize: 14,
                                color: "var(--color-link)",
                                textDecoration: "none",
                              }}
                            >
                              {q.title}
                            </Link>
                            <span style={{ fontSize: 12, color: "var(--color-text-muted)", flexShrink: 0 }}>
                              {q.upvotes} votes
                            </span>
                          </div>
                          {q.bodyMd && (
                            <div style={{ fontSize: 13, color: "var(--color-text-secondary)", lineHeight: 1.5 }}>
                              {q.bodyMd.length > 240 ? `${q.bodyMd.slice(0, 240)}...` : q.bodyMd}
                            </div>
                          )}
                          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                            {isTalkTag && (
                              <Pill
                                style={{
                                  background: "var(--color-accent-subtle)",
                                  borderColor: "var(--color-accent-blue-border)",
                                  color: "var(--color-accent-fg)",
                                }}
                              >
                                wiki-talk
                              </Pill>
                            )}
                            <Pill>{q.status}</Pill>
                            <Pill>{q.dialect}</Pill>
                            {q.createdAt && (
                              <span style={{ fontSize: 11.5, color: "var(--color-text-muted)" }}>{q.createdAt}</span>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <RailHeading style={{ marginBottom: 0 }}>ECO &amp; Review Notes ({talkNotes.length})</RailHeading>
                  {talkNotes.length === 0 ? (
                    <div style={{ fontSize: 13.5, color: "var(--color-text-secondary)" }}>
                      No review notes or open ECO proposals recorded for this article yet.
                    </div>
                  ) : (
                    talkNotes.map((note) => (
                      <div
                        key={note.id}
                        style={{
                          padding: 12,
                          borderRadius: 10,
                          border: "1px solid var(--color-border)",
                          background: "var(--color-bg-secondary)",
                        }}
                      >
                        <div
                          style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, marginBottom: 4 }}
                        >
                          <strong>{note.author ?? "Reviewer"}</strong>
                          <span style={{ color: "var(--color-text-muted)" }}>{note.createdAt}</span>
                        </div>
                        <div style={{ fontSize: 13.5 }}>{note.message}</div>
                        {(note.ecoNumber || note.branchName) && (
                          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                            {note.ecoNumber && <Pill>ECO #{note.ecoNumber}</Pill>}
                            {note.branchName && <Pill>{note.branchName}</Pill>}
                            {note.status && <Pill>{note.status}</Pill>}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </Card>
            )}

            {activeTab === "history" && (
              <Card>
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: 8,
                  }}
                >
                  <strong style={{ fontSize: 15, color: "var(--color-text-heading)" }}>
                    Provenance &amp; Transclusion Dependency Graph
                  </strong>
                  <MirrorLink href={botMirrorHref} target="_blank" rel="noopener noreferrer">
                    <CodeIcon size={12} />
                    Bot Mirror: {botMirrorHref}
                  </MirrorLink>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
                  <Pill>Commit SHA: {article.commitSha}</Pill>
                  <Pill>Content SHA256: {shortSha(article.contentSha256)}</Pill>
                  <Pill>File: {article.filePath}</Pill>
                  <Pill>Updated: {article.updatedAt}</Pill>
                </div>

                <div style={{ overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.5 }}>
                    <thead>
                      <tr style={{ background: "var(--color-table-header-bg)" }}>
                        <th style={{ padding: 8, border: "1px solid var(--color-table-border)", textAlign: "left" }}>
                          Kind
                        </th>
                        <th style={{ padding: 8, border: "1px solid var(--color-table-border)", textAlign: "left" }}>
                          Ref
                        </th>
                        <th style={{ padding: 8, border: "1px solid var(--color-table-border)", textAlign: "left" }}>
                          Source Space
                        </th>
                        <th style={{ padding: 8, border: "1px solid var(--color-table-border)", textAlign: "left" }}>
                          Commit
                        </th>
                        <th style={{ padding: 8, border: "1px solid var(--color-table-border)", textAlign: "left" }}>
                          Split / License
                        </th>
                        <th style={{ padding: 8, border: "1px solid var(--color-table-border)", textAlign: "left" }}>
                          Status
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {resolvedTransclusions.length === 0 ? (
                        <tr>
                          <td
                            colSpan={6}
                            style={{
                              padding: 10,
                              border: "1px solid var(--color-table-border)",
                              color: "var(--color-text-muted)",
                            }}
                          >
                            No cross-space transclusion dependencies declared in this article.
                          </td>
                        </tr>
                      ) : (
                        resolvedTransclusions.map((tr, idx) => (
                          <tr key={idx}>
                            <td style={{ padding: 8, border: "1px solid var(--color-table-border)" }}>
                              {tr.directive.kind}
                            </td>
                            <td
                              style={{
                                padding: 8,
                                border: "1px solid var(--color-table-border)",
                                fontFamily: "var(--font-mono)",
                              }}
                            >
                              {tr.directive.ref}
                              {tr.directive.anchor ? `#${tr.directive.anchor}` : ""}
                            </td>
                            <td style={{ padding: 8, border: "1px solid var(--color-table-border)" }}>
                              {tr.sourceSpace ?? "—"}
                            </td>
                            <td
                              style={{
                                padding: 8,
                                border: "1px solid var(--color-table-border)",
                                fontFamily: "var(--font-mono)",
                              }}
                            >
                              {shortSha(tr.commitSha)}
                            </td>
                            <td style={{ padding: 8, border: "1px solid var(--color-table-border)" }}>
                              {tr.resolvedSplit ?? "—"} · {tr.resolvedLicense ?? "—"}
                            </td>
                            <td style={{ padding: 8, border: "1px solid var(--color-table-border)" }}>{tr.status}</td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                <div>
                  <RailHeading style={{ marginTop: 8 }}>Backlinks ({backlinks.length})</RailHeading>
                  {backlinks.length === 0 ? (
                    <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>No backlinks indexed yet.</div>
                  ) : (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {backlinks.map((b) => (
                        <Link
                          key={`${b.domain}:${b.slug}`}
                          to={`/wiki/${b.domain}/${b.slug}`}
                          style={{ textDecoration: "none" }}
                        >
                          <Pill>
                            <LinkIcon size={11} />
                            {b.title} ({b.domain})
                          </Pill>
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              </Card>
            )}
          </CenterPane>

          {/* Right Infobox Card */}
          <InfoboxCard aria-label="Article infobox">
            <InfoboxTitle>
              <span>Article Infobox</span>
              <TierBadge $tier={article.tier}>{TIER_LABELS[article.tier]}</TierBadge>
            </InfoboxTitle>

            <InfoboxRow>
              <InfoboxLabel>Domain Space</InfoboxLabel>
              <InfoboxValue>
                {article.spaceNamespace && article.spaceSlug ? (
                  <Link
                    to={`/spaces/${article.spaceNamespace}/${article.spaceSlug}`}
                    style={{ color: "var(--color-link)" }}
                  >
                    @{article.spaceNamespace}/{article.spaceSlug}
                  </Link>
                ) : (
                  article.domain
                )}
              </InfoboxValue>
            </InfoboxRow>

            <InfoboxRow>
              <InfoboxLabel>Commit SHA</InfoboxLabel>
              <InfoboxValue style={{ fontFamily: "var(--font-mono)" }}>{shortSha(article.commitSha)}</InfoboxValue>
            </InfoboxRow>

            <InfoboxRow>
              <InfoboxLabel>License</InfoboxLabel>
              <InfoboxValue>
                <Pill>{article.license}</Pill>
              </InfoboxValue>
            </InfoboxRow>

            <InfoboxRow>
              <InfoboxLabel>Token Count</InfoboxLabel>
              <InfoboxValue>{article.tokenCount.toLocaleString()}</InfoboxValue>
            </InfoboxRow>

            <InfoboxRow>
              <InfoboxLabel>Density Score</InfoboxLabel>
              <InfoboxValue>{article.densityScore.toFixed(2)}</InfoboxValue>
            </InfoboxRow>

            <InfoboxRow>
              <InfoboxLabel>Corpus Split</InfoboxLabel>
              <InfoboxValue>
                <Pill>{article.split}</Pill>
              </InfoboxValue>
            </InfoboxRow>

            <InfoboxRow>
              <InfoboxLabel>Citations</InfoboxLabel>
              <InfoboxValue>{article.citations?.length ?? 0}</InfoboxValue>
            </InfoboxRow>

            <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 10 }}>
              <RailHeading>Backlinks ({backlinks.length})</RailHeading>
              {backlinks.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>None yet</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {backlinks.slice(0, 8).map((b) => (
                    <Link
                      key={`${b.domain}:${b.slug}`}
                      to={`/wiki/${b.domain}/${b.slug}`}
                      style={{ fontSize: 12.5, color: "var(--color-link)", textDecoration: "none" }}
                    >
                      → {b.title}
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </InfoboxCard>
        </ThreeColLayout>
      )}

      {renderEditModal()}
      {renderReportIssueModal()}
    </PageShell>
  );
};

export default WikiArticlePage;
