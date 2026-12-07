<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";
import type { IconName } from "../data/icons";
import MsIcon from "./MsIcon.vue";

type TabId = "ci-cd" | "hpc-sweeps" | "sovereign-ai" | "zero-egress";

interface ShowcaseTab {
  id: TabId;
  label: string;
  badge: string;
  icon: IconName;
  summary: string;
}

const tabs: ShowcaseTab[] = [
  {
    id: "ci-cd",
    label: "Headless CI/CD gate",
    badge: "6 Presets · SARIF",
    icon: "terminal",
    summary:
      "Gate pull requests with deterministic linting, safety invariants, SARIF 2.1.0, JUnit XML, and signed compliance dossiers.",
  },
  {
    id: "hpc-sweeps",
    label: "Sharded HPC sweeps (100k+)",
    badge: "Slurm · K8s Indexed",
    icon: "grid",
    summary:
      "Fan out Monte Carlo and N-1 contingency sweeps across Slurm job arrays or Kubernetes Indexed Jobs with SHA-256 bundle aggregation.",
  },
  {
    id: "sovereign-ai",
    label: "Sovereign AI & RLVR factory",
    badge: "4-Gate Datasets · GRPO",
    icon: "bot",
    summary:
      "Compile decades of locked ITAR, CEII, and proprietary archives into 4-gate pre-train shards and 22-oracle Slurm RLVR workers inside your enclave.",
  },
  {
    id: "zero-egress",
    label: "Zero-egress appliance",
    badge: "13/13 Air-Gap Checks",
    icon: "shield",
    summary:
      "Separate your Control Plane from a Zero-Egress Compute Plane with continuous self-tests and fail-closed 503 tamper detection.",
  },
];

const activeTab = ref<TabId>("ci-cd");
const tabRefs = ref<HTMLButtonElement[]>([]);
const copiedKey = ref<string | null>(null);

const presets = [
  { id: "power-grid", label: "power-grid", domain: "IEEE 2800 / PSS/E" },
  { id: "mbse", label: "mbse", domain: "SysML v2 / Modelica" },
  { id: "pcb", label: "pcb", domain: "KiCad / SPICE" },
  { id: "pipeline", label: "pipeline", domain: "OLGA / Multiphase" },
  { id: "aerospace", label: "aerospace", domain: "DO-178C / ARP4754A" },
  { id: "medical", label: "medical", domain: "FDA 21 CFR 820" },
] as const;

const selectedPreset = ref<(typeof presets)[number]["id"]>("power-grid");

const ciCommand = computed(
  () =>
    `msx ci gate --preset ${selectedPreset.value} --sarif results.sarif --junit junit.xml --dossier dossier.json`,
);

const exitCodes = [
  { code: "0", label: "Pass", detail: "All lint, safety & compliance gates satisfied", tone: "pass" },
  { code: "1", label: "Lint fail", detail: "Syntax, type, unit, or structural diagnostic error", tone: "warn" },
  { code: "2", label: "Safety / gate fail", detail: "Contract, STL, or preset threshold violation", tone: "fail" },
  { code: "3", label: "Infra / config error", detail: "Invalid preset, missing artifact, or runtime error", tone: "info" },
] as const;

const sweepCommand =
  "msx sweep run ./grid --template psse-n1 --samples 10000 --shard-size 250 --target hpc --report-html sweep.html";

interface ShardCell {
  index: number;
  status: "done" | "running" | "queued";
}

// 40 shards (0..39) for 10,000 samples at shard-size 250, bounded by %32 concurrency
const shardGrid: ShardCell[] = Array.from({ length: 40 }, (_, index) => ({
  index,
  status: index < 24 ? "done" : index < 32 ? "running" : "queued",
}));

const airgapVerifyCommand = "npx tsx scripts/ops/verify-airgap-zero-egress.ts";

const sovereignAiCommand =
  "msx ml-dataset compile ./vault --out-dir ./shards --shard-size 256 --recipe-name @enclave/multiphysics-v1";

const parityCommand = "npx tsx scripts/bench/generate-parity-report.ts";

const anchorLanguages = [
  "modelica",
  "sysml2",
  "psse",
  "pscad",
  "ampl",
  "spice",
  "kicad",
  "olga",
] as const;

function selectTab(id: TabId): void {
  activeTab.value = id;
}

function onTabKeydown(event: KeyboardEvent, index: number): void {
  let nextIndex = index;
  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    nextIndex = (index + 1) % tabs.length;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    nextIndex = (index - 1 + tabs.length) % tabs.length;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = tabs.length - 1;
  } else {
    return;
  }
  event.preventDefault();
  const nextTab = tabs[nextIndex];
  if (nextTab) {
    activeTab.value = nextTab.id;
    tabRefs.value[nextIndex]?.focus();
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
  <section class="ms-section home-enterprise-hpc" aria-label="Enterprise CI/CD, HPC sweeps, and zero-egress compliance">
    <div class="ms-container">
      <header class="ehpc-head">
        <span class="ms-eyebrow">Works with your existing tools</span>
        <h2 class="ms-h2 ehpc-title">Wrap your toolchain in CI gates, HPC sweeps, and signed evidence</h2>
        <p class="ms-lead">
          Add deterministic verification, sharded batch simulation, and verifiable audit trails around your existing
          Modelica, SysML v2, PSS/E, PSCAD, SPICE, KiCad, AMPL, and OLGA workflows.
        </p>
      </header>

      <div class="ehpc-shell">
        <div class="ehpc-tablist" role="tablist" aria-label="Enterprise capabilities">
          <button
            v-for="(tab, idx) in tabs"
            :key="tab.id"
            :ref="
              (el) => {
                if (el) tabRefs[idx] = el as HTMLButtonElement;
              }
            "
            :id="`ehpc-tab-${tab.id}`"
            type="button"
            role="tab"
            class="ehpc-tab"
            :class="{ active: activeTab === tab.id }"
            :aria-selected="activeTab === tab.id"
            :tabindex="activeTab === tab.id ? 0 : -1"
            :aria-controls="`ehpc-panel-${tab.id}`"
            @click="selectTab(tab.id)"
            @keydown="onTabKeydown($event, idx)"
          >
            <span class="ehpc-tab-icon">
              <MsIcon :name="tab.icon" :size="18" :duotone="true" />
            </span>
            <span class="ehpc-tab-meta">
              <span class="ehpc-tab-label">{{ tab.label }}</span>
              <span class="ehpc-tab-badge">{{ tab.badge }}</span>
            </span>
          </button>
        </div>

        <!-- Tab 1: Headless CI/CD Gate -->
        <div
          v-show="activeTab === 'ci-cd'"
          id="ehpc-panel-ci-cd"
          role="tabpanel"
          aria-labelledby="ehpc-tab-ci-cd"
          class="ehpc-panel"
        >
          <div class="ehpc-panel-top">
            <div>
              <h3>Headless CI/CD gate</h3>
              <p>{{ tabs[0].summary }}</p>
            </div>
            <a class="ehpc-guide-link" href="/guide/ci-cd">
              CI/CD guide <MsIcon name="arrowRight" :size="14" :stroke="2" />
            </a>
          </div>

          <div class="ehpc-cmd-bar">
            <span class="ehpc-cmd-prompt" aria-hidden="true">$</span>
            <code class="ehpc-cmd-text">{{ ciCommand }}</code>
            <button type="button" class="ehpc-copy-btn" @click="copyText('ci', ciCommand)">
              <MsIcon :name="copiedKey === 'ci' ? 'check' : 'copy'" :size="13" />
              {{ copiedKey === "ci" ? "Copied" : "Copy" }}
            </button>
          </div>

          <div class="ehpc-two-col">
            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">6 Turnkey Gate Presets</span>
                <span class="ehpc-subcard-hint">Click to preview command</span>
              </div>
              <div class="ehpc-preset-grid">
                <button
                  v-for="preset in presets"
                  :key="preset.id"
                  type="button"
                  class="ehpc-preset-pill"
                  :class="{ active: selectedPreset === preset.id }"
                  @click="selectedPreset = preset.id"
                >
                  <code class="ehpc-preset-name">{{ preset.label }}</code>
                  <span class="ehpc-preset-domain">{{ preset.domain }}</span>
                </button>
              </div>
            </div>

            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">Deterministic Exit Codes</span>
                <span class="ehpc-subcard-hint">SARIF · JUnit · Dossier</span>
              </div>
              <ul class="ehpc-exit-list">
                <li v-for="item in exitCodes" :key="item.code" class="ehpc-exit-row">
                  <span class="ehpc-exit-code" :class="`tone-${item.tone}`">{{ item.code }}</span>
                  <span class="ehpc-exit-label">{{ item.label }}</span>
                  <span class="ehpc-exit-detail">{{ item.detail }}</span>
                </li>
              </ul>
            </div>
          </div>
        </div>

        <!-- Tab 2: Sharded HPC Sweeps (100k+) -->
        <div
          v-show="activeTab === 'hpc-sweeps'"
          id="ehpc-panel-hpc-sweeps"
          role="tabpanel"
          aria-labelledby="ehpc-tab-hpc-sweeps"
          class="ehpc-panel"
        >
          <div class="ehpc-panel-top">
            <div>
              <h3>Sharded HPC sweeps (100k+)</h3>
              <p>{{ tabs[1].summary }}</p>
            </div>
            <a class="ehpc-guide-link" href="/guide/hpc-batch-sweeps">
              HPC batch sweeps guide <MsIcon name="arrowRight" :size="14" :stroke="2" />
            </a>
          </div>

          <div class="ehpc-cmd-bar">
            <span class="ehpc-cmd-prompt" aria-hidden="true">$</span>
            <code class="ehpc-cmd-text">{{ sweepCommand }}</code>
            <button type="button" class="ehpc-copy-btn" @click="copyText('sweep', sweepCommand)">
              <MsIcon :name="copiedKey === 'sweep' ? 'check' : 'copy'" :size="13" />
              {{ copiedKey === "sweep" ? "Copied" : "Copy" }}
            </button>
          </div>

          <div class="ehpc-two-col">
            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">Shard Array Dispatch (40 × 250 = 10,000 cases)</span>
                <code class="ehpc-inline-badge">#SBATCH --array=0-39%32</code>
              </div>

              <div class="ehpc-scheduler-row">
                <span class="ehpc-sched-chip">Slurm Array: <code>0-39%32</code></span>
                <span class="ehpc-sched-chip">K8s Indexed Job: <code>completions: 40</code></span>
              </div>

              <div class="ehpc-shard-grid" role="img" aria-label="40-shard HPC job array grid with 32 concurrent workers">
                <span
                  v-for="shard in shardGrid"
                  :key="shard.index"
                  class="ehpc-shard-cell"
                  :class="`status-${shard.status}`"
                  :title="`Shard ${shard.index}: ${shard.status}`"
                >
                  {{ shard.index }}
                </span>
              </div>

              <div class="ehpc-shard-legend">
                <span><i class="dot status-done" /> 24 merged</span>
                <span><i class="dot status-running" /> 8 active (%32 cap)</span>
                <span><i class="dot status-queued" /> 8 queued</span>
              </div>
            </div>

            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">Bundle Ingest &amp; Metric Distribution</span>
                <code class="ehpc-inline-badge">SHA-256 gzip</code>
              </div>

              <div class="ehpc-endpoint-box">
                <span class="ehpc-method">POST</span>
                <code>/api/v1/cae/sweeps/bundles</code>
                <span class="ehpc-endpoint-note">Compressed SHA-256 bundle upload</span>
              </div>

              <div class="ehpc-svg-box">
                <div class="ehpc-svg-caption">
                  <span>Metric Range Preview · Bus Voltage (pu)</span>
                  <span class="ms-num">10,000 samples</span>
                </div>
                <svg
                  viewBox="0 0 360 88"
                  class="ehpc-range-svg"
                  role="img"
                  aria-label="Horizontal metric range preview showing min 0.962, mean 0.994, p95 1.028, and max 1.041"
                >
                  <!-- Scale grid -->
                  <line x1="24" y1="42" x2="336" y2="42" class="svg-track" />
                  <line x1="24" y1="34" x2="24" y2="50" class="svg-tick" />
                  <line x1="180" y1="34" x2="180" y2="50" class="svg-tick" />
                  <line x1="336" y1="34" x2="336" y2="50" class="svg-tick" />

                  <!-- Full min-to-max span -->
                  <rect x="44" y="37" width="268" height="10" rx="5" class="svg-span" />
                  <!-- Central 95% band (min to p95) -->
                  <rect x="44" y="35" width="218" height="14" rx="7" class="svg-band" />

                  <!-- Markers: min=44, mean=158, p95=262, max=312 -->
                  <circle cx="44" cy="42" r="5" class="svg-marker-min" />
                  <circle cx="158" cy="42" r="6" class="svg-marker-mean" />
                  <line x1="262" y1="26" x2="262" y2="58" class="svg-marker-p95" />
                  <circle cx="312" cy="42" r="5" class="svg-marker-max" />

                  <!-- Labels above -->
                  <text x="44" y="20" text-anchor="middle" class="svg-label">min</text>
                  <text x="158" y="20" text-anchor="middle" class="svg-label svg-label-strong">mean</text>
                  <text x="262" y="20" text-anchor="middle" class="svg-label svg-label-warn">p95</text>
                  <text x="312" y="20" text-anchor="middle" class="svg-label">max</text>

                  <!-- Numeric values below -->
                  <text x="44" y="74" text-anchor="middle" class="svg-val">0.962</text>
                  <text x="158" y="74" text-anchor="middle" class="svg-val svg-val-strong">0.994</text>
                  <text x="262" y="74" text-anchor="middle" class="svg-val svg-val-warn">1.028</text>
                  <text x="312" y="74" text-anchor="middle" class="svg-val">1.041</text>
                </svg>
              </div>
            </div>
          </div>
        </div>

        <!-- Tab 3: Sovereign Physical AI & RLVR Factory -->
        <div
          v-show="activeTab === 'sovereign-ai'"
          id="ehpc-panel-sovereign-ai"
          role="tabpanel"
          aria-labelledby="ehpc-tab-sovereign-ai"
          class="ehpc-panel"
        >
          <div class="ehpc-panel-top">
            <div>
              <h3>Sovereign Physical AI &amp; RLVR factory</h3>
              <p>{{ tabs[2].summary }}</p>
            </div>
            <a class="ehpc-guide-link" href="/guide/rlvr-and-slm">
              RLVR &amp; dataset guide <MsIcon name="arrowRight" :size="14" :stroke="2" />
            </a>
          </div>

          <div class="ehpc-cmd-bar">
            <span class="ehpc-cmd-prompt" aria-hidden="true">$</span>
            <code class="ehpc-cmd-text">{{ sovereignAiCommand }}</code>
            <button type="button" class="ehpc-copy-btn" @click="copyText('sovereign-ai', sovereignAiCommand)">
              <MsIcon :name="copiedKey === 'sovereign-ai' ? 'check' : 'copy'" :size="13" />
              {{ copiedKey === "sovereign-ai" ? "Copied" : "Copy" }}
            </button>
          </div>

          <div class="ehpc-two-col">
            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">4-Gate Dataset Certification &amp; Governance</span>
                <span class="ehpc-status-pill pass">Croissant JSON-LD</span>
              </div>

              <div class="ehpc-selftest-rows">
                <div class="ehpc-selftest-row">
                  <span class="ehpc-http-badge pass">G1–G2</span>
                  <div>
                    <strong>WASM GLR Syntax &amp; 7-D SI/QUDV Units</strong>
                    <p>Rejects malformed legacy decks and dimensional mismatches before tokenization.</p>
                  </div>
                </div>
                <div class="ehpc-selftest-row">
                  <span class="ehpc-http-badge pass">G3–G4</span>
                  <div>
                    <strong>22-Oracle Nelson-Oppen &amp; DAE Balance</strong>
                    <p>Audits cross-file contracts, quarantines eval leaks, and stamps tenant allowPretrain / allowPosttrain flags.</p>
                  </div>
                </div>
              </div>
            </div>

            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">Enclave Slurm RLVR Pool (msx rlvr-serve)</span>
                <code class="ehpc-inline-badge">8.2×–22.9× faster</code>
              </div>

              <div class="ehpc-scheduler-row">
                <span class="ehpc-sched-chip">veRL / TRL / GRPO: <code>modelscript-rlvr</code></span>
                <span class="ehpc-sched-chip">Egress: <code>AIRGAP_ENFORCED=true</code></span>
              </div>

              <div class="ehpc-selftest-rows">
                <div class="ehpc-selftest-row">
                  <span class="ehpc-http-badge pass">Anti-Hack</span>
                  <div>
                    <strong>Hidden-Corner Zonotope &amp; Multi-File Verdicts</strong>
                    <p>Catches nominal trajectory overfitting and cross-domain violations across .mo, .sysml, .raw, .step &amp; .c.</p>
                  </div>
                </div>
                <div class="ehpc-selftest-row">
                  <span class="ehpc-http-badge pass">0 Bytes Out</span>
                  <div>
                    <strong>Sovereign Weights &amp; Signed Audit Evidence</strong>
                    <p>Weights, rollouts, and telemetry stay inside ITAR / EAR / FERC CEII / NERC CIP boundaries.</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Tab 4: Zero-Egress Appliance -->
        <div
          v-show="activeTab === 'zero-egress'"
          id="ehpc-panel-zero-egress"
          role="tabpanel"
          aria-labelledby="ehpc-tab-zero-egress"
          class="ehpc-panel"
        >
          <div class="ehpc-panel-top">
            <div>
              <h3>Zero-egress appliance</h3>
              <p>{{ tabs[3].summary }}</p>
            </div>
            <a class="ehpc-guide-link" href="/guide/air-gapped-appliance">
              Air-gapped appliance guide <MsIcon name="arrowRight" :size="14" :stroke="2" />
            </a>
          </div>

          <div class="ehpc-cmd-bar">
            <span class="ehpc-cmd-prompt" aria-hidden="true">$</span>
            <code class="ehpc-cmd-text">{{ airgapVerifyCommand }}</code>
            <button type="button" class="ehpc-copy-btn" @click="copyText('airgap', airgapVerifyCommand)">
              <MsIcon :name="copiedKey === 'airgap' ? 'check' : 'copy'" :size="13" />
              {{ copiedKey === "airgap" ? "Copied" : "Copy" }}
            </button>
          </div>

          <div class="ehpc-two-col">
            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">Control Plane ↔ Zero-Egress Compute Plane</span>
                <span class="ehpc-status-pill pass">13/13 checks</span>
              </div>

              <div class="ehpc-arch-diagram">
                <div class="ehpc-plane-box">
                  <span class="ehpc-plane-tag">Control Plane</span>
                  <strong>API &amp; Audit Ledger</strong>
                  <span class="ehpc-plane-meta">Signed bundle dispatch · Ed25519</span>
                </div>

                <div class="ehpc-plane-link" aria-hidden="true">
                  <span class="ehpc-link-arrow">↔</span>
                  <span class="ehpc-link-label">mTLS + SHA-256</span>
                </div>

                <div class="ehpc-plane-box compute">
                  <span class="ehpc-plane-tag">Zero-Egress Compute Plane</span>
                  <strong>Isolated Solver Sandbox</strong>
                  <span class="ehpc-plane-meta">Outbound network deny-all · Offline</span>
                </div>
              </div>

              <p class="ehpc-arch-foot">
                Verified end-to-end by <code>scripts/ops/verify-airgap-zero-egress.ts</code> (13/13 checks: DNS blocked,
                offline license &amp; WASM integrity, no external telemetry).
              </p>
            </div>

            <div class="ehpc-subcard">
              <div class="ehpc-subcard-head">
                <span class="ehpc-subcard-title">Runtime Self-Test &amp; Tamper Guard</span>
                <span class="ehpc-status-pill fail">Fail-closed 503</span>
              </div>

              <div class="ehpc-endpoint-box">
                <span class="ehpc-method">GET</span>
                <code>/api/v1/compliance/airgap/self-test</code>
              </div>

              <div class="ehpc-selftest-rows">
                <div class="ehpc-selftest-row">
                  <span class="ehpc-http-badge pass">200 OK</span>
                  <div>
                    <strong>Verified Zero-Egress State</strong>
                    <p>13/13 self-test invariants green; signed bundle execution enabled.</p>
                  </div>
                </div>
                <div class="ehpc-selftest-row">
                  <span class="ehpc-http-badge fail">503 Fail-Closed</span>
                  <div>
                    <strong>Tamper or Egress Drift Detected</strong>
                    <p>Immediately halts CAE job dispatch on checksum mismatch or unexpected outbound route.</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- Compact Reproducible Anchor Parity Strip -->
        <div class="ehpc-parity-strip" aria-label="Reproducible anchor language parity benchmark">
          <div class="ehpc-parity-top">
            <div class="ehpc-parity-title-wrap">
              <span class="ehpc-parity-label">Reproducible Anchor Parity</span>
              <span class="ehpc-alpha-badge">Alpha tier</span>
              <span class="ehpc-parity-note">
                8 anchor languages verified against analytical &amp; reference solutions
              </span>
            </div>
            <div class="ehpc-parity-cmd">
              <code>{{ parityCommand }}</code>
              <button
                type="button"
                class="ehpc-copy-btn ehpc-copy-btn--sm"
                @click="copyText('parity', parityCommand)"
              >
                <MsIcon :name="copiedKey === 'parity' ? 'check' : 'copy'" :size="12" />
                {{ copiedKey === "parity" ? "Copied" : "Copy" }}
              </button>
            </div>
          </div>

          <div class="ehpc-anchor-list">
            <a
              v-for="lang in anchorLanguages"
              :key="lang"
              :href="`/languages/${lang}`"
              class="ehpc-anchor-chip"
            >
              <code>{{ lang }}</code>
              <span class="ehpc-anchor-tier">Alpha</span>
            </a>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.home-enterprise-hpc {
  padding: 56px 0 72px;
}

.ehpc-head {
  max-width: 820px;
  margin: 0 auto 36px;
  text-align: center;
}

.ehpc-title {
  font-size: clamp(1.5rem, 2.7vw, 2.15rem);
  line-height: 1.18;
}

.ehpc-shell {
  border-radius: 18px;
  border: 1px solid var(--ms-border-strong);
  background: linear-gradient(180deg, var(--vp-c-bg-soft), var(--vp-c-bg));
  box-shadow: var(--ms-shadow-card);
  overflow: hidden;
}

/* ── Tabs ── */
.ehpc-tablist {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
  padding: 10px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}

.ehpc-tab {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid transparent;
  background: transparent;
  text-align: left;
  cursor: pointer;
  color: var(--vp-c-text-2);
  transition:
    background-color 0.2s ease,
    border-color 0.2s ease,
    color 0.2s ease,
    box-shadow 0.2s ease;
}

.ehpc-tab:hover {
  background: var(--ms-surface-hover);
  color: var(--vp-c-text-1);
}

.ehpc-tab.active {
  background: var(--vp-c-bg);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 42%, var(--vp-c-divider));
  color: var(--vp-c-text-1);
  box-shadow: 0 8px 22px -16px rgba(6, 182, 212, 0.55);
}

.ehpc-tab-icon {
  display: grid;
  place-items: center;
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-2);
}

.ehpc-tab.active .ehpc-tab-icon {
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 42%, transparent);
}

.ehpc-tab-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.ehpc-tab-label {
  font-size: var(--text-sm);
  font-weight: var(--ms-fw-semibold);
  color: inherit;
  line-height: 1.3;
}

.ehpc-tab-badge {
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-2xs);
  color: var(--vp-c-text-3);
}

.ehpc-tab.active .ehpc-tab-badge {
  color: var(--vp-c-brand-1);
}

/* ── Panel Body ── */
.ehpc-panel {
  padding: 24px;
  display: grid;
  gap: 18px;
}

.ehpc-panel-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}

.ehpc-panel-top h3 {
  margin: 0 0 4px;
  font-size: var(--text-lg);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
}

.ehpc-panel-top p {
  margin: 0;
  max-width: 680px;
  font-size: var(--text-sm);
  line-height: var(--leading-base);
  color: var(--vp-c-text-2);
}

.ehpc-guide-link {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 36%, transparent);
  background: var(--vp-c-brand-soft);
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-brand-1);
  text-decoration: none;
  white-space: nowrap;
  transition: border-color 0.2s ease, background-color 0.2s ease;
}

.ehpc-guide-link:hover {
  border-color: var(--vp-c-brand-1);
}

/* ── Command Bar ── */
.ehpc-cmd-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 14px;
  border-radius: 12px;
  border: 1px solid var(--vp-c-divider);
  background: var(--ms-bg-inset);
  overflow-x: auto;
}

.ehpc-cmd-prompt {
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-sm);
  font-weight: var(--ms-fw-bold);
  color: var(--vp-c-brand-1);
  user-select: none;
}

.ehpc-cmd-text {
  flex: 1;
  min-width: 0;
  font-family: var(--vp-font-family-mono);
  font-size: 13px;
  line-height: 1.5;
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.ehpc-copy-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding: 5px 10px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-2);
  cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease;
}

.ehpc-copy-btn:hover {
  color: var(--vp-c-brand-1);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
}

.ehpc-copy-btn--sm {
  padding: 3px 8px;
  font-size: var(--text-2xs);
}

/* ── Two-Column Detail Cards ── */
.ehpc-two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.ehpc-subcard {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
}

.ehpc-subcard-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.ehpc-subcard-title {
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  text-transform: uppercase;
  letter-spacing: var(--ms-tracking-wide);
  color: var(--vp-c-text-2);
}

.ehpc-subcard-hint {
  font-size: var(--text-2xs);
  color: var(--vp-c-text-3);
}

.ehpc-inline-badge {
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-2xs);
  color: var(--vp-c-text-1);
}

/* ── Presets & Exit Codes (Tab 1) ── */
.ehpc-preset-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.ehpc-preset-pill {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  cursor: pointer;
  text-align: left;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.ehpc-preset-pill:hover {
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
}

.ehpc-preset-pill.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.ehpc-preset-name {
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
}

.ehpc-preset-pill.active .ehpc-preset-name {
  color: var(--vp-c-brand-1);
}

.ehpc-preset-domain {
  font-size: var(--text-2xs);
  color: var(--vp-c-text-3);
}

.ehpc-exit-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  gap: 8px;
}

.ehpc-exit-row {
  display: grid;
  grid-template-columns: 28px auto 1fr;
  align-items: center;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 9px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  font-size: var(--text-xs);
}

.ehpc-exit-code {
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 6px;
  font-family: var(--vp-font-family-mono);
  font-weight: var(--ms-fw-bold);
  font-size: var(--text-xs);
}

.ehpc-exit-code.tone-pass {
  color: var(--ms-status-pass-fg);
  background: var(--ms-status-pass-bg);
  border: 1px solid var(--ms-status-pass-border);
}

.ehpc-exit-code.tone-warn {
  color: var(--ms-status-warn-fg);
  background: var(--ms-status-warn-bg);
  border: 1px solid var(--ms-status-warn-border);
}

.ehpc-exit-code.tone-fail {
  color: var(--ms-status-fail-fg);
  background: var(--ms-status-fail-bg);
  border: 1px solid var(--ms-status-fail-border);
}

.ehpc-exit-code.tone-info {
  color: var(--ms-status-info-fg);
  background: var(--ms-status-info-bg);
  border: 1px solid var(--ms-status-info-border);
}

.ehpc-exit-label {
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
  white-space: nowrap;
}

.ehpc-exit-detail {
  color: var(--vp-c-text-2);
  font-size: var(--text-2xs);
  line-height: 1.35;
}

/* ── HPC Shard Grid & SVG Range Preview (Tab 2) ── */
.ehpc-scheduler-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ehpc-sched-chip {
  padding: 4px 9px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
  font-size: var(--text-2xs);
  color: var(--vp-c-text-2);
}

.ehpc-sched-chip code {
  font-family: var(--vp-font-family-mono);
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
}

.ehpc-shard-grid {
  display: grid;
  grid-template-columns: repeat(10, minmax(0, 1fr));
  gap: 5px;
}

.ehpc-shard-cell {
  display: grid;
  place-items: center;
  height: 24px;
  border-radius: 5px;
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
  border: 1px solid transparent;
}

.ehpc-shard-cell.status-done {
  color: var(--ms-status-pass-fg);
  background: var(--ms-status-pass-bg);
  border-color: var(--ms-status-pass-border);
}

.ehpc-shard-cell.status-running {
  color: var(--ms-status-info-fg);
  background: var(--ms-status-info-bg);
  border-color: var(--ms-status-info-border);
  font-weight: var(--ms-fw-bold);
}

.ehpc-shard-cell.status-queued {
  color: var(--vp-c-text-3);
  background: var(--vp-c-bg-soft);
  border-color: var(--vp-c-divider);
}

.ehpc-shard-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  font-size: var(--text-2xs);
  color: var(--vp-c-text-2);
}

.ehpc-shard-legend span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.ehpc-shard-legend .dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
}

.ehpc-shard-legend .dot.status-done {
  background: var(--ms-status-pass-fg);
}

.ehpc-shard-legend .dot.status-running {
  background: var(--ms-status-info-fg);
}

.ehpc-shard-legend .dot.status-queued {
  background: var(--vp-c-text-3);
}

.ehpc-endpoint-box {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--ms-bg-inset);
  font-size: var(--text-xs);
}

.ehpc-method {
  padding: 2px 7px;
  border-radius: 5px;
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-bold);
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.ehpc-endpoint-box code {
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-xs);
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
}

.ehpc-endpoint-note {
  margin-left: auto;
  font-size: var(--text-2xs);
  color: var(--vp-c-text-3);
}

.ehpc-svg-box {
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--ms-schematic-bg);
}

.ehpc-svg-caption {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-2);
  margin-bottom: 4px;
}

.ehpc-range-svg {
  display: block;
  width: 100%;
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

/* ── Zero-Egress Appliance (Tab 3) ── */
.ehpc-status-pill {
  padding: 3px 9px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-semibold);
}

.ehpc-status-pill.pass {
  color: var(--ms-status-pass-fg);
  background: var(--ms-status-pass-bg);
  border: 1px solid var(--ms-status-pass-border);
}

.ehpc-status-pill.fail {
  color: var(--ms-status-fail-fg);
  background: var(--ms-status-fail-bg);
  border: 1px solid var(--ms-status-fail-border);
}

.ehpc-arch-diagram {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 10px;
}

.ehpc-plane-box {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ehpc-plane-box.compute {
  border-color: var(--ms-status-pass-border);
  background: color-mix(in srgb, var(--ms-status-pass-bg) 60%, var(--vp-c-bg-soft));
}

.ehpc-plane-tag {
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-semibold);
  text-transform: uppercase;
  letter-spacing: var(--ms-tracking-wide);
  color: var(--vp-c-brand-1);
}

.ehpc-plane-box.compute .ehpc-plane-tag {
  color: var(--ms-status-pass-fg);
}

.ehpc-plane-box strong {
  font-size: var(--text-sm);
  color: var(--vp-c-text-1);
}

.ehpc-plane-meta {
  font-size: var(--text-2xs);
  color: var(--vp-c-text-2);
}

.ehpc-plane-link {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  padding: 0 4px;
}

.ehpc-link-arrow {
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-md);
  font-weight: var(--ms-fw-bold);
  color: var(--vp-c-brand-1);
}

.ehpc-link-label {
  font-family: var(--vp-font-family-mono);
  font-size: 10px;
  color: var(--vp-c-text-3);
  white-space: nowrap;
}

.ehpc-arch-foot {
  margin: 0;
  font-size: var(--text-xs);
  line-height: var(--leading-sm);
  color: var(--vp-c-text-2);
}

.ehpc-arch-foot code {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  color: var(--vp-c-text-1);
}

.ehpc-selftest-rows {
  display: grid;
  gap: 10px;
}

.ehpc-selftest-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ehpc-selftest-row strong {
  display: block;
  font-size: var(--text-xs);
  color: var(--vp-c-text-1);
  margin-bottom: 2px;
}

.ehpc-selftest-row p {
  margin: 0;
  font-size: var(--text-2xs);
  line-height: 1.4;
  color: var(--vp-c-text-2);
}

.ehpc-http-badge {
  flex-shrink: 0;
  padding: 3px 8px;
  border-radius: 6px;
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-bold);
  white-space: nowrap;
}

.ehpc-http-badge.pass {
  color: var(--ms-status-pass-fg);
  background: var(--ms-status-pass-bg);
  border: 1px solid var(--ms-status-pass-border);
}

.ehpc-http-badge.fail {
  color: var(--ms-status-fail-fg);
  background: var(--ms-status-fail-bg);
  border: 1px solid var(--ms-status-fail-border);
}

/* ── Reproducible Anchor Parity Strip ── */
.ehpc-parity-strip {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px 24px;
  border-top: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}

.ehpc-parity-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.ehpc-parity-title-wrap {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.ehpc-parity-label {
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
}

.ehpc-alpha-badge {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: var(--text-2xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--ms-tier-alpha);
  background: var(--ms-tier-alpha-bg);
  border: 1px solid var(--ms-tier-alpha-border);
}

.ehpc-parity-note {
  font-size: var(--text-xs);
  color: var(--vp-c-text-2);
}

.ehpc-parity-cmd {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px 5px 12px;
  border-radius: 9px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  max-width: 100%;
  overflow-x: auto;
}

.ehpc-parity-cmd code {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
  white-space: nowrap;
}

.ehpc-anchor-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.ehpc-anchor-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  text-decoration: none;
  transition: border-color 0.15s ease, transform 0.15s ease;
}

.ehpc-anchor-chip:hover {
  border-color: var(--ms-tier-alpha-border);
  transform: translateY(-1px);
}

.ehpc-anchor-chip code {
  font-family: var(--vp-font-family-mono);
  font-size: var(--text-xs);
  font-weight: var(--ms-fw-semibold);
  color: var(--vp-c-text-1);
  background: transparent;
  padding: 0;
}

.ehpc-anchor-tier {
  font-size: 10px;
  font-weight: var(--ms-fw-semibold);
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--ms-tier-alpha);
}

@media (max-width: 1120px) {
  .ehpc-tablist {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 960px) {
  .ehpc-two-col {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 600px) {
  .ehpc-tablist {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 768px) {
  .ehpc-copy-btn,
  .ehpc-preset-pill,
  .ehpc-anchor-chip,
  .ehpc-guide-link {
    min-height: 40px;
    display: inline-flex;
    align-items: center;
  }
}

@media (max-width: 640px) {
  .ehpc-panel {
    padding: 16px;
  }

  .ehpc-parity-strip {
    padding: 14px 16px;
  }

  .ehpc-arch-diagram {
    grid-template-columns: 1fr;
  }

  .ehpc-plane-link {
    flex-direction: row;
    justify-content: center;
  }

  .ehpc-shard-grid {
    grid-template-columns: repeat(8, minmax(0, 1fr));
  }
}
</style>
