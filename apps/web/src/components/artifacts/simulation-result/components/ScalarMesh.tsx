// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ThreeEvent } from "@react-three/fiber";
import React, { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { COLORMAP_FRAGMENT_SHADER, COLORMAP_VERTEX_SHADER, computeScaledScalar } from "../../../../util/colormap";
import type { SpatialPin } from "../types";

export interface ScalarMeshNormTransform {
  center: [number, number, number];
  scale: number;
}

export interface ScalarMeshProbeData {
  point: [number, number, number];
  physicalPoint: [number, number, number];
  value: number;
}

export interface ScalarMeshProps {
  geometry: THREE.BufferGeometry;
  scalarData: Float32Array;
  scalarMin: number;
  scalarMax: number;
  colormapTexture: THREE.DataTexture;
  displacementData: Float32Array | null;
  displacementScale: number;
  loadFactor: number;
  onPinCreated?: ((pin: SpatialPin) => void) | undefined;
  activeField: string;
  isWireframe?: boolean | undefined;
  onProbePoint?: ((data: ScalarMeshProbeData | null) => void) | undefined;
  clipPlane?: [number, number, number, number] | null | undefined;
  normTransform?: ScalarMeshNormTransform | undefined;
}

export const ScalarMesh: React.FC<ScalarMeshProps> = ({
  geometry,
  scalarData,
  scalarMin,
  scalarMax,
  colormapTexture,
  displacementData,
  displacementScale,
  loadFactor,
  onPinCreated,
  activeField,
  isWireframe = false,
  onProbePoint,
  clipPlane = null,
  normTransform = { center: [0, 0, 0], scale: 1 },
}) => {
  const meshRef = useRef<THREE.Mesh>(null);
  const probeScratch = useMemo(
    () => ({
      localPt: new THREE.Vector3(),
      vA: new THREE.Vector3(),
      vB: new THREE.Vector3(),
      vC: new THREE.Vector3(),
      bary: new THREE.Vector3(),
      pA: new THREE.Vector3(),
      pB: new THREE.Vector3(),
      pC: new THREE.Vector3(),
    }),
    [],
  );

  const material = useMemo(() => {
    return new THREE.ShaderMaterial({
      vertexShader: COLORMAP_VERTEX_SHADER,
      fragmentShader: COLORMAP_FRAGMENT_SHADER,
      uniforms: {
        colormap: { value: colormapTexture },
        scalarMin: { value: scalarMin },
        scalarMax: { value: scalarMax },
        opacity: { value: 1.0 },
        loadFactor: { value: loadFactor / 100.0 },
        clipPlane: {
          value: clipPlane
            ? new THREE.Vector4(clipPlane[0], clipPlane[1], clipPlane[2], clipPlane[3])
            : new THREE.Vector4(0, 0, -1, 0),
        },
        clipEnabled: { value: clipPlane ? 1.0 : 0.0 },
      },
      side: THREE.DoubleSide,
      transparent: false,
      wireframe: Boolean(isWireframe),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colormapTexture, scalarMin, scalarMax, isWireframe]);

  // Update the scalar attribute on the geometry
  const displayGeometry = useMemo(() => {
    const geo = geometry.clone();

    // Set scalar attribute
    geo.setAttribute("scalar", new THREE.Float32BufferAttribute(scalarData, 1));

    // Apply displacement if available
    if (displacementData && displacementScale > 0) {
      const positions = geo.getAttribute("position");
      const posArray = (positions as THREE.BufferAttribute).array as Float32Array;
      const newPositions = new Float32Array(posArray.length);

      for (let i = 0; i < posArray.length / 3; i++) {
        if (displacementData.length === posArray.length) {
          // 3D vector displacement
          newPositions[i * 3] = posArray[i * 3]! + displacementData[i * 3]! * displacementScale;
          newPositions[i * 3 + 1] = posArray[i * 3 + 1]! + displacementData[i * 3 + 1]! * displacementScale;
          newPositions[i * 3 + 2] = posArray[i * 3 + 2]! + displacementData[i * 3 + 2]! * displacementScale;
        } else if (displacementData.length > i) {
          // Scalar displacement: apply along the normal (approximated as Z)
          newPositions[i * 3] = posArray[i * 3]!;
          newPositions[i * 3 + 1] = posArray[i * 3 + 1]!;
          newPositions[i * 3 + 2] = posArray[i * 3 + 2]! + displacementData[i]! * displacementScale;
        } else {
          newPositions[i * 3] = posArray[i * 3]!;
          newPositions[i * 3 + 1] = posArray[i * 3 + 1]!;
          newPositions[i * 3 + 2] = posArray[i * 3 + 2]!;
        }
      }
      geo.setAttribute("position", new THREE.Float32BufferAttribute(newPositions, 3));
      geo.computeVertexNormals();
    }

    return geo;
  }, [geometry, scalarData, displacementData, displacementScale]);

  // Clean up WebGL resources when displayGeometry or material changes or unmounts
  useEffect(() => {
    return () => {
      displayGeometry.dispose();
    };
  }, [displayGeometry]);

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  // Update uniforms when they change
  useEffect(() => {
    const mat = meshRef.current?.material as THREE.ShaderMaterial | undefined;
    if (mat && mat.uniforms) {
      if (mat.uniforms.scalarMin) mat.uniforms.scalarMin.value = scalarMin;
      if (mat.uniforms.scalarMax) mat.uniforms.scalarMax.value = scalarMax;
      if (mat.uniforms.colormap) mat.uniforms.colormap.value = colormapTexture;
      if (mat.uniforms.loadFactor) mat.uniforms.loadFactor.value = loadFactor / 100.0;
      if (mat.uniforms.clipPlane) {
        if (clipPlane) {
          mat.uniforms.clipPlane.value.set(clipPlane[0], clipPlane[1], clipPlane[2], clipPlane[3]);
        }
      }
      if (mat.uniforms.clipEnabled) {
        mat.uniforms.clipEnabled.value = clipPlane ? 1.0 : 0.0;
      }
      mat.needsUpdate = true;
    }
  }, [scalarMin, scalarMax, colormapTexture, loadFactor, clipPlane]);

  const sampleBarycentricHit = (e: ThreeEvent<MouseEvent | PointerEvent>) => {
    const { localPt, vA, vB, vC, bary, pA, pB, pC } = probeScratch;
    localPt.copy(e.point);
    if (e.object && typeof e.object.worldToLocal === "function") {
      e.object.worldToLocal(localPt);
    }

    const dispPosAttr = displayGeometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    const basePosAttr = geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    let rawScalar = 0;
    let normX = localPt.x;
    let normY = localPt.y;
    let normZ = localPt.z;

    if (e.face && dispPosAttr) {
      const { a, b, c } = e.face;
      vA.fromBufferAttribute(dispPosAttr, a);
      vB.fromBufferAttribute(dispPosAttr, b);
      vC.fromBufferAttribute(dispPosAttr, c);

      const sa = scalarData[a] ?? 0;
      const sb = scalarData[b] ?? 0;
      const sc = scalarData[c] ?? 0;

      if (THREE.Triangle.getBarycoord(localPt, vA, vB, vC, bary)) {
        if (Number.isFinite(sa) && Number.isFinite(sb) && Number.isFinite(sc)) {
          rawScalar = bary.x * sa + bary.y * sb + bary.z * sc;
        } else {
          rawScalar = Number.isFinite(sa) ? sa : Number.isFinite(sb) ? sb : sc;
        }
        if (basePosAttr) {
          pA.fromBufferAttribute(basePosAttr, a);
          pB.fromBufferAttribute(basePosAttr, b);
          pC.fromBufferAttribute(basePosAttr, c);
          normX = bary.x * pA.x + bary.y * pB.x + bary.z * pC.x;
          normY = bary.x * pA.y + bary.y * pB.y + bary.z * pC.y;
          normZ = bary.x * pA.z + bary.y * pB.z + bary.z * pC.z;
        }
      } else {
        rawScalar = sa;
      }
    }

    const invScale = normTransform.scale > 1e-12 ? 1 / normTransform.scale : 1;
    const physicalPoint: [number, number, number] = [
      normX * invScale + normTransform.center[0],
      normY * invScale + normTransform.center[1],
      normZ * invScale + normTransform.center[2],
    ];
    const scalarValue = computeScaledScalar(rawScalar, scalarMin, scalarMax, loadFactor / 100.0);
    return { scalarValue, physicalPoint };
  };

  // Handle double click for spatial pinning
  const handleDoubleClick = (e: ThreeEvent<MouseEvent>) => {
    e.stopPropagation();
    const { scalarValue } = sampleBarycentricHit(e);

    // Determine camera target (simplified: look directly along the ray from camera to point)
    const cameraTarget = [e.point.x, e.point.y, e.point.z] as [number, number, number];

    const pin: SpatialPin = {
      worldPosition: [e.point.x, e.point.y, e.point.z],
      cameraPosition: [e.camera.position.x, e.camera.position.y, e.camera.position.z],
      cameraTarget,
      fieldName: activeField,
      scalarValue,
    };

    if (onPinCreated) {
      onPinCreated(pin);
    }
  };

  const handlePointerMove = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    const { scalarValue, physicalPoint } = sampleBarycentricHit(e);
    onProbePoint?.({
      point: [e.point.x, e.point.y, e.point.z],
      physicalPoint,
      value: scalarValue,
    });
  };

  const handlePointerOut = () => {
    onProbePoint?.(null);
  };

  return (
    <mesh
      ref={meshRef}
      geometry={displayGeometry}
      material={material}
      onDoubleClick={handleDoubleClick}
      onPointerMove={handlePointerMove}
      onPointerOut={handlePointerOut}
    />
  );
};
