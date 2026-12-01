// SPDX-License-Identifier: AGPL-3.0-or-later

import { useFrame } from "@react-three/fiber";
import React, { useRef } from "react";
import * as THREE from "three";

export type GCodeLineObject = THREE.Line | THREE.LineSegments;

export function isGCodeLineObject(obj: THREE.Object3D): obj is GCodeLineObject {
  return (obj as THREE.Line).isLine === true || (obj as THREE.LineSegments).isLineSegments === true;
}

export interface AnimatedGCodeProps {
  object: THREE.Group;
  isPlaying: boolean;
  speed?: number | undefined;
  progressRef: React.MutableRefObject<number>;
  onProgressUpdate: (val: number) => void;
  onCompleted?: (() => void) | undefined;
  showSpindle?: boolean | undefined;
}

/**
 * Shared React-Three-Fiber component that animates G-Code toolpath draw ranges
 * and optionally renders a moving CNC spindle indicator at the active tip.
 */
export function AnimatedGCode({
  object,
  isPlaying,
  speed = 1,
  progressRef,
  onProgressUpdate,
  onCompleted,
  showSpindle = false,
}: AnimatedGCodeProps) {
  const lastUpdateRef = useRef(0);
  const spindleRef = useRef<THREE.Group>(null);
  const spindlePos = useRef(new THREE.Vector3());

  useFrame((_state, delta) => {
    if (isPlaying) {
      // 20 seconds for full animation at 1x
      progressRef.current += delta * 0.05 * speed;
      if (progressRef.current >= 1) {
        progressRef.current = 1;
        onCompleted?.();
      }

      // Throttle state updates to avoid excessive re-renders (e.g., 10 times a second)
      const now = performance.now();
      if (now - lastUpdateRef.current > 100) {
        onProgressUpdate(progressRef.current);
        lastUpdateRef.current = now;
      }
    }

    let totalVertices = 0;
    object.traverse((child: THREE.Object3D) => {
      if (isGCodeLineObject(child) && child.geometry?.attributes?.position) {
        totalVertices += child.geometry.attributes.position.count;
      }
    });

    let currentVertices = Math.floor(totalVertices * progressRef.current);
    let foundSpindlePos = false;

    object.traverse((child: THREE.Object3D) => {
      if (isGCodeLineObject(child) && child.geometry?.attributes?.position) {
        const count = child.geometry.attributes.position.count;
        if (currentVertices >= count) {
          child.geometry.setDrawRange(0, count);
          currentVertices -= count;

          if (showSpindle && currentVertices === 0 && !foundSpindlePos) {
            const attr = child.geometry.attributes.position;
            spindlePos.current.fromBufferAttribute(attr, count - 1);
            child.updateWorldMatrix(true, false);
            spindlePos.current.applyMatrix4(child.matrixWorld);
            foundSpindlePos = true;
          }
        } else if (currentVertices > 0) {
          child.geometry.setDrawRange(0, currentVertices);
          if (showSpindle && !foundSpindlePos) {
            const attr = child.geometry.attributes.position;
            spindlePos.current.fromBufferAttribute(attr, currentVertices - 1);
            child.updateWorldMatrix(true, false);
            spindlePos.current.applyMatrix4(child.matrixWorld);
            foundSpindlePos = true;
          }
          currentVertices = 0;
        } else {
          child.geometry.setDrawRange(0, 0);
        }
      }
    });

    if (showSpindle && foundSpindlePos && spindleRef.current) {
      spindleRef.current.position.copy(spindlePos.current);
    }
  });

  if (!showSpindle) {
    return <primitive object={object} />;
  }

  return (
    <>
      <primitive object={object} />
      <group ref={spindleRef}>
        <mesh rotation={[Math.PI, 0, 0]} position={[0, 2, 0]}>
          <coneGeometry args={[0.5, 4, 16]} />
          <meshStandardMaterial color="#e74c3c" metalness={0.8} roughness={0.2} />
        </mesh>
        <mesh rotation={[0, 0, 0]} position={[0, 6, 0]}>
          <cylinderGeometry args={[1.5, 1.5, 4, 16]} />
          <meshStandardMaterial color="#7f8c8d" metalness={0.9} roughness={0.1} />
        </mesh>
      </group>
    </>
  );
}
