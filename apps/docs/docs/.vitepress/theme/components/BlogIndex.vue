<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, useData, withBase } from "vitepress";
import { computed, onMounted, onUnmounted, ref } from "vue";
import { resolveAuthor } from "../data/blog-authors";
import { data as allPosts } from "../data/blog-posts.data";
import { isEnterpriseEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import MsIcon from "./MsIcon.vue";

const { isDark } = useData();
const { locale, meta, isRtl, t } = useI18n();

function themedOgImage(ogImage: string): string {
  if (!isDark.value && /^\/og\/blog\/([^/]+)\.png$/.test(ogImage) && !ogImage.endsWith("-light.png") && !ogImage.endsWith("-dark.png")) {
    return ogImage.replace(/\.png$/, "-light.png");
  }
  return ogImage;
}

type HeroMode = "transient" | "blt" | "oracle";

const HERO_MODES: ReadonlyArray<{ id: HeroMode; label: string; summary: string }> = [
  { id: "transient", label: "Transient", summary: "ODE / DAE PARITY" },
  { id: "blt", label: "BLT", summary: "SPARSE TEARING" },
  { id: "oracle", label: "Oracle", summary: "ZONOTOPE SAFE" },
];

const selectedTag = ref<string | null>(null);
const manualMode = ref<HeroMode | null>(null);
const hoveredPost = ref<(typeof allPosts)[number] | null>(null);
const transientAmplitude = ref(1);
const transientPhase = ref(0);
const perturbCount = ref(0);
let rafId: number | null = null;

function inferHeroMode(tags: string[]): HeroMode {
  const normalized = tags.map((t) => t.toLowerCase());
  if (normalized.some((t) => ["power-systems", "psse", "openipsl", "simulation", "solver"].includes(t))) {
    return "transient";
  }
  if (normalized.some((t) => ["physical-ai", "rlvr", "verification", "smt", "formal", "launch"].includes(t))) {
    return "oracle";
  }
  if (normalized.some((t) => ["wasm", "blt", "algorithms", "compiler", "digital-engineering"].includes(t))) {
    return "blt";
  }
  if (normalized.some((t) => ["modelica"].includes(t))) {
    return "transient";
  }
  return "transient";
}

const activeMode = computed<HeroMode>(() => {
  if (manualMode.value) return manualMode.value;
  if (hoveredPost.value) return inferHeroMode(hoveredPost.value.tags);
  if (selectedTag.value) return inferHeroMode([selectedTag.value]);
  return "transient";
});

const activeModeMeta = computed(
  () => HERO_MODES.find((m) => m.id === activeMode.value) ?? HERO_MODES[0]!,
);

const interactivePostCount = computed(() => allPosts.filter((p) => p.hasInteractiveArtifact).length);

const activeBadgeLabel = computed(() => {
  if (hoveredPost.value?.tags.length) {
    return `#${hoveredPost.value.tags[0]!.toUpperCase()}`;
  }
  if (selectedTag.value) {
    return `#${selectedTag.value.toUpperCase()}`;
  }
  return activeModeMeta.value.summary;
});

const transientTrace = computed(() => {
  const amp = transientAmplitude.value;
  const phase = transientPhase.value;
  const primaryPts: string[] = [];
  const refPts: string[] = [];
  const markers: Array<{ x: number; y: number }> = [];

  for (let i = 0; i <= 32; i++) {
    const t = i / 32;
    const x = 18 + t * 304;
    const env = Math.exp(-2.1 * t);
    const yPrimary = 68 - Math.sin(t * Math.PI * 3.6 + phase) * 42 * amp * env;
    const yRef = 68 - Math.sin(t * Math.PI * 3.6 + phase + 0.08) * 40 * Math.min(amp, 1.15) * env;
    primaryPts.push(`${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${yPrimary.toFixed(1)}`);
    refPts.push(`${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${yRef.toFixed(1)}`);
    if (i > 0 && i < 32 && i % 6 === 0) {
      markers.push({ x, y: yPrimary });
    }
  }

  return {
    primaryPath: primaryPts.join(" "),
    refPath: refPts.join(" "),
    markers,
  };
});

const BLT_CELL = 12;
const BLT_ORIGIN_X = 24;
const BLT_ORIGIN_Y = 18;
const BLT_BLOCKS = [
  { start: 0, size: 2, color: "brand" },
  { start: 2, size: 3, color: "indigo" },
  { start: 5, size: 1, color: "emerald" },
  { start: 6, size: 2, color: "brand" },
] as const;

const BLT_LOWER_DOTS: ReadonlyArray<{ r: number; c: number }> = [
  { r: 2, c: 0 },
  { r: 3, c: 1 },
  { r: 4, c: 0 },
  { r: 5, c: 2 },
  { r: 5, c: 4 },
  { r: 6, c: 1 },
  { r: 6, c: 3 },
  { r: 7, c: 2 },
  { r: 7, c: 5 },
];

const ZONOTOPE_STEPS = [
  { x: 34, y: 82, rx: 14, ry: 15, skew: -3 },
  { x: 88, y: 66, rx: 17, ry: 18, skew: 2 },
  { x: 142, y: 52, rx: 20, ry: 21, skew: 4 },
  { x: 196, y: 58, rx: 21, ry: 22, skew: -2 },
  { x: 250, y: 74, rx: 19, ry: 19, skew: 3 },
  { x: 304, y: 64, rx: 18, ry: 17, skew: -1 },
].map((step) => {
  const pts = [
    `${(step.x - step.rx * 0.45 + step.skew).toFixed(1)},${(step.y - step.ry).toFixed(1)}`,
    `${(step.x + step.rx).toFixed(1)},${(step.y - step.ry * 0.35).toFixed(1)}`,
    `${(step.x + step.rx * 0.45 - step.skew).toFixed(1)},${(step.y + step.ry).toFixed(1)}`,
    `${(step.x - step.rx).toFixed(1)},${(step.y + step.ry * 0.35).toFixed(1)}`,
  ].join(" ");
  return { ...step, points: pts };
});

function stopTransientAnim(): void {
  if (rafId !== null && inBrowser) {
    window.cancelAnimationFrame(rafId);
  }
  rafId = null;
}

function perturbTransient(): void {
  perturbCount.value += 1;
  manualMode.value = "transient";

  const reducedMotion =
    inBrowser && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;

  if (!inBrowser || reducedMotion) {
    transientPhase.value = (perturbCount.value * 0.85) % (Math.PI * 2);
    transientAmplitude.value = 1;
    return;
  }

  stopTransientAnim();
  const startTime = performance.now();
  const startPhase = transientPhase.value;
  const targetPhaseDelta = 1.45;
  const durationMs = 1350;

  const tick = (now: number): void => {
    const progress = Math.min(1, (now - startTime) / durationMs);
    const easeOut = 1 - Math.pow(1 - progress, 3);
    transientPhase.value = startPhase + targetPhaseDelta * easeOut;
    transientAmplitude.value = 1 + 0.32 * Math.sin(progress * Math.PI) * (1 - progress * 0.65);

    if (progress < 1) {
      rafId = window.requestAnimationFrame(tick);
    } else {
      transientAmplitude.value = 1;
      rafId = null;
    }
  };

  rafId = window.requestAnimationFrame(tick);
}

function selectHeroMode(mode: HeroMode): void {
  manualMode.value = mode;
}

const allTags = computed(() => {
  const counts = new Map<string, number>();
  for (const post of allPosts) {
    for (const tag of post.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag, count }));
});

const filteredPosts = computed(() => {
  const list = selectedTag.value ? allPosts.filter((p) => p.tags.includes(selectedTag.value!)) : allPosts;
  return [...list].sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
});

function setSelectedTag(tag: string | null): void {
  const next = tag && selectedTag.value === tag ? null : tag;
  selectedTag.value = next;
  manualMode.value = null;
  if (!inBrowser) return;
  const url = new URL(window.location.href);
  if (next) {
    url.searchParams.set("tag", next);
  } else {
    url.searchParams.delete("tag");
  }
  window.history.replaceState(window.history.state, "", url.toString());
}

onMounted(() => {
  if (!inBrowser) return;
  const param = new URLSearchParams(window.location.search).get("tag")?.trim();
  if (param && allTags.value.some((item) => item.tag === param)) {
    selectedTag.value = param;
  }
});

onUnmounted(() => {
  stopTransientAnim();
});

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "MS";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

function formatDate(isoDate: string): string {
  if (!isoDate) return "";
  const d = new Date(`${isoDate}T12:00:00Z`);
  return d.toLocaleDateString(meta.value.dateLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}
</script>

<template>
  <div class="ms-blog-home">
    <header class="ms-blog-hero">
      <div class="ms-blog-hero-copy">
        <h1 class="ms-blog-headline">{{ t("blog.headline") }}</h1>
        <p class="ms-blog-lead">
          {{ t("blog.lead") }}
        </p>
        <div class="ms-blog-utility-row">
          <a :href="withBase('/blog/rss.xml')" class="ms-utility-link" target="_blank" rel="noopener noreferrer">
            {{ t("blog.rssFeed") }}
          </a>
          <a :href="withBase('/blog/atom.xml')" class="ms-utility-link" target="_blank" rel="noopener noreferrer">
            {{ t("blog.atomFeed") }}
          </a>
          <a
            :href="withBase(isEnterpriseEnabled ? '/enterprise' : '/guide/air-gapped-appliance')"
            class="ms-utility-link accent"
          >
            {{ t("blog.enterpriseAppliance") }}
            <MsIcon name="arrowRight" :size="13" :stroke="2" />
          </a>
        </div>
      </div>

      <div class="ms-blog-hero-visual">
        <div class="ms-hero-workbench" :data-mode="activeMode">
          <div class="ms-hero-workbench-bar">
            <div class="ms-hero-dots" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <div class="ms-hero-mode-tabs" role="tablist" aria-label="Workbench view">
              <button
                v-for="mode in HERO_MODES"
                :key="mode.id"
                type="button"
                role="tab"
                class="ms-hero-mode-tab"
                :class="{ active: activeMode === mode.id }"
                :aria-selected="activeMode === mode.id"
                @click="selectHeroMode(mode.id)"
              >
                {{ mode.label }}
              </button>
            </div>
          </div>

          <div class="ms-hero-workbench-stage">
            <!-- Transient Oscilloscope -->
            <div v-if="activeMode === 'transient'" class="ms-hero-pane">
              <div class="ms-hero-pane-head">
                <span class="ms-hero-pane-label">TRANSIENT PARITY · DAE</span>
                <button
                  type="button"
                  class="ms-hero-perturb-btn"
                  title="Inject step perturbation"
                  @click="perturbTransient"
                >
                  Perturb
                </button>
              </div>
              <svg viewBox="0 0 340 132" class="ms-hero-pane-svg" aria-hidden="true">
                <defs>
                  <linearGradient id="ms-blog-wave" x1="0%" y1="0%" x2="100%" y2="0%">
                    <stop offset="0%" stop-color="#38bdf8" />
                    <stop offset="55%" stop-color="#818cf8" />
                    <stop offset="100%" stop-color="#34d399" />
                  </linearGradient>
                </defs>
                <line x1="18" y1="68" x2="322" y2="68" class="wb-axis" />
                <line x1="18" y1="34" x2="322" y2="34" class="wb-grid" />
                <line x1="18" y1="102" x2="322" y2="102" class="wb-grid" />
                <line x1="94" y1="14" x2="94" y2="118" class="wb-grid" />
                <line x1="170" y1="14" x2="170" y2="118" class="wb-grid" />
                <line x1="246" y1="14" x2="246" y2="118" class="wb-grid" />
                <path
                  :d="transientTrace.refPath"
                  fill="none"
                  stroke="#34d399"
                  stroke-opacity="0.72"
                  stroke-width="1.5"
                  stroke-dasharray="4 3"
                />
                <path
                  :d="transientTrace.primaryPath"
                  fill="none"
                  stroke="url(#ms-blog-wave)"
                  stroke-width="2.4"
                  stroke-linecap="round"
                />
                <circle
                  v-for="(pt, idx) in transientTrace.markers"
                  :key="idx"
                  :cx="pt.x"
                  :cy="pt.y"
                  r="3"
                  class="wb-marker"
                />
              </svg>
            </div>

            <!-- BLT Incidence Matrix -->
            <div v-else-if="activeMode === 'blt'" class="ms-hero-pane">
              <div class="ms-hero-pane-head">
                <span class="ms-hero-pane-label">BLT CAUSALIZATION · 8×8</span>
                <span class="ms-hero-pane-meta">4 SCC BLOCKS</span>
              </div>
              <svg viewBox="0 0 340 132" class="ms-hero-pane-svg" aria-hidden="true">
                <rect
                  :x="BLT_ORIGIN_X - 6"
                  :y="BLT_ORIGIN_Y - 6"
                  :width="8 * BLT_CELL + 12"
                  :height="8 * BLT_CELL + 12"
                  rx="7"
                  class="wb-box"
                />
                <template v-for="i in 7" :key="`grid-${i}`">
                  <line
                    :x1="BLT_ORIGIN_X + i * BLT_CELL"
                    :y1="BLT_ORIGIN_Y"
                    :x2="BLT_ORIGIN_X + i * BLT_CELL"
                    :y2="BLT_ORIGIN_Y + 8 * BLT_CELL"
                    class="wb-grid-solid"
                  />
                  <line
                    :x1="BLT_ORIGIN_X"
                    :y1="BLT_ORIGIN_Y + i * BLT_CELL"
                    :x2="BLT_ORIGIN_X + 8 * BLT_CELL"
                    :y2="BLT_ORIGIN_Y + i * BLT_CELL"
                    class="wb-grid-solid"
                  />
                </template>
                <g v-for="(blk, bIdx) in BLT_BLOCKS" :key="bIdx">
                  <rect
                    :x="BLT_ORIGIN_X + blk.start * BLT_CELL + 1"
                    :y="BLT_ORIGIN_Y + blk.start * BLT_CELL + 1"
                    :width="blk.size * BLT_CELL - 2"
                    :height="blk.size * BLT_CELL - 2"
                    rx="2.5"
                    class="wb-blt-block"
                    :class="blk.color"
                  />
                  <template v-for="r in blk.size" :key="`r-${r}`">
                    <rect
                      v-for="c in blk.size"
                      :key="`c-${c}`"
                      :x="BLT_ORIGIN_X + (blk.start + c - 1) * BLT_CELL + 3"
                      :y="BLT_ORIGIN_Y + (blk.start + r - 1) * BLT_CELL + 3"
                      :width="BLT_CELL - 6"
                      :height="BLT_CELL - 6"
                      rx="1.5"
                      class="wb-blt-cell"
                      :class="[blk.color, { diag: r === c }]"
                    />
                  </template>
                </g>
                <circle
                  v-for="(dot, dIdx) in BLT_LOWER_DOTS"
                  :key="`dot-${dIdx}`"
                  :cx="BLT_ORIGIN_X + dot.c * BLT_CELL + BLT_CELL / 2"
                  :cy="BLT_ORIGIN_Y + dot.r * BLT_CELL + BLT_CELL / 2"
                  r="2.2"
                  class="wb-blt-dot"
                />
                <text :x="BLT_ORIGIN_X + 7 * BLT_CELL" :y="BLT_ORIGIN_Y + 20" text-anchor="middle" class="wb-zero">
                  0
                </text>

                <g transform="translate(148, 22)">
                  <rect x="0" y="0" width="174" height="24" rx="6" class="wb-stat-row" />
                  <text x="10" y="15.5" class="wb-stat-key">STRONG COMPONENTS</text>
                  <text x="164" y="15.5" text-anchor="end" class="wb-stat-val">4</text>

                  <rect x="0" y="32" width="174" height="24" rx="6" class="wb-stat-row" />
                  <text x="10" y="47.5" class="wb-stat-key">TEARING VARIABLES</text>
                  <text x="164" y="47.5" text-anchor="end" class="wb-stat-val">1</text>

                  <rect x="0" y="64" width="174" height="24" rx="6" class="wb-stat-row" />
                  <text x="10" y="79.5" class="wb-stat-key">UPPER TRIANGLE</text>
                  <text x="164" y="79.5" text-anchor="end" class="wb-stat-val">ZERO</text>
                </g>
              </svg>
            </div>

            <!-- Zonotope / Formal Oracle -->
            <div v-else class="ms-hero-pane">
              <div class="ms-hero-pane-head">
                <span class="ms-hero-pane-label">ZONOTOPE REACHABILITY</span>
                <span class="ms-hero-pane-meta safe">SAFE · SAT</span>
              </div>
              <svg viewBox="0 0 340 132" class="ms-hero-pane-svg" aria-hidden="true">
                <path d="M 34 42 L 88 26 L 142 12 L 196 18 L 250 36 L 304 28" fill="none" class="wb-envelope" />
                <path d="M 34 116 L 88 106 L 142 92 L 196 98 L 250 112 L 304 100" fill="none" class="wb-envelope" />
                <polygon
                  v-for="(step, idx) in ZONOTOPE_STEPS"
                  :key="idx"
                  :points="step.points"
                  class="wb-zonotope"
                  :class="idx % 2 === 0 ? 'emerald' : 'indigo'"
                />
                <path
                  d="M 34 82 L 88 66 L 142 52 L 196 58 L 250 74 L 304 64"
                  fill="none"
                  stroke="#34d399"
                  stroke-width="2"
                  stroke-linecap="round"
                />
                <circle
                  v-for="(step, idx) in ZONOTOPE_STEPS"
                  :key="`zpt-${idx}`"
                  :cx="step.x"
                  :cy="step.y"
                  r="3"
                  class="wb-marker"
                />
              </svg>
            </div>
          </div>

          <div class="ms-hero-workbench-footer">
            <span class="ms-hero-status-pill">
              <span class="ms-hero-status-dot" aria-hidden="true" />
              {{ activeBadgeLabel }}
            </span>
            <span class="ms-hero-telemetry-text">
              {{ interactivePostCount }} runnable posts · {{ METRICS.engineeringLanguages }} formats
            </span>
          </div>
        </div>
      </div>
    </header>

    <!-- Tag Filter Bar (hidden when catalog has a single post) -->
    <div
      v-if="allPosts.length >= 2 && allTags.length > 0"
      class="ms-tag-bar"
      role="tablist"
      aria-label="Filter posts by tag"
    >
      <button type="button" class="ms-tag-pill" :class="{ active: selectedTag === null }" @click="setSelectedTag(null)">
        All ({{ allPosts.length }})
      </button>
      <button
        v-for="item in allTags"
        :key="item.tag"
        type="button"
        class="ms-tag-pill"
        :class="{ active: selectedTag === item.tag }"
        @click="setSelectedTag(item.tag)"
      >
        #{{ item.tag }} <span class="ms-tag-count">{{ item.count }}</span>
      </button>
    </div>

    <!-- Reverse-Chronological Feed -->
    <section v-if="filteredPosts.length > 0" class="ms-post-grid" aria-label="Blog posts">
      <a
        v-for="post in filteredPosts"
        :key="post.urlSlug"
        :href="withBase(post.translations?.[locale]?.url ?? post.url)"
        class="ms-post-card"
        @mouseenter="hoveredPost = post"
        @mouseleave="hoveredPost = null"
        @focusin="hoveredPost = post"
        @focusout="hoveredPost = null"
      >
        <div class="ms-post-card-media">
          <img :src="withBase(themedOgImage(post.ogImage))" :alt="post.title" loading="lazy" />
        </div>
        <div class="ms-post-meta">
          <span v-if="post.featured" class="ms-featured-badge">{{ t("blog.featured") }}</span>
          <time :datetime="post.date">{{ formatDate(post.date) }}</time>
          <span aria-hidden="true">·</span>
          <span>{{ post.readingTimeMinutes }} {{ t("blog.minRead") }}</span>
          <span v-if="post.hasInteractiveArtifact" class="ms-interactive-badge">
            <MsIcon name="play" :size="10" :stroke="2.2" />
            {{ t("blog.interactive") }}
          </span>
        </div>
        <h2 class="ms-post-card-title">{{ post.translations?.[locale]?.title ?? post.title }}</h2>
        <p class="ms-post-card-desc">{{ post.translations?.[locale]?.description ?? post.description }}</p>
        <div class="ms-post-footer-row">
          <div class="ms-author-chip">
            <img
              v-if="resolveAuthor(post.author).avatar"
              :src="withBase(resolveAuthor(post.author).avatar!)"
              :alt="(locale === 'ar' && resolveAuthor(post.author).nameAr) || resolveAuthor(post.author).name"
              class="ms-author-avatar ms-author-avatar--img"
            />
            <span v-else class="ms-author-avatar" aria-hidden="true">
              {{ initialsFor(resolveAuthor(post.author).name) }}
            </span>
            <span class="ms-author-name">{{ (locale === "ar" && resolveAuthor(post.author).nameAr) || resolveAuthor(post.author).name }}</span>
          </div>
          <div class="ms-card-tags" :class="{ 'ms-card-tags--rtl': isRtl }">
            <span v-for="tag in post.tags.slice(0, 3)" :key="tag" class="ms-mini-tag">#{{ tag }}</span>
          </div>
        </div>
      </a>
    </section>

    <p v-if="filteredPosts.length === 0" class="ms-empty">{{ t("blog.noPostsForTag") }}</p>

    <!-- Platform Quick-Launch Strip -->
    <section class="ms-blog-explore" aria-label="Explore ModelScript">
      <div class="ms-explore-header">
        <span class="ms-explore-eyebrow">EXPLORE MODELSCRIPT</span>
        <h2 class="ms-explore-heading">From Browser Sandbox to Air-Gapped Enclave</h2>
      </div>
      <div class="ms-explore-grid">
        <a href="https://modelscript.net/studio" target="_blank" rel="noopener noreferrer" class="ms-explore-card">
          <div class="ms-explore-icon">
            <MsIcon name="play" :size="18" :stroke="1.9" />
          </div>
          <h3>ModelScript Studio</h3>
          <p>Compile, diagram, and simulate Modelica, SysML v2, SPICE, and CAD right in your browser.</p>
          <span class="ms-explore-link">Launch Studio ↗</span>
        </a>

        <a :href="withBase('/languages/overview')" class="ms-explore-card">
          <div class="ms-explore-icon">
            <MsIcon name="layers" :size="18" :stroke="1.9" />
          </div>
          <h3>{{ METRICS.languages }} Engineering Languages</h3>
          <p>
            Explore the unified grammar, {{ METRICS.lintRules }} static lint rules, and cross-domain digital thread.
          </p>
          <span class="ms-explore-link">Browse Language Matrix →</span>
        </a>

        <a
          :href="withBase(isEnterpriseEnabled ? '/enterprise' : '/guide/air-gapped-appliance')"
          class="ms-explore-card highlight"
        >
          <div class="ms-explore-icon">
            <MsIcon name="shield" :size="18" :stroke="1.9" />
          </div>
          <h3>Air-Gapped Enterprise Appliance</h3>
          <p>
            Zero-egress CI/CD gates, offline Ed25519 licensing, signed compliance dossiers, and 100k-case HPC sweeps.
          </p>
          <span class="ms-explore-link">{{
            isEnterpriseEnabled ? "Start a 30-Day Pilot →" : "Read Appliance Guide →"
          }}</span>
        </a>
      </div>
    </section>
  </div>
</template>

<style scoped>
.ms-blog-home {
  max-width: 1080px;
  margin: 0 auto;
  padding: 48px 24px 88px;
}

.ms-blog-hero {
  position: relative;
  display: block;
  margin-bottom: 36px;
}

.ms-blog-hero-copy {
  position: relative;
  z-index: 1;
  max-width: 720px;
  min-width: 0;
}

.ms-blog-hero-visual {
  position: absolute;
  top: -12px;
  right: 0;
  direction: ltr;
  width: 420px;
  z-index: 0;
  opacity: 0.18;
  pointer-events: none;
  user-select: none;
  mask-image: radial-gradient(ellipse 85% 85% at 62% 50%, #000 30%, transparent 90%);
  -webkit-mask-image: radial-gradient(ellipse 85% 85% at 62% 50%, #000 30%, transparent 90%);
}

.ms-hero-workbench {
  border-radius: 16px;
  border: 1px solid var(--vp-c-divider);
  background:
    radial-gradient(circle at 82% 18%, color-mix(in srgb, var(--vp-c-brand-1) 14%, transparent), transparent 55%),
    radial-gradient(circle at 18% 85%, color-mix(in srgb, #818cf8 12%, transparent), transparent 52%),
    color-mix(in srgb, var(--vp-c-bg-soft) 88%, var(--vp-c-bg));
  overflow: hidden;
  box-shadow: 0 12px 32px rgba(2, 6, 23, 0.14);
}

.ms-hero-workbench-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: color-mix(in srgb, var(--vp-c-bg) 55%, transparent);
}

.ms-hero-dots {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.ms-hero-dots span {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--vp-c-text-3);
  opacity: 0.42;
}

.ms-hero-mode-tabs {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.ms-hero-mode-tab {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 600;
  padding: 3px 9px;
  border-radius: 999px;
  border: none;
  background: transparent;
  color: var(--vp-c-text-3);
  cursor: pointer;
  transition:
    background 0.15s ease,
    color 0.15s ease;
}

.ms-hero-mode-tab:hover {
  color: var(--vp-c-text-1);
}

.ms-hero-mode-tab.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.ms-hero-workbench-stage {
  padding: 10px 12px 6px;
}

.ms-hero-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 4px;
}

.ms-hero-pane-label {
  font-family: var(--vp-font-family-mono);
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--vp-c-text-3);
}

.ms-hero-pane-meta {
  font-family: var(--vp-font-family-mono);
  font-size: 9.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1);
}

.ms-hero-pane-meta.safe {
  color: #10b981;
}

.ms-hero-perturb-btn {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 40%, var(--vp-c-divider));
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  cursor: pointer;
  transition:
    transform 0.12s ease,
    border-color 0.15s ease;
}

.ms-hero-perturb-btn:hover {
  border-color: var(--vp-c-brand-1);
}

.ms-hero-perturb-btn:active {
  transform: scale(0.96);
}

.ms-hero-pane-svg {
  display: block;
  width: 100%;
  height: auto;
}

.wb-axis {
  stroke: var(--vp-c-divider);
  stroke-width: 1.1;
}

.wb-grid {
  stroke: var(--vp-c-divider);
  stroke-opacity: 0.55;
  stroke-width: 0.9;
  stroke-dasharray: 3 3;
}

.wb-grid-solid {
  stroke: var(--vp-c-divider);
  stroke-opacity: 0.45;
  stroke-width: 0.8;
}

.wb-box {
  fill: color-mix(in srgb, var(--vp-c-bg) 72%, transparent);
  stroke: var(--vp-c-divider);
  stroke-width: 1;
}

.wb-marker {
  fill: var(--vp-c-bg);
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.6;
}

.wb-blt-block.brand {
  fill: color-mix(in srgb, var(--vp-c-brand-1) 14%, transparent);
  stroke: color-mix(in srgb, var(--vp-c-brand-1) 65%, transparent);
  stroke-width: 1.2;
}

.wb-blt-block.indigo {
  fill: color-mix(in srgb, #818cf8 14%, transparent);
  stroke: color-mix(in srgb, #818cf8 65%, transparent);
  stroke-width: 1.2;
}

.wb-blt-block.emerald {
  fill: color-mix(in srgb, #10b981 14%, transparent);
  stroke: color-mix(in srgb, #10b981 65%, transparent);
  stroke-width: 1.2;
}

.wb-blt-cell.brand {
  fill: var(--vp-c-brand-1);
  fill-opacity: 0.48;
}

.wb-blt-cell.indigo {
  fill: #818cf8;
  fill-opacity: 0.48;
}

.wb-blt-cell.emerald {
  fill: #10b981;
  fill-opacity: 0.55;
}

.wb-blt-cell.diag {
  fill-opacity: 0.92;
}

.wb-blt-dot {
  fill: var(--vp-c-text-2);
  fill-opacity: 0.6;
}

.wb-zero {
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 700;
  fill: var(--vp-c-text-3);
  opacity: 0.65;
}

.wb-stat-row {
  fill: color-mix(in srgb, var(--vp-c-bg) 76%, transparent);
  stroke: var(--vp-c-divider);
  stroke-width: 0.9;
}

.wb-stat-key {
  font-family: var(--vp-font-family-mono);
  font-size: 8px;
  font-weight: 700;
  letter-spacing: 0.06em;
  fill: var(--vp-c-text-3);
}

.wb-stat-val {
  font-family: var(--vp-font-family-mono);
  font-size: 9px;
  font-weight: 700;
  fill: var(--vp-c-text-1);
}

.wb-envelope {
  stroke: #10b981;
  stroke-opacity: 0.42;
  stroke-width: 1.2;
  stroke-dasharray: 4 3;
}

.wb-zonotope.emerald {
  fill: color-mix(in srgb, #10b981 16%, transparent);
  stroke: color-mix(in srgb, #10b981 68%, transparent);
  stroke-width: 1.2;
}

.wb-zonotope.indigo {
  fill: color-mix(in srgb, #818cf8 16%, transparent);
  stroke: color-mix(in srgb, #818cf8 68%, transparent);
  stroke-width: 1.2;
}

.ms-hero-workbench-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
  border-top: 1px solid var(--vp-c-divider);
  background: color-mix(in srgb, var(--vp-c-bg) 60%, transparent);
}

.ms-hero-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  padding: 3px 8px;
  border-radius: 6px;
  background: color-mix(in srgb, #10b981 15%, transparent);
  border: 1px solid color-mix(in srgb, #10b981 36%, transparent);
  color: #10b981;
  white-space: nowrap;
  flex-shrink: 0;
}

.ms-hero-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #10b981;
}

.ms-hero-telemetry-text {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

@media (prefers-reduced-motion: reduce) {
  .ms-hero-mode-tab,
  .ms-hero-perturb-btn {
    transition: none;
  }
}

@media (max-width: 860px) {
  .ms-blog-hero-visual {
    width: 280px;
    opacity: 0.12;
  }
}

.ms-blog-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: var(--vp-c-brand-1);
  margin: 0 0 12px;
}

.ms-blog-headline {
  font-size: clamp(2rem, 4.2vw, 3.05rem);
  line-height: 1.12;
  font-weight: 800;
  letter-spacing: -0.025em;
  margin: 0 0 16px;
  color: var(--vp-c-text-1);
}

.ms-blog-lead {
  font-size: 1.08rem;
  line-height: 1.65;
  color: var(--vp-c-text-2);
  margin: 0 0 20px;
}

.ms-blog-utility-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.ms-utility-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 600;
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--vp-c-divider) 85%, transparent);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 45%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition:
    border-color 0.15s ease,
    color 0.15s ease,
    background 0.15s ease;
}

.ms-utility-link:hover {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.ms-utility-link.accent {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 35%, transparent);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.ms-tag-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 28px;
}

.ms-tag-pill {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--vp-c-divider) 85%, transparent);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 45%, transparent);
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.ms-tag-pill:hover,
.ms-tag-pill.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.ms-tag-count {
  opacity: 0.7;
  margin-left: 2px;
}

.ms-post-card-media img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.ms-featured-badge {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.ms-interactive-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, #10b981 14%, transparent);
  color: #10b981;
  border: 1px solid color-mix(in srgb, #10b981 28%, transparent);
}

.ms-post-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 22px;
  margin-bottom: 36px;
}

.ms-post-card {
  display: flex;
  flex-direction: column;
  padding: 18px;
  border-radius: 14px;
  border: 1px solid color-mix(in srgb, var(--vp-c-divider) 85%, transparent);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 52%, transparent);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.06),
    0 10px 28px -18px rgba(2, 6, 23, 0.35);
  text-decoration: none;
  color: inherit;
  transition:
    border-color 0.2s ease,
    background 0.2s ease,
    box-shadow 0.2s ease;
}

.ms-post-card:hover {
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 66%, transparent);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.09),
    0 12px 32px -16px color-mix(in srgb, var(--vp-c-brand-1) 28%, transparent);
}

.ms-post-card-media {
  border-radius: 10px;
  overflow: hidden;
  border: 1px solid var(--vp-c-divider);
  aspect-ratio: 1200 / 630;
  background: var(--vp-c-bg-alt);
  margin-bottom: 14px;
}

.ms-post-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12.5px;
  font-family: var(--vp-font-family-mono);
  color: var(--vp-c-text-3);
}

.ms-post-card-title {
  font-size: 1.18rem;
  line-height: 1.35;
  font-weight: 700;
  margin: 10px 0 8px;
  color: var(--vp-c-text-1);
}

.ms-post-card-desc {
  font-size: 0.92rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
  margin: 0 0 16px;
  flex: 1;
}

.ms-post-footer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: nowrap;
  min-width: 0;
  margin-top: auto;
}

.ms-author-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.ms-author-avatar {
  width: 24px;
  height: 24px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 700;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 30%, transparent);
}

.ms-author-avatar--img {
  object-fit: cover;
  display: block;
}

.ms-author-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}

.ms-read-cta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 600;
  color: var(--vp-c-brand-1);
}

.ms-card-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  flex: 1 1 auto;
  min-width: 0;
  justify-content: flex-start;
  overflow: hidden;
  white-space: nowrap;
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 24px), transparent 100%);
  mask-image: linear-gradient(to right, #000 calc(100% - 24px), transparent 100%);
}

.ms-card-tags.ms-card-tags--rtl,
:global(.ms-rtl) .ms-card-tags,
:global([dir="rtl"]) .ms-card-tags {
  -webkit-mask-image: linear-gradient(to left, #000 calc(100% - 24px), transparent 100%);
  mask-image: linear-gradient(to left, #000 calc(100% - 24px), transparent 100%);
}

.ms-mini-tag {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-brand-1);
  flex-shrink: 0;
  direction: ltr;
  unicode-bidi: isolate;
}

.ms-empty {
  color: var(--vp-c-text-2);
  padding: 24px 0;
}

/* Explore Platform Strip */
.ms-blog-explore {
  margin-top: 24px;
  padding-top: 36px;
  border-top: 1px solid var(--vp-c-divider);
}

.ms-explore-header {
  margin-bottom: 20px;
}

.ms-explore-eyebrow {
  display: block;
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.12em;
  color: var(--vp-c-brand-1);
  margin-bottom: 6px;
}

.ms-explore-heading {
  font-size: 1.35rem;
  font-weight: 800;
  letter-spacing: -0.02em;
  margin: 0;
  color: var(--vp-c-text-1);
}

.ms-explore-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.ms-explore-card {
  display: flex;
  flex-direction: column;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  text-decoration: none;
  color: inherit;
  transition:
    border-color 0.2s ease,
    transform 0.2s ease;
}

.ms-explore-card:hover {
  border-color: var(--vp-c-brand-1);
  transform: translateY(-2px);
}

.ms-explore-card.highlight {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 36%, var(--vp-c-divider));
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg-soft)),
    var(--vp-c-bg-soft)
  );
}

.ms-explore-icon {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  margin-bottom: 12px;
}

.ms-explore-card h3 {
  font-size: 1rem;
  font-weight: 700;
  margin: 0 0 6px;
  color: var(--vp-c-text-1);
}

.ms-explore-card p {
  font-size: 0.88rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
  margin: 0 0 14px;
  flex: 1;
}

.ms-explore-link {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-brand-1);
}

@media (max-width: 860px) {
  .ms-post-grid {
    grid-template-columns: 1fr;
  }

  .ms-explore-grid {
    grid-template-columns: 1fr;
  }
}
</style>
