<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { computed } from "vue";
import type {
  Arm6DofDemoStage,
  Arm6DofRolloutData,
  Arm6DofTrainedBundleData,
  Arm6DofVerificationData,
} from "../composables/useArm6DofDemo.js";

const props = defineProps<{
  stage: Arm6DofDemoStage;
  verification: Arm6DofVerificationData | null;
  trainedBundle: Arm6DofTrainedBundleData | null;
  activeRollout: Arm6DofRolloutData | null;
  faultEnabled: boolean;
  cbfShieldEnabled: boolean;
  pokeArrow: { bodyName: string; force: [number, number, number] } | null;
  showLeftSidebar: boolean;
}>();

const stageNarrative = computed(() => {
  if (props.stage === "verified" && props.verification) {
    return props.verification.isCertifiedSafe && props.verification.crownCertifiedSafe
      ? "Verified: 3 stress scenarios + estimated reach tube"
      : "Verified: 3 stress scenarios detected a safety violation";
  }
  if (props.stage === "training") {
    return "Training: optimizing 6-DOF ARS policy in MuJoCo-WASM…";
  }
  if (props.stage === "trained" || props.trainedBundle) {
    return "Trained: ARS policy reaches goal";
  }
  if (props.activeRollout && props.activeRollout.minKeepOutDistanceM >= 0.04) {
    return "Baseline: open-loop rollout clears the keep-out box";
  }
  return "Baseline: untrained controller clips the red keep-out box";
});

const hudLeftOffset = computed(() => (props.showLeftSidebar ? "234px" : "12px"));
const legendBottomOffset = computed(() => (props.activeRollout ? "64px" : "14px"));
</script>

<template>
  <div
    v-if="activeRollout || verification || trainedBundle"
    class="sb-pai-canvas-hud"
    :style="{ '--pai-hud-left': hudLeftOffset }"
    data-testid="pai-metrics-hud"
  >
    <div class="sb-pai-hud-pills">
      <template v-if="verification">
        <span
          class="sb-pai-req-pill"
          :class="verification.isCertifiedSafe && verification.crownCertifiedSafe ? 'pass' : 'fail'"
        >
          {{
            verification.isCertifiedSafe && verification.crownCertifiedSafe
              ? verification.cbfShieldActive
                ? "CBF Shielded · Passed 3 Scenarios ✓"
                : "Passed 3 Scenarios ✓"
              : faultEnabled
                ? "✕ Scenario Violation (Fault)"
                : "✕ Scenario Violation"
          }}
        </span>
        <span
          class="sb-pai-req-pill"
          :class="verification.requirements.keepOutClearance.passed && verification.crownCertifiedSafe ? 'pass' : 'fail'"
          data-testid="pai-req-clearance"
        >
          {{ verification.requirements.keepOutClearance.passed && verification.crownCertifiedSafe ? "✓" : "✕" }}
          KeepOut: {{ verification.requirements.keepOutClearance.valueM.toFixed(3) }}m
          ({{ verification.stlRobustness >= 0 ? "+" : "" }}{{ verification.stlRobustness.toFixed(3) }})
        </span>
        <span
          class="sb-pai-req-pill pass"
          data-testid="pai-req-remainder"
          title="Estimated linearized tube remainder"
        >
          ✓ Rem: ±{{ verification.crownLinearizationRemainderM.toFixed(4) }}m
        </span>
        <span
          class="sb-pai-req-pill"
          :class="verification.requirements.jointTorque.passed ? 'pass' : 'fail'"
        >
          {{ verification.requirements.jointTorque.passed ? "✓" : "✕" }}
          {{ verification.requirements.jointTorque.valueNm.toFixed(1) }} Nm
        </span>
        <span
          class="sb-pai-req-pill"
          :class="verification.requirements.windingThermal.passed ? 'pass' : 'fail'"
        >
          {{ verification.requirements.windingThermal.passed ? "✓" : "✕" }}
          {{ verification.requirements.windingThermal.valueC.toFixed(1) }} °C
        </span>
        <span v-if="verification.cbfShieldActive" class="sb-pai-req-pill pass">
          ✓ QP Filter: {{ verification.cbfInterventions }}
        </span>
        <span
          v-if="!verification.isCertifiedSafe && faultEnabled && !cbfShieldEnabled"
          class="sb-pai-hud-hint"
        >
          → Enable CBF Shield
        </span>
      </template>
      <template v-else-if="trainedBundle">
        <span class="sb-pai-req-pill pass">
          ✓ Trained · Goal {{ trainedBundle.trainedGoalDistM.toFixed(3) }}m · Clr
          {{ trainedBundle.trainedMinClearanceM.toFixed(3) }}m
        </span>
        <span class="sb-pai-hud-hint">→ Click 3. Verify</span>
      </template>
      <template v-else-if="activeRollout">
        <span class="sb-pai-req-pill" :class="activeRollout.minKeepOutDistanceM >= 0.04 ? 'pass' : 'fail'">
          {{
            activeRollout.minKeepOutDistanceM >= 0.04
              ? "✓ Baseline"
              : activeRollout.minKeepOutDistanceM <= 0.001
                ? "✕ Collision"
                : "⚠ Unsafe Baseline"
          }}
          · Clr {{ activeRollout.minKeepOutDistanceM.toFixed(3) }}m
        </span>
        <span v-if="stage === 'untrained'" class="sb-pai-hud-hint">→ Click 2. Train</span>
      </template>
      <span v-if="pokeArrow && activeRollout" class="sb-pai-req-pill warn">
        ⚠ Push 25N · Clr {{ activeRollout.minKeepOutDistanceM.toFixed(3) }}m
      </span>
    </div>
    <div class="sb-pai-hud-narrative">{{ stageNarrative }}</div>
  </div>

  <div
    class="sb-pai-canvas-legend"
    :style="{ '--pai-hud-left': hudLeftOffset, bottom: legendBottomOffset }"
    aria-label="3D overlay legend"
  >
    <span class="sb-pai-legend-item"><i class="sb-pai-swatch crown" />CROWN</span>
    <span class="sb-pai-legend-item"><i class="sb-pai-swatch keepout" />Keep-Out</span>
    <span class="sb-pai-legend-item"><i class="sb-pai-swatch fault" />Ghost</span>
    <span class="sb-pai-legend-item"><i class="sb-pai-swatch cbf" />CBF</span>
    <span class="sb-pai-legend-item sb-pai-legend-tip">Drag red box in 3D</span>
  </div>
</template>

<style scoped>
.sb-pai-canvas-hud {
  position: absolute;
  top: 12px;
  left: var(--pai-hud-left, 12px);
  max-width: calc(100% - var(--pai-hud-left, 12px) - 12px);
  z-index: 12;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: 8px;
  background: var(--vp-c-bg-elv, rgba(255, 255, 255, 0.92));
  border: 1px solid var(--vp-c-divider);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
  backdrop-filter: blur(8px);
}
:global(.dark) .sb-pai-canvas-hud {
  background: var(--vp-c-bg-elv, rgba(15, 23, 42, 0.84));
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.36);
}
.sb-pai-hud-pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}
.sb-pai-hud-narrative {
  font-size: 12px;
  line-height: 1.3;
  color: var(--vp-c-text-2);
  font-weight: 500;
}
.sb-pai-req-pill {
  padding: 2px 7px;
  border-radius: 5px;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 600;
  pointer-events: auto;
}
.sb-pai-req-pill.pass {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
  border: 1px solid rgba(5, 150, 105, 0.3);
}
:global(.dark) .sb-pai-req-pill.pass {
  background: rgba(16, 185, 129, 0.18);
  color: #34d399;
  border-color: rgba(52, 211, 153, 0.35);
}
.sb-pai-req-pill.fail {
  background: rgba(239, 68, 68, 0.12);
  color: #b91c1c;
  border: 1px solid rgba(220, 38, 38, 0.32);
}
:global(.dark) .sb-pai-req-pill.fail {
  background: rgba(239, 68, 68, 0.2);
  color: #fca5a5;
  border-color: rgba(248, 113, 113, 0.35);
}
.sb-pai-req-pill.warn {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
  border: 1px solid rgba(217, 119, 6, 0.32);
}
:global(.dark) .sb-pai-req-pill.warn {
  background: rgba(245, 158, 11, 0.2);
  color: #fcd34d;
  border-color: rgba(251, 191, 36, 0.35);
}
.sb-pai-hud-hint {
  padding: 2px 6px;
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-text-2);
}
.sb-pai-canvas-legend {
  position: absolute;
  left: var(--pai-hud-left, 12px);
  max-width: calc(100% - var(--pai-hud-left, 12px) - 12px);
  z-index: 12;
  pointer-events: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--vp-c-bg-elv, rgba(255, 255, 255, 0.92));
  border: 1px solid var(--vp-c-divider);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.1);
  backdrop-filter: blur(6px);
}
:global(.dark) .sb-pai-canvas-legend {
  background: var(--vp-c-bg-elv, rgba(15, 23, 42, 0.84));
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.32);
}
.sb-pai-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: var(--vp-c-text-1);
}
.sb-pai-legend-tip {
  color: var(--vp-c-text-2);
  border-left: 1px solid var(--vp-c-divider);
  padding-left: 8px;
}
.sb-pai-swatch {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
}
.sb-pai-swatch.crown {
  background: #0284c7;
}
:global(.dark) .sb-pai-swatch.crown {
  background: #38bdf8;
}
.sb-pai-swatch.keepout {
  background: #ef4444;
}
.sb-pai-swatch.fault {
  background: #f59e0b;
}
.sb-pai-swatch.cbf {
  background: #10b981;
}
@media (max-width: 720px) {
  .sb-pai-canvas-hud,
  .sb-pai-canvas-legend {
    left: 8px !important;
    max-width: calc(100% - 16px);
  }
  .sb-pai-legend-tip {
    border-left: none;
    padding-left: 0;
  }
}
</style>
