<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<script setup lang="ts">
import { withBase } from "vitepress";
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import type {
  Arm6DofBackend,
  Arm6DofDemoStage,
  Arm6DofPreset,
  Arm6DofTrainMetric,
} from "../composables/useArm6DofDemo.js";

const props = defineProps<{
  active: boolean;
  stage: Arm6DofDemoStage;
  busy: boolean;
  tourActive: boolean;
  error: string | null;
  warnings: string[];
  backend: Arm6DofBackend;
  backendLabel: string;
  filesDirty: boolean;
  faultEnabled: boolean;
  cbfShieldEnabled: boolean;
  preset: Arm6DofPreset;
  hasTrainedBundle: boolean;
  hasPokeArrow: boolean;
  rewardPolyline: string;
  latestMetric: Arm6DofTrainMetric | null;
}>();

const emit = defineEmits<{
  switchPreset: [preset: Arm6DofPreset];
  runBaseline: [];
  runTrain: [];
  runVerify: [];
  runGuidedTour: [];
  reverify: [];
  cancel: [];
  retry: [];
  toggleCbf: [];
  pokeArm: [];
  toggleFault: [];
  simModelica: [];
  openTrainedMo: [];
  downloadOnnx: [];
}>();

const disturbMenuOpen = ref(false);
const exportMenuOpen = ref(false);
const infoMenuOpen = ref(false);

const disturbMenuRef = ref<HTMLElement | null>(null);
const exportMenuRef = ref<HTMLElement | null>(null);
const infoMenuRef = ref<HTMLElement | null>(null);
const disturbTriggerRef = ref<HTMLButtonElement | null>(null);
const exportTriggerRef = ref<HTMLButtonElement | null>(null);
const infoTriggerRef = ref<HTMLButtonElement | null>(null);

const trainIteration = computed(() => props.latestMetric?.iteration ?? 0);
const trainTotalIterations = computed(() => props.latestMetric?.totalIterations ?? 40);
const trainProgressPct = computed(() => {
  const total = Math.max(1, trainTotalIterations.value);
  return Math.max(0, Math.min(100, Math.round((trainIteration.value / total) * 100)));
});

function closeMenus(restoreFocus = false): boolean {
  let closed = false;
  if (disturbMenuOpen.value) {
    disturbMenuOpen.value = false;
    closed = true;
    if (restoreFocus) void nextTick(() => disturbTriggerRef.value?.focus());
  }
  if (exportMenuOpen.value) {
    exportMenuOpen.value = false;
    closed = true;
    if (restoreFocus) void nextTick(() => exportTriggerRef.value?.focus());
  }
  if (infoMenuOpen.value) {
    infoMenuOpen.value = false;
    closed = true;
    if (restoreFocus) void nextTick(() => infoTriggerRef.value?.focus());
  }
  return closed;
}

function toggleDisturbMenu(): void {
  const next = !disturbMenuOpen.value;
  exportMenuOpen.value = false;
  infoMenuOpen.value = false;
  disturbMenuOpen.value = next;
  if (next) {
    void nextTick(() => {
      const firstItem = disturbMenuRef.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      firstItem?.focus();
    });
  }
}

function toggleExportMenu(): void {
  const next = !exportMenuOpen.value;
  disturbMenuOpen.value = false;
  infoMenuOpen.value = false;
  exportMenuOpen.value = next;
  if (next) {
    void nextTick(() => {
      const firstItem = exportMenuRef.value?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      firstItem?.focus();
    });
  }
}

function toggleInfoMenu(): void {
  const next = !infoMenuOpen.value;
  disturbMenuOpen.value = false;
  exportMenuOpen.value = false;
  infoMenuOpen.value = next;
}

function onMenuKeydown(ev: KeyboardEvent, container: HTMLElement | null, trigger: HTMLButtonElement | null): void {
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    closeMenus(true);
    trigger?.focus();
    return;
  }
  if (ev.key !== "ArrowDown" && ev.key !== "ArrowUp" && ev.key !== "Home" && ev.key !== "End") {
    return;
  }
  const items = Array.from(
    container?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
  );
  if (items.length === 0) return;
  ev.preventDefault();
  const activeIdx = items.findIndex((el) => el === document.activeElement);
  let nextIdx = 0;
  if (ev.key === "ArrowDown") {
    nextIdx = activeIdx >= 0 ? (activeIdx + 1) % items.length : 0;
  } else if (ev.key === "ArrowUp") {
    nextIdx = activeIdx >= 0 ? (activeIdx - 1 + items.length) % items.length : items.length - 1;
  } else if (ev.key === "Home") {
    nextIdx = 0;
  } else if (ev.key === "End") {
    nextIdx = items.length - 1;
  }
  items[nextIdx]?.focus();
}

function onInfoKeydown(ev: KeyboardEvent): void {
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    infoMenuOpen.value = false;
    void nextTick(() => infoTriggerRef.value?.focus());
  }
}

function onDocumentPointerDown(ev: MouseEvent): void {
  const target = ev.target as Node | null;
  if (disturbMenuOpen.value && disturbMenuRef.value && target && !disturbMenuRef.value.contains(target)) {
    disturbMenuOpen.value = false;
  }
  if (exportMenuOpen.value && exportMenuRef.value && target && !exportMenuRef.value.contains(target)) {
    exportMenuOpen.value = false;
  }
  if (infoMenuOpen.value && infoMenuRef.value && target && !infoMenuRef.value.contains(target)) {
    infoMenuOpen.value = false;
  }
}

onMounted(() => {
  if (typeof document !== "undefined") {
    document.addEventListener("mousedown", onDocumentPointerDown);
  }
});

onBeforeUnmount(() => {
  if (typeof document !== "undefined") {
    document.removeEventListener("mousedown", onDocumentPointerDown);
  }
});

defineExpose({ closeMenus });
</script>

<template>
  <div
    class="sb-pai-bar"
    data-testid="sandbox-physical-ai-bar"
    :data-backend="backend"
  >
    <div class="sb-pai-row">
      <!-- Left: Scenario selector -->
      <div class="sb-pai-left">
        <select
          :value="preset"
          class="sb-pai-select"
          data-testid="pai-preset-select"
          :disabled="busy"
          aria-label="Robot scenario preset"
          @change="emit('switchPreset', ($event.target as HTMLSelectElement).value as Arm6DofPreset)"
        >
          <option value="reach_avoid">Reach &amp; Avoid</option>
          <option value="pick_place">Pick &amp; Place</option>
        </select>

        <span class="sb-pai-backend-chip" :title="`Physics backend: ${backendLabel}`">
          {{ backendLabel }}
        </span>
      </div>

      <!-- Center: 3-step segmented workflow + Guided Run All + Cancel -->
      <div class="sb-pai-center">
        <div class="sb-pai-stepper" role="group" aria-label="Physical AI Verification Workflow">
          <button
            type="button"
            class="sb-pai-step-btn"
            :class="{ active: stage === 'untrained' }"
            :disabled="busy"
            data-testid="pai-stage-untrained"
            @click="emit('runBaseline')"
          >
            1. Baseline
          </button>
          <button
            type="button"
            class="sb-pai-step-btn is-train"
            :class="{ active: stage === 'training' || stage === 'trained' }"
            :disabled="busy"
            data-testid="pai-stage-train"
            @click="emit('runTrain')"
          >
            <span>
              {{ stage === 'training' ? `Train (${trainIteration}/${trainTotalIterations})` : '2. Train' }}
            </span>
            <svg
              v-if="rewardPolyline"
              width="54"
              height="16"
              viewBox="0 0 120 28"
              class="sb-pai-sparkline"
              aria-label="ARS reward curve"
            >
              <polyline fill="none" stroke="#10b981" stroke-width="2.4" :points="rewardPolyline" />
            </svg>
          </button>
          <button
            type="button"
            class="sb-pai-step-btn"
            :class="{ active: stage === 'verified' }"
            :disabled="!hasTrainedBundle || busy"
            data-testid="pai-stage-verify"
            @click="emit('runVerify')"
          >
            3. Verify
          </button>
        </div>

        <button
          type="button"
          class="sb-pai-tour-btn"
          :class="{ active: tourActive }"
          :disabled="busy"
          title="Run Baseline → Train → Verify sequentially"
          @click="emit('runGuidedTour')"
        >
          {{ tourActive ? "Running Tour…" : "Run All" }}
        </button>

        <button
          v-if="busy"
          type="button"
          class="sb-pai-cancel-btn"
          aria-label="Cancel active training or verification task"
          @click="emit('cancel')"
        >
          Cancel
        </button>
      </div>

      <!-- Right: Perturbations, Safety Shield, Export & Info -->
      <div class="sb-pai-right">
        <button
          type="button"
          class="sb-pai-toggle-btn sb-pai-shield-btn"
          :class="{ active: cbfShieldEnabled }"
          :aria-pressed="cbfShieldEnabled"
          :disabled="!hasTrainedBundle || busy"
          data-testid="pai-cbf-toggle"
          title="Real-time Control Barrier Function filter that overrides unsafe joint torques"
          @click="emit('toggleCbf')"
        >
          <span class="sb-pai-shield-dot" />
          CBF Shield
        </button>

        <div
          ref="disturbMenuRef"
          class="sb-pai-menu-wrap"
          @keydown="onMenuKeydown($event, disturbMenuRef, disturbTriggerRef)"
        >
          <button
            ref="disturbTriggerRef"
            type="button"
            class="sb-pai-menu-btn"
            :class="{ active: disturbMenuOpen || faultEnabled || hasPokeArrow }"
            :disabled="!active || busy"
            data-testid="pai-disturb-menu-btn"
            aria-haspopup="menu"
            :aria-expanded="disturbMenuOpen"
            @click="toggleDisturbMenu"
          >
            <span v-if="faultEnabled || hasPokeArrow" class="sb-pai-warn-dot" />
            Disturb ▾
          </button>
          <div v-if="disturbMenuOpen" class="sb-pai-popover" role="menu" aria-label="Disturbance and fault injection">
            <button
              type="button"
              role="menuitem"
              class="sb-pai-popover-item"
              :disabled="!active || busy"
              data-testid="pai-poke-btn"
              @click="disturbMenuOpen = false; emit('pokeArm')"
            >
              <span class="sb-pai-item-title">Push Arm (25 N)</span>
              <span class="sb-pai-item-sub">Apply a 25 N lateral forearm impulse &amp; inspect fault ghost</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="sb-pai-popover-item"
              :class="{ 'is-checked': faultEnabled }"
              :aria-checked="faultEnabled"
              :disabled="!hasTrainedBundle || busy"
              data-testid="pai-fault-toggle"
              @click="disturbMenuOpen = false; emit('toggleFault')"
            >
              <span class="sb-pai-item-title">
                +50% Payload Fault
                <span v-if="faultEnabled" class="sb-pai-item-badge">ON</span>
              </span>
              <span class="sb-pai-item-sub">Increase end-effector mass by 50% with 40 ms lag</span>
            </button>
          </div>
        </div>

        <div
          ref="exportMenuRef"
          class="sb-pai-menu-wrap"
          @keydown="onMenuKeydown($event, exportMenuRef, exportTriggerRef)"
        >
          <button
            ref="exportTriggerRef"
            type="button"
            class="sb-pai-menu-btn"
            :class="{ active: exportMenuOpen }"
            :disabled="!active"
            data-testid="pai-export-menu-btn"
            aria-haspopup="menu"
            :aria-expanded="exportMenuOpen"
            @click="toggleExportMenu"
          >
            Export &amp; Co-Sim ▾
          </button>
          <div v-if="exportMenuOpen" class="sb-pai-popover" role="menu" aria-label="Export and co-simulation">
            <button
              type="button"
              role="menuitem"
              class="sb-pai-popover-item"
              :disabled="!active"
              data-testid="pai-sim-modelica"
              @click="exportMenuOpen = false; emit('simModelica')"
            >
              <span class="sb-pai-item-title">Simulate Motor &amp; Thermal Plant (.mo)</span>
              <span class="sb-pai-item-sub">Open &amp; simulate coupled PMSM actuator DAE in Modelica</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="sb-pai-popover-item"
              :disabled="!hasTrainedBundle"
              data-testid="pai-open-mo-btn"
              @click="exportMenuOpen = false; emit('openTrainedMo')"
            >
              <span class="sb-pai-item-title">Open TrainedPolicy.mo</span>
              <span class="sb-pai-item-sub">Inspect generated closed-loop Modelica neural controller</span>
            </button>
            <button
              type="button"
              role="menuitem"
              class="sb-pai-popover-item"
              :disabled="!hasTrainedBundle"
              data-testid="pai-export-onnx-btn"
              @click="exportMenuOpen = false; emit('downloadOnnx')"
            >
              <span class="sb-pai-item-title">Download Policy (.onnx)</span>
              <span class="sb-pai-item-sub">Export quantized neural policy weights</span>
            </button>
          </div>
        </div>

        <div ref="infoMenuRef" class="sb-pai-menu-wrap" @keydown="onInfoKeydown">
          <button
            ref="infoTriggerRef"
            type="button"
            class="sb-pai-menu-btn sb-pai-info-btn"
            :class="{ active: infoMenuOpen }"
            aria-haspopup="dialog"
            :aria-expanded="infoMenuOpen"
            @click="toggleInfoMenu"
          >
            How is this checked?
          </button>
          <div
            v-if="infoMenuOpen"
            class="sb-pai-popover sb-pai-info-popover"
            role="dialog"
            aria-label="How Physical AI verification works"
          >
            <p class="sb-pai-info-title">Closed-Loop Multi-Theory Verification</p>
            <p class="sb-pai-info-copy">
              Runs MuJoCo-WASM rigid-body rollouts across 3 stress scenarios, checks Signal Temporal Logic (STL)
              keep-out clearances, bounds neural policy outputs with CROWN/LiRPA linearized reach tubes, and couples
              PMSM motor torque &amp; winding temperature via Modelica DAEs.
            </p>
            <a
              :href="withBase('/architecture/theory-coordinator')"
              class="sb-pai-info-link"
              @click="infoMenuOpen = false"
            >
              Read Theory Coordinator Architecture →
            </a>
          </div>
        </div>

        <button
          v-if="filesDirty"
          type="button"
          class="sb-pai-dirty-btn"
          :disabled="busy"
          data-testid="pai-dirty-badge"
          title="Workspace files changed — click to re-run the active stage"
          @click="emit('reverify')"
        >
          Re-verify
        </button>

        <span
          v-if="warnings.length > 0"
          class="sb-pai-warn-pill"
          :title="warnings.join(' • ')"
        >
          ⚠ {{ warnings.length }} warning{{ warnings.length === 1 ? "" : "s" }}: {{ warnings[0] }}
        </span>

        <span v-if="backend === 'analytic'" class="sb-pai-fallback-chip" title="WASM unavailable; using analytic fallback">
          Analytic
        </span>
      </div>
    </div>

    <div
      v-if="stage === 'training'"
      class="sb-pai-train-progress"
      role="progressbar"
      aria-label="Policy training progress"
      :aria-valuenow="trainIteration"
      aria-valuemin="0"
      :aria-valuemax="trainTotalIterations"
    >
      <div class="sb-pai-train-progress-fill" :style="{ width: `${trainProgressPct}%` }" />
    </div>

    <div v-if="error" class="sb-pai-error-banner" role="status" aria-live="polite">
      <span class="sb-pai-error-msg">{{ error }}</span>
      <button type="button" class="sb-pai-retry-btn" :disabled="busy" @click="emit('retry')">
        Retry
      </button>
    </div>
  </div>
</template>

<style scoped>
.sb-pai-bar {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-alt);
}
.sb-pai-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.sb-pai-left,
.sb-pai-center,
.sb-pai-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.sb-pai-stepper {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  gap: 2px;
}
.sb-pai-step-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--vp-c-text-2);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: background-color 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}
.sb-pai-step-btn:hover:not(:disabled) {
  color: var(--vp-c-text-1);
  background: rgba(148, 163, 184, 0.12);
}
.sb-pai-step-btn.active {
  border-color: rgba(8, 145, 178, 0.45);
  background: rgba(8, 145, 178, 0.14);
  color: #0e7490;
}
:global(.dark) .sb-pai-step-btn.active {
  color: #22d3ee;
}
.sb-pai-step-btn.is-train.active {
  border-color: rgba(16, 185, 129, 0.45);
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}
:global(.dark) .sb-pai-step-btn.is-train.active {
  color: #34d399;
}
.sb-pai-toggle-btn,
.sb-pai-menu-btn,
.sb-pai-select,
.sb-pai-tour-btn,
.sb-pai-cancel-btn,
.sb-pai-dirty-btn,
.sb-pai-retry-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg);
  color: var(--vp-c-text-1);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.sb-pai-tour-btn.active {
  border-color: rgba(8, 145, 178, 0.5);
  background: rgba(8, 145, 178, 0.14);
}
.sb-pai-cancel-btn {
  border-color: rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.1);
  color: #b91c1c;
}
:global(.dark) .sb-pai-cancel-btn {
  color: #fca5a5;
}
.sb-pai-dirty-btn {
  border-color: rgba(239, 68, 68, 0.45);
  background: rgba(239, 68, 68, 0.14);
  color: #b91c1c;
}
:global(.dark) .sb-pai-dirty-btn {
  color: #fca5a5;
}
.sb-pai-step-btn:disabled,
.sb-pai-toggle-btn:disabled,
.sb-pai-menu-btn:disabled,
.sb-pai-popover-item:disabled,
.sb-pai-tour-btn:disabled,
.sb-pai-dirty-btn:disabled,
.sb-pai-retry-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.sb-pai-menu-btn.active {
  border-color: rgba(148, 163, 184, 0.55);
  background: rgba(148, 163, 184, 0.14);
}
.sb-pai-shield-btn.active {
  border-color: rgba(16, 185, 129, 0.55);
  background: rgba(16, 185, 129, 0.15);
  color: #047857;
}
:global(.dark) .sb-pai-shield-btn.active {
  color: #34d399;
}
.sb-pai-shield-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.5);
}
.sb-pai-shield-btn.active .sb-pai-shield-dot {
  background: #10b981;
  box-shadow: 0 0 6px rgba(16, 185, 129, 0.7);
}
.sb-pai-warn-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #f59e0b;
}
.sb-pai-menu-wrap {
  position: relative;
}
.sb-pai-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 40;
  min-width: 260px;
  padding: 5px;
  border-radius: 8px;
  border: 1px solid var(--vp-c-divider);
  background: var(--vp-c-bg-elv, #ffffff);
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.24);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.sb-pai-info-popover {
  min-width: 290px;
  max-width: 340px;
  padding: 10px 12px;
  gap: 6px;
}
.sb-pai-info-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 700;
  color: var(--vp-c-text-1);
}
.sb-pai-info-copy {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--vp-c-text-2);
}
.sb-pai-info-link {
  font-size: 12px;
  font-weight: 600;
  color: var(--vp-c-brand-1);
  text-decoration: none;
}
.sb-pai-info-link:hover {
  text-decoration: underline;
}
.sb-pai-popover-item {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  text-align: left;
  cursor: pointer;
}
.sb-pai-popover-item:hover:not(:disabled),
.sb-pai-popover-item:focus-visible {
  background: rgba(148, 163, 184, 0.14);
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: -2px;
}
.sb-pai-popover-item.is-checked {
  background: rgba(245, 158, 11, 0.12);
}
.sb-pai-item-title {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--vp-c-text-1);
}
.sb-pai-item-sub {
  font-size: 12px;
  line-height: 1.35;
  color: var(--vp-c-text-2);
}
.sb-pai-item-badge {
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 12px;
  font-weight: 700;
  background: rgba(245, 158, 11, 0.2);
  color: #b45309;
}
:global(.dark) .sb-pai-item-badge {
  color: #fbbf24;
}
.sb-pai-backend-chip,
.sb-pai-fallback-chip,
.sb-pai-warn-pill {
  padding: 3px 8px;
  border-radius: 5px;
  font-family: var(--vp-font-family-mono);
  font-size: 12px;
  font-weight: 600;
}
.sb-pai-backend-chip {
  background: var(--vp-c-bg);
  border: 1px solid var(--vp-c-divider);
  color: var(--vp-c-text-2);
}
.sb-pai-fallback-chip,
.sb-pai-warn-pill {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
  max-width: 280px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
:global(.dark) .sb-pai-fallback-chip,
:global(.dark) .sb-pai-warn-pill {
  color: #fcd34d;
}
.sb-pai-sparkline {
  background: rgba(15, 23, 42, 0.35);
  border: 1px solid rgba(16, 185, 129, 0.25);
  border-radius: 4px;
}
.sb-pai-train-progress {
  width: 100%;
  height: 3px;
  border-radius: 999px;
  background: var(--vp-c-divider);
  overflow: hidden;
}
.sb-pai-train-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #0891b2, #10b981);
  transition: width 0.15s ease;
}
.sb-pai-error-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.1);
  font-size: 12px;
  color: #b91c1c;
}
:global(.dark) .sb-pai-error-banner {
  color: #fca5a5;
}
.sb-pai-error-msg {
  flex: 1;
  min-width: 0;
}
.sb-pai-retry-btn {
  border-color: rgba(239, 68, 68, 0.5);
  color: inherit;
}
@media (max-width: 720px) {
  .sb-pai-bar {
    padding: 8px;
  }
  .sb-pai-row {
    flex-direction: column;
    align-items: stretch;
  }
  .sb-pai-left,
  .sb-pai-center,
  .sb-pai-right {
    width: 100%;
  }
  .sb-pai-popover {
    left: 0;
    right: auto;
    max-width: calc(100vw - 32px);
  }
}
</style>
