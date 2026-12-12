// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import path from "node:path";
import { createContentLoader } from "vitepress";
import { parse as parseYaml } from "yaml";
import { expandMetricTokens } from "./metrics";

export interface BlogPostTranslationSummary {
  title: string;
  description: string;
  url: string;
}

export interface BlogPostSummary {
  title: string;
  slug: string;
  urlSlug: string;
  url: string;
  date: string;
  updated?: string;
  author: string;
  tags: string[];
  description: string;
  ogImage: string;
  featured: boolean;
  aiDisclosure?: string[];
  hasInteractiveArtifact: boolean;
  readingTimeMinutes: number;
  translations?: {
    ar?: BlogPostTranslationSummary;
  };
  social: {
    twitter: string;
    linkedin: string;
    hashtags: string[];
  };
}

declare const data: BlogPostSummary[];
export { data };

function normalizeDate(val: unknown): string {
  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return val.toISOString().slice(0, 10);
  }
  if (typeof val === "string") {
    return val.trim().slice(0, 10);
  }
  return "";
}

function estimateReadingMinutes(src?: string): number {
  if (!src) return 3;
  const body = src.replace(/^---[\s\S]*?---/, "");
  const cleaned = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/:::[\s\S]*?:::/g, " ")
    .replace(/<[^>]+>/g, " ")
    .trim();
  const words = cleaned ? cleaned.split(/\s+/).filter(Boolean).length : 0;
  return Math.max(1, Math.ceil(words / 220));
}

export default createContentLoader("blog/posts/*/index.md", {
  includeSrc: true,
  transform(rawData): BlogPostSummary[] {
    const includeDrafts = process.env.INCLUDE_DRAFTS === "1";
    return rawData
      .filter((page) => includeDrafts || page.frontmatter?.draft !== true)
      .map((page) => {
        const fm = page.frontmatter ?? {};
        const urlFolderMatch = /\/posts\/((\d{4}-\d{2}-\d{2})-([^/]+))\/?$/.exec(page.url);
        const date = normalizeDate(fm.date) || (urlFolderMatch?.[2] ?? "");
        const slug =
          (typeof fm.slug === "string" && fm.slug.trim()) ||
          (urlFolderMatch && urlFolderMatch[3]) ||
          page.url.replace(/^\/|\/$/g, "");
        const urlSlug = (urlFolderMatch && urlFolderMatch[1]) || (date ? `${date}-${slug}` : slug);
        const updated = fm.updated ? normalizeDate(fm.updated) : undefined;
        const rawSocial = fm.social && typeof fm.social === "object" ? (fm.social as Record<string, unknown>) : {};
        const title = expandMetricTokens(String(fm.title || slug));
        const description = expandMetricTokens(String(fm.description || ""));

        const rawAi = fm.aiDisclosure;
        const aiDisclosure: string[] | undefined =
          typeof rawAi === "string" && rawAi.trim()
            ? [rawAi.trim()]
            : Array.isArray(rawAi)
              ? rawAi.map((m: unknown) => String(m).trim()).filter(Boolean)
              : rawAi && typeof rawAi === "object"
                ? Array.isArray((rawAi as { models?: unknown }).models)
                  ? ((rawAi as { models: unknown[] }).models).map((m: unknown) => String(m).trim()).filter(Boolean)
                  : typeof (rawAi as { model?: unknown }).model === "string" &&
                      (rawAi as { model: string }).model.trim()
                    ? [(rawAi as { model: string }).model.trim()]
                    : undefined
                : undefined;

        const translations: BlogPostSummary["translations"] = {};
        const arPath = path.resolve(process.cwd(), "docs/blog/posts", urlSlug, "index.ar.md");
        if (fs.existsSync(arPath)) {
          try {
            const arSrc = fs.readFileSync(arPath, "utf8");
            const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(arSrc);
            const arFm = fmMatch?.[1] ? (parseYaml(fmMatch[1]) as Record<string, unknown>) : {};
            translations.ar = {
              title: expandMetricTokens(String(arFm["title"] || title)),
              description: expandMetricTokens(String(arFm["description"] || description)),
              url: `/blog/ar/${urlSlug}`,
            };
          } catch {
            // ignore malformed sidecar frontmatter
          }
        }

        return {
          title,
          slug,
          urlSlug,
          url: `/blog/${urlSlug}`,
          date,
          ...(updated ? { updated } : {}),
          author: String(fm.author || "modelscript"),
          tags: Array.isArray(fm.tags) ? fm.tags.map((t: unknown) => String(t)) : [],
          description,
          ogImage:
            typeof fm.ogImage === "string" && fm.ogImage.trim() ? fm.ogImage.trim() : `/og/blog/${urlSlug}.png`,
          featured: fm.featured === true,
          ...(aiDisclosure && aiDisclosure.length > 0 ? { aiDisclosure } : {}),
          hasInteractiveArtifact: /:::\s*modelscript-artifact\b|<BlogLiveEditor\b/.test(page.src ?? ""),
          readingTimeMinutes: estimateReadingMinutes(page.src),
          ...(Object.keys(translations).length > 0 ? { translations } : {}),
          social: {
            twitter: expandMetricTokens(String(rawSocial.twitter || fm.summaryShort || description)),
            linkedin: expandMetricTokens(String(rawSocial.linkedin || fm.summaryMedium || description)),
            hashtags: Array.isArray(rawSocial.hashtags) ? rawSocial.hashtags.map((h: unknown) => String(h)) : [],
          },
        };
      })
      .sort((a, b) => {
        const cmp = b.date.localeCompare(a.date);
        return cmp !== 0 ? cmp : a.slug.localeCompare(b.slug);
      });
  },
});
