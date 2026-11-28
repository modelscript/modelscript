// SPDX-License-Identifier: AGPL-3.0-or-later

import { useFrame } from "@react-three/fiber";
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactElement } from "react";
import * as THREE from "three";
import {
  createCableStayedBridgeGeometry,
  createConferenceTableGeometry,
  createCylinderPart,
  createErgonomicTaskChairGeometry,
  createHorizonLoungeSofaGeometry,
  createLabWorkbenchGeometry,
  createLakeSailboatGeometry,
  createLoungeCoffeeTableGeometry,
  createObservatoryDomeGeometry,
  createOfficeCubiclePodGeometry,
  createOfficeWaterCoolerGeometry,
  createParkBroadleafTreeGeometry,
  createPottedIndoorTreeGeometry,
  createRoundedBoxPart,
  createSculptedPineTreeGeometry,
  createSilverBirchTreeGeometry,
  createWarehouseAgvGeometry,
  createWindTurbineRotorGeometry,
  createWindTurbineTowerGeometry,
  mergePartGeometries,
} from "./prop-archetypes.js";

const NOOP_RAYCAST: THREE.Object3D["raycast"] = () => {};

export interface PropTransformInstance {
  readonly pos: readonly [number, number, number];
  readonly rot?: readonly [number, number, number] | undefined;
  readonly scale?: readonly [number, number, number] | number | undefined;
  readonly tint?: string | undefined;
}

interface ArchetypeBatchProps {
  geometry: THREE.BufferGeometry;
  instances: readonly PropTransformInstance[];
  roughness?: number | undefined;
  metalness?: number | undefined;
  envMapIntensity?: number | undefined;
  unlit?: boolean | undefined;
  opacity?: number | undefined;
}

/**
 * Single-draw-call `THREE.InstancedMesh` batch for multi-material vertex-colored sculpted archetypes.
 * Multiplies baked per-vertex sRGB colors + AO with optional per-instance tinting, with `NOOP_RAYCAST`
 * so rich Meta Quest 2 Home rooms cost near-zero CPU/GPU overhead at 72/90 FPS.
 */
function ArchetypeBatch({
  geometry,
  instances,
  roughness = 0.68,
  metalness = 0.06,
  envMapIntensity = 0.72,
  unlit = false,
  opacity = 1,
}: ArchetypeBatchProps): ReactElement | null {
  const meshRef = useRef<THREE.InstancedMesh | null>(null);
  const hasVertexColors = Boolean(geometry.getAttribute("color"));

  useLayoutEffect(() => {
    const mesh = meshRef.current;
    if (!mesh || instances.length === 0) return;
    const dummy = new THREE.Object3D();
    const color = new THREE.Color();
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i]!;
      dummy.position.set(inst.pos[0], inst.pos[1], inst.pos[2]);
      if (inst.rot) {
        dummy.rotation.set(inst.rot[0], inst.rot[1], inst.rot[2]);
      } else {
        dummy.rotation.set(0, 0, 0);
      }
      if (typeof inst.scale === "number") {
        dummy.scale.setScalar(inst.scale);
      } else if (inst.scale) {
        dummy.scale.set(inst.scale[0], inst.scale[1], inst.scale[2]);
      } else {
        dummy.scale.set(1, 1, 1);
      }
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      color.set(inst.tint ?? "#ffffff");
      mesh.setColorAt(i, color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }, [instances]);

  if (instances.length === 0) return null;

  return (
    <instancedMesh
      ref={meshRef}
      args={[geometry, undefined, instances.length]}
      frustumCulled={false}
      raycast={NOOP_RAYCAST}
    >
      {unlit ? (
        <meshBasicMaterial
          color="#ffffff"
          vertexColors={hasVertexColors}
          toneMapped={false}
          transparent={opacity < 1}
          opacity={opacity}
          depthWrite={opacity >= 1}
        />
      ) : (
        <meshStandardMaterial
          color="#ffffff"
          vertexColors={hasVertexColors}
          roughness={roughness}
          metalness={metalness}
          envMapIntensity={envMapIntensity}
          transparent={opacity < 1}
          opacity={opacity}
        />
      )}
    </instancedMesh>
  );
}

function hashDet(seed: number): number {
  const s = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return s - Math.floor(s);
}

/** Refined smoked-glass / architectural pinup CanvasTexture (SSR/JSDOM safe, zero cartoon stickies). */
function createDisplayBoardTexture(
  style: "pavilion-totem" | "office-whiteboard" | "conference-screen",
): THREE.CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 512;
  canvas.height = 288;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  if (style === "pavilion-totem" || style === "conference-screen") {
    const grad = ctx.createLinearGradient(0, 0, 0, 288);
    grad.addColorStop(0, "#151921");
    grad.addColorStop(1, "#1e2430");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 512, 288);

    ctx.strokeStyle = "rgba(214, 206, 194, 0.24)";
    ctx.lineWidth = 2;
    ctx.strokeRect(16, 16, 480, 256);

    // Subtle Horizon OS architectural elevation & orbital telemetry rings
    ctx.fillStyle = "rgba(255, 255, 255, 0.04)";
    ctx.fillRect(30, 30, 198, 228);
    ctx.strokeStyle = "rgba(216, 195, 165, 0.72)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(129, 144, 56, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = "rgba(148, 163, 184, 0.45)";
    ctx.beginPath();
    ctx.arc(129, 144, 28, 0, Math.PI * 2);
    ctx.stroke();

    const cards: readonly [number, number, number, number][] = [
      [250, 32, 112, 62],
      [374, 32, 108, 62],
      [250, 110, 232, 64],
    ];
    for (const [bx, by, bw, bh] of cards) {
      ctx.fillStyle = "rgba(255, 255, 255, 0.05)";
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = "rgba(203, 213, 225, 0.28)";
      ctx.lineWidth = 1.5;
      ctx.strokeRect(bx, by, bw, bh);
    }

    ctx.strokeStyle = "rgba(125, 211, 252, 0.78)";
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    for (let x = 256; x <= 478; x += 6) {
      const t = (x - 256) / 222;
      const y = 226 + Math.sin(t * Math.PI * 4.5) * 18 * Math.exp(-t * 0.85);
      if (x === 256) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  } else {
    // Architectural material & section pinup board on warm linen backing
    ctx.fillStyle = "#efeae0";
    ctx.fillRect(0, 0, 512, 288);
    ctx.strokeStyle = "#cfc7b8";
    ctx.lineWidth = 3;
    ctx.strokeRect(10, 10, 492, 268);

    // Architectural CAD elevation sheets
    ctx.fillStyle = "#fbf9f5";
    ctx.fillRect(32, 34, 268, 220);
    ctx.strokeStyle = "#475569";
    ctx.lineWidth = 1.8;
    ctx.strokeRect(52, 58, 228, 136);
    ctx.beginPath();
    ctx.arc(166, 126, 42, 0, Math.PI * 2);
    ctx.moveTo(76, 126);
    ctx.lineTo(256, 126);
    ctx.moveTo(166, 70);
    ctx.lineTo(166, 182);
    ctx.stroke();

    // Muted architectural material swatches (walnut, travertine, bronze, sage)
    const swatches: readonly [number, number, string][] = [
      [332, 42, "#593d2b"],
      [410, 42, "#dfd9ce"],
      [332, 124, "#272a30"],
      [410, 124, "#6b7d65"],
    ];
    for (const [sx, sy, col] of swatches) {
      ctx.fillStyle = col;
      ctx.fillRect(sx, sy, 62, 62);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/* -------------------------------------------------------------------------- */
/*  1. Quest 2 Horizon Villa ("atrium") — Walnut & Bouclé Lounge, Olive Pots  */
/* -------------------------------------------------------------------------- */

function createPavilionCredenzaGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const walnut = "#4d3525";
  const stone = "#ebe5da";
  const bronze = "#252830";
  // Architectural fluted dark-walnut sideboard + honed travertine slab + espresso bar & stoneware
  parts.push(createRoundedBoxPart(2.8, 0.72, 0.56, 0.04, [0, 0.44, 0], { color: walnut, aoStrength: 0.28 }));
  parts.push(createRoundedBoxPart(2.84, 0.042, 0.58, 0.02, [0, 0.82, 0], { color: stone, aoFloorY: 0.78 }));
  for (const lx of [-1.2, 0, 1.2]) {
    parts.push(createCylinderPart(0.024, 0.018, 0.08, 10, [lx, 0.04, 0.2], { color: bronze, aoStrength: 0.36 }));
    parts.push(createCylinderPart(0.024, 0.018, 0.08, 10, [lx, 0.04, -0.2], { color: bronze, aoStrength: 0.36 }));
  }
  // Matte charcoal & brushed-steel Italian espresso machine + stoneware cups
  parts.push(
    createRoundedBoxPart(0.46, 0.35, 0.34, 0.028, [-0.65, 1.015, -0.04], { color: "#2b303a", aoFloorY: 0.84 }),
  );
  parts.push(
    createRoundedBoxPart(0.42, 0.055, 0.14, 0.014, [-0.65, 0.865, 0.12], { color: "#94a3b8", aoFloorY: 0.84 }),
  );
  parts.push(createCylinderPart(0.036, 0.03, 0.072, 12, [-0.22, 0.876, 0.05], { color: "#f2ede4", aoFloorY: 0.84 }));
  parts.push(createCylinderPart(0.036, 0.03, 0.072, 12, [-0.11, 0.876, 0.08], { color: "#d6cec2", aoFloorY: 0.84 }));
  // Sculptural travertine amphora + warm 3000K alabaster table lamp
  parts.push(createCylinderPart(0.09, 0.13, 0.32, 16, [0.78, 1.0, -0.02], { color: "#d4cbc0", aoFloorY: 0.84 }));
  parts.push(createCylinderPart(0.18, 0.22, 0.2, 18, [0.32, 1.28, -0.02], { color: "#fff5e0", aoStrength: 0 }));
  parts.push(createCylinderPart(0.018, 0.024, 0.38, 10, [0.32, 1.02, -0.02], { color: "#b89b67", aoFloorY: 0.84 }));
  return mergePartGeometries(parts);
}

function createFloorLampGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createCylinderPart(0.2, 0.22, 0.035, 18, [0, 0.018, 0], { color: "#dcd5c8", aoStrength: 0.32 }));
  parts.push(createCylinderPart(0.016, 0.02, 1.68, 10, [0, 0.86, 0], { color: "#252830", aoStrength: 0.16 }));
  parts.push(
    createCylinderPart(0.22, 0.28, 0.32, 20, [0, 1.74, 0], { color: "#fff3db", aoStrength: 0, giStrength: 0.08 }),
  );
  return mergePartGeometries(parts);
}

export function AtriumEnvironmentProps(): ReactElement {
  const sofaGeom = useMemo(() => createHorizonLoungeSofaGeometry(), []);
  const tableGeom = useMemo(() => createLoungeCoffeeTableGeometry(), []);
  const planterGeom = useMemo(() => createPottedIndoorTreeGeometry(), []);
  const credenzaGeom = useMemo(() => createPavilionCredenzaGeometry(), []);
  const lampGeom = useMemo(() => createFloorLampGeometry(), []);
  const sailboatGeom = useMemo(() => createLakeSailboatGeometry(), []);
  const totemTex = useMemo(() => createDisplayBoardTexture("pavilion-totem"), []);

  useEffect(() => {
    return () => {
      sofaGeom.dispose();
      tableGeom.dispose();
      planterGeom.dispose();
      credenzaGeom.dispose();
      lampGeom.dispose();
      sailboatGeom.dispose();
      totemTex?.dispose();
    };
  }, [sofaGeom, tableGeom, planterGeom, credenzaGeom, lampGeom, sailboatGeom, totemTex]);

  const { sofas, tables, planters, credenzas, lamps, boats } = useMemo(() => {
    const sofaList: PropTransformInstance[] = [
      { pos: [-6.8, 0, -1.6], rot: [0, Math.PI * 0.44, 0], scale: 1.05 },
      { pos: [6.8, 0, -1.6], rot: [0, -Math.PI * 0.44, 0], scale: 1.05 },
      { pos: [0, 0, 5.8], rot: [0, Math.PI, 0], scale: 1.08 },
    ];
    const tableList: PropTransformInstance[] = [
      { pos: [-5.35, 0, -1.85], rot: [0, Math.PI * 0.44, 0], scale: 1.0 },
      { pos: [5.35, 0, -1.85], rot: [0, -Math.PI * 0.44, 0], scale: 1.0 },
      { pos: [0, 0, 4.35], rot: [0, 0, 0], scale: 1.05 },
    ];
    const credenzaList: PropTransformInstance[] = [
      { pos: [-8.4, 0, 2.8], rot: [0, Math.PI * 0.68, 0], scale: 1.0 },
      { pos: [8.4, 0, 2.8], rot: [0, -Math.PI * 0.68, 0], scale: 1.0 },
    ];
    const lampList: PropTransformInstance[] = [
      { pos: [-7.6, 0, -3.4], scale: 1.0 },
      { pos: [7.6, 0, -3.4], scale: 1.0 },
      { pos: [-2.1, 0, 5.9], scale: 1.0 },
      { pos: [2.1, 0, 5.9], scale: 1.0 },
    ];
    const planterList: PropTransformInstance[] = [
      { pos: [-9.6, 0, -6.4], rot: [0, 0.4, 0], scale: 1.12 },
      { pos: [9.6, 0, -6.4], rot: [0, -0.5, 0], scale: 1.12 },
      { pos: [-10.3, 0, -0.4], rot: [0, 1.2, 0], scale: 1.05 },
      { pos: [10.3, 0, -0.4], rot: [0, -1.1, 0], scale: 1.05 },
      { pos: [-5.6, 0, 5.8], rot: [0, 2.1, 0], scale: 1.08 },
      { pos: [5.6, 0, 5.8], rot: [0, -2.2, 0], scale: 1.08 },
    ];
    // Broadside orientation across the distant mountain lake so the triangular sails read gracefully
    const boatList: PropTransformInstance[] = [
      { pos: [-34, -1.36, -68], rot: [0, Math.PI * 0.44, 0], scale: 1.2 },
      { pos: [38, -1.36, -78], rot: [0, -Math.PI * 0.46, 0], scale: 1.28 },
    ];
    return {
      sofas: sofaList,
      tables: tableList,
      planters: planterList,
      credenzas: credenzaList,
      lamps: lampList,
      boats: boatList,
    };
  }, []);

  return (
    <group name="rotunda-atrium-props">
      {/* Woven warm oatmeal bouclé lounge rugs with dark-walnut border binding */}
      {[
        [-6.0, -1.75, 2.68],
        [6.0, -1.75, 2.68],
        [0, 4.9, 2.88],
      ].map(([rx, rz, rad], idx) => (
        <group key={idx} position={[rx!, 0.004, rz!]}>
          <mesh rotation={[-Math.PI / 2, 0, 0]} raycast={NOOP_RAYCAST}>
            <circleGeometry args={[rad!, 56]} />
            <meshStandardMaterial color="#dfd8cb" roughness={0.95} metalness={0} />
          </mesh>
          <mesh position={[0, 0.0005, 0]} rotation={[-Math.PI / 2, 0, 0]} raycast={NOOP_RAYCAST}>
            <ringGeometry args={[rad! - 0.05, rad!, 56]} />
            <meshStandardMaterial color="#8c7a66" roughness={0.9} metalness={0} />
          </mesh>
        </group>
      ))}

      <ArchetypeBatch geometry={sofaGeom} instances={sofas} roughness={0.88} metalness={0.02} />
      <ArchetypeBatch geometry={tableGeom} instances={tables} roughness={0.52} metalness={0.04} />
      <ArchetypeBatch geometry={credenzaGeom} instances={credenzas} roughness={0.5} metalness={0.1} />
      <ArchetypeBatch geometry={lampGeom} instances={lamps} roughness={0.44} metalness={0.22} />
      <ArchetypeBatch geometry={planterGeom} instances={planters} roughness={0.78} metalness={0.02} />
      <ArchetypeBatch geometry={sailboatGeom} instances={boats} roughness={0.48} metalness={0.05} />

      {/* 2 Smoked-Glass & Blackened-Bronze Architectural Displays flanking the rear gallery */}
      {totemTex &&
        (
          [
            [-4.2, 1.48, 5.6, -0.35],
            [4.2, 1.48, 5.6, 0.35],
          ] as const
        ).map(([kx, ky, kz, yaw], idx) => (
          <group key={idx} position={[kx, ky, kz]} rotation={[0, yaw, 0]}>
            <mesh position={[0, -0.74, 0]} raycast={NOOP_RAYCAST}>
              <boxGeometry args={[1.66, 1.42, 0.045]} />
              <meshStandardMaterial color="#252830" roughness={0.34} metalness={0.65} />
            </mesh>
            <mesh position={[0, 0.06, 0.028]} raycast={NOOP_RAYCAST}>
              <planeGeometry args={[1.54, 0.86]} />
              <meshBasicMaterial map={totemTex} toneMapped={false} />
            </mesh>
          </group>
        ))}
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  2. Cascadia Lakeside Terrace ("outdoors") — Pier, Groves, Turbines, Lake  */
/* -------------------------------------------------------------------------- */

export interface OutdoorsEnvironmentPropsArgs {
  sampleGroundY: (x: number, z: number) => number;
  plinthX: number;
  plinthZ: number;
}

function createParkBenchGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const cedar = "#8a5a3c";
  const bronze = "#252830";
  parts.push(createRoundedBoxPart(1.78, 0.06, 0.52, 0.022, [0, 0.45, 0], { color: cedar, aoFloorY: 0.38 }));
  parts.push(
    createRoundedBoxPart(1.78, 0.36, 0.05, 0.022, [0, 0.71, -0.22], { color: cedar, aoFloorY: 0.48 }, [-0.18, 0, 0]),
  );
  for (const lx of [-0.68, 0.68]) {
    parts.push(createRoundedBoxPart(0.055, 0.44, 0.48, 0.018, [lx, 0.22, -0.02], { color: bronze, aoStrength: 0.34 }));
    parts.push(createRoundedBoxPart(0.05, 0.17, 0.46, 0.018, [lx, 0.53, 0.0], { color: bronze, aoFloorY: 0.45 }));
  }
  return mergePartGeometries(parts);
}

export function OutdoorsEnvironmentProps({
  sampleGroundY,
  plinthX,
  plinthZ,
}: OutdoorsEnvironmentPropsArgs): ReactElement {
  const broadleafGeom = useMemo(() => createParkBroadleafTreeGeometry(), []);
  const birchGeom = useMemo(() => createSilverBirchTreeGeometry(), []);
  const pineGeom = useMemo(() => createSculptedPineTreeGeometry(), []);
  const benchGeom = useMemo(() => createParkBenchGeometry(), []);
  const turbineTowerGeom = useMemo(() => createWindTurbineTowerGeometry(), []);
  const turbineRotorGeom = useMemo(() => createWindTurbineRotorGeometry(), []);
  const bridgeGeom = useMemo(() => createCableStayedBridgeGeometry(), []);
  const domeGeom = useMemo(() => createObservatoryDomeGeometry(), []);
  const sailboatGeom = useMemo(() => createLakeSailboatGeometry(), []);

  const rotorRefs = [
    useRef<THREE.Mesh | null>(null),
    useRef<THREE.Mesh | null>(null),
    useRef<THREE.Mesh | null>(null),
  ] as const;
  const boatGroupRef = useRef<THREE.Group | null>(null);

  useEffect(() => {
    return () => {
      broadleafGeom.dispose();
      birchGeom.dispose();
      pineGeom.dispose();
      benchGeom.dispose();
      turbineTowerGeom.dispose();
      turbineRotorGeom.dispose();
      bridgeGeom.dispose();
      domeGeom.dispose();
      sailboatGeom.dispose();
    };
  }, [
    broadleafGeom,
    birchGeom,
    pineGeom,
    benchGeom,
    turbineTowerGeom,
    turbineRotorGeom,
    bridgeGeom,
    domeGeom,
    sailboatGeom,
  ]);

  const { broadleafTrees, birchTrees, pineTrees, benches, turbinePlacements, pierPlanks } = useMemo(() => {
    const broads: PropTransformInstance[] = [];
    const birches: PropTransformInstance[] = [];
    const pines: PropTransformInstance[] = [];
    const benchList: PropTransformInstance[] = [];
    const pierList: PropTransformInstance[] = [];

    const treeCount = 46;
    for (let i = 0; i < treeCount; i++) {
      const a = (i / treeCount) * Math.PI * 2 + (hashDet(i * 3.7) - 0.5) * 0.12;
      const r = 14.0 + hashDet(i * 7.9) * 34.0;
      const x = plinthX + Math.cos(a) * r;
      const z = plinthZ + Math.sin(a) * r;

      if (x > 9.5 && z > -50 && z < 20) continue;
      if (Math.abs(x) < 6.8 && z < -8) continue;
      if (Math.hypot(x, z) < 11.5) continue;

      const gy = sampleGroundY(x, z);
      if (gy < -0.15) continue;

      const s = 0.88 + hashDet(i * 11.3) * 0.55;
      const yaw = hashDet(i * 17.1) * Math.PI * 2;
      const inst: PropTransformInstance = { pos: [x, gy - 0.04, z], rot: [0, yaw, 0], scale: s };

      if (r > 30 || i % 4 === 0) {
        pines.push(inst);
      } else if (i % 2 === 0) {
        broads.push(inst);
      } else {
        birches.push(inst);
      }
    }

    benchList.push(
      { pos: [8.4, 0, -2.2], rot: [0, Math.PI * 0.45, 0], scale: 1.0 },
      { pos: [8.4, 0, -8.4], rot: [0, Math.PI * 0.52, 0], scale: 1.0 },
      { pos: [-7.8, 0, -4.5], rot: [0, Math.PI * 0.35, 0], scale: 1.0 },
      { pos: [-5.5, 0, 5.2], rot: [0, Math.PI * 0.85, 0], scale: 1.0 },
    );

    // Architectural Oiled-Cedar Lakeside Pier (`x = 9.5..19.5m, z = -5.4m`) on blackened-steel pilings
    for (let p = 0; p < 16; p++) {
      const px = 9.6 + p * 0.62;
      pierList.push({ pos: [px, 0.03, -5.4], scale: [0.54, 0.06, 2.8] });
      if (p % 4 === 3) {
        pierList.push({ pos: [px, -0.35, -6.65], scale: [0.16, 0.92, 0.16], tint: "#272a30" });
        pierList.push({ pos: [px, -0.35, -4.15], scale: [0.16, 0.92, 0.16], tint: "#272a30" });
      }
    }

    const turbines: readonly { pos: [number, number, number]; yaw: number; scale: number; phase: number }[] = [
      { pos: [-24, sampleGroundY(-24, -66), -66], yaw: 0.28, scale: 1.05, phase: 0 },
      { pos: [-6, sampleGroundY(-6, -74), -74], yaw: 0.12, scale: 1.15, phase: 2.1 },
      { pos: [14, sampleGroundY(14, -70), -70], yaw: -0.18, scale: 1.0, phase: 4.2 },
    ];

    return {
      broadleafTrees: broads,
      birchTrees: birches,
      pineTrees: pines,
      benches: benchList,
      turbinePlacements: turbines,
      pierPlanks: pierList,
    };
  }, [sampleGroundY, plinthX, plinthZ]);

  const plankGeom = useMemo(
    () => createRoundedBoxPart(1, 1, 1, 0.08, [0, 0, 0], { color: "#8a5c3e", aoStrength: 0.14 }),
    [],
  );
  useEffect(() => {
    return () => plankGeom.dispose();
  }, [plankGeom]);

  useFrame((state, rawDelta) => {
    const dt = Math.min(rawDelta, 0.05);
    const t = state.clock.elapsedTime;
    for (let i = 0; i < rotorRefs.length; i++) {
      const ref = rotorRefs[i]?.current;
      if (ref) {
        ref.rotation.z -= dt * (0.62 + i * 0.05);
      }
    }
    if (boatGroupRef.current) {
      boatGroupRef.current.position.y = -0.34 + Math.sin(t * 0.85) * 0.03;
      boatGroupRef.current.rotation.z = Math.sin(t * 0.65) * 0.018;
    }
  });

  return (
    <group name="rotunda-outdoors-props">
      <ArchetypeBatch geometry={broadleafGeom} instances={broadleafTrees} roughness={0.86} metalness={0.01} />
      <ArchetypeBatch geometry={birchGeom} instances={birchTrees} roughness={0.84} metalness={0.01} />
      <ArchetypeBatch geometry={pineGeom} instances={pineTrees} roughness={0.88} metalness={0.01} />

      <ArchetypeBatch geometry={benchGeom} instances={benches} roughness={0.7} metalness={0.1} />
      <ArchetypeBatch geometry={plankGeom} instances={pierPlanks} roughness={0.76} metalness={0.04} />

      {turbinePlacements.map((tb, idx) => (
        <group key={idx} position={tb.pos} rotation={[0, tb.yaw, 0]} scale={tb.scale}>
          <mesh geometry={turbineTowerGeom} raycast={NOOP_RAYCAST}>
            <meshStandardMaterial vertexColors roughness={0.44} metalness={0.14} />
          </mesh>
          <mesh
            ref={rotorRefs[idx]}
            geometry={turbineRotorGeom}
            position={[0, 22.1, 1.42]}
            rotation={[0, 0, tb.phase]}
            raycast={NOOP_RAYCAST}
          >
            <meshStandardMaterial vertexColors roughness={0.4} metalness={0.12} />
          </mesh>
        </group>
      ))}

      <mesh
        geometry={bridgeGeom}
        position={[44, -0.45, -58]}
        rotation={[0, -0.38, 0]}
        scale={0.88}
        raycast={NOOP_RAYCAST}
      >
        <meshStandardMaterial vertexColors roughness={0.56} metalness={0.14} />
      </mesh>

      <mesh
        geometry={domeGeom}
        position={[-42, sampleGroundY(-42, -56) - 0.1, -56]}
        rotation={[0, 0.65, 0]}
        scale={1.05}
        raycast={NOOP_RAYCAST}
      >
        <meshStandardMaterial vertexColors roughness={0.46} metalness={0.14} />
      </mesh>

      {/* Broadside Sailing Yachts Gliding Across the Alpine Lake */}
      <group ref={boatGroupRef} position={[0, -0.34, 0]}>
        <mesh geometry={sailboatGeom} position={[32, 0, -16]} rotation={[0, 0.18, 0]} raycast={NOOP_RAYCAST}>
          <meshStandardMaterial vertexColors roughness={0.46} metalness={0.06} />
        </mesh>
        <mesh
          geometry={sailboatGeom}
          position={[46, 0, -34]}
          rotation={[0, -0.24, 0]}
          scale={1.15}
          raycast={NOOP_RAYCAST}
        >
          <meshStandardMaterial vertexColors roughness={0.46} metalness={0.06} />
        </mesh>
      </group>
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  3. Clean-Tech Industrial Design Loft ("warehouse") — Monochrome & Walnut  */
/* -------------------------------------------------------------------------- */

function createPalletRackBayGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const graphiteSteel = "#252932";
  const anodizedBeam = "#8e99a8";
  const walnutDeck = "#6b4b34";

  for (const ux of [-1.48, 1.48]) {
    for (const uz of [-0.48, 0.48]) {
      parts.push(
        createRoundedBoxPart(0.09, 4.2, 0.09, 0.015, [ux, 2.1, uz], { color: graphiteSteel, aoStrength: 0.3 }),
      );
    }
  }
  const caseColors = ["#2d333d", "#cbd5e1", "#3e4654", "#94a3b8", "#232830", "#d8dee6"];
  const tiers = [0.22, 1.56, 2.9];
  tiers.forEach((sy, tIdx) => {
    parts.push(
      createRoundedBoxPart(3.05, 0.095, 0.07, 0.015, [0, sy, 0.48], { color: anodizedBeam, aoFloorY: sy - 0.05 }),
    );
    parts.push(
      createRoundedBoxPart(3.05, 0.095, 0.07, 0.015, [0, sy, -0.48], { color: anodizedBeam, aoFloorY: sy - 0.05 }),
    );
    for (const slotX of [-0.74, 0.74]) {
      parts.push(
        createRoundedBoxPart(1.24, 0.085, 0.9, 0.015, [slotX, sy + 0.085, 0], { color: walnutDeck, aoFloorY: sy }),
      );
      const cA = caseColors[(tIdx * 2 + (slotX > 0 ? 1 : 0)) % caseColors.length]!;
      const cB = caseColors[(tIdx * 2 + (slotX > 0 ? 3 : 2)) % caseColors.length]!;
      parts.push(
        createRoundedBoxPart(0.54, 0.42, 0.62, 0.032, [slotX - 0.28, sy + 0.34, 0], { color: cA, aoFloorY: sy + 0.12 }),
      );
      parts.push(
        createRoundedBoxPart(0.52, 0.36, 0.58, 0.032, [slotX + 0.28, sy + 0.31, 0.04], {
          color: cB,
          aoFloorY: sy + 0.12,
        }),
      );
    }
  });
  return mergePartGeometries(parts);
}

export function WarehouseEnvironmentProps(): ReactElement {
  const benchGeom = useMemo(() => createLabWorkbenchGeometry(), []);
  const agvGeom = useMemo(() => createWarehouseAgvGeometry(), []);
  const rackGeom = useMemo(() => createPalletRackBayGeometry(), []);
  const chairGeom = useMemo(() => createErgonomicTaskChairGeometry(), []);

  const leftRobotArmRef = useRef<THREE.Group | null>(null);
  const rightRobotArmRef = useRef<THREE.Group | null>(null);

  useEffect(() => {
    return () => {
      benchGeom.dispose();
      agvGeom.dispose();
      rackGeom.dispose();
      chairGeom.dispose();
    };
  }, [benchGeom, agvGeom, rackGeom, chairGeom]);

  const { benches, stools, agvs, racks } = useMemo(() => {
    const benchList: PropTransformInstance[] = [
      { pos: [-7.2, 0, -3.4], rot: [0, Math.PI / 2, 0], scale: 1.0 },
      { pos: [-7.2, 0, -7.8], rot: [0, Math.PI / 2, 0], scale: 1.0 },
      { pos: [7.2, 0, -3.4], rot: [0, -Math.PI / 2, 0], scale: 1.0 },
      { pos: [7.2, 0, -7.8], rot: [0, -Math.PI / 2, 0], scale: 1.0 },
    ];
    const stoolList: PropTransformInstance[] = [
      { pos: [-6.3, 0, -3.4], rot: [0, -Math.PI / 2 + 0.2, 0], scale: 0.95 },
      { pos: [6.3, 0, -3.4], rot: [0, Math.PI / 2 - 0.2, 0], scale: 0.95 },
    ];
    const agvList: PropTransformInstance[] = [
      { pos: [-5.8, 0, 1.6], rot: [0, 0.35, 0], scale: 1.0 },
      { pos: [5.8, 0, 1.6], rot: [0, -0.4, 0], scale: 1.0 },
      { pos: [0, 0, -16.2], rot: [0, 0, 0], scale: 1.05 },
    ];
    const rackList: PropTransformInstance[] = [
      { pos: [-9.5, 0, -12.6], rot: [0, Math.PI / 2, 0], scale: 1.0 },
      { pos: [-9.5, 0, -16.8], rot: [0, Math.PI / 2, 0], scale: 1.0 },
      { pos: [9.5, 0, -12.6], rot: [0, -Math.PI / 2, 0], scale: 1.0 },
      { pos: [9.5, 0, -16.8], rot: [0, -Math.PI / 2, 0], scale: 1.0 },
    ];
    return { benches: benchList, stools: stoolList, agvs: agvList, racks: rackList };
  }, []);

  useFrame((state) => {
    const t = state.clock.elapsedTime;
    if (leftRobotArmRef.current) leftRobotArmRef.current.rotation.y = Math.sin(t * 0.38) * 0.34;
    if (rightRobotArmRef.current) rightRobotArmRef.current.rotation.y = Math.cos(t * 0.32) * 0.34;
  });

  return (
    <group name="rotunda-warehouse-props">
      <ArchetypeBatch geometry={benchGeom} instances={benches} roughness={0.56} metalness={0.14} />
      <ArchetypeBatch geometry={chairGeom} instances={stools} roughness={0.6} metalness={0.16} />
      <ArchetypeBatch geometry={agvGeom} instances={agvs} roughness={0.42} metalness={0.28} />
      <ArchetypeBatch geometry={rackGeom} instances={racks} roughness={0.5} metalness={0.28} />

      {/* Flush Brushed-Champagne Inductive Floor Docking Rings */}
      {(
        [
          [-5.8, 1.6],
          [5.8, 1.6],
        ] as const
      ).map(([px, pz], idx) => (
        <mesh key={idx} position={[px, 0.004, pz]} rotation={[-Math.PI / 2, 0, 0]} raycast={NOOP_RAYCAST}>
          <ringGeometry args={[0.72, 0.76, 40]} />
          <meshStandardMaterial color="#b8a07a" metalness={0.65} roughness={0.32} />
        </mesh>
      ))}

      {/* Upstairs Architectural Observation Gallery & Smoked-Glass Mezzanine (`z = -20.5m, y = 4.1m`) */}
      <group position={[0, 0, -20.5]}>
        <mesh position={[0, 4.0, 0]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[22.4, 0.28, 4.4]} />
          <meshStandardMaterial color="#272b33" metalness={0.65} roughness={0.38} />
        </mesh>
        {[-8.5, -3.2, 3.2, 8.5].map((cx) => (
          <mesh key={cx} position={[cx, 2.0, 1.9]} raycast={NOOP_RAYCAST}>
            <cylinderGeometry args={[0.14, 0.14, 4.0, 14]} />
            <meshStandardMaterial color="#23262e" metalness={0.72} roughness={0.34} />
          </mesh>
        ))}
        {/* Smoked-glass mezzanine balustrade + blackened-bronze top rail */}
        <mesh position={[0, 4.6, 2.12]} raycast={NOOP_RAYCAST}>
          <planeGeometry args={[22.2, 0.96]} />
          <meshBasicMaterial color="#cbd5e1" transparent opacity={0.18} side={THREE.DoubleSide} depthWrite={false} />
        </mesh>
        <mesh position={[0, 5.08, 2.12]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[22.2, 0.05, 0.06]} />
          <meshStandardMaterial color="#23262e" roughness={0.34} metalness={0.68} />
        </mesh>
        {/* Elevated Walnut & Obsidian Design Review Suite */}
        <mesh position={[0, 5.65, -0.4]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[12.8, 3.0, 3.2]} />
          <meshStandardMaterial color="#22262f" roughness={0.5} metalness={0.32} />
        </mesh>
        <mesh position={[0, 5.65, 1.22]} raycast={NOOP_RAYCAST}>
          <planeGeometry args={[11.8, 2.2]} />
          <meshBasicMaterial color="#e2e8f0" transparent opacity={0.22} toneMapped={false} />
        </mesh>
        {/* Warm 3000K architectural walnut soffit glow inside mezzanine */}
        <mesh position={[0, 6.55, 0.6]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[10.4, 0.07, 0.8]} />
          <meshBasicMaterial color="#ffedd5" toneMapped={false} />
        </mesh>
      </group>

      {/* Overhead Matte-Graphite Double-Girder Architectural Gantry */}
      <group position={[0, 7.05, -9.8]}>
        <mesh position={[0, 0, -0.45]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[22.2, 0.38, 0.28]} />
          <meshStandardMaterial color="#272b33" roughness={0.38} metalness={0.62} />
        </mesh>
        <mesh position={[0, 0, 0.45]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[22.2, 0.38, 0.28]} />
          <meshStandardMaterial color="#272b33" roughness={0.38} metalness={0.62} />
        </mesh>
        <mesh position={[2.6, -0.34, 0]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[1.25, 0.34, 1.3]} />
          <meshStandardMaterial color="#94a3b8" roughness={0.34} metalness={0.68} />
        </mesh>
      </group>

      {/* 2 Clean-Room Satin-Pearl & Graphite 6-Axis Articulated Robot Arms */}
      {(
        [
          [-5.6, -13.4, leftRobotArmRef],
          [5.6, -13.4, rightRobotArmRef],
        ] as const
      ).map(([rx, rz, armRef], idx) => (
        <group key={idx} position={[rx, 0, rz]}>
          <mesh position={[0, 0.28, 0]} raycast={NOOP_RAYCAST}>
            <cylinderGeometry args={[0.5, 0.58, 0.56, 18]} />
            <meshStandardMaterial color="#252932" metalness={0.65} roughness={0.36} />
          </mesh>
          <group ref={armRef} position={[0, 0.56, 0]}>
            <mesh position={[0, 0.42, 0]} raycast={NOOP_RAYCAST}>
              <cylinderGeometry args={[0.23, 0.27, 0.84, 16]} />
              <meshStandardMaterial color="#e5e7eb" roughness={0.32} metalness={0.35} />
            </mesh>
            <mesh position={[0, 1.38, 0.18]} rotation={[0.28, 0, 0]} raycast={NOOP_RAYCAST}>
              <cylinderGeometry args={[0.13, 0.17, 1.48, 14]} />
              <meshStandardMaterial color="#f1f5f9" roughness={0.32} metalness={0.35} />
            </mesh>
            <mesh position={[0, 2.02, 0.82]} rotation={[1.22, 0, 0]} raycast={NOOP_RAYCAST}>
              <cylinderGeometry args={[0.1, 0.13, 1.15, 14]} />
              <meshStandardMaterial color="#333945" roughness={0.36} metalness={0.55} />
            </mesh>
          </group>
        </group>
      ))}
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  4. Executive Architectural Design Studio ("office") — Walnut & Smoked Glass */
/* -------------------------------------------------------------------------- */

function createBookshelfUnitGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const bronze = "#252830";
  const walnut = "#593d2b";
  // Architectural Digest neutral linen, vellum, cognac leather & slate monographs (zero rainbow colors)
  const bookPalette = ["#dfd9ce", "#785238", "#444b57", "#cfc7ba", "#2e333d", "#b5aa9a"];

  parts.push(createRoundedBoxPart(0.052, 2.45, 0.4, 0.012, [-0.78, 1.225, 0], { color: bronze, aoStrength: 0.3 }));
  parts.push(createRoundedBoxPart(0.052, 2.45, 0.4, 0.012, [0.78, 1.225, 0], { color: bronze, aoStrength: 0.3 }));
  for (let t = 0; t < 5; t++) {
    const ty = 0.2 + t * 0.52;
    parts.push(createRoundedBoxPart(1.58, 0.04, 0.4, 0.012, [0, ty, 0], { color: walnut, aoFloorY: ty - 0.04 }));
    for (let b = 0; b < 5; b++) {
      const bx = -0.54 + b * 0.27;
      const bh = 0.22 + ((t * 3 + b * 7) % 5) * 0.032;
      parts.push(
        createRoundedBoxPart(0.16, bh, 0.25, 0.01, [bx, ty + 0.02 + bh * 0.5, 0], {
          color: bookPalette[(t + b) % bookPalette.length]!,
          aoFloorY: ty,
        }),
      );
    }
  }
  return mergePartGeometries(parts);
}

export function OfficeEnvironmentProps(): ReactElement {
  const cubicleGeom = useMemo(() => createOfficeCubiclePodGeometry(), []);
  const chairGeom = useMemo(() => createErgonomicTaskChairGeometry(), []);
  const confTableGeom = useMemo(() => createConferenceTableGeometry(), []);
  const coolerGeom = useMemo(() => createOfficeWaterCoolerGeometry(), []);
  const credenzaGeom = useMemo(() => createPavilionCredenzaGeometry(), []);
  const planterGeom = useMemo(() => createPottedIndoorTreeGeometry(), []);
  const shelfGeom = useMemo(() => createBookshelfUnitGeometry(), []);
  const courtyardTreeGeom = useMemo(() => createParkBroadleafTreeGeometry(), []);
  const courtyardBirchGeom = useMemo(() => createSilverBirchTreeGeometry(), []);

  const whiteboardTex = useMemo(() => createDisplayBoardTexture("office-whiteboard"), []);
  const confScreenTex = useMemo(() => createDisplayBoardTexture("conference-screen"), []);

  useEffect(() => {
    return () => {
      cubicleGeom.dispose();
      chairGeom.dispose();
      confTableGeom.dispose();
      coolerGeom.dispose();
      credenzaGeom.dispose();
      planterGeom.dispose();
      shelfGeom.dispose();
      courtyardTreeGeom.dispose();
      courtyardBirchGeom.dispose();
      whiteboardTex?.dispose();
      confScreenTex?.dispose();
    };
  }, [
    cubicleGeom,
    chairGeom,
    confTableGeom,
    coolerGeom,
    credenzaGeom,
    planterGeom,
    shelfGeom,
    courtyardTreeGeom,
    courtyardBirchGeom,
    whiteboardTex,
    confScreenTex,
  ]);

  const { cubicles, chairs, planters, shelves, outdoorTrees, outdoorBirches } = useMemo(() => {
    const cubList: PropTransformInstance[] = [
      { pos: [-6.6, 0, -4.4], rot: [0, Math.PI / 2, 0] },
      { pos: [-6.6, 0, -0.8], rot: [0, Math.PI / 2, 0] },
      { pos: [-6.6, 0, 2.8], rot: [0, Math.PI / 2, 0] },
      { pos: [6.6, 0, -4.4], rot: [0, -Math.PI / 2, 0] },
      { pos: [6.6, 0, -0.8], rot: [0, -Math.PI / 2, 0] },
      { pos: [6.6, 0, 2.8], rot: [0, -Math.PI / 2, 0] },
    ];

    const chairList: PropTransformInstance[] = [
      { pos: [-6.15, 0, -4.4], rot: [0, -Math.PI / 2 + 0.18, 0] },
      { pos: [-6.15, 0, -0.8], rot: [0, -Math.PI / 2 - 0.14, 0] },
      { pos: [-6.15, 0, 2.8], rot: [0, -Math.PI / 2 + 0.1, 0] },
      { pos: [6.15, 0, -4.4], rot: [0, Math.PI / 2 - 0.18, 0] },
      { pos: [6.15, 0, -0.8], rot: [0, Math.PI / 2 + 0.12, 0] },
      { pos: [6.15, 0, 2.8], rot: [0, Math.PI / 2 - 0.1, 0] },
      { pos: [-5.7, 0, -9.95], rot: [0, Math.PI, 0] },
      { pos: [-4.6, 0, -9.95], rot: [0, Math.PI, 0] },
      { pos: [-3.5, 0, -9.95], rot: [0, Math.PI, 0] },
      { pos: [-5.7, 0, -11.65], rot: [0, 0, 0] },
      { pos: [-4.6, 0, -11.65], rot: [0, 0, 0] },
      { pos: [-3.5, 0, -11.65], rot: [0, 0, 0] },
      { pos: [5.4, 0, -11.4], rot: [0, 0.25, 0] },
      { pos: [4.5, 0, -9.8], rot: [0, Math.PI - 0.2, 0] },
    ];

    const planterList: PropTransformInstance[] = [
      { pos: [-4.2, 0, -6.8], scale: 0.96 },
      { pos: [4.2, 0, -6.8], scale: 0.96 },
      { pos: [-8.2, 0, -6.8], scale: 1.04 },
      { pos: [8.2, 0, -6.8], scale: 1.04 },
      { pos: [-4.6, 0, 5.2], scale: 1.0 },
      { pos: [4.6, 0, 5.2], scale: 1.0 },
    ];

    const shelfList: PropTransformInstance[] = [
      { pos: [7.6, 0, -12.6], rot: [0, 0, 0] },
      { pos: [5.6, 0, -12.6], rot: [0, 0, 0] },
      { pos: [-8.4, 0, 5.6], rot: [0, Math.PI / 2, 0] },
    ];

    const extTrees: PropTransformInstance[] = [
      { pos: [-14.2, -0.1, -6.5], rot: [0, 0.5, 0], scale: 1.15 },
      { pos: [-15.4, -0.1, 0.8], rot: [0, 2.1, 0], scale: 1.05 },
      { pos: [14.2, -0.1, -6.5], rot: [0, -0.6, 0], scale: 1.15 },
      { pos: [15.4, -0.1, 0.8], rot: [0, -2.0, 0], scale: 1.05 },
    ];
    const extBirches: PropTransformInstance[] = [
      { pos: [-13.6, -0.1, -2.8], rot: [0, 1.1, 0], scale: 1.05 },
      { pos: [-14.8, -0.1, 4.4], rot: [0, 0.3, 0], scale: 0.98 },
      { pos: [13.6, -0.1, -2.8], rot: [0, -1.2, 0], scale: 1.05 },
      { pos: [14.8, -0.1, 4.4], rot: [0, -0.4, 0], scale: 0.98 },
    ];

    return {
      cubicles: cubList,
      chairs: chairList,
      planters: planterList,
      shelves: shelfList,
      outdoorTrees: extTrees,
      outdoorBirches: extBirches,
    };
  }, []);

  return (
    <group name="rotunda-office-props">
      {/* Woven Warm Oatmeal Bouclé Studio Rug under the Collaboration Zone */}
      <mesh position={[0, 0.003, -2.2]} rotation={[-Math.PI / 2, 0, 0]} raycast={NOOP_RAYCAST}>
        <planeGeometry args={[8.4, 9.2]} />
        <meshStandardMaterial color="#ddd6ca" roughness={0.95} metalness={0} />
      </mesh>

      <ArchetypeBatch geometry={cubicleGeom} instances={cubicles} roughness={0.72} metalness={0.06} />
      <ArchetypeBatch geometry={chairGeom} instances={chairs} roughness={0.6} metalness={0.16} />
      <ArchetypeBatch geometry={planterGeom} instances={planters} roughness={0.78} metalness={0.02} />
      <ArchetypeBatch geometry={shelfGeom} instances={shelves} roughness={0.68} metalness={0.08} />

      {/* Hospitality Espresso & Hydration Nook */}
      <mesh geometry={coolerGeom} position={[-0.85, 0, -11.8]} raycast={NOOP_RAYCAST}>
        <meshStandardMaterial vertexColors roughness={0.48} metalness={0.08} />
      </mesh>
      <mesh geometry={credenzaGeom} position={[0.95, 0, -12.2]} scale={0.78} raycast={NOOP_RAYCAST}>
        <meshStandardMaterial vertexColors roughness={0.5} metalness={0.1} />
      </mesh>

      {/* ── Smoked-Glass & Blackened-Bronze Boardroom (Rear-Left) ── */}
      <group name="office-glass-conference-room">
        <mesh geometry={confTableGeom} position={[-4.6, 0, -10.8]} raycast={NOOP_RAYCAST}>
          <meshStandardMaterial vertexColors roughness={0.48} metalness={0.08} />
        </mesh>
        <mesh position={[-5.6, 1.85, -8.4]} raycast={NOOP_RAYCAST}>
          <planeGeometry args={[5.6, 3.7]} />
          <meshBasicMaterial color="#cbd5e1" transparent opacity={0.16} side={THREE.DoubleSide} depthWrite={false} />
        </mesh>
        <mesh position={[-5.1, 3.72, -8.4]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[7.4, 0.08, 0.08]} />
          <meshStandardMaterial color="#23262d" metalness={0.72} roughness={0.34} />
        </mesh>
        {[-8.8, -5.8, -2.8, -1.4].map((mx) => (
          <mesh key={mx} position={[mx, 1.85, -8.4]} raycast={NOOP_RAYCAST}>
            <boxGeometry args={[0.055, 3.7, 0.075]} />
            <meshStandardMaterial color="#23262d" metalness={0.72} roughness={0.34} />
          </mesh>
        ))}
        <mesh position={[-1.4, 1.85, -10.7]} rotation={[0, Math.PI / 2, 0]} raycast={NOOP_RAYCAST}>
          <planeGeometry args={[4.6, 3.7]} />
          <meshBasicMaterial color="#cbd5e1" transparent opacity={0.14} side={THREE.DoubleSide} depthWrite={false} />
        </mesh>
        {confScreenTex && (
          <group position={[-4.6, 1.85, -12.88]}>
            <mesh raycast={NOOP_RAYCAST}>
              <boxGeometry args={[2.35, 1.32, 0.045]} />
              <meshStandardMaterial color="#181b22" roughness={0.35} metalness={0.5} />
            </mesh>
            <mesh position={[0, 0, 0.028]} raycast={NOOP_RAYCAST}>
              <planeGeometry args={[2.24, 1.22]} />
              <meshBasicMaterial map={confScreenTex} toneMapped={false} />
            </mesh>
          </group>
        )}
      </group>

      {/* ── Smoked-Glass Partner Studio (Rear-Right) ── */}
      <group name="office-glass-manager-room">
        <mesh geometry={cubicleGeom} position={[5.4, 0, -10.6]} rotation={[0, Math.PI, 0]} raycast={NOOP_RAYCAST}>
          <meshStandardMaterial vertexColors roughness={0.7} metalness={0.06} />
        </mesh>
        <mesh position={[6.1, 1.85, -8.4]} raycast={NOOP_RAYCAST}>
          <planeGeometry args={[5.4, 3.7]} />
          <meshBasicMaterial color="#cbd5e1" transparent opacity={0.16} side={THREE.DoubleSide} depthWrite={false} />
        </mesh>
        <mesh position={[5.6, 3.72, -8.4]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[6.4, 0.08, 0.08]} />
          <meshStandardMaterial color="#23262d" metalness={0.72} roughness={0.34} />
        </mesh>
        {[2.4, 3.4, 6.2, 8.8].map((mx) => (
          <mesh key={mx} position={[mx, 1.85, -8.4]} raycast={NOOP_RAYCAST}>
            <boxGeometry args={[0.055, 3.7, 0.075]} />
            <meshStandardMaterial color="#23262d" metalness={0.72} roughness={0.34} />
          </mesh>
        ))}
        {whiteboardTex && (
          <group position={[2.8, 1.48, -6.2]} rotation={[0, -0.35, 0]}>
            <mesh raycast={NOOP_RAYCAST}>
              <boxGeometry args={[1.86, 1.08, 0.045]} />
              <meshStandardMaterial color="#252830" roughness={0.38} metalness={0.58} />
            </mesh>
            <mesh position={[0, 0, 0.028]} raycast={NOOP_RAYCAST}>
              <planeGeometry args={[1.76, 0.98]} />
              <meshBasicMaterial map={whiteboardTex} toneMapped={false} />
            </mesh>
          </group>
        )}
      </group>

      {/* Exterior Courtyard Lawn & Olive/Birch Groves outside Left & Right Curtain Walls */}
      {[-15.5, 15.5].map((gx) => (
        <mesh key={gx} position={[gx, -0.05, -2.5]} rotation={[-Math.PI / 2, 0, 0]} raycast={NOOP_RAYCAST}>
          <planeGeometry args={[12, 26]} />
          <meshStandardMaterial color="#728a62" roughness={0.94} metalness={0} />
        </mesh>
      ))}
      <ArchetypeBatch geometry={courtyardTreeGeom} instances={outdoorTrees} roughness={0.86} metalness={0.01} />
      <ArchetypeBatch geometry={courtyardBirchGeom} instances={outdoorBirches} roughness={0.84} metalness={0.01} />
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  5. Quest Night Sanctuary ("dark-lab") — Obsidian & Warm 3000K Coves       */
/* -------------------------------------------------------------------------- */

function createServerCabinetGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  parts.push(createRoundedBoxPart(0.88, 2.48, 0.92, 0.04, [0, 1.24, 0], { color: "#141820", aoStrength: 0.32 }));
  parts.push(createRoundedBoxPart(0.8, 2.34, 0.04, 0.02, [0, 1.24, 0.45], { color: "#1e232e", aoFloorY: 0.1 }));
  return mergePartGeometries(parts);
}

export function DarkLabEnvironmentProps(): ReactElement {
  const rackGeom = useMemo(() => createServerCabinetGeometry(), []);
  const benchGeom = useMemo(() => createLabWorkbenchGeometry(), []);
  const chairGeom = useMemo(() => createErgonomicTaskChairGeometry(), []);
  const ledGeom = useMemo(
    () => createRoundedBoxPart(0.58, 0.014, 0.014, 0.004, [0, 0, 0], { color: "#fde68a", aoStrength: 0 }),
    [],
  );

  useEffect(() => {
    return () => {
      rackGeom.dispose();
      benchGeom.dispose();
      chairGeom.dispose();
      ledGeom.dispose();
    };
  }, [rackGeom, benchGeom, chairGeom, ledGeom]);

  const { racks, leds, benches, chairs } = useMemo(() => {
    const rackList: PropTransformInstance[] = [];
    const ledList: PropTransformInstance[] = [];
    const rackAngles = [-2.45, -2.18, -1.9, -0.95, -0.68, -0.4, 2.45, 2.72];
    const ledColors = ["#fde68a", "#e2e8f0", "#f59e0b", "#cbd5e1"];

    rackAngles.forEach((a, idx) => {
      const r = 9.2;
      const x = Math.cos(a) * r;
      const z = -2.0 + Math.sin(a) * r;
      const yaw = Math.atan2(-x, -2.0 - z);
      rackList.push({ pos: [x, 0, z], rot: [0, yaw, 0] });
      for (let row = 0; row < 3; row++) {
        const ly = 0.72 + row * 0.62;
        ledList.push({
          pos: [x + Math.sin(yaw) * 0.48, ly, z + Math.cos(yaw) * 0.48],
          rot: [0, yaw, 0],
          tint: ledColors[(idx + row) % ledColors.length],
        });
      }
    });

    const benchList: PropTransformInstance[] = [
      { pos: [-5.8, 0, -4.6], rot: [0, Math.PI * 0.35, 0], tint: "#94a3b8" },
      { pos: [5.8, 0, -4.6], rot: [0, -Math.PI * 0.35, 0], tint: "#94a3b8" },
    ];
    const chairList: PropTransformInstance[] = [
      { pos: [-5.1, 0, -4.1], rot: [0, -Math.PI * 0.65, 0] },
      { pos: [5.1, 0, -4.1], rot: [0, Math.PI * 0.65, 0] },
    ];

    return { racks: rackList, leds: ledList, benches: benchList, chairs: chairList };
  }, []);

  return (
    <group name="rotunda-darklab-props">
      <ArchetypeBatch geometry={rackGeom} instances={racks} roughness={0.38} metalness={0.62} />
      <ArchetypeBatch geometry={ledGeom} instances={leds} unlit opacity={0.75} />
      <ArchetypeBatch geometry={benchGeom} instances={benches} roughness={0.46} metalness={0.35} />
      <ArchetypeBatch geometry={chairGeom} instances={chairs} roughness={0.55} metalness={0.25} />

      {/* Rear Smoked-Glass Acoustic Control Gallery Window (`z = -12.6m`) */}
      <group position={[0, 2.1, -12.6]}>
        <mesh raycast={NOOP_RAYCAST}>
          <boxGeometry args={[10.4, 3.8, 0.36]} />
          <meshStandardMaterial color="#121620" roughness={0.46} metalness={0.55} />
        </mesh>
        <mesh position={[0, 0.15, 0.2]} raycast={NOOP_RAYCAST}>
          <planeGeometry args={[9.2, 2.2]} />
          <meshBasicMaterial color="#94a3b8" transparent opacity={0.12} toneMapped={false} />
        </mesh>
        <mesh position={[0, 1.26, 0.21]} raycast={NOOP_RAYCAST}>
          <boxGeometry args={[9.2, 0.02, 0.02]} />
          <meshBasicMaterial color="#fde68a" transparent opacity={0.62} toneMapped={false} />
        </mesh>
      </group>
    </group>
  );
}
