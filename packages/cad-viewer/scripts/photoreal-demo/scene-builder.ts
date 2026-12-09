// SPDX-License-Identifier: AGPL-3.0-or-later

import * as THREE from "three";
import { EffectComposer } from "three/examples/jsm/postprocessing/EffectComposer.js";
import { GTAOPass } from "three/examples/jsm/postprocessing/GTAOPass.js";
import { OutputPass } from "three/examples/jsm/postprocessing/OutputPass.js";
import { RenderPass } from "three/examples/jsm/postprocessing/RenderPass.js";
import { ShaderPass } from "three/examples/jsm/postprocessing/ShaderPass.js";
import {
  ensureGeometryBrushedUvs,
  getCachedHeroPbrTextures,
  synthesizeStudioSoftboxHdrTexture,
} from "../../src/HeroCadMaterials";
import { createMetallicCaeMaterial, sampleScientificColormap } from "../../src/VtkRenderer";
import {
  DEMO_CAMERA_FOV_DEG,
  DEMO_CAMERA_POS,
  DEMO_CAMERA_TARGET,
  type DemoPhysicsMode,
  buildCfdStreamlines,
  evaluateTeeNozzleScalar,
} from "./shared";

function attachScalarAttribute(geometry: THREE.BufferGeometry, mode: DemoPhysicsMode, matrix?: THREE.Matrix4): void {
  const pos = geometry.getAttribute("position") as THREE.BufferAttribute;
  const scalars = new Float32Array(pos.count);
  const v = new THREE.Vector3();
  for (let i = 0; i < pos.count; i++) {
    v.set(pos.getX(i), pos.getY(i), pos.getZ(i));
    if (matrix) v.applyMatrix4(matrix);
    scalars[i] = evaluateTeeNozzleScalar(v.x, v.y, v.z, mode);
  }
  geometry.setAttribute("aScalarNorm", new THREE.BufferAttribute(scalars, 1));
  ensureGeometryBrushedUvs(geometry);
}

/**
 * Builds the entire vertical nozzle + flared saddle fillet as a single continuous
 * seam-free mesh bridging smoothly onto the horizontal header pipe (R=0.52).
 */
function buildContinuousNozzleWithFilletGeometry(): THREE.BufferGeometry {
  const radialSegs = 160;
  const heightSegs = 56;
  const rNozzle = 0.48;
  const rPipe = 0.52;
  const flareWidth = 0.036;
  const topY = 1.06;

  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  for (let iy = 0; iy <= heightSegs; iy++) {
    const v = iy / heightSegs;
    // Smooth exponential flare concentrated at bottom 20% of nozzle height
    const flare = Math.exp(-v * 14.0);
    const r = rNozzle + flareWidth * flare;

    for (let ix = 0; ix <= radialSegs; ix++) {
      const u = ix / radialSegs;
      const theta = u * Math.PI * 2;
      const x = r * Math.cos(theta);
      const z = r * Math.sin(theta);
      const pipeY = Math.sqrt(Math.max(0.0001, rPipe * rPipe - z * z)) - 0.012;
      const y = pipeY + (topY - pipeY) * v;

      positions.push(x, y, z);
      uvs.push(u * 3.0, v * 1.4);
    }
  }

  for (let iy = 0; iy < heightSegs; iy++) {
    for (let ix = 0; ix < radialSegs; ix++) {
      const a = iy * (radialSegs + 1) + ix;
      const b = a + 1;
      const c = a + (radialSegs + 1);
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * Builds a domed blind flange cover via LatheGeometry with smooth beveled shoulder.
 */
function buildDomedCoverGeometry(): THREE.BufferGeometry {
  const pts: THREE.Vector2[] = [];
  const steps = 28;
  const outerR = 0.465;
  const baseH = 1.18;
  const domeRise = 0.115;

  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const r = outerR * (1 - t);
    // Smooth flattened spherical cap profile
    const y = baseH + domeRise * Math.pow(Math.sin(t * Math.PI * 0.5), 0.72);
    pts.push(new THREE.Vector2(r, y));
  }
  // Reverse so profile goes from center (r=0) to rim (r=outerR) with upward normals
  pts.reverse();
  const geo = new THREE.LatheGeometry(pts, 128);
  geo.computeVertexNormals();
  return geo;
}

function createDarkFieldStudioEnv(renderer: THREE.WebGLRenderer): THREE.Texture {
  const hdrTex = synthesizeStudioSoftboxHdrTexture(512, 256);
  const data = hdrTex.image.data as Float32Array;
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!;
    const g = data[i + 1]!;
    const b = data[i + 2]!;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const t = Math.min(1, Math.max(0, (lum - 1.8) / 3.4));
    const mask = t * t * (3 - 2 * t);
    const scale = 0.06 + mask * 1.05;
    data[i] = r * scale;
    data[i + 1] = g * scale;
    data[i + 2] = b * scale;
  }
  hdrTex.needsUpdate = true;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const env = pmrem.fromEquirectangular(hdrTex).texture;
  hdrTex.dispose();
  pmrem.dispose();
  return env;
}

const PUNCHY_GRADE_SHADER = {
  uniforms: {
    tDiffuse: { value: null },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    varying vec2 vUv;
    void main() {
      vec4 tex = texture2D(tDiffuse, vUv);
      float lum = dot(tex.rgb, vec3(0.2126, 0.7152, 0.0722));
      if (lum < 0.002) {
        gl_FragColor = tex;
        return;
      }
      vec3 c = pow(max(tex.rgb, vec3(0.0)), vec3(1.16));
      float lumaC = dot(c, vec3(0.2126, 0.7152, 0.0722));
      c = clamp(mix(vec3(lumaC), c, 1.32), 0.0, 1.0);
      gl_FragColor = vec4(c, tex.a);
    }
  `,
};

/**
 * Renders the Flanged Pressure-Vessel Tee-Nozzle CAD + FEA/CFD scene using ModelScript's
 * Upgraded Real-Time PBR pipeline (HDR Softbox IBL, metallic per-fragment LUT shader,
 * anisotropic brushed alloy maps, GTAO, and AgX tone mapping).
 */
export function renderUpgradedRealtimeDemo(
  container: HTMLElement,
  width: number,
  height: number,
  mode: DemoPhysicsMode,
): { dispose: () => void } {
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    powerPreference: "high-performance",
    preserveDrawingBuffer: true,
  });
  renderer.setPixelRatio(1);
  renderer.setSize(width, height, false);
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 0.88;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color("#030406");
  const darkEnv = createDarkFieldStudioEnv(renderer);
  scene.environment = darkEnv;

  const camera = new THREE.PerspectiveCamera(DEMO_CAMERA_FOV_DEG, width / height, 0.1, 40);
  camera.position.set(...DEMO_CAMERA_POS);
  camera.lookAt(...DEMO_CAMERA_TARGET);
  camera.updateMatrixWorld();

  // Subtle studio 3-point key / cool rim lights (HDRI provides primary softbox reflections)
  const keyLight = new THREE.DirectionalLight("#fffaf2", 0.48);
  keyLight.position.set(-2.8, 4.4, 3.6);
  keyLight.castShadow = true;
  keyLight.shadow.mapSize.set(2048, 2048);
  keyLight.shadow.bias = -0.0003;
  keyLight.shadow.normalBias = 0.015;
  keyLight.shadow.camera.near = 0.5;
  keyLight.shadow.camera.far = 16;
  const ext = 2.6;
  keyLight.shadow.camera.left = -ext;
  keyLight.shadow.camera.right = ext;
  keyLight.shadow.camera.top = ext;
  keyLight.shadow.camera.bottom = -ext;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight("#cde6ff", 0.38);
  rimLight.position.set(3.4, 3.6, -3.8);
  scene.add(rimLight);

  const pbr = getCachedHeroPbrTextures(renderer);

  const caeMaterial = createMetallicCaeMaterial(pbr, {
    colormap: "turbo",
    opacity: 1.0,
    metalBlendThreshold: 0.08,
    colormapOpacity: 0.96,
    polygonOffset: false,
  });
  caeMaterial.color = new THREE.Color("#b4b0a8");
  caeMaterial.metalness = 0.92;
  caeMaterial.roughness = 0.27;
  caeMaterial.anisotropy = 0.85;
  caeMaterial.clearcoat = 0.28;
  caeMaterial.clearcoatRoughness = 0.16;
  caeMaterial.envMapIntensity = 1.15;

  const rawSteelMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color("#beb9b0"),
    metalness: 0.94,
    roughness: 0.24,
    anisotropy: 0.85,
    clearcoat: 0.24,
    clearcoatRoughness: 0.15,
    envMapIntensity: 1.2,
    normalMap: pbr.normal,
    normalScale: new THREE.Vector2(0.08, 0.08),
    roughnessMap: pbr.roughness,
  });

  const machinedCollarMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color("#cac5bc"),
    metalness: 0.96,
    roughness: 0.18,
    anisotropy: 0.9,
    clearcoat: 0.3,
    clearcoatRoughness: 0.12,
    envMapIntensity: 1.28,
    normalMap: pbr.normal,
    normalScale: new THREE.Vector2(0.05, 0.05),
    roughnessMap: pbr.roughness,
  });

  const weldBeadMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color("#848d97"),
    metalness: 0.91,
    roughness: 0.24,
    anisotropy: 0.55,
    clearcoat: 0.22,
    clearcoatRoughness: 0.14,
    envMapIntensity: 1.1,
    normalMap: pbr.normal,
    normalScale: new THREE.Vector2(0.18, 0.18),
    roughnessMap: pbr.roughness,
  });

  const disposables: Array<{ dispose: () => void }> = [
    darkEnv,
    caeMaterial,
    rawSteelMat,
    machinedCollarMat,
    weldBeadMat,
  ];

  const addCaeMesh = (geo: THREE.BufferGeometry, pos?: [number, number, number], rotZ?: number) => {
    const m = new THREE.Matrix4();
    if (rotZ) m.makeRotationZ(rotZ);
    if (pos) m.setPosition(...pos);
    attachScalarAttribute(geo, mode, m);
    const mesh = new THREE.Mesh(geo, caeMaterial);
    if (pos) mesh.position.set(...pos);
    if (rotZ) mesh.rotation.z = rotZ;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    disposables.push(geo);
    return mesh;
  };

  const addSteelMesh = (
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    pos?: [number, number, number],
    rotZ?: number,
  ) => {
    ensureGeometryBrushedUvs(geo);
    const mesh = new THREE.Mesh(geo, mat);
    if (pos) mesh.position.set(...pos);
    if (rotZ) mesh.rotation.z = rotZ;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    disposables.push(geo);
    return mesh;
  };

  // 1. Main horizontal header pipe (along X-axis, radius 0.52)
  addCaeMesh(new THREE.CylinderGeometry(0.52, 0.52, 4.4, 128, 64), [0, 0, 0], Math.PI / 2);

  // 2. Continuous vertical nozzle + flared saddle fillet bridging cleanly onto header pipe
  addCaeMesh(buildContinuousNozzleWithFilletGeometry());

  // 4. Flange assembly: lower raw-steel flange ring + crisp 0.004 parting seam + upper CAE-tinted flange cap + domed cover
  addSteelMesh(new THREE.CylinderGeometry(0.625, 0.625, 0.056, 128, 4), rawSteelMat, [0, 1.094, 0]);
  addCaeMesh(new THREE.CylinderGeometry(0.625, 0.625, 0.06, 128, 8), [0, 1.158, 0]);
  addCaeMesh(buildDomedCoverGeometry());

  // 5. Machined concentric collar rings on right side of horizontal pipe (x = 0.72..1.02)
  addSteelMesh(new THREE.CylinderGeometry(0.556, 0.556, 0.14, 128, 2), machinedCollarMat, [0.78, 0, 0], Math.PI / 2);
  addSteelMesh(new THREE.CylinderGeometry(0.542, 0.542, 0.12, 128, 2), machinedCollarMat, [0.92, 0, 0], Math.PI / 2);
  addSteelMesh(new THREE.TorusGeometry(0.548, 0.016, 16, 96), machinedCollarMat, [0.85, 0, 0]);
  // Rotate torus to align around X-axis
  const lastTorus = scene.children[scene.children.length - 1] as THREE.Mesh;
  lastTorus.rotation.y = Math.PI / 2;

  // 6. 12 chamfered hex bolts (top) + 12 hex nuts (under flange) in untouched brushed stainless steel
  const boltGeo = new THREE.CylinderGeometry(0.037, 0.037, 0.038, 6);
  const boltCapGeo = new THREE.CylinderGeometry(0.028, 0.037, 0.01, 6);
  const nutGeo = new THREE.CylinderGeometry(0.038, 0.038, 0.034, 6);
  ensureGeometryBrushedUvs(boltGeo);
  ensureGeometryBrushedUvs(boltCapGeo);
  ensureGeometryBrushedUvs(nutGeo);
  disposables.push(boltGeo, boltCapGeo, nutGeo);

  const boltCircleR = 0.552;
  for (let i = 0; i < 12; i++) {
    const ang = (i / 12) * Math.PI * 2 + 0.18;
    const bx = boltCircleR * Math.cos(ang);
    const bz = boltCircleR * Math.sin(ang);

    const head = new THREE.Mesh(boltGeo, rawSteelMat);
    head.position.set(bx, 1.204, bz);
    head.rotation.y = ang;
    head.castShadow = true;
    head.receiveShadow = true;
    scene.add(head);

    const cap = new THREE.Mesh(boltCapGeo, machinedCollarMat);
    cap.position.set(bx, 1.228, bz);
    cap.rotation.y = ang;
    cap.castShadow = true;
    scene.add(cap);

    const nut = new THREE.Mesh(nutGeo, rawSteelMat);
    nut.position.set(bx, 1.044, bz);
    nut.rotation.y = ang;
    nut.castShadow = true;
    nut.receiveShadow = true;
    scene.add(nut);
  }

  // 7. Rear vertical riser pipe + secondary rear drum + TIG weld bead collar (pure brushed steel)
  const rearX = 0.74;
  const rearZ = -0.88;
  addSteelMesh(new THREE.CylinderGeometry(0.46, 0.46, 1.6, 96, 8), rawSteelMat, [rearX, 0.12, rearZ], Math.PI / 2);
  addSteelMesh(new THREE.CylinderGeometry(0.245, 0.245, 1.65, 96, 12), machinedCollarMat, [rearX, 1.38, rearZ]);

  // Organic TIG weld bead collar at base of rear riser
  const weldGeo = new THREE.TorusGeometry(0.254, 0.024, 24, 140);
  const wPos = weldGeo.getAttribute("position") as THREE.BufferAttribute;
  for (let i = 0; i < wPos.count; i++) {
    const wx = wPos.getX(i);
    const wy = wPos.getY(i);
    const wz = wPos.getZ(i);
    const ang = Math.atan2(wy, wx);
    const ripple = 1 + 0.025 * Math.sin(ang * 32.0) + 0.015 * Math.cos(ang * 19.0);
    wPos.setXYZ(i, wx * ripple, wy * ripple, wz * (1 + 0.12 * Math.sin(ang * 32.0)));
  }
  weldGeo.computeVertexNormals();
  ensureGeometryBrushedUvs(weldGeo);
  const weldMesh = new THREE.Mesh(weldGeo, weldBeadMat);
  weldMesh.position.set(rearX, 0.58, rearZ);
  weldMesh.rotation.x = Math.PI / 2;
  weldMesh.castShadow = true;
  weldMesh.receiveShadow = true;
  scene.add(weldMesh);
  disposables.push(weldGeo);

  // 8. Secondary far-left auxiliary manifold cap for depth
  addCaeMesh(new THREE.SphereGeometry(0.38, 64, 32), [-1.18, 0.18, -0.34]);

  // 9. CFD 3D velocity streamlines + instanced directional cone arrowheads in CFD mode
  if (mode === "cfd") {
    const streamlines = buildCfdStreamlines();
    const tubeMat = new THREE.MeshPhysicalMaterial({
      vertexColors: true,
      roughness: 0.14,
      metalness: 0.12,
      clearcoat: 0.9,
      clearcoatRoughness: 0.07,
      envMapIntensity: 1.35,
      transparent: true,
      opacity: 0.92,
    });
    const arrowMat = new THREE.MeshPhysicalMaterial({
      roughness: 0.14,
      metalness: 0.12,
      clearcoat: 0.9,
      clearcoatRoughness: 0.07,
      envMapIntensity: 1.35,
    });
    const arrowGeo = new THREE.ConeGeometry(0.0125, 0.036, 12);
    const arrowFractions = [0.22, 0.52, 0.82];
    const arrowMesh = new THREE.InstancedMesh(arrowGeo, arrowMat, streamlines.length * arrowFractions.length);
    arrowMesh.castShadow = true;
    const upVec = new THREE.Vector3(0, 1, 0);
    const quat = new THREE.Quaternion();
    const mat4 = new THREE.Matrix4();
    const scaleVec = new THREE.Vector3(1, 1, 1);
    const tmpColor = new THREE.Color();
    let arrowIdx = 0;

    disposables.push(tubeMat, arrowMat, arrowGeo);

    for (let lIdx = 0; lIdx < streamlines.length; lIdx++) {
      const line = streamlines[lIdx]!;
      const curve = new THREE.CatmullRomCurve3(line.points);
      const tubularSegs = 72;
      const radialSegs = 10;
      const tubeGeo = new THREE.TubeGeometry(curve, tubularSegs, 0.0046, radialSegs, false);
      const posAttr = tubeGeo.getAttribute("position") as THREE.BufferAttribute;
      const colors = new Float32Array(posAttr.count * 3);
      for (let tIdx = 0; tIdx <= tubularSegs; tIdx++) {
        const u = tIdx / tubularSegs;
        const sFloat = u * (line.scalars.length - 1);
        const sLo = Math.floor(sFloat);
        const sHi = Math.min(line.scalars.length - 1, sLo + 1);
        const sVal = line.scalars[sLo]! + (line.scalars[sHi]! - line.scalars[sLo]!) * (sFloat - sLo);
        const [r, g, b] = sampleScientificColormap(sVal, "turbo");
        for (let rIdx = 0; rIdx <= radialSegs; rIdx++) {
          const vIdx = tIdx * (radialSegs + 1) + rIdx;
          if (vIdx < posAttr.count) {
            colors[vIdx * 3] = r;
            colors[vIdx * 3 + 1] = g;
            colors[vIdx * 3 + 2] = b;
          }
        }
      }
      tubeGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      const tubeMesh = new THREE.Mesh(tubeGeo, tubeMat);
      tubeMesh.castShadow = true;
      scene.add(tubeMesh);
      disposables.push(tubeGeo);

      for (let fIdx = 0; fIdx < arrowFractions.length; fIdx++) {
        const u = ((arrowFractions[fIdx]! + (lIdx % 3) * 0.045) % 0.86) + 0.07;
        const pt = curve.getPoint(u);
        const tangent = curve.getTangent(u).normalize();
        const sFloat = u * (line.scalars.length - 1);
        const sLo = Math.floor(sFloat);
        const sHi = Math.min(line.scalars.length - 1, sLo + 1);
        const sVal = line.scalars[sLo]! + (line.scalars[sHi]! - line.scalars[sLo]!) * (sFloat - sLo);
        const [r, g, b] = sampleScientificColormap(sVal, "turbo");
        tmpColor.setRGB(r, g, b);
        quat.setFromUnitVectors(upVec, tangent);
        mat4.compose(pt, quat, scaleVec);
        arrowMesh.setMatrixAt(arrowIdx, mat4);
        arrowMesh.setColorAt(arrowIdx, tmpColor);
        arrowIdx++;
      }
    }
    arrowMesh.instanceMatrix.needsUpdate = true;
    if (arrowMesh.instanceColor) arrowMesh.instanceColor.needsUpdate = true;
    scene.add(arrowMesh);
  }

  // Post-processing with GTAO (Poisson-disk denoised) + OutputPass (AgX tone mapping)
  const renderTarget = new THREE.WebGLRenderTarget(width, height, {
    samples: 4,
    type: THREE.HalfFloatType,
  });
  const composer = new EffectComposer(renderer, renderTarget);
  const renderPass = new RenderPass(scene, camera);
  const gtaoPass = new GTAOPass(scene, camera, width, height);
  gtaoPass.output = GTAOPass.OUTPUT.Default;
  gtaoPass.blendIntensity = 0.82;
  gtaoPass.updateGtaoMaterial({
    radius: 0.24,
    distanceExponent: 1.65,
    thickness: 1.0,
    scale: 1.2,
    samples: 24,
    distanceFallOff: 1.0,
  });
  gtaoPass.updatePdMaterial({
    lumaPhi: 10,
    depthPhi: 2,
    normalPhi: 3,
    radius: 4,
    radiusExponent: 1,
    rings: 2,
    samples: 16,
  });
  const outputPass = new OutputPass();
  const punchyPass = new ShaderPass(PUNCHY_GRADE_SHADER);

  composer.addPass(renderPass);
  composer.addPass(gtaoPass);
  composer.addPass(outputPass);
  composer.addPass(punchyPass);
  composer.render();

  return {
    dispose: () => {
      gtaoPass.dispose();
      punchyPass.dispose();
      composer.dispose();
      renderTarget.dispose();
      for (const d of disposables) d.dispose();
      renderer.dispose();
    },
  };
}
