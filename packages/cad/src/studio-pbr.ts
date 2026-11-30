// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Framework-agnostic studio PBR texture synthesis, aerospace photography
 * cyclorama HDR lighting model, alloy presets, and shared GLSL shaders for
 * ModelScript 3D CAD viewports (Docs Hero, ModelScript Editor, and ModelScript).
 */

export type AlloyPresetKey =
  | "al-li-nacelle"
  | "titanium-spinner"
  | "core-cowl"
  | "rotor-drum"
  | "combustor-liner"
  | "titanium-fan"
  | "compressor-blade"
  | "nickel-superalloy"
  | "default-machined"
  | "molded-abs-plastic"
  | "matte-polymer"
  | "elastomer-rubber"
  | "gloss-paint"
  | "clear-polycarbonate"
  | "anodized-aluminum"
  | "cast-aluminum"
  | "stainless-steel"
  | "ceramic-white-shell"
  | "dark-anodized-joint"
  | "safety-orange-accent"
  | "optical-lens-glass";

export interface AlloyMaterialSpec {
  readonly colorDark: number;
  readonly colorLight: number;
  readonly metalness: number;
  readonly roughness: number;
  readonly anisotropy: number;
  readonly anisotropyRotation: number;
  readonly normalScale: readonly [number, number];
  readonly clearcoat?: number | undefined;
  readonly clearcoatRoughness?: number | undefined;
  readonly useBrushedMaps?: boolean | undefined;
  readonly useDetailMaps?: boolean | undefined;
  readonly opacity?: number | undefined;
  readonly iridescence?: number | undefined;
  readonly iridescenceIOR?: number | undefined;
  readonly iridescenceThicknessRange?: readonly [number, number] | undefined;
  readonly emissiveDark?: number | undefined;
  readonly emissiveLight?: number | undefined;
  readonly emissiveIntensity?: number | undefined;
}

export interface StudioPbrTextureBuffers {
  readonly size: number;
  readonly normalRgba: Uint8Array;
  readonly roughnessRgba: Uint8Array;
  readonly aoWidth: number;
  readonly aoRgba: Uint8Array;
  readonly iridescenceSize: number;
  readonly iridescenceRgba: Uint8Array;
}

export interface MechanicalDetailTextureBuffers {
  readonly size: number;
  readonly normalRgba: Uint8Array;
  readonly roughnessRgba: Uint8Array;
  readonly aoRgba: Uint8Array;
}

export interface StudioSoftboxLobeSpec {
  readonly pos: readonly [number, number, number];
  readonly su: number;
  readonly sv: number;
  readonly color: number;
  readonly intensity: number;
  readonly power: number;
}

export const ALLOY_MATERIAL_PRESETS: Record<AlloyPresetKey, AlloyMaterialSpec> = {
  "al-li-nacelle": {
    colorDark: 0x828890,
    colorLight: 0x8a9098,
    metalness: 0.93,
    roughness: 0.19,
    anisotropy: 0.22,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.025, 0.01],
  },
  "titanium-spinner": {
    colorDark: 0x646a74,
    colorLight: 0x6e747e,
    metalness: 0.94,
    roughness: 0.17,
    anisotropy: 0.32,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.035, 0.012],
  },
  "core-cowl": {
    colorDark: 0x8a8e94,
    colorLight: 0x90949c,
    metalness: 0.95,
    roughness: 0.18,
    anisotropy: 0.28,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.025, 0.01],
    iridescence: 0.18,
    iridescenceIOR: 1.6,
    iridescenceThicknessRange: [220, 320],
  },
  "rotor-drum": {
    colorDark: 0x989ca4,
    colorLight: 0x9ea2aa,
    metalness: 0.93,
    roughness: 0.21,
    anisotropy: 0.25,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.028, 0.01],
  },
  "combustor-liner": {
    colorDark: 0xc48e62,
    colorLight: 0xca9468,
    metalness: 0.92,
    roughness: 0.24,
    anisotropy: 0.2,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.03, 0.012],
    iridescence: 0.26,
    iridescenceIOR: 1.5,
    iridescenceThicknessRange: [260, 420],
    emissiveDark: 0x6b2806,
    emissiveLight: 0x6b2806,
    emissiveIntensity: 0.42,
  },
  "titanium-fan": {
    colorDark: 0x929aa4,
    colorLight: 0x9aa2ac,
    metalness: 0.95,
    roughness: 0.15,
    anisotropy: 0.34,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.02, 0.008],
  },
  "compressor-blade": {
    colorDark: 0xa2a8b0,
    colorLight: 0xa8aeb6,
    metalness: 0.95,
    roughness: 0.15,
    anisotropy: 0.3,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.02, 0.008],
  },
  "nickel-superalloy": {
    colorDark: 0xb2967e,
    colorLight: 0xb89e86,
    metalness: 0.93,
    roughness: 0.2,
    anisotropy: 0.24,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.025, 0.01],
    iridescence: 0.25,
    iridescenceIOR: 1.55,
    iridescenceThicknessRange: [230, 360],
  },
  "default-machined": {
    colorDark: 0x8f9aa8,
    colorLight: 0x8a95a3,
    metalness: 0.88,
    roughness: 0.22,
    anisotropy: 0.24,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.022, 0.009],
  },
  "molded-abs-plastic": {
    colorDark: 0x2b6cb0,
    colorLight: 0x2b6cb0,
    metalness: 0.0,
    roughness: 0.36,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    clearcoat: 0.14,
    clearcoatRoughness: 0.28,
    useBrushedMaps: false,
  },
  "matte-polymer": {
    colorDark: 0x2d3748,
    colorLight: 0x2d3748,
    metalness: 0.0,
    roughness: 0.72,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    clearcoat: 0.0,
    clearcoatRoughness: 0.0,
    useBrushedMaps: false,
  },
  "elastomer-rubber": {
    colorDark: 0x1a1d21,
    colorLight: 0x22262b,
    metalness: 0.0,
    roughness: 0.88,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    clearcoat: 0.0,
    clearcoatRoughness: 0.0,
    useBrushedMaps: false,
  },
  "gloss-paint": {
    colorDark: 0xdc2626,
    colorLight: 0xdc2626,
    metalness: 0.08,
    roughness: 0.16,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    clearcoat: 0.85,
    clearcoatRoughness: 0.08,
    useBrushedMaps: false,
  },
  "clear-polycarbonate": {
    colorDark: 0xdbeafe,
    colorLight: 0xeff6ff,
    metalness: 0.0,
    roughness: 0.08,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    clearcoat: 0.9,
    clearcoatRoughness: 0.05,
    useBrushedMaps: false,
    opacity: 0.34,
  },
  "anodized-aluminum": {
    colorDark: 0x64748b,
    colorLight: 0x64748b,
    metalness: 0.86,
    roughness: 0.26,
    anisotropy: 0.18,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.015, 0.006],
    useBrushedMaps: true,
  },
  "cast-aluminum": {
    colorDark: 0x94a3b8,
    colorLight: 0x94a3b8,
    metalness: 0.82,
    roughness: 0.44,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    useBrushedMaps: false,
  },
  "stainless-steel": {
    colorDark: 0xb8c0cc,
    colorLight: 0xc2cad6,
    metalness: 0.94,
    roughness: 0.18,
    anisotropy: 0.26,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.02, 0.008],
    useBrushedMaps: true,
  },
  "ceramic-white-shell": {
    colorDark: 0xeaf0f6,
    colorLight: 0xf4f7fb,
    metalness: 0.06,
    roughness: 0.22,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0.045, 0.045],
    clearcoat: 0.68,
    clearcoatRoughness: 0.14,
    useBrushedMaps: false,
    useDetailMaps: true,
  },
  "dark-anodized-joint": {
    colorDark: 0x202630,
    colorLight: 0x2b3340,
    metalness: 0.84,
    roughness: 0.3,
    anisotropy: 0.2,
    anisotropyRotation: Math.PI / 2,
    normalScale: [0.024, 0.012],
    useBrushedMaps: true,
  },
  "safety-orange-accent": {
    colorDark: 0xea580c,
    colorLight: 0xf97316,
    metalness: 0.12,
    roughness: 0.2,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    clearcoat: 0.78,
    clearcoatRoughness: 0.1,
    useBrushedMaps: false,
    emissiveDark: 0x3b1202,
    emissiveLight: 0x220a01,
    emissiveIntensity: 0.12,
  },
  "optical-lens-glass": {
    colorDark: 0x0b1220,
    colorLight: 0x111c30,
    metalness: 0.15,
    roughness: 0.06,
    anisotropy: 0.0,
    anisotropyRotation: 0,
    normalScale: [0, 0],
    clearcoat: 0.96,
    clearcoatRoughness: 0.04,
    iridescence: 0.42,
    iridescenceIOR: 1.48,
    iridescenceThicknessRange: [280, 480],
    useBrushedMaps: false,
  },
};

function classifyExplicitMaterialHint(materialHint?: unknown): AlloyPresetKey | null {
  const raw =
    typeof materialHint === "string"
      ? materialHint
      : materialHint && typeof materialHint === "object" && "materialPath" in materialHint
        ? String((materialHint as { materialPath?: unknown }).materialPath ?? "")
        : "";
  const hint = raw.toLowerCase().trim();
  if (!hint) return null;
  if (/(ceramic|white-shell|porcelain|composite-shell)/.test(hint)) return "ceramic-white-shell";
  if (/(dark-anodized|black-anodized|gunmetal|graphite-alloy)/.test(hint)) return "dark-anodized-joint";
  if (/(safety-orange|signal-orange|high-vis|beacon)/.test(hint)) return "safety-orange-accent";
  if (/(optical-lens|camera-lens|sapphire-optic|optic)/.test(hint)) return "optical-lens-glass";
  if (/(rubber|elastomer|silicone|tpu|epdm|neoprene|viton)/.test(hint)) return "elastomer-rubber";
  if (/(polycarbonate|acrylic|pmma|glass|transparent|clear|lexan)/.test(hint)) return "clear-polycarbonate";
  if (/(matte|nylon|pa12|polyamide|carbon|composite|peek|delrin|pom)/.test(hint)) return "matte-polymer";
  if (/(paint|enamel|lacquer|gloss|coat)/.test(hint)) return "gloss-paint";
  if (/(plastic|abs|petg|pla|polypropylene|pp|hdpe|pvc|polymer)/.test(hint)) return "molded-abs-plastic";
  if (/(anodiz)/.test(hint)) return "anodized-aluminum";
  if (/(cast)/.test(hint)) return "cast-aluminum";
  if (/(steel|inox|304|316|chrome)/.test(hint)) return "stainless-steel";
  if (/(titanium|ti-6al|ti64)/.test(hint)) return "titanium-fan";
  if (/(inconel|superalloy|nickel)/.test(hint)) return "nickel-superalloy";
  if (/(alum|al6061|6061|7075)/.test(hint)) return "default-machined";
  return null;
}

/**
 * Classifies a CAD part name, optional RGBA hint, and optional explicit material
 * identifier into a calibrated PBR preset (metals, plastics, rubbers, paints, glass).
 */
export function classifyAlloyPreset(
  partName?: string | null,
  colorRgba?: readonly number[],
  materialHint?: string | null,
): AlloyPresetKey {
  const explicit = classifyExplicitMaterialHint(materialHint);
  if (explicit) return explicit;

  if (colorRgba && colorRgba.length >= 4 && (colorRgba[3] ?? 1.0) < 0.99) {
    return "clear-polycarbonate";
  }

  const name = (partName ?? "").toLowerCase();
  if (/(combust|liner|burner|flame|hot)/.test(name)) return "combustor-liner";
  if (/(turbine|hpt|lpt|nozzle|inconel|superalloy)/.test(name)) return "nickel-superalloy";
  if (/(spinner|cone|hub|nose)/.test(name)) return "titanium-spinner";
  if (/(fan|rotor_1|n1)/.test(name)) return "titanium-fan";
  if (/(compress|hpc|lpc|stator|blade|impeller)/.test(name)) return "compressor-blade";
  if (/(cowl|bypass|duct)/.test(name)) return "core-cowl";
  if (/(drum|shaft|spool|bearing|axis)/.test(name)) return "rotor-drum";
  if (/(nacelle|casing|shroud|housing|flange)/.test(name)) return "al-li-nacelle";
  if (/(mantle|carapace|fairing|shell_white)/.test(name)) return "ceramic-white-shell";
  if (/(optic|camera|eye_lens|pupil)/.test(name)) return "optical-lens-glass";
  if (/(beacon|accent_ring|safety_trim|orange)/.test(name)) return "safety-orange-accent";
  if (/(joint|knuckle|gimbal|hinge|collar)/.test(name)) return "dark-anodized-joint";

  if (/(rubber|gasket|seal|grip|o-ring|oring|boot|sucker|wheel_tire)/.test(name)) return "elastomer-rubber";
  if (/(glass|acrylic|polycarb|window|lens|visor)/.test(name)) return "clear-polycarbonate";
  if (/(plastic|abs|nylon|polymer|handle|trigger|cover|cap)/.test(name)) return "molded-abs-plastic";

  if (colorRgba && colorRgba.length >= 3) {
    const r = colorRgba[0] ?? 0.5;
    const g = colorRgba[1] ?? 0.5;
    const b = colorRgba[2] ?? 0.5;
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    if (maxC - minC > 0.14) return "molded-abs-plastic";
  }
  return "default-machined";
}

function hash2(x: number, y: number): number {
  const h = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
  return h - Math.floor(h);
}

/**
 * Synthesizes high-frequency lathe-turned / brushed alloy normal, roughness,
 * 1D specular-AO, and thin-film oxide iridescence pixel buffers in memory.
 */
export function synthesizeBrushedAlloyTextures(size = 256): StudioPbrTextureBuffers {
  const normalRgba = new Uint8Array(size * size * 4);
  const roughnessRgba = new Uint8Array(size * size * 4);
  const height = new Float32Array(size * size);

  for (let y = 0; y < size; y++) {
    const rowGrain = (hash2(y, 11.7) - 0.5) * 0.5 + (hash2(y >> 1, 37.1) - 0.5) * 0.35;
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2;
      const micro = rowGrain * (0.85 + 0.15 * Math.sin(u * 4 + y * 0.31)) + (hash2(x, y) - 0.5) * 0.22;
      height[y * size + x] = micro;
      const rVal = Math.round(Math.min(255, Math.max(0, 210 + micro * 36)));
      const idx = (y * size + x) * 4;
      roughnessRgba[idx] = rVal;
      roughnessRgba[idx + 1] = rVal;
      roughnessRgba[idx + 2] = rVal;
      roughnessRgba[idx + 3] = 255;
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
      normalRgba[idx] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      normalRgba[idx + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      normalRgba[idx + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      normalRgba[idx + 3] = 255;
    }
  }

  const aoWidth = 64;
  const aoRgba = new Uint8Array(aoWidth * 4);
  for (let i = 0; i < aoWidth; i++) {
    const v = Math.round((i / (aoWidth - 1)) * 255);
    aoRgba[i * 4] = v;
    aoRgba[i * 4 + 1] = v;
    aoRgba[i * 4 + 2] = v;
    aoRgba[i * 4 + 3] = 255;
  }

  const iridescenceSize = 128;
  const iridescenceRgba = new Uint8Array(iridescenceSize * iridescenceSize * 4);
  for (let y = 0; y < iridescenceSize; y++) {
    const v = (y / iridescenceSize) * Math.PI * 2;
    for (let x = 0; x < iridescenceSize; x++) {
      const u = (x / iridescenceSize) * Math.PI * 2;
      const wave =
        0.5 + 0.28 * Math.sin(u * 2 + v * 3) + 0.14 * Math.cos(u * 5 - v * 2) + 0.08 * Math.sin(u * 9 + v * 7);
      const gVal = Math.round(Math.min(255, Math.max(0, wave * 255)));
      const idx = (y * iridescenceSize + x) * 4;
      iridescenceRgba[idx] = gVal;
      iridescenceRgba[idx + 1] = gVal;
      iridescenceRgba[idx + 2] = gVal;
      iridescenceRgba[idx + 3] = 255;
    }
  }

  return {
    size,
    normalRgba,
    roughnessRgba,
    aoWidth,
    aoRgba,
    iridescenceSize,
    iridescenceRgba,
  };
}

/**
 * Synthesizes tileable mechanical housing detail textures (recessed panel seam lines,
 * micro-rivets along panel perimeters, and subtle surface grain) for robotic shells and fairings.
 */
export function synthesizeMechanicalDetailTextures(size = 256): MechanicalDetailTextureBuffers {
  const safeSize = Math.max(32, Math.min(1024, Math.floor(size)));
  const normalRgba = new Uint8Array(safeSize * safeSize * 4);
  const roughnessRgba = new Uint8Array(safeSize * safeSize * 4);
  const aoRgba = new Uint8Array(safeSize * safeSize * 4);
  const height = new Float32Array(safeSize * safeSize);

  const panelsPerTile = 2;
  const panelSize = safeSize / panelsPerTile;
  const seamHalfWidth = Math.max(1.0, safeSize / 160);
  const rivetInset = panelSize * 0.085;
  const rivetRadius = Math.max(1.2, safeSize / 110);
  const rivetsPerEdge = 4;

  for (let y = 0; y < safeSize; y++) {
    const py = y % panelSize;
    const distSeamY = Math.min(py, panelSize - py);
    for (let x = 0; x < safeSize; x++) {
      const px = x % panelSize;
      const distSeamX = Math.min(px, panelSize - px);
      const minSeam = Math.min(distSeamX, distSeamY);

      let h = (hash2(x * 0.7, y * 0.7) - 0.5) * 0.04;
      let ao = 1.0;
      let rough = 0.78;

      // Panel seam groove with crisp beveled lip
      if (minSeam < seamHalfWidth * 1.9) {
        const t = minSeam / (seamHalfWidth * 1.9);
        const groove = Math.cos(t * Math.PI * 0.5);
        h -= groove * 0.85;
        ao -= groove * 0.52;
        rough = Math.min(1.0, rough + groove * 0.22);
      }

      // Recessed socket-head rivets along panel border
      for (let i = 0; i < rivetsPerEdge; i++) {
        const frac = (i + 0.5) / rivetsPerEdge;
        const edgeCoord = rivetInset + frac * (panelSize - 2 * rivetInset);
        const candidates: readonly [number, number][] = [
          [edgeCoord, rivetInset],
          [edgeCoord, panelSize - rivetInset],
          [rivetInset, edgeCoord],
          [panelSize - rivetInset, edgeCoord],
        ];
        for (const [rx, ry] of candidates) {
          const d = Math.hypot(px - rx, py - ry);
          if (d < rivetRadius * 1.45) {
            if (d < rivetRadius * 0.55) {
              // Fastener center head
              h += 0.35 * (1 - d / (rivetRadius * 0.55));
              rough = Math.max(0.25, rough - 0.28);
            } else {
              // Countersunk moat around fastener
              const ringT = 1 - Math.abs(d - rivetRadius) / (rivetRadius * 0.45);
              if (ringT > 0) {
                h -= ringT * 0.6;
                ao -= ringT * 0.42;
                rough = Math.min(1.0, rough + ringT * 0.18);
              }
            }
          }
        }
      }

      const idx = y * safeSize + x;
      height[idx] = h;
      const rByte = Math.round(Math.min(255, Math.max(0, rough * 255)));
      const aoByte = Math.round(Math.min(255, Math.max(0, ao * 255)));
      const off = idx * 4;
      roughnessRgba[off] = rByte;
      roughnessRgba[off + 1] = rByte;
      roughnessRgba[off + 2] = rByte;
      roughnessRgba[off + 3] = 255;

      aoRgba[off] = aoByte;
      aoRgba[off + 1] = aoByte;
      aoRgba[off + 2] = aoByte;
      aoRgba[off + 3] = 255;
    }
  }

  for (let y = 0; y < safeSize; y++) {
    const yPrev = (y - 1 + safeSize) % safeSize;
    const yNext = (y + 1) % safeSize;
    for (let x = 0; x < safeSize; x++) {
      const xPrev = (x - 1 + safeSize) % safeSize;
      const xNext = (x + 1) % safeSize;
      const dx = (height[y * safeSize + xNext]! - height[y * safeSize + xPrev]!) * 1.4;
      const dy = (height[yNext * safeSize + x]! - height[yPrev * safeSize + x]!) * 1.4;
      const invLen = 1 / Math.hypot(dx, dy, 1);
      const off = (y * safeSize + x) * 4;
      normalRgba[off] = Math.round((-dx * invLen * 0.5 + 0.5) * 255);
      normalRgba[off + 1] = Math.round((-dy * invLen * 0.5 + 0.5) * 255);
      normalRgba[off + 2] = Math.round((invLen * 0.5 + 0.5) * 255);
      normalRgba[off + 3] = 255;
    }
  }

  return {
    size: safeSize,
    normalRgba,
    roughnessRgba,
    aoRgba,
  };
}

export const STUDIO_SOFTBOX_LOBES: readonly StudioSoftboxLobeSpec[] = [
  { pos: [-0.1, 0.72, 0.68], su: 0.85, sv: 0.24, color: 0xfffcf7, intensity: 4.2, power: 1.1 },
  { pos: [-0.2, 0.12, 0.96], su: 0.85, sv: 0.32, color: 0xdbeafe, intensity: 1.35, power: 1.0 },
  { pos: [-0.86, 0.2, 0.46], su: 0.38, sv: 0.38, color: 0xffffff, intensity: 4.0, power: 1.1 },
  { pos: [-0.72, -0.38, 0.56], su: 0.38, sv: 0.32, color: 0xcbd5e1, intensity: 1.9, power: 1.0 },
  { pos: [0.15, 0.7, -0.7], su: 0.82, sv: 0.18, color: 0xbae6fd, intensity: 3.6, power: 1.2 },
  { pos: [0.05, -0.82, 0.56], su: 0.8, sv: 0.24, color: 0xe2e8f0, intensity: 1.75, power: 1.1 },
  { pos: [0.74, 0.22, 0.62], su: 0.42, sv: 0.34, color: 0xf1f5f9, intensity: 2.2, power: 1.0 },
];

interface PreparedLobe {
  dir: [number, number, number];
  u: [number, number, number];
  v: [number, number, number];
  su: number;
  sv: number;
  power: number;
  r: number;
  g: number;
  b: number;
}

function normalize3(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function cross3(a: readonly [number, number, number], b: readonly [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot3(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function srgbChannelToLinear(c8: number): number {
  const c = c8 / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

let cachedPreparedLobes: PreparedLobe[] | null = null;

function getPreparedLobes(): PreparedLobe[] {
  if (cachedPreparedLobes) return cachedPreparedLobes;
  cachedPreparedLobes = STUDIO_SOFTBOX_LOBES.map((spec) => {
    const dir = normalize3(spec.pos[0], spec.pos[1], spec.pos[2]);
    let vx = 0;
    let vy = dir[2];
    let vz = -dir[1];
    if (vx * vx + vy * vy + vz * vz < 1e-4) {
      const ref: [number, number, number] = Math.abs(dir[1]) > 0.9 ? [0, 0, 1] : [0, 1, 0];
      [vx, vy, vz] = cross3(ref, dir);
    }
    const v = normalize3(vx, vy, vz);
    const uRaw = cross3(dir, v);
    const u = normalize3(uRaw[0], uRaw[1], uRaw[2]);
    const r = srgbChannelToLinear((spec.color >> 16) & 0xff) * spec.intensity;
    const g = srgbChannelToLinear((spec.color >> 8) & 0xff) * spec.intensity;
    const b = srgbChannelToLinear(spec.color & 0xff) * spec.intensity;
    return { dir, u, v, su: spec.su, sv: spec.sv, power: spec.power, r, g, b };
  });
  return cachedPreparedLobes;
}

/**
 * Evaluates the studio cyclorama HDR radiance (linear RGB) along unit direction `(dx, dy, dz)`.
 */
export function evaluateStudioDomeColor(dx: number, dy: number, dz: number): [number, number, number] {
  const dir = normalize3(dx, dy, dz);
  const y = dir[1];
  const sky = Math.pow(Math.max(0, y), 1.5);
  const ground = Math.pow(Math.max(0, -y), 1.5);

  let r = 0.06 + 0.12 * sky + 0.07 * ground;
  let g = 0.068 + 0.13 * sky + 0.075 * ground;
  let b = 0.082 + 0.15 * sky + 0.085 * ground;

  for (const l of getPreparedLobes()) {
    const dot = dot3(dir, l.dir);
    if (dot <= 0) continue;
    const du = Math.abs(dot3(dir, l.u) / l.su);
    const dv = Math.abs(dot3(dir, l.v) / l.sv);
    const d2 = du * du + dv * dv;
    const w = Math.exp(-0.5 * Math.pow(d2, l.power)) * dot * dot;
    r += l.r * w;
    g += l.g * w;
    b += l.b * w;
  }

  return [r, g, b];
}

/** Vertex shader for generic stencil-capped cross-section quads in local plane space. */
export const SECTION_CAP_VERTEX_SHADER = /* glsl */ `
varying vec3 vWorldPos;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorldPos = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

/** Cross-hatched blueprint section cap fragment shader used on arbitrary stencil-clipped CAD meshes. */
export const SECTION_CAP_FRAGMENT_SHADER = /* glsl */ `
precision highp float;
uniform vec3 uColor;
uniform float uOpacity;
uniform float uPitch;
varying vec3 vWorldPos;
void main() {
  float h = (vWorldPos.x + vWorldPos.y + vWorldPos.z) * 0.57735027;
  float period = max(uPitch, 0.01);
  float d = abs(fract(h / period) - 0.5) * period;
#if defined(GL_OES_standard_derivatives) || __VERSION__ >= 300
  float fwH = fwidth(h);
#else
  float fwH = period * 0.08;
#endif
  float hatch = 1.0 - smoothstep(0.0, fwH * 1.35, d - period * 0.08);
  float a = 0.16 + 0.54 * hatch;
  gl_FragColor = vec4(uColor, uOpacity * clamp(a, 0.0, 1.0));
}`;

/** Studio floor grid shaders matching the landing-page hero CAD aesthetic. */
export const STUDIO_GRID_VERTEX_SHADER = /* glsl */ `
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

export const STUDIO_GRID_FRAGMENT_SHADER = /* glsl */ `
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

/**
 * Extracts planar cross-section contour line segments `[x0, y0, z0, x1, y1, z1, ...]`
 * where a triangle mesh intersects the plane `normal · p + constant = 0`.
 */
export function sliceSectionContoursAtPlane(
  positions: ArrayLike<number>,
  indices: ArrayLike<number> | null | undefined,
  normal: readonly [number, number, number],
  constant: number,
  outSegments: number[] = [],
): number[] {
  const [nx, ny, nz] = normal;
  const distAt = (vertIdx: number): number => {
    const b = vertIdx * 3;
    return nx * (positions[b] ?? 0) + ny * (positions[b + 1] ?? 0) + nz * (positions[b + 2] ?? 0) + constant;
  };

  const triCount = indices ? Math.floor(indices.length / 3) : Math.floor(positions.length / 9);
  for (let t = 0; t < triCount; t++) {
    const v0 = indices ? indices[t * 3]! : t * 3;
    const v1 = indices ? indices[t * 3 + 1]! : t * 3 + 1;
    const v2 = indices ? indices[t * 3 + 2]! : t * 3 + 2;

    const d0 = distAt(v0);
    const d1 = distAt(v1);
    const d2 = distAt(v2);
    if ((d0 > 0 && d1 > 0 && d2 > 0) || (d0 <= 0 && d1 <= 0 && d2 <= 0)) continue;

    let hits = 0;
    let xA = 0,
      yA = 0,
      zA = 0,
      xB = 0,
      yB = 0,
      zB = 0;

    const testEdge = (va: number, da: number, vb: number, db: number) => {
      if ((da > 0 && db <= 0) || (da <= 0 && db > 0)) {
        const denom = da - db;
        if (Math.abs(denom) < 1e-12) return;
        const frac = da / denom;
        const ia = va * 3;
        const ib = vb * 3;
        const px = (positions[ia] ?? 0) + frac * ((positions[ib] ?? 0) - (positions[ia] ?? 0));
        const py = (positions[ia + 1] ?? 0) + frac * ((positions[ib + 1] ?? 0) - (positions[ia + 1] ?? 0));
        const pz = (positions[ia + 2] ?? 0) + frac * ((positions[ib + 2] ?? 0) - (positions[ia + 2] ?? 0));
        if (hits === 0) {
          xA = px;
          yA = py;
          zA = pz;
          hits = 1;
        } else if (hits === 1) {
          xB = px;
          yB = py;
          zB = pz;
          hits = 2;
        }
      }
    };

    testEdge(v0, d0, v1, d1);
    testEdge(v1, d1, v2, d2);
    testEdge(v2, d2, v0, d0);
    if (hits === 2 && (xA !== xB || yA !== yB || zA !== zB)) {
      outSegments.push(xA, yA, zA, xB, yB, zB);
    }
  }
  return outSegments;
}
