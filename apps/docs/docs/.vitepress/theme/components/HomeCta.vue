<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { isPricingEnabled } from "../data/feature-flags";
import type { IconName } from "../data/icons";
import { useWorkbenchUrls } from "../util/network";
import MsIcon from "./MsIcon.vue";
import WaitlistCapture from "./WaitlistCapture.vue";

const { editorUrl, studioUrl } = useWorkbenchUrls();

const pillars: { icon: IconName; title: string; body: string }[] = [
  {
    icon: "code",
    title: "Open-core architecture",
    body: "AGPL-3.0 core compiler & solvers, with OEM & Enterprise editions.",
  },
  {
    icon: "cpu",
    title: "Offline & air-gapped ready",
    body: "Run locally in WASM/CLI or deploy offline Ed25519-licensed appliances.",
  },
  { icon: "layers", title: "Standards first", body: "FMI, SSP, SysML v2, STEP, and ReqIF interchange." },
];
</script>

<template>
  <section class="ms-section home-cta">
    <div class="ms-container">
      <div class="cta-divider" aria-hidden="true"></div>
      <div class="pillars">
        <div v-for="p in pillars" :key="p.title" class="pillar">
          <span class="pillar-icon"><MsIcon :name="p.icon" :size="22" :duotone="true" /></span>
          <div>
            <h3>{{ p.title }}</h3>
            <p>{{ p.body }}</p>
          </div>
        </div>
      </div>

      <div class="ms-cta">
        <div>
          <h2>Start building your digital thread today</h2>
          <p>
            Free AGPL-3.0 Community Edition. Try it in the browser in seconds<template v-if="isPricingEnabled">, install the CLI, or explore Enterprise
            plans</template><template v-else> or install the CLI</template>.
          </p>
        </div>
        <div class="cta-right">
          <div class="ms-cta-actions">
            <a class="ms-btn ms-btn-lg ms-btn-brand" href="/guide/getting-started">
              Get started <MsIcon name="arrowRight" :size="16" :stroke="2" />
            </a>
            <a
              class="ms-btn ms-btn-lg ms-btn-ghost"
              :href="editorUrl"
              target="_blank"
              rel="noopener noreferrer"
            >
              <MsIcon name="play" :size="16" /> ModelScript Editor
            </a>
            <a
              class="ms-btn ms-btn-lg ms-btn-ghost cta-star-btn"
              href="https://github.com/modelscript/modelscript"
              target="_blank"
              rel="noopener noreferrer"
            >
              <svg
                class="cta-star-icon"
                width="16"
                height="16"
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
              Star on GitHub
            </a>
          </div>
          <nav class="cta-links" aria-label="More ways to get started">
            <a :href="studioUrl" target="_blank" rel="noopener noreferrer">ModelScript Studio</a>
            <a v-if="isPricingEnabled" href="/pricing">Plans &amp; Pricing</a>
          </nav>
        </div>
      </div>

      <div class="ms-cta-waitlist">
        <div class="ms-cta-waitlist-copy">
          <h3>Get early access to ModelScript Network &amp; release updates</h3>
          <p>Drop your work or academic email and a non-confidential summary of your primary domain — we send invite codes to modelscript.net continuously (<a href="/privacy">Privacy Policy</a>).</p>
        </div>
        <WaitlistCapture
          mode="inline"
          source="home-cta"
          default-plan="early-access"
          submit-label="Request Early Access"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.home-cta {
  position: relative;
  padding-top: 0;
  padding-bottom: 0;
}

.cta-divider {
  width: 100%;
  height: 1px;
  background: linear-gradient(
    90deg,
    transparent 0%,
    var(--vp-c-divider) 15%,
    var(--vp-c-divider) 85%,
    transparent 100%
  );
  margin-bottom: 56px;
}

.pillars {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 18px;
  margin-bottom: 48px;
}

.pillar {
  display: flex;
  align-items: flex-start;
  gap: 16px;
  padding: 20px 22px;
  border-radius: 16px;
  border: 1px solid var(--vp-c-divider);
  background: linear-gradient(180deg, var(--vp-c-bg-soft), var(--vp-c-bg));
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.05);
}

.pillar-icon {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 46px;
  height: 46px;
  border-radius: 13px;
  color: var(--vp-c-brand-1);
  background:
    radial-gradient(circle at 25% 20%, rgba(34, 211, 238, 0.24), transparent 68%),
    radial-gradient(circle at 80% 85%, rgba(129, 140, 248, 0.18), transparent 68%), var(--vp-c-brand-soft);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 34%, transparent);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.16),
    0 8px 18px -8px rgba(6, 182, 212, 0.4);
}

.pillar h3 {
  margin: 2px 0 4px;
  font-size: var(--text-md);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
}

.pillar p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-base);
  color: var(--vp-c-text-2);
}

.cta-right {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 14px;
}

.cta-links {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 20px;
  font-size: 0.9rem;
}

.cta-links a {
  color: var(--vp-c-text-2);
  text-decoration: none;
  border-bottom: 1px solid transparent;
  transition:
    color 0.2s,
    border-color 0.2s;
}

.cta-links a:hover,
.cta-links a:focus-visible {
  color: var(--vp-c-brand-1);
  border-bottom-color: currentColor;
}

.cta-star-icon {
  color: #f59e0b;
  fill: rgba(245, 158, 11, 0.2);
  flex-shrink: 0;
  transition:
    fill 0.18s ease,
    transform 0.18s ease;
}

.cta-star-btn:hover .cta-star-icon {
  fill: #f59e0b;
  transform: scale(1.1);
}

.ms-cta-waitlist {
  margin-top: 28px;
  padding: 24px 28px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr);
  gap: 20px;
  align-items: center;
}

.ms-cta-waitlist-copy h3 {
  margin: 0 0 4px;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-cta-waitlist-copy p {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
}

@media (max-width: 1000px) {
  .ms-cta-waitlist {
    grid-template-columns: 1fr;
  }
  .pillars {
    grid-template-columns: repeat(2, 1fr);
  }
  .pillar:last-child {
    grid-column: 1 / -1;
  }
}

@media (max-width: 768px) {
  .cta-divider {
    margin-bottom: 40px;
  }
  .pillars {
    grid-template-columns: 1fr;
  }
}
</style>
