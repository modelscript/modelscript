<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, useData, useRoute, withBase } from "vitepress";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { resolveAuthor } from "../data/blog-authors";
import { data as allPosts } from "../data/blog-posts.data";
import { useI18n } from "../i18n";
import MsIcon from "./MsIcon.vue";

const { frontmatter } = useData();
const route = useRoute();
const { locale, meta, t } = useI18n();
const isFallbackEnglish = computed(() => locale.value === "ar" && !route.path.includes("/blog/ar/"));

const postRecord = computed(() => {
  const slug = String(frontmatter.value.slug || "");
  return allPosts.find((p) => p.slug === slug || p.urlSlug === slug);
});

const author = computed(() => resolveAuthor(frontmatter.value.author));

const authorInitials = computed(() => {
  const parts = author.value.name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "MS";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
});

const formattedDate = computed(() => {
  const raw = frontmatter.value.date;
  const iso = raw instanceof Date ? raw.toISOString().slice(0, 10) : String(raw || "").slice(0, 10);
  if (!iso) return "";
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString(meta.value.dateLocale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
});

const tags = computed<string[]>(() =>
  Array.isArray(frontmatter.value.tags) ? frontmatter.value.tags.map((t: unknown) => String(t)) : [],
);

const coverImage = computed(() => {
  const raw = frontmatter.value.coverImage ?? frontmatter.value.ogBgImage;
  return typeof raw === "string" && raw.trim() ? raw.trim() : "";
});

const coverAlt = computed(() =>
  String(frontmatter.value.ogAlt || frontmatter.value.title || ""),
);

const readProgress = ref(0);

function updateProgress(): void {
  if (!inBrowser) return;
  const scrollable = document.documentElement.scrollHeight - window.innerHeight;
  if (scrollable <= 0) {
    readProgress.value = 0;
    return;
  }
  const pct = Math.min(100, Math.max(0, (window.scrollY / scrollable) * 100));
  readProgress.value = pct;
}

onMounted(() => {
  if (!inBrowser) return;
  updateProgress();
  window.addEventListener("scroll", updateProgress, { passive: true });
  window.addEventListener("resize", updateProgress, { passive: true });
});

onBeforeUnmount(() => {
  if (!inBrowser) return;
  window.removeEventListener("scroll", updateProgress);
  window.removeEventListener("resize", updateProgress);
});
</script>

<template>
  <div v-if="frontmatter.slug" class="ms-reading-progress-track" aria-hidden="true">
    <div class="ms-reading-progress-fill" :style="{ width: `${readProgress}%` }" />
  </div>

  <header v-if="frontmatter.slug" class="ms-post-header">
    <div class="ms-post-nav-head">
      <a :href="withBase('/blog/')" class="ms-blog-kicker">{{ t("blog.kicker") }}</a>
      <a :href="withBase('/blog/')" class="ms-back-link">{{ t("blog.backAll") }}</a>
    </div>

    <div
      v-if="isFallbackEnglish"
      style="margin-bottom: 14px; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--vp-c-divider); background: var(--vp-c-bg-soft); font-size: 0.84rem; color: var(--vp-c-text-2);"
    >
      {{ t("blog.fallbackNotice", { lang: meta.label }) }}
    </div>

    <div class="ms-post-meta-row">
      <time v-if="formattedDate" :datetime="String(frontmatter.date)">{{ formattedDate }}</time>
      <template v-if="postRecord">
        <span aria-hidden="true">·</span>
        <span>{{ t("blog.minReadCount", { count: postRecord.readingTimeMinutes }) }}</span>
      </template>
      <span v-if="postRecord?.hasInteractiveArtifact" class="ms-interactive-pill">
        <MsIcon name="play" :size="10" :stroke="2.2" />
        {{ t("blog.interactiveModel") }}
      </span>
    </div>

    <h1 class="ms-post-title">{{ frontmatter.title }}</h1>
    <p v-if="frontmatter.description" class="ms-post-subtitle">{{ frontmatter.description }}</p>

    <div class="ms-post-byline">
      <div class="ms-author-wrap">
        <img
          v-if="author.avatar"
          :src="withBase(author.avatar)"
          :alt="locale === 'ar' && author.nameAr ? author.nameAr : author.name"
          class="ms-author-avatar ms-author-avatar--img"
        />
        <span v-else class="ms-author-avatar" aria-hidden="true">{{ authorInitials }}</span>
        <div class="ms-author-block">
          <div class="ms-author-name-row">
            <span class="ms-author-primary">{{ locale === "ar" && author.nameAr ? author.nameAr : author.name }}</span>
            <span v-if="author.handle" class="ms-author-handle">{{ author.handle }}</span>
          </div>
          <div class="ms-author-meta-row">
            <span class="ms-author-role">{{ locale === "ar" && author.roleAr ? author.roleAr : author.role }}</span>
            <template v-if="author.msnet || author.twitter || author.linkedin">
              <span aria-hidden="true">·</span>
              <span class="ms-author-links">
                <a v-if="author.msnet" :href="author.msnet" target="_blank" rel="noopener noreferrer">ModelScript.net</a>
                <span v-if="author.msnet && (author.twitter || author.linkedin)" aria-hidden="true">·</span>
                <a v-if="author.twitter" :href="author.twitter" target="_blank" rel="noopener noreferrer">X</a>
                <span v-if="author.twitter && author.linkedin" aria-hidden="true">·</span>
                <a v-if="author.linkedin" :href="author.linkedin" target="_blank" rel="noopener noreferrer">LinkedIn</a>
              </span>
            </template>
          </div>
        </div>
      </div>

      <div v-if="tags.length > 0" class="ms-post-tags">
        <a
          v-for="t in tags"
          :key="t"
          :href="withBase(`/blog/?tag=${encodeURIComponent(t)}`)"
          class="ms-post-tag"
        >
          #{{ t }}
        </a>
      </div>
    </div>
  </header>

  <figure v-if="frontmatter.slug && coverImage && !postRecord?.hasInteractiveArtifact" class="ms-post-cover">
    <img
      :src="withBase(coverImage)"
      :alt="coverAlt"
      class="ms-post-cover-img"
      loading="eager"
      decoding="async"
    />
  </figure>
</template>

<style scoped>
.ms-reading-progress-track {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  height: 2.5px;
  z-index: 60;
  background: transparent;
  pointer-events: none;
}

.ms-reading-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--vp-c-brand-1), #818cf8);
  transition: width 0.08s linear;
}

.ms-post-header {
  margin-bottom: 34px;
  padding-bottom: 24px;
  border-bottom: 1px solid var(--vp-c-divider);
}

.ms-post-nav-head {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 16px;
}

.ms-blog-kicker {
  display: inline-block;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  text-decoration: none;
  background: linear-gradient(90deg, #38bdf8, #818cf8);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  -webkit-text-fill-color: transparent;
}

:global(html:not(.dark)) .ms-blog-kicker {
  background: linear-gradient(90deg, #0284c7, #6366f1);
  -webkit-background-clip: text;
  background-clip: text;
}

.ms-blog-kicker:hover {
  opacity: 0.85;
}

.ms-back-link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 65%, transparent);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 500;
  letter-spacing: 0.01em;
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition: color 0.16s ease, border-color 0.16s ease, background-color 0.16s ease, transform 0.16s ease;
}

.ms-back-link:hover {
  color: var(--vp-c-text-1);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 50%, var(--vp-c-divider));
  background: color-mix(in srgb, var(--vp-c-brand-1) 10%, var(--vp-c-bg-soft));
  transform: translateX(-2px);
}

.ms-post-meta-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  color: var(--vp-c-text-3);
  margin-bottom: 12px;
}

.ms-interactive-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, #10b981 14%, transparent);
  color: #10b981;
  border: 1px solid color-mix(in srgb, #10b981 28%, transparent);
}

.ms-post-title {
  font-size: clamp(1.9rem, 3.6vw, 2.6rem);
  line-height: 1.15;
  font-weight: 800;
  letter-spacing: -0.025em;
  margin: 0 0 14px;
  color: var(--vp-c-text-1);
}

.ms-post-subtitle {
  font-size: 1.12rem;
  line-height: 1.62;
  color: var(--vp-c-text-2);
  margin: 0 0 22px;
}

.ms-post-byline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.ms-author-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ms-author-avatar {
  width: 38px;
  height: 38px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  font-weight: 700;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 30%, transparent);
  flex-shrink: 0;
}

.ms-author-avatar--img {
  object-fit: cover;
  display: block;
}

.ms-author-block {
  display: flex;
  flex-direction: column;
  gap: 0px;
}

.ms-author-name-row {
  display: flex;
  align-items: baseline;
  gap: 6px;
  line-height: 1.2;
}

.ms-author-primary {
  font-size: 14px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-author-handle {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  color: var(--vp-c-text-3);
}

.ms-author-meta-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12.5px;
  line-height: 1.2;
  margin-top: 2px;
  color: var(--vp-c-text-3);
}

.ms-author-links {
  display: inline-flex;
  gap: 8px;
}

.ms-author-links a {
  color: var(--vp-c-brand-1);
  text-decoration: none;
  font-weight: 500;
}

.ms-author-links a:hover {
  text-decoration: underline;
}

.ms-post-tags {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.ms-post-tag {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  padding: 3px 10px;
  border-radius: 999px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  text-decoration: none;
  border: 1px solid transparent;
  transition: border-color 0.15s ease;
}

.ms-post-tag:hover {
  border-color: var(--vp-c-brand-1);
}

.ms-post-cover {
  margin: 0 0 32px;
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-post-cover-img {
  display: block;
  width: 100%;
  height: auto;
  aspect-ratio: 16 / 9;
  object-fit: cover;
}
</style>
