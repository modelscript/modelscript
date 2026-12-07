// SPDX-License-Identifier: AGPL-3.0-or-later

import Parser from "rss-parser";
import type { LibraryDatabase } from "../database.js";
import { logger } from "./logger.js";
import { safePublicFetch } from "./ssrf.js";

type RssFeedRow = ReturnType<LibraryDatabase["getRssFeedsToPoll"]>[number];

interface RssItemLike {
  title?: string | undefined;
  contentSnippet?: string | undefined;
  guid?: string | undefined;
  link?: string | undefined;
  isoDate?: string | undefined;
  pubDate?: string | undefined;
  mediaGroup?:
    | {
        "media:thumbnail"?: { $?: { url?: string | undefined } | undefined }[] | undefined;
        "media:description"?: string[] | undefined;
      }
    | undefined;
  videoId?: string | undefined;
  [key: string]: unknown;
}

// Extensible framework for domain-specific feed handlers
interface FeedItemProcessor {
  matchUrl(url: string): boolean;
  processItem(
    item: RssItemLike,
    feed: RssFeedRow,
    database: LibraryDatabase,
  ): { content: string; artifactViewId?: number | string | undefined };
}

const feedProcessors: FeedItemProcessor[] = [
  // YouTube Handler
  {
    matchUrl: (url) => {
      try {
        const host = new URL(url).hostname.toLowerCase();
        return host === "youtube.com" || host.endsWith(".youtube.com");
      } catch {
        return false;
      }
    },
    processItem: (item, feed, database) => {
      let content = `**${item.title}**\n\n`;
      let artifactViewId: number | string | undefined;

      if (item.mediaGroup) {
        const mg = item.mediaGroup;
        const thumbnail = mg["media:thumbnail"]?.[0]?.$?.url;

        if (item.videoId && thumbnail) {
          artifactViewId = database.createArtifactView(
            feed.user_id,
            "youtube_video",
            "youtube_id",
            JSON.stringify({ videoId: item.videoId }),
            item.title,
            thumbnail,
          );
        }

        const description = mg["media:description"]?.[0] || item.contentSnippet;
        if (description) {
          content += `${description.substring(0, 300)}...\n\n`;
        }
      }

      return { content, artifactViewId };
    },
  },
  // DailyMotion Handler (Example template)
  {
    matchUrl: (url) => {
      try {
        const host = new URL(url).hostname.toLowerCase();
        return host === "dailymotion.com" || host.endsWith(".dailymotion.com");
      } catch {
        return false;
      }
    },
    processItem: (item) => {
      // Implement specific DailyMotion media extraction here
      let content = `**${item.title}**\n\n`;
      if (item.contentSnippet) {
        content += `${item.contentSnippet.substring(0, 300)}... (DailyMotion)`;
      }
      return { content };
    },
  },
  // Default Fallback Handler
  {
    matchUrl: () => true,
    processItem: (item) => {
      let content = `**${item.title}**\n\n`;
      if (item.contentSnippet) {
        content += `${item.contentSnippet.substring(0, 300)}...`;
      }
      return { content };
    },
  },
];

let isProcessingRssFeeds = false;

export async function processRssFeeds(database: LibraryDatabase) {
  if (isProcessingRssFeeds) return;
  isProcessingRssFeeds = true;
  try {
    const parser = new Parser({
      customFields: {
        feed: ["author"],
        item: [
          ["yt:videoId", "videoId"],
          ["yt:channelId", "channelId"],
          ["media:group", "mediaGroup"],
          ["published", "publishedAt"],
          ["updated", "updatedAt"],
        ],
      },
    });

    // Only get feeds that are due for polling
    const feeds = database.getRssFeedsToPoll();

    for (const feed of feeds) {
      try {
        const headers: Record<string, string> = {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)",
          Accept: "application/rss+xml, application/xml, text/xml",
        };

        // 3. Smart HTTP Caching
        if (feed.etag) headers["If-None-Match"] = feed.etag;
        if (feed.last_modified) headers["If-Modified-Since"] = feed.last_modified;

        const res = await safePublicFetch(feed.url, { headers });

        // Adaptive Polling parameters
        const MIN_INTERVAL = 15; // 15 minutes
        const MAX_INTERVAL = 24 * 60; // 24 hours
        let currentInterval = feed.poll_interval_mins || MIN_INTERVAL;

        if (res.status === 304) {
          // Not modified. 4. Exponential Backoff
          currentInterval = Math.min(currentInterval * 1.5, MAX_INTERVAL); // Increase interval
          database.updateRssFeedPollMetadata(
            feed.id,
            feed.etag ?? null,
            feed.last_modified ?? null,
            Math.round(currentInterval),
          );
          continue; // Skip parsing
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }

        // Read new headers
        const newEtag = res.headers.get("etag");
        const newLastModified = res.headers.get("last-modified");

        // Parse the body (capped at 5MB to prevent memory exhaustion)
        const MAX_RSS_BYTES = 5 * 1024 * 1024;
        const xmlBody = await res.text();
        if (Buffer.byteLength(xmlBody, "utf8") > MAX_RSS_BYTES) {
          throw new Error(`RSS feed payload exceeds ${MAX_RSS_BYTES} byte limit`);
        }
        const parsed = await parser.parseString(xmlBody);
        const items = [...parsed.items].reverse();

        const getItemGuid = (it: (typeof items)[number]): string | undefined =>
          it.guid || ((it as unknown as Record<string, unknown>)["id"] as string | undefined) || it.link;

        // If feed.last_guid has aged out of the remote feed window, process only the latest items rather than wedging forever
        const feedContainsLastGuid = Boolean(feed.last_guid && items.some((it) => getItemGuid(it) === feed.last_guid));
        let lastGuidFound = !feedContainsLastGuid;
        const candidateItems = feedContainsLastGuid ? items : items.slice(-10);
        let newPostsCount = 0;

        for (const item of candidateItems) {
          const guid = getItemGuid(item);
          if (!guid) continue;

          if (feed.last_guid && !lastGuidFound) {
            if (guid === feed.last_guid) lastGuidFound = true;
            continue;
          }

          // Find the right processor for this domain
          const processor = (feedProcessors.find((p) => p.matchUrl(feed.url)) ||
            feedProcessors[feedProcessors.length - 1]) as FeedItemProcessor;
          const { content, artifactViewId } = processor.processItem(item as unknown as RssItemLike, feed, database);

          const extItem = item as unknown as Record<string, unknown>;
          const pubDate =
            (item.isoDate as string) ||
            (item.pubDate as string) ||
            (extItem["publishedAt"] as string) ||
            new Date().toISOString();
          const updateDate = (extItem["updatedAt"] as string) || pubDate;

          database.createPost(
            feed.user_id,
            content,
            artifactViewId,
            undefined,
            undefined,
            undefined,
            undefined,
            item.link,
            pubDate,
            updateDate,
            undefined,
          );

          feed.last_guid = guid;
          newPostsCount++;
        }

        database.updateRssFeedStatus(feed.id, new Date().toISOString(), feed.last_guid ?? null);

        // If we found new posts, reset the poll interval!
        if (newPostsCount > 0) {
          currentInterval = MIN_INTERVAL;
          logger.info(
            `[RSS Worker] Added ${newPostsCount} posts for feed ${feed.title}. Resetting interval to ${MIN_INTERVAL}m`,
          );
        } else {
          // Even if we downloaded the full feed (maybe server ignores ETags), if there's no new posts, back off.
          currentInterval = Math.min(currentInterval * 1.2, MAX_INTERVAL);
        }

        database.updateRssFeedPollMetadata(feed.id, newEtag, newLastModified, Math.round(currentInterval));
      } catch (err) {
        logger.error(`[RSS Worker] Failed to process feed ${feed.url}:`, err);
        // On failure, slowly back off to avoid spamming a dead server
        const fallbackInterval = feed.poll_interval_mins || 15;
        database.updateRssFeedPollMetadata(
          feed.id,
          feed.etag ?? null,
          feed.last_modified ?? null,
          Math.min(Math.round(fallbackInterval * 1.5), 24 * 60),
        );
      }
    }
  } finally {
    isProcessingRssFeeds = false;
  }
}
