// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generates 1200x630 Open Graph PNG cards in `docs/public/blog/og/` for the blog
// index and every post (skipping posts that specify a custom external/local ogImage).

import fs from "node:fs";
import path from "node:path";
import { BLOG_OG_ROOT, discoverPosts } from "./blog-schema.js";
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

  // Blog home OG card
  writeCard("index", {
    title: "ModelScript Engineering Blog",
    subtitle:
      "Deep dives on polyglot simulation, linear-memory WebAssembly compilers, and interactive ModelScript artifacts.",
    eyebrow: "MODELSCRIPT BLOG",
    footerMeta: "Computable Digital Thread",
    routeLabel: "/blog",
    accent: "#38bdf8",
    accentSecondary: "#818cf8",
    tags: ["#modelica", "#wasm", "#network", "#simulation"],
  });

  const includeDrafts = process.env["INCLUDE_DRAFTS"] === "1";
  const { posts } = discoverPosts({ includeDrafts });
  const expectedSlugs = new Set<string>(["index"]);
  for (const post of posts) {
    if (!post.urlSlug) continue;
    // Only skip auto-generation if the post points to a different custom OG image
    if (post.ogImageExplicit && post.ogImageExplicit !== `/blog/og/${post.urlSlug}.png`) continue;

    expectedSlugs.add(post.urlSlug);
    writeCard(post.urlSlug, {
      title: post.title || post.slug,
      subtitle: post.description || "ModelScript & ModelScript Network Engineering",
      eyebrow: `BLOG · ${post.date}`,
      footerMeta: `${post.readingTimeMinutes} min read`,
      routeLabel: `/blog/${post.urlSlug}`,
      accent: "#38bdf8",
      accentSecondary: "#818cf8",
      tags: post.tags.slice(0, 4).map((t) => `#${t}`),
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
