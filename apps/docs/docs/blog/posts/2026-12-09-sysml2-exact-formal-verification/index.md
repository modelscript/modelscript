---
title: "Verifying Airbus's Apollo 11 SysML v2 Model: Equations & Mass Budgets Proven"
slug: sysml2-exact-formal-verification
date: 2026-12-09
author: omar
tags: [sysml2, formal-verification, systems-engineering, digital-thread, wasm]
featured: false
draft: false
aiDisclosure: [Carbon, Neon]
coverImage: /blog/assets/2026-12-09-sysml2-exact-formal-verification/cover.jpg
ogBgLayout: center
description: "How ModelScript ingests Airbus's 28-file Apollo 11 SysML v2 repo, proves rocket equations & mass budgets with exact rational math, and runs live in browser WASM."
ogAlt: "Verifying Airbus's Apollo 11 SysML v2 Model: checking equations, units, and mass budgets in browser WASM"
social:
  twitter: >-
    Bismillah. I tested ModelScript on Airbus's open-source 28-file Apollo 11 SysML v2 model: flagged a subtle missing-g0 delta-V call, proved the 3-constraint mass conflict, & certified the 45,380 kg min payload—live in browser WASM.
  twitterThread:
    - >-
      1/ Airbus's open-source Apollo 11 SysML v2 repo (28 files, 7,196 LOC, 8,994 symbols) is a great benchmark. ModelScript parsed all 28 files with 0 normative errors & flagged an omitted g0 in delta-V; hand-checking the numbers also revealed a 1,880 kg TLI mass gap.
    - >-
      2/ Running in browser WASM, our exact rational engine checks 7-D SI units without float drift, solves 19 coupled Apollo mission rules via Lazy CDCL(T) (pruning 75% of invalid variants), isolates the 3-item conflict core via QuickXplain, & certifies the 45,380 kg min payload.
  linkedin: |
    In the name of Allah, the Compassionate, the Merciful. I tested ModelScript on Airbus's open-source 28-file Apollo 11 SysML v2 model (8,994 symbols): flagged a subtle missing-g0 delta-V call, proved the 3-constraint mass conflict, and certified the 45,380 kg min payload—all live in browser WebAssembly.

    Teams adopt SysML v2 to keep requirements, architectures, and physical budgets aligned—yet in large multi-file models, small cross-team mismatches easily slip past review or drift under 64-bit floats. What the browser WASM engine checked:

    - Helpful cross-package checks: Parsed all 28/28 Airbus files with 0 normative errors, flagging an omitted g0 arg in Tsiolkovsky delta-V; hand analysis also found a 1,880 kg gap vs. a 43.5 t Saturn V figure and a 10 min vs. 46.1 min farside blackout target, encoded as formal constraints.
    - Exact 7-D SI math & Lazy CDCL(T): Rational unit scaling ([g], [kg], [W], [kW], [min], [h]) with no float drift, solving 19 coupled mission rules and pre-pruning 75% of invalid discrete variants.
    - Minimal Conflict Cores, Exact Optimization & Proofs: Pinpoints the 3-item mass conflict via QuickXplain, optimizes coupled Enum/Integer/Rational trade spaces to certify the 45,380 kg minimum TLI payload, and seals SHA-256 Proof Manifests.
  hashtags: [ModelScript, SysMLv2, SystemsEngineering, Apollo11, MBSE, WebAssembly, OpenSource]
---

<script setup>
import { computed } from "vue";
import { useWorkbenchUrls } from "../../../.vitepress/theme/util/network";
import apollo11Sysml from "./files/Apollo11MissionSubset.sysml?raw";
import apollo11BurnMo from "./files/Apollo11TliBurn.mo?raw";
import sysml2PipelineSpec from "./files/sysml2-formal-pipeline-diagram.json";

const { studioUrl, workbenchUrl } = useWorkbenchUrls();
const apolloStudioUrl = computed(() => {
  const base = workbenchUrl.value;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}folder=${encodeURIComponent("github:///airbus/apollo-11-sysml-v2?ref=main")}&open=${encodeURIComponent("Analysis/CalculationsPackage.sysml")}`;
});
</script>

<BlogLiveEditor
  lang="sysml2"
  :files="[
    { filename: 'Apollo11MissionSubset.sysml', code: apollo11Sysml },
    { filename: 'Apollo11TliBurn.mo', lang: 'modelica', code: apollo11BurnMo },
  ]"
  poster-light="/blog/assets/2026-12-09-sysml2-exact-formal-verification/apollo11-light.webp"
  poster-dark="/blog/assets/2026-12-09-sysml2-exact-formal-verification/apollo11-dark.webp"
  title="Airbus Apollo 11 Mass, Power & Trajectory Budget (Apollo11MissionSubset.sysml)"
  description="306-line Apollo 11 SysML v2 subset extracted from airbus/apollo-11-sysml-v2 (MPL-2.0) with traced requirements, 47,220 kg BOM rollup, mixed SI units, flight-phase state replay, architecture variants, exact optimization, minimal conflict extraction, and a companion Modelica SPS burn simulation."
  domain="ModelScript SysML v2 · Airbus Apollo 11 Case Study"
  figure="Figure 1"
  hint="Launch the workbench to inspect Requirements & Margins, Formal Proof (Nominal SAT, Saturn V 43.5t MUS, OMT optimization, SHA-256 Proof Manifest), State Replay (Apollo11FlightPhases), and Trade Study / Variants—or switch to Apollo11TliBurn.mo → Simulation for the SPS burn trajectory, and use Inject fault to trigger S3015 / S3003 / MUS conflicts."
  caption="ModelScript's SysML v2 & Modelica workbench verifying and simulating Airbus's Apollo 11 subset directly in browser WebAssembly."
/>

In the name of Allah, the Compassionate, the Merciful. Aerospace and automotive teams adopt **SysML v2** to keep requirements, hardware budgets, and trade studies in one place before hardware is built. Yet as models grow across dozens of files, small mismatches naturally slip through human reviews: an equation call omits a parameter, a launch vehicle block keeps an early baseline mass limit while spacecraft subsystems evolve, or mixed units like grams and kilowatts drift inside floating-point spreadsheets.

Most modeling tools treat SysML v2 constraints as passive documentation—or simply report that a 200-requirement model "failed" without pointing to the root cause. I built ModelScript's SysML v2 engine to give engineers fast, exact mathematical feedback right inside the browser, in CI, or from the CLI.

---

## Verifying Airbus's Apollo 11 SysML v2 Repository

Airbus's open-source [Apollo 11 SysML v2 repository](https://github.com/airbus/apollo-11-sysml-v2) (MPL-2.0, Copyright 2026 Airbus) is a generous gift to the MBSE community—a rich 28-file, 7,196-line research scaffold mixing NASA-based and postulated figures across Saturn V stages, the Command and Service Module (_Columbia_), the Lunar Module (_Eagle_), delta-V analyses, and mission requirements.

<div class="apollo-cta-wrap">
  <a :href="apolloStudioUrl" class="apollo-studio-cta" target="_blank" rel="noopener noreferrer">
    <span class="apollo-studio-cta-icon" aria-hidden="true">
      <svg viewBox="0 0 100 100" width="42" height="42" fill="none">
        <mask id="apollo-vscode-mask" width="100" height="100" x="0" y="0" mask-type="alpha" maskUnits="userSpaceOnUse">
          <path fill="#fff" fill-rule="evenodd" d="M70.912 99.317a6.223 6.223 0 0 0 4.96-.19l20.589-9.907A6.25 6.25 0 0 0 100 83.587V16.413a6.25 6.25 0 0 0-3.54-5.632L75.874.874a6.226 6.226 0 0 0-7.104 1.21L29.355 38.04 12.187 25.01a4.162 4.162 0 0 0-5.318.236l-5.506 5.009a4.168 4.168 0 0 0-.004 6.162L16.247 50 1.36 63.583a4.168 4.168 0 0 0 .004 6.162l5.506 5.01a4.162 4.162 0 0 0 5.318.236l17.168-13.032L68.77 97.917a6.217 6.217 0 0 0 2.143 1.4ZM75.015 27.3 45.11 50l29.906 22.701V27.3Z" clip-rule="evenodd" />
        </mask>
        <g mask="url(#apollo-vscode-mask)">
          <path fill="#0065A9" d="M96.461 10.796 75.857.876a6.23 6.23 0 0 0-7.107 1.207l-67.451 61.5a4.167 4.167 0 0 0 .004 6.162l5.51 5.009a4.167 4.167 0 0 0 5.32.236l81.228-61.62c2.725-2.067 6.639-.124 6.639 3.297v-.24a6.25 6.25 0 0 0-3.539-5.63Z" />
          <path fill="#007ACC" d="m96.461 89.204-20.604 9.92a6.229 6.229 0 0 1-7.107-1.207l-67.451-61.5a4.167 4.167 0 0 1 .004-6.162l5.51-5.009a4.167 4.167 0 0 1 5.32-.236l81.228 61.62c2.725 2.067 6.639.124 6.639-3.297v.24a6.25 6.25 0 0 1-3.539 5.63Z" />
          <path fill="#1F9CF0" d="M75.858 99.126a6.232 6.232 0 0 1-7.108-1.21c2.306 2.307 6.25.674 6.25-2.588V4.672c0-3.262-3.944-4.895-6.25-2.589a6.232 6.232 0 0 1 7.108-1.21l20.6 9.908A6.25 6.25 0 0 1 100 16.413v67.174a6.25 6.25 0 0 1-3.541 5.633l-20.601 9.906Z" />
        </g>
      </svg>
    </span>
    <span class="apollo-studio-cta-copy">
      <span class="apollo-studio-cta-title">Open Full 28-File Apollo 11 Workspace in VS Code →</span>
      <span class="apollo-studio-cta-sub">Loads airbus/apollo-11-sysml-v2 directly at Analysis/CalculationsPackage.sysml in browser WebAssembly</span>
    </span>
  </a>
</div>

ModelScript parsed and indexed all 28 files and 8,994 symbols with zero normative errors. Its signature checker flagged the first issue below automatically ([`S3015`](/reference/linter-rules#sysml2-s3015), two call sites). The other two were found by cross-checking the model's numbers manually; the embedded workbench below encodes them as formal constraints so that ModelScript proves internal inconsistency among the model's own statements—not historical truth:

1. **An omitted gravity parameter in a delta-V call ([`S3015`](/reference/linter-rules#sysml2-s3015)):** Tsiolkovsky's rocket equation is commonly written either with three inputs using exhaust velocity ($\Delta v = v_e \ln(m_0/m_f)$) or with four inputs using weight-specific impulse in seconds and standard gravity ($\Delta v = I_{\text{sp}}\, g_0 \ln(m_0/m_f)$). In `CalculationsPackage.sysml`, `calculateDeltaV` is defined in the 4-parameter form, while two downstream burn calculations call it with 3 arguments:

```sysml
// From airbus/apollo-11-sysml-v2 (MPL-2.0) — Analysis/CalculationsPackage.sysml
calc def calculateDeltaV {
    in isp :> specificImpulse;
    in g0 :> ISQ::acceleration;
    in m0 :> ISQ::mass;
    in mf :> ISQ::mass;
    return deltaV :> ISQ::speed = isp * g0 * ln(m0 / mf);
}

// [S3015] Expected 4 required 'in' arguments, got 3 (g0 omitted):
return deltaV :> ISQ::speed = calculateDeltaV(isp, initialMass, finalMass);
```

Because the syntax itself is valid, omitting `g0` causes positional binding to map `initialMass -> g0`, `finalMass -> m0`, and leave `mf` unbound—while quantity conformance fails separately because `ISQ::mass` does not conform to `ISQ::acceleration`. _(Nearby equations also mistype the gravitational parameter $\mu = GM$ ($L^3 T^{-2}$) as `Force` ($M L T^{-2}$), and charge all 109.5 t of S-IVB propellant to TLI instead of splitting Earth parking-orbit insertion, coast, and TLI restart.)_

2. **A 1,880 kg gap between the Saturn V payload figure and the modeled CSM/LM masses:** The modeled Command/Service Module (30,440 kg) and Lunar Module (14,940 kg) sum to **45,380 kg** (+1,880 kg over the Saturn V block's **43,500 kg** `payloadToLunarTransferOrbit` figure)—or **47,220 kg** (+3,720 kg) when including the 1,840 kg Spacecraft-LM Adapter (SLA). The cut planes differ across flight phases: the S-IVB and Instrument Unit remain attached during the TLI burn, after which the CSM extracts the LM and jettisons the four SLA panels rather than carrying them to the Moon. Contextually, historical Apollo 11 figures (~28.8 t CSM + ~15.1 t LM ≈ 43.9 t) suggest the modeled CSM mass is the likeliest drift source—though not proof by itself, since `payloadToLunarTransferOrbit` depends on the chosen cut plane and propellant residuals.
3. **A 10-minute farside blackout target vs. lunar orbit geometry:** One high-level requirement targets a 10-minute maximum radio blackout during lunar farside passes, whereas a 110 km lunar orbit yields **46.1 minutes** of occultation per revolution under idealized geometry (circular orbit, Earth–Moon line in the orbital plane, and parallel rays from a distant Earth). Out-of-plane orbital inclination shortens that blackout window—though not down to 10 minutes for low-latitude missions requiring equatorial access such as Mare Tranquillitatis—so adding a lunar relay satellite is one architectural fix alongside trajectory and inclination trades.

---

## Try It Live: Apollo 11 Mission Workbench

The embedded workbench above runs an extracted 306-line subset of Airbus's model (`Apollo11MissionSubset.sysml`) alongside a companion time-domain propulsion model (`Apollo11TliBurn.mo`) directly in browser WebAssembly—covering traced requirements, a 47,220 kg bill-of-materials rollup, 19 formal mission rules, flight-phase state replay, architecture trade variants, and SPS burn simulation.

With the subset's 46,000 kg separated-spacecraft cap (an illustrative allowance chosen for this demo, not a sourced Saturn V figure), the lazy-SMT solver satisfies all 19 rules alongside the 4 requirement claims and range analysis. Because the Service Module bus requires 3 kW while emergency entry batteries cap out at 600 W, the solver selects fuel-cell power, applies the modeled rule requiring all 3 fuel cells online for TLI commit (a mission-rule constraint written for this demo), and pairs the 70–76 hour transit window with a free-return trajectory.

---

## How the Verification Engine Works

Every stage—from WebAssembly parsing and unit checking to SMT solving, optimization, and integrity hashing—runs locally in-process:

<MsArchDiagram
  :spec="sysml2PipelineSpec"
  figure="Figure 2"
  caption="ModelScript's in-process SysML v2 verification pipeline: WASM GLR parser, 7-D SI rational algebra, multi-tier SMT solving, minimal conflict extraction, exact optimization, and tamper-evident SHA-256 integrity digests."
/>

- **Exact rational units:** Quantities in grams, kilowatts, minutes, and hours convert into base SI units using exact rational fractions rather than 64-bit floats, while 7-D dimensional checks catch unit mismatches like comparing mass against kilowatts ([`S3003`](/reference/linter-rules#sysml2-s3003)) up front.
- **Trade-space pruning:** Instead of expanding discrete rules into $2^N$ branches, a lazy SMT loop couples boolean logic, enums, integers, and linear constraints over rational Simplex—solving all 19 rules and pruning **75% (6 of 8)** of invalid mode combinations before trade-study scoring.
- **Pinpointing the exact conflicting requirements:** Click **Saturn V 43.5t Limit** in the workbench to apply the 43,500 kg cap. Divide-and-conquer QuickXplain isolates the minimal **3-constraint conflict** out of 19 rules in 18 probes (staying logarithmic in spec size when conflicts stay small, $O(k \log(n / k))$ rather than $O(\log n)$):

$$\underbrace{\text{csmMass} \ge 30{,}440 \;\land\; \text{lmMass} \ge 14{,}940}_{\texttt{spacecraftMassFloors}} \;\land\; \underbrace{\text{tliPayloadMass} \ge \text{csmMass} + \text{lmMass}}_{\texttt{tliPayloadRollup}} \;\land\; \underbrace{\text{tliPayloadMass} \le 43{,}500}_{\texttt{maxTliPayloadMass}} \implies \bot$$

Here `spacecraftMassFloors` counts as one named constraint (conjoining two inequalities). The first two constraints force $\text{tliPayloadMass} \ge 45{,}380\text{ kg}$ (all values in kg), which contradicts the 43,500 kg cap; dropping any one of the three restores satisfiability across the active rule set.

- **Exact optimization & audit digests:** Clicking **Minimize** on `tliPayloadMass` (with `maxTliPayloadMass` disabled or relaxed, since the 43,500 kg cap is UNSAT) optimizes across all discrete and continuous rules to certify the **45,380 kg** minimum payload, while a tamper-evident SHA-256 manifest records a digest of the model, active constraints, and solver result (not a cryptographic proof of solver soundness).

---

## Run It in Your Terminal or CI

Run the full 28-file Airbus repository directly from Git using the `msx` CLI (add `--format=json` on either command for machine-readable CI output):

```bash
git clone https://github.com/airbus/apollo-11-sysml-v2.git
find apollo-11-sysml-v2 -name '*.sysml' -exec msx sysml check {} +
find apollo-11-sysml-v2 -name '*.sysml' -exec msx sysml verify --ranges --solve {} +
```

<details>
<summary>Sample <code>msx sysml check</code> report on the 28-file Airbus repository (2 errors, 13 warnings)</summary>

```text
  apollo-11-sysml-v2/Analysis/CalculationsPackage.sysml:123:33 - [S3015] Invalid invocation of 'calculateDeltaV': expected 4 required 'in' argument(s), got 3.
  apollo-11-sysml-v2/Analysis/CalculationsPackage.sysml:134:33 - [S3015] Invalid invocation of 'calculateDeltaV': expected 4 required 'in' argument(s), got 3.
...
Found 2 error(s) and 13 warning(s).
```

</details>

And every constraint solve, optimization, and verification manifest / SHA-256 audit digest on the embedded workbench extract (`Apollo11MissionSubset.sysml`, not a file in Airbus's repo) runs identically:

```bash
msx sysml check Apollo11MissionSubset.sysml
msx sysml verify Apollo11MissionSubset.sysml --ranges --solve --unsat-core
msx sysml verify Apollo11MissionSubset.sysml --optimize=tliPayloadMass --direction=min --certificate=apollo11-proof.json
```

<details>
<summary>Sample <code>msx sysml verify</code> report on <code>Apollo11MissionSubset.sysml</code> (narrowed SI ranges, optimal witness, and SHA-256 certificate)</summary>

```text
20 satisfied, 0 violated, 7 undecided

narrowed ranges:
  activeFuelCells ∈ [1, 3]
  powerMode ∈ {FuelCellNominal, BatteryContingency}
  trajectoryMode ∈ {FreeReturn, HybridNonFreeReturn}
  dualGuidanceRedundant ∈ {false, true}
  csmPowerGenerated ∈ [3000, 3200]
  tliTransitTime ∈ [252000, 273600]
  cmMass ∈ [5840, 6000]
  smDryMass ∈ [6160, +∞]
  smPropellantMass ∈ [18440, +∞]
  lmDescentMass ∈ [10350, 10600]
  lmAscentMass ∈ [4590, 4800]
  csmMass ∈ [30440, 31060]
  lmMass ∈ [14940, +∞]
  adapterMass ∈ [1840, 1900]
  lunarSampleMass ∈ [20, 25]
  csmPowerLoad ∈ [2500, +∞]
  csmPowerMargin ∈ [400, 700]
  lmPowerGenerated ∈ [2800, 3000]
  lmPowerLoad ∈ [2200, +∞]
  lmPowerMargin ∈ [500, 800]
  smMaxThrust ∈ [91000, 95000]
  verticalLandingVelocity ∈ [0, 2]
  horizontalLandingVelocity ∈ [0, 0.5]
  tliDeltaVAccuracy ∈ [0, 0.5]
  maxBlackoutDuration ∈ [2520, 2880]
  tliPayloadMass ∈ [45380, 46000]
  totalTliStackMass ∈ [47220, 48500]

Certificate SHA-256: 020e2c4ae484711892ed09512f106afa3877e85a121f4669cd72df1afbe1224f (apollo11-proof.json)

Optimization (minimize tliPayloadMass): 45380 with activeFuelCells = 3, powerMode = PowerBusMode::FuelCellNominal, trajectoryMode = TliTrajectoryMode::FreeReturn, cmMass = 5840, smDryMass = 6160, smPropellantMass = 18440, lmDescentMass = 10350, lmAscentMass = 4590, csmMass = 30440, lmMass = 14940, adapterMass = 1840, lunarSampleMass = 20, csmPowerGenerated = 3000, csmPowerLoad = 2500, csmPowerMargin = 400, lmPowerGenerated = 2800, lmPowerLoad = 2200, lmPowerMargin = 500, smMaxThrust = 91000, verticalLandingVelocity = 0, horizontalLandingVelocity = 0, tliDeltaVAccuracy = 0, tliTransitTime = 252000, maxBlackoutDuration = 2520, tliPayloadMass = 45380, totalTliStackMass = 47220 [optimal]
```

</details>

In the report above, **`20 satisfied, 0 violated, 7 undecided`** is a 27-variable bound summary—20 closed numeric intervals and 7 open-ended (`+∞`) or multi-valued variables. Before solving for an optimal point, `--ranges` converts all SysML v2 units to SI (`[kW]` → `W`, `[h]` → `s`, `[g]` → `kg`) and propagates bounds across coupled `assert constraint` blocks:

- **`csmPowerGenerated ∈ [3000, 3200]`** (W) comes from `csmPowerBudget` (`>= 3 [kW]` and `<= 3200 [W]`), which is tighter than the `2900 W` floor implied by `csmPowerLoad >= 2500 [W]` and `csmPowerMargin >= 400 [W]`; combining the `3200 W` ceiling with `csmPowerLoad >= 2500 [W]` likewise narrows **`csmPowerMargin ∈ [400, 700]`** (W). In the optimal witness, `csmPowerGenerated = 3000`, `csmPowerLoad = 2500`, and `csmPowerMargin = 400` satisfy the inequality `csmPowerMargin <= csmPowerGenerated - csmPowerLoad` (where slack is allowed), rather than strict equality (`500`).
- **`tliTransitTime ∈ [252000, 273600]`** (s) converts the `70 [h]` to `76 [h]` window in `tliAccuracyAndTransit` (`70 × 3600` to `76 × 3600` s), while **`activeFuelCells ∈ [1, 3]`** reflects `fuelCellCountBounds` before witness selection.
- When `--optimize=tliPayloadMass --direction=min` solves inside those narrowed ranges, `BatteryContingency` (`csmPowerGenerated <= 600 [W]`) and `HybridNonFreeReturn` (`tliTransitTime <= 68 [h]`) are ruled out by the `3000 W` and `252,000 s` floors. Ruling out `BatteryContingency` forces `FuelCellNominal` (with `activeFuelCells = 3` as the solver's chosen witness value) and `FreeReturn` at the minimum **`45,380 kg`** payload (`30,440 kg` CSM + `14,940 kg` LM), while `totalTliStackMass = 47220` covers the CSM, LM, and SLA and excludes the S-IVB and Instrument Unit.

Explore the [SysML v2 language reference](/languages/sysml2), read the [Multi-Domain Theory Coordinator architecture](/architecture/theory-coordinator), or launch <a :href="studioUrl">ModelScript Studio</a> to verify your own `.sysml` models in browser WebAssembly.

<style scoped>
.apollo-cta-wrap {
  margin: 18px 0 22px;
}

.apollo-studio-cta {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 16px;
  padding: 16px 22px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 45%, transparent);
  background: linear-gradient(135deg, color-mix(in srgb, var(--vp-c-brand-1) 16%, var(--vp-c-bg-soft)), color-mix(in srgb, var(--vp-c-brand-2, var(--vp-c-brand-1)) 8%, var(--vp-c-bg-soft)));
  text-decoration: none !important;
  box-shadow: 0 10px 28px -16px color-mix(in srgb, var(--vp-c-brand-1) 50%, transparent);
  transition: transform 0.16s ease, border-color 0.16s ease, box-shadow 0.16s ease;
}

.apollo-studio-cta-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.apollo-studio-cta-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.apollo-studio-cta:hover {
  transform: translateY(-1px);
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 14px 32px -14px color-mix(in srgb, var(--vp-c-brand-1) 60%, transparent);
}

.apollo-studio-cta-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-brand-1);
  line-height: 1.35;
}

.apollo-studio-cta-sub {
  font-size: 13px;
  color: var(--vp-c-text-2);
  line-height: 1.45;
}
</style>
