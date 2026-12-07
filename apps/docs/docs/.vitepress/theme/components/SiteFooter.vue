<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { useData } from "vitepress";
import { useSidebar } from "vitepress/theme";

const { frontmatter } = useData();
const { hasSidebar } = useSidebar();

const legalLinks = [
  { label: "Trademark Policy", href: "/trademark" },
  { label: "Terms", href: "/terms" },
  { label: "Privacy", href: "/privacy" },
  { label: "Cookies", href: "/cookies" },
  { label: "Security", href: "/security" },
] as const;
</script>

<template>
  <footer
    v-if="frontmatter.footer !== false"
    class="ms-site-footer"
    :class="{ 'has-sidebar': hasSidebar }"
  >
    <!-- Oversized cropped ModelScript MS corner watermark -->
    <div class="ms-footer-watermark" aria-hidden="true">
      <svg
        viewBox="0 0 100 100"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        class="ms-footer-watermark-svg"
      >
        <defs>
          <mask id="ms-footer-watermark-cutout">
            <rect width="100" height="100" fill="white" />
            <g transform="translate(26.5 52) scale(3.05 3.3) translate(-6.5 -11.5)">
              <path
                d="M6.5 23V11.5h2.7l2.9 6.8 2.9-6.8h2.7V23h-2.3v-7.4l-2.4 5.6h-1.8l-2.4-5.6V23H6.5zm13.2-2.6 2-.9c.4 1 1.2 1.6 2.3 1.6 1 0 1.6-.4 1.6-1.1 0-.7-.5-1.1-1.9-1.5l-.8-.2c-2-.6-3.1-1.6-3.1-3.4 0-2 1.6-3.5 3.8-3.5 1.8 0 3.2.8 3.9 2.3l-1.9 1c-.4-.8-1.1-1.2-2-1.2-.9 0-1.5.4-1.5 1.1 0 .6.4 1 1.7 1.3l.9.3c2.1.6 3.3 1.6 3.3 3.5 0 2.1-1.6 3.6-4.1 3.6-2.2 0-3.7-1-4.2-2.9z"
                fill="black"
              />
            </g>
          </mask>
        </defs>
        <rect
          width="100"
          height="100"
          rx="10"
          fill="currentColor"
          mask="url(#ms-footer-watermark-cutout)"
        />
      </svg>
    </div>

    <div class="ms-footer-inner">
      <!-- Top band: asymmetric editorial split -->
      <div class="ms-footer-top">
        <div class="ms-footer-brand">
          <a href="/" class="ms-footer-mark" aria-label="ModelScript home">
            <svg
              viewBox="0 0 100 100"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
              aria-hidden="true"
            >
              <defs>
                <mask id="ms-footer-mark-cutout">
                  <rect width="100" height="100" fill="white" />
                  <g transform="translate(26.5 52) scale(3.05 3.3) translate(-6.5 -11.5)">
                    <path
                      d="M6.5 23V11.5h2.7l2.9 6.8 2.9-6.8h2.7V23h-2.3v-7.4l-2.4 5.6h-1.8l-2.4-5.6V23H6.5zm13.2-2.6 2-.9c.4 1 1.2 1.6 2.3 1.6 1 0 1.6-.4 1.6-1.1 0-.7-.5-1.1-1.9-1.5l-.8-.2c-2-.6-3.1-1.6-3.1-3.4 0-2 1.6-3.5 3.8-3.5 1.8 0 3.2.8 3.9 2.3l-1.9 1c-.4-.8-1.1-1.2-2-1.2-.9 0-1.5.4-1.5 1.1 0 .6.4 1 1.7 1.3l.9.3c2.1.6 3.3 1.6 3.3 3.5 0 2.1-1.6 3.6-4.1 3.6-2.2 0-3.7-1-4.2-2.9z"
                      fill="black"
                    />
                  </g>
                </mask>
              </defs>
              <rect
                width="100"
                height="100"
                rx="12"
                fill="currentColor"
                mask="url(#ms-footer-mark-cutout)"
              />
            </svg>
          </a>
          <div class="ms-footer-lead">
            <p class="ms-footer-tagline">
              Democratizing digital engineering and physical AI — from requirements to hardware.
            </p>
            <p class="ms-footer-license">
              Open-Core under the GNU AGPL v3 License; Enterprise Edition (ee/) under the ModelScript Enterprise License.
            </p>
          </div>
        </div>

        <nav class="ms-footer-nav" aria-label="Legal">
          <a
            v-for="link in legalLinks"
            :key="link.href"
            :href="link.href"
            class="ms-footer-link"
          >
            {{ link.label }}
          </a>
        </nav>
      </div>

      <!-- Bottom band: hairline divider, copyright, and trademark notice -->
      <div class="ms-footer-bottom">
        <p class="ms-footer-copyright">
          Copyright © 2025-2026 Mohamad Omar Nachawati and ModelScript Contributors.
        </p>
        <p class="ms-footer-disclaimer">
          Third-party product and format names are trademarks of their respective owners, used solely to indicate compatibility; ModelScript is an independent project not affiliated with or endorsed by any third-party vendor.
        </p>
      </div>
    </div>
  </footer>
</template>

<style scoped>
.ms-site-footer {
  position: relative;
  z-index: var(--vp-z-index-footer);
  overflow: hidden;
  isolation: isolate;
  border-top: 1px solid var(--vp-c-divider);
  background: var(--ms-surface-footer);
}

/* Subtle architectural top hairline accent */
.ms-site-footer::before {
  content: "";
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 1px;
  background: linear-gradient(
    90deg,
    transparent 8%,
    rgba(20, 184, 166, 0.22) 38%,
    rgba(99, 102, 241, 0.22) 62%,
    transparent 92%
  );
  pointer-events: none;
}

.dark .ms-site-footer::before {
  background: linear-gradient(
    90deg,
    transparent 8%,
    rgba(34, 211, 238, 0.26) 38%,
    rgba(129, 140, 248, 0.26) 62%,
    transparent 92%
  );
}

.ms-site-footer.has-sidebar {
  display: none;
}

.ms-footer-inner {
  position: relative;
  z-index: 1;
  max-width: 1152px;
  margin: 0 auto;
  padding: 48px 32px 40px;
}

/* ── Oversized washed-out corner watermark ── */
.ms-footer-watermark {
  position: absolute;
  right: max(16px, calc((100% - 1152px) / 2 - 8px));
  bottom: -48px;
  width: 200px;
  height: 200px;
  color: var(--vp-c-text-1);
  opacity: 0.04;
  pointer-events: none;
  user-select: none;
  z-index: 0;
  -webkit-mask-image: linear-gradient(
    160deg,
    rgba(0, 0, 0, 0.95) 0%,
    rgba(0, 0, 0, 0.45) 65%,
    transparent 100%
  );
  mask-image: linear-gradient(
    160deg,
    rgba(0, 0, 0, 0.95) 0%,
    rgba(0, 0, 0, 0.45) 65%,
    transparent 100%
  );
}

.dark .ms-footer-watermark {
  opacity: 0.055;
}

.ms-footer-watermark-svg {
  display: block;
  width: 100%;
  height: 100%;
}

/* ── Top asymmetric split ── */
.ms-footer-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 28px 48px;
}

.ms-footer-brand {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  max-width: 640px;
}

.ms-footer-mark {
  display: inline-flex;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  margin-top: 1px;
  color: var(--vp-c-text-1);
  opacity: 0.34;
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.dark .ms-footer-mark {
  opacity: 0.4;
}

.ms-footer-mark:hover,
.ms-footer-mark:focus-visible {
  opacity: 0.85;
  transform: translateY(-0.5px);
}

.ms-footer-mark svg {
  width: 100%;
  height: 100%;
  display: block;
}

.ms-footer-lead {
  min-width: 0;
}

.ms-footer-tagline {
  margin: 0;
  font-size: 14.5px;
  line-height: 1.48;
  font-weight: 600;
  letter-spacing: -0.014em;
  color: var(--vp-c-text-1);
}

.ms-footer-license {
  margin: 6px 0 0;
  font-size: 13px;
  line-height: 1.6;
  font-weight: 400;
  color: var(--vp-c-text-2);
}

/* ── Legal nav ── */
.ms-footer-nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px 20px;
  padding-top: 2px;
  flex-shrink: 0;
}

.ms-footer-link {
  font-size: 13px;
  line-height: 1.5;
  font-weight: 500;
  color: var(--vp-c-text-2);
  text-decoration: none;
  transition: color 0.18s ease;
}

.ms-footer-link:hover,
.ms-footer-link:focus-visible {
  color: var(--vp-c-text-1);
  text-decoration: underline;
  text-underline-offset: 4px;
  text-decoration-color: var(--vp-c-divider);
}

/* ── Bottom legal & copyright band ── */
.ms-footer-bottom {
  position: relative;
  margin-top: 28px;
  padding-top: 20px;
}

/* Fade the divider cleanly before the bottom-right watermark so it never cuts across it */
.ms-footer-bottom::before {
  content: "";
  position: absolute;
  top: 0;
  left: 0;
  right: 224px;
  height: 1px;
  background: linear-gradient(
    90deg,
    var(--vp-c-divider) 0%,
    var(--vp-c-divider) 80%,
    transparent 100%
  );
  pointer-events: none;
}

.ms-footer-copyright {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-text-2);
}

.ms-footer-disclaimer {
  margin: 6px 0 0;
  max-width: 78ch;
  font-size: 12px;
  line-height: 1.6;
  font-weight: 400;
  color: var(--vp-c-text-3);
}

/* ── Responsive ── */
@media (max-width: 860px) {
  .ms-footer-top {
    flex-direction: column;
    gap: 20px;
  }

  .ms-footer-nav {
    justify-content: flex-start;
    padding-top: 0;
    padding-left: 40px;
  }
}

@media (max-width: 640px) {
  .ms-footer-inner {
    padding: 36px 24px 32px;
  }

  .ms-footer-brand {
    gap: 12px;
  }

  .ms-footer-nav {
    padding-left: 0;
    gap: 8px 16px;
  }

  .ms-footer-bottom {
    margin-top: 24px;
    padding-top: 18px;
  }

  .ms-footer-bottom::before {
    right: 148px;
  }

  .ms-footer-watermark {
    right: -14px;
    bottom: -32px;
    width: 152px;
    height: 152px;
  }
}
</style>
