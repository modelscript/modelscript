<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import type { IconName } from "../data/icons";
import { METRICS } from "../data/metrics";
import { useI18n } from "../i18n";
import MsIcon from "./MsIcon.vue";

const { isRtl } = useI18n();

interface StatItem {
  value: string;
  badge: string;
  label: string;
  description: string;
  icon: IconName;
  link: string;
  actionText: string;
  accent: "emerald" | "indigo" | "cyan" | "amber";
  tags?: string[];
  metaLeft?: string;
  metaRight?: string;
}

// High-value, verified claims grounded in compiler architecture and real benchmarks
const stats = computed<StatItem[]>(() =>
  isRtl.value
    ? [
        {
          value: String(METRICS.engineeringLanguages),
          badge: `${METRICS.cleanroomStdlibs} مكتبة قياسية`,
          label: "صيغ هندسية + بيانات غير مهيكلة",
          description:
            "ترجم وحاكِ Modelica وSysML v2 وPSS/E وSTEP وSimulink وSPICE وAspen مع ربط البيانات غير المهيكلة دون تراخيص مقفلة.",
          icon: "layers",
          link: "/languages/overview",
          actionText: "الدليل",
          accent: "emerald",
          tags: [".sysml", ".mo", ".step", ".kicad_pcb", `+${METRICS.engineeringLanguages - 4}`],
        },
        {
          value: `${METRICS.theoryOracles} محكّماً`,
          badge: "تحقق رسمي",
          label: "تحقق رسمي وخيط رقمي",
          description: `${METRICS.lintRulesFormatted} قاعدة تدقيق عبر ${METRICS.lintedLanguages} صيغة، وروابط عبر اللغات، وبراهين Nelson-Oppen SMT وZonotope.`,
          icon: "shield",
          link: "/architecture/theory-coordinator",
          actionText: "المحكّمات",
          accent: "indigo",
          metaLeft: `${METRICS.lintRulesFormatted} قاعدة تدقيق`,
          metaRight: "خيط رقمي + روابط عبر اللغات",
        },
        {
          value: "8×–23×",
          badge: "ذكاء عصبي-رمزي",
          label: "RLVR والبيانات وMCP",
          description: `بيئات RLVR مقاومة للتحايل، ومجموعات بيانات بأربع بوابات، ونماذج SLM محلية و${METRICS.mcpTools} أداة MCP.`,
          icon: "bot",
          link: "/guide/rlvr-and-slm",
          actionText: "RLVR والذكاء",
          accent: "cyan",
          metaLeft: "veRL · TRL · GRPO",
          metaRight: `${METRICS.mcpTools} أداة MCP`,
        },
        {
          value: "صفر وسيط",
          badge: "أصيل للويب",
          label: "محلي أولاً → قابل للتوسع",
          description: "يعمل محلياً في IDE وCLI دون الحاجة لتثبيت برمجيات وسيطة ضخمة، ويتوسع إلى خادم API عند الحاجة.",
          icon: "terminal",
          link: "/guide/installation",
          actionText: "IDE · CLI · API",
          accent: "amber",
          metaLeft: "IDE وCLI محلياً",
          metaRight: "API عند التوسع",
        },
      ]
    : [
        {
          value: String(METRICS.engineeringLanguages),
          badge: `${METRICS.cleanroomStdlibs} Stdlibs`,
          label: "Formats & Unstructured Data",
          description:
            "Compile and simulate Modelica, SysML v2, PSS/E, STEP, Simulink, SPICE & Aspen—plus unstructured specs—without vendor dongles.",
          icon: "layers",
          link: "/languages/overview",
          actionText: "Catalog",
          accent: "emerald",
          tags: [".sysml", ".mo", ".step", ".kicad_pcb", `+${METRICS.engineeringLanguages - 4}`],
        },
        {
          value: `${METRICS.theoryOracles} Oracles`,
          badge: "Formal",
          label: "Verification & Digital Thread",
          description: `${METRICS.lintRulesFormatted} lint rules across ${METRICS.lintedLanguages} formats, cross-language links, Nelson-Oppen SMT & Relational Zonotope proofs.`,
          icon: "shield",
          link: "/architecture/theory-coordinator",
          actionText: "Oracles",
          accent: "indigo",
          metaLeft: `${METRICS.lintRulesFormatted} static lints`,
          metaRight: "Cross-language digital thread",
        },
        {
          value: "8×–23×",
          badge: "Neuro-Symbolic",
          label: "RLVR, Datasets & MCP",
          description: `Anti-hack RLVR rollouts, 4-gate Croissant/Zonotope datasets, local SLMs & ${METRICS.mcpTools} MCP tools.`,
          icon: "bot",
          link: "/guide/rlvr-and-slm",
          actionText: "RLVR & AI",
          accent: "cyan",
          metaLeft: "veRL · TRL · GRPO",
          metaRight: `${METRICS.mcpTools} MCP tools`,
        },
        {
          value: "Zero Middleware",
          badge: "Web-Native",
          label: "Local-First → API Scale",
          description: "Runs locally in your IDE and CLI with no heavy middleware to install, and scales to API middleware when teams need it.",
          icon: "terminal",
          link: "/guide/installation",
          actionText: "IDE · CLI · API",
          accent: "amber",
          metaLeft: "Local IDE & CLI",
          metaRight: "Optional API middleware",
        },
      ],
);
</script>

<template>
  <section class="home-stats" aria-label="ModelScript at a glance">
    <div class="ms-container">
      <div class="bento-grid">
        <a
          v-for="item in stats"
          :key="item.label"
          :href="item.link"
          class="bento-card"
          :class="`bento-card--${item.accent}`"
        >
          <!-- Ambient glow backdrop -->
          <div class="bento-glow" aria-hidden="true" />

          <!-- Card Header: Icon & Action Link -->
          <div class="bento-header">
            <span class="bento-icon">
              <MsIcon :name="item.icon" :size="22" :duotone="true" />
            </span>
            <span class="bento-action">
              {{ item.actionText }}
              <MsIcon name="arrow-up-right" :size="13" class="bento-arrow" />
            </span>
          </div>

          <!-- Main Metric & Badge -->
          <div class="bento-metric-row">
            <span class="bento-value">{{ item.value }}</span>
            <span class="bento-badge">{{ item.badge }}</span>
          </div>

          <!-- Title & Description -->
          <div class="bento-body">
            <h3 class="bento-label">{{ item.label }}</h3>
            <p class="bento-desc">{{ item.description }}</p>
          </div>

          <!-- Footer: Micro Tags or Chips -->
          <div class="bento-footer">
            <div v-if="item.tags" class="bento-chips">
              <span
                v-for="tag in item.tags"
                :key="tag"
                class="bento-chip"
                :class="{ 'bento-chip--more': tag.startsWith('+') }"
              >
                {{ tag }}
              </span>
            </div>
            <div v-else class="bento-meta">
              <span class="bento-meta-left">{{ item.metaLeft }}</span>
              <span class="bento-meta-right">{{ item.metaRight }}</span>
            </div>
          </div>
        </a>
      </div>
    </div>
  </section>
</template>

<style scoped>
.home-stats {
  position: relative;
  z-index: 2;
  padding: 0 0 28px;
}

.bento-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 16px;
}

/* Individual Bento Card */
.bento-card {
  position: relative;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  padding: 22px 20px 18px;
  border-radius: 18px;
  border: 1px solid var(--ms-border-strong);
  background: color-mix(in srgb, var(--vp-c-bg-soft) 82%, transparent);
  backdrop-filter: blur(14px) saturate(140%);
  -webkit-backdrop-filter: blur(14px) saturate(140%);
  text-decoration: none;
  color: inherit;
  overflow: hidden;
  box-shadow:
    0 12px 28px -12px rgba(2, 6, 23, 0.25),
    inset 0 1px 0 rgba(255, 255, 255, 0.06);
  transition:
    transform 0.25s cubic-bezier(0.16, 1, 0.3, 1),
    border-color 0.25s ease,
    box-shadow 0.25s ease,
    background-color 0.25s ease;
}

.bento-card:hover {
  transform: translateY(-2px);
  background-color: var(--vp-c-bg-elv);
}

/* Accent Color Tokens */
.bento-card--emerald {
  --bento-accent: #10b981;
  --bento-accent-bg: rgba(16, 185, 129, 0.12);
  --bento-accent-border: rgba(16, 185, 129, 0.32);
  --bento-glow: rgba(16, 185, 129, 0.18);
}

.bento-card--indigo {
  --bento-accent: #6366f1;
  --bento-accent-bg: rgba(99, 102, 241, 0.12);
  --bento-accent-border: rgba(99, 102, 241, 0.32);
  --bento-glow: rgba(99, 102, 241, 0.18);
}

.bento-card--cyan {
  --bento-accent: #06b6d4;
  --bento-accent-bg: rgba(6, 182, 212, 0.12);
  --bento-accent-border: rgba(6, 182, 212, 0.32);
  --bento-glow: rgba(6, 182, 212, 0.18);
}

.bento-card--amber {
  --bento-accent: #f59e0b;
  --bento-accent-bg: rgba(245, 158, 11, 0.12);
  --bento-accent-border: rgba(245, 158, 11, 0.32);
  --bento-glow: rgba(245, 158, 11, 0.18);
}

.bento-card:hover {
  border-color: var(--bento-accent-border);
  box-shadow:
    0 18px 36px -12px rgba(2, 6, 23, 0.35),
    0 0 24px -6px var(--bento-glow),
    inset 0 1px 0 rgba(255, 255, 255, 0.12);
}

/* Ambient glow bubble */
.bento-glow {
  position: absolute;
  top: -40px;
  right: -40px;
  width: 120px;
  height: 120px;
  border-radius: 999px;
  background: var(--bento-glow);
  filter: blur(28px);
  opacity: 0.5;
  transition:
    opacity 0.3s ease,
    transform 0.3s ease;
  pointer-events: none;
}

.bento-card:hover .bento-glow {
  opacity: 0.9;
  transform: scale(1.15);
}

/* Header */
.bento-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}

.bento-icon {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 12px;
  color: var(--bento-accent);
  background: var(--bento-accent-bg);
  border: 1px solid var(--bento-accent-border);
  transition: transform 0.25s ease;
}

.bento-card:hover .bento-icon {
  transform: scale(1.08);
}

.bento-action {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: var(--text-2xs);
  font-family: var(--ms-font-mono, monospace);
  font-weight: var(--ms-fw-medium);
  color: var(--vp-c-text-3);
  transition:
    color 0.2s ease,
    transform 0.2s ease;
}

.bento-arrow {
  transition: transform 0.2s ease;
}

.bento-card:hover .bento-action {
  color: var(--bento-accent);
}

.bento-card:hover .bento-arrow {
  transform: translate(2px, -2px);
}

/* Metric Row */
.bento-metric-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.bento-value {
  font-size: var(--text-3xl);
  font-weight: var(--ms-fw-bold);
  line-height: 1;
  letter-spacing: var(--ms-tracking-tight);
  font-variant-numeric: tabular-nums;
  color: var(--vp-c-text-1);
  transition: color 0.2s ease;
}

.bento-card:hover .bento-value {
  color: var(--bento-accent);
}

.bento-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-semibold);
  letter-spacing: var(--ms-tracking-wide);
  text-transform: uppercase;
  white-space: nowrap;
  flex-shrink: 0;
  color: var(--bento-accent);
  background: var(--bento-accent-bg);
  border: 1px solid var(--bento-accent-border);
}

/* Label & Description */
.bento-body {
  flex-grow: 1;
}

.bento-label {
  margin: 0;
  font-size: var(--text-base);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
  letter-spacing: var(--ms-tracking-snug);
}

.bento-desc {
  margin: 5px 0 0;
  font-size: var(--text-xs);
  line-height: var(--leading-sm);
  color: var(--vp-c-text-2);
}

/* Footer: Chips & Meta */
.bento-footer {
  margin-top: 16px;
  padding-top: 12px;
  border-top: 1px solid color-mix(in srgb, var(--vp-c-divider) 70%, transparent);
}

.bento-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.bento-chip {
  padding: 2px 6px;
  border-radius: 6px;
  font-size: var(--text-2xs);
  font-family: var(--ms-font-mono, monospace);
  font-weight: var(--ms-fw-medium);
  color: var(--vp-c-text-2);
  background: color-mix(in srgb, var(--vp-c-bg) 60%, transparent);
  border: 1px solid var(--vp-c-divider);
}

.bento-chip--more {
  color: var(--bento-accent);
  background: var(--bento-accent-bg);
  border-color: var(--bento-accent-border);
  font-weight: 700;
}

.bento-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  font-family: var(--ms-font-mono, monospace);
  color: var(--vp-c-text-3);
  white-space: nowrap;
}

.bento-meta-left {
  color: var(--bento-accent);
  font-weight: 600;
  white-space: nowrap;
}

.bento-meta-right {
  white-space: nowrap;
}

/* Responsive Breakpoints */
@media (max-width: 1024px) {
  .bento-grid {
    grid-template-columns: repeat(2, 1fr);
    gap: 14px;
  }
}

@media (max-width: 580px) {
  .bento-grid {
    grid-template-columns: 1fr;
    gap: 12px;
  }

  .bento-card {
    padding: 18px 16px;
  }
}
</style>

<style>
.dark .home-stats .bento-action,
.dark .home-stats .bento-meta-right {
  color: #cbd5e1;
}

.dark .home-stats .bento-card--indigo {
  --bento-accent: #a5b4fc;
}

.dark .home-stats .bento-card--cyan {
  --bento-accent: #67e8f9;
}

.dark .home-stats .bento-card--emerald {
  --bento-accent: #6ee7b7;
}

.dark .home-stats .bento-card--amber {
  --bento-accent: #fcd34d;
}
</style>
