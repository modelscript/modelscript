// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D Canvas scene graph (lights, grid, models, overlays, controls, and WebXR bridge) for CadViewer.
 */

import type { GdtOverlayPayload, Verification3DOverlayPayload } from "@modelscript/cad";
import type { Ensemble3DTube, GhostPoseSample } from "@modelscript/simulate";
import { ContactShadows, GizmoHelper, GizmoViewport, Grid, OrbitControls } from "@react-three/drei";
import { useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { useXR } from "@react-three/xr";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type { AnimationController, AnimationState } from "./animation-controller";
import type { AssemblyVisibilityState } from "./assembly-visibility";
import { computeOptimalCameraView } from "./auto-camera-framing";
import { BarrierShellOverlay } from "./BarrierShellOverlay";
import { BoundaryPicker, type BoundaryActionPayload } from "./BoundaryPicker";
import type {
  AssignedBoundaryCondition,
  CadComponent,
  CfdDomainPreviewState,
  FaceTagHit,
  GizmoCommitPayload,
} from "./cad-viewer-helpers";
import type { CadGizmoMode } from "./CadCommandIsland";
import { CadMeasureOverlay } from "./CadMeasureOverlay";
import { CadModel } from "./CadPrimitiveRenderers";
import { CalloutLabels3D, type CalloutPin3D } from "./CalloutLabels3D";
import {
  getCameraTourStopArrivalTime,
  getCameraTourTotalDuration,
  sampleCameraTour,
  type CameraTour,
} from "./camera-tour";
import { CfdDomainGizmo } from "./CfdDomainGizmo";
import { DynamicClearanceVector } from "./DynamicClearanceVector";
import { EnsembleGhostAssembly } from "./EnsembleGhostAssembly";
import {
  Gdt3dOverlay,
  HeroStudioEnvironment,
  isEcadComponent,
  resolveSiliconStudioPalette,
  SiliconStudioEnvironment,
  StencilSectionCapQuad,
  StudioSsaoPass,
} from "./HeroCadMaterials";
import type { ModelScriptRelationalHypergraphRecord } from "./hypergraph-types";
import { InstancedCadAssembly } from "./InstancedCadAssembly";
import { JetPlumeRenderer, type JetPlumeRendererProps } from "./JetPlumeRenderer";
import { ReachabilityTubeOverlay } from "./ReachabilityTubeOverlay";
import {
  accumulateWheelZoomLog,
  computeZoomedDistance,
  normalizeWheelDeltaY,
  stepSmoothZoomLog,
} from "./smooth-wheel-zoom";
import { VtkRenderer, type VtkColormapId, type VtkProbePoint, type VtkSlicePlane } from "./VtkRenderer";
import type { EnsembleTubeColorMode, WamTrajectoryWaypoint } from "./zonotope-3d-geometry";
import type { LinearConstraintSpec, ZonotopePendingOverride, ZonotopeWorkbenchState } from "./zonotope-workbench-state";
import { ZonotopeCadOverlay } from "./ZonotopeCadOverlay";

export interface SceneContentsProps {
  components: CadComponent[];
  assetBaseUrl: string;
  selectedName?: string | null | undefined;
  gizmoMode?: CadGizmoMode | undefined;
  measurePoints?: [number, number, number][] | undefined;
  onAddMeasurePoint?: ((point: [number, number, number]) => void) | undefined;
  onClearMeasure?: (() => void) | undefined;
  isDraggingGizmo?: boolean | undefined;
  onDraggingGizmoChange?: ((dragging: boolean) => void) | undefined;
  onCommitGizmoDelta?: ((payload: GizmoCommitPayload) => void) | undefined;
  onFaceTagClick?: ((hit: FaceTagHit) => void) | undefined;
  onSelect?: ((name: string | null) => void) | undefined;
  dark?: boolean | undefined;
  animationController?: AnimationController | null | undefined;
  vtkBuffer?: Uint8Array | null | undefined;
  touchScrollPassThrough?: boolean | undefined;
  solidPlane?: THREE.Plane | null | undefined;
  wirePlane?: THREE.Plane | null | undefined;
  sectionSplit?: boolean | undefined;
  autoSweep?: boolean | undefined;
  clipSpan: number;
  gdtOverlay?: GdtOverlayPayload | null | undefined;
  showGdt?: boolean | undefined;
  showEdges?: boolean | undefined;
  enableSsao?: boolean | undefined;
  activeCaeField?: string | undefined;
  onPickFace?: ((label: string) => void) | undefined;
  sceneBounds: { center: [number, number, number]; radius: number; minY: number };
  fitInsets?: { top: number; right: number; bottom: number; left: number } | undefined;
  isInXr?: boolean | undefined;
  autoTurntable?: boolean | undefined;
  jetPlume?: Omit<JetPlumeRendererProps, "isInXr"> | null | undefined;
  assemblyVisibility?: AssemblyVisibilityState | null | undefined;
  cameraResetTick?: number | undefined;
  verificationOverlay?: Verification3DOverlayPayload | null | undefined;
  showFlowpipe?: boolean | undefined;
  showBarrier?: boolean | undefined;
  cameraSyncGroup?: string | undefined;
  cfdDomainPreview?: CfdDomainPreviewState | null | undefined;
  nakedEdgeSegments?: Float32Array | undefined;
  isoSurfaceEnabled?: boolean | undefined;
  isoThreshold?: number | undefined;
  slicePlane?: VtkSlicePlane | null | undefined;
  onProbePoint?: ((probe: VtkProbePoint | null) => void) | undefined;
  deformationScale?: number | undefined;
  animateDeformation?: boolean | undefined;
  animateFlow?: boolean | undefined;
  showCaeStreamlines?: boolean | undefined;
  showCaeVectors?: boolean | undefined;
  caeTimestepFrames?: Uint8Array[] | undefined;
  activeVtkFrame?: number | undefined;
  ghostCadUnderlay?: boolean | undefined;
  showZonotopeOverlay?: boolean | undefined;
  zonotopeWorkbenchState?: ZonotopeWorkbenchState | undefined;
  hypergraphRecord?: ModelScriptRelationalHypergraphRecord | null | undefined;
  zonotopeViolatingComponents?: string[] | undefined;
  zonotopeWamWaypoints?: WamTrajectoryWaypoint[] | undefined;
  onSelectZonotopeGroup?: ((groupId: number | null) => void) | undefined;
  onAddZonotopeOverride?: ((override: ZonotopePendingOverride) => void) | undefined;
  onAddZonotopeConstraint?: ((constraint: LinearConstraintSpec) => void) | undefined;
  onChangeCadToleranceFraction?: ((nextFraction: number) => void) | undefined;
  onChangeWamWaypointRadius?: ((waypointIndex: number, nextRadius: number) => void) | undefined;
  /** Interactive 3D boundary face picker surface & assigned 3D BC glyphs */
  boundaryPickerSurface?: { positions: Float32Array; indices: Uint32Array } | null | undefined;
  isPickBoundaryMode?: boolean | undefined;
  caeDialect?: "fea" | "cfd" | undefined;
  assignedBcs?: AssignedBoundaryCondition[] | undefined;
  onSelectBoundary?: ((action: BoundaryActionPayload) => void) | undefined;
  caeColormap?: VtkColormapId | undefined;
  caeLogScale?: boolean | undefined;
  /** Optional camera flythrough tour & playback controls */
  cameraTour?: CameraTour | null | undefined;
  calloutPins?: readonly CalloutPin3D[] | null | undefined;
  tourPlaying?: boolean | undefined;
  tourSpeed?: number | undefined;
  tourLoop?: boolean | undefined;
  tourReducedMotion?: boolean | undefined;
  tourSeekRequest?: { stopIndex: number; nonce: number } | null | undefined;
  onTourStopChange?: ((stopIndex: number) => void) | undefined;
  onTourFinish?: (() => void) | undefined;
  onUserCameraInteract?: (() => void) | undefined;
  ensembleTubes?: Ensemble3DTube[] | undefined;
  ensembleTubeColorMode?: EnsembleTubeColorMode | undefined;
  ghostPoseSamples?: GhostPoseSample[] | undefined;
  ensembleStates?: string[] | undefined;
  showEnsembleTubes?: boolean | undefined;
  showGhostPoses?: boolean | undefined;
  onSelectEnsembleTime?: ((time: number) => void) | undefined;
}

const CAD_CAMERA_SYNC_EVENT = "msnet:cad-camera-sync";

interface CadCameraSyncEventDetail {
  syncGroup: string;
  sourceId: string;
  position: [number, number, number];
  target: [number, number, number];
}

/** Scene contents: lights, grid, models. */
export function SceneContents({
  components,
  assetBaseUrl,
  selectedName,
  gizmoMode = "select",
  measurePoints = [],
  onAddMeasurePoint,
  onClearMeasure,
  isDraggingGizmo = false,
  onDraggingGizmoChange,
  onCommitGizmoDelta,
  onFaceTagClick,
  onSelect,
  dark,
  animationController,
  vtkBuffer,
  touchScrollPassThrough,
  solidPlane,
  wirePlane,
  sectionSplit,
  autoSweep,
  clipSpan,
  gdtOverlay,
  showGdt,
  showEdges = true,
  enableSsao = false,
  activeCaeField,
  onPickFace,
  sceneBounds,
  fitInsets,
  isInXr = false,
  autoTurntable = false,
  jetPlume = null,
  assemblyVisibility = null,
  cameraResetTick = 0,
  verificationOverlay = null,
  showFlowpipe = true,
  showBarrier = true,
  cameraSyncGroup,
  cfdDomainPreview = null,
  nakedEdgeSegments,
  isoSurfaceEnabled = false,
  isoThreshold = 0.5,
  slicePlane = null,
  onProbePoint,
  deformationScale = 0,
  animateDeformation = false,
  animateFlow = false,
  showCaeStreamlines = false,
  showCaeVectors = false,
  caeTimestepFrames,
  activeVtkFrame = 0,
  ghostCadUnderlay = false,
  showZonotopeOverlay = false,
  zonotopeWorkbenchState,
  hypergraphRecord = null,
  zonotopeViolatingComponents,
  zonotopeWamWaypoints,
  onSelectZonotopeGroup,
  onAddZonotopeOverride,
  onAddZonotopeConstraint,
  onChangeCadToleranceFraction,
  onChangeWamWaypointRadius,
  boundaryPickerSurface = null,
  isPickBoundaryMode = false,
  caeDialect = "fea",
  assignedBcs,
  onSelectBoundary,
  caeColormap = "turbo",
  caeLogScale = false,
  cameraTour = null,
  calloutPins = null,
  tourPlaying = false,
  tourSpeed = 1,
  tourLoop,
  tourReducedMotion = false,
  tourSeekRequest = null,
  onTourStopChange,
  onTourFinish,
  onUserCameraInteract,
  ensembleTubes,
  ensembleTubeColorMode = "robustness",
  ghostPoseSamples,
  ensembleStates,
  showEnsembleTubes = true,
  showGhostPoses = true,
  onSelectEnsembleTime,
}: SceneContentsProps) {
  const { gl, scene, camera, size, invalidate } = useThree();
  const controlsRef = useRef<React.ComponentRef<typeof OrbitControls>>(null);
  const assemblyGroupRef = useRef<THREE.Group>(null);
  const handledMeasureClicksRef = useRef<WeakSet<Event>>(new WeakSet());
  const framedSignatureRef = useRef<string>("");
  const modelSignatureRef = useRef<string | null>(null);
  const userHasInteractedRef = useRef(false);
  const [hasTimelineBar, setHasTimelineBar] = useState<boolean>(() =>
    Boolean(animationController && (animationController.hasData || animationController.mode === "live")),
  );
  const sweepPhaseRef = useRef(0);
  const tourElapsedRef = useRef(0);
  const lastReportedStopRef = useRef(-1);
  const tourIsWritingCameraRef = useRef(false);
  const prevTourPlayingRef = useRef(false);
  const prevTourIdRef = useRef<string | null>(null);
  const lastSeekRequestRef = useRef<{ stopIndex: number; nonce: number } | null>(null);
  const cameraSyncInstanceIdRef = useRef<string>("");
  const isApplyingRemoteSyncRef = useRef(false);
  const lastSyncDispatchMsRef = useRef(0);
  const pendingZoomLogRef = useRef(0);
  const zoomOffsetVecRef = useRef(new THREE.Vector3());
  const lastAppliedRemotePoseRef = useRef<{
    position: [number, number, number];
    target: [number, number, number];
  } | null>(null);

  const dispatchCameraSync = useCallback(
    (force = false) => {
      const group = cameraSyncGroup?.trim();
      if (!group || isInXr || isApplyingRemoteSyncRef.current || typeof window === "undefined") return;
      if (!cameraSyncInstanceIdRef.current) {
        cameraSyncInstanceIdRef.current = `cad-cam-${Math.random().toString(36).slice(2, 10)}-${Date.now().toString(36)}`;
      }
      const controls = controlsRef.current;
      if (!controls?.target) return;

      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (!force && now - lastSyncDispatchMsRef.current < 16) return;

      const position: [number, number, number] = [camera.position.x, camera.position.y, camera.position.z];
      const target: [number, number, number] = [controls.target.x, controls.target.y, controls.target.z];

      const lastRemote = lastAppliedRemotePoseRef.current;
      if (lastRemote) {
        const eps = 1e-4;
        const samePos =
          Math.abs(position[0] - lastRemote.position[0]) < eps &&
          Math.abs(position[1] - lastRemote.position[1]) < eps &&
          Math.abs(position[2] - lastRemote.position[2]) < eps;
        const sameTarget =
          Math.abs(target[0] - lastRemote.target[0]) < eps &&
          Math.abs(target[1] - lastRemote.target[1]) < eps &&
          Math.abs(target[2] - lastRemote.target[2]) < eps;
        if (samePos && sameTarget) return;
        lastAppliedRemotePoseRef.current = null;
      }

      lastSyncDispatchMsRef.current = now;
      window.dispatchEvent(
        new CustomEvent<CadCameraSyncEventDetail>(CAD_CAMERA_SYNC_EVENT, {
          detail: {
            syncGroup: group,
            sourceId: cameraSyncInstanceIdRef.current,
            position,
            target,
          },
        }),
      );
    },
    [camera, cameraSyncGroup, isInXr],
  );

  // Listen for cross-pane 3D orbit camera sync events belonging to the same sync group
  useEffect(() => {
    const group = cameraSyncGroup?.trim();
    if (!group || isInXr || typeof window === "undefined") return;

    const handleRemoteCameraSync = (event: Event) => {
      const detail = (event as CustomEvent<CadCameraSyncEventDetail>).detail;
      if (!detail || detail.syncGroup !== group || detail.sourceId === cameraSyncInstanceIdRef.current) return;
      const controls = controlsRef.current;
      if (!controls?.target) return;
      const [px, py, pz] = detail.position;
      const [tx, ty, tz] = detail.target;
      if (
        !Number.isFinite(px) ||
        !Number.isFinite(py) ||
        !Number.isFinite(pz) ||
        !Number.isFinite(tx) ||
        !Number.isFinite(ty) ||
        !Number.isFinite(tz)
      ) {
        return;
      }

      isApplyingRemoteSyncRef.current = true;
      try {
        pendingZoomLogRef.current = 0;
        camera.position.set(px, py, pz);
        controls.target.set(tx, ty, tz);
        controls.update();
        lastAppliedRemotePoseRef.current = {
          position: [camera.position.x, camera.position.y, camera.position.z],
          target: [controls.target.x, controls.target.y, controls.target.z],
        };
      } finally {
        isApplyingRemoteSyncRef.current = false;
      }
    };

    window.addEventListener(CAD_CAMERA_SYNC_EVENT, handleRemoteCameraSync);
    return () => {
      window.removeEventListener(CAD_CAMERA_SYNC_EVENT, handleRemoteCameraSync);
    };
  }, [camera, cameraSyncGroup, isInXr]);

  // Set opaque scene background in WebXR so Quest 2 renders solid studio backdrop instead of passthrough transparency
  useEffect(() => {
    if (!isInXr) return;
    const prevBackground = scene.background;
    const prevClearAlpha = gl.getClearAlpha();
    scene.background = new THREE.Color(dark ? "#111827" : "#e2e8f0");
    gl.setClearAlpha(1);
    return () => {
      scene.background = prevBackground;
      gl.setClearAlpha(prevClearAlpha);
    };
  }, [isInXr, scene, gl, dark]);

  useEffect(() => {
    if (!animationController) {
      setHasTimelineBar(false);
      return;
    }
    const syncTimelineState = (st: AnimationState) => {
      setHasTimelineBar(Boolean(st.hasData || st.mode === "live"));
    };
    syncTimelineState(animationController.state);
    return animationController.onStateChange(syncTimelineState);
  }, [animationController]);

  const effectiveCameraFitInsets = useMemo(() => {
    const top = fitInsets?.top ?? 0;
    const right = fitInsets?.right ?? 0;
    const left = fitInsets?.left ?? 0;
    const rawBottom = (fitInsets?.bottom ?? 0) + 56 + (hasTimelineBar ? 54 : 0);
    const maxAllowedBottom =
      size.height > 0
        ? Math.max(fitInsets?.bottom ?? 0, size.height - top - Math.max(120, size.height * 0.35))
        : rawBottom;
    const bottom = Math.min(rawBottom, maxAllowedBottom);
    return { top, right, bottom, left };
  }, [fitInsets, hasTimelineBar, size.height]);

  // Offset camera frustum so the model orbits and centers within the visible area (excluding floating sidebars/panels and bottom chrome)
  useEffect(() => {
    if (!(camera instanceof THREE.PerspectiveCamera)) return;
    if (isInXr) {
      camera.clearViewOffset();
      camera.updateProjectionMatrix();
      return;
    }
    if (size.width <= 0 || size.height <= 0) return;

    const { top, right, bottom, left } = effectiveCameraFitInsets;

    if (top === 0 && right === 0 && bottom === 0 && left === 0) {
      camera.clearViewOffset();
    } else {
      const offsetX = (right - left) / 2;
      const offsetY = (bottom - top) / 2;
      camera.setViewOffset(size.width, size.height, offsetX, offsetY, size.width, size.height);
    }
    camera.updateProjectionMatrix();
  }, [camera, isInXr, size.width, size.height, effectiveCameraFitInsets]);

  const isPcbScene = useMemo(() => components.some((c) => c.cad?.uri?.startsWith("pcb://")), [components]);

  useEffect(() => {
    if (isInXr || tourPlaying) return;
    if (components.length === 0 || size.width <= 0 || size.height <= 0) return;
    const partNamesSig = components.map((c) => c.name).join(",");
    const modelSig = `${isPcbScene ? "pcb" : "cad"}:${components.length}:${partNamesSig}:${cameraResetTick}`;
    if (modelSignatureRef.current !== modelSig) {
      userHasInteractedRef.current = false;
      modelSignatureRef.current = modelSig;
    }
    if (framedSignatureRef.current === modelSig || userHasInteractedRef.current) return;
    framedSignatureRef.current = modelSig;

    const view = computeOptimalCameraView(components, sceneBounds, {
      width: size.width,
      height: size.height,
      fovDeg: camera instanceof THREE.PerspectiveCamera ? camera.fov : 50,
      fitInsets: effectiveCameraFitInsets,
      fillFraction: isPcbScene ? 0.7 : 0.56,
    });
    const fitDist = view.distance;
    const [tx, ty, tz] = view.target;

    camera.near = view.near;
    camera.far = Math.max(view.far, fitDist * 10);
    camera.position.set(view.position[0], view.position[1], view.position[2]);
    camera.lookAt(tx, ty, tz);
    camera.updateProjectionMatrix();

    if (controlsRef.current?.target) {
      isApplyingRemoteSyncRef.current = true;
      try {
        pendingZoomLogRef.current = 0;
        controlsRef.current.target.set(tx, ty, tz);
        controlsRef.current.update();
      } finally {
        isApplyingRemoteSyncRef.current = false;
      }
    }
    invalidate();
  }, [
    isInXr,
    tourPlaying,
    components,
    sceneBounds,
    camera,
    size.width,
    size.height,
    effectiveCameraFitInsets,
    cameraResetTick,
    invalidate,
    isPcbScene,
  ]);

  useEffect(() => {
    gl.localClippingEnabled = Boolean(solidPlane || wirePlane);
    gl.clippingPlanes = [];
  }, [gl, solidPlane, wirePlane]);

  // Smooth, delta-proportional, damped mouse-wheel zoom (replaces three-stdlib's
  // un-damped fixed 5%-per-tick wheel step and wakes frameloop="demand" smoothly)
  useEffect(() => {
    const dom = gl.domElement;
    if (!dom) return;

    const handleSmoothWheel = (e: WheelEvent) => {
      if (isInXr || isDraggingGizmo) return;
      if (e.deltaY === 0) return;

      e.preventDefault();
      e.stopImmediatePropagation();

      const dy = normalizeWheelDeltaY(e.deltaY, e.deltaMode, e.ctrlKey);
      if (dy === 0) return;

      pendingZoomLogRef.current = accumulateWheelZoomLog(pendingZoomLogRef.current, dy);
      if (!tourIsWritingCameraRef.current) {
        userHasInteractedRef.current = true;
        onUserCameraInteract?.();
      }
      invalidate();
    };

    dom.addEventListener("wheel", handleSmoothWheel, { capture: true, passive: false });
    return () => {
      dom.removeEventListener("wheel", handleSmoothWheel, { capture: true });
    };
  }, [gl, isInXr, isDraggingGizmo, onUserCameraInteract, invalidate]);

  // WebGL context loss interception
  useEffect(() => {
    const dom = gl.domElement;
    const handleContextLost = (e: Event) => {
      e.preventDefault();
      console.warn("[CadViewer] WebGL context loss intercepted; preventing browser crash.");
    };
    dom.addEventListener("webglcontextlost", handleContextLost, false);

    return () => {
      dom.removeEventListener("webglcontextlost", handleContextLost);
    };
  }, [gl]);

  // Reset tour playhead when tour changes or when resuming after completion
  useEffect(() => {
    const nextId = cameraTour?.id ?? null;
    if (prevTourIdRef.current !== nextId) {
      prevTourIdRef.current = nextId;
      tourElapsedRef.current = 0;
      lastReportedStopRef.current = -1;
    }
  }, [cameraTour?.id]);

  useEffect(() => {
    const wasPlaying = prevTourPlayingRef.current;
    prevTourPlayingRef.current = Boolean(tourPlaying);
    if (!wasPlaying && tourPlaying && cameraTour) {
      const effectiveLoop = tourLoop ?? Boolean(cameraTour.loop);
      const total = getCameraTourTotalDuration(cameraTour, effectiveLoop);
      if (!effectiveLoop && total > 0 && tourElapsedRef.current >= total - 0.05) {
        tourElapsedRef.current = 0;
        lastReportedStopRef.current = -1;
      }
    }
  }, [tourPlaying, cameraTour, tourLoop]);

  // Apply explicit seek requests to a specific stop
  useEffect(() => {
    if (!tourSeekRequest || !cameraTour || cameraTour.stops.length === 0 || isInXr) return;
    if (lastSeekRequestRef.current === tourSeekRequest) return;
    lastSeekRequestRef.current = tourSeekRequest;
    const idx = Math.max(0, Math.min(cameraTour.stops.length - 1, tourSeekRequest.stopIndex));
    const arrivalSec = getCameraTourStopArrivalTime(cameraTour, idx, tourLoop);
    tourElapsedRef.current = arrivalSec;
    lastReportedStopRef.current = idx;
    const stop = cameraTour.stops[idx];
    const ctrl = controlsRef.current;
    if (!stop || !ctrl) return;
    tourIsWritingCameraRef.current = true;
    try {
      camera.position.set(stop.position[0], stop.position[1], stop.position[2]);
      if (ctrl.target) {
        ctrl.target.set(stop.target[0], stop.target[1], stop.target[2]);
        ctrl.update();
      } else {
        camera.lookAt(stop.target[0], stop.target[1], stop.target[2]);
      }
      camera.updateProjectionMatrix();
    } finally {
      tourIsWritingCameraRef.current = false;
    }
  }, [tourSeekRequest, cameraTour, camera, isInXr, tourLoop]);

  // Drive the animation clock, camera flythrough, & optional split-section sweep from the render loop
  useFrame((_, delta) => {
    animationController?.tick(delta);
    const ctrl = controlsRef.current;
    if (tourPlaying && !isInXr && cameraTour && cameraTour.stops.length > 0 && ctrl?.target) {
      pendingZoomLogRef.current = 0;
      const speedMul = Number.isFinite(tourSpeed) && tourSpeed > 0 ? tourSpeed : 1;
      tourElapsedRef.current += Math.min(delta, 0.05) * speedMul;
      const sample = sampleCameraTour(cameraTour, tourElapsedRef.current, tourLoop, tourReducedMotion);
      if (sample) {
        tourIsWritingCameraRef.current = true;
        try {
          const desiredNear = Math.max(0.005, Math.min(camera.near, 0.02));
          if (Math.abs(camera.near - desiredNear) > 1e-4) {
            camera.near = desiredNear;
            camera.updateProjectionMatrix();
          }
          camera.position.set(sample.position[0], sample.position[1], sample.position[2]);
          ctrl.target.set(sample.target[0], sample.target[1], sample.target[2]);
          ctrl.update();
        } finally {
          tourIsWritingCameraRef.current = false;
        }
        if (sample.activeStopIndex !== lastReportedStopRef.current) {
          lastReportedStopRef.current = sample.activeStopIndex;
          onTourStopChange?.(sample.activeStopIndex);
        }
        if (sample.finished) {
          onTourFinish?.();
        }
      }
    } else if (!isInXr && !isDraggingGizmo && ctrl?.target && pendingZoomLogRef.current !== 0) {
      const { stepLog, remainingLog } = stepSmoothZoomLog(pendingZoomLogRef.current, delta);
      pendingZoomLogRef.current = remainingLog;
      if (stepLog !== 0) {
        if (camera instanceof THREE.OrthographicCamera) {
          const minZoom = ctrl.minZoom > 0 ? ctrl.minZoom : 0.05;
          const maxZoom = Number.isFinite(ctrl.maxZoom) && ctrl.maxZoom > 0 ? ctrl.maxZoom : 500;
          const nextZoom = Math.max(minZoom, Math.min(maxZoom, camera.zoom * Math.exp(-stepLog)));
          if (Math.abs(nextZoom - camera.zoom) > 1e-6) {
            camera.zoom = nextZoom;
            camera.updateProjectionMatrix();
            ctrl.update();
            dispatchCameraSync(remainingLog === 0);
            if (remainingLog !== 0) {
              invalidate();
            }
          } else {
            pendingZoomLogRef.current = 0;
          }
        } else {
          const offset = zoomOffsetVecRef.current.copy(camera.position).sub(ctrl.target);
          const currentDist = offset.length();
          if (currentDist > 1e-6) {
            const minDist = Math.max(ctrl.minDistance || 0, Math.max(0.01, sceneBounds.radius * 0.02));
            const maxDist =
              Number.isFinite(ctrl.maxDistance) && ctrl.maxDistance > 0
                ? ctrl.maxDistance
                : Math.max(1000, sceneBounds.radius * 25);
            const targetDist = computeZoomedDistance(currentDist, stepLog, minDist, maxDist);
            if (Math.abs(targetDist - currentDist) > 1e-6) {
              offset.multiplyScalar(targetDist / currentDist);
              camera.position.copy(ctrl.target).add(offset);
              ctrl.update();
              dispatchCameraSync(remainingLog === 0);
              if (remainingLog !== 0) {
                invalidate();
              }
            } else {
              pendingZoomLogRef.current = 0;
            }
          } else {
            pendingZoomLogRef.current = 0;
          }
        }
      }
    }
    if (autoSweep && solidPlane) {
      sweepPhaseRef.current += Math.min(delta, 0.05) * 0.72;
      const baseD = -(
        solidPlane.normal.x * sceneBounds.center[0] +
        solidPlane.normal.y * sceneBounds.center[1] +
        solidPlane.normal.z * sceneBounds.center[2]
      );
      const d = baseD + Math.sin(sweepPhaseRef.current) * clipSpan * 0.85;
      solidPlane.constant = d;
      if (wirePlane) {
        wirePlane.constant = -d;
      }
    }
  });

  // Deselect on background click
  const handlePointerMissed = useCallback(() => {
    onSelect?.(null);
  }, [onSelect]);

  // Capture 3D intersection clicks on assembly meshes while in "measure" mode
  const handleAssemblyClick = useCallback(
    (e: ThreeEvent<MouseEvent>) => {
      if (gizmoMode !== "measure" || !onAddMeasurePoint) return;
      e.stopPropagation();
      if (e.nativeEvent) {
        handledMeasureClicksRef.current.add(e.nativeEvent);
      }
      onAddMeasurePoint([e.point.x, e.point.y, e.point.z]);
    },
    [gizmoMode, onAddMeasurePoint],
  );

  // Fallback raycast when child CadModel / InstancedCadAssembly stops R3F event propagation
  useEffect(() => {
    if (gizmoMode !== "measure" || !onAddMeasurePoint) return;
    const dom = gl.domElement;
    let downX = 0;
    let downY = 0;
    const raycaster = new THREE.Raycaster();
    const ndc = new THREE.Vector2();

    const handlePointerDown = (e: PointerEvent) => {
      downX = e.clientX;
      downY = e.clientY;
    };

    const handleDomClick = (e: MouseEvent) => {
      if (handledMeasureClicksRef.current.has(e)) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 5) return;
      const group = assemblyGroupRef.current;
      if (!group) return;
      const rect = dom.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      ndc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      ndc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(ndc, camera);
      const hits = raycaster.intersectObject(group, true);
      const firstHit = hits.find(
        (h) =>
          h.object.visible && Number.isFinite(h.point.x) && Number.isFinite(h.point.y) && Number.isFinite(h.point.z),
      );
      if (!firstHit) return;
      onAddMeasurePoint([firstHit.point.x, firstHit.point.y, firstHit.point.z]);
    };

    dom.addEventListener("pointerdown", handlePointerDown);
    dom.addEventListener("click", handleDomClick);
    return () => {
      dom.removeEventListener("pointerdown", handlePointerDown);
      dom.removeEventListener("click", handleDomClick);
    };
  }, [gizmoMode, onAddMeasurePoint, gl, camera]);

  const gridUnit = Math.pow(10, Math.floor(Math.log10(Math.max(0.1, sceneBounds.radius / 3))));
  const gridSpan = Math.max(20, sceneBounds.radius * 8);
  const gridFade = Math.max(30, sceneBounds.radius * 6);
  const shadowScale = Math.max(20, sceneBounds.radius * 3.5);
  const shadowFar = Math.max(4, sceneBounds.radius * 2);
  const groundY = sceneBounds.minY - Math.max(0.002, sceneBounds.radius * 0.001);
  const isEcadScene = useMemo(() => components.some((c) => isEcadComponent(c)), [components]);
  const ecadPalette = isEcadScene ? resolveSiliconStudioPalette(Boolean(dark), isPcbScene) : null;
  const ecadShadowDirtyKey = useMemo(
    () => (isEcadScene ? components.map((c) => c.name).join("|") : undefined),
    [isEcadScene, components],
  );

  return (
    <>
      {isEcadScene ? (
        <SiliconStudioEnvironment
          center={sceneBounds.center}
          radius={sceneBounds.radius}
          minY={sceneBounds.minY}
          pcbMode={isPcbScene}
          dark={Boolean(dark)}
          shadowDirtyKey={ecadShadowDirtyKey}
        />
      ) : (
        <>
          <HeroStudioEnvironment dark={Boolean(dark)} />
          <Grid
            position={[sceneBounds.center[0], groundY, sceneBounds.center[2]]}
            args={[gridSpan, gridSpan]}
            cellSize={gridUnit}
            cellThickness={0.5}
            cellColor={dark ? "#333" : "#ccc"}
            sectionSize={gridUnit * 5}
            sectionThickness={1}
            sectionColor={dark ? "#555" : "#999"}
            fadeDistance={gridFade}
            infiniteGrid
          />
        </>
      )}
      <ContactShadows
        position={[sceneBounds.center[0], groundY - Math.max(0.01, sceneBounds.radius * 0.002), sceneBounds.center[2]]}
        frames={1}
        opacity={ecadPalette ? ecadPalette.contactShadowOpacity : 0.4}
        color={ecadPalette ? ecadPalette.contactShadowColor : "#000000"}
        scale={shadowScale}
        blur={2}
        far={shadowFar}
      />

      {/* Models: GPU Instanced rendering for clusters, fallback to CadModel for singletons */}
      <group ref={assemblyGroupRef} onPointerMissed={handlePointerMissed} onClick={handleAssemblyClick}>
        <InstancedCadAssembly
          components={components}
          assetBaseUrl={assetBaseUrl}
          selectedName={selectedName}
          onSelect={onSelect}
          animationController={animationController}
          visibility={assemblyVisibility}
          renderSingleton={(comp, idx) => (
            <CadModel
              key={`${comp.name}::${idx}`}
              component={comp}
              assetBaseUrl={assetBaseUrl}
              selected={selectedName === comp.name}
              gizmoMode={gizmoMode === "measure" ? "select" : gizmoMode}
              onSelect={onSelect}
              onDraggingGizmoChange={onDraggingGizmoChange}
              onCommitGizmoDelta={onCommitGizmoDelta}
              onFaceTagClick={onFaceTagClick}
              animationController={animationController}
              dark={Boolean(dark)}
              solidPlane={solidPlane}
              wirePlane={wirePlane}
              sectionSplit={Boolean(sectionSplit)}
              showEdges={showEdges}
              ghost={Boolean(ghostCadUnderlay && vtkBuffer)}
              onPickFace={onPickFace}
            />
          )}
        />
      </group>

      {measurePoints.length > 0 && (
        <CadMeasureOverlay
          points={measurePoints}
          mode={measurePoints.length >= 3 ? "angle" : "distance"}
          dark={dark}
          onClear={onClearMeasure}
        />
      )}

      {sectionSplit && solidPlane && (
        <StencilSectionCapQuad
          plane={solidPlane}
          center={sceneBounds.center}
          size={Math.max(12, sceneBounds.radius * 3.2)}
          dark={Boolean(dark)}
        />
      )}

      {showGdt && gdtOverlay && (
        <Gdt3dOverlay payload={gdtOverlay} lift={Math.max(0.45, sceneBounds.radius * 0.35)} dark={Boolean(dark)} />
      )}

      {/* 3D Formal Verification Overlays (Reachability Flowpipes, Clearance Vectors, Lyapunov Barrier Shells) */}
      {showFlowpipe &&
        verificationOverlay?.flowpipes &&
        Object.entries(verificationOverlay.flowpipes).map(([key, segments]) => (
          <ReachabilityTubeOverlay key={`flowpipe_${key}`} segments={segments} />
        ))}

      {showEnsembleTubes &&
        ensembleTubes?.map((tube) => (
          <ReachabilityTubeOverlay
            key={`ensemble_tube_${tube.frameId}`}
            ensembleTube={tube}
            colorMode={ensembleTubeColorMode}
            animationController={animationController}
            onSelectTime={onSelectEnsembleTime}
          />
        ))}

      {showGhostPoses && ghostPoseSamples && ghostPoseSamples.length > 0 && (
        <EnsembleGhostAssembly
          components={components}
          ghostPoseSamples={ghostPoseSamples}
          states={ensembleStates}
          animationController={animationController}
          visible={showGhostPoses}
        />
      )}

      {verificationOverlay?.clearanceHistory && (
        <DynamicClearanceVector
          clearanceHistory={verificationOverlay.clearanceHistory}
          currentTime={animationController?.currentTime ?? 0}
        />
      )}

      {showBarrier && verificationOverlay?.barrierShells && (
        <BarrierShellOverlay shells={verificationOverlay.barrierShells} />
      )}

      {/* 3D Multi-Modal Zonotope Dual Ghost Tolerance Shells, Symmetry Coupling & WAM Reachability Tube */}
      {showZonotopeOverlay && zonotopeWorkbenchState && (
        <ZonotopeCadOverlay
          components={components}
          hypergraphRecord={hypergraphRecord}
          workbenchState={zonotopeWorkbenchState}
          violatingComponents={zonotopeViolatingComponents}
          wamWaypoints={zonotopeWamWaypoints}
          onSelectGroup={onSelectZonotopeGroup}
          onAddOverride={onAddZonotopeOverride}
          onAddConstraint={onAddZonotopeConstraint}
          onChangeCadToleranceFraction={onChangeCadToleranceFraction}
          onChangeWamWaypointRadius={onChangeWamWaypointRadius}
        />
      )}

      {/* CFD Wind-Tunnel Domain & 2:1 Octree AMR Refinement Gizmo */}
      {cfdDomainPreview && (
        <CfdDomainGizmo
          domainMin={cfdDomainPreview.domainMin}
          domainMax={cfdDomainPreview.domainMax}
          refinementBoxes={cfdDomainPreview.refinementBoxes}
          nakedEdgeSegments={nakedEdgeSegments}
        />
      )}

      {/* Interactive 3D Face Boundary Picker (FEA/CFD) */}
      {isPickBoundaryMode && boundaryPickerSurface && onSelectBoundary && (
        <BoundaryPicker
          positions={boundaryPickerSurface.positions}
          indices={boundaryPickerSurface.indices}
          defaultDomain={caeDialect}
          onSelectBoundary={onSelectBoundary}
          clippingPlanes={solidPlane ? [solidPlane] : undefined}
        />
      )}

      {/* 3D Boundary Condition Glyphs (Fixed Clamps, Force Arrows, Inlet Cones, Thermal Badges) */}
      {assignedBcs &&
        assignedBcs.length > 0 &&
        assignedBcs.map((bc) => {
          const isFixed = bc.kind === "fixed_support" || bc.kind === "prescribed_displacement";
          const isForce = bc.kind === "force_load" || bc.kind === "pressure_load";
          const isThermal = bc.kind === "heatflux" || bc.kind === "isothermal";
          const glyphColor = isFixed ? "#2563eb" : isForce ? "#e11d48" : isThermal ? "#d97706" : "#0891b2";
          const glyphScale = Math.max(0.03, sceneBounds.radius * 0.06);
          const dir = new THREE.Vector3(bc.normal[0], bc.normal[1], bc.normal[2]).normalize();
          const quat = new THREE.Quaternion().setFromUnitVectors(
            new THREE.Vector3(0, 1, 0),
            dir.lengthSq() > 0 ? dir : new THREE.Vector3(0, 1, 0),
          );
          return (
            <group key={bc.id} position={bc.worldPos} quaternion={quat}>
              {isFixed ? (
                <mesh>
                  <octahedronGeometry args={[glyphScale * 0.65, 0]} />
                  <meshStandardMaterial
                    color={glyphColor}
                    emissive={glyphColor}
                    emissiveIntensity={0.35}
                    roughness={0.3}
                  />
                </mesh>
              ) : (
                <group>
                  <mesh position={[0, glyphScale * 0.9, 0]}>
                    <cylinderGeometry args={[glyphScale * 0.16, glyphScale * 0.16, glyphScale * 1.4, 10]} />
                    <meshStandardMaterial color={glyphColor} emissive={glyphColor} emissiveIntensity={0.3} />
                  </mesh>
                  <mesh position={[0, glyphScale * 1.8, 0]}>
                    <coneGeometry args={[glyphScale * 0.42, glyphScale * 0.75, 12]} />
                    <meshStandardMaterial color={glyphColor} emissive={glyphColor} emissiveIntensity={0.35} />
                  </mesh>
                </group>
              )}
            </group>
          );
        })}

      {/* CFD & FEA Contour / Vector rendering */}
      {vtkBuffer && (
        <VtkRenderer
          vtkBuffer={vtkBuffer}
          opacity={0.85}
          activeField={activeCaeField}
          showVectors={showCaeVectors}
          showStreamlines={showCaeStreamlines}
          deformationScale={deformationScale}
          animateDeformation={animateDeformation}
          animateFlow={animateFlow}
          isoSurfaceEnabled={isoSurfaceEnabled}
          isoThreshold={isoThreshold}
          slicePlane={slicePlane}
          onProbePoint={onProbePoint}
          timestepFrames={caeTimestepFrames && caeTimestepFrames.length > 0 ? caeTimestepFrames : undefined}
          activeFrameIndex={activeVtkFrame}
          colormap={caeColormap}
          logScale={caeLogScale}
        />
      )}

      {/* GPU Fluid Jet / Siphon Plume (single draw call, XR particle-budgeted) */}
      {jetPlume && <JetPlumeRenderer {...jetPlume} isInXr={isInXr} />}

      {/* Cavity Ambient Occlusion (SSAO) — disabled during WebXR stereo rendering */}
      {!isInXr && <StudioSsaoPass enabled={Boolean(enableSsao)} />}

      {calloutPins && calloutPins.length > 0 && (
        <CalloutLabels3D
          pins={calloutPins}
          visible={true}
          mode={isInXr || isPcbScene ? "sprite" : "dom"}
          dark={dark}
          distanceFactor={isPcbScene ? null : 2.6}
          sizeAttenuation={!isPcbScene}
        />
      )}

      {/* Controls — unmounted during WebXR so OrbitControls never fights headset pose */}
      {!isInXr && (
        <OrbitControls
          ref={controlsRef}
          makeDefault
          enabled={!isDraggingGizmo}
          enableDamping
          dampingFactor={0.1}
          autoRotate={Boolean(autoTurntable) && !tourPlaying}
          autoRotateSpeed={1.6}
          onStart={() => {
            if (!tourIsWritingCameraRef.current) {
              userHasInteractedRef.current = true;
              onUserCameraInteract?.();
            }
          }}
          onChange={() => dispatchCameraSync(false)}
          onEnd={() => dispatchCameraSync(true)}
          touches={
            touchScrollPassThrough
              ? { ONE: undefined as unknown as THREE.TOUCH, TWO: THREE.TOUCH.DOLLY_PAN }
              : undefined
          }
        />
      )}

      {/* Gizmo — unmounted during WebXR so secondary Hud pass never fights stereo framebuffer */}
      {!isInXr && (
        <GizmoHelper
          alignment="bottom-right"
          margin={[(fitInsets?.right ?? 0) + (fitInsets ? 52 : 60), (fitInsets?.bottom ?? 0) + (fitInsets ? 52 : 60)]}
        >
          <GizmoViewport labelColor="white" axisHeadScale={1} />
        </GizmoHelper>
      )}
    </>
  );
}

/** Safe wrapper subscribing to WebXR session state only when mounted inside `<XR>`. */
export function XrSceneContentsBridge(props: Omit<SceneContentsProps, "isInXr">) {
  const isInXr = useXR((s) => Boolean(s.session));
  return <SceneContents {...props} isInXr={isInXr} />;
}
