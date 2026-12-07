// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Synchronizes the Supported Languages & Formats section in the root README.md
// between <!-- BEGIN:LANGUAGES --> and <!-- END:LANGUAGES --> from
// docs/.vitepress/theme/data/languages.generated.json.
// Run with `pnpm --filter @modelscript/docs run gen:readme-languages` (`--check` fails if stale).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const docsPkgDir = path.resolve(here, "..");
const repoRoot = path.resolve(docsPkgDir, "../..");
const readmePath = path.join(repoRoot, "README.md");
const langJsonPath = path.join(docsPkgDir, "docs/.vitepress/theme/data/languages.generated.json");

const BEGIN_MARKER = "<!-- BEGIN:LANGUAGES -->";
const END_MARKER = "<!-- END:LANGUAGES -->";

type MaturityTier = "beta" | "alpha" | "pre-alpha";

interface GeneratedLanguage {
  slug: string;
  name: string;
  sidebar: string;
  ext: string;
  role: string;
  group: string;
  pkgName: string;
  version: string;
  tier: MaturityTier;
  cliCommand?: string;
  actions?: string[];
  capabilities: {
    parse: boolean;
    lint: boolean;
    dae?: boolean;
    simulate?: boolean;
    projections?: string[] | boolean;
  };
  ruleCount?: number;
}

interface GroupSpec {
  id: string;
  label: string;
  openByDefault?: boolean;
}

const GROUP_ORDER: GroupSpec[] = [
  { id: "core", label: "Core, Systems Engineering & Optimization", openByDefault: true },
  { id: "power", label: "Power & Energy Grids" },
  { id: "electronics", label: "Electronics, EDA & Semiconductors" },
  { id: "geometry", label: "3D CAD, BIM, Metrology & Continuum Physics" },
  { id: "robotics", label: "Robotics & Autonomy" },
  { id: "automotive", label: "Automotive & Mobility" },
  { id: "aerospace", label: "Aerospace, Flight Dynamics & Controls" },
  { id: "process", label: "Process, Fluids & Chemical Engineering" },
  { id: "buildings", label: "Buildings, Civil Water & Infrastructure" },
  { id: "nuclear", label: "Nuclear Energy & Thermal-Hydraulics" },
  { id: "oil-gas", label: "Oil, Gas & Subsurface" },
  { id: "rail", label: "Rail & Transit" },
  { id: "marine", label: "Marine & Offshore" },
  { id: "life-sciences", label: "Life Sciences, Chemistry, Biology & Medical" },
  { id: "integration", label: "Heritage, Telemetry, Data Formats & Digital Humanities" },
];

const GROUP_LABEL_MAP = new Map<string, string>(GROUP_ORDER.map((g) => [g.id, g.label]));

const TIER_LABEL: Record<MaturityTier, string> = {
  beta: "Beta",
  alpha: "Alpha",
  "pre-alpha": "Pre-Alpha",
};

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function formatExtensions(ext: string): string {
  const parts = ext
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return "—";
  return parts.map((p) => `\`${escapeCell(p)}\``).join(", ");
}

function formatCapabilities(lang: GeneratedLanguage): string {
  const tags: string[] = [];
  if (lang.capabilities.parse) tags.push("WASM GLR");
  if (lang.capabilities.lint) {
    tags.push(lang.ruleCount && lang.ruleCount > 0 ? `Lint (${lang.ruleCount})` : "Lint");
  }
  if (lang.capabilities.dae) tags.push("DAE Arena");
  if (lang.capabilities.simulate) tags.push("Simulate");
  if (Array.isArray(lang.capabilities.projections) && lang.capabilities.projections.length > 0) {
    tags.push(`Projections: ${lang.capabilities.projections.join(", ")}`);
  }
  const summary = tags.length > 0 ? ` _(${tags.join(" · ")})_` : "";
  return `${escapeCell(lang.role)}${summary}`;
}

function formatShortCapabilities(lang: GeneratedLanguage): string {
  const tags: string[] = [];
  if (lang.capabilities.parse) tags.push("GLR");
  if (lang.capabilities.dae) tags.push("DAE");
  if (lang.capabilities.simulate) tags.push("Sim");
  if (Array.isArray(lang.capabilities.projections) && lang.capabilities.projections.length > 0) {
    tags.push(`→ ${lang.capabilities.projections.slice(0, 3).join(", ")}`);
  }
  return tags.length > 0 ? escapeCell(tags.join(" · ")) : "—";
}

function buildLanguageSection(languages: GeneratedLanguage[]): string {
  const counts: Record<MaturityTier, number> = { beta: 0, alpha: 0, "pre-alpha": 0 };
  let totalLintRules = 0;
  for (const lang of languages) {
    counts[lang.tier] = (counts[lang.tier] ?? 0) + 1;
    totalLintRules += lang.ruleCount ?? 0;
  }

  const alphaLanguages = languages.filter((l) => l.tier === "alpha" || l.tier === "beta");
  const byGroup = new Map<string, GeneratedLanguage[]>();
  for (const lang of languages) {
    if (!GROUP_LABEL_MAP.has(lang.group)) {
      throw new Error(`Unexpected language group "${lang.group}" on "${lang.slug}". Update GROUP_ORDER.`);
    }
    const list = byGroup.get(lang.group) ?? [];
    list.push(lang);
    byGroup.set(lang.group, list);
  }

  const lines: string[] = [
    `ModelScript compiles **${languages.length} documented engineering languages and industrial formats** under \`languages/\` via native WebAssembly GLR parsers, linear-memory CST arenas, static linters (**${totalLintRules.toLocaleString("en-US")} rules**), and direct \`DAEBuilder\` lowering.`,
    "",
    `> **Maturity Tiers** (enforced in \`package.json#modelscript.tier\` via \`pnpm run lint:manifests\` and audited via \`pnpm run audit:languages\`; currently **${counts.beta} Beta**, **${counts.alpha} Alpha**, **${counts["pre-alpha"]} Pre-Alpha**):`,
    ">",
    "> - **`Beta`** — Externally conformance-certified (`modelscript.betaCertified: true`) with ≥ 100 test files and ≥ 500 test cases across all 6 hardened pillars.",
    "> - **`Alpha`** — Domain-complete across all 6 hardened pillars (native parser, static domain linter, `DAEBuilder`/solver lowering, numerical benchmarks, zero-GC arena, and LSP services) with ≥ 10k `src/` LOC and ≥ 10 test files (or curated priority coverage with ≥ 8 test files).",
    "> - **`Pre-Alpha`** — Native parser and DAE/arena lowering undergoing 6-pillar verification.",
    "",
    `### Flagship Alpha Languages (${alphaLanguages.length})`,
    "",
    "| Language | Extensions | Domain | Lint Rules | Capabilities |",
    "| :--- | :--- | :--- | ---: | :--- |",
  ];

  for (const lang of alphaLanguages) {
    const groupLabel = GROUP_LABEL_MAP.get(lang.group) ?? lang.group;
    const ruleText = lang.ruleCount && lang.ruleCount > 0 ? lang.ruleCount.toLocaleString("en-US") : "—";
    lines.push(
      `| **${escapeCell(lang.name)}**<br>[\`languages/${lang.slug}/\`](./languages/${lang.slug}/) | ${formatExtensions(lang.ext)} | ${escapeCell(groupLabel)} | ${ruleText} | ${escapeCell(lang.role)} _(${formatShortCapabilities(lang)})_ |`,
    );
  }

  lines.push("", `### Complete Catalog by Domain (${languages.length} Languages)`, "");

  for (const spec of GROUP_ORDER) {
    const items = byGroup.get(spec.id) ?? [];
    if (items.length === 0) continue;
    const previewNames = items
      .slice(0, 4)
      .map((l) => l.name)
      .join(", ");
    const openAttr = spec.openByDefault ? " open" : "";

    lines.push(`<details${openAttr}>`);
    lines.push(
      `<summary><strong>${escapeCell(spec.label)} (${items.length})</strong> — ${escapeCell(previewNames)}${items.length > 4 ? ", …" : ""}</summary>`,
    );
    lines.push("");
    lines.push("| Language | Extensions | Maturity | Domain & Capabilities |");
    lines.push("| :--- | :--- | :---: | :--- |");
    for (const lang of items) {
      lines.push(
        `| **${escapeCell(lang.name)}**<br>[\`languages/${lang.slug}/\`](./languages/${lang.slug}/) | ${formatExtensions(lang.ext)} | \`${TIER_LABEL[lang.tier]}\` | ${formatCapabilities(lang)} |`,
      );
    }
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

const languages = JSON.parse(fs.readFileSync(langJsonPath, "utf8")) as GeneratedLanguage[];
const generatedBlock = buildLanguageSection(languages);
const readme = fs.readFileSync(readmePath, "utf8");

const beginIdx = readme.indexOf(BEGIN_MARKER);
const endIdx = readme.indexOf(END_MARKER);
if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
  console.error(`✖ Could not find ${BEGIN_MARKER} ... ${END_MARKER} markers in README.md`);
  process.exit(1);
}

const nextReadme = `${readme.slice(0, beginIdx + BEGIN_MARKER.length)}\n\n${generatedBlock}\n\n${readme.slice(endIdx)}`;

if (process.argv.includes("--check")) {
  if (readme !== nextReadme) {
    console.error(
      "✖ README.md language catalog is out of date. Run `pnpm --filter @modelscript/docs run gen:readme-languages`.",
    );
    process.exit(1);
  }
  console.log(`✓ README.md language catalog is up to date (${languages.length} languages).`);
} else {
  fs.writeFileSync(readmePath, nextReadme, "utf8");
  console.log(`✓ updated README.md language catalog (${languages.length} languages).`);
}
