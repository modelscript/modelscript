// SPDX-License-Identifier: AGPL-3.0-or-later

export interface SetupTierPreset {
  id: string;
  label: string;
  description: string;
  registrationMode: "open" | "invite_only" | "domain_allowlist" | "closed";
  federationMode: "disabled" | "open" | "mesh" | "consortium";
  waitlistEnabled?: boolean;
  userInvitesEnabled?: boolean;
  onboardingWizardEnabled?: boolean;
  academicFastTrackEnabled?: boolean;
  requireAdmin2FA?: boolean;
  autoQuarantineReportThreshold: number;
  backupRetentionCount: number;
  defaultInstanceName: string;
  defaultInstanceBadge: string;
  defaultDocsBaseUrl: string;
  defaultShowPoweredBy: boolean;
}

export const SETUP_TIER_PRESETS: Record<string, SetupTierPreset> = {
  community: {
    id: "community",
    label: "Community (Self-Hosted)",
    description:
      "Invite-only self-hosted hub with ActivityPub federation disabled by default (configurable in env or Admin UI). Ideal for teams, labs, and independent operators.",
    registrationMode: "invite_only",
    federationMode: "disabled",
    waitlistEnabled: false,
    userInvitesEnabled: true,
    onboardingWizardEnabled: true,
    academicFastTrackEnabled: true,
    requireAdmin2FA: false,
    autoQuarantineReportThreshold: 5,
    backupRetentionCount: 7,
    defaultInstanceName: "ModelScript Community",
    defaultInstanceBadge: "Community",
    defaultDocsBaseUrl: "https://modelscript.org",
    defaultShowPoweredBy: true,
  },
  enterprise: {
    id: "enterprise",
    label: "Enterprise (Corporate Intranet / Air-Gapped Appliance)",
    description:
      "Email domain allowlist registration with outbound ActivityPub federation locked off. Ideal for internal R&D intranets and secure air-gapped lab appliances.",
    registrationMode: "domain_allowlist",
    federationMode: "disabled",
    waitlistEnabled: false,
    userInvitesEnabled: false,
    onboardingWizardEnabled: false,
    academicFastTrackEnabled: false,
    requireAdmin2FA: true,
    autoQuarantineReportThreshold: 5,
    backupRetentionCount: 14,
    defaultInstanceName: "ModelScript Enterprise",
    defaultInstanceBadge: "Enterprise",
    defaultDocsBaseUrl: "https://modelscript.org",
    defaultShowPoweredBy: false,
  },
  flagship: {
    id: "flagship",
    label: "ModelScript Network (Public Flagship Hub)",
    description:
      "Open or gated registration with anti-Sybil verification, open ActivityPub federation, and automated report threshold quarantine. Flagship node at modelscript.net.",
    registrationMode: "open",
    federationMode: "open",
    waitlistEnabled: true,
    userInvitesEnabled: true,
    onboardingWizardEnabled: true,
    academicFastTrackEnabled: true,
    requireAdmin2FA: false,
    autoQuarantineReportThreshold: 5,
    backupRetentionCount: 30,
    defaultInstanceName: "ModelScript Network",
    defaultInstanceBadge: "",
    defaultDocsBaseUrl: "https://modelscript.org",
    defaultShowPoweredBy: true,
  },
};

/**
 * Normalizes a tier name or alias into a canonical SetupTierPreset.
 * Supported aliases:
 * - "community" | "ce" | "self-hosted" | "self_hosted" -> community
 * - "corporate" | "enterprise" | "ee" -> enterprise
 * - "flagship" | "fe" -> flagship
 */
export function resolveTierPreset(presetNameOrAlias?: string | null): SetupTierPreset | undefined {
  if (!presetNameOrAlias) return undefined;
  const normalized = presetNameOrAlias.trim().toLowerCase().replace(/-/g, "_");

  if (SETUP_TIER_PRESETS[normalized]) {
    return SETUP_TIER_PRESETS[normalized];
  }

  const aliasMap: Record<string, string> = {
    community: "community",
    ce: "community",
    self_hosted: "community",
    corporate: "enterprise",
    enterprise: "enterprise",
    ee: "enterprise",
    flagship: "flagship",
    fe: "flagship",
  };

  const targetKey = aliasMap[normalized];
  return targetKey ? SETUP_TIER_PRESETS[targetKey] : undefined;
}

/**
 * Returns true if strict air-gap / enterprise appliance environment flags are active.
 */
export function isStrictAirgapEnv(): boolean {
  return (
    process.env["AIRGAP_ENFORCED"] === "true" ||
    process.env["ENTERPRISE_APPLIANCE"] === "true" ||
    resolveTierPreset(
      process.env["MODELSCRIPT_TIER"] || process.env["DEPLOYMENT_PRESET"] || process.env["MSX_SETUP_PRESET"],
    )?.id === "enterprise"
  );
}

/**
 * Returns true if the node is operating in Corporate / Air-Gapped mode (via env or instance settings).
 */
export function isCorporateOrAirgapTier(settings?: {
  federationMode?: string | undefined;
  registrationMode?: string | undefined;
}): boolean {
  if (isStrictAirgapEnv()) return true;
  if (settings && settings.federationMode === "disabled" && settings.registrationMode === "domain_allowlist") {
    return true;
  }
  return false;
}

/**
 * Returns true if ActivityPub federation is disabled via environment or instance settings.
 */
export function isFederationDisabled(settings?: { federationMode?: string | undefined }): boolean {
  if (
    isStrictAirgapEnv() ||
    process.env["FEDERATION_MODE"] === "disabled" ||
    process.env["MSX_FEDERATION_MODE"] === "disabled"
  ) {
    return true;
  }
  return settings?.federationMode === "disabled";
}
