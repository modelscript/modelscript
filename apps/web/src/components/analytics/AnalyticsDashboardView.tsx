// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { AlertIcon, GlobeIcon, GraphIcon, LinkExternalIcon, PulseIcon, ShieldCheckIcon } from "@primer/octicons-react";
import React, { useMemo } from "react";
import type { AnalyticsDashboardData } from "../../api/admin";
import { Badge, Card, FilterPill, StatGrid, Table } from "../../pages/admin/styles";
import WorldMap from "../WorldMap";

export interface AnalyticsDashboardViewProps {
  analytics: AnalyticsDashboardData | null;
  analyticsDays: number;
  setAnalyticsDays: (days: number) => void;
  analyticsSurface: "all" | "web" | "docs";
  setAnalyticsSurface: (surface: "all" | "web" | "docs") => void;
  isPublic?: boolean | undefined;
  statusCard?: React.ReactNode | undefined;
}

export const AnalyticsDashboardView: React.FC<AnalyticsDashboardViewProps> = ({
  analytics,
  analyticsDays,
  setAnalyticsDays,
  analyticsSurface,
  setAnalyticsSurface,
  isPublic = false,
  statusCard,
}) => {
  const totals = analytics?.totals || {
    totalViews: 0,
    uniqueViews: 0,
    siteUniqueViews: 0,
    avgDailyUniqueViews: 0,
    webViews: 0,
    docsViews: 0,
    totalPostViews: 0,
    totalPackageDownloads: 0,
  };

  const trafficByClass = analytics?.trafficByClass || {
    human: totals.totalViews,
    bot: 0,
    automated: 0,
  };

  const mapCountryData = useMemo(
    () =>
      (analytics?.countryBreakdown || []).map((c) => ({
        country: c.countryCode,
        views: c.views,
      })),
    [analytics?.countryBreakdown],
  );

  const mapRegionData = useMemo(
    () =>
      (analytics?.regionBreakdown || []).map((r) => ({
        country: r.countryCode,
        region: r.region,
        views: r.views,
      })),
    [analytics?.regionBreakdown],
  );

  const dailySeries = analytics?.dailySeries || [];
  const maxDailyViews = useMemo(() => Math.max(...dailySeries.map((d) => d.views), 1), [dailySeries]);

  const topPages = analytics?.topPages || [];
  const topReferrers = analytics?.topReferrers || [];
  const commonsActivity = analytics?.commonsActivity || [];
  const clientErrors = analytics?.clientErrors || [];

  const siteDailyUniques = totals.siteUniqueViews ?? totals.uniqueViews;
  const avgDau = totals.avgDailyUniqueViews ?? 0;

  return (
    <div>
      {/* Controls Bar: Surface + Time Window */}
      <Card>
        <Box display="flex" alignItems="center" justifyContent="space-between" flexWrap="wrap" gap={3}>
          <Box display="flex" alignItems="center" gap={2} flexWrap="wrap">
            <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--color-text-muted)" }}>Surface:</span>
            <FilterPill $active={analyticsSurface === "all"} onClick={() => setAnalyticsSurface("all")}>
              All Surfaces
            </FilterPill>
            <FilterPill $active={analyticsSurface === "web"} onClick={() => setAnalyticsSurface("web")}>
              Web App
            </FilterPill>
            <FilterPill $active={analyticsSurface === "docs"} onClick={() => setAnalyticsSurface("docs")}>
              Docs Portal
            </FilterPill>
          </Box>

          <Box display="flex" alignItems="center" gap={2} flexWrap="wrap">
            <span style={{ fontSize: "12px", fontWeight: 600, color: "var(--color-text-muted)" }}>Window:</span>
            {[7, 30, 90].map((d) => (
              <FilterPill key={d} $active={analyticsDays === d} onClick={() => setAnalyticsDays(d)}>
                {d} Days
              </FilterPill>
            ))}
          </Box>
        </Box>
      </Card>

      {/* Primary KPI Grid */}
      <StatGrid>
        <Card>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
            Human Page Views ({analyticsDays}d)
          </span>
          <span style={{ fontSize: "24px", fontWeight: 800 }}>{totals.totalViews.toLocaleString()}</span>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
            {siteDailyUniques.toLocaleString()} site daily uniques ({avgDau.toLocaleString()} avg/day)
          </span>
          <span style={{ fontSize: "11px", color: "var(--color-text-muted)" }}>
            {totals.uniqueViews.toLocaleString()} per-page unique reads
          </span>
        </Card>

        <Card>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
            Surface &amp; Traffic Split ({analyticsDays}d)
          </span>
          <Box display="flex" alignItems="baseline" gap={2}>
            <span style={{ fontSize: "20px", fontWeight: 800 }}>{totals.webViews.toLocaleString()}</span>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Web</span>
            <span style={{ color: "var(--color-text-muted)" }}>·</span>
            <span style={{ fontSize: "20px", fontWeight: 800, color: "var(--color-accent-cyan)" }}>
              {totals.docsViews.toLocaleString()}
            </span>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Docs</span>
          </Box>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
            Bots: {trafficByClass.bot.toLocaleString()} · Automated/CLI: {trafficByClass.automated.toLocaleString()}
          </span>
        </Card>

        <Card>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Content &amp; Registry Reach</span>
          <Box display="flex" alignItems="baseline" gap={2}>
            <span style={{ fontSize: "20px", fontWeight: 800 }}>{totals.totalPostViews.toLocaleString()}</span>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Post Views</span>
          </Box>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
            {totals.totalPackageDownloads.toLocaleString()} package downloads ({analyticsDays}d)
          </span>
        </Card>

        {statusCard ?? (
          <Card>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Open-Commons Privacy Posture</span>
            <Box display="flex" alignItems="center" gap={2} mt={1}>
              <Badge $variant="success">COOKIELESS · CC0-1.0</Badge>
            </Box>
            <span
              style={{
                fontSize: "12px",
                color: "var(--color-text-muted)",
                display: "flex",
                alignItems: "center",
                gap: "4px",
              }}
            >
              <ShieldCheckIcon size={13} /> Zero IP storage · k-anonymized geo (k=
              {analytics?.methodology?.geoRegionMinCount ?? 5})
            </span>
          </Card>
        )}
      </StatGrid>

      {analytics?.ecosystem && (
        <StatGrid>
          <Card>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Public Accounts</span>
            <span style={{ fontSize: "20px", fontWeight: 800 }}>{analytics.ecosystem.users.toLocaleString()}</span>
          </Card>
          <Card>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Published Packages</span>
            <span style={{ fontSize: "20px", fontWeight: 800 }}>{analytics.ecosystem.packages.toLocaleString()}</span>
          </Card>
          <Card>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Public Posts</span>
            <span style={{ fontSize: "20px", fontWeight: 800 }}>{analytics.ecosystem.posts.toLocaleString()}</span>
          </Card>
          <Card>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Public Spaces &amp; Repos</span>
            <span style={{ fontSize: "20px", fontWeight: 800 }}>
              {(analytics.ecosystem.spaces + analytics.ecosystem.repositories).toLocaleString()}
            </span>
          </Card>
        </StatGrid>
      )}

      {/* Daily Traffic Trend */}
      {dailySeries.length > 0 && (
        <Card>
          <Box display="flex" alignItems="center" justifyContent="space-between" mb={2}>
            <Box display="flex" alignItems="center" gap={2}>
              <GraphIcon size={16} />
              <span style={{ fontWeight: 700, fontSize: "14px" }}>Daily Traffic Trend</span>
            </Box>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
              {dailySeries.length} active day{dailySeries.length === 1 ? "" : "s"} recorded
            </span>
          </Box>
          <Box
            display="flex"
            alignItems="flex-end"
            gap={1}
            style={{
              height: "120px",
              padding: "12px 4px 4px",
              borderBottom: "1px solid var(--color-border-subtle)",
              overflowX: "auto",
            }}
          >
            {dailySeries.map((point) => {
              const heightPct = Math.max(6, Math.round((point.views / maxDailyViews) * 100));
              const titleParts = [
                `${point.day}: ${point.views} views`,
                `${point.siteUniqueViews ?? point.uniqueViews} site uniques`,
                ...(point.botViews ? [`${point.botViews} bot/automated`] : []),
              ];
              return (
                <div
                  key={point.day}
                  title={titleParts.join(" · ")}
                  style={{
                    flex: "1 1 12px",
                    minWidth: "10px",
                    maxWidth: "36px",
                    height: "100%",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "flex-end",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  <div
                    style={{
                      width: "100%",
                      height: `${heightPct}%`,
                      borderRadius: "4px 4px 0 0",
                      background: "linear-gradient(180deg, var(--color-accent-cyan, #06b6d4), #2563eb)",
                      transition: "height 0.2s ease",
                    }}
                  />
                </div>
              );
            })}
          </Box>
          <Box
            display="flex"
            justifyContent="space-between"
            style={{ fontSize: "11px", color: "var(--color-text-muted)" }}
          >
            <span>{dailySeries[0]?.day}</span>
            <span>{dailySeries[dailySeries.length - 1]?.day}</span>
          </Box>
        </Card>
      )}

      {/* Geographic Distribution Map */}
      <Box mb={3}>
        <WorldMap data={mapCountryData} regionData={mapRegionData} totalViews={totals.totalViews} />
        {isPublic && (
          <div style={{ fontSize: "11.5px", color: "var(--color-text-muted)", marginTop: "6px" }}>
            Small-cell privacy guard active: regions with fewer than {analytics?.methodology?.geoRegionMinCount ?? 5}{" "}
            views are rolled up to country level, and countries with fewer than{" "}
            {analytics?.methodology?.geoCountryMinCount ?? 3} views are grouped under <code>OTHER</code>.
          </div>
        )}
      </Box>

      {/* Top Pages Table */}
      <Card>
        <Box display="flex" alignItems="center" justifyContent="space-between" mb={1}>
          <Box display="flex" alignItems="center" gap={2}>
            <GlobeIcon size={16} />
            <span style={{ fontWeight: 700, fontSize: "14px" }}>Top Pages ({topPages.length})</span>
          </Box>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
            Ranked by human views over the last {analyticsDays} days
          </span>
        </Box>

        {topPages.length === 0 ? (
          <Box p={3} style={{ color: "var(--color-text-muted)", fontSize: "13px", textAlign: "center" }}>
            No page views recorded for the selected surface and time window yet.
          </Box>
        ) : (
          <Table>
            <thead>
              <tr>
                <th>#</th>
                <th>Surface</th>
                <th>Route Path</th>
                <th>Total Views</th>
                <th>Per-Page Uniques</th>
                <th>Traffic Share</th>
              </tr>
            </thead>
            <tbody>
              {topPages.map((row, idx) => {
                const sharePct =
                  totals.totalViews > 0 ? Math.min(100, Math.round((row.views / totals.totalViews) * 100)) : 0;
                return (
                  <tr key={`${row.surface}:${row.path}`}>
                    <td style={{ color: "var(--color-text-muted)" }}>{idx + 1}</td>
                    <td>
                      <Badge $variant={row.surface === "docs" ? "approved" : "neutral"}>
                        {row.surface.toUpperCase()}
                      </Badge>
                    </td>
                    <td>
                      <code style={{ fontSize: "12px" }}>{row.path}</code>
                    </td>
                    <td>
                      <strong>{row.views.toLocaleString()}</strong>
                    </td>
                    <td>{row.uniqueViews.toLocaleString()}</td>
                    <td style={{ color: "var(--color-text-muted)" }}>{sharePct}%</td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Top External Referrers Table */}
      <Card>
        <Box display="flex" alignItems="center" justifyContent="space-between" mb={1}>
          <Box display="flex" alignItems="center" gap={2}>
            <LinkExternalIcon size={16} />
            <span style={{ fontWeight: 700, fontSize: "14px" }}>Top Referrer Hosts ({topReferrers.length})</span>
          </Box>
          <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
            Hostname only (paths and query strings stripped)
          </span>
        </Box>
        {topReferrers.length === 0 ? (
          <Box p={3} style={{ color: "var(--color-text-muted)", fontSize: "13px", textAlign: "center" }}>
            No external referrers recorded in the selected window yet.
          </Box>
        ) : (
          <Table>
            <thead>
              <tr>
                <th>#</th>
                <th>Referrer Domain</th>
                <th>Views</th>
              </tr>
            </thead>
            <tbody>
              {topReferrers.map((ref, idx) => (
                <tr key={ref.referrerHost}>
                  <td style={{ color: "var(--color-text-muted)" }}>{idx + 1}</td>
                  <td>
                    <code style={{ fontSize: "12px" }}>{ref.referrerHost}</code>
                  </td>
                  <td>
                    <strong>{ref.views.toLocaleString()}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Commons Activity & Client Error Rollups */}
      {commonsActivity.length > 0 && (
        <Card>
          <Box display="flex" alignItems="center" gap={2} mb={1}>
            <PulseIcon size={16} />
            <span style={{ fontWeight: 700, fontSize: "14px" }}>Commons Ecosystem Activity</span>
          </Box>
          <Table>
            <thead>
              <tr>
                <th>Metric</th>
                <th>Dimension</th>
                <th>Count</th>
              </tr>
            </thead>
            <tbody>
              {commonsActivity.map((item) => (
                <tr key={`${item.metricKey}:${item.dimension}`}>
                  <td>
                    <code style={{ fontSize: "12px" }}>{item.metricKey}</code>
                  </td>
                  <td>{item.dimension || "—"}</td>
                  <td>
                    <strong>{item.count.toLocaleString()}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {clientErrors.length > 0 && (
        <Card>
          <Box display="flex" alignItems="center" justifyContent="space-between" mb={1}>
            <Box display="flex" alignItems="center" gap={2}>
              <AlertIcon size={16} />
              <span style={{ fontWeight: 700, fontSize: "14px" }}>Client Reliability Rollup</span>
            </Box>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
              Coarse error counts by class and route (no PII)
            </span>
          </Box>
          <Table>
            <thead>
              <tr>
                <th>Error Class</th>
                <th>Route Path</th>
                <th>Occurrences</th>
              </tr>
            </thead>
            <tbody>
              {clientErrors.map((err) => (
                <tr key={`${err.errorName}:${err.path}`}>
                  <td>
                    <code style={{ fontSize: "12px" }}>{err.errorName}</code>
                  </td>
                  <td>
                    <code style={{ fontSize: "12px" }}>{err.path}</code>
                  </td>
                  <td>
                    <strong>{err.occurrences.toLocaleString()}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
};
