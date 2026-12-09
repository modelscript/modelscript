// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  HeightfieldMillingEngine,
  SdfMillingEngine,
  type FiveAxisSegment,
  type MachiningProgram,
  type MillingFrameState,
  type SdfMillingMeshResult,
  type UmpCollisionWitness,
} from "@modelscript/cad";
import { useFrame } from "@react-three/fiber";
import React, { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";

export type MillingEngineMode = "heightfield" | "sdf-5axis";

export interface MillingSimulator3DProps {
  program: MachiningProgram;
  isPlaying: boolean;
  speed?: number | undefined;
  progressRef: React.MutableRefObject<number>;
  onProgressUpdate?: ((progress: number) => void) | undefined;
  onFrameStateUpdate?: ((state: MillingFrameState) => void) | undefined;
  onCompleted?: (() => void) | undefined;
  onAutoPaused?: ((reason: string) => void) | undefined;
  showStock?: boolean | undefined;
  showFade?: boolean | undefined;
  showToolpaths?: boolean | undefined;
  showRapids?: boolean | undefined;
  autoPauseOnOpChange?: boolean | undefined;
  fadeDurationSec?: number | undefined;
  resolution?: number | undefined;
  targetExtent?: number | undefined;
  engineMode?: MillingEngineMode | undefined;
  collisions?: readonly UmpCollisionWitness[] | undefined;
}

interface StockTransform {
  midX: number;
  midY: number;
  midZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  stockMaxZ: number;
  worldScale: number;
  worldSizeX: number;
  worldSizeY: number;
  worldSizeZ: number;
}

const STOCK_TOP_VERTEX_SHADER = /* glsl */ `
  uniform sampler2D uCurrentZ;
  uniform vec2 uResolution;
  uniform float uStockMidZ;
  uniform float uWorldScale;

  varying vec2 vUv;
  varying vec3 vWorldPos;

  void main() {
    vec2 texelUv = (uv * (uResolution - 1.0) + 0.5) / uResolution;
    float zVal = texture2D(uCurrentZ, texelUv).r;

    vec3 displaced = position;
    displaced.z += (zVal - uStockMidZ) * uWorldScale;

    vec4 worldPos = modelMatrix * vec4(displaced, 1.0);
    vWorldPos = worldPos.xyz;
    vUv = uv;

    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const STOCK_TOP_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uCurrentZ;
  uniform sampler2D uCutTime;
  uniform vec2 uResolution;
  uniform vec2 uWorldStep;
  uniform float uStockMaxZ;
  uniform float uStockDepth;
  uniform float uWorldScale;
  uniform float uSimTime;

  varying vec2 vUv;
  varying vec3 vWorldPos;

  void main() {
    vec2 texelUv = (vUv * (uResolution - 1.0) + 0.5) / uResolution;
    vec2 du = vec2(1.0 / uResolution.x, 0.0);
    vec2 dv = vec2(0.0, 1.0 / uResolution.y);

    float zC = texture2D(uCurrentZ, texelUv).r;
    float zL = texture2D(uCurrentZ, texelUv - du).r;
    float zR = texture2D(uCurrentZ, texelUv + du).r;
    float zD = texture2D(uCurrentZ, texelUv - dv).r;
    float zU = texture2D(uCurrentZ, texelUv + dv).r;

    float dzdx = ((zR - zL) * uWorldScale) / (2.0 * max(1e-5, uWorldStep.x));
    float dzdy = ((zU - zD) * uWorldScale) / (2.0 * max(1e-5, uWorldStep.y));
    vec3 N = normalize(vec3(-dzdx, 1.0, dzdy));

    float depthCut = max(0.0, uStockMaxZ - zC);
    float isMachined = smoothstep(0.002, 0.05, depthCut);

    // Brushed aluminum (#94a3b8) on uncut top, darker machined aluminum (#64748b) in pockets
    vec3 uncutColor = vec3(0.580, 0.639, 0.722);
    vec3 machinedColor = vec3(0.392, 0.455, 0.545);

    // Subtle horizontal brushed-metal grain on uncut top
    float grain = sin(vWorldPos.z * 7.5 + sin(vWorldPos.x * 0.4) * 0.6) * 0.014;
    uncutColor += vec3(grain * (1.0 - isMachined));

    // Gentle pocket-depth ambient occlusion
    float depthRatio = clamp(depthCut / max(0.001, uStockDepth), 0.0, 1.0);
    machinedColor *= mix(1.0, 0.82, depthRatio);

    vec3 baseColor = mix(uncutColor, machinedColor, isMachined);

    vec3 L1 = normalize(vec3(0.55, 0.82, 0.45));
    vec3 L2 = normalize(vec3(-0.6, 0.45, -0.5));
    vec3 V = normalize(cameraPosition - vWorldPos);

    float hemi = N.y * 0.5 + 0.5;
    vec3 ambient = mix(vec3(0.24, 0.27, 0.33), vec3(0.66, 0.72, 0.80), hemi) * 0.55;

    float diff1 = max(dot(N, L1), 0.0);
    float diff2 = max(dot(N, L2), 0.0);

    vec3 H1 = normalize(L1 + V);
    float shininess = mix(48.0, 26.0, isMachined);
    float spec1 = pow(max(dot(N, H1), 0.0), shininess);
    vec3 specColor = mix(vec3(0.88, 0.92, 0.98), vec3(0.66, 0.73, 0.82), isMachined);

    vec3 color = baseColor * (ambient + diff1 * 0.78 + diff2 * 0.24) + specColor * spec1 * 0.42;

    // Subtle fresh-cut rim glow when (uSimTime - cutTime) < 0.25
    float cutT = texture2D(uCutTime, texelUv).r;
    if (cutT >= 0.0) {
      float age = max(0.0, uSimTime - cutT);
      if (age < 0.25) {
        float glow = 1.0 - smoothstep(0.0, 0.25, age);
        float wallAccent = 1.0 + (1.0 - abs(N.y)) * 0.6;
        color += vec3(0.22, 0.74, 0.97) * glow * 0.28 * wallAccent;
      }
    }

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const STOCK_SIDE_VERTEX_SHADER = /* glsl */ `
  attribute float aTopFactor;

  uniform sampler2D uCurrentZ;
  uniform vec2 uResolution;
  uniform float uStockMidZ;
  uniform float uWorldScale;

  varying vec3 vNormalWorld;
  varying vec3 vWorldPos;
  varying float vTopFactor;

  void main() {
    vec3 displaced = position;
    if (aTopFactor > 0.5) {
      vec2 texelUv = (uv * (uResolution - 1.0) + 0.5) / uResolution;
      float zVal = texture2D(uCurrentZ, texelUv).r;
      displaced.y = (zVal - uStockMidZ) * uWorldScale;
    }

    vec4 worldPos = modelMatrix * vec4(displaced, 1.0);
    vWorldPos = worldPos.xyz;
    vNormalWorld = normalize((modelMatrix * vec4(normal, 0.0)).xyz);
    vTopFactor = aTopFactor;

    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const STOCK_SIDE_FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vNormalWorld;
  varying vec3 vWorldPos;
  varying float vTopFactor;

  void main() {
    vec3 N = normalize(vNormalWorld);
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 L1 = normalize(vec3(0.55, 0.82, 0.45));
    vec3 L2 = normalize(vec3(-0.6, 0.45, -0.5));

    vec3 baseColor = vec3(0.50, 0.56, 0.65) * mix(0.88, 1.0, vTopFactor);
    float hemi = N.y * 0.5 + 0.5;
    vec3 ambient = mix(vec3(0.22, 0.25, 0.30), vec3(0.60, 0.66, 0.75), hemi) * 0.55;

    float diff1 = max(dot(N, L1), 0.0);
    float diff2 = max(dot(N, L2), 0.0);
    vec3 H1 = normalize(L1 + V);
    float spec1 = pow(max(dot(N, H1), 0.0), 32.0);

    vec3 color = baseColor * (ambient + diff1 * 0.72 + diff2 * 0.24) + vec3(0.75, 0.80, 0.88) * spec1 * 0.28;

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const FADE_OVERLAY_VERTEX_SHADER = /* glsl */ `
  uniform sampler2D uPrevZ;
  uniform vec2 uResolution;
  uniform float uStockMidZ;
  uniform float uWorldScale;

  varying vec2 vUv;
  varying vec3 vWorldPos;

  void main() {
    vec2 texelUv = (uv * (uResolution - 1.0) + 0.5) / uResolution;
    float prevZVal = texture2D(uPrevZ, texelUv).r;

    vec3 displaced = position;
    displaced.z += (prevZVal - uStockMidZ) * uWorldScale + 0.015;

    vec4 worldPos = modelMatrix * vec4(displaced, 1.0);
    vWorldPos = worldPos.xyz;
    vUv = uv;

    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const FADE_OVERLAY_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uCurrentZ;
  uniform sampler2D uPrevZ;
  uniform sampler2D uCutTime;
  uniform vec2 uResolution;
  uniform vec2 uWorldStep;
  uniform float uWorldScale;
  uniform float uSimTime;
  uniform float uFadeDuration;

  varying vec2 vUv;
  varying vec3 vWorldPos;

  void main() {
    vec2 texelUv = (vUv * (uResolution - 1.0) + 0.5) / uResolution;

    float cutT = texture2D(uCutTime, texelUv).r;
    if (cutT < 0.0) discard;

    float prevZVal = texture2D(uPrevZ, texelUv).r;
    float curZVal = texture2D(uCurrentZ, texelUv).r;
    float removed = prevZVal - curZVal;
    if (removed < 1e-4) discard;

    float age = uSimTime - cutT;
    if (age > uFadeDuration) discard;
    float clampedAge = max(0.0, age);

    vec2 du = vec2(1.0 / uResolution.x, 0.0);
    vec2 dv = vec2(0.0, 1.0 / uResolution.y);
    float zL = texture2D(uPrevZ, texelUv - du).r;
    float zR = texture2D(uPrevZ, texelUv + du).r;
    float zD = texture2D(uPrevZ, texelUv - dv).r;
    float zU = texture2D(uPrevZ, texelUv + dv).r;
    float dzdx = ((zR - zL) * uWorldScale) / (2.0 * max(1e-5, uWorldStep.x));
    float dzdy = ((zU - zD) * uWorldScale) / (2.0 * max(1e-5, uWorldStep.y));
    vec3 N = normalize(vec3(-dzdx, 1.0, dzdy));

    vec3 V = normalize(cameraPosition - vWorldPos);
    float fresnel = pow(1.0 - abs(dot(N, V)), 1.6);
    float fadeFactor = smoothstep(uFadeDuration, 0.0, clampedAge);

    vec3 cyanGlow = vec3(0.22, 0.74, 0.97);
    vec3 silverGhost = vec3(0.75, 0.85, 0.95);
    vec3 color = mix(silverGhost, cyanGlow, clamp(0.45 + fresnel * 0.55 - clampedAge / max(0.01, uFadeDuration) * 0.2, 0.0, 1.0));

    float alpha = fadeFactor * 0.58;
    if (alpha <= 0.002) discard;

    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const SDF_STOCK_VERTEX_SHADER = /* glsl */ `
  attribute float aCutTime;

  uniform float uSimTime;
  uniform float uFadeDuration;
  uniform float uShowFade;

  varying vec3 vNormalWorld;
  varying vec3 vWorldPos;
  varying float vIsCut;
  varying float vGlow;

  void main() {
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vWorldPos = worldPos.xyz;
    vNormalWorld = (modelMatrix * vec4(normal, 0.0)).xyz;

    vIsCut = aCutTime >= 0.0 ? 1.0 : 0.0;
    float glow = 0.0;
    if (uShowFade > 0.5 && aCutTime >= 0.0) {
      float age = max(0.0, uSimTime - aCutTime);
      if (age < uFadeDuration) {
        glow = 1.0 - smoothstep(0.0, uFadeDuration, age);
      }
    }
    vGlow = glow;

    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const SDF_STOCK_FRAGMENT_SHADER = /* glsl */ `
  varying vec3 vNormalWorld;
  varying vec3 vWorldPos;
  varying float vIsCut;
  varying float vGlow;

  void main() {
    vec3 rawN = length(vNormalWorld) > 1e-4 ? normalize(vNormalWorld) : vec3(0.0, 1.0, 0.0);
    vec3 N = gl_FrontFacing ? rawN : -rawN;

    float isMachined = clamp(vIsCut, 0.0, 1.0);

    // Brushed aluminum (#94a3b8) on uncut surfaces, darker machined aluminum (#64748b) in pockets
    vec3 uncutColor = vec3(0.580, 0.639, 0.722);
    vec3 machinedColor = vec3(0.392, 0.455, 0.545);

    float grain = sin(vWorldPos.z * 7.5 + sin(vWorldPos.x * 0.4) * 0.6) * 0.014;
    uncutColor += vec3(grain * (1.0 - isMachined));

    vec3 baseColor = mix(uncutColor, machinedColor, isMachined);

    vec3 L1 = normalize(vec3(0.55, 0.82, 0.45));
    vec3 L2 = normalize(vec3(-0.6, 0.45, -0.5));
    vec3 V = normalize(cameraPosition - vWorldPos);

    float hemi = N.y * 0.5 + 0.5;
    vec3 ambient = mix(vec3(0.24, 0.27, 0.33), vec3(0.66, 0.72, 0.80), hemi) * 0.55;

    float diff1 = max(dot(N, L1), 0.0);
    float diff2 = max(dot(N, L2), 0.0);

    vec3 H1 = normalize(L1 + V);
    float shininess = mix(48.0, 26.0, isMachined);
    float spec1 = pow(max(dot(N, H1), 0.0), shininess);
    vec3 specColor = mix(vec3(0.88, 0.92, 0.98), vec3(0.66, 0.73, 0.82), isMachined);

    vec3 color = baseColor * (ambient + diff1 * 0.78 + diff2 * 0.24) + specColor * spec1 * 0.42;

    if (vGlow > 0.002) {
      float fresnel = pow(1.0 - abs(dot(N, V)), 1.5);
      color += vec3(0.22, 0.74, 0.97) * vGlow * (0.48 + fresnel * 0.35);
    }

    gl_FragColor = vec4(color, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const UP_VEC = new THREE.Vector3(0, 1, 0);

function updateSdfBufferGeometry(geo: THREE.BufferGeometry, result: SdfMillingMeshResult, t: StockTransform): void {
  const { mesh, vertexCutTimes } = result;
  const vertCount = mesh.vertices.length;
  const triCount = mesh.triangles.length;

  if (vertCount === 0 || triCount === 0) {
    geo.setAttribute("position", new THREE.Float32BufferAttribute(new Float32Array(0), 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(new Float32Array(0), 3));
    geo.setAttribute("aCutTime", new THREE.Float32BufferAttribute(new Float32Array(0), 1));
    geo.setIndex([]);
    return;
  }

  const positions = new Float32Array(vertCount * 3);
  const cutTimes = new Float32Array(vertCount);
  for (let i = 0; i < vertCount; i++) {
    const v = mesh.vertices[i]!;
    const [wx, wy, wz] = toWorldCoords([v.x, v.y, v.z], t);
    const off = i * 3;
    positions[off] = wx;
    positions[off + 1] = wy;
    positions[off + 2] = wz;
    cutTimes[i] = vertexCutTimes[i] ?? -1;
  }

  const indices = new Uint32Array(triCount * 3);
  for (let i = 0; i < triCount; i++) {
    const tri = mesh.triangles[i]!;
    const off = i * 3;
    indices[off] = tri[0];
    indices[off + 1] = tri[1];
    indices[off + 2] = tri[2];
  }

  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("aCutTime", new THREE.BufferAttribute(cutTimes, 1));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
}

function toWorldCoords(pt: readonly [number, number, number], t: StockTransform): [number, number, number] {
  return [(pt[0] - t.midX) * t.worldScale, (pt[2] - t.midZ) * t.worldScale, -(pt[1] - t.midY) * t.worldScale];
}

function createSideWallsGeometry(
  worldSizeX: number,
  worldSizeY: number,
  worldSizeZ: number,
  nx: number,
  ny: number,
): THREE.BufferGeometry {
  const halfX = worldSizeX * 0.5;
  const halfY = worldSizeY * 0.5;
  const halfZ = worldSizeZ * 0.5;

  const vertCount = (nx * 2 + ny * 2) * 2;
  const positions = new Float32Array(vertCount * 3);
  const normals = new Float32Array(vertCount * 3);
  const uvs = new Float32Array(vertCount * 2);
  const topFactors = new Float32Array(vertCount);
  const indices: number[] = [];

  let vOffset = 0;

  const pushWall = (
    segs: number,
    sampleFn: (t: number) => { x: number; z: number; u: number; v: number },
    nxOut: number,
    nzOut: number,
  ) => {
    const startVert = vOffset;
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const s = sampleFn(t);

      // Bottom vertex
      const bi = vOffset++;
      positions[bi * 3] = s.x;
      positions[bi * 3 + 1] = -halfZ;
      positions[bi * 3 + 2] = s.z;
      normals[bi * 3] = nxOut;
      normals[bi * 3 + 1] = 0;
      normals[bi * 3 + 2] = nzOut;
      uvs[bi * 2] = s.u;
      uvs[bi * 2 + 1] = s.v;
      topFactors[bi] = 0;

      // Top vertex
      const ti = vOffset++;
      positions[ti * 3] = s.x;
      positions[ti * 3 + 1] = halfZ;
      positions[ti * 3 + 2] = s.z;
      normals[ti * 3] = nxOut;
      normals[ti * 3 + 1] = 0;
      normals[ti * 3 + 2] = nzOut;
      uvs[ti * 2] = s.u;
      uvs[ti * 2 + 1] = s.v;
      topFactors[ti] = 1;
    }

    for (let i = 0; i < segs; i++) {
      const b0 = startVert + i * 2;
      const t0 = b0 + 1;
      const b1 = b0 + 2;
      const t1 = b0 + 3;
      indices.push(b0, b1, t1, b0, t1, t0);
    }
  };

  // Front (+Z_three, y_cnc = stockMinY -> v = 0)
  pushWall(nx - 1, (t) => ({ x: -halfX + t * worldSizeX, z: halfY, u: t, v: 0 }), 0, 1);
  // Back (-Z_three, y_cnc = stockMaxY -> v = 1)
  pushWall(nx - 1, (t) => ({ x: halfX - t * worldSizeX, z: -halfY, u: 1 - t, v: 1 }), 0, -1);
  // Right (+X_three, x_cnc = stockMaxX -> u = 1)
  pushWall(ny - 1, (t) => ({ x: halfX, z: halfY - t * worldSizeY, u: 1, v: t }), 1, 0);
  // Left (-X_three, x_cnc = stockMinX -> u = 0)
  pushWall(ny - 1, (t) => ({ x: -halfX, z: -halfY + t * worldSizeY, u: 0, v: 1 - t }), -1, 0);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setAttribute("aTopFactor", new THREE.BufferAttribute(topFactors, 1));
  geo.setIndex(indices);
  return geo;
}

function createFloatDataTexture(data: Float32Array, nx: number, ny: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, nx, ny, THREE.RedFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * 3D Block Milling Simulator component for React-Three-Fiber.
 *
 * Renders a GPU-displaced heightfield stock block, a gradually fading milled-material
 * overlay, an animated spinning end mill tool, and progress-tracked CNC toolpath lines.
 */
export function MillingSimulator3D({
  program,
  isPlaying,
  speed = 1,
  progressRef,
  onProgressUpdate,
  onFrameStateUpdate,
  onCompleted,
  onAutoPaused,
  showStock = true,
  showFade = true,
  showToolpaths = true,
  showRapids = true,
  autoPauseOnOpChange = false,
  fadeDurationSec = 1.6,
  resolution = 256,
  targetExtent = 60,
  engineMode = "heightfield",
  collisions,
}: MillingSimulator3DProps) {
  const safeResolution = Math.max(16, Math.min(1024, Math.floor(resolution)));
  const safeFadeDuration = Math.max(0.1, fadeDurationSec);
  const isSdfMode = engineMode === "sdf-5axis";

  const stockTransform = useMemo<StockTransform>(() => {
    const min = program.stock.min;
    const max = program.stock.max;
    const sizeX = Math.max(1e-3, max[0] - min[0]);
    const sizeY = Math.max(1e-3, max[1] - min[1]);
    const sizeZ = Math.max(1e-3, max[2] - min[2]);
    const maxDim = Math.max(sizeX, sizeY, sizeZ, 1e-3);
    const worldScale = targetExtent / maxDim;
    return {
      midX: (min[0] + max[0]) * 0.5,
      midY: (min[1] + max[1]) * 0.5,
      midZ: (min[2] + max[2]) * 0.5,
      sizeX,
      sizeY,
      sizeZ,
      stockMaxZ: max[2],
      worldScale,
      worldSizeX: sizeX * worldScale,
      worldSizeY: sizeY * worldScale,
      worldSizeZ: sizeZ * worldScale,
    };
  }, [program.stock.min, program.stock.max, targetExtent]);

  const simResources = useMemo(() => {
    const engine = new HeightfieldMillingEngine(program, {
      resolutionX: safeResolution,
      resolutionY: safeResolution,
      fadeWindowSec: safeFadeDuration,
    });

    const uCurrentZ = createFloatDataTexture(engine.currentZ, engine.nx, engine.ny);
    const uPrevZ = createFloatDataTexture(engine.prevZ, engine.nx, engine.ny);
    const uCutTime = createFloatDataTexture(engine.cutTime, engine.nx, engine.ny);

    const topPlaneGeo = new THREE.PlaneGeometry(
      stockTransform.worldSizeX,
      stockTransform.worldSizeY,
      engine.nx - 1,
      engine.ny - 1,
    );
    const fadePlaneGeo = new THREE.PlaneGeometry(
      stockTransform.worldSizeX,
      stockTransform.worldSizeY,
      engine.nx - 1,
      engine.ny - 1,
    );
    const sideWallsGeo = createSideWallsGeometry(
      stockTransform.worldSizeX,
      stockTransform.worldSizeY,
      stockTransform.worldSizeZ,
      engine.nx,
      engine.ny,
    );

    const resolutionVec = new THREE.Vector2(engine.nx, engine.ny);
    const worldStepVec = new THREE.Vector2(
      stockTransform.worldSizeX / Math.max(1, engine.nx - 1),
      stockTransform.worldSizeY / Math.max(1, engine.ny - 1),
    );

    const stockTopMat = new THREE.ShaderMaterial({
      vertexShader: STOCK_TOP_VERTEX_SHADER,
      fragmentShader: STOCK_TOP_FRAGMENT_SHADER,
      uniforms: {
        uCurrentZ: { value: uCurrentZ },
        uCutTime: { value: uCutTime },
        uResolution: { value: resolutionVec },
        uWorldStep: { value: worldStepVec },
        uStockMidZ: { value: stockTransform.midZ },
        uStockMaxZ: { value: stockTransform.stockMaxZ },
        uStockDepth: { value: stockTransform.sizeZ },
        uWorldScale: { value: stockTransform.worldScale },
        uSimTime: { value: 0 },
      },
    });

    const stockSideMat = new THREE.ShaderMaterial({
      vertexShader: STOCK_SIDE_VERTEX_SHADER,
      fragmentShader: STOCK_SIDE_FRAGMENT_SHADER,
      uniforms: {
        uCurrentZ: { value: uCurrentZ },
        uResolution: { value: resolutionVec },
        uStockMidZ: { value: stockTransform.midZ },
        uWorldScale: { value: stockTransform.worldScale },
      },
    });

    const fadeMat = new THREE.ShaderMaterial({
      vertexShader: FADE_OVERLAY_VERTEX_SHADER,
      fragmentShader: FADE_OVERLAY_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      uniforms: {
        uCurrentZ: { value: uCurrentZ },
        uPrevZ: { value: uPrevZ },
        uCutTime: { value: uCutTime },
        uResolution: { value: resolutionVec },
        uWorldStep: { value: worldStepVec },
        uStockMidZ: { value: stockTransform.midZ },
        uWorldScale: { value: stockTransform.worldScale },
        uSimTime: { value: 0 },
        uFadeDuration: { value: safeFadeDuration },
      },
    });

    return {
      engine,
      uCurrentZ,
      uPrevZ,
      uCutTime,
      topPlaneGeo,
      fadePlaneGeo,
      sideWallsGeo,
      stockTopMat,
      stockSideMat,
      fadeMat,
    };
    // Intentionally exclude safeFadeDuration so changing fade duration doesn't wipe milled heightfield
  }, [program, safeResolution, stockTransform]);

  useEffect(() => {
    simResources.fadeMat.uniforms["uFadeDuration"].value = safeFadeDuration;
  }, [simResources, safeFadeDuration]);

  useEffect(() => {
    return () => {
      simResources.uCurrentZ.dispose();
      simResources.uPrevZ.dispose();
      simResources.uCutTime.dispose();
      simResources.topPlaneGeo.dispose();
      simResources.fadePlaneGeo.dispose();
      simResources.sideWallsGeo.dispose();
      simResources.stockTopMat.dispose();
      simResources.stockSideMat.dispose();
      simResources.fadeMat.dispose();
    };
  }, [simResources]);

  const sdfResources = useMemo(() => {
    if (!isSdfMode) return null;
    const sdfEngine = new SdfMillingEngine(program, {
      resolutionX: 28,
      resolutionY: 28,
      resolutionZ: 18,
    });
    const sdfGeo = new THREE.BufferGeometry();
    const sdfMat = new THREE.ShaderMaterial({
      vertexShader: SDF_STOCK_VERTEX_SHADER,
      fragmentShader: SDF_STOCK_FRAGMENT_SHADER,
      side: THREE.DoubleSide,
      uniforms: {
        uSimTime: { value: 0 },
        uFadeDuration: { value: safeFadeDuration },
        uShowFade: { value: showFade ? 1 : 0 },
      },
    });
    return { sdfEngine, sdfGeo, sdfMat };
    // Intentionally exclude safeFadeDuration and showFade so slider/toggle updates only mutate uniforms
  }, [isSdfMode, program]);

  useEffect(() => {
    if (!sdfResources) return;
    sdfResources.sdfMat.uniforms["uFadeDuration"].value = safeFadeDuration;
    sdfResources.sdfMat.uniforms["uShowFade"].value = showFade ? 1 : 0;
  }, [sdfResources, safeFadeDuration, showFade]);

  useEffect(() => {
    if (!sdfResources) return;
    return () => {
      sdfResources.sdfGeo.dispose();
      sdfResources.sdfMat.dispose();
    };
  }, [sdfResources]);

  const collisionResources = useMemo(() => {
    if (!collisions || collisions.length === 0) return null;
    const seenSegs = new Set<number>();
    const segs: MachiningProgram["segments"][number][] = [];
    const markers: Array<[number, number, number]> = [];

    for (const c of collisions) {
      markers.push(toWorldCoords(c.position, stockTransform));
      if (!seenSegs.has(c.segmentIndex)) {
        seenSegs.add(c.segmentIndex);
        const seg = program.segments[c.segmentIndex];
        if (seg) segs.push(seg);
      }
    }

    const positions = new Float32Array(segs.length * 6);
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      const p0 = toWorldCoords(seg.start, stockTransform);
      const p1 = toWorldCoords(seg.end, stockTransform);
      const off = i * 6;
      positions[off] = p0[0];
      positions[off + 1] = p0[1];
      positions[off + 2] = p0[2];
      positions[off + 3] = p1[0];
      positions[off + 4] = p1[1];
      positions[off + 5] = p1[2];
    }

    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    const lineMat = new THREE.LineBasicMaterial({ color: "#ef4444" });

    const markerRadius = Math.max(0.6, targetExtent * 0.018);
    const sphereGeo = new THREE.SphereGeometry(markerRadius, 14, 14);
    const sphereMat = new THREE.MeshStandardMaterial({
      color: "#ef4444",
      emissive: "#dc2626",
      emissiveIntensity: 0.65,
      roughness: 0.3,
    });

    return { lineGeo, lineMat, sphereGeo, sphereMat, markers };
  }, [collisions, program.segments, stockTransform, targetExtent]);

  useEffect(() => {
    if (!collisionResources) return;
    return () => {
      collisionResources.lineGeo.dispose();
      collisionResources.lineMat.dispose();
      collisionResources.sphereGeo.dispose();
      collisionResources.sphereMat.dispose();
    };
  }, [collisionResources]);

  const toolpathResources = useMemo(() => {
    const segments = program.segments;
    const total = segments.length;

    let cutCount = 0;
    let rapidCount = 0;
    for (let i = 0; i < total; i++) {
      if (segments[i]!.kind === "rapid") rapidCount++;
      else cutCount++;
    }

    const cutPositions = new Float32Array(cutCount * 6);
    const rapidPositions = new Float32Array(rapidCount * 6);
    const cutPrefixCounts = new Int32Array(total + 1);
    const rapidPrefixCounts = new Int32Array(total + 1);

    let ci = 0;
    let ri = 0;
    for (let i = 0; i < total; i++) {
      cutPrefixCounts[i] = ci;
      rapidPrefixCounts[i] = ri;

      const seg = segments[i]!;
      const p0 = toWorldCoords(seg.start, stockTransform);
      const p1 = toWorldCoords(seg.end, stockTransform);

      if (seg.kind === "rapid") {
        const off = ri * 6;
        rapidPositions[off] = p0[0];
        rapidPositions[off + 1] = p0[1];
        rapidPositions[off + 2] = p0[2];
        rapidPositions[off + 3] = p1[0];
        rapidPositions[off + 4] = p1[1];
        rapidPositions[off + 5] = p1[2];
        ri++;
      } else {
        const off = ci * 6;
        cutPositions[off] = p0[0];
        cutPositions[off + 1] = p0[1];
        cutPositions[off + 2] = p0[2];
        cutPositions[off + 3] = p1[0];
        cutPositions[off + 4] = p1[1];
        cutPositions[off + 5] = p1[2];
        ci++;
      }
    }
    cutPrefixCounts[total] = ci;
    rapidPrefixCounts[total] = ri;

    const cutAttr = new THREE.Float32BufferAttribute(cutPositions, 3);
    const cutGeo = new THREE.BufferGeometry();
    cutGeo.setAttribute("position", cutAttr);
    cutGeo.setDrawRange(0, 0);

    const cutPreviewGeo = new THREE.BufferGeometry();
    cutPreviewGeo.setAttribute("position", cutAttr);
    cutPreviewGeo.setDrawRange(0, cutCount * 2);

    const rapidAttr = new THREE.Float32BufferAttribute(rapidPositions, 3);
    const rapidGeo = new THREE.BufferGeometry();
    rapidGeo.setAttribute("position", rapidAttr);
    rapidGeo.setDrawRange(0, 0);

    const rapidPreviewGeo = new THREE.BufferGeometry();
    rapidPreviewGeo.setAttribute("position", rapidAttr);
    rapidPreviewGeo.setDrawRange(0, rapidCount * 2);

    const activeLinePositions = new Float32Array(6);
    const activeLineGeo = new THREE.BufferGeometry();
    activeLineGeo.setAttribute("position", new THREE.BufferAttribute(activeLinePositions, 3));

    const cutMat = new THREE.LineBasicMaterial({ color: "#22c55e" });
    const cutPreviewMat = new THREE.LineBasicMaterial({
      color: "#22c55e",
      transparent: true,
      opacity: 0.16,
    });
    const rapidMat = new THREE.LineBasicMaterial({
      color: "#f59e0b",
      transparent: true,
      opacity: 0.72,
    });
    const rapidPreviewMat = new THREE.LineBasicMaterial({
      color: "#f59e0b",
      transparent: true,
      opacity: 0.14,
    });
    const activeCutMat = new THREE.LineBasicMaterial({ color: "#4ade80" });
    const activeRapidMat = new THREE.LineBasicMaterial({
      color: "#fbbf24",
      transparent: true,
      opacity: 0.8,
    });
    const activeLine = new THREE.Line(activeLineGeo, activeCutMat);
    activeLine.frustumCulled = false;
    activeLine.visible = false;

    return {
      cutGeo,
      cutPreviewGeo,
      rapidGeo,
      rapidPreviewGeo,
      activeLineGeo,
      activeLinePositions,
      activeLine,
      cutMat,
      cutPreviewMat,
      rapidMat,
      rapidPreviewMat,
      activeCutMat,
      activeRapidMat,
      cutPrefixCounts,
      rapidPrefixCounts,
      totalCutVerts: cutCount * 2,
      totalRapidVerts: rapidCount * 2,
    };
  }, [program.segments, stockTransform]);

  useEffect(() => {
    return () => {
      toolpathResources.cutGeo.dispose();
      toolpathResources.cutPreviewGeo.dispose();
      toolpathResources.rapidGeo.dispose();
      toolpathResources.rapidPreviewGeo.dispose();
      toolpathResources.activeLineGeo.dispose();
      toolpathResources.cutMat.dispose();
      toolpathResources.cutPreviewMat.dispose();
      toolpathResources.rapidMat.dispose();
      toolpathResources.rapidPreviewMat.dispose();
      toolpathResources.activeCutMat.dispose();
      toolpathResources.activeRapidMat.dispose();
    };
  }, [toolpathResources]);

  const simTimeRef = useRef(0);
  const lastNotifyMsRef = useRef(0);
  const lastAppliedProgressRef = useRef<number | null>(null);
  const lastOpKeyRef = useRef<string | null>(null);
  const completedFiredRef = useRef(false);
  const lastActiveSegKindRef = useRef<string | null>(null);
  const lastSdfSegmentIndexRef = useRef<number>(-1);
  const lastSdfUpdateMsRef = useRef(0);
  const sdfRemovedRatioRef = useRef<number | null>(null);
  const axisVecRef = useRef(new THREE.Vector3(0, 1, 0));

  const toolGroupRef = useRef<THREE.Group>(null);
  const toolSpinRef = useRef<THREE.Group>(null);
  const cutterMeshRef = useRef<THREE.Mesh>(null);
  const fluteGroupRef = useRef<THREE.Group>(null);
  const colletGroupRef = useRef<THREE.Group>(null);

  // Reset tracking refs when program/engine instance changes
  useEffect(() => {
    simTimeRef.current = 0;
    lastNotifyMsRef.current = 0;
    lastAppliedProgressRef.current = null;
    lastOpKeyRef.current = null;
    completedFiredRef.current = false;
    lastSdfSegmentIndexRef.current = -1;
    lastSdfUpdateMsRef.current = 0;
    sdfRemovedRatioRef.current = null;
  }, [simResources]);

  // Force immediate SDF mesh rebuild when switching into sdf-5axis mode
  useEffect(() => {
    lastAppliedProgressRef.current = null;
    lastSdfSegmentIndexRef.current = -1;
    lastSdfUpdateMsRef.current = 0;
    sdfRemovedRatioRef.current = null;
  }, [sdfResources]);

  const baseDurationSec = useMemo(() => {
    const segCount = Math.max(1, program.segments.length);
    return Math.max(8, Math.min(45, 6 + Math.sqrt(segCount) * 0.6));
  }, [program.segments.length]);

  useFrame((_state, delta) => {
    const clampedDelta = Math.min(Math.max(0, delta), 0.1);
    simTimeRef.current += clampedDelta;

    const { engine, uCurrentZ, uPrevZ, uCutTime, stockTopMat, fadeMat } = simResources;
    stockTopMat.uniforms["uSimTime"].value = simTimeRef.current;
    fadeMat.uniforms["uSimTime"].value = simTimeRef.current;
    if (sdfResources) {
      sdfResources.sdfMat.uniforms["uSimTime"].value = simTimeRef.current;
    }

    const safeSpeed = Number.isFinite(speed) ? Math.max(0, speed) : 1;
    let reachedEndThisFrame = false;

    if (isPlaying && progressRef.current < 1) {
      progressRef.current += (clampedDelta / baseDurationSec) * safeSpeed;
      if (progressRef.current >= 1) {
        progressRef.current = 1;
        if (!completedFiredRef.current) {
          completedFiredRef.current = true;
          reachedEndThisFrame = true;
        }
      }
    } else if (progressRef.current < 1) {
      completedFiredRef.current = false;
    }

    const currentProgress = Math.max(0, Math.min(1, Number.isFinite(progressRef.current) ? progressRef.current : 0));
    const wasInitialized = lastAppliedProgressRef.current !== null;
    const progressChanged = !wasInitialized || Math.abs(currentProgress - (lastAppliedProgressRef.current ?? 0)) > 1e-7;
    const scrubbedWhilePaused = !isPlaying && wasInitialized && progressChanged;

    let frameState: MillingFrameState | null = null;

    if (progressChanged) {
      frameState = engine.stepToProgress(currentProgress, simTimeRef.current);
      lastAppliedProgressRef.current = currentProgress;

      if (!sdfResources && frameState.dirty) {
        uCurrentZ.needsUpdate = true;
        uPrevZ.needsUpdate = true;
        uCutTime.needsUpdate = true;
      }

      if (sdfResources) {
        const nowSdf = performance.now();
        const segChanged = frameState.segmentIndex !== lastSdfSegmentIndexRef.current;
        const shouldUpdateSdf =
          !wasInitialized ||
          scrubbedWhilePaused ||
          reachedEndThisFrame ||
          segChanged ||
          nowSdf - lastSdfUpdateMsRef.current >= 80;
        if (shouldUpdateSdf) {
          const sdfRes = sdfResources.sdfEngine.stepToProgress(currentProgress, simTimeRef.current);
          updateSdfBufferGeometry(sdfResources.sdfGeo, sdfRes, stockTransform);
          lastSdfSegmentIndexRef.current = frameState.segmentIndex;
          lastSdfUpdateMsRef.current = nowSdf;
          sdfRemovedRatioRef.current = sdfRes.removedVoxelRatio;
        }
        if (sdfRemovedRatioRef.current !== null) {
          frameState = { ...frameState, removedVolumeRatio: sdfRemovedRatioRef.current };
        }
      }

      // Operation / tool change auto-pause check
      const opKey = `${frameState.tool.id}::${frameState.opLabel ?? ""}`;
      if (autoPauseOnOpChange && isPlaying && lastOpKeyRef.current !== null && opKey !== lastOpKeyRef.current) {
        lastOpKeyRef.current = opKey;
        const reason = frameState.opLabel
          ? `Operation changed: ${frameState.opLabel} (T${frameState.tool.id})`
          : `Tool changed to T${frameState.tool.id}${frameState.tool.name ? ` (${frameState.tool.name})` : ""}`;
        onProgressUpdate?.(currentProgress);
        onFrameStateUpdate?.(frameState);
        onAutoPaused?.(reason);
      } else {
        lastOpKeyRef.current = opKey;
      }

      // Update tool mesh transform and dimensions
      const [wx, wy, wz] = toWorldCoords(frameState.toolPosition, stockTransform);
      if (toolGroupRef.current) {
        toolGroupRef.current.position.set(wx, wy, wz);
        const fiveAxisSeg = program.segments[frameState.segmentIndex] as FiveAxisSegment | undefined;
        const rawAxis = isSdfMode ? fiveAxisSeg?.toolAxis : undefined;
        if (rawAxis) {
          const dir = axisVecRef.current.set(rawAxis[0], rawAxis[2], -rawAxis[1]);
          if (dir.lengthSq() > 1e-8) {
            dir.normalize();
            toolGroupRef.current.quaternion.setFromUnitVectors(UP_VEC, dir);
          } else {
            toolGroupRef.current.quaternion.identity();
          }
        } else {
          toolGroupRef.current.quaternion.identity();
        }
      }

      const toolRadius = Math.max(0.22, frameState.tool.diameter * 0.5 * stockTransform.worldScale);
      const fluteLen = Math.max(
        toolRadius * 3.5,
        Math.min(targetExtent * 0.45, frameState.tool.fluteLength * stockTransform.worldScale),
      );
      if (cutterMeshRef.current) {
        cutterMeshRef.current.scale.set(toolRadius, fluteLen, toolRadius);
        cutterMeshRef.current.position.y = fluteLen * 0.5;
      }
      if (fluteGroupRef.current) {
        fluteGroupRef.current.scale.set(toolRadius, fluteLen, toolRadius);
        fluteGroupRef.current.position.y = fluteLen * 0.5;
      }
      if (colletGroupRef.current) {
        colletGroupRef.current.position.y = fluteLen;
        const colletScale = Math.max(0.6, toolRadius * 1.15);
        colletGroupRef.current.scale.set(colletScale, Math.max(1, colletScale * 0.8), colletScale);
      }

      // Update toolpath draw ranges
      const segIdx = frameState.segmentIndex;
      const isComplete = currentProgress >= 1 - 1e-6;
      const doneCutSegs =
        isComplete && frameState.totalSegments > 0
          ? toolpathResources.totalCutVerts / 2
          : (toolpathResources.cutPrefixCounts[segIdx] ?? 0);
      const doneRapidSegs =
        isComplete && frameState.totalSegments > 0
          ? toolpathResources.totalRapidVerts / 2
          : (toolpathResources.rapidPrefixCounts[segIdx] ?? 0);

      const doneCutVerts = doneCutSegs * 2;
      const doneRapidVerts = doneRapidSegs * 2;

      toolpathResources.cutGeo.setDrawRange(0, doneCutVerts);
      toolpathResources.cutPreviewGeo.setDrawRange(
        doneCutVerts,
        Math.max(0, toolpathResources.totalCutVerts - doneCutVerts),
      );
      toolpathResources.rapidGeo.setDrawRange(0, doneRapidVerts);
      toolpathResources.rapidPreviewGeo.setDrawRange(
        doneRapidVerts,
        Math.max(0, toolpathResources.totalRapidVerts - doneRapidVerts),
      );

      const activeSeg = program.segments[segIdx];
      const activeLine = toolpathResources.activeLine;
      if (activeSeg && !isComplete && frameState.segmentProgress > 0) {
        const [sx, sy, sz] = toWorldCoords(activeSeg.start, stockTransform);
        const posArr = toolpathResources.activeLinePositions;
        posArr[0] = sx;
        posArr[1] = sy;
        posArr[2] = sz;
        posArr[3] = wx;
        posArr[4] = wy;
        posArr[5] = wz;
        const posAttr = toolpathResources.activeLineGeo.getAttribute("position") as THREE.BufferAttribute;
        posAttr.needsUpdate = true;
        activeLine.material =
          activeSeg.kind === "rapid" ? toolpathResources.activeRapidMat : toolpathResources.activeCutMat;
        lastActiveSegKindRef.current = activeSeg.kind;
        activeLine.visible = showToolpaths && (activeSeg.kind !== "rapid" || showRapids);
      } else {
        lastActiveSegKindRef.current = null;
        activeLine.visible = false;
      }

      // Throttled UI updates (~10 Hz) or immediate on initial frame / scrub / completion
      const now = performance.now();
      if (!wasInitialized || scrubbedWhilePaused || reachedEndThisFrame || now - lastNotifyMsRef.current >= 100) {
        onProgressUpdate?.(currentProgress);
        onFrameStateUpdate?.(frameState);
        lastNotifyMsRef.current = now;
      }

      if (reachedEndThisFrame) {
        onCompleted?.();
      }
    } else if (lastActiveSegKindRef.current !== null) {
      toolpathResources.activeLine.visible = showToolpaths && (lastActiveSegKindRef.current !== "rapid" || showRapids);
    }

    // Spin the cutter while actively machining (non-rapid)
    if (toolSpinRef.current && isPlaying && currentProgress < 1) {
      const segIdx = Math.min(
        Math.max(0, program.segments.length - 1),
        Math.floor(currentProgress * program.segments.length),
      );
      const activeKind = program.segments[segIdx]?.kind ?? "cut";
      if (activeKind !== "rapid") {
        toolSpinRef.current.rotation.y += clampedDelta * 24;
      }
    }
  });

  const fixtureThickness = Math.max(1.2, stockTransform.worldSizeZ * 0.22);
  const fixtureY = -stockTransform.worldSizeZ * 0.5 - fixtureThickness * 0.5 - 0.04;
  const bottomY = -stockTransform.worldSizeZ * 0.5;

  return (
    <group>
      {/* Mesh 1: Carved Stock Block (Heightfield 2.5D OR Volumetric 5-Axis SDF) + Fixture Carrier Plate */}
      {showStock && (
        <group>
          {isSdfMode && sdfResources ? (
            <mesh geometry={sdfResources.sdfGeo} material={sdfResources.sdfMat} frustumCulled={false} />
          ) : (
            <>
              <mesh
                geometry={simResources.topPlaneGeo}
                material={simResources.stockTopMat}
                rotation={[-Math.PI / 2, 0, 0]}
                frustumCulled={false}
              />
              <mesh geometry={simResources.sideWallsGeo} material={simResources.stockSideMat} frustumCulled={false} />
              <mesh position={[0, bottomY, 0]} rotation={[Math.PI / 2, 0, 0]}>
                <planeGeometry args={[stockTransform.worldSizeX, stockTransform.worldSizeY]} />
                <meshStandardMaterial color="#64748b" metalness={0.75} roughness={0.38} />
              </mesh>
            </>
          )}
          {/* Subtle warm brown sacrificial carrier / fixture plate */}
          <mesh position={[0, fixtureY, 0]}>
            <boxGeometry
              args={[stockTransform.worldSizeX * 1.12, fixtureThickness, stockTransform.worldSizeY * 1.12]}
            />
            <meshStandardMaterial color="#78553a" metalness={0.12} roughness={0.78} />
          </mesh>
        </group>
      )}

      {/* Mesh 2: Gradually Fading Cut Material Overlay (heightfield mode; SDF mode handles fade in vertex/fragment shader) */}
      {showFade && !isSdfMode && (
        <mesh
          geometry={simResources.fadePlaneGeo}
          material={simResources.fadeMat}
          rotation={[-Math.PI / 2, 0, 0]}
          frustumCulled={false}
          renderOrder={2}
        />
      )}

      {/* Mesh 3: Animated CNC End Mill Tool */}
      <group ref={toolGroupRef}>
        <group ref={toolSpinRef}>
          <mesh ref={cutterMeshRef}>
            <cylinderGeometry args={[1, 1, 1, 24]} />
            <meshStandardMaterial
              color="#f59e0b"
              metalness={0.62}
              roughness={0.28}
              emissive="#b45309"
              emissiveIntensity={0.15}
            />
          </mesh>
          {/* Fluted accent blades so rotation is clearly visible */}
          <group ref={fluteGroupRef}>
            <mesh rotation={[0, 0, 0]}>
              <boxGeometry args={[2.06, 0.96, 0.24]} />
              <meshStandardMaterial color="#92400e" metalness={0.5} roughness={0.4} />
            </mesh>
            <mesh rotation={[0, Math.PI / 2, 0]}>
              <boxGeometry args={[2.06, 0.96, 0.24]} />
              <meshStandardMaterial color="#92400e" metalness={0.5} roughness={0.4} />
            </mesh>
          </group>
        </group>
        {/* Metallic collet / spindle holder */}
        <group ref={colletGroupRef}>
          <mesh position={[0, 1.2, 0]}>
            <cylinderGeometry args={[1.45, 1.05, 2.4, 24]} />
            <meshStandardMaterial color="#64748b" metalness={0.85} roughness={0.22} />
          </mesh>
          <mesh position={[0, 3.6, 0]}>
            <cylinderGeometry args={[2.1, 1.75, 2.4, 24]} />
            <meshStandardMaterial color="#475569" metalness={0.88} roughness={0.18} />
          </mesh>
        </group>
      </group>

      {/* Mesh 4: Progress-Tracked CNC Toolpath Lines + Faint Remaining Preview */}
      {showToolpaths && (
        <group>
          <lineSegments geometry={toolpathResources.cutGeo} material={toolpathResources.cutMat} frustumCulled={false} />
          <lineSegments
            geometry={toolpathResources.cutPreviewGeo}
            material={toolpathResources.cutPreviewMat}
            frustumCulled={false}
          />
          {showRapids && (
            <>
              <lineSegments
                geometry={toolpathResources.rapidGeo}
                material={toolpathResources.rapidMat}
                frustumCulled={false}
              />
              <lineSegments
                geometry={toolpathResources.rapidPreviewGeo}
                material={toolpathResources.rapidPreviewMat}
                frustumCulled={false}
              />
            </>
          )}
          <primitive object={toolpathResources.activeLine} />
        </group>
      )}

      {/* Mesh 5: Rapid-Stock Collision Red Highlight Segments & Warning Markers */}
      {collisionResources && (
        <group>
          <lineSegments
            geometry={collisionResources.lineGeo}
            material={collisionResources.lineMat}
            frustumCulled={false}
            renderOrder={4}
          />
          {collisionResources.markers.map((pos, idx) => (
            <mesh
              key={idx}
              position={pos}
              geometry={collisionResources.sphereGeo}
              material={collisionResources.sphereMat}
              renderOrder={5}
            />
          ))}
        </group>
      )}
    </group>
  );
}
