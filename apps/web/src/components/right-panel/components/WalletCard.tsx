// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { ArrowRightIcon, HeartIcon, PlusIcon, ZapIcon } from "@primer/octicons-react";
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import api from "../../../api/client";
import { useCapabilities } from "../../../CapabilitiesContext";
import { useFeatureFlag } from "../../../FeatureFlagContext";
import { CardHeader, CardTitle, WalletCard as StyledWalletCard, TopUpButton } from "../styles";

export interface WalletCardProps {
  creditBalance: number;
}

interface SponsorsQuotaResponse {
  tier: {
    id: string;
    name: string;
    monthlyCpuSeconds: number;
    monthlyGpuSeconds: number;
    maxConcurrentJobs: number;
    allowGpu: boolean;
  };
  usage: {
    activeJobs: number;
    cpuSecondsUsed: number;
    gpuSecondsUsed: number;
  };
  sponsorsUrl: string;
}

export const WalletCard: React.FC<WalletCardProps> = ({ creditBalance }) => {
  const { edition } = useCapabilities();
  const hasOpenData = useFeatureFlag("public_open_data");
  const isFlagshipEdition = edition === "fe";
  const [sponsorsQuota, setSponsorsQuota] = useState<SponsorsQuotaResponse | null>(null);

  useEffect(() => {
    if (!isFlagshipEdition) return;
    let active = true;
    api
      .get<SponsorsQuotaResponse>("/public-db/sponsors/quota")
      .then((res) => {
        if (active && res.data?.tier) {
          setSponsorsQuota(res.data);
        }
      })
      .catch(() => {
        // Fallback silently if quota endpoint unavailable
      });
    return () => {
      active = false;
    };
  }, [isFlagshipEdition]);

  if (isFlagshipEdition) {
    const tier = sponsorsQuota?.tier;
    const usage = sponsorsQuota?.usage;
    const isFreeTier = !tier || tier.monthlyCpuSeconds <= 0;
    const remainingCpuHrs = tier ? Math.max(0, (tier.monthlyCpuSeconds - (usage?.cpuSecondsUsed ?? 0)) / 3600) : 0;
    const sponsorsUrl = sponsorsQuota?.sponsorsUrl || "https://github.com/sponsors/modelscript";

    return (
      <StyledWalletCard>
        <CardHeader>
          <Box display="flex" alignItems="center" gap="6px">
            <ZapIcon size={14} fill={isFreeTier ? "var(--color-text-muted)" : "var(--color-accent-purple)"} />
            <CardTitle>Cloud HPC Quota</CardTitle>
          </Box>
          <span
            style={{
              fontSize: "10px",
              color: isFreeTier ? "var(--color-text-muted)" : "var(--color-accent-purple)",
              fontFamily: "var(--font-mono)",
              background: isFreeTier ? "var(--color-canvas-subtle)" : "var(--color-accent-purple-bg)",
              border: isFreeTier
                ? "1px solid var(--color-border-default)"
                : "1px solid var(--color-accent-purple-border)",
              padding: "2px 6px",
              borderRadius: "4px",
              fontWeight: 700,
              letterSpacing: "0.02em",
            }}
          >
            {isFreeTier ? "WASM ONLY" : tier.id.toUpperCase()}
          </span>
        </CardHeader>

        <Box display="flex" justifyContent="space-between" alignItems="baseline" mb={2}>
          <div>
            <span
              style={{
                fontSize: "24px",
                fontWeight: 800,
                fontFamily: "var(--font-mono)",
                color: "var(--color-text-heading)",
                letterSpacing: "-0.5px",
              }}
            >
              {remainingCpuHrs.toFixed(2)}
            </span>
            <span
              style={{
                fontSize: "12px",
                fontWeight: 700,
                color: "var(--color-accent-purple)",
                marginLeft: "4px",
                fontFamily: "var(--font-mono)",
              }}
            >
              CPU-hrs
            </span>
          </div>
          <a
            href={sponsorsUrl}
            target="_blank"
            rel="noopener noreferrer"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "5px",
              padding: "5px 10px",
              borderRadius: "6px",
              fontSize: "11px",
              fontWeight: 700,
              textDecoration: "none",
              background: "var(--color-accent-purple-bg)",
              color: "var(--color-accent-purple)",
              border: "1px solid var(--color-accent-purple-border)",
            }}
          >
            <HeartIcon size={12} />
            <span>{isFreeTier ? "Sponsor ($1+)" : "Manage Tier"}</span>
          </a>
        </Box>

        <Box
          display="flex"
          justifyContent="space-between"
          alignItems="center"
          style={{
            paddingTop: "8px",
            borderTop: "1px solid var(--color-border-default)",
            fontSize: "11px",
            fontFamily: "var(--font-mono)",
          }}
        >
          <span style={{ color: "var(--color-text-muted)" }}>
            {isFreeTier
              ? "Browser WASM free · Sponsor for HPC"
              : `${usage?.activeJobs ?? 0}/${tier.maxConcurrentJobs} jobs${tier.allowGpu ? " · GPU" : ""}`}
          </span>
          {hasOpenData && (
            <Link
              to="/open-data"
              style={{
                color: "var(--color-accent-cyan)",
                textDecoration: "none",
                display: "inline-flex",
                alignItems: "center",
                gap: "3px",
                fontSize: "11px",
                fontWeight: 600,
              }}
            >
              <span>Open Data</span>
              <ArrowRightIcon size={10} />
            </Link>
          )}
        </Box>
      </StyledWalletCard>
    );
  }

  const isLowBalance = creditBalance <= 0;

  return (
    <StyledWalletCard>
      <CardHeader>
        <Box display="flex" alignItems="center" gap="6px">
          <ZapIcon size={14} fill={isLowBalance ? "var(--color-danger-fg, #ef4444)" : "var(--color-accent-purple)"} />
          <CardTitle>Compute Wallet</CardTitle>
        </Box>
        <span
          style={{
            fontSize: "10px",
            color: isLowBalance ? "var(--color-danger-fg, #ef4444)" : "var(--color-accent-purple)",
            fontFamily: "var(--font-mono)",
            background: isLowBalance ? "rgba(239, 68, 68, 0.14)" : "var(--color-accent-purple-bg)",
            border: isLowBalance ? "1px solid rgba(239, 68, 68, 0.35)" : "1px solid var(--color-accent-purple-border)",
            padding: "2px 6px",
            borderRadius: "4px",
            fontWeight: 700,
            letterSpacing: "0.02em",
          }}
        >
          {isLowBalance ? "LOW BALANCE" : "PAY-AS-YOU-GO"}
        </span>
      </CardHeader>

      <Box display="flex" justifyContent="space-between" alignItems="baseline" mb={2}>
        <div>
          <span
            style={{
              fontSize: "26px",
              fontWeight: 800,
              fontFamily: "var(--font-mono)",
              color: isLowBalance ? "var(--color-danger-fg, #ef4444)" : "var(--color-text-heading)",
              letterSpacing: "-0.5px",
            }}
          >
            {creditBalance.toFixed(2)}
          </span>
          <span
            style={{
              fontSize: "13px",
              fontWeight: 700,
              color: isLowBalance ? "var(--color-danger-fg, #ef4444)" : "var(--color-accent-purple)",
              marginLeft: "4px",
              fontFamily: "var(--font-mono)",
            }}
          >
            cr
          </span>
        </div>
        <TopUpButton onClick={() => window.dispatchEvent(new CustomEvent("modelscript:open-topup"))}>
          <PlusIcon size={12} />
          <span>Top Up</span>
        </TopUpButton>
      </Box>

      <Box
        display="flex"
        justifyContent="space-between"
        alignItems="center"
        style={{
          paddingTop: "8px",
          borderTop: "1px solid var(--color-border-default)",
          fontSize: "11px",
          fontFamily: "var(--font-mono)",
        }}
      >
        <span style={{ color: isLowBalance ? "var(--color-danger-fg, #ef4444)" : "var(--color-text-muted)" }}>
          {isLowBalance ? "Low balance — Top up for cloud jobs" : "$1.00 / credit · Cloud HPC"}
        </span>
        <Link
          to="/settings/billing"
          style={{
            color: "var(--color-accent-cyan)",
            textDecoration: "none",
            display: "inline-flex",
            alignItems: "center",
            gap: "3px",
            fontSize: "11px",
            fontWeight: 600,
          }}
        >
          <span>Usage Log</span>
          <ArrowRightIcon size={10} />
        </Link>
      </Box>
    </StyledWalletCard>
  );
};
