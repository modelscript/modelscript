// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — API-Key-Free & Self-Hosted 2D/3D Geo-Map & Terrain Tile Config.
 *
 * Defaults to `"public-no-key"` (Esri World Imagery / CartoDB Positron & Dark Matter /
 * AWS Terrarium 3D elevation tiles) and supports `"self-hosted"` (air-gapped `.mbtiles`
 * / local DEM endpoint) and `"offline-vector"` fallback.
 */

export type GeoMapMode = "public-no-key" | "self-hosted" | "offline-vector";
export type GeoMapStyle = "satellite" | "street-dark" | "street-light";

export interface GeoMapConfig {
  mode: GeoMapMode;
  style: GeoMapStyle;
  /** Self-hosted XYZ raster tile URL template (e.g. `"/api/tiles/{style}/{z}/{x}/{y}.png"`). */
  selfHostedTileUrl?: string | undefined;
  /** Self-hosted XYZ Terrarium/DEM elevation tile URL template (e.g. `"/api/tiles/dem/{z}/{x}/{y}.png"`). */
  selfHostedTerrainUrl?: string | undefined;
}

export const DEFAULT_GEO_MAP_CONFIG: GeoMapConfig = {
  mode: "public-no-key",
  style: "satellite",
  selfHostedTileUrl: "/api/tiles/{style}/{z}/{x}/{y}.png",
  selfHostedTerrainUrl: "/api/tiles/dem/{z}/{x}/{y}.png",
};

export function resolveGeoTileUrl(config: GeoMapConfig, z: number, x: number, y: number): string | null {
  if (config.mode === "offline-vector") return null;
  if (config.mode === "self-hosted") {
    const tpl = config.selfHostedTileUrl ?? DEFAULT_GEO_MAP_CONFIG.selfHostedTileUrl!;
    return tpl
      .replace("{style}", config.style)
      .replace("{z}", String(z))
      .replace("{x}", String(x))
      .replace("{y}", String(y));
  }
  if (config.style === "satellite") {
    return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
  }
  if (config.style === "street-dark") {
    return `https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/${z}/${y}/${x}`;
  }
  return `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}`;
}

export function resolveGeoTerrainUrl(config: GeoMapConfig, z: number, x: number, y: number): string | null {
  if (config.mode === "offline-vector") return null;
  if (config.mode === "self-hosted") {
    const tpl = config.selfHostedTerrainUrl ?? DEFAULT_GEO_MAP_CONFIG.selfHostedTerrainUrl!;
    return tpl.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
  }
  return `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
}

export interface GeoTilePlacement {
  url: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GeoBounds4326 {
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
}

function lonToTileX(lon: number, z: number): number {
  return ((lon + 180) / 360) * Math.pow(2, z);
}

function latToTileY(lat: number, z: number): number {
  const rad = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, z);
}

/**
 * Computes XYZ slippy-tile `<image>` placements covering `bounds` in a `[0..width] x [0..height]` SVG viewport.
 */
export function computeGeoTileGrid(
  bounds: GeoBounds4326,
  width: number,
  height: number,
  config: GeoMapConfig,
  pad = 60,
): GeoTilePlacement[] {
  if (config.mode === "offline-vector") return [];
  const dLon = Math.max(1e-4, bounds.maxLon - bounds.minLon);
  const z = Math.max(10, Math.min(17, Math.round(Math.log2((360 / dLon) * ((width - 2 * pad) / 256)))));

  const txMin = lonToTileX(bounds.minLon, z);
  const txMax = lonToTileX(bounds.maxLon, z);
  const tyMin = latToTileY(bounds.maxLat, z);
  const tyMax = latToTileY(bounds.minLat, z);

  const x0 = Math.floor(txMin);
  const x1 = Math.floor(txMax);
  const y0 = Math.floor(tyMin);
  const y1 = Math.floor(tyMax);

  const spanTx = Math.max(1e-6, txMax - txMin);
  const spanTy = Math.max(1e-6, tyMax - tyMin);
  const drawW = width - 2 * pad;
  const drawH = height - 2 * pad;

  const tiles: GeoTilePlacement[] = [];
  for (let tx = x0; tx <= x1; tx++) {
    for (let ty = y0; ty <= y1; ty++) {
      const url = resolveGeoTileUrl(config, z, tx, ty);
      if (!url) continue;
      const sx = pad + ((tx - txMin) / spanTx) * drawW;
      const sy = pad + ((ty - tyMin) / spanTy) * drawH;
      const sw = drawW / spanTx;
      const sh = drawH / spanTy;
      tiles.push({ url, x: sx, y: sy, width: sw, height: sh });
    }
  }
  return tiles;
}

/**
 * Infers `GeoBounds4326` from `[COORDINATES]`, supporting both geographic (`EPSG:4326`)
 * and UTM projected coordinates (defaulting to UTM Zone 37N / `EPSG:32637`).
 */
export function projectCoordTo4326(x: number, y: number, utmZone = 37): { lon: number; lat: number } {
  if (Math.abs(x) <= 180 && Math.abs(y) <= 90) {
    return { lon: x, lat: y };
  }
  const a = 6378137.0;
  const e2 = 0.00669437999014;
  const k0 = 0.9996;
  const easting = x - 500000.0;
  const northing = y;
  const m = northing / k0;
  const mu = m / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64));
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const phi1 =
    mu + ((3 * e1) / 2 - (27 * e1 * e1 * e1) / 32) * Math.sin(2 * mu) + ((21 * e1 * e1) / 16) * Math.sin(4 * mu);
  const sinP = Math.sin(phi1);
  const cosP = Math.cos(phi1);
  const tanP = Math.tan(phi1);
  const n1 = a / Math.sqrt(1 - e2 * sinP * sinP);
  const r1 = (a * (1 - e2)) / Math.pow(1 - e2 * sinP * sinP, 1.5);
  const d = easting / (n1 * k0);
  const latRad = phi1 - ((n1 * tanP) / r1) * ((d * d) / 2 - ((5 + 3 * tanP * tanP) * d ** 4) / 24);
  const lon0 = ((utmZone - 1) * 6 - 180 + 3) * (Math.PI / 180);
  const lonRad = lon0 + (d - ((1 + 2 * tanP * tanP) * d ** 3) / 6) / cosP;
  return { lon: (lonRad * 180) / Math.PI, lat: (latRad * 180) / Math.PI };
}

export function projectCoordToWebMercator(x: number, y: number, utmZone = 37): { mx: number; my: number } {
  const { lon, lat } = projectCoordTo4326(x, y, utmZone);
  const mx = (lon + 180) / 360;
  const rad = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
  const my = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
  return { mx, my };
}

export function inferBounds4326FromCoordinates(
  coords: ReadonlyArray<{ x: number; y: number }>,
  utmZone = 37,
): GeoBounds4326 | null {
  if (coords.length === 0) return null;
  let minLon = Infinity,
    maxLon = -Infinity,
    minLat = Infinity,
    maxLat = -Infinity;
  for (const c of coords) {
    const { lon, lat } = projectCoordTo4326(c.x, c.y, utmZone);
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  if (!Number.isFinite(minLon)) return null;
  return { minLon, maxLon, minLat, maxLat };
}
