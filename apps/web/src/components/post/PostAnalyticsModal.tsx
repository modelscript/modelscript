// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { BookmarkIcon, CommentIcon, HeartIcon, InfoIcon, RssIcon, SyncIcon } from "@primer/octicons-react";
import { Dialog, Text, Tooltip } from "@primer/react";
import React, { useEffect, useState } from "react";
import styled from "styled-components";
import { getPostAnalytics } from "../../api";
import { safeCssImageUrl } from "../../util/url";
import { RenderContent } from "../Post";
import WorldMap, { type LocationStat, type RegionStat } from "../WorldMap";
import { formatRelativeTime } from "./styles";

export interface PostAnalyticsData {
  view_count?: number;
  location_stats?: LocationStat[];
  region_stats?: RegionStat[];
}

const AnalyticsCard = styled.div`
  border: 1px solid var(--color-border);
  background: rgba(255, 255, 255, 0.02);
  border-radius: 16px;
  padding: 16px;
  margin: 16px;
`;

const AnalyticsStatGroup = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
`;

const AnalyticsStatTitle = styled.div`
  font-size: 14px;
  color: var(--color-fg-muted);
  display: flex;
  align-items: center;
  gap: 4px;
`;

const AnalyticsStatValue = styled.div`
  font-size: 24px;
  font-weight: bold;
  margin-top: 4px;
`;

const ModalAvatar = styled.div<{ $url?: string | undefined }>`
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background-color: var(--color-accent-emphasis);
  background-image: ${(props) => safeCssImageUrl(props.$url) ?? "none"};
  background-size: cover;
  background-position: center;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-weight: 700;
  font-size: 16px;
  flex-shrink: 0;
  border: 1px solid var(--color-border-subtle);
`;

function formatNumber(num: number): string {
  if (!num) return "0";
  if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, "") + "M";
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return num.toString();
}

export interface PostAnalyticsModalProps {
  postId: number | string;
  displayPost: {
    id: number | string;
    username: string;
    display_name?: string | null;
    avatar_url?: string | null;
    account_type?: string | null;
    created_at: string;
    content: string | null;
    view_count?: number;
    views_count?: number;
    reply_count?: number;
    replies_count?: number;
    like_count?: number;
    likes_count?: number;
    repost_count?: number;
    reposts_count?: number;
    bookmark_count?: number;
  };
  liked?: boolean;
  likeCount?: number;
  reposted?: boolean;
  repostCount?: number;
  bookmarkCount?: number;
  onClose: () => void;
}

export const PostAnalyticsModal: React.FC<PostAnalyticsModalProps> = ({
  postId,
  displayPost,
  liked = false,
  likeCount,
  reposted = false,
  repostCount,
  bookmarkCount,
  onClose,
}) => {
  const [analyticsData, setAnalyticsData] = useState<PostAnalyticsData | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [fetchError, setFetchError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (postId) {
      setIsLoading(true);
      setFetchError(null);
      getPostAnalytics(postId)
        .then((data) => {
          if (!cancelled) {
            setAnalyticsData(data);
            setIsLoading(false);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setFetchError("Could not load geographic breakdown.");
            setIsLoading(false);
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [postId]);

  const impressions = Math.max(
    analyticsData?.view_count ?? 0,
    displayPost.views_count ?? 0,
    displayPost.view_count ?? 0,
  );
  const likes = likeCount ?? displayPost.likes_count ?? displayPost.like_count ?? 0;
  const reposts = repostCount ?? displayPost.reposts_count ?? displayPost.repost_count ?? 0;
  const replies = displayPost.replies_count ?? displayPost.reply_count ?? 0;
  const bookmarks = bookmarkCount ?? displayPost.bookmark_count ?? 0;
  const engagements = likes + reposts + replies + bookmarks;
  const engagementRate = impressions > 0 ? `${Math.min(100, (engagements / impressions) * 100).toFixed(1)}%` : "0.0%";

  return (
    <Dialog title="Post Analytics" width="large" onClose={onClose}>
      <Box style={{ maxHeight: "75vh", overflowY: "auto" }}>
        <AnalyticsCard>
          <Box display="flex" gap={2}>
            <ModalAvatar $url={displayPost.avatar_url || undefined}>
              {!displayPost.avatar_url && displayPost.username.charAt(0).toUpperCase()}
            </ModalAvatar>
            <Box style={{ minWidth: 0, flex: 1 }}>
              <Box display="flex" alignItems="center" gap={1}>
                <Text
                  style={{
                    fontWeight: "bold",
                    display: "flex",
                    alignItems: "center",
                    gap: "4px",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                    {displayPost.display_name || displayPost.username}
                  </span>
                  {displayPost.account_type === "rss" && (
                    <span style={{ color: "var(--color-fg-muted)", flexShrink: 0, display: "inline-flex" }}>
                      <RssIcon size={14} />
                    </span>
                  )}
                </Text>
                <Text
                  style={{
                    color: "var(--color-fg-muted)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    flexShrink: 1,
                  }}
                >
                  @{displayPost.username}
                </Text>
                <Text style={{ color: "var(--color-fg-muted)", flexShrink: 0 }}>·</Text>
                <Text style={{ color: "var(--color-fg-muted)", flexShrink: 0, whiteSpace: "nowrap" }}>
                  {formatRelativeTime(displayPost.created_at)}
                </Text>
              </Box>
              <Box
                mt={1}
                fontSize="15px"
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                }}
              >
                <RenderContent text={displayPost.content} />
              </Box>
            </Box>
          </Box>
        </AnalyticsCard>

        <Box mb={4} style={{ padding: "0 16px" }}>
          {isLoading && !analyticsData ? (
            <div
              className="skeleton"
              style={{ width: "100%", height: "260px", borderRadius: "12px" }}
              aria-label="Loading geographic analytics"
            />
          ) : (
            <>
              {fetchError && (
                <Box
                  mb={2}
                  p={2}
                  style={{
                    fontSize: "12px",
                    color: "var(--color-fg-muted)",
                    border: "1px solid var(--color-border)",
                    borderRadius: "8px",
                  }}
                >
                  {fetchError}
                </Box>
              )}
              <WorldMap
                data={analyticsData?.location_stats || []}
                regionData={analyticsData?.region_stats || []}
                totalViews={impressions}
              />
            </>
          )}
        </Box>
        <AnalyticsCard style={{ display: "flex", justifyContent: "space-around", alignItems: "center" }}>
          <Box display="flex" flexDirection="column" alignItems="center" gap={1}>
            <span
              style={{
                color: liked ? "var(--color-danger-fg, #f91880)" : "var(--color-fg-muted)",
                display: "inline-flex",
              }}
            >
              <HeartIcon size={20} />
            </span>
            <Text style={{ fontWeight: "bold", fontSize: "16px" }}>{likes}</Text>
          </Box>
          <Box display="flex" flexDirection="column" alignItems="center" gap={1}>
            <span
              style={{
                color: reposted ? "var(--color-success-fg, #00ba7c)" : "var(--color-fg-muted)",
                display: "inline-flex",
              }}
            >
              <SyncIcon size={20} />
            </span>
            <Text style={{ fontWeight: "bold", fontSize: "16px" }}>{reposts}</Text>
          </Box>
          <Box display="flex" flexDirection="column" alignItems="center" gap={1}>
            <span style={{ color: "var(--color-fg-muted)", display: "inline-flex" }}>
              <CommentIcon size={20} />
            </span>
            <Text style={{ fontWeight: "bold", fontSize: "16px" }}>{replies}</Text>
          </Box>
          <Box display="flex" flexDirection="column" alignItems="center" gap={1}>
            <span style={{ color: "var(--color-fg-muted)", display: "inline-flex" }}>
              <BookmarkIcon size={20} />
            </span>
            <Text style={{ fontWeight: "bold", fontSize: "16px" }}>{bookmarks}</Text>
          </Box>
        </AnalyticsCard>

        <Box display="flex" flexWrap="wrap" style={{ padding: "16px 12px 24px" }}>
          <Box width="33.333%" display="flex" justifyContent="center">
            <AnalyticsStatGroup style={{ alignItems: "center" }}>
              <AnalyticsStatTitle>
                Impressions{" "}
                <Tooltip text="Times this post was seen." type="label">
                  <button
                    type="button"
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      color: "inherit",
                      cursor: "help",
                      display: "inline-flex",
                      alignItems: "center",
                    }}
                  >
                    <InfoIcon size={14} />
                  </button>
                </Tooltip>
              </AnalyticsStatTitle>
              <AnalyticsStatValue>{formatNumber(impressions)}</AnalyticsStatValue>
            </AnalyticsStatGroup>
          </Box>
          <Box width="33.333%" display="flex" justifyContent="center">
            <AnalyticsStatGroup style={{ alignItems: "center" }}>
              <AnalyticsStatTitle>
                Engagements{" "}
                <Tooltip
                  text="Total number of recorded interactions on this post (likes, reposts, replies, and bookmarks)."
                  type="label"
                >
                  <button
                    type="button"
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      color: "inherit",
                      cursor: "help",
                      display: "inline-flex",
                      alignItems: "center",
                    }}
                  >
                    <InfoIcon size={14} />
                  </button>
                </Tooltip>
              </AnalyticsStatTitle>
              <AnalyticsStatValue>{formatNumber(engagements)}</AnalyticsStatValue>
            </AnalyticsStatGroup>
          </Box>
          <Box width="33.333%" display="flex" justifyContent="center">
            <AnalyticsStatGroup style={{ alignItems: "center" }}>
              <AnalyticsStatTitle>
                Engagement Rate{" "}
                <Tooltip
                  text="Percentage of impressions that resulted in a like, repost, reply, or bookmark."
                  type="label"
                >
                  <button
                    type="button"
                    style={{
                      background: "none",
                      border: "none",
                      padding: 0,
                      color: "inherit",
                      cursor: "help",
                      display: "inline-flex",
                      alignItems: "center",
                    }}
                  >
                    <InfoIcon size={14} />
                  </button>
                </Tooltip>
              </AnalyticsStatTitle>
              <AnalyticsStatValue>{engagementRate}</AnalyticsStatValue>
            </AnalyticsStatGroup>
          </Box>
        </Box>
      </Box>
    </Dialog>
  );
};
