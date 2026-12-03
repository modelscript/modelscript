// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ReachabilityTubeSegment } from "@modelscript/cad";
import type { Ensemble3DTube } from "@modelscript/simulate";
import { useFrame, type ThreeEvent } from "@react-three/fiber";
import React, { useCallback, useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { AnimationController } from "./animation-controller";
import { oddTubeToReachabilitySegments, type OddReachabilityTubeStepLike } from "./odd-reachability-adapter";
import {
  buildAnisotropicTubeMeshData,
  buildSweptRibbonMeshData,
  sampleTubeCrossSectionRing,
  type AnisotropicTubeMeshData,
  type EnsembleTubeColorMode,
} from "./zonotope-3d-geometry";

export interface ReachabilityTubeOverlayProps {
  segments?: ReachabilityTubeSegment[] | undefined;
  oddTube?: readonly OddReachabilityTubeStepLike[] | undefined;
  ensembleTube?: Ensemble3DTube | undefined;
  colorMode?: EnsembleTubeColorMode | undefined;
  animationController?: AnimationController | null | undefined;
  onSelectTime?: ((time: number) => void) | undefined;
  color?: string | undefined;
  opacity?: number | undefined;
  visible?: boolean | undefined;
  /** Minimum radius for the tube */
  baseRadius?: number | undefined;
}

const FRESNEL_VERT_SHADER = /* glsl */ `
  varying vec3 vNormalView;
  varying vec3 vViewDir;
  varying vec3 vColor;
  attribute vec3 color;

  void main() {
    vColor = color;
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormalView = normalize(normalMatrix * normal);
    vViewDir = normalize(-mvPos.xyz);
    gl_Position = projectionMatrix * mvPos;
  }
`;

const FRESNEL_FRAG_SHADER = /* glsl */ `
  uniform float uBaseOpacity;
  uniform float uRimBoost;
  uniform float uHasOverrideColor;
  uniform vec3 uOverrideColor;
  varying vec3 vNormalView;
  varying vec3 vViewDir;
  varying vec3 vColor;

  void main() {
    vec3 n = normalize(vNormalView);
    vec3 v = normalize(vViewDir);
    float ndotv = abs(dot(n, v));
    float fresnel = pow(clamp(1.0 - ndotv, 0.0, 1.0), 2.1);
    float alpha = clamp(uBaseOpacity + uRimBoost * fresnel, 0.04, 0.92);
    vec3 baseCol = mix(vColor, uOverrideColor, uHasOverrideColor);
    vec3 litCol = baseCol * (0.75 + 0.45 * fresnel);
    gl_FragColor = vec4(litCol, alpha);
  }
`;

function meshDataToBufferGeometry(data: AnisotropicTubeMeshData): THREE.BufferGeometry | null {
  if (data.positions.length === 0 || data.indices.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(data.normals, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(data.colors, 3));
  geo.setIndex(new THREE.BufferAttribute(data.indices, 1));
  geo.computeBoundingSphere();
  return geo;
}

function createFresnelMaterial(baseOpacity: number, rimBoost: number, overrideColor?: string): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: FRESNEL_VERT_SHADER,
    fragmentShader: FRESNEL_FRAG_SHADER,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uBaseOpacity: { value: baseOpacity },
      uRimBoost: { value: rimBoost },
      uHasOverrideColor: { value: overrideColor ? 1.0 : 0.0 },
      uOverrideColor: { value: new THREE.Color(overrideColor ?? "#ffffff") },
    },
  });
}

/**
 * ReachabilityTubeOverlay — Renders 3D continuous reachability flowpipes,
 * Monte Carlo anisotropic covariance ellipsoids, and deterministic swept ribbons
 * with Fresnel rim-lit glass shading and a time-scrubbed cross-section ring.
 */
export const ReachabilityTubeOverlay: React.FC<ReachabilityTubeOverlayProps> = ({
  segments,
  oddTube,
  ensembleTube,
  colorMode = "robustness",
  animationController,
  onSelectTime,
  color,
  opacity = 0.45,
  visible = true,
  baseRadius,
}) => {
  const resolvedSegments = useMemo(
    () => segments ?? (oddTube ? oddTubeToReachabilitySegments(oddTube) : undefined),
    [segments, oddTube],
  );

  // Legacy uniform-radius geometry path (when `ensembleTube` is not supplied)
  const legacyGeometry = useMemo(() => {
    if (!visible || ensembleTube || !resolvedSegments || resolvedSegments.length < 2) return null;

    const points = resolvedSegments.map((s) => new THREE.Vector3(s.center[0], s.center[1], s.center[2]));
    const curve = new THREE.CatmullRomCurve3(points);

    let avgRadius = 0.01;
    if (baseRadius !== undefined) {
      avgRadius = baseRadius;
    } else {
      let sum = 0;
      for (const s of resolvedSegments) {
        sum += (s.radii[0] + s.radii[1] + s.radii[2]) / 3;
      }
      avgRadius = Math.max(0.005, sum / resolvedSegments.length);
    }

    const tubularSegments = Math.max(32, resolvedSegments.length * 4);
    const radialSegments = 12;
    const geo = new THREE.TubeGeometry(curve, tubularSegments, avgRadius, radialSegments, false);

    const pos = geo.attributes["position"];
    if (pos) {
      const colors = new Float32Array(pos.count * 3);
      const safeColor = new THREE.Color("#10b981");
      const warnColor = new THREE.Color("#f59e0b");
      const violColor = new THREE.Color("#ef4444");

      for (let i = 0; i < pos.count; i++) {
        const u = Math.min(1.0, Math.max(0.0, i / pos.count));
        const segIdx = Math.min(resolvedSegments.length - 1, Math.floor(u * resolvedSegments.length));
        const rho = resolvedSegments[segIdx]?.robustness ?? 1.0;

        let col = safeColor;
        if (rho < 0) col = violColor;
        else if (rho < 0.2) col = warnColor;

        colors[i * 3] = col.r;
        colors[i * 3 + 1] = col.g;
        colors[i * 3 + 2] = col.b;
      }
      geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    }

    return geo;
  }, [resolvedSegments, ensembleTube, visible, baseRadius]);

  // Ensemble anisotropic outer tube or 1D swept ribbon
  const ensembleOuterGeometry = useMemo(() => {
    if (!visible || !ensembleTube) return null;
    if (ensembleTube.mode === "ribbon" && ensembleTube.ribbonGrid) {
      const ribbonData = buildSweptRibbonMeshData(ensembleTube.ribbonGrid, ensembleTube.robustness);
      return meshDataToBufferGeometry(ribbonData);
    }
    const outerData = buildAnisotropicTubeMeshData(ensembleTube, colorMode, 18, false);
    return meshDataToBufferGeometry(outerData);
  }, [visible, ensembleTube, colorMode]);

  // Optional inner 1-sigma core tube for Monte Carlo ellipsoids
  const ensembleInnerGeometry = useMemo(() => {
    if (!visible || !ensembleTube || ensembleTube.mode !== "ellipsoid-tube" || !ensembleTube.innerRadii) {
      return null;
    }
    const innerData = buildAnisotropicTubeMeshData(ensembleTube, colorMode, 14, true);
    return meshDataToBufferGeometry(innerData);
  }, [visible, ensembleTube, colorMode]);

  // Nominal centerline polyline
  const centerlineLine = useMemo(() => {
    if (!visible || !ensembleTube || ensembleTube.centers.length < 6) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(ensembleTube.centers), 3));
    const mat = new THREE.LineBasicMaterial({
      color: color ?? "#e2e8f0",
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
    });
    const obj = new THREE.Line(geo, mat);
    obj.renderOrder = 12;
    return obj;
  }, [visible, ensembleTube, color]);

  // Time-scrubbed cross-section ring updated in useFrame without React re-renders
  const ringSegments = 24;
  const ringGeometry = useMemo(() => {
    if (!visible || !ensembleTube || ensembleTube.mode === "ribbon") return null;
    const geo = new THREE.BufferGeometry();
    const initial = sampleTubeCrossSectionRing(ensembleTube, ensembleTube.times[0] ?? 0, ringSegments);
    geo.setAttribute("position", new THREE.BufferAttribute(initial, 3));
    return geo;
  }, [visible, ensembleTube]);

  const outerMaterial = useMemo(() => {
    if (!ensembleTube) return null;
    return createFresnelMaterial(Math.min(0.22, opacity * 0.45), 0.55, color);
  }, [ensembleTube, opacity, color]);

  const innerMaterial = useMemo(() => {
    if (!ensembleInnerGeometry) return null;
    return createFresnelMaterial(Math.min(0.36, opacity * 0.72), 0.4, color);
  }, [ensembleInnerGeometry, opacity, color]);

  const ringRef = useRef<THREE.LineLoop>(null);
  const lastSampledTimeRef = useRef<number>(-Infinity);

  useFrame(() => {
    if (!visible || !ensembleTube || !ringGeometry || !animationController) return;
    const t = animationController.currentTime;
    if (Math.abs(t - lastSampledTimeRef.current) < 1e-5) return;
    lastSampledTimeRef.current = t;
    const pts = sampleTubeCrossSectionRing(ensembleTube, t, ringSegments);
    const posAttr = ringGeometry.attributes["position"] as THREE.BufferAttribute | undefined;
    if (posAttr) {
      (posAttr.array as Float32Array).set(pts);
      posAttr.needsUpdate = true;
    }
  });

  useEffect(() => {
    return () => {
      legacyGeometry?.dispose();
    };
  }, [legacyGeometry]);

  useEffect(() => {
    return () => {
      ensembleOuterGeometry?.dispose();
    };
  }, [ensembleOuterGeometry]);

  useEffect(() => {
    return () => {
      ensembleInnerGeometry?.dispose();
    };
  }, [ensembleInnerGeometry]);

  useEffect(() => {
    return () => {
      centerlineLine?.geometry.dispose();
      (centerlineLine?.material as THREE.Material | undefined)?.dispose();
    };
  }, [centerlineLine]);

  useEffect(() => {
    return () => {
      ringGeometry?.dispose();
    };
  }, [ringGeometry]);

  useEffect(() => {
    return () => {
      outerMaterial?.dispose();
    };
  }, [outerMaterial]);

  useEffect(() => {
    return () => {
      innerMaterial?.dispose();
    };
  }, [innerMaterial]);

  const handleTubeClick = useCallback(
    (e: ThreeEvent<MouseEvent>) => {
      if (!onSelectTime || !ensembleTube || ensembleTube.times.length === 0) return;
      e.stopPropagation();
      const pt = e.point;
      let bestIdx = 0;
      let bestDist = Infinity;
      const n = Math.min(ensembleTube.times.length, Math.floor(ensembleTube.centers.length / 3));
      for (let i = 0; i < n; i++) {
        const dx = ensembleTube.centers[i * 3]! - pt.x;
        const dy = ensembleTube.centers[i * 3 + 1]! - pt.y;
        const dz = ensembleTube.centers[i * 3 + 2]! - pt.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < bestDist) {
          bestDist = d2;
          bestIdx = i;
        }
      }
      const selectedTime = ensembleTube.times[bestIdx];
      if (selectedTime !== undefined) {
        onSelectTime(selectedTime);
      }
    },
    [onSelectTime, ensembleTube],
  );

  if (!visible) return null;

  if (ensembleTube && ensembleOuterGeometry && outerMaterial) {
    return (
      <group name={`ensemble-tube:${ensembleTube.frameId}`}>
        {ensembleInnerGeometry && innerMaterial && (
          <mesh geometry={ensembleInnerGeometry} material={innerMaterial} renderOrder={10} onClick={handleTubeClick} />
        )}
        <mesh geometry={ensembleOuterGeometry} material={outerMaterial} renderOrder={11} onClick={handleTubeClick} />
        {centerlineLine && <primitive object={centerlineLine} />}
        {ringGeometry && (
          <lineLoop ref={ringRef} geometry={ringGeometry} renderOrder={13}>
            <lineBasicMaterial color="#f59e0b" linewidth={2} depthTest={false} />
          </lineLoop>
        )}
      </group>
    );
  }

  if (!legacyGeometry) return null;

  return (
    <mesh geometry={legacyGeometry} renderOrder={10}>
      <meshStandardMaterial
        {...(color ? { color: new THREE.Color(color) } : {})}
        vertexColors={!color}
        transparent
        opacity={opacity}
        roughness={0.3}
        metalness={0.1}
        side={THREE.DoubleSide}
        depthWrite={false}
      />
    </mesh>
  );
};
