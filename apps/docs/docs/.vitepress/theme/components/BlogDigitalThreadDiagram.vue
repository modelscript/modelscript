<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { ref } from "vue";

const mode = ref<"code" | "passive">("code");
</script>

<template>
  <figure class="ms-dt-card" aria-label="Compiled Digital Thread Architecture Diagram">
    <div class="ms-dt-head">
      <div>
        <div class="ms-dt-eyebrow">Architecture · Live Links in Code vs. Passive PLM Databases</div>
        <h4 class="ms-dt-title">How Merkle Trees, TGGs, Salsa, and Nelson-Oppen Keep Models Coupled</h4>
      </div>
      <div class="ms-dt-tabs">
        <button type="button" class="ms-dt-tab" :class="{ active: mode === 'code' }" @click="mode = 'code'">
          ModelScript (Compiled in Git)
        </button>
        <button type="button" class="ms-dt-tab" :class="{ active: mode === 'passive' }" @click="mode = 'passive'">
          Legacy PLM / Glue Scripts
        </button>
      </div>
    </div>

    <div class="ms-dt-svg-wrap">
      <svg v-if="mode === 'code'" viewBox="0 0 920 350" class="ms-dt-svg">
        <defs>
          <marker id="dt-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--vp-c-brand-1)" />
          </marker>
          <marker id="dt-arr-bi" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#10b981" />
          </marker>
        </defs>

        <!-- Column 1: Multi-Format Code in Git -->
        <text x="115" y="24" text-anchor="middle" class="dt-col-hdr">1. Polyglot Sources in Git</text>
        <g v-for="(src, idx) in [
          { name: 'SysML v2 (.sysml)', sub: 'Contracts & REQ_*' },
          { name: 'URDF / STEP (.urdf, .step)', sub: 'Kinematics & AP242 GD&T' },
          { name: 'Modelica (.mo)', sub: 'MultiBody & RNEA DAE' },
          { name: 'PSS/E · PSCAD · C', sub: 'Grid, EMT & Controllers' }
        ]" :key="src.name">
          <rect x="20" :y="40 + idx * 72" width="190" height="58" rx="9" class="dt-node" />
          <text x="34" :y="64 + idx * 72" class="dt-node-title">{{ src.name }}</text>
          <text x="34" :y="83 + idx * 72" class="dt-node-sub">{{ src.sub }}</text>
          <line x1="210" :y1="69 + idx * 72" x2="256" y2="128" class="dt-edge" marker-end="url(#dt-arr)" />
          <line x1="210" :y1="69 + idx * 72" x2="256" y2="235" class="dt-edge-bi" marker-end="url(#dt-arr-bi)" />
        </g>

        <!-- Column 2: WASM GLR + Merkle Trees -->
        <text x="370" y="24" text-anchor="middle" class="dt-col-hdr">2. Shared WASM Index</text>
        <rect x="260" y="54" width="220" height="106" rx="11" class="dt-box-core" />
        <text x="370" y="79" text-anchor="middle" class="dt-box-title">WASM GLR + 64-bit Merkle CST</text>
        <text x="370" y="99" text-anchor="middle" class="dt-node-sub">SoA linear memory (zero FFI copy)</text>
        <text x="370" y="118" text-anchor="middle" class="dt-mono">merkle = (merkleHigh &lt;&lt; 32) | low</text>
        <text x="370" y="138" text-anchor="middle" class="dt-node-sub">O(1) dirty subtree hash detection</text>

        <!-- Column 2 lower: TGG Hypergraph -->
        <rect x="260" y="184" width="220" height="122" rx="11" class="dt-box-tgg" />
        <text x="370" y="209" text-anchor="middle" class="dt-box-title">TGG Hyperedges + Salsa DB</text>
        <text x="370" y="229" text-anchor="middle" class="dt-node-sub">Bidirectional @thread &amp; port rules</text>
        <text x="370" y="248" text-anchor="middle" class="dt-mono">STEP::#30 ⇄ SysML2 ⇄ Modelica</text>
        <text x="370" y="268" text-anchor="middle" class="dt-mono">PSS/E Bus101 ⇄ SysML2 ⇄ Report</text>
        <text x="370" y="289" text-anchor="middle" class="dt-node-sub">Incremental O(ΔN) invalidation</text>

        <line x1="370" y1="160" x2="370" y2="180" class="dt-edge" marker-end="url(#dt-arr)" />
        <line x1="480" y1="108" x2="528" y2="148" class="dt-edge" marker-end="url(#dt-arr)" />
        <line x1="480" y1="245" x2="528" y2="188" class="dt-edge-bi" marker-end="url(#dt-arr-bi)" />

        <!-- Column 3: Nelson-Oppen Theory Oracles -->
        <text x="642" y="24" text-anchor="middle" class="dt-col-hdr">3. Nelson-Oppen Oracles</text>
        <rect x="532" y="54" width="220" height="252" rx="11" class="dt-box-no" />
        <text x="642" y="79" text-anchor="middle" class="dt-box-title">Equality &amp; Bound Sharing</text>
        <g v-for="(orac, i) in [
          'ToleranceStackOracle (AP242)',
          'SpatialPhysicsOracle (URDF/CAD)',
          'DynamicSimulationOracle (DAE)',
          'PowerGridOracle (PSS/E / EMT)',
          'AbstractInterp (Modelica &amp; C)'
        ]" :key="orac">
          <rect x="546" :y="94 + i * 36" width="192" height="28" rx="6" class="dt-pill" />
          <text x="642" :y="112 + i * 36" text-anchor="middle" class="dt-pill-txt">{{ orac }}</text>
        </g>
        <text x="642" y="294" text-anchor="middle" class="dt-node-sub">Propagates shared vars until fixed point</text>

        <line x1="752" y1="175" x2="788" y2="175" class="dt-edge" marker-end="url(#dt-arr)" />

        <!-- Column 4: Verdict / RLVR -->
        <text x="850" y="24" text-anchor="middle" class="dt-col-hdr">4. Verdict</text>
        <rect x="792" y="76" width="112" height="196" rx="11" class="dt-box-out" />
        <text x="848" y="114" text-anchor="middle" class="dt-out-ok">ALL SAT</text>
        <text x="848" y="135" text-anchor="middle" class="dt-node-sub">or UNSAT</text>
        <text x="848" y="168" text-anchor="middle" class="dt-mono">SARIF 2.1</text>
        <text x="848" y="190" text-anchor="middle" class="dt-mono">Bound Docs</text>
        <text x="848" y="218" text-anchor="middle" class="dt-out-rl">RLVR Reward</text>
        <text x="848" y="242" text-anchor="middle" class="dt-node-sub">CI Gate + Agents</text>
      </svg>

      <svg v-else viewBox="0 0 920 260" class="ms-dt-svg">
        <rect x="20" y="42" width="170" height="170" rx="10" class="dt-node-warn" />
        <text x="105" y="84" text-anchor="middle" class="dt-box-title">Opaque Tool Files</text>
        <text x="105" y="110" text-anchor="middle" class="dt-node-sub">Binary / Vendor XML</text>
        <text x="105" y="132" text-anchor="middle" class="dt-node-sub">No shared CST or units</text>

        <line x1="190" y1="126" x2="294" y2="126" class="dt-edge-warn" />
        <text x="242" y="114" text-anchor="middle" class="dt-warn-lbl">one-shot export</text>

        <rect x="294" y="42" width="232" height="170" rx="10" class="dt-node-warn" />
        <text x="410" y="84" text-anchor="middle" class="dt-box-title">Passive PLM Database</text>
        <text x="410" y="110" text-anchor="middle" class="dt-node-sub">String / UUID trace links only</text>
        <text x="410" y="132" text-anchor="middle" class="dt-node-sub">Ignores physics equations &amp; code</text>
        <text x="410" y="154" text-anchor="middle" class="dt-node-sub">Re-export overwrites edits</text>

        <line x1="526" y1="126" x2="620" y2="126" class="dt-edge-warn" />
        <text x="573" y="114" text-anchor="middle" class="dt-warn-lbl">stale batch</text>

        <rect x="620" y="42" width="280" height="170" rx="10" class="dt-node-warn" />
        <text x="760" y="84" text-anchor="middle" class="dt-out-warn">Silent Spec-to-Physics Drift</text>
        <text x="760" y="114" text-anchor="middle" class="dt-node-sub">STEP widening leaves SysML green</text>
        <text x="760" y="136" text-anchor="middle" class="dt-node-sub">Torque overload missed pre-lab</text>
        <text x="760" y="158" text-anchor="middle" class="dt-node-sub">No deterministic RLVR signal</text>
      </svg>
    </div>
  </figure>
</template>

<style scoped>
.ms-dt-card {
  margin: 28px 0;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-dt-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  margin-bottom: 14px;
}

.ms-dt-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-dt-title {
  margin: 4px 0 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-dt-tabs {
  display: flex;
  gap: 8px;
}

.ms-dt-tab {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.ms-dt-tab.active {
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 50%, var(--vp-c-bg));
}

.ms-dt-svg-wrap {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 10px;
}

.ms-dt-svg {
  width: 100%;
  height: auto;
  display: block;
}

.dt-col-hdr {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  fill: var(--vp-c-text-2);
  text-transform: uppercase;
}

.dt-node {
  fill: var(--vp-c-bg-soft);
  stroke: var(--vp-c-divider);
  stroke-width: 1.2;
}

.dt-node-title, .dt-box-title {
  font-size: 12.5px;
  font-weight: 700;
  fill: var(--vp-c-text-1);
}

.dt-node-sub {
  font-size: 11px;
  fill: var(--vp-c-text-2);
}

.dt-mono {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  fill: var(--vp-c-brand-1);
}

.dt-box-core {
  fill: color-mix(in srgb, var(--vp-c-brand-soft) 45%, var(--vp-c-bg));
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.4;
}

.dt-box-tgg {
  fill: rgba(16, 185, 129, 0.09);
  stroke: #10b981;
  stroke-width: 1.4;
}

.dt-box-no {
  fill: rgba(129, 140, 248, 0.09);
  stroke: #6366f1;
  stroke-width: 1.4;
}

.dt-pill {
  fill: var(--vp-c-bg);
  stroke: rgba(99, 102, 241, 0.45);
  stroke-width: 1;
}

.dt-pill-txt {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.dt-box-out {
  fill: rgba(16, 185, 129, 0.12);
  stroke: #059669;
  stroke-width: 1.4;
}

.dt-out-ok {
  font-family: var(--vp-font-family-mono);
  font-size: 14px;
  font-weight: 800;
  fill: #059669;
}

.dark .dt-out-ok {
  fill: #34d399;
}

.dt-out-rl {
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 800;
  fill: var(--vp-c-brand-1);
}

.dt-edge {
  stroke: var(--vp-c-brand-1);
  stroke-width: 1.5;
  opacity: 0.75;
}

.dt-edge-bi {
  stroke: #10b981;
  stroke-width: 1.5;
  stroke-dasharray: 4 3;
  opacity: 0.85;
}

.dt-node-warn {
  fill: rgba(239, 68, 68, 0.08);
  stroke: rgba(239, 68, 68, 0.45);
  stroke-width: 1.4;
}

.dt-edge-warn {
  stroke: #ef4444;
  stroke-width: 1.8;
  stroke-dasharray: 5 4;
}

.dt-warn-lbl {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  fill: #dc2626;
}

.dt-out-warn {
  font-size: 13.5px;
  font-weight: 800;
  fill: #dc2626;
}

.dark .dt-out-warn, .dark .dt-warn-lbl {
  fill: #f87171;
}
</style>
