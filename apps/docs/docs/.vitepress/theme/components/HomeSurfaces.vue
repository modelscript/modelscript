<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, defineAsyncComponent } from "vue";
import { isHomeEditorInstallEnabled } from "../data/feature-flags";
import type { IconName } from "../data/icons";
import { METRICS } from "../data/metrics";
import { type Tone, toneStyle } from "../data/tones";
import { useI18n } from "../i18n";
import { useWorkbenchUrls } from "../util/network";
import MsIcon from "./MsIcon.vue";

const { isRtl, t } = useI18n();

const HomeVsCode = isHomeEditorInstallEnabled
  ? defineAsyncComponent(() => import("./HomeVsCode.vue"))
  : null;

type SurfaceId = "ide" | "cli" | "api";

interface Surface {
  id: SurfaceId;
  icon: IconName;
  tone: Tone;
  title: string;
  body: string;
  cta: string;
  link: string;
  tag?: string;
  target?: string;
}

const { studioUrl } = useWorkbenchUrls();

const surfaces = computed<Surface[]>(() =>
  isRtl.value
    ? [
        {
          id: "ide",
          icon: "layers",
          tone: ["indigo", "cyan"],
          title: "بيئة التطوير (IDE)",
          body: `صمّم النماذج واستعرض المخططات والنماذج ثلاثية الأبعاد، وتتبّع الروابط عبر اللغات، وشغّل المحاكاة والتحقق الرسمي محلياً في المتصفح أو VS Code دون أي برمجيات وسيطة.`,
          cta: "افتح الاستوديو",
          link: studioUrl.value,
          tag: "ويب وVS Code",
          target: "_blank",
        },
        {
          id: "cli",
          icon: "terminal",
          tone: ["cyan", "emerald"],
          title: "سطر الأوامر (CLI)",
          body: "أداة msx محلياً وفي CI/CD للترجمة والمحاكاة، وبوابات التحقق الرسمي، وفحص الخيط الرقمي، وتصدير FMU/STEP وبناء بيانات RLVR.",
          cta: "مرجع CLI",
          link: "/cli/overview",
          tag: "محلي وCI",
        },
        {
          id: "api",
          icon: "sparkles",
          tone: ["violet", "cyan"],
          title: "واجهة البرمجة (API)",
          body: `وسّع العمل المحلي إلى برمجيات وسيطة اختيارية: رسم المعرفة بـ SPARQL 1.1 وGraphQL، والاستدلال بـ OWL 2 وSHACL، واستيعاب البيانات غير المهيكلة، و${METRICS.mcpTools} أداة MCP.`,
          cta: "توثيق الواجهة والذكاء",
          link: "/guide/ai-agents",
          tag: `Graph · REST · ${METRICS.mcpTools} MCP`,
        },
      ]
    : [
        {
          id: "ide",
          icon: "layers",
          tone: ["indigo", "cyan"],
          title: "IDE (Browser & VS Code)",
          body: `Author models across ${METRICS.engineeringLanguages} formats, inspect schematics and 3D CAD, trace cross-language links, and debug simulations—Web-native in your browser or locally in VS Code with zero middleware.`,
          cta: "Launch Studio IDE",
          link: studioUrl.value,
          tag: "Web-native · Local",
          target: "_blank",
        },
        {
          id: "cli",
          icon: "terminal",
          tone: ["cyan", "emerald"],
          title: "CLI (msx & CI/CD)",
          body: "Compile, simulate, run formal verification gates, check digital-thread consistency on PRs, export FMU/STEP/SARIF, and drive 4-gate dataset and RLVR pipelines from any terminal.",
          cta: "CLI reference",
          link: "/cli/overview",
          tag: "Local & CI",
        },
        {
          id: "api",
          icon: "sparkles",
          tone: ["violet", "cyan"],
          title: "API (Graph, REST & MCP)",
          body: `Scale local workflows into optional middleware: GraphQL and SPARQL 1.1 digital-thread graphs, OWL 2 / SHACL reasoning, unstructured-to-formal ingestion, SysML v2 REST, and ${METRICS.mcpTools} MCP tools.`,
          cta: "API & Agent docs",
          link: "/guide/ai-agents",
          tag: `Graph · REST · ${METRICS.mcpTools} MCP`,
        },
      ],
);
</script>

<template>
  <section class="ms-section home-surfaces">
    <div class="ms-container">
      <header class="ms-section-head">
        <span class="ms-eyebrow">{{ t("surf.eyebrow") }}</span>
        <h2 class="ms-h2">{{ t("surf.title") }}</h2>
        <p class="ms-lead">{{ t("surf.lead") }}</p>
      </header>

      <div class="surf-grid">
        <a
          v-for="s in surfaces"
          :key="s.title"
          :href="s.link"
          :target="s.target"
          :rel="s.target === '_blank' ? 'noopener noreferrer' : undefined"
          class="surf-card"
          :style="toneStyle(s.tone)"
        >
          <div class="ms-schematic surf-schematic" aria-hidden="true">
            <svg viewBox="0 0 280 100" fill="none" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
              <!-- 1. IDE: activity bar, block diagram, debugger console, plot -->
              <template v-if="s.id === 'ide'">
                <rect class="sx-ink-f" x="16" y="10" width="248" height="80" rx="7" />
                <path class="sx-ink" d="M40 10 V90 M176 10 V90" />
                <rect class="sx-pf" x="23" y="20" width="10" height="10" rx="2.5" />
                <rect class="sx-ink-f" x="23" y="36" width="10" height="10" rx="2.5" />
                <rect class="sx-ink-f" x="23" y="52" width="10" height="10" rx="2.5" />
                <path class="sx-p" d="M86 33 H104 M144 33 H153" stroke-width="1.5" />
                <path class="sx-a" d="M160 40 V54 H69 V44" stroke-dasharray="2.5 2" />
                <rect class="sx-pf" x="52" y="22" width="34" height="22" rx="4" />
                <text class="sx-mono sx-tp" x="69" y="36.5" text-anchor="middle">PID</text>
                <rect class="sx-pf" x="104" y="22" width="40" height="22" rx="4" />
                <text class="sx-mono sx-tp" x="124" y="36.5" text-anchor="middle">Plant</text>
                <circle class="sx-af sx-glow" cx="160" cy="33" r="7" />
                <rect class="sx-ink-f" x="52" y="64" width="114" height="16" rx="3" />
                <circle class="sx-ad" cx="60" cy="72" r="2.2" />
                <text class="sx-mono" x="66" y="75" style="font-size: 8px">t = 0.42 s · 18 eqs</text>
                <path class="sx-a" d="M186 78 C206 64 228 52 254 50" stroke-dasharray="2.5 2" />
                <path class="sx-p" d="M186 74 L202 42 L218 58 L236 30 L254 44" stroke-width="1.75" />
              </template>

              <!-- 2. CLI & CI pipeline -->
              <template v-else-if="s.id === 'cli'">
                <path class="sx-ink" d="M86 48 H101 M182 48 H197" />
                <polygon class="sx-ink-d" points="105,48 100,45 100,51" />
                <polygon class="sx-ink-d" points="201,48 196,45 196,51" />
                <rect class="sx-pf" x="16" y="28" width="70" height="40" rx="6" />
                <text class="sx-mono sx-tp" x="25" y="45">msx lint</text>
                <text class="sx-label" x="25" y="58">0 errors</text>
                <rect class="sx-pf" x="106" y="28" width="76" height="40" rx="6" />
                <text class="sx-mono sx-tp" x="115" y="45">msx verify</text>
                <text class="sx-label" x="115" y="58">STL · IEEE</text>
                <rect class="sx-af sx-glow" x="202" y="28" width="62" height="40" rx="6" />
                <text class="sx-mono sx-ta" x="211" y="45">✓ SARIF</text>
                <text class="sx-label" x="211" y="58">FMI 3.0</text>
              </template>

              <!-- 3. API: Graph, REST & MCP -->
              <template v-else>
                <path class="sx-a" d="M92 40 H184" stroke-width="1.6" stroke-dasharray="3 2" />
                <polygon class="sx-ad" points="188,40 182,36.5 182,43.5" />
                <text class="sx-mono sx-ta" x="139" y="33" text-anchor="middle">SPARQL · MCP</text>
                <path class="sx-p" d="M188 60 H96" stroke-width="1.6" />
                <polygon class="sx-pd" points="92,60 98,56.5 98,63.5" />
                <text class="sx-mono sx-tp" x="139" y="74" text-anchor="middle">Graph · proof</text>
                <rect class="sx-pf" x="18" y="25" width="72" height="50" rx="8" />
                <text class="sx-label sx-tp" x="54" y="47" text-anchor="middle">Client / AI</text>
                <text class="sx-label" x="54" y="60" text-anchor="middle" style="font-size: 8px">REST · GraphQL</text>
                <rect class="sx-af sx-glow" x="190" y="25" width="72" height="50" rx="8" />
                <text class="sx-label sx-ta" x="226" y="47" text-anchor="middle">ModelScript</text>
                <text class="sx-label" x="226" y="60" text-anchor="middle" style="font-size: 8px">{{ METRICS.mcpTools }} tools</text>
              </template>
            </svg>
          </div>

          <div class="surf-top">
            <span class="surf-icon ms-tone-tile"><MsIcon :name="s.icon" :size="20" :duotone="true" /></span>
            <span v-if="s.tag" class="surf-tag">{{ s.tag }}</span>
          </div>
          <h3>{{ s.title }}</h3>
          <p>{{ s.body }}</p>
          <span class="surf-cta">{{ s.cta }} <MsIcon name="arrowRight" :size="14" :stroke="2" /></span>
        </a>
      </div>

      <HomeVsCode v-if="HomeVsCode" embedded />
    </div>
  </section>
</template>

<style scoped>
.surf-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 18px;
}

.surf-card {
  display: flex;
  flex-direction: column;
  padding: 22px;
  border-radius: 18px;
  border: 1px solid var(--vp-c-divider);
  background: linear-gradient(180deg, var(--vp-c-bg-soft), var(--vp-c-bg));
  text-decoration: none;
  color: inherit;
  transition:
    transform 0.25s ease,
    border-color 0.25s ease,
    box-shadow 0.25s ease;
}

.surf-card:hover {
  transform: translateY(-4px);
  border-color: color-mix(in srgb, var(--tone-p) 45%, transparent);
  box-shadow: 0 24px 48px -28px color-mix(in srgb, var(--tone-p) 45%, transparent);
}

.surf-schematic {
  aspect-ratio: 280 / 100;
  margin-bottom: 16px;
}

.surf-card:hover .surf-schematic {
  border-color: color-mix(in srgb, var(--tone-p) 38%, transparent);
}

.surf-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.surf-icon {
  width: 38px;
  height: 38px;
  border-radius: 10px;
}

.surf-tag {
  padding: 3px 10px;
  border-radius: 999px;
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--tone-p);
  background: color-mix(in srgb, var(--tone-p) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--tone-p) 35%, transparent);
}

.surf-card h3 {
  margin: 14px 0 6px;
  font-size: var(--text-lg);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
}

.surf-card p {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-base);
  color: var(--vp-c-text-2);
}

.surf-cta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: auto;
  padding-top: 18px;
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-brand-1);
  transition: gap 0.2s;
}

.surf-card:hover .surf-cta {
  gap: 10px;
}

@media (max-width: 960px) {
  .surf-grid {
    grid-template-columns: repeat(2, 1fr);
  }
}

@media (max-width: 560px) {
  .surf-grid {
    grid-template-columns: 1fr;
  }
}
</style>
