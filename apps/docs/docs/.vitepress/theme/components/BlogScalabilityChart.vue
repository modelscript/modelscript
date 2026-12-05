<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import benchData from "../data/blog-launch-benchmarks.generated.json";

type ViewMode = "both" | "sim" | "flat" | "table";
type EditMode = "eq" | "param" | "struct";

const viewMode = ref<ViewMode>("both");
const useLog = ref(true);
const editMode = ref<EditMode>("eq");
const activeFlatIdx = ref(2); // N=500 default
const activeSimIdx = ref(2); // N=5000 default

const flattenerRows = computed(() => benchData.flattener);
const simRows = computed(() => benchData.simulation);

const editLabel = computed(() => {
  if (editMode.value === "param") return "Param edit";
  if (editMode.value === "struct") return "Struct edit";
  return "Eq edit";
});

function getIncMs(row: (typeof benchData.flattener)[number]): number {
  if (editMode.value === "param") return row.msParamEditMs;
  if (editMode.value === "struct") return row.msStructEditMs;
  return row.msEqEditMs;
}

function fmtMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 100) return `${ms.toFixed(0)} ms`;
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  return `${ms.toFixed(2)} ms`;
}

// SVG layout geometry
const svgW = 470;
const svgH = 272;
const padL = 56;
const padR = 24;
const padT = 18;
const padB = 34;
const plotW = svgW - padL - padR;
const plotH = svgH - padT - padB;

function catX(idx: number, total: number): number {
  const margin = 32;
  if (total <= 1) return padL + plotW / 2;
  return padL + margin + (idx / (total - 1)) * (plotW - 2 * margin);
}

// Flattener Y axis: [0.5 ms .. 2000 ms] log, or [0 .. 1400 ms] linear
function yFlat(ms: number): number {
  if (useLog.value) {
    const lo = Math.log10(0.8);
    const hi = Math.log10(2000);
    const lv = Math.log10(Math.max(0.8, Math.min(2000, ms)));
    return padT + ((hi - lv) / (hi - lo)) * plotH;
  }
  const maxLin = 1350;
  return padT + ((maxLin - Math.min(maxLin, Math.max(0, ms))) / maxLin) * plotH;
}

const flatTicks = computed(() => (useLog.value ? [1, 10, 100, 1000] : [0, 350, 700, 1050, 1350]));

// Sim Y axis: [10 ms .. 20000 ms] log, or [0 .. 14000 ms] linear
function ySim(ms: number): number {
  if (useLog.value) {
    const lo = Math.log10(8);
    const hi = Math.log10(22000);
    const lv = Math.log10(Math.max(8, Math.min(22000, ms)));
    return padT + ((hi - lv) / (hi - lo)) * plotH;
  }
  const maxLin = 14000;
  return padT + ((maxLin - Math.min(maxLin, Math.max(0, ms))) / maxLin) * plotH;
}

const simTicks = computed(() => (useLog.value ? [10, 100, 1000, 10000] : [0, 3500, 7000, 10500, 14000]));

const flatPolyInc = computed(() =>
  flattenerRows.value.map((r, i) => `${catX(i, flattenerRows.value.length).toFixed(1)},${yFlat(getIncMs(r)).toFixed(1)}`).join(" "),
);
const flatPolyCold = computed(() =>
  flattenerRows.value.map((r, i) => `${catX(i, flattenerRows.value.length).toFixed(1)},${yFlat(r.msColdMs).toFixed(1)}`).join(" "),
);
const flatPolyOmc = computed(() =>
  flattenerRows.value.map((r, i) => `${catX(i, flattenerRows.value.length).toFixed(1)},${yFlat(r.omcFlatMs).toFixed(1)}`).join(" "),
);

const simPolyMs = computed(() =>
  simRows.value.map((r, i) => `${catX(i, simRows.value.length).toFixed(1)},${ySim(r.msTotalMs).toFixed(1)}`).join(" "),
);
const simPolyOmc = computed(() =>
  simRows.value.map((r, i) => `${catX(i, simRows.value.length).toFixed(1)},${ySim(r.omcTotalMs).toFixed(1)}`).join(" "),
);

const selectedFlat = computed(() => flattenerRows.value[activeFlatIdx.value] ?? flattenerRows.value[0]);
const selectedSim = computed(() => simRows.value[activeSimIdx.value] ?? simRows.value[0]);

const envFooter = computed(() => {
  const e = benchData.env;
  return `Measured ${e.date.slice(0, 10)} (${e.gitSha}) · ${e.cpu} (${e.cores} cores, ${e.memGb} GB) · Node ${e.node} · ${e.omcVersion}`;
});
</script>

<template>
  <figure class="ms-scale-card">
    <div class="ms-scale-head">
      <div>
        <div class="ms-scale-eyebrow">Interactive Performance Scaling</div>
        <h4 class="ms-scale-title">Incremental Flattening & End-to-End Simulation vs OpenModelica</h4>
        <p class="ms-scale-sub">
          Median of 3 runs · Salsa incremental edit latency vs cold OMC &amp; full <code>CoupledPDE</code> Euler rollout (<code>0..0.1 s</code>)
        </p>
      </div>
      <div class="ms-pills" role="tablist" aria-label="Scalability view">
        <button type="button" class="ms-pill" :class="{ active: viewMode === 'both' }" @click="viewMode = 'both'">
          Side-by-Side
        </button>
        <button type="button" class="ms-pill" :class="{ active: viewMode === 'sim' }" @click="viewMode = 'sim'">
          Flatten + Sim
        </button>
        <button type="button" class="ms-pill" :class="{ active: viewMode === 'flat' }" @click="viewMode = 'flat'">
          Incremental Flatten
        </button>
        <button type="button" class="ms-pill" :class="{ active: viewMode === 'table' }" @click="viewMode = 'table'">
          Data Table
        </button>
      </div>
    </div>

    <div v-if="viewMode !== 'table'" class="ms-scale-controls">
      <div class="ms-ctrl-group">
        <span class="ms-ctrl-lbl">Y-Axis Scale:</span>
        <button type="button" class="ms-mini-btn" :class="{ active: useLog }" @click="useLog = true">Logarithmic</button>
        <button type="button" class="ms-mini-btn" :class="{ active: !useLog }" @click="useLog = false">Linear</button>
      </div>

      <div v-if="viewMode === 'both' || viewMode === 'flat'" class="ms-ctrl-group">
        <span class="ms-ctrl-lbl">Incremental Edit Type:</span>
        <button type="button" class="ms-mini-btn" :class="{ active: editMode === 'eq' }" @click="editMode = 'eq'">
          Eq edit
        </button>
        <button type="button" class="ms-mini-btn" :class="{ active: editMode === 'param' }" @click="editMode = 'param'">
          Param edit
        </button>
        <button type="button" class="ms-mini-btn" :class="{ active: editMode === 'struct' }" @click="editMode = 'struct'">
          Struct edit
        </button>
      </div>
    </div>

    <div v-if="viewMode !== 'table'" class="ms-charts-grid" :class="{ 'is-single': viewMode !== 'both' }">
      <!-- Panel A: Incremental Flattening -->
      <div v-if="viewMode === 'both' || viewMode === 'flat'" class="ms-chart-panel">
        <div class="ms-panel-hdr">
          <span class="ms-panel-title">A. Flattening Scalability (<code>HeatConduction1D</code>, N = 10..5,000)</span>
        </div>

        <svg :viewBox="`0 0 ${svgW} ${svgH}`" class="ms-scale-svg" role="img" aria-label="Flattening Scalability Chart">
          <rect :x="padL" :y="padT" :width="plotW" :height="plotH" rx="6" class="ms-plot-box" />

          <!-- Y Grid & Labels -->
          <g v-for="t in flatTicks" :key="t">
            <line :x1="padL" :y1="yFlat(t)" :x2="padL + plotW" :y2="yFlat(t)" class="ms-grid-line" />
            <text :x="padL - 6" :y="yFlat(t) + 4" text-anchor="end" class="ms-axis-txt">
              {{ fmtMs(t) }}
            </text>
          </g>

          <!-- 16 ms 60fps interactive budget -->
          <line :x1="padL" :y1="yFlat(16)" :x2="padL + plotW" :y2="yFlat(16)" class="ms-budget-line" />
          <text :x="padL + plotW - 6" :y="yFlat(16) - 5" text-anchor="end" class="ms-budget-txt">
            16 ms budget
          </text>

          <!-- X Labels & Interactive hit zones -->
          <g v-for="(row, i) in flattenerRows" :key="row.n">
            <line
              :x1="catX(i, flattenerRows.length)"
              :y1="padT"
              :x2="catX(i, flattenerRows.length)"
              :y2="padT + plotH"
              class="ms-col-guide"
              :class="{ active: i === activeFlatIdx }"
            />
            <text
              :x="catX(i, flattenerRows.length)"
              :y="padT + plotH + 18"
              text-anchor="middle"
              class="ms-axis-txt"
              :class="{ 'is-active': i === activeFlatIdx }"
            >
              {{ row.n.toLocaleString() }}
            </text>
            <rect
              :x="catX(i, flattenerRows.length) - 34"
              :y="padT"
              width="68"
              :height="plotH + 22"
              fill="transparent"
              class="ms-hit-col"
              @pointerenter="activeFlatIdx = i"
              @click="activeFlatIdx = i"
            />
          </g>

          <!-- Polylines -->
          <polyline :points="flatPolyCold" class="ms-line-cold" />
          <polyline :points="flatPolyOmc" class="ms-line-omc" />
          <polyline :points="flatPolyInc" class="ms-line-inc" />

          <!-- Dots -->
          <g v-for="(row, i) in flattenerRows" :key="'fd' + row.n" class="ms-no-pointer">
            <circle
              :cx="catX(i, flattenerRows.length)"
              :cy="yFlat(row.msColdMs)"
              :r="i === activeFlatIdx ? 5.2 : 3.5"
              class="ms-dot-cold"
            />
            <circle
              :cx="catX(i, flattenerRows.length)"
              :cy="yFlat(row.omcFlatMs)"
              :r="i === activeFlatIdx ? 5.2 : 3.5"
              class="ms-dot-omc"
            />
            <circle
              :cx="catX(i, flattenerRows.length)"
              :cy="yFlat(getIncMs(row))"
              :r="i === activeFlatIdx ? 5.8 : 3.8"
              class="ms-dot-inc"
            />
          </g>
        </svg>

        <div class="ms-legend-row">
          <span><i class="lg lg-inc" /> MS Incremental ({{ editLabel }})</span>
          <span><i class="lg lg-omc" /> OMC Cold flatten</span>
          <span><i class="lg lg-cold" /> MS Cold flatten</span>
        </div>

        <div class="ms-inspector">
          <strong>N = {{ selectedFlat.n.toLocaleString() }}:</strong>
          <span>MS {{ editLabel }} <code>{{ fmtMs(getIncMs(selectedFlat)) }}</code></span>
          <span>OMC Cold <code>{{ fmtMs(selectedFlat.omcFlatMs) }}</code></span>
          <span>MS Cold <code>{{ fmtMs(selectedFlat.msColdMs) }}</code></span>
        </div>
      </div>

      <!-- Panel B: Flatten + Simulate -->
      <div v-if="viewMode === 'both' || viewMode === 'sim'" class="ms-chart-panel">
        <div class="ms-panel-hdr">
          <span class="ms-panel-title">B. Flatten + Simulate (<code>CoupledPDE</code>, N = 100..10,000)</span>
        </div>

        <svg :viewBox="`0 0 ${svgW} ${svgH}`" class="ms-scale-svg" role="img" aria-label="Flatten and Simulate Scalability Chart">
          <rect :x="padL" :y="padT" :width="plotW" :height="plotH" rx="6" class="ms-plot-box" />

          <!-- Y Grid & Labels -->
          <g v-for="t in simTicks" :key="t">
            <line :x1="padL" :y1="ySim(t)" :x2="padL + plotW" :y2="ySim(t)" class="ms-grid-line" />
            <text :x="padL - 6" :y="ySim(t) + 4" text-anchor="end" class="ms-axis-txt">
              {{ fmtMs(t) }}
            </text>
          </g>

          <!-- X Labels & Interactive hit zones -->
          <g v-for="(row, i) in simRows" :key="row.n">
            <line
              :x1="catX(i, simRows.length)"
              :y1="padT"
              :x2="catX(i, simRows.length)"
              :y2="padT + plotH"
              class="ms-col-guide"
              :class="{ active: i === activeSimIdx }"
            />
            <text
              :x="catX(i, simRows.length)"
              :y="padT + plotH + 18"
              text-anchor="middle"
              class="ms-axis-txt"
              :class="{ 'is-active': i === activeSimIdx }"
            >
              {{ row.n.toLocaleString() }}
            </text>
            <rect
              :x="catX(i, simRows.length) - 42"
              :y="padT"
              width="84"
              :height="plotH + 22"
              fill="transparent"
              class="ms-hit-col"
              @pointerenter="activeSimIdx = i"
              @click="activeSimIdx = i"
            />
          </g>

          <polyline :points="simPolyOmc" class="ms-line-omc" />
          <polyline :points="simPolyMs" class="ms-line-sim" />

          <!-- Dots + concise point labels -->
          <g v-for="(row, i) in simRows" :key="'sd' + row.n" class="ms-no-pointer">
            <circle
              :cx="catX(i, simRows.length)"
              :cy="ySim(row.omcTotalMs)"
              :r="i === activeSimIdx ? 5.5 : 4"
              class="ms-dot-omc"
            />
            <text
              :x="catX(i, simRows.length)"
              :y="Math.max(padT + 12, ySim(row.omcTotalMs) - 9)"
              text-anchor="middle"
              class="ms-val-omc"
            >
              {{ fmtMs(row.omcTotalMs) }}
            </text>

            <circle
              :cx="catX(i, simRows.length)"
              :cy="ySim(row.msTotalMs)"
              :r="i === activeSimIdx ? 5.8 : 4.2"
              class="ms-dot-sim"
            />
            <text
              :x="catX(i, simRows.length)"
              :y="Math.min(padT + plotH - 6, ySim(row.msTotalMs) + 16)"
              text-anchor="middle"
              class="ms-val-sim"
            >
              {{ fmtMs(row.msTotalMs) }} ({{ row.speedup }}×)
            </text>
          </g>
        </svg>

        <div class="ms-legend-row">
          <span><i class="lg lg-sim" /> ModelScript Flatten + Arena Simulate</span>
          <span><i class="lg lg-omc" /> OpenModelica (C codegen + GCC + run)</span>
        </div>

        <div class="ms-inspector">
          <strong>N = {{ selectedSim.n.toLocaleString() }}:</strong>
          <span>MS <code>{{ fmtMs(selectedSim.msTotalMs) }}</code> (<code>{{ fmtMs(selectedSim.msFlatMs) }}</code> flat + <code>{{ fmtMs(selectedSim.msSimMs) }}</code> sim)</span>
          <span>OMC <code>{{ fmtMs(selectedSim.omcTotalMs) }}</code></span>
          <span class="ms-speed-badge">{{ selectedSim.speedup }}× faster</span>
        </div>
      </div>
    </div>

    <!-- Data Table Mode -->
    <div v-else class="ms-tables-wrap">
      <div class="ms-tbl-block">
        <h5>Incremental Flattening (<code>HeatConduction1D</code>)</h5>
        <div class="ms-tbl-scroll">
          <table>
            <thead>
              <tr>
                <th>Components (N)</th>
                <th>MS Eq Edit</th>
                <th>MS Param Edit</th>
                <th>MS Struct Edit</th>
                <th>MS Cold</th>
                <th>OMC Cold</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in flattenerRows" :key="r.n">
                <td>{{ r.n.toLocaleString() }}</td>
                <td>{{ fmtMs(r.msEqEditMs) }}</td>
                <td>{{ fmtMs(r.msParamEditMs) }}</td>
                <td>{{ fmtMs(r.msStructEditMs) }}</td>
                <td>{{ fmtMs(r.msColdMs) }}</td>
                <td>{{ fmtMs(r.omcFlatMs) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="ms-tbl-block">
        <h5>End-to-End Flatten + Simulate (<code>CoupledPDE</code>, 0..0.1 s)</h5>
        <div class="ms-tbl-scroll">
          <table>
            <thead>
              <tr>
                <th>Elements (N)</th>
                <th>MS Flatten</th>
                <th>MS Sim</th>
                <th>MS Total</th>
                <th>OMC Total</th>
                <th>Speedup</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in simRows" :key="r.n">
                <td>{{ r.n.toLocaleString() }}</td>
                <td>{{ fmtMs(r.msFlatMs) }}</td>
                <td>{{ fmtMs(r.msSimMs) }}</td>
                <td><strong>{{ fmtMs(r.msTotalMs) }}</strong></td>
                <td>{{ fmtMs(r.omcTotalMs) }}</td>
                <td><span class="ms-speed-badge">{{ r.speedup }}×</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>

    <figcaption class="ms-scale-foot">{{ envFooter }}</figcaption>
  </figure>
</template>

<style scoped>
.ms-scale-card {
  margin: 24px 0;
  padding: 18px 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-scale-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 12px;
}

.ms-scale-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-scale-title {
  margin: 4px 0 2px;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-scale-sub {
  margin: 0;
  font-size: 12.5px;
  color: var(--vp-c-text-2);
}

.ms-pills {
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

.ms-scale-controls {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
  padding: 8px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.ms-ctrl-group {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.ms-ctrl-lbl {
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  margin-right: 2px;
}

.ms-mini-btn {
  padding: 3px 9px;
  border-radius: 7px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

.ms-mini-btn.active {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 45%, var(--vp-c-bg));
}

.ms-charts-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.ms-charts-grid.is-single {
  grid-template-columns: minmax(0, 1fr);
}

@media (max-width: 820px) {
  .ms-charts-grid {
    grid-template-columns: 1fr;
  }
}

.ms-chart-panel {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 10px;
}

.ms-panel-hdr {
  margin-bottom: 6px;
}

.ms-panel-title {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-scale-svg {
  width: 100%;
  height: auto;
  display: block;
}

.ms-plot-box {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-divider);
}

.ms-grid-line {
  stroke: var(--vp-c-divider);
  stroke-opacity: 0.65;
  stroke-width: 1;
}

.ms-col-guide {
  stroke: var(--vp-c-divider);
  stroke-opacity: 0.35;
  stroke-dasharray: 2 3;
}

.ms-col-guide.active {
  stroke: var(--vp-c-brand-1);
  stroke-opacity: 0.85;
  stroke-width: 1.4;
}

.ms-hit-col {
  cursor: pointer;
}

.ms-no-pointer {
  pointer-events: none;
}

.ms-axis-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  fill: var(--vp-c-text-2);
}

.ms-axis-txt.is-active {
  fill: var(--vp-c-brand-1);
  font-weight: 700;
}

.ms-budget-line {
  stroke: #ef4444;
  stroke-width: 1.4;
  stroke-dasharray: 5 4;
}

.ms-budget-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 700;
  fill: #dc2626;
}

.dark .ms-budget-txt {
  fill: #f87171;
}

.ms-line-inc {
  fill: none;
  stroke: #10b981;
  stroke-width: 2.5;
}

.ms-line-cold {
  fill: none;
  stroke: #94a3b8;
  stroke-width: 2.1;
  stroke-dasharray: 5 3;
}

.ms-line-omc {
  fill: none;
  stroke: #f59e0b;
  stroke-width: 2.4;
}

.ms-line-sim {
  fill: none;
  stroke: #3b82f6;
  stroke-width: 2.6;
}

.ms-dot-inc {
  fill: #10b981;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-dot-cold {
  fill: #94a3b8;
  stroke: var(--vp-c-bg);
  stroke-width: 1.2;
}

.ms-dot-omc {
  fill: #f59e0b;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-dot-sim {
  fill: #3b82f6;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-val-omc {
  font-family: var(--vp-font-family-mono);
  font-size: 9.8px;
  font-weight: 700;
  fill: #b45309;
}

.dark .ms-val-omc {
  fill: #fbbf24;
}

.ms-val-sim {
  font-family: var(--vp-font-family-mono);
  font-size: 9.8px;
  font-weight: 700;
  fill: #1d4ed8;
}

.dark .ms-val-sim {
  fill: #60a5fa;
}

.ms-legend-row {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.lg {
  display: inline-block;
  width: 14px;
  height: 3px;
  vertical-align: middle;
  margin-right: 4px;
  border-radius: 2px;
}

.lg-inc { background: #10b981; }
.lg-omc { background: #f59e0b; }
.lg-cold { border-top: 2.2px dashed #94a3b8; height: 0; }
.lg-sim { background: #3b82f6; }

.ms-inspector {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.ms-speed-badge {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.14);
  color: #1d4ed8;
}

.dark .ms-speed-badge {
  color: #60a5fa;
}

.ms-tables-wrap {
  display: grid;
  grid-template-columns: 1fr;
  gap: 14px;
}

.ms-tbl-block {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 12px;
}

.ms-tbl-block h5 {
  margin: 0 0 8px;
  font-size: 13px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-tbl-scroll {
  overflow-x: auto;
}

.ms-tbl-block table {
  width: 100%;
  border-collapse: collapse;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  margin: 0;
}

.ms-tbl-block th,
.ms-tbl-block td {
  padding: 6px 10px;
  border-bottom: 1px solid var(--vp-c-divider);
  text-align: right;
  color: var(--vp-c-text-1);
}

.ms-tbl-block th:first-child,
.ms-tbl-block td:first-child {
  text-align: left;
  font-weight: 700;
}

.ms-scale-foot {
  margin-top: 10px;
  font-size: 11.5px;
  color: var(--vp-c-text-3);
}
</style>
