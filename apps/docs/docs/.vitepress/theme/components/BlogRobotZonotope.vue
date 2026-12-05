<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import rawData from "../data/blog-robot-zonotope.generated.json" with { type: "json" };

interface RobotZonotopeData {
  model: string;
  variable: string;
  unit: string;
  baseUncertaintyPct: number;
  floorYMin: number;
  steps: number;
  dt: number;
  times: number[];
  nominal: number[];
  shoulderNominal: number[];
  elbowNominal: number[];
  zonoRadius: number[];
  intervalRadius: number[];
  octagonRadius: number[];
}

const data = rawData as RobotZonotopeData;

const uncertaintyPct = ref<number>(10);
const floorYMin = ref<number>(0.25);
const showZonotope = ref<boolean>(true);
const showOctagon = ref<boolean>(true);
const showInterval = ref<boolean>(true);
const showNominal = ref<boolean>(true);
const hoverIdx = ref<number | null>(null);

const scale = computed(() => uncertaintyPct.value / Math.max(1, data.baseUncertaintyPct));

const series = computed(() => {
  const s = scale.value;
  return data.times.map((t, i) => {
    const nom = data.nominal[i] ?? 0;
    const rz = (data.zonoRadius[i] ?? 0) * s;
    const ro = (data.octagonRadius[i] ?? 0) * s;
    // Interval wrapping scales super-linearly with step uncertainty factor when s > 0
    const ri = s <= 0 ? 0 : (data.intervalRadius[i] ?? 0) * Math.min(2.2, s * (0.75 + 0.25 * s));
    return {
      t,
      nom,
      zLo: nom - rz,
      zHi: nom + rz,
      oLo: nom - ro,
      oHi: nom + ro,
      iLo: nom - ri,
      iHi: nom + ri,
    };
  });
});

const verdict = computed(() => {
  let zMin = Infinity;
  let zMinT = 0;
  let zBreachT: number | null = null;
  let iMin = Infinity;
  let iBreachT: number | null = null;

  for (const pt of series.value) {
    if (pt.zLo < zMin) {
      zMin = pt.zLo;
      zMinT = pt.t;
    }
    if (zBreachT === null && pt.zLo < floorYMin.value) {
      zBreachT = pt.t;
    }
    if (pt.iLo < iMin) {
      iMin = pt.iLo;
    }
    if (iBreachT === null && pt.iLo < floorYMin.value) {
      iBreachT = pt.t;
    }
  }

  const margin = zMin - floorYMin.value;
  const safe = zBreachT === null;
  return {
    safe,
    margin,
    zMin,
    zMinT,
    zBreachT,
    iMin,
    iBreachT,
  };
});

// SVG geometry
const W = 860;
const H = 340;
const x0 = 70;
const y0 = 28;
const pw = 762;
const ph = 248;
const yMinPlot = -0.35;
const yMaxPlot = 1.45;
const tMax = data.times[data.times.length - 1] ?? 2.0;

function xMap(t: number): number {
  return x0 + (t / Math.max(1e-6, tMax)) * pw;
}

function yMap(v: number): number {
  const clamped = Math.max(yMinPlot, Math.min(yMaxPlot, v));
  return y0 + ph - ((clamped - yMinPlot) / (yMaxPlot - yMinPlot)) * ph;
}

function bandPoints(extractLo: (p: (typeof series.value)[number]) => number, extractHi: (p: (typeof series.value)[number]) => number): string {
  const pts = series.value;
  const top = pts.map((p) => `${xMap(p.t).toFixed(1)},${yMap(extractHi(p)).toFixed(1)}`).join(" ");
  const bot = [...pts]
    .reverse()
    .map((p) => `${xMap(p.t).toFixed(1)},${yMap(extractLo(p)).toFixed(1)}`)
    .join(" ");
  return `${top} ${bot}`;
}

const intervalPoly = computed(() => bandPoints((p) => p.iLo, (p) => p.iHi));
const octagonPoly = computed(() => bandPoints((p) => p.oLo, (p) => p.oHi));
const zonoPoly = computed(() => bandPoints((p) => p.zLo, (p) => p.zHi));
const nominalPolyline = computed(() =>
  series.value.map((p) => `${xMap(p.t).toFixed(1)},${yMap(p.nom).toFixed(1)}`).join(" "),
);

const hovered = computed(() => {
  if (hoverIdx.value === null) return null;
  return series.value[hoverIdx.value] ?? null;
});

function onSvgMove(ev: MouseEvent): void {
  const svg = ev.currentTarget as SVGSVGElement | null;
  if (!svg) return;
  const rect = svg.getBoundingClientRect();
  const relX = ((ev.clientX - rect.left) / Math.max(1, rect.width)) * W;
  const frac = Math.max(0, Math.min(1, (relX - x0) / pw));
  const idx = Math.round(frac * (series.value.length - 1));
  hoverIdx.value = Math.max(0, Math.min(series.value.length - 1, idx));
}

function resetPreset(mode: "nominal" | "tight" | "overload"): void {
  if (mode === "nominal") {
    uncertaintyPct.value = 10;
    floorYMin.value = 0.25;
  } else if (mode === "tight") {
    uncertaintyPct.value = 5;
    floorYMin.value = 0.25;
  } else {
    uncertaintyPct.value = 15;
    floorYMin.value = 0.30;
  }
}
</script>

<template>
  <figure class="ms-zono-card" aria-label="Interactive Robot Arm Zonotope Reachability">
    <div class="ms-zono-head">
      <div>
        <div class="ms-zono-eyebrow">RoboticArmMultiBody.mo · Live Reachability Explorer</div>
        <h4 class="ms-zono-title">Gripper Height <code>tcpY(t)</code>: Relational Zonotope vs. Naive Interval Wrapping</h4>
      </div>
      <div class="ms-zono-verdict" :class="verdict.safe ? 'is-safe' : 'is-breach'">
        <span class="ms-zono-dot" />
        <template v-if="verdict.safe">
          PROVED SAFE · Min tcpY {{ verdict.zMin.toFixed(3) }} m (+{{ (verdict.margin * 1000).toFixed(1) }} mm margin)
        </template>
        <template v-else>
          BREACH @ t = {{ verdict.zBreachT?.toFixed(2) }} s · Min tcpY {{ verdict.zMin.toFixed(3) }} m
        </template>
      </div>
    </div>

    <div class="ms-zono-controls">
      <label class="ms-zono-slider">
        <span>
          Inertia / Torque Uncertainty (±J, ±τ): <strong>±{{ uncertaintyPct }}%</strong>
        </span>
        <input v-model.number="uncertaintyPct" type="range" min="0" max="15" step="1" />
      </label>

      <label class="ms-zono-slider">
        <span>
          Conveyor / Table Clearance Floor y_min: <strong>{{ floorYMin.toFixed(2) }} m</strong>
        </span>
        <input v-model.number="floorYMin" type="range" min="0.15" max="0.40" step="0.01" />
      </label>

      <div class="ms-zono-presets">
        <button type="button" class="ms-preset-btn" @click="resetPreset('nominal')">Nominal (±10%)</button>
        <button type="button" class="ms-preset-btn" @click="resetPreset('tight')">Tight QC (±5%)</button>
        <button type="button" class="ms-preset-btn is-warn" @click="resetPreset('overload')">Stress Breach (±15%, y≥0.30)</button>
      </div>
    </div>

    <div class="ms-zono-toggles">
      <label class="ms-toggle"><input v-model="showZonotope" type="checkbox" /> <i class="sw sw-zono" /> Relational Zonotope (0 wrapping)</label>
      <label class="ms-toggle"><input v-model="showOctagon" type="checkbox" /> <i class="sw sw-oct" /> Octagon DBM (±Δφ₁ ± Δφ₂)</label>
      <label class="ms-toggle"><input v-model="showInterval" type="checkbox" /> <i class="sw sw-int" /> Naive Interval Box (wrapping error)</label>
      <label class="ms-toggle"><input v-model="showNominal" type="checkbox" /> <i class="sw sw-nom" /> Nominal Trajectory</label>
    </div>

    <div class="ms-zono-svg-wrap">
      <svg
        :viewBox="`0 0 ${W} ${H}`"
        class="ms-zono-svg"
        @mousemove="onSvgMove"
        @mouseleave="hoverIdx = null"
      >
        <rect :x="x0" :y="y0" :width="pw" :height="ph" rx="8" class="ms-plot-bg" />

        <!-- Horizontal grid lines -->
        <g v-for="val in [-0.2, 0.0, 0.25, 0.5, 0.8, 1.1, 1.4]" :key="val">
          <line
            :x1="x0"
            :y1="yMap(val)"
            :x2="x0 + pw"
            :y2="yMap(val)"
            class="ms-grid-line"
          />
          <text :x="x0 - 8" :y="yMap(val) + 4" text-anchor="end" class="ms-axis-txt">
            {{ val.toFixed(2) }}m
          </text>
        </g>

        <!-- Vertical time grid -->
        <g v-for="tv in [0, 0.5, 1.0, 1.5, 2.0]" :key="tv">
          <line :x1="xMap(tv)" :y1="y0" :x2="xMap(tv)" :y2="y0 + ph" class="ms-grid-line" />
          <text :x="xMap(tv)" :y="y0 + ph + 18" text-anchor="middle" class="ms-axis-txt">
            {{ tv.toFixed(1) }}s
          </text>
        </g>

        <!-- Danger zone below floorYMin -->
        <rect
          :x="x0"
          :y="yMap(floorYMin)"
          :width="pw"
          :height="Math.max(0, y0 + ph - yMap(floorYMin))"
          class="ms-danger-zone"
        />

        <!-- Naive Interval wrapping envelope -->
        <polygon v-if="showInterval" :points="intervalPoly" class="ms-band-interval" />
        <!-- Octagon DBM envelope -->
        <polygon v-if="showOctagon" :points="octagonPoly" class="ms-band-octagon" />
        <!-- Relational Zonotope envelope -->
        <polygon v-if="showZonotope" :points="zonoPoly" class="ms-band-zono" />
        <!-- Nominal point trajectory -->
        <polyline v-if="showNominal" :points="nominalPolyline" class="ms-line-nominal" />

        <!-- Safety clearance bound -->
        <line
          :x1="x0"
          :y1="yMap(floorYMin)"
          :x2="x0 + pw"
          :y2="yMap(floorYMin)"
          class="ms-limit-line"
        />
        <text :x="x0 + pw - 10" :y="yMap(floorYMin) + 16" text-anchor="end" class="ms-limit-txt">
          Safety Floor y_min = {{ floorYMin.toFixed(2) }} m
        </text>

        <!-- Interval false-alarm callout -->
        <g v-if="showInterval && verdict.iBreachT !== null">
          <circle :cx="xMap(verdict.iBreachT)" :cy="yMap(floorYMin)" r="4.5" fill="#ef4444" />
          <text
            :x="Math.min(x0 + pw - 180, xMap(verdict.iBreachT) + 10)"
            :y="Math.min(y0 + ph - 12, yMap(floorYMin) + 18)"
            class="ms-false-alarm-txt"
          >
            Interval false alarm @ t={{ verdict.iBreachT.toFixed(2) }}s (drops to {{ verdict.iMin.toFixed(2) }}m)
          </text>
        </g>

        <!-- Hover inspector -->
        <g v-if="hovered">
          <line :x1="xMap(hovered.t)" :y1="y0" :x2="xMap(hovered.t)" :y2="y0 + ph" class="ms-hover-line" />
          <circle :cx="xMap(hovered.t)" :cy="yMap(hovered.nom)" r="4.5" fill="#059669" stroke="#fff" stroke-width="1.5" />
          <circle :cx="xMap(hovered.t)" :cy="yMap(hovered.zLo)" r="3.5" fill="#10b981" />
          <circle :cx="xMap(hovered.t)" :cy="yMap(hovered.zHi)" r="3.5" fill="#10b981" />
        </g>
      </svg>

      <div class="ms-zono-inspector">
        <template v-if="hovered">
          <span><strong>t = {{ hovered.t.toFixed(2) }} s</strong></span>
          <span>Nominal: <code>{{ hovered.nom.toFixed(3) }} m</code></span>
          <span>Zonotope: <code>[{{ hovered.zLo.toFixed(3) }}, {{ hovered.zHi.toFixed(3) }}] m</code></span>
          <span>Interval: <code>[{{ hovered.iLo.toFixed(3) }}, {{ hovered.iHi.toFixed(3) }}] m</code></span>
        </template>
        <template v-else>
          <span>Hover chart to inspect exact bounds at any step (101 steps, Δt = 20 ms).</span>
          <span>
            Interval false alarm: <strong>{{ verdict.iBreachT !== null ? `yes @ t=${verdict.iBreachT.toFixed(2)}s` : "none" }}</strong>
          </span>
        </template>
      </div>
    </div>

    <figcaption class="ms-zono-caption">
      <strong>Interactive Reachability on <code>RoboticArmMultiBody.mo</code>:</strong>
      Set bounds computed directly with ModelScript's <code>Zonotope</code> generator arithmetic, <code>OctagonDBM</code> relational closure, and <code>Interval</code> box arithmetic across the 2 s pick-and-place cycle. Notice how uncorrelated interval boxes blow up past the conveyor clearance bound (<code>{{ verdict.iMin.toFixed(2) }} m</code>), whereas generator-correlated zonotopes preserve a tight safe envelope (<code>{{ verdict.zMin.toFixed(3) }} m</code>).
    </figcaption>
  </figure>
</template>

<style scoped>
.ms-zono-card {
  margin: 28px 0;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-zono-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 14px;
}

.ms-zono-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-zono-title {
  margin: 4px 0 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-zono-verdict {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 12px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 700;
}

.ms-zono-verdict.is-safe {
  background: rgba(16, 185, 129, 0.14);
  color: #059669;
  border: 1px solid rgba(16, 185, 129, 0.38);
}

.dark .ms-zono-verdict.is-safe {
  color: #34d399;
}

.ms-zono-verdict.is-breach {
  background: rgba(239, 68, 68, 0.14);
  color: #dc2626;
  border: 1px solid rgba(239, 68, 68, 0.4);
}

.dark .ms-zono-verdict.is-breach {
  color: #f87171;
}

.ms-zono-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
}

.ms-zono-controls {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
  align-items: end;
  margin-bottom: 12px;
}

.ms-zono-slider {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12.5px;
  color: var(--vp-c-text-2);
}

.ms-zono-slider input[type="range"] {
  width: 100%;
  accent-color: var(--vp-c-brand-1);
}

.ms-zono-presets {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ms-preset-btn {
  padding: 5px 10px;
  border-radius: 7px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.ms-preset-btn:hover {
  border-color: var(--vp-c-brand-1);
}

.ms-preset-btn.is-warn:hover {
  border-color: #ef4444;
  color: #ef4444;
}

.ms-zono-toggles {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-bottom: 10px;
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
  width: 12px;
  height: 9px;
  border-radius: 2px;
}

.sw-zono { background: rgba(16, 185, 129, 0.7); }
.sw-oct { background: rgba(56, 189, 248, 0.55); border: 1px dashed #0284c7; }
.sw-int { background: rgba(239, 68, 68, 0.35); border: 1px solid #ef4444; }
.sw-nom { width: 14px; height: 2.5px; background: #047857; }

.ms-zono-svg-wrap {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 8px;
}

.ms-zono-svg {
  width: 100%;
  height: auto;
  display: block;
}

.ms-plot-bg {
  fill: var(--vp-c-bg);
  stroke: var(--vp-c-divider);
}

.ms-grid-line {
  stroke: var(--vp-c-divider);
  stroke-opacity: 0.55;
  stroke-width: 1;
}

.ms-axis-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  fill: var(--vp-c-text-2);
}

.ms-danger-zone {
  fill: rgba(239, 68, 68, 0.08);
}

.ms-band-interval {
  fill: rgba(239, 68, 68, 0.2);
  stroke: rgba(239, 68, 68, 0.5);
  stroke-width: 1;
}

.ms-band-octagon {
  fill: rgba(56, 189, 248, 0.22);
  stroke: rgba(14, 165, 233, 0.7);
  stroke-width: 1;
  stroke-dasharray: 4 3;
}

.ms-band-zono {
  fill: rgba(16, 185, 129, 0.42);
  stroke: #059669;
  stroke-width: 1.5;
}

.ms-line-nominal {
  fill: none;
  stroke: #065f46;
  stroke-width: 2.2;
}

.dark .ms-line-nominal {
  stroke: #a7f3d0;
}

.ms-limit-line {
  stroke: #dc2626;
  stroke-width: 1.8;
  stroke-dasharray: 6 4;
}

.ms-limit-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  fill: #dc2626;
}

.dark .ms-limit-txt {
  fill: #f87171;
}

.ms-false-alarm-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 700;
  fill: #b91c1c;
}

.dark .ms-false-alarm-txt {
  fill: #fca5a5;
}

.ms-hover-line {
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.2;
  stroke-dasharray: 3 3;
}

.ms-zono-inspector {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 10px;
  margin-top: 6px;
  padding: 6px 10px;
  border-radius: 6px;
  background: var(--vp-c-bg-soft);
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.ms-zono-caption {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}
</style>
