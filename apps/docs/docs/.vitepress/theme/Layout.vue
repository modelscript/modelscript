<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, useData, useRoute } from "vitepress";
import DefaultTheme from "vitepress/theme";
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, watch } from "vue";
import DocBreadcrumbs from "./components/DocBreadcrumbs.vue";
import LanguageHeader from "./components/LanguageHeader.vue";
import PostFooter from "./components/PostFooter.vue";
import PostHeader from "./components/PostHeader.vue";
import SiteFooter from "./components/SiteFooter.vue";
import { isModelScriptPlatformUrl, useNetworkOrigin, useWorkbenchUrls, withThemeParam } from "./util/network";

const NotFound = defineAsyncComponent(() => import("./components/NotFound.vue"));
const LanguageExample = defineAsyncComponent(() => import("./components/LanguageExample.vue"));

const { Layout } = DefaultTheme;
const route = useRoute();
const { frontmatter, isDark, page } = useData();
const { networkOrigin } = useNetworkOrigin();
const { editorUrl, studioUrl } = useWorkbenchUrls();
let lastTrackedPath = "";

function recordDocsPageView(rawPath: string): void {
  if (!inBrowser || typeof window === "undefined") return;
  if (import.meta.env.VITE_ENABLE_DOCS_ANALYTICS !== "true") return;
  const hostname = window.location.hostname || "";
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname.endsWith(".localhost")
  ) {
    return;
  }
  const cleanPath = (rawPath || "/").split(/[?#]/)[0] || "/";
  if (cleanPath === lastTrackedPath) return;
  lastTrackedPath = cleanPath;

  const endpoint = `${networkOrigin.value.replace(/\/$/, "")}/api/v1/analytics/pageview`;
  const referrer = typeof document !== "undefined" && document.referrer ? document.referrer : undefined;
  const payload = JSON.stringify({ path: cleanPath, surface: "docs", ...(referrer ? { referrer } : {}) });
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon(endpoint, new Blob([payload], { type: "text/plain" }));
      return;
    }
  } catch {
    // Fall back to keepalive fetch below
  }
  if (typeof fetch === "function") {
    fetch(endpoint, {
      method: "POST",
      keepalive: true,
      mode: "cors",
      credentials: "omit",
      headers: { "Content-Type": "text/plain" },
      body: payload,
    }).catch(() => {});
  }
}
const isLanguageDetailPage = computed(
  () => route.path.startsWith("/languages/") && !route.path.startsWith("/languages/overview"),
);
const isBlogPost = computed(() => {
  const inBlog = route.path.startsWith("/blog/") || (page.value.relativePath ?? "").startsWith("blog/");
  return inBlog && typeof frontmatter.value.slug === "string" && frontmatter.value.slug.trim().length > 0;
});

function syncLocalOriginLinks(): void {
  if (!inBrowser) return;
  const theme = isDark.value ? "dark" : "light";

  const allLinks = document.querySelectorAll<HTMLAnchorElement>("a[href]");
  allLinks.forEach((a) => {
    const rawHref = a.getAttribute("href") || "";
    if (!isModelScriptPlatformUrl(rawHref, networkOrigin.value)) return;
    const nextHref = withThemeParam(rawHref, theme);
    if (rawHref !== nextHref) {
      a.setAttribute("href", nextHref);
    }
  });
}

function syncNavScrollState(): void {
  if (!inBrowser || typeof window === "undefined" || typeof document === "undefined") return;
  document.documentElement.classList.toggle("ms-nav-scrolled", window.scrollY > 8);
}

onMounted(() => {
  syncLocalOriginLinks();
  recordDocsPageView(route.path);
  syncNavScrollState();
  if (inBrowser && typeof window !== "undefined") {
    window.addEventListener("scroll", syncNavScrollState, { passive: true });
  }
});

onUnmounted(() => {
  if (inBrowser && typeof window !== "undefined") {
    window.removeEventListener("scroll", syncNavScrollState);
  }
});

watch(
  [() => route.path, editorUrl, studioUrl, isDark, networkOrigin],
  ([nextPath]) => {
    nextTick(() => {
      syncLocalOriginLinks();
      syncNavScrollState();
    });
    recordDocsPageView(nextPath);
  },
  { flush: "post" },
);
</script>

<template>
  <Layout>
    <template #doc-before>
      <PostHeader v-if="isBlogPost" />
      <DocBreadcrumbs v-if="!isBlogPost" />
      <LanguageHeader v-if="isLanguageDetailPage" />
      <LanguageExample v-if="isLanguageDetailPage" />
    </template>
    <template #doc-after>
      <PostFooter v-if="isBlogPost" />
    </template>
    <template #not-found>
      <NotFound />
    </template>
    <template #layout-bottom>
      <SiteFooter />
    </template>
  </Layout>
</template>


