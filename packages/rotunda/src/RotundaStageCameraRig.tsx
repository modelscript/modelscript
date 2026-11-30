// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getCameraTourStopArrivalTime,
  getCameraTourTotalDuration,
  sampleCameraTour,
  type CameraTour,
} from "@modelscript/cad-viewer/camera-tour.js";
import { OrbitControls } from "@react-three/drei";
import { useFrame, useThree } from "@react-three/fiber";
import React, { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { OrbitControls as OrbitControlsImpl } from "three-stdlib";
import type { RotundaActiveView, RotundaScaleMode } from "./types.js";

export interface RotundaStageCameraPose {
  readonly position: [number, number, number];
  readonly target: [number, number, number];
}

/**
 * Resolves the canonical desktop vantage point for each 1:1 VR spatial stage,
 * gently pulling back and shifting slightly right when the right-docked Split Code
 * companion wing is open alongside a non-Code stage.
 */
export function resolveStageCameraPose(
  activeView: RotundaActiveView,
  scaleMode: RotundaScaleMode,
  splitCodeOpen: boolean,
): RotundaStageCameraPose {
  const withSplit = splitCodeOpen && activeView !== "code";
  const splitOffsetX = withSplit ? 0.34 : 0;
  const splitPullBackZ = withSplit ? 0.62 : 0;

  switch (activeView) {
    case "diagram":
      return {
        position: [splitOffsetX, 1.54, 0.72 + splitPullBackZ],
        target: [splitOffsetX, 1.4, -1.05],
      };
    case "simulation":
      return {
        position: [splitOffsetX, 1.52, 0.48 + splitPullBackZ],
        target: [splitOffsetX, 1.48, -1.32],
      };
    case "inspector":
      return {
        position: [splitOffsetX, 1.5, 0.42 + splitPullBackZ],
        target: [splitOffsetX, 1.46, -1.22],
      };
    case "code":
      return {
        position: [0, 1.5, 0.28],
        target: [0, 1.46, -1.16],
      };
    case "3d":
    default: {
      const isHero = scaleMode === "hero";
      return {
        position: [splitOffsetX, isHero ? 1.68 : 1.56, (isHero ? 0.72 : 0.62) + splitPullBackZ],
        target: [splitOffsetX, isHero ? 1.4 : 1.24, isHero ? -2.55 : -1.65],
      };
    }
  }
}

export interface RotundaStageCameraRigProps {
  activeView: RotundaActiveView;
  scaleMode: RotundaScaleMode;
  splitCodeOpen: boolean;
  enabled: boolean;
  cameraTour?: CameraTour | null | undefined;
  tourPlaying?: boolean | undefined;
  tourSpeed?: number | undefined;
  tourLoop?: boolean | undefined;
  tourReducedMotion?: boolean | undefined;
  tourSeekRequest?: { stopIndex: number; nonce: number } | null | undefined;
  onTourStopChange?: ((stopIndex: number) => void) | undefined;
  onTourFinish?: (() => void) | undefined;
  onUserTourInterrupt?: (() => void) | undefined;
}

/**
 * Desktop 3D orbit rig that smoothly transitions camera & target whenever the
 * user switches VR stages (`diagram`, `3d`, `simulation`, `inspector`, `code`)
 * or toggles Split Code, while supporting structure-driven camera flythroughs
 * and immediately yielding to manual mouse drags.
 */
export const RotundaStageCameraRig: React.FC<RotundaStageCameraRigProps> = ({
  activeView,
  scaleMode,
  splitCodeOpen,
  enabled,
  cameraTour = null,
  tourPlaying = false,
  tourSpeed = 1,
  tourLoop,
  tourReducedMotion = false,
  tourSeekRequest = null,
  onTourStopChange,
  onTourFinish,
  onUserTourInterrupt,
}) => {
  const controlsRef = useRef<OrbitControlsImpl | null>(null);
  const { camera } = useThree();

  const desiredPose = useMemo(
    () => resolveStageCameraPose(activeView, scaleMode, splitCodeOpen),
    [activeView, scaleMode, splitCodeOpen],
  );

  const desiredPosVec = useMemo(() => new THREE.Vector3(...desiredPose.position), [desiredPose]);
  const desiredTargetVec = useMemo(() => new THREE.Vector3(...desiredPose.target), [desiredPose]);

  const isTransitioningRef = useRef(false);
  const isUserInteractingRef = useRef(false);
  const prevPoseKeyRef = useRef<string | null>(null);
  const tourElapsedRef = useRef(0);
  const lastReportedStopRef = useRef(-1);
  const tourIsWritingRef = useRef(false);
  const prevTourIdRef = useRef<string | null>(null);
  const prevTourPlayingRef = useRef(false);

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
      isTransitioningRef.current = false;
    }
  }, [tourPlaying, cameraTour, tourLoop]);

  useEffect(() => {
    if (!tourSeekRequest || !cameraTour || cameraTour.stops.length === 0 || activeView !== "3d") return;
    const idx = Math.max(0, Math.min(cameraTour.stops.length - 1, tourSeekRequest.stopIndex));
    tourElapsedRef.current = getCameraTourStopArrivalTime(cameraTour, idx, tourLoop);
    lastReportedStopRef.current = idx;
    const stop = cameraTour.stops[idx];
    const ctrl = controlsRef.current;
    if (!stop) return;
    tourIsWritingRef.current = true;
    try {
      camera.position.set(stop.position[0], stop.position[1], stop.position[2]);
      if (ctrl?.target) {
        ctrl.target.set(stop.target[0], stop.target[1], stop.target[2]);
        ctrl.update();
      } else {
        camera.lookAt(stop.target[0], stop.target[1], stop.target[2]);
      }
      isTransitioningRef.current = false;
    } finally {
      tourIsWritingRef.current = false;
    }
  }, [tourSeekRequest, cameraTour, tourLoop, activeView, camera]);

  useEffect(() => {
    const key = `${activeView}|${scaleMode}|${splitCodeOpen ? 1 : 0}`;
    if (prevPoseKeyRef.current === null) {
      // Snap cleanly on initial mount (unless starting directly in an active 3D tour)
      if (!tourPlaying || activeView !== "3d" || !cameraTour || cameraTour.stops.length === 0) {
        camera.position.copy(desiredPosVec);
        if (controlsRef.current) {
          controlsRef.current.target.copy(desiredTargetVec);
          controlsRef.current.update();
        }
      }
      prevPoseKeyRef.current = key;
      return;
    }
    if (prevPoseKeyRef.current !== key) {
      prevPoseKeyRef.current = key;
      if (!tourPlaying || activeView !== "3d") {
        isTransitioningRef.current = true;
      }
    }
  }, [activeView, scaleMode, splitCodeOpen, camera, desiredPosVec, desiredTargetVec, tourPlaying, cameraTour]);

  useFrame((_state, rawDelta) => {
    const ctrl = controlsRef.current;
    if (!ctrl?.target) return;

    if (tourPlaying && activeView === "3d" && cameraTour && cameraTour.stops.length > 0) {
      const speedMul = Number.isFinite(tourSpeed) && tourSpeed > 0 ? tourSpeed : 1;
      tourElapsedRef.current += Math.min(rawDelta, 0.05) * speedMul;
      const sample = sampleCameraTour(cameraTour, tourElapsedRef.current, tourLoop, tourReducedMotion);
      if (sample) {
        tourIsWritingRef.current = true;
        try {
          camera.position.set(sample.position[0], sample.position[1], sample.position[2]);
          ctrl.target.set(sample.target[0], sample.target[1], sample.target[2]);
          ctrl.update();
        } finally {
          tourIsWritingRef.current = false;
        }
        if (sample.activeStopIndex !== lastReportedStopRef.current) {
          lastReportedStopRef.current = sample.activeStopIndex;
          onTourStopChange?.(sample.activeStopIndex);
        }
        if (sample.finished) {
          onTourFinish?.();
        }
      }
      return;
    }

    if (!isTransitioningRef.current || isUserInteractingRef.current) return;

    const dt = Math.min(rawDelta, 0.05);
    const alpha = 1 - Math.exp(-dt * 8.5);

    camera.position.lerp(desiredPosVec, alpha);
    ctrl.target.lerp(desiredTargetVec, alpha);
    ctrl.update();

    if (camera.position.distanceTo(desiredPosVec) < 0.008 && ctrl.target.distanceTo(desiredTargetVec) < 0.008) {
      camera.position.copy(desiredPosVec);
      ctrl.target.copy(desiredTargetVec);
      ctrl.update();
      isTransitioningRef.current = false;
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enabled={enabled}
      target={desiredPose.target}
      minDistance={0.7}
      maxDistance={7.5}
      maxPolarAngle={Math.PI * 0.495}
      enableDamping
      dampingFactor={0.08}
      onStart={() => {
        if (!tourIsWritingRef.current) {
          isUserInteractingRef.current = true;
          isTransitioningRef.current = false;
          onUserTourInterrupt?.();
        }
      }}
      onEnd={() => {
        isUserInteractingRef.current = false;
      }}
    />
  );
};
