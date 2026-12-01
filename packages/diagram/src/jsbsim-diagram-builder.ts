// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — JSBSim 6-DOF Flight Dynamics 2D Airframe & Kinematics Diagram Builder.
 *
 * Translates JSBSim flight dynamics models (.xml) into AntV X6 graph structures and standalone SVGs:
 * 1. Planform orthogonal projection (wing span, mean aerodynamic chord, fuselage station, horizontal & vertical tail).
 * 2. Key reference points: Center of Gravity (CG &oplus;) and Aerodynamic Reference Point (AERORP &odot;).
 * 3. Static landing gear contact points (nose/tail and main gear bogeys).
 * 4. Engine propulsion thrust vectors.
 */

export interface JsbsimMetricsLike {
  wingarea?: number | undefined; // ft^2 or m^2
  wingArea?: number | undefined;
  wingspan?: number | undefined; // ft or m
  chord?: number | undefined; // ft or m
  htailarea?: number | undefined;
  htailArea?: number | undefined;
  htailarm?: number | undefined;
  htailArm?: number | undefined;
  vtailarea?: number | undefined;
  vtailArea?: number | undefined;
  vtailarm?: number | undefined;
  vtailArm?: number | undefined;
  aerorp?: { x: number; y: number; z: number } | undefined;
  aeroCenter?: { x: number; y: number; z: number } | undefined;
  lengthUnit?: string | undefined;
  areaUnit?: string | undefined;
  locationUnit?: string | undefined;
}

export interface JsbsimMassBalanceLike {
  emptywt?: number | undefined; // lbs or kg
  emptyWeight?: number | undefined;
  cg?: { x: number; y: number; z: number } | undefined;
  cgLocation?: { x: number; y: number; z: number } | undefined;
  weightUnit?: string | undefined;
  locationUnit?: string | undefined;
}

export interface JsbsimGroundReactionLike {
  name: string;
  type: string;
  x?: number | undefined;
  y?: number | undefined;
  z?: number | undefined;
  location?: { x: number; y: number; z: number } | undefined;
}

export interface JsbsimPropulsionLike {
  engineName?: string | undefined;
  name?: string | undefined;
  thrustLbs?: number | undefined;
  maxThrust?: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  z?: number | undefined;
  location?: { x: number; y: number; z: number } | undefined;
}

export interface JsbsimFcsChannelLike {
  name: string;
  type?: string | undefined;
  inputs?: string[] | undefined;
  output?: string | undefined;
}

export interface JsbsimFdmLike {
  name?: string | undefined;
  model?: JsbsimFdmLike | undefined;
  fdm?: JsbsimFdmLike | undefined;
  metrics?: JsbsimMetricsLike | undefined;
  massBalance?: JsbsimMassBalanceLike | undefined;
  groundReactions?: JsbsimGroundReactionLike[] | undefined;
  propulsion?: JsbsimPropulsionLike[] | undefined;
  engines?: JsbsimPropulsionLike[] | undefined;
  fcsChannels?: JsbsimFcsChannelLike[] | undefined;
}

export interface JsbsimDiagramCell {
  id: string;
  shape: string;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  label?: string | undefined;
  source?: { cell: string; port?: string } | undefined;
  target?: { cell: string; port?: string } | undefined;
  vertices?: { x: number; y: number }[] | undefined;
  ports?:
    | {
        items: Array<{
          id: string;
          group?: string;
          args?: { x?: number; y?: number };
        }>;
      }
    | undefined;
  attrs?: Record<string, unknown> | undefined;
  data?: Record<string, unknown> | undefined;
}

export interface JsbsimDiagramGraph {
  title: string;
  cells: JsbsimDiagramCell[];
}

export interface JsbsimRenderOptions {
  theme?: "dark" | "light" | undefined;
  width?: number | undefined;
  height?: number | undefined;
}

interface NormalizedJsbsimFdm {
  name: string | undefined;
  wingArea: number | undefined;
  wingspan: number;
  chord: number;
  htailArea: number | undefined;
  htailArm: number | undefined;
  vtailArea: number | undefined;
  vtailArm: number | undefined;
  lengthUnit: string;
  areaUnit: string | undefined;
  locationUnit: string | undefined;
  aerorp: { x: number; y: number; z: number } | undefined;
  emptyWeight: number | undefined;
  weightUnit: string | undefined;
  cg: { x: number; y: number; z: number } | undefined;
  groundReactions: Array<{ name: string; type: string; x: number; y: number; z: number }>;
  propulsion: Array<{ name: string; thrust: number | undefined; x: number; y: number; z: number }>;
  fcsChannels: Array<{ name: string; inputs: string[]; output: string }>;
}

function normalizeJsbsimFdm(raw: JsbsimFdmLike | undefined | null, defaultChord: number): NormalizedJsbsimFdm {
  const unwrapped = raw?.model ?? raw?.fdm ?? raw ?? {};
  const m = unwrapped.metrics;
  const mb = unwrapped.massBalance;

  const lengthUnit = m?.lengthUnit?.trim() || "ft";
  const areaUnit = m?.areaUnit?.trim();
  const locationUnit = m?.locationUnit?.trim() || mb?.locationUnit?.trim();

  const groundReactions = (unwrapped.groundReactions ?? []).map((g) => ({
    name: g.name,
    type: g.type,
    x: g.x ?? g.location?.x ?? 0,
    y: g.y ?? g.location?.y ?? 0,
    z: g.z ?? g.location?.z ?? 0,
  }));

  const rawProp = unwrapped.propulsion ?? unwrapped.engines ?? [];
  const propulsion = rawProp.map((p, idx) => ({
    name: p.engineName ?? p.name ?? `Engine_${idx + 1}`,
    thrust: p.thrustLbs ?? p.maxThrust,
    x: p.x ?? p.location?.x ?? 0,
    y: p.y ?? p.location?.y ?? 0,
    z: p.z ?? p.location?.z ?? 0,
  }));

  const fcsChannels = (unwrapped.fcsChannels ?? []).map((ch) => ({
    name: ch.name,
    inputs: ch.inputs ?? [],
    output: ch.output ?? "",
  }));

  return {
    name: unwrapped.name || undefined,
    wingArea: m?.wingarea ?? m?.wingArea,
    wingspan: m?.wingspan ?? 36.0,
    chord: m?.chord ?? defaultChord,
    htailArea: m?.htailarea ?? m?.htailArea,
    htailArm: m?.htailarm ?? m?.htailArm,
    vtailArea: m?.vtailarea ?? m?.vtailArea,
    vtailArm: m?.vtailarm ?? m?.vtailArm,
    lengthUnit,
    areaUnit,
    locationUnit,
    aerorp: m?.aerorp ?? m?.aeroCenter,
    emptyWeight: mb?.emptywt ?? mb?.emptyWeight,
    weightUnit: mb?.weightUnit,
    cg: mb?.cg ?? mb?.cgLocation,
    groundReactions,
    propulsion,
    fcsChannels,
  };
}

function getChordScaleToLocation(lengthUnit: string, locationUnit: string | undefined): number {
  const lu = lengthUnit.toLowerCase();
  const locU = (locationUnit ?? (lu === "m" ? "m" : "in")).toLowerCase();
  if (lu === "ft" && locU === "in") return 12;
  if (lu === "m" && locU === "in") return 39.3701;
  if (lu === "in" && locU === "ft") return 1 / 12;
  return 1;
}

/**
 * Builds an interactive AntV X6 graph model for a JSBSim flight dynamics airframe.
 */
export function buildJsbsimDiagram(fdm: JsbsimFdmLike): JsbsimDiagramGraph {
  const norm = normalizeJsbsimFdm(fdm, 5.0);
  const cells: JsbsimDiagramCell[] = [];
  const span = norm.wingspan;
  const chord = norm.chord;
  const lengthUnit = norm.lengthUnit;

  const cx = 350;
  const cy = 200;

  // 1. Fuselage Centerline Body
  cells.push({
    id: "fuselage",
    shape: "rect",
    x: cx - 18,
    y: cy - 140,
    width: 36,
    height: 280,
    label: norm.name ?? "Airframe Fuselage",
    attrs: {
      body: { fill: "#1e293b", stroke: "#38bdf8", strokeWidth: 2, rx: 18, ry: 18 },
      label: { fill: "#f8fafc", fontSize: 10, fontWeight: "600" },
    },
    data: { name: "fuselage", emptyWeight: norm.emptyWeight, weightUnit: norm.weightUnit },
  });

  // 2. Main Wing Surface
  const wingW = 340;
  const wingH = 46;
  cells.push({
    id: "wing_main",
    shape: "rect",
    x: cx - wingW / 2,
    y: cy - 35,
    width: wingW,
    height: wingH,
    label: `Main Wing (Span: ${span} ${lengthUnit}, Chord: ${chord} ${lengthUnit})`,
    attrs: {
      body: { fill: "#0f172a", stroke: "#38bdf8", strokeWidth: 2, rx: 6, ry: 6 },
      label: { fill: "#38bdf8", fontSize: 9, fontWeight: "600" },
    },
    data: {
      name: "wing_main",
      span,
      chord,
      lengthUnit,
      wingArea: norm.wingArea,
      areaUnit: norm.areaUnit,
    },
  });

  // 3. Horizontal Stabilizer
  const htailW = 120;
  const htailH = 26;
  const htailX = cx - htailW / 2;
  const htailY = cy + 105;
  const tailPorts = norm.fcsChannels.map((_, idx) => {
    const isUpper = idx < 2;
    const relX = 112 - (idx % 3) * 12;
    return {
      id: `fcs_in_${idx}`,
      group: isUpper ? "top" : "bottom",
      args: { x: relX, y: isUpper ? 0 : htailH },
    };
  });
  cells.push({
    id: "tail_horizontal",
    shape: "rect",
    x: htailX,
    y: htailY,
    width: htailW,
    height: htailH,
    label: "H-Tail",
    ...(tailPorts.length > 0 ? { ports: { items: tailPorts } } : {}),
    attrs: {
      body: { fill: "#0f172a", stroke: "#818cf8", strokeWidth: 1.5, rx: 4, ry: 4 },
      label: { fill: "#c7d2fe", fontSize: 8 },
    },
    data: { name: "tail_horizontal", htailArea: norm.htailArea, htailArm: norm.htailArm },
  });

  // 4. Center of Gravity (CG) and AERORP Markers (dynamically mapped from MAC station)
  const chordLoc = chord * getChordScaleToLocation(lengthUnit, norm.locationUnit);
  const defaultRefX = lengthUnit.toLowerCase() === "m" ? 2.0 : 43.1;
  const rawAeroX = norm.aerorp?.x ?? defaultRefX;
  const rawCgX = norm.cg?.x ?? (lengthUnit.toLowerCase() === "m" ? rawAeroX - 0.1 * chordLoc : 41.0);
  const macLeadingEdge = rawAeroX - chordLoc * 0.25;
  const stationToY = (station: number) => {
    const fracMac = (station - macLeadingEdge) / Math.max(0.05, chordLoc);
    return cy - 35 + fracMac * wingH;
  };
  const cgY = Math.max(cy - 30, Math.min(cy + 5, stationToY(rawCgX)));
  const aeroY = Math.max(cy - 30, Math.min(cy + 5, stationToY(rawAeroX)));

  cells.push({
    id: "marker_cg",
    shape: "circle",
    x: cx - 10,
    y: cgY,
    width: 20,
    height: 20,
    label: "CG",
    attrs: {
      body: { fill: "#f59e0b", stroke: "#ffffff", strokeWidth: 2 },
      label: { fill: "#0f172a", fontSize: 8, fontWeight: "bold" },
    },
    data: { name: "marker_cg", x: norm.cg?.x, y: norm.cg?.y },
  });

  // 5. Aerodynamic Reference Point (AERORP)
  cells.push({
    id: "marker_aerorp",
    shape: "circle",
    x: cx - 8,
    y: aeroY,
    width: 16,
    height: 16,
    label: "RP",
    attrs: {
      body: { fill: "#10b981", stroke: "#ffffff", strokeWidth: 1.5 },
      label: { fill: "#0f172a", fontSize: 7, fontWeight: "bold" },
    },
    data: { name: "marker_aerorp", x: norm.aerorp?.x, y: norm.aerorp?.y },
  });

  // 6. Landing Gear Ground Reactions
  for (const gear of norm.groundReactions) {
    const gearLatScale = norm.locationUnit?.toLowerCase() === "in" ? span * 6 : Math.max(1, span / 2);
    const gearX = cx + (gear.y ? Math.max(-wingW / 2, Math.min(wingW / 2, (gear.y / gearLatScale) * (wingW / 2))) : 0);
    const gearY = gear.x ? Math.max(cy - 130, Math.min(cy + 130, stationToY(gear.x))) : cy + 40;
    const gearId = `gear_${gear.name}`;
    cells.push({
      id: gearId,
      shape: "rect",
      x: gearX - 6,
      y: gearY - 10,
      width: 12,
      height: 20,
      label: gear.name,
      attrs: {
        body: { fill: "#334155", stroke: "#cbd5e1", strokeWidth: 1.5, rx: 3, ry: 3 },
        label: { fill: "#94a3b8", fontSize: 7 },
      },
      data: { ...gear, name: gearId, gearName: gear.name },
    });
  }

  // 7. Propulsion Engines
  norm.propulsion.forEach((eng, idx) => {
    const safeName = eng.name.replace(/[^A-Za-z0-9_-]/g, "_");
    const engId = `engine_${idx}_${safeName}`;
    const engX = cx + (eng.y ? Math.sign(eng.y) * 90 : 0) - 48;
    const engY = cy - 175 + idx * 36;
    cells.push({
      id: engId,
      shape: "rect",
      x: engX,
      y: engY,
      width: 96,
      height: 24,
      label: `Engine: ${eng.name}`,
      attrs: {
        body: { fill: "#1e1b4b", stroke: "#ef4444", strokeWidth: 1.5, rx: 4, ry: 4 },
        label: { fill: "#fecaca", fontSize: 8, fontWeight: "600" },
      },
      data: { ...eng, name: engId, engineName: eng.name },
    });
  });

  // 8. Flight Control System (FCS) Channels
  // Position FCS blocks cleanly to the right of all airframe/wing/gear geometry and below the main wing
  const maxAirframeRight = cells.reduce(
    (max, c) => (c.x !== undefined ? Math.max(max, c.x + (c.width ?? 0)) : max),
    cx + wingW / 2,
  );
  const fcsX = Math.max(cx + 250, maxAirframeRight + 74);
  const fcsStartY = cy + 40;
  const fcsStepY = 60;
  const fcsHeight = 40;
  const tailRight = htailX + htailW;
  const corridorMidX = Math.round((tailRight + fcsX) / 2);

  norm.fcsChannels.forEach((ch, idx) => {
    const safeName = ch.name.replace(/[^A-Za-z0-9_-]/g, "_");
    const fcsId = `fcs_${safeName}`;
    const fcsY = fcsStartY + idx * fcsStepY;
    const displayName = ch.name.length > 18 ? `${ch.name.slice(0, 17)}…` : ch.name;
    const countSuffix = ch.inputs.length > 0 ? ` (${ch.inputs.length} in)` : ch.output ? " (1 out)" : "";
    const fcsLabel = `FCS: ${displayName}${countSuffix}`;
    const fcsWidth = Math.min(240, Math.max(176, Math.ceil(fcsLabel.length * 8.2 + 36)));

    cells.push({
      id: fcsId,
      shape: "rect",
      x: fcsX,
      y: fcsY,
      width: fcsWidth,
      height: fcsHeight,
      label: fcsLabel,
      ports: {
        items: [{ id: "out", group: "left", args: { x: 0, y: fcsHeight / 2 } }],
      },
      attrs: {
        body: { fill: "#0f172a", stroke: "#a855f7", strokeWidth: 1.5, rx: 6, ry: 6 },
        label: { fill: "#e9d5ff", fontSize: 8, fontWeight: "600" },
      },
      data: { name: fcsId, channelName: ch.name, inputs: ch.inputs, output: ch.output },
    });

    const fcsMidY = fcsY + fcsHeight / 2;
    const isUpper = idx < 2;
    const laneY = isUpper ? cy + 42 + idx * 36 : htailY + htailH + 29 + (idx - 2) * 38;
    const tailPortRelX = 112 - (idx % 3) * 12;
    const tailPortWorldX = htailX + tailPortRelX;
    const rawEdgeLabel = ch.output || ch.name;
    const edgeLabel = rawEdgeLabel.length > 22 ? `${rawEdgeLabel.slice(0, 21)}…` : rawEdgeLabel;

    cells.push({
      id: `edge_${fcsId}_tail`,
      shape: "edge",
      source: { cell: fcsId, port: "out" },
      target: { cell: "tail_horizontal", port: `fcs_in_${idx}` },
      vertices: [
        { x: corridorMidX, y: fcsMidY },
        { x: corridorMidX, y: laneY },
        { x: tailPortWorldX, y: laneY },
      ],
      label: edgeLabel,
      attrs: {
        line: { stroke: "#a855f7", strokeWidth: 1.5, strokeDasharray: "4 4" },
        label: { fill: "#d8b4fe", fontSize: 7 },
      },
    });
  });

  return {
    title: norm.name ? `${norm.name} 6-DOF Airframe Geometry` : "JSBSim Flight Dynamics Airframe",
    cells,
  };
}

/**
 * Emits a standalone SVG blueprint planform of a JSBSim aircraft model.
 */
export function renderJsbsimSvg(fdm: JsbsimFdmLike, options?: JsbsimRenderOptions): string {
  const norm = normalizeJsbsimFdm(fdm, 4.9);
  const isDark = options?.theme !== "light";
  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const textColor = isDark ? "#f8fafc" : "#0f172a";
  const subTextColor = isDark ? "#94a3b8" : "#64748b";

  const width = options?.width ?? 720;
  const height = options?.height ?? 460;

  const cx = width / 2;
  const cy = height / 2 + 10;
  const span = norm.wingspan;
  const chord = norm.chord;
  const lengthUnit = norm.lengthUnit;
  const locUnitLower = norm.locationUnit?.toLowerCase();
  const stationUnit = locUnitLower === "m" ? " m" : locUnitLower === "ft" ? " ft" : '"';

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%" style="background:${bg};font-family:Inter,system-ui,sans-serif;">\n`;

  // Grid blueprint pattern
  svg += `  <defs>\n`;
  svg += `    <pattern id="blueprint-grid" width="20" height="20" patternUnits="userSpaceOnUse">\n`;
  svg += `      <path d="M 20 0 L 0 0 0 20" fill="none" stroke="${isDark ? "#1e293b" : "#e2e8f0"}" stroke-width="0.8" />\n`;
  svg += `    </pattern>\n`;
  svg += `  </defs>\n`;
  svg += `  <rect width="100%" height="100%" fill="url(#blueprint-grid)" opacity="0.6" />\n`;

  // Title Banner
  svg += `  <text x="50" y="36" fill="${textColor}" font-size="16" font-weight="700">${norm.name ?? "Flight Dynamics Model"} (Planform Blueprint)</text>\n`;
  svg += `  <text x="50" y="52" fill="${subTextColor}" font-size="10">Airframe Geometry, Reference Points (CG/AERORP), and Control Surfaces</text>\n`;

  // 1. Centerline Datum Axis
  svg += `  <line x1="${cx}" y1="80" x2="${cx}" y2="${height - 60}" stroke="#475569" stroke-width="1" stroke-dasharray="8,4" />\n`;

  // 2. Main Wings
  const wingSpanPx = 360;
  const wingChordPx = 50;
  svg += `  <polygon points="${cx - wingSpanPx / 2},${cy - 10} ${cx},${cy - 25} ${cx + wingSpanPx / 2},${cy - 10} ${cx + wingSpanPx / 2},${cy + wingChordPx - 10} ${cx},${cy + wingChordPx} ${cx - wingSpanPx / 2},${cy + wingChordPx - 10}" fill="${isDark ? "#0f172a" : "#ffffff"}" stroke="#38bdf8" stroke-width="2" />\n`;

  // Wing Span Dimension Callout
  svg += `  <line x1="${cx - wingSpanPx / 2}" y1="${cy - 35}" x2="${cx + wingSpanPx / 2}" y2="${cy - 35}" stroke="#94a3b8" stroke-width="1.5" />\n`;
  svg += `  <line x1="${cx - wingSpanPx / 2}" y1="${cy - 42}" x2="${cx - wingSpanPx / 2}" y2="${cy - 28}" stroke="#94a3b8" stroke-width="1.5" />\n`;
  svg += `  <line x1="${cx + wingSpanPx / 2}" y1="${cy - 42}" x2="${cx + wingSpanPx / 2}" y2="${cy - 28}" stroke="#94a3b8" stroke-width="1.5" />\n`;
  svg += `  <text x="${cx}" y="${cy - 42}" fill="#38bdf8" font-size="10" font-weight="600" text-anchor="middle">b = ${span} ${lengthUnit}, c̄ = ${chord} ${lengthUnit}</text>\n`;

  // 3. Fuselage Body
  svg += `  <path d="M ${cx},${cy - 120} C ${cx + 18},${cy - 90} ${cx + 18},${cy + 90} ${cx + 6},${cy + 130} L ${cx - 6},${cy + 130} C ${cx - 18},${cy + 90} ${cx - 18},${cy - 90} ${cx},${cy - 120} Z" fill="${isDark ? "#1e293b" : "#f1f5f9"}" stroke="#38bdf8" stroke-width="2" />\n`;

  // 4. Horizontal Stabilizer
  const tailSpanPx = 130;
  svg += `  <polygon points="${cx - tailSpanPx / 2},${cy + 105} ${cx},${cy + 95} ${cx + tailSpanPx / 2},${cy + 105} ${cx + tailSpanPx / 2},${cy + 128} ${cx},${cy + 132} ${cx - tailSpanPx / 2},${cy + 128}" fill="${isDark ? "#0f172a" : "#ffffff"}" stroke="#818cf8" stroke-width="1.8" />\n`;

  // 5. Reference Point Markers (mapped dynamically from Mean Aerodynamic Chord station)
  const chordLocPx = chord * getChordScaleToLocation(lengthUnit, norm.locationUnit);
  const defaultAeroX = lengthUnit.toLowerCase() === "m" ? 2.0 : 43.1;
  const rawAeroX = norm.aerorp?.x ?? defaultAeroX;
  const rawCgX = norm.cg?.x ?? (lengthUnit.toLowerCase() === "m" ? rawAeroX - 0.1 * chordLocPx : 41.0);
  const macLeadingEdgePx = rawAeroX - chordLocPx * 0.25;
  const stationToSvgY = (station: number) => {
    const fracMac = (station - macLeadingEdgePx) / Math.max(0.05, chordLocPx);
    return cy - 10 + fracMac * wingChordPx;
  };
  const cgY = Math.max(cy - 10, Math.min(cy + 35, stationToSvgY(rawCgX)));
  const aeroY = Math.max(cy - 10, Math.min(cy + 35, stationToSvgY(rawAeroX)));

  // Center of Gravity (CG)
  svg += `  <circle cx="${cx}" cy="${cgY}" r="9" fill="#f59e0b" stroke="#ffffff" stroke-width="2" />\n`;
  svg += `  <line x1="${cx - 9}" y1="${cgY}" x2="${cx + 9}" y2="${cgY}" stroke="#ffffff" stroke-width="1.5" />\n`;
  svg += `  <line x1="${cx}" y1="${cgY - 9}" x2="${cx}" y2="${cgY + 9}" stroke="#ffffff" stroke-width="1.5" />\n`;
  svg += `  <text x="${cx + 16}" y="${cgY + 4}" fill="#f59e0b" font-size="9" font-weight="bold">CG (Station: ${Number.isInteger(rawCgX) ? rawCgX : rawCgX.toFixed(1)}${stationUnit})</text>\n`;

  // Aerodynamic Reference Point (AERORP)
  svg += `  <circle cx="${cx}" cy="${aeroY}" r="7" fill="none" stroke="#10b981" stroke-width="2.5" />\n`;
  svg += `  <circle cx="${cx}" cy="${aeroY}" r="2" fill="#10b981" />\n`;
  svg += `  <text x="${cx + 16}" y="${aeroY + 4}" fill="#10b981" font-size="9" font-weight="bold">AERORP (${rawAeroX.toFixed(1)}${stationUnit})</text>\n`;

  // Landing Gear Contact Points
  for (const gear of norm.groundReactions) {
    const gearLatScale = locUnitLower === "in" ? span * 6 : Math.max(1, span / 2);
    const gx =
      cx +
      (gear.y ? Math.max(-wingSpanPx / 2, Math.min(wingSpanPx / 2, (gear.y / gearLatScale) * (wingSpanPx / 2))) : 0);
    const gy = gear.x ? Math.max(cy - 110, Math.min(cy + 125, stationToSvgY(gear.x))) : cy + 40;
    svg += `  <rect x="${gx - 5}" y="${gy - 8}" width="10" height="16" fill="#475569" stroke="#94a3b8" stroke-width="1.5" rx="2" />\n`;
    svg += `  <text x="${gx}" y="${gy + 16}" fill="${subTextColor}" font-size="7" text-anchor="middle">${gear.name}</text>\n`;
  }

  // 6. Thrust Vector Arrow
  svg += `  <line x1="${cx}" y1="${cy - 120}" x2="${cx}" y2="${cy - 165}" stroke="#ef4444" stroke-width="3" />\n`;
  svg += `  <polygon points="${cx - 6},${cy - 165} ${cx},${cy - 178} ${cx + 6},${cy - 165}" fill="#ef4444" />\n`;
  svg += `  <text x="${cx}" y="${cy - 185}" fill="#ef4444" font-size="9" font-weight="bold" text-anchor="middle">THRUST VECTOR</text>\n`;

  // 7. Legend
  svg += `  <g id="jsbsim-legend" transform="translate(50, ${height - 20})">\n`;
  svg += `    <text x="0" y="0" fill="${subTextColor}" font-size="10" font-weight="600">Legend:</text>\n`;
  svg += `    <circle cx="55" cy="-3" r="5" fill="#f59e0b" />\n`;
  svg += `    <text x="65" y="0" fill="${subTextColor}" font-size="9">Center of Gravity (CG)</text>\n`;
  svg += `    <circle cx="210" cy="-3" r="5" fill="none" stroke="#10b981" stroke-width="2" />\n`;
  svg += `    <text x="220" y="0" fill="${subTextColor}" font-size="9">Aerodynamic Center (AERORP)</text>\n`;
  svg += `    <line x1="380" y1="-3" x2="395" y2="-3" stroke="#ef4444" stroke-width="2.5" />\n`;
  svg += `    <text x="402" y="0" fill="${subTextColor}" font-size="9">Thrust Line</text>\n`;
  svg += `  </g>\n`;

  svg += `</svg>\n`;
  return svg;
}
