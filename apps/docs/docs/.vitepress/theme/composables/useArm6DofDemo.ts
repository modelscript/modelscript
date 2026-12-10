// SPDX-License-Identifier: AGPL-3.0-or-later

import { computed, nextTick, onBeforeUnmount, ref, shallowRef, type Ref } from "vue";
import type * as DocsEditorMountModule from "../util/docs-editor-mount.js";
import { loadDocsEditorModule } from "../util/load-docs-editor.js";

export type Arm6DofDemoStage = "untrained" | "training" | "trained" | "verified";
export type Arm6DofPreset = "reach_avoid" | "pick_place";
export type Arm6DofBackend = "wasm" | "analytic" | "—";

export interface Arm6DofSandboxTab {
  id: string;
  uri: string;
  langSlug: string;
  fileName: string;
  code: string;
  originalCode: string;
  expectedFaultedCode: string;
  activeFaultIds: string[];
  isUserAdded?: boolean;
}

export interface Arm6DofTrainMetric {
  iteration: number;
  totalIterations: number;
  meanReward: number;
  bestReward: number;
  minClearanceM: number;
  finalGoalDistM: number;
  backend: "wasm" | "analytic";
}

export interface Arm6DofClearanceSample {
  timeSec?: number;
  distanceM?: number;
  isViolation: boolean;
}

export interface Arm6DofBodyPose {
  name: string;
  pos: [number, number, number];
  quat: [number, number, number, number];
}

export interface Arm6DofRolloutData {
  t: number[];
  y: number[][];
  states: string[];
  jointNames?: string[];
  backendUsed: "wasm" | "analytic";
  minKeepOutDistanceM: number;
  clearanceHistory?: Arm6DofClearanceSample[];
  bodyPoses?: Arm6DofBodyPose[][];
}

type VerifyReluLayersParam = Parameters<typeof DocsEditorMountModule.runArm6DofMujocoVerify>[0]["reluLayers"];
type OnnxExportParam = Parameters<typeof DocsEditorMountModule.encodeArm6DofBinaryOnnx>[0];
type SpaceAnchorParam = Parameters<typeof DocsEditorMountModule.buildArm6DofRolloutOverlay>[1];

export interface Arm6DofTrainedBundleData {
  reluLayers: VerifyReluLayersParam;
  onnx?: OnnxExportParam;
  modelicaCode?: string;
  coupledModelicaCode?: string;
  history: Arm6DofTrainMetric[];
  backendUsed: "wasm" | "analytic";
  initialRollout: Arm6DofRolloutData;
  trainedRollout: Arm6DofRolloutData;
  initialGoalDistM: number;
  trainedGoalDistM: number;
  initialMinClearanceM: number;
  trainedMinClearanceM: number;
}

export interface Arm6DofVerificationCorner {
  id: string;
  label?: string;
  isSafe?: boolean;
  minClearanceM?: number;
  rollout?: Arm6DofRolloutData;
}

export interface Arm6DofVerificationData {
  isCertifiedSafe: boolean;
  crownCertifiedSafe: boolean;
  crownSummary?: string;
  crownWorstClearanceM?: number;
  crownLinearizationRemainderM: number;
  crownMaxTubeRadiusM?: number;
  stlRobustness: number;
  stlSatisfied?: boolean;
  cbfShieldActive: boolean;
  cbfInterventions: number;
  faultInjected?: boolean;
  nominalRollout: Arm6DofRolloutData;
  corners: Arm6DofVerificationCorner[];
  overlay: unknown;
  requirements: {
    keepOutClearance: { passed: boolean; valueM: number; thresholdM: number };
    jointTorque: { passed: boolean; valueNm: number; thresholdNm: number };
    windingThermal: { passed: boolean; valueC: number; thresholdC: number };
  };
  linearizationBackend: "wasm" | "analytic";
}

export interface Arm6DofOverridesData {
  mjcfXml: string;
  goalPos: [number, number, number];
  keepOutMin: [number, number, number];
  keepOutMax: [number, number, number];
  keepOutCenter: [number, number, number];
  spaceAnchor: SpaceAnchorParam;
  thresholds: {
    minClearanceM: number;
    maxTorqueNm: number;
    maxWindingTempC: number;
  };
  warnings?: string[];
}

export interface Arm6DofAnimControllerLike {
  mode: string;
  currentTime: number;
  loadTimeseries(t: number[], y: number[][], states: string[]): void;
  setLoop?(loop: boolean): void;
  play?(): void;
  pause?(): void;
  onStateChange?(cb: (st: { mode: string; currentTime: number }) => void): () => void;
}

export interface UseArm6DofDemoDeps {
  inBrowser: boolean;
  withBase: (path: string) => string;
  tabs: Ref<Arm6DofSandboxTab[]>;
  activeTabId: Ref<string>;
  selectedLangSlug: Ref<string>;
  sidecarFiles: Ref<Record<string, string>>;
  eagerEditor: Ref<boolean>;
  hasSimulatedCurrentModel: Ref<boolean>;
  simulateTriggerCount: Ref<number>;
  isSandboxUnmounted: () => boolean;
  setSuppressNextTabVerify: (value: boolean) => void;
  setActiveView: (view: "3d" | "code" | "simulation") => void;
  resetWorkspaceUiForDemo: () => void;
  resetVerificationTelemetry: () => void;
  scheduleAutoVerify: (delayMs?: number, mode?: "fast" | "full", source?: "auto" | "cold") => void;
}

const DEFAULT_JOINT_NAMES = [
  "j1_base_yaw",
  "j2_shoulder_pitch",
  "j3_elbow_pitch",
  "j4_wrist_roll",
  "j5_wrist_pitch",
  "j6_wrist_yaw",
] as const;

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") || (err instanceof Error && err.name === "AbortError")
  );
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function findArm6DofFrameForTime(times: readonly number[] | undefined, targetSec: number): number {
  if (!times || times.length === 0) return 0;
  let lo = 0;
  let hi = times.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((times[mid] ?? 0) < targetSec) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs((times[lo - 1] ?? 0) - targetSec) <= Math.abs((times[lo] ?? 0) - targetSec)) {
    return lo - 1;
  }
  return lo;
}

export function useArm6DofDemo(deps: UseArm6DofDemoDeps) {
  const activeArm6DofDemo = ref(false);
  const arm6DofStage = ref<Arm6DofDemoStage>("untrained");
  const arm6DofBusy = ref(false);
  const arm6DofTourActive = ref(false);
  const arm6DofError = ref<string | null>(null);
  const arm6DofWarnings = ref<string[]>([]);
  const arm6DofBackend = ref<Arm6DofBackend>("—");
  const arm6DofWasmStatus = ref<string | null>(null);
  const arm6DofFilesDirty = ref(false);
  const arm6DofFaultEnabled = ref(false);
  const arm6DofCbfShieldEnabled = ref(false);
  const arm6DofPlaying = ref(false);
  const arm6DofFrameIndex = ref(0);
  const arm6DofTrainHistory = ref<Arm6DofTrainMetric[]>([]);

  const arm6DofTrainedBundle = shallowRef<Arm6DofTrainedBundleData | null>(null);
  const arm6DofVerification = shallowRef<Arm6DofVerificationData | null>(null);
  const arm6DofCadComponents = shallowRef<unknown[] | undefined>(undefined);
  const arm6DofOverlay = shallowRef<unknown | null>(null);
  const arm6DofGhosts = shallowRef<unknown[] | undefined>(undefined);
  const arm6DofActiveRollout = shallowRef<Arm6DofRolloutData | null>(null);
  const arm6DofGhostRollout = shallowRef<Arm6DofRolloutData | null>(null);
  const arm6DofParsedOverrides = shallowRef<Arm6DofOverridesData | null>(null);
  const arm6DofPreset = ref<Arm6DofPreset>("reach_avoid");
  const arm6DofPokeArrow = shallowRef<{ bodyName: string; force: [number, number, number] } | null>(null);
  const arm6DofAnimController = shallowRef<Arm6DofAnimControllerLike | null>(null);

  let arm6DofPlaybackRaf: number | null = null;
  let arm6DofLastFrameMs = 0;
  let arm6DofControllerUnsub: (() => void) | null = null;
  let requestGen = 0;
  let activeAbortController: AbortController | null = null;
  let lastFailedAction: (() => Promise<void>) | null = null;

  function beginRequest(): { gen: number; signal: AbortSignal } {
    activeAbortController?.abort();
    activeAbortController = new AbortController();
    requestGen += 1;
    return { gen: requestGen, signal: activeAbortController.signal };
  }

  function isStaleRequest(gen: number): boolean {
    return gen !== requestGen || deps.isSandboxUnmounted();
  }

  function stopArm6DofPlaybackRaf(): void {
    if (arm6DofPlaybackRaf !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(arm6DofPlaybackRaf);
    }
    arm6DofPlaybackRaf = null;
  }

  function startArm6DofPlaybackRaf(): void {
    if (arm6DofPlaybackRaf !== null || typeof requestAnimationFrame !== "function") return;
    arm6DofLastFrameMs = 0;
    const tick = (now: number) => {
      const ctrl = arm6DofAnimController.value;
      if (!ctrl || ctrl.mode !== "playing" || deps.isSandboxUnmounted() || !activeArm6DofDemo.value) {
        arm6DofPlaybackRaf = null;
        return;
      }
      if (now - arm6DofLastFrameMs >= 33) {
        arm6DofLastFrameMs = now;
        const rollout = arm6DofActiveRollout.value;
        if (rollout && Array.isArray(rollout.t) && rollout.t.length > 0) {
          const nextIdx = findArm6DofFrameForTime(rollout.t, ctrl.currentTime);
          if (nextIdx !== arm6DofFrameIndex.value) {
            arm6DofFrameIndex.value = nextIdx;
            void renderArm6DofPoseAtFrame(nextIdx);
          }
        }
      }
      arm6DofPlaybackRaf = requestAnimationFrame(tick);
    };
    arm6DofPlaybackRaf = requestAnimationFrame(tick);
  }

  function stopArm6DofPlayback(): void {
    arm6DofPlaying.value = false;
    stopArm6DofPlaybackRaf();
    arm6DofAnimController.value?.pause?.();
  }

  function attachArm6DofController(ctrl: Arm6DofAnimControllerLike | null): void {
    if (!ctrl || arm6DofAnimController.value === ctrl) return;
    arm6DofControllerUnsub?.();
    arm6DofAnimController.value = ctrl;
    arm6DofControllerUnsub =
      ctrl.onStateChange?.((st: { mode: string; currentTime: number }) => {
        const isPlaying = st.mode === "playing";
        arm6DofPlaying.value = isPlaying;
        const rollout = arm6DofActiveRollout.value;
        if (rollout && Array.isArray(rollout.t) && rollout.t.length > 0) {
          const idx = findArm6DofFrameForTime(rollout.t, st.currentTime);
          if (idx !== arm6DofFrameIndex.value) {
            arm6DofFrameIndex.value = idx;
            void renderArm6DofPoseAtFrame(idx);
          }
        }
        if (isPlaying) startArm6DofPlaybackRaf();
        else stopArm6DofPlaybackRaf();
      }) ?? null;
  }

  function resetArm6DofDemoState(): void {
    requestGen += 1;
    activeAbortController?.abort();
    activeAbortController = null;
    lastFailedAction = null;
    stopArm6DofPlayback();
    activeArm6DofDemo.value = false;
    arm6DofStage.value = "untrained";
    arm6DofBusy.value = false;
    arm6DofTourActive.value = false;
    arm6DofError.value = null;
    arm6DofWarnings.value = [];
    arm6DofBackend.value = "—";
    arm6DofWasmStatus.value = null;
    arm6DofFilesDirty.value = false;
    arm6DofFaultEnabled.value = false;
    arm6DofCbfShieldEnabled.value = false;
    arm6DofFrameIndex.value = 0;
    arm6DofTrainHistory.value = [];
    arm6DofTrainedBundle.value = null;
    arm6DofVerification.value = null;
    arm6DofCadComponents.value = undefined;
    arm6DofOverlay.value = null;
    arm6DofGhosts.value = undefined;
    arm6DofActiveRollout.value = null;
    arm6DofGhostRollout.value = null;
    arm6DofParsedOverrides.value = null;
    arm6DofPreset.value = "reach_avoid";
    arm6DofPokeArrow.value = null;
  }

  function handleArm6DofWasmStatus(status: "downloading" | "initializing" | "ready" | "fallback"): void {
    if (status === "downloading") arm6DofWasmStatus.value = "Downloading WASM…";
    else if (status === "initializing") arm6DofWasmStatus.value = "Initializing WASM…";
    else if (status === "ready") arm6DofWasmStatus.value = null;
    else arm6DofWasmStatus.value = "Analytic";
  }

  const arm6DofBackendLabel = computed(() => {
    if (arm6DofWasmStatus.value) return arm6DofWasmStatus.value;
    if (arm6DofBackend.value === "wasm") return "MuJoCo-WASM";
    if (arm6DofBackend.value === "analytic") return "Analytic";
    return "Booting";
  });

  async function readArm6DofOverrides(): Promise<Arm6DofOverridesData> {
    const mod = await loadDocsEditorModule();
    const mjcfXml = deps.tabs.value.find((t) => t.fileName === "arm6dof.xml")?.code;
    const actuatorModelica = deps.tabs.value.find((t) => t.fileName === "actuator_plant.mo")?.code;
    const safetySysml = deps.tabs.value.find((t) => t.fileName === "safety.sysml")?.code;
    const parsed = (await mod.parseArm6DofFileOverrides({
      mjcfXml,
      actuatorModelica,
      safetySysml,
    })) as unknown as Arm6DofOverridesData;
    arm6DofParsedOverrides.value = parsed;
    arm6DofWarnings.value = Array.isArray(parsed.warnings) ? parsed.warnings : [];
    return parsed;
  }

  function extractRolloutJointFrame(rollout: Arm6DofRolloutData | null, frameIdx: number): number[] {
    if (!rollout || !Array.isArray(rollout.y) || rollout.y.length === 0) {
      return [0, 0, 0, 0, 0, 0];
    }
    const idx = Math.max(0, Math.min(rollout.y.length - 1, frameIdx));
    const row = rollout.y[idx] ?? [];
    const names = rollout.jointNames ?? DEFAULT_JOINT_NAMES;
    return names.map((jName) => {
      const col = rollout.states.indexOf(`${jName}.q`);
      return col >= 0 ? (row[col] ?? 0) : 0;
    });
  }

  function buildActiveArm6DofPolicySpec(ov: Arm6DofOverridesData | null, forceUntrained = false) {
    const trainedLayers = !forceUntrained ? arm6DofTrainedBundle.value?.reluLayers : undefined;
    return {
      mode: trainedLayers && trainedLayers.length > 0 ? ("trained" as const) : ("untrained" as const),
      ...(trainedLayers ? { reluLayers: trainedLayers } : {}),
      enableCbfShield: !forceUntrained && arm6DofCbfShieldEnabled.value,
      goalPos: ov?.goalPos,
      keepOutMin: ov?.keepOutMin,
      keepOutMax: ov?.keepOutMax,
      minClearanceM: ov?.thresholds?.minClearanceM,
    };
  }

  async function renderArm6DofPoseAtFrame(frameIdx: number): Promise<void> {
    const rollout = arm6DofActiveRollout.value;
    const q = extractRolloutJointFrame(rollout, frameIdx);
    const ghostQ = arm6DofGhostRollout.value
      ? extractRolloutJointFrame(arm6DofGhostRollout.value, frameIdx)
      : undefined;
    const mod = await loadDocsEditorModule();
    if (deps.isSandboxUnmounted() || !activeArm6DofDemo.value) return;
    const minClr = rollout?.minKeepOutDistanceM ?? 1;
    const ver = arm6DofVerification.value;
    const ov = arm6DofParsedOverrides.value;
    const reqMinClr = ver?.requirements?.keepOutClearance?.thresholdM ?? ov?.thresholds?.minClearanceM ?? 0.04;
    const frameViolation = rollout?.clearanceHistory?.[frameIdx]?.isViolation;
    const violation =
      typeof frameViolation === "boolean"
        ? frameViolation
        : ver
          ? !ver.isCertifiedSafe || !ver.crownCertifiedSafe
          : minClr < reqMinClr;
    const goalReached = Boolean(arm6DofTrainedBundle.value && !violation && frameIdx >= (rollout?.y?.length ?? 1) - 5);
    const frameBodyPoses = rollout?.bodyPoses?.[frameIdx];
    arm6DofCadComponents.value = await mod.buildArm6DofPoseComponents(q, {
      violation,
      goalReached,
      goalPos: ov?.goalPos,
      keepOutMin: ov?.keepOutMin,
      keepOutMax: ov?.keepOutMax,
      preset: arm6DofPreset.value,
      ghostJointAngles: ghostQ,
      pokeArrow: arm6DofPokeArrow.value ?? undefined,
      ...(frameBodyPoses ? { bodyPoses: frameBodyPoses } : {}),
    });
  }

  function startArm6DofPlayback(): void {
    const rollout = arm6DofActiveRollout.value;
    const ctrl = arm6DofAnimController.value;
    if (!rollout || !Array.isArray(rollout.y) || rollout.y.length === 0 || !ctrl) {
      return;
    }
    if (Array.isArray(rollout.t) && rollout.t.length > 0) {
      ctrl.loadTimeseries(rollout.t, rollout.y, rollout.states ?? []);
    }
    ctrl.setLoop?.(true);
    if (prefersReducedMotion()) {
      ctrl.pause?.();
      arm6DofPlaying.value = false;
      stopArm6DofPlaybackRaf();
      return;
    }
    ctrl.play?.();
    arm6DofPlaying.value = true;
    startArm6DofPlaybackRaf();
  }

  const arm6DofRewardPolyline = computed(() => {
    const hist = arm6DofTrainHistory.value;
    if (hist.length < 2) return "";
    const vals = hist.map((h) => h.bestReward);
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = Math.max(1e-3, maxV - minV);
    return vals
      .map((v, i) => {
        const x = (i / (vals.length - 1)) * 120;
        const y = 26 - ((v - minV) / span) * 22;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  });

  const arm6DofLatestMetric = computed(() => {
    const hist = arm6DofTrainHistory.value;
    return hist.length > 0 ? (hist[hist.length - 1] ?? null) : null;
  });

  function getMujocoWasmAssetUrl(): string {
    const assetPath = `${deps.withBase("/wasm/mujoco/mujoco.js")}?v=wasm-v1`;
    if (typeof window !== "undefined") {
      return new URL(assetPath, window.location.origin).href;
    }
    return assetPath;
  }

  function cancelArm6DofTask(): void {
    if (!arm6DofBusy.value && !arm6DofTourActive.value) return;
    requestGen += 1;
    activeAbortController?.abort();
    activeAbortController = null;
    arm6DofBusy.value = false;
    arm6DofTourActive.value = false;
    arm6DofWasmStatus.value = null;
    if (arm6DofStage.value === "training") {
      arm6DofStage.value = arm6DofTrainedBundle.value ? "trained" : "untrained";
    }
    void loadDocsEditorModule()
      .then((mod) => mod.disposeArm6DofWorker())
      .catch(() => {});
  }

  async function retryArm6DofLastAction(): Promise<void> {
    if (arm6DofBusy.value) return;
    const action = lastFailedAction;
    if (action) {
      await action();
    } else if (activeArm6DofDemo.value) {
      await runArm6DofUntrainedStage();
    } else {
      await loadArm6DofPhysicalAiDemo();
    }
  }

  async function loadArm6DofPhysicalAiDemo(): Promise<void> {
    if (!deps.inBrowser) return;
    lastFailedAction = loadArm6DofPhysicalAiDemo;
    const { gen, signal } = beginRequest();
    activeArm6DofDemo.value = true;
    arm6DofError.value = null;
    arm6DofBusy.value = true;
    try {
      const mod = await loadDocsEditorModule();
      if (isStaleRequest(gen)) return;
      if (!arm6DofAnimController.value) {
        const ctrl = (await mod.createArm6DofAnimationController()) as unknown as Arm6DofAnimControllerLike;
        if (isStaleRequest(gen)) return;
        attachArm6DofController(ctrl);
      }
      const assets = await mod.getArm6DofDemoAssets();
      if (isStaleRequest(gen)) return;

      deps.resetVerificationTelemetry();
      // Preserve current requestGen & busy flag while clearing demo state
      stopArm6DofPlayback();
      arm6DofStage.value = "untrained";
      arm6DofTourActive.value = false;
      arm6DofError.value = null;
      arm6DofWarnings.value = [];
      arm6DofBackend.value = "—";
      arm6DofWasmStatus.value = null;
      arm6DofFilesDirty.value = false;
      arm6DofFaultEnabled.value = false;
      arm6DofCbfShieldEnabled.value = false;
      arm6DofFrameIndex.value = 0;
      arm6DofTrainHistory.value = [];
      arm6DofTrainedBundle.value = null;
      arm6DofVerification.value = null;
      arm6DofCadComponents.value = undefined;
      arm6DofOverlay.value = null;
      arm6DofGhosts.value = undefined;
      arm6DofActiveRollout.value = null;
      arm6DofGhostRollout.value = null;
      arm6DofParsedOverrides.value = null;
      arm6DofPreset.value = "reach_avoid";
      arm6DofPokeArrow.value = null;
      activeArm6DofDemo.value = true;

      const tabMjcf: Arm6DofSandboxTab = {
        id: "pai-arm6dof-mjcf",
        uri: "file:///sandbox/arm6dof.xml",
        langSlug: "mjcf",
        fileName: "arm6dof.xml",
        code: assets.mjcfXml,
        originalCode: assets.mjcfXml,
        expectedFaultedCode: assets.mjcfXml,
        activeFaultIds: [],
      };
      const tabMo: Arm6DofSandboxTab = {
        id: "pai-actuator-mo",
        uri: "file:///sandbox/actuator_plant.mo",
        langSlug: "modelica",
        fileName: "actuator_plant.mo",
        code: assets.actuatorModelica,
        originalCode: assets.actuatorModelica,
        expectedFaultedCode: assets.actuatorModelica,
        activeFaultIds: [],
      };
      const tabSysml: Arm6DofSandboxTab = {
        id: "pai-safety-sysml",
        uri: "file:///sandbox/safety.sysml",
        langSlug: "sysml2",
        fileName: "safety.sysml",
        code: assets.safetySysml,
        originalCode: assets.safetySysml,
        expectedFaultedCode: assets.safetySysml,
        activeFaultIds: [],
      };

      deps.setSuppressNextTabVerify(true);
      deps.sidecarFiles.value = {};
      deps.tabs.value = [tabMjcf, tabMo, tabSysml];
      deps.activeTabId.value = tabMjcf.id;
      deps.selectedLangSlug.value = "mjcf";
      deps.resetWorkspaceUiForDemo();
      deps.setActiveView("3d");
      await nextTick();
      if (isStaleRequest(gen)) return;
      deps.eagerEditor.value = true;
      deps.scheduleAutoVerify(160, "fast", "auto");

      const ov = await readArm6DofOverrides();
      if (isStaleRequest(gen)) return;

      arm6DofCadComponents.value = await mod.buildArm6DofPoseComponents([0, 0, 0, 0, 0, 0], {
        goalPos: ov.goalPos,
        keepOutMin: ov.keepOutMin,
        keepOutMax: ov.keepOutMax,
        preset: arm6DofPreset.value,
      });
      if (isStaleRequest(gen)) return;

      const baseline = await mod.runArm6DofSingleRollout({
        mjcfXml: ov.mjcfXml,
        spaceAnchor: ov.spaceAnchor,
        policySpec: buildActiveArm6DofPolicySpec(ov, true),
        mujocoWasmUrl: getMujocoWasmAssetUrl(),
        signal,
        onStatus: handleArm6DofWasmStatus,
      });
      if (isStaleRequest(gen)) return;

      const baselineRollout = baseline.result as unknown as Arm6DofRolloutData;
      arm6DofActiveRollout.value = baselineRollout;
      arm6DofGhostRollout.value = null;
      arm6DofOverlay.value = baseline.overlay;
      arm6DofBackend.value = baselineRollout.backendUsed;
      arm6DofFilesDirty.value = false;
      arm6DofFrameIndex.value = 0;
      await renderArm6DofPoseAtFrame(0);
      if (isStaleRequest(gen)) return;
      startArm6DofPlayback();
      lastFailedAction = null;
    } catch (err: unknown) {
      if (isAbortError(err) || isStaleRequest(gen)) return;
      arm6DofError.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === requestGen) {
        arm6DofBusy.value = false;
      }
    }
  }

  async function runArm6DofUntrainedStage(): Promise<void> {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    lastFailedAction = runArm6DofUntrainedStage;
    const { gen, signal } = beginRequest();
    arm6DofError.value = null;
    arm6DofBusy.value = true;
    arm6DofStage.value = "untrained";
    arm6DofVerification.value = null;
    arm6DofGhosts.value = undefined;
    arm6DofGhostRollout.value = null;
    arm6DofPokeArrow.value = null;
    stopArm6DofPlayback();

    const wasDirty = arm6DofFilesDirty.value;
    arm6DofFilesDirty.value = false;

    try {
      const mod = await loadDocsEditorModule();
      if (isStaleRequest(gen)) return;
      const ov = await readArm6DofOverrides();
      if (isStaleRequest(gen)) return;

      const bundle = arm6DofTrainedBundle.value;
      if (bundle?.initialRollout && !wasDirty) {
        arm6DofActiveRollout.value = bundle.initialRollout;
        arm6DofOverlay.value = await mod.buildArm6DofRolloutOverlay(
          bundle.initialRollout as unknown as Parameters<typeof mod.buildArm6DofRolloutOverlay>[0],
          ov.spaceAnchor,
        );
        if (isStaleRequest(gen)) return;
        arm6DofFrameIndex.value = 0;
        await renderArm6DofPoseAtFrame(0);
        if (isStaleRequest(gen)) return;
        startArm6DofPlayback();
        lastFailedAction = null;
        return;
      }

      const baseline = await mod.runArm6DofSingleRollout({
        mjcfXml: ov.mjcfXml,
        spaceAnchor: ov.spaceAnchor,
        policySpec: buildActiveArm6DofPolicySpec(ov, true),
        mujocoWasmUrl: getMujocoWasmAssetUrl(),
        signal,
        onStatus: handleArm6DofWasmStatus,
      });
      if (isStaleRequest(gen)) return;

      const baselineRollout = baseline.result as unknown as Arm6DofRolloutData;
      arm6DofActiveRollout.value = baselineRollout;
      arm6DofOverlay.value = baseline.overlay;
      arm6DofBackend.value = baselineRollout.backendUsed;
      arm6DofFrameIndex.value = 0;
      await renderArm6DofPoseAtFrame(0);
      if (isStaleRequest(gen)) return;
      startArm6DofPlayback();
      lastFailedAction = null;
    } catch (err: unknown) {
      if (isAbortError(err) || isStaleRequest(gen)) return;
      arm6DofError.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === requestGen) {
        arm6DofBusy.value = false;
      }
    }
  }

  async function runArm6DofTrainStage(): Promise<void> {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    lastFailedAction = runArm6DofTrainStage;
    const { gen, signal } = beginRequest();
    arm6DofError.value = null;
    arm6DofBusy.value = true;
    arm6DofStage.value = "training";
    arm6DofTrainHistory.value = [];
    arm6DofVerification.value = null;
    arm6DofGhosts.value = undefined;
    arm6DofGhostRollout.value = null;
    arm6DofPokeArrow.value = null;
    stopArm6DofPlayback();

    try {
      const mod = await loadDocsEditorModule();
      if (isStaleRequest(gen)) return;
      const ov = await readArm6DofOverrides();
      if (isStaleRequest(gen)) return;

      const bundle = (await mod.runArm6DofMujocoTrain(
        {
          mujocoWasmUrl: getMujocoWasmAssetUrl(),
          seed: 1337,
          iterations: 85,
          mjcfXml: ov.mjcfXml,
          goalPos: ov.goalPos,
          keepOutMin: ov.keepOutMin,
          keepOutMax: ov.keepOutMax,
          thresholds: ov.thresholds,
          signal,
          onStatus: handleArm6DofWasmStatus,
        },
        (metric) => {
          if (isStaleRequest(gen)) return;
          arm6DofBackend.value = metric.backend;
          arm6DofTrainHistory.value = [...arm6DofTrainHistory.value, metric];
        },
      )) as unknown as Arm6DofTrainedBundleData;
      if (isStaleRequest(gen)) return;

      arm6DofTrainedBundle.value = bundle;
      arm6DofBackend.value = bundle.backendUsed;
      arm6DofFilesDirty.value = false;
      arm6DofStage.value = "trained";
      arm6DofActiveRollout.value = bundle.trainedRollout;
      arm6DofOverlay.value = await mod.buildArm6DofRolloutOverlay(
        bundle.trainedRollout as unknown as Parameters<typeof mod.buildArm6DofRolloutOverlay>[0],
        ov.spaceAnchor,
      );
      if (isStaleRequest(gen)) return;
      arm6DofFrameIndex.value = 0;
      deps.setActiveView("3d");
      await renderArm6DofPoseAtFrame(0);
      if (isStaleRequest(gen)) return;
      startArm6DofPlayback();
      lastFailedAction = null;
    } catch (err: unknown) {
      if (isAbortError(err) || isStaleRequest(gen)) return;
      arm6DofError.value = err instanceof Error ? err.message : String(err);
      arm6DofStage.value = "untrained";
    } finally {
      if (gen === requestGen) {
        arm6DofBusy.value = false;
      }
    }
  }

  async function runArm6DofVerifyStage(): Promise<void> {
    const bundle = arm6DofTrainedBundle.value;
    if (!bundle || arm6DofBusy.value) return;
    lastFailedAction = runArm6DofVerifyStage;
    const { gen, signal } = beginRequest();
    arm6DofError.value = null;
    arm6DofBusy.value = true;
    arm6DofPokeArrow.value = null;
    stopArm6DofPlayback();

    try {
      const mod = await loadDocsEditorModule();
      if (isStaleRequest(gen)) return;
      const ov = await readArm6DofOverrides();
      if (isStaleRequest(gen)) return;

      const res = await mod.runArm6DofMujocoVerify({
        reluLayers: bundle.reluLayers,
        enableFault: arm6DofFaultEnabled.value,
        enableCbfShield: arm6DofCbfShieldEnabled.value,
        mjcfXml: ov.mjcfXml,
        goalPos: ov.goalPos,
        keepOutMin: ov.keepOutMin,
        keepOutMax: ov.keepOutMax,
        thresholds: ov.thresholds,
        mujocoWasmUrl: getMujocoWasmAssetUrl(),
        signal,
        onStatus: handleArm6DofWasmStatus,
      });
      if (isStaleRequest(gen)) return;

      const verification = res.verification as unknown as Arm6DofVerificationData;
      arm6DofVerification.value = verification;
      arm6DofOverlay.value = verification.overlay;
      arm6DofGhosts.value = res.ghostSamples;
      arm6DofActiveRollout.value = verification.nominalRollout;
      // Show worst perturbed corner as translucent amber counterfactual Fault Ghost when fault is active
      const nonNomCorners = Array.isArray(verification.corners)
        ? verification.corners.filter((c) => c.id !== "nominal" && c.rollout)
        : [];
      const worstCorner = [...nonNomCorners].sort((a, b) => (a.minClearanceM ?? 1) - (b.minClearanceM ?? 1))[0];
      arm6DofGhostRollout.value = arm6DofFaultEnabled.value && worstCorner?.rollout ? worstCorner.rollout : null;
      arm6DofBackend.value = verification.linearizationBackend;
      arm6DofFilesDirty.value = false;
      arm6DofStage.value = "verified";
      arm6DofFrameIndex.value = 0;
      deps.setActiveView("3d");
      await renderArm6DofPoseAtFrame(0);
      if (isStaleRequest(gen)) return;
      startArm6DofPlayback();
      lastFailedAction = null;
    } catch (err: unknown) {
      if (isAbortError(err) || isStaleRequest(gen)) return;
      arm6DofError.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === requestGen) {
        arm6DofBusy.value = false;
      }
    }
  }

  async function runArm6DofGuidedTour(): Promise<void> {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    arm6DofTourActive.value = true;
    try {
      await runArm6DofUntrainedStage();
      if (!activeArm6DofDemo.value || arm6DofError.value || !arm6DofTourActive.value) return;
      await runArm6DofTrainStage();
      if (!activeArm6DofDemo.value || arm6DofError.value || !arm6DofTrainedBundle.value || !arm6DofTourActive.value) {
        return;
      }
      await runArm6DofVerifyStage();
    } finally {
      arm6DofTourActive.value = false;
    }
  }

  async function reverifyActiveStage(): Promise<void> {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    if (arm6DofTrainedBundle.value) {
      await runArm6DofVerifyStage();
    } else {
      await runArm6DofUntrainedStage();
    }
  }

  function toggleArm6DofFault(): void {
    arm6DofFaultEnabled.value = !arm6DofFaultEnabled.value;
    if (arm6DofTrainedBundle.value) {
      void runArm6DofVerifyStage();
    }
  }

  function toggleArm6DofCbfShield(): void {
    arm6DofCbfShieldEnabled.value = !arm6DofCbfShieldEnabled.value;
    if (arm6DofTrainedBundle.value) {
      void runArm6DofVerifyStage();
    }
  }

  async function switchArm6DofPreset(nextPreset: Arm6DofPreset): Promise<void> {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    lastFailedAction = () => switchArm6DofPreset(nextPreset);
    const { gen, signal } = beginRequest();
    arm6DofPreset.value = nextPreset;
    arm6DofPokeArrow.value = null;
    arm6DofTrainedBundle.value = null;
    arm6DofVerification.value = null;
    arm6DofGhosts.value = undefined;
    arm6DofGhostRollout.value = null;
    arm6DofTrainHistory.value = [];
    arm6DofStage.value = "untrained";
    arm6DofBusy.value = true;
    arm6DofError.value = null;
    stopArm6DofPlayback();

    try {
      const mod = await loadDocsEditorModule();
      if (isStaleRequest(gen)) return;
      const assets = await mod.getArm6DofDemoAssets();
      if (isStaleRequest(gen)) return;

      const nextXml = nextPreset === "pick_place" ? assets.pickPlaceMjcfXml : assets.mjcfXml;
      const mjcfTab = deps.tabs.value.find((t) => t.fileName === "arm6dof.xml");
      if (mjcfTab) {
        mjcfTab.code = nextXml;
        mjcfTab.originalCode = nextXml;
        mjcfTab.expectedFaultedCode = nextXml;
      }
      const ov = await readArm6DofOverrides();
      if (isStaleRequest(gen)) return;

      const anchor = nextPreset === "pick_place" ? assets.pickPlaceSpaceAnchor : ov.spaceAnchor;
      const rollout = await mod.runArm6DofSingleRollout({
        mjcfXml: ov.mjcfXml,
        spaceAnchor: anchor,
        policySpec: buildActiveArm6DofPolicySpec(ov, true),
        mujocoWasmUrl: getMujocoWasmAssetUrl(),
        signal,
        onStatus: handleArm6DofWasmStatus,
      });
      if (isStaleRequest(gen)) return;

      const rolloutData = rollout.result as unknown as Arm6DofRolloutData;
      arm6DofActiveRollout.value = rolloutData;
      arm6DofOverlay.value = rollout.overlay;
      arm6DofBackend.value = rolloutData.backendUsed;
      arm6DofFilesDirty.value = false;
      arm6DofFrameIndex.value = 0;
      await renderArm6DofPoseAtFrame(0);
      if (isStaleRequest(gen)) return;
      startArm6DofPlayback();
      lastFailedAction = null;
    } catch (err: unknown) {
      if (isAbortError(err) || isStaleRequest(gen)) return;
      arm6DofError.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === requestGen) {
        arm6DofBusy.value = false;
      }
    }
  }

  async function runArm6DofPokeArm(targetBodyName = "forearm"): Promise<void> {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    lastFailedAction = () => runArm6DofPokeArm(targetBodyName);
    const { gen, signal } = beginRequest();
    arm6DofError.value = null;
    arm6DofBusy.value = true;
    stopArm6DofPlayback();
    const force: [number, number, number] = [0, -25, 10];
    try {
      const mod = await loadDocsEditorModule();
      if (isStaleRequest(gen)) return;
      const ov = await readArm6DofOverrides();
      if (isStaleRequest(gen)) return;

      const forkTime = arm6DofActiveRollout.value?.t?.[arm6DofFrameIndex.value] ?? 0.35;
      arm6DofPokeArrow.value = { bodyName: targetBodyName, force };
      const poked = await mod.runArm6DofPokeWrench({
        mjcfXml: ov.mjcfXml,
        spaceAnchor: ov.spaceAnchor,
        policySpec: buildActiveArm6DofPolicySpec(ov),
        mujocoWasmUrl: getMujocoWasmAssetUrl(),
        forkTimeSec: Math.min(1.0, Math.max(0.1, Number(forkTime) || 0.35)),
        bodyName: targetBodyName,
        force,
        wrenchDurationSec: 0.25,
        signal,
        onStatus: handleArm6DofWasmStatus,
      });
      if (isStaleRequest(gen)) return;

      const forkedRollout = poked.forked as unknown as Arm6DofRolloutData;
      const nominalRollout = poked.nominal as unknown as Arm6DofRolloutData;
      arm6DofOverlay.value = poked.overlay;
      arm6DofGhosts.value = poked.ghostSamples;
      arm6DofActiveRollout.value = forkedRollout;
      arm6DofGhostRollout.value = nominalRollout;
      arm6DofBackend.value = forkedRollout.backendUsed;
      arm6DofFrameIndex.value = 0;
      deps.setActiveView("3d");
      await renderArm6DofPoseAtFrame(0);
      if (isStaleRequest(gen)) return;
      startArm6DofPlayback();
      lastFailedAction = null;
    } catch (err: unknown) {
      if (isAbortError(err) || isStaleRequest(gen)) return;
      arm6DofError.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (gen === requestGen) {
        arm6DofBusy.value = false;
      }
    }
  }

  function onArm6DofCadPartSelect(partName: string): void {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    if (partName === "keepout_obstacle") {
      stopArm6DofPlayback();
      return;
    }
    const linkBodyMap: Record<string, string> = {
      shoulder_turret: "shoulder_turret",
      upper_arm: "upper_arm",
      elbow_collar: "forearm",
      forearm: "forearm",
      j4_wrist_housing: "wrist_1",
      wrist_1: "wrist_1",
      j5_wrist_collar: "wrist_2",
      wrist_2: "wrist_2",
      ee_wrist: "ee_wrist",
      ee_tip: "ee_wrist",
      gripper_mount: "ee_wrist",
      gripper_jaw_left: "ee_wrist",
      gripper_jaw_right: "ee_wrist",
    };
    const body = linkBodyMap[partName];
    if (body) {
      void runArm6DofPokeArm(body);
    }
  }

  async function onArm6DofCadGizmoCommit(payload: {
    componentName: string;
    delta: [number, number, number];
    newPosition: [number, number, number];
  }): Promise<void> {
    if (!activeArm6DofDemo.value || arm6DofBusy.value) return;
    if (payload.componentName !== "keepout_obstacle") return;

    // Convert Three.js Y-up position (x, y, z) -> MuJoCo Z-up (x, -z, y)
    const mjX = Number(payload.newPosition[0].toFixed(3));
    const mjY = Number((-payload.newPosition[2]).toFixed(3));
    const mjZ = Number(Math.max(0.12, payload.newPosition[1]).toFixed(3));

    try {
      const mod = await loadDocsEditorModule();
      if (!activeArm6DofDemo.value || deps.isSandboxUnmounted()) return;
      const mjcfTab = deps.tabs.value.find((t) => t.fileName === "arm6dof.xml");
      if (mjcfTab) {
        const updated = await mod.updateArm6DofKeepOutPos(mjcfTab.code, [mjX, mjY, mjZ]);
        if (!activeArm6DofDemo.value || deps.isSandboxUnmounted()) return;
        if (updated !== mjcfTab.code) {
          mjcfTab.code = updated;
          arm6DofFilesDirty.value = true;
        }
      }

      await readArm6DofOverrides();
      if (!activeArm6DofDemo.value || deps.isSandboxUnmounted()) return;
      await renderArm6DofPoseAtFrame(arm6DofFrameIndex.value);
      if (!activeArm6DofDemo.value || deps.isSandboxUnmounted()) return;

      if (arm6DofTrainedBundle.value) {
        await runArm6DofVerifyStage();
      } else {
        await runArm6DofUntrainedStage();
      }
    } catch (err: unknown) {
      if (isAbortError(err)) return;
      arm6DofError.value = err instanceof Error ? err.message : String(err);
    }
  }

  function openTrainedPolicyModelicaTab(showCode = true): void {
    const bundle = arm6DofTrainedBundle.value;
    if (!bundle?.modelicaCode) return;
    const existing = deps.tabs.value.find((t) => t.fileName === "Arm6DofTrainedPolicy.mo");
    if (existing) {
      existing.code = bundle.modelicaCode;
      existing.originalCode = bundle.modelicaCode;
      if (showCode) deps.activeTabId.value = existing.id;
    } else {
      const newTab: Arm6DofSandboxTab = {
        id: "pai-trained-policy-mo",
        uri: "file:///sandbox/Arm6DofTrainedPolicy.mo",
        langSlug: "modelica",
        fileName: "Arm6DofTrainedPolicy.mo",
        code: bundle.modelicaCode,
        originalCode: bundle.modelicaCode,
        expectedFaultedCode: bundle.modelicaCode,
        activeFaultIds: [],
        isUserAdded: true,
      };
      deps.tabs.value = [...deps.tabs.value, newTab];
      if (showCode) deps.activeTabId.value = newTab.id;
    }
    if (showCode) {
      deps.selectedLangSlug.value = "modelica";
      deps.setActiveView("code");
    }
  }

  function openArm6DofModelicaSim(): void {
    if (!activeArm6DofDemo.value) return;
    openTrainedPolicyModelicaTab(false);
    const coupledCode = arm6DofTrainedBundle.value?.coupledModelicaCode;
    if (coupledCode) {
      const existing = deps.tabs.value.find((t) => t.fileName === "Arm6DofClosedLoopSystem.mo");
      if (existing) {
        existing.code = coupledCode;
        existing.originalCode = coupledCode;
        deps.activeTabId.value = existing.id;
      } else {
        const sysTab: Arm6DofSandboxTab = {
          id: "pai-coupled-system-mo",
          uri: "file:///sandbox/Arm6DofClosedLoopSystem.mo",
          langSlug: "modelica",
          fileName: "Arm6DofClosedLoopSystem.mo",
          code: coupledCode,
          originalCode: coupledCode,
          expectedFaultedCode: coupledCode,
          activeFaultIds: [],
          isUserAdded: true,
        };
        deps.tabs.value = [...deps.tabs.value, sysTab];
        deps.activeTabId.value = sysTab.id;
      }
      deps.selectedLangSlug.value = "modelica";
    } else {
      const moTab = deps.tabs.value.find((t) => t.fileName === "actuator_plant.mo");
      if (moTab) {
        deps.activeTabId.value = moTab.id;
        deps.selectedLangSlug.value = "modelica";
      }
    }
    deps.setActiveView("simulation");
    deps.hasSimulatedCurrentModel.value = true;
    deps.simulateTriggerCount.value += 1;
  }

  async function downloadTrainedPolicyOnnx(): Promise<void> {
    const bundle = arm6DofTrainedBundle.value;
    if (!bundle?.onnx || typeof document === "undefined") return;
    const mod = await loadDocsEditorModule();
    const bytes = await mod.encodeArm6DofBinaryOnnx(bundle.onnx);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "arm6dof_policy.onnx";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function disposeArm6DofDemo(): void {
    requestGen += 1;
    activeAbortController?.abort();
    activeAbortController = null;
    stopArm6DofPlayback();
    arm6DofControllerUnsub?.();
    arm6DofControllerUnsub = null;
    if (deps.inBrowser) {
      void loadDocsEditorModule()
        .then((mod) => mod.disposeArm6DofWorker())
        .catch(() => {});
    }
  }

  onBeforeUnmount(disposeArm6DofDemo);

  return {
    activeArm6DofDemo,
    arm6DofStage,
    arm6DofBusy,
    arm6DofTourActive,
    arm6DofError,
    arm6DofWarnings,
    arm6DofBackend,
    arm6DofBackendLabel,
    arm6DofFilesDirty,
    arm6DofFaultEnabled,
    arm6DofCbfShieldEnabled,
    arm6DofPlaying,
    arm6DofFrameIndex,
    arm6DofTrainHistory,
    arm6DofTrainedBundle,
    arm6DofVerification,
    arm6DofCadComponents,
    arm6DofOverlay,
    arm6DofGhosts,
    arm6DofActiveRollout,
    arm6DofGhostRollout,
    arm6DofParsedOverrides,
    arm6DofPreset,
    arm6DofPokeArrow,
    arm6DofAnimController,
    arm6DofRewardPolyline,
    arm6DofLatestMetric,
    resetArm6DofDemoState,
    loadArm6DofPhysicalAiDemo,
    runArm6DofUntrainedStage,
    runArm6DofTrainStage,
    runArm6DofVerifyStage,
    runArm6DofGuidedTour,
    reverifyActiveStage,
    cancelArm6DofTask,
    retryArm6DofLastAction,
    toggleArm6DofFault,
    toggleArm6DofCbfShield,
    switchArm6DofPreset,
    runArm6DofPokeArm,
    onArm6DofCadPartSelect,
    onArm6DofCadGizmoCommit,
    openTrainedPolicyModelicaTab,
    openArm6DofModelicaSim,
    downloadTrainedPolicyOnnx,
    stopArm6DofPlayback,
  };
}
