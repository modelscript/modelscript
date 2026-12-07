// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BookIcon,
  CheckCircleFillIcon,
  CodeIcon,
  CommentDiscussionIcon,
  GitCommitIcon,
  PlusIcon,
  SearchIcon,
  ShieldCheckIcon,
  SparklesFillIcon,
  TriangleUpIcon,
  XIcon,
} from "@primer/octicons-react";
import React, { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import styled from "styled-components";
import { api, getCsrfHeaders } from "../api/client";
import { useToast } from "../components/ToastContext";
import { useFeatureFlag } from "../FeatureFlagContext";
import { usePageTitle } from "../util/title";

type QaStatus = "open" | "answered" | "verified" | "graduated";
type CorpusSplit = "pretrain" | "sft" | "rlvr-train" | "rlvr-eval-heldout";
type QaSortOption = "votes" | "variants" | "newest" | "unanswered";

interface QaThreadItem {
  id: string;
  wikiSlug: string | null;
  domain: string;
  spaceId: string | null;
  title: string;
  bodyMd: string;
  mreCode: string | null;
  dialect: string;
  tags: string[];
  status: QaStatus;
  acceptedAnswerId: string | null;
  graduatedCommitSha: string | null;
  graduatedEcoId: string | null;
  authorId: number | null;
  upvotes: number;
  variantCount: number;
  answerCount?: number;
  split: CorpusSplit;
  sourceModels: string[];
  createdAt: string;
  updatedAt: string;
}

interface QaListResponse {
  threads?: QaThreadItem[];
  items?: QaThreadItem[];
  total?: number;
}

const DOMAIN_OPTIONS = [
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

const DIALECT_OPTIONS = ["all", "modelica", "sysml2", "spice", "scad", "urdf", "epanet", "psse", "owl2"];

const SORT_TABS: Array<{ id: QaSortOption; label: string }> = [
  { id: "votes", label: "Most Voted" },
  { id: "variants", label: "Most Chat Variants" },
  { id: "newest", label: "Newest" },
  { id: "unanswered", label: "Unanswered" },
];

function getApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const maybe = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
    if (maybe.response?.data?.error) return maybe.response.data.error;
    if (maybe.response?.data?.message) return maybe.response.data.message;
    if (maybe.message) return maybe.message;
  }
  return fallback;
}

function stripMarkdownPreview(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/[#*_`>$]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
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

const HeaderBanner = styled.header`
  padding: 20px 24px;
  border-radius: 14px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 18px;
`;

const PrimaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--color-accent-primary);
  color: var(--color-fg-on-emphasis);
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  transition: filter 0.15s ease;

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
  padding: 7px 13px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-btn-secondary-bg);
  color: var(--color-btn-secondary-text);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--surface-row-hover);
  }
`;

const FilterBar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-bottom: 14px;
`;

const SearchWrap = styled.div`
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
  font-size: 13px;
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

const ToggleChip = styled.button<{ $active: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: 8px;
  border: 1px solid ${(p) => (p.$active ? "var(--status-verified-border)" : "var(--color-border-default)")};
  background: ${(p) => (p.$active ? "var(--color-success-subtle)" : "var(--color-bg-secondary)")};
  color: ${(p) => (p.$active ? "var(--color-success-fg)" : "var(--color-text-secondary)")};
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
`;

const SortTabStrip = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--color-border);
  margin-bottom: 16px;
`;

const SortTabs = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
`;

const SortTab = styled.button<{ $active: boolean }>`
  padding: 9px 14px;
  border: none;
  border-bottom: 2px solid ${(p) => (p.$active ? "var(--color-accent-primary)" : "transparent")};
  background: transparent;
  color: ${(p) => (p.$active ? "var(--color-text-heading)" : "var(--color-text-secondary)")};
  font-size: 13.5px;
  font-weight: ${(p) => (p.$active ? 600 : 500)};
  cursor: pointer;

  &:hover {
    color: var(--color-text-heading);
    background: var(--surface-row-hover);
  }
`;

const ThreadList = styled.div`
  display: flex;
  flex-direction: column;
  gap: 12px;
`;

const ThreadCard = styled.article`
  display: grid;
  grid-template-columns: 112px minmax(0, 1fr);
  gap: 16px;
  padding: 16px 18px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    border-color: var(--color-border-strong);
    background: var(--color-bg-card-hover);
  }

  @media (max-width: 640px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const MetricsCol = styled.div`
  display: flex;
  flex-direction: column;
  gap: 7px;
  align-items: stretch;

  @media (max-width: 640px) {
    flex-direction: row;
    flex-wrap: wrap;
  }
`;

const MetricBox = styled.div<{ $tone?: "verified" | "accent" | "neutral" }>`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 9px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid
    ${(p) =>
      p.$tone === "verified"
        ? "var(--status-verified-border)"
        : p.$tone === "accent"
          ? "var(--color-accent-blue-border)"
          : "var(--color-border)"};
  background: ${(p) =>
    p.$tone === "verified"
      ? "var(--color-success-subtle)"
      : p.$tone === "accent"
        ? "var(--color-accent-subtle)"
        : "var(--color-bg-secondary)"};
  color: ${(p) =>
    p.$tone === "verified"
      ? "var(--color-success-fg)"
      : p.$tone === "accent"
        ? "var(--color-accent-fg)"
        : "var(--color-text-secondary)"};
`;

const Pill = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  background: var(--color-badge-bg);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
`;

const WikiConceptPill = styled(Link)`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  background: var(--color-accent-subtle);
  border: 1px solid var(--color-accent-blue-border);
  color: var(--color-accent-fg);
  text-decoration: none;

  &:hover {
    text-decoration: underline;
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
  max-width: 720px;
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

export const QaPortalPage: React.FC = () => {
  usePageTitle("Engineering Q&A Portal");
  const hasEncyclopedia = useFeatureFlag("encyclopedia");
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();

  const [domain, setDomain] = useState(searchParams.get("domain") || "all");
  const [dialect, setDialect] = useState(searchParams.get("dialect") || "all");
  const [status, setStatus] = useState<string>(searchParams.get("status") || "all");
  const [verifiedOnly, setVerifiedOnly] = useState(searchParams.get("verifiedOnly") === "true");
  const [search, setSearch] = useState(searchParams.get("q") || "");
  const [sort, setSort] = useState<QaSortOption>((searchParams.get("sort") as QaSortOption) || "votes");

  const [threads, setThreads] = useState<QaThreadItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Ask Question Modal
  const [askOpen, setAskOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newDomain, setNewDomain] = useState("modelica");
  const [newDialect, setNewDialect] = useState("modelica");
  const [newWikiSlug, setNewWikiSlug] = useState("");
  const [newTags, setNewTags] = useState("");
  const [newBodyMd, setNewBodyMd] = useState("");
  const [newMreCode, setNewMreCode] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const loadThreads = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<QaListResponse | QaThreadItem[]>("/qa", {
        params: {
          domain: domain !== "all" ? domain : undefined,
          dialect: dialect !== "all" ? dialect : undefined,
          status: status !== "all" ? status : undefined,
          verifiedOnly: verifiedOnly ? "true" : undefined,
          search: search.trim() || undefined,
          q: search.trim() || undefined,
          sort,
        },
      });
      const data = res.data;
      const list = Array.isArray(data) ? data : (data.threads ?? data.items ?? []);
      setThreads(list);
    } catch (err) {
      setError(getApiErrorMessage(err, "Failed to load Q&A threads."));
    } finally {
      setLoading(false);
    }
  }, [domain, dialect, status, verifiedOnly, search, sort]);

  useEffect(() => {
    void loadThreads();
  }, [loadThreads]);

  useEffect(() => {
    const next = new URLSearchParams();
    if (domain !== "all") next.set("domain", domain);
    if (dialect !== "all") next.set("dialect", dialect);
    if (status !== "all") next.set("status", status);
    if (verifiedOnly) next.set("verifiedOnly", "true");
    if (search.trim()) next.set("q", search.trim());
    if (sort !== "votes") next.set("sort", sort);
    setSearchParams(next, { replace: true });
  }, [domain, dialect, status, verifiedOnly, search, sort, setSearchParams]);

  const handleAskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newBodyMd.trim()) return;
    setSubmitting(true);
    try {
      const parsedTags = newTags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const res = await api.post<{ thread?: QaThreadItem; id?: string }>(
        "/qa",
        {
          title: newTitle.trim(),
          domain: newDomain.trim(),
          dialect: newDialect,
          wikiSlug: newWikiSlug.trim() || null,
          tags: parsedTags,
          bodyMd: newBodyMd.trim(),
          mreCode: newMreCode.trim() || null,
        },
        { headers: getCsrfHeaders() },
      );
      const createdId = res.data?.thread?.id ?? res.data?.id;
      toast.success("Question posted to the Engineering Q&A Portal.");
      setAskOpen(false);
      setNewTitle("");
      setNewBodyMd("");
      setNewMreCode("");
      setNewTags("");
      setNewWikiSlug("");
      if (createdId) {
        navigate(`/qa/${createdId}`);
      } else {
        void loadThreads();
      }
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to create Q&A thread."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <PageShell>
      <HeaderBanner>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
            <CommentDiscussionIcon size={22} />
            <h1 style={{ margin: 0, fontSize: 24, color: "var(--color-text-heading)" }}>Engineering Q&amp;A Portal</h1>
          </div>
          <p style={{ margin: 0, fontSize: 14, color: "var(--color-text-secondary)", maxWidth: 680 }}>
            Compiler-verified solutions, formal gate certificates, branched follow-ups, and clustered chat episodes
            ready for SFT, DPO, and RLVR graduation.
          </p>
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          {hasEncyclopedia && (
            <Link to="/wiki" style={{ textDecoration: "none" }}>
              <SecondaryButton type="button">
                <BookIcon size={14} />
                Encyclopedia
              </SecondaryButton>
            </Link>
          )}
          <PrimaryButton type="button" onClick={() => setAskOpen(true)}>
            <PlusIcon size={14} />
            Ask Question
          </PrimaryButton>
        </div>
      </HeaderBanner>

      <FilterBar>
        <SearchWrap>
          <SearchIcon size={15} />
          <Input
            style={{ paddingLeft: 34 }}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search questions, error codes (M3003, DAE index), or symbols..."
            aria-label="Search Q&A threads"
          />
        </SearchWrap>
        <Select value={domain} onChange={(e) => setDomain(e.target.value)} aria-label="Filter by domain">
          {DOMAIN_OPTIONS.map((d) => (
            <option key={d} value={d}>
              {d === "all" ? "All Domains" : d}
            </option>
          ))}
        </Select>
        <Select value={dialect} onChange={(e) => setDialect(e.target.value)} aria-label="Filter by dialect">
          {DIALECT_OPTIONS.map((d) => (
            <option key={d} value={d}>
              {d === "all" ? "All Dialects" : d}
            </option>
          ))}
        </Select>
        <Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
          <option value="all">All Statuses</option>
          <option value="open">Open</option>
          <option value="answered">Answered</option>
          <option value="verified">Compiler Verified</option>
          <option value="graduated">Graduated to Git</option>
        </Select>
        <ToggleChip
          type="button"
          $active={verifiedOnly}
          onClick={() => setVerifiedOnly((v) => !v)}
          aria-pressed={verifiedOnly}
        >
          <ShieldCheckIcon size={14} />
          Verified Only
        </ToggleChip>
      </FilterBar>

      <SortTabStrip>
        <SortTabs role="tablist" aria-label="Sort Q&A threads">
          {SORT_TABS.map((tab) => (
            <SortTab key={tab.id} type="button" role="tab" $active={sort === tab.id} onClick={() => setSort(tab.id)}>
              {tab.label}
            </SortTab>
          ))}
        </SortTabs>
        <span style={{ fontSize: 12.5, color: "var(--color-text-muted)", paddingBottom: 6 }}>
          {threads.length} {threads.length === 1 ? "thread" : "threads"}
        </span>
      </SortTabStrip>

      {error && (
        <div
          style={{
            padding: 14,
            borderRadius: 10,
            border: "1px solid var(--status-danger-border)",
            background: "var(--status-danger-bg)",
            color: "var(--status-danger-fg)",
            marginBottom: 14,
            fontSize: 13.5,
          }}
        >
          {error}
        </div>
      )}

      {loading ? (
        <div style={{ padding: 24, textAlign: "center", color: "var(--color-text-muted)" }}>
          Loading Q&amp;A threads...
        </div>
      ) : threads.length === 0 ? (
        <div
          style={{
            padding: 28,
            borderRadius: 12,
            border: "1px solid var(--color-border)",
            background: "var(--color-bg-card)",
            textAlign: "center",
          }}
        >
          <strong style={{ display: "block", fontSize: 15, marginBottom: 6 }}>No Q&amp;A threads match</strong>
          <span style={{ fontSize: 13.5, color: "var(--color-text-secondary)" }}>
            Try adjusting your filters or ask a new question with a Minimal Reproducible Example.
          </span>
        </div>
      ) : (
        <ThreadList>
          {threads.map((t) => {
            const isVerified = t.status === "verified" || t.status === "graduated";
            return (
              <ThreadCard key={t.id}>
                <MetricsCol>
                  <MetricBox>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <TriangleUpIcon size={13} />
                      Votes
                    </span>
                    <span>{t.upvotes}</span>
                  </MetricBox>
                  <MetricBox $tone={isVerified ? "verified" : "neutral"}>
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      {isVerified && <CheckCircleFillIcon size={12} />}
                      {t.status}
                    </span>
                    {typeof t.answerCount === "number" && <span>{t.answerCount}</span>}
                  </MetricBox>
                  <MetricBox $tone={t.variantCount > 0 ? "accent" : "neutral"}>
                    <span>Variants</span>
                    <span>{t.variantCount}</span>
                  </MetricBox>
                </MetricsCol>

                <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                    <Link
                      to={`/qa/${t.id}`}
                      style={{
                        fontSize: 16.5,
                        fontWeight: 700,
                        color: "var(--color-link)",
                        textDecoration: "none",
                        lineHeight: 1.35,
                      }}
                    >
                      {t.title}
                    </Link>
                    {t.graduatedCommitSha && (
                      <Pill title={`Graduated commit ${t.graduatedCommitSha}`}>
                        <GitCommitIcon size={11} />
                        {t.graduatedCommitSha.slice(0, 7)}
                      </Pill>
                    )}
                  </div>

                  <div style={{ fontSize: 13.5, color: "var(--color-text-secondary)", lineHeight: 1.5 }}>
                    {stripMarkdownPreview(t.bodyMd)}
                  </div>

                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 2 }}>
                    <Pill>{t.domain}</Pill>
                    <Pill>
                      <CodeIcon size={11} />
                      {t.dialect}
                    </Pill>
                    {hasEncyclopedia && t.wikiSlug && (
                      <WikiConceptPill to={`/wiki/${t.domain}/${t.wikiSlug}`}>
                        <BookIcon size={11} />
                        wiki/{t.wikiSlug}
                      </WikiConceptPill>
                    )}
                    {t.sourceModels?.map((model) => (
                      <Pill key={model}>
                        <SparklesFillIcon size={10} />
                        {model}
                      </Pill>
                    ))}
                    {t.tags?.map((tag) => (
                      <Pill key={tag}>#{tag}</Pill>
                    ))}
                    <span style={{ marginLeft: "auto", fontSize: 11.5, color: "var(--color-text-muted)" }}>
                      {new Date(t.createdAt).toLocaleDateString()}
                    </span>
                  </div>
                </div>
              </ThreadCard>
            );
          })}
        </ThreadList>
      )}

      {askOpen && (
        <ModalOverlay onClick={() => setAskOpen(false)}>
          <ModalDialog onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Ask Question">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <h2 style={{ margin: 0, fontSize: 18, color: "var(--color-text-heading)" }}>
                Ask an Engineering Question
              </h2>
              <SecondaryButton type="button" onClick={() => setAskOpen(false)} aria-label="Close">
                <XIcon size={14} />
              </SecondaryButton>
            </div>

            <form onSubmit={handleAskSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div>
                <FieldLabel htmlFor="qa-new-title">Question Title</FieldLabel>
                <Input
                  id="qa-new-title"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  required
                  placeholder="e.g. Resolving M3003 plug-compatibility error on ThermoFluid HeatPort"
                />
              </div>

              <FormGrid>
                <div>
                  <FieldLabel htmlFor="qa-new-domain">Domain</FieldLabel>
                  <Input
                    id="qa-new-domain"
                    value={newDomain}
                    onChange={(e) => setNewDomain(e.target.value)}
                    required
                    placeholder="modelica"
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="qa-new-dialect">Dialect</FieldLabel>
                  <Select id="qa-new-dialect" value={newDialect} onChange={(e) => setNewDialect(e.target.value)}>
                    {DIALECT_OPTIONS.filter((d) => d !== "all").map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <FieldLabel htmlFor="qa-new-wiki">Linked Wiki Slug (optional)</FieldLabel>
                  <Input
                    id="qa-new-wiki"
                    value={newWikiSlug}
                    onChange={(e) => setNewWikiSlug(e.target.value)}
                    placeholder="e.g. pantelides-index-reduction"
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="qa-new-tags">Tags (comma-separated)</FieldLabel>
                  <Input
                    id="qa-new-tags"
                    value={newTags}
                    onChange={(e) => setNewTags(e.target.value)}
                    placeholder="dae, connectors, M3003"
                  />
                </div>
              </FormGrid>

              <div>
                <FieldLabel htmlFor="qa-new-body">Question Body (Markdown &amp; LaTeX)</FieldLabel>
                <Textarea
                  id="qa-new-body"
                  rows={5}
                  value={newBodyMd}
                  onChange={(e) => setNewBodyMd(e.target.value)}
                  required
                  placeholder="Include compiler diagnostics, physical assumptions, and expected steady-state or transient behavior..."
                />
              </div>

              <div>
                <FieldLabel htmlFor="qa-new-mre">Minimal Reproducible Example (MRE Code)</FieldLabel>
                <Textarea
                  id="qa-new-mre"
                  rows={6}
                  style={{ fontFamily: "var(--font-mono)" }}
                  value={newMreCode}
                  onChange={(e) => setNewMreCode(e.target.value)}
                  placeholder="model BrokenConnector\n  ...\nend BrokenConnector;"
                />
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
                <SecondaryButton type="button" onClick={() => setAskOpen(false)}>
                  Cancel
                </SecondaryButton>
                <PrimaryButton type="submit" disabled={submitting}>
                  <PlusIcon size={14} />
                  {submitting ? "Posting..." : "Publish Question"}
                </PrimaryButton>
              </div>
            </form>
          </ModalDialog>
        </ModalOverlay>
      )}
    </PageShell>
  );
};

export default QaPortalPage;
