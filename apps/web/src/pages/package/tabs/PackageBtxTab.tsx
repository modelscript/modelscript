// SPDX-License-Identifier: AGPL-3.0-or-later

import { CheckCircleFillIcon, ClockIcon, CpuIcon, LockIcon, PlayIcon, XCircleFillIcon } from "@primer/octicons-react";
import { Button } from "@primer/react";
import React, { useCallback, useEffect, useState } from "react";
import styledImport from "styled-components";
import { getCsrfHeaders } from "../../../api/client";

const styled: typeof styledImport =
  (styledImport as unknown as { default?: typeof styledImport }).default ?? styledImport;

interface BtxDerivationItem {
  derivationKey: string;
  packageName: string;
  packageVersion: string;
  btxKind: "btx-expert" | "btx-composite" | "btx-model";
  runnable: boolean;
  baseSeedPackage: string;
  baseSeedCid: string;
  quantProfile: string;
  status: "queued" | "running" | "ready" | "failed" | "quota_blocked";
  triggerMode: "publish_auto" | "lazy_on_demand" | "manual";
  trainingRunUid: string | null;
  immutablePayloadSha256: string | null;
  overlaySha256: string | null;
  routerUtilization: Record<string, number>;
  errorMessage: string | null;
  updatedAt: string;
}

interface BtxStatusResponse {
  packageName: string;
  packageVersion: string | null;
  btxKind: "btx-expert" | "btx-composite" | "btx-model" | null;
  runnable: boolean;
  derivations: BtxDerivationItem[];
  officialSeeds: Array<{
    id: string;
    packageName: string;
    parameterScale: string;
    defaultTarget: string;
    defaultQuantProfile: string;
  }>;
  quantProfiles: Array<{
    profile: string;
    effectiveBitsPerWeight: number;
    kernelFamily: string;
    browserSupported: boolean;
    hpcSupported: boolean;
  }>;
  quota: {
    billingMonth: string;
    tier: string;
    publicExpertBuildsUsed: number;
    publicExpertBuildsLimit: number;
    publicModelBuildsUsed: number;
    publicModelBuildsLimit: number;
  };
}

export interface PackageBtxTabProps {
  name: string;
  version: string;
}

const Container = styled.div`
  display: flex;
  flex-direction: column;
  gap: 20px;
`;

const Card = styled.div`
  border: 1px solid var(--color-border-default);
  border-radius: 8px;
  background: var(--color-canvas-subtle, var(--color-canvas-default));
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
`;

const HeaderRow = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
`;

const Pill = styled.span<{ $tone: "green" | "amber" | "blue" | "red" | "muted" }>`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: ${({ $tone }) =>
    $tone === "green"
      ? "rgba(16, 185, 129, 0.14)"
      : $tone === "amber"
        ? "rgba(245, 158, 11, 0.14)"
        : $tone === "blue"
          ? "rgba(59, 130, 246, 0.14)"
          : $tone === "red"
            ? "rgba(239, 68, 68, 0.14)"
            : "rgba(148, 163, 184, 0.14)"};
  color: ${({ $tone }) =>
    $tone === "green"
      ? "#10b981"
      : $tone === "amber"
        ? "#f59e0b"
        : $tone === "blue"
          ? "#3b82f6"
          : $tone === "red"
            ? "#ef4444"
            : "var(--color-text-muted)"};
`;

const MatrixTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;

  th,
  td {
    border-bottom: 1px solid var(--color-border-default);
    padding: 10px 12px;
    text-align: left;
  }

  th {
    font-weight: 600;
    color: var(--color-text-muted);
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }
`;

const MATRIX_QUANTS = ["bipolar-1bit", "ternary-1.58bit", "int4-g128", "fp8-e4m3", "bf16"] as const;

export const PackageBtxTab: React.FC<PackageBtxTabProps> = ({ name, version }) => {
  const [data, setData] = useState<BtxStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [triggeringKey, setTriggeringKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const qs = new URLSearchParams({ packageName: name, version });
      const res = await fetch(`/api/v1/btx/status?${qs.toString()}`, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as BtxStatusResponse;
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load BTX status");
    } finally {
      setLoading(false);
    }
  }, [name, version]);

  useEffect(() => {
    void fetchStatus();
  }, [fetchStatus]);

  const handleMaterialize = async (seedPackage: string, quantProfile: string) => {
    const cellKey = `${seedPackage}:${quantProfile}`;
    setTriggeringKey(cellKey);
    try {
      const res = await fetch("/api/v1/btx/derivations", {
        method: "POST",
        credentials: "include",
        headers: getCsrfHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          packageName: name,
          packageVersion: version,
          btxKind: data?.btxKind ?? "btx-expert",
          baseSeedPackage: `${seedPackage}@^1.0.0`,
          quantProfile,
          triggerMode: "lazy_on_demand",
        }),
      });
      if (!res.ok && res.status !== 429) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `HTTP ${res.status}`);
      }
      await fetchStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to enqueue derivation");
    } finally {
      setTriggeringKey(null);
    }
  };

  if (loading) {
    return <Card>Loading BTX training &amp; derivation status…</Card>;
  }

  return (
    <Container>
      <Card>
        <HeaderRow>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <CpuIcon size={18} />
            <strong>Hierarchical Multi-Quant BTX Status</strong>
            {data?.btxKind === "btx-model" ? (
              <Pill $tone={data.runnable ? "green" : "amber"}>
                <CheckCircleFillIcon size={12} />
                {data.runnable ? "Runnable Aligned BTX Model" : "BTX Model (Alignment Pending)"}
              </Pill>
            ) : (
              <Pill $tone="blue">
                <LockIcon size={12} />
                {data?.btxKind === "btx-composite"
                  ? "BTX Composite (L1 Cluster Router · Non-Runnable)"
                  : "BTX Expert Module (Immutable CAS · Non-Runnable)"}
              </Pill>
            )}
          </div>
          {data?.quota && (
            <Pill $tone="muted">
              Platform Quota ({data.quota.tier} · {data.quota.billingMonth}): {data.quota.publicExpertBuildsUsed}/
              {data.quota.publicExpertBuildsLimit} experts · {data.quota.publicModelBuildsUsed}/
              {data.quota.publicModelBuildsLimit} models
            </Pill>
          )}
        </HeaderRow>
        {error && <div style={{ color: "#ef4444", fontSize: 13 }}>{error}</div>}
      </Card>

      <Card>
        <strong>Seed × Quantization Lazy Derivation Matrix</strong>
        <MatrixTable>
          <thead>
            <tr>
              <th>Platform Seed</th>
              {MATRIX_QUANTS.map((q) => (
                <th key={q}>{q}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(data?.officialSeeds ?? []).map((seed) => (
              <tr key={seed.id}>
                <td>
                  <strong>{seed.packageName}</strong>
                  <div style={{ fontSize: 11, opacity: 0.7 }}>{seed.defaultTarget}</div>
                </td>
                {MATRIX_QUANTS.map((quant) => {
                  const match = data?.derivations.find(
                    (d) => d.baseSeedPackage.startsWith(seed.packageName) && d.quantProfile === quant,
                  );
                  const cellKey = `${seed.packageName}:${quant}`;
                  if (!match) {
                    return (
                      <td key={quant}>
                        <Button
                          size="small"
                          disabled={triggeringKey === cellKey}
                          onClick={() => void handleMaterialize(seed.packageName, quant)}
                          leadingVisual={PlayIcon}
                        >
                          {triggeringKey === cellKey ? "Queueing…" : "Materialize"}
                        </Button>
                      </td>
                    );
                  }
                  const tone =
                    match.status === "ready"
                      ? "green"
                      : match.status === "failed" || match.status === "quota_blocked"
                        ? "red"
                        : "amber";
                  return (
                    <td key={quant}>
                      <Pill $tone={tone}>
                        {match.status === "ready" ? (
                          <CheckCircleFillIcon size={12} />
                        ) : match.status === "failed" || match.status === "quota_blocked" ? (
                          <XCircleFillIcon size={12} />
                        ) : (
                          <ClockIcon size={12} />
                        )}
                        {match.status}
                      </Pill>
                      {match.trainingRunUid && (
                        <div style={{ fontSize: 11, fontFamily: "var(--font-mono)", opacity: 0.75, marginTop: 4 }}>
                          {match.trainingRunUid}
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </MatrixTable>
      </Card>
    </Container>
  );
};
