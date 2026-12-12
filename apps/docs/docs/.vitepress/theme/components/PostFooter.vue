<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData, withBase } from "vitepress";
import { computed, ref } from "vue";
import { data as allPosts } from "../data/blog-posts.data";
import { isEnterpriseEnabled, isPricingEnabled } from "../data/feature-flags";
import { useI18n } from "../i18n";
import MsIcon from "./MsIcon.vue";

const { locale, isRtl, t } = useI18n();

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

const copiedState = ref<"none" | "link" | "linkedin" | "cli">("none");

const CLI_SNIPPET = "npx @modelscript/cli init";

async function copyText(text: string, kind: "link" | "linkedin" | "cli"): Promise<void> {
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

const aiDisclosure = computed<{ models: string[]; note?: string } | null>(() => {
  const raw = frontmatter.value.aiDisclosure;
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? { models: [trimmed] } : null;
  }
  if (Array.isArray(raw)) {
    const models = raw.map((m) => String(m).trim()).filter(Boolean);
    return models.length > 0 ? { models } : null;
  }
  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const rawModels = Array.isArray(obj.models)
      ? obj.models
      : typeof obj.model === "string"
        ? [obj.model]
        : typeof obj.models === "string"
          ? [obj.models]
          : [];
    const models = rawModels.map((m) => String(m).trim()).filter(Boolean);
    const note = typeof obj.note === "string" && obj.note.trim() ? obj.note.trim() : undefined;
    if (models.length === 0 && !note) return null;
    return { models, ...(note ? { note } : {}) };
  }
  return null;
});

const aiModelsFormatted = computed(() => {
  const list = aiDisclosure.value?.models ?? [];
  if (list.length === 0) return "";
  if (list.length === 1) return list[0]!;
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(", ")}, and ${list[list.length - 1]}`;
});
</script>

<template>
  <footer v-if="slug" class="ms-post-footer">
    <aside v-if="aiDisclosure" class="ms-ai-disclosure" aria-label="AI Disclosure">
      <p>
        <strong>{{ t("blog.aiDisclosure") }}</strong>
        <template v-if="aiDisclosure.note">
          {{ aiDisclosure.note }}
        </template>
        <template v-else-if="isRtl">
          استُخدمت مساعدة الذكاء الاصطناعي ({{ aiModelsFormatted }}) في إعداد محتوى هذا المقال. جميع الادعاءات التقنية والنماذج والمعايير المرجعية راجعها المؤلف وتحقق منها.
        </template>
        <template v-else>
          AI assistance ({{ aiModelsFormatted }}) was used in the preparation of content for this article. All technical
          claims, models, and benchmarks were reviewed and verified by the author.
        </template>
      </p>
    </aside>

    <div class="ms-post-footer-body">
      <!-- Dual-Track High-Contrast Conversion CTA -->
    <section class="ms-post-cta-grid" aria-label="Next steps with ModelScript">
      <!-- Open-Core Community Track -->
      <div class="ms-post-cta-card community">
        <div class="ms-cta-head">
          <div class="ms-cta-eyebrow-group">
            <span class="ms-cta-icon-badge" aria-hidden="true">
              <MsIcon name="play" :size="13" :stroke="2.2" />
            </span>
            <span class="ms-cta-eyebrow">{{ t("blog.communityEyebrow") }}</span>
          </div>
          <span class="ms-cta-pill">{{ t("blog.communityPill") }}</span>
        </div>

        <h3>{{ t("blog.communityTitle") }}</h3>
        <p>{{ t("blog.communityDesc") }}</p>

        <button
          type="button"
          class="ms-cta-cli"
          :class="{ copied: copiedState === 'cli' }"
          :title="copiedState === 'cli' ? t('blog.copiedToClipboard') : t('blog.copyCli')"
          @click="copyText(CLI_SNIPPET, 'cli')"
        >
          <span class="ms-cta-cli-prompt" aria-hidden="true">$</span>
          <code class="ms-cta-cli-code">{{ CLI_SNIPPET }}</code>
          <span class="ms-cta-cli-copy">
            <MsIcon :name="copiedState === 'cli' ? 'check' : 'copy'" :size="13" :stroke="2" />
          </span>
        </button>

        <div class="ms-cta-actions">
          <a
            href="https://modelscript.net/studio"
            target="_blank"
            rel="noopener noreferrer"
            class="ms-cta-btn primary"
          >
            <span>{{ t("blog.launchStudio") }}</span>
            <MsIcon name="arrow-up-right" :size="13" :stroke="2.2" class="ms-btn-arrow-diag" />
          </a>
          <a :href="withBase('/guide/getting-started')" class="ms-cta-btn secondary">
            <span>{{ t("blog.quickstart") }}</span>
            <svg class="ms-btn-arrow" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
              <path
                d="M3.5 8h9m0 0L8.75 4.25M12.5 8l-3.75 3.75"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </a>
        </div>
      </div>

      <!-- Enterprise & HPC High-Contrast Track -->
      <div class="ms-post-cta-card enterprise">
        <div class="ms-cta-head">
          <div class="ms-cta-eyebrow-group">
            <span class="ms-cta-icon-badge" aria-hidden="true">
              <MsIcon name="shield" :size="13" :stroke="2.2" />
            </span>
            <span class="ms-cta-eyebrow">{{ t("blog.enterpriseEyebrow") }}</span>
          </div>
          <span class="ms-cta-pill">{{ t("blog.enterprisePill") }}</span>
        </div>

        <h3>{{ t("blog.enterpriseTitle") }}</h3>
        <p>{{ t("blog.enterpriseDesc") }}</p>

        <div class="ms-cta-specs" aria-label="Enterprise capabilities">
          <span class="ms-cta-spec-chip">Ed25519</span>
          <span class="ms-cta-spec-chip">{{ t("blog.airGapped") }}</span>
          <span class="ms-cta-spec-chip">Slurm / K8s</span>
        </div>

        <div class="ms-cta-actions">
          <a
            :href="withBase(isEnterpriseEnabled ? '/enterprise' : '/guide/air-gapped-appliance')"
            class="ms-cta-btn primary"
          >
            <span>{{ isEnterpriseEnabled ? t("blog.enterprise") : t("blog.appliance") }}</span>
            <svg class="ms-btn-arrow" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true">
              <path
                d="M3.5 8h9m0 0L8.75 4.25M12.5 8l-3.75 3.75"
                stroke="currentColor"
                stroke-width="1.75"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </a>
          <a v-if="isPricingEnabled" :href="withBase('/pricing')" class="ms-cta-btn secondary">
            <span>{{ t("blog.pilotsPricing") }}</span>
          </a>
          <a v-else :href="withBase('/contact')" class="ms-cta-btn secondary">
            <span>{{ t("blog.contactSales") }}</span>
          </a>
        </div>
      </div>
    </section>

    <!-- Minimalist Single-Row Share Utility Strip -->
    <div class="ms-share-bar">
      <span class="ms-share-label">{{ t("blog.sharePost") }}</span>
      <div class="ms-share-actions">
        <a :href="twitterShareHref" target="_blank" rel="noopener noreferrer" class="ms-share-btn">
          <svg class="ms-social-icon" viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true">
            <path
              d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"
            />
          </svg>
          <span>{{ t("blog.postOnX") }}</span>
        </a>
        <a :href="linkedinShareHref" target="_blank" rel="noopener noreferrer" class="ms-share-btn">
          <svg class="ms-social-icon" viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true">
            <path
              d="M19 3a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14m-.5 15.5v-5.3a3.26 3.26 0 0 0-3.26-3.26c-.85 0-1.84.52-2.28 1.3v-1.11h-2.79v8.37h2.79v-4.93c0-.77.62-1.4 1.39-1.4a1.4 1.4 0 0 1 1.4 1.4v4.93h2.75M6.88 8.56a1.68 1.68 0 0 0 1.68-1.68c0-.93-.75-1.69-1.68-1.69a1.69 1.69 0 0 0-1.69 1.69c0 .93.76 1.68 1.69 1.68m1.39 9.94v-8.37H5.5v8.37h2.77z"
            />
          </svg>
          <span>LinkedIn</span>
        </a>
        <button
          type="button"
          class="ms-share-btn"
          :class="{ copied: copiedState === 'linkedin' }"
          title="Copy formatted LinkedIn post with link and hashtags"
          @click="copyLinkedinPost"
        >
          <MsIcon :name="copiedState === 'linkedin' ? 'check' : 'copy'" :size="13" :stroke="2" />
          <span>{{ copiedState === "linkedin" ? t("blog.copied") : t("blog.copyPost") }}</span>
        </button>
        <button
          type="button"
          class="ms-share-btn"
          :class="{ copied: copiedState === 'link' }"
          title="Copy canonical post URL"
          @click="copyText(canonicalUrl, 'link')"
        >
          <MsIcon :name="copiedState === 'link' ? 'check' : 'link'" :size="13" :stroke="2" />
          <span>{{ copiedState === "link" ? t("blog.copied") : t("blog.copyLink") }}</span>
        </button>
      </div>
    </div>

    <nav v-if="newerPost || olderPost" class="ms-post-nav" aria-label="Post navigation">
      <a v-if="newerPost" :href="withBase(newerPost.translations?.[locale]?.url ?? newerPost.url)" class="ms-post-nav-card">
        <span class="ms-nav-dir">{{ t("blog.newerPost") }}</span>
        <span class="ms-nav-title">{{ newerPost.translations?.[locale]?.title ?? newerPost.title }}</span>
      </a>
      <div v-else />
      <a v-if="olderPost" :href="withBase(olderPost.translations?.[locale]?.url ?? olderPost.url)" class="ms-post-nav-card right">
        <span class="ms-nav-dir">{{ t("blog.olderPost") }}</span>
        <span class="ms-nav-title">{{ olderPost.translations?.[locale]?.title ?? olderPost.title }}</span>
      </a>
    </nav>
    </div>
  </footer>
</template>

<style scoped>
.ms-post-footer {
  margin-top: 28px;
}

.ms-ai-disclosure {
  margin-bottom: 24px;
  padding: 10px 14px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 65%, transparent);
}

.ms-post-footer-body {
  padding-top: 32px;
  border-top: 1px solid var(--vp-c-divider);
}

.ms-ai-disclosure p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--vp-c-text-3);
}

.ms-ai-disclosure strong {
  font-weight: 600;
  color: var(--vp-c-text-2);
}

/* ── Dual-Track Conversion Cards ─────────────────────────── */
.ms-post-cta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-bottom: 20px;
}

.ms-post-cta-card {
  position: relative;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  padding: 22px 22px 20px;
  border-radius: 14px;
  transition:
    border-color 0.2s ease,
    box-shadow 0.2s ease,
    transform 0.2s ease;
}

/* Community (Light Dev Surface) */
.ms-post-cta-card.community {
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  box-shadow:
    0 1px 2px rgba(15, 23, 42, 0.04),
    0 4px 14px -2px rgba(15, 23, 42, 0.03);
}

.ms-post-cta-card.community:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 42%, var(--vp-c-divider));
  box-shadow:
    0 2px 4px rgba(15, 23, 42, 0.05),
    0 10px 24px -6px rgba(15, 23, 42, 0.07);
}

:global(.dark) .ms-post-cta-card.community {
  background: var(--vp-c-bg-soft);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.04),
    0 6px 20px -6px rgba(0, 0, 0, 0.35);
}

/* Enterprise (High-Contrast Dark Anchor Surface) */
.ms-post-cta-card.enterprise {
  border: 1px solid rgba(45, 212, 191, 0.24);
  background: linear-gradient(155deg, #0f1b2d 0%, #0b1322 58%, #0d222f 100%);
  color: #f8fafc;
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.08),
    0 10px 28px -8px rgba(11, 19, 34, 0.32);
}

.ms-post-cta-card.enterprise::before {
  content: "";
  position: absolute;
  inset: 0;
  background: radial-gradient(ellipse 75% 60% at 92% 0%, rgba(45, 212, 191, 0.2), transparent 68%);
  pointer-events: none;
}

.ms-post-cta-card.enterprise:hover {
  border-color: rgba(45, 212, 191, 0.45);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.12),
    0 14px 32px -8px rgba(11, 19, 34, 0.42);
}

.ms-post-cta-card.enterprise > * {
  position: relative;
  z-index: 1;
}

/* Header & Badges */
.ms-cta-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 12px;
}

.ms-cta-eyebrow-group {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.ms-cta-icon-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  flex-shrink: 0;
  color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 75%, transparent);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 22%, transparent);
}

.ms-post-cta-card.enterprise .ms-cta-icon-badge {
  color: #5eead4;
  background: rgba(45, 212, 191, 0.14);
  border-color: rgba(45, 212, 191, 0.28);
}

.ms-cta-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--vp-c-brand-1);
  white-space: nowrap;
}

.ms-post-cta-card.enterprise .ms-cta-eyebrow {
  color: #5eead4;
}

.ms-cta-pill {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.03em;
  padding: 2px 7px;
  border-radius: 999px;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  white-space: nowrap;
}

.ms-post-cta-card.enterprise .ms-cta-pill {
  color: #cbd5e1;
  background: rgba(255, 255, 255, 0.07);
  border-color: rgba(255, 255, 255, 0.14);
}

/* Typography */
.ms-post-cta-card h3 {
  font-size: 1.08rem;
  font-weight: 700;
  line-height: 1.3;
  letter-spacing: -0.015em;
  margin: 0 0 8px;
  color: var(--vp-c-text-1);
  text-wrap: balance;
}

.ms-post-cta-card.enterprise h3 {
  color: #f8fafc;
}

.ms-post-cta-card p {
  font-size: 0.875rem;
  line-height: 1.55;
  color: var(--vp-c-text-2);
  margin: 0 0 14px;
  flex: 1;
  text-wrap: pretty;
}

.ms-post-cta-card.enterprise p {
  color: #94a3b8;
}

/* Mid-section anchors (equal height for aligned button baselines) */
.ms-cta-cli {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  margin-bottom: 14px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background 0.15s ease,
    color 0.15s ease;
}

.ms-cta-cli:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 45%, var(--vp-c-divider));
  color: var(--vp-c-text-1);
}

.ms-cta-cli.copied {
  border-color: var(--ms-tier-beta, var(--vp-c-brand-1));
  color: var(--ms-tier-beta, var(--vp-c-brand-1));
}

.ms-cta-cli-prompt {
  color: var(--vp-c-brand-1);
  font-weight: 700;
  user-select: none;
}

.ms-cta-cli-code {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  background: transparent;
  padding: 0;
  font-size: inherit;
  color: inherit;
}

.ms-cta-cli-copy {
  display: inline-flex;
  align-items: center;
  color: var(--vp-c-text-3);
  transition: color 0.15s ease;
}

.ms-cta-cli:hover .ms-cta-cli-copy,
.ms-cta-cli.copied .ms-cta-cli-copy {
  color: currentColor;
}

.ms-cta-specs {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  margin-bottom: 14px;
  overflow: hidden;
}

.ms-cta-spec-chip {
  display: inline-flex;
  align-items: center;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 500;
  padding: 4px 8px;
  border-radius: 6px;
  color: #cbd5e1;
  background: rgba(255, 255, 255, 0.06);
  border: 1px solid rgba(255, 255, 255, 0.11);
  white-space: nowrap;
}

/* Action Buttons — Equal 2-Column Single Row */
.ms-cta-actions {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.ms-cta-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  transition:
    border-color 0.15s ease,
    color 0.15s ease,
    background 0.15s ease,
    transform 0.15s ease,
    box-shadow 0.15s ease;
}

.ms-btn-arrow,
.ms-btn-arrow-diag {
  transition: transform 0.15s ease;
}

.ms-cta-btn:hover .ms-btn-arrow {
  transform: translateX(2px);
}

.ms-cta-btn:hover .ms-btn-arrow-diag {
  transform: translate(1.5px, -1.5px);
}

/* Community Buttons */
.ms-post-cta-card.community .ms-cta-btn.primary {
  border: 1px solid var(--vp-c-brand-1);
  background: var(--vp-c-brand-1);
  color: #fff;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.12);
}

.ms-post-cta-card.community .ms-cta-btn.primary:hover {
  filter: brightness(1.07);
  color: #fff;
}

.ms-post-cta-card.community .ms-cta-btn.secondary {
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.ms-post-cta-card.community .ms-cta-btn.secondary:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
  background: var(--vp-c-bg);
}

/* Enterprise High-Contrast Buttons */
.ms-post-cta-card.enterprise .ms-cta-btn.primary {
  border: 1px solid #f8fafc;
  background: #f8fafc;
  color: #0b1322;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
}

.ms-post-cta-card.enterprise .ms-cta-btn.primary:hover {
  background: #ffffff;
  color: #0b1322;
  box-shadow: 0 4px 12px rgba(45, 212, 191, 0.22);
}

.ms-post-cta-card.enterprise .ms-cta-btn.secondary {
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(255, 255, 255, 0.07);
  color: #e2e8f0;
}

.ms-post-cta-card.enterprise .ms-cta-btn.secondary:hover {
  border-color: rgba(94, 234, 212, 0.55);
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
}

/* ── Minimalist Single-Row Share Strip ───────────────────── */
.ms-share-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px 2px;
  border-top: 1px solid var(--vp-c-divider);
  border-bottom: 1px solid var(--vp-c-divider);
  margin-bottom: 24px;
}

.ms-share-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  letter-spacing: 0.01em;
}

.ms-share-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.ms-share-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  font-size: 12px;
  font-weight: 600;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
  transition:
    border-color 0.15s ease,
    color 0.15s ease,
    background 0.15s ease;
}

.ms-share-btn:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 50%, var(--vp-c-divider));
  color: var(--vp-c-brand-1);
  background: var(--vp-c-bg-soft);
}

.ms-share-btn.copied {
  border-color: var(--ms-tier-beta, var(--vp-c-brand-1));
  color: var(--ms-tier-beta, var(--vp-c-brand-1));
  background: var(--ms-tier-beta-bg, var(--vp-c-brand-soft));
}

.ms-social-icon {
  flex-shrink: 0;
  opacity: 0.85;
}

/* ── Post Navigation ─────────────────────────────────────── */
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
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  text-decoration: none;
  transition:
    border-color 0.15s ease,
    box-shadow 0.15s ease;
}

.ms-post-nav-card:hover {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 4px 12px -4px rgba(15, 23, 42, 0.06);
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

  .ms-share-bar {
    flex-direction: column;
    align-items: flex-start;
  }
}

@media (max-width: 400px) {
  .ms-cta-actions {
    grid-template-columns: 1fr;
  }
}
</style>
