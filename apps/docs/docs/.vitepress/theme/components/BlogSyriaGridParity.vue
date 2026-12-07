<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import benchData from "../data/blog-launch-benchmarks.generated.json";

type PanelView = "side" | "plant" | "full";

interface ParityCase {
  label: string;
  shortLabel: string;
  badge: string;
  data: {
    passedSignals: number;
    totalSignals: number;
    maxNrmse: number;
    nativeMs: number;
    projectedMs: number;
    bus101Rmse: number;
    bus101MaxErr: number;
    t: number[];
    bus101Native: number[];
    bus101Projected: number[];
  };
  yMin: number;
  yMax: number;
}

const viewMode = ref<PanelView>("side");
const showNative = ref(true);
const showProjected = ref(true);
const scrubIdx = ref<number>(17); // Fault window highlight by default (t = 0.34 s)
const isHovering = ref(false);

const panels = computed<ParityCase[]>(() => [
  {
    label: "A. Plant SMIB (Bus 101 ↔ Infinite Bus)",
    shortLabel: "Plant SMIB (8/8 PASS)",
    badge: `${benchData.syriaParity.plant.passedSignals}/${benchData.syriaParity.plant.totalSignals} PASS`,
    data: benchData.syriaParity.plant,
    yMin: 0.91,
    yMax: 1.08,
  },
  {
    label: "B. Full 28-Bus Grid (9 Machines, 28 Loads)",
    shortLabel: "Full 28-Bus (46/46 PASS)",
    badge: `${benchData.syriaParity.full.passedSignals}/${benchData.syriaParity.full.totalSignals} PASS`,
    data: benchData.syriaParity.full,
    yMin: 0.99,
    yMax: 1.055,
  },
]);

const visiblePanels = computed(() => {
  if (viewMode.value === "plant") return [panels.value[0]];
  if (viewMode.value === "full") return [panels.value[1]];
  return panels.value;
});

const svgW = 470;
const svgH = 258;
const padL = 56;
const padR = 16;
const padT = 16;
const padB = 34;
const plotW = svgW - padL - padR;
const plotH = svgH - padT - padB;

function xMap(t: number): number {
  return padL + (Math.max(0, Math.min(2, t)) / 2) * plotW;
}

function yMap(v: number, yMin: number, yMax: number): number {
  const clamped = Math.max(yMin, Math.min(yMax, v));
  return padT + ((yMax - clamped) / (yMax - yMin)) * plotH;
}

function buildPolyline(tArr: number[], vArr: number[], yMin: number, yMax: number): string {
  return tArr.map((t, i) => `${xMap(t).toFixed(1)},${yMap(vArr[i], yMin, yMax).toFixed(1)}`).join(" ");
}

function buildYTicks(yMin: number, yMax: number, count = 5): number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    out.push(yMin + ((yMax - yMin) * i) / (count - 1));
  }
  return out;
}

function onSvgPointer(evt: PointerEvent) {
  const el = evt.currentTarget as SVGSVGElement | null;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return;
  const relX = ((evt.clientX - rect.left) / rect.width) * svgW;
  const t = ((relX - padL) / plotW) * 2;
  const clampedT = Math.max(0, Math.min(2, t));
  const len = benchData.syriaParity.plant.t.length;
  scrubIdx.value = Math.min(len - 1, Math.max(0, Math.round((clampedT / 2) * (len - 1))));
  isHovering.value = true;
}

function onSvgLeave() {
  isHovering.value = false;
}

const activeTime = computed(() => benchData.syriaParity.plant.t[scrubIdx.value] ?? 0);

const readout = computed(() => {
  const i = scrubIdx.value;
  const smib = benchData.syriaParity.plant;
  const full = benchData.syriaParity.full;
  return {
    t: smib.t[i] ?? 0,
    smibNat: smib.bus101Native[i] ?? 1,
    smibProj: smib.bus101Projected[i] ?? 1,
    smibDiff: Math.abs((smib.bus101Native[i] ?? 1) - (smib.bus101Projected[i] ?? 1)),
    fullNat: full.bus101Native[i] ?? 1,
    fullProj: full.bus101Projected[i] ?? 1,
    fullDiff: Math.abs((full.bus101Native[i] ?? 1) - (full.bus101Projected[i] ?? 1)),
  };
});

const envFooter = computed(() => {
  const e = benchData.env;
  return `Measured ${e.date.slice(0, 10)} (${e.gitSha}) · ${e.cpu} (${e.cores} cores, ${e.memGb} GB) · Node ${e.node} · ${e.omcVersion}`;
});
</script>

<template>
  <figure class="ms-syria-card">
    <div class="ms-syria-head">
      <div>
        <div class="ms-syria-eyebrow">Interactive Transient Cross-Verification</div>
        <h4 class="ms-syria-title">Syrian 400/230 kV Grid: Clean-Room PSS/E-Compatible DAE vs OpenIPSL 3.1.0</h4>
        <p class="ms-syria-sub">
          Bus 101 voltage magnitude |V| (pu) during a 3-phase fault at <code>t = 0.25–0.40 s</code> · Gate ≤ 15% NRMSE
        </p>
      </div>
      <div class="ms-syria-pills" role="tablist" aria-label="Grid view selector">
        <button
          type="button"
          class="ms-pill"
          :class="{ active: viewMode === 'side' }"
          @click="viewMode = 'side'"
        >
          Side-by-Side
        </button>
        <button
          type="button"
          class="ms-pill"
          :class="{ active: viewMode === 'plant' }"
          @click="viewMode = 'plant'"
        >
          Plant SMIB (8/8)
        </button>
        <button
          type="button"
          class="ms-pill"
          :class="{ active: viewMode === 'full' }"
          @click="viewMode = 'full'"
        >
          Full 28-Bus (46/46)
        </button>
      </div>
    </div>

    <div class="ms-syria-toolbar">
      <div class="ms-series-toggles">
        <label class="ms-toggle">
          <input v-model="showNative" type="checkbox" />
          <span class="sw sw-nat" />
          <span>Clean-room PSS/E-compatible DAE (<code>@modelscript/psse-std-lib</code>)</span>
        </label>
        <label class="ms-toggle">
          <input v-model="showProjected" type="checkbox" />
          <span class="sw sw-proj" />
          <span>Projected OpenIPSL 3.1.0 Modelica (DOPRI5)</span>
        </label>
      </div>

      <div class="ms-scrub-control">
        <label for="syria-time-scrub">
          Cursor: <code>t = {{ activeTime.toFixed(2) }} s</code>
        </label>
        <input
          id="syria-time-scrub"
          v-model.number="scrubIdx"
          type="range"
          min="0"
          :max="benchData.syriaParity.plant.t.length - 1"
          step="1"
        />
      </div>
    </div>

    <div class="ms-syria-grid" :class="{ 'is-single': visiblePanels.length === 1 }">
      <div v-for="panel in visiblePanels" :key="panel.label" class="ms-panel">
        <div class="ms-panel-top">
          <span class="ms-panel-title">{{ panel.label }}</span>
          <span class="ms-pass-badge">{{ panel.badge }}</span>
        </div>

        <svg
          :viewBox="`0 0 ${svgW} ${svgH}`"
          class="ms-syria-svg"
          role="img"
          :aria-label="panel.label"
          @pointermove="onSvgPointer"
          @pointerdown="onSvgPointer"
          @pointerleave="onSvgLeave"
        >
          <rect :x="padL" :y="padT" :width="plotW" :height="plotH" rx="6" class="ms-plot-box" />

          <!-- Fault window band -->
          <rect
            :x="xMap(0.25)"
            :y="padT"
            :width="xMap(0.4) - xMap(0.25)"
            :height="plotH"
            class="ms-fault-band"
          />
          <text :x="xMap(0.325)" :y="padT + 13" text-anchor="middle" class="ms-fault-txt">
            Fault
          </text>

          <!-- Horizontal grid & ticks -->
          <g v-for="tick in buildYTicks(panel.yMin, panel.yMax)" :key="tick">
            <line
              :x1="padL"
              :y1="yMap(tick, panel.yMin, panel.yMax)"
              :x2="padL + plotW"
              :y2="yMap(tick, panel.yMin, panel.yMax)"
              class="ms-grid-line"
            />
            <text
              :x="padL - 6"
              :y="yMap(tick, panel.yMin, panel.yMax) + 4"
              text-anchor="end"
              class="ms-axis-txt"
            >
              {{ tick.toFixed(3) }}
            </text>
          </g>

          <!-- X ticks -->
          <g v-for="xt in [0, 0.5, 1.0, 1.5, 2.0]" :key="xt">
            <line
              :x1="xMap(xt)"
              :y1="padT"
              :x2="xMap(xt)"
              :y2="padT + plotH"
              class="ms-grid-line is-v"
            />
            <text :x="xMap(xt)" :y="padT + plotH + 17" text-anchor="middle" class="ms-axis-txt">
              {{ xt.toFixed(1) }}s
            </text>
          </g>

          <!-- Curves -->
          <polyline
            v-if="showNative"
            :points="buildPolyline(panel.data.t, panel.data.bus101Native, panel.yMin, panel.yMax)"
            class="ms-line-native"
          />
          <polyline
            v-if="showProjected"
            :points="buildPolyline(panel.data.t, panel.data.bus101Projected, panel.yMin, panel.yMax)"
            class="ms-line-projected"
          />

          <!-- Active crosshair -->
          <line
            :x1="xMap(activeTime)"
            :y1="padT"
            :x2="xMap(activeTime)"
            :y2="padT + plotH"
            class="ms-cursor-line"
            :class="{ 'is-active': isHovering }"
          />
          <circle
            v-if="showNative"
            :cx="xMap(activeTime)"
            :cy="yMap(panel.data.bus101Native[scrubIdx] ?? 1, panel.yMin, panel.yMax)"
            r="4.2"
            class="ms-dot-native"
          />
          <circle
            v-if="showProjected"
            :cx="xMap(activeTime)"
            :cy="yMap(panel.data.bus101Projected[scrubIdx] ?? 1, panel.yMin, panel.yMax)"
            r="4.2"
            class="ms-dot-projected"
          />

          <!-- Corner summary metric -->
          <text :x="padL + plotW - 8" :y="padT + plotH - 10" text-anchor="end" class="ms-corner-stat">
            Bus 101 |V| RMSE {{ panel.data.bus101Rmse.toExponential(2) }} · Max {{ panel.data.bus101MaxErr.toExponential(2) }}
          </text>
        </svg>
      </div>
    </div>

    <!-- Live inspector & KPI strip -->
    <div class="ms-syria-readout">
      <div class="ms-readout-cell">
        <span class="rk">t = {{ readout.t.toFixed(2) }} s</span>
        <span class="rv">
          SMIB: Native <code>{{ readout.smibNat.toFixed(4) }}</code> · OpenIPSL
          <code>{{ readout.smibProj.toFixed(4) }}</code> (|Δ| <code>{{ readout.smibDiff.toFixed(4) }}</code> pu)
        </span>
      </div>
      <div class="ms-readout-cell">
        <span class="rk">28-Bus @ t = {{ readout.t.toFixed(2) }} s</span>
        <span class="rv">
          Native <code>{{ readout.fullNat.toFixed(4) }}</code> · OpenIPSL
          <code>{{ readout.fullProj.toFixed(4) }}</code> (|Δ| <code>{{ readout.fullDiff.toFixed(4) }}</code> pu)
        </span>
      </div>
    </div>

    <div class="ms-syria-kpis">
      <div class="ms-kpi">
        <span class="kl">AC Power Flow</span>
        <span class="kv">{{ benchData.syriaParity.powerFlow.iterations }} iters · {{ benchData.syriaParity.powerFlow.solveMs }} ms</span>
        <span class="ks">{{ benchData.syriaParity.powerFlow.totalGenMw.toFixed(1) }} MW gen · max mismatch {{ benchData.syriaParity.powerFlow.maxMismatchPu.toExponential(1) }} pu</span>
      </div>
      <div class="ms-kpi">
        <span class="kl">SMIB Transient (8/8)</span>
        <span class="kv">{{ benchData.syriaParity.plant.nativeMs }} ms WASM</span>
        <span class="ks">vs {{ benchData.syriaParity.plant.projectedMs }} ms projected · {{ (benchData.syriaParity.plant.maxNrmse * 100).toFixed(2) }}% max NRMSE</span>
      </div>
      <div class="ms-kpi">
        <span class="kl">Full 28-Bus Transient (46/46)</span>
        <span class="kv">{{ benchData.syriaParity.full.nativeMs }} ms WASM</span>
        <span class="ks">vs {{ (benchData.syriaParity.full.projectedMs / 1000).toFixed(2) }} s projected · {{ (benchData.syriaParity.full.maxNrmse * 100).toFixed(2) }}% max NRMSE</span>
      </div>
    </div>

    <figcaption class="ms-syria-foot">{{ envFooter }}</figcaption>
  </figure>
</template>

<style scoped>
.ms-syria-card {
  margin: 24px 0;
  padding: 18px 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-syria-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 12px;
}

.ms-syria-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-syria-title {
  margin: 4px 0 2px;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-syria-sub {
  margin: 0;
  font-size: 12.5px;
  color: var(--vp-c-text-2);
}

.ms-syria-pills {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ms-pill {
  padding: 5px 11px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.ms-pill.active {
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 55%, var(--vp-c-bg));
  color: var(--vp-c-text-1);
}

.ms-syria-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 12px;
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.ms-series-toggles {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12.5px;
  color: var(--vp-c-text-2);
}

.ms-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  cursor: pointer;
}

.sw {
  display: inline-block;
  width: 16px;
  height: 3px;
  border-radius: 2px;
}

.sw-nat {
  background: #3b82f6;
}

.sw-proj {
  border-top: 2.5px dashed #10b981;
  height: 0;
}

.ms-scrub-control {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.ms-scrub-control input[type="range"] {
  width: 140px;
  accent-color: var(--vp-c-brand-1);
}

.ms-syria-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.ms-syria-grid.is-single {
  grid-template-columns: minmax(0, 1fr);
}

@media (max-width: 780px) {
  .ms-syria-grid {
    grid-template-columns: 1fr;
  }
}

.ms-panel {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 10px 10px 8px;
}

.ms-panel-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.ms-panel-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-pass-badge {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  padding: 2px 9px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.14);
  border: 1px solid rgba(16, 185, 129, 0.36);
  color: #059669;
}

.dark .ms-pass-badge {
  color: #34d399;
}

.ms-syria-svg {
  width: 100%;
  height: auto;
  display: block;
  touch-action: pan-y;
  cursor: crosshair;
}

.ms-plot-box {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-divider);
}

.ms-fault-band {
  fill: rgba(245, 158, 11, 0.18);
}

.ms-fault-txt {
  font-size: 10px;
  font-weight: 700;
  fill: #b45309;
}

.dark .ms-fault-txt {
  fill: #fbbf24;
}

.ms-grid-line {
  stroke: var(--vp-c-divider);
  stroke-opacity: 0.65;
  stroke-width: 1;
}

.ms-grid-line.is-v {
  stroke-dasharray: 2 3;
  stroke-opacity: 0.45;
}

.ms-axis-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  fill: var(--vp-c-text-2);
}

.ms-line-native {
  fill: none;
  stroke: #3b82f6;
  stroke-width: 2.3;
}

.ms-line-projected {
  fill: none;
  stroke: #10b981;
  stroke-width: 2.2;
  stroke-dasharray: 6 3;
}

.ms-cursor-line {
  stroke: var(--vp-c-text-3);
  stroke-width: 1;
  stroke-dasharray: 3 3;
}

.ms-cursor-line.is-active {
  stroke: var(--vp-c-brand-1);
}

.ms-dot-native {
  fill: #3b82f6;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-dot-projected {
  fill: #10b981;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-corner-stat {
  font-family: var(--vp-font-family-mono);
  font-size: 9.8px;
  fill: var(--vp-c-text-2);
}

.ms-syria-readout {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 8px;
  margin-top: 10px;
  padding: 8px 12px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  font-size: 12px;
}

.ms-readout-cell {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 6px;
  color: var(--vp-c-text-2);
}

.rk {
  font-family: var(--vp-font-family-mono);
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-syria-kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
  margin-top: 10px;
}

.ms-kpi {
  padding: 8px 11px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.kl {
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-text-3);
}

.kv {
  font-family: var(--vp-font-family-mono);
  font-size: 13.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ks {
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.ms-syria-foot {
  margin-top: 10px;
  font-size: 11.5px;
  color: var(--vp-c-text-3);
}
</style>
