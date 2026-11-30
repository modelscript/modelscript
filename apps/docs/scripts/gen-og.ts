// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generates Open Graph social preview assets in `docs/public/og/` and verifies
// that all OG image paths referenced by `config.ts` exist on disk so social
// cards never 404.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INDUSTRIES } from "../docs/.vitepress/theme/data/industries.js";
import { LANGUAGES } from "../docs/.vitepress/theme/data/languages.js";
import { METRICS, expandMetricTokens } from "../docs/.vitepress/theme/data/metrics.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const docsRoot = path.resolve(here, "../docs");
const publicRoot = path.resolve(docsRoot, "public");
const ogDir = path.resolve(publicRoot, "og");

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function renderOgSvg(title: string, subtitle: string, eyebrow = "MODELSCRIPT"): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0a0f1c" />
      <stop offset="55%" stop-color="#0f172a" />
      <stop offset="100%" stop-color="#1e1b4b" />
    </linearGradient>
    <linearGradient id="accent" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#22d3ee" />
      <stop offset="100%" stop-color="#818cf8" />
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bg)" />
  <rect x="64" y="64" width="1072" height="502" rx="24" fill="none" stroke="#334155" stroke-width="2" />
  <rect x="64" y="64" width="1072" height="6" rx="3" fill="url(#accent)" />
  <text x="112" y="156" fill="#22d3ee" font-family="system-ui, -apple-system, sans-serif" font-size="22" font-weight="700" letter-spacing="4">${escapeXml(eyebrow)}</text>
  <text x="112" y="260" fill="#f8fafc" font-family="system-ui, -apple-system, sans-serif" font-size="64" font-weight="800">${escapeXml(title)}</text>
  <text x="112" y="340" fill="#94a3b8" font-family="system-ui, -apple-system, sans-serif" font-size="30" font-weight="500">${escapeXml(subtitle.slice(0, 72))}</text>
  <text x="112" y="505" fill="#64748b" font-family="ui-monospace, SFMono-Regular, monospace" font-size="22">modelscript.org · Computable Digital Thread · ${METRICS.languages} Engineering Formats</text>
</svg>
`;
}

function walkMarkdown(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "public") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(p, out);
    else if (entry.name.endsWith(".md") && !entry.name.includes("[")) out.push(p);
  }
  return out;
}

function extractTitleAndDesc(content: string, fallbackTitle: string): { title: string; subtitle: string } {
  const fmMatch = /^---\n([\s\S]*?)\n---/.exec(content);
  let title = "";
  let subtitle = "";
  if (fmMatch && fmMatch[1]) {
    const titleMatch = /^title:\s*(.+)$/m.exec(fmMatch[1]);
    const descMatch = /^description:\s*(.+)$/m.exec(fmMatch[1]);
    if (titleMatch && titleMatch[1]) title = titleMatch[1].trim().replace(/^["']|["']$/g, "");
    if (descMatch && descMatch[1]) subtitle = descMatch[1].trim().replace(/^["']|["']$/g, "");
  }
  if (!title) {
    const h1Match = /^#\s+(.+)$/m.exec(content);
    title = h1Match && h1Match[1] ? h1Match[1].trim().replace(/`/g, "") : fallbackTitle;
  }
  if (!subtitle) {
    subtitle = "Open-Core Computable Digital Thread for Polyglot Engineering & Simulation";
  }
  return { title: expandMetricTokens(title), subtitle: expandMetricTokens(subtitle) };
}

async function main(): Promise<void> {
  const isCheck = process.argv.includes("--check");
  if (!isCheck) {
    fs.mkdirSync(ogDir, { recursive: true });
  }

  let ResvgCtor: (new (svg: string, opts?: Record<string, unknown>) => { render(): { asPng(): Buffer } }) | null = null;
  try {
    const resvgPkg = "@resvg/resvg-js";
    const mod = (await import(resvgPkg)) as { Resvg?: typeof ResvgCtor };
    ResvgCtor = mod.Resvg ?? null;
  } catch {
    console.warn("⚠ @resvg/resvg-js unavailable; falling back to SVG OG cards.");
  }

  const cards = new Map<string, { title: string; subtitle: string; eyebrow: string }>();

  for (const mdFile of walkMarkdown(docsRoot)) {
    const rel = path.relative(docsRoot, mdFile).replace(/\\/g, "/");
    const rawPath = rel
      .replace(/(^|\/)index\.md$/, "$1")
      .replace(/\.md$/, "")
      .replace(/\/+$/, "");
    const cleanRoute = rawPath ? rawPath.replace(/^\/+/, "") : "";
    const slug = cleanRoute ? cleanRoute.replace(/\//g, "-") : "index";
    const content = fs.readFileSync(mdFile, "utf8");
    const { title, subtitle } = extractTitleAndDesc(content, slug === "index" ? "ModelScript" : slug);
    const section = cleanRoute.split("/")[0]?.toUpperCase() || "MODELSCRIPT & MODELSCRIPT";
    cards.set(slug, { title: slug === "index" ? "ModelScript" : title, subtitle, eyebrow: section });
  }

  for (const lang of LANGUAGES) {
    cards.set(`languages-${lang.slug}`, {
      title: `${lang.name} (${lang.ext})`,
      subtitle: lang.role,
      eyebrow: "POLYGLOT LANGUAGE",
    });
  }

  for (const ind of INDUSTRIES) {
    cards.set(`industries-${ind.slug}`, {
      title: ind.name,
      subtitle: ind.tagline,
      eyebrow: "INDUSTRY SOLUTION",
    });
  }

  let count = 0;
  const missing: string[] = [];
  const stale: string[] = [];
  for (const [slug, card] of cards) {
    const svg = renderOgSvg(card.title, card.subtitle, card.eyebrow);
    if (ResvgCtor) {
      const pngPath = path.join(ogDir, `${slug}.png`);
      const resvg = new ResvgCtor(svg, {
        fitTo: { mode: "width", value: 1200 },
        font: { loadSystemFonts: true },
      });
      const pngBuf = resvg.render().asPng();
      if (isCheck) {
        if (!fs.existsSync(pngPath)) {
          missing.push(`${slug}.png`);
        } else if (Buffer.compare(fs.readFileSync(pngPath), pngBuf) !== 0) {
          stale.push(`${slug}.png`);
        }
      } else {
        fs.writeFileSync(pngPath, pngBuf);
        const legacySvg = path.join(ogDir, `${slug}.svg`);
        if (fs.existsSync(legacySvg)) {
          fs.unlinkSync(legacySvg);
        }
      }
    } else {
      const svgPath = path.join(ogDir, `${slug}.svg`);
      if (isCheck) {
        if (!fs.existsSync(svgPath)) {
          missing.push(`${slug}.svg`);
        } else if (fs.readFileSync(svgPath, "utf8") !== svg) {
          stale.push(`${slug}.svg`);
        }
      } else {
        fs.writeFileSync(svgPath, svg, "utf8");
      }
    }
    count++;
  }

  if (isCheck) {
    if (missing.length > 0 || stale.length > 0) {
      console.error(
        `✖ OG preview assets out of date (${missing.length} missing, ${stale.length} stale). Run \`npm run gen:og --workspace=@modelscript/docs\`.`,
      );
      if (missing.length > 0) {
        console.error(`  Missing: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? "..." : ""}`);
      }
      if (stale.length > 0) {
        console.error(`  Stale: ${stale.slice(0, 10).join(", ")}${stale.length > 10 ? "..." : ""}`);
      }
      process.exit(1);
    }
    console.log(
      `✓ All ${count} ${ResvgCtor ? "PNG" : "SVG"} OG preview assets are up to date (${LANGUAGES.length} languages, ${INDUSTRIES.length} industries).`,
    );
    return;
  }

  console.log(
    `✓ Generated ${count} ${ResvgCtor ? "PNG" : "SVG"} OG preview assets in ${path.relative(process.cwd(), ogDir)} (${LANGUAGES.length} languages, ${INDUSTRIES.length} industries).`,
  );
}

void main();
