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

  // Parallel-transport variable-radius Fresnel tube for segment-based reachability flowpipes
  const { legacyGeometry, legacyCenterline, legacyMaterial } = useMemo(() => {
    if (!visible || ensembleTube || !resolvedSegments || resolvedSegments.length < 2) {
      return { legacyGeometry: null, legacyCenterline: null, legacyMaterial: null };
    }

    // Deduplicate clustered hover points so Frenet/parallel-transport frames never fold or crumple
    const filtered: ReachabilityTubeSegment[] = [resolvedSegments[0]!];
    for (let i = 1; i < resolvedSegments.length; i++) {
      const prev = filtered[filtered.length - 1]!;
      const cur = resolvedSegments[i]!;
      const dist = Math.hypot(
        cur.center[0] - prev.center[0],
        cur.center[1] - prev.center[1],
        cur.center[2] - prev.center[2],
      );
      if (dist >= 0.008) {
        filtered.push(cur);
      } else if (i === resolvedSegments.length - 1 && dist >= 0.002) {
        filtered.push(cur);
      } else {
        // Preserve worst-case radius & robustness across clustered hover frames
        filtered[filtered.length - 1] = {
          ...prev,
          radii: [
            Math.max(prev.radii[0], cur.radii[0]),
            Math.max(prev.radii[1], cur.radii[1]),
            Math.max(prev.radii[2], cur.radii[2]),
          ],
          robustness: Math.min(prev.robustness ?? 1.0, cur.robustness ?? 1.0),
        };
      }
    }

    if (filtered.length < 2) {
      return { legacyGeometry: null, legacyCenterline: null, legacyMaterial: null };
    }

    const nSlices = filtered.length;
    const radialSegments = 16;
    const vertCount = nSlices * radialSegments;
    const positions = new Float32Array(vertCount * 3);
    const normals = new Float32Array(vertCount * 3);
    const colors = new Float32Array(vertCount * 3);
    const indices = new Uint32Array((nSlices - 1) * radialSegments * 6);
    const centerPositions = new Float32Array(nSlices * 3);

    const safeColor = new THREE.Color("#22d3ee");
    const warnColor = new THREE.Color("#f59e0b");
    const violColor = new THREE.Color("#ef4444");

    const tangents: THREE.Vector3[] = [];
    for (let i = 0; i < nSlices; i++) {
      const pPrev = filtered[Math.max(0, i - 1)]!.center;
      const pNext = filtered[Math.min(nSlices - 1, i + 1)]!.center;
      const t = new THREE.Vector3(pNext[0] - pPrev[0], pNext[1] - pPrev[1], pNext[2] - pPrev[2]);
      if (t.lengthSq() < 1e-10) t.set(0, 1, 0);
      else t.normalize();
      tangents.push(t);
    }

    // Parallel-transport frame initialization
    const t0 = tangents[0]!;
    const refUp = Math.abs(t0.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    let normalVec = new THREE.Vector3().crossVectors(t0, refUp).normalize();
    let binormalVec = new THREE.Vector3().crossVectors(t0, normalVec).normalize();

    for (let i = 0; i < nSlices; i++) {
      const seg = filtered[i]!;
      const ti = tangents[i]!;
      if (i > 0) {
        const tPrev = tangents[i - 1]!;
        const rotAxis = new THREE.Vector3().crossVectors(tPrev, ti);
        const sinA = rotAxis.length();
        if (sinA > 1e-6) {
          rotAxis.divideScalar(sinA);
          const cosA = THREE.MathUtils.clamp(tPrev.dot(ti), -1, 1);
          const angle = Math.atan2(sinA, cosA);
          normalVec = normalVec.clone().applyAxisAngle(rotAxis, angle).normalize();
        }
        normalVec.addScaledVector(ti, -normalVec.dot(ti)).normalize();
        binormalVec = new THREE.Vector3().crossVectors(ti, normalVec).normalize();
      }

      centerPositions[i * 3] = seg.center[0];
      centerPositions[i * 3 + 1] = seg.center[1];
      centerPositions[i * 3 + 2] = seg.center[2];

      const rRaw = (seg.radii[0] + seg.radii[1] + seg.radii[2]) / 3;
      const radius = baseRadius !== undefined ? Math.max(baseRadius, rRaw) : Math.max(0.004, Math.min(0.08, rRaw));
      const rho = seg.robustness ?? 1.0;
      const col = rho < 0 ? violColor : rho < 0.012 ? warnColor : safeColor;

      for (let j = 0; j < radialSegments; j++) {
        const theta = (j / radialSegments) * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        const nx = normalVec.x * cosT + binormalVec.x * sinT;
        const ny = normalVec.y * cosT + binormalVec.y * sinT;
        const nz = normalVec.z * cosT + binormalVec.z * sinT;
        const vIdx = (i * radialSegments + j) * 3;
        positions[vIdx] = seg.center[0] + nx * radius;
        positions[vIdx + 1] = seg.center[1] + ny * radius;
        positions[vIdx + 2] = seg.center[2] + nz * radius;
        normals[vIdx] = nx;
        normals[vIdx + 1] = ny;
        normals[vIdx + 2] = nz;
        colors[vIdx] = col.r;
        colors[vIdx + 1] = col.g;
        colors[vIdx + 2] = col.b;
      }
    }

    let idxPtr = 0;
    for (let i = 0; i < nSlices - 1; i++) {
      const rowA = i * radialSegments;
      const rowB = (i + 1) * radialSegments;
      for (let j = 0; j < radialSegments; j++) {
        const jNext = (j + 1) % radialSegments;
        const a = rowA + j;
        const b = rowA + jNext;
        const c = rowB + jNext;
        const d = rowB + j;
        indices[idxPtr++] = a;
        indices[idxPtr++] = b;
        indices[idxPtr++] = c;
        indices[idxPtr++] = a;
        indices[idxPtr++] = c;
        indices[idxPtr++] = d;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeBoundingSphere();

    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute("position", new THREE.BufferAttribute(centerPositions, 3));
    const hasViolation = filtered.some((s) => (s.robustness ?? 1.0) < 0);
    const lineMat = new THREE.LineBasicMaterial({
      color: color ?? (hasViolation ? "#f87171" : "#38bdf8"),
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
    });
    const lineObj = new THREE.Line(lineGeo, lineMat);
    lineObj.renderOrder = 12;

    const fresnelMat = createFresnelMaterial(Math.min(0.14, opacity * 0.32), 0.46, color);

    return { legacyGeometry: geo, legacyCenterline: lineObj, legacyMaterial: fresnelMat };
  }, [resolvedSegments, ensembleTube, visible, baseRadius, color, opacity]);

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
      legacyCenterline?.geometry.dispose();
      (legacyCenterline?.material as THREE.Material | undefined)?.dispose();
      legacyMaterial?.dispose();
    };
  }, [legacyGeometry, legacyCenterline, legacyMaterial]);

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

  if (!legacyGeometry || !legacyMaterial) return null;

  return (
    <group name="reachability-flowpipe">
      <mesh geometry={legacyGeometry} material={legacyMaterial} renderOrder={10} />
      {legacyCenterline && <primitive object={legacyCenterline} />}
    </group>
  );
};
