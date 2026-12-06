// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — SimReady Industrial Asset Library, 6-DOF Robot IK & Rich OpenUSD Stage Exporter.
 *
 * Provides realistic multi-part PBR equipment prototypes for 10 industrial asset classes,
 * analytical 3-DOF arm + 3-DOF spherical wrist inverse kinematics for 6-DOF robots,
 * and rich `.usda` stage generation combining `exportTimeSampledFactoryUsda` with
 * SimReady machine prototypes, articulated robot joint `timeSamples`, and `UsdLux` lighting.
 */

import {
  exportTimeSampledFactoryUsda,
  type UsdInstancedBatch,
  type UsdTimeSampledTransform,
} from "./factory-usd-animator.js";
import { sanitizeUsdIdentifier } from "./usd-compiler.js";

export type SimReadyAssetKind =
  | "cnc-5axis"
  | "cnc-3axis"
  | "lpbf-printer"
  | "vacuum-furnace"
  | "injection-molder"
  | "stamping-press"
  | "smt-reflow"
  | "robot-6dof"
  | "agv-amr"
  | "conveyor-module";

export type SimReadySubComponentRole =
  | "base"
  | "enclosure"
  | "gantry"
  | "spindle"
  | "arm-link"
  | "status-beacon"
  | "safety-perimeter"
  | "conveyor-deck"
  | "wheel";

export type SimReadyPartGeometry = "cube" | "cylinder";

export interface SimReadySubComponent {
  readonly name: string;
  readonly role: SimReadySubComponentRole;
  readonly geometry: SimReadyPartGeometry;
  /** Local offset [x, y, z] in mm relative to asset ground center. */
  readonly offsetMm: readonly [number, number, number];
  /** Dimensions in mm: [widthX, depthY, heightZ] for cube; [diameterX, diameterY, heightZ] for cylinder. */
  readonly sizeMm: readonly [number, number, number];
  readonly albedoRgb: readonly [number, number, number];
  readonly metallic: number;
  readonly roughness: number;
  readonly emissiveRgb?: readonly [number, number, number] | undefined;
}

export interface SimReadyAssetDescriptor {
  readonly kind: SimReadyAssetKind;
  readonly label: string;
  readonly widthMm: number;
  readonly depthMm: number;
  readonly heightMm: number;
  readonly albedoRgb: readonly [number, number, number];
  readonly metallic: number;
  readonly roughness: number;
  readonly parts: readonly SimReadySubComponent[];
}

export interface Robot6DofPose {
  readonly jointAnglesDeg: readonly [number, number, number, number, number, number];
  readonly endEffectorMm: readonly [number, number, number];
  readonly phase01: number;
}

export interface RichFactoryStationPlacement {
  readonly stationId: string;
  readonly assetKind: SimReadyAssetKind;
  readonly positionMm: readonly [number, number, number];
  readonly rotationDegZ?: number | undefined;
}

export interface RichFactoryRobotCycle {
  readonly robotId: string;
  readonly baseMm: readonly [number, number, number];
  readonly pickMm: readonly [number, number, number];
  readonly placeMm: readonly [number, number, number];
  /** Number of time samples generated across durationSec (default: 13). */
  readonly sampleCount?: number | undefined;
  readonly assetKind?: SimReadyAssetKind | undefined;
}

export interface RichFactoryUsdInput {
  readonly stageName: string;
  readonly fps?: number | undefined;
  readonly durationSec: number;
  readonly stations?: readonly RichFactoryStationPlacement[] | undefined;
  readonly robots?: readonly RichFactoryRobotCycle[] | undefined;
  readonly animatedPrims?: readonly UsdTimeSampledTransform[] | undefined;
  readonly instancedBatches?: readonly UsdInstancedBatch[] | undefined;
  readonly includeStudioLighting?: boolean | undefined;
}

const MM_TO_METERS = 0.001;
const RAD_TO_DEG = 180 / Math.PI;
const DEG_TO_RAD = Math.PI / 180;

// Analytical 6-DOF industrial robot geometry (mm)
const ROBOT_SHOULDER_HEIGHT_MM = 450;
const ROBOT_UPPER_ARM_MM = 950;
const ROBOT_FOREARM_MM = 850;
const ROBOT_WRIST_FLANGE_MM = 150;
const ROBOT_TRANSIT_LIFT_MM = 320;

const COLOR_CAST_IRON: readonly [number, number, number] = [0.14, 0.16, 0.19];
const COLOR_SHEET_LIGHT: readonly [number, number, number] = [0.76, 0.79, 0.83];
const COLOR_SHEET_SLATE: readonly [number, number, number] = [0.22, 0.27, 0.34];
const COLOR_BRUSHED_STEEL: readonly [number, number, number] = [0.64, 0.68, 0.73];
const COLOR_DARK_CHROME: readonly [number, number, number] = [0.35, 0.38, 0.42];
const COLOR_SAFETY_YELLOW: readonly [number, number, number] = [0.95, 0.73, 0.08];
const COLOR_BEACON_GREEN: readonly [number, number, number] = [0.12, 0.88, 0.38];
const COLOR_ROBOT_ORANGE: readonly [number, number, number] = [0.92, 0.36, 0.09];
const COLOR_AGV_TEAL: readonly [number, number, number] = [0.11, 0.62, 0.74];
const COLOR_FURNACE_BLUE: readonly [number, number, number] = [0.2, 0.37, 0.58];
const COLOR_PRESS_RED: readonly [number, number, number] = [0.72, 0.18, 0.16];

function createBeaconPart(xMm: number, yMm: number, topZMm: number): SimReadySubComponent {
  return {
    name: "StatusBeacon",
    role: "status-beacon",
    geometry: "cylinder",
    offsetMm: [xMm, yMm, topZMm + 110],
    sizeMm: [90, 90, 220],
    albedoRgb: COLOR_BEACON_GREEN,
    metallic: 0.1,
    roughness: 0.2,
    emissiveRgb: [0.08, 0.65, 0.25],
  };
}

function createSafetyPerimeterPart(widthMm: number, depthMm: number): SimReadySubComponent {
  return {
    name: "SafetyPerimeter",
    role: "safety-perimeter",
    geometry: "cube",
    offsetMm: [0, 0, 15],
    sizeMm: [widthMm + 320, depthMm + 320, 30],
    albedoRgb: COLOR_SAFETY_YELLOW,
    metallic: 0.15,
    roughness: 0.55,
  };
}

export const SIMREADY_FACTORY_ASSETS: Record<SimReadyAssetKind, SimReadyAssetDescriptor> = {
  "cnc-5axis": {
    kind: "cnc-5axis",
    label: "5-Axis CNC Machining Center",
    widthMm: 3200,
    depthMm: 2400,
    heightMm: 2600,
    albedoRgb: COLOR_SHEET_SLATE,
    metallic: 0.65,
    roughness: 0.34,
    parts: [
      {
        name: "CastIronBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 250],
        sizeMm: [3100, 2300, 500],
        albedoRgb: COLOR_CAST_IRON,
        metallic: 0.78,
        roughness: 0.48,
      },
      {
        name: "MainEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [0, 0, 1450],
        sizeMm: [2950, 2150, 1900],
        albedoRgb: COLOR_SHEET_LIGHT,
        metallic: 0.45,
        roughness: 0.32,
      },
      {
        name: "BridgeGantry",
        role: "gantry",
        geometry: "cube",
        offsetMm: [0, -120, 2150],
        sizeMm: [2400, 620, 420],
        albedoRgb: COLOR_SHEET_SLATE,
        metallic: 0.72,
        roughness: 0.3,
      },
      {
        name: "HighSpeedSpindle",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [0, 0, 1650],
        sizeMm: [240, 240, 740],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.92,
        roughness: 0.18,
      },
      createBeaconPart(1320, -960, 2400),
      createSafetyPerimeterPart(3200, 2400),
    ],
  },
  "cnc-3axis": {
    kind: "cnc-3axis",
    label: "3-Axis Vertical Machining Center",
    widthMm: 2400,
    depthMm: 2000,
    heightMm: 2350,
    albedoRgb: COLOR_SHEET_LIGHT,
    metallic: 0.55,
    roughness: 0.36,
    parts: [
      {
        name: "MachineBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 240],
        sizeMm: [2300, 1900, 480],
        albedoRgb: COLOR_CAST_IRON,
        metallic: 0.75,
        roughness: 0.46,
      },
      {
        name: "CabinetEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [0, 0, 1340],
        sizeMm: [2200, 1800, 1720],
        albedoRgb: COLOR_SHEET_LIGHT,
        metallic: 0.42,
        roughness: 0.35,
      },
      {
        name: "ColumnGantry",
        role: "gantry",
        geometry: "cube",
        offsetMm: [0, 450, 1850],
        sizeMm: [900, 680, 920],
        albedoRgb: COLOR_SHEET_SLATE,
        metallic: 0.7,
        roughness: 0.34,
      },
      {
        name: "VerticalSpindle",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [0, 0, 1480],
        sizeMm: [200, 200, 640],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.9,
        roughness: 0.2,
      },
      createBeaconPart(980, -820, 2200),
      createSafetyPerimeterPart(2400, 2000),
    ],
  },
  "lpbf-printer": {
    kind: "lpbf-printer",
    label: "Laser Powder Bed Fusion Metal AM",
    widthMm: 1900,
    depthMm: 1600,
    heightMm: 2450,
    albedoRgb: [0.84, 0.86, 0.89],
    metallic: 0.5,
    roughness: 0.28,
    parts: [
      {
        name: "PowderBaseCabinet",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 320],
        sizeMm: [1820, 1520, 640],
        albedoRgb: COLOR_SHEET_SLATE,
        metallic: 0.6,
        roughness: 0.38,
      },
      {
        name: "InertChamberEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [0, 0, 1340],
        sizeMm: [1760, 1440, 1400],
        albedoRgb: [0.84, 0.86, 0.89],
        metallic: 0.45,
        roughness: 0.26,
      },
      {
        name: "LaserOpticsGantry",
        role: "gantry",
        geometry: "cube",
        offsetMm: [0, 0, 2220],
        sizeMm: [1200, 1050, 360],
        albedoRgb: COLOR_DARK_CHROME,
        metallic: 0.82,
        roughness: 0.24,
      },
      {
        name: "GalvoScannerHead",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [0, 0, 1940],
        sizeMm: [280, 280, 320],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.88,
        roughness: 0.2,
      },
      createBeaconPart(760, -640, 2400),
      createSafetyPerimeterPart(1900, 1600),
    ],
  },
  "vacuum-furnace": {
    kind: "vacuum-furnace",
    label: "Vacuum Heat-Treatment Furnace",
    widthMm: 2800,
    depthMm: 2200,
    heightMm: 2300,
    albedoRgb: COLOR_FURNACE_BLUE,
    metallic: 0.78,
    roughness: 0.3,
    parts: [
      {
        name: "SkidFrameBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 200],
        sizeMm: [2720, 2100, 400],
        albedoRgb: COLOR_CAST_IRON,
        metallic: 0.8,
        roughness: 0.45,
      },
      {
        name: "VacuumVesselChamber",
        role: "enclosure",
        geometry: "cylinder",
        offsetMm: [0, 0, 1250],
        sizeMm: [1650, 1650, 1700],
        albedoRgb: COLOR_FURNACE_BLUE,
        metallic: 0.82,
        roughness: 0.26,
      },
      {
        name: "QuenchPlenumGantry",
        role: "gantry",
        geometry: "cube",
        offsetMm: [-780, 0, 1550],
        sizeMm: [680, 1400, 1100],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.86,
        roughness: 0.28,
      },
      {
        name: "TurboPumpSpindle",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [820, 0, 920],
        sizeMm: [420, 420, 860],
        albedoRgb: COLOR_DARK_CHROME,
        metallic: 0.9,
        roughness: 0.22,
      },
      createBeaconPart(1100, -880, 2100),
      createSafetyPerimeterPart(2800, 2200),
    ],
  },
  "injection-molder": {
    kind: "injection-molder",
    label: "Electric Injection Molding Machine",
    widthMm: 4200,
    depthMm: 1600,
    heightMm: 2200,
    albedoRgb: [0.16, 0.48, 0.56],
    metallic: 0.62,
    roughness: 0.34,
    parts: [
      {
        name: "TieBarBedBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 320],
        sizeMm: [4100, 1450, 640],
        albedoRgb: COLOR_CAST_IRON,
        metallic: 0.76,
        roughness: 0.44,
      },
      {
        name: "ClampingSafetyEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [-650, 0, 1240],
        sizeMm: [2100, 1380, 1200],
        albedoRgb: [0.16, 0.48, 0.56],
        metallic: 0.55,
        roughness: 0.32,
      },
      {
        name: "HopperGantry",
        role: "gantry",
        geometry: "cylinder",
        offsetMm: [1150, 0, 1780],
        sizeMm: [620, 620, 760],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.88,
        roughness: 0.22,
      },
      {
        name: "InjectionBarrelSpindle",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [1050, 0, 1080],
        sizeMm: [280, 280, 1350],
        albedoRgb: COLOR_DARK_CHROME,
        metallic: 0.9,
        roughness: 0.24,
      },
      createBeaconPart(-1520, -640, 1840),
      createSafetyPerimeterPart(4200, 1600),
    ],
  },
  "stamping-press": {
    kind: "stamping-press",
    label: "Servo Stamping Press",
    widthMm: 2600,
    depthMm: 2100,
    heightMm: 3400,
    albedoRgb: COLOR_PRESS_RED,
    metallic: 0.68,
    roughness: 0.38,
    parts: [
      {
        name: "BolsterBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 420],
        sizeMm: [2500, 2000, 840],
        albedoRgb: COLOR_CAST_IRON,
        metallic: 0.82,
        roughness: 0.46,
      },
      {
        name: "SideFrameEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [0, 0, 1820],
        sizeMm: [2320, 1780, 1960],
        albedoRgb: COLOR_PRESS_RED,
        metallic: 0.55,
        roughness: 0.38,
      },
      {
        name: "CrownDriveGantry",
        role: "gantry",
        geometry: "cube",
        offsetMm: [0, 0, 3060],
        sizeMm: [2420, 1920, 680],
        albedoRgb: COLOR_SHEET_SLATE,
        metallic: 0.72,
        roughness: 0.32,
      },
      {
        name: "ServoRamSpindle",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [0, 0, 1860],
        sizeMm: [560, 560, 1120],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.92,
        roughness: 0.18,
      },
      createBeaconPart(1040, -840, 3400),
      createSafetyPerimeterPart(2600, 2100),
    ],
  },
  "smt-reflow": {
    kind: "smt-reflow",
    label: "Multi-Zone SMT Reflow Oven",
    widthMm: 4500,
    depthMm: 1450,
    heightMm: 1550,
    albedoRgb: COLOR_SHEET_LIGHT,
    metallic: 0.48,
    roughness: 0.32,
    parts: [
      {
        name: "OvenSupportBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 340],
        sizeMm: [4420, 1360, 680],
        albedoRgb: COLOR_SHEET_SLATE,
        metallic: 0.62,
        roughness: 0.4,
      },
      {
        name: "ThermalTunnelEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [0, 0, 1020],
        sizeMm: [4350, 1280, 680],
        albedoRgb: COLOR_SHEET_LIGHT,
        metallic: 0.45,
        roughness: 0.3,
      },
      {
        name: "RailConveyorDeck",
        role: "conveyor-deck",
        geometry: "cube",
        offsetMm: [0, 0, 880],
        sizeMm: [4500, 420, 80],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.85,
        roughness: 0.24,
      },
      {
        name: "ExhaustHoodGantry",
        role: "gantry",
        geometry: "cylinder",
        offsetMm: [-1100, 0, 1460],
        sizeMm: [320, 320, 240],
        albedoRgb: COLOR_DARK_CHROME,
        metallic: 0.84,
        roughness: 0.28,
      },
      createBeaconPart(1950, -560, 1360),
      createSafetyPerimeterPart(4500, 1450),
    ],
  },
  "robot-6dof": {
    kind: "robot-6dof",
    label: "6-DOF Articulated Industrial Robot",
    widthMm: 900,
    depthMm: 900,
    heightMm: 1950,
    albedoRgb: COLOR_ROBOT_ORANGE,
    metallic: 0.58,
    roughness: 0.28,
    parts: [
      {
        name: "PedestalBase",
        role: "base",
        geometry: "cylinder",
        offsetMm: [0, 0, 225],
        sizeMm: [560, 560, 450],
        albedoRgb: COLOR_CAST_IRON,
        metallic: 0.78,
        roughness: 0.42,
      },
      {
        name: "WaistTurretEnclosure",
        role: "enclosure",
        geometry: "cylinder",
        offsetMm: [0, 0, 540],
        sizeMm: [420, 420, 240],
        albedoRgb: COLOR_ROBOT_ORANGE,
        metallic: 0.55,
        roughness: 0.26,
      },
      {
        name: "UpperArmLink",
        role: "arm-link",
        geometry: "cube",
        offsetMm: [0, 0, 1080],
        sizeMm: [220, 240, 950],
        albedoRgb: COLOR_ROBOT_ORANGE,
        metallic: 0.58,
        roughness: 0.26,
      },
      {
        name: "ForearmLink",
        role: "arm-link",
        geometry: "cube",
        offsetMm: [420, 0, 1550],
        sizeMm: [850, 180, 180],
        albedoRgb: COLOR_ROBOT_ORANGE,
        metallic: 0.58,
        roughness: 0.26,
      },
      {
        name: "WristToolSpindle",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [850, 0, 1475],
        sizeMm: [140, 140, 150],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.92,
        roughness: 0.16,
      },
      createBeaconPart(-220, -220, 450),
      createSafetyPerimeterPart(1800, 1800),
    ],
  },
  "agv-amr": {
    kind: "agv-amr",
    label: "Autonomous Mobile Robot (AMR/AGV)",
    widthMm: 1200,
    depthMm: 850,
    heightMm: 450,
    albedoRgb: COLOR_AGV_TEAL,
    metallic: 0.52,
    roughness: 0.34,
    parts: [
      {
        name: "DriveChassisBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 140],
        sizeMm: [1160, 810, 220],
        albedoRgb: COLOR_CAST_IRON,
        metallic: 0.72,
        roughness: 0.42,
      },
      {
        name: "PayloadDeckEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [0, 0, 340],
        sizeMm: [1100, 760, 180],
        albedoRgb: COLOR_AGV_TEAL,
        metallic: 0.48,
        roughness: 0.3,
      },
      {
        name: "DriveWheelLeft",
        role: "wheel",
        geometry: "cylinder",
        offsetMm: [0, -390, 95],
        sizeMm: [190, 190, 80],
        albedoRgb: [0.1, 0.1, 0.12],
        metallic: 0.2,
        roughness: 0.78,
      },
      {
        name: "LidarMastGantry",
        role: "gantry",
        geometry: "cylinder",
        offsetMm: [460, 0, 455],
        sizeMm: [120, 120, 90],
        albedoRgb: COLOR_DARK_CHROME,
        metallic: 0.85,
        roughness: 0.22,
      },
      createBeaconPart(-480, 0, 430),
      createSafetyPerimeterPart(1200, 850),
    ],
  },
  "conveyor-module": {
    kind: "conveyor-module",
    label: "Powered Roller Conveyor Module",
    widthMm: 2500,
    depthMm: 900,
    heightMm: 950,
    albedoRgb: COLOR_BRUSHED_STEEL,
    metallic: 0.78,
    roughness: 0.28,
    parts: [
      {
        name: "LegFrameBase",
        role: "base",
        geometry: "cube",
        offsetMm: [0, 0, 380],
        sizeMm: [2400, 820, 760],
        albedoRgb: COLOR_SHEET_SLATE,
        metallic: 0.68,
        roughness: 0.38,
      },
      {
        name: "SideGuardEnclosure",
        role: "enclosure",
        geometry: "cube",
        offsetMm: [0, 0, 860],
        sizeMm: [2500, 900, 180],
        albedoRgb: COLOR_BRUSHED_STEEL,
        metallic: 0.82,
        roughness: 0.26,
      },
      {
        name: "RollerConveyorDeck",
        role: "conveyor-deck",
        geometry: "cube",
        offsetMm: [0, 0, 820],
        sizeMm: [2480, 740, 100],
        albedoRgb: COLOR_DARK_CHROME,
        metallic: 0.86,
        roughness: 0.22,
      },
      {
        name: "DriveMotorSpindle",
        role: "spindle",
        geometry: "cylinder",
        offsetMm: [960, -490, 740],
        sizeMm: [180, 180, 260],
        albedoRgb: COLOR_SHEET_SLATE,
        metallic: 0.74,
        roughness: 0.32,
      },
      createBeaconPart(-1100, -390, 950),
      createSafetyPerimeterPart(2500, 900),
    ],
  },
};

function clamp(v: number, min: number, max: number): number {
  if (v < min) return min;
  if (v > max) return max;
  return v;
}

function fmtFloat(n: number): string {
  if (!Number.isFinite(n) || Object.is(n, -0)) return "0.0";
  if (Number.isInteger(n)) return `${n}.0`;
  const s = n.toFixed(6).replace(/\.?0+$/, "");
  return s.includes(".") ? s : `${s}.0`;
}

function normalizeDeg(deg: number): number {
  let d = ((((deg + 180) % 360) + 360) % 360) - 180;
  if (Object.is(d, -0)) d = 0;
  return d;
}

/**
 * Computes an analytical 6-DOF industrial robot pose (3-DOF articulated arm + 3-DOF
 * spherical wrist) along a smooth pick-and-place arc from `pickMm` (`phase01 = 0`)
 * to `placeMm` (`phase01 = 1`) relative to `baseMm`.
 */
export function computeRobot6DofPose(
  baseMm: readonly [number, number, number],
  pickMm: readonly [number, number, number],
  placeMm: readonly [number, number, number],
  phase01: number,
): Robot6DofPose {
  const t = Number.isFinite(phase01) ? clamp(phase01, 0, 1) : 0;
  const smooth = t * t * (3 - 2 * t);
  const liftMm = Math.sin(Math.PI * t) * ROBOT_TRANSIT_LIFT_MM;

  const desiredX = pickMm[0] + (placeMm[0] - pickMm[0]) * smooth;
  const desiredY = pickMm[1] + (placeMm[1] - pickMm[1]) * smooth;
  const desiredZ = pickMm[2] + (placeMm[2] - pickMm[2]) * smooth + liftMm;

  // Shoulder joint center
  const sx = baseMm[0];
  const sy = baseMm[1];
  const sz = baseMm[2] + ROBOT_SHOULDER_HEIGHT_MM;

  // Wrist center above vertically-oriented downward gripper
  const wx = desiredX;
  const wy = desiredY;
  const wz = desiredZ + ROBOT_WRIST_FLANGE_MM;

  const dx = wx - sx;
  const dy = wy - sy;
  const dzRaw = wz - sz;
  const rRaw = Math.hypot(dx, dy);

  const l2 = ROBOT_UPPER_ARM_MM;
  const l3 = ROBOT_FOREARM_MM;
  const maxReach = l2 + l3 - 1e-3;
  const minReach = Math.abs(l2 - l3) + 1e-3;

  const distRaw = Math.hypot(rRaw, dzRaw);
  let r = rRaw;
  let dz = dzRaw;
  let scale = 1;

  if (distRaw > maxReach && distRaw > 0) {
    scale = maxReach / distRaw;
    r = rRaw * scale;
    dz = dzRaw * scale;
  } else if (distRaw < minReach) {
    if (distRaw > 1e-6) {
      scale = minReach / distRaw;
      r = rRaw * scale;
      dz = dzRaw * scale;
    } else {
      r = minReach;
      dz = 0;
    }
  }

  const dist = Math.hypot(r, dz);
  const j1Rad = rRaw > 1e-6 ? Math.atan2(dy, dx) : 0;

  // Elbow-up planar 2-link IK in (r, dz) plane
  const cosElbow = clamp((dist * dist - l2 * l2 - l3 * l3) / (2 * l2 * l3), -1, 1);
  const theta3Rad = -Math.acos(cosElbow);
  const alphaRad = Math.atan2(dz, r);
  const cosBeta = clamp((dist * dist + l2 * l2 - l3 * l3) / (2 * l2 * Math.max(dist, 1e-6)), -1, 1);
  const betaRad = Math.acos(cosBeta);
  const theta2Rad = alphaRad + betaRad;

  // Verify exact FK for end-effector coordinates
  const rFk = l2 * Math.cos(theta2Rad) + l3 * Math.cos(theta2Rad + theta3Rad);
  const zFk = l2 * Math.sin(theta2Rad) + l3 * Math.sin(theta2Rad + theta3Rad);
  const eeX = sx + rFk * Math.cos(j1Rad);
  const eeY = sy + rFk * Math.sin(j1Rad);
  const eeZ = sz + zFk - ROBOT_WRIST_FLANGE_MM;

  // 3-DOF spherical wrist keeping tool vertical (-Z) & preserving world part yaw
  const forearmElevRad = theta2Rad + theta3Rad;
  const j4Deg = 0;
  const j5Rad = -Math.PI / 2 - forearmElevRad;
  const travelYawRad = Math.atan2(placeMm[1] - pickMm[1], placeMm[0] - pickMm[0]);
  const j6Deg = normalizeDeg((travelYawRad - j1Rad) * RAD_TO_DEG);

  const j1Deg = normalizeDeg(j1Rad * RAD_TO_DEG);
  const j2Deg = normalizeDeg(theta2Rad * RAD_TO_DEG);
  const j3Deg = normalizeDeg(theta3Rad * RAD_TO_DEG);
  const j5Deg = normalizeDeg(j5Rad * RAD_TO_DEG);

  return {
    jointAnglesDeg: [j1Deg, j2Deg, j3Deg, j4Deg, j5Deg, j6Deg],
    endEffectorMm: [Math.round(eeX * 1000) / 1000, Math.round(eeY * 1000) / 1000, Math.round(eeZ * 1000) / 1000],
    phase01: t,
  };
}

function normalizeUsdPath(rawPath: string): { readonly absolutePath: string; readonly leafName: string } {
  const segments = rawPath
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => sanitizeUsdIdentifier(s));
  const resolved = segments.length > 0 ? segments : ["SimReadyAsset"];
  const leafName = resolved[resolved.length - 1] ?? "SimReadyAsset";
  return {
    absolutePath: `/${resolved.join("/")}`,
    leafName,
  };
}

function buildSimReadyPrototypeLines(kind: SimReadyAssetKind, primPath: string, baseIndent: string): string[] {
  const descriptor = SIMREADY_FACTORY_ASSETS[kind];
  const { absolutePath, leafName } = normalizeUsdPath(primPath);
  const indent1 = `${baseIndent}    `;
  const indent2 = `${baseIndent}        `;
  const indent3 = `${baseIndent}            `;
  const lines: string[] = [];

  lines.push(`${baseIndent}def Xform "${leafName}" (`);
  lines.push(`${indent1}kind = "component"`);
  lines.push(`${baseIndent})`);
  lines.push(`${baseIndent}{`);
  lines.push(`${indent1}custom string modelscript:simreadyKind = "${descriptor.kind}"`);
  lines.push(
    `${indent1}float3 modelscript:dimensionsMm = (${fmtFloat(descriptor.widthMm)}, ${fmtFloat(descriptor.depthMm)}, ${fmtFloat(descriptor.heightMm)})`,
  );
  lines.push(``);
  lines.push(`${indent1}def Scope "Materials"`);
  lines.push(`${indent1}{`);

  for (let i = 0; i < descriptor.parts.length; i++) {
    const part = descriptor.parts[i]!;
    const partSafe = sanitizeUsdIdentifier(part.name);
    const matName = `Mat_${partSafe}`;
    lines.push(`${indent2}def Material "${matName}"`);
    lines.push(`${indent2}{`);
    lines.push(
      `${indent3}token outputs:surface.connect = <${absolutePath}/Materials/${matName}/PreviewSurface.outputs:surface>`,
    );
    lines.push(`${indent3}def Shader "PreviewSurface"`);
    lines.push(`${indent3}{`);
    lines.push(`${indent3}    uniform token info:id = "UsdPreviewSurface"`);
    lines.push(
      `${indent3}    color3f inputs:diffuseColor = (${fmtFloat(part.albedoRgb[0])}, ${fmtFloat(part.albedoRgb[1])}, ${fmtFloat(part.albedoRgb[2])})`,
    );
    lines.push(`${indent3}    float inputs:metallic = ${fmtFloat(part.metallic)}`);
    lines.push(`${indent3}    float inputs:roughness = ${fmtFloat(part.roughness)}`);
    if (part.emissiveRgb !== undefined) {
      lines.push(
        `${indent3}    color3f inputs:emissiveColor = (${fmtFloat(part.emissiveRgb[0])}, ${fmtFloat(part.emissiveRgb[1])}, ${fmtFloat(part.emissiveRgb[2])})`,
      );
    }
    lines.push(`${indent3}    token outputs:surface`);
    lines.push(`${indent3}}`);
    lines.push(`${indent2}}`);
  }

  lines.push(`${indent1}}`);
  lines.push(``);

  for (let i = 0; i < descriptor.parts.length; i++) {
    const part = descriptor.parts[i]!;
    const partSafe = sanitizeUsdIdentifier(part.name);
    const matName = `Mat_${partSafe}`;
    const usdType = part.geometry === "cylinder" ? "Cylinder" : "Cube";
    const ox = fmtFloat(part.offsetMm[0] * MM_TO_METERS);
    const oy = fmtFloat(part.offsetMm[1] * MM_TO_METERS);
    const oz = fmtFloat(part.offsetMm[2] * MM_TO_METERS);

    lines.push(`${indent1}def ${usdType} "${partSafe}" (`);
    lines.push(`${indent2}prepend apiSchemas = ["MaterialBindingAPI"]`);
    lines.push(`${indent1})`);
    lines.push(`${indent1}{`);
    lines.push(`${indent2}rel material:binding = <${absolutePath}/Materials/${matName}>`);
    lines.push(`${indent2}custom token modelscript:partRole = "${part.role}"`);

    if (part.geometry === "cylinder") {
      const radiusM = Math.max(part.sizeMm[0], part.sizeMm[1]) * 0.5 * MM_TO_METERS;
      const heightM = part.sizeMm[2] * MM_TO_METERS;
      lines.push(`${indent2}uniform token axis = "Z"`);
      lines.push(`${indent2}double radius = ${fmtFloat(radiusM)}`);
      lines.push(`${indent2}double height = ${fmtFloat(heightM)}`);
      lines.push(`${indent2}double3 xformOp:translate = (${ox}, ${oy}, ${oz})`);
      lines.push(`${indent2}uniform token[] xformOpOrder = ["xformOp:translate"]`);
    } else {
      const sx = fmtFloat(part.sizeMm[0] * MM_TO_METERS);
      const sy = fmtFloat(part.sizeMm[1] * MM_TO_METERS);
      const sz = fmtFloat(part.sizeMm[2] * MM_TO_METERS);
      lines.push(`${indent2}double size = 1.0`);
      lines.push(`${indent2}double3 xformOp:translate = (${ox}, ${oy}, ${oz})`);
      lines.push(`${indent2}float3 xformOp:scale = (${sx}, ${sy}, ${sz})`);
      lines.push(`${indent2}uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]`);
    }

    lines.push(`${indent1}}`);
  }

  lines.push(`${baseIndent}}`);
  return lines;
}

/**
 * Generates a multi-mesh OpenUSD (`UsdGeom.Xform` + `UsdGeom.Cube`/`UsdGeom.Cylinder` +
 * `UsdPreviewSurface`) prototype prim for the given SimReady industrial asset class.
 */
export function generateSimReadyUsdPrototype(kind: SimReadyAssetKind, primPath: string): string {
  return buildSimReadyPrototypeLines(kind, primPath, "").join("\n");
}

function buildRobotArticulationPrims(
  safeStageName: string,
  robot: RichFactoryRobotCycle,
  durationSec: number,
): UsdTimeSampledTransform[] {
  const safeRobotId = sanitizeUsdIdentifier(robot.robotId || "Robot");
  const sampleCount = Math.max(2, Math.round(robot.sampleCount ?? 13));
  const poses: { readonly timeSec: number; readonly pose: Robot6DofPose }[] = [];

  for (let i = 0; i < sampleCount; i++) {
    const phase01 = sampleCount === 1 ? 0 : i / (sampleCount - 1);
    const timeSec = durationSec * phase01;
    poses.push({
      timeSec,
      pose: computeRobot6DofPose(robot.baseMm, robot.pickMm, robot.placeMm, phase01),
    });
  }

  const basePath = `/${safeStageName}/Robots/${safeRobotId}`;
  const orange = SIMREADY_FACTORY_ASSETS[robot.assetKind ?? "robot-6dof"].albedoRgb;

  const j1Samples = poses.map(({ timeSec, pose }) => ({
    timeSec,
    translateMm: [robot.baseMm[0], robot.baseMm[1], robot.baseMm[2] + ROBOT_SHOULDER_HEIGHT_MM] as [
      number,
      number,
      number,
    ],
    rotateDeg: [0, 0, pose.jointAnglesDeg[0]] as [number, number, number],
  }));

  const j2Samples = poses.map(({ timeSec, pose }) => ({
    timeSec,
    translateMm: [0, 0, 0] as [number, number, number],
    rotateDeg: [0, 90 - pose.jointAnglesDeg[1], 0] as [number, number, number],
  }));

  const j3Samples = poses.map(({ timeSec, pose }) => ({
    timeSec,
    translateMm: [0, 0, ROBOT_UPPER_ARM_MM] as [number, number, number],
    rotateDeg: [0, -pose.jointAnglesDeg[2], 0] as [number, number, number],
  }));

  const j4Samples = poses.map(({ timeSec, pose }) => ({
    timeSec,
    translateMm: [ROBOT_FOREARM_MM, 0, 0] as [number, number, number],
    rotateDeg: [pose.jointAnglesDeg[3], 0, 0] as [number, number, number],
  }));

  const j5Samples = poses.map(({ timeSec, pose }) => ({
    timeSec,
    translateMm: [0, 0, 0] as [number, number, number],
    rotateDeg: [0, -pose.jointAnglesDeg[4], 0] as [number, number, number],
  }));

  const j6Samples = poses.map(({ timeSec, pose }) => ({
    timeSec,
    translateMm: [0, 0, -ROBOT_WRIST_FLANGE_MM] as [number, number, number],
    rotateDeg: [0, 0, pose.jointAnglesDeg[5]] as [number, number, number],
  }));

  const eeSamples = poses.map(({ timeSec, pose }) => {
    const j1Rad = pose.jointAnglesDeg[0] * DEG_TO_RAD;
    const travelDeg = normalizeDeg(pose.jointAnglesDeg[5] + j1Rad * RAD_TO_DEG);
    return {
      timeSec,
      translateMm: [pose.endEffectorMm[0], pose.endEffectorMm[1], pose.endEffectorMm[2]] as [number, number, number],
      rotateDeg: [0, 0, travelDeg] as [number, number, number],
    };
  });

  return [
    {
      primPath: `${basePath}/J1_Waist`,
      pbrColorRgb: [orange[0], orange[1], orange[2]],
      metallic: 0.58,
      roughness: 0.28,
      samples: j1Samples,
    },
    {
      primPath: `${basePath}/J2_Shoulder`,
      pbrColorRgb: [orange[0], orange[1], orange[2]],
      metallic: 0.58,
      roughness: 0.28,
      samples: j2Samples,
    },
    {
      primPath: `${basePath}/J3_Elbow`,
      pbrColorRgb: [orange[0], orange[1], orange[2]],
      metallic: 0.58,
      roughness: 0.28,
      samples: j3Samples,
    },
    {
      primPath: `${basePath}/J4_WristRoll`,
      pbrColorRgb: [COLOR_BRUSHED_STEEL[0], COLOR_BRUSHED_STEEL[1], COLOR_BRUSHED_STEEL[2]],
      metallic: 0.9,
      roughness: 0.2,
      samples: j4Samples,
    },
    {
      primPath: `${basePath}/J5_WristPitch`,
      pbrColorRgb: [COLOR_BRUSHED_STEEL[0], COLOR_BRUSHED_STEEL[1], COLOR_BRUSHED_STEEL[2]],
      metallic: 0.9,
      roughness: 0.2,
      samples: j5Samples,
    },
    {
      primPath: `${basePath}/J6_Flange`,
      pbrColorRgb: [COLOR_DARK_CHROME[0], COLOR_DARK_CHROME[1], COLOR_DARK_CHROME[2]],
      metallic: 0.92,
      roughness: 0.16,
      samples: j6Samples,
    },
    {
      primPath: `${basePath}/EndEffector`,
      samples: eeSamples,
    },
  ];
}

function prototypePrimName(kind: SimReadyAssetKind): string {
  return sanitizeUsdIdentifier(`Proto_${kind}`);
}

/**
 * Exports a rich OpenUSD (`.usda`) factory stage wrapping {@link exportTimeSampledFactoryUsda}
 * and injecting SimReady machine prototypes, station placement references, articulated 6-DOF
 * robot joint `timeSamples`, and `UsdLux.DomeLight` + `UsdLux.DistantLight` studio lighting.
 */
export function exportRichFactoryUsda(input: RichFactoryUsdInput): string {
  const safeStageName = sanitizeUsdIdentifier(input.stageName || "FactoryStage");
  const robotAnimatedPrims: UsdTimeSampledTransform[] = [];

  for (const robot of input.robots ?? []) {
    robotAnimatedPrims.push(...buildRobotArticulationPrims(safeStageName, robot, input.durationSec));
  }

  const combinedAnimatedPrims: UsdTimeSampledTransform[] = [...(input.animatedPrims ?? []), ...robotAnimatedPrims];

  const baseUsda = exportTimeSampledFactoryUsda({
    stageName: safeStageName,
    fps: input.fps,
    durationSec: input.durationSec,
    animatedPrims: combinedAnimatedPrims,
    instancedBatches: input.instancedBatches,
  });

  // Collect all unique SimReady asset kinds referenced by stations & robots
  const usedKinds = new Set<SimReadyAssetKind>();
  for (const station of input.stations ?? []) {
    usedKinds.add(station.assetKind);
  }
  for (const robot of input.robots ?? []) {
    usedKinds.add(robot.assetKind ?? "robot-6dof");
  }
  if (usedKinds.size === 0) {
    usedKinds.add("cnc-5axis");
    usedKinds.add("robot-6dof");
  }

  const injectedLines: string[] = [];

  // 1. Studio Lighting (UsdLux.DomeLight + UsdLux.DistantLight)
  if (input.includeStudioLighting !== false) {
    injectedLines.push(`    def Scope "Lighting"`);
    injectedLines.push(`    {`);
    injectedLines.push(`        def DomeLight "StudioDomeLight"`);
    injectedLines.push(`        {`);
    injectedLines.push(`            color3f inputs:color = (0.94, 0.97, 1.0)`);
    injectedLines.push(`            float inputs:exposure = 0.0`);
    injectedLines.push(`            float inputs:intensity = 1.0`);
    injectedLines.push(`            uniform token inputs:texture:format = "latlong"`);
    injectedLines.push(`        }`);
    injectedLines.push(`        def DistantLight "KeyDistantLight"`);
    injectedLines.push(`        {`);
    injectedLines.push(`            float inputs:angle = 1.5`);
    injectedLines.push(`            color3f inputs:color = (1.0, 0.98, 0.94)`);
    injectedLines.push(`            float inputs:intensity = 2.5`);
    injectedLines.push(`            float3 xformOp:rotateXYZ = (-45.0, 25.0, 35.0)`);
    injectedLines.push(`            uniform token[] xformOpOrder = ["xformOp:rotateXYZ"]`);
    injectedLines.push(`        }`);
    injectedLines.push(`    }`);
    injectedLines.push(``);
  }

  // 2. SimReady Prototypes
  injectedLines.push(`    def Scope "Prototypes"`);
  injectedLines.push(`    {`);
  for (const kind of usedKinds) {
    const protoName = prototypePrimName(kind);
    const protoLines = buildSimReadyPrototypeLines(kind, `/${safeStageName}/Prototypes/${protoName}`, "        ");
    injectedLines.push(...protoLines);
  }
  injectedLines.push(`    }`);

  // 3. Placed Factory Stations referencing Prototypes
  if (input.stations && input.stations.length > 0) {
    injectedLines.push(``);
    injectedLines.push(`    def Scope "Stations"`);
    injectedLines.push(`    {`);
    for (const station of input.stations) {
      const safeStation = sanitizeUsdIdentifier(station.stationId || "Station");
      const protoName = prototypePrimName(station.assetKind);
      const tx = fmtFloat(station.positionMm[0] * MM_TO_METERS);
      const ty = fmtFloat(station.positionMm[1] * MM_TO_METERS);
      const tz = fmtFloat(station.positionMm[2] * MM_TO_METERS);
      const rotZ = fmtFloat(station.rotationDegZ ?? 0);

      injectedLines.push(`        def Xform "${safeStation}" (`);
      injectedLines.push(`            prepend references = </${safeStageName}/Prototypes/${protoName}>`);
      injectedLines.push(`        )`);
      injectedLines.push(`        {`);
      injectedLines.push(`            double3 xformOp:translate = (${tx}, ${ty}, ${tz})`);
      injectedLines.push(`            float3 xformOp:rotateXYZ = (0.0, 0.0, ${rotZ})`);
      injectedLines.push(`            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateXYZ"]`);
      injectedLines.push(`        }`);
    }
    injectedLines.push(`    }`);
  }

  // Splice injected scopes cleanly before the root Xform's closing brace
  const closingIdx = baseUsda.lastIndexOf("\n}");
  if (closingIdx === -1) {
    return `${baseUsda}\n${injectedLines.join("\n")}\n`;
  }

  const head = baseUsda.slice(0, closingIdx);
  const tail = baseUsda.slice(closingIdx);
  return `${head}\n${injectedLines.join("\n")}${tail}`;
}
