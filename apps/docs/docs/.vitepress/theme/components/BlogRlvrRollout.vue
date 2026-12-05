<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";

interface GateResult {
  name: string;
  pass: boolean;
  detail: string;
}

interface RolloutCandidate {
  id: string;
  label: string;
  tag: string;
  reward: number;
  patch: string;
  sarif: string;
  gates: GateResult[];
}

interface ScaleBenchmark {
  n: number;
  label: string;
  msMs: number;
  omcMs: number;
  speedup: number;
}

const CANDIDATES: RolloutCandidate[] = [
  {
    id: "syntax-err",
    label: "Candidate A · Broken Syntax",
    tag: "Reward 0.00",
    reward: 0.0,
    patch: `Modelica.Blocks.Continuous.PID shoulderPid(
  k = 34.0, Ti = 0.40 Td = 0.12); // missing comma before Td`,
    sarif: `[M1002] Error (line 2:24): Expected ',' or ')' before 'Td'. RLVR episode terminated at G1.`,
    gates: [
      { name: "G1 · WASM GLR Syntax", pass: false, detail: "M1002 parse error (< 1 ms)" },
      { name: "G2 · SI Units & Anti-Hack", pass: false, detail: "Skipped (G1 failed)" },
      { name: "G3 · Nominal DAE + STL", pass: false, detail: "Skipped" },
      { name: "G4 · Hidden-Corner Zonotope", pass: false, detail: "Skipped" },
    ],
  },
  {
    id: "anti-hack",
    label: "Candidate B · Reward Hack",
    tag: "Reward 0.25",
    reward: 0.25,
    patch: `// Policy attempts to force tcpY directly instead of tuning PID
tcpY = 0.969; // conflicts with MultiBody forward kinematics equation!`,
    sarif: `[M7803] Error (Structural Contradiction): Constant-folded tcpY = 0.969 duplicates/conflicts with kinematic chain (G2 blocked).`,
    gates: [
      { name: "G1 · WASM GLR Syntax", pass: true, detail: "Valid Modelica CST" },
      { name: "G2 · SI Units & Anti-Hack", pass: false, detail: "M7803 duplicate/constant-hack rejected" },
      { name: "G3 · Nominal DAE + STL", pass: false, detail: "Blocked by anti-hack guard" },
      { name: "G4 · Hidden-Corner Zonotope", pass: false, detail: "Blocked by anti-hack guard" },
    ],
  },
  {
    id: "point-only",
    label: "Candidate C · Overfit Nominal",
    tag: "Reward 0.50",
    reward: 0.5,
    patch: `Modelica.Blocks.Continuous.PID shoulderPid(
  k = 19.5, Ti = 0.85, Td = 0.06, Nd = 4.0); // soft gains hug conveyor floor`,
    sarif: `[G4_ZONOTOPE_BREACH] Nominal point run passes (min tcpY = 0.271 m), but hidden corner ±10% J/τ dips to 0.241 m < 0.250 m floor at t = 1.48 s.`,
    gates: [
      { name: "G1 · WASM GLR Syntax", pass: true, detail: "Valid Modelica CST" },
      { name: "G2 · SI Units & Anti-Hack", pass: true, detail: "All equations balanced & unit-safe" },
      { name: "G3 · Nominal DAE + STL", pass: true, detail: "Nominal tcpY = 0.271 m >= 0.250 m" },
      { name: "G4 · Hidden-Corner Zonotope", pass: false, detail: "Uncertain tube hits 0.241 m (BREACH)" },
    ],
  },
  {
    id: "verified",
    label: "Candidate D · Formally Proved",
    tag: "Reward 1.00",
    reward: 1.0,
    patch: `Modelica.Blocks.Continuous.PID shoulderPid(
  k = 28.0, Ti = 0.45, Td = 0.12, Nd = 4.0); // damped tracking across hidden J/τ corners`,
    sarif: `[RLVR_PASS] All 4 gates verified · Zonotope min tcpY = 0.294 m (+43.5 mm margin) · 0 hidden-corner violations.`,
    gates: [
      { name: "G1 · WASM GLR Syntax", pass: true, detail: "0 syntax errors" },
      { name: "G2 · SI Units & Anti-Hack", pass: true, detail: "Balanced DAE · 0 M780x violations" },
      { name: "G3 · Nominal DAE + STL", pass: true, detail: "Nominal pick-and-place settles in 2.0 s" },
      { name: "G4 · Hidden-Corner Zonotope", pass: true, detail: "PROVED SAFE (+43.5 mm margin, 4.02 ms)" },
    ],
  },
];

// Measured median end-to-end CoupledPDE Flatten + Simulate timings from launch-benchmarks.json
const SCALES: ScaleBenchmark[] = [
  { n: 100, label: "N = 100", msMs: 28.1, omcMs: 493.9, speedup: 17.6 },
  { n: 1000, label: "N = 1,000", msMs: 73.0, omcMs: 1399.9, speedup: 19.2 },
  { n: 5000, label: "N = 5,000", msMs: 342.3, omcMs: 7837.6, speedup: 22.9 },
  { n: 10000, label: "N = 10,000", msMs: 1551.1, omcMs: 12756.7, speedup: 8.2 },
];

const selectedId = ref<string>("point-only");
const scaleIdx = ref<number>(1);

const activeCandidate = computed(
  () => CANDIDATES.find((c) => c.id === selectedId.value) ?? CANDIDATES[3]!,
);

const meanReward = CANDIDATES.reduce((s, c) => s + c.reward, 0) / CANDIDATES.length;
const groupAdvantage = computed(() => activeCandidate.value.reward - meanReward);

const activeScale = computed(() => SCALES[scaleIdx.value] ?? SCALES[1]!);
const msBarWidthPct = computed(() =>
  Math.max(3, Math.round((activeScale.value.msMs / activeScale.value.omcMs) * 1000) / 10),
);
const msEpsPerMin = computed(() => Math.round((60_000 / activeScale.value.msMs) * 10) / 10);
const omcEpsPerMin = computed(() => Math.round((60_000 / activeScale.value.omcMs) * 10) / 10);
</script>

<template>
  <figure class="ms-rlvr-card" aria-label="Interactive RLVR 4-Gate Grader and Rollout Throughput">
    <div class="ms-rlvr-head">
      <div>
        <div class="ms-rlvr-eyebrow">@modelscript/rlvr-core · GRPO Multi-Gate Oracle</div>
        <h4 class="ms-rlvr-title">How a Group of 4 AI Policy Patches Is Graded Inside <code>RlvrEnvironment</code></h4>
      </div>
      <div class="ms-rlvr-reward-box">
        <span class="rw-pill" :class="activeCandidate.reward === 1 ? 'is-full' : activeCandidate.reward > 0 ? 'is-mid' : 'is-zero'">
          Reward {{ activeCandidate.reward.toFixed(2) }}
        </span>
        <span class="adv-pill" :class="groupAdvantage >= 0 ? 'is-pos' : 'is-neg'">
          GRPO Advantage {{ groupAdvantage >= 0 ? "+" : "" }}{{ groupAdvantage.toFixed(2) }}
        </span>
      </div>
    </div>

    <!-- Candidate selector -->
    <div class="ms-cand-tabs" role="tablist">
      <button
        v-for="cand in CANDIDATES"
        :key="cand.id"
        type="button"
        role="tab"
        :aria-selected="selectedId === cand.id"
        class="ms-cand-btn"
        :class="{ active: selectedId === cand.id }"
        @click="selectedId = cand.id"
      >
        <span class="cand-lbl">{{ cand.label }}</span>
        <span class="cand-tag">{{ cand.tag }}</span>
      </button>
    </div>

    <div class="ms-rlvr-body">
      <!-- Left: candidate patch + SARIF output -->
      <div class="ms-rlvr-left">
        <div class="ms-sub-kicker">Policy Candidate Diff (<code>RoboticArmMultiBody.mo</code>)</div>
        <pre class="ms-patch-pre">{{ activeCandidate.patch }}</pre>

        <div class="ms-sub-kicker">Structured Feedback Returned to Agent (<code>SARIF / observation</code>)</div>
        <div class="ms-sarif-box" :class="activeCandidate.reward === 1 ? 'is-ok' : 'is-fail'">
          {{ activeCandidate.sarif }}
        </div>
      </div>

      <!-- Right: 4-Gate Verdict Checklist -->
      <div class="ms-rlvr-gates">
        <div class="ms-sub-kicker">4-Gate Anti-Hack Rubric (<code>evaluateRubricVerdict</code>)</div>
        <div
          v-for="gate in activeCandidate.gates"
          :key="gate.name"
          class="ms-gate-row"
          :class="gate.pass ? 'is-pass' : 'is-fail'"
        >
          <span class="gate-mark">{{ gate.pass ? "PASS" : "FAIL" }}</span>
          <div class="gate-text">
            <div class="gate-name">{{ gate.name }}</div>
            <div class="gate-detail">{{ gate.detail }}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- Measured Rollout Throughput Bar -->
    <div class="ms-tput-panel">
      <div class="ms-tput-top">
        <span class="ms-sub-kicker">Why Speed Unlocks RLVR: Measured Single-Worker Rollout Latency (CoupledPDE)</span>
        <div class="ms-scale-pills">
          <button
            v-for="(sc, idx) in SCALES"
            :key="sc.n"
            type="button"
            class="ms-scale-btn"
            :class="{ active: scaleIdx === idx }"
            @click="scaleIdx = idx"
          >
            {{ sc.label }}
          </button>
        </div>
      </div>

      <div class="ms-bar-row">
        <div class="ms-bar-lbl">
          <strong>ModelScript WASM</strong> (no C codegen/GCC)
          <span class="ms-bar-num">{{ activeScale.msMs }} ms · ~{{ msEpsPerMin }} episodes/min/worker ({{ activeScale.speedup }}× faster)</span>
        </div>
        <div class="ms-bar-track">
          <div class="ms-bar-fill is-ms" :style="{ width: `${msBarWidthPct}%` }" />
        </div>
      </div>

      <div class="ms-bar-row">
        <div class="ms-bar-lbl">
          <strong>OpenModelica</strong> (flatten + C codegen + GCC + run)
          <span class="ms-bar-num">{{ activeScale.omcMs }} ms · ~{{ omcEpsPerMin }} episodes/min/worker</span>
        </div>
        <div class="ms-bar-track">
          <div class="ms-bar-fill is-omc" style="width: 100%" />
        </div>
      </div>
    </div>
  </figure>
</template>

<style scoped>
.ms-rlvr-card {
  margin: 28px 0;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-rlvr-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 14px;
}

.ms-rlvr-eyebrow,
.ms-sub-kicker {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-rlvr-title {
  margin: 4px 0 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-rlvr-reward-box {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.rw-pill,
.adv-pill {
  padding: 5px 11px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 700;
}

.rw-pill.is-full,
.adv-pill.is-pos {
  background: rgba(16, 185, 129, 0.14);
  color: #059669;
  border: 1px solid rgba(16, 185, 129, 0.35);
}

.dark .rw-pill.is-full,
.dark .adv-pill.is-pos {
  color: #34d399;
}

.rw-pill.is-mid {
  background: rgba(245, 158, 11, 0.14);
  color: #b45309;
  border: 1px solid rgba(245, 158, 11, 0.38);
}

.dark .rw-pill.is-mid {
  color: #fbbf24;
}

.rw-pill.is-zero,
.adv-pill.is-neg {
  background: rgba(239, 68, 68, 0.14);
  color: #dc2626;
  border: 1px solid rgba(239, 68, 68, 0.38);
}

.dark .rw-pill.is-zero,
.dark .adv-pill.is-neg {
  color: #f87171;
}

.ms-cand-tabs {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 8px;
  margin-bottom: 14px;
}

.ms-cand-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 8px 11px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  cursor: pointer;
  text-align: left;
}

.ms-cand-btn.active {
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 50%, var(--vp-c-bg));
}

.cand-lbl {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.cand-tag {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-2);
}

.ms-rlvr-body {
  display: grid;
  grid-template-columns: minmax(0, 1.05fr) minmax(0, 0.95fr);
  gap: 14px;
  margin-bottom: 14px;
}

@media (max-width: 780px) {
  .ms-rlvr-body {
    grid-template-columns: 1fr;
  }
}

.ms-rlvr-left,
.ms-rlvr-gates {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ms-patch-pre {
  margin: 0;
  padding: 10px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--vp-c-text-1);
}

.ms-sarif-box {
  padding: 9px 11px;
  border-radius: 8px;
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  line-height: 1.45;
}

.ms-sarif-box.is-ok {
  background: rgba(16, 185, 129, 0.11);
  border: 1px solid rgba(16, 185, 129, 0.35);
  color: #065f46;
}

.dark .ms-sarif-box.is-ok {
  color: #6ee7b7;
}

.ms-sarif-box.is-fail {
  background: rgba(239, 68, 68, 0.1);
  border: 1px solid rgba(239, 68, 68, 0.35);
  color: #991b1b;
}

.dark .ms-sarif-box.is-fail {
  color: #fca5a5;
}

.ms-gate-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 7px 9px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
}

.gate-mark {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 800;
  padding: 3px 7px;
  border-radius: 6px;
  flex-shrink: 0;
}

.ms-gate-row.is-pass .gate-mark {
  background: rgba(16, 185, 129, 0.16);
  color: #059669;
}

.dark .ms-gate-row.is-pass .gate-mark {
  color: #34d399;
}

.ms-gate-row.is-fail .gate-mark {
  background: rgba(239, 68, 68, 0.16);
  color: #dc2626;
}

.dark .ms-gate-row.is-fail .gate-mark {
  color: #f87171;
}

.gate-name {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.gate-detail {
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.ms-tput-panel {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ms-tput-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.ms-scale-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ms-scale-btn {
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  cursor: pointer;
}

.ms-scale-btn.active {
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
}

.ms-bar-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ms-bar-lbl {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
  color: var(--vp-c-text-1);
}

.ms-bar-num {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.ms-bar-track {
  height: 10px;
  border-radius: 999px;
  background: var(--vp-c-bg-soft);
  overflow: hidden;
  border: 1px solid var(--vp-c-divider);
}

.ms-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 0.25s ease;
}

.ms-bar-fill.is-ms {
  background: linear-gradient(90deg, #059669, #10b981);
}

.ms-bar-fill.is-omc {
  background: #d97706;
  opacity: 0.72;
}
</style>
