// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { BookIcon, CommentDiscussionIcon, DatabaseIcon } from "@primer/octicons-react";
import { Flash, Heading, Label, Text } from "@primer/react";
import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import styled from "styled-components";
import { api } from "../api/client";
import { useFeatureFlag } from "../FeatureFlagContext";

interface ProfileCorpusProps {
  username: string;
  isOwnProfile: boolean;
}

interface ContributorStats {
  wikiContributions: number;
  qaThreads: number;
  verifiedAnswers: number;
  graduatedSft: number;
  provenanceNodes: number;
}

interface CreatorEarnings {
  userId: number;
  totalEarnedCredits: number;
  byReason: Record<string, number>;
  retrievalReceiptCount: number;
  attributedArtifactsCount: number;
  recentPayouts: Array<{
    id: number;
    reason: string;
    artifactCid: string | null;
    amountCredits: number;
    createdAt: string;
  }>;
}

interface RecentQaThread {
  id: string;
  title: string;
  domain: string;
  status: string;
  upvotes: number;
  createdAt: string;
}

interface ContributorCorpusData {
  username: string;
  userId: number;
  stats: ContributorStats;
  earnings: CreatorEarnings;
  recentQaThreads: RecentQaThread[];
}

const StatsGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-bottom: 20px;

  @media (max-width: 900px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  @media (max-width: 560px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const StatCard = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 14px;
  border: 1px solid var(--color-border-default);
  border-radius: 8px;
  background: var(--color-canvas-default, transparent);
`;

const StatLabel = styled.span`
  font-size: 12px;
  color: var(--color-fg-muted);
  font-weight: 500;
`;

const StatValue = styled.span`
  font-size: 22px;
  font-weight: 700;
  color: var(--color-fg-default);
  line-height: 1.2;
`;

const QuickLinksRow = styled.div`
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 20px;
`;

const QuickLink = styled(Link)`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-fg-default);
  text-decoration: none;
  border: 1px solid var(--color-border-default);
  border-radius: 6px;
  transition: border-color 0.15s ease;

  &:hover {
    border-color: var(--color-accent-fg, var(--color-accent-emphasis));
    color: var(--color-accent-fg, var(--color-accent-emphasis));
  }
`;

const ThreadList = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
`;

const ThreadCard = styled.div`
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border: 1px solid var(--color-border-default);
  border-radius: 8px;
  transition: border-color 0.15s ease;

  &:hover {
    border-color: var(--color-accent-fg, var(--color-accent-emphasis));
  }
`;

const ThreadTitle = styled(Link)`
  font-size: 14px;
  font-weight: 600;
  color: var(--color-fg-default);
  text-decoration: none;

  &:hover {
    color: var(--color-accent-fg, var(--color-accent-emphasis));
    text-decoration: underline;
  }
`;

const ThreadMeta = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--color-fg-muted);
`;

function statusLabelVariant(status: string): "success" | "accent" | "attention" | "secondary" {
  switch (status) {
    case "graduated":
      return "success";
    case "verified":
      return "accent";
    case "answered":
      return "attention";
    default:
      return "secondary";
  }
}

const ProfileCorpus: React.FC<ProfileCorpusProps> = ({ username, isOwnProfile }) => {
  const hasEncyclopedia = useFeatureFlag("encyclopedia");
  const hasQa = useFeatureFlag("qa_portal");
  const [data, setData] = useState<ContributorCorpusData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        const res = await api.get<ContributorCorpusData>(`/corpus/contributors/${encodeURIComponent(username)}`);
        if (!cancelled) {
          setData(res.data);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : "Failed to load corpus contribution stats.";
          setError(message);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [username]);

  if (loading) {
    return (
      <Box p={4} display="flex" justifyContent="center">
        <Spinner size="medium" />
      </Box>
    );
  }

  if (error || !data) {
    return (
      <Box p={3}>
        <Flash variant="danger">{error || "Unable to load corpus contribution stats."}</Flash>
      </Box>
    );
  }

  const statCards: Array<{ label: string; value: string }> = [
    { label: "Wiki Contributions", value: String(data.stats.wikiContributions) },
    { label: "Q&A Threads", value: String(data.stats.qaThreads) },
    { label: "Verified Answers", value: String(data.stats.verifiedAnswers) },
    { label: "Graduated SFT", value: String(data.stats.graduatedSft) },
    { label: "Provenance Nodes", value: String(data.stats.provenanceNodes) },
    {
      label: "Creator Royalty Credits Earned",
      value: data.earnings.totalEarnedCredits.toFixed(2),
    },
  ];

  return (
    <Box p={3}>
      <QuickLinksRow>
        {hasEncyclopedia && (
          <QuickLink to="/wiki">
            <BookIcon size={14} />
            Browse Engineering Wiki
          </QuickLink>
        )}
        <QuickLink to="/datasets">
          <DatabaseIcon size={14} />
          Explore Corpus Datasets
        </QuickLink>
      </QuickLinksRow>

      <StatsGrid>
        {statCards.map((card) => (
          <StatCard key={card.label}>
            <StatLabel>{card.label}</StatLabel>
            <StatValue>{card.value}</StatValue>
          </StatCard>
        ))}
      </StatsGrid>

      {hasQa && (
        <Box>
          <Heading
            as="h3"
            style={{ fontSize: "16px", marginBottom: "10px", display: "flex", alignItems: "center", gap: "6px" }}
          >
            <CommentDiscussionIcon size={16} />
            Recent Q&amp;A Threads
          </Heading>

          {data.recentQaThreads.length === 0 ? (
            <Box
              p={4}
              textAlign="center"
              style={{
                border: "1px solid var(--color-border-default)",
                borderRadius: "8px",
              }}
            >
              <Text color="var(--color-fg-muted)">
                {isOwnProfile
                  ? "You have not authored any Q&A threads yet."
                  : `@${username} has not authored any Q&A threads yet.`}
              </Text>
            </Box>
          ) : (
            <ThreadList>
              {data.recentQaThreads.map((thread) => (
                <ThreadCard key={thread.id}>
                  <ThreadTitle to={`/qa/${encodeURIComponent(thread.id)}`}>{thread.title}</ThreadTitle>
                  <ThreadMeta>
                    <Label variant={statusLabelVariant(thread.status)}>{thread.status}</Label>
                    <span>{thread.domain}</span>
                    <span>·</span>
                    <span>{thread.upvotes} upvotes</span>
                  </ThreadMeta>
                </ThreadCard>
              ))}
            </ThreadList>
          )}
        </Box>
      )}
    </Box>
  );
};

export default ProfileCorpus;
