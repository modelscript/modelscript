<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import benchData from "../data/blog-launch-benchmarks.generated.json";

type BasisMode = "comparable" | "all";
type DisplayMode = "bars" | "table";

interface SuiteItem {
  id: string;
  name: string;
  subtitle: string;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  comparable: number;
  pctComparable: number;
  pctAll: number;
  badgeText: string;
  runtimeErrors: number;
  durationText: string;
  notes: string;
}

const basisMode = ref<BasisMode>("comparable");
const displayMode = ref<DisplayMode>("bars");
const selectedId = ref<string>("msl-flatten");

const suites = computed<SuiteItem[]>(() => {
  const syr = benchData.syriaParity.full;
  const omc = benchData.compat.omcTestsuite;
  const mf = benchData.compat.mslFlatten;
  const ms = benchData.compat.mslSimulate;

  return [
    {
      id: "syria",
      name: "Syria 400/230 kV Transient Parity",
      subtitle: "vs. OpenIPSL 3.1.0 (Full 28-Bus Fault)",
      passed: syr.passedSignals,
      failed: syr.totalSignals - syr.passedSignals,
      skipped: 0,
      total: syr.totalSignals,
      comparable: syr.totalSignals,
      pctComparable: 100,
      pctAll: 100,
      badgeText: `Bus 101 RMSE ${syr.bus101Rmse.toExponential(2)} (${syr.nativeMs} ms)`,
      runtimeErrors: 0,
      durationText: `${syr.nativeMs} ms WASM vs ${(syr.projectedMs / 1000).toFixed(2)} s Modelica`,
      notes: `All ${syr.passedSignals}/${syr.totalSignals} signals pass within the 15% NRMSE gate (max ${(syr.maxNrmse * 100).toFixed(2)}% NRMSE).`,
    },
    {
      id: "omc",
      name: "OpenModelica Flattening Suite",
      subtitle: `${omc.total.toLocaleString()} tests (${omc.runnable.toLocaleString()} runnable)`,
      passed: omc.passed,
      failed: omc.failed,
      skipped: omc.skipped,
      total: omc.total,
      comparable: omc.runnable,
      pctComparable: omc.passPctRunnable,
      pctAll: omc.passPctAll,
      badgeText: `${omc.passed.toLocaleString()} / ${omc.runnable.toLocaleString()} runnable`,
      runtimeErrors: 0,
      durationText: `${omc.wallSec} s wall time`,
      notes: `${omc.skipped} tests require excluded frontends/files; ${omc.passed.toLocaleString()} of ${omc.runnable.toLocaleString()} runnable tests match OMC output.`,
    },
    {
      id: "msl-flatten",
      name: "MSL 4.0.0 Flattening Parity",
      subtitle: `${mf.total} Examples (${mf.comparable} comparable vs OMC)`,
      passed: mf.matches,
      failed: mf.diffs + mf.timeouts + mf.msErrors,
      skipped: mf.omcErrors + mf.skipped,
      total: mf.total,
      comparable: mf.comparable,
      pctComparable: mf.matchPctComparable,
      pctAll: mf.matchPctAll,
      badgeText: `${mf.exactVarPctComparable}% exact var counts (${mf.exactVarCounts}/${mf.comparable})`,
      runtimeErrors: mf.msErrors,
      durationText: `${mf.durationSec.toFixed(1)} s wall time`,
      notes: `${mf.exactVarCounts} of ${mf.comparable} comparable examples (${mf.exactVarPctComparable}%) match exact flattened variable counts with 0 ModelScript crashes; ${mf.diffs} canonical-ordering/binding diffs and ${mf.timeouts} timeouts remain.`,
    },
    {
      id: "msl-sim",
      name: "MSL 4.0.0 Simulation Parity (1e-3, 30 s)",
      subtitle: `${ms.total} Examples (${ms.comparable} comparable, DOPRI5)`,
      passed: ms.matches,
      failed: ms.diffs + ms.timeouts + ms.msErrors,
      skipped: ms.omcErrors + ms.skipped,
      total: ms.total,
      comparable: ms.comparable,
      pctComparable: ms.matchPctComparable,
      pctAll: ms.matchPctAll,
      badgeText: `${ms.msErrors} runtime error across ${ms.total}`,
      runtimeErrors: ms.msErrors,
      durationText: `${ms.durationSec.toFixed(1)} s wall time`,
      notes: `${ms.matches}/${ms.comparable} comparable trajectories pass 1e-3 relative tolerance across 30 s; ${ms.omcErrors} fail inside OMC itself, ${ms.timeouts} hit solver timeout budget, and only ${ms.msErrors} ModelScript runtime error occurs across ${ms.total} examples.`,
    },
  ];
});

const selectedSuite = computed(() => suites.value.find((s) => s.id === selectedId.value) ?? suites.value[0]);

function pctWidth(count: number, suite: SuiteItem): number {
  const denom = basisMode.value === "comparable" ? Math.max(1, suite.comparable) : Math.max(1, suite.total);
  return Math.max(0, Math.min(100, (count / denom) * 100));
}

const envFooter = computed(() => {
  const e = benchData.env;
  return `Measured ${e.date.slice(0, 10)} (${e.gitSha}) · ${e.cpu} (${e.cores} cores, ${e.memGb} GB) · Node ${e.node} · ${e.omcVersion}`;
});
</script>

<template>
  <figure class="ms-compat-card">
    <div class="ms-compat-head">
      <div>
        <div class="ms-compat-eyebrow">Open-Truth Benchmark Matrix</div>
        <h4 class="ms-compat-title">Modelica &amp; Power-Grid Verification vs OpenModelica</h4>
        <p class="ms-compat-sub">
          Click any suite to inspect exact pass, diff, timeout, error, and OMC-excluded breakdowns.
        </p>
      </div>

      <div class="ms-compat-controls">
        <div class="ms-seg" role="group" aria-label="Denominator basis">
          <button
            type="button"
            class="ms-seg-btn"
            :class="{ active: basisMode === 'comparable' }"
            @click="basisMode = 'comparable'"
          >
            Comparable / Runnable
          </button>
          <button
            type="button"
            class="ms-seg-btn"
            :class="{ active: basisMode === 'all' }"
            @click="basisMode = 'all'"
          >
            All Models
          </button>
        </div>

        <div class="ms-seg" role="group" aria-label="Display format">
          <button
            type="button"
            class="ms-seg-btn"
            :class="{ active: displayMode === 'bars' }"
            @click="displayMode = 'bars'"
          >
            Interactive Bars
          </button>
          <button
            type="button"
            class="ms-seg-btn"
            :class="{ active: displayMode === 'table' }"
            @click="displayMode = 'table'"
          >
            Summary Table
          </button>
        </div>
      </div>
    </div>

    <div v-if="displayMode === 'bars'" class="ms-bars-list">
      <button
        v-for="s in suites"
        :key="s.id"
        type="button"
        class="ms-suite-row"
        :class="{ active: s.id === selectedId }"
        @click="selectedId = s.id"
      >
        <div class="ms-suite-meta">
          <span class="ms-suite-name">{{ s.name }}</span>
          <span class="ms-suite-sub">{{ s.subtitle }}</span>
        </div>

        <div class="ms-bar-wrap">
          <div class="ms-bar-track">
            <div
              class="ms-bar-seg is-pass"
              :style="{ width: `${pctWidth(s.passed, s).toFixed(2)}%` }"
            >
              <span v-if="pctWidth(s.passed, s) >= 10">{{ s.passed.toLocaleString() }}</span>
            </div>
            <div
              class="ms-bar-seg is-fail"
              :style="{ width: `${pctWidth(s.failed, s).toFixed(2)}%` }"
            >
              <span v-if="pctWidth(s.failed, s) >= 10">{{ s.failed.toLocaleString() }}</span>
            </div>
            <div
              v-if="basisMode === 'all' && s.skipped > 0"
              class="ms-bar-seg is-skip"
              :style="{ width: `${pctWidth(s.skipped, s).toFixed(2)}%` }"
            >
              <span v-if="pctWidth(s.skipped, s) >= 8">{{ s.skipped.toLocaleString() }}</span>
            </div>
          </div>

          <div class="ms-bar-stat">
            <span class="ms-pct">
              {{ basisMode === "comparable" ? `${s.pctComparable.toFixed(1)}%` : `${s.pctAll.toFixed(1)}%` }}
            </span>
            <span class="ms-badge-sub">{{ s.badgeText }}</span>
          </div>
        </div>
      </button>

      <div class="ms-legend">
        <span><i class="dot is-pass" /> Pass / Match</span>
        <span><i class="dot is-fail" /> Diff / Fail / Timeout</span>
        <span v-if="basisMode === 'all'"><i class="dot is-skip" /> Skipped / OMC Excluded</span>
      </div>

      <div class="ms-detail-box">
        <div class="ms-detail-top">
          <strong>{{ selectedSuite.name }}</strong>
          <span class="ms-detail-time">{{ selectedSuite.durationText }}</span>
        </div>
        <p class="ms-detail-notes">{{ selectedSuite.notes }}</p>
        <div class="ms-detail-chips">
          <span>Passed/Matched: <code>{{ selectedSuite.passed.toLocaleString() }}</code></span>
          <span>Diff/Fail/Timeout: <code>{{ selectedSuite.failed.toLocaleString() }}</code></span>
          <span>Skipped/OMC Err: <code>{{ selectedSuite.skipped.toLocaleString() }}</code></span>
          <span>MS Runtime Errors: <code>{{ selectedSuite.runtimeErrors }}</code></span>
        </div>
      </div>
    </div>

    <div v-else class="ms-table-wrap">
      <table>
        <thead>
          <tr>
            <th>Verification Suite</th>
            <th>Passed / Matched</th>
            <th>Basis</th>
            <th>Overall</th>
            <th>Comparable / Runnable</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="s in suites" :key="s.id">
            <td><strong>{{ s.name }}</strong></td>
            <td>{{ s.passed.toLocaleString() }}</td>
            <td>{{ s.subtitle }}</td>
            <td><strong>{{ s.pctAll.toFixed(1) }}%</strong></td>
            <td><strong>{{ s.pctComparable.toFixed(1) }}%</strong> · {{ s.badgeText }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <figcaption class="ms-compat-foot">{{ envFooter }}</figcaption>
  </figure>
</template>

<style scoped>
.ms-compat-card {
  margin: 24px 0;
  padding: 18px 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-compat-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 14px;
}

.ms-compat-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-compat-title {
  margin: 4px 0 2px;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-compat-sub {
  margin: 0;
  font-size: 12.5px;
  color: var(--vp-c-text-2);
}

.ms-compat-controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ms-seg {
  display: inline-flex;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 2px;
  gap: 2px;
}

.ms-seg-btn {
  padding: 4px 10px;
  border-radius: 999px;
  border: none;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.ms-seg-btn.active {
  background: color-mix(in srgb, var(--vp-c-brand-soft) 65%, var(--vp-c-bg));
  color: var(--vp-c-text-1);
}

.ms-bars-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ms-suite-row {
  display: grid;
  grid-template-columns: minmax(210px, 0.9fr) minmax(0, 1.4fr);
  gap: 14px;
  align-items: center;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  text-align: left;
  cursor: pointer;
}

.ms-suite-row.active {
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 24%, var(--vp-c-bg));
}

@media (max-width: 760px) {
  .ms-suite-row {
    grid-template-columns: 1fr;
    gap: 8px;
  }
}

.ms-suite-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ms-suite-name {
  font-size: 13px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-suite-sub {
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.ms-bar-wrap {
  display: flex;
  align-items: center;
  gap: 12px;
}

.ms-bar-track {
  flex: 1 1 auto;
  height: 28px;
  border-radius: 7px;
  overflow: hidden;
  display: flex;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-bar-seg {
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  color: #ffffff;
  transition: width 0.2s ease;
}

.ms-bar-seg.is-pass { background: #10b981; }
.ms-bar-seg.is-fail { background: #d97706; }
.ms-bar-seg.is-skip { background: #64748b; }

.ms-bar-stat {
  min-width: 175px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 1px;
}

.ms-pct {
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  font-weight: 800;
  color: var(--vp-c-text-1);
}

.ms-badge-sub {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  color: var(--vp-c-text-2);
}

.ms-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 3px;
  vertical-align: middle;
  margin-right: 4px;
}

.dot.is-pass { background: #10b981; }
.dot.is-fail { background: #d97706; }
.dot.is-skip { background: #64748b; }

.ms-detail-box {
  margin-top: 4px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.ms-detail-top {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 8px;
  font-size: 13.5px;
  color: var(--vp-c-text-1);
}

.ms-detail-time {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  color: var(--vp-c-text-2);
}

.ms-detail-notes {
  margin: 6px 0 10px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
}

.ms-detail-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.ms-table-wrap {
  overflow-x: auto;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 6px 10px;
}

.ms-table-wrap table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  margin: 0;
}

.ms-table-wrap th,
.ms-table-wrap td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--vp-c-divider);
  text-align: right;
  color: var(--vp-c-text-1);
}

.ms-table-wrap th:first-child,
.ms-table-wrap td:first-child {
  text-align: left;
}

.ms-compat-foot {
  margin-top: 10px;
  font-size: 11.5px;
  color: var(--vp-c-text-3);
}
</style>
