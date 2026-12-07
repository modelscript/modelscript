<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, useData, withBase } from "vitepress";
import { computed, nextTick, ref, watch } from "vue";
import { TIER_LABELS, type LanguageMaturityTier } from "../data/languages";
import { getLang3dThumbUrls } from "../data/lang-thumbs";
import LanguageFileIcon from "./LanguageFileIcon.vue";
import MsIcon from "./MsIcon.vue";

export interface LanguagePickerItem {
  slug: string;
  name: string;
  ext: string;
  tier: string;
  group?: string;
  role?: string;
  workbenchViews?: {
    diagram?: boolean;
    simulation?: boolean;
    threeD?: boolean;
    inspector?: boolean;
    defaultView?: string;
  };
}

interface CodePreviewEntry {
  filename: string;
  lines: string[];
}

type PreviewKind = "3d" | "diagram" | "plot" | "code";

interface TilePreview {
  kind: PreviewKind;
  badge: string;
  imageUrl: string | null;
}

const props = defineProps<{
  open: boolean;
  languages: LanguagePickerItem[];
  activeSlug: string;
  groupTitles: Record<string, string>;
  featuredOrder: Map<string, number>;
}>();

const emit = defineEmits<{
  (e: "select", slug: string): void;
  (e: "close"): void;
}>();

const { isDark } = useData();

const DOMAIN_ORDER: readonly string[] = [
  "core",
  "geometry",
  "electronics",
  "power",
  "aerospace",
  "automotive",
  "robotics",
  "rail",
  "marine",
  "oil-gas",
  "nuclear",
  "process",
  "buildings",
  "life-sciences",
  "integration",
];

const DOMAIN_PILL_LABELS: Record<string, string> = {
  all: "All",
  featured: "Featured",
  core: "Core",
  geometry: "3D CAD",
  electronics: "Electronics",
  power: "Power",
  aerospace: "Aerospace",
  automotive: "Automotive",
  robotics: "Robotics",
  rail: "Rail",
  marine: "Marine",
  "oil-gas": "Oil & Gas",
  nuclear: "Nuclear",
  process: "Process",
  buildings: "Buildings",
  "life-sciences": "Life Sciences",
  integration: "Exchange",
};

// Module-scoped cache so code-previews.json is fetched at most once across modal opens
let codePreviewsPromise: Promise<Record<string, CodePreviewEntry>> | null = null;
const cachedCodePreviews = ref<Record<string, CodePreviewEntry>>({});

function ensureCodePreviewsLoaded(): void {
  if (!inBrowser) return;
  if (Object.keys(cachedCodePreviews.value).length > 0) return;
  if (!codePreviewsPromise) {
    const url = withBase("/data/examples/code-previews.json");
    codePreviewsPromise = fetch(url)
      .then((res) => (res.ok ? (res.json() as Promise<Record<string, CodePreviewEntry>>) : {}))
      .catch(() => ({}));
  }
  void codePreviewsPromise.then((data) => {
    if (data && Object.keys(data).length > 0) {
      cachedCodePreviews.value = data;
    }
  });
}

const searchQuery = ref("");
const selectedDomain = ref<string>("all");
const highlightedIndex = ref(0);
const searchInputRef = ref<HTMLInputElement | null>(null);
const modalBodyRef = ref<HTMLElement | null>(null);
const failedImageKeys = ref<Set<string>>(new Set());

function isFeaturedTier(lang: LanguagePickerItem): boolean {
  return lang.tier === "alpha" || lang.tier === "beta";
}

function formatTierLabel(tier: string): string {
  return TIER_LABELS[tier as LanguageMaturityTier] ?? tier;
}

const domainPills = computed(() => {
  const counts = new Map<string, number>();
  let featuredCount = 0;
  for (const lang of props.languages) {
    if (isFeaturedTier(lang)) featuredCount++;
    const g = lang.group || "core";
    counts.set(g, (counts.get(g) ?? 0) + 1);
  }
  const pills: Array<{ id: string; label: string; count: number }> = [
    { id: "all", label: "All", count: props.languages.length },
  ];
  if (featuredCount > 0) {
    pills.push({ id: "featured", label: "Featured", count: featuredCount });
  }
  for (const groupId of DOMAIN_ORDER) {
    const c = counts.get(groupId);
    if (c && c > 0) {
      pills.push({
        id: groupId,
        label: DOMAIN_PILL_LABELS[groupId] ?? props.groupTitles[groupId] ?? groupId,
        count: c,
      });
    }
  }
  for (const [groupId, c] of counts.entries()) {
    if (!DOMAIN_ORDER.includes(groupId) && c > 0) {
      pills.push({
        id: groupId,
        label: DOMAIN_PILL_LABELS[groupId] ?? props.groupTitles[groupId] ?? groupId,
        count: c,
      });
    }
  }
  return pills;
});

function sortFeaturedFirst(items: LanguagePickerItem[]): LanguagePickerItem[] {
  return [...items].sort((a, b) => {
    const aFeat = isFeaturedTier(a);
    const bFeat = isFeaturedTier(b);
    if (aFeat !== bFeat) return aFeat ? -1 : 1;
    if (aFeat && bFeat) {
      const aOrder = props.featuredOrder.get(a.slug) ?? Number.MAX_SAFE_INTEGER;
      const bOrder = props.featuredOrder.get(b.slug) ?? Number.MAX_SAFE_INTEGER;
      if (aOrder !== bOrder) return aOrder - bOrder;
    }
    return a.name.localeCompare(b.name);
  });
}

function filterByQuery(langs: LanguagePickerItem[], query: string): LanguagePickerItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return langs;
  const rank = (l: LanguagePickerItem): number => {
    const name = l.name.toLowerCase();
    const slug = l.slug.toLowerCase();
    const ext = l.ext.toLowerCase();
    if (name === q || slug === q) return 0;
    if (name.startsWith(q) || slug.startsWith(q)) return 1;
    if (name.includes(q) || slug.includes(q) || ext.includes(q)) return 2;
    if ((l.role ?? "").toLowerCase().includes(q)) return 3;
    return 99;
  };
  return langs
    .map((l) => ({ lang: l, r: rank(l) }))
    .filter((x) => x.r < 99)
    .sort((a, b) => a.r - b.r || a.lang.name.localeCompare(b.lang.name))
    .map((x) => x.lang);
}

const domainScopedLanguages = computed<LanguagePickerItem[]>(() => {
  if (selectedDomain.value === "all") return props.languages;
  if (selectedDomain.value === "featured") {
    return sortFeaturedFirst(props.languages.filter(isFeaturedTier));
  }
  return sortFeaturedFirst(props.languages.filter((l) => (l.group || "core") === selectedDomain.value));
});

const filteredLanguages = computed<LanguagePickerItem[]>(() =>
  filterByQuery(domainScopedLanguages.value, searchQuery.value),
);

const groupedSections = computed<Array<{ group: string; title: string; items: LanguagePickerItem[] }>>(() => {
  const q = searchQuery.value.trim();
  const list = filteredLanguages.value;
  if (q || selectedDomain.value !== "all") {
    if (list.length === 0) return [];
    const title =
      selectedDomain.value === "all"
        ? `Matches (${list.length})`
        : `${props.groupTitles[selectedDomain.value] ?? DOMAIN_PILL_LABELS[selectedDomain.value] ?? selectedDomain.value}`;
    return [{ group: selectedDomain.value, title, items: list }];
  }

  const featuredItems = sortFeaturedFirst(list.filter(isFeaturedTier));
  const byGroup = new Map<string, LanguagePickerItem[]>();
  for (const lang of list) {
    if (isFeaturedTier(lang)) continue;
    const g = lang.group || "core";
    const arr = byGroup.get(g) ?? [];
    arr.push(lang);
    byGroup.set(g, arr);
  }

  const groups: Array<{ group: string; title: string; items: LanguagePickerItem[] }> = [];
  if (featuredItems.length > 0) {
    groups.push({
      group: "featured",
      title: props.groupTitles.featured ?? "Featured",
      items: featuredItems,
    });
  }
  for (const groupId of DOMAIN_ORDER) {
    const items = byGroup.get(groupId);
    if (items && items.length > 0) {
      groups.push({
        group: groupId,
        title: props.groupTitles[groupId] ?? groupId,
        items,
      });
    }
  }
  for (const [groupId, items] of byGroup.entries()) {
    if (!DOMAIN_ORDER.includes(groupId) && items.length > 0) {
      groups.push({
        group: groupId,
        title: props.groupTitles[groupId] ?? groupId,
        items,
      });
    }
  }
  return groups;
});

const flatLanguages = computed<LanguagePickerItem[]>(() => groupedSections.value.flatMap((g) => g.items));

const flatIndexBySlug = computed(() => {
  const map = new Map<string, number>();
  flatLanguages.value.forEach((l, idx) => map.set(l.slug, idx));
  return map;
});

function getTilePreview(lang: LanguagePickerItem): TilePreview {
  const wv = lang.workbenchViews;
  const theme = isDark.value ? "dark" : "light";
  const svgUrl = withBase(`/data/examples/${encodeURIComponent(lang.slug)}.${theme}.svg`);

  let kind: PreviewKind = "code";
  let badge = "Code";
  let imageUrl: string | null = null;

  if (wv?.threeD) {
    kind = "3d";
    badge = "3D";
    const thumbUrls = getLang3dThumbUrls(lang.slug);
    imageUrl = thumbUrls ? withBase(isDark.value ? thumbUrls.dark : thumbUrls.light) : svgUrl;
  } else if (wv?.diagram) {
    kind = "diagram";
    badge = "Diagram";
    imageUrl = svgUrl;
  } else if (wv?.simulation) {
    kind = "plot";
    badge = "Plot";
    imageUrl = svgUrl;
  }

  if (imageUrl && failedImageKeys.value.has(`${lang.slug}:${imageUrl}`)) {
    return { kind: "code", badge: "Code", imageUrl: null };
  }
  return { kind, badge, imageUrl };
}

function onImageError(slug: string, imageUrl: string): void {
  const key = `${slug}:${imageUrl}`;
  if (failedImageKeys.value.has(key)) return;
  const next = new Set(failedImageKeys.value);
  next.add(key);
  failedImageKeys.value = next;
}

function getCodePreview(lang: LanguagePickerItem): CodePreviewEntry {
  const entry = cachedCodePreviews.value[lang.slug];
  if (entry && entry.lines.length > 0) {
    return entry;
  }
  return {
    filename: `${lang.slug}${lang.ext.split(",")[0]?.trim() || ""}`,
    lines: [`<span style="--shiki-light:#6a737d;--shiki-dark:#8b949e">// ${lang.name}</span>`],
  };
}

function selectDomain(domainId: string): void {
  selectedDomain.value = domainId;
  highlightedIndex.value = 0;
  if (modalBodyRef.value) modalBodyRef.value.scrollTop = 0;
}

function scrollHighlightedIntoView(): void {
  void nextTick(() => {
    modalBodyRef.value
      ?.querySelector<HTMLElement>(".sb-primer-option.is-highlighted")
      ?.scrollIntoView({ block: "nearest" });
  });
}

function onModalKeydown(ev: KeyboardEvent): void {
  if (ev.key === "Escape") {
    ev.preventDefault();
    emit("close");
    return;
  }
  const list = flatLanguages.value;
  if (list.length === 0) return;

  const isInput = ev.target === searchInputRef.value;
  if (ev.key === "ArrowDown") {
    ev.preventDefault();
    highlightedIndex.value = (highlightedIndex.value + (isInput ? 1 : 3)) % list.length;
    scrollHighlightedIntoView();
  } else if (ev.key === "ArrowUp") {
    ev.preventDefault();
    highlightedIndex.value = (highlightedIndex.value - (isInput ? 1 : 3) + list.length) % list.length;
    scrollHighlightedIntoView();
  } else if (ev.key === "ArrowRight" && !isInput) {
    ev.preventDefault();
    highlightedIndex.value = (highlightedIndex.value + 1) % list.length;
    scrollHighlightedIntoView();
  } else if (ev.key === "ArrowLeft" && !isInput) {
    ev.preventDefault();
    highlightedIndex.value = (highlightedIndex.value - 1 + list.length) % list.length;
    scrollHighlightedIntoView();
  } else if (ev.key === "Enter" && isInput) {
    ev.preventDefault();
    const pick = list[Math.max(0, Math.min(highlightedIndex.value, list.length - 1))];
    if (pick) emit("select", pick.slug);
  }
}

watch(searchQuery, () => {
  highlightedIndex.value = 0;
});

watch(
  () => props.open,
  async (isOpen) => {
    if (isOpen) {
      ensureCodePreviewsLoaded();
      const idx = flatLanguages.value.findIndex((l) => l.slug === props.activeSlug);
      highlightedIndex.value = idx >= 0 ? idx : 0;
      await nextTick();
      searchInputRef.value?.focus();
    } else {
      searchQuery.value = "";
      selectedDomain.value = "all";
    }
  },
);
</script>

<template>
  <div
    v-if="open"
    class="sb-modal-backdrop sb-lang-modal-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="Select language"
    data-testid="language-picker-modal"
    @mousedown.self="emit('close')"
    @keydown="onModalKeydown"
  >
    <div class="sb-lang-modal">
      <div class="sb-lang-modal-head">
        <div class="sb-lang-modal-title-wrap">
          <h3 class="sb-lang-modal-title">Select Engineering Language</h3>
          <span class="sb-lang-modal-count">
            {{ filteredLanguages.length }} / {{ languages.length }} formats
          </span>
        </div>
        <button
          type="button"
          class="sb-lang-modal-close"
          aria-label="Close language picker"
          @click="emit('close')"
        >
          ×
        </button>
      </div>

      <div class="sb-lang-modal-controls">
        <div class="sb-lang-search-wrap">
          <MsIcon name="search" :size="15" class="sb-primer-search-icon" />
          <input
            ref="searchInputRef"
            v-model="searchQuery"
            type="search"
            class="sb-primer-search sb-lang-modal-search"
            :placeholder="`Search ${languages.length} formats by name, extension (.mo, .step, .cir), or domain…`"
            aria-label="Filter languages"
          />
        </div>

        <div class="sb-lang-pills" role="tablist" aria-label="Filter languages by domain">
          <button
            v-for="pill in domainPills"
            :key="pill.id"
            type="button"
            role="tab"
            class="sb-lang-pill"
            :class="{ 'is-active': selectedDomain === pill.id }"
            :aria-selected="selectedDomain === pill.id"
            @click="selectDomain(pill.id)"
          >
            <span>{{ pill.label }}</span>
            <span class="sb-lang-pill-count">{{ pill.count }}</span>
          </button>
        </div>
      </div>

      <div ref="modalBodyRef" class="sb-lang-modal-body" role="listbox" aria-label="Engineering languages">
        <div v-if="groupedSections.length === 0" class="sb-primer-empty">
          No matching language found for “{{ searchQuery }}”.
        </div>

        <div v-for="grp in groupedSections" :key="grp.group" class="sb-lang-group">
          <div class="sb-lang-group-head">
            <span class="sb-lang-group-title">{{ grp.title }}</span>
            <span class="sb-lang-group-count">{{ grp.items.length }}</span>
          </div>

          <div class="sb-lang-grid">
            <button
              v-for="lang in grp.items"
              :key="lang.slug"
              type="button"
              role="option"
              class="sb-primer-option sb-lang-tile"
              :data-lang="lang.slug"
              :class="{
                'is-selected': lang.slug === activeSlug,
                'is-highlighted': highlightedIndex === flatIndexBySlug.get(lang.slug),
              }"
              :aria-selected="lang.slug === activeSlug"
              :title="`${lang.name} (${lang.ext})${lang.role ? ' — ' + lang.role : ''}`"
              @click="emit('select', lang.slug)"
            >
              <div class="sb-lang-tile-preview" :class="`is-${getTilePreview(lang).kind}`">
                <img
                  v-if="getTilePreview(lang).imageUrl"
                  :src="getTilePreview(lang).imageUrl!"
                  :alt="`${lang.name} preview`"
                  loading="lazy"
                  decoding="async"
                  class="sb-lang-tile-img"
                  :class="{ 'is-3d': getTilePreview(lang).kind === '3d' }"
                  @error="onImageError(lang.slug, getTilePreview(lang).imageUrl!)"
                />
                <div v-else class="sb-lang-code-preview" aria-hidden="true">
                  <div class="sb-lang-code-head">
                    <span class="sb-lang-code-dots"><i /><i /><i /></span>
                    <span class="sb-lang-code-file">{{ getCodePreview(lang).filename }}</span>
                  </div>
                  <pre class="sb-lang-code-pre"><code><span
                    v-for="(line, li) in getCodePreview(lang).lines"
                    :key="li"
                    class="sb-lang-code-line"
                    v-html="line || ' '"
                  /></code></pre>
                </div>

                <span v-if="lang.slug === activeSlug" class="sb-lang-tile-check" aria-hidden="true">
                  <MsIcon name="check" :size="12" />
                </span>
                <span class="sb-lang-tile-kind" :class="`is-${getTilePreview(lang).kind}`">
                  {{ getTilePreview(lang).badge }}
                </span>
              </div>

              <div class="sb-lang-tile-foot">
                <div class="sb-lang-tile-title-row">
                  <LanguageFileIcon
                    :lang="lang.slug"
                    :ext="lang.ext"
                    :size="18"
                    class="sb-primer-opt-ext-icon"
                  />
                  <span class="sb-primer-opt-name sb-lang-tile-name">{{ lang.name }}</span>
                  <span
                    v-if="lang.tier"
                    class="sb-primer-opt-tier"
                    :class="`sb-primer-opt-tier--${lang.tier}`"
                  >
                    {{ formatTierLabel(lang.tier) }}
                  </span>
                </div>
                <div class="sb-lang-tile-role">{{ lang.role || lang.ext }}</div>
              </div>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sb-lang-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.54);
  backdrop-filter: blur(4px);
}

.sb-lang-modal {
  width: min(980px, 100%);
  max-height: min(86vh, 780px);
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.36);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.sb-lang-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--vp-c-divider);
}

.sb-lang-modal-title-wrap {
  display: flex;
  align-items: center;
  gap: 10px;
}

.sb-lang-modal-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  line-height: 1.3;
  color: var(--vp-c-text-1);
}

.sb-lang-modal-count {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-size: 11px;
  font-weight: 600;
}

.sb-lang-modal-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 7px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  transition: background-color 0.12s ease, color 0.12s ease;
}

.sb-lang-modal-close:hover {
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.sb-lang-modal-controls {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 18px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}

.sb-lang-search-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.sb-primer-search-icon {
  position: absolute;
  left: 11px;
  color: var(--vp-c-text-3);
  pointer-events: none;
}

.sb-lang-modal-search {
  width: 100%;
  height: 36px;
  box-sizing: border-box;
  padding: 0 12px 0 34px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 13px;
  outline: none;
}

.sb-lang-modal-search:focus {
  outline: none;
  border-color: var(--ms-focus-border, var(--vp-c-brand-1));
  box-shadow: var(--ms-focus-ring, 0 0 0 2px rgba(59, 130, 246, 0.25));
}

.sb-lang-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.sb-lang-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: border-color 0.12s ease, background-color 0.12s ease, color 0.12s ease;
}

.sb-lang-pill:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}

.sb-lang-pill.is-active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.sb-lang-pill-count {
  font-size: 10px;
  font-weight: 700;
  opacity: 0.72;
}

.sb-lang-modal-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 14px 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.sb-primer-empty {
  padding: 40px 16px;
  text-align: center;
  font-size: 13px;
  color: var(--vp-c-text-2);
}

.sb-lang-group {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.sb-lang-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 4px;
  border-bottom: 1px solid color-mix(in srgb, var(--vp-c-divider) 65%, transparent);
}

.sb-lang-group-title {
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--vp-c-text-2);
}

.sb-lang-group-count {
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-text-3);
}

.sb-lang-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
}

.sb-lang-tile {
  display: flex;
  flex-direction: column;
  padding: 0;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  text-align: left;
  cursor: pointer;
  overflow: hidden;
  transition: border-color 0.14s ease, background-color 0.14s ease, transform 0.12s ease, box-shadow 0.14s ease;
}

.sb-lang-tile:hover,
.sb-lang-tile.is-highlighted {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 6px 18px rgba(15, 23, 42, 0.09);
  transform: translateY(-1px);
}

.sb-lang-tile.is-selected {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 0 0 1px var(--vp-c-brand-1);
}

.sb-lang-tile-preview {
  position: relative;
  width: 100%;
  aspect-ratio: 16 / 10;
  background: #f8fafc;
  border-bottom: 1px solid var(--vp-c-divider);
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
}

.sb-lang-tile-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  display: block;
}

.sb-lang-tile-img.is-3d {
  object-fit: cover;
}

.sb-lang-tile-check {
  position: absolute;
  top: 7px;
  left: 7px;
  width: 20px;
  height: 20px;
  border-radius: 999px;
  background: var(--vp-c-brand-1);
  color: #ffffff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.25);
}

.sb-lang-tile-kind {
  position: absolute;
  top: 7px;
  right: 7px;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  backdrop-filter: blur(6px);
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(255, 255, 255, 0.88);
  color: #334155;
}

.sb-lang-tile-kind.is-3d {
  background: rgba(14, 165, 233, 0.14);
  border-color: rgba(14, 165, 233, 0.35);
  color: #0369a1;
}

.sb-lang-tile-kind.is-diagram {
  background: rgba(16, 185, 129, 0.14);
  border-color: rgba(16, 185, 129, 0.35);
  color: #047857;
}

.sb-lang-tile-kind.is-plot {
  background: rgba(245, 158, 11, 0.15);
  border-color: rgba(245, 158, 11, 0.36);
  color: #b45309;
}

.sb-lang-code-preview {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  background: #ffffff;
  color: #24292e;
}

.sb-lang-code-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-bottom: 1px solid #e2e8f0;
  background: #f1f5f9;
}

.sb-lang-code-dots {
  display: inline-flex;
  gap: 3px;
}

.sb-lang-code-dots i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #cbd5e1;
  display: block;
}

.sb-lang-code-file {
  font-family: var(--vp-font-family-mono);
  font-size: 9.5px;
  color: #64748b;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.sb-lang-code-pre {
  margin: 0;
  padding: 6px 8px;
  flex: 1 1 auto;
  overflow: hidden;
  font-family: var(--vp-font-family-mono);
  font-size: 9.5px;
  line-height: 1.42;
  white-space: pre;
}

.sb-lang-code-line {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sb-lang-code-line :deep(span[style*="--shiki-light"]) {
  color: var(--shiki-light, inherit);
}

.sb-lang-tile-foot {
  padding: 9px 10px 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.sb-lang-tile-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.sb-primer-opt-ext-icon {
  flex-shrink: 0;
}

.sb-lang-tile-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 auto;
  min-width: 0;
}

.sb-primer-opt-tier {
  flex-shrink: 0;
  font-size: 9.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid transparent;
}

.sb-primer-opt-tier--beta {
  color: #16a34a;
  background: rgba(22, 163, 74, 0.12);
  border-color: rgba(22, 163, 74, 0.3);
}

.sb-primer-opt-tier--alpha {
  color: #0284c7;
  background: rgba(2, 132, 199, 0.12);
  border-color: rgba(2, 132, 199, 0.3);
}

.sb-primer-opt-tier--pre-alpha {
  color: #64748b;
  background: rgba(100, 116, 139, 0.12);
  border-color: rgba(100, 116, 139, 0.25);
}

.sb-lang-tile-role {
  font-size: 11px;
  color: var(--vp-c-text-2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 768px) {
  .sb-lang-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 520px) {
  .sb-lang-modal-backdrop {
    padding: 10px;
  }
  .sb-lang-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>

<style>
html.dark .sb-lang-modal {
  background: #161b22;
  border-color: #30363d;
  color: #f0f6fc;
}
html.dark .sb-lang-modal-head,
html.dark .sb-lang-modal-controls {
  border-color: #30363d;
}
html.dark .sb-lang-modal-controls {
  background: #0d1117;
}
html.dark .sb-lang-modal-count,
html.dark .sb-lang-modal-search,
html.dark .sb-lang-pill {
  background: #161b22;
  border-color: #30363d;
  color: #cbd5e1;
}
html.dark .sb-lang-pill.is-active {
  border-color: #58a6ff;
  background: rgba(56, 139, 253, 0.18);
  color: #79c0ff;
}
html.dark .sb-lang-tile {
  background: #0d1117;
  border-color: #30363d;
  color: #f0f6fc;
}
html.dark .sb-lang-tile:hover,
html.dark .sb-lang-tile.is-highlighted {
  border-color: #58a6ff;
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.45);
}
html.dark .sb-lang-tile.is-selected {
  border-color: #58a6ff;
  box-shadow: 0 0 0 1px #58a6ff;
}
html.dark .sb-lang-tile-preview {
  background: #0f172a;
  border-bottom-color: #30363d;
}
html.dark .sb-lang-tile-kind {
  background: rgba(15, 23, 42, 0.85);
  border-color: rgba(148, 163, 184, 0.25);
  color: #cbd5e1;
}
html.dark .sb-lang-tile-kind.is-3d {
  background: rgba(14, 165, 233, 0.2);
  border-color: rgba(56, 189, 248, 0.4);
  color: #7dd3fc;
}
html.dark .sb-lang-tile-kind.is-diagram {
  background: rgba(16, 185, 129, 0.2);
  border-color: rgba(52, 211, 153, 0.4);
  color: #6ee7b7;
}
html.dark .sb-lang-tile-kind.is-plot {
  background: rgba(245, 158, 11, 0.2);
  border-color: rgba(251, 191, 36, 0.4);
  color: #fcd34d;
}
html.dark .sb-lang-code-preview {
  background: #0d1117;
  color: #e1e4e8;
}
html.dark .sb-lang-code-head {
  background: #161b22;
  border-bottom-color: #30363d;
}
html.dark .sb-lang-code-dots i {
  background: #484f58;
}
html.dark .sb-lang-code-file {
  color: #8b949e;
}
html.dark .sb-lang-code-line span[style*="--shiki-dark"] {
  color: var(--shiki-dark, inherit) !important;
}
</style>
