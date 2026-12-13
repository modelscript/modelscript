// SPDX-License-Identifier: AGPL-3.0-or-later

import * as THREE from "three";

export type IfcDisciplineId = "arch" | "struct" | "hvac" | "plumbing" | "elec" | "fire";

export interface IfcDisciplineMeta {
  id: IfcDisciplineId;
  label: string;
  shortLabel: string;
  accentHex: string;
}

export const IFC_DISCIPLINES: readonly IfcDisciplineMeta[] = [
  { id: "arch", label: "Architecture & Heritage", shortLabel: "Arch", accentHex: "#d6b887" },
  { id: "struct", label: "Structural & Seismic", shortLabel: "Struct", accentHex: "#818cf8" },
  { id: "hvac", label: "HVAC & Conservation Climate", shortLabel: "HVAC", accentHex: "#38bdf8" },
  { id: "plumbing", label: "Plumbing, Cistern & Ablution", shortLabel: "Plumb", accentHex: "#2dd4bf" },
  { id: "elec", label: "Electrical, Solar & Lighting", shortLabel: "Elec", accentHex: "#fbbf24" },
  { id: "fire", label: "Fire Suppression & Sensing", shortLabel: "Fire", accentHex: "#f87171" },
] as const;

export type PhotorealMaterialKey =
  | "limestone"
  | "basalt"
  | "marbleCourtyard"
  | "leadDome"
  | "cedarWood"
  | "brassGold"
  | "carpetCrimson"
  | "solarPv"
  | "copperPipe"
  | "hvacDuct"
  | "elecTray"
  | "fireRed"
  | "water"
  | "steel"
  | "glass";

export interface PhotorealMaterialSpec {
  color: string;
  roughness: number;
  metalness: number;
  opacity: number;
  transparent: boolean;
  bumpScale: number;
  tileSizeM: number;
  emissive?: string;
  emissiveIntensity?: number;
  map: THREE.CanvasTexture | null;
  bumpMap: THREE.CanvasTexture | null;
}

/**
 * Classifies an IFC element into one of the 6 AEC/MEP building disciplines
 * for interactive layer filtering and MEP X-Ray inspection.
 */
export function resolveIfcDiscipline(ifcType: string, name?: string): IfcDisciplineId {
  const t = ifcType.toUpperCase();
  const n = (name ?? "").toUpperCase();

  // 1. Fire Protection & Conservation Sensing
  if (
    t === "IFCFIRESUPPRESSIONTERMINAL" ||
    t === "IFCALARM" ||
    t === "IFCSENSOR" ||
    t === "IFCCONTROLLER" ||
    n.includes("FIRE_") ||
    n.includes("FIREMIST") ||
    n.includes("SPRINKLER") ||
    n.includes("SMOKE")
  ) {
    return "fire";
  }

  // 2. Electrical, Solar Microgrid & Heritage Lighting
  if (
    t === "IFCLIGHTFIXTURE" ||
    t === "IFCCABLECARRIERSEGMENT" ||
    t === "IFCCABLECARRIERFITTING" ||
    t === "IFCCABLESEGMENT" ||
    t === "IFCCABLEFITTING" ||
    t === "IFCELECTRICDISTRIBUTIONBOARD" ||
    t === "IFCELECTRICFLOWSTORAGEDEVICE" ||
    t === "IFCELECTRICGENERATOR" ||
    t === "IFCELECTRICAPPLIANCE" ||
    t === "IFCTRANSFORMER" ||
    t === "IFCSOLARDEVICE" ||
    t === "IFCPROTECTIVEDEVICE" ||
    t === "IFCSWITCHINGDEVICE" ||
    t === "IFCJUNCTIONBOX" ||
    n.includes("SOLAR") ||
    n.includes("CHANDELIER") ||
    n.includes("LANTERN_LIGHT") ||
    n.includes("CABLETRAY") ||
    n.includes("BATTERY") ||
    n.includes("MICROGRID")
  ) {
    return "elec";
  }

  // 3. Plumbing, Rainwater Cistern & Ablution Hydraulics
  if (
    t === "IFCPIPESEGMENT" ||
    t === "IFCPIPEFITTING" ||
    t === "IFCPUMP" ||
    t === "IFCTANK" ||
    t === "IFCFILTER" ||
    t === "IFCVALVE" ||
    t === "IFCSANITARYTERMINAL" ||
    t === "IFCWASTETERMINAL" ||
    n.includes("CISTERN") ||
    n.includes("PLUMB") ||
    n.includes("ABLUTION_TAP") ||
    n.includes("GREYWATER") ||
    n.includes("STORMDRAIN")
  ) {
    return "plumbing";
  }

  // 4. HVAC & Manuscript Conservation Climate
  if (
    t === "IFCDUCTSEGMENT" ||
    t === "IFCDUCTFITTING" ||
    t === "IFCAIRTERMINAL" ||
    t === "IFCAIRTERMINALBOX" ||
    t === "IFCDAMPER" ||
    t === "IFCFAN" ||
    t === "IFCCHILLER" ||
    t === "IFCBOILER" ||
    t === "IFCCOIL" ||
    t === "IFCHEATEXCHANGER" ||
    t === "IFCHUMIDIFIER" ||
    t === "IFCSPACEHEATER" ||
    n.includes("DUCT") ||
    n.includes("HVAC") ||
    n.includes("DIFFUSER") ||
    n.includes("AHU") ||
    n.includes("CHILLER")
  ) {
    return "hvac";
  }

  // 5. Structural & Seismic Retrofit
  if (
    t === "IFCFOOTING" ||
    t === "IFCBEAM" ||
    t === "IFCMEMBER" ||
    t === "IFCPLATE" ||
    t === "IFCMECHANICALFASTENER" ||
    t === "IFCCOLUMN" ||
    n.includes("SEISMIC") ||
    n.includes("TIEBEAM") ||
    n.includes("TENDON") ||
    n.includes("FOOTING") ||
    n.includes("FOUNDATION")
  ) {
    return "struct";
  }

  // 6. Architecture, Stone Masonry, Domes & Interior Heritage Elements
  return "arch";
}

/**
 * Generates seamless world-metric box-projected UV coordinates from vertex
 * positions and normals so procedural stone, marble, wood, carpet, solar,
 * and ribbed lead textures wrap cleanly around walls, pointed arches, and domes.
 */
export function computeBoxProjectedUVs(geometry: THREE.BufferGeometry, tileSizeM = 2.0): void {
  const pos = geometry.getAttribute("position");
  if (!pos || pos.count === 0) return;

  let norm = geometry.getAttribute("normal");
  if (!norm || norm.count !== pos.count) {
    geometry.computeVertexNormals();
    norm = geometry.getAttribute("normal");
  }

  const uvs = new Float32Array(pos.count * 2);
  const invTile = tileSizeM > 1e-4 ? 1 / tileSizeM : 0.5;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const nx = norm ? Math.abs(norm.getX(i)) : 0;
    const ny = norm ? Math.abs(norm.getY(i)) : 0;
    const nz = norm ? Math.abs(norm.getZ(i)) : 1;

    let u = 0;
    let v = 0;
    if (nz >= nx && nz >= ny) {
      u = x * invTile;
      v = y * invTile;
    } else if (nx >= ny) {
      u = y * invTile;
      v = z * invTile;
    } else {
      u = x * invTile;
      v = z * invTile;
    }
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }

  geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
}

export function resolvePhotorealMaterialKey(ifcType: string, name?: string): PhotorealMaterialKey {
  const upperType = ifcType.toUpperCase();
  const upperName = (name ?? "").toUpperCase();

  if (
    upperName.includes("WATER") ||
    upperName.includes("BASINPOOL") ||
    upperName.includes("POOL") ||
    upperName.includes("CISTERN_RESERVE")
  ) {
    return "water";
  }
  if (upperName.includes("CARPET") || upperName.includes("RUG") || upperName.includes("SAJJADA")) {
    return "carpetCrimson";
  }
  if (upperType === "IFCSOLARDEVICE" || upperName.includes("SOLARPV") || upperName.includes("SOLAR_PANEL")) {
    return "solarPv";
  }
  if (
    upperName.includes("FINIAL") ||
    upperName.includes("CHANDELIER") ||
    upperName.includes("BRASS") ||
    upperName.includes("BRONZE") ||
    upperName.includes("HILAL") ||
    upperType === "IFCLIGHTFIXTURE" ||
    upperType === "IFCSANITARYTERMINAL"
  ) {
    return "brassGold";
  }
  if (
    upperType === "IFCFIRESUPPRESSIONTERMINAL" ||
    upperType === "IFCALARM" ||
    upperName.includes("FIREMIST") ||
    upperName.includes("FIRE_HEADER") ||
    upperName.includes("SPRINKLER")
  ) {
    return "fireRed";
  }
  if (
    upperType.startsWith("IFCPIPE") ||
    upperType === "IFCPUMP" ||
    upperType === "IFCVALVE" ||
    upperType === "IFCFILTER" ||
    upperType === "IFCTANK" ||
    upperType === "IFCWASTETERMINAL" ||
    upperName.includes("COPPER") ||
    upperName.includes("CISTERN")
  ) {
    return "copperPipe";
  }
  if (
    upperType.startsWith("IFCCABLE") ||
    upperType === "IFCELECTRICDISTRIBUTIONBOARD" ||
    upperType === "IFCELECTRICFLOWSTORAGEDEVICE" ||
    upperType === "IFCTRANSFORMER" ||
    upperType === "IFCPROTECTIVEDEVICE" ||
    upperType === "IFCJUNCTIONBOX" ||
    upperType === "IFCSENSOR" ||
    upperType === "IFCCONTROLLER"
  ) {
    return "elecTray";
  }
  if (
    upperType.startsWith("IFCDUCT") ||
    upperType === "IFCAIRTERMINAL" ||
    upperType === "IFCDAMPER" ||
    upperType === "IFCFAN" ||
    upperType === "IFCCHILLER" ||
    upperType === "IFCHEATEXCHANGER" ||
    upperType === "IFCHUMIDIFIER"
  ) {
    return "hvacDuct";
  }
  if (upperType.startsWith("IFCWINDOW") || upperName.includes("GLASS")) {
    return "glass";
  }
  if (upperName.includes("DOME") || upperName.includes("LEAD") || upperType === "IFCROOF") {
    return "leadDome";
  }
  if (
    upperType === "IFCBEAM" ||
    upperType === "IFCMEMBER" ||
    upperType === "IFCPLATE" ||
    upperName.includes("STEEL") ||
    upperName.includes("TIEBEAM") ||
    upperName.includes("TENDON") ||
    upperName.includes("ANCHOR")
  ) {
    return "steel";
  }
  if (
    upperType.startsWith("IFCDOOR") ||
    upperName.includes("CEDAR") ||
    upperName.includes("WOOD") ||
    upperName.includes("MINBAR") ||
    upperName.includes("MASHRABIYA") ||
    upperName.includes("ZAKARIYYA_SCREEN")
  ) {
    return "cedarWood";
  }
  if (upperName.includes("BASALT") || upperName.includes("ABLAQ_DARK") || upperName.includes("BAND")) {
    return "basalt";
  }
  if (
    upperName.includes("COURTYARD") ||
    upperName.includes("MARBLE") ||
    upperName.includes("SAHN") ||
    upperName.includes("PAVING")
  ) {
    return "marbleCourtyard";
  }
  return "limestone";
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeTexturePair(
  size: number,
  draw: (albedo: CanvasRenderingContext2D, bump: CanvasRenderingContext2D, size: number) => void,
  repeatScale = 1,
): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } | null {
  if (typeof document === "undefined") return null;

  const albedoCanvas = document.createElement("canvas");
  albedoCanvas.width = size;
  albedoCanvas.height = size;
  const albedoCtx = albedoCanvas.getContext("2d");

  const bumpCanvas = document.createElement("canvas");
  bumpCanvas.width = size;
  bumpCanvas.height = size;
  const bumpCtx = bumpCanvas.getContext("2d");

  if (!albedoCtx || !bumpCtx) return null;

  draw(albedoCtx, bumpCtx, size);

  const map = new THREE.CanvasTexture(albedoCanvas);
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(repeatScale, repeatScale);
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 8;
  map.needsUpdate = true;

  const bumpMap = new THREE.CanvasTexture(bumpCanvas);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(repeatScale, repeatScale);
  bumpMap.anisotropy = 8;
  bumpMap.needsUpdate = true;

  return { map, bumpMap };
}

function buildAshlarTexture(
  baseRgb: [number, number, number],
  mortarHex: string,
  rows: number,
  cols: number,
  seed: number,
  variation = 18,
  veining = false,
) {
  return makeTexturePair(512, (albedo, bump, size) => {
    const rand = mulberry32(seed);
    albedo.fillStyle = mortarHex;
    albedo.fillRect(0, 0, size, size);
    bump.fillStyle = "rgb(72, 72, 72)";
    bump.fillRect(0, 0, size, size);

    const rowH = size / rows;
    const colW = size / cols;
    const joint = Math.max(2, Math.round(size / 170));

    for (let r = 0; r < rows; r++) {
      const offset = r % 2 === 1 ? colW * 0.5 : 0;
      for (let c = -1; c <= cols; c++) {
        const x = c * colW + offset;
        const y = r * rowH;
        const delta = (rand() - 0.5) * variation * 2;
        const cr = Math.max(0, Math.min(255, Math.round(baseRgb[0] + delta)));
        const cg = Math.max(0, Math.min(255, Math.round(baseRgb[1] + delta * 0.9)));
        const cb = Math.max(0, Math.min(255, Math.round(baseRgb[2] + delta * 0.75)));

        albedo.fillStyle = `rgb(${cr},${cg},${cb})`;
        albedo.fillRect(x + joint, y + joint, colW - joint * 2, rowH - joint * 2);

        const bumpVal = Math.round(185 + (rand() - 0.5) * 35);
        bump.fillStyle = `rgb(${bumpVal},${bumpVal},${bumpVal})`;
        bump.fillRect(x + joint, y + joint, colW - joint * 2, rowH - joint * 2);

        for (let s = 0; s < 22; s++) {
          const sx = x + joint + rand() * Math.max(2, colW - joint * 2);
          const sy = y + joint + rand() * Math.max(2, rowH - joint * 2);
          const sw = 2 + rand() * 8;
          const sh = 1 + rand() * 3;
          const dark = rand() > 0.5 ? -10 : 8;
          albedo.fillStyle = `rgba(${dark > 0 ? 255 : 60},${dark > 0 ? 248 : 50},${dark > 0 ? 232 : 35},0.08)`;
          albedo.fillRect(sx, sy, sw, sh);
          bump.fillStyle = `rgba(${dark > 0 ? 230 : 120},${dark > 0 ? 230 : 120},${dark > 0 ? 230 : 120},0.14)`;
          bump.fillRect(sx, sy, sw, sh);
        }

        if (veining) {
          albedo.strokeStyle = "rgba(130, 122, 108, 0.14)";
          albedo.lineWidth = 1.2;
          albedo.beginPath();
          albedo.moveTo(x + joint, y + rand() * rowH);
          albedo.bezierCurveTo(
            x + colW * 0.35,
            y + rand() * rowH,
            x + colW * 0.7,
            y + rand() * rowH,
            x + colW - joint,
            y + rand() * rowH,
          );
          albedo.stroke();
        }
      }
    }
  });
}

function buildLeadDomeTexture() {
  return makeTexturePair(512, (albedo, bump, size) => {
    const rand = mulberry32(4049);
    albedo.fillStyle = "#6c7582";
    albedo.fillRect(0, 0, size, size);
    bump.fillStyle = "rgb(145,145,145)";
    bump.fillRect(0, 0, size, size);

    const seams = 16;
    const step = size / seams;
    for (let i = 0; i < seams; i++) {
      const x = i * step;
      const tone = 104 + Math.round((rand() - 0.5) * 14);
      albedo.fillStyle = `rgb(${tone},${tone + 8},${tone + 18})`;
      albedo.fillRect(x + 3, 0, step - 6, size);

      albedo.fillStyle = "rgba(220, 230, 242, 0.28)";
      albedo.fillRect(x, 0, 2, size);
      albedo.fillStyle = "rgba(30, 38, 48, 0.38)";
      albedo.fillRect(x + 2, 0, 2, size);

      bump.fillStyle = "rgb(245, 245, 245)";
      bump.fillRect(x, 0, 4, size);
    }

    for (let p = 0; p < 240; p++) {
      const px = rand() * size;
      const py = rand() * size;
      albedo.fillStyle = rand() > 0.5 ? "rgba(215, 224, 232, 0.06)" : "rgba(42, 49, 58, 0.08)";
      albedo.fillRect(px, py, 6 + rand() * 16, 4 + rand() * 12);
    }
  });
}

function buildCedarWoodTexture() {
  return makeTexturePair(512, (albedo, bump, size) => {
    const rand = mulberry32(7711);
    albedo.fillStyle = "#6b3e1f";
    albedo.fillRect(0, 0, size, size);
    bump.fillStyle = "rgb(155,155,155)";
    bump.fillRect(0, 0, size, size);

    for (let i = 0; i < 180; i++) {
      const x = rand() * size;
      const w = 1 + rand() * 4;
      albedo.fillStyle = rand() > 0.45 ? "rgba(44, 22, 9, 0.22)" : "rgba(148, 92, 48, 0.16)";
      albedo.fillRect(x, 0, w, size);
      bump.fillStyle = rand() > 0.5 ? "rgba(190,190,190,0.18)" : "rgba(110,110,110,0.18)";
      bump.fillRect(x, 0, w, size);
    }

    albedo.strokeStyle = "rgba(36, 18, 8, 0.55)";
    albedo.lineWidth = 5;
    bump.strokeStyle = "rgb(60, 60, 60)";
    bump.lineWidth = 6;
    const grid = 4;
    const cell = size / grid;
    for (let r = 0; r < grid; r++) {
      for (let c = 0; c < grid; c++) {
        albedo.strokeRect(c * cell + 12, r * cell + 12, cell - 24, cell - 24);
        bump.strokeRect(c * cell + 12, r * cell + 12, cell - 24, cell - 24);
      }
    }
  });
}

function buildPrayerCarpetTexture() {
  return makeTexturePair(512, (albedo, bump, size) => {
    const rand = mulberry32(5519);
    albedo.fillStyle = "#7b1824";
    albedo.fillRect(0, 0, size, size);
    bump.fillStyle = "rgb(132,132,132)";
    bump.fillRect(0, 0, size, size);

    // Prayer niche rows & gold/ivory geometric borders
    const bays = 4;
    const bayW = size / bays;
    for (let b = 0; b < bays; b++) {
      const x0 = b * bayW;
      albedo.strokeStyle = "#d8b46a";
      albedo.lineWidth = 4;
      albedo.strokeRect(x0 + 8, 10, bayW - 16, size - 20);

      albedo.strokeStyle = "#1d3b53";
      albedo.lineWidth = 3;
      albedo.strokeRect(x0 + 16, 20, bayW - 32, size - 40);

      // Pointed mihrab arch motif in each sajjada bay
      albedo.strokeStyle = "#ead29c";
      albedo.lineWidth = 3;
      albedo.beginPath();
      albedo.moveTo(x0 + 24, size - 28);
      albedo.lineTo(x0 + 24, size * 0.42);
      albedo.lineTo(x0 + bayW * 0.5, 36);
      albedo.lineTo(x0 + bayW - 24, size * 0.42);
      albedo.lineTo(x0 + bayW - 24, size - 28);
      albedo.stroke();
    }

    // Fine wool weave grain
    for (let i = 0; i < 600; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const v = rand() > 0.5 ? 165 : 105;
      bump.fillStyle = `rgba(${v},${v},${v},0.25)`;
      bump.fillRect(x, y, 3, 2);
    }
  });
}

function buildSolarPvTexture() {
  return makeTexturePair(256, (albedo, bump, size) => {
    albedo.fillStyle = "#102544";
    albedo.fillRect(0, 0, size, size);
    bump.fillStyle = "rgb(140,140,140)";
    bump.fillRect(0, 0, size, size);

    const cells = 6;
    const step = size / cells;
    albedo.strokeStyle = "rgba(190, 218, 245, 0.55)";
    albedo.lineWidth = 2;
    bump.strokeStyle = "rgb(205,205,205)";
    bump.lineWidth = 2;

    for (let i = 0; i <= cells; i++) {
      const p = i * step;
      albedo.beginPath();
      albedo.moveTo(p, 0);
      albedo.lineTo(p, size);
      albedo.moveTo(0, p);
      albedo.lineTo(size, p);
      albedo.stroke();

      bump.beginPath();
      bump.moveTo(p, 0);
      bump.lineTo(p, size);
      bump.moveTo(0, p);
      bump.lineTo(size, p);
      bump.stroke();
    }
  });
}

function buildWaterTexture() {
  return makeTexturePair(256, (albedo, bump, size) => {
    const rand = mulberry32(9912);
    albedo.fillStyle = "#1d6b82";
    albedo.fillRect(0, 0, size, size);
    bump.fillStyle = "rgb(128,128,128)";
    bump.fillRect(0, 0, size, size);

    for (let i = 0; i < 60; i++) {
      const cx = rand() * size;
      const cy = rand() * size;
      const r = 10 + rand() * 28;
      albedo.strokeStyle = "rgba(165, 232, 248, 0.12)";
      albedo.lineWidth = 2;
      albedo.beginPath();
      albedo.arc(cx, cy, r, 0, Math.PI * 2);
      albedo.stroke();

      bump.strokeStyle = "rgba(210, 210, 210, 0.25)";
      bump.lineWidth = 2;
      bump.beginPath();
      bump.arc(cx, cy, r, 0, Math.PI * 2);
      bump.stroke();
    }
  });
}

let cachedMaterialSet: Record<PhotorealMaterialKey, PhotorealMaterialSpec> | null = null;

export function getPhotorealMaterialSet(): Record<PhotorealMaterialKey, PhotorealMaterialSpec> {
  if (cachedMaterialSet) return cachedMaterialSet;

  const limestoneTex = buildAshlarTexture([223, 206, 173], "#a79573", 8, 4, 101, 14);
  const basaltTex = buildAshlarTexture([62, 68, 78], "#252a32", 6, 4, 202, 10);
  const marbleTex = buildAshlarTexture([234, 226, 210], "#9e9482", 4, 4, 303, 10, true);
  const leadTex = buildLeadDomeTexture();
  const cedarTex = buildCedarWoodTexture();
  const carpetTex = buildPrayerCarpetTexture();
  const solarTex = buildSolarPvTexture();
  const waterTex = buildWaterTexture();

  cachedMaterialSet = {
    limestone: {
      color: "#ffffff",
      roughness: 0.86,
      metalness: 0.02,
      opacity: 1,
      transparent: false,
      bumpScale: 0.04,
      tileSizeM: 3.2,
      map: limestoneTex?.map ?? null,
      bumpMap: limestoneTex?.bumpMap ?? null,
    },
    basalt: {
      color: "#ffffff",
      roughness: 0.68,
      metalness: 0.05,
      opacity: 1,
      transparent: false,
      bumpScale: 0.03,
      tileSizeM: 2.6,
      map: basaltTex?.map ?? null,
      bumpMap: basaltTex?.bumpMap ?? null,
    },
    marbleCourtyard: {
      color: "#ffffff",
      roughness: 0.34,
      metalness: 0.04,
      opacity: 1,
      transparent: false,
      bumpScale: 0.015,
      tileSizeM: 3.6,
      map: marbleTex?.map ?? null,
      bumpMap: marbleTex?.bumpMap ?? null,
    },
    leadDome: {
      color: "#ffffff",
      roughness: 0.36,
      metalness: 0.65,
      opacity: 1,
      transparent: false,
      bumpScale: 0.035,
      tileSizeM: 4.0,
      map: leadTex?.map ?? null,
      bumpMap: leadTex?.bumpMap ?? null,
    },
    cedarWood: {
      color: "#ffffff",
      roughness: 0.56,
      metalness: 0.04,
      opacity: 1,
      transparent: false,
      bumpScale: 0.028,
      tileSizeM: 1.8,
      map: cedarTex?.map ?? null,
      bumpMap: cedarTex?.bumpMap ?? null,
    },
    brassGold: {
      color: "#e6b84c",
      roughness: 0.24,
      metalness: 0.88,
      opacity: 1,
      transparent: false,
      bumpScale: 0,
      tileSizeM: 1.0,
      emissive: "#fef08a",
      emissiveIntensity: 0.16,
      map: null,
      bumpMap: null,
    },
    carpetCrimson: {
      color: "#ffffff",
      roughness: 0.92,
      metalness: 0.0,
      opacity: 1,
      transparent: false,
      bumpScale: 0.02,
      tileSizeM: 2.4,
      map: carpetTex?.map ?? null,
      bumpMap: carpetTex?.bumpMap ?? null,
    },
    solarPv: {
      color: "#ffffff",
      roughness: 0.18,
      metalness: 0.35,
      opacity: 1,
      transparent: false,
      bumpScale: 0.01,
      tileSizeM: 1.6,
      map: solarTex?.map ?? null,
      bumpMap: solarTex?.bumpMap ?? null,
    },
    copperPipe: {
      color: "#22a699",
      roughness: 0.3,
      metalness: 0.76,
      opacity: 1,
      transparent: false,
      bumpScale: 0,
      tileSizeM: 1.5,
      map: null,
      bumpMap: null,
    },
    hvacDuct: {
      color: "#60a5fa",
      roughness: 0.32,
      metalness: 0.78,
      opacity: 1,
      transparent: false,
      bumpScale: 0,
      tileSizeM: 2.0,
      map: null,
      bumpMap: null,
    },
    elecTray: {
      color: "#f59e0b",
      roughness: 0.34,
      metalness: 0.72,
      opacity: 1,
      transparent: false,
      bumpScale: 0,
      tileSizeM: 1.5,
      map: null,
      bumpMap: null,
    },
    fireRed: {
      color: "#ef4444",
      roughness: 0.32,
      metalness: 0.62,
      opacity: 1,
      transparent: false,
      bumpScale: 0,
      tileSizeM: 1.2,
      map: null,
      bumpMap: null,
    },
    water: {
      color: "#ffffff",
      roughness: 0.08,
      metalness: 0.15,
      opacity: 0.78,
      transparent: true,
      bumpScale: 0.02,
      tileSizeM: 2.2,
      map: waterTex?.map ?? null,
      bumpMap: waterTex?.bumpMap ?? null,
    },
    steel: {
      color: "#818cf8",
      roughness: 0.28,
      metalness: 0.86,
      opacity: 1,
      transparent: false,
      bumpScale: 0,
      tileSizeM: 2.0,
      map: null,
      bumpMap: null,
    },
    glass: {
      color: "#7dd3fc",
      roughness: 0.1,
      metalness: 0.1,
      opacity: 0.42,
      transparent: true,
      bumpScale: 0,
      tileSizeM: 2.0,
      map: null,
      bumpMap: null,
    },
  };

  return cachedMaterialSet;
}
