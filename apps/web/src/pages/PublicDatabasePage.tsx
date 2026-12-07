// SPDX-License-Identifier: AGPL-3.0-or-later

import { formatBytes } from "@modelscript/editor/internal/format";
import {
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadIcon,
  GraphIcon,
  InfoIcon,
  LockIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "@primer/octicons-react";
import { useCallback, useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import styledImport from "styled-components";
import { getPublicAnalytics, type PublicAnalyticsSummary } from "../api/admin";
import api from "../api/client";
import { AnalyticsDashboardView } from "../components/analytics/AnalyticsDashboardView";
import { usePageTitle } from "../util/title";

const styled: typeof styledImport = (styledImport as { default?: typeof styledImport }).default ?? styledImport;

interface PublicSnapshotItem {
  fileName: string;
  sizeBytes: number;
  createdAt: string;
  sha256: string;
  downloadUrl?: string;
  sha256Url?: string;
}

interface PublicDbStatusResponse {
  enabled: boolean;
  retentionDays: number;
  intervalHours: number;
  latestSnapshot: PublicSnapshotItem | null;
  snapshotCount: number;
  schemaGuard: {
    passed: boolean;
    checkedAt: string;
    violationCount: number;
  };
  cdnBaseUrl: string | null;
}

const PageContainer = styled.div`
  width: 100%;
  max-width: none;
  margin: 0;
  padding: 28px 28px 72px;
  box-sizing: border-box;
  color: var(--color-text-primary);
`;

const Header = styled.header`
  margin-bottom: 24px;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--color-border);
`;

const TitleRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-bottom: 8px;
`;

const Title = styled.h1`
  margin: 0;
  font-size: 26px;
  font-weight: 700;
  color: var(--color-text-heading);
`;

const StatusPill = styled.span<{ $active: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 9999px;
  font-size: 12px;
  font-weight: 600;
  border: 1px solid ${(props) => (props.$active ? "rgba(34, 197, 94, 0.35)" : "var(--color-border)")};
  background: ${(props) => (props.$active ? "rgba(34, 197, 94, 0.12)" : "var(--color-canvas-subtle)")};
  color: ${(props) => (props.$active ? "#22c55e" : "var(--color-text-muted)")};
`;

const Subtitle = styled.p`
  margin: 0;
  font-size: 14.5px;
  line-height: 1.55;
  color: var(--color-text-muted);
`;

const Card = styled.section`
  background: var(--color-bg-card);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 20px;
  margin-bottom: 20px;
`;

const CardTitle = styled.h2`
  margin: 0 0 12px;
  font-size: 16px;
  font-weight: 600;
  color: var(--color-text-heading);
  display: flex;
  align-items: center;
  gap: 8px;
`;

const HeroActions = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 14px;
`;

const PrimaryButton = styled.a`
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 16px;
  border-radius: 8px;
  font-size: 14px;
  font-weight: 600;
  text-decoration: none;
  background: #0ea5e9;
  color: #ffffff;
  transition: opacity 0.15s ease;

  &:hover {
    opacity: 0.92;
    text-decoration: none;
  }
`;

const SecondaryLink = styled.a`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 9px 14px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 600;
  text-decoration: none;
  border: 1px solid var(--color-border);
  background: var(--color-canvas-subtle);
  color: var(--color-text-primary);

  &:hover {
    border-color: var(--color-accent-cyan, #06b6d4);
    text-decoration: none;
  }
`;

const CodeBlock = styled.pre`
  margin: 12px 0 0;
  padding: 14px 16px;
  border-radius: 8px;
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.5;
  overflow-x: auto;
  color: var(--color-text-primary);
`;

const Table = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;

  th,
  td {
    text-align: left;
    padding: 10px 8px;
    border-bottom: 1px solid var(--color-border);
  }

  th {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--color-text-muted);
  }
`;

const Mono = styled.code`
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
`;

const IconButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text-muted);
  cursor: pointer;
  font-size: 12px;

  &:hover {
    color: var(--color-text-primary);
    border-color: var(--color-accent-cyan, #06b6d4);
  }
`;

const MetaGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
  margin-top: 12px;
`;

const MetaItem = styled.div`
  padding: 12px;
  border-radius: 8px;
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border);
`;

const MetaLabel = styled.div`
  font-size: 12px;
  color: var(--color-text-muted);
  margin-bottom: 4px;
`;

const MetaValue = styled.div`
  font-size: 15px;
  font-weight: 600;
  color: var(--color-text-heading);
`;

const GuaranteeList = styled.ul`
  margin: 0;
  padding-left: 20px;
  display: grid;
  gap: 8px;
  font-size: 14px;
  line-height: 1.5;
  color: var(--color-text-primary);
`;

const TabBar = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 20px;
  border-bottom: 1px solid var(--color-border);
  padding-bottom: 12px;
  flex-wrap: wrap;
`;

const TabLink = styled(Link)<{ $active: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 14px;
  border-radius: 8px;
  font-size: 13.5px;
  font-weight: 600;
  text-decoration: none;
  border: 1px solid ${(props) => (props.$active ? "var(--color-accent-cyan, #06b6d4)" : "var(--color-border)")};
  background: ${(props) => (props.$active ? "rgba(6, 182, 212, 0.14)" : "var(--color-canvas-subtle)")};
  color: ${(props) => (props.$active ? "var(--color-text-heading)" : "var(--color-text-muted)")};

  &:hover {
    text-decoration: none;
    color: var(--color-text-heading);
    border-color: var(--color-accent-cyan, #06b6d4);
  }
`;

const ANALYTICS_EXPORT_TABLES: ReadonlyArray<{ key: string; label: string; description: string }> = [
  {
    key: "page_views_daily",
    label: "Page Views Daily",
    description: "Daily human views and per-page uniques by route",
  },
  {
    key: "site_traffic_daily",
    label: "Site Traffic Daily",
    description: "Daily site-wide uniques and human/bot/automated split",
  },
  {
    key: "page_location_stats_daily",
    label: "Page Locations Daily",
    description: "k-anonymized ISO country/region view aggregates",
  },
  {
    key: "page_referrers_daily",
    label: "Page Referrers Daily",
    description: "Normalized external referrer hostnames (no paths)",
  },
  {
    key: "package_downloads_daily",
    label: "Package Downloads Daily",
    description: "Daily package tarball downloads by version",
  },
  {
    key: "commons_activity_daily",
    label: "Commons Activity Daily",
    description: "Aggregated engineering commons activity counters",
  },
  {
    key: "client_errors_daily",
    label: "Client Errors Daily",
    description: "Coarse client/WASM crash counts by class and route",
  },
];

export interface PublicDatabasePageProps {
  initialTab?: "snapshots" | "analytics" | undefined;
}

export default function PublicDatabasePage({ initialTab = "snapshots" }: PublicDatabasePageProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab: "snapshots" | "analytics" =
    location.pathname === "/stats" || new URLSearchParams(location.search).get("tab") === "analytics"
      ? "analytics"
      : initialTab;

  usePageTitle(
    activeTab === "analytics" ? "Public Open-Commons Analytics & Stats" : "Open Data & Daily Database Snapshots",
  );
  const [status, setStatus] = useState<PublicDbStatusResponse | null>(null);
  const [snapshots, setSnapshots] = useState<PublicSnapshotItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const [analytics, setAnalytics] = useState<PublicAnalyticsSummary | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [analyticsDays, setAnalyticsDays] = useState<number>(30);
  const [analyticsSurface, setAnalyticsSurface] = useState<"all" | "web" | "docs">("all");

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const statusRes = await api.get<PublicDbStatusResponse>("/public-db/status");
      setStatus(statusRes.data);
      if (statusRes.data.enabled) {
        const listRes = await api.get<{ snapshots: PublicSnapshotItem[] }>("/public-db/snapshots");
        setSnapshots(listRes.data.snapshots ?? []);
      } else {
        setSnapshots([]);
      }
    } catch {
      setError("Failed to load public database snapshot status.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadPublicAnalytics = useCallback(async () => {
    if (!status?.enabled) return;
    setAnalyticsLoading(true);
    setAnalyticsError(null);
    try {
      const summary = await getPublicAnalytics(analyticsDays, analyticsSurface);
      setAnalytics(summary);
    } catch {
      setAnalyticsError("Failed to load public open-commons analytics.");
    } finally {
      setAnalyticsLoading(false);
    }
  }, [status?.enabled, analyticsDays, analyticsSurface]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (activeTab === "analytics" && status?.enabled) {
      void loadPublicAnalytics();
    }
  }, [activeTab, status?.enabled, loadPublicAnalytics]);

  const handleCopy = useCallback((key: string, text: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(text).then(() => {
        setCopiedKey(key);
        setTimeout(() => {
          setCopiedKey((prev) => (prev === key ? null : prev));
        }, 1800);
      });
    }
  }, []);

  const origin = typeof window !== "undefined" ? window.location.origin : "https://modelscript.net";
  const latest = status?.latestSnapshot ?? snapshots[0] ?? null;
  const latestDownloadHref = latest?.downloadUrl || "/api/v1/public-db/latest.db.gz";
  const latestShaHref = latest?.sha256Url || "/api/v1/public-db/latest.db.gz.sha256";
  const cliSnippet = `curl -fLO ${origin}/api/v1/public-db/latest.db.gz
curl -fsSL ${origin}/api/v1/public-db/latest.db.gz.sha256
sha256sum -c latest.db.gz.sha256
gunzip -k ${latest?.fileName ?? "latest.db.gz"}
sqlite3 ${(latest?.fileName ?? "latest.db.gz").replace(/\.gz$/, "")} ".tables"`;

  return (
    <PageContainer>
      <Header>
        <TitleRow>
          {activeTab === "analytics" ? <GraphIcon size={26} /> : <DatabaseIcon size={26} />}
          <Title>
            {activeTab === "analytics"
              ? "Public Open-Commons Analytics & Stats"
              : "Open Data & Daily Database Snapshots"}
          </Title>
          {status && (
            <StatusPill $active={status.enabled}>
              {status.enabled ? <CheckCircleIcon size={14} /> : <LockIcon size={14} />}
              {status.enabled ? "Public-Database Mode Active" : "Private / Self-Hosted Mode"}
            </StatusPill>
          )}
        </TitleRow>
        <Subtitle>
          {activeTab === "analytics"
            ? "Transparent, cookieless, k-anonymized traffic, package downloads, referrer, and reliability statistics published under CC0-1.0."
            : "Download full, unredacted daily SQLite snapshots of this public commons instance, verified before publication by an automated zero-secret and zero-PII schema guard."}
        </Subtitle>
      </Header>

      <TabBar role="tablist" aria-label="Open Data sections">
        <TabLink
          to="/open-data"
          role="tab"
          aria-selected={activeTab === "snapshots"}
          $active={activeTab === "snapshots"}
          onClick={(e) => {
            if (location.pathname === "/open-data") {
              e.preventDefault();
              navigate("/open-data");
            }
          }}
        >
          <DatabaseIcon size={15} />
          Database Snapshots
        </TabLink>
        <TabLink to="/stats" role="tab" aria-selected={activeTab === "analytics"} $active={activeTab === "analytics"}>
          <GraphIcon size={15} />
          Live Public Analytics
        </TabLink>
      </TabBar>

      {loading && (
        <Card>
          <Subtitle>Loading public snapshot metadata...</Subtitle>
        </Card>
      )}

      {error && (
        <Card>
          <Subtitle>{error}</Subtitle>
        </Card>
      )}

      {!loading && status && !status.enabled && (
        <Card>
          <CardTitle>
            <LockIcon size={18} />
            Public Database Downloads Disabled
          </CardTitle>
          <Subtitle>
            This instance is not running in Flagship Edition (<Mono>MSX_EDITION=fe</Mono>). Raw database snapshots are
            withheld to protect private accounts, credentials, and non-public workspaces.
          </Subtitle>
        </Card>
      )}

      {!loading && status && status.enabled && activeTab === "analytics" && (
        <>
          {analyticsError && (
            <Card>
              <Subtitle>{analyticsError}</Subtitle>
            </Card>
          )}
          {analyticsLoading && !analytics ? (
            <Card>
              <Subtitle>Loading live public analytics...</Subtitle>
            </Card>
          ) : (
            <AnalyticsDashboardView
              analytics={analytics}
              analyticsDays={analyticsDays}
              setAnalyticsDays={setAnalyticsDays}
              analyticsSurface={analyticsSurface}
              setAnalyticsSurface={setAnalyticsSurface}
              isPublic
            />
          )}

          <Card>
            <CardTitle>
              <DownloadIcon size={18} />
              Standalone Analytics Exports (CC0-1.0)
            </CardTitle>
            <Subtitle style={{ marginBottom: 12 }}>
              Download individual k-anonymized analytics tables directly as CSV or JSON without unpacking the full
              SQLite database dump, or scrape sanitized Prometheus telemetry at{" "}
              <a href="/api/v1/public-db/metrics" target="_blank" rel="noopener noreferrer">
                <Mono>/api/v1/public-db/metrics</Mono>
              </a>
              .
            </Subtitle>
            <Table>
              <thead>
                <tr>
                  <th>Table</th>
                  <th>Description</th>
                  <th>Download ({analyticsDays}d)</th>
                </tr>
              </thead>
              <tbody>
                {ANALYTICS_EXPORT_TABLES.map((item) => (
                  <tr key={item.key}>
                    <td>
                      <Mono>{item.key}</Mono>
                    </td>
                    <td>{item.description}</td>
                    <td>
                      <div style={{ display: "flex", gap: 10 }}>
                        <a
                          href={`/api/v1/public-db/analytics/export?table=${item.key}&format=csv&days=${analyticsDays}`}
                          download
                        >
                          CSV
                        </a>
                        <a
                          href={`/api/v1/public-db/analytics/export?table=${item.key}&format=json&days=${analyticsDays}`}
                          download
                        >
                          JSON
                        </a>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>

          <Card>
            <CardTitle>
              <InfoIcon size={18} />
              Analytics Methodology &amp; Data Dictionary
            </CardTitle>
            <GuaranteeList>
              <li>
                <strong>Cookieless &amp; zero IP persistence:</strong> Page views use first-party beacons without
                cookies or cross-site trackers. Client IPs are never written to disk; daily unique visitor deduplication
                uses a volatile 256-bit HMAC-SHA256 salt rotated every UTC midnight in RAM.
              </li>
              <li>
                <strong>Site-wide vs. per-page uniques:</strong> <Mono>site_traffic_daily</Mono> tracks unique visitors
                across the entire surface per day, whereas <Mono>page_views_daily</Mono> tracks per-route unique reads.
              </li>
              <li>
                <strong>Small-cell k-anonymity:</strong> Regions with fewer than{" "}
                <Mono>{analytics?.methodology?.geoRegionMinCount ?? 5}</Mono> views are rolled up to country-only, and
                countries with fewer than <Mono>{analytics?.methodology?.geoCountryMinCount ?? 3}</Mono> views are
                grouped into <Mono>OTHER</Mono> in both live APIs and daily snapshots.
              </li>
              <li>
                <strong>Traffic classification:</strong> Search/AI crawlers (<Mono>bot</Mono>) and CLI/CI HTTP clients (
                <Mono>automated</Mono>) are counted transparently in <Mono>site_traffic_daily</Mono> without inflating
                human top-pages or geo maps.
              </li>
              <li>
                <strong>GPC / DNT &amp; Open License:</strong> Because collection is strictly cookieless and aggregated
                with zero personal identifiers, Global Privacy Control and Do-Not-Track requests are counted as
                anonymous aggregates. All aggregate analytics exports are dedicated to the public domain under{" "}
                <Mono>CC0-1.0</Mono>.
              </li>
            </GuaranteeList>
          </Card>
        </>
      )}

      {!loading && status && status.enabled && activeTab === "snapshots" && (
        <>
          <Card>
            <CardTitle>
              <ShieldCheckIcon size={18} />
              Latest Verified SQLite Snapshot
            </CardTitle>
            <MetaGrid>
              <MetaItem>
                <MetaLabel>Schema &amp; Leak Guard</MetaLabel>
                <MetaValue>
                  {status.schemaGuard.passed
                    ? "Verified Clean (0 violations)"
                    : `${status.schemaGuard.violationCount} violation(s)`}
                </MetaValue>
              </MetaItem>
              <MetaItem>
                <MetaLabel>Snapshot Cadence</MetaLabel>
                <MetaValue>Every {status.intervalHours}h</MetaValue>
              </MetaItem>
              <MetaItem>
                <MetaLabel>Rolling Retention</MetaLabel>
                <MetaValue>{status.retentionDays} snapshot(s)</MetaValue>
              </MetaItem>
              <MetaItem>
                <MetaLabel>Latest Size</MetaLabel>
                <MetaValue>{latest ? formatBytes(latest.sizeBytes) : "Pending"}</MetaValue>
              </MetaItem>
            </MetaGrid>

            {latest ? (
              <>
                <HeroActions>
                  <PrimaryButton href={latestDownloadHref} download={latest.fileName}>
                    <DownloadIcon size={16} />
                    Download {latest.fileName}
                  </PrimaryButton>
                  <SecondaryLink href={latestShaHref} download={`${latest.fileName}.sha256`}>
                    SHA-256 Checksum
                  </SecondaryLink>
                  <IconButton type="button" onClick={() => handleCopy("latest-sha", latest.sha256)}>
                    {copiedKey === "latest-sha" ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                    {copiedKey === "latest-sha" ? "Copied" : `${latest.sha256.slice(0, 16)}...`}
                  </IconButton>
                </HeroActions>

                <div style={{ marginTop: 18 }}>
                  <CardTitle style={{ fontSize: 14, marginBottom: 6 }}>
                    <TerminalIcon size={15} />
                    Download &amp; Verify Locally
                  </CardTitle>
                  <CodeBlock>{cliSnippet}</CodeBlock>
                </div>
              </>
            ) : (
              <Subtitle style={{ marginTop: 14 }}>
                No snapshot has been published yet. The background snapshot worker runs on the configured{" "}
                {status.intervalHours}-hour cadence.
              </Subtitle>
            )}
          </Card>

          <Card>
            <CardTitle>
              <DatabaseIcon size={18} />
              Available Snapshots ({snapshots.length})
            </CardTitle>
            {snapshots.length === 0 ? (
              <Subtitle>No snapshots available in the current retention window.</Subtitle>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <th>Snapshot File</th>
                    <th>Created</th>
                    <th>Size</th>
                    <th>SHA-256</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {snapshots.map((snap) => (
                    <tr key={snap.fileName}>
                      <td>
                        <Mono>{snap.fileName}</Mono>
                      </td>
                      <td>{new Date(snap.createdAt).toLocaleString()}</td>
                      <td>{formatBytes(snap.sizeBytes)}</td>
                      <td>
                        <IconButton type="button" onClick={() => handleCopy(snap.fileName, snap.sha256)}>
                          {copiedKey === snap.fileName ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                          <Mono>{snap.sha256.slice(0, 12)}...</Mono>
                        </IconButton>
                      </td>
                      <td>
                        <div style={{ display: "flex", gap: 8 }}>
                          <a href={snap.downloadUrl || `/api/v1/public-db/snapshots/${snap.fileName}`} download>
                            .db.gz
                          </a>
                          <a href={snap.sha256Url || `/api/v1/public-db/snapshots/${snap.fileName}.sha256`} download>
                            .sha256
                          </a>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}

      <Card>
        <CardTitle>
          <ShieldCheckIcon size={18} />
          Public-by-Construction Guarantees
        </CardTitle>
        <GuaranteeList>
          <li>
            <strong>Outsourced, stateless OAuth2 authentication:</strong> Passwords, TOTP secrets, and OAuth provider
            access/refresh tokens are never persisted to SQLite.
          </li>
          <li>
            <strong>Zero PII storage:</strong> User email addresses and registration IP addresses are omitted and
            replaced with deterministic <Mono>@public.modelscript.invalid</Mono> handles.
          </li>
          <li>
            <strong>HKDF-derived federation keys:</strong> ActivityPub Ed25519 actor signing keys are derived in memory
            from an external KMS/environment master secret (<Mono>MSX_MASTER_KEY</Mono>).
          </li>
          <li>
            <strong>Fail-closed snapshot guard:</strong> Every <Mono>VACUUM INTO</Mono> snapshot is audited read-only
            before compression and rejected if any secret, private workspace, or PII column is populated.
          </li>
        </GuaranteeList>
      </Card>
    </PageContainer>
  );
}
