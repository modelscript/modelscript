// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generates 1200x630 Open Graph PNG cards in `docs/public/og/blog/` for the blog
// index and every post (skipping posts that specify a custom external/local ogImage).

import fs from "node:fs";
import path from "node:path";
import { BLOG_OG_ROOT, discoverPosts } from "./blog-schema.js";
import { isOgMotifId, resolveDomainPalette } from "./og-motifs.js";
import { loadResvg, renderOgCardSvg, renderSvgToPng, type OgCardOptions } from "./og-template.js";

const ogDir = BLOG_OG_ROOT;

async function main(): Promise<void> {
  fs.mkdirSync(ogDir, { recursive: true });

  const ResvgCtor = await loadResvg();
  if (!ResvgCtor) {
    console.warn("⚠ @resvg/resvg-js unavailable; falling back to SVG OG cards.");
  }

  let count = 0;
  const writeCard = (slug: string, opts: OgCardOptions): void => {
    const svg = renderOgCardSvg(opts);
    if (ResvgCtor) {
      const pngPath = path.join(ogDir, `${slug}.png`);
      fs.writeFileSync(pngPath, renderSvgToPng(ResvgCtor, svg));
      const legacySvg = path.join(ogDir, `${slug}.svg`);
      if (fs.existsSync(legacySvg)) fs.unlinkSync(legacySvg);
    } else {
      fs.writeFileSync(path.join(ogDir, `${slug}.svg`), svg, "utf8");
    }
    count++;
  };

  const expectedSlugs = new Set<string>();
  const writeThemedCards = (baseSlug: string, opts: Omit<OgCardOptions, "theme">): void => {
    expectedSlugs.add(baseSlug);
    expectedSlugs.add(`${baseSlug}-dark`);
    expectedSlugs.add(`${baseSlug}-light`);
    // Keep `${baseSlug}.png` as the canonical dark Open Graph image, plus explicit -dark & -light variants.
    writeCard(baseSlug, { ...opts, theme: "dark" });
    writeCard(`${baseSlug}-dark`, { ...opts, theme: "dark" });
    writeCard(`${baseSlug}-light`, { ...opts, theme: "light" });
  };

  // Blog home OG card
  writeThemedCards("index", {
    title: "ModelScript Research & Engineering Blog",
    subtitle:
      "Deep dives on polyglot simulation, linear-memory WebAssembly compilers, and interactive ModelScript artifacts.",
    eyebrow: "MODELSCRIPT BLOG",
    footerMeta: "Computable Digital Thread",
    routeLabel: "/blog",
    accent: "#38bdf8",
    accentSecondary: "#818cf8",
    tags: ["#modelica", "#wasm", "#network", "#simulation"],
    motif: "transient-wave",
    motifSeed: "blog-index",
    motifTelemetry: "WASM · DAE · SMT",
  });

  const includeDrafts = process.env["INCLUDE_DRAFTS"] === "1";
  const { posts } = discoverPosts({ includeDrafts });
  for (const post of posts) {
    if (!post.urlSlug) continue;
    // Only skip auto-generation if the post points to a different custom OG image
    if (post.ogImageExplicit && post.ogImageExplicit !== `/og/blog/${post.urlSlug}.png`) continue;

    const palette = resolveDomainPalette({ tags: post.tags, routeLabel: post.urlSlug });
    const rawMotif = post.rawFrontmatter["ogMotif"];
    const motif = isOgMotifId(rawMotif) ? rawMotif : undefined;
    const rawBgImage = post.rawFrontmatter["ogBgImage"] ?? post.rawFrontmatter["coverImage"];
    const backgroundImagePath =
      typeof rawBgImage === "string" && rawBgImage.trim()
        ? path.resolve(ogDir, "..", "..", rawBgImage.trim().replace(/^\/+/, ""))
        : undefined;
    const rawBgLayout = post.rawFrontmatter["ogBgLayout"];
    const backgroundLayout = rawBgLayout === "left" || rawBgLayout === "center" ? rawBgLayout : undefined;
    const motifTelemetry =
      post.tags
        .slice(0, 2)
        .map((t) => t.toUpperCase())
        .join(" · ") || "MODELSCRIPT";

    writeThemedCards(post.urlSlug, {
      title: post.title || post.slug,
      subtitle: post.description || "ModelScript & ModelScript Network Engineering",
      eyebrow: `BLOG · ${post.date}`,
      footerMeta: `${post.readingTimeMinutes} min read`,
      routeLabel: `/blog/${post.urlSlug}`,
      accent: palette.accent,
      accentSecondary: palette.accentSecondary,
      tags: post.tags.slice(0, 4).map((t) => `#${t}`),
      matchTags: post.tags,
      motif,
      motifSeed: post.urlSlug,
      motifTelemetry,
      ...(backgroundImagePath && fs.existsSync(backgroundImagePath) ? { backgroundImagePath } : {}),
      ...(backgroundLayout ? { backgroundLayout } : {}),
    });
  }

  for (const entry of fs.readdirSync(ogDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name);
    if (ext !== ".png" && ext !== ".svg") continue;
    const slug = entry.name.slice(0, -ext.length);
    if (!expectedSlugs.has(slug)) {
      fs.unlinkSync(path.join(ogDir, entry.name));
    }
  }

  console.log(
    `✓ Generated ${count} ${ResvgCtor ? "PNG" : "SVG"} OG card(s) in ${path.relative(process.cwd(), ogDir)}.`,
  );
}

void main();
