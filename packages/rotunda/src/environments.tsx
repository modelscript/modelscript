// SPDX-License-Identifier: AGPL-3.0-or-later

import { Environment, Grid, Lightformer, MeshReflectorMaterial } from "@react-three/drei";
import { useFrame, useThree } from "@react-three/fiber";
import { useXR } from "@react-three/xr";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, type ReactElement } from "react";
import * as THREE from "three";
import {
  AtriumEnvironmentProps,
  DarkLabEnvironmentProps,
  OfficeEnvironmentProps,
  OutdoorsEnvironmentProps,
  WarehouseEnvironmentProps,
} from "./environment-props.js";
import {
  createArchitecturalWoodPbr,
  createBrushedAluminumPbr,
  createDarkBasaltPbr,
  createHonedTravertinePbr,
  createMeadowGrassPbr,
  createPolishedConcretePbr,
  createProvingPadStonePbr,
  createRadialContactShadowTexture,
  createRotundaEnvironmentHdri,
} from "./procedural-pbr.js";
import { SparkSplatEnvironment, type ResolvedSplatEnvironmentConfig } from "./splat-environment.js";
import {
  getRotundaEnvironmentExposure,
  type RotundaEnvironmentId,
  type RotundaEnvironmentRenderMode,
  type RotundaScaleMode,
  type RotundaSplatLoadStatus,
} from "./types.js";

export interface RotundaEnvironmentProps {
  environment: RotundaEnvironmentId;
  plinthCenter: [number, number, number];
  scaleMode: RotundaScaleMode;
  renderMode?: RotundaEnvironmentRenderMode | undefined;
  splatConfig?: ResolvedSplatEnvironmentConfig | null | undefined;
  splatLodBudget?: number | undefined;
  isInXr?: boolean | undefined;
  onSplatStatusChange?: ((status: RotundaSplatLoadStatus, error?: string | null) => void) | undefined;
}

export interface EnvironmentSceneBackdrop {
  background: string | null;
  isLight: boolean;
}

/**
 * Returns the canonical scene background color and light/dark classification
 * for each Engineering Rotunda environment preset (used by UI chrome & tests).
 */
export function getEnvironmentSceneBackdrop(env: RotundaEnvironmentId): EnvironmentSceneBackdrop {
  switch (env) {
    case "atrium":
      return { background: "#eef2f6", isLight: true };
    case "warehouse":
      return { background: "#cfd9e6", isLight: true };
    case "office":
      return { background: "#e8eef5", isLight: true };
    case "outdoors":
      return { background: "#8ec5f8", isLight: true };
    case "dark-lab":
      return { background: "#050914", isLight: false };
    case "passthrough":
      return { background: null, isLight: false };
  }
}

export interface SceneBackdropSyncProps {
  environment: RotundaEnvironmentId;
  background: string | null;
  fogColor?: string | undefined;
  fogNear?: number | undefined;
  fogFar?: number | undefined;
  transparent: boolean;
  exposure?: number | undefined;
  useSkyDome?: boolean | undefined;
  applyHdri?: boolean | undefined;
}

/**
 * Synchronizes `THREE.Scene.background`, `THREE.Scene.fog`, WebGL clear color/alpha,
 * per-environment tone-mapping exposure, and high-definition procedural equirectangular HDRI PMREM IBL
 * (`scene.environment`) directly onto the root scene — zero per-frame stereo cost on Quest 2/3.
 */
export function SceneBackdropAndHdriSync({
  environment,
  background,
  fogColor,
  fogNear,
  fogFar,
  transparent,
  exposure: exposureOverride,
  useSkyDome = false,
  applyHdri = true,
}: SceneBackdropSyncProps): ReactElement | null {
  const { gl, scene } = useThree();
  const exposure = exposureOverride ?? getRotundaEnvironmentExposure(environment);

  const hdri = useMemo(
    () =>
      applyHdri || useSkyDome
        ? createRotundaEnvironmentHdri(
            applyHdri ? gl : null,
            environment,
            useSkyDome ? 1536 : 512,
            useSkyDome ? 768 : 256,
          )
        : null,
    [gl, environment, applyHdri, useSkyDome],
  );

  useEffect(() => {
    return () => {
      hdri?.dispose();
    };
  }, [hdri]);

  useEffect(() => {
    const prevBackground = scene.background;
    const prevFog = scene.fog;
    const prevEnv = scene.environment;
    const prevExposure = gl.toneMappingExposure;
    const prevClearColor = new THREE.Color();
    gl.getClearColor(prevClearColor);
    const prevClearAlpha = gl.getClearAlpha();

    gl.toneMappingExposure = exposure;
    if (applyHdri && hdri?.envMap) {
      scene.environment = hdri.envMap;
    }

    if (transparent || background === null) {
      scene.background = null;
      scene.fog = null;
      gl.setClearColor(0x000000, 0);
      gl.setClearAlpha(0);
    } else {
      const bgColor = new THREE.Color(background);
      scene.background = bgColor;
      scene.fog =
        fogColor !== undefined && fogNear !== undefined && fogFar !== undefined
          ? new THREE.Fog(fogColor, fogNear, fogFar)
          : null;
      gl.setClearColor(bgColor, 1);
      gl.setClearAlpha(1);
    }

    return () => {
      scene.background = prevBackground;
      scene.fog = prevFog;
      if (applyHdri && hdri) {
        scene.environment = prevEnv;
      }
      gl.toneMappingExposure = prevExposure;
      gl.setClearColor(prevClearColor, prevClearAlpha);
      gl.setClearAlpha(prevClearAlpha);
    };
  }, [gl, scene, hdri, applyHdri, background, fogColor, fogNear, fogFar, transparent, exposure]);

  if (!useSkyDome || transparent || !hdri) {
    return null;
  }

  return (
    <mesh renderOrder={-10} frustumCulled={false}>
      <sphereGeometry args={[176, 64, 36]} />
      <meshBasicMaterial map={hdri.skyTexture} side={THREE.BackSide} depthWrite={false} fog={false} />
    </mesh>
  );
}

/* -------------------------------------------------------------------------- */
/*  Deterministic Terrain & Utility Helpers (Offline / SSR Safe)              */
/* -------------------------------------------------------------------------- */

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function sampleLakesideParkHeight(x: number, z: number, plinthX: number, plinthZ: number, flatRadius: number): number {
  const lakeBandZ = 1 - smoothstep(16, 30, z) - (1 - smoothstep(-74, -56, z));
  const lakeShoreBlend = smoothstep(9.2, 16.5, x) * Math.max(0, Math.min(1, lakeBandZ));
  if (lakeShoreBlend > 0.001) {
    const lakeBed = -0.82 - smoothstep(16, 36, x) * 0.48;
    const baseFlat = -0.02;
    return baseFlat + (lakeBed - baseFlat) * lakeShoreBlend;
  }

  const dClear = Math.min(Math.hypot(x - plinthX, z - plinthZ), Math.hypot(x, z));
  if (dClear <= flatRadius) {
    return -0.02;
  }

  const blend = smoothstep(flatRadius, flatRadius + 24.0, dClear);
  const gentleKnolls =
    Math.sin(x * 0.032 + 0.4) * Math.cos(z * 0.028 - 0.2) * 1.25 + Math.cos((x - z) * 0.022) * 0.78 + 0.4;
  const horizonRise = smoothstep(48, 98, dClear) * 4.2;
  return -0.02 + (Math.max(0, gentleKnolls) + horizonRise) * blend;
}

function createLakesideParkTerrainGeometry(plinthX: number, plinthZ: number, flatRadius: number): THREE.BufferGeometry {
  const geom = new THREE.PlaneGeometry(210, 210, 72, 72);
  geom.rotateX(-Math.PI / 2);

  const pos = geom.attributes["position"];
  if (!pos) return geom;

  const count = pos.count;
  const colors = new Float32Array(count * 3);
  const lawnBase = new THREE.Color("#cfd9c2");
  const sunlitLawn = new THREE.Color("#e0e6d2");
  const shoreSand = new THREE.Color("#d4cab8");
  const lakeBedTint = new THREE.Color("#3b5d70");
  const distantHill = new THREE.Color("#c8d5c2");
  const scratch = new THREE.Color();

  for (let i = 0; i < count; i++) {
    const x = pos.getX(i);
    const z = pos.getZ(i);
    const y = sampleLakesideParkHeight(x, z, plinthX, plinthZ, flatRadius);
    pos.setY(i, y);

    const meadowPatch = 0.5 + 0.5 * Math.sin(x * 0.055 + 0.5) * Math.cos(z * 0.06 - 0.3);
    scratch.copy(lawnBase).lerp(sunlitLawn, meadowPatch * 0.6);

    if (y < -0.04) {
      const shoreT = smoothstep(-0.03, -0.26, y);
      const deepT = smoothstep(-0.26, -0.78, y);
      scratch.lerp(shoreSand, shoreT);
      scratch.lerp(lakeBedTint, deepT);
    } else if (y > 0.25) {
      scratch.lerp(distantHill, smoothstep(0.25, 4.5, y) * 0.45);
    }

    colors[i * 3] = scratch.r;
    colors[i * 3 + 1] = scratch.g;
    colors[i * 3 + 2] = scratch.b;
  }

  pos.needsUpdate = true;
  geom.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();
  return geom;
}

function createWaterRippleNormalMap(size = 128): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = (y / size) * Math.PI * 2;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const dx = Math.cos(u * 3 + Math.sin(v * 2)) * 0.1 + Math.cos(u * 7 - v * 5) * 0.05;
      const dy = Math.sin(v * 4 + Math.cos(u * 2)) * 0.1 + Math.sin(v * 6 + u * 4) * 0.05;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const idx = (y * size + x) * 4;
      data[idx] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((-dy * inv * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(20, 20);
  tex.colorSpace = THREE.NoColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

interface SubEnvProps {
  plinthX: number;
  plinthZ: number;
  bayScale: number;
}

/* -------------------------------------------------------------------------- */
/*  0. Quest 2 Horizon Cliffside Villa ("atrium") — Boot Home Sanctuary       */
/* -------------------------------------------------------------------------- */

const PAVILION_CENTER_Z = -2.2;
const PAVILION_RADIUS = 12.6;
const PAVILION_RIB_COUNT = 28;
const PAVILION_COLUMN_ANGLES = [-2.52, -1.96, -1.42, -0.96, 0.96, 1.42, 1.96, 2.52] as const;

const AtriumLightformerEnvironment = memo(function AtriumLightformerEnvironment(): ReactElement {
  return (
    <Environment frames={1} resolution={256} background={false}>
      <color attach="background" args={["#d8e2ee"]} />
      {/* Sunlit overhead glass oculus */}
      <Lightformer form="circle" intensity={2.6} color="#fff7e8" position={[0, 10, -2]} scale={8.2} />
      {/* Golden-hour mountain & lake horizon window */}
      <Lightformer form="rect" intensity={1.95} color="#f7efe4" position={[0, 3.6, -14]} scale={[22, 7.2, 1]} />
      <Lightformer
        form="rect"
        intensity={1.25}
        color="#fff2de"
        position={[11, 3.5, -4]}
        rotation={[0, -Math.PI / 2, 0]}
        scale={[14, 5.2, 1]}
      />
      <Lightformer
        form="rect"
        intensity={1.15}
        color="#e6f0fa"
        position={[-11, 3.5, -4]}
        rotation={[0, Math.PI / 2, 0]}
        scale={[14, 5.2, 1]}
      />
      {/* Warm travertine & walnut bounce */}
      <Lightformer
        form="rect"
        intensity={0.85}
        color="#e8dfd2"
        position={[0, -2.2, 0]}
        rotation={[-Math.PI / 2, 0, 0]}
        scale={[30, 30, 1]}
      />
    </Environment>
  );
});

function AtriumShadowMapController({ enabled }: { enabled: boolean }): null {
  const gl = useThree((s) => s.gl);
  useLayoutEffect(() => {
    const prevEnabled = gl.shadowMap.enabled;
    const prevType = gl.shadowMap.type;
    gl.shadowMap.enabled = enabled;
    gl.shadowMap.type = THREE.PCFShadowMap;
    gl.shadowMap.needsUpdate = true;
    return () => {
      gl.shadowMap.enabled = prevEnabled;
      gl.shadowMap.type = prevType;
      gl.shadowMap.needsUpdate = true;
    };
  }, [gl, enabled]);
  return null;
}

function AtriumContactShadow({
  plinthX,
  plinthZ,
  bayScale,
}: {
  plinthX: number;
  plinthZ: number;
  bayScale: number;
}): ReactElement {
  const decalTex = useMemo(() => createRadialContactShadowTexture(0.24, 0.08, 128), []);
  useEffect(() => {
    return () => decalTex.dispose();
  }, [decalTex]);

  const size = 3.2 * (bayScale > 1.2 ? 1.2 : 1);
  return (
    <mesh position={[plinthX, 0.003, plinthZ]} rotation={[-Math.PI / 2, 0, 0]}>
      <circleGeometry args={[size * 0.5, 48]} />
      <meshBasicMaterial map={decalTex} transparent depthWrite={false} />
    </mesh>
  );
}

function AtriumEnvironment({ plinthX, plinthZ, bayScale }: SubEnvProps): ReactElement {
  const isInXr = useXR((s) => s.session != null);
  const travertinePbr = useMemo(() => createHonedTravertinePbr(9, 9, 256), []);
  const walnutPbr = useMemo(() => createArchitecturalWoodPbr(1, 3, 128, "walnut"), []);
  const waterNormal = useMemo(() => createWaterRippleNormalMap(128), []);

  // Architectural vaulted sand-plaster canopy + substantial dark American walnut radial rafters
  const { canopyGeom, curvedRibGeom } = useMemo(() => {
    const pts: THREE.Vector2[] = [];
    const ribPts: THREE.Vector3[] = [];
    const steps = 20;
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const r = PAVILION_RADIUS + 0.35 + (4.3 - (PAVILION_RADIUS + 0.35)) * t;
      const y = 4.55 + (8.25 - 4.55) * Math.sin((t * Math.PI) / 2);
      pts.push(new THREE.Vector2(r, y));
      ribPts.push(new THREE.Vector3(0, y - 0.09, r));
    }
    const g = new THREE.LatheGeometry(pts, 72);
    g.translate(0, 0, PAVILION_CENTER_Z);
    g.computeVertexNormals();

    // Extrude a rectangular architectural timber rafter cross-section along the vault curve
    const ribCurve = new THREE.CatmullRomCurve3(ribPts);
    const rafterProfile = new THREE.Shape();
    const hw = 0.048;
    const hh = 0.095;
    rafterProfile.moveTo(-hw, -hh);
    rafterProfile.lineTo(hw, -hh);
    rafterProfile.lineTo(hw, hh);
    rafterProfile.lineTo(-hw, hh);
    rafterProfile.closePath();
    const rg = new THREE.ExtrudeGeometry(rafterProfile, {
      steps: 18,
      bevelEnabled: false,
      extrudePath: ribCurve,
    });
    rg.computeVertexNormals();
    return { canopyGeom: g, curvedRibGeom: rg };
  }, []);

  useEffect(() => {
    return () => {
      travertinePbr.dispose();
      walnutPbr.dispose();
      waterNormal.dispose();
      canopyGeom.dispose();
      curvedRibGeom.dispose();
    };
  }, [travertinePbr, walnutPbr, waterNormal, canopyGeom, curvedRibGeom]);

  const ribsRef = useRef<THREE.InstancedMesh | null>(null);
  useLayoutEffect(() => {
    const mesh = ribsRef.current;
    if (!mesh) return;
    const dummy = new THREE.Object3D();
    for (let i = 0; i < PAVILION_RIB_COUNT; i++) {
      const a = (i / PAVILION_RIB_COUNT) * Math.PI * 2;
      dummy.position.set(0, 0, PAVILION_CENTER_Z);
      dummy.rotation.set(0, a, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }, []);

  useFrame((_, delta) => {
    waterNormal.offset.x = (waterNormal.offset.x + delta * 0.009) % 1;
    waterNormal.offset.y = (waterNormal.offset.y + delta * 0.006) % 1;
  });

  return (
    <group name="rotunda-env-atrium">
      <SceneBackdropAndHdriSync
        environment="atrium"
        background="#eef2f6"
        fogColor="#dde5ef"
        fogNear={56}
        fogFar={172}
        transparent={false}
        useSkyDome={true}
        applyHdri={isInXr}
      />
      {!isInXr && <AtriumLightformerEnvironment />}
      <AtriumShadowMapController enabled={!isInXr} />

      <hemisphereLight args={["#fffaf2", "#ddd3c4", 0.52]} />
      <directionalLight
        position={[16, 22, -20]}
        intensity={isInXr ? 1.15 : 1.5}
        color="#fff3de"
        castShadow={!isInXr}
        shadow-mapSize-width={2048}
        shadow-mapSize-height={2048}
        shadow-camera-left={-15}
        shadow-camera-right={15}
        shadow-camera-top={15}
        shadow-camera-bottom={-15}
        shadow-bias={-0.0004}
      />

      {/* Deep Sapphire-Slate Alpine Infinity Lake surrounding the Cliffside Villa Terrace */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -1.38, PAVILION_CENTER_Z]}>
        <ringGeometry args={[PAVILION_RADIUS - 0.2, 165, 96]} />
        <meshStandardMaterial
          color="#24526e"
          normalMap={waterNormal}
          normalScale={new THREE.Vector2(0.14, 0.14)}
          roughness={0.24}
          metalness={0.08}
          envMapIntensity={0.45}
        />
      </mesh>

      {/* Main Circular Honed Roman Travertine Villa Terrace */}
      {isInXr ? (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, PAVILION_CENTER_Z]}>
          <circleGeometry args={[PAVILION_RADIUS, 72]} />
          <meshStandardMaterial
            map={travertinePbr.map}
            normalMap={travertinePbr.normalMap}
            normalScale={new THREE.Vector2(0.2, 0.2)}
            roughnessMap={travertinePbr.roughnessMap}
            color="#f6f2ea"
            roughness={0.6}
            metalness={0.03}
            envMapIntensity={0.82}
          />
        </mesh>
      ) : (
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, PAVILION_CENTER_Z]} receiveShadow>
          <circleGeometry args={[PAVILION_RADIUS, 96]} />
          <MeshReflectorMaterial
            map={travertinePbr.map}
            roughnessMap={travertinePbr.roughnessMap}
            color="#f7f3eb"
            roughness={0.62}
            metalness={0.02}
            envMapIntensity={0.82}
            resolution={512}
            blur={[380, 140]}
            mixBlur={1.1}
            mixStrength={0.36}
            mirror={0.16}
            depthScale={0.6}
            reflectorOffset={0.001}
          />
        </mesh>
      )}

      {/* Architectural Travertine Terrace Coping + Warm 3000K Perimeter Step Cove */}
      <mesh position={[0, -0.22, PAVILION_CENTER_Z]}>
        <cylinderGeometry args={[PAVILION_RADIUS + 0.08, PAVILION_RADIUS - 0.15, 0.44, 72]} />
        <meshStandardMaterial color="#dfd8cc" roughness={0.66} metalness={0.04} />
      </mesh>
      <mesh position={[0, 0.06, PAVILION_CENTER_Z]} rotation={[Math.PI / 2, 0, Math.PI - 1.9]}>
        <torusGeometry args={[PAVILION_RADIUS - 0.08, 0.045, 8, 64, 3.8]} />
        <meshStandardMaterial color="#e5dfd3" roughness={0.62} metalness={0.04} />
      </mesh>

      {/* Ultra-Clear Architectural Smoked-Crystal Balustrade + Blackened-Bronze Handrail (`-108° .. +108°`) */}
      <mesh position={[0, 0.52, PAVILION_CENTER_Z]}>
        <cylinderGeometry
          args={[PAVILION_RADIUS - 0.12, PAVILION_RADIUS - 0.12, 0.96, 64, 1, true, Math.PI - 1.9, 3.8]}
        />
        <meshBasicMaterial color="#cbd5e1" transparent opacity={0.11} side={THREE.DoubleSide} depthWrite={false} />
      </mesh>
      <mesh position={[0, 1.01, PAVILION_CENTER_Z]} rotation={[Math.PI / 2, 0, Math.PI - 1.9]}>
        <torusGeometry args={[PAVILION_RADIUS - 0.12, 0.02, 10, 64, 3.8]} />
        <meshStandardMaterial color="#252830" metalness={0.72} roughness={0.32} />
      </mesh>

      {/* Curved Rear Warm Sand-Limestone Villa Sanctuary Wall (`+Z` hemisphere) + 3000K Indirect Cove */}
      <mesh position={[0, 2.28, PAVILION_CENTER_Z]}>
        <cylinderGeometry args={[PAVILION_RADIUS - 0.05, PAVILION_RADIUS - 0.05, 4.55, 64, 1, true, -1.18, 2.36]} />
        <meshStandardMaterial color="#ede7dc" roughness={0.84} metalness={0.02} side={THREE.DoubleSide} />
      </mesh>
      <mesh position={[0, 4.48, PAVILION_CENTER_Z]} rotation={[Math.PI / 2, 0, -1.18]}>
        <torusGeometry args={[PAVILION_RADIUS - 0.12, 0.022, 8, 48, 2.36]} />
        <meshBasicMaterial color="#ffedd5" toneMapped={false} />
      </mesh>

      {/* Architectural Blackened-Bronze & Dark-Walnut Portal Piers supporting the Vaulted Canopy */}
      {PAVILION_COLUMN_ANGLES.map((ang, idx) => {
        const px = Math.sin(ang) * (PAVILION_RADIUS - 0.28);
        const pz = PAVILION_CENTER_Z + Math.cos(ang) * (PAVILION_RADIUS - 0.28);
        return (
          <group key={idx} position={[px, 2.28, pz]} rotation={[0, ang, 0]}>
            <mesh castShadow={!isInXr}>
              <boxGeometry args={[0.22, 4.55, 0.36]} />
              <meshStandardMaterial color="#252830" metalness={0.68} roughness={0.34} />
            </mesh>
            <mesh position={[0, 0, -0.02]}>
              <boxGeometry args={[0.12, 4.45, 0.38]} />
              <meshStandardMaterial
                map={walnutPbr.map}
                roughnessMap={walnutPbr.roughnessMap}
                color="#c8a88c"
                roughness={0.52}
                metalness={0.04}
              />
            </mesh>
          </group>
        );
      })}

      {/* Vaulted Sand-Plaster Dome + Blackened-Bronze Ring Beams + 28 Dark American Walnut Rafters + 3000K Oculus Cove */}
      <mesh geometry={canopyGeom} castShadow={!isInXr}>
        <meshStandardMaterial color="#ede7dc" roughness={0.8} metalness={0.02} side={THREE.DoubleSide} />
      </mesh>
      <mesh position={[0, 4.55, PAVILION_CENTER_Z]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[PAVILION_RADIUS + 0.32, 0.15, 12, 72]} />
        <meshStandardMaterial color="#252830" roughness={0.36} metalness={0.68} />
      </mesh>
      <mesh position={[0, 4.43, PAVILION_CENTER_Z]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[PAVILION_RADIUS + 0.08, 0.02, 8, 72]} />
        <meshBasicMaterial color="#ffedd5" toneMapped={false} />
      </mesh>
      <mesh position={[0, 8.25, PAVILION_CENTER_Z]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[4.3, 0.15, 12, 64]} />
        <meshStandardMaterial color="#252830" roughness={0.36} metalness={0.68} />
      </mesh>
      <mesh position={[0, 8.13, PAVILION_CENTER_Z]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[4.36, 0.022, 8, 64]} />
        <meshBasicMaterial color="#fff3db" toneMapped={false} />
      </mesh>
      <instancedMesh ref={ribsRef} args={[curvedRibGeom, undefined, PAVILION_RIB_COUNT]} frustumCulled={false}>
        <meshStandardMaterial
          map={walnutPbr.map}
          roughnessMap={walnutPbr.roughnessMap}
          color="#d4b89e"
          roughness={0.5}
          metalness={0.04}
        />
      </instancedMesh>

      <AtriumContactShadow plinthX={plinthX} plinthZ={plinthZ} bayScale={bayScale} />
      <AtriumEnvironmentProps />
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  1. Clean-Tech Industrial Design & Robotics Loft ("warehouse")             */
/* -------------------------------------------------------------------------- */

const WAREHOUSE_BAY_Z = [-18, -10, -2, 6] as const;

function WarehouseEnvironment({ plinthZ, bayScale }: SubEnvProps): ReactElement {
  const concretePbr = useMemo(() => createPolishedConcretePbr(14, 14, 256), []);
  const steelPbr = useMemo(() => createBrushedAluminumPbr(2, 4, "#3a404c", 128), []);
  const columnShadowTex = useMemo(() => createRadialContactShadowTexture(0.32, 0.12, 64), []);

  useEffect(() => {
    return () => {
      concretePbr.dispose();
      steelPbr.dispose();
      columnShadowTex.dispose();
    };
  }, [concretePbr, steelPbr, columnShadowTex]);

  const bayHalfW = 3.9 * (bayScale > 1.2 ? 1.18 : 1.0);
  const bayMinZ = plinthZ - 2.6 * bayScale;
  const bayMaxZ = 1.6;
  const bayCenterZ = (bayMinZ + bayMaxZ) * 0.5;
  const bayDepth = bayMaxZ - bayMinZ;

  return (
    <group name="rotunda-env-warehouse">
      <SceneBackdropAndHdriSync
        environment="warehouse"
        background="#cfd9e6"
        fogColor="#cfd9e6"
        fogNear={30}
        fogFar={82}
        transparent={false}
      />

      <hemisphereLight args={["#f8fafc", "#94a3b8", 1.08]} />
      <directionalLight position={[12, 15, 6]} intensity={1.48} color="#fff5e6" />
      <directionalLight position={[-10, 9, -8]} intensity={0.55} color="#dbeafe" />

      {/* Honed Satin Micro-Topping Concrete Loft Floor */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, -4]}>
        <planeGeometry args={[72, 72]} />
        <meshStandardMaterial
          map={concretePbr.map}
          normalMap={concretePbr.normalMap}
          normalScale={new THREE.Vector2(0.16, 0.16)}
          roughnessMap={concretePbr.roughnessMap}
          roughness={0.88}
          metalness={0.06}
          envMapIntensity={0.85}
        />
      </mesh>

      {/* Understated Brushed-Champagne Architectural Bay Hairline Inlay (replaces bright yellow safety tape) */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.003, bayMinZ]}>
        <planeGeometry args={[bayHalfW * 2, 0.038]} />
        <meshStandardMaterial color="#b8a07a" metalness={0.62} roughness={0.34} />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0.003, bayMaxZ]}>
        <planeGeometry args={[bayHalfW * 2, 0.038]} />
        <meshStandardMaterial color="#b8a07a" metalness={0.62} roughness={0.34} />
      </mesh>
      {[-bayHalfW, bayHalfW].map((x) => (
        <mesh key={x} rotation={[-Math.PI / 2, 0, 0]} position={[x, 0.003, bayCenterZ]}>
          <planeGeometry args={[0.038, bayDepth]} />
          <meshStandardMaterial color="#b8a07a" metalness={0.62} roughness={0.34} />
        </mesh>
      ))}

      {/* Matte Graphite Structural Steel Columns & High-Bay Roof Beams */}
      {WAREHOUSE_BAY_Z.map((z) => (
        <group key={z} position={[0, 0, z]}>
          {[-11.2, 11.2].map((x) => (
            <group key={x} position={[x, 0, 0]}>
              <mesh position={[0, 0.004, 0]} rotation={[-Math.PI / 2, 0, 0]}>
                <circleGeometry args={[0.85, 20]} />
                <meshBasicMaterial map={columnShadowTex} transparent depthWrite={false} />
              </mesh>
              <mesh position={[0, 4.4, 0]}>
                <boxGeometry args={[0.32, 8.8, 0.42]} />
                <meshStandardMaterial
                  map={steelPbr.map}
                  roughnessMap={steelPbr.roughnessMap}
                  metalness={0.68}
                  roughness={0.42}
                />
              </mesh>
              <mesh position={[0, 0.42, 0]}>
                <boxGeometry args={[0.44, 0.84, 0.48]} />
                <meshStandardMaterial color="#23262e" roughness={0.38} metalness={0.55} />
              </mesh>
            </group>
          ))}
          <mesh position={[0, 8.1, 0]}>
            <boxGeometry args={[22.8, 0.34, 0.28]} />
            <meshStandardMaterial color="#2a2f3a" metalness={0.64} roughness={0.38} />
          </mesh>
        </group>
      ))}

      {/* Diffused Daylight Skylight Bays */}
      {[-14, -6, 2].map((z) => (
        <group key={z} position={[0, 8.5, z]}>
          {[-4.4, 4.4].map((x) => (
            <mesh key={x} position={[x, 0, 0]}>
              <boxGeometry args={[5.8, 0.06, 1.1]} />
              <meshBasicMaterial color="#fffcf7" toneMapped={false} fog={false} />
            </mesh>
          ))}
        </group>
      ))}

      {/* Left Architectural Wall + Clerestory Glazing */}
      <group position={[-11.6, 0, -6]}>
        <mesh position={[0, 2.5, 0]}>
          <boxGeometry args={[0.24, 5.0, 34]} />
          <meshStandardMaterial color="#e6e8ec" roughness={0.76} metalness={0.04} />
        </mesh>
        <mesh position={[0.06, 6.2, 0]} rotation={[0, Math.PI / 2, 0]}>
          <planeGeometry args={[32, 2.2]} />
          <meshBasicMaterial color="#fff9f0" toneMapped={false} fog={false} />
        </mesh>
      </group>

      {/* Right Loft Wall with Open Sunlit Courtyard Portal (`z = -10..-2m`) */}
      <group position={[11.6, 0, -6]}>
        <mesh position={[0, 2.5, -10.5]}>
          <boxGeometry args={[0.24, 5.0, 13]} />
          <meshStandardMaterial color="#e6e8ec" roughness={0.76} metalness={0.04} />
        </mesh>
        <mesh position={[0, 2.5, 8.5]}>
          <boxGeometry args={[0.24, 5.0, 9]} />
          <meshStandardMaterial color="#e6e8ec" roughness={0.76} metalness={0.04} />
        </mesh>
        <mesh position={[-0.08, 4.15, -0.5]}>
          <boxGeometry args={[0.32, 1.7, 9.0]} />
          <meshStandardMaterial color="#272b33" roughness={0.42} metalness={0.55} />
        </mesh>
        <mesh position={[3.2, 2.0, -0.5]} rotation={[0, -Math.PI / 2, 0]}>
          <planeGeometry args={[9.4, 4.2]} />
          <meshBasicMaterial color="#f5efe6" toneMapped={false} fog={false} />
        </mesh>
        <mesh position={[-3.2, 0.004, -0.5]} rotation={[-Math.PI / 2, 0, 0]}>
          <planeGeometry args={[5.8, 7.6]} />
          <meshBasicMaterial color="#fff7e6" transparent opacity={0.24} depthWrite={false} />
        </mesh>
      </group>

      {/* Rear Architectural Bulkhead */}
      <mesh position={[0, 4.4, -22.8]}>
        <boxGeometry args={[24, 8.8, 0.36]} />
        <meshStandardMaterial color="#dfe3e8" roughness={0.76} metalness={0.04} />
      </mesh>

      <WarehouseEnvironmentProps />
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  2. Executive Architectural Design Studio ("office")                       */
/* -------------------------------------------------------------------------- */

function OfficeEnvironment(_props: SubEnvProps): ReactElement {
  const travertinePbr = useMemo(() => createHonedTravertinePbr(11, 11, 256), []);
  const walnutPbr = useMemo(() => createArchitecturalWoodPbr(1, 3, 128, "walnut"), []);
  const mullionPbr = useMemo(() => createBrushedAluminumPbr(1, 4, "#272a32", 128), []);

  useEffect(() => {
    return () => {
      travertinePbr.dispose();
      walnutPbr.dispose();
      mullionPbr.dispose();
    };
  }, [travertinePbr, walnutPbr, mullionPbr]);

  return (
    <group name="rotunda-env-office">
      <SceneBackdropAndHdriSync
        environment="office"
        background="#e8eef5"
        fogColor="#e8eef5"
        fogNear={28}
        fogFar={72}
        transparent={false}
      />

      <hemisphereLight args={["#fffdf9", "#dfd6c7", 1.04]} />
      <directionalLight position={[14, 13, 5]} intensity={1.42} color="#fff4df" />
      <directionalLight position={[-10, 8, -6]} intensity={0.56} color="#e2eefc" />

      {/* Warm Honed Travertine Studio Floor */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, 0, -3]}>
        <planeGeometry args={[52, 52]} />
        <meshStandardMaterial
          map={travertinePbr.map}
          normalMap={travertinePbr.normalMap}
          normalScale={new THREE.Vector2(0.18, 0.18)}
          roughnessMap={travertinePbr.roughnessMap}
          color="#f7f3eb"
          roughness={0.74}
          metalness={0.03}
          envMapIntensity={0.78}
        />
      </mesh>

      {/* Rear Warm Plaster Wall + Dark American Walnut Feature Wall behind Espresso Nook */}
      <mesh position={[0, 2.25, -13.0]}>
        <boxGeometry args={[20.8, 4.5, 0.28]} />
        <meshStandardMaterial color="#efeae0" roughness={0.84} metalness={0.02} />
      </mesh>
      <mesh position={[0, 2.25, -12.82]}>
        <boxGeometry args={[3.8, 4.2, 0.06]} />
        <meshStandardMaterial
          map={walnutPbr.map}
          roughnessMap={walnutPbr.roughnessMap}
          color="#cca98e"
          roughness={0.54}
          metalness={0.04}
        />
      </mesh>

      {/* Entry Wall behind User (`z = +7.8m`) */}
      <mesh position={[0, 2.25, 7.8]}>
        <boxGeometry args={[20.8, 4.5, 0.28]} />
        <meshStandardMaterial color="#efeae0" roughness={0.84} metalness={0.02} />
      </mesh>

      {/* Warm Plaster Studio Ceiling (`y = 4.52m`) + Dark Walnut Acoustic Clouds + 3000K Linear Pendants */}
      <mesh position={[0, 4.52, -2.6]} rotation={[Math.PI / 2, 0, 0]}>
        <planeGeometry args={[20.8, 21.0]} />
        <meshStandardMaterial color="#f5f1e8" roughness={0.86} metalness={0.02} />
      </mesh>
      {[-6.6, 6.6].map((cx) => (
        <mesh key={cx} position={[cx, 4.38, -1.6]}>
          <boxGeometry args={[4.4, 0.08, 14.8]} />
          <meshStandardMaterial
            map={walnutPbr.map}
            roughnessMap={walnutPbr.roughnessMap}
            color="#cca98e"
            roughness={0.56}
            metalness={0.04}
          />
        </mesh>
      ))}
      {[-9.6, -5.6, -1.6, 2.4, 5.8].map((z) => (
        <group key={z} position={[0, 4.1, z]}>
          <mesh>
            <boxGeometry args={[14.8, 0.075, 0.16]} />
            <meshStandardMaterial color="#252830" roughness={0.38} metalness={0.62} />
          </mesh>
          <mesh position={[0, -0.042, 0]}>
            <boxGeometry args={[14.2, 0.018, 0.11]} />
            <meshBasicMaterial color="#fff5e4" toneMapped={false} />
          </mesh>
        </group>
      ))}

      {/* Left & Right Blackened-Bronze Floor-to-Ceiling Curtain Walls looking out onto Courtyard Groves */}
      {[-10.2, 10.2].map((x) => {
        const inwardSign = x < 0 ? 1 : -1;
        return (
          <group key={x} position={[x, 0, -2.6]}>
            <mesh position={[0, 2.25, 0]} rotation={[0, inwardSign * (Math.PI / 2), 0]}>
              <planeGeometry args={[20.6, 4.3]} />
              <meshBasicMaterial color="#e2ecf5" transparent opacity={0.12} depthWrite={false} />
            </mesh>
            <mesh position={[0, 0.12, 0]}>
              <boxGeometry args={[0.16, 0.24, 20.8]} />
              <meshStandardMaterial map={mullionPbr.map} metalness={0.7} roughness={0.36} />
            </mesh>
            <mesh position={[0, 4.42, 0]}>
              <boxGeometry args={[0.18, 0.2, 20.8]} />
              <meshStandardMaterial map={mullionPbr.map} metalness={0.7} roughness={0.36} />
            </mesh>
            {[-10.2, -6.8, -3.4, 0, 3.4, 6.8, 10.2].map((zOff) => (
              <mesh key={zOff} position={[0, 2.25, zOff]}>
                <boxGeometry args={[0.12, 4.4, 0.07]} />
                <meshStandardMaterial map={mullionPbr.map} metalness={0.7} roughness={0.36} />
              </mesh>
            ))}
          </group>
        );
      })}

      {/* Warm Golden Sunlight Pools across the Travertine Studio Floor */}
      {[-5.2, -1.6, 2.0].map((z) => (
        <mesh key={z} rotation={[-Math.PI / 2, 0, 0]} position={[7.4, 0.004, z]}>
          <planeGeometry args={[3.2, 2.5]} />
          <meshBasicMaterial color="#fff6e0" transparent opacity={0.2} depthWrite={false} />
        </mesh>
      ))}

      <OfficeEnvironmentProps />
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  3. Quest 2 Cascadia Lakeside Terrace ("outdoors")                         */
/* -------------------------------------------------------------------------- */

function OutdoorsEnvironment({ plinthX, plinthZ, bayScale }: SubEnvProps): ReactElement {
  const flatRadius = bayScale > 1.2 ? 32.0 : 30.0;

  const sampleGroundY = useCallback(
    (x: number, z: number) => sampleLakesideParkHeight(x, z, plinthX, plinthZ, flatRadius),
    [plinthX, plinthZ, flatRadius],
  );

  const terrainGeom = useMemo(
    () => createLakesideParkTerrainGeometry(plinthX, plinthZ, flatRadius),
    [plinthX, plinthZ, flatRadius],
  );
  const grassPbr = useMemo(() => createMeadowGrassPbr(32, 32, 256), []);
  const padStonePbr = useMemo(() => createProvingPadStonePbr(3, 3, 256), []);
  const waterNormal = useMemo(() => createWaterRippleNormalMap(128), []);

  useEffect(() => {
    return () => {
      terrainGeom.dispose();
      grassPbr.dispose();
      padStonePbr.dispose();
      waterNormal.dispose();
    };
  }, [terrainGeom, grassPbr, padStonePbr, waterNormal]);

  useFrame((_, delta) => {
    waterNormal.offset.x = (waterNormal.offset.x + delta * 0.011) % 1;
    waterNormal.offset.y = (waterNormal.offset.y + delta * 0.007) % 1;
  });

  const patioRadius = 4.8 * (bayScale > 1.2 ? 1.18 : 1.0);

  return (
    <group name="rotunda-env-outdoors">
      <SceneBackdropAndHdriSync
        environment="outdoors"
        background="#8ec5f8"
        fogColor="#d8e5f2"
        fogNear={58}
        fogFar={172}
        transparent={false}
        useSkyDome={true}
      />

      <hemisphereLight args={["#e4effa", "#6e825a", 0.94]} />
      <directionalLight position={[28, 28, -28]} intensity={1.6} color="#fff4dc" />
      <directionalLight position={[-16, 12, 16]} intensity={0.42} color="#cfe4ff" />

      {/* Expansive Flat Cascadia Meadow + Gentle Horizon Foothills + Shoreline Basin */}
      <mesh geometry={terrainGeom}>
        <meshStandardMaterial
          map={grassPbr.map}
          normalMap={grassPbr.normalMap}
          normalScale={new THREE.Vector2(0.28, 0.28)}
          roughnessMap={grassPbr.roughnessMap}
          vertexColors
          roughness={0.94}
          metalness={0.01}
          envMapIntensity={0.48}
        />
      </mesh>

      {/* Deep Mirror-Calm Alpine Lake (`x = 10..96m, z = -72..24m`) */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[52, -0.32, -24]}>
        <planeGeometry args={[86, 98]} />
        <meshStandardMaterial
          color="#295873"
          normalMap={waterNormal}
          normalScale={new THREE.Vector2(0.14, 0.14)}
          roughness={0.09}
          metalness={0.24}
          envMapIntensity={1.35}
          transparent
          opacity={0.94}
        />
      </mesh>

      {/* Flush Honed-Limestone & Blackened-Bronze Lakeside Terrace */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[plinthX * 0.5, -0.012, plinthZ * 0.55]}>
        <circleGeometry args={[patioRadius, 72]} />
        <meshStandardMaterial
          map={padStonePbr.map}
          normalMap={padStonePbr.normalMap}
          normalScale={new THREE.Vector2(0.2, 0.2)}
          roughnessMap={padStonePbr.roughnessMap}
          color="#f2ede3"
          roughness={0.7}
          metalness={0.03}
        />
      </mesh>
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[plinthX * 0.5, -0.01, plinthZ * 0.55]}>
        <ringGeometry args={[patioRadius - 0.04, patioRadius, 72]} />
        <meshStandardMaterial color="#272a30" metalness={0.68} roughness={0.34} />
      </mesh>

      <OutdoorsEnvironmentProps sampleGroundY={sampleGroundY} plinthX={plinthX} plinthZ={plinthZ} />
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  4. Quest Night Sanctuary ("dark-lab")                                     */
/* -------------------------------------------------------------------------- */

const DARK_SLAT_COUNT = 44;

function DarkLabEnvironment(_props: SubEnvProps): ReactElement {
  const basaltPbr = useMemo(() => createDarkBasaltPbr(14, 14, 256), []);
  const walnutPbr = useMemo(() => createArchitecturalWoodPbr(1, 3, 128, "walnut"), []);

  useEffect(() => {
    return () => {
      basaltPbr.dispose();
      walnutPbr.dispose();
    };
  }, [basaltPbr, walnutPbr]);

  const slatsRef = useRef<THREE.InstancedMesh | null>(null);
  useLayoutEffect(() => {
    const mesh = slatsRef.current;
    if (!mesh) return;
    const dummy = new THREE.Object3D();
    for (let i = 0; i < DARK_SLAT_COUNT; i++) {
      const a = (i / DARK_SLAT_COUNT) * Math.PI * 2;
      if (Math.cos(a) < -0.82) {
        dummy.scale.set(0, 0, 0);
      } else {
        dummy.position.set(Math.sin(a) * 12.8, 2.4, -2.0 + Math.cos(a) * 12.8);
        dummy.rotation.set(0, a, 0);
        dummy.scale.set(1, 1, 1);
      }
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
  }, []);

  return (
    <group name="rotunda-env-dark-lab">
      <SceneBackdropAndHdriSync
        environment="dark-lab"
        background="#050914"
        fogColor="#050914"
        fogNear={18}
        fogFar={48}
        transparent={false}
      />

      <hemisphereLight args={["#1e293b", "#020617", 0.5]} />
      <directionalLight position={[5, 11, 7]} intensity={1.55} color="#fff7eb" />
      <directionalLight position={[-8, 5.2, -6]} intensity={0.78} color="#fed7aa" />
      <directionalLight position={[8, 4.8, -8]} intensity={0.78} color="#7dd3fc" />

      {/* Satin Honed Obsidian Basalt Sanctuary Floor */}
      <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.004, 0]}>
        <planeGeometry args={[64, 64]} />
        <meshStandardMaterial
          map={basaltPbr.map}
          normalMap={basaltPbr.normalMap}
          normalScale={new THREE.Vector2(0.15, 0.15)}
          roughnessMap={basaltPbr.roughnessMap}
          roughness={0.86}
          metalness={0.18}
          envMapIntensity={1.1}
        />
      </mesh>

      {/* Overhead Warm-Daylight Architectural Softboxes */}
      {[-3.2, 0, 3.2].map((x) => (
        <group key={x} position={[x, 6.2, -2.1]}>
          <mesh position={[0, 0.06, 0]}>
            <boxGeometry args={[0.72, 0.08, 6.4]} />
            <meshStandardMaterial color="#111622" metalness={0.72} roughness={0.35} />
          </mesh>
          <mesh>
            <boxGeometry args={[0.56, 0.025, 6.1]} />
            <meshBasicMaterial color="#fff7eb" toneMapped={false} />
          </mesh>
        </group>
      ))}

      {/* Curved Smoked-Walnut Acoustic Sanctuary Slats + Warm 3000K Perimeter Cove */}
      <instancedMesh ref={slatsRef} args={[undefined, undefined, DARK_SLAT_COUNT]} frustumCulled={false}>
        <boxGeometry args={[0.16, 4.8, 0.28]} />
        <meshStandardMaterial
          map={walnutPbr.map}
          roughnessMap={walnutPbr.roughnessMap}
          color="#5c4738"
          roughness={0.62}
          metalness={0.12}
        />
      </instancedMesh>
      <mesh position={[0, 4.78, -2.0]} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[12.72, 0.02, 8, 72]} />
        <meshBasicMaterial color="#fde68a" transparent opacity={0.65} toneMapped={false} />
      </mesh>

      {/* Subtle Precision 1 m Metrology Grid */}
      <Grid
        position={[0, 0.001, 0]}
        args={[32, 32]}
        cellSize={0.25}
        cellThickness={0.3}
        cellColor="#0f172a"
        sectionSize={1.0}
        sectionThickness={0.75}
        sectionColor="#334155"
        fadeDistance={20}
        fadeStrength={2.0}
        infiniteGrid
      />

      <DarkLabEnvironmentProps />
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  5. Mixed Reality Passthrough ("passthrough")                              */
/* -------------------------------------------------------------------------- */

function PassthroughEnvironment({ plinthX, plinthZ, bayScale }: SubEnvProps): ReactElement {
  const outerRadius = 1.72 * bayScale;

  return (
    <group name="rotunda-env-passthrough">
      <SceneBackdropAndHdriSync environment="passthrough" background={null} transparent={true} />
      <hemisphereLight args={["#f8fafc", "#475569", 0.95]} />
      <directionalLight position={[6, 10, 6]} intensity={1.55} color="#ffffff" />
      <directionalLight position={[-6, 6, -5]} intensity={0.65} color="#bae6fd" />

      <mesh position={[plinthX, 0.003, plinthZ]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[outerRadius - 0.02, outerRadius, 72]} />
        <meshBasicMaterial color="#a855f7" transparent opacity={0.36} depthWrite={false} toneMapped={false} />
      </mesh>
    </group>
  );
}

/* -------------------------------------------------------------------------- */
/*  Public RotundaEnvironment Component                                       */
/* -------------------------------------------------------------------------- */

const NOOP_ENV_RAYCAST: THREE.Object3D["raycast"] = () => {};

function splatConfigEqual(
  a: ResolvedSplatEnvironmentConfig | null | undefined,
  b: ResolvedSplatEnvironmentConfig | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.url === b.url &&
    a.enableLod === b.enableLod &&
    a.lodScale === b.lodScale &&
    a.floorShadowOpacity === b.floorShadowOpacity &&
    a.position[0] === b.position[0] &&
    a.position[1] === b.position[1] &&
    a.position[2] === b.position[2] &&
    a.rotation[0] === b.rotation[0] &&
    a.rotation[1] === b.rotation[1] &&
    a.rotation[2] === b.rotation[2] &&
    a.scale[0] === b.scale[0] &&
    a.scale[1] === b.scale[1] &&
    a.scale[2] === b.scale[2]
  );
}

/**
 * Renders the active photorealistic procedural 3D environment (or Spark 3D Gaussian Splat
 * backdrop when `renderMode === "splat"` and a valid `splatConfig` is provided) + matched
 * equirectangular HDRI/PMREM IBL for the Engineering Rotunda VR Mode with full GPU resource
 * disposal on switch/unmount.
 */
export const RotundaEnvironment = memo(
  function RotundaEnvironment({
    environment,
    plinthCenter,
    scaleMode,
    renderMode = "procedural",
    splatConfig = null,
    splatLodBudget = 1_200_000,
    isInXr = false,
    onSplatStatusChange,
  }: RotundaEnvironmentProps): ReactElement {
    const envRootRef = useRef<THREE.Group | null>(null);
    const plinthX = plinthCenter[0];
    const plinthZ = plinthCenter[2];
    const bayScale = scaleMode === "real-scale" ? 1.45 : 1.0;

    useLayoutEffect(() => {
      const root = envRootRef.current;
      if (!root) return;
      root.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh || (obj as THREE.Points).isPoints) {
          obj.raycast = NOOP_ENV_RAYCAST;
        }
      });
    }, [environment, scaleMode, renderMode, splatConfig?.url]);

    let content: ReactElement;
    switch (environment) {
      case "atrium":
        content = <AtriumEnvironment plinthX={plinthX} plinthZ={plinthZ} bayScale={bayScale} />;
        break;
      case "warehouse":
        content = <WarehouseEnvironment plinthX={plinthX} plinthZ={plinthZ} bayScale={bayScale} />;
        break;
      case "office":
        content = <OfficeEnvironment plinthX={plinthX} plinthZ={plinthZ} bayScale={bayScale} />;
        break;
      case "outdoors":
        content = <OutdoorsEnvironment plinthX={plinthX} plinthZ={plinthZ} bayScale={bayScale} />;
        break;
      case "dark-lab":
        content = <DarkLabEnvironment plinthX={plinthX} plinthZ={plinthZ} bayScale={bayScale} />;
        break;
      case "passthrough":
        content = <PassthroughEnvironment plinthX={plinthX} plinthZ={plinthZ} bayScale={bayScale} />;
        break;
    }

    const useSparkSplat = environment !== "passthrough" && renderMode === "splat" && splatConfig !== null;

    return (
      <group ref={envRootRef} name="rotunda-environment-root">
        {useSparkSplat && splatConfig ? (
          <SparkSplatEnvironment
            environment={environment}
            config={splatConfig}
            plinthCenter={plinthCenter}
            isInXr={isInXr}
            splatLodBudget={splatLodBudget}
            fallback={content}
            onStatusChange={onSplatStatusChange}
          />
        ) : (
          content
        )}
      </group>
    );
  },
  (prev, next) =>
    prev.environment === next.environment &&
    prev.scaleMode === next.scaleMode &&
    prev.renderMode === next.renderMode &&
    prev.splatLodBudget === next.splatLodBudget &&
    prev.isInXr === next.isInXr &&
    prev.onSplatStatusChange === next.onSplatStatusChange &&
    splatConfigEqual(prev.splatConfig, next.splatConfig) &&
    prev.plinthCenter[0] === next.plinthCenter[0] &&
    prev.plinthCenter[1] === next.plinthCenter[1] &&
    prev.plinthCenter[2] === next.plinthCenter[2],
);
