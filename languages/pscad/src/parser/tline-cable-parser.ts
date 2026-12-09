// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — TLineDefn / CableDefn XML & .tli/.tlo Line Constants Parser
 *
 * Parses PSCAD transmission-line (`TLineDefn`) and underground-cable (`CableDefn`)
 * XML definitions as well as Line Constants Program (`.tli` / `.tlo`) text files,
 * and bridges parsed geometries to `LineConstantsSolver`.
 */

import type { XmlElement } from "@modelscript/dsl/xml";
import {
  LineConstantsSolver,
  type CableGeometry,
  type ConductorGeometry,
  type LineConstantsOptions,
  type LineConstantsResult,
  type TowerGeometry,
} from "../solver/line-constants.js";

// ============================================================================
// Public Types
// ============================================================================

export type TLineModelKind = "bergeron" | "fdpm" | "ulm" | "pi";

export interface PscxTLineDefn {
  kind: "tline";
  id?: string | undefined;
  name: string;
  lengthKm: number;
  frequencyHz: number;
  modelKind: TLineModelKind;
  earthResistivityOhmMeter: number;
  tower: TowerGeometry;
  rawParameters: Record<string, string | number>;
}

export interface PscxCableDefn {
  kind: "cable";
  id?: string | undefined;
  name: string;
  lengthKm: number;
  frequencyHz: number;
  modelKind: TLineModelKind;
  cable: CableGeometry;
  rawParameters: Record<string, string | number>;
}

export interface TliTloPoleResidue {
  pole: number;
  poleImag?: number | undefined;
  residue: number;
  residueImag?: number | undefined;
}

export interface ParsedTliTloConstants {
  format: "tli" | "tlo" | "unknown";
  name?: string | undefined;
  lengthKm?: number | undefined;
  frequencyHz?: number | undefined;
  modelKind?: TLineModelKind | undefined;
  earthResistivityOhmMeter?: number | undefined;
  travelTimeSec?: number | undefined;
  velocityKmPerSec?: number | undefined;
  surgeImpedanceOhm?: number | undefined;
  zeroSequenceSurgeImpedanceOhm?: number | undefined;
  r1OhmPerKm?: number | undefined;
  x1OhmPerKm?: number | undefined;
  l1HenryPerKm?: number | undefined;
  b1MicroSiemensPerKm?: number | undefined;
  c1FaradPerKm?: number | undefined;
  r0OhmPerKm?: number | undefined;
  x0OhmPerKm?: number | undefined;
  l0HenryPerKm?: number | undefined;
  b0MicroSiemensPerKm?: number | undefined;
  c0FaradPerKm?: number | undefined;
  propagationConstant?:
    | {
        alphaPerKm?: number | undefined;
        betaRadPerKm?: number | undefined;
        alpha0PerKm?: number | undefined;
        beta0RadPerKm?: number | undefined;
      }
    | undefined;
  rationalFit?:
    | {
        d0?: number | undefined;
        poles: number[];
        residues: number[];
        entries?: TliTloPoleResidue[] | undefined;
        propagationD0?: number | undefined;
        propagationPoles?: number[] | undefined;
        propagationResidues?: number[] | undefined;
      }
    | undefined;
  conductors?: ConductorGeometry[] | undefined;
}

// ============================================================================
// XML Extraction Helpers
// ============================================================================

function attr(el: XmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  return el.attributes.find((a) => a.name.toLowerCase() === lower)?.value;
}

function parseParamValue(raw: string): string | number {
  const trimmed = raw.trim();
  if (trimmed === "") return raw;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : trimmed;
}

function isComponentTag(el: XmlElement): boolean {
  const tag = el.name.toLowerCase();
  return tag === "user" || tag === "component";
}

/**
 * Collects attributes and `<param>` / `<paramlist>` entries on `el`.
 * When `skipChildComponents` is true, does not descend into `<User>` or `<component>` nodes
 * (and skips schematic canvas pixel `x`/`y` attributes on `<User>` elements).
 */
function collectParams(el: XmlElement, skipChildComponents: boolean): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const isUserNode = isComponentTag(el);

  for (const a of el.attributes) {
    const k = a.name.toLowerCase();
    // Skip structural / schematic-canvas-only attributes on UserCmp nodes so pixel coordinates
    // do not masquerade as physical tower/conductor meters.
    if (k === "id" || k === "classid" || k === "defn" || k === "link") continue;
    if (isUserNode && (k === "x" || k === "y" || k === "w" || k === "h" || k === "z")) continue;
    out[a.name] = parseParamValue(a.value);
  }

  const walk = (node: XmlElement): void => {
    for (const child of node.children) {
      const ctag = child.name.toLowerCase();
      if (skipChildComponents && isComponentTag(child)) continue;

      if (ctag === "param") {
        const pname = attr(child, "name");
        const pval = attr(child, "value") ?? child.text.trim();
        if (pname && pval !== undefined && pval !== "") {
          out[pname] = parseParamValue(pval);
        }
      } else if (ctag === "paramlist" || ctag === "schematic" || ctag === "graphics") {
        walk(child);
      }
    }
  };

  walk(el);
  return out;
}

function lookupParam(params: Record<string, string | number>, keys: string[]): string | number | undefined {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return params[key];
    }
  }
  const lowerMap = new Map<string, string | number>();
  for (const [k, v] of Object.entries(params)) {
    const lk = k.toLowerCase();
    if (!lowerMap.has(lk)) lowerMap.set(lk, v);
  }
  for (const key of keys) {
    const hit = lowerMap.get(key.toLowerCase());
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function numParam(params: Record<string, string | number>, keys: string[]): number | undefined {
  const raw = lookupParam(params, keys);
  if (raw === undefined) return undefined;
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  return Number.isFinite(n) ? n : undefined;
}

function strParam(params: Record<string, string | number>, keys: string[]): string | undefined {
  const raw = lookupParam(params, keys);
  if (raw === undefined) return undefined;
  const s = String(raw).trim();
  return s.length > 0 ? s : undefined;
}

function findComponentNodes(root: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (el: XmlElement): void => {
    for (const child of el.children) {
      if (isComponentTag(child)) {
        out.push(child);
      } else {
        walk(child);
      }
    }
  };
  walk(root);
  return out;
}

function normalizePhase(raw: string | number | undefined, fallbackIdx: number): string {
  if (raw !== undefined) {
    const s = String(raw).trim().toUpperCase();
    if (s === "1" || s === "A" || s === "PHASE_A" || s === "PHASE A") return "A";
    if (s === "2" || s === "B" || s === "PHASE_B" || s === "PHASE B") return "B";
    if (s === "3" || s === "C" || s === "PHASE_C" || s === "PHASE C") return "C";
    if (s.length > 0 && s !== "0") return s;
  }
  if (fallbackIdx === 0) return "A";
  if (fallbackIdx === 1) return "B";
  if (fallbackIdx === 2) return "C";
  return `Phase_${fallbackIdx + 1}`;
}

function normalizeModelKind(
  raw: string | undefined,
  childDefns: string[],
  defaultKind: TLineModelKind,
): TLineModelKind {
  if (raw) {
    const lower = raw.toLowerCase().trim();
    if (
      lower === "ulm" ||
      lower === "fd_phase" ||
      lower === "fdphase" ||
      lower === "frephase" ||
      lower === "universal" ||
      lower === "phase"
    ) {
      return "ulm";
    }
    if (
      lower === "fdpm" ||
      lower === "fd" ||
      lower === "fd_modal" ||
      lower === "fredep" ||
      lower === "frequency_dependent"
    ) {
      return "fdpm";
    }
    if (lower === "pi" || lower === "pi_section" || lower === "lumped") {
      return "pi";
    }
    if (lower === "bergeron" || lower === "berg" || lower === "traveling_wave") {
      return "bergeron";
    }
  }
  for (const d of childDefns) {
    if (d.includes("frephase") || d.includes("ulm")) return "ulm";
    if (d.includes("fredep") || d.includes("fdpm")) return "fdpm";
    if (d.includes("berg")) return "bergeron";
    if (d.includes("manualyz") || d.includes("pi_section")) return "pi";
  }
  return defaultKind;
}

// ============================================================================
// TLineDefn XML Parser
// ============================================================================

const DEFAULT_PHASE_RADIUS_M = 0.01407; // Drake ACSR
const DEFAULT_PHASE_RDC_OHM_KM = 0.072;
const DEFAULT_GROUND_RADIUS_M = 0.0055;
const DEFAULT_GROUND_RDC_OHM_KM = 1.5;
const DEFAULT_HEIGHT_M = 22.0;
const DEFAULT_SPACING_M = 8.0;
const DEFAULT_SAG_M = 7.5;
const DEFAULT_BUNDLE_SPACING_M = 0.457;

function extractTowerGeometry(
  name: string,
  defParams: Record<string, string | number>,
  components: XmlElement[],
): { tower: TowerGeometry; earthRho: number; mergedParams: Record<string, string | number> } {
  const mergedParams: Record<string, string | number> = { ...defParams };
  const conductors: ConductorGeometry[] = [];
  let earthRho =
    numParam(defParams, ["Rho", "rho", "rho_soil", "soil_resistivity", "earthResistivity", "GRRES"]) ?? 100.0;

  let phaseIdx = 0;
  let groundIdx = 0;

  for (const cmp of components) {
    const defnAttr = (attr(cmp, "defn") ?? attr(cmp, "name") ?? attr(cmp, "classid") ?? "").toLowerCase();
    const shortDefn = defnAttr.includes(":") ? defnAttr.split(":").pop()! : defnAttr;
    const cp = collectParams(cmp, false);
    for (const [k, v] of Object.entries(cp)) {
      if (!(k in mergedParams)) mergedParams[k] = v;
    }

    // Check earth/ground data block (e.g. master:Line_Ground)
    const isGroundDataOnly =
      (shortDefn === "line_ground" || shortDefn.includes("ground_data")) &&
      numParam(cp, ["Radius", "radius", "RadiusG", "X", "x", "Y", "y"]) === undefined;
    if (isGroundDataOnly || shortDefn.includes("ground")) {
      const rhoVal = numParam(cp, ["GRRES", "Rho", "rho", "rho_soil", "soil_resistivity", "earthResistivity"]);
      if (rhoVal !== undefined && rhoVal > 0) {
        earthRho = rhoVal;
      }
      if (isGroundDataOnly) continue;
    }

    const isGroundWireCmp =
      shortDefn.includes("ground_wire") ||
      shortDefn.includes("groundwire") ||
      shortDefn.includes("shield_wire") ||
      shortDefn.includes("shieldwire") ||
      shortDefn.startsWith("line_ground") ||
      shortDefn.startsWith("tline_ground") ||
      strParam(cp, ["isGroundWire", "is_ground_wire"]) === "true" ||
      numParam(cp, ["isGroundWire", "is_ground_wire"]) === 1;

    const isTowerCmp = shortDefn.includes("tower");
    const isConductorCmp =
      !isTowerCmp &&
      (shortDefn.includes("tline_cond") ||
        shortDefn.includes("line_cond") ||
        shortDefn.includes("line_buswork") ||
        shortDefn.includes("conductor") ||
        isGroundWireCmp);

    if (isTowerCmp) {
      const towerX = numParam(cp, ["X", "x", "xCenter"]) ?? 0.0;
      const towerY = numParam(cp, ["Y", "y", "height", "tower_height", "H"]) ?? DEFAULT_HEIGHT_M;
      const phaseSpacing = numParam(cp, ["XC", "xc", "phase_spacing", "spacing", "D_ab"]) ?? DEFAULT_SPACING_M;
      const vertSpacing = numParam(cp, ["Y2", "y2", "DY", "dy", "v_spacing"]) ?? 5.0;

      const radC =
        numParam(cp, ["RadiusC", "Radius", "radius", "r_cond", "conductor_radius"]) ?? DEFAULT_PHASE_RADIUS_M;
      const rdcC = numParam(cp, ["DCResC", "Rdc", "rdc", "R_dc"]) ?? DEFAULT_PHASE_RDC_OHM_KM;
      const sagC = numParam(cp, ["SAGC", "Sag", "sag"]) ?? 0.0;
      const permC = numParam(cp, ["PERMC", "Perm", "relativePermeability"]) ?? 1.0;
      const bundleN = Math.max(1, Math.round(numParam(cp, ["NCondB", "Bundle", "N_bundle", "bundle_count"]) ?? 1));
      const bundleSp = numParam(cp, ["BSP", "BundleSpacing", "bundle_spacing", "d_bundle"]) ?? DEFAULT_BUNDLE_SPACING_M;

      // Explicit XC1/YC1..XC12/YC12 coordinates (Line_Tower_Universal)
      const explicitCoords: { x: number; y: number }[] = [];
      for (let k = 1; k <= 12; k++) {
        const xk = numParam(cp, [`XC${k}`, `xc${k}`, `X${k}`]);
        const yk = numParam(cp, [`YC${k}`, `yc${k}`, `Y${k}`]);
        if (xk !== undefined && yk !== undefined) {
          explicitCoords.push({ x: xk, y: yk });
        }
      }

      const ncParam = numParam(cp, ["Nc", "nc", "num_phases"]);
      if (explicitCoords.length > 0) {
        const count =
          ncParam !== undefined
            ? Math.min(explicitCoords.length, Math.max(1, Math.round(ncParam)))
            : explicitCoords.length;
        for (let k = 0; k < count; k++) {
          const pt = explicitCoords[k]!;
          const pName = normalizePhase(undefined, phaseIdx);
          conductors.push({
            id: attr(cmp, "id") ? `${attr(cmp, "id")}_P${k + 1}` : `PHASE_${pName}`,
            name: strParam(cp, ["CName", "TName"]),
            xMeters: pt.x,
            yMeters: pt.y,
            sagMeters: sagC,
            radiusMeters: radC > 0 ? radC : DEFAULT_PHASE_RADIUS_M,
            rDcOhmPerKm: rdcC > 0 ? rdcC : DEFAULT_PHASE_RDC_OHM_KM,
            relativePermeability: permC,
            subConductorCount: bundleN,
            bundleSpacingMeters: bundleSp,
            isGroundWire: false,
            phase: pName,
          });
          phaseIdx++;
        }
      } else {
        const isVert = shortDefn.includes("vert");
        const isDelta = shortDefn.includes("delta");
        const isSingle = shortDefn.includes("tower_1") || ncParam === 1;
        const coords: { x: number; y: number }[] = isSingle
          ? [{ x: towerX, y: towerY }]
          : isVert
            ? [
                { x: towerX, y: towerY },
                { x: towerX, y: towerY + vertSpacing },
                { x: towerX, y: towerY + 2 * vertSpacing },
              ]
            : isDelta
              ? [
                  { x: towerX - phaseSpacing, y: towerY },
                  { x: towerX, y: towerY + vertSpacing },
                  { x: towerX + phaseSpacing, y: towerY },
                ]
              : [
                  { x: towerX - phaseSpacing, y: towerY },
                  { x: towerX, y: towerY },
                  { x: towerX + phaseSpacing, y: towerY },
                ];

        for (const pt of coords) {
          const pName = normalizePhase(undefined, phaseIdx);
          conductors.push({
            id: `PHASE_${pName}`,
            name: strParam(cp, ["CName", "TName"]),
            xMeters: pt.x,
            yMeters: pt.y,
            sagMeters: sagC,
            radiusMeters: radC > 0 ? radC : DEFAULT_PHASE_RADIUS_M,
            rDcOhmPerKm: rdcC > 0 ? rdcC : DEFAULT_PHASE_RDC_OHM_KM,
            relativePermeability: permC,
            subConductorCount: bundleN,
            bundleSpacingMeters: bundleSp,
            isGroundWire: false,
            phase: pName,
          });
          phaseIdx++;
        }
      }

      // Ground wires on tower component
      const radG = numParam(cp, ["RadiusG", "RadiusG1"]) ?? DEFAULT_GROUND_RADIUS_M;
      const rdcG = numParam(cp, ["DCResG", "DCResG1"]) ?? DEFAULT_GROUND_RDC_OHM_KM;
      const sagG = numParam(cp, ["SAGG"]) ?? sagC;
      const permG = numParam(cp, ["PERMG"]) ?? 1.0;

      const explicitGnd: { x: number; y: number }[] = [];
      for (let k = 1; k <= 4; k++) {
        const xgk = numParam(cp, [`XG${k}`, `xg${k}`]);
        const ygk = numParam(cp, [`YG${k}`, `yg${k}`]);
        if (xgk !== undefined && ygk !== undefined) {
          explicitGnd.push({ x: xgk, y: ygk });
        }
      }

      if (explicitGnd.length > 0) {
        const ng = numParam(cp, ["NG", "ng"]) ?? explicitGnd.length;
        const count = Math.min(explicitGnd.length, Math.max(0, Math.round(ng)));
        for (let k = 0; k < count; k++) {
          const pt = explicitGnd[k]!;
          groundIdx++;
          conductors.push({
            id: `SHIELD_${groundIdx}`,
            xMeters: pt.x,
            yMeters: pt.y,
            sagMeters: sagG,
            radiusMeters: radG > 0 ? radG : DEFAULT_GROUND_RADIUS_M,
            rDcOhmPerKm: rdcG > 0 ? rdcG : DEFAULT_GROUND_RDC_OHM_KM,
            relativePermeability: permG,
            isGroundWire: true,
          });
        }
      } else {
        const xg = numParam(cp, ["XG", "xg"]);
        const ygRaw = numParam(cp, ["YG", "yg"]);
        const ngParam = numParam(cp, ["NG", "ng"]);
        const ng =
          ngParam !== undefined ? Math.max(0, Math.round(ngParam)) : xg !== undefined || ygRaw !== undefined ? 2 : 0;
        if (ng > 0) {
          const xOffset = xg ?? 6.5;
          const yVal = ygRaw ?? 10.0;
          const yAbs = yVal < towerY ? towerY + yVal : yVal;
          if (ng === 1) {
            groundIdx++;
            conductors.push({
              id: `SHIELD_${groundIdx}`,
              xMeters: towerX,
              yMeters: yAbs,
              sagMeters: sagG,
              radiusMeters: radG > 0 ? radG : DEFAULT_GROUND_RADIUS_M,
              rDcOhmPerKm: rdcG > 0 ? rdcG : DEFAULT_GROUND_RDC_OHM_KM,
              relativePermeability: permG,
              isGroundWire: true,
            });
          } else {
            for (const sign of [-1, 1]) {
              groundIdx++;
              conductors.push({
                id: `SHIELD_${groundIdx}`,
                xMeters: towerX + sign * xOffset,
                yMeters: yAbs,
                sagMeters: sagG,
                radiusMeters: radG > 0 ? radG : DEFAULT_GROUND_RADIUS_M,
                rDcOhmPerKm: rdcG > 0 ? rdcG : DEFAULT_GROUND_RDC_OHM_KM,
                relativePermeability: permG,
                isGroundWire: true,
              });
            }
          }
        }
      }
      continue;
    }

    if (isConductorCmp) {
      const xRaw = numParam(cp, ["X", "x", "xMeters", "XC"]);
      const yRaw = numParam(cp, ["Y", "y", "Height", "height", "H", "yMeters", "YC"]);
      const sagRaw = numParam(cp, ["Sag", "sag", "SAGC", "SAGG", "sagMeters"]);
      const radRaw = numParam(cp, [
        "Radius",
        "radius",
        "RadiusC",
        "RadiusG",
        "r_cond",
        "conductor_radius",
        "radiusMeters",
      ]);
      const rdcRaw = numParam(cp, ["Rdc", "rdc", "R_dc", "DCResC", "DCResG", "rDcOhmPerKm", "R"]);
      const bundleRaw = numParam(cp, ["Bundle", "bundle", "N_bundle", "bundle_count", "NCondB", "subConductorCount"]);
      const bundleSpRaw = numParam(cp, ["BundleSpacing", "bundle_spacing", "d_bundle", "BSP", "bundleSpacingMeters"]);
      const permRaw = numParam(cp, ["Perm", "PERMC", "PERMG", "relativePermeability"]);
      const phaseRaw = lookupParam(cp, ["Phase", "phase"]);
      const cmpName = strParam(cp, ["Name", "name", "CName", "GName"]) ?? attr(cmp, "name");

      if (isGroundWireCmp) {
        groundIdx++;
        conductors.push({
          id: attr(cmp, "id") ?? `SHIELD_${groundIdx}`,
          name: cmpName,
          xMeters: xRaw ?? (groundIdx === 1 ? -6.5 : 6.5),
          yMeters: yRaw ?? 30.0,
          sagMeters: sagRaw ?? 0.0,
          radiusMeters: radRaw && radRaw > 0 ? radRaw : DEFAULT_GROUND_RADIUS_M,
          rDcOhmPerKm: rdcRaw && rdcRaw > 0 ? rdcRaw : DEFAULT_GROUND_RDC_OHM_KM,
          relativePermeability: permRaw ?? 1.0,
          isGroundWire: true,
        });
      } else {
        const phase = normalizePhase(phaseRaw, phaseIdx);
        // If X was not specified, assign clean horizontal defaults so phases never overlap at (0, y)
        const defaultX =
          phaseIdx === 0 ? -DEFAULT_SPACING_M : phaseIdx === 1 ? 0.0 : (phaseIdx - 1) * DEFAULT_SPACING_M;
        conductors.push({
          id: attr(cmp, "id") ?? `PHASE_${phase}`,
          name: cmpName,
          xMeters: xRaw ?? defaultX,
          yMeters: yRaw ?? DEFAULT_HEIGHT_M,
          sagMeters: sagRaw ?? 0.0,
          radiusMeters: radRaw && radRaw > 0 ? radRaw : DEFAULT_PHASE_RADIUS_M,
          rDcOhmPerKm: rdcRaw && rdcRaw > 0 ? rdcRaw : DEFAULT_PHASE_RDC_OHM_KM,
          relativePermeability: permRaw ?? 1.0,
          subConductorCount: bundleRaw !== undefined ? Math.max(1, Math.round(bundleRaw)) : 1,
          bundleSpacingMeters: bundleSpRaw && bundleSpRaw > 0 ? bundleSpRaw : DEFAULT_BUNDLE_SPACING_M,
          isGroundWire: false,
          phase,
        });
        phaseIdx++;
      }
    }
  }

  // Fallback: synthesize a physically valid 3-phase horizontal tower when partial/empty geometry is given
  const phaseConductors = conductors.filter((c) => !c.isGroundWire);
  if (phaseConductors.length === 0) {
    const hTower =
      numParam(mergedParams, ["tower_height", "conductor_height", "height", "H_tower", "Y", "y"]) ?? DEFAULT_HEIGHT_M;
    const dSpace = numParam(mergedParams, ["phase_spacing", "spacing", "D_ab", "XC"]) ?? DEFAULT_SPACING_M;
    const rCond = numParam(mergedParams, ["conductor_radius", "r_cond", "Radius", "RadiusC"]) ?? DEFAULT_PHASE_RADIUS_M;
    const rDc = numParam(mergedParams, ["Rdc", "rdc", "DCResC", "R"]) ?? DEFAULT_PHASE_RDC_OHM_KM;
    const sag = numParam(mergedParams, ["Sag", "sag", "SAGC"]) ?? DEFAULT_SAG_M;
    const nBundle = Math.max(
      1,
      Math.round(numParam(mergedParams, ["Bundle", "N_bundle", "bundle_count", "NCondB"]) ?? 1),
    );
    const dBundle =
      numParam(mergedParams, ["BundleSpacing", "bundle_spacing", "d_bundle", "BSP"]) ?? DEFAULT_BUNDLE_SPACING_M;

    const phases: Array<{ label: string; x: number }> = [
      { label: "A", x: -dSpace },
      { label: "B", x: 0.0 },
      { label: "C", x: dSpace },
    ];
    for (const ph of phases) {
      conductors.push({
        id: `PHASE_${ph.label}`,
        xMeters: ph.x,
        yMeters: hTower,
        sagMeters: sag,
        radiusMeters: rCond > 0 ? rCond : DEFAULT_PHASE_RADIUS_M,
        rDcOhmPerKm: rDc > 0 ? rDc : DEFAULT_PHASE_RDC_OHM_KM,
        subConductorCount: nBundle,
        bundleSpacingMeters: dBundle > 0 ? dBundle : DEFAULT_BUNDLE_SPACING_M,
        isGroundWire: false,
        phase: ph.label,
      });
    }
  }

  // Ensure every conductor has strictly positive effective height above ground (> 2/3*sag)
  // and distinct (x, effHeight) positions so electrostatic matrix P is well-conditioned.
  const seenPos = new Set<string>();
  for (const c of conductors) {
    const sag = Math.max(0, c.sagMeters ?? 0);
    if (c.yMeters - (2.0 / 3.0) * sag < 1.0) {
      c.yMeters = (2.0 / 3.0) * sag + 1.0;
    }
    let key = `${c.xMeters.toFixed(4)}:${c.yMeters.toFixed(4)}`;
    while (seenPos.has(key)) {
      c.xMeters += c.isGroundWire ? 2.0 : DEFAULT_SPACING_M;
      key = `${c.xMeters.toFixed(4)}:${c.yMeters.toFixed(4)}`;
    }
    seenPos.add(key);
  }

  const safeRho = earthRho > 0 ? earthRho : 100.0;
  return {
    tower: {
      name,
      earthResistivityOhmMeter: safeRho,
      conductors,
    },
    earthRho: safeRho,
    mergedParams,
  };
}

/**
 * Parses a PSCAD `<Definition classid="TLineDefn" ...>` XML element into `PscxTLineDefn`.
 * Returns `undefined` when `defEl` is not a `TLineDefn` definition.
 */
export function parseTLineDefnElement(defEl: XmlElement): PscxTLineDefn | undefined {
  if (defEl.name.toLowerCase() !== "definition") return undefined;
  const classId = attr(defEl, "classid")?.toLowerCase();
  if (classId !== undefined && classId !== "tlinedefn") return undefined;

  const defParams = collectParams(defEl, true);
  const components = findComponentNodes(defEl);
  const childDefns = components
    .map((c) => (attr(c, "defn") ?? attr(c, "name") ?? attr(c, "classid") ?? "").toLowerCase())
    .filter((s) => s.length > 0);

  const name = attr(defEl, "name") ?? strParam(defParams, ["Name", "TName", "line_name"]) ?? "TLine";
  const id = attr(defEl, "id");

  const { tower, earthRho, mergedParams } = extractTowerGeometry(name, defParams, components);

  const lengthKmRaw = numParam(mergedParams, ["Length", "length", "Len", "len", "line_length", "LL"]);
  const lengthKm = lengthKmRaw !== undefined && lengthKmRaw > 0 ? lengthKmRaw : 100.0;

  const freqRaw = numParam(mergedParams, ["frequency", "Frequency", "freq", "Freq", "F", "f_base", "F0", "FLT"]);
  const frequencyHz = freqRaw !== undefined && freqRaw > 0 ? freqRaw : 60.0;

  const modelStr = strParam(mergedParams, ["model_type", "modelType", "model", "Model", "LineModel"]);
  const modelKind = normalizeModelKind(modelStr, childDefns, "bergeron");

  return {
    kind: "tline",
    ...(id !== undefined ? { id } : {}),
    name,
    lengthKm,
    frequencyHz,
    modelKind,
    earthResistivityOhmMeter: earthRho,
    tower,
    rawParameters: mergedParams,
  };
}

// ============================================================================
// CableDefn XML Parser
// ============================================================================

/**
 * Parses a PSCAD `<Definition classid="CableDefn" ...>` XML element into `PscxCableDefn`.
 * Returns `undefined` when `defEl` is not a `CableDefn` definition.
 */
export function parseCableDefnElement(defEl: XmlElement): PscxCableDefn | undefined {
  if (defEl.name.toLowerCase() !== "definition") return undefined;
  const classId = attr(defEl, "classid")?.toLowerCase();
  if (classId !== undefined && classId !== "cabledefn") return undefined;

  const defParams = collectParams(defEl, true);
  const components = findComponentNodes(defEl);
  const mergedParams: Record<string, string | number> = { ...defParams };
  const childDefns: string[] = [];

  for (const cmp of components) {
    const d = (attr(cmp, "defn") ?? attr(cmp, "name") ?? attr(cmp, "classid") ?? "").toLowerCase();
    if (d) childDefns.push(d);
    const cp = collectParams(cmp, false);
    for (const [k, v] of Object.entries(cp)) {
      if (!(k in mergedParams)) mergedParams[k] = v;
    }
  }

  const name = attr(defEl, "name") ?? strParam(mergedParams, ["Name", "name", "cable_name"]) ?? "Cable";
  const id = attr(defEl, "id");

  const lengthKmRaw = numParam(mergedParams, ["Length", "length", "Len", "len", "line_length", "LL"]);
  const lengthKm = lengthKmRaw !== undefined && lengthKmRaw > 0 ? lengthKmRaw : 10.0;

  const freqRaw = numParam(mergedParams, ["frequency", "Frequency", "freq", "Freq", "F", "f_base", "F0", "FLT"]);
  const frequencyHz = freqRaw !== undefined && freqRaw > 0 ? freqRaw : 60.0;

  const modelStr = strParam(mergedParams, ["model_type", "modelType", "model", "Model", "CableModel"]);
  const modelKind = normalizeModelKind(modelStr, childDefns, "fdpm");

  const earthRhoRaw = numParam(mergedParams, [
    "Rho",
    "rho",
    "rho_soil",
    "soil_resistivity",
    "earthResistivity",
    "GRRES",
  ]);
  const earthResistivityOhmMeter = earthRhoRaw !== undefined && earthRhoRaw > 0 ? earthRhoRaw : 100.0;

  const depthRaw = numParam(mergedParams, ["burialDepthMeters", "burial_depth", "burialDepth", "Depth", "depth", "Y"]);
  const burialDepthMeters = depthRaw !== undefined && Math.abs(depthRaw) > 0 ? Math.abs(depthRaw) : 1.2;

  // Support both explicit semantic keys and PSCAD Cable_Coax radial layer keys (R1..R5).
  // In PSCAD Cable_Coax: R1=inner hollow radius, R2=core outer, R3=insulation outer, R4=sheath outer, R5=jacket outer.
  const r2Coax = numParam(mergedParams, ["R2"]);
  const r3Coax = numParam(mergedParams, ["R3"]);
  const r4Coax = numParam(mergedParams, ["R4"]);
  const r5Coax = numParam(mergedParams, ["R5"]);
  const isCoaxLayered = r3Coax !== undefined && r2Coax !== undefined && r3Coax > r2Coax;

  const coreRadiusRaw =
    numParam(mergedParams, ["coreRadiusMeters", "core_radius", "coreRadius", "r_core"]) ??
    (isCoaxLayered ? r2Coax : numParam(mergedParams, ["r1", "R2"]));
  const coreRadiusMeters = coreRadiusRaw !== undefined && coreRadiusRaw > 0 ? coreRadiusRaw : 0.018;

  const insRadiusRaw =
    numParam(mergedParams, ["insulationRadiusMeters", "insulation_radius", "insulationRadius", "r_ins"]) ??
    (isCoaxLayered ? r3Coax : numParam(mergedParams, ["r2", "R3"]));
  const insulationRadiusMeters = Math.max(
    coreRadiusMeters * 1.1,
    insRadiusRaw !== undefined && insRadiusRaw > 0 ? insRadiusRaw : 0.038,
  );

  const sheathRadiusRaw =
    numParam(mergedParams, ["sheathRadiusMeters", "sheath_radius", "sheathRadius", "r_sheath"]) ??
    (isCoaxLayered ? r4Coax : numParam(mergedParams, ["R4", "r3"]));
  const sheathRadiusMeters = Math.max(
    insulationRadiusMeters * 1.02,
    sheathRadiusRaw !== undefined && sheathRadiusRaw > 0 ? sheathRadiusRaw : insulationRadiusMeters + 0.004,
  );

  const jacketRadiusRaw =
    numParam(mergedParams, ["jacketRadiusMeters", "jacket_radius", "jacketRadius", "r_jacket"]) ??
    (isCoaxLayered ? r5Coax : numParam(mergedParams, ["R5", "r4"]));
  const jacketRadiusMeters = Math.max(
    sheathRadiusMeters * 1.02,
    jacketRadiusRaw !== undefined && jacketRadiusRaw > 0 ? jacketRadiusRaw : sheathRadiusMeters + 0.004,
  );

  // Core DC resistance: explicit Ohm/km or derived from RHOC (Ohm*m)
  const coreInnerR = isCoaxLayered ? Math.max(0, numParam(mergedParams, ["R1"]) ?? 0) : 0;
  const rhoCore = numParam(mergedParams, ["RHOC", "rho_core"]);
  const derivedCoreRdc =
    rhoCore !== undefined && rhoCore > 0
      ? (rhoCore / (Math.PI * Math.max(1e-8, coreRadiusMeters * coreRadiusMeters - coreInnerR * coreInnerR))) * 1000.0
      : undefined;
  const coreRdcRaw =
    numParam(mergedParams, ["coreRdcOhmPerKm", "core_rdc", "coreRdc", "Rdc_core", "DCResC"]) ?? derivedCoreRdc;
  const coreRdcOhmPerKm = coreRdcRaw !== undefined && coreRdcRaw > 0 ? coreRdcRaw : 0.028;

  // Sheath DC resistance: explicit Ohm/km or derived from RHOS (Ohm*m)
  const rhoSheath = numParam(mergedParams, ["RHOS", "rho_sheath"]);
  const sheathArea =
    Math.PI * Math.max(1e-8, sheathRadiusMeters * sheathRadiusMeters - insulationRadiusMeters * insulationRadiusMeters);
  const derivedSheathRdc = rhoSheath !== undefined && rhoSheath > 0 ? (rhoSheath / sheathArea) * 1000.0 : undefined;
  const sheathRdcRaw =
    numParam(mergedParams, ["sheathRdcOhmPerKm", "sheath_rdc", "sheathRdc", "Rdc_sheath", "DCResS"]) ??
    derivedSheathRdc;
  const sheathRdcOhmPerKm = sheathRdcRaw !== undefined && sheathRdcRaw > 0 ? sheathRdcRaw : 0.25;

  const corePermRaw = numParam(mergedParams, ["coreRelativePermeability", "core_perm", "PERMC"]);
  const insEpsRaw = numParam(mergedParams, ["insulationRelativePermittivity", "insulation_eps_r", "eps_r", "EPS1"]);
  const jacketEpsRaw = numParam(mergedParams, ["jacketRelativePermittivity", "jacket_eps_r", "EPS2"]);

  const cable: CableGeometry = {
    name,
    earthResistivityOhmMeter,
    burialDepthMeters,
    coreRadiusMeters,
    coreRdcOhmPerKm,
    coreRelativePermeability: corePermRaw !== undefined && corePermRaw > 0 ? corePermRaw : 1.0,
    insulationRadiusMeters,
    insulationRelativePermittivity: insEpsRaw !== undefined && insEpsRaw >= 1.0 ? insEpsRaw : 2.3,
    sheathRadiusMeters,
    sheathRdcOhmPerKm,
    jacketRadiusMeters,
    jacketRelativePermittivity: jacketEpsRaw !== undefined && jacketEpsRaw >= 1.0 ? jacketEpsRaw : 2.5,
  };

  return {
    kind: "cable",
    ...(id !== undefined ? { id } : {}),
    name,
    lengthKm,
    frequencyHz,
    modelKind,
    cable,
    rawParameters: mergedParams,
  };
}

// ============================================================================
// .tli / .tlo Line Constants File Parser
// ============================================================================

function convertLengthToKm(val: number, unit: string | undefined): number {
  const u = (unit ?? "km").toLowerCase();
  if (u === "m" || u === "meter" || u === "meters") return val / 1000.0;
  if (u === "mi" || u === "mile" || u === "miles") return val * 1.609344;
  return val;
}

function convertTimeToSec(val: number, unit: string | undefined): number {
  const u = (unit ?? "s").toLowerCase();
  if (u === "ms" || u === "msec") return val * 1e-3;
  if (u === "us" || u === "usec" || u === "µs") return val * 1e-6;
  return val;
}

function convertVelToKmPerSec(val: number, unit: string | undefined): number {
  const u = (unit ?? "km/s").toLowerCase();
  if (u === "m/s") return val / 1000.0;
  return val;
}

function convertImpedancePerKm(val: number, unit: string | undefined): number {
  const u = (unit ?? "ohm/km").toLowerCase();
  if (u === "ohm/m" || u === "ohms/m") return val * 1000.0;
  return val;
}

function convertSusceptanceToMicroSPerKm(val: number, unit: string | undefined): number {
  const u = (unit ?? "us/km").toLowerCase();
  if (u === "s/m" || u === "mho/m") return val * 1e9;
  if (u === "s/km" || u === "mho/km") return val * 1e6;
  if (u === "us/m" || u === "umho/m" || u === "µs/m") return val * 1e3;
  return val;
}

function convertInductanceToHPerKm(val: number, unit: string | undefined): number {
  const u = (unit ?? "h/km").toLowerCase();
  if (u === "mh/km") return val * 1e-3;
  if (u === "uh/km" || u === "µh/km") return val * 1e-6;
  if (u === "h/m") return val * 1000.0;
  if (u === "mh/m") return val;
  return val;
}

function convertCapacitanceToFPerKm(val: number, unit: string | undefined): number {
  const u = (unit ?? "f/km").toLowerCase();
  if (u === "uf/km" || u === "µf/km") return val * 1e-6;
  if (u === "nf/km") return val * 1e-9;
  if (u === "pf/km") return val * 1e-12;
  if (u === "f/m") return val * 1000.0;
  if (u === "uf/m" || u === "µf/m") return val * 1e-3;
  return val;
}

function convertAlphaToPerKm(val: number, unit: string | undefined): number {
  const u = (unit ?? "1/km").toLowerCase();
  if (u === "db/km") return val / 8.685889638;
  if (u === "1/m" || u === "np/m") return val * 1000.0;
  return val;
}

function parseNumberList(raw: string): number[] {
  return raw
    .replace(/[[\]()]/g, " ")
    .split(/[\s,;]+/)
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
}

/**
 * Parses PSCAD Line Constants Program `.tli` (input) or `.tlo` (output) text content.
 * Extracts line length, frequency, travel time `tau`, surge impedance `Zc`,
 * sequence `R1/X1/B1` and `R0/X0/B0`, propagation constants, conductor rows, and
 * pole-residue vector-fit sections when present.
 */
export function parseTliTloFile(content: string): ParsedTliTloConstants {
  const result: ParsedTliTloConstants = {
    format: "unknown",
  };

  type Section = "general" | "pos" | "zero" | "prop" | "poles_yc" | "poles_h" | "cond" | "ground";
  let section: Section = "general";

  let hasTloSignals = false;
  let hasTliSignals = false;

  const poleEntries: TliTloPoleResidue[] = [];
  const polesList: number[] = [];
  const residuesList: number[] = [];
  const propPolesList: number[] = [];
  const propResiduesList: number[] = [];
  let fitD0: number | undefined;
  let propD0: number | undefined;
  const conductors: ConductorGeometry[] = [];

  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Strip inline comments starting with ! or # (keep ! header cues for format detection)
    if (trimmed.startsWith("!") || trimmed.startsWith("#") || trimmed.startsWith("//")) {
      const lowerComment = trimmed.toLowerCase();
      if (lowerComment.includes("line constants output") || lowerComment.includes(".tlo")) hasTloSignals = true;
      if (lowerComment.includes("line constants input") || lowerComment.includes(".tli")) hasTliSignals = true;
      continue;
    }

    const clean = trimmed.replace(/\s*[!#].*$/, "").trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();

    // Section classification
    if (lower.includes("positive sequence") || lower.includes("pos. seq") || lower.includes("positive-sequence")) {
      section = "pos";
      hasTloSignals = true;
      continue;
    }
    if (lower.includes("zero sequence") || lower.includes("zero seq") || lower.includes("zero-sequence")) {
      section = "zero";
      hasTloSignals = true;
      continue;
    }
    if (
      lower.includes("propagation constant") ||
      lower.startsWith("gamma") ||
      lower.includes("propagation parameters")
    ) {
      section = "prop";
      hasTloSignals = true;
      // Do not `continue` if the same line also has key=value pairs like `Propagation Constant: alpha=...`
      if (!clean.includes("=") && !clean.match(/alpha|beta|gamma\s*[:=]/i)) continue;
    }
    if (
      lower.includes("pole-residue") ||
      lower.includes("pole residue") ||
      lower.includes("vector fit") ||
      lower.includes("rational fit") ||
      lower.includes("characteristic admittance") ||
      lower.includes("propagation function")
    ) {
      if (lower.includes("propagation") || lower.includes("h(s)")) {
        section = "poles_h";
      } else {
        section = "poles_yc";
      }
      hasTloSignals = true;
      if (!clean.includes("=") && !/\d/.test(clean.replace(/h\(s\)|yc\(s\)/gi, ""))) continue;
    }
    if (lower.startsWith("conductors") || lower.startsWith("phase conductors")) {
      section = "cond";
      hasTliSignals = true;
      continue;
    }
    if (lower.startsWith("ground wires") || lower.startsWith("shield wires")) {
      section = "ground";
      hasTliSignals = true;
      continue;
    }
    if (lower.startsWith("line summary") || lower.startsWith("line constants input")) {
      section = "general";
      hasTliSignals = true;
      continue;
    }
    if (lower.startsWith("line constants output")) {
      section = "general";
      hasTloSignals = true;
      continue;
    }

    // Check array-style poles / residues lines: e.g. "Poles = [-10, -200]"
    const arrayMatch = clean.match(
      /^(poles|residues|h_poles|h_residues|prop_poles|prop_residues)\s*[:=]\s*(\[[^\]]+\])/i,
    );
    if (arrayMatch) {
      hasTloSignals = true;
      const key = arrayMatch[1]!.toLowerCase();
      const nums = parseNumberList(arrayMatch[2]!);
      if (key === "poles") {
        if (section === "poles_h") propPolesList.push(...nums);
        else polesList.push(...nums);
      } else if (key === "residues") {
        if (section === "poles_h") propResiduesList.push(...nums);
        else residuesList.push(...nums);
      } else if (key === "h_poles" || key === "prop_poles") {
        propPolesList.push(...nums);
      } else if (key === "h_residues" || key === "prop_residues") {
        propResiduesList.push(...nums);
      }
      continue;
    }

    // Check named pole/residue row: "Pole 1: a = -12.5, c = 0.00021" or "Pole = -12.5  Residue = 2.1e-4"
    const namedPoleMatch = clean.match(
      /pole(?:\s+\d+)?\s*[:=]?\s*(?:a\s*=\s*)?([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?).*?residue\s*[:=]?\s*(?:c\s*=\s*)?([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/i,
    );
    if (namedPoleMatch) {
      hasTloSignals = true;
      const p = Number(namedPoleMatch[1]);
      const r = Number(namedPoleMatch[2]);
      if (Number.isFinite(p) && Number.isFinite(r)) {
        if (section === "poles_h") {
          propPolesList.push(p);
          propResiduesList.push(r);
        } else {
          polesList.push(p);
          residuesList.push(r);
          poleEntries.push({ pole: p, residue: r });
        }
      }
      continue;
    }

    // Check numeric table rows in pole-residue section (skip column headers)
    if (section === "poles_yc" || section === "poles_h") {
      if (/^[-+]?\d/.test(clean) && !clean.includes("=")) {
        const rawNums = clean
          .split(/[\s,;]+/)
          .map(Number)
          .filter(Number.isFinite);
        // Strip optional 1-based row index column when 3 or 5 columns are present (e.g. "1  -12.5  2.1e-4")
        const nums =
          (rawNums.length === 3 || rawNums.length === 5) &&
          Number.isInteger(rawNums[0]) &&
          rawNums[0]! >= 1 &&
          rawNums[1]! < 0
            ? rawNums.slice(1)
            : rawNums;
        if (nums.length >= 2) {
          hasTloSignals = true;
          if (nums.length >= 4) {
            const entry: TliTloPoleResidue = {
              pole: nums[0]!,
              poleImag: nums[1]!,
              residue: nums[2]!,
              residueImag: nums[3]!,
            };
            if (section === "poles_h") {
              propPolesList.push(nums[0]!);
              propResiduesList.push(nums[2]!);
            } else {
              poleEntries.push(entry);
              polesList.push(nums[0]!);
              residuesList.push(nums[2]!);
            }
          } else {
            const p = nums[0]!;
            const r = nums[1]!;
            if (section === "poles_h") {
              propPolesList.push(p);
              propResiduesList.push(r);
            } else {
              poleEntries.push({ pole: p, residue: r });
              polesList.push(p);
              residuesList.push(r);
            }
          }
          continue;
        }
      }
    }

    // Check numeric conductor table rows in .tli conductor / ground sections
    if ((section === "cond" || section === "ground") && /^[-+]?\d/.test(clean) && !clean.includes("=")) {
      const tokens = clean.split(/[\s,;]+/);
      const nums = tokens.map(Number);
      if (nums.length >= 4 && nums.slice(0, 4).every(Number.isFinite)) {
        const idx = conductors.length;
        const isGnd = section === "ground";
        conductors.push({
          id: isGnd ? `SHIELD_${idx + 1}` : `PHASE_${normalizePhase(tokens[6], idx)}`,
          xMeters: nums[0]!,
          yMeters: nums[1]!,
          radiusMeters: nums[2]!,
          rDcOhmPerKm: nums[3]!,
          sagMeters: Number.isFinite(nums[4]) ? nums[4]! : 0.0,
          subConductorCount: Number.isFinite(nums[5]) && nums[5]! >= 1 ? Math.round(nums[5]!) : 1,
          isGroundWire: isGnd,
          ...(isGnd ? {} : { phase: normalizePhase(tokens[6], idx) }),
        });
        continue;
      }
    }

    // Complex gamma assignment: e.g. "gamma = 0.00012 + j*0.00128" or "Gamma1 = 0.0001 + j0.0012"
    const gammaMatch = clean.match(
      /\b(gamma|gamma1|gamma0)\s*[:=]\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)\s*([+-])\s*(?:j\*?|i\*?)?([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)(?:\s*(1\/km|1\/m))?/i,
    );
    if (gammaMatch) {
      hasTloSignals = true;
      const gName = gammaMatch[1]!.toLowerCase();
      const reVal = Number(gammaMatch[2]);
      const sign = gammaMatch[3] === "-" ? -1 : 1;
      const imVal = sign * Number(gammaMatch[4]);
      const unit = gammaMatch[5];
      const scale = unit?.toLowerCase() === "1/m" ? 1000.0 : 1.0;
      result.propagationConstant ??= {};
      if (gName === "gamma0" || section === "zero") {
        result.propagationConstant.alpha0PerKm = reVal * scale;
        result.propagationConstant.beta0RadPerKm = imVal * scale;
      } else {
        result.propagationConstant.alphaPerKm = reVal * scale;
        result.propagationConstant.betaRadPerKm = imVal * scale;
      }
      continue;
    }

    // String assignments: Line Name, Model Type
    const nameMatch = clean.match(/^(?:line\s*name|name)\s*[:=]\s*(.+)$/i);
    if (nameMatch) {
      result.name = nameMatch[1]!.trim().replace(/^["']|["']$/g, "");
      continue;
    }
    const modelMatch = clean.match(/^(?:line\s*model|model\s*type|model)\s*[:=]\s*(.+)$/i);
    if (modelMatch) {
      result.modelKind = normalizeModelKind(modelMatch[1]!.trim(), [], "bergeron");
      continue;
    }

    // Extract one or more "KEY (=|:) NUMBER [UNIT]" pairs per line.
    // The lookahead prevents consuming the next KEY in multi-pair lines without units.
    const kvRegex =
      /([A-Za-z_][A-Za-z0-9_. ]*?)\s*[:=]\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)(?:\s+(1\/[A-Za-z]+|[A-Za-zµ/%][A-Za-z0-9_/*µ-]*)(?![A-Za-z0-9_/*µ-])(?!\s*[:=]))?/g;
    let match: RegExpExecArray | null;
    while ((match = kvRegex.exec(clean)) !== null) {
      const rawKey = match[1]!.trim();
      const val = Number(match[2]);
      const unit = match[3]?.trim();
      if (!Number.isFinite(val)) continue;

      const k = rawKey.toLowerCase().replace(/[\s_-]+/g, "");

      if (k === "linelength" || k === "length" || k === "len") {
        result.lengthKm = convertLengthToKm(val, unit);
        hasTliSignals = true;
      } else if (k === "steadystatefrequency" || k === "frequency" || k === "freq" || k === "fbase") {
        const fUnit = unit?.toLowerCase();
        result.frequencyHz = fUnit === "khz" ? val * 1000.0 : val;
      } else if (
        k === "earthresistivity" ||
        k === "soilresistivity" ||
        k === "rho" ||
        k === "rhosoil" ||
        k === "grres"
      ) {
        result.earthResistivityOhmMeter = val;
        hasTliSignals = true;
      } else if (k === "traveltime" || k === "propagationdelay" || k === "tau" || k === "delay") {
        result.travelTimeSec = convertTimeToSec(val, unit);
        hasTloSignals = true;
      } else if (k === "velocity" || k === "propagationvelocity" || k === "vel") {
        result.velocityKmPerSec = convertVelToKmPerSec(val, unit);
        hasTloSignals = true;
      } else if (k === "surgeimpedance" || k === "characteristicimpedance" || k === "zc") {
        if (section === "zero") result.zeroSequenceSurgeImpedanceOhm = val;
        else result.surgeImpedanceOhm = val;
        hasTloSignals = true;
      } else if (k === "zc0" || k === "z0c") {
        result.zeroSequenceSurgeImpedanceOhm = val;
        hasTloSignals = true;
      } else if (k === "r1" || (k === "r" && section === "pos")) {
        result.r1OhmPerKm = convertImpedancePerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "x1" || (k === "x" && section === "pos")) {
        result.x1OhmPerKm = convertImpedancePerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "l1" || (k === "l" && section === "pos")) {
        result.l1HenryPerKm = convertInductanceToHPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "b1" || (k === "b" && section === "pos")) {
        result.b1MicroSiemensPerKm = convertSusceptanceToMicroSPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "c1" || (k === "c" && section === "pos")) {
        result.c1FaradPerKm = convertCapacitanceToFPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "r0" || (k === "r" && section === "zero")) {
        result.r0OhmPerKm = convertImpedancePerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "x0" || (k === "x" && section === "zero")) {
        result.x0OhmPerKm = convertImpedancePerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "l0" || (k === "l" && section === "zero")) {
        result.l0HenryPerKm = convertInductanceToHPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "b0" || (k === "b" && section === "zero")) {
        result.b0MicroSiemensPerKm = convertSusceptanceToMicroSPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "c0" || (k === "c" && section === "zero")) {
        result.c0FaradPerKm = convertCapacitanceToFPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "alpha" || k === "alpha1" || k === "attenuation") {
        result.propagationConstant ??= {};
        if (section === "zero") result.propagationConstant.alpha0PerKm = convertAlphaToPerKm(val, unit);
        else result.propagationConstant.alphaPerKm = convertAlphaToPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "alpha0") {
        result.propagationConstant ??= {};
        result.propagationConstant.alpha0PerKm = convertAlphaToPerKm(val, unit);
        hasTloSignals = true;
      } else if (k === "beta" || k === "beta1" || k === "phaseconstant") {
        result.propagationConstant ??= {};
        const scale = unit?.toLowerCase() === "rad/m" ? 1000.0 : 1.0;
        if (section === "zero") result.propagationConstant.beta0RadPerKm = val * scale;
        else result.propagationConstant.betaRadPerKm = val * scale;
        hasTloSignals = true;
      } else if (k === "beta0") {
        result.propagationConstant ??= {};
        const scale = unit?.toLowerCase() === "rad/m" ? 1000.0 : 1.0;
        result.propagationConstant.beta0RadPerKm = val * scale;
        hasTloSignals = true;
      } else if (k === "d0" || k === "directterm") {
        if (section === "poles_h") propD0 = val;
        else fitD0 = val;
        hasTloSignals = true;
      }
    }
  }

  // Derive missing sequence reactances / susceptances / velocity when L/C or length/tau are available
  const freq = result.frequencyHz ?? 60.0;
  const omega = 2.0 * Math.PI * freq;
  if (result.x1OhmPerKm === undefined && result.l1HenryPerKm !== undefined) {
    result.x1OhmPerKm = omega * result.l1HenryPerKm;
  }
  if (result.b1MicroSiemensPerKm === undefined && result.c1FaradPerKm !== undefined) {
    result.b1MicroSiemensPerKm = omega * result.c1FaradPerKm * 1e6;
  }
  if (result.x0OhmPerKm === undefined && result.l0HenryPerKm !== undefined) {
    result.x0OhmPerKm = omega * result.l0HenryPerKm;
  }
  if (result.b0MicroSiemensPerKm === undefined && result.c0FaradPerKm !== undefined) {
    result.b0MicroSiemensPerKm = omega * result.c0FaradPerKm * 1e6;
  }
  if (
    result.velocityKmPerSec === undefined &&
    result.lengthKm !== undefined &&
    result.travelTimeSec !== undefined &&
    result.travelTimeSec > 0
  ) {
    result.velocityKmPerSec = result.lengthKm / result.travelTimeSec;
  }

  if (fitD0 !== undefined || polesList.length > 0 || propPolesList.length > 0 || propD0 !== undefined) {
    result.rationalFit = {
      ...(fitD0 !== undefined ? { d0: fitD0 } : {}),
      poles: polesList,
      residues: residuesList,
      ...(poleEntries.length > 0 ? { entries: poleEntries } : {}),
      ...(propD0 !== undefined ? { propagationD0: propD0 } : {}),
      ...(propPolesList.length > 0 ? { propagationPoles: propPolesList } : {}),
      ...(propResiduesList.length > 0 ? { propagationResidues: propResiduesList } : {}),
    };
  }

  if (conductors.length > 0) {
    result.conductors = conductors;
  }

  if (hasTloSignals) {
    result.format = "tlo";
  } else if (hasTliSignals) {
    result.format = "tli";
  }

  return result;
}

// ============================================================================
// LineConstantsSolver Bridge
// ============================================================================

/**
 * Solves line or cable constants directly from a parsed `PscxTLineDefn` or `PscxCableDefn`
 * by delegating to `LineConstantsSolver`.
 */
export function solveTLineOrCableDefn(
  defn: PscxTLineDefn | PscxCableDefn,
  options?: { lengthKm?: number; frequencyHz?: number; numPoles?: number },
): LineConstantsResult {
  const lengthKm = options?.lengthKm ?? defn.lengthKm;
  const targetFreq = options?.frequencyHz ?? defn.frequencyHz;

  let frequenciesHz: number[] | undefined;
  if (targetFreq !== undefined && targetFreq > 0 && Math.abs(targetFreq - 60.0) >= 5.0) {
    const base = LineConstantsSolver.defaultFrequencies();
    if (!base.some((f) => Math.abs(f - targetFreq) < 1e-6)) {
      frequenciesHz = [...base, targetFreq].sort((a, b) => a - b);
    }
  }

  const solveOpts: LineConstantsOptions = {
    lengthKm,
    ...(options?.numPoles !== undefined ? { numPoles: options.numPoles } : {}),
    ...(frequenciesHz !== undefined ? { frequenciesHz } : {}),
  };

  if (defn.kind === "cable") {
    return LineConstantsSolver.solveCable(defn.cable, solveOpts);
  }
  return LineConstantsSolver.solveTower(defn.tower, solveOpts);
}
