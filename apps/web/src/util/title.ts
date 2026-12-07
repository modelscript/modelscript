// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect } from "react";

let activeBrandName = "ModelScript Network";

export function setActiveBrandName(name: string): void {
  const clean = name.trim();
  if (clean) {
    activeBrandName = clean;
  }
}

export function formatPageTitle(title?: string): string {
  return title ? `${title} | ${activeBrandName}` : activeBrandName;
}

/**
 * Formats browser window title for profile pages based on the active tab and user identifier.
 * When on the "Posts" tab (default), displays the user label (e.g. "Name (@user)").
 * When on any other tab, displays "${tab} by ${userLabel}" (e.g. "Replies by Name (@user)").
 */
export function formatProfileTitle(tab?: string | null, userLabel?: string | null): string {
  const cleanUser = userLabel?.trim() || "";
  const rawTab = tab?.trim() || "Posts";
  const normalized = rawTab.charAt(0).toUpperCase() + rawTab.slice(1);
  const canonicalTab =
    normalized.toLowerCase() === "reply" ? "Replies" : normalized.toLowerCase() === "repost" ? "Reposts" : normalized;

  if (canonicalTab.toLowerCase() === "posts") {
    return cleanUser || "Profile";
  }
  return cleanUser ? `${canonicalTab} by ${cleanUser}` : canonicalTab;
}

function syncCanonicalAndOgUrl(targetUrl?: string): void {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  const rawUrl = targetUrl || window.location.href;
  let canonicalHref = rawUrl;
  try {
    const parsed = new URL(rawUrl, window.location.origin);
    canonicalHref = `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    canonicalHref = rawUrl;
  }

  let canonical = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
  if (!canonical) {
    canonical = document.createElement("link");
    canonical.rel = "canonical";
    document.head.appendChild(canonical);
  }
  canonical.href = canonicalHref;

  let ogUrl = document.querySelector('meta[property="og:url"]') as HTMLMetaElement | null;
  if (!ogUrl) {
    ogUrl = document.createElement("meta");
    ogUrl.setAttribute("property", "og:url");
    document.head.appendChild(ogUrl);
  }
  ogUrl.content = canonicalHref;
}

export function usePageTitle(title: string, options?: { includeBrand?: boolean }) {
  const includeBrand = options?.includeBrand ?? true;
  useEffect(() => {
    const prevTitle = document.title;
    document.title = includeBrand ? formatPageTitle(title) : title;
    syncCanonicalAndOgUrl();
    return () => {
      document.title = prevTitle;
    };
  }, [title, includeBrand]);
}

/**
 * Injects or updates standard oEmbed discovery `<link rel="alternate" type="application/json+oembed">`
 * for scrapers (Notion, Slack, Discord, Twitter, Reddit, Discourse).
 */
export function useOembedDiscovery(targetUrl?: string, title?: string) {
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const url = targetUrl || window.location.href;
    const host = window.location.origin;

    let link = document.querySelector('link[type="application/json+oembed"]') as HTMLLinkElement | null;
    let created = false;
    if (!link) {
      link = document.createElement("link");
      link.rel = "alternate";
      link.type = "application/json+oembed";
      document.head.appendChild(link);
      created = true;
    }

    const oembedHref = `${host}/api/v1/oembed?url=${encodeURIComponent(url)}&format=json`;
    link.href = oembedHref;
    link.title = title || `${activeBrandName} oEmbed`;

    syncCanonicalAndOgUrl(url);

    return () => {
      if (created && link?.parentNode) {
        link.parentNode.removeChild(link);
      }
    };
  }, [targetUrl, title]);
}
