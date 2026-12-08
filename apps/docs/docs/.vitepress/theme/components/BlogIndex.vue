<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { inBrowser, withBase } from "vitepress";
import { computed, onMounted, ref } from "vue";
import { resolveAuthor } from "../data/blog-authors";
import { data as allPosts } from "../data/blog-posts.data";
import { isEnterpriseEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import MsIcon from "./MsIcon.vue";

const selectedTag = ref<string | null>(null);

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
  if (!selectedTag.value) return allPosts;
  return allPosts.filter((p) => p.tags.includes(selectedTag.value!));
});

const featuredPost = computed(() => {
  if (selectedTag.value) return null;
  return allPosts.find((p) => p.featured) ?? allPosts[0] ?? null;
});

const feedPosts = computed(() => {
  if (!featuredPost.value) return filteredPosts.value;
  return filteredPosts.value.filter((p) => p.urlSlug !== featuredPost.value!.urlSlug);
});

function setSelectedTag(tag: string | null): void {
  const next = tag && selectedTag.value === tag ? null : tag;
  selectedTag.value = next;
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

function initialsFor(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "MS";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

function formatDate(isoDate: string): string {
  if (!isoDate) return "";
  const d = new Date(`${isoDate}T12:00:00Z`);
  return d.toLocaleDateString("en-US", {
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
      <h1 class="ms-blog-headline">ModelScript Research &amp; Engineering Blog</h1>
      <p class="ms-blog-lead">
        Deep dives on polyglot simulation, formal verification, and trustworthy Physical AI — with runnable models in
        every post.
      </p>
      <div class="ms-blog-utility-row">
        <a :href="withBase('/blog/rss.xml')" class="ms-utility-link" target="_blank" rel="noopener noreferrer">
          RSS Feed
        </a>
        <a :href="withBase('/blog/atom.xml')" class="ms-utility-link" target="_blank" rel="noopener noreferrer">
          Atom Feed
        </a>
        <a
          :href="withBase(isEnterpriseEnabled ? '/enterprise' : '/guide/air-gapped-appliance')"
          class="ms-utility-link accent"
        >
          Enterprise Appliance
          <MsIcon name="arrowRight" :size="13" :stroke="2" />
        </a>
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

    <!-- Featured Post -->
    <a v-if="featuredPost" :href="withBase(featuredPost.url)" class="ms-featured-card">
      <div class="ms-featured-media">
        <img :src="withBase(featuredPost.ogImage)" :alt="featuredPost.title" loading="eager" />
      </div>
      <div class="ms-featured-body">
        <div class="ms-post-meta">
          <span class="ms-featured-badge">{{ featuredPost.featured ? "Featured" : "Latest" }}</span>
          <span v-if="featuredPost.hasInteractiveArtifact" class="ms-interactive-badge">
            <MsIcon name="play" :size="10" :stroke="2.2" />
            Interactive Model
          </span>
          <time :datetime="featuredPost.date">{{ formatDate(featuredPost.date) }}</time>
          <span aria-hidden="true">·</span>
          <span>{{ featuredPost.readingTimeMinutes }} min read</span>
        </div>
        <h2 class="ms-featured-title">{{ featuredPost.title }}</h2>
        <p class="ms-featured-desc">{{ featuredPost.description }}</p>
        <div class="ms-post-footer-row">
          <div class="ms-author-chip">
            <img
              v-if="resolveAuthor(featuredPost.author).avatar"
              :src="withBase(resolveAuthor(featuredPost.author).avatar!)"
              :alt="resolveAuthor(featuredPost.author).name"
              class="ms-author-avatar ms-author-avatar--img"
            />
            <span v-else class="ms-author-avatar" aria-hidden="true">
              {{ initialsFor(resolveAuthor(featuredPost.author).name) }}
            </span>
            <span class="ms-author-name">{{ resolveAuthor(featuredPost.author).name }}</span>
          </div>
          <span class="ms-read-cta">
            Read post
            <MsIcon name="arrowRight" :size="14" :stroke="2.1" />
          </span>
        </div>
      </div>
    </a>

    <!-- Chronological Feed -->
    <section v-if="feedPosts.length > 0" class="ms-post-grid" aria-label="Blog posts">
      <a v-for="post in feedPosts" :key="post.urlSlug" :href="withBase(post.url)" class="ms-post-card">
        <div class="ms-post-card-media">
          <img :src="withBase(post.ogImage)" :alt="post.title" loading="lazy" />
        </div>
        <div class="ms-post-meta">
          <time :datetime="post.date">{{ formatDate(post.date) }}</time>
          <span aria-hidden="true">·</span>
          <span>{{ post.readingTimeMinutes }} min read</span>
          <span v-if="post.hasInteractiveArtifact" class="ms-interactive-badge">
            <MsIcon name="play" :size="10" :stroke="2.2" />
            Interactive
          </span>
        </div>
        <h3 class="ms-post-card-title">{{ post.title }}</h3>
        <p class="ms-post-card-desc">{{ post.description }}</p>
        <div class="ms-post-footer-row">
          <div class="ms-author-chip">
            <img
              v-if="resolveAuthor(post.author).avatar"
              :src="withBase(resolveAuthor(post.author).avatar!)"
              :alt="resolveAuthor(post.author).name"
              class="ms-author-avatar ms-author-avatar--img"
            />
            <span v-else class="ms-author-avatar" aria-hidden="true">
              {{ initialsFor(resolveAuthor(post.author).name) }}
            </span>
            <span class="ms-author-name">{{ resolveAuthor(post.author).name }}</span>
          </div>
          <div class="ms-card-tags">
            <span v-for="t in post.tags.slice(0, 3)" :key="t" class="ms-mini-tag">#{{ t }}</span>
          </div>
        </div>
      </a>
    </section>

    <p v-if="filteredPosts.length === 0" class="ms-empty">No posts match this tag yet.</p>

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
  margin-bottom: 36px;
  max-width: 780px;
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
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition:
    border-color 0.15s ease,
    color 0.15s ease,
    background 0.15s ease;
}

.ms-utility-link:hover {
  border-color: var(--vp-c-brand-1);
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
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: all 0.15s ease;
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

.ms-featured-card {
  display: grid;
  grid-template-columns: minmax(0, 1.12fr) minmax(0, 1fr);
  gap: 28px;
  padding: 24px;
  border-radius: 18px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  text-decoration: none;
  color: inherit;
  margin-bottom: 36px;
  transition:
    border-color 0.2s ease,
    transform 0.2s ease,
    box-shadow 0.2s ease;
}

.ms-featured-card:hover {
  border-color: var(--vp-c-brand-1);
  transform: translateY(-2px);
  box-shadow: 0 18px 40px -18px rgba(2, 6, 23, 0.3);
}

.ms-featured-media {
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid var(--vp-c-divider);
  aspect-ratio: 1200 / 630;
  background: var(--vp-c-bg-alt);
}

.ms-featured-media img,
.ms-post-card-media img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.ms-featured-body {
  display: flex;
  flex-direction: column;
  justify-content: center;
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

.ms-featured-title {
  font-size: 1.55rem;
  line-height: 1.24;
  font-weight: 800;
  margin: 12px 0 12px;
  color: var(--vp-c-text-1);
}

.ms-featured-desc {
  font-size: 0.98rem;
  line-height: 1.62;
  color: var(--vp-c-text-2);
  margin: 0 0 20px;
}

.ms-post-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(310px, 1fr));
  gap: 20px;
  margin-bottom: 36px;
}

.ms-post-card {
  display: flex;
  flex-direction: column;
  padding: 18px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  text-decoration: none;
  color: inherit;
  transition:
    border-color 0.2s ease,
    transform 0.2s ease;
}

.ms-post-card:hover {
  border-color: var(--vp-c-brand-1);
  transform: translateY(-2px);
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
  gap: 10px;
  flex-wrap: wrap;
  margin-top: auto;
}

.ms-author-chip {
  display: inline-flex;
  align-items: center;
  gap: 8px;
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
  gap: 6px;
  flex-wrap: wrap;
}

.ms-mini-tag {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-brand-1);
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
  .ms-featured-card {
    grid-template-columns: 1fr;
  }

  .ms-explore-grid {
    grid-template-columns: 1fr;
  }
}
</style>
