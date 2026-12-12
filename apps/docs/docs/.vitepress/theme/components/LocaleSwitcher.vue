<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useRoute, useRouter, withBase } from "vitepress";
import { onMounted, onUnmounted, ref } from "vue";
import { data as allPosts } from "../data/blog-posts.data";
import { SUPPORTED_LOCALES, useI18n, type SupportedLocale } from "../i18n";

const { locale, meta, setLocale } = useI18n();
const route = useRoute();
const router = useRouter();
const isOpen = ref(false);
const rootRef = ref<HTMLElement | null>(null);

function chooseLocale(code: SupportedLocale): void {
  setLocale(code);
  isOpen.value = false;

  // If currently viewing a blog post, switch to its sidecar translation if available (or fall back to English)
  const path = route.path;
  if (path.startsWith("/blog/") && path !== "/blog/") {
    const normalized = path.replace(/\.html$/, "").replace(/\/$/, "");
    const enPath = normalized.replace(/^\/blog\/ar\//, "/blog/");
    const post = allPosts.find((p) => p.url === enPath || p.translations?.ar?.url === normalized);
    if (post) {
      const targetUrl = code === "ar" && post.translations?.ar?.url ? post.translations.ar.url : post.url;
      if (targetUrl !== normalized) {
        void router.go(withBase(targetUrl));
      }
    }
  }
}

function handleClickOutside(e: MouseEvent): void {
  if (rootRef.value && !rootRef.value.contains(e.target as Node)) {
    isOpen.value = false;
  }
}

onMounted(() => {
  document.addEventListener("click", handleClickOutside);
});
onUnmounted(() => {
  document.removeEventListener("click", handleClickOutside);
});
</script>

<template>
  <div ref="rootRef" class="ms-locale-switcher">
    <button
      type="button"
      class="ms-locale-btn"
      :aria-expanded="isOpen"
      aria-label="Change language"
      @click.stop="isOpen = !isOpen"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
        <circle cx="12" cy="12" r="10" />
        <path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
      </svg>
      <span>{{ meta.short }}</span>
    </button>
    <div v-if="isOpen" class="ms-locale-menu" role="menu">
      <button
        v-for="item in Object.values(SUPPORTED_LOCALES)"
        :key="item.code"
        type="button"
        role="menuitem"
        class="ms-locale-item"
        :class="{ 'is-active': locale === item.code }"
        @click="chooseLocale(item.code)"
      >
        <span>{{ item.label }}</span>
        <span class="ms-locale-dir">{{ item.dir.toUpperCase() }}</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.ms-locale-switcher {
  position: relative;
  display: inline-flex;
  align-items: center;
  margin-inline: 6px;
}
.ms-locale-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 9px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: transparent;
  color: var(--vp-c-text-1);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  line-height: 1.2;
}
.ms-locale-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}
.ms-locale-menu {
  position: absolute;
  top: calc(100% + 6px);
  inset-inline-end: 0;
  min-width: 145px;
  padding: 4px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-elv, var(--vp-c-bg));
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.24);
  z-index: 60;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ms-locale-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  padding: 6px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--vp-c-text-1);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  text-align: start;
}
.ms-locale-item:hover,
.ms-locale-item.is-active {
  background: var(--vp-c-default-soft);
  color: var(--vp-c-brand-1);
}
.ms-locale-dir {
  font-size: 10px;
  font-family: var(--vp-font-family-mono);
  opacity: 0.65;
}
</style>
