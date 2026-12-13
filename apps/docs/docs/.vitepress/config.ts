// SPDX-License-Identifier: AGPL-3.0-or-later

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type DefaultTheme } from "vitepress";
import { discoverPosts } from "../../scripts/blog-schema";
import { modelscriptArtifactMarkdownPlugin } from "./artifact-plugin";
import { katexMarkdownPlugin } from "./katex-plugin";
import { createSiteNav, SHARED_SOCIAL_LINKS } from "./shared-nav";
import { INDUSTRIES } from "./theme/data/industries";
import { isModelScriptLangVisible, LANGUAGES, PLATFORM_GROUPS, type LanguageGroupId } from "./theme/data/languages";
import { expandMetricTokens, METRIC_TOKEN_RE, METRIC_TOKENS, METRICS } from "./theme/data/metrics";

const require = createRequire(import.meta.url);
const vitepressDir = path.dirname(require.resolve("vitepress/package.json"));
const DOCS_EDITOR_BUILD_ID = process.env.DOCS_EDITOR_BUILD_ID || String(Date.now());

const SITE_DESCRIPTION = `Democratizing digital engineering and trustworthy Physical AI — from requirements to hardware. Open-core, clean-room WebAssembly toolchain, ${METRICS.theoryOracles}-oracle formal verifier, and sovereign data engine across ${METRICS.engineeringLanguages} engineering formats — built for engineers, Physical AI RLVR & datasets, and air-gapped enterprise enclaves.`;

/** Maps a language's primary group to the industry slug whose name labels the sidebar group. */
const GROUP_TO_INDUSTRY: Partial<Record<LanguageGroupId, string>> = {
  aerospace: "aerospace",
  automotive: "automotive",
  rail: "rail",
  marine: "marine",
  power: "power-systems",
  "oil-gas": "oil-gas",
  nuclear: "nuclear",
  buildings: "buildings",
  electronics: "electronics",
  robotics: "robotics",
  process: "process",
  "life-sciences": "life-sciences",
};

function languagesSidebar(): DefaultTheme.SidebarItem[] {
  const itemsFor = (group: LanguageGroupId): DefaultTheme.SidebarItem[] =>
    LANGUAGES.filter((l) => l.group === group).flatMap((l) =>
      l.slug === "sysml2"
        ? [
            { text: l.sidebar, link: `/languages/${l.slug}` },
            { text: "SysML v2 Lints & Formal", link: "/languages/sysml2-lints" },
          ]
        : [{ text: l.sidebar, link: `/languages/${l.slug}` }],
    );

  const platform = PLATFORM_GROUPS.map((g) => ({ text: g.label, collapsed: false, items: itemsFor(g.id) }));
  const industries = INDUSTRIES.flatMap((ind) => {
    const group = (Object.keys(GROUP_TO_INDUSTRY) as LanguageGroupId[]).find((k) => GROUP_TO_INDUSTRY[k] === ind.slug);
    if (!group) return [];
    const items = itemsFor(group);
    return items.length ? [{ text: ind.name, collapsed: true, items }] : [];
  });

  return [
    { text: "Polyglot Languages", items: [{ text: "Overview & Matrix", link: "/languages/overview" }] },
    ...platform,
    ...industries,
  ];
}

function loadTmGrammar(
  paths: string[],
  name: string,
  defaultScopeName: string,
  aliases: string[],
): Record<string, unknown> | null {
  for (const p of paths) {
    if (!fs.existsSync(p)) continue;
    try {
      const grammar = JSON.parse(fs.readFileSync(p, "utf-8")) as Record<string, unknown>;
      grammar["name"] = name;
      grammar["scopeName"] = grammar["scopeName"] || defaultScopeName;
      grammar["aliases"] = aliases;
      return grammar;
    } catch {
      // Try next candidate path
    }
  }
  return null;
}

const CUSTOM_GRAMMAR_ALIASES: Record<string, string[]> = {
  modelica: ["Modelica", "mo"],
  sysml: ["sysml2", "kerml", "SysML", "SysMLv2"],
  owl2: ["owl"],
  fea: ["abaqus"],
  fortran: ["f90", "f77"],
};

const SKIP_BUILTIN_GRAMMARS = new Set(["c"]);

function collectUsedCodeFenceLanguages(docsDir: string): Set<string> {
  const used = new Set<string>();
  const fenceRe = /^[ \t]*```([a-zA-Z0-9_+-]+)/gm;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "public") continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.name.endsWith(".md")) {
        const content = fs.readFileSync(fullPath, "utf-8");
        let match: RegExpExecArray | null;
        fenceRe.lastIndex = 0;
        while ((match = fenceRe.exec(content)) !== null) {
          if (match[1]) used.add(match[1].toLowerCase());
        }
      }
    }
  };
  if (fs.existsSync(docsDir)) walk(docsDir);
  return used;
}

function loadAllLanguageGrammars(): Record<string, unknown>[] {
  const usedLangs = collectUsedCodeFenceLanguages(path.resolve(__dirname, ".."));
  const isGrammarUsed = (slug: string): boolean => {
    if (usedLangs.has(slug.toLowerCase())) return true;
    const aliases = CUSTOM_GRAMMAR_ALIASES[slug];
    return aliases ? aliases.some((a) => usedLangs.has(a.toLowerCase())) : false;
  };

  const loaded = new Map<string, Record<string, unknown>>();
  const ideSyntaxesDir = path.resolve(__dirname, "../../../../apps/ide/dist/extension/syntaxes");
  const rootSyntaxesDir = path.resolve(__dirname, "../../../../dist/extension/syntaxes");
  const languagesDir = path.resolve(__dirname, "../../../../languages");

  // 1. Load from apps/ide/dist/extension/syntaxes or fallback dist/extension/syntaxes (only grammars used in docs)
  for (const dir of [ideSyntaxesDir, rootSyntaxesDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith(".tmLanguage.json")) continue;
      const slug = file.replace(/\.tmLanguage\.json$/, "");
      if (slug === "sysml2" || SKIP_BUILTIN_GRAMMARS.has(slug) || loaded.has(slug) || !isGrammarUsed(slug)) continue;
      const grammar = loadTmGrammar([path.join(dir, file)], slug, `source.${slug}`, CUSTOM_GRAMMAR_ALIASES[slug] ?? []);
      if (grammar) loaded.set(slug, grammar);
    }
  }

  // 2. Fallback to languages/*/as-gen/tmLanguage.json for any missing used grammars
  if (fs.existsSync(languagesDir)) {
    for (const entry of fs.readdirSync(languagesDir)) {
      const slug = entry === "sysml2" ? "sysml" : entry;
      if (SKIP_BUILTIN_GRAMMARS.has(slug) || loaded.has(slug) || !isGrammarUsed(slug)) continue;
      const tmPath = path.join(languagesDir, entry, "as-gen", "tmLanguage.json");
      const grammar = loadTmGrammar([tmPath], slug, `source.${slug}`, CUSTOM_GRAMMAR_ALIASES[slug] ?? []);
      if (grammar) loaded.set(slug, grammar);
    }
  }

  return [...loaded.values()];
}

const customGrammars = loadAllLanguageGrammars();

function resolveEnvFlagWithDefault(defaultValue: boolean, ...keys: string[]): boolean {
  for (const key of keys) {
    const val = process.env[key];
    if (val !== undefined) {
      const normalized = val.trim().toLowerCase();
      return normalized === "true" || normalized === "1";
    }
  }
  return defaultValue;
}

function resolveEnvFlag(...keys: string[]): boolean {
  return resolveEnvFlagWithDefault(false, ...keys);
}

const isPricingEnabled = resolveEnvFlagWithDefault(true, "FEATURE_FLAG_PRICING", "VITE_FEATURE_FLAG_PRICING");
const isEnterpriseEnabled = resolveEnvFlag("FEATURE_FLAG_ENTERPRISE", "VITE_FEATURE_FLAG_ENTERPRISE");
const isBenchmarksEnabled = resolveEnvFlag("FEATURE_FLAG_BENCHMARKS", "VITE_FEATURE_FLAG_BENCHMARKS");

const NODE_BUILTIN_SPECIFIERS = new Set([
  "path",
  "node:path",
  "url",
  "node:url",
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "child_process",
  "node:child_process",
  "os",
  "node:os",
  "crypto",
  "node:crypto",
  "http",
  "node:http",
  "module",
  "node:module",
  "worker_threads",
  "node:worker_threads",
  "tty",
  "node:tty",
  "zlib",
  "node:zlib",
  "readline",
  "node:readline",
  "readline/promises",
  "node:readline/promises",
  "assert",
  "node:assert",
  "vm",
  "node:vm",
  "net",
  "node:net",
  "events",
  "node:events",
]);

function createBrowserNodeBuiltinsShimPlugin() {
  const shimPath = path.resolve(__dirname, "./theme/util/node-shims.ts");
  return {
    name: "browser-node-builtins-shim",
    enforce: "pre" as const,
    resolveId(source: string, _importer: string | undefined, options?: { ssr?: boolean }) {
      if (options?.ssr) return null;
      if (NODE_BUILTIN_SPECIFIERS.has(source)) {
        return shimPath;
      }
      return null;
    },
  };
}

/**
 * Replaces `theme/data/metrics.ts` in client/SSR bundles with precomputed literals.
 *
 * `metrics.ts` derives its counts from ~1.2 MB of generated JSON (CLI, lint-rule and
 * MCP catalogs). Because the navbar and hero import `METRICS`, that JSON would otherwise
 * be inlined into the global theme chunk that every page downloads. Node-side scripts and
 * this config still import the real module, so it remains the single source of truth.
 */
function createInlineMetricsPlugin() {
  const metricsPath = path.resolve(__dirname, "./theme/data/metrics.ts");
  return {
    name: "modelscript-inline-metrics",
    enforce: "pre" as const,
    load(id: string) {
      if (id.split("?")[0] !== metricsPath) return null;
      return [
        `export const METRICS = ${JSON.stringify(METRICS)};`,
        `export const METRIC_TOKENS = ${JSON.stringify(METRIC_TOKENS)};`,
        `export const METRIC_TOKEN_RE = ${METRIC_TOKEN_RE.toString()};`,
        `export function expandMetricTokens(text) { return text.replace(METRIC_TOKEN_RE, (full, key) => METRIC_TOKENS[key] ?? full); }`,
      ].join("\n");
    },
  };
}

export default defineConfig({
  markdown: {
    languages: customGrammars as any[],
    languageAlias: {
      ...(customGrammars.some((g) => g["name"] === "sysml") ? {} : { sysml: "rust" }),
    },
    config(md) {
      md.use(katexMarkdownPlugin);
      modelscriptArtifactMarkdownPlugin(md);
      md.core.ruler.before("block", "expand_metrics", (state) => {
        state.src = expandMetricTokens(state.src);
        if (!isBenchmarksEnabled) {
          state.src = state.src.replace(
            /\n*(?:---\s*\n+)?##\s+(?:Verification,\s*Maturity\s*&\s*Benchmarks|Benchmarks)\s*\n+<LanguageBenchmarks\b[^>]*\/>\s*/g,
            "\n",
          );
        }
      });
      const defaultCodeInline = md.renderer.rules.code_inline;
      md.renderer.rules.code_inline = (tokens, idx, options, env, self) => {
        const token = tokens[idx]!;
        if (token.content.includes("{{") || token.content.includes("}}")) {
          token.attrSet("v-pre", "");
        }
        return defaultCodeInline
          ? defaultCodeInline(tokens, idx, options, env, self)
          : self.renderToken(tokens, idx, options);
      };
      const defaultFence = md.renderer.rules.fence;
      md.renderer.rules.fence = (tokens, idx, options, env, self) => {
        const token = tokens[idx]!;
        const info = token.info.trim();
        if (info === "mermaid") {
          const encoded = encodeURIComponent(token.content);
          return `<MermaidBlock code="${encoded}" />`;
        }
        return defaultFence ? defaultFence(tokens, idx, options, env, self) : self.renderToken(tokens, idx, options);
      };
    },
  },
  vite: {
    define: {
      __FEATURE_FLAG_HOME_WORKFLOW_PAIRS__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_HOME_WORKFLOW_PAIRS",
          "VITE_FEATURE_FLAG_HOME_WORKFLOW_PAIRS",
          "FEATURE_FLAG_HOME_SHOWCASE",
          "VITE_FEATURE_FLAG_HOME_SHOWCASE",
        ),
      ),
      __FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR",
          "VITE_FEATURE_FLAG_HOME_SEMANTIC_COORDINATOR",
          "FEATURE_FLAG_HOME_SHOWCASE",
          "VITE_FEATURE_FLAG_HOME_SHOWCASE",
        ),
      ),
      __FEATURE_FLAG_HOME_AI_AGENT__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_HOME_AI_AGENT",
          "VITE_FEATURE_FLAG_HOME_AI_AGENT",
          "FEATURE_FLAG_HOME_SHOWCASE",
          "VITE_FEATURE_FLAG_HOME_SHOWCASE",
        ),
      ),
      __FEATURE_FLAG_HOME_POLYGLOT_SANDBOX__: JSON.stringify(
        resolveEnvFlagWithDefault(
          true,
          "FEATURE_FLAG_HOME_POLYGLOT_SANDBOX",
          "VITE_FEATURE_FLAG_HOME_POLYGLOT_SANDBOX",
        ),
      ),
      __FEATURE_FLAG_HOME_TURBINE_SHOWCASE__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_HOME_TURBINE_SHOWCASE",
          "VITE_FEATURE_FLAG_HOME_TURBINE_SHOWCASE",
          "FEATURE_FLAG_HOME_SHOWCASE",
          "VITE_FEATURE_FLAG_HOME_SHOWCASE",
        ),
      ),
      __FEATURE_FLAG_HOME_THREAD__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_HOME_THREAD",
          "VITE_FEATURE_FLAG_HOME_THREAD",
          "FEATURE_FLAG_HOME_SHOWCASE",
          "VITE_FEATURE_FLAG_HOME_SHOWCASE",
        ),
      ),
      __FEATURE_FLAG_HOME_EDITOR_INSTALL__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_HOME_EDITOR_INSTALL",
          "VITE_FEATURE_FLAG_HOME_EDITOR_INSTALL",
          "FEATURE_FLAG_HOME_SHOWCASE",
          "VITE_FEATURE_FLAG_HOME_SHOWCASE",
        ),
      ),
      __FEATURE_FLAG_SANDBOX_RLVR_SLM__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_SANDBOX_RLVR_SLM",
          "VITE_FEATURE_FLAG_SANDBOX_RLVR_SLM",
          "FEATURE_FLAG_SANDBOX_AI",
          "VITE_FEATURE_FLAG_SANDBOX_AI",
        ),
      ),
      __FEATURE_FLAG_HPC_MODE__: JSON.stringify(resolveEnvFlag("FEATURE_FLAG_HPC_MODE", "VITE_FEATURE_FLAG_HPC_MODE")),
      __FEATURE_FLAG_SANDBOX_AGENT_CHAT__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_SANDBOX_AGENT_CHAT",
          "VITE_FEATURE_FLAG_SANDBOX_AGENT_CHAT",
          "FEATURE_FLAG_SANDBOX_AI",
          "VITE_FEATURE_FLAG_SANDBOX_AI",
        ),
      ),
      __FEATURE_FLAG_SANDBOX_AGENT_JSON__: JSON.stringify(
        resolveEnvFlag(
          "FEATURE_FLAG_SANDBOX_AGENT_JSON",
          "VITE_FEATURE_FLAG_SANDBOX_AGENT_JSON",
          "FEATURE_FLAG_SANDBOX_AI",
          "VITE_FEATURE_FLAG_SANDBOX_AI",
        ),
      ),
      __FEATURE_FLAG_CAD_VARIABLE_BINDINGS__: JSON.stringify(
        resolveEnvFlag("FEATURE_FLAG_CAD_VARIABLE_BINDINGS", "VITE_FEATURE_FLAG_CAD_VARIABLE_BINDINGS"),
      ),
      __FEATURE_FLAG_PRICING__: JSON.stringify(isPricingEnabled),
      __FEATURE_FLAG_ENTERPRISE__: JSON.stringify(isEnterpriseEnabled),
      __FEATURE_FLAG_BENCHMARKS__: JSON.stringify(isBenchmarksEnabled),
      __DOCS_EDITOR_BUILD_ID__: JSON.stringify(DOCS_EDITOR_BUILD_ID),
    },
    build: {
      target: ["es2020", "safari15"],
      reportCompressedSize: false,
      chunkSizeWarningLimit: 5000,
    },
    esbuild: {
      target: ["es2020", "safari15"],
    },
    plugins: [createInlineMetricsPlugin(), createBrowserNodeBuiltinsShimPlugin()],
    worker: {
      format: "es",
      plugins: () => [createBrowserNodeBuiltinsShimPlugin()],
    },
    resolve: {
      dedupe: ["three"],
      alias: [
        {
          find: "@modelscript/dsl/xml",
          replacement: path.resolve(__dirname, "./theme/util/xml-browser.ts"),
        },
        {
          find: "@vitepress-original/VPLocalSearchBox.vue",
          replacement: path.resolve(vitepressDir, "dist/client/theme-default/components/VPLocalSearchBox.vue"),
        },
        {
          find: /^.*\/VPLocalSearchBox\.vue$/,
          replacement: path.resolve(__dirname, "./theme/components/MsLocalSearchBox.vue"),
        },
        {
          find: /^.*\/VPSocialLink\.vue$/,
          replacement: path.resolve(__dirname, "./theme/components/MsSocialLink.vue"),
        },
      ],
    },
    optimizeDeps: {
      include: [
        "three",
        "three/examples/jsm/environments/RoomEnvironment.js",
        "three/examples/jsm/utils/BufferGeometryUtils.js",
        // Pre-bundle deps that are otherwise discovered lazily on certain pages;
        // late discovery triggers a mid-navigation re-optimize that blanks the page.
        "mermaid",
        "react",
        "react-dom/client",
        "@primer/react",
        "monaco-editor",
      ],
      esbuildOptions: {
        target: ["es2020", "safari15"],
      },
    },
    server: {
      proxy: {
        "/vscode": {
          target: "http://127.0.0.1:3001",
          changeOrigin: true,
          xfwd: true,
          ws: true,
        },
        "/vscode-static": {
          target: "http://127.0.0.1:3001",
          changeOrigin: true,
          xfwd: true,
        },
        "/static": {
          target: "http://127.0.0.1:3001",
          changeOrigin: true,
          xfwd: true,
        },
        "/api": {
          target: "http://127.0.0.1:3001",
          changeOrigin: true,
          xfwd: true,
          ws: true,
        },
      },
    },
  },
  title: "ModelScript",
  description: SITE_DESCRIPTION,
  srcExclude: [
    ...(isPricingEnabled ? [] : ["pricing.md"]),
    ...(isEnterpriseEnabled ? [] : ["enterprise.md"]),
    ...(isModelScriptLangVisible ? [] : ["languages/modelscript.md"]),
    ...(process.env.INCLUDE_DRAFTS !== "1"
      ? discoverPosts({ includeDrafts: true })
          .posts.filter((p) => p.draft)
          .map((p) => p.relativePath)
      : []),
  ],
  rewrites(page) {
    const match = /^blog\/posts\/(\d{4}-\d{2}-\d{2}-[^/]+)\/index(?:\.([a-z]{2}))?\.md$/.exec(page);
    if (match && match[1]) {
      return match[2] ? `blog/${match[2]}/${match[1]}.md` : `blog/${match[1]}.md`;
    }
    return page;
  },
  lastUpdated: Boolean(process.env["CI"] || process.env["DOCS_LAST_UPDATED"] === "1"),
  appearance: true,
  cleanUrls: true,
  sitemap: {
    hostname: "https://modelscript.org",
    transformItems: (items) => items.filter((item) => item.url !== "diagnostics" && item.url !== "diagnostics/"),
  },
  transformHtml(code, _id, ctx) {
    if (ctx.pageData.relativePath.startsWith("blog/ar/")) {
      return code.replace(/<html\s+lang="[^"]*"\s+dir="[^"]*"/, '<html lang="ar" dir="rtl" class="ms-rtl"');
    }
    return code;
  },
  transformPageData(pageData) {
    const params = pageData.params as { title?: string; description?: string } | undefined;
    if (params?.title) {
      pageData.title = params.title;
      pageData.frontmatter["title"] = params.title;
    }
    if (params?.description) {
      pageData.description = params.description;
      pageData.frontmatter["description"] = params.description;
    }
    if (typeof pageData.title === "string") {
      pageData.title = expandMetricTokens(pageData.title);
    }
    if (typeof pageData.description === "string") {
      pageData.description = expandMetricTokens(pageData.description);
    }
    if (typeof pageData.frontmatter["title"] === "string") {
      pageData.frontmatter["title"] = expandMetricTokens(pageData.frontmatter["title"]);
    }
    if (typeof pageData.frontmatter["description"] === "string") {
      pageData.frontmatter["description"] = expandMetricTokens(pageData.frontmatter["description"]);
    }
  },
  transformHead({ pageData, title, description }) {
    const rawPath = pageData.relativePath
      .replace(/(^|\/)index\.md$/, "$1")
      .replace(/\.md$/, "")
      .replace(/\/+$/, "");
    const cleanRoute = rawPath ? rawPath.replace(/^\/+/, "") : "";
    const fm = pageData.frontmatter ?? {};
    const isBlogPost = cleanRoute.startsWith("blog/") && typeof fm.slug === "string" && fm.slug.trim().length > 0;
    const isBlogIndex = cleanRoute === "blog";
    const blogSlug = isBlogPost ? String(fm.slug).trim() : "";
    const blogDateStr =
      fm.date instanceof Date
        ? fm.date.toISOString().slice(0, 10)
        : typeof fm.date === "string"
          ? fm.date.trim().slice(0, 10)
          : "";
    const blogUrlSlug = isBlogPost
      ? cleanRoute.replace(/^blog\//, "") || (blogDateStr ? `${blogDateStr}-${blogSlug}` : blogSlug)
      : "";

    const isDirIndex = /(^|\/)index\.md$/.test(pageData.relativePath);
    const url = cleanRoute
      ? `https://modelscript.org/${cleanRoute}${isDirIndex ? "/" : ""}`
      : "https://modelscript.org/";
    const desc = expandMetricTokens(
      (typeof fm.description === "string" && fm.description.trim()) || description || SITE_DESCRIPTION,
    );
    const rawSocial = fm.social && typeof fm.social === "object" ? (fm.social as Record<string, unknown>) : {};
    const twitterDesc = expandMetricTokens(
      (typeof rawSocial.twitter === "string" && rawSocial.twitter.trim()) ||
        (typeof fm.summaryShort === "string" && fm.summaryShort.trim()) ||
        desc,
    );

    const slug = cleanRoute ? cleanRoute.replace(/\//g, "-") : "index";
    const publicDir = path.resolve(__dirname, "../public");
    let ogImageUrl: string;
    if (isBlogPost || isBlogIndex) {
      const explicitOg = typeof fm.ogImage === "string" ? fm.ogImage.trim() : "";
      const ogPath = explicitOg || (isBlogPost ? `/og/blog/${blogUrlSlug}.png` : "/og/blog/index.png");
      ogImageUrl = /^https?:\/\//.test(ogPath) ? ogPath : `https://modelscript.org/${ogPath.replace(/^\/+/, "")}`;
    } else {
      const ogRelPath = fs.existsSync(path.join(publicDir, `og/${slug}.png`))
        ? `og/${slug}.png`
        : fs.existsSync(path.join(publicDir, `og/${slug}.svg`))
          ? `og/${slug}.svg`
          : "og/index.png";
      ogImageUrl = `https://modelscript.org/${ogRelPath}`;
    }

    const tags: ([string, Record<string, string>] | [string, Record<string, string>, string])[] = [
      ["link", { rel: "canonical", href: url }],
      ["meta", { property: "og:type", content: isBlogPost ? "article" : "website" }],
      ["meta", { property: "og:url", content: url }],
      ["meta", { property: "og:title", content: title }],
      ["meta", { property: "og:description", content: desc }],
      ["meta", { property: "og:image", content: ogImageUrl }],
      ["meta", { property: "og:image:width", content: "1200" }],
      ["meta", { property: "og:image:height", content: "630" }],
      ["meta", { property: "og:image:type", content: ogImageUrl.endsWith(".svg") ? "image/svg+xml" : "image/png" }],
      ["meta", { name: "twitter:title", content: title }],
      ["meta", { name: "twitter:description", content: twitterDesc }],
      ["meta", { name: "twitter:image", content: ogImageUrl }],
    ];

    if (cleanRoute === "") {
      const vq = encodeURIComponent(DOCS_EDITOR_BUILD_ID);
      tags.push(
        ["link", { rel: "modulepreload", href: `/assets/docs-editor/docs-editor-mount.js?v=${vq}` }],
        ["link", { rel: "preload", as: "style", href: `/assets/docs-editor/docs-editor-mount.css?v=${vq}` }],
        ["link", { rel: "modulepreload", href: `/lsp/server/dist/esm/browserServerMain.js?v=${vq}` }],
      );
    }

    if (typeof fm.ogAlt === "string" && fm.ogAlt.trim()) {
      tags.push(["meta", { property: "og:image:alt", content: fm.ogAlt.trim() }]);
      tags.push(["meta", { name: "twitter:image:alt", content: fm.ogAlt.trim() }]);
    }

    if (isBlogPost) {
      const dateStr =
        fm.date instanceof Date
          ? fm.date.toISOString().slice(0, 10)
          : typeof fm.date === "string"
            ? fm.date.trim().slice(0, 10)
            : "";
      const updatedStr =
        fm.updated instanceof Date
          ? fm.updated.toISOString().slice(0, 10)
          : typeof fm.updated === "string"
            ? fm.updated.trim().slice(0, 10)
            : dateStr;
      if (dateStr) {
        tags.push(["meta", { property: "article:published_time", content: `${dateStr}T12:00:00Z` }]);
      }
      if (updatedStr) {
        tags.push(["meta", { property: "article:modified_time", content: `${updatedStr}T12:00:00Z` }]);
      }
      if (Array.isArray(fm.tags)) {
        for (const t of fm.tags) {
          tags.push(["meta", { property: "article:tag", content: String(t) }]);
        }
      }
      tags.push([
        "script",
        { type: "application/ld+json" },
        JSON.stringify({
          "@context": "https://schema.org",
          "@type": "BlogPosting",
          headline: fm.title || title,
          description: desc,
          image: ogImageUrl,
          url,
          datePublished: dateStr ? `${dateStr}T12:00:00Z` : undefined,
          dateModified: updatedStr ? `${updatedStr}T12:00:00Z` : undefined,
          publisher: {
            "@type": "Organization",
            name: "ModelScript",
            url: "https://modelscript.org",
          },
        }),
      ]);
    }

    if (cleanRoute) {
      const parts = cleanRoute.split("/");
      const section = parts[0];
      const sectionLabels: Record<string, { name: string; link: string }> = {
        guide: { name: "Guide", link: "https://modelscript.org/guide/introduction" },
        network: { name: "ModelScript Network", link: "https://modelscript.org/network/overview" },
        architecture: { name: "Architecture", link: "https://modelscript.org/architecture/overview" },
        algorithms: { name: "Algorithms", link: "https://modelscript.org/algorithms/overview" },
        cli: { name: "CLI Reference", link: "https://modelscript.org/cli/overview" },
        languages: { name: "Languages", link: "https://modelscript.org/languages/overview" },
        industries: { name: "Industries", link: "https://modelscript.org/industries" },
        blog: { name: "Blog", link: "https://modelscript.org/blog/" },
        reference: { name: "Reference", link: "https://modelscript.org/reference/linter-rules" },
        pricing: { name: "Pricing", link: "https://modelscript.org/pricing" },
        trademark: { name: "Trademark Policy", link: "https://modelscript.org/trademark" },
        terms: { name: "Terms of Service", link: "https://modelscript.org/terms" },
        privacy: { name: "Privacy Policy", link: "https://modelscript.org/privacy" },
        cookies: { name: "Cookie Policy", link: "https://modelscript.org/cookies" },
        security: { name: "Security Policy", link: "https://modelscript.org/security" },
      };

      const items: { "@type": string; position: number; name: string; item: string }[] = [
        {
          "@type": "ListItem",
          position: 1,
          name: "Home",
          item: "https://modelscript.org/",
        },
      ];

      if (section && sectionLabels[section]) {
        items.push({
          "@type": "ListItem",
          position: 2,
          name: sectionLabels[section].name,
          item: sectionLabels[section].link,
        });
        if (parts.length > 1 && url !== sectionLabels[section].link) {
          items.push({
            "@type": "ListItem",
            position: 3,
            name: title || parts[parts.length - 1]!,
            item: url,
          });
        }
      } else {
        items.push({
          "@type": "ListItem",
          position: 2,
          name: title || cleanRoute,
          item: url,
        });
      }

      tags.push([
        "script",
        { type: "application/ld+json" },
        JSON.stringify({
          "@context": "https://schema.org",
          "@type": "BreadcrumbList",
          itemListElement: items,
        }),
      ]);
    }

    return tags;
  },
  head: [
    ["link", { rel: "icon", href: "/favicon.ico", sizes: "any" }],
    ["link", { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" }],
    ["link", { rel: "apple-touch-icon", href: "/ms-logo.png" }],
    [
      "link",
      {
        rel: "alternate",
        type: "application/rss+xml",
        title: "ModelScript Blog RSS",
        href: "https://modelscript.org/blog/rss.xml",
      },
    ],
    [
      "link",
      {
        rel: "alternate",
        type: "application/atom+xml",
        title: "ModelScript Blog Atom",
        href: "https://modelscript.org/blog/atom.xml",
      },
    ],
    ["meta", { name: "theme-color", content: "#0a0f1c" }],
    [
      "style",
      {},
      "html.dark,html.dark body{background-color:#0a0f1c;color-scheme:dark}html:not(.dark),html:not(.dark) body{background-color:#ffffff;color-scheme:light}",
    ],
    [
      "script",
      {},
      "(()=>{try{var p=location.pathname||'';var isArRoute=/(?:^|\\/)blog\\/ar(?:\\/|$|\\.html$)/.test(p);var s=localStorage.getItem('ms-locale');var l=isArRoute?'ar':((s==='en'||s==='ar')?s:((navigator.languages||[navigator.language]).some(function(x){return typeof x==='string'&&x.toLowerCase().indexOf('ar')===0})?'ar':'en'));var d=l==='ar'?'rtl':'ltr';var el=document.documentElement;el.lang=l;el.dir=d;el.classList.toggle('ms-rtl',d==='rtl')}catch(e){}})();",
    ],
    [
      "link",
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;600;700&display=swap",
      },
    ],
    [
      "meta",
      {
        name: "keywords",
        content:
          "Physical AI, RLVR, verifiable rewards, engineering datasets, cleanroom standard libraries, Modelica, simulation, compiler, DAE, GLR, WebAssembly, SysML v2, PSS/E, PSCAD, STEP, SPICE, Nelson-Oppen, zonotope, formal verification, air-gapped appliance, sovereign AI, ModelScript",
      },
    ],
    ["meta", { name: "author", content: "Mohamad Omar Nachawati" }],
    ["meta", { property: "og:site_name", content: "ModelScript" }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
    ["meta", { name: "robots", content: "index, follow" }],
    [
      "script",
      { type: "application/ld+json" },
      JSON.stringify({
        "@context": "https://schema.org",
        "@type": "SoftwareApplication",
        name: "ModelScript",
        softwareVersion: "0.1.0",
        applicationCategory: "DeveloperApplication",
        operatingSystem: "Any",
        offers: {
          "@type": "Offer",
          price: "0",
          priceCurrency: "USD",
        },
        description: `Open-core clean-room WebAssembly toolchain, DAE simulator, ${METRICS.theoryOracles}-oracle formal verifier, RLVR & certified dataset engine, and air-gapped sovereign enterprise appliance across ${METRICS.engineeringLanguages} engineering formats.`,
        url: "https://modelscript.org",
        license: "https://www.gnu.org/licenses/agpl-3.0.html",
        author: {
          "@type": "Person",
          name: "Mohamad Omar Nachawati",
        },
      }),
    ],
  ],
  themeConfig: {
    logo: {
      light: "/ms-logo.png",
      dark: "/ms-logo-on-dark.png",
      alt: "ModelScript",
    },
    search: {
      provider: "local",
    },
    editLink: {
      pattern: "https://github.com/modelscript/modelscript/edit/main/apps/docs/docs/:path",
      text: "Edit this page on GitHub",
    },
    lastUpdated: {
      text: "Last updated",
      formatOptions: { dateStyle: "medium" },
    },
    outline: { level: [2, 3], label: "On this page" },
    nav: createSiteNav({ isPricingEnabled }),
    sidebar: (() => {
      const docsSidebar: DefaultTheme.SidebarItem[] = [
        {
          text: "Getting Started",
          items: [
            { text: "Introduction", link: "/guide/introduction" },
            { text: "Installation", link: "/guide/installation" },
            { text: "Getting Started", link: "/guide/getting-started" },
            { text: "Cleanroom Standard Libraries", link: "/guide/cleanroom-standard-libraries" },
          ],
        },
        {
          text: "Physical AI, RLVR & Datasets",
          items: [
            { text: "RLVR, Datasets & Compact SLMs", link: "/guide/rlvr-and-slm" },
            { text: "AI Agents & MCP Workflows", link: "/guide/ai-agents" },
            { text: `${METRICS.theoryOracles}-Oracle Theory Coordinator`, link: "/architecture/theory-coordinator" },
            { text: "MCP Server & IDE Workbench", link: "/reference/mcp-and-ide" },
          ],
        },
        {
          text: "Enterprise, Air-Gap & HPC",
          items: [
            { text: "Air-Gapped Enterprise Appliance", link: "/guide/air-gapped-appliance" },
            { text: "InfoSec, Compliance & Procurement", link: "/guide/security-and-procurement" },
            { text: "Sharded Polyglot HPC Sweeps", link: "/guide/hpc-batch-sweeps" },
            { text: "CI/CD & GitHub Actions", link: "/guide/ci-cd" },
            { text: "Enterprise Administration", link: "/guide/administration" },
            ...(isPricingEnabled ? [{ text: "Pricing & Sovereign Pilots", link: "/pricing" }] : []),
          ],
        },
        {
          text: "Domain & Engineering Guides",
          items: [
            { text: "Digital EDA & Open PDKs", link: "/guide/digital-eda-and-pdks" },
            { text: "Unit Manufacturing Processes", link: "/guide/unit-manufacturing-processes" },
            { text: "Generative Factory Compiler", link: "/guide/generative-factory-compiler" },
            { text: "Bio & Chemical Engineering", link: "/guide/biochem-engineering" },
            { text: "Spatial Canvas, 3D & WebXR", link: "/guide/spatial-canvas-and-xr" },
            { text: "Coexistence & Migration Guides", link: "/guide/migration-and-interoperability" },
            { text: "ALM & API Integration", link: "/guide/alm-integration" },
            { text: "Embedding Artifacts", link: "/guide/embedding" },
            { text: "Programmatic SDKs & Examples", link: "/guide/sdk-and-examples" },
          ],
        },
        {
          text: "Toolchain Reference",
          items: [
            { text: "CLI Overview", link: "/cli/overview" },
            { text: "CLI Command Reference", link: "/cli/commands" },
            { text: "Optimal Power Flow CLI (OPF)", link: "/cli/opf" },
            { text: "Polyglot Languages Matrix", link: "/languages/overview" },
            { text: "Compiler Linter Rules", link: "/reference/linter-rules" },
            { text: "SysML v2 Lints & Formal", link: "/languages/sysml2-lints" },
            { text: "Radiology & Surgical CAS", link: "/reference/radiology-and-surgery" },
            { text: "Standards & Export Formats", link: "/reference/export-formats" },
          ],
        },
        {
          text: "ModelScript Commons & Network",
          items: [
            { text: "Commons & Network Overview", link: "/network/overview" },
            { text: "Package Registry", link: "/network/package-registry" },
            { text: "Federated Engineering Memory", link: "/network/engineering-memory" },
            { text: "Workflow Replacement Guide", link: "/network/workflow-replacement" },
            { text: "Cloud HPC Simulation", link: "/network/cloud-hpc" },
            { text: "Self-Hosting Guide", link: "/network/self-hosting" },
            { text: "ActivityPub Federation", link: "/network/federation" },
          ],
        },
        {
          text: "Company & Governance",
          items: [
            { text: "About ModelScript", link: "/about" },
            { text: "Contact", link: "/contact" },
            { text: "Trademark Policy", link: "/trademark" },
            { text: "Terms of Service", link: "/terms" },
            { text: "Privacy Policy", link: "/privacy" },
            { text: "Cookie Policy", link: "/cookies" },
            { text: "Security Policy", link: "/security" },
          ],
        },
      ];

      const modelscriptSidebar: DefaultTheme.SidebarItem[] = [
        {
          text: "ModelScript Network",
          items: [
            { text: "Overview & Architecture", link: "/network/overview" },
            { text: "Workflow Replacement Guide", link: "/network/workflow-replacement" },
            { text: "ActivityPub Federation", link: "/network/federation" },
            { text: "Federated Engineering Memory", link: "/network/engineering-memory" },
            { text: "Package Registry", link: "/network/package-registry" },
            { text: "Cloud HPC Simulation", link: "/network/cloud-hpc" },
            { text: "Self-Hosting Guide", link: "/network/self-hosting" },
          ],
        },
        {
          text: "Guides & Operations",
          items: [
            { text: "Enterprise Administration", link: "/guide/administration" },
            { text: "Air-Gapped Enterprise Appliance", link: "/guide/air-gapped-appliance" },
            { text: "InfoSec, Compliance & Procurement", link: "/guide/security-and-procurement" },
            ...(isPricingEnabled ? [{ text: "Pricing & Licensing", link: "/pricing" }] : []),
            { text: "Embedding Artifacts", link: "/guide/embedding" },
            { text: "CI/CD & GitHub Actions", link: "/guide/ci-cd" },
            { text: "Sharded Polyglot HPC Sweeps", link: "/guide/hpc-batch-sweeps" },
            { text: "Coexistence & Migration Guides", link: "/guide/migration-and-interoperability" },
            { text: "ALM & API Integration", link: "/guide/alm-integration" },
            { text: "Trademark Policy", link: "/trademark" },
          ],
        },
      ];

      const engineSidebar: DefaultTheme.SidebarItem[] = [
        {
          text: "Compiler Architecture",
          items: [
            { text: "Overview & Pipeline", link: "/architecture/overview" },
            { text: "Monorepo & Taxonomy", link: "/architecture/monorepo" },
            { text: "WASM GLR Parser", link: "/architecture/glr-parser" },
            { text: "Salsa Query Engine", link: "/architecture/salsa-queries" },
            { text: "Linear DAE Arena", link: "/architecture/dae-arena" },
            { text: "Triple Graph Grammars", link: "/architecture/tgg" },
            { text: "Nelson-Oppen Coordinator", link: "/architecture/theory-coordinator" },
            { text: "Simulation Solvers", link: "/architecture/simulation-solvers" },
            { text: "Native Acceleration (@modelscript/native)", link: "/architecture/native-acceleration" },
            { text: "SIL & Real-Time HIL", link: "/architecture/hil-wasm-runtime" },
            { text: "Reproducible Anchor Parity Benchmarks", link: "/architecture/parity-benchmarks" },
          ],
        },
        {
          text: "Algorithms Catalog",
          items: [
            { text: "Overview & Index", link: "/algorithms/overview" },
            { text: "Pantelides Index Reduction", link: "/algorithms/pantelides" },
            { text: "Tarjan BLT Partitioning", link: "/algorithms/blt" },
            { text: "Cellier-Elmqvist Tearing", link: "/algorithms/tearing" },
            { text: "Acausal Connector Balancing", link: "/algorithms/connector-balancing" },
            { text: "Automatic Differentiation", link: "/algorithms/autodiff" },
            { text: "Numerical ODE/DAE Solvers", link: "/algorithms/solvers-ode-dae" },
            { text: "Optimization Algorithms", link: "/algorithms/optimization" },
            { text: "Nelson-Oppen & SMT Solvers", link: "/algorithms/theory-coordinator" },
            { text: "CHC & IC3 Verification", link: "/algorithms/verification-chc" },
            { text: "Abstract Interpretation Domains", link: "/algorithms/abstract-interpretation" },
            { text: "Graph Rewriting & E-Graphs", link: "/algorithms/graph-rewriting" },
            { text: "Linear Memory Structures", link: "/algorithms/linear-memory-structures" },
            { text: "Scientific Computing & Surrogates", link: "/algorithms/surrogates-linear-algebra" },
            { text: "SDP, BVP & Geometric CSG", link: "/algorithms/sdp-bvp-cad" },
            { text: "Diagram Layout & Routing", link: "/algorithms/diagram-layout" },
          ],
        },
      ];

      return {
        "/guide/": docsSidebar,
        "/network/": modelscriptSidebar,
        "/cli/": docsSidebar,
        "/reference/": docsSidebar,
        ...(isPricingEnabled ? { "/pricing": docsSidebar } : {}),
        "/about": docsSidebar,
        "/contact": docsSidebar,
        "/trademark": docsSidebar,
        "/terms": docsSidebar,
        "/privacy": docsSidebar,
        "/cookies": docsSidebar,
        "/security": docsSidebar,
        "/architecture/": engineSidebar,
        "/algorithms/": engineSidebar,
        "/languages/": languagesSidebar(),
      };
    })(),
    socialLinks: SHARED_SOCIAL_LINKS,
  },
  buildEnd() {
    if (process.env.DOCS_SKIP_BUILD_END === "1") return;
    const docsPkgDir = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
    execFileSync("pnpm", ["run", "build:editor"], { cwd: docsPkgDir, stdio: "inherit" });
    execFileSync("pnpm", ["exec", "tsx", "scripts/stage-lsp-assets.ts", "--dist"], {
      cwd: docsPkgDir,
      stdio: "inherit",
    });
  },
});
