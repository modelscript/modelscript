<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script lang="ts">
import { ref } from "vue";

const CACHE_TTL_MS = 10 * 60 * 1000;
/**
 * Below this threshold the navbar shows a plain GitHub icon. A small public star count
 * reads as negative social proof, so the badge only appears once the number helps.
 */
const MIN_STARS_TO_DISPLAY = 500;
const starCache = new Map<string, ReturnType<typeof ref<number | null>>>();
const inFlight = new Map<string, Promise<void>>();

function getRepoSlug(url: string): string | null {
  const match = url.match(/^https?:\/\/github\.com\/([^/]+\/[^/?#]+)\/?$/i);
  return match ? match[1] : null;
}

function useGitHubStars(repo: string) {
  let starsRef = starCache.get(repo);
  if (!starsRef) {
    starsRef = ref<number | null>(null);
    starCache.set(repo, starsRef);
  }

  if (typeof window !== "undefined" && starsRef.value === null && !inFlight.has(repo)) {
    const storageKey = `ms-gh-stars:${repo}`;
    try {
      const cached = sessionStorage.getItem(storageKey);
      if (cached) {
        const parsed = JSON.parse(cached) as { count: number; ts: number };
        if (typeof parsed.count === "number" && Date.now() - parsed.ts < CACHE_TTL_MS) {
          starsRef.value = parsed.count;
          return starsRef;
        }
      }
    } catch {
      // Ignore storage access errors in private/restricted browsers
    }

    const req = fetch(`https://api.github.com/repos/${repo}`, {
      headers: { Accept: "application/vnd.github+json" },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { stargazers_count?: unknown } | null) => {
        if (data && typeof data.stargazers_count === "number") {
          starsRef!.value = data.stargazers_count;
          try {
            sessionStorage.setItem(
              storageKey,
              JSON.stringify({ count: data.stargazers_count, ts: Date.now() }),
            );
          } catch {
            // Ignore quota/storage errors
          }
        }
      })
      .catch(() => {
        // Silently degrade to icon-only when offline or rate-limited
      })
      .finally(() => {
        inFlight.delete(repo);
      });

    inFlight.set(repo, req);
  }

  return starsRef;
}

function formatStarCount(count: number): string {
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(count);
}
</script>

<script lang="ts" setup>
import type { DefaultTheme } from "vitepress/theme";
import { computed, nextTick, onMounted, ref } from "vue";

const props = defineProps<{
  icon: DefaultTheme.SocialLinkIcon;
  link: string;
  ariaLabel?: string;
}>();

const el = ref<HTMLAnchorElement>();
const isGitHub = computed(() => props.icon === "github");
const isSocialGroupStart = computed(() => props.icon === "x");
const repoSlug = computed(() => (isGitHub.value ? getRepoSlug(props.link) : null));
const starCount = ref<number | null>(null);

const formattedStars = computed(() =>
  starCount.value !== null && starCount.value >= MIN_STARS_TO_DISPLAY ? formatStarCount(starCount.value) : null,
);

const resolvedAriaLabel = computed(() => {
  const base = props.ariaLabel ?? (typeof props.icon === "string" ? props.icon : "");
  if (formattedStars.value !== null) {
    return `${base} (${formattedStars.value} stars)`;
  }
  return base;
});

const svg = computed(() => {
  if (typeof props.icon === "object") return props.icon.svg;
  return `<span class="vpi-social-${props.icon}"></span>`;
});

onMounted(async () => {
  if (repoSlug.value) {
    const shared = useGitHubStars(repoSlug.value);
    starCount.value = shared.value;
    // Sync when the shared fetch resolves
    const pending = inFlight.get(repoSlug.value);
    if (pending) {
      pending.then(() => {
        starCount.value = shared.value;
      });
    }
    return;
  }

  await nextTick();
  const span = el.value?.children[0];
  if (
    span instanceof HTMLElement &&
    span.className.startsWith("vpi-social-") &&
    (getComputedStyle(span).maskImage || getComputedStyle(span).webkitMaskImage) === "none"
  ) {
    span.style.setProperty("--icon", `url('https://api.iconify.design/simple-icons/${props.icon}.svg')`);
  }
});
</script>

<template>
  <a
    v-if="isGitHub"
    ref="el"
    class="VPSocialLink no-icon ms-github-social"
    :class="{ 'has-stars': formattedStars !== null }"
    :href="link"
    :aria-label="resolvedAriaLabel"
    target="_blank"
    rel="noopener"
  >
    <svg
      class="ms-github-logo"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path
        d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
      />
    </svg>
    <span v-if="formattedStars !== null" class="ms-github-stars">
      <svg
        class="ms-github-star-icon"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
      </svg>
      <span class="ms-github-star-count">{{ formattedStars }}</span>
    </span>
  </a>

  <a
    v-else
    ref="el"
    class="VPSocialLink no-icon"
    :class="{ 'ms-social-group-start': isSocialGroupStart }"
    :href="link"
    :aria-label="resolvedAriaLabel"
    target="_blank"
    rel="noopener"
    v-html="svg"
  ></a>
</template>

<style scoped>
.VPSocialLink {
  display: flex;
  justify-content: center;
  align-items: center;
  width: 32px;
  height: 32px;
  border-radius: 8px;
  color: var(--vp-c-text-2);
  transition:
    color 0.2s ease,
    background-color 0.2s ease;
}

.VPSocialLink:hover {
  color: var(--vp-c-text-1);
  background-color: color-mix(in srgb, var(--vp-c-text-1) 8%, transparent);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  box-shadow: inset 0 1px 0 color-mix(in srgb, var(--vp-c-text-1) 8%, transparent);
}

.VPSocialLink.ms-social-group-start:not(:first-child) {
  position: relative;
  margin-left: 15px;
}

.VPSocialLink.ms-social-group-start:not(:first-child)::before {
  content: "";
  position: absolute;
  left: -9px;
  top: 50%;
  transform: translateY(-50%);
  width: 1px;
  height: 16px;
  background-color: var(--vp-c-border);
  pointer-events: none;
}

.VPSocialLink > :deep(svg),
.VPSocialLink > :deep([class^="vpi-social-"]) {
  width: 18px;
  height: 18px;
  fill: currentColor;
}

.ms-github-social.has-stars {
  width: auto;
  height: 30px;
  padding: 0 10px 0 8px;
  margin-right: 4px;
  gap: 5px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-border);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 80%, transparent);
  transition:
    color 0.2s ease,
    border-color 0.2s ease,
    background-color 0.2s ease;
}

.ms-github-social.has-stars:hover {
  border-color: color-mix(in srgb, #f59e0b 55%, var(--vp-c-divider));
  background: color-mix(in srgb, #f59e0b 8%, var(--vp-c-bg-soft));
}

.ms-github-social.has-stars .ms-github-logo {
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}

.ms-github-stars {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-text-1);
}

.ms-github-star-icon {
  width: 12px !important;
  height: 12px !important;
  color: #f59e0b;
  fill: rgba(245, 158, 11, 0.25) !important;
  flex-shrink: 0;
  transition:
    fill 0.18s ease,
    transform 0.18s ease;
}

.ms-github-social:hover .ms-github-star-icon {
  fill: #f59e0b !important;
  transform: scale(1.08);
}
</style>
