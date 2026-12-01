// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { PlusIcon, RssIcon, SyncIcon, TrashIcon } from "@primer/octicons-react";
import { Button, Dialog, Text } from "@primer/react";
import React, { useCallback, useEffect, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import styled from "styled-components";
import { getFeeds, subscribeFeed, unsubscribeFeed } from "../api";
import type { SocialFeedRecord } from "../api/social";
import { useAuth } from "../AuthContext";
import PageHeader from "../components/PageHeader";
import { CircleIconButton } from "../components/SharedStyles";
import { useFeatureFlag } from "../FeatureFlagContext";
import { getApiErrorMessage } from "../util/error";
import { usePageTitle } from "../util/title";
import { safeCssImageUrl } from "../util/url";

const FeedItemWrapper = styled.div`
  display: flex;
  align-items: center;
  padding: 16px;
  border-bottom: 1px solid var(--color-border);
  transition: background-color 0.2s;

  &:hover {
    background-color: var(--color-canvas-subtle);
  }
`;

const Avatar = styled.div<{ $url?: string | undefined }>`
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background-color: var(--color-done-emphasis);
  background-image: ${(props) => safeCssImageUrl(props.$url)};
  background-size: cover;
  background-position: center;
  display: flex;
  align-items: center;
  justify-content: center;
  color: white;
  font-weight: bold;
  font-size: 20px;
  flex-shrink: 0;
  margin-right: 16px;
`;

const InputSection = styled.form`
  display: flex;
  align-items: center;
  border-bottom: 1px solid var(--color-border);
  height: 56px;
  padding: 0 16px;
`;

const FeedInput = styled.input`
  flex: 1;
  height: 100%;
  border: none;
  background: transparent;
  font-size: var(--text-md, 15px);
  line-height: var(--leading-md, 20px);
  color: var(--color-fg-default);
  outline: none;

  &::placeholder {
    color: var(--color-fg-muted);
    opacity: 0.5;
  }
`;

const SpinAnimation = styled.div`
  @keyframes spin {
    100% {
      transform: rotate(360deg);
    }
  }
  animation: spin 1s linear infinite;
  display: flex;
`;

const TrashIconButton = styled(CircleIconButton)`
  color: var(--color-fg-muted);
  &:hover:not(:disabled) {
    color: var(--color-danger-fg);
    background-color: var(--color-danger-subtle);
  }
`;

const MutedUrl = styled.a`
  display: block;
  font-size: var(--text-sm, 13px);
  line-height: var(--leading-sm, 16px);
  color: var(--color-fg-muted);
  text-decoration: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  &:hover {
    text-decoration: underline;
  }
`;

function formatRssHandle(urlStr: string) {
  try {
    const u = new URL(urlStr);
    let handle = `@${u.host}${u.pathname}`;
    handle = handle.replace(/\/$/, "");

    if (u.search || u.hash) {
      let hash = 0;
      for (let i = 0; i < urlStr.length; i++) {
        hash = (hash << 5) - hash + urlStr.charCodeAt(i);
        hash |= 0;
      }
      handle += `#${Math.abs(hash).toString(16).substring(0, 4)}`;
    }
    return handle;
  } catch {
    return `@unknown`;
  }
}

type RssFeedItem = SocialFeedRecord & {
  avatar_url?: string | undefined;
  username?: string | undefined;
  display_name?: string | undefined;
};

const FeedsPage: React.FC = () => {
  usePageTitle("Feeds");
  const hasFeeds = useFeatureFlag("feeds_page");
  const { token } = useAuth();
  const [feeds, setFeeds] = useState<RssFeedItem[]>([]);
  const [urlInput, setUrlInput] = useState("");
  const [initialLoading, setInitialLoading] = useState(Boolean(token));
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unsubscribingFeed, setUnsubscribingFeed] = useState<RssFeedItem | null>(null);
  const [isUnsubscribing, setIsUnsubscribing] = useState(false);

  const fetchFeeds = useCallback(async () => {
    if (!token) {
      setInitialLoading(false);
      return;
    }
    try {
      const data = await getFeeds();
      setFeeds((data.feeds || []) as RssFeedItem[]);
    } catch (err) {
      console.error(err);
    } finally {
      setInitialLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (!hasFeeds) return;
    fetchFeeds();
  }, [hasFeeds, fetchFeeds]);

  if (!hasFeeds) {
    return <Navigate to="/" replace />;
  }

  const handleSubscribe = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;

    setIsLoading(true);
    setError(null);
    try {
      await subscribeFeed(urlInput.trim());
      setUrlInput("");
      fetchFeeds();
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, "Failed to subscribe to feed"));
    } finally {
      setIsLoading(false);
    }
  };

  const confirmUnsubscribe = async () => {
    if (!unsubscribingFeed) return;
    setIsUnsubscribing(true);
    try {
      await unsubscribeFeed(unsubscribingFeed.id);
      setFeeds(feeds.filter((f) => f.id !== unsubscribingFeed.id));
      setUnsubscribingFeed(null);
    } catch (err) {
      console.error(err);
    } finally {
      setIsUnsubscribing(false);
    }
  };

  return (
    <Box>
      <PageHeader
        title="RSS Feeds"
        icon={<RssIcon size={20} />}
        actions={
          <Text color="var(--color-fg-muted)" fontSize="14px">
            {feeds.length} / 10
          </Text>
        }
      />

      <InputSection onSubmit={handleSubscribe}>
        <FeedInput
          type="text"
          placeholder="Enter an RSS feed URL, YouTube handle, or channel ID"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          disabled={isLoading}
          required
        />
        <CircleIconButton type="submit" disabled={isLoading || feeds.length >= 10}>
          {isLoading ? (
            <SpinAnimation>
              <SyncIcon size={16} />
            </SpinAnimation>
          ) : (
            <PlusIcon size={16} />
          )}
        </CircleIconButton>
      </InputSection>

      <Box px={3}>
        {error && (
          <Text color="var(--color-danger-fg)" style={{ marginTop: "12px", display: "block" }}>
            {error}
          </Text>
        )}
      </Box>

      {initialLoading ? (
        <Box p={5} display="flex" justifyContent="center">
          <Spinner size="large" />
        </Box>
      ) : feeds.length === 0 ? (
        <Box p={5} display="flex" justifyContent="center">
          <Text color="var(--color-fg-muted)">You are not subscribed to any feeds.</Text>
        </Box>
      ) : (
        <Box display="flex" flexDirection="column">
          {feeds.map((feed) => (
            <FeedItemWrapper key={feed.id}>
              <Avatar $url={feed.avatar_url}>{!feed.avatar_url && (feed.title || "R").charAt(0).toUpperCase()}</Avatar>
              <Box
                flex={1}
                style={{
                  minWidth: 0,
                  overflow: "hidden",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "center",
                }}
              >
                <Box display="flex" alignItems="center" gap={2}>
                  <Link to={`/@${feed.username}`} style={{ color: "var(--color-fg-default)", textDecoration: "none" }}>
                    <Text style={{ fontWeight: "bold", fontSize: "15px" }}>{feed.display_name}</Text>
                  </Link>
                  <Text color="var(--color-fg-muted)" fontSize="15px">
                    {formatRssHandle(feed.url)}
                  </Text>
                </Box>
                <MutedUrl href={feed.url} target="_blank" rel="noreferrer" title={feed.url}>
                  {feed.url}
                </MutedUrl>
              </Box>
              <TrashIconButton onClick={() => setUnsubscribingFeed(feed)} title="Unsubscribe">
                <TrashIcon size={16} />
              </TrashIconButton>
            </FeedItemWrapper>
          ))}
        </Box>
      )}

      {unsubscribingFeed && (
        <Dialog
          title="Unsubscribe from Feed"
          onClose={() => {
            if (!isUnsubscribing) setUnsubscribingFeed(null);
          }}
          width="medium"
        >
          <Box display="flex" flexDirection="column" gap={3}>
            <Text as="p" color="var(--color-fg-default)" style={{ margin: 0, lineHeight: 1.5 }}>
              Are you sure you want to unsubscribe from{" "}
              <strong>{unsubscribingFeed.title || unsubscribingFeed.url}</strong>?
            </Text>
            <Box display="flex" justifyContent="flex-end" gap={2}>
              <Button onClick={() => setUnsubscribingFeed(null)} disabled={isUnsubscribing}>
                Cancel
              </Button>
              <Button variant="danger" onClick={confirmUnsubscribe} disabled={isUnsubscribing}>
                {isUnsubscribing ? "Unsubscribing..." : "Unsubscribe"}
              </Button>
            </Box>
          </Box>
        </Dialog>
      )}
    </Box>
  );
};

export default FeedsPage;
