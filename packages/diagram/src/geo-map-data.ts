// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Lightweight, zero-dependency geographic coastline, international border, and
 * continental outline vectors (WGS84 [lon, lat] degrees) for Geographic Single-Line Diagrams.
 */

export interface GeoMapFeature {
  name: string;
  kind: "land" | "border";
  closed?: boolean | undefined;
  coords: ReadonlyArray<readonly [number, number]>;
}

export interface GeoRegionLabel {
  name: string;
  lon: number;
  lat: number;
}

export const GEO_MAP_FEATURES: ReadonlyArray<GeoMapFeature> = [
  // Detailed Levant / Eastern Mediterranean region (Syria, Jordan, Lebanon, Cyprus, S. Turkey, W. Iraq)
  {
    name: "Syria",
    kind: "border",
    closed: true,
    coords: [
      [35.97, 34.63],
      [35.88, 34.92],
      [35.94, 35.22],
      [35.78, 35.53],
      [35.82, 35.89],
      [36.02, 35.96],
      [36.15, 35.80],
      [36.32, 35.84],
      [36.41, 36.15],
      [36.68, 36.26],
      [36.64, 36.64],
      [36.85, 36.84],
      [37.45, 36.68],
      [38.01, 36.83],
      [38.94, 36.71],
      [40.02, 36.84],
      [40.66, 37.06],
      [41.22, 37.08],
      [42.19, 37.18],
      [42.38, 37.11],
      [42.20, 36.85],
      [41.80, 36.62],
      [41.28, 36.35],
      [41.32, 35.75],
      [41.22, 35.06],
      [41.00, 34.43],
      [40.54, 34.12],
      [39.85, 33.76],
      [38.80, 33.36],
      [38.68, 33.37],
      [37.90, 32.98],
      [37.10, 32.65],
      [36.62, 32.33],
      [36.15, 32.60],
      [35.80, 32.73],
      [35.70, 33.15],
      [35.84, 33.43],
      [35.96, 33.70],
      [36.22, 34.08],
      [36.52, 34.40],
      [36.45, 34.65],
      [36.25, 34.66],
    ],
  },
  {
    name: "Lebanon",
    kind: "border",
    closed: true,
    coords: [
      [35.11, 33.09],
      [35.22, 33.35],
      [35.38, 33.58],
      [35.48, 33.90],
      [35.65, 34.18],
      [35.82, 34.45],
      [35.97, 34.63],
      [36.25, 34.66],
      [36.45, 34.65],
      [36.52, 34.40],
      [36.22, 34.08],
      [35.96, 33.70],
      [35.84, 33.43],
      [35.62, 33.12],
    ],
  },
  {
    name: "Jordan",
    kind: "border",
    closed: true,
    coords: [
      [35.70, 32.75],
      [35.80, 32.73],
      [36.15, 32.60],
      [36.62, 32.33],
      [37.10, 32.65],
      [37.90, 32.98],
      [38.68, 33.37],
      [39.20, 32.15],
      [38.79, 31.80],
      [38.00, 31.50],
      [37.65, 30.85],
      [36.95, 29.85],
      [36.07, 29.19],
      [34.96, 29.49],
      [35.24, 30.50],
      [35.42, 31.25],
      [35.56, 31.90],
      [35.56, 32.55],
    ],
  },
  {
    name: "Iraq (West)",
    kind: "border",
    closed: false,
    coords: [
      [42.38, 37.11],
      [42.85, 37.25],
      [43.80, 37.10],
      [44.60, 36.20],
      [44.40, 33.30],
      [43.50, 31.80],
      [39.20, 32.15],
      [38.68, 33.37],
      [39.85, 33.76],
      [40.54, 34.12],
      [41.00, 34.43],
      [41.32, 35.75],
      [41.80, 36.62],
      [42.38, 37.11],
    ],
  },
  {
    name: "Turkey (Anatolia & Hatay)",
    kind: "land",
    closed: false,
    coords: [
      [32.50, 36.10],
      [34.20, 36.55],
      [35.30, 36.75],
      [35.80, 36.55],
      [36.15, 36.60],
      [35.82, 35.89],
      [36.02, 35.96],
      [36.15, 35.80],
      [36.32, 35.84],
      [36.41, 36.15],
      [36.68, 36.26],
      [36.64, 36.64],
      [36.85, 36.84],
      [37.45, 36.68],
      [38.01, 36.83],
      [38.94, 36.71],
      [40.02, 36.84],
      [40.66, 37.06],
      [41.22, 37.08],
      [42.19, 37.18],
      [42.38, 37.11],
      [43.60, 37.35],
      [43.80, 39.20],
      [36.50, 39.50],
      [32.50, 38.80],
    ],
  },
  {
    name: "Levant & Sinai Coast",
    kind: "land",
    closed: false,
    coords: [
      [35.11, 33.09],
      [34.92, 32.82],
      [34.77, 32.08],
      [34.22, 31.32],
      [32.55, 31.26],
      [34.96, 29.49],
    ],
  },
  {
    name: "Cyprus",
    kind: "land",
    closed: true,
    coords: [
      [32.28, 35.06],
      [32.92, 35.22],
      [33.75, 35.42],
      [34.58, 35.69],
      [34.08, 35.00],
      [33.62, 34.86],
      [33.04, 34.67],
      [32.42, 34.77],
    ],
  },
  // Coarse World Continental Polygons (fallback backdrop for any global geo coordinates)
  {
    name: "North America",
    kind: "land",
    closed: true,
    coords: [
      [-168, 65], [-161, 71], [-135, 70], [-95, 74], [-78, 63], [-64, 62],
      [-55, 52], [-66, 44], [-75, 35], [-81, 25], [-89, 30], [-97, 26],
      [-95, 19], [-87, 21], [-83, 10], [-78, 8], [-92, 14], [-105, 20],
      [-113, 31], [-117, 32], [-124, 41], [-125, 49], [-136, 58], [-152, 60],
      [-165, 55],
    ],
  },
  {
    name: "South America",
    kind: "land",
    closed: true,
    coords: [
      [-78, 9], [-72, 12], [-62, 10], [-50, 1], [-35, -6], [-38, -14],
      [-41, -22], [-48, -28], [-54, -34], [-63, -41], [-68, -54], [-74, -52],
      [-73, -38], [-71, -20], [-77, -12], [-81, -5], [-79, 2],
    ],
  },
  {
    name: "Europe",
    kind: "land",
    closed: true,
    coords: [
      [-9, 37], [-9, 43], [-2, 43], [-5, 48], [2, 51], [8, 55], [5, 61],
      [15, 68], [28, 71], [32, 69], [30, 60], [21, 55], [14, 54], [24, 45],
      [29, 41], [23, 37], [16, 38], [12, 44], [5, 43], [0, 39], [-5, 36],
    ],
  },
  {
    name: "Africa",
    kind: "land",
    closed: true,
    coords: [
      [-6, 36], [10, 37], [20, 32], [32, 31], [34, 27], [43, 12], [51, 12],
      [41, -2], [40, -11], [35, -24], [28, -33], [18, -34], [14, -22],
      [12, -6], [9, 4], [2, 6], [-8, 4], [-17, 15], [-16, 23], [-10, 32],
    ],
  },
  {
    name: "Asia",
    kind: "land",
    closed: true,
    coords: [
      [27, 41], [36, 36], [35, 31], [44, 13], [59, 22], [56, 26], [62, 25],
      [72, 20], [77, 8], [86, 21], [96, 16], [103, 2], [109, 12], [114, 22],
      [121, 31], [122, 39], [129, 35], [141, 45], [162, 60], [178, 66],
      [140, 73], [105, 77], [70, 73], [60, 68], [50, 45], [40, 44],
    ],
  },
  {
    name: "Australia",
    kind: "land",
    closed: true,
    coords: [
      [114, -22], [122, -17], [131, -12], [137, -15], [142, -11], [149, -20],
      [153, -28], [150, -37], [141, -38], [131, -32], [122, -34], [115, -34],
    ],
  },
];

export const GEO_REGION_LABELS: ReadonlyArray<GeoRegionLabel> = [
  { name: "SYRIA", lon: 38.45, lat: 35.15 },
  { name: "JORDAN", lon: 36.85, lat: 32.0 },
  { name: "LEBANON", lon: 35.75, lat: 34.05 },
  { name: "TURKEY", lon: 37.8, lat: 37.35 },
  { name: "IRAQ", lon: 41.7, lat: 34.6 },
  { name: "Mediterranean Sea", lon: 34.65, lat: 34.65 },
];

export function getGeoFeaturesInBounds(
  minLon: number,
  maxLon: number,
  minLat: number,
  maxLat: number,
): GeoMapFeature[] {
  const padLon = Math.max(2.5, (maxLon - minLon) * 0.45);
  const padLat = Math.max(2.0, (maxLat - minLat) * 0.45);
  const loLon = minLon - padLon;
  const hiLon = maxLon + padLon;
  const loLat = minLat - padLat;
  const hiLat = maxLat + padLat;
  // Exclude coarse world continents when zoomed into a regional Eastern Med view (span < 25 deg)
  const isRegional = maxLon - minLon < 25 && maxLat - minLat < 25;
  const detailedNames = new Set([
    "Syria",
    "Lebanon",
    "Jordan",
    "Iraq (West)",
    "Turkey (Anatolia & Hatay)",
    "Levant & Sinai Coast",
    "Cyprus",
  ]);
  const inLevant = hiLon >= 32 && loLon <= 45 && hiLat >= 29 && loLat <= 40;

  return GEO_MAP_FEATURES.filter((feat) => {
    if (isRegional && inLevant && !detailedNames.has(feat.name)) return false;
    let fMinLon = Infinity;
    let fMaxLon = -Infinity;
    let fMinLat = Infinity;
    let fMaxLat = -Infinity;
    for (const [lon, lat] of feat.coords) {
      if (lon < fMinLon) fMinLon = lon;
      if (lon > fMaxLon) fMaxLon = lon;
      if (lat < fMinLat) fMinLat = lat;
      if (lat > fMaxLat) fMaxLat = lat;
    }
    return fMaxLon >= loLon && fMinLon <= hiLon && fMaxLat >= loLat && fMinLat <= hiLat;
  });
}
