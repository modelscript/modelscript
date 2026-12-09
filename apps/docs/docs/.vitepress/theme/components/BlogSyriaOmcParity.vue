<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import syriaBench from "../data/syria-psse-omc-benchmarks.generated.json";

type MainTab = "waveforms" | "timings";
type PanelScope = "full" | "plant";

const mainTab = ref<MainTab>("waveforms");
const scopeMode = ref<PanelScope>("full");
const showNative = ref(true);
const showMsOpenIpsl = ref(true);
const showOmc = ref(true);
const scrubIdx = ref<number>(17); // t = 0.34 s (mid-fault)
const isHovering = ref(false);

const activeCase = computed(() => {
  if (scopeMode.value === "plant") {
    return {
      label: "Plant SMIB (Deir Ali 400 kV · 524 vars / 315 eqs)",
      subtitle: "Generator 101 ↔ Thévenin Infinite Bus · Xf = 0.25 pu",
      badge: `${syriaBench.plant.passedSignals}/${syriaBench.plant.totalSignals} PASS`,
      data: syriaBench.plant,
      yMin: 0.92,
      yMax: 1.075,
    };
  }
  return {
    label: "Full 28-Bus Grid (Bus 108 Aleppo Fault · 5,959 vars / 3,506 eqs)",
    subtitle: "9 GENROU + ESST4B + TGOV1 Units · Constant-Z Loads · Xf = 0.25 pu",
    badge: `${syriaBench.full.passedSignals}/${syriaBench.full.totalSignals} PASS`,
    data: syriaBench.full,
    yMin: 0.995,
    yMax: 1.045,
  };
});

const svgW = 720;
const svgH = 260;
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
  return tArr.map((t, i) => `${xMap(t).toFixed(1)},${yMap(vArr[i] ?? 1, yMin, yMax).toFixed(1)}`).join(" ");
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
  const len = activeCase.value.data.t.length;
  scrubIdx.value = Math.min(len - 1, Math.max(0, Math.round((clampedT / 2) * (len - 1))));
  isHovering.value = true;
}

function onSvgLeave() {
  isHovering.value = false;
}

const activeTime = computed(() => activeCase.value.data.t[scrubIdx.value] ?? 0);

const readout = computed(() => {
  const i = scrubIdx.value;
  const d = activeCase.value.data;
  const nat = d.bus101Native[i] ?? 1;
  const ms = d.bus101MsOpenIpsl[i] ?? 1;
  const omc = d.bus101Omc[i] ?? 1;
  return {
    t: d.t[i] ?? 0,
    nat,
    ms,
    omc,
    natOmcDiff: Math.abs(nat - omc),
    msOmcDiff: Math.abs(ms - omc),
  };
});

function fmtMs(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms >= 100) return `${Math.round(ms)} ms`;
  return `${ms.toFixed(1)} ms`;
}

const timingGroups = computed(() =>
  [
    {
      title: "Full 28-Bus Grid (5,959 vars, 3,506 eqs)",
      maxMs: syriaBench.full.omc.simulateTotalMs,
      omc: syriaBench.full.omc,
      msOpenIpslMs: syriaBench.full.msOpenIpslMs,
      nativeMs: syriaBench.full.nativeMs,
      speedupOpenIpsl: (syriaBench.full.omc.simulateTotalMs / syriaBench.full.msOpenIpslMs).toFixed(2),
      speedupNative: Math.round(syriaBench.full.omc.simulateTotalMs / syriaBench.full.nativeMs),
    },
    {
      title: "Plant SMIB (524 vars, 315 eqs)",
      maxMs: syriaBench.plant.omc.simulateTotalMs,
      omc: syriaBench.plant.omc,
      msOpenIpslMs: syriaBench.plant.msOpenIpslMs,
      nativeMs: syriaBench.plant.nativeMs,
      speedupOpenIpsl: (syriaBench.plant.omc.simulateTotalMs / syriaBench.plant.msOpenIpslMs).toFixed(1),
      speedupNative: Math.round(syriaBench.plant.omc.simulateTotalMs / syriaBench.plant.nativeMs),
    },
  ] as const,
);

function pct(part: number, total: number): string {
  if (total <= 0) return "0%";
  return `${Math.max(0.8, Math.min(100, (part / total) * 100)).toFixed(2)}%`;
}

const envFooter = computed(() => {
  const e = syriaBench.env;
  return `Median of 3 runs · ${e.cpu} (${e.cores} cores, ${e.memGb} GB) · OpenModelica ${e.omcVersion}`;
});
</script>

<template>
  <figure class="ms-syria3-card">
    <div class="ms-syria3-head">
      <div>
        <div class="ms-syria3-eyebrow">Cross-Verification &amp; Runtime</div>
        <h4 class="ms-syria3-title">ModelScript PSS/E-Compat vs. ModelScript OpenIPSL vs. OpenModelica</h4>
        <p class="ms-syria3-sub">
          Bus 101 voltage |V| (pu) during a 3-phase fault (Xf = 0.25 pu, t = 0.25–0.40 s)
        </p>
      </div>

      <div class="ms-syria3-tabs" role="tablist" aria-label="Benchmark view">
        <button
          type="button"
          class="ms-mode-pill"
          :class="{ active: mainTab === 'waveforms' }"
          @click="mainTab = 'waveforms'"
        >
          Waveforms
        </button>
        <button
          type="button"
          class="ms-mode-pill"
          :class="{ active: mainTab === 'timings' }"
          @click="mainTab = 'timings'"
        >
          Runtime vs. OpenModelica
        </button>
      </div>
    </div>

    <template v-if="mainTab === 'waveforms'">
      <div class="ms-syria3-toolbar">
        <div class="ms-series-toggles">
          <label class="ms-toggle">
            <input v-model="showNative" type="checkbox" />
            <span class="sw sw-nat" />
            <span>ModelScript PSS/E-compat</span>
          </label>
          <label class="ms-toggle">
            <input v-model="showMsOpenIpsl" type="checkbox" />
            <span class="sw sw-ms" />
            <span>ModelScript OpenIPSL</span>
          </label>
          <label class="ms-toggle">
            <input v-model="showOmc" type="checkbox" />
            <span class="sw sw-omc" />
            <span>OpenModelica</span>
          </label>
        </div>

        <div class="ms-scope-pills" role="tablist" aria-label="Study case">
          <button type="button" class="ms-mini-pill" :class="{ active: scopeMode === 'full' }" @click="scopeMode = 'full'">
            Full 28-Bus Grid
          </button>
          <button
            type="button"
            class="ms-mini-pill"
            :class="{ active: scopeMode === 'plant' }"
            @click="scopeMode = 'plant'"
          >
            Plant SMIB
          </button>
        </div>
      </div>

      <div class="ms-panel">
        <div class="ms-panel-top">
          <div>
            <div class="ms-panel-title">{{ activeCase.label }}</div>
            <div class="ms-panel-sub">{{ activeCase.subtitle }}</div>
          </div>
          <span class="ms-pass-badge">{{ activeCase.badge }}</span>
        </div>

        <svg
          :viewBox="`0 0 ${svgW} ${svgH}`"
          class="ms-syria3-svg"
          role="img"
          :aria-label="activeCase.label"
          @pointermove="onSvgPointer"
          @pointerdown="onSvgPointer"
          @pointerleave="onSvgLeave"
        >
          <rect :x="padL" :y="padT" :width="plotW" :height="plotH" rx="6" class="ms-plot-box" />

          <rect
            :x="xMap(0.25)"
            :y="padT"
            :width="xMap(0.4) - xMap(0.25)"
            :height="plotH"
            class="ms-fault-band"
          />
          <text :x="xMap(0.325)" :y="padT + 14" text-anchor="middle" class="ms-fault-txt">Fault (0.25–0.40s)</text>

          <g v-for="tick in buildYTicks(activeCase.yMin, activeCase.yMax)" :key="tick">
            <line
              :x1="padL"
              :y1="yMap(tick, activeCase.yMin, activeCase.yMax)"
              :x2="padL + plotW"
              :y2="yMap(tick, activeCase.yMin, activeCase.yMax)"
              class="ms-grid-line"
            />
            <text
              :x="padL - 6"
              :y="yMap(tick, activeCase.yMin, activeCase.yMax) + 4"
              text-anchor="end"
              class="ms-axis-txt"
            >
              {{ tick.toFixed(3) }}
            </text>
          </g>

          <g v-for="xt in [0, 0.5, 1.0, 1.5, 2.0]" :key="xt">
            <line :x1="xMap(xt)" :y1="padT" :x2="xMap(xt)" :y2="padT + plotH" class="ms-grid-line is-v" />
            <text :x="xMap(xt)" :y="padT + plotH + 17" text-anchor="middle" class="ms-axis-txt">
              {{ xt.toFixed(1) }}s
            </text>
          </g>

          <polyline
            v-if="showNative"
            :points="buildPolyline(activeCase.data.t, activeCase.data.bus101Native, activeCase.yMin, activeCase.yMax)"
            class="ms-line-nat"
          />
          <polyline
            v-if="showOmc"
            :points="buildPolyline(activeCase.data.t, activeCase.data.bus101Omc, activeCase.yMin, activeCase.yMax)"
            class="ms-line-omc"
          />
          <polyline
            v-if="showMsOpenIpsl"
            :points="
              buildPolyline(activeCase.data.t, activeCase.data.bus101MsOpenIpsl, activeCase.yMin, activeCase.yMax)
            "
            class="ms-line-ms"
          />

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
            :cy="yMap(activeCase.data.bus101Native[scrubIdx] ?? 1, activeCase.yMin, activeCase.yMax)"
            r="4"
            class="ms-dot-nat"
          />
          <circle
            v-if="showOmc"
            :cx="xMap(activeTime)"
            :cy="yMap(activeCase.data.bus101Omc[scrubIdx] ?? 1, activeCase.yMin, activeCase.yMax)"
            r="4.2"
            class="ms-dot-omc"
          />
          <circle
            v-if="showMsOpenIpsl"
            :cx="xMap(activeTime)"
            :cy="yMap(activeCase.data.bus101MsOpenIpsl[scrubIdx] ?? 1, activeCase.yMin, activeCase.yMax)"
            r="3.6"
            class="ms-dot-ms"
          />
        </svg>

        <div class="ms-syria3-readout">
          <span class="rk">t = {{ readout.t.toFixed(2) }} s</span>
          <span class="rv">
            MS PSS/E-compat: <strong>{{ readout.nat.toFixed(4) }} pu</strong> · MS OpenIPSL:
            <strong>{{ readout.ms.toFixed(4) }} pu</strong> · OpenModelica:
            <strong>{{ readout.omc.toFixed(4) }} pu</strong>
          </span>
          <span class="r-rmse">
            RMSE vs. OMC: {{ activeCase.data.rmse.nativeVsOmc.toFixed(5) }} pu (MS PSS/E-compat) ·
            {{ activeCase.data.rmse.msOpenIpslVsOmc.toFixed(5) }} pu (MS OpenIPSL)
          </span>
        </div>
      </div>
    </template>

    <template v-else>
      <div class="ms-timing-legend">
        <span><i class="lg lg-fe" /> OMC Frontend/Backend</span>
        <span><i class="lg lg-cg" /> OMC C Codegen</span>
        <span><i class="lg lg-gcc" /> OMC gcc Compile</span>
        <span><i class="lg lg-sim" /> OMC C Binary</span>
        <span><i class="lg lg-ms" /> ModelScript OpenIPSL</span>
        <span><i class="lg lg-nat" /> ModelScript PSS/E-compat</span>
      </div>

      <div class="ms-timing-groups">
        <div v-for="g in timingGroups" :key="g.title" class="ms-tgroup">
          <div class="ms-tgroup-title">{{ g.title }}</div>

          <div class="ms-trow">
            <div class="ms-tlabel">
              <strong>OpenModelica</strong>
              <span>{{ fmtMs(g.omc.wallMs) }} cold wall</span>
            </div>
            <div class="ms-tbar-track">
              <div class="seg seg-fe" :style="{ width: pct(g.omc.frontendBackendMs, g.maxMs) }" />
              <div class="seg seg-cg" :style="{ width: pct(g.omc.codegenMs, g.maxMs) }" />
              <div class="seg seg-gcc" :style="{ width: pct(g.omc.gccCompileMs, g.maxMs) }" />
              <div class="seg seg-sim" :style="{ width: pct(g.omc.simBinaryMs, g.maxMs) }" />
            </div>
            <div class="ms-tval">
              <strong>{{ fmtMs(g.omc.simulateTotalMs) }}</strong>
              <span>{{ fmtMs(g.omc.gccCompileMs) }} in gcc</span>
            </div>
          </div>

          <div class="ms-trow">
            <div class="ms-tlabel">
              <strong>ModelScript OpenIPSL</strong>
              <span>Sparse Arena LU (0 gcc)</span>
            </div>
            <div class="ms-tbar-track">
              <div class="seg seg-ms" :style="{ width: pct(g.msOpenIpslMs, g.maxMs) }" />
            </div>
            <div class="ms-tval">
              <strong>{{ fmtMs(g.msOpenIpslMs) }}</strong>
              <span class="ms-speedup">{{ g.speedupOpenIpsl }}× faster</span>
            </div>
          </div>

          <div class="ms-trow">
            <div class="ms-tlabel">
              <strong>ModelScript PSS/E-compat</strong>
              <span>Clean-room RK4</span>
            </div>
            <div class="ms-tbar-track">
              <div class="seg seg-nat" :style="{ width: pct(g.nativeMs, g.maxMs) }" />
            </div>
            <div class="ms-tval">
              <strong>{{ fmtMs(g.nativeMs) }}</strong>
              <span class="ms-speedup">{{ g.speedupNative }}× faster</span>
            </div>
          </div>
        </div>
      </div>
    </template>

    <div class="ms-syria3-kpis">
      <div class="ms-kpi">
        <span class="kl">AC Power Flow (28-Bus)</span>
        <span class="kv">{{ syriaBench.studies.iterations }} iters · {{ syriaBench.studies.powerFlowMs }} ms</span>
      </div>
      <div class="ms-kpi">
        <span class="kl">28-Bus MS OpenIPSL vs. OpenModelica</span>
        <span class="kv">{{ syriaBench.full.rmse.msOpenIpslVsOmc.toFixed(5) }} pu RMSE</span>
      </div>
      <div class="ms-kpi">
        <span class="kl">28-Bus MS PSS/E-compat vs. OpenModelica</span>
        <span class="kv">{{ syriaBench.full.rmse.nativeVsOmc.toFixed(5) }} pu RMSE</span>
      </div>
    </div>

    <figcaption class="ms-syria3-foot">{{ envFooter }}</figcaption>
  </figure>
</template>

<style scoped>
.ms-syria3-card {
  margin: 24px 0;
  padding: 18px 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-syria3-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 12px;
}

.ms-syria3-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
  margin-bottom: 2px;
}

.ms-syria3-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  line-height: 1.35;
  color: var(--vp-c-text-1);
}

.ms-syria3-sub {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: var(--vp-c-text-2);
}

.ms-syria3-tabs,
.ms-scope-pills {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}

.ms-mode-pill,
.ms-mini-pill {
  padding: 5px 11px;
  font-size: 12px;
  font-weight: 600;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: all 0.15s ease;
}

.ms-mini-pill {
  padding: 4px 10px;
  font-size: 11.5px;
}

.ms-mode-pill.active,
.ms-mini-pill.active {
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.ms-syria3-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  margin-bottom: 12px;
  border-radius: 10px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}

.ms-series-toggles {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: 12px;
  color: var(--vp-c-text-1);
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
  background: #2563eb;
}

.sw-ms {
  background: #059669;
}

.sw-omc {
  background: #d97706;
}

.ms-panel {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}

.ms-panel-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 8px;
}

.ms-panel-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-panel-sub {
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.ms-pass-badge {
  flex-shrink: 0;
  padding: 2px 8px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  color: #059669;
  background: color-mix(in srgb, #059669 14%, transparent);
}

.ms-syria3-svg {
  width: 100%;
  height: auto;
  display: block;
  cursor: crosshair;
}

.ms-plot-box {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-divider);
  stroke-width: 1;
}

.ms-fault-band {
  fill: color-mix(in srgb, #ef4444 13%, transparent);
}

.ms-fault-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: 700;
  fill: #dc2626;
}

.ms-grid-line {
  stroke: var(--vp-c-divider);
  stroke-width: 0.8;
  stroke-dasharray: 2 3;
}

.ms-axis-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  fill: var(--vp-c-text-2);
}

.ms-line-nat {
  fill: none;
  stroke: #2563eb;
  stroke-width: 2.2;
}

.ms-line-omc {
  fill: none;
  stroke: #d97706;
  stroke-width: 2.4;
  stroke-dasharray: 2 3.5;
}

.ms-line-ms {
  fill: none;
  stroke: #059669;
  stroke-width: 2;
  stroke-dasharray: 6 3;
}

.ms-cursor-line {
  stroke: var(--vp-c-text-3);
  stroke-width: 1;
  stroke-dasharray: 3 2;
}

.ms-cursor-line.is-active {
  stroke: var(--vp-c-brand-1);
}

.ms-dot-nat {
  fill: #2563eb;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-dot-ms {
  fill: #059669;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-dot-omc {
  fill: #d97706;
  stroke: var(--vp-c-bg);
  stroke-width: 1.4;
}

.ms-syria3-readout {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--vp-c-divider);
  font-size: 12px;
}

.rk {
  font-family: var(--vp-font-family-mono);
  font-weight: 700;
  color: var(--vp-c-brand-1);
}

.rv {
  color: var(--vp-c-text-1);
}

.r-rmse {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-2);
}

.ms-timing-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  padding: 8px 12px;
  margin-bottom: 12px;
  border-radius: 9px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.ms-timing-legend span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.lg {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 3px;
}

.lg-fe,
.seg-fe {
  background: #94a3b8;
}

.lg-cg,
.seg-cg {
  background: #f59e0b;
}

.lg-gcc,
.seg-gcc {
  background: #dc2626;
}

.lg-sim,
.seg-sim {
  background: #fb7185;
}

.lg-ms,
.seg-ms {
  background: #059669;
}

.lg-nat,
.seg-nat {
  background: #2563eb;
}

.ms-timing-groups {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ms-tgroup {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}

.ms-tgroup-title {
  font-size: 13px;
  font-weight: 700;
  color: var(--vp-c-text-1);
  margin-bottom: 10px;
}

.ms-trow {
  display: grid;
  grid-template-columns: 185px minmax(0, 1fr) 120px;
  align-items: center;
  gap: 12px;
  padding: 6px 0;
}

@media (max-width: 720px) {
  .ms-trow {
    grid-template-columns: 1fr;
    gap: 4px;
  }
}

.ms-tlabel {
  display: flex;
  flex-direction: column;
  font-size: 12px;
  line-height: 1.3;
}

.ms-tlabel span {
  font-size: 10.5px;
  color: var(--vp-c-text-2);
}

.ms-tbar-track {
  display: flex;
  height: 18px;
  border-radius: 5px;
  overflow: hidden;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
}

.seg {
  height: 100%;
  transition: width 0.25s ease;
}

.ms-tval {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  line-height: 1.3;
}

.ms-tval span {
  font-size: 10.5px;
  color: var(--vp-c-text-2);
}

.ms-speedup {
  color: #059669 !important;
  font-weight: 700;
}

.ms-syria3-kpis {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-top: 12px;
}

@media (max-width: 820px) {
  .ms-syria3-kpis {
    grid-template-columns: 1fr;
  }
}

.ms-kpi {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 12px;
  border-radius: 9px;
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
}

.kl {
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}

.kv {
  font-family: var(--vp-font-family-mono);
  font-size: 13.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-syria3-foot {
  margin-top: 10px;
  font-size: 11px;
  color: var(--vp-c-text-3);
  text-align: center;
}
</style>
