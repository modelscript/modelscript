<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed, ref } from "vue";

type StageId = "raw" | "pantelides" | "blt";

interface EqInfo {
  id: string;
  formula: string;
  blockKind: "explicit" | "scc" | "tear-res" | "constraint";
  note: string;
}

interface StageSpec {
  id: StageId;
  label: string;
  badge: string;
  summary: string;
  vars: string[];
  eqs: EqInfo[];
  /** Each entry: [rowIdx, colIdx, kind] where kind marks nonzero role */
  nz: Array<[number, number, "diag" | "scc" | "tear" | "off" | "index"]>;
  sccBox?: { r0: number; r1: number; c0: number; c1: number };
}

const activeStage = ref<StageId>("blt");
const selectedRow = ref<number | null>(null);

const STAGES: Record<StageId, StageSpec> = {
  raw: {
    id: "raw",
    label: "1. Raw Flattened DAE",
    badge: "Index-3 · Structurally Singular",
    summary:
      "Flat equation list from connect() lowering: variables and equations sit in declaration order, and the kinematic loop constraint g(φ₁, φ₂) = 0 has a zero diagonal block — direct Newton fails.",
    vars: ["φ₁", "ω₁", "φ₂", "ω₂", "τ₁", "τ₂", "λ", "y_tcp"],
    eqs: [
      { id: "e1", formula: "tcpY = H_base + L1*sin(φ₁) + (L2+L_tcp)*sin(φ₁+φ₂)", blockKind: "explicit", note: "Forward kinematics output equation" },
      { id: "e2", formula: "J1*der(ω₁) = τ₁ - d1*ω₁ - c12*λ", blockKind: "scc", note: "Shoulder torque balance (depends on constraint force λ)" },
      { id: "e3", formula: "J2*der(ω₂) = τ₂ - d2*ω₂ - c22*λ", blockKind: "scc", note: "Elbow torque balance (coupled through λ)" },
      { id: "e4", formula: "τ₁ = k1*(u₁ - φ₁) - Td1*ω₁", blockKind: "scc", note: "Shoulder PID servo drive law" },
      { id: "e5", formula: "τ₂ = k2*(u₂ - φ₂) - Td2*ω₂", blockKind: "scc", note: "Elbow PID servo drive law" },
      { id: "e6", formula: "g(φ₁, φ₂) = x_pick - L1*cos(φ₁) - L2*cos(φ₁+φ₂) = 0", blockKind: "constraint", note: "Index-3 holonomic position constraint (no λ or der() on diagonal!)" },
      { id: "e7", formula: "der(φ₁) = ω₁", blockKind: "explicit", note: "Kinematic state equation" },
      { id: "e8", formula: "der(φ₂) = ω₂", blockKind: "explicit", note: "Kinematic state equation" },
    ],
    nz: [
      [0, 0, "off"], [0, 2, "off"], [0, 7, "index"],
      [1, 1, "off"], [1, 4, "off"], [1, 6, "off"],
      [2, 3, "off"], [2, 5, "off"], [2, 6, "off"],
      [3, 0, "off"], [3, 1, "off"], [3, 4, "off"],
      [4, 2, "off"], [4, 3, "off"], [4, 5, "off"],
      [5, 0, "index"], [5, 2, "index"],
      [6, 0, "off"], [6, 1, "off"],
      [7, 2, "off"], [7, 3, "off"],
    ],
  },
  pantelides: {
    id: "pantelides",
    label: "2. Pantelides + Dummy Derivatives",
    badge: "Index-1 · Perfect Matching",
    summary:
      "Pantelides differentiates g(φ₁, φ₂)=0 twice to g̈=0, exposing λ. Mattsson–Söderlind dummy derivative selection trades redundant state der(ω₂) for algebraic dummy dω₂, restoring an invertible Jacobian.",
    vars: ["φ₁", "ω₁", "φ₂", "ω₂ (dummy)", "τ₁", "τ₂", "λ", "y_tcp"],
    eqs: [
      { id: "e7", formula: "der(φ₁) = ω₁", blockKind: "explicit", note: "Matched to φ₁" },
      { id: "e8'", formula: "ġ(φ₁, φ₂, ω₁, ω₂) = Jq·[ω₁, ω₂]ᵀ = 0", blockKind: "explicit", note: "1st time derivative resolves algebraic dummy ω₂" },
      { id: "e4", formula: "τ₁ = k1*(u₁ - φ₁) - Td1*ω₁", blockKind: "scc", note: "Matched to τ₁" },
      { id: "e5", formula: "τ₂ = k2*(u₂ - φ₂) - Td2*ω₂", blockKind: "scc", note: "Matched to τ₂" },
      { id: "e2", formula: "J1*der(ω₁) + d1*ω₁ + c12*λ = τ₁", blockKind: "scc", note: "Matched to der(ω₁)" },
      { id: "e3'", formula: "g̈(q, ω, dω₁, dω₂) = 0 ∧ J2*dω₂ + c22*λ = τ₂", blockKind: "scc", note: "2nd derivative couples dω₂ and λ cleanly!" },
      { id: "e6", formula: "g(φ₁, φ₂) = 0", blockKind: "explicit", note: "Algebraic position invariant selects φ₂ from φ₁" },
      { id: "e1", formula: "tcpY = H_base + L1*sin(φ₁) + (L2+L_tcp)*sin(φ₁+φ₂)", blockKind: "explicit", note: "Matched to y_tcp" },
    ],
    nz: [
      [0, 0, "diag"], [0, 1, "off"],
      [1, 0, "off"], [1, 1, "off"], [1, 2, "off"], [1, 3, "index"],
      [2, 0, "off"], [2, 1, "off"], [2, 4, "diag"],
      [3, 2, "off"], [3, 3, "off"], [3, 5, "diag"],
      [4, 1, "off"], [4, 4, "off"], [4, 6, "diag"],
      [5, 0, "off"], [5, 1, "off"], [5, 2, "off"], [5, 3, "off"], [5, 5, "off"], [5, 6, "index"],
      [6, 0, "off"], [6, 2, "diag"],
      [7, 0, "off"], [7, 2, "off"], [7, 7, "diag"],
    ],
  },
  blt: {
    id: "blt",
    label: "3. BLT + Tearing",
    badge: "1×1 Explicit + Torn SCC",
    summary:
      "Tarjan SCC topological sort produces lower-triangular blocks: 1×1 explicit steps above/below one 4×4 algebraic SCC. Tearing picks λ as 1 tearing variable, eliminating 3 rows explicitly and leaving a scalar residual r(λ)=0 (larger untorn SCCs route to CSC Sparse LU).",
    vars: ["φ₁", "φ₂", "ω₂", "τ₁", "τ₂", "dω₂", "λ (tear)", "y_tcp"],
    eqs: [
      { id: "B1 (1×1)", formula: "φ₂ ← solve g(φ₁, φ₂) = 0", blockKind: "explicit", note: "Scalar explicit kinematics step" },
      { id: "B2 (1×1)", formula: "ω₂ ← -(J1q/J2q)*ω₁", blockKind: "explicit", note: "Dummy velocity eliminated directly from ġ=0" },
      { id: "B3 (SCC·1)", formula: "τ₁ = k1*(u₁ - φ₁) - Td1*ω₁", blockKind: "scc", note: "Torn step 1: explicit given (φ₁, ω₁)" },
      { id: "B3 (SCC·2)", formula: "τ₂ = k2*(u₂ - φ₂) - Td2*ω₂", blockKind: "scc", note: "Torn step 2: explicit given (φ₂, ω₂)" },
      { id: "B3 (SCC·3)", formula: "dω₂ = (τ₂ - d2*ω₂ - c22*λ) / J2", blockKind: "scc", note: "Torn step 3: explicit given tearing variable λ" },
      { id: "B3 (Tear)", formula: "r(λ) := Jq·dω + dJq·ω = 0  [solve for λ]", blockKind: "tear-res", note: "1D residual solved via Newton + Dual AD (or Sparse LU for m ≥ 24)" },
      { id: "B4 (1×1)", formula: "der(ω₁) = (τ₁ - d1*ω₁ - c12*λ) / J1", blockKind: "explicit", note: "True ODE state derivative evaluated after SCC" },
      { id: "B5 (1×1)", formula: "tcpY = H_base + L1*sin(φ₁) + (L2+L_tcp)*sin(φ₁+φ₂)", blockKind: "explicit", note: "Post-step observable output" },
    ],
    sccBox: { r0: 2, r1: 5, c0: 3, c1: 6 },
    nz: [
      [0, 0, "off"], [0, 1, "diag"],
      [1, 0, "off"], [1, 1, "off"], [1, 2, "diag"],
      [2, 0, "off"], [2, 3, "scc"],
      [3, 1, "off"], [3, 2, "off"], [3, 4, "scc"],
      [4, 2, "off"], [4, 4, "scc"], [4, 5, "scc"], [4, 6, "tear"],
      [5, 0, "off"], [5, 1, "off"], [5, 2, "off"], [5, 5, "scc"], [5, 6, "tear"],
      [6, 0, "off"], [6, 3, "off"], [6, 6, "diag"],
      [7, 0, "off"], [7, 1, "off"], [7, 7, "diag"],
    ],
  },
};

const spec = computed(() => STAGES[activeStage.value]);

const inspected = computed(() => {
  const row = selectedRow.value ?? (activeStage.value === "blt" ? 5 : activeStage.value === "raw" ? 5 : 5);
  return spec.value.eqs[row] ?? spec.value.eqs[0]!;
});

function cellKind(r: number, c: number): string | null {
  for (const [nr, nc, k] of spec.value.nz) {
    if (nr === r && nc === c) return k;
  }
  return null;
}
</script>

<template>
  <figure class="ms-blt-card" aria-label="Interactive BLT Incidence and Tearing Visualization">
    <div class="ms-blt-head">
      <div>
        <div class="ms-blt-eyebrow">Compilation Pipeline · Incidence &amp; Causal Ordering</div>
        <h4 class="ms-blt-title">From Singular Index-3 Equations to Lower-Triangular BLT + Tearing</h4>
      </div>
      <span class="ms-blt-badge">{{ spec.badge }}</span>
    </div>

    <div class="ms-blt-tabs" role="tablist">
      <button
        v-for="st in [STAGES.raw, STAGES.pantelides, STAGES.blt]"
        :key="st.id"
        type="button"
        role="tab"
        :aria-selected="activeStage === st.id"
        class="ms-blt-tab"
        :class="{ active: activeStage === st.id }"
        @click="activeStage = st.id; selectedRow = null"
      >
        {{ st.label }}
      </button>
    </div>

    <p class="ms-blt-summary">{{ spec.summary }}</p>

    <div class="ms-blt-grid">
      <div class="ms-blt-matrix-wrap">
        <svg viewBox="0 0 430 330" class="ms-blt-svg">
          <!-- Column headers -->
          <g v-for="(v, c) in spec.vars" :key="`col-${c}`">
            <text :x="128 + c * 36" y="42" text-anchor="middle" class="ms-mat-hdr">
              {{ v.replace(" (dummy)", "*").replace(" (tear)", "ᵀ") }}
            </text>
          </g>

          <!-- SCC highlight box in BLT -->
          <rect
            v-if="spec.sccBox"
            :x="110 + spec.sccBox.c0 * 36 - 4"
            :y="54 + spec.sccBox.r0 * 32 - 3"
            :width="(spec.sccBox.c1 - spec.sccBox.c0 + 1) * 36 + 6"
            :height="(spec.sccBox.r1 - spec.sccBox.r0 + 1) * 32 + 4"
            rx="6"
            class="ms-scc-box"
          />

          <!-- Rows -->
          <g
            v-for="(eq, r) in spec.eqs"
            :key="eq.id"
            class="ms-mat-row"
            @mouseenter="selectedRow = r"
            @click="selectedRow = r"
          >
            <rect
              x="6"
              :y="54 + r * 32"
              width="414"
              height="28"
              rx="4"
              class="ms-row-hl"
              :class="{ active: (selectedRow ?? 5) === r }"
            />
            <text x="14" :y="72 + r * 32" class="ms-mat-row-lbl">{{ eq.id }}</text>

            <g v-for="c in 8" :key="`cell-${r}-${c - 1}`">
              <rect
                :x="114 + (c - 1) * 36"
                :y="58 + r * 32"
                width="28"
                height="22"
                rx="4"
                class="ms-cell"
                :class="cellKind(r, c - 1) ? `nz-${cellKind(r, c - 1)}` : 'nz-empty'"
              />
              <text
                v-if="cellKind(r, c - 1)"
                :x="128 + (c - 1) * 36"
                :y="73 + r * 32"
                text-anchor="middle"
                class="ms-cell-sym"
              >
                {{ cellKind(r, c - 1) === "tear" ? "λ" : cellKind(r, c - 1) === "diag" ? "●" : "×" }}
              </text>
            </g>
          </g>
        </svg>
      </div>

      <div class="ms-blt-detail">
        <div class="ms-detail-kicker">Selected Block / Row ({{ inspected.id }})</div>
        <pre class="ms-detail-code">{{ inspected.formula }}</pre>
        <p class="ms-detail-note">{{ inspected.note }}</p>

        <div class="ms-legend-list">
          <div><span class="lg-dot lg-diag" /> Diagonal 1×1 explicit match</div>
          <div><span class="lg-dot lg-scc" /> Coupled algebraic SCC (solved in order)</div>
          <div><span class="lg-dot lg-tear" /> Tearing variable <code>λ</code> &amp; residual</div>
          <div><span class="lg-dot lg-index" /> Index-3 hole / Pantelides differentiated entry</div>
        </div>
      </div>
    </div>
  </figure>
</template>

<style scoped>
.ms-blt-card {
  margin: 28px 0;
  padding: 20px;
  border-radius: 14px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-soft);
}

.ms-blt-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 12px;
}

.ms-blt-eyebrow {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-blt-title {
  margin: 4px 0 0;
  font-size: 16px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.ms-blt-badge {
  padding: 5px 11px;
  border-radius: 999px;
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 700;
  color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 65%, transparent);
  border: 1px solid color-mix(in srgb, var(--vp-c-brand-1) 35%, transparent);
}

.ms-blt-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 10px;
}

.ms-blt-tab {
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}

.ms-blt-tab.active {
  color: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
  background: color-mix(in srgb, var(--vp-c-brand-soft) 50%, var(--vp-c-bg));
}

.ms-blt-summary {
  margin: 0 0 14px;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--vp-c-text-2);
}

.ms-blt-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.85fr);
  gap: 16px;
  align-items: stretch;
}

@media (max-width: 780px) {
  .ms-blt-grid {
    grid-template-columns: 1fr;
  }
}

.ms-blt-matrix-wrap {
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 8px;
}

.ms-blt-svg {
  width: 100%;
  height: auto;
  display: block;
}

.ms-mat-hdr {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  fill: var(--vp-c-text-2);
}

.ms-mat-row {
  cursor: pointer;
}

.ms-row-hl {
  fill: transparent;
}

.ms-row-hl.active {
  fill: color-mix(in srgb, var(--vp-c-brand-1) 9%, transparent);
}

.ms-mat-row-lbl {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 600;
  fill: var(--vp-c-text-1);
}

.ms-scc-box {
  fill: rgba(245, 158, 11, 0.08);
  stroke: #f59e0b;
  stroke-width: 1.8;
  stroke-dasharray: 5 3;
}

.ms-cell {
  stroke: var(--vp-c-divider);
  stroke-width: 0.8;
}

.nz-empty { fill: transparent; stroke-opacity: 0.35; }
.nz-off { fill: rgba(148, 163, 184, 0.25); }
.nz-diag { fill: rgba(16, 185, 129, 0.3); stroke: #059669; }
.nz-scc { fill: rgba(245, 158, 11, 0.28); stroke: #d97706; }
.nz-tear { fill: rgba(239, 68, 68, 0.3); stroke: #dc2626; }
.nz-index { fill: rgba(56, 189, 248, 0.3); stroke: #0284c7; }

.ms-cell-sym {
  font-family: var(--vp-font-family-mono);
  font-size: 11.5px;
  font-weight: 700;
  fill: var(--vp-c-text-1);
}

.ms-blt-detail {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  border-radius: 10px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  padding: 14px;
}

.ms-detail-kicker {
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--vp-c-brand-1);
}

.ms-detail-code {
  margin: 8px 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-divider);
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--vp-c-text-1);
}

.ms-detail-note {
  margin: 0 0 12px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--vp-c-text-2);
}

.ms-legend-list {
  display: grid;
  gap: 6px;
  font-size: 12px;
  color: var(--vp-c-text-2);
  border-top: 1px solid var(--vp-c-divider);
  padding-top: 10px;
}

.lg-dot {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  margin-right: 6px;
  vertical-align: middle;
}

.lg-diag { background: rgba(16, 185, 129, 0.55); border: 1px solid #059669; }
.lg-scc { background: rgba(245, 158, 11, 0.55); border: 1px solid #d97706; }
.lg-tear { background: rgba(239, 68, 68, 0.55); border: 1px solid #dc2626; }
.lg-index { background: rgba(56, 189, 248, 0.55); border: 1px solid #0284c7; }
</style>
