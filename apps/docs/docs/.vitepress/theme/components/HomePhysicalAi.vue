<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import type { IconName } from "../data/icons";
import { isEnterpriseEnabled, isPricingEnabled } from "../data/feature-flags";
import { METRICS } from "../data/metrics";
import MsIcon from "./MsIcon.vue";

interface PillarCard {
  step: string;
  badge: string;
  title: string;
  body: string;
  icon: IconName;
  href: string;
  cta: string;
  chips: string[];
  accent: "emerald" | "indigo" | "cyan";
}

const lifecycleSteps = [
  { step: "01", label: "Requirements", formats: "SysML v2 · ReqIF · OSCAL" },
  { step: "02", label: "Multiphysics", formats: "Modelica · PSS/E · SPICE" },
  { step: "03", label: "Hardware & CAD", formats: "STEP · KiCad · GDSII" },
  { step: "04", label: "Physical AI", formats: `${METRICS.engineeringTheoryOracles} Oracles · RLVR · Datasets` },
] as const;

const pillars: PillarCard[] = [
  {
    step: "01",
    badge: `${METRICS.cleanroomStdlibs} Clean-Room Libraries`,
    title: "Portable WASM Execution Without Vendor Dongles",
    body: `Run legacy engineering models anywhere—in browsers, CI runners, or parallel RL workers—without vendor licenses or Windows DLLs. Compile and simulate across ${METRICS.engineeringLanguages} formats, including ${METRICS.psseModels} clean-room IEEE/WECC PSS/E-compatible models, PSCAD-compatible EMT, ${METRICS.simulinkBlocks} Simulink-compatible blocks, ${METRICS.aspenUnitOps} Aspen-compatible unit ops, and Modelica (MSL 4.0 / 4.1), inside one zero-I/O WebAssembly arena.`,
    icon: "box",
    href: "/guide/cleanroom-standard-libraries",
    cta: `Explore ${METRICS.cleanroomStdlibs} clean-room libraries`,
    chips: ["0.16 ms incremental GLR", "Zero FFI copy", "8–23× faster flatten+simulate vs OMC"],
    accent: "emerald",
  },
  {
    step: "02",
    badge: `TGG + ${METRICS.engineeringTheoryOracles} Theory Oracles`,
    title: "Hack-Resistant Cross-Format RLVR Rewards",
    body: `Score AI-generated hardware edits against the whole system instead of one isolated file or nominal point. 64-bit Merkle CSTs and Triple Graph Grammars bind SysML v2, STEP, URDF, Modelica, PSS/E, and C, while Nelson-Oppen + CDCL(T) across ${METRICS.engineeringTheoryOracles} specialized oracles and Relational Zonotopes catch cross-file and uncertainty-corner reward hacks.`,
    icon: "shield",
    href: "/architecture/theory-coordinator",
    cta: `Inspect the ${METRICS.engineeringTheoryOracles} theory oracles`,
    chips: [
      "Merkle O(log N) CSTs",
      "Bidirectional TGGs",
      "Zonotope & Octagon proofs",
      `${METRICS.engineeringTheoryOracles} Theory Oracles`,
    ],
    accent: "indigo",
  },
  {
    step: "03",
    badge: "Pre-Train & Post-Train",
    title: "4-Gate Checked Datasets & Engineering SLMs",
    body: "Turn multi-domain engineering repositories into decontaminated pre-train and post-train shards without building custom validation pipelines. The ModelScript server dataset compiler runs 4-gate checks for GLR syntax, SI/QUDV units, SMT feasibility, and DAE balance, producing Relational Zonotope shards with an MLCommons Croissant export adapter.",
    icon: "database",
    href: "/guide/rlvr-and-slm",
    cta: "Read the RLVR & Dataset guide",
    chips: ["4-gate checks", "Croissant export adapter", "veRL · TRL · GRPO · WebGPU"],
    accent: "cyan",
  },
];

function launchArm6DofDemo(): void {
  window.dispatchEvent(new CustomEvent("modelscript:launch-arm6dof-demo"));
  const target = document.querySelector<HTMLElement>("#polyglot-sandbox, .home-sandbox-stage, .sandbox-section");
  if (!target) return;
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const navHeight = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--vp-nav-height"), 10) || 64;
  const top = target.getBoundingClientRect().top + window.scrollY - navHeight - 16;
  window.scrollTo({ top, behavior: reduce ? "auto" : "smooth" });
}
</script>

<template>
  <section class="ms-section home-pai" aria-labelledby="home-pai-title">
    <div class="ms-container">
      <header class="ms-section-head pai-head">
        <span class="ms-eyebrow">Physical AI</span>
        <h2 id="home-pai-title" class="ms-h2">
          One toolchain and verifier for digital engineering and trustworthy Physical AI
        </h2>
        <p class="ms-lead">
          Software AI scaled on open code repositories and fast unit-test compilers. ModelScript brings that
          deterministic training loop to multi-domain hardware—serving both open university research labs and air-gapped
          corporate or government enclaves.
        </p>
        <div class="pai-head-actions">
          <button type="button" class="ms-btn ms-btn-lg ms-btn-brand" @click="launchArm6DofDemo">
            <MsIcon name="play" :size="15" />
            <span>Launch Live 6-DOF Robot Demo</span>
          </button>
        </div>
      </header>

      <ol class="pai-lifecycle" aria-label="From requirements to hardware and Physical AI">
        <li v-for="(item, idx) in lifecycleSteps" :key="item.step" class="pai-stage">
          <div class="pai-stage-top">
            <span class="pai-stage-step">{{ item.step }}</span>
            <span class="pai-stage-label">{{ item.label }}</span>
            <MsIcon v-if="idx < lifecycleSteps.length - 1" name="arrowRight" :size="13" class="pai-stage-arrow" />
          </div>
          <span class="pai-stage-formats">{{ item.formats }}</span>
        </li>
      </ol>

      <div class="pai-pillars">
        <a v-for="p in pillars" :key="p.step" :href="p.href" class="pai-card" :class="`pai-card--${p.accent}`">
          <div class="pai-card-top">
            <span class="pai-icon">
              <MsIcon :name="p.icon" :size="20" :duotone="true" />
            </span>
            <span class="pai-badge">{{ p.step }} · {{ p.badge }}</span>
          </div>
          <h3 class="pai-card-title">{{ p.title }}</h3>
          <p class="pai-card-body">{{ p.body }}</p>
          <div class="pai-chips">
            <span v-for="chip in p.chips" :key="chip" class="pai-chip">{{ chip }}</span>
          </div>
          <span class="pai-cta">
            {{ p.cta }}
            <MsIcon name="arrowRight" :size="14" />
          </span>
        </a>
      </div>

      <div class="pai-tracks">
        <!-- Track A: Public, University & Open-Source Labs -->
        <div class="pai-track pai-track--open">
          <div class="pai-track-head">
            <span class="pai-track-pill pai-track-pill--open">
              <MsIcon name="globe" :size="13" />
              ModelScript Commons · Entering Preview
            </span>
            <h3 class="pai-track-title">For Public, University &amp; Open AI Labs</h3>
          </div>
          <p class="pai-track-body">
            Accelerate academic research without six-figure CAD/CAE seat fees. We are bringing into preview a
            <strong>Wikipedia-style browsable engineering encyclopedia</strong> (packages, equations, schematics, and
            OpenAlex/DOI citations), crowdsourced <strong>4-gate pre-train &amp; post-train datasets</strong> with
            <code>sealed_test</code> holdouts, and zero-install browser <strong>WebGPU QLoRA</strong> up to campus Slurm
            GRPO runs.
          </p>
          <div class="pai-track-actions">
            <a class="ms-btn ms-btn-ghost" href="/guide/rlvr-and-slm">
              Start with RLVR &amp; Datasets
              <MsIcon name="arrowRight" :size="14" />
            </a>
            <a
              class="ms-btn ms-btn-ghost"
              href="mailto:contact@modelscript.org?subject=%5BAcademic%20Preview%5D%20ModelScript%20Commons"
            >
              Academic Commons Preview
            </a>
          </div>
        </div>

        <!-- Track B: Corporate, Utility, Aerospace & Government Enclaves -->
        <div class="pai-track pai-track--sovereign">
          <div class="pai-track-head">
            <span class="pai-track-pill pai-track-pill--sovereign">
              <MsIcon name="shield" :size="13" />
              Air-Gapped Enterprise Appliance · Available Today
            </span>
            <h3 class="pai-track-title">For Corporate, Utility &amp; Government Labs</h3>
          </div>
          <p class="pai-track-body">
            Turn decades of locked <code>.mo</code>, <code>.raw</code>, <code>.pscx</code>, <code>.step</code>,
            <code>.slx</code>, and <code>.inp</code> vaults into a <strong>sovereign Physical AI factory</strong> inside
            your ITAR, EAR, FERC CEII, or NERC CIP enclave. Run the ModelScript server dataset compiler and
            Slurm-dispatched <code>msx rlvr-serve</code> sweeps with offline Ed25519 licensing, zero internet egress,
            and signed OSCAL dossiers and SARIF reports.
          </p>
          <div class="pai-track-actions">
            <a class="ms-btn ms-btn-ghost" href="/guide/air-gapped-appliance">
              Air-Gapped Appliance
              <MsIcon name="arrowRight" :size="14" />
            </a>
            <a v-if="isPricingEnabled" class="ms-btn ms-btn-ghost" href="/pricing"> 30-Day Sovereign Pilot </a>
            <a v-else-if="isEnterpriseEnabled" class="ms-btn ms-btn-ghost" href="/enterprise"> Explore Enterprise </a>
            <a v-else class="ms-btn ms-btn-ghost" href="/contact"> Contact Sales </a>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.pai-head {
  margin-bottom: 24px;
}

.pai-head-actions {
  display: flex;
  justify-content: center;
  margin-top: 22px;
}

.pai-lifecycle {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  list-style: none;
  margin: 0 0 20px;
  padding: 0;
}

.pai-stage {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: var(--vp-c-bg-soft);
}

.pai-stage-top {
  display: flex;
  align-items: center;
  gap: 7px;
}

.pai-stage-step {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  color: var(--vp-c-brand-1);
}

.pai-stage-label {
  font-size: 0.9rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.pai-stage-arrow {
  margin-left: auto;
  color: var(--vp-c-text-3);
}

.pai-stage-formats {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  color: var(--vp-c-text-2);
}

.pai-pillars {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.pai-card {
  display: flex;
  flex-direction: column;
  padding: 22px;
  border-radius: 18px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
  background: linear-gradient(180deg, var(--vp-c-bg-soft), var(--vp-c-bg));
  text-decoration: none;
  color: inherit;
  transition:
    transform 0.22s ease,
    border-color 0.22s ease,
    box-shadow 0.22s ease;
}

.pai-card:hover {
  transform: translateY(-3px);
  border-color: color-mix(in srgb, var(--vp-c-brand-1) 50%, var(--vp-c-divider));
  box-shadow: 0 22px 44px -28px rgba(14, 165, 233, 0.32);
}

.pai-card-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 14px;
}

.pai-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--vp-c-brand-1) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 28%, transparent);
  color: var(--vp-c-brand-1);
}

.pai-badge {
  padding: 3px 10px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 600;
  color: var(--vp-c-text-2);
  background: var(--vp-c-bg-elv);
  border: 1px solid var(--vp-c-divider);
}

.pai-card-title {
  margin: 0 0 8px;
  font-size: 1.08rem;
  font-weight: 700;
  line-height: 1.28;
  color: var(--vp-c-text-1);
}

.pai-card-body {
  margin: 0 0 16px;
  font-size: 0.92rem;
  line-height: 1.58;
  color: var(--vp-c-text-2);
}

.pai-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: auto;
  padding-bottom: 14px;
}

.pai-chip {
  padding: 2px 8px;
  border-radius: 6px;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  color: var(--vp-c-text-2);
  background: color-mix(in srgb, var(--vp-c-bg-elv) 85%, transparent);
  border: 1px solid var(--vp-c-divider);
}

.pai-cta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.84rem;
  font-weight: 650;
  color: var(--vp-c-brand-1);
  transition: gap 0.18s ease;
}

.pai-card:hover .pai-cta {
  gap: 9px;
}

.pai-tracks {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 20px;
}

.pai-track {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
  padding: 24px;
  border-radius: 20px;
  border: 1px solid var(--ms-border-strong, var(--vp-c-divider));
}

.pai-track--open {
  background: radial-gradient(110% 90% at 0% 0%, rgba(34, 211, 238, 0.09), transparent 65%), var(--vp-c-bg-soft);
}

.pai-track--sovereign {
  background: radial-gradient(110% 90% at 100% 0%, rgba(99, 102, 241, 0.11), transparent 65%), var(--vp-c-bg-soft);
}

.pai-track-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 650;
}

.pai-track-pill--open {
  color: #06b6d4;
  background: rgba(6, 182, 212, 0.12);
  border: 1px solid rgba(6, 182, 212, 0.3);
}

.pai-track-pill--sovereign {
  color: #818cf8;
  background: rgba(129, 140, 248, 0.12);
  border: 1px solid rgba(129, 140, 248, 0.3);
}

.pai-track-title {
  margin: 12px 0 0;
  font-size: 1.24rem;
  font-weight: 750;
  line-height: 1.22;
  letter-spacing: -0.02em;
  color: var(--vp-c-text-1);
}

.pai-track-body {
  margin: 0;
  font-size: 0.94rem;
  line-height: 1.6;
  color: var(--vp-c-text-2);
}

.pai-track-body code {
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 0.85em;
  background: var(--vp-c-bg-elv);
}

.pai-track-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  padding-top: 4px;
}

@media (max-width: 960px) {
  .pai-lifecycle {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .pai-stage:nth-child(even) .pai-stage-arrow {
    display: none;
  }

  .pai-pillars {
    grid-template-columns: 1fr;
  }

  .pai-tracks {
    grid-template-columns: 1fr;
  }
}

@media (min-width: 640px) and (max-width: 960px) {
  .pai-pillars {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 560px) {
  .pai-lifecycle {
    grid-template-columns: 1fr;
  }

  .pai-stage-arrow {
    display: none;
  }
}
</style>
