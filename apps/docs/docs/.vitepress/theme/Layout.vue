<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, useData, useRoute } from "vitepress";
import DefaultTheme from "vitepress/theme";
import { computed, defineAsyncComponent, nextTick, onMounted, watch } from "vue";
import DocBreadcrumbs from "./components/DocBreadcrumbs.vue";
import LanguageHeader from "./components/LanguageHeader.vue";
import { useWorkbenchUrls } from "./util/network";

const NotFound = defineAsyncComponent(() => import("./components/NotFound.vue"));
const LanguageExample = defineAsyncComponent(() => import("./components/LanguageExample.vue"));
const PostHeader = defineAsyncComponent(() => import("./components/PostHeader.vue"));
const PostFooter = defineAsyncComponent(() => import("./components/PostFooter.vue"));

const { Layout } = DefaultTheme;
const route = useRoute();
const { frontmatter } = useData();
const { editorUrl, studioUrl } = useWorkbenchUrls();
const isLanguageDetailPage = computed(
  () => route.path.startsWith("/languages/") && !route.path.startsWith("/languages/overview"),
);
const isBlogPost = computed(
  () => route.path.startsWith("/blog/") && typeof frontmatter.value.slug === "string" && frontmatter.value.slug.length > 0,
);

function syncLocalOriginLinks(): void {
  if (!inBrowser) return;
  const links = document.querySelectorAll<HTMLAnchorElement>(".VPHero .actions a");
  links.forEach((a) => {
    const href = a.getAttribute("href") || "";
    if (href.endsWith("/editor") || href.endsWith("/modelscript")) {
      a.href = editorUrl.value;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    } else if (href.endsWith("/studio") || href.includes("/vscode/workbench")) {
      a.href = studioUrl.value;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
  });
}

onMounted(() => {
  syncLocalOriginLinks();
});

watch(
  [() => route.path, editorUrl, studioUrl],
  () => {
    nextTick(() => syncLocalOriginLinks());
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
  </Layout>
</template>


