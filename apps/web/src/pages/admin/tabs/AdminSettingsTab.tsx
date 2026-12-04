// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  EyeIcon,
  KeyIcon,
  LawIcon,
  PlusIcon,
  TrashIcon,
} from "@primer/octicons-react";
import React, { useCallback, useEffect, useState } from "react";
import {
  createAdminInstanceRule,
  deleteAdminInstanceRule,
  exportInstanceEnvConfig,
  getAdminInstanceRules,
  updateAdminInstanceRule,
  type AdminInstanceRule,
} from "../../../api";
import { useCapabilities } from "../../../CapabilitiesContext";
import BrandMark from "../../../components/BrandLogo";
import { notifyInstanceBrandingUpdated } from "../../../InstanceBrandingContext";
import {
  DEFAULT_INSTANCE_RULES,
  getDefaultCookiesTemplate,
  getDefaultPrivacyTemplate,
  getDefaultTermsTemplate,
  interpolateLegalMarkdown,
  LegalMarkdownRenderer,
} from "../../legal/LegalLayout";
import { AdminEmailStudioCard } from "../components/AdminEmailStudioCard";
import { ActionButton, Badge, Card, FilterPill, Input, Select, Table, Textarea } from "../styles";
import type { AdminInstanceInvite, AdminInstanceSettings } from "../types";

export interface AdminSettingsTabProps {
  settings: AdminInstanceSettings | null;
  invites: (AdminInstanceInvite & {
    usesCount?: number | undefined;
    maxUses?: number | undefined;
    expiresAt?: string | null | undefined;
    revoked?: boolean | undefined;
  })[];
  onSaveSettings: (patch: Partial<AdminInstanceSettings>) => Promise<void>;
  onCreateInvite: (payload: {
    note?: string | undefined;
    maxUses?: number | undefined;
    expiresInDays?: number | undefined;
    assignedRole?: string | undefined;
    initialCredits?: number | undefined;
    recipientEmail?: string | undefined;
  }) => Promise<void>;
  onRevokeInvite: (id: number) => Promise<void>;
  loading: boolean;
}

export const AdminSettingsTab: React.FC<AdminSettingsTabProps> = ({
  settings,
  invites,
  onSaveSettings,
  onCreateInvite,
  onRevokeInvite,
  loading,
}) => {
  const { edition } = useCapabilities();
  const [instanceName, setInstanceName] = useState(settings?.instanceName || "ModelScript Network");
  const [instanceBadge, setInstanceBadge] = useState(settings?.instanceBadge ?? "");
  const [instanceTagline, setInstanceTagline] = useState(
    settings?.instanceTagline || "The Federated Scientific & Engineering Network",
  );
  const [instanceDescription, setInstanceDescription] = useState(settings?.instanceDescription || "");
  const [contactEmail, setContactEmail] = useState(settings?.contactEmail || "");
  const [brandLogoUrl, setBrandLogoUrl] = useState(settings?.brandLogoUrl || "");
  const [brandLogoDarkUrl, setBrandLogoDarkUrl] = useState(settings?.brandLogoDarkUrl || "");
  const [brandFaviconUrl, setBrandFaviconUrl] = useState(settings?.brandFaviconUrl || "");
  const [brandAccentColor, setBrandAccentColor] = useState(settings?.brandAccentColor || "#06b6d4");
  const [docsBaseUrl, setDocsBaseUrl] = useState(settings?.docsBaseUrl || "https://modelscript.org");
  const [showPoweredBy, setShowPoweredBy] = useState<boolean>(settings?.showPoweredBy ?? true);
  const [registrationMode, setRegistrationMode] = useState<"open" | "invite_only" | "domain_allowlist" | "closed">(
    settings?.registrationMode || "open",
  );
  const [allowedDomainsRaw, setAllowedDomainsRaw] = useState((settings?.allowedEmailDomains || []).join(", "));
  const [federationMode, setFederationMode] = useState<"open" | "allowlist" | "disabled">(
    settings?.federationMode || "open",
  );
  const [maintenanceMode, setMaintenanceMode] = useState(Boolean(settings?.maintenanceMode));
  const [maintenanceLevel, setMaintenanceLevel] = useState<"off" | "scheduled" | "read_only" | "lockdown">(
    settings?.maintenanceLevel || (settings?.maintenanceMode ? "read_only" : "off"),
  );
  const [maintenanceEta, setMaintenanceEta] = useState(settings?.maintenanceEta || "");
  const [announcementBanner, setAnnouncementBanner] = useState(settings?.announcementBanner || "");
  const [announcementLevel, setAnnouncementLevel] = useState<"info" | "warning" | "critical">(
    settings?.announcementLevel || "info",
  );
  const [autoQuarantineThreshold, setAutoQuarantineThreshold] = useState(
    String(settings?.autoQuarantineReportThreshold ?? 5),
  );
  const [backupRetentionCount, setBackupRetentionCount] = useState(String(settings?.backupRetentionCount ?? 14));
  const [autoBackupIntervalHours, setAutoBackupIntervalHours] = useState(
    String(settings?.autoBackupIntervalHours ?? 0),
  );
  const [autoFilterKeywordsRaw, setAutoFilterKeywordsRaw] = useState((settings?.autoFilterKeywords || []).join(", "));
  const [autoFilterAction, setAutoFilterAction] = useState<"cw" | "silence" | "quarantine">(
    settings?.autoFilterAction || "cw",
  );
  const [waitlistEnabled, setWaitlistEnabled] = useState<boolean>(Boolean(settings?.waitlistEnabled));
  const [userInvitesEnabled, setUserInvitesEnabled] = useState<boolean>(settings?.userInvitesEnabled ?? true);
  const [onboardingWizardEnabled, setOnboardingWizardEnabled] = useState<boolean>(
    settings?.onboardingWizardEnabled ?? true,
  );
  const [academicFastTrackEnabled, setAcademicFastTrackEnabled] = useState<boolean>(
    settings?.academicFastTrackEnabled ?? true,
  );
  const [academicDomainPatternsRaw, setAcademicDomainPatternsRaw] = useState(
    (
      settings?.academicDomainPatterns || [
        "*.edu",
        "*.ac.uk",
        "*.edu.au",
        "*.eth.ch",
        "*.mpg.de",
        "*.cnrs.fr",
        "*.mit.edu",
        "*.stanford.edu",
      ]
    ).join(", "),
  );
  const [requireAdmin2FA, setRequireAdmin2FA] = useState<boolean>(Boolean(settings?.requireAdmin2FA));
  const [customTermsMarkdown, setCustomTermsMarkdown] = useState(settings?.customTermsMarkdown || "");
  const [customPrivacyMarkdown, setCustomPrivacyMarkdown] = useState(settings?.customPrivacyMarkdown || "");
  const [customCookiesMarkdown, setCustomCookiesMarkdown] = useState(settings?.customCookiesMarkdown || "");
  const [legalPolicyMode, setLegalPolicyMode] = useState<"append" | "override">(
    settings?.legalPolicyMode === "override" ? "override" : "append",
  );
  const [legalJurisdiction, setLegalJurisdiction] = useState(settings?.legalJurisdiction || "");
  const [legalEffectiveDate, setLegalEffectiveDate] = useState(settings?.legalEffectiveDate || "");
  const [legalPreviewDoc, setLegalPreviewDoc] = useState<"terms" | "privacy" | "cookies" | null>(null);

  // OAuth 2.0 Social Login state
  const [githubClientId, setGithubClientId] = useState(settings?.githubClientId || "");
  const [githubClientSecret, setGithubClientSecret] = useState("");
  const [clearGithubClientSecret, setClearGithubClientSecret] = useState(false);
  const [gitlabClientId, setGitlabClientId] = useState(settings?.gitlabClientId || "");
  const [gitlabClientSecret, setGitlabClientSecret] = useState("");
  const [clearGitlabClientSecret, setClearGitlabClientSecret] = useState(false);
  const [gitlabUrl, setGitlabUrl] = useState(settings?.gitlabUrl || "https://gitlab.com");
  const [copiedCallbackProvider, setCopiedCallbackProvider] = useState<"github" | "gitlab" | null>(null);

  // Numbered Server Rules state
  const [instanceRules, setInstanceRules] = useState<AdminInstanceRule[]>([]);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [newRuleText, setNewRuleText] = useState("");
  const [newRuleHint, setNewRuleHint] = useState("");
  const [editingRuleId, setEditingRuleId] = useState<number | null>(null);
  const [editingRuleText, setEditingRuleText] = useState("");
  const [editingRuleHint, setEditingRuleHint] = useState("");

  // Config export state
  const [exportedEnv, setExportedEnv] = useState<{ envSnippet: string; dockerComposeSnippet: string } | null>(null);

  // Invite creation state
  const [inviteRecipientEmail, setInviteRecipientEmail] = useState("");
  const [inviteNote, setInviteNote] = useState("");
  const [inviteMaxUses, setInviteMaxUses] = useState("5");
  const [inviteExpiresInDays, setInviteExpiresInDays] = useState("14");
  const [inviteRole, setInviteRole] = useState("user");
  const [inviteCredits, setInviteCredits] = useState("500");
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const loadRules = useCallback(async () => {
    try {
      const res = await getAdminInstanceRules();
      if (Array.isArray(res.rules)) {
        setInstanceRules(res.rules);
      }
    } catch {
      // Ignore in offline/mock test environments
    }
  }, []);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  const handleAddRule = async () => {
    if (!newRuleText.trim()) return;
    setRulesLoading(true);
    try {
      const res = await createAdminInstanceRule({
        text: newRuleText.trim(),
        hint: newRuleHint.trim() || null,
        priority: instanceRules.length + 1,
      });
      const next = [...instanceRules, res.rule];
      setInstanceRules(next);
      setNewRuleText("");
      setNewRuleHint("");
      notifyInstanceBrandingUpdated({ rules: next });
    } catch {
      // Ignore
    } finally {
      setRulesLoading(false);
    }
  };

  const handleSaveEditRule = async (id: number) => {
    if (!editingRuleText.trim()) return;
    setRulesLoading(true);
    try {
      const res = await updateAdminInstanceRule(id, {
        text: editingRuleText.trim(),
        hint: editingRuleHint.trim() || null,
      });
      const next = instanceRules.map((r) => (r.id === id ? res.rule : r));
      setInstanceRules(next);
      setEditingRuleId(null);
      notifyInstanceBrandingUpdated({ rules: next });
    } catch {
      // Ignore
    } finally {
      setRulesLoading(false);
    }
  };

  const handleDeleteRule = async (id: number) => {
    setRulesLoading(true);
    try {
      await deleteAdminInstanceRule(id);
      const next = instanceRules.filter((r) => r.id !== id);
      setInstanceRules(next);
      notifyInstanceBrandingUpdated({ rules: next });
    } catch {
      // Ignore
    } finally {
      setRulesLoading(false);
    }
  };

  const handleSeedDefaultRules = async () => {
    setRulesLoading(true);
    try {
      const created: AdminInstanceRule[] = [...instanceRules];
      for (let i = 0; i < DEFAULT_INSTANCE_RULES.length; i++) {
        const tmpl = DEFAULT_INSTANCE_RULES[i]!;
        if (created.some((r) => r.text.toLowerCase() === tmpl.text.toLowerCase())) continue;
        const res = await createAdminInstanceRule({
          text: tmpl.text,
          hint: tmpl.hint,
          priority: created.length + 1,
        });
        created.push(res.rule);
      }
      setInstanceRules(created);
      notifyInstanceBrandingUpdated({ rules: created });
    } catch {
      // Ignore
    } finally {
      setRulesLoading(false);
    }
  };

  useEffect(() => {
    if (!settings) return;
    setInstanceName(settings.instanceName || "ModelScript Network");
    setInstanceBadge(settings.instanceBadge ?? "");
    setInstanceTagline(settings.instanceTagline || "The Federated Scientific & Engineering Network");
    setInstanceDescription(settings.instanceDescription || "");
    setContactEmail(settings.contactEmail || "");
    setBrandLogoUrl(settings.brandLogoUrl || "");
    setBrandLogoDarkUrl(settings.brandLogoDarkUrl || "");
    setBrandFaviconUrl(settings.brandFaviconUrl || "");
    setBrandAccentColor(settings.brandAccentColor || "#06b6d4");
    setDocsBaseUrl(settings.docsBaseUrl || "https://modelscript.org");
    setShowPoweredBy(settings.showPoweredBy ?? true);
    setRegistrationMode(settings.registrationMode || "open");
    setAllowedDomainsRaw((settings.allowedEmailDomains || []).join(", "));
    setFederationMode(settings.federationMode || "open");
    setMaintenanceMode(Boolean(settings.maintenanceMode));
    setMaintenanceLevel(settings.maintenanceLevel || (settings.maintenanceMode ? "read_only" : "off"));
    setMaintenanceEta(settings.maintenanceEta || "");
    setAnnouncementBanner(settings.announcementBanner || "");
    setAnnouncementLevel(settings.announcementLevel || "info");
    setAutoQuarantineThreshold(String(settings.autoQuarantineReportThreshold ?? 5));
    setBackupRetentionCount(String(settings.backupRetentionCount ?? 14));
    setAutoBackupIntervalHours(String(settings.autoBackupIntervalHours ?? 0));
    setAutoFilterKeywordsRaw((settings.autoFilterKeywords || []).join(", "));
    setAutoFilterAction(settings.autoFilterAction || "cw");
    setWaitlistEnabled(Boolean(settings.waitlistEnabled));
    setUserInvitesEnabled(settings.userInvitesEnabled ?? true);
    setOnboardingWizardEnabled(settings.onboardingWizardEnabled ?? true);
    setAcademicFastTrackEnabled(settings.academicFastTrackEnabled ?? true);
    if (settings.academicDomainPatterns) {
      setAcademicDomainPatternsRaw(settings.academicDomainPatterns.join(", "));
    }
    setRequireAdmin2FA(Boolean(settings.requireAdmin2FA));
    setCustomTermsMarkdown(settings.customTermsMarkdown || "");
    setCustomPrivacyMarkdown(settings.customPrivacyMarkdown || "");
    setCustomCookiesMarkdown(settings.customCookiesMarkdown || "");
    setLegalPolicyMode(settings.legalPolicyMode === "override" ? "override" : "append");
    setLegalJurisdiction(settings.legalJurisdiction || "");
    setLegalEffectiveDate(settings.legalEffectiveDate || "");
    setGithubClientId(settings.githubClientId || "");
    setGithubClientSecret("");
    setClearGithubClientSecret(false);
    setGitlabClientId(settings.gitlabClientId || "");
    setGitlabClientSecret("");
    setClearGitlabClientSecret(false);
    setGitlabUrl(settings.gitlabUrl || "https://gitlab.com");
  }, [settings]);

  const handleSave = async () => {
    const allowedEmailDomains = allowedDomainsRaw
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    const autoFilterKeywords = autoFilterKeywordsRaw
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    const academicDomainPatterns = academicDomainPatternsRaw
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    const patch: Partial<AdminInstanceSettings> = {
      instanceName: instanceName.trim() || "ModelScript Network",
      instanceBadge: instanceBadge.trim(),
      instanceTagline: instanceTagline.trim(),
      instanceDescription: instanceDescription.trim(),
      contactEmail: contactEmail.trim(),
      brandLogoUrl: brandLogoUrl.trim(),
      brandLogoDarkUrl: brandLogoDarkUrl.trim(),
      brandFaviconUrl: brandFaviconUrl.trim(),
      brandAccentColor: brandAccentColor.trim() || "#06b6d4",
      docsBaseUrl: docsBaseUrl.trim() || "https://modelscript.org",
      showPoweredBy,
      registrationMode,
      allowedEmailDomains,
      federationMode,
      maintenanceMode,
      maintenanceLevel,
      maintenanceEta: maintenanceEta.trim(),
      announcementBanner: announcementBanner.trim(),
      announcementLevel,
      autoQuarantineReportThreshold: Math.max(0, parseInt(autoQuarantineThreshold, 10) || 0),
      backupRetentionCount: Math.max(1, parseInt(backupRetentionCount, 10) || 14),
      autoBackupIntervalHours: Math.max(0, parseInt(autoBackupIntervalHours, 10) || 0),
      autoFilterKeywords,
      autoFilterAction,
      waitlistEnabled,
      userInvitesEnabled,
      onboardingWizardEnabled,
      academicFastTrackEnabled,
      academicDomainPatterns,
      requireAdmin2FA,
      customTermsMarkdown: customTermsMarkdown.trim(),
      customPrivacyMarkdown: customPrivacyMarkdown.trim(),
      customCookiesMarkdown: customCookiesMarkdown.trim(),
      legalPolicyMode,
      legalJurisdiction: legalJurisdiction.trim(),
      legalEffectiveDate: legalEffectiveDate.trim(),
      githubClientId: githubClientId.trim(),
      gitlabClientId: gitlabClientId.trim(),
      gitlabUrl: (gitlabUrl.trim() || "https://gitlab.com").replace(/\/$/, ""),
    };
    if (clearGithubClientSecret) {
      patch.clearGithubClientSecret = true;
    } else if (githubClientSecret.trim()) {
      patch.githubClientSecret = githubClientSecret.trim();
    }
    if (clearGitlabClientSecret) {
      patch.clearGitlabClientSecret = true;
    } else if (gitlabClientSecret.trim()) {
      patch.gitlabClientSecret = gitlabClientSecret.trim();
    }
    await onSaveSettings(patch);
    setGithubClientSecret("");
    setClearGithubClientSecret(false);
    setGitlabClientSecret("");
    setClearGitlabClientSecret(false);
    notifyInstanceBrandingUpdated(patch);
  };

  const handleExportEnvConfig = async () => {
    try {
      const data = await exportInstanceEnvConfig();
      setExportedEnv({
        envSnippet: data.envSnippet,
        dockerComposeSnippet: data.dockerComposeSnippet,
      });
    } catch {
      // Handled by caller
    }
  };

  const handleCreateInvite = async () => {
    await onCreateInvite({
      note: inviteNote.trim() || undefined,
      maxUses: Math.max(1, parseInt(inviteMaxUses, 10) || 1),
      expiresInDays: Math.max(1, parseInt(inviteExpiresInDays, 10) || 14),
      assignedRole: inviteRole,
      initialCredits: Math.max(0, parseInt(inviteCredits, 10) || 0),
      recipientEmail: inviteRecipientEmail.trim() || undefined,
    });
    setInviteNote("");
    setInviteRecipientEmail("");
  };

  const handleCopyInviteLink = (code: string) => {
    const origin = typeof window !== "undefined" ? window.location.origin : "https://modelscript.net";
    const link = `${origin}/signup?invite=${encodeURIComponent(code)}`;
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(link);
    }
    setCopiedCode(code);
    setTimeout(() => setCopiedCode(null), 2000);
  };

  return (
    <div>
      {/* ── INSTANCE IDENTITY, WHITE-LABEL BRANDING & NODEINFO ── */}
      <Card style={{ marginBottom: "24px" }}>
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <span style={{ fontWeight: 700, fontSize: "14px" }}>
              Instance Identity, White-Label Branding &amp; NodeInfo 2.0/2.1 Metadata
            </span>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
              Configure your instance brand name, header badge, logos, accent color, documentation URL, and operator
              contact advertised to users and ActivityPub peers.
            </span>
          </Box>
          <ActionButton
            $variant="secondary"
            type="button"
            onClick={() => void handleExportEnvConfig()}
            disabled={loading}
          >
            <DownloadIcon size={14} />
            <span>Export .env &amp; Docker Config</span>
          </ActionButton>
        </Box>

        {exportedEnv && (
          <Box
            mt={2}
            display="grid"
            style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "12px" }}
          >
            <Box>
              <div style={{ fontSize: "11px", fontWeight: 700, marginBottom: "4px" }}>.env Configuration Snippet</div>
              <pre
                style={{
                  background: "var(--color-bg-primary)",
                  border: "1px solid var(--color-border-primary)",
                  borderRadius: "6px",
                  padding: "10px",
                  fontSize: "11px",
                  fontFamily: "monospace",
                  margin: 0,
                  overflowX: "auto",
                }}
              >
                {exportedEnv.envSnippet}
              </pre>
            </Box>
            <Box>
              <div style={{ fontSize: "11px", fontWeight: 700, marginBottom: "4px" }}>docker-compose.yml Snippet</div>
              <pre
                style={{
                  background: "var(--color-bg-primary)",
                  border: "1px solid var(--color-border-primary)",
                  borderRadius: "6px",
                  padding: "10px",
                  fontSize: "11px",
                  fontFamily: "monospace",
                  margin: 0,
                  overflowX: "auto",
                }}
              >
                {exportedEnv.dockerComposeSnippet}
              </pre>
            </Box>
          </Box>
        )}

        {/* Live Brand Preview */}
        <Box
          mt={2}
          p={2}
          data-testid="admin-brand-preview"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            borderRadius: "12px",
            border: "1px solid var(--color-border-primary)",
            background: "var(--color-bg-primary)",
            padding: "10px 14px",
          }}
        >
          <Box display="flex" alignItems="center" gap={2}>
            <BrandMark
              size={36}
              logoUrl={brandLogoUrl}
              alt={instanceName || "ModelScript Network"}
              accentColor={brandAccentColor}
            />
            <Box display="flex" flexDirection="column">
              <Box display="flex" alignItems="center" gap={1} style={{ lineHeight: 1.05 }}>
                <span
                  style={{
                    fontWeight: 600,
                    fontSize: "16px",
                    letterSpacing: "0em",
                    fontFeatureSettings: "normal",
                  }}
                >
                  {instanceName.trim() || "ModelScript Network"}
                </span>
                <span
                  style={{
                    width: "6px",
                    height: "6px",
                    borderRadius: "999px",
                    backgroundColor: brandAccentColor || "#22d3ee",
                    display: "inline-block",
                  }}
                />
                {instanceBadge.trim() && (
                  <span
                    style={{
                      fontSize: "10px",
                      fontWeight: 700,
                      textTransform: "uppercase",
                      padding: "1.5px 5px",
                      borderRadius: "5px",
                      background: "rgba(6, 182, 212, 0.14)",
                      border: `1px solid ${brandAccentColor || "#06b6d4"}`,
                      color: brandAccentColor || "#06b6d4",
                    }}
                  >
                    {instanceBadge.trim()}
                  </span>
                )}
              </Box>
              <span
                style={{
                  fontSize: "11.5px",
                  fontFamily: "var(--ms-font-mono, monospace)",
                  color: "var(--color-text-muted)",
                  marginTop: "3px",
                }}
              >
                {typeof window !== "undefined" ? window.location.host : "modelscript.net"}
              </span>
            </Box>
          </Box>
          <Box display="flex" alignItems="center" gap={2}>
            {showPoweredBy && (
              <span style={{ fontSize: "11px", color: "var(--color-text-muted)" }}>Powered by ModelScript</span>
            )}
            <span
              style={{
                padding: "2px 6px",
                borderRadius: "6px",
                fontFamily: "var(--ms-font-mono, monospace)",
                fontSize: "11px",
                fontWeight: 600,
                color: "var(--color-text-muted)",
                border: "1px solid var(--color-border-primary)",
              }}
            >
              ⌘K
            </span>
          </Box>
        </Box>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px" }} mt={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Instance Name</label>
            <Input
              aria-label="Instance Name"
              value={instanceName}
              onChange={(e) => setInstanceName(e.target.value)}
              placeholder="ModelScript Network"
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Header Badge Pill (Optional)</label>
            <Input
              aria-label="Instance Badge"
              value={instanceBadge}
              onChange={(e) => setInstanceBadge(e.target.value)}
              placeholder="e.g. Lab, Internal, Beta"
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Operator Contact Email</label>
            <Input
              aria-label="Operator Contact Email"
              value={contactEmail}
              onChange={(e) => setContactEmail(e.target.value)}
              placeholder="admin@example.org"
            />
          </Box>
        </Box>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "12px" }} mt={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Instance Tagline / Subtitle</label>
            <Input
              aria-label="Instance Tagline"
              value={instanceTagline}
              onChange={(e) => setInstanceTagline(e.target.value)}
              placeholder="The Federated Scientific & Engineering Network"
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Documentation Portal Base URL</label>
            <Input
              aria-label="Documentation Base URL"
              value={docsBaseUrl}
              onChange={(e) => setDocsBaseUrl(e.target.value)}
              placeholder="https://modelscript.org"
            />
          </Box>
        </Box>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "12px" }} mt={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Light Brand Logo URL</label>
            <Input
              aria-label="Brand Logo URL"
              value={brandLogoUrl}
              onChange={(e) => setBrandLogoUrl(e.target.value)}
              placeholder="/network-logo.svg or https://..."
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Dark Brand Logo URL</label>
            <Input
              aria-label="Brand Dark Logo URL"
              value={brandLogoDarkUrl}
              onChange={(e) => setBrandLogoDarkUrl(e.target.value)}
              placeholder="/network-logo.svg or https://..."
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Favicon URL</label>
            <Input
              aria-label="Brand Favicon URL"
              value={brandFaviconUrl}
              onChange={(e) => setBrandFaviconUrl(e.target.value)}
              placeholder="/favicon.ico or https://..."
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Accent Color (Hex)</label>
            <Input
              aria-label="Brand Accent Color"
              value={brandAccentColor}
              onChange={(e) => setBrandAccentColor(e.target.value)}
              placeholder="#06b6d4"
            />
          </Box>
        </Box>

        <Box display="flex" alignItems="center" gap={2} mt={2}>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              aria-label="Show Powered by ModelScript"
              checked={showPoweredBy}
              onChange={(e) => setShowPoweredBy(e.target.checked)}
            />
            Display subtle &ldquo;Powered by ModelScript&rdquo; attribution link in sidebar footer
          </label>
        </Box>

        <Box display="flex" flexDirection="column" gap={1} mt={2}>
          <label style={{ fontSize: "12px", fontWeight: 600 }}>Instance Description</label>
          <Textarea
            aria-label="Instance Description"
            value={instanceDescription}
            onChange={(e) => setInstanceDescription(e.target.value)}
            placeholder="Polyglot Cyber-Physical Systems Modeling & Simulation Hub"
          />
        </Box>
      </Card>

      {/* ── EMAIL TRANSPORT, SMTP HANDSHAKE & TEMPLATE STUDIO ── */}
      <AdminEmailStudioCard />

      {/* ── REGISTRATION, FEDERATION & AUTOMATION POLICIES ── */}
      <Card style={{ marginBottom: "24px" }}>
        <span style={{ fontWeight: 700, fontSize: "14px" }}>
          Registration, Federation Topology &amp; Safety Policies
        </span>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "12px" }} mt={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Registration Policy</label>
            <Select
              aria-label="Registration Policy"
              value={registrationMode}
              onChange={(e) => setRegistrationMode(e.target.value as typeof registrationMode)}
            >
              <option value="open">Open Public Registration</option>
              <option value="invite_only">Invite-Only (Requires Invite Token)</option>
              <option value="domain_allowlist">Corporate Email Domain Allowlist</option>
              <option value="closed">Closed (Admin Provisioning Only)</option>
            </Select>
          </Box>

          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Federation Topology Mode</label>
            <Select
              aria-label="Federation Topology Mode"
              value={federationMode}
              onChange={(e) => setFederationMode(e.target.value as typeof federationMode)}
            >
              <option value="open">Open Fediverse (Blocklist Mode)</option>
              <option value="allowlist">Corporate Allowlist Only (Trusted Peers)</option>
              <option value="disabled">Air-Gapped / Federation Disabled</option>
            </Select>
          </Box>

          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Auto-Quarantine Report Threshold</label>
            <Input
              aria-label="Auto-Quarantine Report Threshold"
              type="number"
              min="0"
              value={autoQuarantineThreshold}
              onChange={(e) => setAutoQuarantineThreshold(e.target.value)}
            />
          </Box>

          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Hot Backup Retention Count</label>
            <Input
              aria-label="Hot Backup Retention Count"
              type="number"
              min="1"
              value={backupRetentionCount}
              onChange={(e) => setBackupRetentionCount(e.target.value)}
            />
          </Box>

          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Scheduled Auto-Backup Interval</label>
            <Select
              aria-label="Scheduled Auto-Backup Interval"
              value={autoBackupIntervalHours}
              onChange={(e) => setAutoBackupIntervalHours(e.target.value)}
            >
              <option value="0">Manual Snapshots Only (Off)</option>
              <option value="6">Every 6 Hours</option>
              <option value="12">Every 12 Hours</option>
              <option value="24">Daily (Every 24 Hours)</option>
              <option value="168">Weekly (Every 168 Hours)</option>
            </Select>
          </Box>
        </Box>

        {registrationMode === "domain_allowlist" && (
          <Box display="flex" flexDirection="column" gap={1} mt={2}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>
              Allowed Corporate Email Domains (comma-separated)
            </label>
            <Input
              aria-label="Allowed Corporate Email Domains"
              placeholder="acme.corp, engineering.university.edu"
              value={allowedDomainsRaw}
              onChange={(e) => setAllowedDomainsRaw(e.target.value)}
            />
          </Box>
        )}

        {/* Automated Keyword & Regex Content Filter */}
        <Box display="grid" style={{ gridTemplateColumns: "2fr 1fr", gap: "12px" }} mt={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>
              Automated Content Filter Keywords / Regex Rules (comma-separated)
            </label>
            <Input
              aria-label="Automated Content Filter Keywords"
              placeholder="crypto giveaway, /spam-link\.(xyz|top)/i, Export Control ITAR"
              value={autoFilterKeywordsRaw}
              onChange={(e) => setAutoFilterKeywordsRaw(e.target.value)}
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Automated Filter Action</label>
            <Select
              aria-label="Automated Filter Action"
              value={autoFilterAction}
              onChange={(e) => setAutoFilterAction(e.target.value as typeof autoFilterAction)}
            >
              <option value="cw">Apply Content Warning (CW Blur)</option>
              <option value="silence">Silence Post (Followers-Only)</option>
              <option value="quarantine">Auto-Quarantine &amp; Flag</option>
            </Select>
          </Box>
        </Box>

        {/* Growth, Onboarding & Access Control (Setup Wizard Parity) */}
        <Box mt={3} pt={2} style={{ borderTop: "1px solid var(--color-border-primary)" }}>
          <span style={{ fontWeight: 700, fontSize: "13px" }}>Growth, Onboarding &amp; Access Control</span>
          <Box
            display="grid"
            style={{ gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "10px" }}
            mt={2}
          >
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <input type="checkbox" checked={waitlistEnabled} onChange={(e) => setWaitlistEnabled(e.target.checked)} />
              Enable Public Waitlist Queue (When Invite-Only)
            </label>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={academicFastTrackEnabled}
                onChange={(e) => setAcademicFastTrackEnabled(e.target.checked)}
              />
              Enable Academic Fast-Track Auto-Verification
            </label>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={userInvitesEnabled}
                onChange={(e) => setUserInvitesEnabled(e.target.checked)}
              />
              Allow Peer-to-Peer Member Invite Codes
            </label>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={onboardingWizardEnabled}
                onChange={(e) => setOnboardingWizardEnabled(e.target.checked)}
              />
              Show Guided Post-Signup Onboarding Wizard
            </label>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              <input type="checkbox" checked={requireAdmin2FA} onChange={(e) => setRequireAdmin2FA(e.target.checked)} />
              Enforce Mandatory 2FA / TOTP for Admin Roles
            </label>
          </Box>

          {academicFastTrackEnabled && (
            <Box display="flex" flexDirection="column" gap={1} mt={2}>
              <label style={{ fontSize: "12px", fontWeight: 600 }}>
                Academic &amp; Research Institution Domain Patterns (comma-separated wildcards)
              </label>
              <Input
                aria-label="Academic Domain Patterns"
                placeholder="*.edu, *.ac.uk, *.edu.au, *.eth.ch, *.mpg.de"
                value={academicDomainPatternsRaw}
                onChange={(e) => setAcademicDomainPatternsRaw(e.target.value)}
              />
            </Box>
          )}
        </Box>
      </Card>

      {/* ── OAUTH 2.0 SOCIAL LOGIN PROVIDERS (GITHUB & GITLAB) ── */}
      <Card style={{ marginBottom: "24px" }} data-testid="admin-oauth-providers-card">
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <Box display="flex" alignItems="center" gap={2}>
              <KeyIcon size={16} />
              <span style={{ fontWeight: 700, fontSize: "14px" }}>
                OAuth 2.0 Social Login &amp; Git Forge Providers (GitHub &amp; GitLab)
              </span>
              <Badge
                $variant={
                  (githubClientId.trim() && (settings?.githubClientSecretConfigured || githubClientSecret.trim())) ||
                  (gitlabClientId.trim() && (settings?.gitlabClientSecretConfigured || gitlabClientSecret.trim()))
                    ? "success"
                    : "neutral"
                }
              >
                {githubClientId.trim() &&
                (settings?.githubClientSecretConfigured || githubClientSecret.trim()) &&
                gitlabClientId.trim() &&
                (settings?.gitlabClientSecretConfigured || gitlabClientSecret.trim())
                  ? "GitHub + GitLab Active"
                  : githubClientId.trim() && (settings?.githubClientSecretConfigured || githubClientSecret.trim())
                    ? "GitHub Active"
                    : gitlabClientId.trim() && (settings?.gitlabClientSecretConfigured || gitlabClientSecret.trim())
                      ? "GitLab Active"
                      : "Unconfigured"}
              </Badge>
            </Box>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
              Configure OAuth 2.0 Client IDs and Client Secrets for one-click Sign In with GitHub and GitLab. Secrets
              are encrypted at rest using AES-256-GCM or can be locked declaratively via <code>GITHUB_CLIENT_ID</code> /{" "}
              <code>GITLAB_CLIENT_ID</code> environment variables.
            </span>
          </Box>
          <ActionButton
            $variant="primary"
            type="button"
            onClick={() => void handleSave()}
            disabled={loading}
            data-testid="save-oauth-settings-btn"
          >
            <CheckIcon size={13} />
            <span>Save OAuth Credentials</span>
          </ActionButton>
        </Box>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: "16px" }} mt={3}>
          {/* GitHub OAuth Panel */}
          <Box
            p={3}
            style={{
              borderRadius: "10px",
              border: "1px solid var(--color-border-primary)",
              background: "var(--color-bg-secondary)",
            }}
          >
            <Box display="flex" justifyContent="space-between" alignItems="center" mb={2}>
              <Box display="flex" alignItems="center" gap={2}>
                <span style={{ fontWeight: 700, fontSize: "13px" }}>GitHub OAuth App</span>
                {settings?.lockedByEnv?.includes("githubClientId") && <Badge $variant="neutral">Locked by ENV</Badge>}
              </Box>
              <Badge
                $variant={
                  githubClientId.trim() && (settings?.githubClientSecretConfigured || githubClientSecret.trim())
                    ? "success"
                    : "warning"
                }
              >
                {githubClientId.trim() && (settings?.githubClientSecretConfigured || githubClientSecret.trim())
                  ? "Configured"
                  : "Not Configured"}
              </Badge>
            </Box>

            <Box display="flex" flexDirection="column" gap={2}>
              <Box display="flex" flexDirection="column" gap={1}>
                <label style={{ fontSize: "12px", fontWeight: 600 }}>GitHub Client ID</label>
                <Input
                  aria-label="GitHub Client ID"
                  placeholder="Ov23li... or Iv1...."
                  value={githubClientId}
                  disabled={Boolean(settings?.lockedByEnv?.includes("githubClientId"))}
                  onChange={(e) => setGithubClientId(e.target.value)}
                  data-testid="oauth-github-client-id-input"
                />
              </Box>

              <Box display="flex" flexDirection="column" gap={1}>
                <Box display="flex" justifyContent="space-between" alignItems="center">
                  <label style={{ fontSize: "12px", fontWeight: 600 }}>GitHub Client Secret</label>
                  {settings?.githubClientSecretConfigured && !clearGithubClientSecret && (
                    <span style={{ fontSize: "11px", color: "var(--color-text-muted)" }}>
                      Stored: <code>{settings.githubClientSecretMasked || "••••••••"}</code>
                    </span>
                  )}
                </Box>
                <Box display="flex" gap={2} alignItems="center">
                  <Input
                    aria-label="GitHub Client Secret"
                    type="password"
                    placeholder={
                      settings?.githubClientSecretConfigured && !clearGithubClientSecret
                        ? "Leave blank to keep stored secret, or enter new secret"
                        : "Enter GitHub OAuth Client Secret"
                    }
                    value={githubClientSecret}
                    disabled={Boolean(settings?.lockedByEnv?.includes("githubClientSecret"))}
                    onChange={(e) => {
                      setGithubClientSecret(e.target.value);
                      if (e.target.value) setClearGithubClientSecret(false);
                    }}
                    data-testid="oauth-github-client-secret-input"
                  />
                  {settings?.githubClientSecretConfigured && !settings?.lockedByEnv?.includes("githubClientSecret") && (
                    <ActionButton
                      type="button"
                      $variant={clearGithubClientSecret ? "danger" : "secondary"}
                      onClick={() => {
                        setClearGithubClientSecret(!clearGithubClientSecret);
                        setGithubClientSecret("");
                      }}
                      title="Clear stored GitHub Client Secret on next save"
                    >
                      <TrashIcon size={12} />
                      <span>{clearGithubClientSecret ? "Will Clear" : "Clear"}</span>
                    </ActionButton>
                  )}
                </Box>
              </Box>

              <Box display="flex" flexDirection="column" gap={1} mt={1}>
                <span style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-text-muted)" }}>
                  Authorization Callback URL (GitHub → Settings → Developer settings → OAuth Apps):
                </span>
                <Box display="flex" alignItems="center" gap={2}>
                  <code
                    style={{
                      flex: 1,
                      padding: "6px 8px",
                      borderRadius: "6px",
                      fontSize: "11px",
                      background: "var(--color-bg-primary)",
                      border: "1px solid var(--color-border-primary)",
                      overflowX: "auto",
                    }}
                  >
                    {`${typeof window !== "undefined" ? window.location.origin : "http://localhost:3000"}/api/v1/auth/callback/github`}
                  </code>
                  <ActionButton
                    type="button"
                    $variant="secondary"
                    onClick={() => {
                      const url = `${typeof window !== "undefined" ? window.location.origin : "http://localhost:3000"}/api/v1/auth/callback/github`;
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        void navigator.clipboard.writeText(url);
                      }
                      setCopiedCallbackProvider("github");
                      setTimeout(() => setCopiedCallbackProvider(null), 2000);
                    }}
                  >
                    {copiedCallbackProvider === "github" ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    <span>{copiedCallbackProvider === "github" ? "Copied" : "Copy"}</span>
                  </ActionButton>
                </Box>
              </Box>
            </Box>
          </Box>

          {/* GitLab OAuth Panel */}
          <Box
            p={3}
            style={{
              borderRadius: "10px",
              border: "1px solid var(--color-border-primary)",
              background: "var(--color-bg-secondary)",
            }}
          >
            <Box display="flex" justifyContent="space-between" alignItems="center" mb={2}>
              <Box display="flex" alignItems="center" gap={2}>
                <span style={{ fontWeight: 700, fontSize: "13px" }}>GitLab OAuth Application</span>
                {settings?.lockedByEnv?.includes("gitlabClientId") && <Badge $variant="neutral">Locked by ENV</Badge>}
              </Box>
              <Badge
                $variant={
                  gitlabClientId.trim() && (settings?.gitlabClientSecretConfigured || gitlabClientSecret.trim())
                    ? "success"
                    : "warning"
                }
              >
                {gitlabClientId.trim() && (settings?.gitlabClientSecretConfigured || gitlabClientSecret.trim())
                  ? "Configured"
                  : "Not Configured"}
              </Badge>
            </Box>

            <Box display="flex" flexDirection="column" gap={2}>
              <Box display="flex" flexDirection="column" gap={1}>
                <label style={{ fontSize: "12px", fontWeight: 600 }}>GitLab Application ID (Client ID)</label>
                <Input
                  aria-label="GitLab Client ID"
                  placeholder="Enter GitLab Application ID"
                  value={gitlabClientId}
                  disabled={Boolean(settings?.lockedByEnv?.includes("gitlabClientId"))}
                  onChange={(e) => setGitlabClientId(e.target.value)}
                  data-testid="oauth-gitlab-client-id-input"
                />
              </Box>

              <Box display="flex" flexDirection="column" gap={1}>
                <Box display="flex" justifyContent="space-between" alignItems="center">
                  <label style={{ fontSize: "12px", fontWeight: 600 }}>GitLab Client Secret</label>
                  {settings?.gitlabClientSecretConfigured && !clearGitlabClientSecret && (
                    <span style={{ fontSize: "11px", color: "var(--color-text-muted)" }}>
                      Stored: <code>{settings.gitlabClientSecretMasked || "••••••••"}</code>
                    </span>
                  )}
                </Box>
                <Box display="flex" gap={2} alignItems="center">
                  <Input
                    aria-label="GitLab Client Secret"
                    type="password"
                    placeholder={
                      settings?.gitlabClientSecretConfigured && !clearGitlabClientSecret
                        ? "Leave blank to keep stored secret, or enter new secret"
                        : "Enter GitLab OAuth Secret (gloas-...)"
                    }
                    value={gitlabClientSecret}
                    disabled={Boolean(settings?.lockedByEnv?.includes("gitlabClientSecret"))}
                    onChange={(e) => {
                      setGitlabClientSecret(e.target.value);
                      if (e.target.value) setClearGitlabClientSecret(false);
                    }}
                    data-testid="oauth-gitlab-client-secret-input"
                  />
                  {settings?.gitlabClientSecretConfigured && !settings?.lockedByEnv?.includes("gitlabClientSecret") && (
                    <ActionButton
                      type="button"
                      $variant={clearGitlabClientSecret ? "danger" : "secondary"}
                      onClick={() => {
                        setClearGitlabClientSecret(!clearGitlabClientSecret);
                        setGitlabClientSecret("");
                      }}
                      title="Clear stored GitLab Client Secret on next save"
                    >
                      <TrashIcon size={12} />
                      <span>{clearGitlabClientSecret ? "Will Clear" : "Clear"}</span>
                    </ActionButton>
                  )}
                </Box>
              </Box>

              <Box display="flex" flexDirection="column" gap={1}>
                <label style={{ fontSize: "12px", fontWeight: 600 }}>GitLab Instance Base URL</label>
                <Input
                  aria-label="GitLab Base URL"
                  placeholder="https://gitlab.com"
                  value={gitlabUrl}
                  disabled={Boolean(settings?.lockedByEnv?.includes("gitlabUrl"))}
                  onChange={(e) => setGitlabUrl(e.target.value)}
                  data-testid="oauth-gitlab-url-input"
                />
              </Box>

              <Box display="flex" flexDirection="column" gap={1} mt={1}>
                <span style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-text-muted)" }}>
                  Redirect URI (GitLab → User Settings → Applications, Scopes: <code>read_user</code>):
                </span>
                <Box display="flex" alignItems="center" gap={2}>
                  <code
                    style={{
                      flex: 1,
                      padding: "6px 8px",
                      borderRadius: "6px",
                      fontSize: "11px",
                      background: "var(--color-bg-primary)",
                      border: "1px solid var(--color-border-primary)",
                      overflowX: "auto",
                    }}
                  >
                    {`${typeof window !== "undefined" ? window.location.origin : "http://localhost:3000"}/api/v1/auth/callback/gitlab`}
                  </code>
                  <ActionButton
                    type="button"
                    $variant="secondary"
                    onClick={() => {
                      const url = `${typeof window !== "undefined" ? window.location.origin : "http://localhost:3000"}/api/v1/auth/callback/gitlab`;
                      if (typeof navigator !== "undefined" && navigator.clipboard) {
                        void navigator.clipboard.writeText(url);
                      }
                      setCopiedCallbackProvider("gitlab");
                      setTimeout(() => setCopiedCallbackProvider(null), 2000);
                    }}
                  >
                    {copiedCallbackProvider === "gitlab" ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                    <span>{copiedCallbackProvider === "gitlab" ? "Copied" : "Copy"}</span>
                  </ActionButton>
                </Box>
              </Box>
            </Box>
          </Box>
        </Box>
      </Card>

      {/* ── MASTODON-STYLE NUMBERED INSTANCE SERVER RULES ── */}
      <Card style={{ marginBottom: "24px" }} data-testid="admin-instance-rules-card">
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <Box display="flex" alignItems="center" gap={2}>
              <LawIcon size={16} />
              <span style={{ fontWeight: 700, fontSize: "14px" }}>
                Numbered Instance Server Rules (Mastodon Governance Parity)
              </span>
              <Badge $variant="neutral">{instanceRules.length} configured</Badge>
            </Box>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
              Define numbered community and engineering rules displayed on <a href="/terms">/terms</a> and cited when
              issuing moderation warnings or strikes.
            </span>
          </Box>
          <ActionButton
            $variant="secondary"
            type="button"
            onClick={() => void handleSeedDefaultRules()}
            disabled={rulesLoading || loading}
            data-testid="seed-default-rules-btn"
          >
            <PlusIcon size={13} />
            <span>Seed Default Engineering &amp; Community Rules</span>
          </ActionButton>
        </Box>

        <Box display="flex" gap={2} flexWrap="wrap" mt={2}>
          <Input
            aria-label="New Rule Title"
            placeholder="Rule title (e.g. Cite simulation assumptions and solver tolerances)"
            value={newRuleText}
            onChange={(e) => setNewRuleText(e.target.value)}
            style={{ flex: "1 1 240px" }}
          />
          <Input
            aria-label="New Rule Hint"
            placeholder="Optional explanation / hint..."
            value={newRuleHint}
            onChange={(e) => setNewRuleHint(e.target.value)}
            style={{ flex: "2 1 320px" }}
          />
          <ActionButton
            $variant="primary"
            type="button"
            onClick={() => void handleAddRule()}
            disabled={rulesLoading || !newRuleText.trim()}
            data-testid="add-instance-rule-btn"
          >
            <PlusIcon size={13} />
            <span>Add Rule</span>
          </ActionButton>
        </Box>

        {instanceRules.length > 0 && (
          <Table style={{ marginTop: "12px" }}>
            <thead>
              <tr>
                <th style={{ width: "48px" }}>#</th>
                <th>Rule Text</th>
                <th>Clarification Hint</th>
                <th style={{ width: "160px" }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {instanceRules.map((rule, idx) => (
                <tr key={rule.id}>
                  <td style={{ fontWeight: 700 }}>{idx + 1}</td>
                  <td>
                    {editingRuleId === rule.id ? (
                      <Input
                        aria-label="Edit Rule Text"
                        value={editingRuleText}
                        onChange={(e) => setEditingRuleText(e.target.value)}
                      />
                    ) : (
                      <strong>{rule.text}</strong>
                    )}
                  </td>
                  <td style={{ color: "var(--color-text-muted)", fontSize: "12px" }}>
                    {editingRuleId === rule.id ? (
                      <Input
                        aria-label="Edit Rule Hint"
                        value={editingRuleHint}
                        onChange={(e) => setEditingRuleHint(e.target.value)}
                      />
                    ) : (
                      rule.hint || "—"
                    )}
                  </td>
                  <td>
                    <Box display="flex" gap={1}>
                      {editingRuleId === rule.id ? (
                        <>
                          <ActionButton
                            $variant="primary"
                            type="button"
                            onClick={() => void handleSaveEditRule(rule.id)}
                            disabled={rulesLoading}
                          >
                            Save
                          </ActionButton>
                          <ActionButton
                            $variant="secondary"
                            type="button"
                            onClick={() => setEditingRuleId(null)}
                            disabled={rulesLoading}
                          >
                            Cancel
                          </ActionButton>
                        </>
                      ) : (
                        <>
                          <ActionButton
                            $variant="secondary"
                            type="button"
                            onClick={() => {
                              setEditingRuleId(rule.id);
                              setEditingRuleText(rule.text);
                              setEditingRuleHint(rule.hint || "");
                            }}
                            disabled={rulesLoading}
                          >
                            Edit
                          </ActionButton>
                          <ActionButton
                            $variant="danger"
                            type="button"
                            onClick={() => void handleDeleteRule(rule.id)}
                            disabled={rulesLoading}
                          >
                            <TrashIcon size={12} />
                          </ActionButton>
                        </>
                      )}
                    </Box>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* ── CUSTOM INSTANCE TERMS, PRIVACY & COOKIE POLICY STUDIO ── */}
      <Card style={{ marginBottom: "24px" }} data-testid="admin-legal-studio-card">
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <span style={{ fontWeight: 700, fontSize: "14px" }}>
              Custom Instance Legal &amp; Compliance Policies (Terms, Privacy &amp; Cookies Studio)
            </span>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
              Customize <a href="/terms">/terms</a>, <a href="/privacy">/privacy</a>, and{" "}
              <a href="/cookies">/cookies</a>. Supports dynamic variables: <code>{"{{instanceName}}"}</code>,{" "}
              <code>{"{{contactEmail}}"}</code>, <code>{"{{domain}}"}</code>, <code>{"{{jurisdiction}}"}</code>,{" "}
              <code>{"{{effectiveDate}}"}</code>, <code>{"{{edition}}"}</code>, <code>{"{{registrationMode}}"}</code>,{" "}
              <code>{"{{federationMode}}"}</code>, <code>{"{{ingressMode}}"}</code>, and{" "}
              <code>{"{{remoteRetentionDays}}"}</code>.
            </span>
          </Box>
        </Box>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: "12px" }} mt={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Legal Customization Mode</label>
            <Select
              aria-label="Legal Customization Mode"
              value={legalPolicyMode}
              onChange={(e) => setLegalPolicyMode(e.target.value as "append" | "override")}
            >
              <option value="append">Addendum Mode (Highlight custom Markdown above platform baseline)</option>
              <option value="override">Full Override Mode (Replace baseline document body with custom Markdown)</option>
            </Select>
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Governing Jurisdiction / Legal Entity</label>
            <Input
              aria-label="Governing Jurisdiction"
              value={legalJurisdiction}
              onChange={(e) => setLegalJurisdiction(e.target.value)}
              placeholder="e.g. State of Delaware, USA / European Union"
            />
          </Box>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Policy Effective Date Label</label>
            <Input
              aria-label="Policy Effective Date"
              value={legalEffectiveDate}
              onChange={(e) => setLegalEffectiveDate(e.target.value)}
              placeholder="e.g. November 2026"
            />
          </Box>
        </Box>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))", gap: "12px" }} mt={3}>
          <Box display="flex" flexDirection="column" gap={1}>
            <Box display="flex" justifyContent="space-between" alignItems="center" gap={1}>
              <label style={{ fontSize: "12px", fontWeight: 600 }}>Custom Terms of Service / AUP (Markdown)</label>
              <Box display="flex" gap={1}>
                <ActionButton
                  $variant="secondary"
                  type="button"
                  onClick={() => setCustomTermsMarkdown(getDefaultTermsTemplate(edition))}
                  style={{ padding: "3px 8px", fontSize: "11px" }}
                  data-testid="populate-default-terms-btn"
                >
                  Load Template
                </ActionButton>
                <FilterPill
                  $active={legalPreviewDoc === "terms"}
                  type="button"
                  onClick={() => setLegalPreviewDoc(legalPreviewDoc === "terms" ? null : "terms")}
                >
                  <EyeIcon size={12} /> Preview
                </FilterPill>
              </Box>
            </Box>
            <Textarea
              aria-label="Custom Terms of Service"
              value={customTermsMarkdown}
              onChange={(e) => setCustomTermsMarkdown(e.target.value)}
              placeholder="# {{instanceName}} Acceptable Use Policy..."
              style={{ minHeight: "120px" }}
            />
          </Box>

          <Box display="flex" flexDirection="column" gap={1}>
            <Box display="flex" justifyContent="space-between" alignItems="center" gap={1}>
              <label style={{ fontSize: "12px", fontWeight: 600 }}>
                Custom Privacy &amp; Data Retention Policy (Markdown)
              </label>
              <Box display="flex" gap={1}>
                <ActionButton
                  $variant="secondary"
                  type="button"
                  onClick={() => setCustomPrivacyMarkdown(getDefaultPrivacyTemplate(edition))}
                  style={{ padding: "3px 8px", fontSize: "11px" }}
                  data-testid="populate-default-privacy-btn"
                >
                  Load Template
                </ActionButton>
                <FilterPill
                  $active={legalPreviewDoc === "privacy"}
                  type="button"
                  onClick={() => setLegalPreviewDoc(legalPreviewDoc === "privacy" ? null : "privacy")}
                >
                  <EyeIcon size={12} /> Preview
                </FilterPill>
              </Box>
            </Box>
            <Textarea
              aria-label="Custom Privacy Policy"
              value={customPrivacyMarkdown}
              onChange={(e) => setCustomPrivacyMarkdown(e.target.value)}
              placeholder="# {{instanceName}} Data Retention & Telemetry Policy..."
              style={{ minHeight: "120px" }}
            />
          </Box>

          <Box display="flex" flexDirection="column" gap={1}>
            <Box display="flex" justifyContent="space-between" alignItems="center" gap={1}>
              <label style={{ fontSize: "12px", fontWeight: 600 }}>
                Custom Cookie &amp; Local Storage Policy (Markdown)
              </label>
              <Box display="flex" gap={1}>
                <ActionButton
                  $variant="secondary"
                  type="button"
                  onClick={() => setCustomCookiesMarkdown(getDefaultCookiesTemplate(edition))}
                  style={{ padding: "3px 8px", fontSize: "11px" }}
                  data-testid="populate-default-cookies-btn"
                >
                  Load Template
                </ActionButton>
                <FilterPill
                  $active={legalPreviewDoc === "cookies"}
                  type="button"
                  onClick={() => setLegalPreviewDoc(legalPreviewDoc === "cookies" ? null : "cookies")}
                >
                  <EyeIcon size={12} /> Preview
                </FilterPill>
              </Box>
            </Box>
            <Textarea
              aria-label="Custom Cookie Policy"
              value={customCookiesMarkdown}
              onChange={(e) => setCustomCookiesMarkdown(e.target.value)}
              placeholder="# {{instanceName}} Cookie & Browser Storage Policy..."
              style={{ minHeight: "120px" }}
            />
          </Box>
        </Box>

        {legalPreviewDoc && (
          <Box
            mt={3}
            p={3}
            data-testid="admin-legal-live-preview"
            style={{
              borderRadius: "10px",
              border: "1px solid var(--color-border-primary)",
              background: "var(--color-bg-primary)",
            }}
          >
            <Box display="flex" justifyContent="space-between" alignItems="center" mb={2}>
              <span style={{ fontSize: "12px", fontWeight: 700, textTransform: "uppercase" }}>
                Live Interpolated Preview ({legalPreviewDoc.toUpperCase()})
              </span>
              <ActionButton $variant="secondary" type="button" onClick={() => setLegalPreviewDoc(null)}>
                Close Preview
              </ActionButton>
            </Box>
            <LegalMarkdownRenderer
              markdown={interpolateLegalMarkdown(
                legalPreviewDoc === "terms"
                  ? customTermsMarkdown || getDefaultTermsTemplate(edition)
                  : legalPreviewDoc === "privacy"
                    ? customPrivacyMarkdown || getDefaultPrivacyTemplate(edition)
                    : customCookiesMarkdown || getDefaultCookiesTemplate(edition),
                {
                  instanceName,
                  contactEmail,
                  legalJurisdiction,
                  legalEffectiveDate,
                  registrationMode,
                  federationMode,
                  ingressMode: settings?.ingressMode || "direct",
                  cloudflareTunnelConfigured: Boolean(settings?.cloudflareTunnelConfigured),
                  remoteContentRetentionDays: settings?.remoteContentRetentionDays ?? 90,
                  remoteMediaCacheRetentionDays: settings?.remoteMediaCacheRetentionDays ?? 30,
                },
                edition,
              )}
            />
          </Box>
        )}
      </Card>

      {/* ── MAINTENANCE MODE & GLOBAL BANNER ── */}
      <Card style={{ marginBottom: "24px" }}>
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <span style={{ fontWeight: 700, fontSize: "14px" }}>
              Maintenance Lifecycle, Takedown Posture &amp; System Announcement Banner
            </span>
            <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
              Transition between normal operations, pre-maintenance countdowns, read-only mode (pauses background
              workers and blocks non-admin writes), or full lockdown (displays the live status &amp; offline WASM
              sandbox portal).
            </span>
          </Box>
          {settings?.lockedByEnv?.includes("maintenanceMode") && (
            <Badge $variant="warning">Locked by MSX_MAINTENANCE_MODE</Badge>
          )}
        </Box>

        <Box display="flex" alignItems="center" gap={3} flexWrap="wrap" mt={2}>
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: "8px",
              fontSize: "13px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              checked={maintenanceMode}
              onChange={(e) => {
                const checked = e.target.checked;
                setMaintenanceMode(checked);
                setMaintenanceLevel(checked ? (maintenanceLevel === "lockdown" ? "lockdown" : "read_only") : "off");
              }}
            />
            Enable Read-Only Maintenance Mode (Blocks non-admin writes with HTTP 503)
          </label>

          <Select
            aria-label="Maintenance Operational Posture"
            value={maintenanceLevel}
            onChange={(e) => {
              const lvl = e.target.value as typeof maintenanceLevel;
              setMaintenanceLevel(lvl);
              setMaintenanceMode(lvl === "read_only" || lvl === "lockdown");
            }}
            style={{ padding: "6px 10px", fontSize: "12px" }}
          >
            <option value="off">Operational (Normal Traffic)</option>
            <option value="scheduled">Scheduled Window (Pre-Maintenance Countdown Banner)</option>
            <option value="read_only">Soft Maintenance (Read-Only + Workers Paused)</option>
            <option value="lockdown">Hard Lockdown (Full Status Portal + Offline WASM Sandbox)</option>
          </Select>

          <Select
            aria-label="Announcement Banner Severity"
            value={announcementLevel}
            onChange={(e) => setAnnouncementLevel(e.target.value as typeof announcementLevel)}
            style={{ padding: "6px 10px", fontSize: "12px" }}
          >
            <option value="info">Info Banner</option>
            <option value="warning">Warning Banner</option>
            <option value="critical">Critical Outage / Maintenance Banner</option>
          </Select>
        </Box>

        <Box display="grid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: "12px" }} mt={2}>
          <Box display="flex" flexDirection="column" gap={1}>
            <label style={{ fontSize: "12px", fontWeight: 600 }}>Global Announcement Banner Text</label>
            <Input
              aria-label="Global Announcement Banner Text"
              placeholder="e.g. Scheduled solver cluster upgrade at 02:00 UTC..."
              value={announcementBanner}
              onChange={(e) => setAnnouncementBanner(e.target.value)}
            />
          </Box>

          <Box display="flex" flexDirection="column" gap={1}>
            <Box display="flex" justifyContent="space-between" alignItems="center" gap={1}>
              <label style={{ fontSize: "12px", fontWeight: 600 }}>Estimated Completion (ISO Timestamp or ETA)</label>
              <Box display="flex" gap={1}>
                {[
                  { label: "+15m", mins: 15 },
                  { label: "+30m", mins: 30 },
                  { label: "+1h", mins: 60 },
                  { label: "Clear", mins: 0 },
                ].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() =>
                      setMaintenanceEta(
                        preset.mins > 0 ? new Date(Date.now() + preset.mins * 60 * 1000).toISOString() : "",
                      )
                    }
                    style={{
                      padding: "1px 6px",
                      fontSize: "10px",
                      fontWeight: 700,
                      borderRadius: "4px",
                      border: "1px solid var(--color-border-primary)",
                      background: "var(--color-bg-primary)",
                      color: "var(--color-text-muted)",
                      cursor: "pointer",
                    }}
                  >
                    {preset.label}
                  </button>
                ))}
              </Box>
            </Box>
            <Input
              aria-label="Maintenance ETA"
              placeholder="e.g. 2026-10-30T03:00:00Z"
              value={maintenanceEta}
              onChange={(e) => setMaintenanceEta(e.target.value)}
            />
          </Box>
        </Box>

        <Box display="flex" justifyContent="flex-end" mt={3}>
          <ActionButton $variant="primary" onClick={() => void handleSave()} disabled={loading}>
            <CheckIcon size={14} />
            <span>Save Instance Settings</span>
          </ActionButton>
        </Box>
      </Card>

      {/* ── INVITE CODES MANAGEMENT ── */}
      <Card>
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" alignItems="center" gap={2}>
            <KeyIcon size={16} />
            <span style={{ fontWeight: 700, fontSize: "14px" }}>Registration Invite Codes</span>
          </Box>
          <Box display="flex" gap={2} alignItems="center" flexWrap="wrap">
            <Input
              aria-label="Invite Recipient Email"
              type="email"
              placeholder="Email to invite (optional)"
              value={inviteRecipientEmail}
              onChange={(e) => setInviteRecipientEmail(e.target.value)}
              style={{ width: "180px", padding: "6px 10px", fontSize: "12px" }}
              title="Optional: automatically sends an invitation email to this address"
            />
            <Input
              aria-label="Invite Note"
              placeholder="Note (e.g. Lab Team A)"
              value={inviteNote}
              onChange={(e) => setInviteNote(e.target.value)}
              style={{ width: "150px", padding: "6px 10px", fontSize: "12px" }}
            />
            <Select
              aria-label="Assigned Role"
              value={inviteRole}
              onChange={(e) => setInviteRole(e.target.value)}
              style={{ padding: "6px 10px", fontSize: "12px" }}
              title="Assigned Account Role"
            >
              <option value="user">Role: User</option>
              <option value="moderator">Role: Moderator</option>
              <option value="auditor">Role: Auditor</option>
              <option value="admin">Role: Admin</option>
            </Select>
            <Input
              aria-label="Initial Credits"
              type="number"
              min="0"
              value={inviteCredits}
              onChange={(e) => setInviteCredits(e.target.value)}
              style={{ width: "86px", padding: "6px 10px", fontSize: "12px" }}
              title="Initial Compute Credits"
            />
            <Input
              aria-label="Max Uses"
              type="number"
              min="1"
              value={inviteMaxUses}
              onChange={(e) => setInviteMaxUses(e.target.value)}
              style={{ width: "74px", padding: "6px 10px", fontSize: "12px" }}
              title="Max Uses"
            />
            <Input
              aria-label="Expires in Days"
              type="number"
              min="1"
              value={inviteExpiresInDays}
              onChange={(e) => setInviteExpiresInDays(e.target.value)}
              style={{ width: "80px", padding: "6px 10px", fontSize: "12px" }}
              title="Expires in Days"
            />
            <ActionButton $variant="primary" onClick={() => void handleCreateInvite()} disabled={loading}>
              <PlusIcon size={13} />
              <span>Generate Invite Code</span>
            </ActionButton>
          </Box>
        </Box>

        <Table style={{ marginTop: "12px" }}>
          <thead>
            <tr>
              <th>Code</th>
              <th>Note</th>
              <th>Role / Credits</th>
              <th>Uses</th>
              <th>Status</th>
              <th>Expires</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {invites.length === 0 ? (
              <tr>
                <td colSpan={7} style={{ textAlign: "center", color: "var(--color-text-muted)", padding: "18px" }}>
                  No registration invite codes generated.
                </td>
              </tr>
            ) : (
              invites.map((inv) => {
                const used = inv.usesCount ?? inv.used_count ?? 0;
                const max = inv.maxUses ?? inv.max_uses ?? 1;
                const isRevoked = Boolean(inv.revoked ?? inv.revoked_at);
                const expires = inv.expiresAt ?? inv.expires_at ?? null;
                const role = inv.assigned_role || "user";
                const credits = inv.initial_credits ?? 500;
                return (
                  <tr key={inv.id}>
                    <td style={{ fontFamily: "monospace", fontWeight: 700 }}>{inv.code}</td>
                    <td>{inv.note || "—"}</td>
                    <td style={{ fontSize: "12px" }}>
                      <Badge $variant="neutral">{role}</Badge>{" "}
                      <span style={{ color: "var(--color-text-muted)" }}>+{credits} cr</span>
                    </td>
                    <td>
                      {used} / {max}
                    </td>
                    <td>
                      <Badge $variant={isRevoked ? "danger" : used >= max ? "neutral" : "success"}>
                        {isRevoked ? "revoked" : used >= max ? "exhausted" : "active"}
                      </Badge>
                    </td>
                    <td style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
                      {expires ? new Date(expires).toLocaleDateString() : "Never"}
                    </td>
                    <td>
                      <Box display="flex" gap={1} flexWrap="wrap">
                        {!isRevoked && (
                          <ActionButton
                            $variant="secondary"
                            type="button"
                            onClick={() => handleCopyInviteLink(inv.code)}
                            title="Copy direct signup invite URL (/signup?invite=...)"
                          >
                            <CopyIcon size={12} />
                            <span>{copiedCode === inv.code ? "Copied!" : "Copy Signup Link"}</span>
                          </ActionButton>
                        )}
                        {!isRevoked && (
                          <ActionButton
                            $variant="danger"
                            onClick={() => void onRevokeInvite(inv.id)}
                            disabled={loading}
                          >
                            <TrashIcon size={12} />
                            <span>Revoke</span>
                          </ActionButton>
                        )}
                      </Box>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </Table>
      </Card>
    </div>
  );
};
