// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Animated 3D Power-Flow Pulse Particles & Floating Hub Callouts
 * for PSS/E 3D Power Grid Digital Twins (`psse://`).
 */

import { Html } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { CadComponent } from "./cad-viewer-helpers";

interface FlowLineSpec {
  p1: [number, number, number];
  p2: [number, number, number];
  sag: number;
  pFromMw: number;
  loadingPercent: number;
  speed: number;
  dir: 1 | -1;
  beadRadius: number;
}

interface HubCalloutSpec {
  key: string;
  position: [number, number, number];
  displayName: string;
  baseKv: number;
  vm: number;
}

const BEADS_PER_LINE = 3;

export function PsseGridOverlays({
  components,
  dark = true,
  showFlowPulses = true,
  showHubLabels = true,
}: {
  components: readonly CadComponent[];
  dark?: boolean;
  showFlowPulses?: boolean;
  showHubLabels?: boolean;
}) {
  const instancedRef = useRef<THREE.InstancedMesh>(null);
  const dummy = useMemo(() => new THREE.Object3D(), []);

  const flowLines = useMemo<FlowLineSpec[]>(() => {
    const out: FlowLineSpec[] = [];
    for (const c of components) {
      if (!c.name?.startsWith("Line_") || !c.defaults) continue;
      const d = c.defaults as Record<string, unknown>;
      const p1 = d.p1;
      const p2 = d.p2;
      if (!Array.isArray(p1) || p1.length < 3 || !Array.isArray(p2) || p2.length < 3) continue;
      const pFromMw = typeof d.pFromMw === "number" ? d.pFromMw : 0;
      if (Math.abs(pFromMw) < 0.5) continue;
      const sag = typeof d.sag === "number" ? d.sag : 0;
      const loadingPercent = typeof d.loadingPercent === "number" ? d.loadingPercent : 0;
      const speed = Math.min(0.65, Math.max(0.14, 0.14 + Math.abs(pFromMw) / 900));
      const rawR = typeof d.beadRadius === "number" ? d.beadRadius : 0.075;
      const beadRadius = Math.max(0.045, Math.min(0.1, rawR));
      out.push({
        p1: [Number(p1[0]), Number(p1[1]), Number(p1[2])],
        p2: [Number(p2[0]), Number(p2[1]), Number(p2[2])],
        sag,
        pFromMw,
        loadingPercent,
        speed,
        dir: pFromMw >= 0 ? 1 : -1,
        beadRadius,
      });
    }
    return out;
  }, [components]);

  const hubLabels = useMemo<HubCalloutSpec[]>(() => {
    const out: HubCalloutSpec[] = [];
    for (const c of components) {
      if (!c.name?.startsWith("Bus_") || !c.defaults) continue;
      const d = c.defaults as Record<string, unknown>;
      if (d.isHubLabel !== true || !Array.isArray(d.labelPos) || d.labelPos.length < 3) continue;
      out.push({
        key: c.name,
        position: [Number(d.labelPos[0]), Number(d.labelPos[1]), Number(d.labelPos[2])],
        displayName: String(d.displayName ?? c.name),
        baseKv: typeof d.baseKv === "number" ? d.baseKv : 0,
        vm: typeof d.vm === "number" ? d.vm : 1.0,
      });
    }
    return out;
  }, [components]);

  const totalInstances = flowLines.length * BEADS_PER_LINE;

  useEffect(() => {
    const mesh = instancedRef.current;
    if (!mesh || totalInstances === 0) return;
    const col = new THREE.Color();
    for (let i = 0; i < flowLines.length; i++) {
      const fl = flowLines[i]!;
      if (fl.loadingPercent >= 100) {
        col.set("#ff4d4f");
      } else if (fl.loadingPercent >= 80) {
        col.set("#fbbf24");
      } else {
        col.set("#34d399");
      }
      for (let k = 0; k < BEADS_PER_LINE; k++) {
        mesh.setColorAt(i * BEADS_PER_LINE + k, col);
      }
    }
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }, [flowLines, totalInstances]);

  useFrame((state) => {
    const mesh = instancedRef.current;
    if (!mesh || totalInstances === 0) return;
    const elapsed = state.clock.getElapsedTime();
    let idx = 0;
    for (let i = 0; i < flowLines.length; i++) {
      const fl = flowLines[i]!;
      const [x1, y1, z1] = fl.p1;
      const [x2, y2, z2] = fl.p2;
      for (let k = 0; k < BEADS_PER_LINE; k++) {
        let t = (elapsed * fl.speed * fl.dir + k / BEADS_PER_LINE) % 1;
        if (t < 0) t += 1;
        const x = x1 + (x2 - x1) * t;
        const z = z1 + (z2 - z1) * t;
        const y = y1 + (y2 - y1) * t - 4 * fl.sag * t * (1 - t);
        dummy.position.set(x, y, z);
        const pulse = 0.85 + 0.25 * Math.sin(elapsed * 4 + k);
        dummy.scale.setScalar(pulse);
        dummy.updateMatrix();
        mesh.setMatrixAt(idx++, dummy.matrix);
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
  });

  const sphereRadius = flowLines[0]?.beadRadius ?? 0.075;

  return (
    <>
      {showFlowPulses && totalInstances > 0 && (
        <instancedMesh ref={instancedRef} args={[undefined, undefined, totalInstances]} frustumCulled={false}>
          <sphereGeometry args={[sphereRadius, 10, 10]} />
          <meshBasicMaterial color="#ffffff" toneMapped={false} />
        </instancedMesh>
      )}
      {showHubLabels &&
        hubLabels.map((hub) => {
          const isWarn = hub.vm < 0.95 || hub.vm > 1.05;
          const vmColor = isWarn ? "#f87171" : "#34d399";
          return (
            <Html
              key={hub.key}
              position={hub.position}
              center
              distanceFactor={18}
              zIndexRange={[10, 0]}
              style={{ pointerEvents: "none" }}
            >
              <div
                style={{
                  padding: "2px 6px",
                  borderRadius: "5px",
                  background: dark ? "rgba(15, 23, 42, 0.88)" : "rgba(255, 255, 255, 0.92)",
                  border: `1px solid ${dark ? "rgba(56, 189, 248, 0.45)" : "rgba(15, 23, 42, 0.16)"}`,
                  color: dark ? "#f1f5f9" : "#0f172a",
                  fontFamily: "Inter, system-ui, sans-serif",
                  fontSize: "9.5px",
                  fontWeight: 600,
                  lineHeight: 1.25,
                  whiteSpace: "nowrap",
                  boxShadow: "0 2px 8px rgba(0,0,0,0.35)",
                  backdropFilter: "blur(4px)",
                }}
              >
                <span>{hub.displayName}</span>
                <span style={{ opacity: 0.7, margin: "0 4px" }}>·</span>
                <span style={{ color: vmColor, fontVariantNumeric: "tabular-nums" }}>
                  {hub.baseKv >= 1 ? `${Math.round(hub.baseKv)}kV ` : ""}
                  {hub.vm.toFixed(2)}pu
                </span>
              </div>
            </Html>
          );
        })}
    </>
  );
}
