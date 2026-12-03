// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EnsembleResult, GhostPoseSample } from "@modelscript/simulate";
import { useFrame } from "@react-three/fiber";
import type React from "react";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { AnimationController, type AnimationBinding } from "./animation-controller";
import type { CadComponent } from "./cad-viewer-helpers";

export interface EnsembleGhostAssemblyProps {
  components: CadComponent[];
  ghostPoseSamples?: GhostPoseSample[] | undefined;
  states?: string[] | undefined;
  animationController?: AnimationController | null | undefined;
  visible?: boolean | undefined;
  opacity?: number | undefined;
}

function buildGhostGeometryForComponent(comp: CadComponent): THREE.BufferGeometry {
  if (comp.proceduralMesh && comp.proceduralMesh.vertices.length > 0 && comp.proceduralMesh.indices.length > 0) {
    const geo = new THREE.BufferGeometry();
    const verts =
      comp.proceduralMesh.vertices instanceof Float32Array
        ? comp.proceduralMesh.vertices
        : new Float32Array(comp.proceduralMesh.vertices);
    const inds =
      comp.proceduralMesh.indices instanceof Uint32Array
        ? comp.proceduralMesh.indices
        : new Uint32Array(comp.proceduralMesh.indices);
    geo.setAttribute("position", new THREE.BufferAttribute(verts, 3));
    if (comp.proceduralMesh.normals && comp.proceduralMesh.normals.length === verts.length) {
      const norms =
        comp.proceduralMesh.normals instanceof Float32Array
          ? comp.proceduralMesh.normals
          : new Float32Array(comp.proceduralMesh.normals);
      geo.setAttribute("normal", new THREE.BufferAttribute(norms, 3));
    } else {
      geo.computeVertexNormals();
    }
    geo.setIndex(new THREE.BufferAttribute(inds, 1));
    return geo;
  }

  const dims = (comp.sourceMetadata?.dimensions ??
    (comp.defaults?.["dimensions"] as [number, number, number] | undefined) ?? [0.2, 0.2, 0.2]) as [
    number,
    number,
    number,
  ];
  const dx = Math.max(0.03, Math.abs(dims[0] ?? 0.2));
  const dy = Math.max(0.03, Math.abs(dims[1] ?? 0.2));
  const dz = Math.max(0.03, Math.abs(dims[2] ?? 0.2));
  const shape = (comp.shapeType ?? comp.sourceMetadata?.primitiveType ?? "").toLowerCase();

  if (shape.includes("sphere")) {
    return new THREE.SphereGeometry(Math.max(dx, dy, dz) * 0.5, 14, 10);
  }
  if (shape.includes("cylinder") || shape.includes("pipe")) {
    return new THREE.CylinderGeometry(Math.max(dx, dz) * 0.5, Math.max(dx, dz) * 0.5, dy, 14);
  }
  return new THREE.BoxGeometry(dx, dy, dz);
}

interface ComponentGhostEntry {
  componentName: string;
  geometry: THREE.BufferGeometry;
}

/**
 * EnsembleGhostAssembly — Renders up to K translucent articulated robot / multibody
 * ghost poses using `THREE.InstancedMesh`, synced in real time via `AnimationController`
 * inside `useFrame` with zero React re-renders.
 */
export const EnsembleGhostAssembly: React.FC<EnsembleGhostAssemblyProps> = ({
  components,
  ghostPoseSamples,
  states,
  animationController,
  visible = true,
  opacity = 0.24,
}) => {
  const boundComponents = useMemo(() => {
    return components.filter((c) => c.dynamicBindings && c.dynamicBindings.length > 0);
  }, [components]);

  const samples = useMemo(() => (ghostPoseSamples ?? []).slice(0, 8), [ghostPoseSamples]);

  const ghostControllers = useMemo(() => {
    if (!visible || samples.length === 0 || boundComponents.length === 0 || !states || states.length === 0) {
      return [];
    }
    const bindings: AnimationBinding[] = boundComponents.map((c) => ({
      componentName: c.name,
      bindings: (c.dynamicBindings ?? []).map((b) => ({
        property: b.property as AnimationBinding["bindings"][number]["property"],
        index: b.index,
        variable: b.variable,
      })),
      defaults: {
        position: c.cad?.position ?? [0, 0, 0],
        rotation: c.cad?.rotation ?? [0, 0, 0],
        scale: c.cad?.scale ?? [1, 1, 1],
      },
    }));

    return samples.map((sample) => {
      const ctrl = new AnimationController();
      ctrl.setBindings(bindings);
      ctrl.loadTimeseries(sample.t, sample.y, states);
      return { ctrl, sample };
    });
  }, [visible, samples, boundComponents, states]);

  const entries = useMemo<ComponentGhostEntry[]>(() => {
    if (!visible || ghostControllers.length === 0) return [];
    return boundComponents.map((c) => ({
      componentName: c.name,
      geometry: buildGhostGeometryForComponent(c),
    }));
  }, [visible, ghostControllers.length, boundComponents]);

  const material = useMemo(() => {
    return new THREE.MeshStandardMaterial({
      color: "#ffffff",
      transparent: true,
      opacity,
      roughness: 0.4,
      metalness: 0.05,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
  }, [opacity]);

  useEffect(() => {
    return () => {
      for (const e of entries) e.geometry.dispose();
    };
  }, [entries]);

  useEffect(() => {
    return () => {
      material.dispose();
    };
  }, [material]);

  const meshRefs = useRef<Array<THREE.InstancedMesh | null>>([]);
  const tempMat = useMemo(() => new THREE.Matrix4(), []);
  const tempPos = useMemo(() => new THREE.Vector3(), []);
  const tempQuat = useMemo(() => new THREE.Quaternion(), []);
  const tempEuler = useMemo(() => new THREE.Euler(), []);
  const tempScale = useMemo(() => new THREE.Vector3(), []);
  const tempColor = useMemo(() => new THREE.Color(), []);
  const lastTimeRef = useRef<number>(-Infinity);

  useEffect(() => {
    lastTimeRef.current = -Infinity;
    if (ghostControllers.length === 0) return;
    for (let mIdx = 0; mIdx < entries.length; mIdx++) {
      const im = meshRefs.current[mIdx];
      if (!im) continue;
      for (let k = 0; k < ghostControllers.length; k++) {
        const s = ghostControllers[k]!.sample;
        if (s.isCounterexample) {
          tempColor.set("#ef4444");
        } else {
          const frac = ghostControllers.length > 1 ? k / (ghostControllers.length - 1) : 0.5;
          tempColor.setHSL(0.55 - frac * 0.45, 0.85, 0.62);
        }
        im.setColorAt(k, tempColor);
      }
      if (im.instanceColor) im.instanceColor.needsUpdate = true;
    }
  }, [ghostControllers, entries, tempColor]);

  useFrame(() => {
    if (!visible || ghostControllers.length === 0 || entries.length === 0) return;
    const t = animationController?.currentTime ?? 0;
    if (Math.abs(t - lastTimeRef.current) < 1e-5) return;
    lastTimeRef.current = t;

    for (let k = 0; k < ghostControllers.length; k++) {
      const { ctrl } = ghostControllers[k]!;
      ctrl.seek(t);
    }

    for (let mIdx = 0; mIdx < entries.length; mIdx++) {
      const im = meshRefs.current[mIdx];
      const entry = entries[mIdx];
      if (!im || !entry) continue;

      for (let k = 0; k < ghostControllers.length; k++) {
        const tf = ghostControllers[k]!.ctrl.getTransform(entry.componentName);
        tempPos.set(tf.position[0], tf.position[1], tf.position[2]);
        if (tf.quaternion && tf.quaternion.length === 4) {
          tempQuat.set(tf.quaternion[0], tf.quaternion[1], tf.quaternion[2], tf.quaternion[3]);
        } else {
          tempEuler.set(
            (tf.rotation[0] * Math.PI) / 180,
            (tf.rotation[1] * Math.PI) / 180,
            (tf.rotation[2] * Math.PI) / 180,
          );
          tempQuat.setFromEuler(tempEuler);
        }
        tempScale.set(tf.scale[0], tf.scale[1], tf.scale[2]);
        tempMat.compose(tempPos, tempQuat, tempScale);
        im.setMatrixAt(k, tempMat);
      }
      im.instanceMatrix.needsUpdate = true;
    }
  });

  if (!visible || ghostControllers.length === 0 || entries.length === 0) {
    return null;
  }

  return (
    <group name="ensemble-ghost-assembly">
      {entries.map((entry, idx) => (
        <instancedMesh
          key={entry.componentName}
          ref={(el) => {
            meshRefs.current[idx] = el;
          }}
          args={[entry.geometry, material, ghostControllers.length]}
          renderOrder={8}
          frustumCulled={false}
        />
      ))}
    </group>
  );
};

export type { EnsembleResult };
