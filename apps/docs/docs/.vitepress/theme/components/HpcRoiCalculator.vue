<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import MsIcon from "./MsIcon.vue";

type DomainId =
  | "psse-n1"
  | "modelica-uq"
  | "spice-pvt"
  | "olga-flow-assurance"
  | "adas-openscenario"
  | "cad-cae-parametric";

type PreviewTabId = "report-html" | "gatekeeper";

interface DomainSpec {
  id: DomainId;
  label: string;
  shortLabel: string;
  templateId: string;
  ciPreset: string;
  cliPath: string;
  defaultShardSize: number;
  desktopSecPerCase: number;
  hpcSecPerCase: number;
  creditsPer1k: number;
  metricName: string;
  metricUnit: string;
  minVal: string;
  meanVal: string;
  p95Val: string;
  maxVal: string;
  passRate: string;
  // Normalized SVG x-coordinates in [44..316] track range
  svgMinX: number;
  svgMeanX: number;
  svgP95X: number;
  svgMaxX: number;
  thresholdLabel: string;
}

const domains: readonly DomainSpec[] = [
  {
    id: "psse-n1",
    label: "PSS/E N-1 Contingency",
    shortLabel: "PSS/E N-1",
    templateId: "psse-n1",
    ciPreset: "power-grid",
    cliPath: "./grid",
    defaultShardSize: 250,
    desktopSecPerCase: 4.2,
    hpcSecPerCase: 2.8,
    creditsPer1k: 1.2,
    metricName: "Bus Voltage (pu)",
    metricUnit: "pu",
    minVal: "0.962",
    meanVal: "0.994",
    p95Val: "1.028",
    maxVal: "1.041",
    passRate: "99.4%",
    svgMinX: 44,
    svgMeanX: 158,
    svgP95X: 268,
    svgMaxX: 314,
    thresholdLabel: "NERC TPL-001-5 (0.95–1.05 pu)",
  },
  {
    id: "modelica-uq",
    label: "Modelica UQ",
    shortLabel: "Modelica UQ",
    templateId: "modelica-uq",
    ciPreset: "mbse",
    cliPath: "./models",
    defaultShardSize: 250,
    desktopSecPerCase: 6.5,
    hpcSecPerCase: 3.6,
    creditsPer1k: 1.5,
    metricName: "Step Overshoot (%)",
    metricUnit: "%",
    minVal: "1.8",
    meanVal: "6.4",
    p95Val: "11.2",
    maxVal: "13.9",
    passRate: "98.8%",
    svgMinX: 44,
    svgMeanX: 146,
    svgP95X: 254,
    svgMaxX: 314,
    thresholdLabel: "Max Overshoot <= 15.0%",
  },
  {
    id: "spice-pvt",
    label: "SPICE PVT Corners",
    shortLabel: "SPICE PVT",
    templateId: "spice-pvt",
    ciPreset: "pcb",
    cliPath: "./netlists",
    defaultShardSize: 500,
    desktopSecPerCase: 3.4,
    hpcSecPerCase: 2.1,
    creditsPer1k: 0.9,
    metricName: "Phase Margin (deg)",
    metricUnit: "deg",
    minVal: "48.2",
    meanVal: "63.5",
    p95Val: "74.1",
    maxVal: "79.4",
    passRate: "99.1%",
    svgMinX: 44,
    svgMeanX: 174,
    svgP95X: 266,
    svgMaxX: 314,
    thresholdLabel: "AEC-Q100 Margin >= 45 deg",
  },
  {
    id: "olga-flow-assurance",
    label: "OLGA Flow Assurance",
    shortLabel: "OLGA Flow",
    templateId: "olga-flow-assurance",
    ciPreset: "pipeline",
    cliPath: "./subsea",
    defaultShardSize: 100,
    desktopSecPerCase: 28.0,
    hpcSecPerCase: 16.0,
    creditsPer1k: 4.8,
    metricName: "Hydrate Margin (K)",
    metricUnit: "K",
    minVal: "2.4",
    meanVal: "7.1",
    p95Val: "11.8",
    maxVal: "14.2",
    passRate: "97.6%",
    svgMinX: 44,
    svgMeanX: 152,
    svgP95X: 260,
    svgMaxX: 314,
    thresholdLabel: "API RP 14E Subcooling >= 2.0 K",
  },
  {
    id: "adas-openscenario",
    label: "OpenSCENARIO ADAS Fuzzing",
    shortLabel: "ADAS Fuzzing",
    templateId: "adas-openscenario",
    ciPreset: "aerospace",
    cliPath: "./scenarios",
    defaultShardSize: 200,
    desktopSecPerCase: 12.5,
    hpcSecPerCase: 7.2,
    creditsPer1k: 2.6,
    metricName: "Min TTC Margin (s)",
    metricUnit: "s",
    minVal: "0.84",
    meanVal: "2.15",
    p95Val: "3.42",
    maxVal: "4.10",
    passRate: "98.2%",
    svgMinX: 44,
    svgMeanX: 164,
    svgP95X: 262,
    svgMaxX: 314,
    thresholdLabel: "ISO 21448 SOTIF TTC >= 0.75 s",
  },
  {
    id: "cad-cae-parametric",
    label: "STEP -> FEA/CFD Parametric",
    shortLabel: "STEP -> FEA/CFD",
    templateId: "cad-cae-parametric",
    ciPreset: "aerospace",
    cliPath: "./cad",
    defaultShardSize: 100,
    desktopSecPerCase: 45.0,
    hpcSecPerCase: 22.0,
    creditsPer1k: 6.5,
    metricName: "Peak Von Mises (MPa)",
    metricUnit: "MPa",
    minVal: "112",
    meanVal: "184",
    p95Val: "238",
    maxVal: "264",
    passRate: "99.0%",
    svgMinX: 44,
    svgMeanX: 166,
    svgP95X: 268,
    svgMaxX: 314,
    thresholdLabel: "ASME BPVC Allow <= 280 MPa",
  },
];

const sampleOptions = [100, 1000, 5000, 10000, 50000, 100000] as const;
const shardConcurrencyOptions = [4, 16, 32, 64] as const;

const selectedDomainId = ref<DomainId>("psse-n1");
const selectedSamples = ref<(typeof sampleOptions)[number]>(10000);
const selectedShards = ref<(typeof shardConcurrencyOptions)[number]>(32);
const activePreviewTab = ref<PreviewTabId>("report-html");
const previewTabRefs = ref<HTMLButtonElement[]>([]);
const copiedKey = ref<string | null>(null);

const previewTabs = [
  {
    id: "report-html" as const,
    label: "Zero-CDN report.html Preview",
    badge: "CSP script-src 'none'",
  },
  {
    id: "gatekeeper" as const,
    label: "5-Stage ISO Grid Code Gatekeeper",
    badge: "Ed25519 Scorecard",
  },
] as const;

interface GatekeeperStage {
  stage: string;
  name: string;
  metric: string;
  threshold: string;
  status: string;
}

const gatekeeperStages: readonly GatekeeperStage[] = [
  {
    stage: "Stage 1",
    name: "MOD-032",
    metric: "148/148 buses valid",
    threshold: "Qmax/Vmin schema & bounds",
    status: "PASS",
  },
  {
    stage: "Stage 2",
    name: "Flat-Start",
    metric: "0.14% drift (10 s)",
    threshold: "<= 1.0% steady-state equilibrium",
    status: "PASS",
  },
  {
    stage: "Stage 3",
    name: "SCR 1.5",
    metric: "Stable to SCR 1.2",
    threshold: "Weak-grid oscillation damping",
    status: "PASS",
  },
  {
    stage: "Stage 4",
    name: "IEEE 2800",
    metric: "LVRT & HVRT cleared",
    threshold: "0 momentary cessation trips",
    status: "PASS",
  },
  {
    stage: "Stage 5",
    name: "EMT/RMS NRMSE 2.1%",
    metric: "2.1% active-power NRMSE",
    threshold: "FERC Order 901 <= 10.0%",
    status: "PASS",
  },
];

const activeDomain = computed<DomainSpec>(() => {
  return domains.find((d) => d.id === selectedDomainId.value) ?? domains[0]!;
});

const effectiveShardSize = computed<number>(() => {
  const perWorker = Math.max(1, Math.ceil(selectedSamples.value / selectedShards.value));
  return Math.min(activeDomain.value.defaultShardSize, perWorker);
});

const totalShards = computed<number>(() => {
  return Math.max(1, Math.ceil(selectedSamples.value / effectiveShardSize.value));
});

const effectiveConcurrency = computed<number>(() => {
  return Math.min(totalShards.value, selectedShards.value);
});

const waves = computed<number>(() => {
  return Math.max(1, Math.ceil(totalShards.value / effectiveConcurrency.value));
});

const desktopSeconds = computed<number>(() => {
  return Math.round(selectedSamples.value * activeDomain.value.desktopSecPerCase);
});

const hpcSeconds = computed<number>(() => {
  const bundleStagingOverheadSec = 18;
  return Math.round(bundleStagingOverheadSec + waves.value * effectiveShardSize.value * activeDomain.value.hpcSecPerCase);
});

const speedupFactor = computed<string>(() => {
  const ratio = desktopSeconds.value / Math.max(1, hpcSeconds.value);
  return ratio >= 100 ? `${Math.round(ratio)}×` : `${ratio.toFixed(1)}×`;
});

const estimatedCredits = computed<number>(() => {
  const raw = (selectedSamples.value / 1000) * activeDomain.value.creditsPer1k;
  return Math.max(0.5, Math.round(raw * 10) / 10);
});

const avoidedSeats = computed<number>(() => {
  return Math.max(1, effectiveConcurrency.value - 1);
});

const sbatchDirective = computed<string>(() => {
  return `#SBATCH --array=0-${totalShards.value - 1}%${effectiveConcurrency.value}`;
});

const sweepCliCommand = computed<string>(() => {
  const d = activeDomain.value;
  return `msx sweep run ${d.cliPath} --template ${d.templateId} --samples ${selectedSamples.value} --shard-size ${effectiveShardSize.value} --max-parallel ${effectiveConcurrency.value} --target hpc --report-html report.html`;
});

const ciGateCommand = computed<string>(() => {
  const d = activeDomain.value;
  return `msx ci gate ${d.cliPath} --preset ${d.ciPreset} --sarif results.sarif --junit junit.xml --dossier dossier.json`;
});

const violationCount = computed<number>(() => {
  const pct = Number.parseFloat(activeDomain.value.passRate);
  const failFrac = Math.max(0, (100 - pct) / 100);
  return Math.round(selectedSamples.value * failFrac);
});

function formatDuration(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const mins = Math.round(totalSeconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatNumber(n: number): string {
  return n.toLocaleString("en-US");
}

function onPreviewTabKeydown(event: KeyboardEvent, index: number): void {
  let nextIndex = index;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    nextIndex = (index + 1) % previewTabs.length;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    nextIndex = (index - 1 + previewTabs.length) % previewTabs.length;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = previewTabs.length - 1;
  } else {
    return;
  }
  event.preventDefault();
  const nextTab = previewTabs[nextIndex];
  if (nextTab) {
    activePreviewTab.value = nextTab.id;
    previewTabRefs.value[nextIndex]?.focus();
  }
}

async function copyText(key: string, value: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    copiedKey.value = key;
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null;
    }, 1800);
  } catch {
    /* clipboard unavailable in non-secure contexts */
  }
}
</script>

<template>
  <section class="hpc-roi" aria-label="Interactive Desktop vs. HPC ROI Calculator and Sample Deliverables Preview">
    <div class="roi-container">
      <header class="roi-head">
        <span class="ms-eyebrow">Workload &amp; ROI estimator</span>
        <h2 class="roi-title">Desktop seat vs. sharded HPC sweeps</h2>
        <p class="roi-lead">
          Size your Slurm or Kubernetes shard matrix, compare single-seat workstation runtime against sharded HPC
          execution, and inspect zero-login output deliverables before starting a pilot.
        </p>
      </header>

      <div class="roi-shell">
        <!-- Controls Bar -->
        <div class="roi-controls">
          <div class="roi-control-group">
            <span class="roi-control-label" id="roi-domain-label">Engineering Domain &amp; Template</span>
            <div class="roi-pill-row" role="radiogroup" aria-labelledby="roi-domain-label">
              <button
                v-for="domain in domains"
                :key="domain.id"
                type="button"
                role="radio"
                class="roi-pill"
                :class="{ active: selectedDomainId === domain.id }"
                :aria-checked="selectedDomainId === domain.id"
                @click="selectedDomainId = domain.id"
              >
                <span class="roi-pill-main">{{ domain.label }}</span>
                <code class="roi-pill-code">{{ domain.templateId }}</code>
              </button>
            </div>
          </div>

          <div class="roi-control-split">
            <div class="roi-control-group">
              <span class="roi-control-label" id="roi-samples-label">Sweep Samples</span>
              <div class="roi-chip-row" role="radiogroup" aria-labelledby="roi-samples-label">
                <button
                  v-for="count in sampleOptions"
                  :key="count"
                  type="button"
                  role="radio"
                  class="roi-chip"
                  :class="{ active: selectedSamples === count }"
                  :aria-checked="selectedSamples === count"
                  @click="selectedSamples = count"
                >
                  {{ formatNumber(count) }}
                </button>
              </div>
            </div>

            <div class="roi-control-group">
              <span class="roi-control-label" id="roi-shards-label">Parallel Worker Shards</span>
              <div class="roi-chip-row" role="radiogroup" aria-labelledby="roi-shards-label">
                <button
                  v-for="shards in shardConcurrencyOptions"
                  :key="shards"
                  type="button"
                  role="radio"
                  class="roi-chip"
                  :class="{ active: selectedShards === shards }"
                  :aria-checked="selectedShards === shards"
                  @click="selectedShards = shards"
                >
                  {{ shards }} workers
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Live KPI Cards -->
        <div class="roi-kpis" aria-live="polite">
          <article class="roi-kpi-card">
            <div class="roi-kpi-top">
              <span class="roi-kpi-label">Wall-Clock Time &amp; Speedup</span>
              <span class="roi-kpi-badge pass">{{ speedupFactor }} faster</span>
            </div>
            <div class="roi-time-compare">
              <div class="roi-time-col">
                <span class="roi-time-caption">Single-Seat Desktop</span>
                <strong class="roi-time-val muted">{{ formatDuration(desktopSeconds) }}</strong>
              </div>
              <span class="roi-time-arrow" aria-hidden="true">→</span>
              <div class="roi-time-col">
                <span class="roi-time-caption">ModelScript HPC ({{ effectiveConcurrency }} shards)</span>
                <strong class="roi-time-val brand">{{ formatDuration(hpcSeconds) }}</strong>
              </div>
            </div>
            <p class="roi-kpi-foot">
              {{ totalShards }} shards × {{ effectiveShardSize }} samples/shard across {{ waves }} wave{{
                waves === 1 ? "" : "s"
              }}
            </p>
          </article>

          <article class="roi-kpi-card">
            <div class="roi-kpi-top">
              <span class="roi-kpi-label">Compute Credits &amp; Seat Avoidance</span>
              <span class="roi-kpi-badge info">{{ avoidedSeats }} seats avoided</span>
            </div>
            <div class="roi-credit-row">
              <div class="roi-time-col">
                <span class="roi-time-caption">Hosted HPC Credits</span>
                <strong class="roi-time-val">{{ estimatedCredits }} credits</strong>
              </div>
              <div class="roi-time-col">
                <span class="roi-time-caption">Avoided CI GUI Seats</span>
                <strong class="roi-time-val">{{ avoidedSeats }} floating seats</strong>
              </div>
            </div>
            <p class="roi-kpi-foot">
              Zero per-worker seat tax on-prem (Slurm / K8s Indexed Jobs) with Enterprise Appliance.
            </p>
          </article>
        </div>

        <!-- Generated Slurm Directive & CLI Dispatch -->
        <div class="roi-dispatch-box">
          <div class="roi-dispatch-head">
            <span class="roi-control-label">Generated Scheduler Directive &amp; Headless CLI Commands</span>
            <code class="roi-sbatch-pill">{{ sbatchDirective }}</code>
          </div>

          <div class="roi-cmd-stack">
            <div class="roi-cmd-bar">
              <span class="roi-cmd-tag">Slurm</span>
              <code class="roi-cmd-text">{{ sbatchDirective }}</code>
              <button
                type="button"
                class="roi-copy-btn"
                @click="copyText('sbatch', sbatchDirective)"
              >
                <MsIcon :name="copiedKey === 'sbatch' ? 'check' : 'copy'" :size="12" />
                {{ copiedKey === "sbatch" ? "Copied" : "Copy" }}
              </button>
            </div>

            <div class="roi-cmd-bar">
              <span class="roi-cmd-tag">Sweep</span>
              <code class="roi-cmd-text">{{ sweepCliCommand }}</code>
              <button
                type="button"
                class="roi-copy-btn"
                @click="copyText('sweep', sweepCliCommand)"
              >
                <MsIcon :name="copiedKey === 'sweep' ? 'check' : 'copy'" :size="12" />
                {{ copiedKey === "sweep" ? "Copied" : "Copy" }}
              </button>
            </div>

            <div class="roi-cmd-bar">
              <span class="roi-cmd-tag">CI Gate</span>
              <code class="roi-cmd-text">{{ ciGateCommand }}</code>
              <button
                type="button"
                class="roi-copy-btn"
                @click="copyText('ci', ciGateCommand)"
              >
                <MsIcon :name="copiedKey === 'ci' ? 'check' : 'copy'" :size="12" />
                {{ copiedKey === "ci" ? "Copied" : "Copy" }}
              </button>
            </div>
          </div>
        </div>

        <!-- Sample Deliverables Preview (2 Accessible Tabs, Zero-Login) -->
        <div class="roi-preview">
          <div class="roi-preview-header">
            <div>
              <span class="roi-control-label">Sample Deliverables Preview (Zero-Login)</span>
              <p class="roi-preview-sub">
                Inspect the air-gap-safe HTML sweep dashboard and ISO Grid Code Gatekeeper scorecard produced by
                <code>msx sweep run</code> and <code>msx ci gate</code>.
              </p>
            </div>

            <div class="roi-tablist" role="tablist" aria-label="Sample deliverable previews">
              <button
                v-for="(tab, idx) in previewTabs"
                :key="tab.id"
                :ref="
                  (el) => {
                    if (el) previewTabRefs[idx] = el as HTMLButtonElement;
                  }
                "
                :id="`roi-preview-tab-${tab.id}`"
                type="button"
                role="tab"
                class="roi-tab"
                :class="{ active: activePreviewTab === tab.id }"
                :aria-selected="activePreviewTab === tab.id"
                :tabindex="activePreviewTab === tab.id ? 0 : -1"
                :aria-controls="`roi-preview-panel-${tab.id}`"
                @click="activePreviewTab = tab.id"
                @keydown="onPreviewTabKeydown($event, idx)"
              >
                <span class="roi-tab-label">{{ tab.label }}</span>
                <span class="roi-tab-badge">{{ tab.badge }}</span>
              </button>
            </div>
          </div>

          <!-- Tab A: Zero-CDN report.html Sweep Dashboard -->
          <div
            v-show="activePreviewTab === 'report-html'"
            id="roi-preview-panel-report-html"
            role="tabpanel"
            aria-labelledby="roi-preview-tab-report-html"
            class="roi-preview-panel"
          >
            <div class="roi-report-topbar">
              <div class="roi-report-meta">
                <strong>{{ activeDomain.label }} — Sweep Summary</strong>
                <code>report.html · sha256:9f4c82b1…e81a</code>
              </div>
              <div class="roi-report-badges">
                <span class="roi-badge-mono">Zero External CDN</span>
                <span class="roi-badge-mono">CSP: script-src 'none'</span>
              </div>
            </div>

            <div class="roi-report-kpis">
              <div class="roi-mini-kpi">
                <span>Pass Rate</span>
                <strong class="pass">{{ activeDomain.passRate }}</strong>
              </div>
              <div class="roi-mini-kpi">
                <span>Samples Completed</span>
                <strong>{{ formatNumber(selectedSamples) }} / {{ formatNumber(selectedSamples) }}</strong>
              </div>
              <div class="roi-mini-kpi">
                <span>Shards Merged</span>
                <strong>{{ totalShards }} / {{ totalShards }}</strong>
              </div>
              <div class="roi-mini-kpi">
                <span>Threshold Violations</span>
                <strong>{{ formatNumber(violationCount) }}</strong>
              </div>
            </div>

            <div class="roi-svg-box">
              <div class="roi-svg-caption">
                <span>{{ activeDomain.metricName }} Distribution</span>
                <span class="roi-svg-threshold">{{ activeDomain.thresholdLabel }}</span>
              </div>
              <svg
                viewBox="0 0 360 94"
                class="roi-range-svg"
                role="img"
                :aria-label="`Whisker range chart for ${activeDomain.metricName}: min ${activeDomain.minVal}, mean ${activeDomain.meanVal}, p95 ${activeDomain.p95Val}, max ${activeDomain.maxVal}`"
              >
                <line x1="24" y1="46" x2="336" y2="46" class="svg-track" />
                <line x1="24" y1="38" x2="24" y2="54" class="svg-tick" />
                <line x1="180" y1="38" x2="180" y2="54" class="svg-tick" />
                <line x1="336" y1="38" x2="336" y2="54" class="svg-tick" />

                <!-- Full min-to-max whisker -->
                <rect
                  :x="activeDomain.svgMinX"
                  y="41"
                  :width="activeDomain.svgMaxX - activeDomain.svgMinX"
                  height="10"
                  rx="5"
                  class="svg-span"
                />
                <!-- Central 95% band -->
                <rect
                  :x="activeDomain.svgMinX"
                  y="39"
                  :width="activeDomain.svgP95X - activeDomain.svgMinX"
                  height="14"
                  rx="7"
                  class="svg-band"
                />

                <!-- Markers -->
                <circle :cx="activeDomain.svgMinX" cy="46" r="5" class="svg-marker-min" />
                <circle :cx="activeDomain.svgMeanX" cy="46" r="6" class="svg-marker-mean" />
                <line
                  :x1="activeDomain.svgP95X"
                  y1="28"
                  :x2="activeDomain.svgP95X"
                  y2="64"
                  class="svg-marker-p95"
                />
                <circle :cx="activeDomain.svgMaxX" cy="46" r="5" class="svg-marker-max" />

                <!-- Labels above -->
                <text :x="activeDomain.svgMinX" y="21" text-anchor="middle" class="svg-label">min</text>
                <text :x="activeDomain.svgMeanX" y="21" text-anchor="middle" class="svg-label svg-label-strong">
                  mean
                </text>
                <text :x="activeDomain.svgP95X" y="21" text-anchor="middle" class="svg-label svg-label-warn">
                  p95
                </text>
                <text :x="activeDomain.svgMaxX" y="21" text-anchor="middle" class="svg-label">max</text>

                <!-- Values below -->
                <text :x="activeDomain.svgMinX" y="80" text-anchor="middle" class="svg-val">
                  {{ activeDomain.minVal }}
                </text>
                <text :x="activeDomain.svgMeanX" y="80" text-anchor="middle" class="svg-val svg-val-strong">
                  {{ activeDomain.meanVal }}
                </text>
                <text :x="activeDomain.svgP95X" y="80" text-anchor="middle" class="svg-val svg-val-warn">
                  {{ activeDomain.p95Val }}
                </text>
                <text :x="activeDomain.svgMaxX" y="80" text-anchor="middle" class="svg-val">
                  {{ activeDomain.maxVal }}
                </text>
              </svg>
            </div>

            <div class="roi-shard-summary">
              <span>
                <strong>Shard Reduction:</strong> {{ totalShards }}/{{ totalShards }} shards completed ({{
                  effectiveConcurrency
                }} max parallel · {{ formatDuration(hpcSeconds) }} wall-clock)
              </span>
              <code>JSON &amp; CSV export via inline data: URI</code>
            </div>
          </div>

          <!-- Tab B: 5-Stage ISO Grid Code Gatekeeper Scorecard -->
          <div
            v-show="activePreviewTab === 'gatekeeper'"
            id="roi-preview-panel-gatekeeper"
            role="tabpanel"
            aria-labelledby="roi-preview-tab-gatekeeper"
            class="roi-preview-panel"
          >
            <div class="roi-report-topbar">
              <div class="roi-report-meta">
                <strong>ISO Grid Code Gatekeeper Scorecard · Sunridge Solar + BESS (250 MVA / 230 kV)</strong>
                <code>POST /api/v1/grid-gatekeeper/evaluate · Western Interconnection</code>
              </div>
              <div class="roi-report-badges">
                <span class="roi-verdict-pill">APPROVED</span>
                <span class="roi-badge-mono">Ed25519: a4f9…c302</span>
              </div>
            </div>

            <div class="roi-stage-chain" aria-label="5-stage ISO Grid Code Gatekeeper pipeline">
              <div v-for="(item, idx) in gatekeeperStages" :key="item.name" class="roi-stage-node-wrap">
                <div class="roi-stage-card">
                  <div class="roi-stage-top">
                    <span class="roi-stage-num">{{ item.stage }}</span>
                    <span class="roi-stage-status">{{ item.status }}</span>
                  </div>
                  <strong class="roi-stage-name">{{ item.name }}</strong>
                  <span class="roi-stage-metric">{{ item.metric }}</span>
                  <span class="roi-stage-thresh">{{ item.threshold }}</span>
                </div>
                <span v-if="idx < gatekeeperStages.length - 1" class="roi-stage-arrow" aria-hidden="true">→</span>
              </div>
            </div>

            <div class="roi-receipt-box">
              <div class="roi-receipt-item">
                <span>Ed25519 Receipt</span>
                <code>msx_sig_v1:a4f981c0e29b…7f13c302</code>
              </div>
              <div class="roi-receipt-item">
                <span>Artifact Digest</span>
                <code>sha256:6b2e91d4a7c0…58a90e44</code>
              </div>
              <div class="roi-receipt-item">
                <span>Regulatory Dossier</span>
                <code>NERC RSAW · NIST OSCAL 1.1 · FERC Order 901</code>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hpc-roi {
  margin: 28px 0 36px;
}

.roi-container {
  width: 100%;
}

.roi-head {
  max-width: 820px;
  margin: 0 auto 28px;
  text-align: center;
}

.roi-title {
  margin: 0;
  padding: 0;
  border: 0;
  font-size: clamp(1.4rem, 2.5vw, 2rem);
  line-height: 1.2;
  font-weight: var(--ms-fw-bold);
  letter-spacing: var(--ms-tracking-tight);
  color: var(--vp-c-text-1);
}

.roi-lead {
  margin: 12px auto 0;
  max-width: 660px;
  font-size: var(--text-sm);
  line-height: var(--leading-md);
  color: var(--vp-c-text-2);
}

.roi-shell {
  border-radius: 18px;
  border: 1px solid var(--ms-border-strong);
  background: linear-gradient(180deg, var(--vp-c-bg-soft), var(--vp-c-bg));
  box-shadow: var(--ms-shadow-card);
  overflow: hidden;
  display: grid;
  gap: 0;
}

/* ── Controls ── */
.roi-controls {
  padding: 20px 24px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  display: grid;
  gap: 16px;
}

.roi-control-group {
  display: grid;
  gap: 8px;
}

.roi-control-label {
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  text-transform: uppercase;
  letter-spacing: var(--ms-tracking-wide);
  color: var(--vp-c-text-2);
}

.roi-pill-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.roi-pill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-medium);
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}

.roi-pill:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
  color: var(--vp-c-text-1);
}

.roi-pill.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-text-1);
}

.roi-pill-main {
  font-weight: var(--ms-fw-semibold);
}

.roi-pill-code {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
  background: transparent;
  padding: 0;
  white-space: nowrap;
}

.roi-pill.active .roi-pill-code {
  color: var(--vp-c-brand-1);
}

.roi-control-split {
  display: grid;
  grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr);
  gap: 16px;
}

.roi-chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.roi-chip {
  padding: 6px 12px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}

.roi-chip:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
  color: var(--vp-c-text-1);
}

.roi-chip.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

/* ── KPI Cards ── */
.roi-kpis {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  padding: 20px 24px 0;
}

.roi-kpi-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.roi-kpi-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.roi-kpi-label {
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-2);
}

.roi-kpi-badge {
  padding: 2px 9px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-bold);
}

.roi-kpi-badge.pass {
  color: var(--ms-status-pass-fg);
  background: var(--ms-status-pass-bg);
  border: 1px solid var(--ms-status-pass-border);
}

.roi-kpi-badge.info {
  color: var(--ms-status-info-fg);
  background: var(--ms-status-info-bg);
  border: 1px solid var(--ms-status-info-border);
}

.roi-time-compare {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}

.roi-credit-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

.roi-time-col {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.roi-time-caption {
  font-size: var(--text-2xs);
  color: var(--vp-c-text-3);
}

.roi-time-val {
  font-family: var(--vp-font-family-mono);
  font-size: clamp(1.1rem, 1.8vw, 1.4rem);
  font-weight: var(--ms-fw-bold);
  color: var(--vp-c-text-1);
  font-variant-numeric: tabular-nums;
}

.roi-time-val.muted {
  color: var(--vp-c-text-2);
}

.roi-time-val.brand {
  color: var(--vp-c-brand-1);
}

.roi-time-arrow {
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-lg);
  color: var(--vp-c-text-3);
}

.roi-kpi-foot {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--vp-c-text-2);
  line-height: 1.4;
}

/* ── Slurm & CLI Dispatch ── */
.roi-dispatch-box {
  padding: 16px 24px 20px;
  display: grid;
  gap: 10px;
}

.roi-dispatch-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.roi-sbatch-pill {
  padding: 3px 10px;
  border-radius: 6px;
  border: 1px solid var(--ms-status-info-border);
  background: var(--ms-status-info-bg);
  color: var(--ms-status-info-fg);
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
}

.roi-cmd-stack {
  display: grid;
  gap: 8px;
}

.roi-cmd-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--ms-bg-inset);
}

.roi-cmd-tag {
  flex-shrink: 0;
  padding: 2px 7px;
  border-radius: 5px;
  background: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: var(--ms-fw-bold);
}

.roi-cmd-text {
  flex: 1;
  min-width: 0;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  line-height: 1.45;
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.roi-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 4px 9px;
  border-radius: 7px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-2);
  cursor: pointer;
}

.roi-copy-btn:hover {
  color: var(--vp-c-brand-1);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
}

/* ── Sample Deliverables Preview ── */
.roi-preview {
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
  padding: 20px 24px 24px;
  display: grid;
  gap: 16px;
}

.roi-preview-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.roi-preview-sub {
  margin: 4px 0 0;
  font-size: var(--text-xs);
  color: var(--vp-c-text-2);
  line-height: 1.45;
}

.roi-preview-sub code {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  color: var(--vp-c-text-1);
}

.roi-tablist {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 8px;
}

.roi-tab {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 13px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}

.roi-tab:hover {
  color: var(--vp-c-text-1);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
}

.roi-tab.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  box-shadow: 0 6px 18px -14px rgba(6, 182, 212, 0.65);
}

.roi-tab-label {
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
}

.roi-tab-badge {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  color: var(--vp-c-text-3);
}

.roi-tab.active .roi-tab-badge {
  color: var(--vp-c-brand-1);
}

.roi-preview-panel {
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  display: grid;
  gap: 14px;
}

.roi-report-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.roi-report-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.roi-report-meta strong {
  font-size: var(--text-sm);
  color: var(--vp-c-text-1);
}

.roi-report-meta code {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
  background: transparent;
  padding: 0;
}

.roi-report-badges {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.roi-badge-mono {
  padding: 3px 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-2);
}

.roi-verdict-pill {
  padding: 3px 10px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: var(--ms-fw-bold);
  color: var(--ms-status-pass-fg);
  background: var(--ms-status-pass-bg);
  border: 1px solid var(--ms-status-pass-border);
}

/* Report.html KPIs & SVG */
.roi-report-kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
}

.roi-mini-kpi {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.roi-mini-kpi span {
  font-size: var(--text-2xs);
  color: var(--vp-c-text-3);
}

.roi-mini-kpi strong {
  font-family: var(--vp-font-family-mono);
  font-size: clamp(0.75rem, 2.7vw, 0.875rem);
  color: var(--vp-c-text-1);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.roi-mini-kpi strong.pass {
  color: var(--ms-status-pass-fg);
}

.roi-svg-box {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--ms-schematic-bg);
}

.roi-svg-caption {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-2);
  margin-bottom: 4px;
}

.roi-svg-threshold {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
}

.roi-range-svg {
  display: block;
  width: 100%;
  max-height: 112px;
  height: auto;
}

.svg-track {
  stroke: var(--vp-c-divider);
  stroke-width: 2;
}

.svg-tick {
  stroke: var(--vp-c-text-3);
  stroke-width: 1.25;
}

.svg-span {
  fill: color-mix(in srgb, var(--vp-c-text-3) 18%, transparent);
}

.svg-band {
  fill: color-mix(in srgb, var(--hue-cyan) 24%, transparent);
  stroke: var(--hue-cyan);
  stroke-width: 1.25;
}

.svg-marker-min {
  fill: var(--hue-teal);
}

.svg-marker-mean {
  fill: var(--vp-c-brand-1);
  stroke: var(--vp-c-bg);
  stroke-width: 2;
}

.svg-marker-p95 {
  stroke: var(--hue-amber);
  stroke-width: 2.25;
  stroke-dasharray: 3 2;
}

.svg-marker-max {
  fill: var(--hue-indigo);
}

.svg-label {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  fill: var(--vp-c-text-3);
}

.svg-label-strong {
  fill: var(--vp-c-brand-1);
  font-weight: 700;
}

.svg-label-warn {
  fill: var(--hue-amber);
  font-weight: 700;
}

.svg-val {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  fill: var(--vp-c-text-2);
}

.svg-val-strong {
  fill: var(--vp-c-text-1);
  font-weight: 700;
}

.svg-val-warn {
  fill: var(--hue-amber);
  font-weight: 600;
}

.roi-shard-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: var(--text-xs);
  color: var(--vp-c-text-2);
}

.roi-shard-summary code {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-3);
  background: transparent;
  padding: 0;
}

/* Gatekeeper 5-stage pipeline */
.roi-stage-chain {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}

.roi-stage-node-wrap {
  display: flex;
  align-items: stretch;
  gap: 6px;
}

.roi-stage-card {
  flex: 1;
  min-width: 0;
  padding: 10px;
  border-radius: 10px;
  border: 1px solid var(--ms-status-pass-border);
  background: color-mix(in srgb, var(--ms-status-pass-bg) 55%, var(--vp-c-bg-soft));
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.roi-stage-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}

.roi-stage-num {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  color: var(--vp-c-text-3);
}

.roi-stage-status {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-weight: var(--ms-fw-bold);
  color: var(--ms-status-pass-fg);
}

.roi-stage-name {
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-bold);
  color: var(--vp-c-text-1);
}

.roi-stage-metric {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  color: var(--vp-c-text-1);
}

.roi-stage-thresh {
  font-size: 10.5px;
  line-height: 1.3;
  color: var(--vp-c-text-2);
}

.roi-stage-arrow {
  display: flex;
  align-items: center;
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-sm);
  color: var(--vp-c-text-3);
}

.roi-receipt-box {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--ms-bg-inset);
}

.roi-receipt-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.roi-receipt-item span {
  font-size: 10.5px;
  color: var(--vp-c-text-3);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}

.roi-receipt-item code {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 960px) {
  .roi-pill-row {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .roi-control-split,
  .roi-kpis,
  .roi-receipt-box {
    grid-template-columns: 1fr;
  }

  .roi-stage-chain {
    grid-template-columns: 1fr;
  }

  .roi-stage-arrow {
    display: none;
  }

  .roi-report-kpis {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 768px) {
  .roi-pill,
  .roi-chip,
  .roi-copy-btn,
  .roi-tab {
    min-height: 40px;
  }
}

@media (max-width: 640px) {
  .roi-controls,
  .roi-kpis,
  .roi-dispatch-box,
  .roi-preview {
    padding-left: 16px;
    padding-right: 16px;
  }

  .roi-pill-row,
  .roi-credit-row {
    grid-template-columns: 1fr;
  }
}
</style>

<style>
.VPHome section.hpc-roi {
  margin: 0;
  padding: 24px 0 72px;
}

.VPHome .hpc-roi .roi-container {
  max-width: var(--vp-layout-max-width, 1440px);
  margin: 0 auto;
  padding: 0 24px;
}

@media (min-width: 960px) {
  .VPHome .hpc-roi .roi-container {
    padding: 0 32px;
  }
}
</style>
