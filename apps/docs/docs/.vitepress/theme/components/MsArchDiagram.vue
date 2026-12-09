<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, useId } from "vue";
import { layoutArchDiagram, type ArchDiagramSpec } from "../util/arch-diagram";

const props = defineProps<{
  /** Declarative diagram specification (imported from JSON or defined inline). */
  spec: ArchDiagramSpec;
  /** Optional figure label (e.g. "Figure 2"). */
  figure?: string;
  /** Optional caption rendered below the SVG. */
  caption?: string;
}>();

const uid = useId();
const layout = computed(() => layoutArchDiagram(props.spec));

function markerUrl(kind: "primary" | "output" | "feedback"): string {
  return `url(#ms-arch-${kind}-${uid})`;
}
</script>

<template>
  <figure class="ms-arch-diagram">
    <div class="ms-arch-scroll">
      <svg
        :viewBox="`0 0 ${layout.width} ${layout.height}`"
        :width="layout.width"
        :height="layout.height"
        class="ms-arch-svg"
        role="img"
        :aria-label="layout.ariaLabel"
      >
        <defs>
          <marker
            :id="`ms-arch-primary-${uid}`"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" class="arch-marker-primary" />
          </marker>
          <marker
            :id="`ms-arch-output-${uid}`"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" class="arch-marker-output" />
          </marker>
          <marker
            :id="`ms-arch-feedback-${uid}`"
            viewBox="0 0 10 10"
            refX="8.5"
            refY="5"
            markerWidth="6.5"
            markerHeight="6.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" class="arch-marker-feedback" />
          </marker>
        </defs>

        <!-- Canvas Background -->
        <rect x="0" y="0" :width="layout.width" :height="layout.height" rx="10" class="arch-bg" />

        <!-- Outer Stage Frames & Dashed Sub-Containers -->
        <g v-for="frame in layout.frames" :key="frame.id">
          <rect
            v-if="frame.framed"
            :x="frame.x"
            :y="frame.y"
            :width="frame.w"
            :height="frame.h"
            rx="12"
            class="arch-frame"
          />

          <g v-if="frame.icon === 'chip' && frame.title" :transform="`translate(${frame.x + 14}, ${frame.y + 9})`" class="arch-chip-icon">
            <rect x="4" y="4" width="14" height="14" rx="2.5" class="arch-chip-body" />
            <rect x="8" y="8" width="6" height="6" rx="1" class="arch-chip-core" />
            <line x1="8" y1="1" x2="8" y2="4" /><line x1="14" y1="1" x2="14" y2="4" />
            <line x1="8" y1="18" x2="8" y2="21" /><line x1="14" y1="18" x2="14" y2="21" />
            <line x1="1" y1="8" x2="4" y2="8" /><line x1="1" y1="14" x2="4" y2="14" />
            <line x1="18" y1="8" x2="21" y2="8" /><line x1="18" y1="14" x2="21" y2="14" />
          </g>

          <text
            v-if="frame.title"
            :x="frame.x + frame.w / 2 + (frame.icon === 'chip' ? 8 : 0)"
            :y="frame.y + 24"
            text-anchor="middle"
            class="arch-frame-title"
          >
            {{ frame.title }}
          </text>

          <g v-for="(dg, dgIdx) in frame.dashedGroups" :key="`${frame.id}-dg-${dgIdx}`">
            <rect :x="dg.x" :y="dg.y" :width="dg.w" :height="dg.h" rx="8" class="arch-dashed" />
            <text v-if="dg.title" :x="dg.x + dg.w / 2" :y="dg.y + 16" text-anchor="middle" class="arch-dashed-title">
              {{ dg.title }}
            </text>
          </g>
        </g>

        <!-- Nodes & Nested Sub-Cards -->
        <g v-for="node in layout.nodes" :key="node.id" :class="`tone-${node.tone}`">
          <rect :x="node.x" :y="node.y" :width="node.w" :height="node.h" rx="8" class="arch-node-box" />

          <!-- Optional parser-bars icon -->
          <g v-if="node.icon === 'bars'" :transform="`translate(${node.x + 14}, ${node.y + (node.h - 22) / 2})`">
            <rect x="0" y="10" width="4" height="12" rx="1" class="arch-bar-light" />
            <rect x="6" y="4" width="4" height="18" rx="1" class="arch-bar-dark" />
            <rect x="12" y="8" width="4" height="14" rx="1" class="arch-bar-light" />
            <rect x="18" y="1" width="4" height="21" rx="1" class="arch-bar-dark" />
          </g>

          <!-- Module with nested sub-cards -->
          <template v-if="node.children.length > 0">
            <text :x="node.cx" :y="node.y + 20" text-anchor="middle" class="arch-node-title">
              {{ node.title }}
            </text>
            <g v-for="(ch, ci) in node.children" :key="`${node.id}-ch-${ci}`">
              <rect :x="ch.x" :y="ch.y" :width="ch.w" :height="ch.h" rx="6" class="arch-subcard-box" />
              <text
                :x="ch.x + ch.w / 2"
                :y="ch.y + (ch.subtitle ? 18 : ch.h / 2 + 4)"
                text-anchor="middle"
                class="arch-subcard-title"
              >
                {{ ch.title }}
              </text>
              <text
                v-if="ch.subtitle"
                :x="ch.x + ch.w / 2"
                :y="ch.y + 34"
                text-anchor="middle"
                class="arch-subcard-sub"
              >
                {{ ch.subtitle }}
              </text>
            </g>
          </template>

          <!-- 3-line node -->
          <template v-else-if="node.subtitle && node.detail">
            <text :x="node.cx + (node.icon === 'bars' ? 12 : 0)" :y="node.y + 22" text-anchor="middle" class="arch-node-title">
              {{ node.title }}
            </text>
            <text :x="node.cx + (node.icon === 'bars' ? 12 : 0)" :y="node.y + 40" text-anchor="middle" class="arch-node-sub">
              {{ node.subtitle }}
            </text>
            <text :x="node.cx + (node.icon === 'bars' ? 12 : 0)" :y="node.y + 56" text-anchor="middle" class="arch-node-detail">
              {{ node.detail }}
            </text>
          </template>

          <!-- 2-line node -->
          <template v-else-if="node.subtitle">
            <text :x="node.cx + (node.icon === 'bars' ? 12 : 0)" :y="node.y + 24" text-anchor="middle" class="arch-node-title">
              {{ node.title }}
            </text>
            <text :x="node.cx + (node.icon === 'bars' ? 12 : 0)" :y="node.y + 43" text-anchor="middle" class="arch-node-sub">
              {{ node.subtitle }}
            </text>
          </template>

          <!-- 1-line compact node -->
          <template v-else>
            <text :x="node.cx" :y="node.cy + 4" text-anchor="middle" class="arch-node-title-sm">
              {{ node.title }}
            </text>
          </template>
        </g>

        <!-- Semantic Edges, Numbered Step Badges & Labels -->
        <g v-for="edge in layout.edges" :key="edge.id">
          <path
            :d="edge.d"
            fill="none"
            :class="`arch-edge arch-edge-${edge.kind}`"
            :marker-end="markerUrl(edge.kind)"
          />
          <g v-if="edge.step && edge.badgeX !== undefined && edge.badgeY !== undefined">
            <circle :cx="edge.badgeX" :cy="edge.badgeY" r="10" class="arch-badge-bg" />
            <text :x="edge.badgeX" :y="edge.badgeY + 3.6" text-anchor="middle" class="arch-badge-txt">
              {{ edge.step }}
            </text>
          </g>
          <text
            v-if="edge.label && edge.labelX !== undefined && edge.labelY !== undefined"
            :x="edge.labelX"
            :y="edge.labelY"
            text-anchor="middle"
            class="arch-edge-label"
          >
            {{ edge.label }}
          </text>
        </g>

        <!-- Bottom Legend Bar -->
        <g v-for="(item, lIdx) in layout.legend" :key="`leg-${lIdx}`">
          <template v-if="item.type === 'edge'">
            <line
              :x1="item.x"
              :y1="item.y + 10"
              :x2="item.x + 30"
              :y2="item.y + 10"
              :class="`arch-edge arch-edge-${item.kind ?? 'primary'}`"
              :marker-end="markerUrl(item.kind ?? 'primary')"
            />
            <text :x="item.x + 38" :y="item.y + 14" class="arch-legend-txt">{{ item.label }}</text>
          </template>
          <template v-else>
            <rect
              :x="item.x"
              :y="item.y + 2"
              width="15"
              height="15"
              rx="3"
              :class="`arch-legend-swatch tone-${item.tone ?? 'stone'}`"
            />
            <text :x="item.x + 22" :y="item.y + 14" class="arch-legend-txt">{{ item.label }}</text>
          </template>
        </g>
      </svg>
    </div>

    <figcaption v-if="caption || figure" class="ms-arch-caption">
      <strong v-if="figure">{{ figure }}:</strong>
      {{ caption }}
    </figcaption>
  </figure>
</template>

<style scoped>
/* Exact academic publication palette from scripts/build/render-architecture-svg.ts */
.ms-arch-diagram {
  --arch-bg: #ffffff;
  --arch-frame-bg: #ffffff;
  --arch-frame-stroke: #5a5558;
  --arch-dashed-stroke: #9a8c8e;
  --arch-title-text: #1f1a1c;
  --arch-body-text: #3a3234;
  --arch-muted-text: #5f5558;
  --arch-rose-fill: #f9e6ec;
  --arch-rose-inner: #fdf4f7;
  --arch-rose-stroke: #9b4d6b;
  --arch-rose-title: #6b2742;
  --arch-peach-fill: #fdece2;
  --arch-peach-inner: #fff6f0;
  --arch-peach-stroke: #c96a3b;
  --arch-peach-title: #8c3d18;
  --arch-stone-fill: #f5f0ee;
  --arch-stone-inner: #faf8f7;
  --arch-stone-stroke: #8a7f7d;
  --arch-stone-title: #2f2729;
  --arch-badge-fill: #4a2b38;
  --arch-badge-text: #ffffff;
  --arch-arrow-primary: #8c3b5a;
  --arch-arrow-output: #c96a3b;
  --arch-arrow-feedback: #6b5b63;
  --arch-chip-fill: #8c3b5a;

  margin: 26px 0;
}

.ms-arch-scroll {
  overflow-x: auto;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  background: var(--arch-bg);
}

.ms-arch-svg {
  display: block;
  width: 100%;
  height: auto;
  font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
}

.arch-bg {
  fill: var(--arch-bg);
}

.arch-frame {
  fill: var(--arch-frame-bg);
  stroke: var(--arch-frame-stroke);
  stroke-width: 1.3;
}

.arch-frame-title {
  font-size: 13.2px;
  font-weight: 700;
  fill: var(--arch-title-text);
}

.arch-dashed {
  fill: none;
  stroke: var(--arch-dashed-stroke);
  stroke-width: 1.15;
  stroke-dasharray: 5, 4;
}

.arch-dashed-title {
  font-size: 10.8px;
  font-weight: 600;
  fill: var(--arch-muted-text);
}

.arch-chip-icon {
  stroke: var(--arch-chip-fill);
  stroke-width: 1.3;
  fill: none;
}

.arch-chip-body {
  fill: var(--arch-chip-fill);
  fill-opacity: 0.16;
}

.arch-chip-core {
  fill: var(--arch-chip-fill);
}

.arch-bar-light {
  fill: var(--arch-rose-stroke);
}

.arch-bar-dark {
  fill: var(--arch-rose-title);
}

.arch-node-box {
  stroke-width: 1.35;
}

.arch-subcard-box {
  stroke-width: 1.05;
}

.tone-rose .arch-node-box,
.arch-legend-swatch.tone-rose {
  fill: var(--arch-rose-fill);
  stroke: var(--arch-rose-stroke);
}
.tone-rose .arch-subcard-box {
  fill: var(--arch-rose-inner);
  stroke: var(--arch-rose-stroke);
}
.tone-rose .arch-node-title,
.tone-rose .arch-node-title-sm,
.tone-rose .arch-subcard-title {
  fill: var(--arch-rose-title);
}

.tone-peach .arch-node-box,
.arch-legend-swatch.tone-peach {
  fill: var(--arch-peach-fill);
  stroke: var(--arch-peach-stroke);
}
.tone-peach .arch-subcard-box {
  fill: var(--arch-peach-inner);
  stroke: var(--arch-peach-stroke);
}
.tone-peach .arch-node-title,
.tone-peach .arch-node-title-sm,
.tone-peach .arch-subcard-title {
  fill: var(--arch-peach-title);
}

.tone-stone .arch-node-box,
.arch-legend-swatch.tone-stone {
  fill: var(--arch-stone-fill);
  stroke: var(--arch-stone-stroke);
}
.tone-stone .arch-subcard-box {
  fill: var(--arch-stone-inner);
  stroke: var(--arch-stone-stroke);
}
.tone-stone .arch-node-title,
.tone-stone .arch-node-title-sm,
.tone-stone .arch-subcard-title {
  fill: var(--arch-stone-title);
}

.arch-node-title {
  font-size: 12.2px;
  font-weight: 700;
}

.arch-node-title-sm {
  font-size: 11.4px;
  font-weight: 600;
}

.arch-node-sub {
  font-size: 10.2px;
  fill: var(--arch-body-text);
}

.arch-node-detail {
  font-size: 9.8px;
  fill: var(--arch-muted-text);
}

.arch-subcard-title {
  font-size: 11px;
  font-weight: 600;
}

.arch-subcard-sub {
  font-size: 9.8px;
  fill: var(--arch-muted-text);
}

.arch-edge {
  stroke-width: 1.65;
}

.arch-edge-primary {
  stroke: var(--arch-arrow-primary);
}

.arch-edge-output {
  stroke: var(--arch-arrow-output);
}

.arch-edge-feedback {
  stroke: var(--arch-arrow-feedback);
  stroke-dasharray: 5, 4;
}

.arch-marker-primary {
  fill: var(--arch-arrow-primary);
}

.arch-marker-output {
  fill: var(--arch-arrow-output);
}

.arch-marker-feedback {
  fill: var(--arch-arrow-feedback);
}

.arch-badge-bg {
  fill: var(--arch-badge-fill);
}

.arch-badge-txt {
  font-size: 10.5px;
  font-weight: 700;
  fill: var(--arch-badge-text);
}

.arch-edge-label {
  font-size: 10px;
  font-weight: 600;
  fill: var(--arch-muted-text);
}

.arch-legend-swatch {
  stroke-width: 1.2;
}

.arch-legend-txt {
  font-size: 11px;
  fill: var(--arch-body-text);
}

.ms-arch-caption {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
  text-align: center;
}
</style>

<style>
html.dark .ms-arch-diagram {
  --arch-bg: #0d1117;
  --arch-frame-bg: #161b22;
  --arch-frame-stroke: #484f58;
  --arch-dashed-stroke: #6e7681;
  --arch-title-text: #f0f6fc;
  --arch-body-text: #e6edf3;
  --arch-muted-text: #9ea7b3;
  --arch-rose-fill: #2d1922;
  --arch-rose-inner: #211219;
  --arch-rose-stroke: #c96b8c;
  --arch-rose-title: #f7c6d6;
  --arch-peach-fill: #2e1d15;
  --arch-peach-inner: #231610;
  --arch-peach-stroke: #e08657;
  --arch-peach-title: #fad4be;
  --arch-stone-fill: #1c2128;
  --arch-stone-inner: #161b22;
  --arch-stone-stroke: #6e7681;
  --arch-stone-title: #e6edf3;
  --arch-badge-fill: #d27798;
  --arch-badge-text: #0d1117;
  --arch-arrow-primary: #d27798;
  --arch-arrow-output: #e08657;
  --arch-arrow-feedback: #9e8c95;
  --arch-chip-fill: #d27798;
}
</style>
