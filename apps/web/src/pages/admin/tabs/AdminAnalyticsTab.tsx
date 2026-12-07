// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { ShieldCheckIcon, TrashIcon } from "@primer/octicons-react";
import React, { useState } from "react";
import { AnalyticsDashboardView } from "../../../components/analytics/AnalyticsDashboardView";
import { ActionButton, Badge, Card, Select } from "../styles";
import type { AdminAnalyticsSummary } from "../types";

export interface AdminAnalyticsTabProps {
  analytics: AdminAnalyticsSummary | null;
  analyticsDays: number;
  setAnalyticsDays: (days: number) => void;
  analyticsSurface: "all" | "web" | "docs";
  setAnalyticsSurface: (surface: "all" | "web" | "docs") => void;
  onPruneAnalytics: (retainDays: number) => Promise<void>;
  loading: boolean;
}

export const AdminAnalyticsTab: React.FC<AdminAnalyticsTabProps> = ({
  analytics,
  analyticsDays,
  setAnalyticsDays,
  analyticsSurface,
  setAnalyticsSurface,
  onPruneAnalytics,
  loading,
}) => {
  const [retainDays, setRetainDays] = useState<number>(90);

  const geoStatusCard = (
    <Card>
      <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>Privacy &amp; GeoIP Engine</span>
      <Box display="flex" alignItems="center" gap={2} mt={1}>
        <Badge $variant={analytics?.geoipConfigured ? "success" : "warning"}>
          {analytics?.geoipConfigured ? "MAXMIND MMDB ACTIVE" : "PROXY HEADER MODE"}
        </Badge>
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
        <ShieldCheckIcon size={13} /> Zero raw IP persistence (daily HMAC)
      </span>
    </Card>
  );

  return (
    <div>
      <AnalyticsDashboardView
        analytics={analytics}
        analyticsDays={analyticsDays}
        setAnalyticsDays={setAnalyticsDays}
        analyticsSurface={analyticsSurface}
        setAnalyticsSurface={setAnalyticsSurface}
        statusCard={geoStatusCard}
      />

      {/* Retention & Pruning Management */}
      <Card>
        <span style={{ fontWeight: 700, fontSize: "14px" }}>Analytics Retention &amp; Rollup Pruning</span>
        <span style={{ fontSize: "13px", color: "var(--color-text-muted)" }}>
          Page view, referrer, traffic-class, and client-error rollups store only daily aggregate counts with zero IP
          persistence. You can prune historical daily buckets older than a retention threshold at any time.
        </span>
        <Box display="flex" alignItems="center" gap={2} mt={2} flexWrap="wrap">
          <Select
            aria-label="Retention window in days"
            value={retainDays}
            onChange={(e) => setRetainDays(Number(e.target.value))}
          >
            <option value={90}>Retain last 90 days</option>
            <option value={30}>Retain last 30 days</option>
            <option value={7}>Retain last 7 days</option>
          </Select>
          <ActionButton $variant="danger" disabled={loading} onClick={() => void onPruneAnalytics(retainDays)}>
            <TrashIcon size={14} />
            <span>Prune Historical Rollups</span>
          </ActionButton>
        </Box>
      </Card>
    </div>
  );
};
