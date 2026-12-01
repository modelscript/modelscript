// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import {
  ArrowLeftIcon,
  CheckCircleFillIcon,
  CheckIcon,
  ClockIcon,
  CopyIcon,
  KeyIcon,
  LinkIcon,
  PlusIcon,
  SparkleFillIcon,
} from "@primer/octicons-react";
import React, { useCallback, useEffect, useRef, useState } from "react";
import styled from "styled-components";
import { generateUserInvite, getUserInvites } from "../../../api/admin";
import { CircleIconButton } from "../../../components/SharedStyles";
import { useToast } from "../../../components/ToastContext";
import { useInstanceBranding } from "../../../InstanceBrandingContext";
import { getApiErrorMessage } from "../../../util/error";
import { DetailSubtitle, FormInput, FormLabel, Header, SaveButton } from "../settingsStyles";

export interface InvitesTabProps {
  onBack: () => void;
}

const StatCard = styled.div`
  background: linear-gradient(135deg, rgba(6, 182, 212, 0.1) 0%, rgba(59, 130, 246, 0.1) 100%);
  border: 1px solid rgba(6, 182, 212, 0.3);
  border-radius: 16px;
  padding: 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 24px;

  @media (max-width: 600px) {
    flex-direction: column;
    align-items: flex-start;
    gap: 16px;
  }
`;

const QuotaNumber = styled.div`
  font-size: 36px;
  font-weight: 800;
  color: var(--color-text-heading, var(--color-text-primary));
  letter-spacing: -0.03em;
  display: flex;
  align-items: baseline;
  gap: 8px;

  span {
    font-size: 16px;
    font-weight: 500;
    color: var(--color-text-secondary, #94a3b8);
  }
`;

const GenerateSection = styled.div`
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border-default);
  border-radius: 14px;
  padding: 20px;
  margin-bottom: 28px;
`;

const TableContainer = styled.div`
  overflow-x: auto;
  background: var(--color-canvas-subtle);
  border: 1px solid var(--color-border-default);
  border-radius: 12px;
  margin-bottom: 32px;
`;

const StyledTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  text-align: left;

  th {
    background: var(--color-canvas-subtle);
    padding: 12px 16px;
    color: var(--color-text-secondary, #94a3b8);
    font-weight: 600;
    border-bottom: 1px solid var(--color-border-default);
  }

  td {
    padding: 14px 16px;
    border-bottom: 1px solid var(--color-border-default);
    color: var(--color-text-primary);
  }

  tr:last-child td {
    border-bottom: none;
  }
`;

const CopyButton = styled.button`
  background: var(--color-canvas-default);
  border: 1px solid var(--color-border-default);
  color: var(--color-text-primary);
  padding: 6px 10px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: all 0.15s ease;

  &:hover {
    background: var(--color-canvas-subtle);
    border-color: var(--color-accent-cyan, #06b6d4);
  }
`;

const StatusBadge = styled.span<{ $variant: "success" | "pending" | "used" | "danger" }>`
  font-size: 11px;
  font-weight: 700;
  padding: 3px 8px;
  border-radius: 6px;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  background: ${(props) =>
    props.$variant === "success"
      ? "rgba(16, 185, 129, 0.15)"
      : props.$variant === "pending"
        ? "rgba(234, 179, 8, 0.15)"
        : props.$variant === "danger"
          ? "rgba(239, 68, 68, 0.15)"
          : "rgba(148, 163, 184, 0.15)"};
  color: ${(props) =>
    props.$variant === "success"
      ? "#10b981"
      : props.$variant === "pending"
        ? "#eab308"
        : props.$variant === "danger"
          ? "#ef4444"
          : "#94a3b8"};
  border: 1px solid
    ${(props) =>
      props.$variant === "success"
        ? "rgba(16, 185, 129, 0.3)"
        : props.$variant === "pending"
          ? "rgba(234, 179, 8, 0.3)"
          : props.$variant === "danger"
            ? "rgba(239, 68, 68, 0.3)"
            : "rgba(148, 163, 184, 0.3)"};
`;

type UserInvitesData = Awaited<ReturnType<typeof getUserInvites>>;
type InviteItem = UserInvitesData["invites"][number] & {
  used_count?: number | undefined;
  usesCount?: number | undefined;
  uses_count?: number | undefined;
  used_by?: number | string | null | undefined;
  revoked_at?: string | null | undefined;
  expires_at?: string | null | undefined;
};

export const InvitesTab: React.FC<InvitesTabProps> = ({ onBack }) => {
  const toast = useToast();
  const branding = useInstanceBranding();
  const brandName = branding.instanceName || "ModelScript";

  const [loading, setLoading] = useState(true);
  const [invitesEnabled, setInvitesEnabled] = useState(true);
  const [invitesRemaining, setInvitesRemaining] = useState(0);
  const [invites, setInvites] = useState<InviteItem[]>([]);
  const [referrals, setReferrals] = useState<UserInvitesData["referrals"]>([]);
  const [count, setCount] = useState(1);
  const [note, setNote] = useState("");
  const [generating, setGenerating] = useState(false);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const [copiedLinkCode, setCopiedLinkCode] = useState<string | null>(null);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(() => Date.now());
  const copiedCodeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedLinkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedCodeTimerRef.current) clearTimeout(copiedCodeTimerRef.current);
      if (copiedLinkTimerRef.current) clearTimeout(copiedLinkTimerRef.current);
    };
  }, []);

  const fetchInvites = useCallback(async () => {
    try {
      setLoading(true);
      const data = await getUserInvites();
      setInvitesEnabled(data.invitesEnabled !== false);
      setInvitesRemaining(data.invitesRemaining);
      setInvites(data.invites as InviteItem[]);
      setReferrals(data.referrals);
      setLoadedAtMs(Date.now());
    } catch {
      toast.show("Failed to load invites", { type: "error" });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void fetchInvites();
  }, [fetchInvites]);

  const maxGenerateCount = Math.min(Math.max(1, invitesRemaining), 10);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!invitesEnabled || invitesRemaining <= 0) return;

    const toGenerate = Math.max(1, Math.min(count, invitesRemaining, 10));
    setGenerating(true);
    try {
      for (let i = 0; i < toGenerate; i++) {
        await generateUserInvite(note.trim() || undefined);
      }
      toast.show(toGenerate === 1 ? "Invite code generated successfully!" : `${toGenerate} invite codes generated!`, {
        type: "success",
      });
      setNote("");
      setCount(1);
    } catch (err: unknown) {
      toast.show(getApiErrorMessage(err, "Failed to generate invite code"), { type: "error" });
    } finally {
      await fetchInvites();
      setGenerating(false);
    }
  };

  const copyRawCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(code);
      toast.show("Invite code copied to clipboard", { type: "success" });
      if (copiedCodeTimerRef.current) clearTimeout(copiedCodeTimerRef.current);
      copiedCodeTimerRef.current = setTimeout(() => {
        setCopiedCode(null);
        copiedCodeTimerRef.current = null;
      }, 2500);
    } catch {
      toast.show("Failed to copy invite code to clipboard", { type: "error" });
    }
  };

  const copyRegistrationLink = async (inv: { code: string }) => {
    const link = `${window.location.origin}/register?invite=${encodeURIComponent(inv.code)}`;
    try {
      await navigator.clipboard.writeText(link);
      setCopiedLinkCode(inv.code);
      toast.show("Registration link copied to clipboard", { type: "success" });
      if (copiedLinkTimerRef.current) clearTimeout(copiedLinkTimerRef.current);
      copiedLinkTimerRef.current = setTimeout(() => {
        setCopiedLinkCode(null);
        copiedLinkTimerRef.current = null;
      }, 2500);
    } catch {
      toast.show("Failed to copy registration link to clipboard", { type: "error" });
    }
  };

  if (loading) {
    return (
      <>
        <Header>
          <CircleIconButton onClick={onBack} style={{ marginRight: "8px" }} aria-label="Go back">
            <ArrowLeftIcon size={20} />
          </CircleIconButton>
          <span style={{ color: "var(--color-text-heading, var(--color-text-primary))" }}>
            Invite Friends &amp; Golden Tickets
          </span>
        </Header>
        <Box px={4} py={6} display="flex" flexDirection="column" alignItems="center" justifyContent="center" gap={3}>
          <Spinner size="medium" />
          <div style={{ fontSize: "13px", color: "var(--color-text-secondary, #94a3b8)" }}>
            Loading your invite codes and referral rewards…
          </div>
        </Box>
      </>
    );
  }

  return (
    <>
      <Header>
        <CircleIconButton onClick={onBack} style={{ marginRight: "8px" }} aria-label="Go back">
          <ArrowLeftIcon size={20} />
        </CircleIconButton>
        <span style={{ color: "var(--color-text-heading, var(--color-text-primary))" }}>
          Invite Friends &amp; Golden Tickets
        </span>
      </Header>

      <Box px={4} pb={4} style={{ overflowY: "auto" }}>
        <DetailSubtitle style={{ fontSize: "15px", lineHeight: "1.5", display: "block", marginBottom: "20px" }}>
          Invite colleagues and fellow researchers to {brandName} using your single-use Golden Tickets.
        </DetailSubtitle>

        {/* STAT QUOTA CARD */}
        <StatCard>
          <div>
            <div
              style={{
                fontSize: "14px",
                fontWeight: 600,
                color: "var(--color-accent-cyan, #06b6d4)",
                marginBottom: "4px",
              }}
            >
              Available Golden Tickets
            </div>
            <QuotaNumber>
              {invitesRemaining}
              <span>invites remaining</span>
            </QuotaNumber>
          </div>
          <div
            style={{
              fontSize: "13px",
              color: "var(--color-text-secondary, #94a3b8)",
              maxWidth: "260px",
              lineHeight: "1.4",
            }}
          >
            Single-use invitations bypass any public waitlists and provide instant access key activation.
          </div>
        </StatCard>

        {/* GENERATE SECTION */}
        <GenerateSection>
          <div
            style={{
              fontSize: "16px",
              fontWeight: 700,
              color: "var(--color-text-heading, var(--color-text-primary))",
              marginBottom: "12px",
              display: "flex",
              alignItems: "center",
              gap: "8px",
            }}
          >
            <KeyIcon size={18} />
            Generate New Codes
          </div>
          {!invitesEnabled && (
            <Box
              role="status"
              mb={3}
              p={3}
              style={{
                background: "rgba(234, 179, 8, 0.12)",
                border: "1px solid rgba(234, 179, 8, 0.35)",
                color: "#eab308",
                borderRadius: "8px",
                fontSize: "13px",
              }}
            >
              User invite code generation is currently disabled on this instance by the administrator.
            </Box>
          )}
          <form onSubmit={handleGenerate}>
            <div style={{ display: "flex", gap: "12px", alignItems: "flex-end", flexWrap: "wrap" }}>
              <div>
                <FormLabel htmlFor="ticket-count" style={{ marginBottom: "6px" }}>
                  Count
                </FormLabel>
                <FormInput
                  id="ticket-count"
                  type="number"
                  min={1}
                  max={maxGenerateCount}
                  value={count}
                  onChange={(e) => setCount(Math.max(1, Math.min(maxGenerateCount, Number(e.target.value) || 1)))}
                  disabled={!invitesEnabled || invitesRemaining <= 0 || generating}
                  style={{ width: "90px", margin: 0 }}
                />
              </div>
              <div style={{ flex: 1, minWidth: "220px" }}>
                <FormLabel htmlFor="ticket-note" style={{ marginBottom: "6px" }}>
                  Recipient note (optional)
                </FormLabel>
                <FormInput
                  id="ticket-note"
                  type="text"
                  placeholder="e.g. For Dr. Robert Smith (Propulsion Lab)"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  disabled={!invitesEnabled || invitesRemaining <= 0 || generating}
                  style={{ margin: 0 }}
                />
              </div>
              <SaveButton
                type="submit"
                disabled={!invitesEnabled || invitesRemaining <= 0 || generating}
                style={{ height: "42px", display: "inline-flex", alignItems: "center", gap: "6px" }}
              >
                <PlusIcon size={16} />
                {generating ? "Generating…" : "Generate Codes"}
              </SaveButton>
            </div>
          </form>
        </GenerateSection>

        {/* INVITES TABLE */}
        <div
          style={{
            fontSize: "16px",
            fontWeight: 700,
            color: "var(--color-text-heading, var(--color-text-primary))",
            marginBottom: "12px",
          }}
        >
          Your Invite Codes ({invites.length})
        </div>
        <TableContainer>
          <StyledTable>
            <thead>
              <tr>
                <th>Invite Code</th>
                <th>Status</th>
                <th>Initial Credits</th>
                <th>Note</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {invites.length === 0 ? (
                <tr>
                  <td
                    colSpan={5}
                    style={{ textAlign: "center", color: "var(--color-text-secondary, #94a3b8)", padding: "24px" }}
                  >
                    No invite codes generated yet.
                  </td>
                </tr>
              ) : (
                invites.map((inv) => {
                  const usedCount = inv.used_count ?? inv.usesCount ?? inv.uses_count ?? 0;
                  const isUsed = Boolean(inv.used_by) || usedCount >= inv.max_uses;
                  const isRevoked = Boolean(inv.revoked_at);
                  const isExpired = Boolean(inv.expires_at && new Date(inv.expires_at).getTime() < loadedAtMs);
                  const statusVariant = isRevoked ? "danger" : isExpired ? "pending" : isUsed ? "used" : "success";
                  const statusLabel = isRevoked ? "Revoked" : isExpired ? "Expired" : isUsed ? "Redeemed" : "Available";

                  return (
                    <tr key={inv.id ?? inv.code}>
                      <td
                        style={{ fontFamily: "monospace", fontWeight: 600, color: "var(--color-accent-cyan, #06b6d4)" }}
                      >
                        {inv.code}
                      </td>
                      <td>
                        <StatusBadge $variant={statusVariant}>{statusLabel}</StatusBadge>
                      </td>
                      <td>{inv.initial_credits ?? 100} MSX</td>
                      <td style={{ color: "var(--color-text-secondary, #94a3b8)" }}>{inv.note || "—"}</td>
                      <td>
                        {isRevoked || isExpired ? (
                          <span style={{ color: "var(--color-text-secondary, #94a3b8)" }}>—</span>
                        ) : (
                          <Box display="flex" alignItems="center" gap={2} flexWrap="wrap">
                            <CopyButton type="button" onClick={() => void copyRawCode(inv.code)}>
                              {copiedCode === inv.code ? (
                                <>
                                  <CheckIcon size={14} fill="#10b981" /> Copied Code
                                </>
                              ) : (
                                <>
                                  <CopyIcon size={14} /> Copy Code
                                </>
                              )}
                            </CopyButton>
                            {!isUsed && (
                              <CopyButton type="button" onClick={() => void copyRegistrationLink(inv)}>
                                {copiedLinkCode === inv.code ? (
                                  <>
                                    <CheckIcon size={14} fill="#10b981" /> Link Copied
                                  </>
                                ) : (
                                  <>
                                    <LinkIcon size={14} /> Copy Registration Link
                                  </>
                                )}
                              </CopyButton>
                            )}
                          </Box>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </StyledTable>
        </TableContainer>

        {/* REFERRAL ACTIVITY & BONUSES */}
        <div
          style={{
            fontSize: "16px",
            fontWeight: 700,
            color: "var(--color-text-heading, var(--color-text-primary))",
            marginBottom: "12px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <SparkleFillIcon size={16} fill="var(--color-accent-cyan, #06b6d4)" />
          Colleague Referral Rewards ({referrals.length})
        </div>
        <TableContainer>
          <StyledTable>
            <thead>
              <tr>
                <th>Colleague</th>
                <th>Status</th>
                <th>Bonus Granted</th>
                <th>Joined</th>
              </tr>
            </thead>
            <tbody>
              {referrals.length === 0 ? (
                <tr>
                  <td
                    colSpan={4}
                    style={{ textAlign: "center", color: "var(--color-text-secondary, #94a3b8)", padding: "24px" }}
                  >
                    No colleague referrals yet. Share an invite link to start earning simulation credits!
                  </td>
                </tr>
              ) : (
                referrals.map((ref) => (
                  <tr key={ref.id}>
                    <td style={{ fontWeight: 600 }}>@{ref.referee_username}</td>
                    <td>
                      {ref.reward_granted ? (
                        <StatusBadge $variant="success">
                          <CheckCircleFillIcon size={12} style={{ marginRight: "4px" }} />
                          Completed Simulation
                        </StatusBadge>
                      ) : (
                        <StatusBadge $variant="pending">
                          <ClockIcon size={12} style={{ marginRight: "4px" }} />
                          Pending First Run
                        </StatusBadge>
                      )}
                    </td>
                    <td
                      style={{
                        fontWeight: 700,
                        color: ref.reward_granted ? "#10b981" : "var(--color-text-secondary, #94a3b8)",
                      }}
                    >
                      {ref.reward_granted
                        ? `+${ref.reward_amount} Credits`
                        : `${ref.reward_amount ?? 50} Credits on First Run`}
                    </td>
                    <td style={{ color: "var(--color-text-secondary, #94a3b8)" }}>
                      {new Date(ref.created_at).toLocaleDateString()}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </StyledTable>
        </TableContainer>
      </Box>
    </>
  );
};
