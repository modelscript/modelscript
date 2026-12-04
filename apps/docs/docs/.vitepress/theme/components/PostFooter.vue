<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData, withBase } from "vitepress";
import { computed, ref } from "vue";
import { data as allPosts } from "../data/blog-posts.data";
import MsIcon from "./MsIcon.vue";

const { frontmatter } = useData();

const slug = computed(() => String(frontmatter.value.slug || ""));
const postRecord = computed(() => allPosts.find((p) => p.slug === slug.value || p.urlSlug === slug.value));

const canonicalUrl = computed(() =>
  postRecord.value ? `https://modelscript.org${postRecord.value.url}` : `https://modelscript.org/blog/${slug.value}`,
);

const social = computed(() => {
  const raw =
    frontmatter.value.social && typeof frontmatter.value.social === "object"
      ? (frontmatter.value.social as Record<string, unknown>)
      : {};
  const hashtags = Array.isArray(raw.hashtags) ? raw.hashtags.map((h: unknown) => String(h)) : [];
  return {
    twitter: String(raw.twitter || frontmatter.value.description || frontmatter.value.title || ""),
    linkedin: String(raw.linkedin || frontmatter.value.description || ""),
    hashtags,
  };
});

const twitterShareHref = computed(() => {
  const params = new URLSearchParams({
    text: social.value.twitter,
    url: canonicalUrl.value,
  });
  return `https://x.com/intent/tweet?${params.toString()}`;
});

const linkedinShareHref = computed(() => {
  const params = new URLSearchParams({
    url: canonicalUrl.value,
  });
  return `https://www.linkedin.com/sharing/share-offsite/?${params.toString()}`;
});

const copiedState = ref<"none" | "link" | "linkedin">("none");

async function copyText(text: string, kind: "link" | "linkedin"): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    copiedState.value = kind;
    setTimeout(() => {
      if (copiedState.value === kind) copiedState.value = "none";
    }, 2200);
  } catch {
    /* ignore clipboard permission issues */
  }
}

function copyLinkedinPost(): void {
  const tagsLine = social.value.hashtags.map((h) => (h.startsWith("#") ? h : `#${h}`)).join(" ");
  const full = [social.value.linkedin, "", canonicalUrl.value, ...(tagsLine ? ["", tagsLine] : [])].join("\n");
  void copyText(full, "linkedin");
}

const currentIndex = computed(() =>
  allPosts.findIndex((p) => p.slug === slug.value || p.urlSlug === slug.value),
);
const newerPost = computed(() => (currentIndex.value > 0 ? allPosts[currentIndex.value - 1] : null));
const olderPost = computed(() =>
  currentIndex.value >= 0 && currentIndex.value < allPosts.length - 1 ? allPosts[currentIndex.value + 1] : null,
);
</script>

<template>
  <footer v-if="slug" class="ms-post-footer">
    <!-- Dual-Track Conversion CTA -->
    <section class="ms-post-cta-grid" aria-label="Next steps with ModelScript">
      <div class="ms-post-cta-card">
        <div class="ms-cta-head">
          <span class="ms-cta-eyebrow">OPEN-CORE COMMUNITY</span>
          <MsIcon name="play" :size="16" :stroke="2" />
        </div>
        <h3>Try ModelScript in Your Browser</h3>
        <p>Compile, lint, and simulate models client-side with zero install, or run the CLI in Git CI.</p>
        <div class="ms-cta-actions">
          <a href="https://modelscript.net/studio" target="_blank" rel="noopener noreferrer" class="ms-cta-btn primary">
            Launch Studio ↗
          </a>
          <a :href="withBase('/guide/getting-started')" class="ms-cta-btn">Getting Started →</a>
        </div>
      </div>

      <div class="ms-post-cta-card enterprise">
        <div class="ms-cta-head">
          <span class="ms-cta-eyebrow">ENTERPRISE APPLIANCE &amp; HPC</span>
          <MsIcon name="shield" :size="16" :stroke="2" />
        </div>
        <h3>Deploy Inside Your Zero-Egress Enclave</h3>
        <p>
          Offline Ed25519 licensing, air-gapped CI/CD gates, signed compliance dossiers, and 100k-case Slurm/K8s
          sweeps.
        </p>
        <div class="ms-cta-actions">
          <a :href="withBase('/enterprise')" class="ms-cta-btn primary">Explore Enterprise →</a>
          <a :href="withBase('/pricing')" class="ms-cta-btn">30-Day Pilots &amp; Pricing →</a>
        </div>
      </div>
    </section>

    <div class="ms-share-bar">
      <span class="ms-share-label">Share this post</span>
      <div class="ms-share-actions">
        <a :href="twitterShareHref" target="_blank" rel="noopener noreferrer" class="ms-share-btn">
          Post on X / Twitter ↗
        </a>
        <a :href="linkedinShareHref" target="_blank" rel="noopener noreferrer" class="ms-share-btn">
          Share on LinkedIn ↗
        </a>
        <button type="button" class="ms-share-btn" @click="copyLinkedinPost">
          {{ copiedState === "linkedin" ? "Copied LinkedIn Post ✓" : "Copy LinkedIn Copy" }}
        </button>
        <button type="button" class="ms-share-btn" @click="copyText(canonicalUrl, 'link')">
          <MsIcon name="copy" :size="13" :stroke="2" />
          {{ copiedState === "link" ? "Link Copied ✓" : "Copy Link" }}
        </button>
      </div>
    </div>

    <nav v-if="newerPost || olderPost" class="ms-post-nav" aria-label="Post navigation">
      <a v-if="newerPost" :href="withBase(newerPost.url)" class="ms-post-nav-card">
        <span class="ms-nav-dir">← Newer post</span>
        <span class="ms-nav-title">{{ newerPost.title }}</span>
      </a>
      <div v-else />
      <a v-if="olderPost" :href="withBase(olderPost.url)" class="ms-post-nav-card right">
        <span class="ms-nav-dir">Older post →</span>
        <span class="ms-nav-title">{{ olderPost.title }}</span>
      </a>
    </nav>
  </footer>
</template>

<style scoped>
.ms-post-footer {
  margin-top: 52px;
  padding-top: 32px;
  border-top: 1px solid var(--vp-c-divider);
}

.ms-post-cta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-bottom: 24px;
}

.ms-post-cta-card {
  display: flex;
  flex-direction: column;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-post-cta-card.enterprise {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 38%, var(--vp-c-divider));
  background: linear-gradient(
    180deg,
    color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg-soft)),
    var(--vp-c-bg-soft)
  );
}

.ms-cta-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  color: var(--vp-c-brand-1);
  margin-bottom: 8px;
}

.ms-cta-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.1em;
}

.ms-post-cta-card h3 {
  font-size: 1.05rem;
  font-weight: 700;
  margin: 0 0 8px;
  color: var(--vp-c-text-1);
}

.ms-post-cta-card p {
  font-size: 0.9rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
  margin: 0 0 16px;
  flex: 1;
}

.ms-cta-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ms-cta-btn {
  display: inline-flex;
  align-items: center;
  font-size: 12.5px;
  font-weight: 600;
  padding: 7px 13px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  text-decoration: none;
  transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
}

.ms-cta-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.ms-cta-btn.primary {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-1);
  color: #fff;
}

.ms-cta-btn.primary:hover {
  filter: brightness(1.08);
  color: #fff;
}

.ms-share-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 16px 20px;
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  margin-bottom: 28px;
}

.ms-share-label {
  font-size: 13.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-share-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.ms-share-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  text-decoration: none;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}

.ms-share-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.ms-post-nav {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.ms-post-nav-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  text-decoration: none;
  transition: border-color 0.15s ease;
}

.ms-post-nav-card:hover {
  border-color: var(--vp-c-brand-1);
}

.ms-post-nav-card.right {
  text-align: right;
}

.ms-nav-dir {
  font-size: 12px;
  font-family: var(--vp-font-family-mono);
  color: var(--vp-c-text-3);
}

.ms-nav-title {
  font-size: 14.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1);
}

@media (max-width: 720px) {
  .ms-post-cta-grid,
  .ms-post-nav {
    grid-template-columns: 1fr;
  }
}
</style>
