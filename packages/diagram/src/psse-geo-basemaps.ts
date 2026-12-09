// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Built-in geographic vector basemaps (landmass polygons, major waterways,
 * and city reference markers) for PSS/E Geographic Single-Line Diagrams.
 */

export interface PsseGeoBackdrop {
  landPolygons?: Array<Array<[number, number]>>;
  waterways?: Array<{ name?: string; path: Array<[number, number]> }>;
  cities?: Array<{ name: string; lon: number; lat: number; major?: boolean }>;
}

/**
 * Simplified vector basemap of Syria (national border, Euphrates River,
 * Mediterranean coast, and major transmission hub cities).
 */
export const SYRIA_GEO_BACKDROP: PsseGeoBackdrop = {
  landPolygons: [
    [
      [35.92, 35.92],
      [36.15, 36.18],
      [36.38, 36.32],
      [36.55, 36.68],
      [36.78, 36.82],
      [37.2, 36.65],
      [38.05, 36.69],
      [38.98, 36.7],
      [39.85, 36.88],
      [40.68, 37.08],
      [41.48, 37.16],
      [42.36, 37.06],
      [42.14, 36.68],
      [41.8, 36.26],
      [41.26, 35.72],
      [41.18, 35.14],
      [41.02, 34.42],
      [40.98, 34.02],
      [40.32, 33.68],
      [39.5, 33.24],
      [38.79, 33.36],
      [37.82, 32.92],
      [37.12, 32.56],
      [36.62, 32.34],
      [36.15, 32.68],
      [35.72, 32.74],
      [35.84, 33.18],
      [35.95, 33.54],
      [36.1, 33.92],
      [36.55, 34.25],
      [36.42, 34.62],
      [35.96, 34.65],
      [35.87, 34.92],
      [35.9, 35.24],
      [35.78, 35.56],
      [35.88, 35.82],
      [35.92, 35.92],
    ],
  ],
  waterways: [
    {
      name: "Euphrates",
      path: [
        [38.02, 36.81],
        [38.12, 36.45],
        [38.55, 36.02],
        [39.02, 35.94],
        [39.65, 35.74],
        [40.14, 35.34],
        [40.48, 35.01],
        [40.94, 34.45],
      ],
    },
    {
      name: "Orontes",
      path: [
        [36.52, 34.56],
        [36.69, 34.73],
        [36.75, 35.14],
        [36.36, 35.56],
      ],
    },
  ],
  cities: [
    { name: "Damascus", lon: 36.29, lat: 33.51, major: true },
    { name: "Aleppo", lon: 37.16, lat: 36.2, major: true },
    { name: "Homs", lon: 36.72, lat: 34.73, major: true },
    { name: "Hama", lon: 36.75, lat: 35.13 },
    { name: "Latakia", lon: 35.78, lat: 35.52, major: true },
    { name: "Tartus", lon: 35.89, lat: 34.89 },
    { name: "Deir ez-Zor", lon: 40.14, lat: 35.34, major: true },
    { name: "Palmyra", lon: 38.28, lat: 34.56 },
    { name: "Al-Hasakah", lon: 40.75, lat: 36.5 },
    { name: "Raqqa", lon: 39.01, lat: 35.95 },
    { name: "Daraa", lon: 36.1, lat: 32.62 },
  ],
};

/**
 * Selects a built-in geographic vector basemap when the projected bus bounding box
 * clearly lies within a known region.
 */
export function resolveDefaultGeoBackdrop(
  minLon: number,
  maxLon: number,
  minLat: number,
  maxLat: number,
): PsseGeoBackdrop | null {
  if (
    Number.isFinite(minLon) &&
    Number.isFinite(maxLon) &&
    Number.isFinite(minLat) &&
    Number.isFinite(maxLat) &&
    minLon >= 34.0 &&
    maxLon <= 43.8 &&
    minLat >= 31.5 &&
    maxLat <= 38.2
  ) {
    return SYRIA_GEO_BACKDROP;
  }
  return null;
}

function escapeMapXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * Renders the geographic vector basemap layer and optional `<clipPath>` for the country landmass.
 */
export function renderGeoBasemapSvg(
  backdrop: PsseGeoBackdrop,
  project: (lon: number, lat: number) => { x: number; y: number },
  opts: { isLight: boolean; clipPathId?: string },
): { defsSvg: string; layerSvg: string; hasLandClip: boolean } {
  const isLight = opts.isLight;
  const clipPathId = opts.clipPathId ?? "sld-geo-land-clip";

  const landFill = isLight ? "#f1f5f9" : "#0f172a";
  const landStroke = isLight ? "#94a3b8" : "#334155";
  const waterStroke = isLight ? "#60a5fa" : "#1e40af";
  const cityColor = isLight ? "#64748b" : "#94a3b8";

  let defsSvg = "";
  let hasLandClip = false;
  let layerSvg = `  <g id="sld-geo-basemap-layer" pointer-events="none">\n`;

  if (backdrop.landPolygons && backdrop.landPolygons.length > 0) {
    const polygonStrings: string[] = [];
    for (const ring of backdrop.landPolygons) {
      if (ring.length < 3) continue;
      const pts = ring
        .map(([lon, lat]) => {
          const p = project(lon, lat);
          return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
        })
        .join(" ");
      polygonStrings.push(pts);
      layerSvg += `    <polygon points="${pts}" fill="${landFill}" fill-opacity="${isLight ? "0.75" : "0.68"}" stroke="${landStroke}" stroke-width="1.6" stroke-linejoin="round" opacity="0.88" />\n`;
    }
    if (polygonStrings.length > 0) {
      hasLandClip = true;
      defsSvg += `    <clipPath id="${clipPathId}">\n`;
      for (const pts of polygonStrings) {
        defsSvg += `      <polygon points="${pts}" />\n`;
      }
      defsSvg += `    </clipPath>\n`;
    }
  }

  for (const w of backdrop.waterways ?? []) {
    if (w.path.length < 2) continue;
    const pts = w.path
      .map(([lon, lat]) => {
        const p = project(lon, lat);
        return `${p.x.toFixed(1)},${p.y.toFixed(1)}`;
      })
      .join(" ");
    layerSvg += `    <polyline points="${pts}" fill="none" stroke="${waterStroke}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" opacity="${isLight ? "0.35" : "0.45"}" />\n`;
  }

  for (const city of backdrop.cities ?? []) {
    const p = project(city.lon, city.lat);
    const r = city.major ? 2.4 : 1.7;
    layerSvg += `    <circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r}" fill="${cityColor}" opacity="0.38" />\n`;
    layerSvg += `    <text x="${(p.x + 5).toFixed(1)}" y="${(p.y + 3).toFixed(1)}" fill="${cityColor}" font-family="Inter, system-ui, sans-serif" font-size="8.5" font-weight="${city.major ? "600" : "500"}" opacity="0.42">${escapeMapXml(city.name)}</text>\n`;
  }

  layerSvg += `  </g>\n`;
  return { defsSvg, layerSvg, hasLandClip };
}
