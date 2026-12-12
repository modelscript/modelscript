<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import OriginalVPLocalSearchBox from "@vitepress-original/VPLocalSearchBox.vue";
import { useRouter, withBase } from "vitepress";
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";

const { isRtl, t } = useI18n();

interface PopularPageItem {
  title: string;
  description: string;
  link: string;
  badge: string;
}

const RECENT_STORAGE_KEY = "ms:docs-recent-searches";
const MAX_RECENT_SEARCHES = 5;

const QUICK_CHIPS = ["FMU", "SysML v2", "CLI", "BLT", "LSP", "SPICE", "WebGPU", "Air-gapped"] as const;

const POPULAR_PAGES = computed<readonly PopularPageItem[]>(() =>
  isRtl.value
    ? [
        { title: "مقدمة", description: "نظرة عامة على مودل سكريبت والخيط الرقمي متعدد الصيغ", link: "/guide/introduction", badge: "دليل" },
        { title: "دليل البداية", description: "ثبّت وابنِ وحاكِ أول نموذج لك", link: "/guide/getting-started", badge: "دليل" },
        { title: "اللغات المدعومة", description: `تصفح جميع الصيغ الهندسية (${METRICS.languages}) ومستويات النضج`, link: "/languages/overview", badge: "صيغ" },
        { title: "Modelica", description: "تسطيح أصيل وفرز BLT ومحاكاة MSL", link: "/languages/modelica", badge: "صيغة" },
        { title: "SysML v2", description: "معمارية النظم والمتطلبات والتحقق الرسمي", link: "/languages/sysml2", badge: "صيغة" },
        { title: "مرجع CLI", description: "سطّح وحاكِ ودقّق وصدّر FMU ومسح الحالات", link: "/cli/commands", badge: "CLI" },
        { title: "نظرة عامة على المعمارية", description: "محلل GLR واستعلامات Salsa وساحة DAE الخطية", link: "/architecture/overview", badge: "معمارية" },
        { title: "المنظومة المعزولة", description: "دليل النشر الذاتي والمؤسسي دون اتصال", link: "/guide/air-gapped-appliance", badge: "نشر" },
      ]
    : [
        { title: "Introduction", description: "Overview of ModelScript & the polyglot digital thread", link: "/guide/introduction", badge: "Guide" },
        { title: "Getting Started", description: "Install, build, and simulate your first model", link: "/guide/getting-started", badge: "Guide" },
        { title: "Supported Languages", description: `Browse all ${METRICS.languages} engineering formats & maturity tiers`, link: "/languages/overview", badge: "Formats" },
        { title: "Modelica", description: "Arena-native flattener, BLT sorting & MSL simulation", link: "/languages/modelica", badge: "Format" },
        { title: "SysML v2", description: "MBSE architecture, requirements & formal verification", link: "/languages/sysml2", badge: "Format" },
        { title: "CLI Reference", description: "Flatten, simulate, lint, export FMU & batch sweeps", link: "/cli/commands", badge: "CLI" },
        { title: "Architecture Overview", description: "GLR parser, Salsa queries & linear-memory DAE arena", link: "/architecture/overview", badge: "Arch" },
        { title: "Air-Gapped Appliance", description: "Self-hosted, federated & corporate deployment guide", link: "/guide/air-gapped-appliance", badge: "Deploy" },
      ],
);

const emit = defineEmits<{
  (e: "close"): void;
}>();

const router = useRouter();
const emptyHost = ref<HTMLElement | null>(null);
const isQueryEmpty = ref(true);
const selectedIndex = ref(-1);
const recentSearches = ref<string[]>([]);

let shellEl: HTMLElement | null = null;
let inputEl: HTMLInputElement | null = null;
let hostEl: HTMLDivElement | null = null;
let domObserver: MutationObserver | null = null;
let rafId: number | null = null;

function readRecentSearches(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .slice(0, MAX_RECENT_SEARCHES);
  } catch {
    return [];
  }
}

function saveRecentSearch(query: string): void {
  const trimmed = query.trim();
  if (!trimmed || typeof window === "undefined") return;
  const next = [trimmed, ...recentSearches.value.filter((q) => q.toLowerCase() !== trimmed.toLowerCase())].slice(
    0,
    MAX_RECENT_SEARCHES,
  );
  recentSearches.value = next;
  try {
    window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function clearRecentSearches(): void {
  recentSearches.value = [];
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(RECENT_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
  inputEl?.focus();
}

function applyQuickQuery(query: string): void {
  if (!inputEl) return;
  inputEl.value = query;
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  isQueryEmpty.value = false;
  selectedIndex.value = -1;
  inputEl.focus();
}

function navigateToPage(link: string): void {
  emit("close");
  void router.go(withBase(link));
}

function onInputChange(): void {
  const empty = !inputEl || inputEl.value.trim().length === 0;
  isQueryEmpty.value = empty;
  if (!empty) {
    selectedIndex.value = -1;
  }
}

function onInputKeyDown(e: KeyboardEvent): void {
  if (!isQueryEmpty.value) {
    if (e.key === "Enter" && inputEl?.value.trim()) {
      saveRecentSearch(inputEl.value);
    }
    return;
  }

  if (e.key === "ArrowDown") {
    e.preventDefault();
    e.stopPropagation();
    selectedIndex.value = (selectedIndex.value + 1) % POPULAR_PAGES.length;
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    e.stopPropagation();
    selectedIndex.value = selectedIndex.value <= 0 ? POPULAR_PAGES.length - 1 : selectedIndex.value - 1;
  } else if (e.key === "Enter" && selectedIndex.value >= 0) {
    const picked = POPULAR_PAGES[selectedIndex.value];
    if (picked) {
      e.preventDefault();
      e.stopPropagation();
      navigateToPage(picked.link);
    }
  }
}

function onShellClick(e: MouseEvent): void {
  const target = e.target as HTMLElement | null;
  const resultLink = target?.closest?.("a.result");
  if (resultLink && inputEl?.value.trim()) {
    saveRecentSearch(inputEl.value);
  }
}

function attachToSearchShell(): boolean {
  if (hostEl || typeof document === "undefined") return Boolean(hostEl);
  const shell = document.querySelector<HTMLElement>(".VPLocalSearchBox .shell");
  const input = shell?.querySelector<HTMLInputElement>("#localsearch-input") ?? null;
  const shortcuts = shell?.querySelector<HTMLElement>(".search-keyboard-shortcuts") ?? null;
  if (!shell || !input || !shortcuts) return false;

  const container = document.createElement("div");
  container.className = "ms-search-empty-host";
  shell.insertBefore(container, shortcuts);

  shellEl = shell;
  inputEl = input;
  hostEl = container;
  emptyHost.value = container;
  isQueryEmpty.value = input.value.trim().length === 0;

  input.addEventListener("input", onInputChange);
  input.addEventListener("keydown", onInputKeyDown, { capture: true });
  shell.addEventListener("click", onShellClick);

  if (isRtl.value) {
    input.placeholder = "بحث في التوثيق...";
    const shortcutMap: Record<string, string> = {
      "to navigate": "للتنقل",
      "to select": "للاختيار",
      "to close": "للإغلاق",
    };
    shortcuts.querySelectorAll<HTMLElement>("span").forEach((sp) => {
      const txt = sp.textContent?.trim() ?? "";
      if (shortcutMap[txt]) sp.textContent = shortcutMap[txt]!;
    });
  }
  return true;
}

onMounted(async () => {
  recentSearches.value = readRecentSearches();
  await nextTick();
  if (attachToSearchShell()) return;

  rafId = window.requestAnimationFrame(() => {
    rafId = null;
    if (attachToSearchShell()) return;
    domObserver = new MutationObserver(() => {
      if (attachToSearchShell()) {
        domObserver?.disconnect();
        domObserver = null;
      }
    });
    domObserver.observe(document.body, { childList: true, subtree: true });
  });
});

onBeforeUnmount(() => {
  if (rafId !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
  domObserver?.disconnect();
  domObserver = null;
  inputEl?.removeEventListener("input", onInputChange);
  inputEl?.removeEventListener("keydown", onInputKeyDown, { capture: true });
  shellEl?.removeEventListener("click", onShellClick);
  hostEl?.remove();
  hostEl = null;
  shellEl = null;
  inputEl = null;
  emptyHost.value = null;
});
</script>

<template>
  <OriginalVPLocalSearchBox @close="emit('close')" />
  <Teleport v-if="emptyHost && isQueryEmpty" :to="emptyHost">
    <div class="ms-search-empty">
      <div v-if="recentSearches.length > 0" class="ms-search-section">
        <div class="ms-search-section-head">
          <span class="ms-search-section-title">{{ t("search.recent") }}</span>
          <button type="button" class="ms-search-clear-btn" @click="clearRecentSearches">{{ t("search.clear") }}</button>
        </div>
        <div class="ms-search-chips">
          <button
            v-for="recent in recentSearches"
            :key="recent"
            type="button"
            class="ms-search-chip ms-search-chip--recent"
            @click="applyQuickQuery(recent)"
          >
            {{ recent }}
          </button>
        </div>
      </div>

      <div class="ms-search-section">
        <div class="ms-search-section-head">
          <span class="ms-search-section-title">{{ t("search.try") }}</span>
        </div>
        <div class="ms-search-chips">
          <button
            v-for="chip in QUICK_CHIPS"
            :key="chip"
            type="button"
            class="ms-search-chip"
            @click="applyQuickQuery(chip)"
          >
            {{ chip }}
          </button>
        </div>
      </div>

      <div class="ms-search-section">
        <div class="ms-search-section-head">
          <span class="ms-search-section-title">{{ t("search.popular") }}</span>
        </div>
        <ul class="ms-search-popular" role="listbox" aria-label="Popular documentation pages">
          <li
            v-for="(item, idx) in POPULAR_PAGES"
            :key="item.link"
            role="option"
            :aria-selected="selectedIndex === idx ? 'true' : 'false'"
          >
            <a
              :href="withBase(item.link)"
              class="ms-search-popular-item"
              :class="{ selected: selectedIndex === idx }"
              @mouseenter="selectedIndex = idx"
              @focusin="selectedIndex = idx"
              @click.prevent="navigateToPage(item.link)"
            >
              <div class="ms-search-popular-copy">
                <span class="ms-search-popular-title">{{ item.title }}</span>
                <span class="ms-search-popular-desc">{{ item.description }}</span>
              </div>
              <span class="ms-search-popular-badge">{{ item.badge }}</span>
            </a>
          </li>
        </ul>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.ms-search-empty {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-height: 52vh;
  overflow-y: auto;
  padding: 4px 2px 6px;
}

.ms-search-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ms-search-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 2px;
}

.ms-search-section-title {
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--vp-c-text-2);
}

.ms-search-clear-btn {
  font-size: 11px;
  font-weight: 500;
  color: var(--vp-c-text-2);
  padding: 1px 6px;
  border-radius: 4px;
  transition: color 0.15s, background-color 0.15s;
}

.ms-search-clear-btn:hover {
  color: var(--vp-c-text-1);
  background: var(--vp-c-bg-soft);
}

.ms-search-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ms-search-chip {
  font-size: 12px;
  line-height: 1.4;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  cursor: pointer;
  transition: border-color 0.15s, background-color 0.15s, color 0.15s;
}

.ms-search-chip:hover {
  border-color: var(--ms-focus-border);
  color: var(--vp-c-text-1);
  background: var(--ms-surface-hover);
}

.ms-search-chip--recent {
  border-style: dashed;
}

.ms-search-popular {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
  list-style: none;
  margin: 0;
  padding: 0;
}

@media (max-width: 640px) {
  .ms-search-popular {
    grid-template-columns: 1fr;
  }
}

.ms-search-popular-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border-radius: 6px;
  border: 2px solid var(--vp-local-search-result-border, var(--vp-c-divider));
  background: var(--vp-local-search-result-bg, var(--vp-c-bg-soft));
  color: var(--vp-c-text-1);
  text-decoration: none;
  transition: border-color 0.15s, background-color 0.15s;
}

.ms-search-popular-item:hover,
.ms-search-popular-item.selected {
  border-color: var(--ms-focus-border);
  background: var(--ms-surface-hover);
}

.ms-search-popular-copy {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.ms-search-popular-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--vp-c-text-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ms-search-popular-desc {
  font-size: 11.5px;
  line-height: 1.35;
  color: var(--vp-c-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ms-search-popular-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}
</style>
