// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Full-Body Human Anatomy Atlas, Coordinate-Frame Bridge, and Organ-System Layer Support.
 *
 * Pure, dependency-light module for aligning biomedical coordinates across:
 *   - `ras` (NIfTI / neuroimaging): +X Right, +Y Anterior, +Z Superior
 *   - `lps` (DICOM / DICOM-RT / ITK): +X Left, +Y Posterior, +Z Superior
 *   - `isb_opensim` (ISB / OpenSim): +X Anterior, +Y Superior, +Z Right
 *   - `threejs` (WebGL / CadViewer, right-handed facing viewer): +X Left, +Y Superior (Up), +Z Anterior
 *
 * Every pairwise transform is a proper right-handed orthogonal rotation (R^T R = I, det = +1).
 */

import type { SubsystemDefinition, Vec3 } from "@modelscript/cad";
import type { SubsystemSummary } from "./assembly-visibility";

export type AnatomicalCoordFrame = "ras" | "lps" | "isb_opensim" | "threejs";

export type AnatomicalSystemLayerId =
  | "integumentary"
  | "skeletal"
  | "muscular"
  | "cardiovascular"
  | "respiratory"
  | "nervous"
  | "digestive"
  | "urinary"
  | "endocrine"
  | "lymphatic"
  | "reproductive";

/**
 * Convert a point from `frame` into canonical RAS (+X Right, +Y Anterior, +Z Superior).
 */
function toRas(point: Vec3, frame: AnatomicalCoordFrame): Vec3 {
  const [x, y, z] = point;
  switch (frame) {
    case "ras":
      return [x, y, z];
    case "lps":
      return [-x, -y, z];
    case "isb_opensim":
      return [z, x, y];
    case "threejs":
      return [-x, z, y];
  }
}

/**
 * Convert a point from canonical RAS (+X Right, +Y Anterior, +Z Superior) into `frame`.
 */
function fromRas(point: Vec3, frame: AnatomicalCoordFrame): Vec3 {
  const [r, a, s] = point;
  switch (frame) {
    case "ras":
      return [r, a, s];
    case "lps":
      return [-r, -a, s];
    case "isb_opensim":
      return [a, s, r];
    case "threejs":
      return [-r, s, a];
  }
}

/**
 * Transform a 3D anatomical point between any two supported biomedical/rendering coordinate
 * frames, optionally scaling between meters (`"m"`) and millimeters (`"mm"`).
 */
export function transformAnatomicalPoint(
  point: Vec3,
  from: AnatomicalCoordFrame,
  to: AnatomicalCoordFrame,
  opts?: { readonly fromUnit?: "m" | "mm" | undefined; readonly toUnit?: "m" | "mm" | undefined },
): Vec3 {
  const fromUnit = opts?.fromUnit ?? "m";
  const toUnit = opts?.toUnit ?? "m";
  const scale = fromUnit === toUnit ? 1 : fromUnit === "mm" ? 0.001 : 1000;

  const ras = toRas(point, from);
  const rotated = fromRas(ras, to);
  return [rotated[0] * scale, rotated[1] * scale, rotated[2] * scale];
}

/**
 * Return a column-major 16-element 4x4 transformation matrix (compatible with Three.js
 * `Matrix4.fromArray`) mapping points from `from` frame to `to` frame with uniform `scale`.
 */
export function getAnatomicalFrameMatrix4(
  from: AnatomicalCoordFrame,
  to: AnatomicalCoordFrame,
  scale = 1,
): readonly number[] {
  const ex = transformAnatomicalPoint([1, 0, 0], from, to);
  const ey = transformAnatomicalPoint([0, 1, 0], from, to);
  const ez = transformAnatomicalPoint([0, 0, 1], from, to);

  // Column-major 4x4
  return [
    ex[0] * scale,
    ex[1] * scale,
    ex[2] * scale,
    0,
    ey[0] * scale,
    ey[1] * scale,
    ey[2] * scale,
    0,
    ez[0] * scale,
    ez[1] * scale,
    ez[2] * scale,
    0,
    0,
    0,
    0,
    1,
  ];
}

/**
 * Canonical 11 human organ-system subsystem definitions for `CadViewer` and VR Rotunda.
 * `integumentary` is marked `defaultGhostable: true` so enabling Ghost-Shell mode renders
 * skin translucent to inspect internal organs, vasculature, and skeleton.
 */
export const ANATOMY_SUBSYSTEMS: readonly SubsystemDefinition[] = [
  {
    id: "integumentary",
    code: "01",
    label: "INTEGUMENTARY",
    subtitle: "SKIN & SUBCUTANEOUS ENVELOPE",
    accentColor: "#f5cba7",
    explodeAxis: [0, 0, 1],
    defaultGhostable: true,
    calloutAnchor: [0, 0.35, 0.14],
  },
  {
    id: "skeletal",
    code: "02",
    label: "SKELETAL",
    subtitle: "AXIAL & APPENDICULAR BONES",
    accentColor: "#e5e7eb",
    explodeAxis: [0, 0.2, 0],
    calloutAnchor: [0, 0.78, 0.01],
  },
  {
    id: "muscular",
    code: "03",
    label: "MUSCULAR",
    subtitle: "SKELETAL MUSCLES & TENDONS",
    accentColor: "#dc2626",
    explodeAxis: [1, 0, 0.2],
    calloutAnchor: [-0.22, 0.52, 0],
  },
  {
    id: "cardiovascular",
    code: "04",
    label: "CARDIOVASCULAR",
    subtitle: "HEART & SYSTEMIC VASCULATURE",
    accentColor: "#ef4444",
    explodeAxis: [0, 0, 0.8],
    calloutAnchor: [0.03, 0.4, 0.04],
  },
  {
    id: "respiratory",
    code: "05",
    label: "RESPIRATORY",
    subtitle: "AIRWAYS & LUNGS",
    accentColor: "#38bdf8",
    explodeAxis: [0, 0.4, 0.6],
    calloutAnchor: [0, 0.43, 0.01],
  },
  {
    id: "nervous",
    code: "06",
    label: "NERVOUS",
    subtitle: "BRAIN, SPINAL CORD & NERVES",
    accentColor: "#facc15",
    explodeAxis: [0, 0.8, -0.4],
    calloutAnchor: [0, 0.8, 0],
  },
  {
    id: "digestive",
    code: "07",
    label: "DIGESTIVE",
    subtitle: "GI TRACT, LIVER & HEPATOBILIARY",
    accentColor: "#f97316",
    explodeAxis: [0, -0.2, 0.6],
    calloutAnchor: [-0.06, 0.26, 0.03],
  },
  {
    id: "urinary",
    code: "08",
    label: "URINARY",
    subtitle: "KIDNEYS, URETERS & BLADDER",
    accentColor: "#a855f7",
    explodeAxis: [0, -0.2, -0.6],
    calloutAnchor: [-0.06, 0.21, -0.04],
  },
  {
    id: "endocrine",
    code: "09",
    label: "ENDOCRINE",
    subtitle: "THYROID, PANCREAS & ADRENALS",
    accentColor: "#10b981",
    explodeAxis: [0.4, 0.2, 0.4],
    calloutAnchor: [0, 0.62, 0.03],
  },
  {
    id: "lymphatic",
    code: "10",
    label: "LYMPHATIC",
    subtitle: "SPLEEN, THYMUS & LYMPH NODES",
    accentColor: "#22c55e",
    explodeAxis: [-0.6, 0, 0.3],
    calloutAnchor: [0.09, 0.26, -0.02],
  },
  {
    id: "reproductive",
    code: "11",
    label: "REPRODUCTIVE",
    subtitle: "PELVIC REPRODUCTIVE ORGANS",
    accentColor: "#ec4899",
    explodeAxis: [0, -0.6, 0.4],
    calloutAnchor: [0, -0.03, 0.03],
  },
];

const ANATOMY_SUBSYSTEM_MAP = new Map<string, SubsystemDefinition>(ANATOMY_SUBSYSTEMS.map((s) => [s.id, s]));

const FMA_SYSTEM_HINTS: Readonly<Record<string, AnatomicalSystemLayerId>> = {
  "FMA:7163": "integumentary",
  "FMA:64784": "integumentary",
  "FMA:46565": "skeletal",
  "FMA:13478": "skeletal",
  "FMA:7480": "skeletal",
  "FMA:9578": "skeletal",
  "FMA:13303": "skeletal",
  "FMA:24474": "skeletal",
  "FMA:24476": "skeletal",
  "FMA:13295": "muscular",
  "FMA:9626": "muscular",
  "FMA:37670": "muscular",
  "FMA:22428": "muscular",
  "FMA:43875": "muscular",
  "FMA:22541": "muscular",
  "FMA:7088": "cardiovascular",
  "FMA:3734": "cardiovascular",
  "FMA:10951": "cardiovascular",
  "FMA:10952": "cardiovascular",
  "FMA:66326": "cardiovascular",
  "FMA:7394": "respiratory",
  "FMA:7195": "respiratory",
  "FMA:55097": "respiratory",
  "FMA:50801": "nervous",
  "FMA:7647": "nervous",
  "FMA:5731": "nervous",
  "FMA:19034": "nervous",
  "FMA:7131": "digestive",
  "FMA:7148": "digestive",
  "FMA:7197": "digestive",
  "FMA:7200": "digestive",
  "FMA:7201": "digestive",
  "FMA:7203": "urinary",
  "FMA:15900": "urinary",
  "FMA:9603": "endocrine",
  "FMA:7198": "endocrine",
  "FMA:9604": "endocrine",
  "FMA:7196": "lymphatic",
  "FMA:9607": "lymphatic",
  "FMA:17558": "reproductive",
  "FMA:9600": "reproductive",
};

function normalizeFmaHint(raw?: string): string | undefined {
  if (!raw) return undefined;
  const upper = raw.trim().toUpperCase();
  const match = upper.match(/FMA[:_]?(\d+)/);
  return match ? `FMA:${match[1]}` : undefined;
}

/**
 * Infer anatomical organ-system layer membership for a single part from explicit
 * `subsystemId`, `fmaId`, or naming conventions across BodyParts3D, OpenSim, FEBio,
 * and DICOM-RT RTSTRUCT ROIs.
 */
export function classifyAnatomyPartSystem(part: {
  readonly name: string;
  readonly subsystemId?: string | undefined;
  readonly fmaId?: string | undefined;
}): AnatomicalSystemLayerId | null {
  if (part.subsystemId && ANATOMY_SUBSYSTEM_MAP.has(part.subsystemId)) {
    return part.subsystemId as AnatomicalSystemLayerId;
  }

  const normalizedFma = normalizeFmaHint(part.fmaId) ?? normalizeFmaHint(part.name);
  if (normalizedFma && FMA_SYSTEM_HINTS[normalizedFma]) {
    return FMA_SYSTEM_HINTS[normalizedFma];
  }

  const lower = part.name.toLowerCase();
  if (/(skin|integument|epiderm|dermis|subcut|external_contour|body_contour)/.test(lower)) return "integumentary";
  if (
    /(skull|cranium|mandible|vertebra|spine|rib|sternum|pelvis|sacrum|femur|tibia|fibula|humerus|radius|ulna|clavicle|scapula|patella|bone|talus|calcaneus|foot|toes|calcn|torso)/.test(
      lower,
    )
  )
    return "skeletal";
  if (
    /(muscle|diaphragm|deltoid|biceps|triceps|quad|rect_fem|vast_|semimem|semiten|bicep_fem|hamstring|gastroc|soleus|glut|psoas|iliacus|tib_ant|pectoral|myofibril)/.test(
      lower,
    )
  )
    return "muscular";
  if (
    /(heart|myocard|ventricle|atrium|aorta|vena_cava|artery|vein|coronary|pulmonary_trunk|vascular|vessel)/.test(lower)
  )
    return "cardiovascular";
  if (/(lung|trachea|bronch|larynx|pharynx|alveol|pleura|airway)/.test(lower)) return "respiratory";
  if (
    /(brain|cereb|cortex|hippocamp|spinal_cord|spinalcord|brainstem|nerve|vagus|sciatic|optic_chiasm|optic_nerve|chiasm)/.test(
      lower,
    )
  )
    return "nervous";
  if (
    /(esophagus|oesophagus|stomach|liver|hepatic|intestine|colon|rectum|duodenum|bowel|gallbladder|parotid)/.test(lower)
  )
    return "digestive";
  if (/(kidney|renal|ureter|bladder|urethra)/.test(lower)) return "urinary";
  if (/(thyroid|pancreas|adrenal|pituitary|hypothalamus)/.test(lower)) return "endocrine";
  if (/(spleen|thymus|lymph|tonsil)/.test(lower)) return "lymphatic";
  if (/(uterus|ovary|prostate|testis|seminal)/.test(lower)) return "reproductive";

  return null;
}

/**
 * Group arbitrary anatomical/biomedical parts into canonical {@link SubsystemSummary}
 * organ-system layers compatible with `CadViewer` and `resolvePartPresentation`.
 */
export function inferAnatomySubsystemsFromParts(
  parts: readonly {
    readonly name: string;
    readonly subsystemId?: string | undefined;
    readonly fmaId?: string | undefined;
  }[],
): SubsystemSummary[] {
  const counts = new Map<string, number>();
  for (const part of parts) {
    const sys = classifyAnatomyPartSystem(part) ?? "general";
    counts.set(sys, (counts.get(sys) ?? 0) + 1);
  }

  const summaries: SubsystemSummary[] = [];
  for (const def of ANATOMY_SUBSYSTEMS) {
    const count = counts.get(def.id);
    if (count && count > 0) {
      summaries.push({ ...def, partCount: count });
    }
  }
  const generalCount = counts.get("general");
  if (generalCount && generalCount > 0) {
    summaries.push({
      id: "general",
      code: "99",
      label: "GENERAL",
      partCount: generalCount,
      accentColor: "#94a3b8",
    });
  }
  return summaries;
}

export interface AnatomyMeshAsset {
  readonly fmaId: string;
  readonly name: string;
  readonly systemId: AnatomicalSystemLayerId;
  readonly relativeUri: string;
  readonly format: "obj" | "glb" | "gltf" | "stl" | "vtk";
  readonly sourceFrame: AnatomicalCoordFrame;
  readonly unit: "m" | "mm";
}

export interface AnatomyAtlasManifest {
  readonly atlasId: string;
  readonly title: string;
  readonly license: string;
  readonly baseUrl: string;
  readonly defaultFrame: AnatomicalCoordFrame;
  readonly defaultUnit: "m" | "mm";
  readonly assets: readonly AnatomyMeshAsset[];
}

/**
 * Create a lightweight on-demand BodyParts3D/Z-Anatomy external mesh manifest without
 * bundling heavy binary geometry in Git.
 */
export function createBodyParts3dManifest(baseUrl = "https://lifesciencedb.jp/bp3d/assets/"): AnatomyAtlasManifest {
  return {
    atlasId: "bodyparts3d-core",
    title: "BodyParts3D Canonical Full-Body Atlas",
    license: "CC-BY-SA-2.1-JP",
    baseUrl: baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`,
    defaultFrame: "lps",
    defaultUnit: "mm",
    assets: [
      {
        fmaId: "FMA:7163",
        name: "Skin",
        systemId: "integumentary",
        relativeUri: "FMA7163.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:46565",
        name: "Skull",
        systemId: "skeletal",
        relativeUri: "FMA46565.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:13478",
        name: "Vertebral column",
        systemId: "skeletal",
        relativeUri: "FMA13478.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:9578",
        name: "Pelvis",
        systemId: "skeletal",
        relativeUri: "FMA9578.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:24474",
        name: "Femur",
        systemId: "skeletal",
        relativeUri: "FMA24474.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:22428",
        name: "Quadriceps femoris",
        systemId: "muscular",
        relativeUri: "FMA22428.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:7088",
        name: "Heart",
        systemId: "cardiovascular",
        relativeUri: "FMA7088.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:3734",
        name: "Aorta",
        systemId: "cardiovascular",
        relativeUri: "FMA3734.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:7195",
        name: "Lung",
        systemId: "respiratory",
        relativeUri: "FMA7195.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:50801",
        name: "Brain",
        systemId: "nervous",
        relativeUri: "FMA50801.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:7647",
        name: "Spinal cord",
        systemId: "nervous",
        relativeUri: "FMA7647.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:7197",
        name: "Liver",
        systemId: "digestive",
        relativeUri: "FMA7197.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:7203",
        name: "Kidney",
        systemId: "urinary",
        relativeUri: "FMA7203.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:9603",
        name: "Thyroid gland",
        systemId: "endocrine",
        relativeUri: "FMA9603.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
      {
        fmaId: "FMA:7196",
        name: "Spleen",
        systemId: "lymphatic",
        relativeUri: "FMA7196.glb",
        format: "glb",
        sourceFrame: "lps",
        unit: "mm",
      },
    ],
  };
}

/** Resolve the full asset URL for a given FMA structure inside an {@link AnatomyAtlasManifest}. */
export function resolveAnatomyMeshUrl(manifest: AnatomyAtlasManifest, fmaId: string): string | null {
  const normalized = normalizeFmaHint(fmaId);
  if (!normalized) return null;
  const asset = manifest.assets.find((a) => normalizeFmaHint(a.fmaId) === normalized);
  if (!asset) return null;
  const base = manifest.baseUrl.endsWith("/") ? manifest.baseUrl : `${manifest.baseUrl}/`;
  const rel = asset.relativeUri.startsWith("/") ? asset.relativeUri.slice(1) : asset.relativeUri;
  return `${base}${rel}`;
}

export type PhysiologyTelemetryChannel =
  "blood_pressure_mmhg" | "spo2_pct" | "temperature_c" | "muscle_activation" | "tissue_stress_kpa" | "absorbed_dose_gy";

export interface TelemetryColorResult {
  readonly rgb: readonly [number, number, number];
  readonly hex: string;
  readonly normalized: number;
}

const CHANNEL_RANGES: Readonly<Record<PhysiologyTelemetryChannel, readonly [number, number]>> = {
  blood_pressure_mmhg: [60, 180],
  spo2_pct: [75, 100],
  temperature_c: [35, 40],
  muscle_activation: [0, 1],
  tissue_stress_kpa: [0, 200],
  absorbed_dose_gy: [0, 70],
};

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function rgbToHex(r: number, g: number, b: number): string {
  const byte = (x: number) =>
    Math.round(clamp01(x) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${byte(r)}${byte(g)}${byte(b)}`;
}

/**
 * Map a live physiological or biomechanical simulation channel value to a normalized
 * RGB `[r, g, b]` triplet in `[0, 1]` and hex color for 3D organ shading.
 */
export function mapPhysiologyTelemetryToColor(
  channel: PhysiologyTelemetryChannel,
  value: number,
  rangeOverride?: readonly [number, number],
): TelemetryColorResult {
  const [minVal, maxVal] = rangeOverride ?? CHANNEL_RANGES[channel];
  const span = maxVal - minVal;
  const t = span > 0 ? clamp01((value - minVal) / span) : 0;

  // Oxygen saturation maps low -> cyan/violet hypoxic, high -> bright arterial red
  if (channel === "spo2_pct") {
    const r = clamp01(0.25 + 0.72 * t);
    const g = clamp01(0.18 + 0.25 * (1 - Math.abs(t - 0.5) * 2));
    const b = clamp01(0.75 - 0.55 * t);
    return { rgb: [r, g, b], hex: rgbToHex(r, g, b), normalized: t };
  }

  // Cool-to-warm physiological heatmap (blue -> emerald/amber -> crimson)
  let r: number;
  let g: number;
  let b: number;
  if (t < 0.5) {
    const u = t * 2;
    r = clamp01(0.12 + 0.83 * u);
    g = clamp01(0.42 + 0.42 * u);
    b = clamp01(0.88 - 0.68 * u);
  } else {
    const u = (t - 0.5) * 2;
    r = clamp01(0.95);
    g = clamp01(0.84 - 0.68 * u);
    b = clamp01(0.2 - 0.12 * u);
  }
  return { rgb: [r, g, b], hex: rgbToHex(r, g, b), normalized: t };
}
