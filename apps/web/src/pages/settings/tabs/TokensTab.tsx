// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { AlertIcon, ArrowLeftIcon, CheckCircleIcon, KeyIcon, TrashIcon } from "@primer/octicons-react";
import { Text } from "@primer/react";
import React, { useEffect, useState } from "react";
import { createApiToken, getApiTokens, revokeApiToken, type ApiTokenDto } from "../../../api";
import { CircleIconButton } from "../../../components/SharedStyles";
import { useToast } from "../../../components/ToastContext";
import { useInstanceBranding } from "../../../InstanceBrandingContext";
import { getApiErrorMessage } from "../../../util/error";
import {
  DangerButton,
  DetailSubtitle,
  DetailTitle,
  FormInput,
  FormLabel,
  Header,
  SaveButton,
  SecondaryButton,
} from "../settingsStyles";

export interface TokensTabProps {
  onBack: () => void;
}

type ApiTokenItem = ApiTokenDto & {
  prefix?: string | undefined;
  packagePattern?: string | undefined;
  expiresAt?: string | null | undefined;
};

const PAT_SCOPE_GROUPS = [
  {
    category: "Package Registry",
    scopes: [
      {
        scope: "packages:read",
        label: "packages:read",
        desc: "Download private packages & read registry metadata",
      },
      {
        scope: "packages:publish",
        label: "packages:publish (packages:write)",
        desc: "Publish new package versions (msx publish)",
      },
      {
        scope: "packages:yank",
        label: "packages:yank (packages:delete)",
        desc: "Yank or unpublish package versions",
      },
      {
        scope: "packages:manage",
        label: "packages:manage",
        desc: "Manage collaborators and access policies",
      },
    ],
  },
  {
    category: "Git Repositories",
    scopes: [
      {
        scope: "repos:read",
        label: "repos:read",
        desc: "Clone and read private Git repositories",
      },
      {
        scope: "repos:write",
        label: "repos:write",
        desc: "Push commits and branches to Git repositories",
      },
    ],
  },
  {
    category: "Account",
    scopes: [
      {
        scope: "account:read",
        label: "account:read",
        desc: "Read account profile and organization membership metadata",
      },
    ],
  },
];

const ALL_PAT_SCOPES = PAT_SCOPE_GROUPS.flatMap((g) => g.scopes.map((s) => s.scope));

export const TokensTab: React.FC<TokensTabProps> = ({ onBack }) => {
  const toast = useToast();
  const branding = useInstanceBranding();
  const brandName = branding.instanceName || "ModelScript";
  const [apiTokens, setApiTokens] = useState<ApiTokenItem[]>([]);
  const [confirmingRevokeTokenId, setConfirmingRevokeTokenId] = useState<number | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<number | null>(null);
  const [isLoadingTokens, setIsLoadingTokens] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tokenName, setTokenName] = useState("");
  const [tokenScopes, setTokenScopes] = useState<string[]>(["packages:read", "packages:publish"]);
  const [tokenPackagePattern, setTokenPackagePattern] = useState("*");
  const [tokenExpiresInDays, setTokenExpiresInDays] = useState<number>(90);
  const [createdTokenSecret, setCreatedTokenSecret] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const [isCreatingToken, setIsCreatingToken] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setIsLoadingTokens(true);
    setLoadError(null);
    getApiTokens()
      .then((data) => {
        if (!cancelled) {
          setApiTokens(data);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(getApiErrorMessage(err, "Failed to load personal access tokens."));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingTokens(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <Header>
        <CircleIconButton onClick={onBack} aria-label="Back" style={{ marginRight: "8px" }}>
          <ArrowLeftIcon size={20} />
        </CircleIconButton>
        Personal Access Tokens (PAT)
      </Header>
      <Box px={4} pb={4} style={{ overflowY: "auto" }}>
        <DetailSubtitle style={{ fontSize: "15px", lineHeight: "1.5", display: "block", marginBottom: "20px" }}>
          Personal access tokens function like API keys. You can use them to authenticate against the {brandName}{" "}
          Registry, CI/CD automated runners, and the ModelScript <code>msx</code> CLI.
        </DetailSubtitle>

        {/* Newly Created Secret Banner */}
        {createdTokenSecret && (
          <Box
            role="status"
            mb={4}
            p={4}
            style={{
              background: "var(--color-success-subtle)",
              border: "1px solid var(--color-success-fg)",
              borderRadius: "10px",
              color: "var(--color-success-fg)",
            }}
          >
            <Box display="flex" alignItems="center" justifyContent="space-between" gap={2} mb={2}>
              <Box display="flex" alignItems="center" gap={2}>
                <CheckCircleIcon size={20} />
                <Text fontWeight="bold" fontSize="16px">
                  New Token Generated Successfully
                </Text>
              </Box>
              <SecondaryButton
                type="button"
                style={{ padding: "4px 10px", fontSize: "12px" }}
                onClick={() => setCreatedTokenSecret(null)}
              >
                Dismiss
              </SecondaryButton>
            </Box>
            <Text fontSize="14px" display="block" mb={2}>
              Make sure to copy your personal access token now. You will not be able to see it again!
            </Text>
            <Box
              p={3}
              style={{
                background: "var(--color-canvas-default)",
                border: "1px solid var(--color-border-default)",
                borderRadius: "6px",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "8px",
              }}
            >
              <code
                style={{
                  fontSize: "14px",
                  fontFamily: "var(--font-mono)",
                  color: "var(--color-text-primary)",
                  wordBreak: "break-all",
                }}
              >
                {createdTokenSecret}
              </code>
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(createdTokenSecret);
                    toast.success("Token copied to clipboard!");
                  } catch {
                    toast.error("Failed to copy token to clipboard.");
                  }
                }}
                style={{
                  background: "var(--color-accent-emphasis)",
                  color: "white",
                  border: "none",
                  borderRadius: "6px",
                  padding: "6px 12px",
                  cursor: "pointer",
                  fontWeight: "600",
                  fontSize: "13px",
                  flexShrink: 0,
                }}
              >
                Copy
              </button>
            </Box>
          </Box>
        )}

        {/* Active Tokens List */}
        <Box mb={4}>
          <Box display="flex" justifyContent="space-between" alignItems="center" mb={3}>
            <DetailTitle style={{ fontWeight: "bold", fontSize: "16px" }}>
              Active Tokens ({apiTokens.length})
            </DetailTitle>
          </Box>

          {loadError && (
            <Box
              role="alert"
              mb={3}
              p={3}
              style={{
                background: "var(--color-danger-subtle)",
                color: "var(--color-danger-fg)",
                borderRadius: "6px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
              }}
            >
              <AlertIcon size={16} />
              <Text fontSize="14px">{loadError}</Text>
            </Box>
          )}

          {isLoadingTokens ? (
            <Text color="var(--color-fg-muted)">Loading your tokens...</Text>
          ) : apiTokens.length === 0 ? (
            <Box
              p={4}
              textAlign="center"
              style={{ border: "1px dashed var(--color-border-default)", borderRadius: "8px" }}
            >
              <Text color="var(--color-fg-muted)">No active personal access tokens found.</Text>
            </Box>
          ) : (
            <Box display="flex" flexDirection="column" gap={2}>
              {apiTokens.map((t) => {
                const expiresAtValue = t.expires_at || t.expiresAt;
                const isRevoking = revokingTokenId === t.id;
                return (
                  <Box
                    key={t.id}
                    p={3}
                    style={{
                      border: "1px solid var(--color-border-default)",
                      borderRadius: "8px",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      background: "var(--color-canvas-subtle)",
                      gap: "12px",
                      flexWrap: "wrap",
                    }}
                  >
                    <Box display="flex" flexDirection="column" gap={1}>
                      <Box display="flex" alignItems="center" gap={2}>
                        <KeyIcon size={16} fill="var(--color-accent-purple)" />
                        <Text fontWeight="bold" fontSize="15px">
                          {t.name}
                        </Text>
                        <span
                          style={{
                            fontSize: "12px",
                            fontFamily: "var(--font-mono)",
                            color: "var(--color-fg-muted)",
                          }}
                        >
                          {(t.token_prefix || t.prefix || "ms_pat_") + "..."}
                        </span>
                      </Box>
                      <Box display="flex" gap={2} alignItems="center" flexWrap="wrap">
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
                          Scopes: {Array.isArray(t.scopes) ? t.scopes.join(", ") : t.scopes}
                        </span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>•</span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
                          Pattern: <code>{t.package_pattern || t.packagePattern || "*"}</code>
                        </span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>•</span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
                          Expires: {expiresAtValue ? new Date(expiresAtValue).toLocaleDateString() : "Never"}
                        </span>
                      </Box>
                      <Box display="flex" gap={2} alignItems="center" flexWrap="wrap">
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
                          Created: {t.created_at ? new Date(t.created_at).toLocaleDateString() : "Just now"}
                        </span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>•</span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
                          Last used: {t.last_used_at ? new Date(t.last_used_at).toLocaleString() : "Never used"}
                        </span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>•</span>
                        <span style={{ fontSize: "12px", color: "var(--color-text-muted)" }}>
                          Last IP: <code>{t.last_used_ip || "—"}</code>
                        </span>
                      </Box>
                    </Box>

                    {confirmingRevokeTokenId === t.id ? (
                      <Box display="flex" alignItems="center" gap={2}>
                        <SecondaryButton
                          type="button"
                          disabled={isRevoking}
                          style={{ padding: "6px 12px", fontSize: "13px" }}
                          onClick={() => setConfirmingRevokeTokenId(null)}
                        >
                          Cancel
                        </SecondaryButton>
                        <DangerButton
                          type="button"
                          disabled={isRevoking}
                          style={{ padding: "6px 14px", fontSize: "13px" }}
                          onClick={async () => {
                            if (isRevoking) return;
                            setRevokingTokenId(t.id);
                            try {
                              await revokeApiToken(t.id);
                              setConfirmingRevokeTokenId(null);
                              setApiTokens((prev) => prev.filter((tok) => tok.id !== t.id));
                              toast.success("Token revoked successfully.");
                            } catch (err: unknown) {
                              toast.error(getApiErrorMessage(err, "Failed to revoke token."));
                            } finally {
                              setRevokingTokenId(null);
                            }
                          }}
                        >
                          {isRevoking ? "Revoking…" : "Confirm Revoke"}
                        </DangerButton>
                      </Box>
                    ) : (
                      <CircleIconButton
                        type="button"
                        aria-label={`Revoke token ${t.name}`}
                        title="Revoke Token"
                        disabled={isRevoking}
                        onClick={() => setConfirmingRevokeTokenId(t.id)}
                      >
                        <TrashIcon size={16} color="var(--color-danger-fg)" />
                      </CircleIconButton>
                    )}
                  </Box>
                );
              })}
            </Box>
          )}
        </Box>

        {/* Generate New Token Form */}
        <Box mt={4} style={{ borderTop: "1px solid var(--color-border-default)", paddingTop: "16px" }}>
          <DetailTitle style={{ fontWeight: "bold", fontSize: "16px", display: "block", marginBottom: "16px" }}>
            Generate New Token
          </DetailTitle>

          {tokenError && (
            <Box
              role="alert"
              mb={3}
              p={3}
              style={{
                background: "var(--color-danger-subtle)",
                color: "var(--color-danger-fg)",
                borderRadius: "6px",
                display: "flex",
                alignItems: "center",
                gap: "8px",
              }}
            >
              <AlertIcon size={16} />
              <Text fontSize="14px">{tokenError}</Text>
            </Box>
          )}

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setTokenError(null);
              setCreatedTokenSecret(null);
              setIsCreatingToken(true);
              try {
                const res = await createApiToken({
                  name: tokenName.trim(),
                  scopes: tokenScopes,
                  packagePattern: tokenPackagePattern.trim() || "*",
                  expiresInDays: tokenExpiresInDays > 0 ? tokenExpiresInDays : undefined,
                });
                const { token: _secret, ...tokenRecord } = res;
                setCreatedTokenSecret(_secret);
                setApiTokens((prev) => [tokenRecord, ...prev]);
                setTokenName("");
                toast.success("Token generated successfully!");
              } catch (err: unknown) {
                setTokenError(getApiErrorMessage(err, "Failed to generate token."));
              } finally {
                setIsCreatingToken(false);
              }
            }}
          >
            <Box mb={3}>
              <FormLabel>Token Name / Description</FormLabel>
              <FormInput
                placeholder="e.g. GitHub Actions CI (Publish Release)"
                value={tokenName}
                onChange={(e) => setTokenName(e.target.value)}
                required
              />
            </Box>

            <Box mb={3}>
              <FormLabel>Package Pattern Restriction (Namespace or Wildcard)</FormLabel>
              <FormInput
                placeholder="e.g. @myorg/* or Modelica* or *"
                value={tokenPackagePattern}
                onChange={(e) => setTokenPackagePattern(e.target.value)}
                required
              />
              <DetailSubtitle style={{ display: "block", marginTop: "4px" }}>
                Limits the packages this token can publish or access (use <code>*</code> for all).
              </DetailSubtitle>
            </Box>

            <Box mb={3}>
              <FormLabel>Expiration</FormLabel>
              <select
                value={tokenExpiresInDays}
                onChange={(e) => setTokenExpiresInDays(Number(e.target.value))}
                style={{
                  padding: "8px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                  background: "var(--color-canvas-default)",
                  color: "var(--color-text-primary)",
                  fontSize: "14px",
                  width: "100%",
                  maxWidth: "240px",
                }}
              >
                <option value={30}>30 days</option>
                <option value={60}>60 days</option>
                <option value={90}>90 days</option>
                <option value={180}>180 days</option>
                <option value={365}>1 year</option>
                <option value={0}>No expiration</option>
              </select>
            </Box>

            <Box mb={4}>
              <Box display="flex" justifyContent="space-between" alignItems="center" mb={2}>
                <FormLabel style={{ marginBottom: 0 }}>Select Scopes</FormLabel>
                <Box display="flex" gap={2} alignItems="center">
                  <button
                    type="button"
                    onClick={() => setTokenScopes([...ALL_PAT_SCOPES])}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "var(--color-accent-cyan, #06b6d4)",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    Select All
                  </button>
                  <span style={{ color: "var(--color-text-muted)", fontSize: "12px" }}>/</span>
                  <button
                    type="button"
                    onClick={() => setTokenScopes([])}
                    style={{
                      background: "transparent",
                      border: "none",
                      color: "var(--color-text-muted)",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    Clear
                  </button>
                </Box>
              </Box>

              <Box display="flex" flexDirection="column" gap={3}>
                {PAT_SCOPE_GROUPS.map((group) => (
                  <Box key={group.category}>
                    <DetailSubtitle
                      style={{
                        display: "block",
                        fontSize: "12px",
                        fontWeight: 700,
                        textTransform: "uppercase",
                        letterSpacing: "0.04em",
                        marginBottom: "8px",
                        color: "var(--color-text-muted)",
                      }}
                    >
                      {group.category}
                    </DetailSubtitle>
                    <Box
                      display="grid"
                      style={{ gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: "8px" }}
                    >
                      {group.scopes.map((s) => {
                        const checked = tokenScopes.includes(s.scope);
                        return (
                          <label
                            key={s.scope}
                            style={{
                              padding: "8px",
                              border: "1px solid var(--color-border-subtle)",
                              borderRadius: "6px",
                              display: "flex",
                              alignItems: "flex-start",
                              gap: "8px",
                              cursor: "pointer",
                              background: checked ? "var(--color-accent-subtle, rgba(139,92,246,0.05))" : "transparent",
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setTokenScopes([...tokenScopes, s.scope]);
                                } else {
                                  setTokenScopes(tokenScopes.filter((sc) => sc !== s.scope));
                                }
                              }}
                              style={{ marginTop: "3px", cursor: "pointer" }}
                            />
                            <Box>
                              <Text fontWeight="600" fontSize="13px" display="block">
                                {s.label}
                              </Text>
                              <span style={{ fontSize: "11px", color: "var(--color-text-muted)" }}>{s.desc}</span>
                            </Box>
                          </label>
                        );
                      })}
                    </Box>
                  </Box>
                ))}
              </Box>
            </Box>

            <Box display="flex" justifyContent="flex-end">
              <SaveButton type="submit" disabled={isCreatingToken || !tokenName.trim() || tokenScopes.length === 0}>
                {isCreatingToken ? "Generating..." : "Generate Token"}
              </SaveButton>
            </Box>
          </form>
        </Box>
      </Box>
    </>
  );
};
