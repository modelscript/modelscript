<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { isPricingEnabled } from "../data/feature-flags";
import { useWorkbenchUrls } from "../util/network";
import MsIcon from "./MsIcon.vue";
import WaitlistCapture from "./WaitlistCapture.vue";

withDefaults(
  defineProps<{
    showStartPanel?: boolean;
  }>(),
  {
    showStartPanel: true,
  },
);

const { editorUrl, studioUrl } = useWorkbenchUrls();
</script>

<template>
  <section class="ms-section home-cta">
    <div class="ms-container">
      <div class="cta-divider" aria-hidden="true"></div>

      <div v-if="showStartPanel" class="ms-cta">
        <div>
          <h2>Start modeling in seconds</h2>
          <p>
            Free and open source under AGPL-3.0. Open the Editor in your browser, install the CLI, or add ModelScript to
            VS Code. No account needed.
          </p>
        </div>
        <div class="cta-right">
          <div class="ms-cta-actions">
            <a class="ms-btn ms-btn-lg ms-btn-brand" :href="editorUrl" target="_blank" rel="noopener noreferrer">
              Try it in your browser <MsIcon name="arrow-up-right" :size="16" :stroke="2" />
            </a>
            <a class="ms-btn ms-btn-lg ms-btn-ghost" href="/guide/getting-started">
              Read the quickstart <MsIcon name="arrowRight" :size="16" :stroke="2" />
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
            <a v-if="isPricingEnabled" href="/pricing">Plans &amp; pricing</a>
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
          submit-label="Request early access"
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

.cta-links a:hover {
  color: var(--vp-c-text-1);
  border-bottom-color: var(--vp-c-text-2);
}

.cta-links a:focus-visible {
  outline: 2px solid var(--ms-focus-border);
  outline-offset: 2px;
  border-radius: 3px;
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
  padding: 24px 28px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 14px;
  background: var(--vp-c-bg-soft);
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.35fr);
  gap: 20px;
  align-items: center;
}

.ms-cta + .ms-cta-waitlist {
  margin-top: 28px;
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
}

@media (max-width: 768px) {
  .cta-divider {
    margin-bottom: 40px;
  }
  .cta-links a {
    min-height: 40px;
    display: inline-flex;
    align-items: center;
  }
}
</style>
