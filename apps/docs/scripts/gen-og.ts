// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Generates Open Graph social preview assets in `docs/public/og/` during docs
// build, and validates card metadata/rendering in `--check` mode.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { INDUSTRIES } from "../docs/.vitepress/theme/data/industries.js";
import { LANGUAGES, TIER_LABELS } from "../docs/.vitepress/theme/data/languages.js";
import { METRICS, expandMetricTokens } from "../docs/.vitepress/theme/data/metrics.js";
import { isOgMotifId, resolveDomainPalette, type OgMotifId } from "./og-motifs.js";
import { loadResvg, renderOgCardSvg, renderSvgToPng } from "./og-template.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const docsRoot = path.resolve(here, "../docs");
const publicRoot = path.resolve(docsRoot, "public");
const ogDir = path.resolve(publicRoot, "og");

interface CardSpec {
  title: string;
  subtitle: string;
  eyebrow: string;
  routeLabel: string;
  accent: string;
  accentSecondary: string;
  tags?: string[];
  motif?: OgMotifId;
  motifSeed?: string;
  motifTelemetry?: string;
  motifWatermark?: string;
  languageGroup?: string;
}

const SECTION_ACCENTS: Record<string, { accent: string; accentSecondary: string }> = {
  GUIDE: { accent: "#22d3ee", accentSecondary: "#818cf8" },
  ARCHITECTURE: { accent: "#818cf8", accentSecondary: "#22d3ee" },
  ALGORITHMS: { accent: "#818cf8", accentSecondary: "#38bdf8" },
  CLI: { accent: "#38bdf8", accentSecondary: "#14b8a6" },
  NETWORK: { accent: "#a78bfa", accentSecondary: "#38bdf8" },
  REFERENCE: { accent: "#2dd4bf", accentSecondary: "#6366f1" },
  INDUSTRIES: { accent: "#38bdf8", accentSecondary: "#818cf8" },
  LANGUAGES: { accent: "#2dd4bf", accentSecondary: "#38bdf8" },
};

function walkMarkdown(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "public") continue;
    if (dir === docsRoot && entry.name === "blog") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(p, out);
    else if (entry.name.endsWith(".md") && !entry.name.includes("[")) out.push(p);
  }
  return out;
}

function extractTitleAndDesc(
  content: string,
  fallbackTitle: string,
): { title: string; subtitle: string; ogMotif?: OgMotifId } {
  const fmMatch = /^---\n([\s\S]*?)\n---/.exec(content);
  let title = "";
  let subtitle = "";
  let ogMotif: OgMotifId | undefined;
  if (fmMatch && fmMatch[1]) {
    const titleMatch = /^title:\s*(.+)$/m.exec(fmMatch[1]);
    const descMatch = /^description:\s*(.+)$/m.exec(fmMatch[1]);
    const motifMatch = /^ogMotif:\s*(.+)$/m.exec(fmMatch[1]);
    if (titleMatch && titleMatch[1]) title = titleMatch[1].trim().replace(/^["']|["']$/g, "");
    if (descMatch && descMatch[1]) subtitle = descMatch[1].trim().replace(/^["']|["']$/g, "");
    if (motifMatch && motifMatch[1]) {
      const candidate = motifMatch[1].trim().replace(/^["']|["']$/g, "");
      if (isOgMotifId(candidate)) ogMotif = candidate;
    }
  }
  if (!title) {
    const h1Match = /^#\s+(.+)$/m.exec(content);
    title = h1Match && h1Match[1] ? h1Match[1].trim().replace(/`/g, "") : fallbackTitle;
  }
  if (!subtitle) {
    subtitle = "Open-Core Computable Digital Thread for Polyglot Engineering & Simulation";
  }
  return { title: expandMetricTokens(title), subtitle: expandMetricTokens(subtitle), ogMotif };
}

async function main(): Promise<void> {
  const isCheck = process.argv.includes("--check");
  if (!isCheck) {
    fs.mkdirSync(ogDir, { recursive: true });
  }

  const ResvgCtor = isCheck ? null : await loadResvg();
  if (!isCheck && !ResvgCtor) {
    console.warn("⚠ @resvg/resvg-js unavailable; falling back to SVG OG cards.");
  }

  const cards = new Map<string, CardSpec>();
  const footerMeta = `${METRICS.engineeringLanguages} Engineering Formats · ${METRICS.cleanroomStdlibs} Clean-Room Stdlibs · ${METRICS.theoryOracles} Oracles`;

  for (const mdFile of walkMarkdown(docsRoot)) {
    const rel = path.relative(docsRoot, mdFile).replace(/\\/g, "/");
    const rawPath = rel
      .replace(/(^|\/)index\.md$/, "$1")
      .replace(/\.md$/, "")
      .replace(/\/+$/, "");
    const cleanRoute = rawPath ? rawPath.replace(/^\/+/, "") : "";
    const slug = cleanRoute ? cleanRoute.replace(/\//g, "-") : "index";
    const content = fs.readFileSync(mdFile, "utf8");
    const { title, subtitle, ogMotif } = extractTitleAndDesc(content, slug === "index" ? "ModelScript" : slug);
    const section = cleanRoute.split("/")[0]?.toUpperCase() || "MODELSCRIPT";
    const palette = SECTION_ACCENTS[section] ?? { accent: "#22d3ee", accentSecondary: "#818cf8" };
    cards.set(slug, {
      title: slug === "index" ? "Digital Engineering & Physical AI" : title,
      subtitle:
        slug === "index"
          ? `Clean-room WASM toolchain, ${METRICS.theoryOracles}-oracle verifier, and RLVR across ${METRICS.engineeringLanguages} formats`
          : subtitle,
      eyebrow: section,
      routeLabel: cleanRoute ? `/${cleanRoute}` : "/",
      accent: palette.accent,
      accentSecondary: palette.accentSecondary,
      motif: ogMotif,
      motifSeed: slug,
      motifTelemetry: section,
    });
  }

  for (const lang of LANGUAGES) {
    const langPalette = resolveDomainPalette({ languageGroup: lang.group });
    const primaryExt = lang.ext.split(",")[0]?.trim() || lang.ext;
    cards.set(`languages-${lang.slug}`, {
      title: lang.name,
      subtitle: lang.role,
      eyebrow: "POLYGLOT LANGUAGE",
      routeLabel: `/languages/${lang.slug}`,
      accent: langPalette.accent,
      accentSecondary: langPalette.accentSecondary,
      tags: [lang.ext, TIER_LABELS[lang.tier].toUpperCase()],
      languageGroup: lang.group,
      motifSeed: `lang-${lang.slug}`,
      motifWatermark: primaryExt,
      motifTelemetry: `${lang.group.toUpperCase()} · ${TIER_LABELS[lang.tier].toUpperCase()}`,
    });
  }

  for (const ind of INDUSTRIES) {
    cards.set(`industries-${ind.slug}`, {
      title: ind.name,
      subtitle: ind.tagline,
      eyebrow: "INDUSTRY SOLUTION",
      routeLabel: `/industries/${ind.slug}`,
      accent: ind.accent || "#38bdf8",
      accentSecondary: "#818cf8",
      tags: ind.standards.slice(0, 3),
      motifSeed: `ind-${ind.slug}`,
      motifTelemetry: ind.slug.toUpperCase(),
    });
  }

  let count = 0;
  const validationErrors: string[] = [];

  for (const [slug, card] of cards) {
    if (!card.title.trim() || !card.subtitle.trim()) {
      validationErrors.push(`${slug}: empty title or subtitle`);
      continue;
    }

    const svg = renderOgCardSvg({
      title: card.title,
      subtitle: card.subtitle,
      eyebrow: card.eyebrow,
      footerMeta,
      routeLabel: card.routeLabel,
      accent: card.accent,
      accentSecondary: card.accentSecondary,
      tags: card.tags,
      motif: card.motif,
      motifSeed: card.motifSeed,
      motifTelemetry: card.motifTelemetry,
      motifWatermark: card.motifWatermark,
      languageGroup: card.languageGroup,
    });

    if (isCheck) {
      if (!svg.startsWith("<svg ") || !svg.includes("</svg>")) {
        validationErrors.push(`${slug}: invalid SVG output`);
      }
      count++;
      continue;
    }

    if (ResvgCtor) {
      const pngPath = path.join(ogDir, `${slug}.png`);
      const pngBuf = renderSvgToPng(ResvgCtor, svg);
      fs.writeFileSync(pngPath, pngBuf);
      const legacySvg = path.join(ogDir, `${slug}.svg`);
      if (fs.existsSync(legacySvg)) {
        fs.unlinkSync(legacySvg);
      }
    } else {
      fs.writeFileSync(path.join(ogDir, `${slug}.svg`), svg, "utf8");
    }
    count++;
  }

  if (isCheck) {
    if (validationErrors.length > 0) {
      console.error(`✖ OG card validation failed (${validationErrors.length} error(s)):`);
      for (const err of validationErrors.slice(0, 20)) {
        console.error(`  - ${err}`);
      }
      process.exit(1);
    }
    console.log(
      `✓ Verified ${count} OG preview card definitions (${LANGUAGES.length} languages, ${INDUSTRIES.length} industries).`,
    );
    return;
  }

  console.log(
    `✓ Generated ${count} ${ResvgCtor ? "PNG" : "SVG"} OG preview assets in ${path.relative(process.cwd(), ogDir)} (${LANGUAGES.length} languages, ${INDUSTRIES.length} industries).`,
  );
}

void main();
