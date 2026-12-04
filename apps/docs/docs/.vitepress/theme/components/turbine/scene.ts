// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Rendering for the landing-page turbofan hero. Owns the three.js renderer,
// the camera rig, the moving section plane and the DOM callouts. The Vue
// component only wires props / lifecycle to this class.

import {
  ALLOY_MATERIAL_PRESETS,
  type AlloyPresetKey,
  classifyAlloyPreset,
  SECTION_CAP_FRAGMENT_SHADER,
  SECTION_CAP_VERTEX_SHADER,
  sliceSectionContoursAtPlane,
} from "@modelscript/cad/studio-pbr";
import * as THREE from "three";
import {
  bladeGeometry,
  type BladeMaterial,
  bladeMatrices,
  bladeWire,
  BODIES,
  type BodyMaterial,
  CALLOUTS,
  latheGeometry,
  latheWire,
  ROWS,
  sliceBodies,
} from "./geometry";

export type ViewMode = "section" | "wire" | "solid";

export interface CalloutElements {
  label: HTMLElement;
  line: SVGLineElement;
  dot: SVGCircleElement;
}

export interface ProjectedPoint2D {
  x: number;
  y: number;
  visible: boolean;
  depth: number;
}

export interface ScadOverlayMesh {
  name?: string;
  vertices: number[];
  indices: number[];
  normals?: number[];
  color?: [number, number, number] | [number, number, number, number];
  unit?: "m" | "mm";
  fromOcct?: boolean;
}

export interface StepSpoolBinding {
  part: string;
  spool: "n1" | "n2";
  axis?: [number, number, number];
}

interface Palette {
  wire: number;
  wireBodyOpacity: number;
  wireBladeOpacity: number;
  accent: number;
  grid: number;
  gridOpacity: number;
  frameFill: number;
  frameFillOpacity: number;
  nacelle: number;
  spinner: number;
  cowl: number;
  drum: number;
  liner: number;
  fanBlade: number;
  compressorBlade: number;
  turbineBlade: number;
  envIntensity: number;
  exposure: number;
}

const PALETTES: Record<"dark" | "light", Palette> = {
  dark: {
    wire: 0x22d3ee,
    wireBodyOpacity: 0.32,
    wireBladeOpacity: 0.42,
    accent: 0x67e8f9,
    grid: 0x22d3ee,
    gridOpacity: 0.22,
    frameFill: 0x22d3ee,
    frameFillOpacity: 0.14,
    nacelle: 0x828890,
    spinner: 0x646a74,
    cowl: 0x8a8e94,
    drum: 0x989ca4,
    liner: 0xc48e62,
    fanBlade: 0x929aa4,
    compressorBlade: 0xa2a8b0,
    turbineBlade: 0xb2967e,
    envIntensity: 1.55,
    exposure: 1.05,
  },
  light: {
    wire: 0x0e7490,
    wireBodyOpacity: 0.36,
    wireBladeOpacity: 0.55,
    accent: 0x0891b2,
    grid: 0x0e7490,
    gridOpacity: 0.2,
    frameFill: 0x0891b2,
    frameFillOpacity: 0.12,
    nacelle: 0x8a9098,
    spinner: 0x6e747e,
    cowl: 0x90949c,
    drum: 0x9ea2aa,
    liner: 0xca9468,
    fanBlade: 0x9aa2ac,
    compressorBlade: 0xa8aeb6,
    turbineBlade: 0xb89e86,
    envIntensity: 1.6,
    exposure: 1.04,
  },
};

interface PbrMaps {
  normal: THREE.DataTexture;
  roughness: THREE.DataTexture;
  ao: THREE.DataTexture;
  iridescence: THREE.DataTexture;
}

function parseCssColor(val: string): { color: number; alpha: number } | null {
  if (!val) return null;
  val = val.trim();
  const commaMatch = val.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+%?))?\s*\)$/i);
  if (commaMatch) {
    const r = parseInt(commaMatch[1]!, 10);
    const g = parseInt(commaMatch[2]!, 10);
    const b = parseInt(commaMatch[3]!, 10);
    let a = 1.0;
    if (commaMatch[4] !== undefined) {
      a = commaMatch[4].endsWith("%") ? parseFloat(commaMatch[4]) / 100 : parseFloat(commaMatch[4]);
    }
    return { color: (r << 16) | (g << 8) | b, alpha: a };
  }
  const slashMatch = val.match(/^rgba?\(\s*(\d+)\s+(\d+)\s+(\d+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i);
  if (slashMatch) {
    const r = parseInt(slashMatch[1]!, 10);
    const g = parseInt(slashMatch[2]!, 10);
    const b = parseInt(slashMatch[3]!, 10);
    let a = 1.0;
    if (slashMatch[4] !== undefined) {
      a = slashMatch[4].endsWith("%") ? parseFloat(slashMatch[4]) / 100 : parseFloat(slashMatch[4]);
    }
    return { color: (r << 16) | (g << 8) | b, alpha: a };
  }
  return null;
}

function hash2(x: number, y: number): number {
  const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return h - Math.floor(h);
}

/**
 * Synthesizes high-frequency micro-brushed metal normal, roughness, specular-AO,
 * and thermal-oxide thickness maps in memory (zero network fetches).
 */
function createPbrMaps(maxAnisotropy: number): PbrMaps {
  const size = 256;
  const normData = new Uint8Array(size * size * 4);
  const roughData = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  // Fine sub-millimeter lathe turning & brushed micro-grain (no coarse wave banding)
  for (let y = 0; y < size; y++) {
    const rowGrain = (hash2(y, 11.7) - 0.5) * 0.5 + (hash2(y >> 1, 37.1) - 0.5) * 0.35;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const micro = rowGrain * (0.85 + 0.15 * Math.sin(u * 4 + y * 0.31)) + (hash2(x, y) - 0.5) * 0.22;
      height[y * size + x] = micro;
      const rVal = Math.round(Math.min(255, Math.max(0, 210 + micro * 36)));
      const idx = (y * size + x) * 4;
      roughData[idx] = rVal;
      roughData[idx + 1] = rVal;
      roughData[idx + 2] = rVal;
      roughData[idx + 3] = 255;
    }
  }

  for (let y = 0; y < size; y++) {
    const yPrev = (y - 1 + size) & (size - 1);
    const yNext = (y + 1) & (size - 1);
    for (let x = 0; x < size; x++) {
      const xPrev = (x - 1 + size) & (size - 1);
      const xNext = (x + 1) & (size - 1);
      const dx = (height[y * size + xNext]! - height[y * size + xPrev]!) * 0.35;
      const dy = (height[yNext * size + x]! - height[yPrev * size + x]!) * 0.9;
      const invLen = 1 / Math.hypot(dx, dy, 1);
      const idx = (y * size + x) * 4;
      normData[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      normData[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      normData[idx + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      normData[idx + 3] = 255;
    }
  }

  const normal = new THREE.DataTexture(normData, size, size, THREE.RGBAFormat);
  normal.wrapS = THREE.RepeatWrapping;
  normal.wrapT = THREE.RepeatWrapping;
  normal.magFilter = THREE.LinearFilter;
  normal.minFilter = THREE.LinearMipmapLinearFilter;
  normal.generateMipmaps = true;
  normal.anisotropy = maxAnisotropy;
  normal.needsUpdate = true;

  const roughness = new THREE.DataTexture(roughData, size, size, THREE.RGBAFormat);
  roughness.wrapS = THREE.RepeatWrapping;
  roughness.wrapT = THREE.RepeatWrapping;
  roughness.magFilter = THREE.LinearFilter;
  roughness.minFilter = THREE.LinearMipmapLinearFilter;
  roughness.generateMipmaps = true;
  roughness.anisotropy = maxAnisotropy;
  roughness.needsUpdate = true;

  // 1D Ambient Occlusion lookup sampled via uv1.x so MeshPhysicalMaterial applies
  // both diffuse and Jimenez/Lagarde specular ambient occlusion in cavities.
  const aoWidth = 64;
  const aoData = new Uint8Array(aoWidth * 4);
  for (let i = 0; i < aoWidth; i++) {
    const v = Math.round((i / (aoWidth - 1)) * 255);
    aoData[i * 4] = v;
    aoData[i * 4 + 1] = v;
    aoData[i * 4 + 2] = v;
    aoData[i * 4 + 3] = 255;
  }
  const ao = new THREE.DataTexture(aoData, aoWidth, 1, THREE.RGBAFormat);
  ao.wrapS = THREE.ClampToEdgeWrapping;
  ao.wrapT = THREE.ClampToEdgeWrapping;
  ao.magFilter = THREE.LinearFilter;
  ao.minFilter = THREE.LinearFilter;
  ao.channel = 1;
  ao.needsUpdate = true;

  // Organic thin-film oxide thickness variation for combustor & turbine heat tinting.
  const iriSize = 128;
  const iriData = new Uint8Array(iriSize * iriSize * 4);
  for (let y = 0; y < iriSize; y++) {
    const v = (y / iriSize) * Math.PI * 2;
    for (let x = 0; x < iriSize; x++) {
      const u = (x / iriSize) * Math.PI * 2;
      const wave =
        0.5 + 0.28 * Math.sin(u * 2 + v * 3) + 0.14 * Math.cos(u * 5 - v * 2) + 0.08 * Math.sin(u * 9 + v * 7);
      const gVal = Math.round(Math.min(255, Math.max(0, wave * 255)));
      const idx = (y * iriSize + x) * 4;
      iriData[idx] = gVal;
      iriData[idx + 1] = gVal;
      iriData[idx + 2] = gVal;
      iriData[idx + 3] = 255;
    }
  }
  const iridescence = new THREE.DataTexture(iriData, iriSize, iriSize, THREE.RGBAFormat);
  iridescence.wrapS = THREE.RepeatWrapping;
  iridescence.wrapT = THREE.RepeatWrapping;
  iridescence.magFilter = THREE.LinearFilter;
  iridescence.minFilter = THREE.LinearFilter;
  iridescence.needsUpdate = true;

  return { normal, roughness, ao, iridescence };
}

/**
 * Constructs a high-contrast dark aerospace photography studio using analytical
 * spherical light banks on a high-resolution HDR dome so curved metals exhibit
 * crisp longitudinal softbox reflections separated by deep metallic contrast bands.
 */
function buildStudioEnvironment(pmrem: THREE.PMREMGenerator): THREE.Texture {
  const studio = new THREE.Scene();
  studio.background = new THREE.Color(0x05070a);

  const domeGeo = new THREE.SphereGeometry(16, 128, 64);
  const domePos = domeGeo.getAttribute("position") as THREE.BufferAttribute;
  const domeColors = new Float32Array(domePos.count * 3);

  interface Lobe {
    dir: THREE.Vector3;
    u: THREE.Vector3;
    v: THREE.Vector3;
    su: number;
    sv: number;
    power: number;
    r: number;
    g: number;
    b: number;
  }

  const makeLobe = (
    pos: [number, number, number],
    su: number,
    sv: number,
    color: number,
    intensity: number,
    power = 1.5,
  ): Lobe => {
    const dir = new THREE.Vector3(...pos).normalize();
    const ref = Math.abs(dir.y) > 0.9 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
    // Align u along world X (engine axis) for longitudinal studio strip softboxes
    const v = new THREE.Vector3(1, 0, 0).cross(dir);
    if (v.lengthSq() < 1e-4) v.copy(ref).cross(dir);
    v.normalize();
    const u = new THREE.Vector3().crossVectors(dir, v).normalize();
    const c = new THREE.Color(color).multiplyScalar(intensity);
    return { dir, u, v, su, sv, power, r: c.r, g: c.g, b: c.b };
  };

  const lobes: Lobe[] = [
    // Primary overhead axial softbox — creates a wide, luminous longitudinal ribbon along the upper-front ridge
    makeLobe([-0.1, 0.72, 0.68], 0.85, 0.24, 0xfffcf7, 4.2, 1.1),
    // Soft cool-steel mid-front studio fill for smooth cylindrical roll-off into the dark lower-mid shadow band
    makeLobe([-0.2, 0.12, 0.96], 0.85, 0.32, 0xdbeafe, 1.35, 1.0),
    // Front-intake key arc illuminating the polished intake nose lip, spinner cone, and 22 fan blades
    makeLobe([-0.86, 0.2, 0.46], 0.38, 0.38, 0xffffff, 4.0, 1.1),
    // Intake lower-left fill card for inner bypass duct and lower fan blades
    makeLobe([-0.72, -0.38, 0.56], 0.38, 0.32, 0xcbd5e1, 1.9, 1.0),
    // Crisp cool-blue upper-rear rim strip for upper silhouette definition
    makeLobe([0.15, 0.7, -0.7], 0.82, 0.18, 0xbae6fd, 3.6, 1.2),
    // Clean silver-slate lower studio floor bounce reflector for the underside and core
    makeLobe([0.05, -0.82, 0.56], 0.8, 0.24, 0xe2e8f0, 1.75, 1.1),
    // Aft side fill card for the turbine housing and exhaust plug
    makeLobe([0.74, 0.22, 0.62], 0.42, 0.34, 0xf1f5f9, 2.2, 1.0),
  ];

  const dir = new THREE.Vector3();
  for (let i = 0; i < domePos.count; i++) {
    dir.set(domePos.getX(i), domePos.getY(i), domePos.getZ(i)).normalize();
    const y = dir.y;
    const sky = Math.pow(Math.max(0, y), 1.5);
    const ground = Math.pow(Math.max(0, -y), 1.5);

    // Rich dark-slate studio cyclorama so non-highlighted metal zones read as deep titanium
    let r = 0.06 + 0.12 * sky + 0.07 * ground;
    let g = 0.068 + 0.13 * sky + 0.075 * ground;
    let b = 0.082 + 0.15 * sky + 0.085 * ground;

    for (const l of lobes) {
      const dot = dir.dot(l.dir);
      if (dot <= 0) continue;
      const du = Math.abs(dir.dot(l.u) / l.su);
      const dv = Math.abs(dir.dot(l.v) / l.sv);
      const d2 = du * du + dv * dv;
      const w = Math.exp(-0.5 * Math.pow(d2, l.power)) * dot * dot;
      r += l.r * w;
      g += l.g * w;
      b += l.b * w;
    }

    domeColors[i * 3] = r;
    domeColors[i * 3 + 1] = g;
    domeColors[i * 3 + 2] = b;
  }

  domeGeo.setAttribute("color", new THREE.BufferAttribute(domeColors, 3));
  studio.add(new THREE.Mesh(domeGeo, new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide })));

  const tex = pmrem.fromScene(studio, 0.01).texture;
  studio.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.geometry.dispose();
      (o.material as THREE.Material).dispose();
    }
  });
  return tex;
}

const MAX_INTERVALS = 8;
const SWEEP_MIN = -1.35;
const SWEEP_MAX = 1.95;
const SWEEP_PERIOD = 14;
const MODE_TARGET: Record<Exclude<ViewMode, "section">, number> = { wire: -3.35, solid: 3.45 };
const N1_SPEED = 1.5; // rad/s, display only
const N2_SPEED = 2.4;
const TARGET = new THREE.Vector3(0.12, -0.12, 0);
const BASE_AZIMUTH = 36 * (Math.PI / 180);
const BASE_ELEVATION = 13 * (Math.PI / 180);
const IDLE_YAW = 6 * (Math.PI / 180);

const CAP_VERT = /* glsl */ `
varying vec3 vLocal;
void main() {
  vLocal = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const CAP_FRAG = /* glsl */ `
precision highp float;
uniform vec2 uIv[${MAX_INTERVALS}];
uniform int uCount;
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vLocal;
void main() {
  float r = length(vLocal.yz);
  float edge = -1.0;
  for (int i = 0; i < ${MAX_INTERVALS}; i++) {
    if (i >= uCount) break;
    vec2 iv = uIv[i];
    if (r >= iv.x && r <= iv.y) edge = min(r - iv.x, iv.y - r);
  }
  if (edge < 0.0) discard;
#if defined(GL_OES_standard_derivatives) || __VERSION__ >= 300
  float aa = fwidth(r);
#else
  float aa = 0.005;
#endif
  float h = (vLocal.y + vLocal.z) * 0.70710678;
  float period = 0.045;
  float d = abs(fract(h / period) - 0.5) * period;
#if defined(GL_OES_standard_derivatives) || __VERSION__ >= 300
  float fwH = fwidth(h);
#else
  float fwH = 0.0035;
#endif
  float hatch = 1.0 - smoothstep(0.0, fwH * 1.25, d - 0.0035);
  float border = 1.0 - smoothstep(aa * 0.5, aa * 2.0, edge);
  float a = 0.12 + 0.5 * hatch + 0.88 * border;
  gl_FragColor = vec4(uColor, uOpacity * clamp(a, 0.0, 1.0));
}`;

const GRID_VERT = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const GRID_FRAG = /* glsl */ `
precision highp float;
uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vWorld;
float grid(vec2 p, float size) {
  vec2 q = p / size;
#if defined(GL_OES_standard_derivatives) || __VERSION__ >= 300
  vec2 g = abs(fract(q - 0.5) - 0.5) / fwidth(q);
  return 1.0 - min(min(g.x, g.y), 1.0);
#else
  vec2 g = abs(fract(q - 0.5) - 0.5);
  return (g.x < 0.04 || g.y < 0.04) ? 1.0 : 0.0;
#endif
}
void main() {
  vec2 p = vWorld.xz;
  float fine = grid(p, 0.25);
  float major = grid(p, 1.25);
  vec2 e = (p - vec2(0.2, 0.0)) / vec2(5.2, 3.0);
  float fade = 1.0 - smoothstep(0.35, 1.0, length(e));
  float a = (fine * 0.35 + major * 0.9) * fade * uOpacity;
  if (a < 0.002) discard;
  gl_FragColor = vec4(uColor, a);
}`;

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(Math.max((x - a) / (b - a), 0), 1);
  return t * t * (3 - 2 * t);
}

export interface TurbineSceneOptions {
  canvas: HTMLCanvasElement;
  callouts: CalloutElements[];
  dark: boolean;
  reducedMotion: boolean;
  onFirstFrame?: () => void;
  onError?: (err: unknown) => void;
}

type SolidMaterialKey = BodyMaterial | BladeMaterial;

export class TurbineScene {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(24, 1, 0.5, 60);
  private readonly pmrem: THREE.PMREMGenerator;
  private readonly pbrMaps: PbrMaps;
  private readonly fog = new THREE.Fog(0x000000, 10, 24);

  private readonly solidPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
  private readonly wirePlane = new THREE.Plane(new THREE.Vector3(1, 0, 0), 0);

  private readonly solidKeys: readonly SolidMaterialKey[] = [
    "nacelle",
    "spinner",
    "cowl",
    "drum",
    "liner",
    "fanBlade",
    "compressorBlade",
    "turbineBlade",
  ];

  private readonly mats: {
    nacelle: THREE.MeshPhysicalMaterial;
    spinner: THREE.MeshPhysicalMaterial;
    cowl: THREE.MeshPhysicalMaterial;
    drum: THREE.MeshPhysicalMaterial;
    liner: THREE.MeshPhysicalMaterial;
    fanBlade: THREE.MeshPhysicalMaterial;
    compressorBlade: THREE.MeshPhysicalMaterial;
    turbineBlade: THREE.MeshPhysicalMaterial;
    wireBody: THREE.LineBasicMaterial;
    wireBlade: THREE.LineBasicMaterial;
    contour: THREE.LineBasicMaterial;
    frame: THREE.LineBasicMaterial;
    frameFill: THREE.MeshBasicMaterial;
    cap: THREE.ShaderMaterial;
    grid: THREE.ShaderMaterial;
  };

  private readonly n1 = new THREE.Group();
  private readonly n2 = new THREE.Group();
  private readonly section = new THREE.Group();
  private readonly stepStaticGroup = new THREE.Group();
  private readonly stepN1Group = new THREE.Group();
  private readonly stepN2Group = new THREE.Group();
  private readonly stepStencilObjs: THREE.Mesh[] = [];
  private readonly stepAlloyMats = new Map<AlloyPresetKey, THREE.MeshPhysicalMaterial>();
  private readonly proceduralObjs: THREE.Object3D[] = [];
  private readonly combustorLight = new THREE.PointLight(0xff6b1a, 2.2, 2.4, 1.5);
  private readonly contours: THREE.LineLoop[] = [];
  private readonly intervals = new Float32Array(MAX_INTERVALS * 2);
  private readonly capIv: THREE.Vector2[] = Array.from({ length: MAX_INTERVALS }, () => new THREE.Vector2());
  private readonly capUniforms = {
    uIv: { value: this.capIv },
    uCount: { value: 0 },
    uColor: { value: new THREE.Color() },
    uOpacity: { value: 1 },
  };
  private readonly stencilCapUniforms = {
    uColor: { value: new THREE.Color() },
    uOpacity: { value: 1 },
    uPitch: { value: 0.048 },
  };
  private readonly stencilBackMat: THREE.MeshBasicMaterial;
  private readonly stencilFrontMat: THREE.MeshBasicMaterial;
  private readonly stencilCapMat: THREE.ShaderMaterial;
  private proceduralCapMesh!: THREE.Mesh;
  private stencilCapMesh!: THREE.Mesh;
  private readonly gridUniforms = { uColor: { value: new THREE.Color() }, uOpacity: { value: 1 } };

  private readonly callouts: CalloutElements[];
  private readonly anchors = CALLOUTS.map((c) => new THREE.Vector3(...c.anchor));
  private readonly tmp = new THREE.Vector3();
  private readonly tmp2 = new THREE.Vector3();

  private mode: ViewMode = "section";
  private paused = false;
  private reducedMotion: boolean;
  private dark: boolean;
  private manualSectionPct: number | null = null;
  private n1SpeedScale = 1;
  private n2SpeedScale = 1;
  private compiledStepMeshes: readonly ScadOverlayMesh[] | null = null;
  private compiledStepSpools: readonly StepSpoolBinding[] = [];
  private stepWireHighlight = false;
  private hideProceduralFallback = false;
  private stepContourEntries: Array<{
    lines: THREE.LineSegments;
    meshes: Array<{ pos: Float32Array; idx: number[] }>;
  }> = [];
  private lastStepContourX = Number.NaN;
  private stepContourDirty = false;

  private s = -0.35;
  private time = SWEEP_PERIOD * 0.22;
  private last = 0;
  private raf = 0;
  private visible = true;
  private disposed = false;
  private firstFrame = true;
  private onFirstFrame: (() => void) | undefined;
  private onAfterRender: (() => void) | undefined;
  private onError: ((err: unknown) => void) | undefined;
  private width = 1;
  private height = 1;
  private distance = 16;

  private dragAz = 0;
  private dragEl = 0;
  private dragging = false;
  private dragPointer = -1;
  private dragX = 0;
  private dragY = 0;
  private releasedAt = -Infinity;
  private frameFillOpacity = 0.14;

  constructor(opts: TurbineSceneOptions) {
    this.callouts = opts.callouts;
    this.dark = opts.dark;
    this.reducedMotion = opts.reducedMotion;
    this.onFirstFrame = opts.onFirstFrame;
    this.onError = opts.onError;

    this.stencilBackMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
      side: THREE.BackSide,
      clippingPlanes: [this.solidPlane],
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: THREE.AlwaysStencilFunc,
      stencilFail: THREE.IncrementWrapStencilOp,
      stencilZFail: THREE.IncrementWrapStencilOp,
      stencilZPass: THREE.IncrementWrapStencilOp,
    });
    this.stencilFrontMat = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: false,
      depthTest: false,
      side: THREE.FrontSide,
      clippingPlanes: [this.solidPlane],
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: THREE.AlwaysStencilFunc,
      stencilFail: THREE.DecrementWrapStencilOp,
      stencilZFail: THREE.DecrementWrapStencilOp,
      stencilZPass: THREE.DecrementWrapStencilOp,
    });
    this.stencilCapMat = new THREE.ShaderMaterial({
      vertexShader: SECTION_CAP_VERTEX_SHADER,
      fragmentShader: SECTION_CAP_FRAGMENT_SHADER,
      uniforms: this.stencilCapUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      side: THREE.DoubleSide,
      stencilWrite: true,
      stencilRef: 0,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilFail: THREE.ZeroStencilOp,
      stencilZFail: THREE.ZeroStencilOp,
      stencilZPass: THREE.ZeroStencilOp,
      fog: false,
    });

    this.renderer = new THREE.WebGLRenderer({
      canvas: opts.canvas,
      antialias: true,
      alpha: true,
      stencil: true,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.localClippingEnabled = true;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.setClearColor(0x000000, 0);

    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = buildStudioEnvironment(this.pmrem);
    this.scene.fog = this.fog;

    const maxAniso = Math.min(this.renderer.capabilities.getMaxAnisotropy(), 8);
    this.pbrMaps = createPbrMaps(maxAniso);

    // Subtle accent directional lights complementing the studio softbox IBL + internal combustor glow
    const keyLight = new THREE.DirectionalLight(0xfffaf0, 0.75);
    keyLight.position.set(-5.2, 6.2, 5.0);
    const rimLight = new THREE.DirectionalLight(0xbae6fd, 0.85);
    rimLight.position.set(4.2, 5.2, -5.5);
    const fillLight = new THREE.DirectionalLight(0xe0f2fe, 0.35);
    fillLight.position.set(-6.5, -1.8, 3.8);
    this.combustorLight.position.set(0.75, 0.0, 0.0);
    this.scene.add(keyLight, rimLight, fillLight, this.combustorLight);

    const pal = PALETTES[this.dark ? "dark" : "light"];
    this.frameFillOpacity = pal.frameFillOpacity;
    const physical = (params: THREE.MeshPhysicalMaterialParameters) =>
      new THREE.MeshPhysicalMaterial({
        vertexColors: true,
        normalMap: this.pbrMaps.normal,
        roughnessMap: this.pbrMaps.roughness,
        aoMap: this.pbrMaps.ao,
        aoMapIntensity: 0.92,
        side: THREE.DoubleSide,
        clippingPlanes: [this.solidPlane],
        fog: false,
        envMapIntensity: pal.envIntensity,
        ...params,
      });

    const line = (opacity: number) =>
      new THREE.LineBasicMaterial({
        transparent: true,
        opacity,
        depthWrite: false,
        clippingPlanes: [this.wirePlane],
      });

    this.mats = {
      nacelle: physical({
        color: pal.nacelle,
        metalness: 0.93,
        roughness: 0.19,
        anisotropy: 0.22,
        anisotropyRotation: Math.PI / 2,
        normalScale: new THREE.Vector2(0.025, 0.01),
      }),
      spinner: physical({
        color: pal.spinner,
        metalness: 0.94,
        roughness: 0.17,
        anisotropy: 0.32,
        anisotropyRotation: Math.PI / 2,
        normalScale: new THREE.Vector2(0.035, 0.012),
      }),
      cowl: physical({
        color: pal.cowl,
        metalness: 0.95,
        roughness: 0.18,
        anisotropy: 0.28,
        anisotropyRotation: Math.PI / 2,
        iridescence: 0.18,
        iridescenceIOR: 1.6,
        iridescenceThicknessRange: [220, 320],
        normalScale: new THREE.Vector2(0.03, 0.012),
      }),
      drum: physical({
        color: pal.drum,
        metalness: 0.96,
        roughness: 0.15,
        anisotropy: 0.34,
        anisotropyRotation: Math.PI / 2,
        iridescence: 0.34,
        iridescenceIOR: 1.72,
        iridescenceThicknessRange: [240, 420],
        normalScale: new THREE.Vector2(0.035, 0.012),
      }),
      liner: physical({
        color: pal.liner,
        metalness: 0.94,
        roughness: 0.19,
        anisotropy: 0.28,
        anisotropyRotation: Math.PI / 2,
        iridescence: 0.85,
        iridescenceIOR: 1.85,
        iridescenceThicknessRange: [200, 500],
        iridescenceThicknessMap: this.pbrMaps.iridescence,
        emissive: 0xff4d0a,
        emissiveIntensity: 0.15,
        normalScale: new THREE.Vector2(0.045, 0.02),
      }),
      fanBlade: physical({
        color: pal.fanBlade,
        metalness: 0.97,
        roughness: 0.13,
        anisotropy: 0.35,
        normalScale: new THREE.Vector2(0.022, 0.01),
      }),
      compressorBlade: physical({
        color: pal.compressorBlade,
        metalness: 0.96,
        roughness: 0.15,
        anisotropy: 0.3,
        normalScale: new THREE.Vector2(0.022, 0.01),
      }),
      turbineBlade: physical({
        color: pal.turbineBlade,
        metalness: 0.95,
        roughness: 0.17,
        anisotropy: 0.28,
        iridescence: 0.68,
        iridescenceIOR: 1.75,
        iridescenceThicknessRange: [240, 460],
        emissive: 0xff4500,
        emissiveIntensity: 0.06,
        normalScale: new THREE.Vector2(0.025, 0.012),
      }),
      wireBody: line(pal.wireBodyOpacity),
      wireBlade: line(pal.wireBladeOpacity),
      contour: new THREE.LineBasicMaterial({ transparent: true, opacity: 0.95, fog: false }),
      frame: new THREE.LineBasicMaterial({ transparent: true, opacity: 0.55, depthWrite: false, fog: false }),
      frameFill: new THREE.MeshBasicMaterial({
        transparent: true,
        opacity: pal.frameFillOpacity,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
      }),
      cap: new THREE.ShaderMaterial({
        vertexShader: CAP_VERT,
        fragmentShader: CAP_FRAG,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        uniforms: this.capUniforms,
      }),
      grid: new THREE.ShaderMaterial({
        vertexShader: GRID_VERT,
        fragmentShader: GRID_FRAG,
        transparent: true,
        depthWrite: false,
        uniforms: this.gridUniforms,
      }),
    };

    this.build();
    this.applyTheme();

    opts.canvas.addEventListener("pointerdown", this.onPointerDown);
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerUp);
    document.addEventListener("visibilitychange", this.onVisibility);
  }

  // ── Construction ────────────────────────────────────────────────────

  private build(): void {
    const engine = new THREE.Group();
    this.stepStaticGroup.visible = false;
    this.stepN1Group.visible = false;
    this.stepN2Group.visible = false;
    this.n1.add(this.stepN1Group);
    this.n2.add(this.stepN2Group);
    this.scene.add(engine, this.n1, this.n2, this.section, this.stepStaticGroup);

    for (const body of BODIES) {
      const parent = body.spool === "n1" ? this.n1 : body.spool === "n2" ? this.n2 : engine;
      const solidMesh = new THREE.Mesh(
        latheGeometry(body.profile, body.segments, body.material),
        this.mats[body.material],
      );
      parent.add(solidMesh);
      this.proceduralObjs.push(solidMesh);
      const wire = new THREE.BufferGeometry();
      wire.setAttribute("position", new THREE.BufferAttribute(latheWire(body.profile, body.meridians), 3));
      const wireSegs = new THREE.LineSegments(wire, this.mats.wireBody);
      parent.add(wireSegs);
      this.proceduralObjs.push(wireSegs);
    }

    for (const row of ROWS) {
      const parent = row.spool === "n1" ? this.n1 : row.spool === "n2" ? this.n2 : engine;
      const mats = bladeMatrices(row);
      const mesh = new THREE.InstancedMesh(bladeGeometry(row), this.mats[row.material], mats.length);
      mats.forEach((m, i) => mesh.setMatrixAt(i, m));
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      parent.add(mesh);
      this.proceduralObjs.push(mesh);
      const wire = new THREE.BufferGeometry();
      wire.setAttribute("position", new THREE.BufferAttribute(bladeWire(row), 3));
      const wireSegs = new THREE.LineSegments(wire, this.mats.wireBlade);
      parent.add(wireSegs);
      this.proceduralObjs.push(wireSegs);
    }

    // Section cap (procedural analytical + generic WebGL stencil cap), contour rings and cut-plane frame.
    const capGeo = new THREE.PlaneGeometry(3.4, 3.4);
    capGeo.rotateY(Math.PI / 2);
    this.proceduralCapMesh = new THREE.Mesh(capGeo, this.mats.cap);
    this.stencilCapMesh = new THREE.Mesh(capGeo, this.stencilCapMat);
    this.stencilCapMesh.renderOrder = 3;
    this.stencilCapMesh.visible = false;
    this.section.add(this.proceduralCapMesh, this.stencilCapMesh);

    const ringPts: THREE.Vector3[] = [];
    for (let i = 0; i < 160; i++) {
      const a = (i / 160) * Math.PI * 2;
      ringPts.push(new THREE.Vector3(0, Math.cos(a), Math.sin(a)));
    }
    const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPts);
    for (let i = 0; i < MAX_INTERVALS * 2; i++) {
      const ring = new THREE.LineLoop(ringGeo, this.mats.contour);
      ring.visible = false;
      this.contours.push(ring);
      this.section.add(ring);
    }

    const fillGeo = new THREE.PlaneGeometry(3.64, 3.64);
    fillGeo.rotateY(Math.PI / 2);
    this.section.add(new THREE.Mesh(fillGeo, this.mats.frameFill));

    const floor = new THREE.Mesh(new THREE.PlaneGeometry(16, 10), this.mats.grid);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0.2, -1.92, 0);
    floor.renderOrder = -1;
    this.scene.add(floor);
  }

  // ── Public API ──────────────────────────────────────────────────────

  setMode(mode: ViewMode): void {
    this.mode = mode;
    this.wake();
  }

  setManualSectionCut(pct01: number | null): void {
    if (pct01 === null || !Number.isFinite(pct01)) {
      this.manualSectionPct = null;
    } else {
      this.manualSectionPct = Math.min(1, Math.max(0, pct01));
    }
    this.wake();
  }

  setManualSectionCutX(xMeters: number | null): void {
    if (xMeters === null || !Number.isFinite(xMeters)) {
      this.manualSectionPct = null;
    } else {
      const pct = (xMeters - SWEEP_MIN) / (SWEEP_MAX - SWEEP_MIN);
      this.manualSectionPct = Math.min(1, Math.max(0, pct));
    }
    this.wake();
  }

  setSpoolRpms(n1Rpm: number, n2Rpm: number): void {
    this.n1SpeedScale = THREE.MathUtils.clamp(n1Rpm / 3850, 0, 4);
    this.n2SpeedScale = THREE.MathUtils.clamp(n2Rpm / 14200, 0, 4);
    this.wake();
  }

  setCombustorIntensity(t04K: number): void {
    const norm = THREE.MathUtils.clamp((t04K - 600) / 1400, 0, 1.8);
    this.mats.liner.emissiveIntensity = 0.04 + 0.15 * norm;
    this.mats.turbineBlade.emissiveIntensity = 0.015 + 0.065 * norm;
    this.combustorLight.intensity = 0.6 + 2.1 * norm;
    const hotMix = THREE.MathUtils.clamp((t04K - 1650) / 700, 0, 1);
    this.mats.liner.emissive.setHex(0xff4d0a).lerp(new THREE.Color(0xffb454), hotMix * 0.65);

    const stepLiner = this.stepAlloyMats.get("combustor-liner");
    if (stepLiner) {
      stepLiner.emissiveIntensity = 0.12 + 0.28 * norm;
      stepLiner.emissive.setHex(0x6b2806).lerp(new THREE.Color(0xff9c42), hotMix * 0.72);
    }
    const stepTurb = this.stepAlloyMats.get("nickel-superalloy");
    if (stepTurb) {
      stepTurb.emissiveIntensity = 0.02 + 0.07 * norm;
      stepTurb.emissive.setHex(0x4a1904);
    }
    this.wake();
  }

  setAfterRender(cb?: (() => void) | undefined): void {
    this.onAfterRender = cb;
  }

  projectWorldPoints(points: readonly (readonly [number, number, number])[]): ProjectedPoint2D[] {
    const w = this.width;
    const h = this.height;
    this.camera.updateMatrixWorld();
    return points.map(([x, y, z]) => {
      const p = this.tmp.set(x, y, z).project(this.camera);
      return {
        x: (p.x * 0.5 + 0.5) * w,
        y: (-p.y * 0.5 + 0.5) * h,
        visible: p.z >= -1 && p.z <= 1,
        depth: p.z,
      };
    });
  }

  private clearStepGroups(): void {
    const sharedMats = new Set<THREE.Material>([
      ...(Object.values(this.mats) as THREE.Material[]),
      this.stencilBackMat,
      this.stencilFrontMat,
      ...this.stepAlloyMats.values(),
    ]);
    this.stepStencilObjs.length = 0;
    this.stepContourEntries.length = 0;
    this.lastStepContourX = Number.NaN;
    this.stepContourDirty = false;
    for (const grp of [this.stepStaticGroup, this.stepN1Group, this.stepN2Group]) {
      while (grp.children.length > 0) {
        const child = grp.children[0]!;
        grp.remove(child);
        if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
          child.geometry.dispose();
          const mats = Array.isArray(child.material) ? child.material : [child.material];
          for (const mat of mats) {
            if (!sharedMats.has(mat)) mat.dispose();
          }
        }
      }
      grp.visible = false;
    }
  }

  private selectStepMaterial(name: string, colorRgba?: readonly number[]): THREE.MeshPhysicalMaterial {
    const key = classifyAlloyPreset(name, colorRgba);
    const cached = this.stepAlloyMats.get(key);
    if (cached) return cached;

    const spec = ALLOY_MATERIAL_PRESETS[key];
    const pal = PALETTES[this.dark ? "dark" : "light"];
    const mat = new THREE.MeshPhysicalMaterial({
      color: this.dark ? spec.colorDark : spec.colorLight,
      metalness: spec.metalness,
      roughness: spec.roughness,
      anisotropy: spec.anisotropy,
      anisotropyRotation: spec.anisotropyRotation,
      normalScale: new THREE.Vector2(spec.normalScale[0], spec.normalScale[1]),
      normalMap: this.pbrMaps.normal,
      roughnessMap: this.pbrMaps.roughness,
      aoMap: this.pbrMaps.ao,
      aoMapIntensity: 0.92,
      vertexColors: true,
      side: THREE.DoubleSide,
      clippingPlanes: [this.solidPlane],
      fog: false,
      envMapIntensity: pal.envIntensity,
      ...(spec.iridescence !== undefined
        ? {
            iridescence: spec.iridescence,
            iridescenceIOR: spec.iridescenceIOR ?? 1.5,
            iridescenceThicknessMap: this.pbrMaps.iridescence,
            iridescenceThicknessMinimum: spec.iridescenceThicknessRange ? spec.iridescenceThicknessRange[0] : 200,
            iridescenceThicknessMaximum: spec.iridescenceThicknessRange ? spec.iridescenceThicknessRange[1] : 360,
          }
        : {}),
      ...(spec.emissiveDark !== undefined
        ? {
            emissive: this.dark ? spec.emissiveDark : (spec.emissiveLight ?? spec.emissiveDark),
            emissiveIntensity: spec.emissiveIntensity ?? 0.25,
          }
        : {}),
    });
    this.stepAlloyMats.set(key, mat);
    return mat;
  }

  private resolveStepSpoolGroup(name: string, spools: readonly StepSpoolBinding[]): THREE.Group {
    const lower = name.toLowerCase();
    const matched = spools.find((s) => {
      const sp = s.part.toLowerCase();
      return lower === sp || lower.includes(sp) || sp.includes(lower);
    });
    if (matched) {
      return matched.spool === "n1" ? this.stepN1Group : this.stepN2Group;
    }
    if (/^(fan|lpt)/i.test(lower)) return this.stepN1Group;
    if (/^(hpc|compressor)/i.test(lower)) return this.stepN2Group;
    return this.stepStaticGroup;
  }

  setCompiledStepScene(
    meshes: readonly ScadOverlayMesh[] | null,
    spools: readonly StepSpoolBinding[] = [],
    options?: { hideProcedural?: boolean },
  ): void {
    this.compiledStepMeshes = meshes && meshes.length > 0 ? meshes : null;
    this.compiledStepSpools = spools;
    this.hideProceduralFallback = Boolean(options?.hideProcedural);
    this.rebuildCompiledStepScene();
  }

  setStepWireHighlight(enabled: boolean): void {
    this.stepWireHighlight = enabled;
    if (this.compiledStepMeshes) {
      this.rebuildCompiledStepScene();
    }
  }

  private rebuildCompiledStepScene(): void {
    this.clearStepGroups();
    const meshes = this.compiledStepMeshes;
    if (!meshes || meshes.length === 0) {
      for (const obj of this.proceduralObjs) obj.visible = !this.hideProceduralFallback;
      this.wake();
      return;
    }

    const highlightWireMat = this.stepWireHighlight
      ? new THREE.LineBasicMaterial({
          color: this.dark ? 0x38bdf8 : 0x0284c7,
          transparent: true,
          opacity: 0.45,
          depthWrite: false,
          clippingPlanes: [this.solidPlane],
        })
      : null;

    const sectionActive = this.section.visible;
    const contourBuckets = new Map<THREE.Group, Array<{ pos: Float32Array; idx: number[] }>>([
      [this.stepStaticGroup, []],
      [this.stepN1Group, []],
      [this.stepN2Group, []],
    ]);
    let builtCount = 0;
    for (const m of meshes) {
      if (!m.vertices?.length || !m.indices?.length) continue;

      let maxAbs = 0;
      for (let i = 0; i < m.vertices.length; i++) {
        const av = Math.abs(m.vertices[i]!);
        if (av > maxAbs) maxAbs = av;
      }
      // OCCT always emits millimeters even when SI_UNIT($,.METRE.) is declared; scale mm -> m for scene coords.
      const scale = m.unit === "m" && (m.fromOcct || maxAbs > 20) ? 0.001 : 1;

      const name = m.name || "";
      const isHotSection = /combust|liner|turbine|hpt|lpt|nozzle/i.test(name);
      const isBladePart = /fan|blade|stator|rotor|stage/i.test(name);

      const vCount = (m.vertices.length / 3) | 0;
      const pos = new Float32Array(vCount * 3);
      const colors = new Float32Array(vCount * 3);
      const uvs = new Float32Array(vCount * 2);
      const uv1 = new Float32Array(vCount * 2);

      for (let v = 0; v < vCount; v++) {
        const x = m.vertices[v * 3]! * scale;
        const y = m.vertices[v * 3 + 1]! * scale;
        const z = m.vertices[v * 3 + 2]! * scale;
        pos[v * 3] = x;
        pos[v * 3 + 1] = y;
        pos[v * 3 + 2] = z;

        // Ambient occlusion & alloy contrast gradient matching procedural hero shading
        const r = Math.hypot(y, z);
        const radialNorm = Math.min(1, r / 1.6);
        const ao = isBladePart ? 0.84 + 0.16 * radialNorm : 0.78 + 0.22 * radialNorm;
        const hotZone = isHotSection ? Math.max(0, 1 - Math.abs(x - 0.8) / 0.85) * 0.08 : 0;
        colors[v * 3] = Math.min(1.04, ao + hotZone * 1.1);
        colors[v * 3 + 1] = Math.min(1.02, ao + hotZone * 0.45);
        colors[v * 3 + 2] = Math.min(1.0, ao - hotZone * 0.35);

        // Cylindrical parameterization so anisotropic brushed alloy maps follow circumferentially
        const theta = Math.atan2(z, y) / (Math.PI * 2) + 0.5;
        uvs[v * 2] = x * 0.45 + 0.5;
        uvs[v * 2 + 1] = theta * 2.0;

        uv1[v * 2] = 0.88 + 0.1 * radialNorm;
        uv1[v * 2 + 1] = 0.5;
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
      geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
      geo.setAttribute("uv1", new THREE.BufferAttribute(uv1, 2));
      geo.setIndex(m.indices);
      if (m.normals && m.normals.length === m.vertices.length) {
        geo.setAttribute("normal", new THREE.Float32BufferAttribute(m.normals, 3));
      } else {
        geo.computeVertexNormals();
      }

      const targetGroup = this.resolveStepSpoolGroup(name, this.compiledStepSpools);
      contourBuckets.get(targetGroup)?.push({ pos, idx: m.indices });
      const solidMat = this.selectStepMaterial(name, m.color);
      const solidMesh = new THREE.Mesh(geo, solidMat);
      solidMesh.renderOrder = 0;
      targetGroup.add(solidMesh);

      const stencilBack = new THREE.Mesh(geo, this.stencilBackMat);
      stencilBack.renderOrder = 1;
      stencilBack.frustumCulled = false;
      stencilBack.visible = sectionActive;
      targetGroup.add(stencilBack);
      this.stepStencilObjs.push(stencilBack);

      const stencilFront = new THREE.Mesh(geo, this.stencilFrontMat);
      stencilFront.renderOrder = 2;
      stencilFront.frustumCulled = false;
      stencilFront.visible = sectionActive;
      targetGroup.add(stencilFront);
      this.stepStencilObjs.push(stencilFront);

      const edges = new THREE.EdgesGeometry(geo, this.stepWireHighlight ? 22 : 38);
      targetGroup.add(new THREE.LineSegments(edges, this.mats.wireBody));
      if (highlightWireMat) {
        targetGroup.add(new THREE.LineSegments(edges, highlightWireMat));
      }
      builtCount++;
    }

    if (builtCount > 0) {
      for (const [grp, list] of contourBuckets) {
        if (list.length === 0) continue;
        const cGeo = new THREE.BufferGeometry();
        cGeo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(0), 3));
        const cLines = new THREE.LineSegments(cGeo, this.mats.contour);
        cLines.renderOrder = 4;
        cLines.frustumCulled = false;
        cLines.visible = sectionActive;
        grp.add(cLines);
        this.stepContourEntries.push({ lines: cLines, meshes: list });
      }
      this.stepContourDirty = true;
      for (const obj of this.proceduralObjs) obj.visible = false;
      this.stepStaticGroup.visible = true;
      this.stepN1Group.visible = true;
      this.stepN2Group.visible = true;
    } else {
      highlightWireMat?.dispose();
      for (const obj of this.proceduralObjs) obj.visible = true;
    }
    this.wake();
  }

  setScadMeshOverlay(meshes: readonly ScadOverlayMesh[] | null, spools: readonly StepSpoolBinding[] = []): void {
    this.setCompiledStepScene(meshes, spools);
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.wake();
  }

  setDark(dark: boolean): void {
    this.dark = dark;
    this.applyTheme();
    this.wake();
  }

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    this.wake();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.wake();
  }

  resize(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    // Fit the engine plus label head-room inside both frustum extents.
    const tanV = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2));
    const tanH = tanV * this.camera.aspect;
    this.distance = Math.max(3.75 / tanH, 2.45 / tanV);
    this.camera.near = this.distance - 8;
    this.camera.far = this.distance + 12;
    this.camera.updateProjectionMatrix();
    this.fog.near = this.distance - 1.5;
    this.fog.far = this.distance + 6;
    this.wake();
  }

  dispose(): void {
    this.disposed = true;
    this.onAfterRender = undefined;
    this.setScadMeshOverlay(null);
    cancelAnimationFrame(this.raf);
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerUp);
    document.removeEventListener("visibilitychange", this.onVisibility);
    const geos = new Set<THREE.BufferGeometry>();
    this.scene.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.LineSegments || o instanceof THREE.Line) geos.add(o.geometry);
    });
    geos.forEach((g) => g.dispose());
    Object.values(this.mats).forEach((m) => m.dispose());
    this.stencilBackMat.dispose();
    this.stencilFrontMat.dispose();
    this.stencilCapMat.dispose();
    this.stepAlloyMats.forEach((m) => m.dispose());
    this.stepAlloyMats.clear();
    this.pbrMaps.normal.dispose();
    this.pbrMaps.roughness.dispose();
    this.pbrMaps.ao.dispose();
    this.pbrMaps.iridescence.dispose();
    this.scene.environment?.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
  }

  // ── Theme ───────────────────────────────────────────────────────────

  private applyTheme(): void {
    const pal = PALETTES[this.dark ? "dark" : "light"];
    const m = this.mats;
    for (const key of this.solidKeys) {
      m[key].color.setHex(pal[key]);
      m[key].envMapIntensity = pal.envIntensity;
    }
    m.wireBody.color.setHex(pal.wire);
    m.wireBody.opacity = pal.wireBodyOpacity;
    m.wireBlade.color.setHex(pal.wire);
    m.wireBlade.opacity = pal.wireBladeOpacity;
    m.contour.color.setHex(pal.accent);
    m.frame.color.setHex(pal.wire);

    for (const [key, stepMat] of this.stepAlloyMats.entries()) {
      const spec = ALLOY_MATERIAL_PRESETS[key];
      stepMat.color.setHex(this.dark ? spec.colorDark : spec.colorLight);
      stepMat.envMapIntensity = pal.envIntensity;
      if (spec.emissiveDark !== undefined) {
        stepMat.emissive.setHex(this.dark ? spec.emissiveDark : (spec.emissiveLight ?? spec.emissiveDark));
      }
    }

    // Section cross square background matching the beta badge (--ms-brand-soft)
    let fillColor = pal.frameFill;
    let fillOpacity = pal.frameFillOpacity;
    if (typeof window !== "undefined" && typeof document !== "undefined") {
      const brandSoft = getComputedStyle(document.documentElement).getPropertyValue("--ms-brand-soft").trim();
      const parsed = parseCssColor(brandSoft);
      if (parsed) {
        fillColor = parsed.color;
        fillOpacity = parsed.alpha;
      }
    }
    m.frameFill.color.setHex(fillColor);
    this.frameFillOpacity = fillOpacity;

    this.capUniforms.uColor.value.setHex(pal.accent);
    this.stencilCapUniforms.uColor.value.setHex(pal.accent);
    this.gridUniforms.uColor.value.setHex(pal.grid);
    this.gridUniforms.uOpacity.value = pal.gridOpacity;
    this.renderer.toneMappingExposure = pal.exposure;

    // Fog fades distant feature lines into the page background.
    const bg = getComputedStyle(document.documentElement).getPropertyValue("--vp-c-bg").trim();
    this.fog.color.set(bg || (this.dark ? "#1b1b1f" : "#ffffff"));
  }

  // ── Interaction ─────────────────────────────────────────────────────

  private readonly onPointerDown = (e: PointerEvent): void => {
    if (e.button !== 0) return;
    this.dragging = true;
    this.dragPointer = e.pointerId;
    this.dragX = e.clientX;
    this.dragY = e.clientY;
    this.wake();
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    if (!this.dragging || e.pointerId !== this.dragPointer) return;
    const dx = e.clientX - this.dragX;
    const dy = e.clientY - this.dragY;
    this.dragX = e.clientX;
    this.dragY = e.clientY;
    this.dragAz = THREE.MathUtils.clamp(this.dragAz - dx * 0.006, -1.1, 1.6);
    this.dragEl = THREE.MathUtils.clamp(this.dragEl + dy * 0.004, -0.2, 0.5);
    this.wake();
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    if (!this.dragging || e.pointerId !== this.dragPointer) return;
    this.dragging = false;
    this.releasedAt = performance.now();
    this.wake();
  };

  private readonly onVisibility = (): void => {
    if (!document.hidden) this.wake();
  };

  // ── Loop ────────────────────────────────────────────────────────────

  private wake(): void {
    if (this.disposed || this.raf || !this.visible || document.hidden) return;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  private readonly frame = (now: number): void => {
    this.raf = 0;
    if (this.disposed) return;
    const dt = Math.min((now - this.last) / 1000, 0.05);
    this.last = now;
    const animate = !this.paused && !this.reducedMotion;

    if (animate) {
      this.time += dt;
      this.n1.rotation.x += N1_SPEED * this.n1SpeedScale * dt;
      this.n2.rotation.x += N2_SPEED * this.n2SpeedScale * dt;
    }

    // Section plane position.
    let target: number;
    if (this.mode === "section") {
      const phase =
        this.manualSectionPct !== null
          ? this.manualSectionPct
          : this.reducedMotion
            ? 0.47
            : 0.5 - 0.5 * Math.cos((this.time / SWEEP_PERIOD) * Math.PI * 2);
      target = SWEEP_MIN + (SWEEP_MAX - SWEEP_MIN) * phase;
    } else {
      target = MODE_TARGET[this.mode];
    }
    const k = this.reducedMotion ? 1 : 1 - Math.exp(-dt * (this.manualSectionPct !== null ? 9.5 : 3.2));
    this.s += (target - this.s) * k;
    const sSettled = Math.abs(target - this.s) < 1e-4;
    if (sSettled) this.s = target;

    // Camera: idle yaw + user drag that springs back after release.
    if (!this.dragging && now - this.releasedAt > 2600) {
      const decay = this.reducedMotion ? 1 : 1 - Math.exp(-dt * 2.2);
      this.dragAz -= this.dragAz * decay;
      this.dragEl -= this.dragEl * decay;
      if (Math.abs(this.dragAz) < 1e-4) this.dragAz = 0;
      if (Math.abs(this.dragEl) < 1e-4) this.dragEl = 0;
    }
    const idle = this.reducedMotion ? 0 : IDLE_YAW * Math.sin((this.time / 18) * Math.PI * 2);
    const az = BASE_AZIMUTH + idle + this.dragAz;
    const el = BASE_ELEVATION + this.dragEl;
    this.camera.position.set(
      TARGET.x - Math.sin(az) * Math.cos(el) * this.distance,
      TARGET.y + Math.sin(el) * this.distance,
      TARGET.z + Math.cos(az) * Math.cos(el) * this.distance,
    );
    this.camera.lookAt(TARGET);

    try {
      this.updateSection();
      this.renderer.render(this.scene, this.camera);
      this.updateCallouts();
      this.onAfterRender?.();

      if (this.firstFrame) {
        this.firstFrame = false;
        this.onFirstFrame?.();
      }
    } catch (err) {
      console.warn("TurbineScene render failed:", err);
      this.onError?.(err);
      this.dispose();
      return;
    }

    const cameraSettled = !this.dragging && this.dragAz === 0 && this.dragEl === 0;
    const keepGoing = animate || !sSettled || !cameraSettled;
    if (keepGoing) this.wake();
  };

  private updateSection(): void {
    const s = this.s;
    this.solidPlane.constant = s;
    this.wirePlane.constant = -s;
    this.section.position.x = s;

    // Fade the section furniture out when the plane leaves the engine.
    const inside = smoothstep(-3.2, -2.75, s) * (1 - smoothstep(2.9, 3.35, s));
    this.section.visible = inside > 0.001;
    this.mats.frame.opacity = 0.55 * inside;
    this.mats.frameFill.opacity = this.frameFillOpacity * inside;
    this.mats.contour.opacity = 0.95 * inside;

    const stepActive = Boolean(this.compiledStepMeshes && this.stepStaticGroup.visible);
    if (stepActive) {
      this.proceduralCapMesh.visible = false;
      const showSection = inside > 0.001;
      this.stencilCapMesh.visible = showSection;
      this.stencilCapUniforms.uOpacity.value = inside;
      for (const sObj of this.stepStencilObjs) {
        sObj.visible = showSection;
      }
      for (const entry of this.stepContourEntries) {
        entry.lines.visible = showSection;
      }
      if (showSection && (this.stepContourDirty || Math.abs(s - this.lastStepContourX) > 1e-4)) {
        this.lastStepContourX = s;
        this.stepContourDirty = false;
        this.updateStepSectionContours(s);
      }
      for (const ring of this.contours) {
        ring.visible = false;
      }
      return;
    }

    this.proceduralCapMesh.visible = inside > 0.001;
    this.stencilCapMesh.visible = false;
    this.capUniforms.uOpacity.value = inside;

    const n = sliceBodies(s, this.intervals, MAX_INTERVALS);
    for (let i = 0; i < MAX_INTERVALS; i++) {
      this.capIv[i]!.set(this.intervals[i * 2]!, this.intervals[i * 2 + 1]!);
    }
    this.capUniforms.uCount.value = n;
    for (let i = 0; i < this.contours.length; i++) {
      const ring = this.contours[i]!;
      const iv = i >> 1;
      const r = iv < n ? this.intervals[i]! : 0;
      ring.visible = iv < n && r > 0.02;
      ring.scale.setScalar(r);
    }
  }

  private updateStepSectionContours(s: number): void {
    for (const entry of this.stepContourEntries) {
      const segs: number[] = [];
      for (const m of entry.meshes) {
        sliceSectionContoursAtPlane(m.pos, m.idx, [1, 0, 0], -s, segs);
      }
      entry.lines.geometry.setAttribute("position", new THREE.Float32BufferAttribute(segs, 3));
      entry.lines.geometry.computeBoundingSphere();
    }
  }

  private updateCallouts(): void {
    const w = this.width;
    const h = this.height;
    for (let i = 0; i < CALLOUTS.length; i++) {
      const c = CALLOUTS[i]!;
      const els = this.callouts[i];
      if (!els || !els.line || !els.dot || !els.label) continue;
      // Interior parts are only labelled once the section has revealed them.
      const reveal = c.key === "fan" ? 1 : smoothstep(0.02, 0.22, c.x - this.s);
      const p = this.tmp.copy(this.anchors[i]!).project(this.camera);
      const ax = (p.x * 0.5 + 0.5) * w;
      const ay = (-p.y * 0.5 + 0.5) * h;
      const q = this.tmp2.set(c.anchor[0], c.side < 0 ? 1.95 : -1.95, 0).project(this.camera);
      const ly = (-q.y * 0.5 + 0.5) * h + (c.side < 0 ? -6 : 6);
      els.line.setAttribute("x1", ax.toFixed(1));
      els.line.setAttribute("y1", ay.toFixed(1));
      els.line.setAttribute("x2", ax.toFixed(1));
      els.line.setAttribute("y2", ly.toFixed(1));
      els.dot.setAttribute("cx", ax.toFixed(1));
      els.dot.setAttribute("cy", ay.toFixed(1));
      const op = reveal.toFixed(3);
      els.line.style.opacity = op;
      els.dot.style.opacity = op;
      els.label.style.opacity = op;
      els.label.style.pointerEvents = reveal > 0.25 ? "auto" : "none";
      els.label.style.transform = `translate(${ax.toFixed(1)}px, ${ly.toFixed(1)}px) translate(-50%, ${
        c.side < 0 ? "-100%" : "0"
      })`;
    }
  }
}
